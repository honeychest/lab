import * as api from './binance.js';
import * as autoDca from './auto-dca.js';
import * as exec from './execution.js';
import { hasCredentials } from './keys.js';
import * as watchService from './watch.js';
import * as autoTp from './auto-tp.js';
import { cancelOrdersSafe, executeChaseModify, placeGtxCloseWithRetry } from './chase-runner.js';
import { MutexBusyError } from '../core/mutex.js';
import { toSymbolRules } from '../core/filters.js';
import {
    STALE_PRICE_MS,
    createModifyIdGenerator,
    createSettledOrderTracker,
    isTerminalOrderStatus,
    positionKeyOf,
    splitPositionKey,
} from '../core/chase.js';
import { createSerialQueue, pickPosition } from '../core/watch.js';
import {
    GLOBAL_ALT_RULE_KEY,
    GLOBAL_BTC_RULE_KEY,
    isGlobalRuleKey,
    parseAccountUpdatePositions,
    resolveRuleForPosition,
} from '../core/take-profit.js';
import {
    buildStopLossOrderParams,
    computeSliceQuantity,
    findOpenStopLossOrders,
    findTpOrdersToCancelForSl,
    isManagedStopLossOrder,
    shouldTriggerStopLoss,
    slClientOrderId,
    updateBaselineQty,
} from '../core/stop-loss.js';

const STORAGE_KEY = 'autoSlConfig';

let config = { rules: {}, baselines: {}, lastTrigger: null };
let loaded = false;
let loadPromise = null;
let slSequence = 0;
const enqueue = createSerialQueue();
let onMutatedCallback = null;

const modifyIdGen = createModifyIdGenerator();
const positions = new Map();
const latestPrices = new Map();
const activeOrders = new Map();
const cooldowns = new Map();
const cooldownTimers = new Map();
const settledOrders = createSettledOrderTracker(200);
let lastStatus = null;

export function setOnMutated(cb) {
    onMutatedCallback = cb;
}

function saveConfig() {
    return chrome.storage.local.set({ [STORAGE_KEY]: config });
}

function wantsPrivate() {
    if (activeOrders.size > 0) return true;
    return Object.values(config.rules || {}).some((r) => Boolean(r?.slEnabled));
}

const ENTRY_GRACE_MS = 2_000;
const positionOpenedAt = new Map();

function marketStreams() {
    const streams = new Set();
    for (const pos of positions.values()) {
        if (!pos?.symbol) continue;
        const resolved = resolveRuleForPosition(config.rules, pos);
        if (!resolved?.rule?.slEnabled) continue;
        const streamSymbol = pos.symbol.toLowerCase();
        streams.add(resolved.rule.slBasis === 'LAST' ? `${streamSymbol}@aggTrade` : `${streamSymbol}@markPrice@1s`);
    }
    if (positions.size === 0) {
        for (const [key, rule] of Object.entries(config.rules || {})) {
            if (!rule?.slEnabled || isGlobalRuleKey(key)) continue;
            const { symbol } = splitPositionKey(key);
            if (!symbol) continue;
            const streamSymbol = symbol.toLowerCase();
            streams.add(rule.slBasis === 'LAST' ? `${streamSymbol}@aggTrade` : `${streamSymbol}@markPrice@1s`);
        }
    }
    return [...streams];
}

function publicStreams() {
    const streams = new Set();
    for (const active of activeOrders.values()) {
        if (active?.symbol) streams.add(`${active.symbol.toLowerCase()}@bookTicker`);
    }
    return [...streams];
}

function setBaselineFor(key, currentSize) {
    const prev = config.baselines?.[key] || null;
    const next = updateBaselineQty({
        currentSize,
        previousSize: prev?.lastSize ?? null,
        previousBaseline: prev?.baselineQty ?? null,
    });
    if (!next.baselineQty) {
        if (config.baselines?.[key]) {
            delete config.baselines[key];
            saveConfig().catch(() => { });
        }
        return null;
    }
    config.baselines[key] = next;
    saveConfig().catch(() => { });
    return next.baselineQty;
}

function clearCooldownTimer(key) {
    const id = cooldownTimers.get(key);
    if (id !== undefined) {
        clearTimeout(id);
        cooldownTimers.delete(key);
    }
}

