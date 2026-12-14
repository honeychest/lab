// 거래량 급증 분할 진입(Kline Volume Spike + Maker Chase) 백그라운드 컨트롤러.

import * as api from './binance.js';
import * as exec from './execution.js';
import { hasCredentials } from './keys.js';
import * as watchService from './watch.js';
import {
    cancelOrdersSafe,
    placeGtxWithOffsets,
    reconcileTrackedOrder,
    runTrackedChaseModify,
    syncActiveOrderEvent,
} from './chase-runner.js';
import { toSymbolRules } from '../core/filters.js';
import { MutexBusyError } from '../core/mutex.js';
import {
    createModifyIdGenerator,
    createSettledOrderTracker,
    isTerminalOrderStatus,
    normalizeSymbol,
    positionKeyOf,
} from '../core/chase.js';
import { parseAccountUpdatePositions } from '../core/take-profit.js';
import { createSerialQueue } from '../core/watch.js';
import { alignEntryQuantity } from '../core/candle-order.js';
import {
    DEFAULT_VOL_BASELINE_BARS,
    VALID_VOL_CONTEXT_INTERVALS,
    buildVolOrderParams,
    computeBaselineAvgVolume,
    computeContextExtremum,
    computeMinGapTargetPrice,
    evaluateVolumeCandleSignal,
    isManagedVolOrder,
    normalizeVolConfig,
    volClientOrderId,
    volEntryPrice,
    volJobKey,
} from '../core/volume-dca.js';

const STORAGE_KEY = 'autoVolState';
const UI_NOTIFY_THROTTLE_MS = 500;
const CONTEXT_PREVIEW_TTL_MS = 8_000;

const enqueue = createSerialQueue();
const modifyIdGen = createModifyIdGenerator();
const settledOrders = createSettledOrderTracker(200);
const selfCancelingOrderIds = new Set();
const positions = new Map();
const orderPrices = new Map();
const jobs = new Map();
const contextPreviewCache = new Map();

let savedConfigs = {};
let readyPromise = null;
let onMutatedCallback = null;
let lastStatus = null;
let orderSeq = 0;
let lastUiNotifyAt = 0;

export function setOnMutated(cb) {
    onMutatedCallback = cb;
}

function notifyUi({ force = false } = {}) {
    const now = Date.now();
    if (!force && (now - lastUiNotifyAt) < UI_NOTIFY_THROTTLE_MS) return;
    lastUiNotifyAt = now;
    onMutatedCallback?.();
}

