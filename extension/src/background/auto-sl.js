import * as api from './binance.js';
import * as autoReentry from './auto-reentry.js';
import * as exec from './execution.js';
import { hasCredentials } from './keys.js';
import * as watchService from './watch.js';
import * as autoTp from './auto-tp.js';
import { MutexBusyError } from '../core/mutex.js';
import { toSymbolRules } from '../core/filters.js';
import { chaseParamsOf, classifyModifyResponse, createModifyIdGenerator } from '../core/chase.js';
import { pickPosition, shouldModify } from '../core/watch.js';
import { isGlobalRuleKey, parseAccountUpdatePositions, resolveRuleForPosition } from '../core/take-profit.js';
import {
    buildStopLossOrderParams,
    computeSliceQuantity,
    findOpenStopLossOrders,
    findTpOrdersToCancelForSl,
    isManagedStopLossOrder,
    makerClosePrice,
    shouldTriggerStopLoss,
    slClientOrderId,
    updateBaselineQty,
} from '../core/stop-loss.js';

const STORAGE_KEY = 'autoSlConfig';
const DEFAULT_SL_SETTINGS = Object.freeze({ minIntervalMs: 1000, maxPerMinute: 20 });

let config = { rules: {}, baselines: {} };
let loaded = false;
let loadPromise = null;
let slSequence = 0;
let queue = Promise.resolve();
let onMutatedCallback = null;

const modifyIdGen = createModifyIdGenerator();
const positions = new Map();
const latestPrices = new Map();
const activeOrders = new Map();
const cooldowns = new Map();
const cooldownTimers = new Map();
let lastStatus = null;

export function setOnMutated(cb) {
    onMutatedCallback = cb;
}

function enqueue(task) {
    const run = queue.then(task, task);
    queue = run.catch(() => { });
    return run;
}

function splitKey(key) {
    const [symbol, positionSide = 'BOTH'] = String(key || '').split(':');
    return { symbol, positionSide };
}

function saveConfig() {
    return chrome.storage.local.set({ [STORAGE_KEY]: config });
}

function wantsPrivate() {
    if (activeOrders.size > 0) return true;
    return Object.values(config.rules || {}).some((r) => Boolean(r?.slEnabled));
}

const ENTRY_GRACE_MS = 2_000;
const STALE_PRICE_MS = 10_000;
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
            const { symbol } = splitKey(key);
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

function isOrderAlreadyGoneError(error) {
    return error?.code === -2011 || error?.code === -2013;
}