function scheduleCooldownRecheck(key, cooldownSec) {
    clearCooldownTimer(key);
    const ms = Math.max(1, Number(cooldownSec) || 10) * 1000;
    const until = Date.now() + ms;
    cooldowns.set(key, until);
    cooldownTimers.set(key, setTimeout(() => {
        cooldownTimers.delete(key);
        enqueue(() => evaluateKey(key));
    }, ms + 50));
}

function registerActiveSlOrder(key, order, fallbackSide) {
    activeOrders.set(key, {
        key,
        symbol: order.symbol,
        orderId: String(order.orderId),
        clientOrderId: String(order.clientOrderId || ''),
        side: order.side || fallbackSide,
        positionSide: order.positionSide || splitPositionKey(key).positionSide,
        type: order.type || 'LIMIT',
        price: String(order.price),
        origQty: String(order.origQty),
        executedQty: String(order.executedQty ?? '0'),
        status: order.status || 'NEW',
        modifyTimes: [],
        expectedAmendments: [],
    });
}

async function runStopLossOrder({ position, rule }) {
    const key = position.key;
    const baselineQty = setBaselineFor(key, position.sizeAbs);
    const info = await api.symbolInfo(position.symbol);
    const rules = toSymbolRules(info);

    const slice = computeSliceQuantity({
        currentSize: position.sizeAbs,
        baselineQty,
        pct: rule.slPct,
        rules,
    });
    if (!slice.ok) return { kind: 'REJECTED', message: slice.reason };

    const openOrders = await api.openOrders(position.symbol);
    const existingSl = findOpenStopLossOrders({
        openOrders,
        symbol: position.symbol,
        positionSide: position.positionSide,
    });
    if (existingSl.length) {
        registerActiveSlOrder(key, existingSl[0], position.direction === 'LONG' ? 'SELL' : 'BUY');
        await watchService.syncStreams();
        return {
            kind: 'REJECTED',
            message: `이미 진행 중인 손절 주문이 있습니다 (${existingSl[0].price})`,
        };
    }

    const tpToCancel = findTpOrdersToCancelForSl({
        openOrders,
        symbol: position.symbol,
        positionSide: position.positionSide,
        currentSize: position.sizeAbs,
        slQty: slice.quantity,
    });
    if (tpToCancel.length) {
        await cancelOrdersSafe(position.symbol, tpToCancel);
        autoTp.invalidateKey(key);
    }

    const placed = await placeGtxCloseWithRetry({
        position,
        quantity: slice.quantity,
        rules,
        clientOrderId: slClientOrderId(++slSequence),
    });
    if (!placed.ok) return { kind: 'REJECTED', message: placed.reason };

    registerActiveSlOrder(key, placed.order, placed.orderSide);
    api.clearAccountCache();
    onMutatedCallback?.();
    await watchService.syncStreams();

    return {
        kind: 'SL_PLACED',
        key,
        order: placed.order,
        price: placed.price,
        quantity: slice.quantity,
        side: placed.orderSide,
        trimmedTpCount: tpToCancel.length,
        message: `${position.symbol} GTX 손절 발주 → Chase 시작: ${placed.orderSide} ${slice.quantity} @ ${placed.price}`,
    };
}

