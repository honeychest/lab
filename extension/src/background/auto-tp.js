import * as api from './binance.js';
import * as exec from './execution.js';
import { hasCredentials } from './keys.js';
import * as watchService from './watch.js';
import {
    cancelOrdersSafe,
    createKeyedChaseHelper,
    placeGtxCloseWithRetry,
    syncActiveOrderEvent,
} from './chase-runner.js';
import { createPersistedStore } from './storage-state.js';
import {
    createActiveOrderRecord,
    createPositionTracker,
    createUiNotifier,
    matchTrackedOrderEvent,
    runLockedPositionCommand,
} from './strategy-runtime.js';
import { MutexBusyError } from '../core/mutex.js';
import { toSymbolRules } from '../core/filters.js';
import { orderMatchesPositionSide } from '../core/order-strategy.js';
import { isManagedStopLossOrder } from '../core/stop-loss.js';
import {
    STALE_PRICE_MS,
    createModifyIdGenerator,
    createSettledOrderTracker,
    isPostOnlyRejectError,
    isTerminalOrderStatus,
    positionKeyOf,
    splitPositionKey,
} from '../core/chase.js';
import { createSerialQueue, pickPosition } from '../core/watch.js';
import {
    buildTakeProfitPlan,
    evaluateTakeProfitExceeded,
    evaluateTakeProfitReturn,
    hasAutoTpQtyChanged,
    isManagedTakeProfitOrder,
    parseAccountUpdatePositions,
    planTakeProfitAdjustment,
    resolveRuleForPosition,
    tpClientOrderId,
} from '../core/take-profit.js';

const STORAGE_KEY = 'autoTpConfig';
const CANCEL_GRACE_MS = 15_000;
const AMEND_RECHECK_MS = 2_000;
let config = { rules: {}, placedOrders: {} };
let tpSequence = 0;

const store = createPersistedStore(STORAGE_KEY, {
    onLoad: (saved) => {
        if (saved && typeof saved === 'object') {
            config = {
                rules: saved.rules && typeof saved.rules === 'object' ? saved.rules : {},
                placedOrders: saved.placedOrders && typeof saved.placedOrders === 'object' ? saved.placedOrders : {},
            };
        }
        watchService.registerStreamConsumer('auto-tp', {
            wantsPrivate,
            marketStreams,
            publicStreams,
            onPrice: (symbol, update) => {
                if (update?.LAST === undefined) return;
                tracker.updatePrice(symbol, update);
                for (const [key, wait] of exceededWaits.entries()) {
                    if (wait.symbol === symbol && !pendingWaitEvalKeys.has(key)) {
                        pendingWaitEvalKeys.add(key);
                        enqueue(() => evaluateExceededWait(key))
                            .finally(() => pendingWaitEvalKeys.delete(key));
                    }
                }
            },
            onBook: (symbol, book) => chaseHelper.dispatchBook(symbol, book),
            onAccount: (updates) => enqueue(() => handleAccountPositions(updates)),
            onOrder: (order) => enqueue(() => handleOrderEvent(order)),
            onReconnect: (name) => {
                if (name === 'private' || name === 'market') {
                    return enqueue(() => reconcileActiveRules());
                }
            },
        });
    },
    getSnapshot: () => config,
});
const enqueue = createSerialQueue();
const notifier = createUiNotifier({ throttleMs: 0 });
const modifyIdGen = createModifyIdGenerator();
const tracker = createPositionTracker();
const { positions, latestPrices } = tracker;
const exceededWaits = new Map();
const activeChaseOrders = new Map();
const pendingWaitEvalKeys = new Set();
const lastSynced = new Map();
const selfCancelingOrderIds = new Set();
const settledChaseOrders = createSettledOrderTracker(200);
const cancelGraceTimers = new Map();
const cancelGraceUntil = new Map();

export function invalidateKey(key) {
    lastSynced.delete(key);
}

export function setOnMutated(cb) {
    notifier.setOnMutated(cb);
}

function recordTpStatus(message, { notify = false } = {}) {
    notifier.setStatus(message);
    if (notify) notifier.notify({ force: true });
}

function wantsPrivate() {
    if (exceededWaits.size > 0 || activeChaseOrders.size > 0) return true;
    return Object.values(config.rules || {}).some((rule) => Boolean(rule?.autoTp));
}

function marketStreams() {
    const streams = new Set();
    for (const wait of exceededWaits.values()) {
        if (wait?.symbol) streams.add(`${wait.symbol.toLowerCase()}@aggTrade`);
    }
    return [...streams];
}

function publicStreams() {
    const streams = new Set();
    for (const active of activeChaseOrders.values()) {
        if (active?.symbol) streams.add(`${active.symbol.toLowerCase()}@bookTicker`);
    }
    return [...streams];
}

