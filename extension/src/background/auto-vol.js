// 거래량 급증 분할 진입(Kline Volume Spike + Maker Chase) 백그라운드 컨트롤러.

import * as api from './binance.js';
import * as exec from './execution.js';
import { hasCredentials } from './keys.js';
import * as positionGuard from './position-guard.js';
import * as watchService from './watch.js';
import {
    cancelOrdersSafe,
    createKeyedChaseHelper,
    placeGtxWithOffsets,
    reconcileTrackedOrder,
    syncActiveOrderEvent,
} from './chase-runner.js';
import { createPersistedStore } from './storage-state.js';
import { toSymbolRules } from '../core/filters.js';
import { MutexBusyError } from '../core/mutex.js';
import {
    createModifyIdGenerator,
    createSettledOrderTracker,
    isTerminalOrderStatus,
    normalizeSymbol,
    positionKeyOf,
    resolvePositionDirection,
} from '../core/chase.js';
import { parseAccountUpdatePositions } from '../core/take-profit.js';
import { createSerialQueue } from '../core/watch.js';
import {
    DEFAULT_VOL_BASELINE_BARS,
    MAX_VOL_BASELINE_BARS,
    VALID_VOL_CONTEXT_INTERVALS,
    alignEntryQuantity,
    buildMirroredOppositeConfig,
    buildVolOrderParams,
    computeBaselineAvgVolume,
    computeContextExtremum,
    computeMinGapTargetPrice,
    computeVolStepQuantity,
    computeVolStepTotals,
    entryHistoryBarLimit,
    evaluateVolCandleTrigger,
    isManagedVolOrder,
    normalizeVolConfig,
    volClientOrderId,
    volEntryPrice,
    volJobKey,
} from '../core/volume-dca.js';

const STORAGE_KEY = 'autoVolState';
const UI_NOTIFY_THROTTLE_MS = 500;
const CONTEXT_PREVIEW_TTL_MS = 8_000;
const GUARD_COOLDOWN_MS = 10_000;
const STALE_ORDER_RECONCILE_MS = 10_000;
const CLOSE_RECONCILE_MS = 60_000;
const RECENT_FILL_CLOSE_GRACE_MS = 3_000;

const enqueue = createSerialQueue();
const modifyIdGen = createModifyIdGenerator();
const settledOrders = createSettledOrderTracker(200);
const selfCancelingOrderIds = new Set();
const positions = new Map();
const orderPrices = new Map();
const jobs = new Map();
const contextPreviewCache = new Map();
const guardBlockedUntil = new Map();
const orderReconcileAt = new Map();
const positionReconcileAt = new Map();
const symbolStatuses = new Map();

let savedConfigs = {};
let onMutatedCallback = null;
let lastStatus = null;
let orderSeq = 0;
let lastUiNotifyAt = 0;

function setJobStatus(symbol, message, job = null) {
    const at = Date.now();
    lastStatus = { at, message };
    if (symbol) symbolStatuses.set(symbol, { at, message });
    if (job) {
        job.lastStatusMessage = message;
        job.lastStatusAt = at;
    }
}

export function setOnMutated(cb) {
    onMutatedCallback = cb;
}

function notifyUi({ force = false } = {}) {
    const now = Date.now();
    if (!force && (now - lastUiNotifyAt) < UI_NOTIFY_THROTTLE_MS) return;
    lastUiNotifyAt = now;
    onMutatedCallback?.();
}

