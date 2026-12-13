// Maker Chase TWAP (시간 분산 GTX + @bookTicker 추격 주문) 백그라운드 컨트롤러.

import * as api from './binance.js';
import * as exec from './execution.js';
import { hasCredentials } from './keys.js';
import * as watchService from './watch.js';
import { cancelOrdersSafe, executeChaseModify, placeGtxWithOffsets } from './chase-runner.js';
import { toSymbolRules } from '../core/filters.js';
import { MutexBusyError } from '../core/mutex.js';
import {
    createModifyIdGenerator,
    createSettledOrderTracker,
    isOrderAlreadyGoneError,
    isTerminalOrderStatus,
} from '../core/chase.js';
import { createSerialQueue, pickPosition } from '../core/watch.js';
import {
    buildTwapOrderParams,
    checkTwapPriceGuard,
    computeTwapIntervalMs,
    computeTwapSliceQty,
    isManagedTwapOrder,
    normalizeTwapConfig,
    twapClientOrderId,
    twapOrderPrice,
} from '../core/twap.js';

const STORAGE_KEY = 'autoTwapState';
const ERROR_RETRY_MS = 5_000;

const enqueue = createSerialQueue();
const modifyIdGen = createModifyIdGenerator();
const settledOrders = createSettledOrderTracker(200);
const selfCancelingOrderIds = new Set();
const sliceTimers = new Map();
const latestBooks = new Map();
const jobs = new Map();

let savedConfigs = {};
let readyPromise = null;
let onMutatedCallback = null;
let lastStatus = null;
let orderSeq = 0;

export function setOnMutated(cb) {
    onMutatedCallback = cb;
}

function normalizeSymbol(symbol) {
    const clean = String(symbol || '').trim().toUpperCase();
    return /^[A-Z0-9]{4,20}$/.test(clean) ? clean : null;
}

async function persistState() {
    const serializedJobs = {};
    for (const [symbol, job] of jobs.entries()) {
        serializedJobs[symbol] = job;
    }
    await chrome.storage.local.set({
        [STORAGE_KEY]: {
            configs: savedConfigs,
            jobs: serializedJobs,
        },
    }).catch(() => {});
}

function clearSliceTimer(symbol) {
    const timer = sliceTimers.get(symbol);
    if (timer) {
        clearTimeout(timer);
        sliceTimers.delete(symbol);
    }
}

function scheduleSliceTimer(symbol) {
    clearSliceTimer(symbol);
    const job = jobs.get(symbol);
    if (!job || job.activeOrder) return;
    const delayMs = Math.max(0, Number(job.nextRunAt || 0) - Date.now());
    const clampedDelay = Math.min(delayMs, 30_000);
    const timer = setTimeout(() => {
        sliceTimers.delete(symbol);
        enqueue(() => tickSymbol(symbol));
    }, clampedDelay);
    sliceTimers.set(symbol, timer);
}

function wantsPrivate() {
    return jobs.size > 0;
}

function publicStreams() {
    return [...new Set([...jobs.keys()].map((sym) => `${sym.toLowerCase()}@bookTicker`))];
}

function finishJob(symbol, message) {
    clearSliceTimer(symbol);
    jobs.delete(symbol);
    lastStatus = { at: Date.now(), message };
    persistState();
    watchService.syncStreams().catch(() => {});
    onMutatedCallback?.();
}