function registerActiveTpChase(key, order, fallbackSide) {
    activeChaseOrders.set(key, createActiveOrderRecord(order, {
        fallbackSide,
        fallbackPositionSide: splitPositionKey(key).positionSide,
        extras: { key },
    }));
}

async function settleTerminalTpChase({ key, symbol, positionSide, orderId, status, price }) {
    const id = String(orderId ?? '');
    if (settledChaseOrders.has(id)) return;
    settledChaseOrders.mark(id);
    activeChaseOrders.delete(key);
    if (config.placedOrders?.[id]) {
        delete config.placedOrders[id];
        await saveConfig().catch(() => {});
    }
    if (status === 'FILLED') {
        clearCancelGrace(key);
        lastSynced.delete(key);
        await clearExceededWait(key);
        api.clearAccountCache();
        await watchService.syncStreams().catch(() => {});
        recordTpStatus(`${symbol} 익절 Chase 체결 완료 (${price})`, { notify: true });
        return;
    }
    await watchService.syncStreams().catch(() => {});
    if (selfCancelingOrderIds.delete(id)) return;
    const resolved = resolveRuleForPosition(config.rules, { key, symbol, positionSide });
    if (resolved?.rule?.autoTp && status === 'CANCELED') {
        lastSynced.delete(key);
        scheduleCancelGraceRecheck(key, CANCEL_GRACE_MS);
        recordTpStatus(`${symbol} 익절 Chase 주문 취소 감지 — 15초 후 미커버 물량 재계산`, { notify: true });
    }
}

const chaseHelper = createKeyedChaseHelper({
    activeOrders: activeChaseOrders,
    selfCancelingOrderIds,
    modifyIdGen,
    enqueue,
    chaseLockName: 'tp-chase',
    abortLockName: 'tp-abort',
    syncStreams: () => watchService.syncStreams(),
    onChased: (_key, { current, price }) => {
        if (config.placedOrders?.[current.orderId]) {
            config.placedOrders[current.orderId].price = price;
            saveConfig().catch(() => {});
        }
        recordTpStatus(`${current.symbol} 익절 Chase: → ${price}`, { notify: true });
    },
    onTerminal: (key, current, finalOrder) => {
        const fillPrice = Number(finalOrder?.avgPrice) > 0
            ? String(finalOrder.avgPrice)
            : String(finalOrder?.price ?? current.price);
        return settleTerminalTpChase({
            key,
            symbol: current.symbol,
            positionSide: current.positionSide,
            orderId: current.orderId,
            status: finalOrder.status,
            price: fillPrice,
        });
    },
});

function saveConfig() {
    return store.persist();
}

function clearCancelGrace(key) {
    const timer = cancelGraceTimers.get(key);
    if (timer !== undefined) {
        clearTimeout(timer);
        cancelGraceTimers.delete(key);
    }
    cancelGraceUntil.delete(key);
}

function scheduleCancelGraceRecheck(key, delayMs = CANCEL_GRACE_MS) {
    clearCancelGrace(key);
    cancelGraceUntil.set(key, Date.now() + delayMs);
    cancelGraceTimers.set(key, setTimeout(() => {
        cancelGraceTimers.delete(key);
        cancelGraceUntil.delete(key);
        enqueue(() => reconcileActiveRules([key]));
    }, delayMs));
}

function prunePlacedOrders(symbol, positionSide, openOrders) {
    const openIds = new Set((Array.isArray(openOrders) ? openOrders : []).map((o) => String(o.orderId)));
    let changed = false;
    for (const [id, rec] of Object.entries(config.placedOrders || {})) {
        if (rec?.symbol === symbol && rec?.positionSide === positionSide && !openIds.has(id)) {
            delete config.placedOrders[id];
            changed = true;
        }
    }
    return changed;
}

async function cancelStaleOrders(symbol, orders) {
    return cancelOrdersSafe(symbol, orders, {
        selfCancelingOrderIds,
        onRemovedOrderId: (orderId) => {
            if (config.placedOrders?.[orderId]) delete config.placedOrders[orderId];
        },
    });
}

async function setExceededWait(key, waitRecord) {
    const prevSymbol = exceededWaits.get(key)?.symbol || null;
    exceededWaits.set(key, waitRecord);
    if (prevSymbol !== waitRecord.symbol) {
        await watchService.syncStreams().catch(() => {});
    }
}

async function clearExceededWait(key) {
    if (!exceededWaits.delete(key)) return false;
    await watchService.syncStreams().catch(() => {});
    return true;
}