const store = createPersistedStore(STORAGE_KEY, {
    onLoad: (saved) => {
        const data = saved || {};
        savedConfigs = {};
        if (data.configs && typeof data.configs === 'object') {
            for (const [rawKey, cfg] of Object.entries(data.configs)) {
                if (!cfg) continue;
                const sym = cfg.symbol || String(rawKey).split(':')[0];
                const dir = cfg.direction || (String(rawKey).split(':')[1] === 'SHORT' ? 'SHORT' : 'LONG');
                const jobKey = volJobKey(sym, dir);
                if (jobKey) savedConfigs[jobKey] = normalizeVolConfig({ ...cfg, symbol: sym, direction: dir });
            }
        }
        if (data.jobs && typeof data.jobs === 'object') {
            for (const [rawKey, job] of Object.entries(data.jobs)) {
                if (!job?.config) continue;
                const sym = job.config.symbol || String(rawKey).split(':')[0];
                const dir = job.config.direction || (String(rawKey).split(':')[1] === 'SHORT' ? 'SHORT' : 'LONG');
                const jobKey = volJobKey(sym, dir);
                if (jobKey) {
                    job.config = normalizeVolConfig({ ...job.config, symbol: sym, direction: dir });
                    delete job.reboundState;
                    delete job.reboundPending;
                    jobs.set(jobKey, job);
                }
            }
        }

        watchService.registerStreamConsumer('auto-vol', {
            wantsPrivate,
            marketStreams,
            publicStreams,
            onKline: (symbol, kline) => enqueue(() => handleKline(symbol, kline)),
            onPrice: (symbol, prices) => enqueue(() => handlePrice(symbol, prices)),
            onBook: (symbol, book) => chaseHelper.dispatchBook(symbol, book),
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
    },
    getSnapshot: () => {
        const serializedJobs = {};
        for (const [jobKey, job] of jobs.entries()) {
            serializedJobs[jobKey] = job;
        }
        return {
            configs: savedConfigs,
            jobs: serializedJobs,
        };
    },
});

function persistState() {
    return store.persist();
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
        if (job.config.flashVal > 0) {
            streams.add(`${signalSym}@aggTrade`);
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

function clearSymbolPositionReconcileIfIdle(symbol) {
    for (const job of jobs.values()) {
        if (job?.config?.symbol === symbol) return;
    }
    positionReconcileAt.delete(symbol);
}

function finishJob(jobKey, message) {
    const prevSym = jobs.get(jobKey)?.config?.symbol;
    jobs.delete(jobKey);
    guardBlockedUntil.delete(jobKey);
    orderReconcileAt.delete(jobKey);
    if (prevSym) clearSymbolPositionReconcileIfIdle(prevSym);
    setJobStatus(prevSym, message);
    persistState();
    watchService.syncStreams().catch(() => {});
    notifyUi({ force: true });
}

function directionMatchesClose(jobDir, posSide, prevDir = null) {
    if (posSide === 'LONG' || posSide === 'SHORT') return posSide === jobDir;
    if (prevDir === 'LONG' || prevDir === 'SHORT') return prevDir === jobDir;
    return true;
}

function clearPositionStateForClose(symbol, posSide = 'BOTH', prevDir = null) {
    let dirty = false;
    const resetMessages = [];
    for (const [jk, job] of jobs.entries()) {
        if (job.config.symbol !== symbol) continue;
        if (!directionMatchesClose(job.config.direction, posSide, prevDir)) continue;
        guardBlockedUntil.delete(jk);
        if (job.activeOrder) continue;
        const hadCycleState = job.executedCount > 0
            || job.executedQty > 0
            || job.lastFillPrice !== null
            || job.lastFillAt !== null;
        if (!hadCycleState) continue;
        const prevCount = job.executedCount;
        job.executedCount = 0;
        job.executedQty = 0;
        job.lastFillPrice = null;
        job.lastFillAt = null;
        job.flashTriggeredOpenTime = null;
        job.flashRefPrice = null;
        job.signalRefPrice = null;
        computeJobEvaluation(job);
        if (prevCount > 0) {
            const msg = `${symbol} ${job.config.direction} 포지션 청산 → 횟수 0/${job.config.maxCount} 초기화`;
            setJobStatus(symbol, msg, job);
            resetMessages.push(msg);
        }
        dirty = true;
    }
    if (resetMessages.length > 1) {
        lastStatus = { at: Date.now(), message: resetMessages.join(' · ') };
        symbolStatuses.set(symbol, lastStatus);
    }
    return dirty;
}

function syncSymbolPositionsFromRisk(symbol, list) {
    if (!Array.isArray(list)) return;
    const seenKeys = new Set();
    const seenDirs = new Set();
    for (const p of list) {
        if (String(p?.symbol || '').toUpperCase() !== symbol) continue;
        const posSide = p.positionSide || 'BOTH';
        const key = positionKeyOf(symbol, posSide);
        if (Math.abs(Number(p.positionAmt || 0)) > 0) {
            positions.set(key, p);
            seenKeys.add(key);
            const dir = resolvePositionDirection(p);
            if (dir) seenDirs.add(dir);
        } else {
            positions.delete(key);
        }
    }
    let dirty = false;
    const closedDirs = new Set();
    for (const [existingKey, existingPos] of [...positions.entries()]) {
        if (existingPos?.symbol !== symbol && !existingKey.startsWith(`${symbol}:`)) continue;
        if (seenKeys.has(existingKey)) continue;
        positions.delete(existingKey);
        const existingSide = existingPos?.positionSide || existingKey.split(':')[1] || 'BOTH';
        const existingDir = resolvePositionDirection(existingPos);
        if (existingDir) closedDirs.add(existingDir);
        else closedDirs.add('BOTH');
        if (clearPositionStateForClose(symbol, existingSide, existingDir)) dirty = true;
    }
    // 재시작·오프라인 청산 등으로 인메모리 positions가 비어 있던 경우에도, 마지막 체결 후 유예시간이 지났으면 초기화를 복구한다.
    const now = Date.now();
    for (const job of jobs.values()) {
        if (job.config.symbol !== symbol || job.activeOrder || !(job.executedCount > 0)) continue;
        const dir = job.config.direction;
        if (seenDirs.has(dir) || closedDirs.has(dir) || closedDirs.has('BOTH')) continue;
        if ((now - (job.lastFillAt || 0)) >= RECENT_FILL_CLOSE_GRACE_MS) {
            if (clearPositionStateForClose(symbol, dir, dir)) dirty = true;
        }
    }
    if (dirty) {
        void persistState();
        notifyUi({ force: true });
    }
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

function computeJobEvaluation(job, { isClosed = false } = {}) {
    const volumeWindow = job.config.baselineBars || DEFAULT_VOL_BASELINE_BARS;
    const contextWindow = job.config.contextBars || volumeWindow;
    const openTime = job.liveCandle?.openTime ?? null;
    const { avgVolume, sampleCount } = computeBaselineAvgVolume(
        job.closedBars,
        openTime,
        volumeWindow,
    );
    const ctxInterval = job.config.contextInterval || 'OFF';
    let contextExtremum = null;
    if (ctxInterval !== 'OFF') {
        const useEntryBars = ctxInterval === job.config.interval;
        const ctxBars = useEntryBars ? job.closedBars : (job.contextClosedBars || []);
        const ctxExclude = useEntryBars ? openTime : (job.contextLiveOpenTime ?? null);
        contextExtremum = computeContextExtremum(ctxBars, ctxExclude, contextWindow);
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
    const result = evaluateVolCandleTrigger({
        candle: job.liveCandle,
        avgVolume,
        sampleCount,
        contextExtremum,
        config: job.config,
        position: pos,
        orderPrice,
        executedCount: job.executedCount,
        triggeredOpenTime: job.triggeredOpenTime,
        signalRefPrice: job.signalRefPrice ?? null,
        flashTriggeredOpenTime: job.flashTriggeredOpenTime ?? null,
        flashRefPrice: job.flashRefPrice ?? null,
        lastFillPrice: job.lastFillPrice ?? null,
        isClosed,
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
        kind: result.kind || null,
        waitClose: Boolean(result.waitClose),
        reason: result.reason,
        metrics: result.metrics,
        gapTarget,
        flashRefPrice: job.flashTriggeredOpenTime === openTime ? (job.flashRefPrice ?? null) : null,
        at: Date.now(),
    };
    return result;
}

async function placeVolEntryOrder(jobKey, triggerOpenTime, triggerKind = 'SIGNAL') {
    const isFlash = triggerKind === 'FLASH';
    const job = jobs.get(jobKey);
    const alreadySlotDone = isFlash
        ? job?.flashTriggeredOpenTime === triggerOpenTime
        : job?.triggeredOpenTime === triggerOpenTime;
    if (!job || job.activeOrder || alreadySlotDone) return;
    if (job.executedCount >= job.config.maxCount) return;
    const guardUntil = guardBlockedUntil.get(jobKey) || 0;
    if (guardUntil > Date.now()) return;
    const symbol = job.config.symbol;
    if (!(await hasCredentials())) {
        finishJob(jobKey, `${symbol} ${job.config.direction} 거래량 진입 중단: API 키가 없습니다`);
        return;
    }

    await exec.operationLock.run('vol-place', async () => {
        const latestJob = jobs.get(jobKey);
        const slotDone = isFlash
            ? latestJob?.flashTriggeredOpenTime === triggerOpenTime
            : latestJob?.triggeredOpenTime === triggerOpenTime;
        if (!latestJob || latestJob.activeOrder || slotDone) return;
        if (latestJob.executedCount >= latestJob.config.maxCount) return;
        if ((guardBlockedUntil.get(jobKey) || 0) > Date.now()) return;

        await positionGuard.ensureReady();
        const guardEnabled = positionGuard.getConfig().maxPositionUsd > 0;
        let freshPositions = null;

        if (latestJob.config.lossOnly || latestJob.config.minGapVal > 0 || guardEnabled) {
            const [list, ticker] = await Promise.all([
                (latestJob.config.lossOnly || guardEnabled) ? api.positionRiskFresh() : Promise.resolve(null),
                api.tickerPrice(symbol).catch(() => null),
            ]);
            if (Number(ticker?.price) > 0) orderPrices.set(symbol, Number(ticker.price));
            if (Array.isArray(list)) {
                freshPositions = list;
                syncSymbolPositionsFromRisk(symbol, list);
            }
            const recheck = computeJobEvaluation(latestJob, { isClosed: Boolean(latestJob.liveCandle?.isClosed) });
            if (!recheck.matched) {
                notifyUi({ force: true });
                return;
            }
        }

        const qtyStep = computeVolStepQuantity({
            baseQty: latestJob.config.quantity,
            executedCount: latestJob.executedCount,
            stepPct: latestJob.config.stepPct,
            rules: latestJob.rules,
        });
        if (!qtyStep.ok) {
            setJobStatus(symbol, `${symbol} ${latestJob.config.direction} 거래량 발주 실패: ${qtyStep.reason}`, latestJob);
            notifyUi({ force: true });
            return;
        }
        const entryQty = qtyStep.quantity;

        if (guardEnabled) {
            const refOrderPrice = orderPrices.get(symbol) || latestJob.liveCandle?.close || 0;
            const guardCheck = await positionGuard.checkAutoBuyGuard({
                positions: freshPositions,
                orderSymbol: symbol,
                orderDirection: latestJob.config.direction,
                orderQty: entryQty,
                orderPrice: refOrderPrice,
            });
            if (!guardCheck.allowed) {
                guardBlockedUntil.set(jobKey, Date.now() + GUARD_COOLDOWN_MS);
                latestJob.lastEval = {
                    ...(latestJob.lastEval || {}),
                    matched: false,
                    reason: guardCheck.reason,
                    at: Date.now(),
                };
                setJobStatus(symbol, `${symbol} ${latestJob.config.direction} 거래량 진입 차단: ${guardCheck.reason}`, latestJob);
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
                    quantity: entryQty,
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
            setJobStatus(symbol, `${symbol} ${latestJob.config.direction} 거래량 발주 실패: ${placed.reason}`, latestJob);
            if (isFlash) latestJob.flashTriggeredOpenTime = triggerOpenTime;
            else latestJob.triggeredOpenTime = triggerOpenTime;
            await persistState();
            notifyUi({ force: true });
            return;
        }

        const signalPriceAtTrigger = Number(latestJob.liveCandle?.close) > 0 ? Number(latestJob.liveCandle.close) : null;
        const orderPriceAtTrigger = Number(placed.order.price || placed.price) > 0 ? Number(placed.order.price || placed.price) : null;
        if (isFlash) {
            latestJob.flashTriggeredOpenTime = triggerOpenTime;
            latestJob.flashRefPrice = (latestJob.config.signalSymbol === symbol && orderPriceAtTrigger)
                ? orderPriceAtTrigger
                : signalPriceAtTrigger;
        } else {
            latestJob.triggeredOpenTime = triggerOpenTime;
            latestJob.signalRefPrice = (latestJob.config.signalSymbol === symbol && orderPriceAtTrigger)
                ? orderPriceAtTrigger
                : signalPriceAtTrigger;
        }
        latestJob.activeOrder = {
            orderId: String(placed.order.orderId),
            clientOrderId: placed.order.clientOrderId || '',
            triggerKind,
            openTime: triggerOpenTime,
            symbol,
            side: placed.orderSide,
            positionSide: latestJob.positionSide,
            type: placed.order.type || 'LIMIT',
            price: String(placed.order.price || placed.price),
            origQty: String(placed.order.origQty || latestJob.alignedQty),
            executedQty: String(placed.order.executedQty ?? '0'),
            status: placed.order.status || 'NEW',
            placedAt: Date.now(),
            modifyTimes: [],
            expectedAmendments: [],
        };
        orderReconcileAt.set(jobKey, Date.now());
        api.clearAccountCache();
        const signalTag = latestJob.config.signalSymbol && latestJob.config.signalSymbol !== symbol
            ? `[${latestJob.config.signalSymbol}→${symbol} ${latestJob.config.direction}] `
            : `${symbol} ${latestJob.config.direction} `;
        const triggerBadge = isFlash
            ? `피뢰침 급변(${Math.abs(latestJob.lastEval?.metrics?.pct || 0).toFixed(2)}%)`
            : `거래량 급증(${latestJob.lastEval?.metrics?.volumeRatio?.toFixed(1) || '?'}x)`;
        setJobStatus(
            symbol,
            `${signalTag}${triggerBadge} → ${latestJob.executedCount + 1}/${latestJob.config.maxCount}회 Chase 시작 @ ${latestJob.activeOrder.price}`,
            latestJob,
        );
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
        setJobStatus(symbol, `${symbol} 거래량 주문 오류: ${error?.message || '실패'}`, jobs.get(jobKey) || null);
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
    orderReconcileAt.delete(jobKey);

    const filledQty = Number(executedQty ?? active?.executedQty ?? 0);
    if (status === 'FILLED' || (Number.isFinite(filledQty) && filledQty > 0)) {
        const added = Number.isFinite(filledQty) && filledQty > 0
            ? filledQty
            : Number(active?.origQty || 0);
        job.executedCount += 1;
        job.executedQty = Number((Number(job.executedQty || 0) + added).toFixed(12));
        api.clearAccountCache();
        const fillNum = Number(avgPrice) > 0 ? Number(avgPrice) : Number(price ?? active?.price ?? 0);
        if (fillNum > 0) {
            job.lastFillPrice = fillNum;
            if (active?.triggerKind === 'FLASH' && active?.openTime === job.flashTriggeredOpenTime && job.config.signalSymbol === symbol) {
                job.flashRefPrice = fillNum;
            }
            if (active?.triggerKind !== 'FLASH' && active?.openTime === job.triggeredOpenTime && job.config.signalSymbol === symbol) {
                job.signalRefPrice = fillNum;
            }
        }
        job.lastFillAt = Date.now();
        const fillPrice = fillNum > 0 ? String(fillNum) : '-';

        if (job.executedCount >= job.config.maxCount) {
            computeJobEvaluation(job);
            setJobStatus(
                symbol,
                `${symbol} ${job.config.direction} 최대 ${job.executedCount}/${job.config.maxCount}회 도달 (총 ${job.executedQty} @ ~${fillPrice} · 청산 시 0 초기화)`,
                job,
            );
            await persistState();
            await watchService.syncStreams();
            notifyUi({ force: true });
            return;
        }

        setJobStatus(
            symbol,
            `${symbol} ${job.config.direction} 거래량 ${job.executedCount}/${job.config.maxCount}회 체결 (${added} @ ${fillPrice})`,
            job,
        );
        await persistState();
        await watchService.syncStreams();
        notifyUi({ force: true });
        return;
    }

    if (!wasSelfCanceled) {
        if (active?.triggerKind === 'FLASH' && active?.openTime === job.flashTriggeredOpenTime) {
            job.flashRefPrice = null;
        }
        setJobStatus(symbol, `${symbol} ${job.config.direction} 직전 주문 종료 (${status || 'ENDED'}) → 감시 유지`, job);
    }
    await persistState();
    await watchService.syncStreams();
    notifyUi({ force: true });
}

const chaseHelper = createKeyedChaseHelper({
    getActive: (jobKey) => jobs.get(jobKey)?.activeOrder || null,
    deleteActive: (jobKey) => {
        const job = jobs.get(jobKey);
        if (job) job.activeOrder = null;
    },
    listActive: () => [...jobs.entries()]
        .filter(([, job]) => Boolean(job?.activeOrder))
        .map(([jobKey, job]) => [jobKey, job.activeOrder]),
    selfCancelingOrderIds,
    modifyIdGen,
    enqueue,
    chaseLockName: 'vol-chase',
    abortLockName: 'vol-abort',
    syncStreams: () => watchService.syncStreams(),
    onChased: (jobKey, { current, price }) => {
        const job = jobs.get(jobKey);
        setJobStatus(current.symbol, `${current.symbol} ${job?.config?.direction || ''} 거래량 Chase: → ${price}`, job);
        persistState();
        notifyUi({ force: true });
    },
    onTerminal: (jobKey, current, finalOrder) => settleTerminalVolOrder(jobKey, {
        orderId: current.orderId,
        status: finalOrder.status,
        executedQty: finalOrder.executedQty ?? current.origQty,
        avgPrice: finalOrder.avgPrice,
        price: finalOrder.price ?? current.price,
    }),
    onMissing: async (jobKey) => {
        orderReconcileAt.delete(jobKey);
        await persistState();
        notifyUi({ force: true });
    },
});

async function handleKline(symbol, kline) {
    const cleanSymbol = normalizeSymbol(symbol || kline?.s);
    if (!cleanSymbol) return;
    const eventInterval = String(kline?.i || '');
    const openTime = Number(kline.t);

    for (const [jobKey, job] of [...jobs.entries()]) {
        const targetSignalSym = job.config.signalSymbol || job.config.symbol;
        if (targetSignalSym !== cleanSymbol) continue;
        const entryBarLimit = entryHistoryBarLimit(job.config);
        const ctxWindowSize = job.config.contextBars || job.config.baselineBars || DEFAULT_VOL_BASELINE_BARS;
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
                    .slice(-ctxWindowSize);
                job.contextClosedBars = nextCtxBars;
                await persistState();
            }
            updatedContext = true;
        }

        const isEntryInterval = eventInterval === job.config.interval;
        if (!isEntryInterval && !updatedContext) continue;

        let prevOpenTime = job.liveCandle?.openTime;
        if (isEntryInterval) {
            if (prevOpenTime !== openTime) {
                job.flashRefPrice = null;
                job.signalRefPrice = null;
            }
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
                    .slice(-entryBarLimit);
                job.closedBars = nextBars;
                await persistState();
            }
        }

        const result = computeJobEvaluation(job, { isClosed: Boolean(isEntryInterval && kline.x) });
        const evalOpenTime = job.liveCandle?.openTime;
        const triggerKind = result.kind || 'SIGNAL';
        const slotOpen = triggerKind === 'FLASH'
            ? job.flashTriggeredOpenTime !== evalOpenTime
            : job.triggeredOpenTime !== evalOpenTime;
        const shouldFire = Boolean(job.liveCandle) && !job.activeOrder && result.matched && slotOpen;

        if (job.activeOrder) {
            const lastCheckAt = Math.max(job.activeOrder.placedAt || 0, orderReconcileAt.get(jobKey) || 0);
            if (Date.now() - lastCheckAt >= STALE_ORDER_RECONCILE_MS) {
                orderReconcileAt.set(jobKey, Date.now());
                void enqueue(() => reconcileSingleActiveOrder(jobKey));
            }
        } else if (isEntryInterval && kline.x && job.executedCount >= job.config.maxCount) {
            const lastPosCheck = positionReconcileAt.get(job.config.symbol) || 0;
            if (Date.now() - lastPosCheck >= CLOSE_RECONCILE_MS) {
                positionReconcileAt.set(job.config.symbol, Date.now());
                void enqueue(() => reconcileClosedCycle(job.config.symbol));
            }
        }

        notifyUi({ force: (isEntryInterval && prevOpenTime !== openTime) || shouldFire || Boolean(kline.x) });

        if (shouldFire && evalOpenTime) {
            await placeVolEntryOrder(jobKey, evalOpenTime, triggerKind);
        }
    }
}

async function reconcileClosedCycle(symbol) {
    if (!symbol || !(await hasCredentials())) return;
    const list = await api.positionRiskFresh().catch(() => null);
    if (Array.isArray(list)) {
        syncSymbolPositionsFromRisk(symbol, list);
    }
}

async function reconcileSingleActiveOrder(jobKey) {
    const job = jobs.get(jobKey);
    if (!job?.activeOrder) return;
    const symbol = job.config.symbol;
    const prevOrderId = job.activeOrder.orderId;
    const settled = await reconcileTrackedOrder({
        symbol,
        entry: job.activeOrder,
        onTerminal: (entry, actual) => settleTerminalVolOrder(jobKey, {
            orderId: actual.orderId ?? entry.orderId,
            status: actual.status,
            executedQty: actual.executedQty,
            avgPrice: actual.avgPrice,
            price: actual.price,
        }),
        onMissing: async (entry) => {
            const currentJob = jobs.get(jobKey);
            if (currentJob?.activeOrder?.orderId === String(entry.orderId)) {
                currentJob.activeOrder = null;
                orderReconcileAt.delete(jobKey);
                await persistState();
                await watchService.syncStreams();
                notifyUi({ force: true });
            }
        },
    });
    if (!settled && jobs.get(jobKey)?.activeOrder?.orderId === prevOrderId) {
        orderReconcileAt.set(jobKey, Date.now());
    }
}

function handlePrice(symbol, prices) {
    const cleanSymbol = normalizeSymbol(symbol);
    const lastPrice = Number(prices?.LAST);
    if (!cleanSymbol || !(lastPrice > 0)) return;
    orderPrices.set(cleanSymbol, lastPrice);
    for (const [jobKey, job] of [...jobs.entries()]) {
        if (!job.liveCandle) continue;
        const signalSym = job.config.signalSymbol || job.config.symbol;
        const matchesOrderSym = job.config.symbol === cleanSymbol && (job.config.lossOnly || job.config.minGapVal > 0);
        const matchesFlashSym = signalSym === cleanSymbol && (job.config.flashVal || 0) > 0;
        if (!matchesOrderSym && !matchesFlashSym) continue;
        if (matchesFlashSym) {
            job.liveCandle.close = lastPrice;
            if (lastPrice > job.liveCandle.high) job.liveCandle.high = lastPrice;
            if (lastPrice < job.liveCandle.low) job.liveCandle.low = lastPrice;
            job.liveCandle.updatedAt = Date.now();
        }
        const result = computeJobEvaluation(job, { isClosed: false });
        const triggerKind = result.kind || 'SIGNAL';
        const slotOpen = triggerKind === 'FLASH'
            ? job.flashTriggeredOpenTime !== job.liveCandle.openTime
            : job.triggeredOpenTime !== job.liveCandle.openTime;
        const shouldFire = !job.activeOrder && result.matched && slotOpen;
        if (shouldFire) {
            void enqueue(() => placeVolEntryOrder(jobKey, job.liveCandle.openTime, triggerKind));
        }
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
        const nextAmt = pos.closed ? 0 : Math.abs(Number(pos.sizeAbs || 0));
        if (nextAmt > 0) {
            const prev = positions.get(key) || {};
            const signedAmt = pos.direction === 'SHORT' ? `-${pos.sizeAbs}` : String(pos.sizeAbs);
            positions.set(key, {
                ...prev,
                symbol: pos.symbol,
                positionSide: posSide,
                direction: pos.direction,
                sizeAbs: String(pos.sizeAbs),
                positionAmt: signedAmt,
                entryPrice: String(pos.entryPrice ?? prev.entryPrice ?? '0'),
            });
        } else {
            const prevPos = positions.get(key);
            const prevDir = resolvePositionDirection(prevPos);
            positions.delete(key);
            if (clearPositionStateForClose(pos.symbol, posSide, prevDir)) dirty = true;
        }
        for (const job of jobs.values()) {
            if (job.config.symbol === pos.symbol) computeJobEvaluation(job);
        }
    }
    if (dirty) {
        void persistState();
        notifyUi({ force: true });
    } else {
        notifyUi();
    }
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
    const entryLimit = entryHistoryBarLimit(job.config);
    const ctxLimit = job.config.contextBars || job.config.baselineBars || DEFAULT_VOL_BASELINE_BARS;
    const ctxInterval = job.config.contextInterval || 'OFF';
    const needsSeparateContext = ctxInterval !== 'OFF' && ctxInterval !== job.config.interval;
    const needsPrice = Boolean(job.config.lossOnly) || (job.config.minGapVal > 0);
    const needsPos = needsPrice || job.executedCount > 0;
    const [klines, contextKlines, posRisk, ticker] = await Promise.all([
        api.recentKlines(signalSym, job.config.interval, entryLimit + 1),
        needsSeparateContext ? api.recentKlines(signalSym, ctxInterval, ctxLimit + 1) : Promise.resolve(null),
        needsPos ? api.positionRiskFresh() : Promise.resolve([]),
        needsPrice ? api.tickerPrice(job.config.symbol).catch(() => null) : Promise.resolve(null),
    ]);

    if (Number(ticker?.price) > 0) {
        orderPrices.set(job.config.symbol, Number(ticker.price));
    }

    const parsed = parseKlinesSnapshot(klines, entryLimit);
    if (parsed) {
        job.closedBars = parsed.closedBars;
        job.liveCandle = parsed.liveCandle;
    }

    if (needsSeparateContext) {
        const parsedCtx = parseKlinesSnapshot(contextKlines, ctxLimit);
        if (parsedCtx) {
            job.contextClosedBars = parsedCtx.closedBars;
            job.contextLiveOpenTime = parsedCtx.liveCandle.openTime;
        }
    } else {
        job.contextClosedBars = [];
        job.contextLiveOpenTime = null;
    }

    if (needsPos) {
        syncSymbolPositionsFromRisk(job.config.symbol, posRisk);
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

export function ensureReady() {
    return store.ensureReady();
}

export async function start(rawConfig = {}, { mirrorOpposite = false } = {}) {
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
    if (mirrorOpposite && otherDirKey) {
        const prevOppCfg = jobs.get(otherDirKey)?.config || savedConfigs[otherDirKey] || null;
        savedConfigs[otherDirKey] = buildMirroredOppositeConfig(cfg, prevOppCfg);
    }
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
        signalRefPrice: null,
        flashTriggeredOpenTime: null,
        flashRefPrice: null,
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
    setJobStatus(symbol, `${cfg.signalSymbol} ${cfg.interval} 거래량 ${cfg.volumeMultiplier}x 감시 시작 → 주문 ${symbol} (${cfg.direction})`, job);
    await persistState();
    await watchService.syncStreams();
    notifyUi({ force: true });

    if (initialEval.matched && job.liveCandle?.openTime) {
        enqueue(() => placeVolEntryOrder(jobKey, job.liveCandle.openTime, initialEval.kind || 'SIGNAL'));
    }
    if (mirrorOpposite && otherDirKey && jobs.has(otherDirKey)) {
        void enqueue(async () => {
            const prevOppCfg = jobs.get(otherDirKey)?.config || savedConfigs[otherDirKey] || null;
            const opp = await applyConfigToSingleKey(buildMirroredOppositeConfig(cfg, prevOppCfg));
            if (opp?.ok) {
                await persistState();
                if (opp.streamDirty) await watchService.syncStreams();
                notifyUi({ force: true });
            }
        });
    }

    return {
        kind: 'VOL_STARTED',
        status: status(symbol),
    };
}

async function applyConfigToSingleKey(cfg) {
    const symbol = cfg.symbol;
    const jobKey = volJobKey(symbol, cfg.direction);
    const job = jobs.get(jobKey);
    if (!job) {
        savedConfigs[jobKey] = cfg;
        return { ok: true, streamDirty: false, fireTrigger: null };
    }

    const qtyCheck = alignEntryQuantity({ quantity: cfg.quantity, rules: job.rules });
    if (!qtyCheck.ok) {
        return { ok: false, kind: 'REJECTED', message: qtyCheck.reason };
    }
    if (cfg.maxCount < job.executedCount) {
        return {
            ok: false,
            kind: 'REJECTED',
            message: `이미 ${job.executedCount}회 체결되어 최대 횟수는 ${job.executedCount} 이상이어야 합니다`,
        };
    }

    const signalChanged = cfg.signalSymbol !== job.config.signalSymbol || cfg.interval !== job.config.interval;
    const entryBarLimit = entryHistoryBarLimit(cfg);
    const prevEntryBarLimit = entryHistoryBarLimit(job.config);
    const ctxBarLimit = cfg.contextBars || cfg.baselineBars || DEFAULT_VOL_BASELINE_BARS;
    const prevCtxBarLimit = job.config.contextBars || job.config.baselineBars || DEFAULT_VOL_BASELINE_BARS;
    const prevCtxInterval = job.config.contextInterval || 'OFF';
    const nextCtxInterval = cfg.contextInterval || 'OFF';
    const needMoreEntryBars = entryBarLimit > prevEntryBarLimit && entryBarLimit > (job.closedBars?.length || 0);
    const prevNeedsPos = Boolean(job.config.lossOnly) || (job.config.minGapVal > 0);
    const nextNeedsPos = Boolean(cfg.lossOnly) || (cfg.minGapVal > 0);
    const prevNeedsFlash = (job.config.flashVal || 0) > 0;
    const nextNeedsFlash = (cfg.flashVal || 0) > 0;
    let nextClosedBars = job.closedBars;
    let nextLiveCandle = job.liveCandle;
    let nextTriggeredOpenTime = job.triggeredOpenTime;
    let nextCtxBars = job.contextClosedBars || [];
    let nextCtxLiveOpenTime = job.contextLiveOpenTime ?? null;

    if (signalChanged || needMoreEntryBars) {
        if (!(await hasCredentials())) return { ok: false, kind: 'NEED_KEY' };
        let klines;
        try {
            klines = await api.recentKlines(cfg.signalSymbol, cfg.interval, entryBarLimit + 1);
        } catch (error) {
            return {
                ok: false,
                kind: 'REJECTED',
                message: `기준 심볼(${cfg.signalSymbol}) 캔들 조회 실패: ${error?.message || '심볼을 확인하세요'}`,
            };
        }
        const parsed = parseKlinesSnapshot(klines, entryBarLimit);
        if (!parsed || klines.length < 2) {
            return { ok: false, kind: 'REJECTED', message: `기준 심볼(${cfg.signalSymbol}) 캔들 데이터가 부족합니다` };
        }
        nextClosedBars = parsed.closedBars;
        nextLiveCandle = parsed.liveCandle;
        if (signalChanged) nextTriggeredOpenTime = null;
    } else if ((nextClosedBars?.length || 0) > entryBarLimit) {
        nextClosedBars = nextClosedBars.slice(-entryBarLimit);
    }

    const needsSeparateCtx = nextCtxInterval !== 'OFF' && nextCtxInterval !== cfg.interval;
    const ctxChanged = nextCtxInterval !== prevCtxInterval || signalChanged || (ctxBarLimit > prevCtxBarLimit && ctxBarLimit > nextCtxBars.length);
    if (needsSeparateCtx && ctxChanged) {
        try {
            const ctxKlines = await api.recentKlines(cfg.signalSymbol, nextCtxInterval, ctxBarLimit + 1);
            const parsedCtx = parseKlinesSnapshot(ctxKlines, ctxBarLimit);
            if (parsedCtx) {
                nextCtxBars = parsedCtx.closedBars;
                nextCtxLiveOpenTime = parsedCtx.liveCandle.openTime;
            }
        } catch (error) {
            return {
                ok: false,
                kind: 'REJECTED',
                message: `기준봉(${nextCtxInterval}) 조회 실패: ${error?.message || '심볼을 확인하세요'}`,
            };
        }
    } else if (!needsSeparateCtx) {
        nextCtxBars = [];
        nextCtxLiveOpenTime = null;
    } else if (nextCtxBars.length > ctxBarLimit) {
        nextCtxBars = nextCtxBars.slice(-ctxBarLimit);
    }

    if (nextNeedsPos && !prevNeedsPos) {
        const [posRisk, ticker] = await Promise.all([
            api.positionRiskFresh().catch(() => null),
            api.tickerPrice(symbol).catch(() => null),
        ]);
        if (Number(ticker?.price) > 0) orderPrices.set(symbol, Number(ticker.price));
        syncSymbolPositionsFromRisk(symbol, posRisk);
    }

    savedConfigs[jobKey] = cfg;
    job.config = cfg;
    job.alignedQty = qtyCheck.quantity;
    job.closedBars = nextClosedBars;
    job.liveCandle = nextLiveCandle;
    job.triggeredOpenTime = nextTriggeredOpenTime;
    job.contextClosedBars = nextCtxBars;
    job.contextLiveOpenTime = nextCtxLiveOpenTime;

    const evalResult = computeJobEvaluation(job, { isClosed: Boolean(job.liveCandle?.isClosed) });
    const streamDirty = signalChanged || prevCtxInterval !== nextCtxInterval || prevNeedsPos !== nextNeedsPos || prevNeedsFlash !== nextNeedsFlash;
    if (!job.activeOrder && job.executedCount >= job.config.maxCount) {
        setJobStatus(symbol, `${symbol} ${cfg.direction} 최대 ${job.executedCount}/${job.config.maxCount}회 도달 (총 ${job.executedQty} · 청산 시 0 초기화)`, job);
        return { ok: true, streamDirty, fireTrigger: null };
    }

    const unitText = cfg.moveUnit === 'USD' ? '$' : '%';
    const flashUnitText = cfg.flashUnit === 'USD' ? '$' : '%';
    const flashTag = cfg.flashVal > 0 ? ` · 피뢰침 ${cfg.flashVal}${flashUnitText}` : '';
    const stepTag = cfg.stepPct > 0 ? ` (+${cfg.stepPct}%/회)` : '';
    const timingTag = cfg.closeOnly ? '봉마감' : '즉시';
    setJobStatus(symbol, `${symbol} ${cfg.direction} 감시 설정 변경 (${cfg.signalSymbol} ${cfg.interval} · ${cfg.baselineBars}봉 · ${cfg.volumeMultiplier}x · ${cfg.moveThreshold}${unitText}${flashTag} · ${timingTag} · ${cfg.quantity}${stepTag} × ${cfg.maxCount}회)`, job);
    return {
        ok: true,
        streamDirty,
        fireTrigger: (!job.activeOrder && evalResult.matched && job.liveCandle?.openTime)
            ? { openTime: job.liveCandle.openTime, kind: evalResult.kind || 'SIGNAL' }
            : null,
    };
}

export async function updateConfig(rawConfig = {}, { mirrorOpposite = false } = {}) {
    await ensureReady();
    const cfg = normalizeVolConfig(rawConfig);
    const symbol = normalizeSymbol(cfg.symbol);
    const signalSymbol = normalizeSymbol(cfg.signalSymbol);
    if (!symbol) return { kind: 'REJECTED', message: '유효하지 않은 심볼입니다' };
    if (!signalSymbol) return { kind: 'REJECTED', message: '유효하지 않은 기준 거래량 심볼입니다' };
    cfg.symbol = symbol;
    cfg.signalSymbol = signalSymbol;
    if (!(cfg.quantity > 0)) return { kind: 'REJECTED', message: '1회 진입 수량을 0보다 크게 입력하세요' };

    return enqueue(async () => {
        const primary = await applyConfigToSingleKey(cfg);
        if (!primary.ok) {
            return primary.kind === 'NEED_KEY' ? { kind: 'NEED_KEY' } : { kind: 'REJECTED', message: primary.message };
        }
        let streamDirty = primary.streamDirty;
        const fireList = [];
        if (primary.fireTrigger) fireList.push([volJobKey(symbol, cfg.direction), primary.fireTrigger]);

        if (mirrorOpposite) {
            const otherDirKey = volJobKey(symbol, cfg.direction === 'SHORT' ? 'LONG' : 'SHORT');
            const prevOppCfg = otherDirKey
                ? (jobs.get(otherDirKey)?.config || savedConfigs[otherDirKey] || null)
                : null;
            const oppCfg = buildMirroredOppositeConfig(cfg, prevOppCfg);
            const opp = await applyConfigToSingleKey(oppCfg);
            if (opp.ok) {
                if (opp.streamDirty) streamDirty = true;
                if (opp.fireTrigger) fireList.push([volJobKey(symbol, oppCfg.direction), opp.fireTrigger]);
            }
        }

        await persistState();
        if (streamDirty) {
            await watchService.syncStreams();
        }
        notifyUi({ force: true });

        for (const [key, trig] of fireList) {
            void enqueue(() => placeVolEntryOrder(key, trig.openTime, trig.kind));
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
            guardBlockedUntil.delete(jobKey);
            orderReconcileAt.delete(jobKey);
            clearSymbolPositionReconcileIfIdle(symbol);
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
        setJobStatus(symbol, `${symbol} ${stoppedLabels.join(' · ')} 거래량 감시 정지 완료${warnText}`);
        await persistState();
        await watchService.syncStreams();
        notifyUi({ force: true });
        return { kind: 'VOL_STOPPED', status: status(symbol) };
    });
}

export function status(symbolInput = null) {
    const symbol = normalizeSymbol(symbolInput);
    const activeJobs = [...jobs.entries()].map(([jobKey, job]) => {
        const stepPlan = computeVolStepTotals({
            baseQty: job.config.quantity,
            maxCount: job.config.maxCount,
            executedCount: job.executedCount,
            stepPct: job.config.stepPct ?? 0,
            rules: job.rules,
        });
        return {
            key: jobKey,
            symbol: job.config.symbol,
            direction: job.config.direction,
            config: { ...job.config },
            alignedQty: job.alignedQty,
            nextQty: stepPlan.nextQty > 0 ? String(stepPlan.nextQty) : job.alignedQty,
            stepPlan,
            executedCount: job.executedCount,
            executedQty: job.executedQty,
            triggeredOpenTime: job.triggeredOpenTime,
            flashTriggeredOpenTime: job.flashTriggeredOpenTime ?? null,
            flashRefPrice: job.flashRefPrice ?? null,
            lastFillPrice: job.lastFillPrice ?? null,
            lastFillAt: job.lastFillAt ?? null,
            activeOrder: job.activeOrder ? { ...job.activeOrder } : null,
            baseline: job.baseline ? { ...job.baseline } : { avgVolume: 0, sampleCount: 0 },
            context: job.context ? { ...job.context } : null,
            liveCandle: job.liveCandle ? { ...job.liveCandle } : null,
            lastEval: job.lastEval ? { ...job.lastEval } : null,
            lastStatusMessage: job.lastStatusMessage || null,
            lastStatusAt: job.lastStatusAt || null,
            startedAt: job.startedAt,
        };
    });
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
        symbolLastStatus: symbol ? (symbolStatuses.get(symbol) || null) : null,
        lastStatus,
    };
}

export function clearGuardCooldowns() {
    guardBlockedUntil.clear();
}

export async function previewContext({ signalSymbol, interval, contextBars, baselineBars } = {}) {
    const cleanSym = normalizeSymbol(signalSymbol);
    const cleanInterval = String(interval || '').trim().toLowerCase();
    if (!cleanSym || !VALID_VOL_CONTEXT_INTERVALS.includes(cleanInterval) || cleanInterval === 'OFF') {
        return null;
    }
    const rawBars = contextBars ?? baselineBars;
    const windowSize = Math.min(MAX_VOL_BASELINE_BARS, Math.max(1, Math.round(Number(rawBars) || DEFAULT_VOL_BASELINE_BARS)));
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