async function persistState() {
    const serializedJobs = {};
    for (const [jobKey, job] of jobs.entries()) {
        serializedJobs[jobKey] = job;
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
        if (job.config.contextInterval && job.config.contextInterval !== 'OFF' && job.config.contextInterval !== job.config.interval) {
            streams.add(`${signalSym}@kline_${job.config.contextInterval}`);
        }
        if (job.config.lossOnly || job.config.minGapVal > 0) {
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

function finishJob(jobKey, message) {
    jobs.delete(jobKey);
    lastStatus = { at: Date.now(), message };
    persistState();
    watchService.syncStreams().catch(() => {});
    notifyUi({ force: true });
}

function positionForJob(job) {
    const symbol = job.config.symbol;
    const dir = job.config.direction;
    const direct = positions.get(positionKeyOf(symbol, job.positionSide));
    if (direct) return direct;
    return [...positions.values()].find((p) => {
        if (p?.symbol !== symbol) return false;
        const amt = Number(p.positionAmt || 0);
        if (p.positionSide === dir) return true;
        if (p.positionSide === 'BOTH') return dir === 'LONG' ? amt > 0 : amt < 0;
        return false;
    }) || null;
}

function computeJobEvaluation(job) {
    const windowSize = job.config.baselineBars || DEFAULT_VOL_BASELINE_BARS;
    const openTime = job.liveCandle?.openTime ?? null;
    const { avgVolume, sampleCount } = computeBaselineAvgVolume(
        job.closedBars,
        openTime,
        windowSize,
    );
    const ctxInterval = job.config.contextInterval || 'OFF';
    let contextExtremum = null;
    if (ctxInterval !== 'OFF') {
        const useEntryBars = ctxInterval === job.config.interval;
        const ctxBars = useEntryBars ? job.closedBars : (job.contextClosedBars || []);
        const ctxExclude = useEntryBars ? openTime : (job.contextLiveOpenTime ?? null);
        contextExtremum = computeContextExtremum(ctxBars, ctxExclude, windowSize);
        job.context = {
            interval: ctxInterval,
            high: contextExtremum.high,
            low: contextExtremum.low,
            level: job.config.direction === 'LONG' ? contextExtremum.low : contextExtremum.high,
            sampleCount: contextExtremum.sampleCount,
        };
    } else {
        job.context = null;
    }

    const pos = (job.config.lossOnly || job.config.minGapVal > 0) ? positionForJob(job) : null;
    const orderPrice = orderPrices.get(job.config.symbol) ?? null;
    const result = evaluateVolumeCandleSignal({
        candle: job.liveCandle,
        avgVolume,
        sampleCount,
        contextExtremum,
        config: job.config,
        position: pos,
        orderPrice,
        executedCount: job.executedCount,
        triggeredOpenTime: job.triggeredOpenTime,
        lastFillPrice: job.lastFillPrice ?? null,
        lastFillAt: job.lastFillAt ?? null,
    });
    const gapTarget = computeMinGapTargetPrice({
        direction: job.config.direction,
        lastFillPrice: job.lastFillPrice ?? null,
        minGapVal: job.config.minGapVal ?? 0,
        minGapUnit: job.config.minGapUnit || 'PCT',
    });
    job.baseline = { avgVolume, sampleCount };
    job.lastEval = {
        matched: result.matched,
        reason: result.reason,
        metrics: result.metrics,
        gapTarget,
        at: Date.now(),
    };
    return result;
}

async function placeVolEntryOrder(jobKey, triggerOpenTime) {
    const job = jobs.get(jobKey);
    if (!job || job.activeOrder || job.triggeredOpenTime === triggerOpenTime) return;
    if (job.executedCount >= job.config.maxCount) return;
    const symbol = job.config.symbol;
    if (!(await hasCredentials())) {
        finishJob(jobKey, `${symbol} ${job.config.direction} 거래량 진입 중단: API 키가 없습니다`);
        return;
    }

    await exec.operationLock.run('vol-place', async () => {
        const latestJob = jobs.get(jobKey);
        if (!latestJob || latestJob.activeOrder || latestJob.triggeredOpenTime === triggerOpenTime) return;
        if (latestJob.executedCount >= latestJob.config.maxCount) return;

        if (latestJob.config.lossOnly || latestJob.config.minGapVal > 0) {
            const [list, ticker] = await Promise.all([
                latestJob.config.lossOnly ? api.positionRiskFresh() : Promise.resolve(null),
                api.tickerPrice(symbol).catch(() => null),
            ]);
            if (Number(ticker?.price) > 0) orderPrices.set(symbol, Number(ticker.price));
            if (Array.isArray(list)) {
                for (const p of list) {
                    if (String(p?.symbol || '').toUpperCase() === symbol) {
                        const key = positionKeyOf(symbol, p.positionSide || 'BOTH');
                        if (Math.abs(Number(p.positionAmt || 0)) > 0) positions.set(key, p);
                        else positions.delete(key);
                    }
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
            lastStatus = { at: Date.now(), message: `${symbol} ${latestJob.config.direction} 거래량 발주 실패: ${placed.reason}` };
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
            ? `[${latestJob.config.signalSymbol}→${symbol} ${latestJob.config.direction}] `
            : `${symbol} ${latestJob.config.direction} `;
        lastStatus = {
            at: Date.now(),
            message: `${signalTag}거래량 급증(${latestJob.lastEval?.metrics?.volumeRatio?.toFixed(1) || '?'}x) → ${latestJob.executedCount + 1}/${latestJob.config.maxCount}회 Chase 시작 @ ${latestJob.activeOrder.price}`,
        };
        await persistState();
        await watchService.syncStreams();
        notifyUi({ force: true });

        if (isTerminalOrderStatus(latestJob.activeOrder.status)) {
            await settleTerminalVolOrder(jobKey, {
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

async function settleTerminalVolOrder(jobKey, { orderId, status, executedQty, avgPrice, price }) {
    const id = String(orderId ?? '');
    if (settledOrders.has(id)) return;
    settledOrders.mark(id);

    const job = jobs.get(jobKey);
    if (!job) return;
    const symbol = job.config.symbol;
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
        const fillNum = Number(avgPrice) > 0 ? Number(avgPrice) : Number(price ?? active?.price ?? 0);
        if (fillNum > 0) job.lastFillPrice = fillNum;
        job.lastFillAt = Date.now();
        const fillPrice = fillNum > 0 ? String(fillNum) : '-';

        if (job.executedCount >= job.config.maxCount) {
            finishJob(jobKey, `${symbol} ${job.config.direction} 거래량 분할 진입 완료 (${job.executedCount}/${job.config.maxCount}회 · 총 ${job.executedQty} @ ~${fillPrice})`);
            return;
        }

        lastStatus = {
            at: Date.now(),
            message: `${symbol} ${job.config.direction} 거래량 ${job.executedCount}/${job.config.maxCount}회 체결 (${added} @ ${fillPrice})`,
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

    finishJob(jobKey, `${symbol} ${job.config.direction} 거래량 진입 중단됨 (${status})`);
}

async function sendVolChaseModify(jobKey, bestSameSide) {
    return runTrackedChaseModify({
        lockName: 'vol-chase',
        enqueue,
        getCurrent: () => jobs.get(jobKey)?.activeOrder || null,
        modifyIdGen,
        bestSameSide,
        onChased: ({ current, price }) => {
            lastStatus = { at: Date.now(), message: `${current.symbol} ${jobs.get(jobKey)?.config?.direction || ''} 거래량 Chase: → ${price}` };
            persistState();
            notifyUi({ force: true });
        },
        onTerminal: (current, finalOrder) => settleTerminalVolOrder(jobKey, {
            orderId: current.orderId,
            status: finalOrder.status,
            executedQty: finalOrder.executedQty ?? current.origQty,
            avgPrice: finalOrder.avgPrice,
            price: finalOrder.price ?? current.price,
        }),
        onMissing: async (current) => {
            const job = jobs.get(jobKey);
            if (job?.activeOrder?.orderId === current.orderId) {
                job.activeOrder = null;
                await persistState();
                await watchService.syncStreams();
                notifyUi({ force: true });
            }
        },
    });
}

async function handleKline(symbol, kline) {
    const cleanSymbol = normalizeSymbol(symbol || kline?.s);
    if (!cleanSymbol) return;
    const eventInterval = String(kline?.i || '');
    const openTime = Number(kline.t);

    for (const [jobKey, job] of [...jobs.entries()]) {
        const targetSignalSym = job.config.signalSymbol || job.config.symbol;
        if (targetSignalSym !== cleanSymbol) continue;
        const windowSize = job.config.baselineBars || DEFAULT_VOL_BASELINE_BARS;
        const ctxInterval = job.config.contextInterval || 'OFF';

        let updatedContext = false;
        if (ctxInterval !== 'OFF' && ctxInterval !== job.config.interval && eventInterval === ctxInterval) {
            job.contextLiveOpenTime = openTime;
            if (kline.x) {
                const nextCtxBars = [
                    ...(job.contextClosedBars || []).filter((b) => b.openTime !== openTime),
                    { openTime, high: Number(kline.h), low: Number(kline.l), volume: Number(kline.v) },
                ]
                    .sort((a, b) => a.openTime - b.openTime)
                    .slice(-windowSize);
                job.contextClosedBars = nextCtxBars;
                await persistState();
            }
            updatedContext = true;
        }

        const isEntryInterval = eventInterval === job.config.interval;
        if (!isEntryInterval && !updatedContext) continue;

        let prevOpenTime = job.liveCandle?.openTime;
        if (isEntryInterval) {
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

            if (kline.x) {
                const nextBars = [
                    ...(job.closedBars || []).filter((b) => b.openTime !== openTime),
                    { openTime, high: Number(kline.h), low: Number(kline.l), volume: Number(kline.v) },
                ]
                    .sort((a, b) => a.openTime - b.openTime)
                    .slice(-windowSize);
                job.closedBars = nextBars;
                await persistState();
            }
        }

        const result = computeJobEvaluation(job);
        const evalOpenTime = job.liveCandle?.openTime;
        const shouldFire = Boolean(job.liveCandle) && !job.activeOrder && result.matched && job.triggeredOpenTime !== evalOpenTime;

        notifyUi({ force: (isEntryInterval && prevOpenTime !== openTime) || shouldFire || Boolean(kline.x) });

        if (shouldFire && evalOpenTime) {
            await placeVolEntryOrder(jobKey, evalOpenTime);
        }
    }
}

function handlePrice(symbol, prices) {
    const cleanSymbol = normalizeSymbol(symbol);
    const lastPrice = Number(prices?.LAST);
    if (!cleanSymbol || !(lastPrice > 0)) return;
    orderPrices.set(cleanSymbol, lastPrice);
    for (const [jobKey, job] of [...jobs.entries()]) {
        if (job.config.symbol !== cleanSymbol || !(job.config.lossOnly || job.config.minGapVal > 0) || !job.liveCandle) continue;
        const result = computeJobEvaluation(job);
        const shouldFire = !job.activeOrder && result.matched && job.triggeredOpenTime !== job.liveCandle.openTime;
        if (shouldFire) {
            void enqueue(() => placeVolEntryOrder(jobKey, job.liveCandle.openTime));
        }
    }
}

async function handleBook(symbol, book) {
    for (const [jobKey, job] of [...jobs.entries()]) {
        if (job.config.symbol !== symbol || !job.activeOrder) continue;
        const best = job.activeOrder.side === 'BUY' ? book.bid : book.ask;
        await sendVolChaseModify(jobKey, best);
    }
}

async function handleOrderEvent(order) {
    const symbol = normalizeSymbol(order?.s);
    if (!symbol) return;
    const id = String(order.i || '');
    for (const [jobKey, job] of [...jobs.entries()]) {
        if (job.config.symbol !== symbol || !job.activeOrder) continue;
        if (job.activeOrder.orderId !== id) continue;

        if (syncActiveOrderEvent(job.activeOrder, order)) {
            await settleTerminalVolOrder(jobKey, {
                orderId: id,
                status: order.X,
                executedQty: order.z ?? job.activeOrder.executedQty,
                avgPrice: order.ap,
                price: order.p ?? job.activeOrder.price,
            });
            return;
        }
        notifyUi({ force: true });
        return;
    }
}

function handleAccountUpdate(account) {
    const parsed = parseAccountUpdatePositions(account);
    if (!parsed.length) return;
    const activeSymbols = new Set([...jobs.values()].map((j) => j.config.symbol));
    let dirty = false;
    for (const pos of parsed) {
        if (!activeSymbols.has(pos.symbol)) continue;
        const posSide = pos.positionSide || 'BOTH';
        const key = positionKeyOf(pos.symbol, posSide);
        const hadPos = positions.has(key);
        const nextAmt = Math.abs(Number(pos.positionAmt || 0));
        if (nextAmt > 0) {
            const prev = positions.get(key) || {};
            positions.set(key, {
                ...prev,
                symbol: pos.symbol,
                positionSide: posSide,
                positionAmt: String(pos.positionAmt),
                entryPrice: String(pos.entryPrice ?? prev.entryPrice ?? '0'),
                breakEvenPrice: String(pos.breakEvenPrice ?? prev.breakEvenPrice ?? '0'),
            });
        } else {
            positions.delete(key);
            if (hadPos) {
                for (const job of jobs.values()) {
                    if (job.config.symbol === pos.symbol && !job.activeOrder
                        && (posSide === 'BOTH' || posSide === job.config.direction)
                        && job.lastFillPrice !== null) {
                        job.lastFillPrice = null;
                        dirty = true;
                    }
                }
            }
        }
        for (const job of jobs.values()) {
            if (job.config.symbol === pos.symbol) computeJobEvaluation(job);
        }
    }
    if (dirty) void persistState();
    notifyUi();
}

function parseKlinesSnapshot(klines, windowSize = DEFAULT_VOL_BASELINE_BARS) {
    if (!Array.isArray(klines) || !klines.length) return null;
    const last = klines[klines.length - 1];
    const closed = klines.slice(0, -1).slice(-Math.max(1, windowSize));
    return {
        closedBars: closed.map((bar) => ({
            openTime: Number(bar[0]),
            high: Number(bar[2]),
            low: Number(bar[3]),
            volume: Number(bar[5]),
        })),
        liveCandle: {
            openTime: Number(last[0]),
            open: Number(last[1]),
            high: Number(last[2]),
            low: Number(last[3]),
            close: Number(last[4]),
            volume: Number(last[5]),
            isClosed: false,
            updatedAt: Date.now(),
        },
    };
}

async function seedJobMarketAndPosition(job) {
    const signalSym = job.config.signalSymbol || job.config.symbol;
    const windowSize = job.config.baselineBars || DEFAULT_VOL_BASELINE_BARS;
    const ctxInterval = job.config.contextInterval || 'OFF';
    const needsSeparateContext = ctxInterval !== 'OFF' && ctxInterval !== job.config.interval;
    const needsPosOrPrice = Boolean(job.config.lossOnly) || (job.config.minGapVal > 0);
    const [klines, contextKlines, posRisk, ticker] = await Promise.all([
        api.recentKlines(signalSym, job.config.interval, windowSize + 1),
        needsSeparateContext ? api.recentKlines(signalSym, ctxInterval, windowSize + 1) : Promise.resolve(null),
        needsPosOrPrice ? api.positionRiskFresh() : Promise.resolve([]),
        needsPosOrPrice ? api.tickerPrice(job.config.symbol).catch(() => null) : Promise.resolve(null),
    ]);

    if (Number(ticker?.price) > 0) {
        orderPrices.set(job.config.symbol, Number(ticker.price));
    }

    const parsed = parseKlinesSnapshot(klines, windowSize);
    if (parsed) {
        job.closedBars = parsed.closedBars;
        job.liveCandle = parsed.liveCandle;
    }

    if (needsSeparateContext) {
        const parsedCtx = parseKlinesSnapshot(contextKlines, windowSize);
        if (parsedCtx) {
            job.contextClosedBars = parsedCtx.closedBars;
            job.contextLiveOpenTime = parsedCtx.liveCandle.openTime;
        }
    } else {
        job.contextClosedBars = [];
        job.contextLiveOpenTime = null;
    }

    if (needsPosOrPrice && Array.isArray(posRisk)) {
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
    for (const [jobKey, job] of [...jobs.entries()]) {
        const symbol = job.config.symbol;
        if (job.activeOrder) {
            await reconcileTrackedOrder({
                symbol,
                entry: job.activeOrder,
                onTerminal: (entry, actual) => settleTerminalVolOrder(jobKey, {
                    orderId: actual.orderId ?? entry.orderId,
                    status: actual.status,
                    executedQty: actual.executedQty,
                    avgPrice: actual.avgPrice,
                    price: actual.price,
                }),
                onMissing: () => { job.activeOrder = null; },
            });
        }
        if (jobs.has(jobKey)) {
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
    savedConfigs = {};
    if (saved.configs && typeof saved.configs === 'object') {
        for (const [rawKey, cfg] of Object.entries(saved.configs)) {
            if (!cfg) continue;
            const sym = cfg.symbol || String(rawKey).split(':')[0];
            const dir = cfg.direction || (String(rawKey).split(':')[1] === 'SHORT' ? 'SHORT' : 'LONG');
            const jobKey = volJobKey(sym, dir);
            if (jobKey) savedConfigs[jobKey] = normalizeVolConfig({ ...cfg, symbol: sym, direction: dir });
        }
    }
    if (saved.jobs && typeof saved.jobs === 'object') {
        for (const [rawKey, job] of Object.entries(saved.jobs)) {
            if (!job?.config) continue;
            const sym = job.config.symbol || String(rawKey).split(':')[0];
            const dir = job.config.direction || (String(rawKey).split(':')[1] === 'SHORT' ? 'SHORT' : 'LONG');
            const jobKey = volJobKey(sym, dir);
            if (jobKey) jobs.set(jobKey, job);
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
        readyPromise = initialize().catch((error) => {
            readyPromise = null;
            throw error;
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
    const jobKey = volJobKey(symbol, cfg.direction);
    const otherDirKey = volJobKey(symbol, cfg.direction === 'LONG' ? 'SHORT' : 'LONG');
    if (jobs.has(jobKey)) {
        return { kind: 'REJECTED', message: `${symbol} ${cfg.direction} 거래량 감시가 이미 실행 중입니다` };
    }

    const [info, mode] = await Promise.all([
        api.symbolInfo(symbol),
        api.positionMode(),
    ]);
    if (mode !== 'HEDGE' && jobs.has(otherDirKey)) {
        return {
            kind: 'REJECTED',
            message: '단방향(One-Way) 모드에서는 같은 심볼의 롱/숏 동시 감시가 불가능합니다',
        };
    }
    savedConfigs[jobKey] = cfg;
    await persistState();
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
        lastFillPrice: null,
        lastFillAt: null,
        activeOrder: null,
        closedBars: [],
        contextClosedBars: [],
        contextLiveOpenTime: null,
        liveCandle: null,
        baseline: { avgVolume: 0, sampleCount: 0 },
        context: null,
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
    jobs.set(jobKey, job);
    lastStatus = {
        at: Date.now(),
        message: `${cfg.signalSymbol} ${cfg.interval} 거래량 ${cfg.volumeMultiplier}x 감시 시작 → 주문 ${symbol} (${cfg.direction})`,
    };
    await persistState();
    await watchService.syncStreams();
    notifyUi({ force: true });

    if (initialEval.matched && job.liveCandle?.openTime) {
        enqueue(() => placeVolEntryOrder(jobKey, job.liveCandle.openTime));
    }

    return {
        kind: 'VOL_STARTED',
        status: status(symbol),
    };
}

export async function updateConfig(rawConfig = {}) {
    await ensureReady();
    const cfg = normalizeVolConfig(rawConfig);
    const symbol = normalizeSymbol(cfg.symbol);
    const signalSymbol = normalizeSymbol(cfg.signalSymbol);
    if (!symbol) return { kind: 'REJECTED', message: '유효하지 않은 심볼입니다' };
    if (!signalSymbol) return { kind: 'REJECTED', message: '유효하지 않은 기준 거래량 심볼입니다' };
    cfg.symbol = symbol;
    cfg.signalSymbol = signalSymbol;
    if (!(cfg.quantity > 0)) return { kind: 'REJECTED', message: '1회 진입 수량을 0보다 크게 입력하세요' };
    const jobKey = volJobKey(symbol, cfg.direction);

    return enqueue(async () => {
        const job = jobs.get(jobKey);
        if (!job) {
            savedConfigs[jobKey] = cfg;
            await persistState();
            return { kind: 'VOL_CONFIG_UPDATED', status: status(symbol) };
        }

        const qtyCheck = alignEntryQuantity({ quantity: cfg.quantity, rules: job.rules });
        if (!qtyCheck.ok) {
            return { kind: 'REJECTED', message: qtyCheck.reason };
        }
        if (cfg.maxCount < job.executedCount) {
            return {
                kind: 'REJECTED',
                message: `이미 ${job.executedCount}회 체결되어 최대 횟수는 ${job.executedCount} 이상이어야 합니다`,
            };
        }

        const signalChanged = cfg.signalSymbol !== job.config.signalSymbol || cfg.interval !== job.config.interval;
        const windowSize = cfg.baselineBars || DEFAULT_VOL_BASELINE_BARS;
        const prevCtxInterval = job.config.contextInterval || 'OFF';
        const nextCtxInterval = cfg.contextInterval || 'OFF';
        const prevWindowSize = job.config.baselineBars || DEFAULT_VOL_BASELINE_BARS;
        const needMoreEntryBars = windowSize > prevWindowSize && windowSize > (job.closedBars?.length || 0);
        const prevNeedsPos = Boolean(job.config.lossOnly) || (job.config.minGapVal > 0);
        const nextNeedsPos = Boolean(cfg.lossOnly) || (cfg.minGapVal > 0);
        let nextClosedBars = job.closedBars;
        let nextLiveCandle = job.liveCandle;
        let nextTriggeredOpenTime = job.triggeredOpenTime;
        let nextCtxBars = job.contextClosedBars || [];
        let nextCtxLiveOpenTime = job.contextLiveOpenTime ?? null;

        if (signalChanged || needMoreEntryBars) {
            if (!(await hasCredentials())) return { kind: 'NEED_KEY' };
            let klines;
            try {
                klines = await api.recentKlines(cfg.signalSymbol, cfg.interval, windowSize + 1);
            } catch (error) {
                return {
                    kind: 'REJECTED',
                    message: `기준 심볼(${cfg.signalSymbol}) 캔들 조회 실패: ${error?.message || '심볼을 확인하세요'}`,
                };
            }
            const parsed = parseKlinesSnapshot(klines, windowSize);
            if (!parsed || klines.length < 2) {
                return { kind: 'REJECTED', message: `기준 심볼(${cfg.signalSymbol}) 캔들 데이터가 부족합니다` };
            }
            nextClosedBars = parsed.closedBars;
            nextLiveCandle = parsed.liveCandle;
            if (signalChanged) nextTriggeredOpenTime = null;
        } else if ((nextClosedBars?.length || 0) > windowSize) {
            nextClosedBars = nextClosedBars.slice(-windowSize);
        }

        const needsSeparateCtx = nextCtxInterval !== 'OFF' && nextCtxInterval !== cfg.interval;
        const ctxChanged = nextCtxInterval !== prevCtxInterval || signalChanged || (windowSize > prevWindowSize && windowSize > nextCtxBars.length);
        if (needsSeparateCtx && ctxChanged) {
            try {
                const ctxKlines = await api.recentKlines(cfg.signalSymbol, nextCtxInterval, windowSize + 1);
                const parsedCtx = parseKlinesSnapshot(ctxKlines, windowSize);
                if (parsedCtx) {
                    nextCtxBars = parsedCtx.closedBars;
                    nextCtxLiveOpenTime = parsedCtx.liveCandle.openTime;
                }
            } catch (error) {
                return {
                    kind: 'REJECTED',
                    message: `기준봉(${nextCtxInterval}) 조회 실패: ${error?.message || '심볼을 확인하세요'}`,
                };
            }
        } else if (!needsSeparateCtx) {
            nextCtxBars = [];
            nextCtxLiveOpenTime = null;
        } else if (nextCtxBars.length > windowSize) {
            nextCtxBars = nextCtxBars.slice(-windowSize);
        }

        if (nextNeedsPos && !prevNeedsPos) {
            const [posRisk, ticker] = await Promise.all([
                api.positionRiskFresh().catch(() => null),
                api.tickerPrice(symbol).catch(() => null),
            ]);
            if (Number(ticker?.price) > 0) orderPrices.set(symbol, Number(ticker.price));
            if (Array.isArray(posRisk)) {
                for (const p of posRisk) {
                    if (String(p?.symbol || '').toUpperCase() !== symbol) continue;
                    const key = positionKeyOf(symbol, p.positionSide || 'BOTH');
                    if (Math.abs(Number(p.positionAmt || 0)) > 0) positions.set(key, p);
                    else positions.delete(key);
                }
            }
        }

        savedConfigs[jobKey] = cfg;
        job.config = cfg;
        job.alignedQty = qtyCheck.quantity;
        job.closedBars = nextClosedBars;
        job.liveCandle = nextLiveCandle;
        job.triggeredOpenTime = nextTriggeredOpenTime;
        job.contextClosedBars = nextCtxBars;
        job.contextLiveOpenTime = nextCtxLiveOpenTime;

        const evalResult = computeJobEvaluation(job);
        if (!job.activeOrder && job.executedCount >= job.config.maxCount) {
            finishJob(jobKey, `${symbol} ${cfg.direction} 거래량 분할 진입 완료 (${job.executedCount}/${job.config.maxCount}회 · 총 ${job.executedQty})`);
            return { kind: 'VOL_CONFIG_UPDATED', status: status(symbol) };
        }

        const unitText = cfg.moveUnit === 'USD' ? '$' : '%';
        lastStatus = {
            at: Date.now(),
            message: `${symbol} ${cfg.direction} 감시 설정 변경 (${cfg.signalSymbol} ${cfg.interval} · ${windowSize}봉 · ${cfg.volumeMultiplier}x · ${cfg.moveThreshold}${unitText} · 최대 ${cfg.maxCount}회)`,
        };
        await persistState();
        if (signalChanged || prevCtxInterval !== nextCtxInterval || prevNeedsPos !== nextNeedsPos) {
            await watchService.syncStreams();
        }
        notifyUi({ force: true });

        if (!job.activeOrder && evalResult.matched && job.liveCandle?.openTime) {
            void enqueue(() => placeVolEntryOrder(jobKey, job.liveCandle.openTime));
        }
        return { kind: 'VOL_CONFIG_UPDATED', status: status(symbol) };
    });
}

export async function stop(symbolOrInput, directionInput = null) {
    await ensureReady();
    const rawSym = typeof symbolOrInput === 'object' && symbolOrInput !== null
        ? symbolOrInput.symbol
        : symbolOrInput;
    const rawDir = typeof symbolOrInput === 'object' && symbolOrInput !== null
        ? symbolOrInput.direction
        : directionInput;
    const symbol = normalizeSymbol(rawSym);
    if (!symbol) return { kind: 'REJECTED', message: '유효하지 않은 심볼입니다' };
    const cleanDir = rawDir ? (String(rawDir).toUpperCase() === 'SHORT' ? 'SHORT' : 'LONG') : null;

    return enqueue(async () => {
        const targetKeys = cleanDir
            ? [volJobKey(symbol, cleanDir)]
            : [...jobs.keys()].filter((k) => jobs.get(k)?.config?.symbol === symbol);
        const stoppedLabels = [];
        const cancelWarns = [];
        for (const jobKey of targetKeys) {
            const job = jobs.get(jobKey);
            if (!job) continue;
            const active = job.activeOrder;
            jobs.delete(jobKey);
            if (active?.orderId) {
                selfCancelingOrderIds.add(active.orderId);
                try {
                    await cancelOrdersSafe(symbol, [active]);
                } catch (error) {
                    cancelWarns.push(error?.message || '오류');
                }
            }
            stoppedLabels.push(`${job.config.direction}(${job.executedCount}/${job.config.maxCount}회 · 누적 ${job.executedQty})`);
        }
        if (!stoppedLabels.length) {
            return { kind: 'VOL_STOPPED', status: status(symbol) };
        }
        const warnText = cancelWarns.length ? ` (미체결 취소 실패: ${cancelWarns.join(', ')})` : '';
        lastStatus = {
            at: Date.now(),
            message: `${symbol} ${stoppedLabels.join(' · ')} 거래량 감시 정지 완료${warnText}`,
        };
        await persistState();
        await watchService.syncStreams();
        notifyUi({ force: true });
        return { kind: 'VOL_STOPPED', status: status(symbol) };
    });
}

export function status(symbolInput = null) {
    const symbol = normalizeSymbol(symbolInput);
    const activeJobs = [...jobs.entries()].map(([jobKey, job]) => ({
        key: jobKey,
        symbol: job.config.symbol,
        direction: job.config.direction,
        config: { ...job.config },
        alignedQty: job.alignedQty,
        executedCount: job.executedCount,
        executedQty: job.executedQty,
        triggeredOpenTime: job.triggeredOpenTime,
        lastFillPrice: job.lastFillPrice ?? null,
        lastFillAt: job.lastFillAt ?? null,
        activeOrder: job.activeOrder ? { ...job.activeOrder } : null,
        baseline: job.baseline ? { ...job.baseline } : { avgVolume: 0, sampleCount: 0 },
        context: job.context ? { ...job.context } : null,
        liveCandle: job.liveCandle ? { ...job.liveCandle } : null,
        lastEval: job.lastEval ? { ...job.lastEval } : null,
        startedAt: job.startedAt,
    }));
    const currentJobs = {
        LONG: symbol ? (activeJobs.find((j) => j.symbol === symbol && j.direction === 'LONG') || null) : null,
        SHORT: symbol ? (activeJobs.find((j) => j.symbol === symbol && j.direction === 'SHORT') || null) : null,
    };
    const savedConfigsByDir = {
        LONG: symbol && savedConfigs[`${symbol}:LONG`] ? { ...savedConfigs[`${symbol}:LONG`] } : null,
        SHORT: symbol && savedConfigs[`${symbol}:SHORT`] ? { ...savedConfigs[`${symbol}:SHORT`] } : null,
    };
    return {
        activeJobs,
        currentJobs,
        savedConfigsByDir,
        currentJob: currentJobs.LONG || currentJobs.SHORT || null,
        savedConfig: savedConfigsByDir.LONG || savedConfigsByDir.SHORT || null,
        lastStatus,
    };
}

export async function previewContext({ signalSymbol, interval, baselineBars } = {}) {
    const cleanSym = normalizeSymbol(signalSymbol);
    const cleanInterval = String(interval || '').trim().toLowerCase();
    if (!cleanSym || !VALID_VOL_CONTEXT_INTERVALS.includes(cleanInterval) || cleanInterval === 'OFF') {
        return null;
    }
    const windowSize = Math.min(200, Math.max(1, Math.round(Number(baselineBars) || DEFAULT_VOL_BASELINE_BARS)));
    const cacheKey = `${cleanSym}:${cleanInterval}:${windowSize}`;
    const cached = contextPreviewCache.get(cacheKey);
    if (cached && Date.now() - cached.at < CONTEXT_PREVIEW_TTL_MS) {
        return cached.value;
    }
    try {
        const klines = await api.recentKlines(cleanSym, cleanInterval, windowSize + 1);
        const parsed = parseKlinesSnapshot(klines, windowSize);
        if (!parsed) return null;
        const extremum = computeContextExtremum(parsed.closedBars, parsed.liveCandle.openTime, windowSize);
        const value = {
            symbol: cleanSym,
            interval: cleanInterval,
            requestedBars: windowSize,
            baselineBars: extremum.sampleCount || windowSize,
            high: extremum.high,
            low: extremum.low,
            close: parsed.liveCandle.close,
            sampleCount: extremum.sampleCount,
        };
        contextPreviewCache.set(cacheKey, { at: Date.now(), value });
        return value;
    } catch {
        return null;
    }
}