async function prepareTpPlanAndAdjustment({
    position,
    tpDelta,
    tpUnit = 'USD',
    timeInForce = 'GTC',
    forceReplaceModified = false,
    includeBook = false,
}) {
    const [info, mark, ticker, openOrders, book] = await Promise.all([
        api.symbolInfo(position.symbol),
        api.markPrice(position.symbol).catch(() => null),
        api.tickerPrice(position.symbol).catch(() => null),
        api.openOrders(position.symbol),
        includeBook ? api.bookTicker(position.symbol).catch(() => null) : Promise.resolve(null),
    ]);
    if (ticker?.price) tracker.updatePrice(position.symbol, { LAST: ticker.price });

    const rules = toSymbolRules(info);
    const resolvedTif = typeof timeInForce === 'function' ? timeInForce(rules) : timeInForce;
    const plan = buildTakeProfitPlan({
        position,
        delta: tpDelta,
        unit: tpUnit,
        rules,
        markPrice: mark?.markPrice ?? null,
        clientOrderId: tpClientOrderId(++tpSequence),
        timeInForce: resolvedTif,
    });
    if (!plan.ok) return { ok: false, reason: plan.reason };

    const configDirty = prunePlacedOrders(position.symbol, position.positionSide, openOrders);
    const adj = planTakeProfitAdjustment({
        openOrders,
        position,
        targetPrice: plan.price,
        rules,
        placedOrders: config.placedOrders,
        forceReplaceModified,
    });

    const finalPlan = (adj.action !== 'REPLACE' || adj.targetQty === plan.quantity)
        ? plan
        : buildTakeProfitPlan({
            position,
            delta: tpDelta,
            unit: tpUnit,
            rules,
            markPrice: mark?.markPrice ?? null,
            clientOrderId: tpClientOrderId(++tpSequence),
            targetQty: adj.targetQty,
            timeInForce: resolvedTif,
        });
    if (!finalPlan.ok) {
        if (configDirty) await saveConfig();
        return { ok: false, reason: finalPlan.reason };
    }

    return { ok: true, rules, mark, ticker, book, openOrders, configDirty, adj, plan: finalPlan };
}