async function runDueSlice(symbol) {
    const job = jobs.get(symbol);
    if (!job || job.activeOrder) return;
    if (Date.now() < Number(job.nextRunAt || 0)) {
        scheduleSliceTimer(symbol);
        return;
    }

    if (!(await hasCredentials())) {
        finishJob(symbol, `${symbol} TWAP 중단: API 키가 없습니다`);
        return;
    }

    let currentPosition = null;
    let maxAvailableQty = null;
    if (job.mode === 'CLOSE') {
        const list = await api.positionRiskFresh();
        currentPosition = pickPosition(list, symbol, job.positionSide);
        const amt = Math.abs(Number(currentPosition?.sizeAbs ?? currentPosition?.positionAmt ?? 0));
        if (!(amt > 0)) {
            finishJob(symbol, `${symbol} TWAP 종료: 남은 ${job.direction} 포지션 없음`);
            return;
        }
        maxAvailableQty = amt;
    }

    const slice = computeTwapSliceQty({
        totalQty: job.totalQty,
        executedQty: job.executedQty,
        executedCount: job.executedCount,
        splitCount: job.splitCount,
        rules: job.rules,
        maxAvailableQty,
    });
    if (!slice.ok) {
        finishJob(symbol, `${symbol} TWAP 종료: ${slice.reason}`);
        return;
    }

    const cachedBook = latestBooks.get(symbol);
    if (cachedBook && (Date.now() - cachedBook.at) < 3_000) {
        const preGuard = checkTwapPriceGuard({
            direction: job.direction,
            mode: job.mode,
            bidPrice: cachedBook.bidPrice,
            askPrice: cachedBook.askPrice,
            limitPrice: job.limitPrice,
        });
        if (!preGuard.allowed) {
            job.waitingForPrice = true;
            job.waitReason = preGuard.reason;
            lastStatus = { at: Date.now(), message: `${symbol} TWAP 가격 조건 대기: ${preGuard.reason}` };
            await persistState();
            onMutatedCallback?.();
            return;
        }
    }

    await exec.operationLock.run('twap-place', async () => {
        const latestJob = jobs.get(symbol);
        if (!latestJob || latestJob.activeOrder) return;

        let blockedByLimit = '';
        const placed = await placeGtxWithOffsets({
            symbol,
            buildAtOffset: (book, tickOffset) => {
                latestBooks.set(symbol, { bidPrice: book.bidPrice, askPrice: book.askPrice, at: Date.now() });
                const guard = checkTwapPriceGuard({
                    direction: latestJob.direction,
                    mode: latestJob.mode,
                    bidPrice: book.bidPrice,
                    askPrice: book.askPrice,
                    limitPrice: latestJob.limitPrice,
                });
                if (!guard.allowed) {
                    blockedByLimit = guard.reason;
                    return { ok: false, reason: guard.reason };
                }
                const priced = twapOrderPrice({
                    direction: latestJob.direction,
                    mode: latestJob.mode,
                    bidPrice: book.bidPrice,
                    askPrice: book.askPrice,
                    rules: latestJob.rules,
                    tickOffset,
                });
                if (!priced.ok) return priced;
                const built = buildTwapOrderParams({
                    symbol,
                    positionSide: latestJob.positionSide,
                    direction: latestJob.direction,
                    mode: latestJob.mode,
                    quantity: slice.quantity,
                    price: priced.price,
                    rules: latestJob.rules,
                    clientOrderId: twapClientOrderId(++orderSeq),
                    position: currentPosition,
                });
                if (!built.ok) return built;
                return {
                    ok: true,
                    price: priced.price,
                    orderSide: built.orderSide,
                    params: built.params,
                };
            },
        });

        if (blockedByLimit) {
            latestJob.waitingForPrice = true;
            latestJob.waitReason = blockedByLimit;
            lastStatus = { at: Date.now(), message: `${symbol} TWAP 가격 조건 대기: ${blockedByLimit}` };
            await persistState();
            onMutatedCallback?.();
            return;
        }

        if (!placed.ok) {
            latestJob.lastError = placed.reason;
            latestJob.nextRunAt = Date.now() + ERROR_RETRY_MS;
            lastStatus = { at: Date.now(), message: `${symbol} TWAP 발주 재시도 예정: ${placed.reason}` };
            await persistState();
            scheduleSliceTimer(symbol);
            onMutatedCallback?.();
            return;
        }

        latestJob.waitingForPrice = false;
        latestJob.waitReason = '';
        latestJob.lastError = '';
        latestJob.activeOrder = {
            orderId: String(placed.order.orderId),
            clientOrderId: placed.order.clientOrderId || '',
            symbol,
            side: placed.orderSide,
            positionSide: latestJob.positionSide,
            type: placed.order.type || 'LIMIT',
            price: String(placed.order.price || placed.price),
            origQty: String(placed.order.origQty || slice.quantity),
            executedQty: String(placed.order.executedQty ?? '0'),
            status: placed.order.status || 'NEW',
            modifyTimes: [],
            expectedAmendments: [],
        };
        api.clearAccountCache();
        lastStatus = {
            at: Date.now(),
            message: `${symbol} TWAP ${latestJob.executedCount + 1}/${latestJob.splitCount}회차 Chase 시작: ${placed.orderSide} ${slice.quantity} @ ${latestJob.activeOrder.price}`,
        };
        await persistState();
        await watchService.syncStreams();
        onMutatedCallback?.();

        if (isTerminalOrderStatus(latestJob.activeOrder.status)) {
            await settleTerminalTwapOrder(symbol, {
                orderId: latestJob.activeOrder.orderId,
                status: latestJob.activeOrder.status,
                executedQty: latestJob.activeOrder.executedQty || latestJob.activeOrder.origQty,
                avgPrice: placed.order.avgPrice || latestJob.activeOrder.price,
            });
        }
    }).catch((error) => {
        if (error instanceof MutexBusyError) {
            const jobNow = jobs.get(symbol);
            if (jobNow && !jobNow.activeOrder) {
                jobNow.nextRunAt = Date.now() + 1_500;
                scheduleSliceTimer(symbol);
            }
            return;
        }
        const jobNow = jobs.get(symbol);
        if (jobNow && !jobNow.activeOrder) {
            jobNow.lastError = error?.message || 'TWAP 주문 오류';
            jobNow.nextRunAt = Date.now() + ERROR_RETRY_MS;
            lastStatus = { at: Date.now(), message: `${symbol} TWAP 오류(${jobNow.lastError}) — 재시도 대기` };
            persistState();
            scheduleSliceTimer(symbol);
            onMutatedCallback?.();
        }
    });
}