async function settleTerminalSlOrder({
    key,
    symbol,
    positionSide,
    side = null,
    orderId,
    status,
    price = null,
    avgPrice = null,
    lastPrice = null,
    executedQty = '0',
}) {
    const cleanId = String(orderId ?? '');
    if (settledOrders.has(cleanId)) return false;

    const active = activeOrders.get(key);
    if (active && (!cleanId || active.orderId === cleanId)) {
        activeOrders.delete(key);
    }
    settledOrders.mark(cleanId);

    const rule = resolveRuleForPosition(config.rules, {
        key,
        symbol,
        positionSide,
    })?.rule || {};
    const effectiveQty = executedQty ?? active?.executedQty ?? '0';
    const effectiveSide = side || active?.side || (positions.get(key)?.direction === 'LONG' ? 'SELL' : 'BUY');
    const posDirection = effectiveSide === 'SELL' ? 'LONG' : 'SHORT';
    const fillPrice = Number(avgPrice) > 0
        ? String(avgPrice)
        : (Number(lastPrice) > 0 ? String(lastPrice) : String(price ?? active?.price ?? ''));

    if (status === 'FILLED') {
        lastStatus = { at: Date.now(), message: `${symbol} 손절 체결 완료 (${effectiveQty} @ ${fillPrice || '-'})` };
        api.clearAccountCache();
        onMutatedCallback?.();
        if (Number(rule.slPct) < 100 && cleanId && Number(effectiveQty || 0) > 0 && Number(fillPrice) > 0) {
            await autoReentry.recordStopLossFill({
                symbol,
                positionSide,
                direction: posDirection,
                orderId: cleanId,
                executedQty: effectiveQty,
                fillPrice,
            });
        }
        await watchService.syncStreams();
        if (rule.slEnabled) {
            scheduleCooldownRecheck(key, rule.slCooldown);
        }
        return true;
    }

    if ((status === 'CANCELED' || status === 'EXPIRED') && Number(effectiveQty || 0) > 0 && Number(rule.slPct) < 100 && cleanId && Number(fillPrice) > 0) {
        await autoReentry.recordStopLossFill({
            symbol,
            positionSide,
            direction: posDirection,
            orderId: cleanId,
            executedQty: effectiveQty,
            fillPrice,
        });
    }
    lastStatus = { at: Date.now(), message: `${symbol} 손절 주문 종료(${status})` };
    onMutatedCallback?.();
    await watchService.syncStreams();
    if (rule.slEnabled && status !== 'CANCELED') {
        scheduleCooldownRecheck(key, rule.slCooldown);
    }
    return true;
}

async function sendChaseModify(key, bestSameSide) {
    return executeChaseModify({
        lockName: 'sl-chase',
        getCurrent: () => activeOrders.get(key),
        modifyIdGen,
        bestSameSide,
        onChased: ({ current, price }) => {
            lastStatus = { at: Date.now(), message: `${current.symbol} 손절 Chase: → ${price}` };
            onMutatedCallback?.();
        },
        onGone: async (current, finalOrder) => {
            await enqueue(async () => {
                const finalStatus = finalOrder?.status;
                if (isTerminalOrderStatus(finalStatus)) {
                    await settleTerminalSlOrder({
                        key,
                        symbol: current.symbol,
                        positionSide: current.positionSide,
                        side: current.side,
                        orderId: current.orderId,
                        status: finalStatus,
                        price: finalOrder?.price ?? current.price,
                        avgPrice: finalOrder?.avgPrice,
                        executedQty: finalOrder?.executedQty ?? current.executedQty,
                    });
                    return;
                }
                if (activeOrders.get(key)?.orderId === String(current.orderId)) {
                    activeOrders.delete(key);
                    await watchService.syncStreams();
                }
            });
        },
    });
}