async function syncTakeProfitWithPosition({
    position,
    tpDelta,
    tpUnit = 'USD',
    tpExceededChase = null,
    forceReplaceModified = false,
    timeInForce = 'GTC',
    manualWait = false,
}) {
    const resolvedRule = resolveRuleForPosition(config.rules, position)?.rule;
    const chaseOption = tpExceededChase === null
        ? Boolean(resolvedRule?.tpExceededChase)
        : Boolean(tpExceededChase);

    const prepared = await prepareTpPlanAndAdjustment({
        position,
        tpDelta,
        tpUnit,
        timeInForce,
        forceReplaceModified,
    });
    if (!prepared.ok) return { kind: 'REJECTED', message: prepared.reason };

    const { ticker, openOrders, adj, plan: finalPlan } = prepared;
    let { configDirty } = prepared;

    const key = positionKeyOf(position.symbol, position.positionSide);
    const existingChase = activeChaseOrders.get(key);
    if (existingChase) {
        const openChase = (Array.isArray(openOrders) ? openOrders : []).find(
            (o) => String(o.orderId) === existingChase.orderId,
        );
        if (!openChase) {
            activeChaseOrders.delete(key);
            await watchService.syncStreams().catch(() => {});
        } else if (
            adj.action !== 'SKIP'
            && adj.cancelOrders.length === 1
            && String(adj.cancelOrders[0].orderId) === existingChase.orderId
            && String(openChase.origQty) === String(adj.targetQty)
        ) {
            return {
                kind: 'TP_KEPT',
                key,
                order: openChase,
                price: existingChase.price,
                quantity: adj.targetQty,
                side: existingChase.side,
                message: `${position.symbol} 익절 Chase 진행 중입니다 (${existingChase.origQty} @ ${existingChase.price})`,
            };
        } else {
            activeChaseOrders.delete(key);
            await watchService.syncStreams().catch(() => {});
        }
    }

    if (adj.action === 'SKIP') {
        await clearExceededWait(key);
        if (adj.cancelOrders.length) {
            await cancelStaleOrders(position.symbol, adj.cancelOrders);
            api.clearAccountCache();
            notifier.notify({ force: true });
            configDirty = true;
        }
        if (configDirty) await saveConfig();
        lastSynced.set(key, {
            sizeAbs: position.sizeAbs,
            entryPrice: position.entryPrice,
            tpDelta: String(tpDelta),
            tpUnit,
        });
        return {
            kind: 'TP_KEPT',
            key,
            order: null,
            price: finalPlan.price,
            quantity: '0',
            side: finalPlan.orderSide,
            message: `${position.symbol} 기존 수동/수정 익절 주문(${adj.protectedCount}건)으로 전량 커버되어 자동 익절을 유지합니다`,
        };
    }

    if (adj.action === 'KEEP') {
        await clearExceededWait(key);
        const existingId = String(adj.order.orderId);
        if (!config.placedOrders?.[existingId]) {
            config.placedOrders[existingId] = {
                symbol: position.symbol,
                positionSide: position.positionSide,
                price: String(adj.order.price),
                origQty: String(adj.order.origQty),
                createdAt: Date.now(),
            };
            configDirty = true;
        }
        if (configDirty) await saveConfig();
        lastSynced.set(key, {
            sizeAbs: position.sizeAbs,
            entryPrice: position.entryPrice,
            tpDelta: String(tpDelta),
            tpUnit,
        });
        return {
            kind: 'TP_KEPT',
            key,
            order: adj.order,
            price: finalPlan.price,
            quantity: adj.targetQty,
            side: finalPlan.orderSide,
            message: `이미 동일한 목표가 익절 주문이 대기 중입니다 (${finalPlan.price})`,
        };
    }

    const lastPrice = ticker?.price ?? latestPrices.get(position.symbol)?.LAST ?? null;
    const exceeded = evaluateTakeProfitExceeded({
        direction: position.direction,
        targetPrice: finalPlan.price,
        lastPrice,
    });
    if (exceeded.exceeded) {
        if (adj.cancelOrders.length) {
            await cancelStaleOrders(position.symbol, adj.cancelOrders);
            api.clearAccountCache();
            configDirty = true;
        }
        if (configDirty) await saveConfig();
        await setExceededWait(key, {
            key,
            symbol: position.symbol,
            positionSide: position.positionSide,
            direction: position.direction,
            sizeAbs: position.sizeAbs,
            entryPrice: position.entryPrice,
            targetPrice: finalPlan.price,
            targetQty: finalPlan.quantity,
            tpDelta: String(tpDelta),
            tpUnit,
            chaseOnReturn: chaseOption,
            manualWait: Boolean(manualWait),
            lastPrice: String(lastPrice),
            createdAt: Date.now(),
        });
        lastSynced.set(key, {
            sizeAbs: position.sizeAbs,
            entryPrice: position.entryPrice,
            tpDelta: String(tpDelta),
            tpUnit,
        });
        notifier.notify({ force: true });
        const modeHint = chaseOption ? 'Chase 청산' : '지정가 복귀';
        return {
            kind: 'TP_EXCEEDED_WAIT',
            key,
            price: finalPlan.price,
            quantity: finalPlan.quantity,
            side: finalPlan.orderSide,
            lastPrice: String(lastPrice),
            message: `${position.symbol} 현재가(${lastPrice})가 목표가(${finalPlan.price})를 초과해 보류하고 LAST 감시 중입니다 (${modeHint})`,
        };
    }

    await clearExceededWait(key);
    if (adj.cancelOrders.length) {
        await cancelStaleOrders(position.symbol, adj.cancelOrders);
        configDirty = true;
    }

    let order;
    try {
        order = await api.placeOrder(finalPlan.params, { test: false });
    } catch (error) {
        if (finalPlan.params.timeInForce === 'GTX' && isPostOnlyRejectError(error)) {
            const freshTicker = await api.tickerPrice(position.symbol).catch(() => null);
            const fallbackLast = String(freshTicker?.price || lastPrice || finalPlan.price);
            await setExceededWait(key, {
                key,
                symbol: position.symbol,
                positionSide: position.positionSide,
                direction: position.direction,
                sizeAbs: position.sizeAbs,
                entryPrice: position.entryPrice,
                targetPrice: finalPlan.price,
                targetQty: finalPlan.quantity,
                tpDelta: String(tpDelta),
                tpUnit,
                chaseOnReturn: chaseOption,
                manualWait: Boolean(manualWait),
                lastPrice: fallbackLast,
                createdAt: Date.now(),
            });
            notifier.notify({ force: true });
            return {
                kind: 'TP_EXCEEDED_WAIT',
                key,
                price: finalPlan.price,
                quantity: finalPlan.quantity,
                side: finalPlan.orderSide,
                lastPrice: fallbackLast,
                message: `${position.symbol} 호가 경합으로 즉시 체결을 막고 LAST 감시 대기 중입니다`,
            };
        }
        throw error;
    }

    config.placedOrders[String(order.orderId)] = {
        symbol: position.symbol,
        positionSide: position.positionSide,
        price: String(order.price || finalPlan.price),
        origQty: String(order.origQty || finalPlan.quantity),
        createdAt: Date.now(),
    };
    await saveConfig();
    api.clearAccountCache();
    notifier.notify({ force: true });
    lastSynced.set(key, {
        sizeAbs: position.sizeAbs,
        entryPrice: position.entryPrice,
        tpDelta: String(tpDelta),
        tpUnit,
    });
    return {
        kind: 'TP_PLACED',
        key,
        order,
        price: finalPlan.price,
        quantity: finalPlan.quantity,
        side: finalPlan.orderSide,
        replacedCount: adj.cancelOrders.length,
        message: `${position.symbol} 익절 주문 완료: ${finalPlan.orderSide} ${finalPlan.quantity} @ ${finalPlan.price}`,
    };
}