async function tickSymbol(symbol) {
    const job = jobs.get(symbol);
    if (!job || job.activeOrder || job.waitingForPrice) return;
    if (Date.now() < Number(job.nextRunAt || 0)) {
        scheduleSliceTimer(symbol);
        return;
    }
    await runDueSlice(symbol);
}

async function settleTerminalTwapOrder(symbol, { orderId, status, executedQty, avgPrice, price }) {
    const id = String(orderId ?? '');
    if (settledOrders.has(id)) return;
    settledOrders.mark(id);

    const job = jobs.get(symbol);
    if (!job) return;
    const active = job.activeOrder;
    if (active && id && active.orderId !== id) return;

    const wasSelfCanceled = selfCancelingOrderIds.delete(id);
    job.activeOrder = null;

    const filledQty = Number(executedQty ?? active?.executedQty ?? 0);
    if (status === 'FILLED' || (Number.isFinite(filledQty) && filledQty > 0 && status !== 'CANCELED')) {
        const added = Number.isFinite(filledQty) && filledQty > 0
            ? filledQty
            : Number(active?.origQty || 0);
        job.executedCount += 1;
        job.executedQty = Number((Number(job.executedQty || 0) + added).toFixed(12));
        api.clearAccountCache();
        const fillPrice = Number(avgPrice) > 0 ? String(avgPrice) : String(price ?? active?.price ?? '-');

        if (job.executedCount >= job.splitCount || job.executedQty >= job.totalQty - 1e-12) {
            finishJob(symbol, `${symbol} TWAP 완주 완료 (${job.executedCount}/${job.splitCount}회 · 총 ${job.executedQty} @ ~${fillPrice})`);
            return;
        }

        job.nextRunAt = Date.now() + job.intervalMs;
        lastStatus = {
            at: Date.now(),
            message: `${symbol} TWAP ${job.executedCount}/${job.splitCount}회 체결 (${added} @ ${fillPrice}) — 다음 회차 대기`,
        };
        await persistState();
        scheduleSliceTimer(symbol);
        onMutatedCallback?.();
        return;
    }

    if (wasSelfCanceled) {
        await persistState();
        onMutatedCallback?.();
        return;
    }

    finishJob(symbol, `${symbol} TWAP 중단됨 (${status})`);
}