async function evaluateKey(key) {
    if (!(await hasCredentials())) return;
    if (activeOrders.has(key)) return;

    const until = cooldowns.get(key) || 0;
    if (Date.now() < until) return;

    const pos = positions.get(key);
    if (!pos) return;
    const resolved = resolveRuleForPosition(config.rules, pos);
    const rule = resolved?.rule;
    if (!rule?.slEnabled) return;

    const priceBag = latestPrices.get(pos.symbol) || {};
    const refPrice = rule.slBasis === 'LAST' ? priceBag.LAST : priceBag.MARK;
    const priceAt = rule.slBasis === 'LAST' ? priceBag.lastAt : priceBag.markAt;
    if (!refPrice || !priceAt || Date.now() - priceAt > STALE_PRICE_MS) return;

    const openedAt = positionOpenedAt.get(key) || 0;
    const elapsedSinceOpen = Date.now() - openedAt;
    if (openedAt && elapsedSinceOpen < ENTRY_GRACE_MS) {
        if (!cooldownTimers.has(key)) {
            const waitMs = ENTRY_GRACE_MS - elapsedSinceOpen + 50;
            cooldownTimers.set(key, setTimeout(() => {
                cooldownTimers.delete(key);
                enqueue(() => evaluateKey(key));
            }, waitMs));
        }
        return;
    }

    const check = shouldTriggerStopLoss({
        position: pos,
        refPrice,
        lossThreshold: rule.slLoss,
    });
    if (!check.triggered) return;

    try {
        const result = await exec.operationLock.run('sl-auto', async () => {
            if (activeOrders.has(key)) return null;
            const rawPositions = await api.positionRiskFresh();
            const { symbol, positionSide } = splitPositionKey(key);
            const fresh = pickPosition(rawPositions, symbol, positionSide);
            if (!fresh) {
                positions.delete(key);
                positionOpenedAt.delete(key);
                setBaselineFor(key, '0');
                return null;
            }
            const freshPos = { ...fresh, key, symbol };
            positions.set(key, freshPos);

            const confirmPrice = rule.slBasis === 'LAST'
                ? (await api.tickerPrice(symbol))?.price
                : (await api.premiumIndex(symbol))?.markPrice;
            if (!confirmPrice) return null;

            const recheck = shouldTriggerStopLoss({
                position: freshPos,
                refPrice: confirmPrice,
                lossThreshold: rule.slLoss,
            });
            if (!recheck.triggered) return null;

            await autoDca.abortDcaForStopLoss(key);
            const placed = await runStopLossOrder({ position: freshPos, rule });
            if (placed?.kind === 'SL_PLACED') {
                config.lastTrigger = {
                    at: Date.now(),
                    key,
                    symbol: freshPos.symbol,
                    ruleKey: resolved?.ruleKey || null,
                    entryPrice: freshPos.entryPrice,
                    basis: rule.slBasis || 'MARK',
                    refPrice: String(confirmPrice),
                    pnl: recheck.pnl,
                    slLoss: String(rule.slLoss),
                    slPct: String(rule.slPct),
                };
                await saveConfig().catch(() => {});
                placed.message = `${placed.message} [진입 ${freshPos.entryPrice} · ${rule.slBasis} ${confirmPrice} · PnL ${recheck.pnl}$ ≤ -${rule.slLoss}$]`;
            }
            return placed;
        });
        if (result?.message) {
            lastStatus = { at: Date.now(), message: result.message };
        }
    } catch (error) {
        if (error instanceof MutexBusyError) {
            scheduleCooldownRecheck(key, 1);
        } else {
            lastStatus = { at: Date.now(), message: `자동 손절 오류(${pos.symbol}): ${error.message}` };
            scheduleCooldownRecheck(key, Math.max(5, Number(rule.slCooldown) || 10));
        }
    }
}

async function handleOrderEvent(order) {
    const cid = order?.c;
    const orderId = String(order?.i ?? '');
    let matchedKey = null;
    for (const [key, active] of activeOrders.entries()) {
        if ((cid && active.clientOrderId === cid) || active.orderId === orderId) {
            matchedKey = key;
            break;
        }
    }
    if (!matchedKey && !isManagedStopLossOrder({ c: cid })) return;
    if (!matchedKey) {
        matchedKey = order?.s ? positionKeyOf(order.s, order.ps || 'BOTH') : null;
    }
    if (!matchedKey) return;

    const active = activeOrders.get(matchedKey) || null;
    const status = order?.X;
    if (active) {
        if (order?.p) active.price = String(order.p);
        if (order?.z !== undefined) active.executedQty = String(order.z);
        if (status) active.status = status;
    }

    if (isTerminalOrderStatus(status)) {
        await settleTerminalSlOrder({
            key: matchedKey,
            symbol: active?.symbol || order?.s || splitPositionKey(matchedKey).symbol,
            positionSide: active?.positionSide || order?.ps || splitPositionKey(matchedKey).positionSide || 'BOTH',
            side: active?.side || order?.S || null,
            orderId,
            status,
            price: order?.p ?? active?.price,
            avgPrice: order?.ap,
            lastPrice: order?.L,
            executedQty: order?.z ?? active?.executedQty,
        });
    }
}

async function handleAccountPositions(rawUpdates) {
    const parsed = parseAccountUpdatePositions(rawUpdates);
    if (parsed.length) onMutatedCallback?.();
    let streamNeedsRefresh = false;

    for (const pos of parsed) {
        const resolved = resolveRuleForPosition(config.rules, pos);
        if (pos.closed) {
            positions.delete(pos.key);
            positionOpenedAt.delete(pos.key);
            setBaselineFor(pos.key, '0');
            cooldowns.delete(pos.key);
            clearCooldownTimer(pos.key);
            if (activeOrders.delete(pos.key)) streamNeedsRefresh = true;
            if (resolved?.rule?.slEnabled) streamNeedsRefresh = true;
            continue;
        }
        const isNewOpen = !positions.has(pos.key);
        if (isNewOpen) positionOpenedAt.set(pos.key, Date.now());
        positions.set(pos.key, pos);
        setBaselineFor(pos.key, pos.sizeAbs);
        if (resolved?.rule?.slEnabled) {
            streamNeedsRefresh = true;
            await evaluateKey(pos.key);
        }
    }
    if (streamNeedsRefresh) {
        await watchService.syncStreams();
    }
}