async function cleanupClosedPositionOrders(symbol, positionSide) {
    const openOrders = await api.openOrders(symbol);
    const stale = (Array.isArray(openOrders) ? openOrders : []).filter((order) => (
        isManagedTakeProfitOrder(order) && orderMatchesPositionSide(order, positionSide)
    ));
    if (!stale.length) return;
    await cancelStaleOrders(symbol, stale);
    api.clearAccountCache();
    notifier.notify({ force: true });
}

async function evaluateExceededWait(key) {
    await ensureReady();
    if (!(await hasCredentials())) return;
    const wait = exceededWaits.get(key);
    if (!wait) return;
    if ((cancelGraceUntil.get(key) || 0) > Date.now()) return;

    const latest = latestPrices.get(wait.symbol);
    if (!latest?.LAST || !latest.lastAt || Date.now() - latest.lastAt > STALE_PRICE_MS) return;

    const resolved = resolveRuleForPosition(config.rules, wait);
    const rule = resolved?.rule;
    if (!rule?.autoTp && !wait.manualWait) {
        await clearExceededWait(key);
        notifier.notify({ force: true });
        return;
    }

    const chaseOnReturn = rule?.autoTp ? Boolean(rule.tpExceededChase) : Boolean(wait.chaseOnReturn);
    wait.lastPrice = latest.LAST;
    const quick = evaluateTakeProfitReturn({
        direction: wait.direction,
        targetPrice: wait.targetPrice,
        lastPrice: latest.LAST,
        chaseOnReturn,
    });
    if (quick.action === 'WAIT') return;

    try {
        await exec.operationLock.run('tp-auto', async () => {
            const currentWait = exceededWaits.get(key);
            if (!currentWait) return;

            const pos = await tracker.refreshFreshPosition(key, {
                onMissing: async () => {
                    await clearExceededWait(key);
                    notifier.notify({ force: true });
                },
            });
            if (!pos) return;

            const latestResolved = resolveRuleForPosition(config.rules, pos);
            const activeRule = latestResolved?.rule;
            let tpDelta;
            let tpUnit;
            let activeChase;
            if (activeRule?.autoTp) {
                tpDelta = activeRule.tpDelta;
                tpUnit = activeRule.tpUnit || 'USD';
                activeChase = Boolean(activeRule.tpExceededChase);
            } else if (currentWait.manualWait) {
                tpDelta = currentWait.tpDelta;
                tpUnit = currentWait.tpUnit || 'USD';
                activeChase = Boolean(currentWait.chaseOnReturn);
            } else {
                await clearExceededWait(key);
                notifier.notify({ force: true });
                return;
            }

            const prepared = await prepareTpPlanAndAdjustment({
                position: pos,
                tpDelta,
                tpUnit,
                timeInForce: (rules) => (rules.timeInForce?.includes('GTX') ? 'GTX' : 'GTC'),
                forceReplaceModified: false,
                includeBook: true,
            });
            if (!prepared.ok) return;

            const { rules, ticker, book, adj, plan: finalPlan } = prepared;
            let { configDirty } = prepared;
            const confirmLast = ticker?.price || latest.LAST;

            if (adj.action === 'SKIP' || adj.action === 'KEEP') {
                await clearExceededWait(key);
                if (adj.action === 'SKIP' && adj.cancelOrders.length) {
                    await cancelStaleOrders(pos.symbol, adj.cancelOrders);
                    api.clearAccountCache();
                    configDirty = true;
                }
                if (configDirty) await saveConfig();
                notifier.notify({ force: true });
                return;
            }

            currentWait.targetPrice = finalPlan.price;
            currentWait.targetQty = finalPlan.quantity;
            currentWait.chaseOnReturn = activeChase;
            currentWait.lastPrice = String(confirmLast);

            const finalDecision = evaluateTakeProfitReturn({
                direction: pos.direction,
                targetPrice: finalPlan.price,
                lastPrice: confirmLast,
                bidPrice: book?.bidPrice ?? null,
                askPrice: book?.askPrice ?? null,
                chaseOnReturn: activeChase,
            });
            if (finalDecision.action === 'WAIT') {
                if (configDirty) await saveConfig();
                return;
            }

            if (adj.cancelOrders.length) {
                await cancelStaleOrders(pos.symbol, adj.cancelOrders);
                configDirty = true;
            }

            if (finalDecision.action === 'TRIGGER_CHASE') {
                const placed = await placeGtxCloseWithRetry({
                    position: pos,
                    quantity: finalPlan.quantity,
                    rules,
                    clientOrderId: tpClientOrderId(++tpSequence),
                });
                if (!placed.ok) {
                    if (configDirty) await saveConfig();
                    notifier.setStatus(`익절 Chase 발주 실패(${pos.symbol}): ${placed.reason}`);
                    return;
                }
                exceededWaits.delete(key);
                registerActiveTpChase(key, placed.order, placed.orderSide);
                config.placedOrders[String(placed.order.orderId)] = {
                    symbol: pos.symbol,
                    positionSide: pos.positionSide,
                    price: String(placed.order.price || placed.price),
                    origQty: String(placed.order.origQty || finalPlan.quantity),
                    createdAt: Date.now(),
                };
                await saveConfig();
                api.clearAccountCache();
                await watchService.syncStreams().catch(() => {});
                recordTpStatus(`${pos.symbol} 초과 복귀 GTX Chase 시작: ${placed.orderSide} ${finalPlan.quantity} @ ${placed.price}`, { notify: true });
                return;
            }

            let order;
            try {
                order = await api.placeOrder(finalPlan.params, { test: false });
            } catch (error) {
                if (finalPlan.params.timeInForce === 'GTX' && isPostOnlyRejectError(error)) {
                    if (configDirty) await saveConfig();
                    return;
                }
                throw error;
            }

            exceededWaits.delete(key);
            config.placedOrders[String(order.orderId)] = {
                symbol: pos.symbol,
                positionSide: pos.positionSide,
                price: String(order.price || finalPlan.price),
                origQty: String(order.origQty || finalPlan.quantity),
                createdAt: Date.now(),
            };
            await saveConfig();
            api.clearAccountCache();
            await watchService.syncStreams().catch(() => {});
            lastSynced.set(key, {
                sizeAbs: pos.sizeAbs,
                entryPrice: pos.entryPrice,
                tpDelta: String(tpDelta),
                tpUnit,
            });
            recordTpStatus(`${pos.symbol} 초과 복귀 지정가 익절 발주: ${finalPlan.orderSide} ${finalPlan.quantity} @ ${finalPlan.price}`, { notify: true });
        });
    } catch (error) {
        if (!(error instanceof MutexBusyError)) {
            notifier.setStatus(`익절 복귀 감시 실패(${wait.symbol}): ${error.message}`);
        }
    }
}