async function cancelActiveOrderForLimit(symbol, reason) {
    const job = jobs.get(symbol);
    const active = job?.activeOrder;
    if (!job || !active) return;

    await exec.operationLock.run('twap-limit-cancel', async () => {
        const currentJob = jobs.get(symbol);
        const currentOrder = currentJob?.activeOrder;
        if (!currentJob || !currentOrder || currentOrder.orderId !== active.orderId) return;

        selfCancelingOrderIds.add(currentOrder.orderId);
        await cancelOrdersSafe(symbol, [currentOrder]);
        currentJob.activeOrder = null;
        currentJob.waitingForPrice = true;
        currentJob.waitReason = reason;
        lastStatus = { at: Date.now(), message: `${symbol} TWAP 상/하한 이탈 → 추격 중단 대기 (${reason})` };
        await persistState();
        onMutatedCallback?.();
    }).catch(() => {});
}

async function sendTwapChaseModify(symbol, bestSameSide) {
    return executeChaseModify({
        lockName: 'twap-chase',
        getCurrent: () => jobs.get(symbol)?.activeOrder || null,
        modifyIdGen,
        bestSameSide,
        onChased: ({ current, price }) => {
            lastStatus = { at: Date.now(), message: `${current.symbol} TWAP 추격: → ${price}` };
            persistState();
            onMutatedCallback?.();
        },
        onGone: (current, finalOrder) => {
            void enqueue(async () => {
                if (isTerminalOrderStatus(finalOrder?.status)) {
                    await settleTerminalTwapOrder(symbol, {
                        orderId: current.orderId,
                        status: finalOrder.status,
                        executedQty: finalOrder.executedQty ?? current.origQty,
                        avgPrice: finalOrder.avgPrice,
                        price: finalOrder.price ?? current.price,
                    });
                    return;
                }
                const job = jobs.get(symbol);
                if (job?.activeOrder?.orderId === current.orderId) {
                    job.activeOrder = null;
                    await persistState();
                    onMutatedCallback?.();
                }
            });
        },
    });
}

async function handleBook(symbol, book) {
    latestBooks.set(symbol, { bidPrice: book.bid, askPrice: book.ask, at: Date.now() });
    const job = jobs.get(symbol);
    if (!job) return;

    const guard = checkTwapPriceGuard({
        direction: job.direction,
        mode: job.mode,
        bidPrice: book.bid,
        askPrice: book.ask,
        limitPrice: job.limitPrice,
    });

    if (job.activeOrder) {
        if (!guard.allowed) {
            await cancelActiveOrderForLimit(symbol, guard.reason);
            return;
        }
        const best = job.activeOrder.side === 'BUY' ? book.bid : book.ask;
        await sendTwapChaseModify(symbol, best);
        return;
    }

    if (job.waitingForPrice && guard.allowed && Date.now() >= Number(job.nextRunAt || 0)) {
        job.waitingForPrice = false;
        job.waitReason = '';
        await runDueSlice(symbol);
    }
}

async function handleOrderEvent(order) {
    const symbol = normalizeSymbol(order?.s);
    if (!symbol) return;
    const job = jobs.get(symbol);
    if (!job?.activeOrder) return;
    const id = String(order.i || '');
    if (job.activeOrder.orderId !== id && !isManagedTwapOrder({ clientOrderId: order.c })) return;
    if (job.activeOrder.orderId !== id) return;

    if (order.p) job.activeOrder.price = String(order.p);
    if (order.z !== undefined) job.activeOrder.executedQty = String(order.z);
    if (order.X) job.activeOrder.status = order.X;

    if (isTerminalOrderStatus(order.X)) {
        await settleTerminalTwapOrder(symbol, {
            orderId: id,
            status: order.X,
            executedQty: order.z ?? job.activeOrder.executedQty,
            avgPrice: order.ap,
            price: order.p ?? job.activeOrder.price,
        });
        return;
    }
    onMutatedCallback?.();
}

