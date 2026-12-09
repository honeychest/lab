import * as api from './binance.js';
import * as exec from './execution.js';
import { hasCredentials } from './keys.js';
import * as watchService from './watch.js';
import { MutexBusyError } from '../core/mutex.js';
import { toSymbolRules } from '../core/filters.js';
import { pickPosition } from '../core/watch.js';
import {
    buildTakeProfitPlan,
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
let loaded = false;
let loadPromise = null;
let tpSequence = 0;
let queue = Promise.resolve();
let onMutatedCallback = null;
const lastSynced = new Map();
const selfCancelingOrderIds = new Set();
const cancelGraceTimers = new Map();
const cancelGraceUntil = new Map();
let lastStatus = null;

export function invalidateKey(key) {
    lastSynced.delete(key);
}

export function setOnMutated(cb) {
    onMutatedCallback = cb;
}

function enqueue(task) {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
}

function wantsPrivate() {
    return Object.values(config.rules || {}).some((rule) => Boolean(rule?.autoTp));
}

function positionKeyOf(symbol, positionSide) {
    return `${symbol}:${positionSide}`;
}

function splitKey(key) {
    const [symbol, positionSide = 'BOTH'] = String(key || '').split(':');
    return { symbol, positionSide };
}

function isOrderAlreadyGoneError(error) {
    return error?.code === -2011;
}

function saveConfig() {
    return chrome.storage.local.set({ [STORAGE_KEY]: config });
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
    for (const order of orders) {
        const orderId = String(order.orderId);
        selfCancelingOrderIds.add(orderId);
        try {
            await api.cancelOrder(symbol, orderId);
        } catch (error) {
            if (!isOrderAlreadyGoneError(error)) {
                selfCancelingOrderIds.delete(orderId);
                throw error;
            }
        }
        if (config.placedOrders?.[orderId]) {
            delete config.placedOrders[orderId];
        }
    }
}

async function syncTakeProfitWithPosition({
    position,
    tpDelta,
    tpUnit = 'USD',
    forceReplaceModified = false,
}) {
    const [info, mark] = await Promise.all([
        api.symbolInfo(position.symbol),
        api.markPrice(position.symbol).catch(() => null),
    ]);
    const rules = toSymbolRules(info);
    const plan = buildTakeProfitPlan({
        position,
        delta: tpDelta,
        unit: tpUnit,
        rules,
        markPrice: mark?.markPrice ?? null,
        clientOrderId: tpClientOrderId(++tpSequence),
    });
    if (!plan.ok) return { kind: 'REJECTED', message: plan.reason };

    const openOrders = await api.openOrders(position.symbol);
    let configDirty = prunePlacedOrders(position.symbol, position.positionSide, openOrders);
    const adj = planTakeProfitAdjustment({
        openOrders,
        position,
        targetPrice: plan.price,
        rules,
        placedOrders: config.placedOrders,
        forceReplaceModified,
    });

    const key = positionKeyOf(position.symbol, position.positionSide);
    if (adj.action === 'SKIP') {
        if (adj.cancelOrders.length) {
            await cancelStaleOrders(position.symbol, adj.cancelOrders);
            api.clearAccountCache();
            onMutatedCallback?.();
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
            price: plan.price,
            quantity: '0',
            side: plan.orderSide,
            message: `${position.symbol} 기존 수동/수정 익절 주문(${adj.protectedCount}건)으로 전량 커버되어 자동 익절을 유지합니다`,
        };
    }

    if (adj.action === 'KEEP') {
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
            price: plan.price,
            quantity: adj.targetQty,
            side: plan.orderSide,
            message: `이미 동일한 목표가 익절 주문이 대기 중입니다 (${plan.price})`,
        };
    }

    const finalPlan = adj.targetQty === plan.quantity
        ? plan
        : buildTakeProfitPlan({
            position,
            delta: tpDelta,
            unit: tpUnit,
            rules,
            markPrice: mark?.markPrice ?? null,
            clientOrderId: tpClientOrderId(++tpSequence),
            targetQty: adj.targetQty,
        });
    if (!finalPlan.ok) {
        if (configDirty) await saveConfig();
        return { kind: 'REJECTED', message: finalPlan.reason };
    }

    if (adj.cancelOrders.length) {
        await cancelStaleOrders(position.symbol, adj.cancelOrders);
        configDirty = true;
    }
    const order = await api.placeOrder(finalPlan.params, { test: false });
    config.placedOrders[String(order.orderId)] = {
        symbol: position.symbol,
        positionSide: position.positionSide,
        price: String(order.price || finalPlan.price),
        origQty: String(order.origQty || finalPlan.quantity),
        createdAt: Date.now(),
    };
    await saveConfig();
    api.clearAccountCache();
    onMutatedCallback?.();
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
    const stale = (Array.isArray(openOrders) ? openOrders : []).filter((order) => {
        if (!isManagedTakeProfitOrder(order)) return false;
        if (positionSide !== 'BOTH') return order.positionSide === positionSide;
        return order.positionSide === 'BOTH' || order.positionSide === undefined;
    });
    if (!stale.length) return;
    await cancelStaleOrders(symbol, stale);
    api.clearAccountCache();
    onMutatedCallback?.();
}