async function handleAccountPositions(rawPositions) {
    await ensureReady();
    if (!(await hasCredentials())) return;
    const parsed = parseAccountUpdatePositions(rawPositions);
    if (parsed.length) notifier.notify({ force: true });
    let streamsChanged = false;
    for (const pos of parsed) {
        const resolved = resolveRuleForPosition(config.rules, pos);
        if (pos.closed) {
            positions.delete(pos.key);
            clearCancelGrace(pos.key);
            lastSynced.delete(pos.key);
            if (exceededWaits.delete(pos.key)) streamsChanged = true;
            if (activeChaseOrders.delete(pos.key)) streamsChanged = true;
            if (prunePlacedOrders(pos.symbol, pos.positionSide, [])) {
                await saveConfig().catch(() => {});
            }
            if (resolved?.rule?.autoTp) {
                await exec.operationLock.run('tp-cleanup', () => cleanupClosedPositionOrders(pos.symbol, pos.positionSide))
                    .catch(() => {});
            }
            continue;
        }
        positions.set(pos.key, pos);
        const rule = resolved?.rule;
        if (!rule?.autoTp) continue;
        if ((cancelGraceUntil.get(pos.key) || 0) > Date.now()) {
            // 취소 후 15초 유예 시간 동안은 사용자가 직접 주문을 넣을 수 있게 대기한다.
            lastSynced.delete(pos.key);
            continue;
        }
        const unit = rule.tpUnit || 'USD';
        const prev = lastSynced.get(pos.key);
        if (
            prev
            && prev.sizeAbs === pos.sizeAbs
            && prev.entryPrice === pos.entryPrice
            && prev.tpDelta === String(rule.tpDelta)
            && (prev.tpUnit || 'USD') === unit
        ) {
            continue;
        }
        try {
            const result = await exec.operationLock.run('tp-auto', () =>
                syncTakeProfitWithPosition({ position: pos, tpDelta: rule.tpDelta, tpUnit: unit }),
            );
            notifier.setStatus(result.message);
        } catch (error) {
            if (!(error instanceof MutexBusyError)) {
                notifier.setStatus(`자동 익절 실패(${pos.symbol}): ${error.message}`);
            }
        }
    }
    if (streamsChanged) {
        await watchService.syncStreams().catch(() => {});
    }
}

