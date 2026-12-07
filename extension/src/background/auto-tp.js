import * as api from './binance.js';
import * as exec from './execution.js';
import { hasCredentials } from './keys.js';
import * as watchService from './watch.js';
import { MutexBusyError } from '../core/mutex.js';
import { toSymbolRules } from '../core/filters.js';
import { pickPosition } from '../core/watch.js';
import {
    buildTakeProfitPlan,
    diffManagedTakeProfitOrders,
    isManagedTakeProfitOrder,
    parseAccountUpdatePositions,
    resolveRuleForPosition,
    tpClientOrderId,
} from '../core/take-profit.js';

const STORAGE_KEY = 'autoTpConfig';
let config = { rules: {} };
let loaded = false;
let loadPromise = null;
let tpSequence = 0;
let queue = Promise.resolve();
let onMutatedCallback = null;
const lastSynced = new Map();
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

async function cancelStaleOrders(symbol, orders) {
    for (const order of orders) {
        try {
            await api.cancelOrder(symbol, String(order.orderId));
        } catch (error) {
            if (!isOrderAlreadyGoneError(error)) throw error;
        }
    }
}

async function syncTakeProfitWithPosition({ position, tpDelta, tpUnit = 'USD' }) {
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
    const diff = diffManagedTakeProfitOrders({
        openOrders,
        symbol: position.symbol,
        positionSide: position.positionSide,
        targetPrice: plan.price,
        targetQty: plan.quantity,
    });

    const key = positionKeyOf(position.symbol, position.positionSide);
    if (diff.action === 'KEEP') {
        lastSynced.set(key, {
            sizeAbs: position.sizeAbs,
            entryPrice: position.entryPrice,
            tpDelta: String(tpDelta),
            tpUnit,
        });
        return {
            kind: 'TP_KEPT',
            key,
            order: diff.order,
            price: plan.price,
            quantity: plan.quantity,
            side: plan.orderSide,
            message: `이미 동일한 목표가 익절 주문이 대기 중입니다 (${plan.price})`,
        };
    }

    if (diff.cancelOrders.length) {
        await cancelStaleOrders(position.symbol, diff.cancelOrders);
    }
    const order = await api.placeOrder(plan.params, { test: false });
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
        price: plan.price,
        quantity: plan.quantity,
        side: plan.orderSide,
        replacedCount: diff.cancelOrders.length,
        message: `${position.symbol} 익절 주문 완료: ${plan.orderSide} ${plan.quantity} @ ${plan.price}`,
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
            lastSynced.delete(pos.key);
            if (resolved?.rule?.autoTp) {
                await exec.operationLock.run('tp-cleanup', () => cleanupClosedPositionOrders(pos.symbol, pos.positionSide))
                    .catch(() => {});
            }
            continue;
        }
        const rule = resolved?.rule;
        if (!rule?.autoTp) continue;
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

export async function ensureReady() {
    if (loaded) return;
    if (!loadPromise) {
        loadPromise = chrome.storage.local.get(STORAGE_KEY)
            .then((stored) => {
                const saved = stored[STORAGE_KEY];
                if (saved && typeof saved === 'object') {
                    config = {
                        rules: saved.rules && typeof saved.rules === 'object' ? saved.rules : {},
                    };
                }
                watchService.registerStreamConsumer('auto-tp', {
                    wantsPrivate,
                    onAccount: (positions) => enqueue(() => handleAccountPositions(positions)),
                    onOrder: (order) => {
                        if (isManagedTakeProfitOrder({ clientOrderId: order?.c }) && order?.X === 'FILLED') {
                            const key = positionKeyOf(order.s, order.ps || 'BOTH');
                            lastSynced.delete(key);
                            lastStatus = {
                                at: Date.now(),
                                message: `${order.s} 익절 체결 완료 (${order.p})`,
                            };
                            onMutatedCallback?.();
                        }
                    },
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

    config = { rules: nextRules };
    await chrome.storage.local.set({ [STORAGE_KEY]: config });
    await watchService.syncStreams();

    if (newlyEnabledKeys.length) {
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

    return exec.operationLock.run('tp-place', async () => {
        const rawPositions = await api.positionRiskFresh();
        const found = pickPosition(rawPositions, symbol, positionSide);
        if (!found) {
            return { kind: 'REJECTED', message: `보유 중인 포지션이 없습니다 (${symbol} ${positionSide})` };
        }
        const position = { ...found, key, symbol };
        return syncTakeProfitWithPosition({ position, tpDelta, tpUnit });
    }).catch((error) => {
        if (error instanceof MutexBusyError) {
            return { kind: 'BUSY', message: `다른 작업이 진행 중입니다(${error.label})` };
        }
        throw error;
    });
}
