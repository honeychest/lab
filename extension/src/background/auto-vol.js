// 거래량 급증 분할 진입(Kline Volume Spike + Maker Chase) 백그라운드 컨트롤러.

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
    positionKeyOf,
} from '../core/chase.js';
import { parseAccountUpdatePositions } from '../core/take-profit.js';
import { createSerialQueue } from '../core/watch.js';
import { alignEntryQuantity } from '../core/candle-order.js';
import {
    DEFAULT_VOL_BASELINE_BARS,
    buildVolOrderParams,
    computeBaselineAvgVolume,
    evaluateVolumeCandleSignal,
    isManagedVolOrder,
    normalizeVolConfig,
    volClientOrderId,
    volEntryPrice,
} from '../core/volume-dca.js';

const STORAGE_KEY = 'autoVolState';
const UI_NOTIFY_THROTTLE_MS = 500;

const enqueue = createSerialQueue();
const modifyIdGen = createModifyIdGenerator();
const settledOrders = createSettledOrderTracker(200);
const selfCancelingOrderIds = new Set();
const positions = new Map();
const orderPrices = new Map();
const jobs = new Map();

let savedConfigs = {};
let readyPromise = null;
let onMutatedCallback = null;
let lastStatus = null;
let orderSeq = 0;
let lastUiNotifyAt = 0;

export function setOnMutated(cb) {
    onMutatedCallback = cb;
}

function normalizeSymbol(symbol) {
    const clean = String(symbol || '').trim().toUpperCase();
    return /^[A-Z0-9]{4,20}$/.test(clean) ? clean : null;
}