async function reconcileActiveRules(onlyKeys = null) {
    await ensureReady();
    if (!(await hasCredentials())) return;
    const hasAnyEnabled = Object.values(config.rules || {}).some((rule) => Boolean(rule?.autoTp));
    if (!hasAnyEnabled && exceededWaits.size === 0) return;

    const rawPositions = await api.positionRiskFresh();
    for (const raw of Array.isArray(rawPositions) ? rawPositions : []) {
        const pos = pickPosition([raw], raw?.symbol, raw?.positionSide);
        if (!pos) continue;
        const key = positionKeyOf(raw.symbol, pos.positionSide);
        const enriched = { ...pos, key, symbol: raw.symbol };
        positions.set(key, enriched);

        const resolved = resolveRuleForPosition(config.rules, { key, symbol: raw.symbol, positionSide: pos.positionSide });
        const wait = exceededWaits.get(key);
        const activeRule = resolved?.rule;
        let tpDelta;
        let tpUnit;
        let manualWait = false;
        let tpExceededChase = null;
        if (activeRule?.autoTp) {
            if (onlyKeys && !onlyKeys.includes(key) && !onlyKeys.includes(resolved.ruleKey)) continue;
            tpDelta = activeRule.tpDelta;
            tpUnit = activeRule.tpUnit || 'USD';
        } else if (wait?.manualWait) {
            if (onlyKeys && !onlyKeys.includes(key)) continue;
            tpDelta = wait.tpDelta;
            tpUnit = wait.tpUnit || 'USD';
            tpExceededChase = Boolean(wait.chaseOnReturn);
            manualWait = true;
        } else {
            continue;
        }
        if ((cancelGraceUntil.get(key) || 0) > Date.now()) continue;
        try {
            const result = await exec.operationLock.run('tp-auto', () =>
                syncTakeProfitWithPosition({
                    position: enriched,
                    tpDelta,
                    tpUnit,
                    tpExceededChase,
                    manualWait,
                }),
            );
            notifier.setStatus(result.message);
        } catch (error) {
            if (!(error instanceof MutexBusyError)) {
                notifier.setStatus(`자동 익절 실패(${raw.symbol}): ${error.message}`);
            }
        }
    }
}

async function handleOrderEvent(order) {
    await ensureReady();
    const orderId = String(order?.i ?? '');
    const symbol = order?.s;
    const positionSide = order?.ps || 'BOTH';
    const key = symbol ? positionKeyOf(symbol, positionSide) : '';
    const status = order?.X;
    const isTp = isManagedTakeProfitOrder(order);
    const isSl = isManagedStopLossOrder(order);

    const matched = matchTrackedOrderEvent(order, activeChaseOrders.entries());
    if (matched) {
        const { key: chaseKey, active } = matched;
        if (order?.p && config.placedOrders?.[orderId]) {
            config.placedOrders[orderId].price = String(order.p);
        }
        if (syncActiveOrderEvent(active, order)) {
            await settleTerminalTpChase({
                key: chaseKey,
                symbol,
                positionSide,
                orderId,
                status,
                price: order?.p ?? active.price,
            });
            return;
        }
        if (order?.x === 'AMENDMENT' && !hasAutoTpQtyChanged(order, config.placedOrders)) {
            return;
        }
    }

    if (status === 'FILLED') {
        if (settledChaseOrders.has(orderId)) return;
        settledChaseOrders.mark(orderId);
        if (isTp || config.placedOrders?.[orderId]) {
            if (config.placedOrders?.[orderId]) {
                delete config.placedOrders[orderId];
                await saveConfig().catch(() => {});
            }
            if (key) {
                clearCancelGrace(key);
                lastSynced.delete(key);
                await clearExceededWait(key);
            }
            recordTpStatus(`${symbol} 익절 체결 완료 (${order.p})`, { notify: true });
        }
        return;
    }

    if (status === 'CANCELED' || status === 'EXPIRED') {
        const hadPlaced = Boolean(config.placedOrders?.[orderId]);
        if (hadPlaced) {
            delete config.placedOrders[orderId];
            await saveConfig().catch(() => {});
        }
        if (selfCancelingOrderIds.delete(orderId)) {
            return;
        }
        const maybeCloseOrder = isTp || hadPlaced || (!isSl && (order?.R === true || positionSide !== 'BOTH'));
        if (!maybeCloseOrder || !symbol) return;

        const resolved = resolveRuleForPosition(config.rules, { key, symbol, positionSide });
        if (!resolved?.rule?.autoTp) return;

        lastSynced.delete(key);
        scheduleCancelGraceRecheck(key, CANCEL_GRACE_MS);
        recordTpStatus(`${symbol} 익절 주문 취소 감지 — 15초 후 미커버 물량 재계산`, { notify: true });
        return;
    }

    if (status === 'NEW' && order?.x !== 'AMENDMENT' && key && exceededWaits.has(key) && !isTp && !isSl) {
        enqueue(() => reconcileActiveRules([key]));
        return;
    }

    const qtyChanged = hasAutoTpQtyChanged(order, config.placedOrders);
    const isAmendEvent = order?.x === 'AMENDMENT' || (status === 'NEW' && qtyChanged);
    if (!isAmendEvent || !symbol) return;

    const record = config.placedOrders?.[orderId];
    if (record && !qtyChanged) {
        // 가격만 직접 수정한 경우: 기존 주문을 보호하고 추가 재주문을 내지 않는다.
        return;
    }

    const maybeCloseAmend = isTp || Boolean(record) || (!isSl && (order?.R === true || positionSide !== 'BOTH'));
    if (!maybeCloseAmend) return;

    const resolved = resolveRuleForPosition(config.rules, { key, symbol, positionSide });
    if (!resolved?.rule?.autoTp) return;

    lastSynced.delete(key);
    scheduleCancelGraceRecheck(key, AMEND_RECHECK_MS);
    recordTpStatus(`${symbol} 익절 주문 수량 수정 감지 — 2초 후 미커버 물량 재계산`, { notify: true });
}