async function reconcileState() {
    await ensureReady();
    if (!(await hasCredentials())) return;
    const enabledKeys = Object.entries(config.rules || {})
        .filter(([, rule]) => Boolean(rule?.slEnabled))
        .map(([key]) => key);
    if (!enabledKeys.length && activeOrders.size === 0) return;

    const rawPositions = await api.positionRiskFresh().catch(() => null);
    const activeMatchedKeys = [];
    if (Array.isArray(rawPositions)) {
        const seenKeys = new Set();
        for (const raw of rawPositions) {
            const found = pickPosition([raw], raw?.symbol, raw?.positionSide);
            if (!found) continue;
            const key = `${raw.symbol}:${found.positionSide}`;
            seenKeys.add(key);
            const resolved = resolveRuleForPosition(config.rules, { key, symbol: raw.symbol, positionSide: found.positionSide });
            if (!resolved?.rule?.slEnabled) continue;
            const enriched = { ...found, key, symbol: raw.symbol };
            positions.set(key, enriched);
            setBaselineFor(key, enriched.sizeAbs);
            activeMatchedKeys.push(key);
        }
        for (const key of [...positions.keys()]) {
            if (!seenKeys.has(key)) {
                positions.delete(key);
                setBaselineFor(key, '0');
            }
        }
    }

    const symbolsToCheck = [...new Set([
        ...[...positions.values()].map((p) => p.symbol),
        ...[...activeOrders.values()].map((o) => o.symbol),
    ])];
    for (const symbol of symbolsToCheck) {
        const openOrders = await api.openOrders(symbol).catch(() => []);
        for (const order of openOrders) {
            if (!isManagedStopLossOrder(order)) continue;
            const key = `${symbol}:${order.positionSide || 'BOTH'}`;
            if (!activeOrders.has(key)) registerActiveSlOrder(key, order, order.side);
        }
    }
    await watchService.syncStreams();
    for (const key of activeMatchedKeys) {
        await evaluateKey(key);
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
                        baselines: saved.baselines && typeof saved.baselines === 'object' ? saved.baselines : {},
                        lastTrigger: saved.lastTrigger && typeof saved.lastTrigger === 'object' ? saved.lastTrigger : null,
                    };
                }
                watchService.registerStreamConsumer('auto-sl', {
                    wantsPrivate,
                    marketStreams,
                    publicStreams,
                    onPrice: (symbol, update, combined) => {
                        const prev = latestPrices.get(symbol) || {};
                        const now = Date.now();
                        latestPrices.set(symbol, {
                            ...prev,
                            ...combined,
                            ...(update?.LAST !== undefined ? { lastAt: now } : {}),
                            ...(update?.MARK !== undefined ? { markAt: now } : {}),
                        });
                        for (const [key, pos] of positions.entries()) {
                            const resolved = resolveRuleForPosition(config.rules, pos);
                            if (pos.symbol === symbol && resolved?.rule?.slEnabled) {
                                enqueue(() => evaluateKey(key));
                            }
                        }
                    },
                    onBook: (symbol, book) => {
                        for (const [key, active] of activeOrders.entries()) {
                            if (active.symbol === symbol) {
                                const best = active.side === 'BUY' ? book.bid : book.ask;
                                enqueue(() => sendChaseModify(key, best));
                            }
                        }
                    },
                    onAccount: (updates) => enqueue(() => handleAccountPositions(updates)),
                    onOrder: (order) => enqueue(() => handleOrderEvent(order)),
                    onReconnect: (name) => {
                        if (name === 'private' || name === 'market') {
                            enqueue(() => reconcileState());
                        }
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

    const newlyEnabled = Object.entries(nextRules)
        .filter(([key, rule]) => Boolean(rule?.slEnabled) && !prevRules[key]?.slEnabled)
        .map(([key]) => key);

    config = { ...config, rules: nextRules };
    await saveConfig();
    await watchService.syncStreams();

    if (newlyEnabled.length) {
        enqueue(() => reconcileState());
    }
    return status();
}

export function syncSnapshotPositions(enrichedPositions) {
    if (!Array.isArray(enrichedPositions)) return;
    const presentKeys = new Set();
    for (const pos of enrichedPositions) {
        presentKeys.add(pos.key);
        positions.set(pos.key, {
            key: pos.key,
            symbol: pos.symbol,
            positionSide: pos.positionSide,
            direction: pos.direction,
            sizeAbs: pos.sizeAbs,
            entryPrice: pos.entryPrice,
        });
        setBaselineFor(pos.key, pos.sizeAbs);
        if (pos.lastPrice || pos.markPrice) {
            const now = Date.now();
            latestPrices.set(pos.symbol, {
                ...(latestPrices.get(pos.symbol) || {}),
                ...(pos.lastPrice ? { LAST: pos.lastPrice, lastAt: now } : {}),
                ...(pos.markPrice ? { MARK: pos.markPrice, markAt: now } : {}),
            });
        }
    }
    for (const key of [...positions.keys()]) {
        if (!presentKeys.has(key)) {
            positions.delete(key);
            setBaselineFor(key, '0');
        }
    }
}

export function status() {
    const activeEntries = {};
    for (const [key, order] of activeOrders.entries()) {
        activeEntries[key] = {
            orderId: order.orderId,
            price: order.price,
            origQty: order.origQty,
            status: order.status,
        };
    }
    const cooldownEntries = {};
    const now = Date.now();
    for (const [key, until] of cooldowns.entries()) {
        if (until > now) cooldownEntries[key] = until;
    }
    const resolvedRules = {};
    for (const [key, pos] of positions.entries()) {
        const resolved = resolveRuleForPosition(config.rules, pos);
        if (resolved?.rule) {
            resolvedRules[key] = {
                ruleKey: resolved.ruleKey,
                slEnabled: Boolean(resolved.rule.slEnabled),
                slLoss: String(resolved.rule.slLoss ?? ''),
                slPct: String(resolved.rule.slPct ?? ''),
                slBasis: String(resolved.rule.slBasis ?? 'MARK'),
            };
        }
    }
    const globalSlLosses = {
        BTC: config.rules?.[GLOBAL_BTC_RULE_KEY]?.slLoss !== undefined ? String(config.rules[GLOBAL_BTC_RULE_KEY].slLoss) : null,
        ALT: config.rules?.[GLOBAL_ALT_RULE_KEY]?.slLoss !== undefined ? String(config.rules[GLOBAL_ALT_RULE_KEY].slLoss) : null,
    };
    return {
        activeCount: Object.values(config.rules || {}).filter((r) => Boolean(r?.slEnabled)).length,
        baselines: { ...config.baselines },
        activeOrders: activeEntries,
        cooldowns: cooldownEntries,
        resolvedRules,
        globalSlLosses,
        lastTrigger: config.lastTrigger ? { ...config.lastTrigger } : null,
        streams: watchService.streamStates(),
        lastStatus,
    };
}

export async function executeStopLossNow({ key, rule }) {
    await ensureReady();
    if (!(await hasCredentials())) return { kind: 'NEED_KEY' };
    const { symbol, positionSide } = splitPositionKey(key);
    if (!symbol) return { kind: 'REJECTED', message: '선택된 포지션이 없습니다' };

    return exec.operationLock.run('sl-place', async () => {
        const rawPositions = await api.positionRiskFresh();
        const found = pickPosition(rawPositions, symbol, positionSide);
        if (!found) {
            positions.delete(key);
            setBaselineFor(key, '0');
            return { kind: 'REJECTED', message: `보유 중인 포지션이 없습니다 (${symbol} ${positionSide})` };
        }
        const position = { ...found, key, symbol };
        positions.set(key, position);
        return runStopLossOrder({ position, rule: rule || config.rules?.[key] || { slPct: '10' } });
    }).catch((error) => {
        if (error instanceof MutexBusyError) {
            return { kind: 'BUSY', message: `다른 작업이 진행 중입니다(${error.label})` };
        }
        throw error;
    });
}