async function reconcileActiveJobs() {
    if (!jobs.size || !(await hasCredentials())) return;
    for (const [symbol, job] of [...jobs.entries()]) {
        if (job.activeOrder) {
            try {
                const actual = await api.orderById(symbol, job.activeOrder.orderId);
                if (!actual) {
                    job.activeOrder = null;
                    job.nextRunAt = Date.now() + 1_000;
                    scheduleSliceTimer(symbol);
                } else if (isTerminalOrderStatus(actual.status)) {
                    await settleTerminalTwapOrder(symbol, {
                        orderId: actual.orderId,
                        status: actual.status,
                        executedQty: actual.executedQty,
                        avgPrice: actual.avgPrice,
                        price: actual.price,
                    });
                } else {
                    job.activeOrder.price = String(actual.price);
                    job.activeOrder.executedQty = String(actual.executedQty ?? '0');
                    job.activeOrder.status = actual.status;
                }
            } catch (error) {
                if (isOrderAlreadyGoneError(error)) {
                    job.activeOrder = null;
                    job.nextRunAt = Date.now() + 1_000;
                    scheduleSliceTimer(symbol);
                }
            }
        } else {
            await tickSymbol(symbol);
        }
    }
    await persistState();
    onMutatedCallback?.();
}

async function initialize() {
    const stored = await chrome.storage.local.get(STORAGE_KEY).catch(() => ({}));
    const saved = stored?.[STORAGE_KEY] || {};
    savedConfigs = saved.configs && typeof saved.configs === 'object' ? { ...saved.configs } : {};
    if (saved.jobs && typeof saved.jobs === 'object') {
        for (const [sym, job] of Object.entries(saved.jobs)) {
            const cleanSym = normalizeSymbol(sym);
            if (!cleanSym || !job) continue;
            jobs.set(cleanSym, job);
            scheduleSliceTimer(cleanSym);
        }
    }

    watchService.registerStreamConsumer('auto-twap', {
        wantsPrivate,
        publicStreams,
        onBook: (symbol, book) => enqueue(() => handleBook(symbol, book)),
        onOrder: (order) => enqueue(() => handleOrderEvent(order)),
        onReconnect: (name) => {
            if (name === 'private') enqueue(() => reconcileActiveJobs());
        },
    });

    if (jobs.size) {
        enqueue(() => reconcileActiveJobs());
    }
}

export function ensureReady() {
    if (!readyPromise) {
        readyPromise = initialize().catch(() => {
            readyPromise = null;
        });
    }
    return readyPromise;
}

export function onAlarm() {
    ensureReady().then(() => enqueue(async () => {
        for (const symbol of [...jobs.keys()]) {
            await tickSymbol(symbol);
        }
    })).catch(() => {});
}