function isPostOnlyRejectError(error) {
    return error?.code === -5022;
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

async function cancelOrdersList(symbol, orders) {
    for (const order of orders) {
        try {
            await api.cancelOrder(symbol, String(order.orderId));
        } catch (error) {
            if (!isOrderAlreadyGoneError(error)) throw error;
        }
    }
}

async function placeGtxWithRetry({ position, quantity, rules, clientOrderId }) {
    const offsets = [0, 0, 1];
    let lastError = null;
    for (let i = 0; i < offsets.length; i += 1) {
        const book = await api.bookTicker(position.symbol);
        const priced = makerClosePrice({
            direction: position.direction,
            bidPrice: book.bidPrice,
            askPrice: book.askPrice,
            rules,
            tickOffset: offsets[i],
        });
        if (!priced.ok) return { ok: false, reason: priced.reason };

        const built = buildStopLossOrderParams({
            position,
            quantity,
            price: priced.price,
            rules,
            clientOrderId,
        });
        if (!built.ok) return { ok: false, reason: built.reason };

        try {
            const order = await api.placeOrder(built.params, { test: false });
            return { ok: true, order, price: priced.price, orderSide: built.orderSide };
        } catch (error) {
            lastError = error;
            if (isPostOnlyRejectError(error) && i < offsets.length - 1) {
                await new Promise((resolve) => setTimeout(resolve, 120));
                continue;
            }
            throw error;
        }
    }
    throw lastError || new Error('GTX 주문 발주에 실패했습니다');
}

function registerActiveSlOrder(key, order, fallbackSide) {
    activeOrders.set(key, {
        key,
        symbol: order.symbol,
        orderId: String(order.orderId),
        clientOrderId: String(order.clientOrderId || ''),
        side: order.side || fallbackSide,
        positionSide: order.positionSide || splitKey(key).positionSide,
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
        await cancelOrdersList(position.symbol, tpToCancel);
        autoTp.invalidateKey(key);
    }

    const placed = await placeGtxWithRetry({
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

async function sendChaseModify(key, bestSameSide) {
    const active = activeOrders.get(key);
    if (!active) return;

    const now = Date.now();
    const watchShape = {
        state: 'CHASING',
        orderId: active.orderId,
        side: active.side,
        known: { price: active.price },
        modifyTimes: active.modifyTimes,
        expectedAmendments: active.expectedAmendments,
    };
    if (!shouldModify(watchShape, bestSameSide, now, DEFAULT_SL_SETTINGS)) return;

    const modifyId = modifyIdGen.next(now);
    const params = chaseParamsOf({
        type: 'LIMIT',
        status: active.status,
        symbol: active.symbol,
        orderId: active.orderId,
        side: active.side,
        origQty: active.origQty,
        executedQty: active.executedQty,
    }, modifyId);
    if (!params.ok) return;

    active.expectedAmendments.push({ orderId: active.orderId, modifyId, sentAt: now });
    active.modifyTimes = active.modifyTimes.filter((t) => now - t < 60_000).concat(now);

    try {
        await exec.operationLock.run('sl-chase', async () => {
            const current = activeOrders.get(key);
            if (!current || current.orderId !== active.orderId) return;
            try {
                const response = await api.modifyOrder(params.params);
                const classified = classifyModifyResponse(params.params, response);
                if (classified.kind === 'CHASED') {
                    current.price = String(classified.price);
                    current.status = classified.status;
                    lastStatus = { at: Date.now(), message: `${current.symbol} 손절 Chase: → ${classified.price}` };
                    onMutatedCallback?.();
                }
            } catch (error) {
                if (isOrderAlreadyGoneError(error)) {
                    activeOrders.delete(key);
                    await watchService.syncStreams();
                    return;
                }
                if (error?.kind === 'REJECTED') {
                    // priceMatch=QUEUE 가 GTX 와 충돌할 경우 명시적 Maker 호가 수정으로 폴백한다.
                    const fallbackParams = {
                        symbol: current.symbol,
                        orderId: current.orderId,
                        side: current.side,
                        quantity: current.origQty,
                        price: String(bestSameSide),
                        modifyId: modifyIdGen.next(Date.now()),
                    };
                    const response = await api.modifyOrder(fallbackParams).catch(() => null);
                    if (response && String(response.orderId) === current.orderId && response.price) {
                        current.price = String(response.price);
                        current.status = response.status || current.status;
                        lastStatus = { at: Date.now(), message: `${current.symbol} 손절 Chase: → ${response.price}` };
                        onMutatedCallback?.();
                    }
                }
            } finally {
                const latest = activeOrders.get(key);
                if (latest) {
                    latest.expectedAmendments = latest.expectedAmendments.filter((item) => item.modifyId !== modifyId);
                }
            }
        });
    } catch (error) {
        if (!(error instanceof MutexBusyError)) {
            active.expectedAmendments = active.expectedAmendments.filter((item) => item.modifyId !== modifyId);
        }
    }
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
            const { symbol, positionSide } = splitKey(key);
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

            await autoReentry.abortDcaForStopLoss(key);
            const placed = await runStopLossOrder({ position: freshPos, rule });
            if (placed?.kind === 'SL_PLACED') {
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
    if (!matchedKey) return;

    const active = activeOrders.get(matchedKey);
    const status = order?.X;
    if (order?.p) active.price = String(order.p);
    if (order?.z !== undefined) active.executedQty = String(order.z);
    if (status) active.status = status;

    if (status === 'FILLED') {
        activeOrders.delete(matchedKey);
        const rule = resolveRuleForPosition(config.rules, {
            key: matchedKey,
            symbol: active.symbol,
            positionSide: active.positionSide,
        })?.rule || {};
        const fillPrice = Number(order?.ap) > 0
            ? String(order.ap)
            : (Number(order?.L) > 0 ? String(order.L) : active.price);
        const posDirection = active.side === 'SELL' ? 'LONG' : 'SHORT';
        lastStatus = { at: Date.now(), message: `${active.symbol} 손절 체결 완료 (${active.executedQty} @ ${fillPrice})` };
        api.clearAccountCache();
        onMutatedCallback?.();
        if (Number(rule.slPct) < 100) {
            await autoReentry.recordStopLossFill({
                symbol: active.symbol,
                positionSide: active.positionSide,
                direction: posDirection,
                orderId: active.orderId,
                executedQty: active.executedQty,
                fillPrice,
            });
        }
        await watchService.syncStreams();
        if (rule.slEnabled) {
            scheduleCooldownRecheck(matchedKey, rule.slCooldown);
        }
    } else if (status === 'CANCELED' || status === 'EXPIRED' || status === 'REJECTED') {
        activeOrders.delete(matchedKey);
        const rule = resolveRuleForPosition(config.rules, {
            key: matchedKey,
            symbol: active.symbol,
            positionSide: active.positionSide,
        })?.rule || {};
        if ((status === 'CANCELED' || status === 'EXPIRED') && Number(active.executedQty || 0) > 0 && Number(rule.slPct) < 100) {
            const fillPrice = Number(order?.ap) > 0
                ? String(order.ap)
                : (Number(order?.L) > 0 ? String(order.L) : active.price);
            const posDirection = active.side === 'SELL' ? 'LONG' : 'SHORT';
            await autoReentry.recordStopLossFill({
                symbol: active.symbol,
                positionSide: active.positionSide,
                direction: posDirection,
                orderId: active.orderId,
                executedQty: active.executedQty,
                fillPrice,
            });
        }
        lastStatus = { at: Date.now(), message: `${active.symbol} 손절 주문 종료(${status})` };
        onMutatedCallback?.();
        await watchService.syncStreams();
        if (rule.slEnabled && status !== 'CANCELED') {
            scheduleCooldownRecheck(matchedKey, rule.slCooldown);
        }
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

    const rawPositions = await api.positionRiskFresh();
    const activeMatchedKeys = [];
    const seenKeys = new Set();
    for (const raw of Array.isArray(rawPositions) ? rawPositions : []) {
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
    return {
        activeCount: Object.values(config.rules || {}).filter((r) => Boolean(r?.slEnabled)).length,
        baselines: { ...config.baselines },
        activeOrders: activeEntries,
        cooldowns: cooldownEntries,
        streams: watchService.streamStates(),
        lastStatus,
    };
}

export async function executeStopLossNow({ key, rule }) {
    await ensureReady();
    if (!(await hasCredentials())) return { kind: 'NEED_KEY' };
    const { symbol, positionSide } = splitKey(key);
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