async function handleAccountPositions(positions) {
    await ensureReady();
    if (!(await hasCredentials())) return;
    const parsed = parseAccountUpdatePositions(positions);
    if (parsed.length) onMutatedCallback?.();
    for (const pos of parsed) {
        const resolved = resolveRuleForPosition(config.rules, pos);
        if (pos.closed) {
            clearCancelGrace(pos.key);
            lastSynced.delete(pos.key);
            if (prunePlacedOrders(pos.symbol, pos.positionSide, [])) {
                await saveConfig().catch(() => {});
            }
            if (resolved?.rule?.autoTp) {
                await exec.operationLock.run('tp-cleanup', () => cleanupClosedPositionOrders(pos.symbol, pos.positionSide))
                    .catch(() => {});
            }
            continue;
        }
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
            lastStatus = { at: Date.now(), message: result.message };
        } catch (error) {
            if (!(error instanceof MutexBusyError)) {
                lastStatus = { at: Date.now(), message: `자동 익절 실패(${pos.symbol}): ${error.message}` };
            }
        }
    }
}

async function reconcileActiveRules(onlyKeys = null) {
    await ensureReady();
    if (!(await hasCredentials())) return;
    const hasAnyEnabled = Object.values(config.rules || {}).some((rule) => Boolean(rule?.autoTp));
    if (!hasAnyEnabled) return;

    const rawPositions = await api.positionRiskFresh();
    for (const raw of Array.isArray(rawPositions) ? rawPositions : []) {
        const pos = pickPosition([raw], raw?.symbol, raw?.positionSide);
        if (!pos) continue;
        const key = positionKeyOf(raw.symbol, pos.positionSide);
        const resolved = resolveRuleForPosition(config.rules, { key, symbol: raw.symbol, positionSide: pos.positionSide });
        if (!resolved?.rule?.autoTp) continue;
        if (onlyKeys && !onlyKeys.includes(key) && !onlyKeys.includes(resolved.ruleKey)) continue;
        if ((cancelGraceUntil.get(key) || 0) > Date.now()) continue;
        const enriched = { ...pos, key, symbol: raw.symbol };
        const rule = resolved.rule;
        try {
            const result = await exec.operationLock.run('tp-auto', () =>
                syncTakeProfitWithPosition({ position: enriched, tpDelta: rule.tpDelta, tpUnit: rule.tpUnit || 'USD' }),
            );
            lastStatus = { at: Date.now(), message: result.message };
        } catch (error) {
            if (!(error instanceof MutexBusyError)) {
                lastStatus = { at: Date.now(), message: `자동 익절 실패(${raw.symbol}): ${error.message}` };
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
    const isTp = isManagedTakeProfitOrder({ clientOrderId: order?.c });
    const isSl = typeof order?.c === 'string' && order.c.startsWith('chs-sl-');

    if (status === 'FILLED') {
        if (isTp || config.placedOrders?.[orderId]) {
            if (config.placedOrders?.[orderId]) {
                delete config.placedOrders[orderId];
                await saveConfig().catch(() => {});
            }
            if (key) {
                clearCancelGrace(key);
                lastSynced.delete(key);
            }
            lastStatus = {
                at: Date.now(),
                message: `${symbol} 익절 체결 완료 (${order.p})`,
            };
            onMutatedCallback?.();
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
        lastStatus = {
            at: Date.now(),
            message: `${symbol} 익절 주문 취소 감지 — 15초 후 미커버 물량 재계산`,
        };
        onMutatedCallback?.();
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
    lastStatus = {
        at: Date.now(),
        message: `${symbol} 익절 주문 수량 수정 감지 — 2초 후 미커버 물량 재계산`,
    };
    onMutatedCallback?.();
}

export async function ensureReady() {
    if (loaded) return;
    if (!loadPromise) {
        loadPromise = chrome.storage.local.get(STORAGE_KEY)
            .then((stored) => {
                const saved = stored[STORAGE_KEY];
                if (saved && typeof saved === 'object') {
                    config = {
                        rules: saved.rules && typeof saved.rules === 'object' ? saved.rules : {},
                        placedOrders: saved.placedOrders && typeof saved.placedOrders === 'object' ? saved.placedOrders : {},
                    };
                }
                watchService.registerStreamConsumer('auto-tp', {
                    wantsPrivate,
                    onAccount: (positions) => enqueue(() => handleAccountPositions(positions)),
                    onOrder: (order) => enqueue(() => handleOrderEvent(order)),
                    onReconnect: (name) => {
                        if (name === 'private') enqueue(() => reconcileActiveRules());
                    },
                });
                loaded = true;
            })
            .catch((error) => {
                loadPromise = null;
                throw error;
            });
    }
    return loadPromise;
}

export async function setConfig({ rules } = {}) {
    await ensureReady();
    const prevRules = config.rules || {};
    const nextRules = rules && typeof rules === 'object' ? rules : config.rules;

    const newlyEnabledKeys = Object.entries(nextRules)
        .filter(([key, rule]) => Boolean(rule?.autoTp) && !prevRules[key]?.autoTp)
        .map(([key]) => key);

    config = { ...config, rules: nextRules };
    await saveConfig();
    await watchService.syncStreams();

    if (newlyEnabledKeys.length) {
        for (const key of newlyEnabledKeys) clearCancelGrace(key);
        enqueue(() => reconcileActiveRules(newlyEnabledKeys));
    }
    return status();
}

export function status() {
    return {
        activeCount: Object.values(config.rules || {}).filter((r) => Boolean(r?.autoTp)).length,
        privateStream: watchService.privateStreamState(),
        lastStatus,
    };
}

export async function placeTakeProfitNow({ key, tpDelta, tpUnit = 'USD' }) {
    await ensureReady();
    if (!(await hasCredentials())) return { kind: 'NEED_KEY' };
    const { symbol, positionSide } = splitKey(key);
    if (!symbol) return { kind: 'REJECTED', message: '선택된 포지션이 없습니다' };
    clearCancelGrace(key);

    return exec.operationLock.run('tp-place', async () => {
        const rawPositions = await api.positionRiskFresh();
        const found = pickPosition(rawPositions, symbol, positionSide);
        if (!found) {
            return { kind: 'REJECTED', message: `보유 중인 포지션이 없습니다 (${symbol} ${positionSide})` };
        }
        const position = { ...found, key, symbol };
        return syncTakeProfitWithPosition({ position, tpDelta, tpUnit, forceReplaceModified: true });
    }).catch((error) => {
        if (error instanceof MutexBusyError) {
            return { kind: 'BUSY', message: `다른 작업이 진행 중입니다(${error.label})` };
        }
        throw error;
    });
}