export async function start(rawConfig = {}) {
    await ensureReady();
    if (!(await hasCredentials())) return { kind: 'NEED_KEY' };

    const cfg = normalizeTwapConfig(rawConfig);
    const symbol = normalizeSymbol(cfg.symbol);
    if (!symbol) return { kind: 'REJECTED', message: '유효하지 않은 심볼입니다' };
    if (!(cfg.totalQty > 0)) return { kind: 'REJECTED', message: '총 매집 수량을 0보다 크게 입력하세요' };
    if (jobs.has(symbol)) {
        return { kind: 'REJECTED', message: `${symbol}에서 이미 TWAP이 실행 중입니다` };
    }

    savedConfigs[symbol] = cfg;
    await persistState();

    const [info, mode, posRisk] = await Promise.all([
        api.symbolInfo(symbol),
        api.positionMode(),
        cfg.mode === 'CLOSE' ? api.positionRiskFresh() : Promise.resolve([]),
    ]);
    const rules = toSymbolRules(info);
    const positionSide = mode === 'HEDGE' ? cfg.direction : 'BOTH';

    let maxAvailableQty = null;
    if (cfg.mode === 'CLOSE') {
        const currentPos = pickPosition(posRisk, symbol, positionSide);
        const amt = Math.abs(Number(currentPos?.sizeAbs ?? currentPos?.positionAmt ?? 0));
        if (!(amt > 0)) {
            return { kind: 'REJECTED', message: `청산할 ${cfg.direction} 포지션이 없습니다` };
        }
        maxAvailableQty = amt;
    }

    const firstSlice = computeTwapSliceQty({
        totalQty: cfg.totalQty,
        executedQty: 0,
        executedCount: 0,
        splitCount: cfg.splitCount,
        rules,
        maxAvailableQty,
    });
    if (!firstSlice.ok) {
        return { kind: 'REJECTED', message: firstSlice.reason };
    }

    const intervalMs = computeTwapIntervalMs({
        totalMinutes: cfg.totalMinutes,
        splitCount: cfg.splitCount,
    });

    const job = {
        symbol,
        direction: cfg.direction,
        mode: cfg.mode,
        totalQty: cfg.totalQty,
        splitCount: cfg.splitCount,
        totalMinutes: cfg.totalMinutes,
        limitPrice: cfg.limitPrice,
        intervalMs,
        positionSide,
        executedCount: 0,
        executedQty: 0,
        activeOrder: null,
        nextRunAt: Date.now(),
        waitingForPrice: false,
        waitReason: '',
        lastError: '',
        startedAt: Date.now(),
        rules,
    };

    jobs.set(symbol, job);
    await persistState();
    await watchService.syncStreams();
    onMutatedCallback?.();

    enqueue(() => runDueSlice(symbol));

    return {
        kind: 'TWAP_STARTED',
        status: status(symbol),
    };
}

export async function stop(symbolInput) {
    await ensureReady();
    const symbol = normalizeSymbol(symbolInput);
    if (!symbol) return { kind: 'REJECTED', message: '유효하지 않은 심볼입니다' };

    return enqueue(async () => {
        const job = jobs.get(symbol);
        if (!job) {
            return { kind: 'TWAP_STOPPED', status: status(symbol) };
        }
        clearSliceTimer(symbol);
        const active = job.activeOrder;
        jobs.delete(symbol);
        let cancelWarn = '';
        if (active?.orderId) {
            selfCancelingOrderIds.add(active.orderId);
            try {
                await cancelOrdersSafe(symbol, [active]);
            } catch (error) {
                cancelWarn = ` (미체결 취소 실패: ${error?.message || '오류'})`;
            }
        }
        lastStatus = {
            at: Date.now(),
            message: `${symbol} TWAP 정지 (${job.executedCount}/${job.splitCount}회 체결 완료)${cancelWarn}`,
        };
        await persistState();
        await watchService.syncStreams();
        onMutatedCallback?.();
        return { kind: 'TWAP_STOPPED', status: status(symbol) };
    });
}

export function status(symbolInput = null) {
    const symbol = normalizeSymbol(symbolInput);
    const activeJobs = [...jobs.values()].map((job) => ({
        symbol: job.symbol,
        direction: job.direction,
        mode: job.mode,
        totalQty: job.totalQty,
        splitCount: job.splitCount,
        totalMinutes: job.totalMinutes,
        limitPrice: job.limitPrice,
        intervalMs: job.intervalMs,
        executedCount: job.executedCount,
        executedQty: job.executedQty,
        activeOrder: job.activeOrder ? { ...job.activeOrder } : null,
        nextRunAt: job.nextRunAt,
        waitingForPrice: Boolean(job.waitingForPrice),
        waitReason: job.waitReason || '',
        lastError: job.lastError || '',
        startedAt: job.startedAt,
    }));
    const currentJob = symbol ? (activeJobs.find((j) => j.symbol === symbol) || null) : null;
    const savedConfig = symbol && savedConfigs[symbol] ? { ...savedConfigs[symbol] } : null;
    return {
        activeJobs,
        currentJob,
        savedConfig,
        lastStatus,
    };
}