function notifyUi({ force = false } = {}) {
    const now = Date.now();
    if (!force && (now - lastUiNotifyAt) < UI_NOTIFY_THROTTLE_MS) return;
    lastUiNotifyAt = now;
    onMutatedCallback?.();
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

function wantsPrivate() {
    return jobs.size > 0;
}

function marketStreams() {
    const streams = new Set();
    for (const job of jobs.values()) {
        const signalSym = (job.config.signalSymbol || job.config.symbol).toLowerCase();
        streams.add(`${signalSym}@kline_${job.config.interval}`);
        if (job.config.lossOnly) {
            streams.add(`${job.config.symbol.toLowerCase()}@aggTrade`);
        }
    }
    return [...streams];
}

function publicStreams() {
    return [...new Set(
        [...jobs.values()]
            .filter((job) => Boolean(job.activeOrder))
            .map((job) => `${job.config.symbol.toLowerCase()}@bookTicker`),
    )];
}

function finishJob(symbol, message) {
    jobs.delete(symbol);
    lastStatus = { at: Date.now(), message };
    persistState();
    watchService.syncStreams().catch(() => {});
    notifyUi({ force: true });
}

function positionForJob(job) {
    const direct = positions.get(positionKeyOf(job.config.symbol, job.positionSide));
    if (direct) return direct;
    return [...positions.values()].find((p) => p?.symbol === job.config.symbol) || null;
}

function computeJobEvaluation(job) {
    const openTime = job.liveCandle?.openTime ?? null;
    const { avgVolume, sampleCount } = computeBaselineAvgVolume(
        job.closedBars,
        openTime,
        DEFAULT_VOL_BASELINE_BARS,
    );
    const pos = job.config.lossOnly ? positionForJob(job) : null;
    const orderPrice = orderPrices.get(job.config.symbol) ?? null;
    const result = evaluateVolumeCandleSignal({
        candle: job.liveCandle,
        avgVolume,
        sampleCount,
        config: job.config,
        position: pos,
        orderPrice,
        executedCount: job.executedCount,
        triggeredOpenTime: job.triggeredOpenTime,
    });
    job.baseline = { avgVolume, sampleCount };
    job.lastEval = {
        matched: result.matched,
        reason: result.reason,
        metrics: result.metrics,
        at: Date.now(),
    };
    return result;
}

async function placeVolEntryOrder(symbol, triggerOpenTime) {
    const job = jobs.get(symbol);
    if (!job || job.activeOrder || job.triggeredOpenTime === triggerOpenTime) return;
    if (job.executedCount >= job.config.maxCount) return;
    if (!(await hasCredentials())) {
        finishJob(symbol, `${symbol} 거래량 진입 중단: API 키가 없습니다`);
        return;
    }

    await exec.operationLock.run('vol-place', async () => {
        const latestJob = jobs.get(symbol);
        if (!latestJob || latestJob.activeOrder || latestJob.triggeredOpenTime === triggerOpenTime) return;
        if (latestJob.executedCount >= latestJob.config.maxCount) return;

        if (latestJob.config.lossOnly) {
            const [list, ticker] = await Promise.all([
                api.positionRiskFresh(),
                api.tickerPrice(symbol).catch(() => null),
            ]);
            if (Number(ticker?.price) > 0) orderPrices.set(symbol, Number(ticker.price));
            for (const p of list || []) {
                if (String(p?.symbol || '').toUpperCase() === symbol) {
                    const key = positionKeyOf(symbol, p.positionSide || 'BOTH');
                    if (Math.abs(Number(p.positionAmt || 0)) > 0) positions.set(key, p);
                    else positions.delete(key);
                }
            }
            const recheck = computeJobEvaluation(latestJob);
            if (!recheck.matched) {
                notifyUi({ force: true });
                return;
            }
        }

        const placed = await placeGtxWithOffsets({
            symbol,
            buildAtOffset: (book, tickOffset) => {
                const priced = volEntryPrice({
                    direction: latestJob.config.direction,
                    bidPrice: book.bidPrice,
                    askPrice: book.askPrice,
                    rules: latestJob.rules,
                    tickOffset,
                });
                if (!priced.ok) return priced;
                const built = buildVolOrderParams({
                    symbol,
                    positionSide: latestJob.positionSide,
                    direction: latestJob.config.direction,
                    quantity: latestJob.alignedQty,
                    price: priced.price,
                    rules: latestJob.rules,
                    clientOrderId: volClientOrderId(++orderSeq),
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

        if (!placed.ok) {
            lastStatus = { at: Date.now(), message: `${symbol} 거래량 신호 발주 실패: ${placed.reason}` };
            latestJob.triggeredOpenTime = triggerOpenTime;
            await persistState();
            notifyUi({ force: true });
            return;
        }

        latestJob.triggeredOpenTime = triggerOpenTime;
        latestJob.activeOrder = {
            orderId: String(placed.order.orderId),
            clientOrderId: placed.order.clientOrderId || '',
            symbol,
            side: placed.orderSide,
            positionSide: latestJob.positionSide,
            type: placed.order.type || 'LIMIT',
            price: String(placed.order.price || placed.price),
            origQty: String(placed.order.origQty || latestJob.alignedQty),
            executedQty: String(placed.order.executedQty ?? '0'),
            status: placed.order.status || 'NEW',
            modifyTimes: [],
            expectedAmendments: [],
        };
        api.clearAccountCache();
        const signalTag = latestJob.config.signalSymbol && latestJob.config.signalSymbol !== symbol
            ? `[${latestJob.config.signalSymbol}→${symbol}] `
            : `${symbol} `;
        lastStatus = {
            at: Date.now(),
            message: `${signalTag}거래량 급증(${latestJob.lastEval?.metrics?.volumeRatio?.toFixed(1) || '?'}x) → ${latestJob.executedCount + 1}/${latestJob.config.maxCount}회 Chase 시작 @ ${latestJob.activeOrder.price}`,
        };
        await persistState();
        await watchService.syncStreams();
        notifyUi({ force: true });

        if (isTerminalOrderStatus(latestJob.activeOrder.status)) {
            await settleTerminalVolOrder(symbol, {
                orderId: latestJob.activeOrder.orderId,
                status: latestJob.activeOrder.status,
                executedQty: latestJob.activeOrder.executedQty || latestJob.activeOrder.origQty,
                avgPrice: placed.order.avgPrice || latestJob.activeOrder.price,
            });
        }
    }).catch((error) => {
        if (error instanceof MutexBusyError) return;
        lastStatus = { at: Date.now(), message: `${symbol} 거래량 주문 오류: ${error?.message || '실패'}` };
        notifyUi({ force: true });
    });
}

async function settleTerminalVolOrder(symbol, { orderId, status, executedQty, avgPrice, price }) {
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

        if (job.executedCount >= job.config.maxCount) {
            finishJob(symbol, `${symbol} 거래량 분할 진입 완료 (${job.executedCount}/${job.config.maxCount}회 · 총 ${job.executedQty} @ ~${fillPrice})`);
            return;
        }

        lastStatus = {
            at: Date.now(),
            message: `${symbol} 거래량 ${job.executedCount}/${job.config.maxCount}회 체결 (${added} @ ${fillPrice})`,
        };
        await persistState();
        await watchService.syncStreams();
        notifyUi({ force: true });
        return;
    }

    if (wasSelfCanceled) {
        await persistState();
        await watchService.syncStreams();
        notifyUi({ force: true });
        return;
    }

    finishJob(symbol, `${symbol} 거래량 진입 중단됨 (${status})`);
}

async function sendVolChaseModify(symbol, bestSameSide) {
    return executeChaseModify({
        lockName: 'vol-chase',
        getCurrent: () => jobs.get(symbol)?.activeOrder || null,
        modifyIdGen,
        bestSameSide,
        onChased: ({ current, price }) => {
            lastStatus = { at: Date.now(), message: `${current.symbol} 거래량 Chase: → ${price}` };
            persistState();
            notifyUi({ force: true });
        },
        onGone: (current, finalOrder) => {
            void enqueue(async () => {
                if (isTerminalOrderStatus(finalOrder?.status)) {
                    await settleTerminalVolOrder(symbol, {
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
                    await watchService.syncStreams();
                    notifyUi({ force: true });
                }
            });
        },
    });
}

async function handleKline(symbol, kline) {
    const cleanSymbol = normalizeSymbol(symbol || kline?.s);
    if (!cleanSymbol) return;
    const eventInterval = String(kline?.i || '');
    const openTime = Number(kline.t);

    for (const [orderSymbol, job] of [...jobs.entries()]) {
        const targetSignalSym = job.config.signalSymbol || job.config.symbol;
        if (targetSignalSym !== cleanSymbol || eventInterval !== job.config.interval) continue;

        const prevOpenTime = job.liveCandle?.openTime;
        job.liveCandle = {
            openTime,
            open: Number(kline.o),
            high: Number(kline.h),
            low: Number(kline.l),
            close: Number(kline.c),
            volume: Number(kline.v),
            isClosed: Boolean(kline.x),
            updatedAt: Date.now(),
        };

        const result = computeJobEvaluation(job);
        const shouldFire = !job.activeOrder && result.matched && job.triggeredOpenTime !== openTime;

        if (kline.x) {
            const nextBars = [
                ...(job.closedBars || []).filter((b) => b.openTime !== openTime),
                { openTime, volume: Number(kline.v) },
            ]
                .sort((a, b) => a.openTime - b.openTime)
                .slice(-DEFAULT_VOL_BASELINE_BARS);
            job.closedBars = nextBars;
            await persistState();
        }

        notifyUi({ force: prevOpenTime !== openTime || shouldFire || Boolean(kline.x) });

        if (shouldFire) {
            await placeVolEntryOrder(orderSymbol, openTime);
        }
    }
}

function handlePrice(symbol, prices) {
    const cleanSymbol = normalizeSymbol(symbol);
    const lastPrice = Number(prices?.LAST);
    if (!cleanSymbol || !(lastPrice > 0)) return;
    orderPrices.set(cleanSymbol, lastPrice);
    const job = jobs.get(cleanSymbol);
    if (!job || !job.config.lossOnly || !job.liveCandle) return;
    const result = computeJobEvaluation(job);
    const shouldFire = !job.activeOrder && result.matched && job.triggeredOpenTime !== job.liveCandle.openTime;
    if (shouldFire) {
        placeVolEntryOrder(cleanSymbol, job.liveCandle.openTime);
    }
}

async function handleBook(symbol, book) {
    const job = jobs.get(symbol);
    if (!job?.activeOrder) return;
    const best = job.activeOrder.side === 'BUY' ? book.bid : book.ask;
    await sendVolChaseModify(symbol, best);
}

async function handleOrderEvent(order) {
    const symbol = normalizeSymbol(order?.s);
    if (!symbol) return;
    const job = jobs.get(symbol);
    if (!job?.activeOrder) return;
    const id = String(order.i || '');
    if (job.activeOrder.orderId !== id && !isManagedVolOrder({ clientOrderId: order.c })) return;
    if (job.activeOrder.orderId !== id) return;

    if (order.p) job.activeOrder.price = String(order.p);
    if (order.z !== undefined) job.activeOrder.executedQty = String(order.z);
    if (order.X) job.activeOrder.status = order.X;

    if (isTerminalOrderStatus(order.X)) {
        await settleTerminalVolOrder(symbol, {
            orderId: id,
            status: order.X,
            executedQty: order.z ?? job.activeOrder.executedQty,
            avgPrice: order.ap,
            price: order.p ?? job.activeOrder.price,
        });
        return;
    }
    notifyUi({ force: true });
}

function handleAccountUpdate(account) {
    const parsed = parseAccountUpdatePositions(account);
    if (!parsed.length) return;
    for (const pos of parsed) {
        if (!jobs.has(pos.symbol)) continue;
        const key = positionKeyOf(pos.symbol, pos.positionSide || 'BOTH');
        if (Math.abs(Number(pos.positionAmt || 0)) > 0) {
            const prev = positions.get(key) || {};
            positions.set(key, {
                ...prev,
                symbol: pos.symbol,
                positionSide: pos.positionSide || 'BOTH',
                positionAmt: String(pos.positionAmt),
                entryPrice: String(pos.entryPrice ?? prev.entryPrice ?? '0'),
                breakEvenPrice: String(pos.breakEvenPrice ?? prev.breakEvenPrice ?? '0'),
            });
        } else {
            positions.delete(key);
        }
        const job = jobs.get(pos.symbol);
        if (job) computeJobEvaluation(job);
    }
    notifyUi();
}

async function seedJobMarketAndPosition(job) {
    const signalSym = job.config.signalSymbol || job.config.symbol;
    const [klines, posRisk, ticker] = await Promise.all([
        api.recentKlines(signalSym, job.config.interval, DEFAULT_VOL_BASELINE_BARS + 1),
        job.config.lossOnly ? api.positionRiskFresh() : Promise.resolve([]),
        job.config.lossOnly ? api.tickerPrice(job.config.symbol).catch(() => null) : Promise.resolve(null),
    ]);

    if (Number(ticker?.price) > 0) {
        orderPrices.set(job.config.symbol, Number(ticker.price));
    }

    if (Array.isArray(klines) && klines.length) {
        const last = klines[klines.length - 1];
        const closed = klines.slice(0, -1).slice(-DEFAULT_VOL_BASELINE_BARS);
        job.closedBars = closed.map((bar) => ({
            openTime: Number(bar[0]),
            volume: Number(bar[5]),
        }));
        job.liveCandle = {
            openTime: Number(last[0]),
            open: Number(last[1]),
            high: Number(last[2]),
            low: Number(last[3]),
            close: Number(last[4]),
            volume: Number(last[5]),
            isClosed: false,
            updatedAt: Date.now(),
        };
    }

    if (job.config.lossOnly && Array.isArray(posRisk)) {
        for (const p of posRisk) {
            if (String(p?.symbol || '').toUpperCase() !== job.config.symbol) continue;
            const key = positionKeyOf(job.config.symbol, p.positionSide || 'BOTH');
            if (Math.abs(Number(p.positionAmt || 0)) > 0) positions.set(key, p);
            else positions.delete(key);
        }
    }

    return computeJobEvaluation(job);
}

async function reconcileActiveJobs() {
    if (!jobs.size || !(await hasCredentials())) return;
    for (const [symbol, job] of [...jobs.entries()]) {
        if (job.activeOrder) {
            try {
                const actual = await api.orderById(symbol, job.activeOrder.orderId);
                if (!actual) {
                    job.activeOrder = null;
                } else if (isTerminalOrderStatus(actual.status)) {
                    await settleTerminalVolOrder(symbol, {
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
                }
            }
        }
        if (jobs.has(symbol)) {
            await seedJobMarketAndPosition(job).catch(() => {});
        }
    }
    await persistState();
    await watchService.syncStreams();
    notifyUi({ force: true });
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
        }
    }

    watchService.registerStreamConsumer('auto-vol', {
        wantsPrivate,
        marketStreams,
        publicStreams,
        onKline: (symbol, kline) => enqueue(() => handleKline(symbol, kline)),
        onPrice: (symbol, prices) => enqueue(() => handlePrice(symbol, prices)),
        onBook: (symbol, book) => enqueue(() => handleBook(symbol, book)),
        onOrder: (order) => enqueue(() => handleOrderEvent(order)),
        onAccount: (account) => enqueue(() => handleAccountUpdate(account)),
        onReconnect: (name) => {
            if (name === 'private' || name === 'market') {
                enqueue(() => reconcileActiveJobs());
            }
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

export async function start(rawConfig = {}) {
    await ensureReady();
    if (!(await hasCredentials())) return { kind: 'NEED_KEY' };

    const cfg = normalizeVolConfig(rawConfig);
    const symbol = normalizeSymbol(cfg.symbol);
    const signalSymbol = normalizeSymbol(cfg.signalSymbol);
    if (!symbol) return { kind: 'REJECTED', message: '유효하지 않은 심볼입니다' };
    if (!signalSymbol) return { kind: 'REJECTED', message: '유효하지 않은 기준 거래량 심볼입니다' };
    cfg.symbol = symbol;
    cfg.signalSymbol = signalSymbol;
    if (!(cfg.quantity > 0)) return { kind: 'REJECTED', message: '1회 진입 수량을 0보다 크게 입력하세요' };
    if (jobs.has(symbol)) {
        return { kind: 'REJECTED', message: `${symbol}에서 이미 거래량 감시가 실행 중입니다` };
    }

    savedConfigs[symbol] = cfg;
    await persistState();

    const [info, mode] = await Promise.all([
        api.symbolInfo(symbol),
        api.positionMode(),
    ]);
    const rules = toSymbolRules(info);
    const qtyCheck = alignEntryQuantity({ quantity: cfg.quantity, rules });
    if (!qtyCheck.ok) {
        return { kind: 'REJECTED', message: qtyCheck.reason };
    }

    const positionSide = mode === 'HEDGE' ? cfg.direction : 'BOTH';
    const job = {
        config: cfg,
        alignedQty: qtyCheck.quantity,
        positionSide,
        rules,
        executedCount: 0,
        executedQty: 0,
        triggeredOpenTime: null,
        activeOrder: null,
        closedBars: [],
        liveCandle: null,
        baseline: { avgVolume: 0, sampleCount: 0 },
        lastEval: null,
        startedAt: Date.now(),
    };

    let initialEval;
    try {
        initialEval = await seedJobMarketAndPosition(job);
    } catch (error) {
        return { kind: 'REJECTED', message: `기준 심볼(${cfg.signalSymbol}) 캔들 조회 실패: ${error?.message || '심볼을 확인하세요'}` };
    }
    if (!job.baseline?.sampleCount) {
        return { kind: 'REJECTED', message: `기준 심볼(${cfg.signalSymbol}) 캔들 데이터가 부족합니다` };
    }
    jobs.set(symbol, job);
    lastStatus = {
        at: Date.now(),
        message: `${cfg.signalSymbol} ${cfg.interval} 거래량 ${cfg.volumeMultiplier}x 감시 시작 → 주문 ${symbol} (${cfg.direction})`,
    };
    await persistState();
    await watchService.syncStreams();
    notifyUi({ force: true });

    if (initialEval.matched && job.liveCandle?.openTime) {
        enqueue(() => placeVolEntryOrder(symbol, job.liveCandle.openTime));
    }

    return {
        kind: 'VOL_STARTED',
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
            return { kind: 'VOL_STOPPED', status: status(symbol) };
        }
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
            message: `${symbol} 거래량 감시 정지 (${job.executedCount}/${job.config.maxCount}회 · 누적 ${job.executedQty} 체결 완료)${cancelWarn}`,
        };
        await persistState();
        await watchService.syncStreams();
        notifyUi({ force: true });
        return { kind: 'VOL_STOPPED', status: status(symbol) };
    });
}

export function status(symbolInput = null) {
    const symbol = normalizeSymbol(symbolInput);
    const activeJobs = [...jobs.values()].map((job) => ({
        symbol: job.config.symbol,
        config: { ...job.config },
        alignedQty: job.alignedQty,
        executedCount: job.executedCount,
        executedQty: job.executedQty,
        triggeredOpenTime: job.triggeredOpenTime,
        activeOrder: job.activeOrder ? { ...job.activeOrder } : null,
        baseline: job.baseline ? { ...job.baseline } : { avgVolume: 0, sampleCount: 0 },
        liveCandle: job.liveCandle ? { ...job.liveCandle } : null,
        lastEval: job.lastEval ? { ...job.lastEval } : null,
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