export function ensureReady() {
    return store.ensureReady();
}

export async function setConfig({ rules } = {}) {
    await ensureReady();
    const prevRules = config.rules || {};
    const nextRules = rules && typeof rules === 'object' ? rules : config.rules;

    const newlyEnabledKeys = Object.entries(nextRules)
        .filter(([key, rule]) => Boolean(rule?.autoTp) && !prevRules[key]?.autoTp)
        .map(([key]) => key);

    config = { ...config, rules: nextRules };

    const recheckKeys = new Set(newlyEnabledKeys);
    for (const [waitKey, wait] of [...exceededWaits.entries()]) {
        const resolved = resolveRuleForPosition(config.rules, wait);
        if (!resolved?.rule?.autoTp && !wait.manualWait) {
            exceededWaits.delete(waitKey);
        } else {
            recheckKeys.add(waitKey);
        }
    }

    await saveConfig();
    await watchService.syncStreams();

    if (recheckKeys.size) {
        for (const key of newlyEnabledKeys) clearCancelGrace(key);
        enqueue(() => reconcileActiveRules([...recheckKeys]));
    }
    return status();
}

export function syncSnapshotPositions(enrichedPositions) {
    const streamsChanged = tracker.syncSnapshotPositions(enrichedPositions, {
        onRemoved: (key) => {
            const waitRemoved = exceededWaits.delete(key);
            const chaseRemoved = activeChaseOrders.delete(key);
            return waitRemoved || chaseRemoved;
        },
    });
    if (streamsChanged) {
        watchService.syncStreams().catch(() => {});
    }
}

export function status() {
    const waitEntries = {};
    for (const [key, wait] of exceededWaits.entries()) {
        waitEntries[key] = {
            symbol: wait.symbol,
            targetPrice: wait.targetPrice,
            targetQty: wait.targetQty,
            lastPrice: wait.lastPrice,
            chaseOnReturn: wait.chaseOnReturn,
            createdAt: wait.createdAt,
        };
    }
    const chaseEntries = {};
    for (const [key, active] of activeChaseOrders.entries()) {
        chaseEntries[key] = {
            orderId: active.orderId,
            price: active.price,
            origQty: active.origQty,
            status: active.status,
        };
    }
    return {
        activeCount: Object.values(config.rules || {}).filter((r) => Boolean(r?.autoTp)).length,
        privateStream: watchService.privateStreamState(),
        exceededWaits: waitEntries,
        activeChaseOrders: chaseEntries,
        lastStatus: notifier.getLastStatus(),
    };
}

export async function placeTakeProfitNow({ key, tpDelta, tpUnit = 'USD', tpExceededChase = null }) {
    return runLockedPositionCommand({
        lockName: 'tp-place',
        key,
        ensureReady,
        handler: async ({ key: targetKey, symbol, positionSide }) => {
            clearCancelGrace(targetKey);
            const position = await tracker.refreshFreshPosition(targetKey, {
                onMissing: async () => {
                    await clearExceededWait(targetKey);
                },
            });
            if (!position) {
                return { kind: 'REJECTED', message: `보유 중인 포지션이 없습니다 (${symbol} ${positionSide})` };
            }
            return syncTakeProfitWithPosition({
                position,
                tpDelta,
                tpUnit,
                tpExceededChase,
                forceReplaceModified: true,
                manualWait: true,
            });
        },
    });
}
