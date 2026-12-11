// 독립 자동 물타기(Trailing Peak 꺾임 · Maker Chase) 백그라운드 컨트롤러.

import * as api from './binance.js';
import * as exec from './execution.js';
import { hasCredentials } from './keys.js';
import * as watchService from './watch.js';
import { executeChaseModify, placeGtxWithOffsets } from './chase-runner.js';
import * as D from '../core/decimal.js';
import { toSymbolRules } from '../core/filters.js';
import { MutexBusyError } from '../core/mutex.js';
import { STALE_PRICE_MS, createModifyIdGenerator, positionKeyOf, splitPositionKey } from '../core/chase.js';
import { createSerialQueue, pickPosition, pnlAt } from '../core/watch.js';
import { isGlobalRuleKey, parseAccountUpdatePositions, resolveRuleForPosition } from '../core/take-profit.js';
import {
    DCA_MAX_COUNT_CAP,
    buildReentryEntryParams,
    computeDcaSliceQuantity,
    dcaClientOrderId,
    evaluateDcaState,
    isManagedDcaOrder,
    settleDcaFillState,
    shouldAbortDcaChaseForPrice,
    shouldUpdatePriceByBasis,
} from '../core/dca.js';

const STORAGE_KEY = 'autoDcaConfig';
const ERROR_COOLDOWN_MS = 5_000;
const PEAK_PERSIST_INTERVAL_MS = 1_000;
const TERMINAL_ORDER_STATUSES = new Set(['FILLED', 'CANCELED', 'EXPIRED', 'REJECTED']);

const enqueue = createSerialQueue();
const modifyIdGen = createModifyIdGenerator();

const positions = new Map();
const latestPrices = new Map();
const activeOrders = new Map();
const cooldowns = new Map();
const diagMap = new Map();
const selfCancelingOrderIds = new Set();
const settledOrderIds = new Set();
const pendingEvalKeys = new Set();

function markSettledOrder(orderId) {
    const id = String(orderId ?? '');
    if (!id) return;
    settledOrderIds.add(id);
    if (settledOrderIds.size > 200) {
        const oldest = settledOrderIds.values().next().value;
        if (oldest !== undefined) settledOrderIds.delete(oldest);
    }
}

let config = { rules: {}, states: {} };
let readyPromise = null;
let lastStatus = null;
let onMutatedCallback = null;
let orderSeq = 0;
let lastPeakPersistAt = 0;
let dirty = false;

function isBtcGroupSymbol(symbol) {
    const upper = String(symbol || '').toUpperCase();
    return upper === '__GLOBAL_BTC__' || upper.startsWith('BTC');
}

function defaultGapFor(symbol) {
    return isBtcGroupSymbol(symbol) ? '400' : '1';
}

function defaultOffsetFor(symbol) {
    return isBtcGroupSymbol(symbol) ? '100' : '0.3';
}

function defaultUnitFor(symbol) {
    return isBtcGroupSymbol(symbol) ? 'USD' : 'PCT';
}

function maxCountFor(raw, fallback = 4, cap = DCA_MAX_COUNT_CAP) {
    if (raw === undefined || raw === null) return fallback;
    const text = String(raw).trim();
    const num = Math.floor(Number(text));
    if (!text || !Number.isFinite(num) || num <= 0) return 0;
    return Math.min(cap, num);
}

function qtyPctFor(raw, fallback = '100') {
    if (raw === undefined || raw === null) return fallback;
    const text = String(raw).trim();
    const num = Number(text);
    if (!text || !Number.isFinite(num) || num <= 0) return '0';
    return String(Math.min(500, num));
}

function computePnlString(position, refPrice) {
    try {
        return D.trimDecimalText(pnlAt(position, refPrice), 8);
    } catch {
        return null;
    }
}

async function persistConfig() {
    dirty = false;
    await chrome.storage.local.set({ [STORAGE_KEY]: config }).catch(() => {});
}

function markPeakDirty() {
    dirty = true;
    const now = Date.now();
    if (now - lastPeakPersistAt >= PEAK_PERSIST_INTERVAL_MS) {
        lastPeakPersistAt = now;
        void persistConfig();
    }
}

/**
 * 자동 물타기는 글로벌 폴백(__GLOBAL_BTC__ / __GLOBAL_ALT__)으로는 켜지지 않고,
 * 사용자가 명시적으로 활성화한 심볼(또는 포지션) 규칙만 반환한다.
 */
function resolveSymbolDcaRule(pos) {
    if (!pos?.symbol) return null;
    const resolved = resolveRuleForPosition(config.rules, pos);
    if (!resolved || isGlobalRuleKey(resolved.ruleKey)) return null;
    return resolved.rule?.dcaEnabled ? resolved.rule : null;
}

function normalizeRule(key, r = {}) {
    const { symbol } = splitPositionKey(key);
    const enabled = isGlobalRuleKey(key) ? false : Boolean(r.dcaEnabled);
    return {
        slEnabled: Boolean(r.slEnabled),
        slLoss: String(r.slLoss ?? '400'),
        dcaEnabled: enabled,
        dcaGap: (r.dcaGap === undefined || r.dcaGap === null) ? defaultGapFor(symbol) : String(r.dcaGap).trim(),
        dcaGapUnit: r.dcaGapUnit === 'PCT' ? 'PCT' : (r.dcaGapUnit === 'USD' ? 'USD' : defaultUnitFor(symbol)),
        dcaQtyPct: qtyPctFor(r.dcaQtyPct, '100'),
        dcaOffset: (r.dcaOffset === undefined || r.dcaOffset === null) ? defaultOffsetFor(symbol) : String(r.dcaOffset).trim(),
        dcaUnit: r.dcaUnit === 'PCT' ? 'PCT' : (r.dcaUnit === 'USD' ? 'USD' : defaultUnitFor(symbol)),
        dcaBasis: r.dcaBasis === 'MARK' ? 'MARK' : 'LAST',
        dcaMaxCount: String(maxCountFor(r.dcaMaxCount, 4, DCA_MAX_COUNT_CAP)),
    };
}

function hasEnabledRulesOrPendingWork() {
    if (activeOrders.size > 0) return true;
    for (const [key, rule] of Object.entries(config.rules || {})) {
        if (!isGlobalRuleKey(key) && rule?.dcaEnabled) return true;
    }
    return false;
}

function watchedEvalKeys() {
    const keys = new Set(activeOrders.keys());
    for (const [key, pos] of positions.entries()) {
        if (resolveSymbolDcaRule(pos)) keys.add(key);
    }
    return [...keys];
}

function wantedMarketStreams() {
    const streams = new Set();
    for (const key of watchedEvalKeys()) {
        const pos = positions.get(key) || splitPositionKey(key);
        const symbol = pos?.symbol;
        if (!symbol) continue;
        const rule = resolveSymbolDcaRule(pos) || resolveRuleForPosition(config.rules, pos)?.rule;
        if (rule?.dcaEnabled || activeOrders.has(key)) {
            const lower = symbol.toLowerCase();
            streams.add((rule?.dcaBasis || 'LAST') === 'MARK' ? `${lower}@markPrice@1s` : `${lower}@aggTrade`);
        }
    }
    return [...streams];
}

function wantedPublicStreams() {
    const streams = new Set();
    for (const active of activeOrders.values()) {
        if (active?.symbol) streams.add(`${active.symbol.toLowerCase()}@bookTicker`);
    }
    return [...streams];
}

async function cancelActiveOrder(key) {
    const active = activeOrders.get(key);
    if (!active) return false;
    selfCancelingOrderIds.add(String(active.orderId));
    try {
        await api.cancelOrder(active.symbol, active.orderId);
    } catch {
        selfCancelingOrderIds.delete(String(active.orderId));
    }
    activeOrders.delete(key);
    return true;
}

async function cancelAndClearPosition(key, reasonMessage) {
    await cancelActiveOrder(key);
    let changed = false;
    if (config.states?.[key] !== undefined) {
        delete config.states[key];
        changed = true;
    }
    cooldowns.delete(key);
    diagMap.delete(key);
    if (changed) {
        await persistConfig();
        if (reasonMessage) {
            lastStatus = { at: Date.now(), message: reasonMessage };
        }
        onMutatedCallback?.();
        await watchService.syncStreams();
    }
}

export function setOnMutated(fn) {
    onMutatedCallback = typeof fn === 'function' ? fn : null;
}

export function status() {
    const activeDca = {};
    for (const [key, order] of activeOrders.entries()) {
        activeDca[key] = {
            orderId: order.orderId,
            symbol: order.symbol,
            side: order.side,
            origQty: order.origQty,
            executedQty: order.executedQty,
            price: order.price,
            status: order.status,
            peakPrice: order.peakPrice ?? null,
        };
    }
    const diag = {};
    for (const [key, item] of diagMap.entries()) {
        diag[key] = { ...item };
    }
    return {
        rules: config.rules,
        states: { ...config.states },
        activeOrders: activeDca,
        activeCount: Object.keys(activeDca).length,
        diag,
        lastStatus,
        streams: watchService.streamStates(),
    };
}

export async function ensureReady() {
    if (readyPromise) return readyPromise;
    readyPromise = (async () => {
        const stored = await chrome.storage.local.get(STORAGE_KEY).catch(() => ({}));
        const saved = stored?.[STORAGE_KEY];
        if (saved && typeof saved === 'object') {
            config = {
                rules: saved.rules && typeof saved.rules === 'object' ? saved.rules : {},
                states: saved.states && typeof saved.states === 'object' ? saved.states : {},
            };
        }
    })();
    return readyPromise;
}

export async function setConfig(message) {
    await ensureReady();
    return enqueue(async () => {
        if (message?.rules && typeof message.rules === 'object') {
            const nextRules = {};
            for (const [key, r] of Object.entries(message.rules)) {
                if (!r || typeof r !== 'object') continue;
                nextRules[key] = normalizeRule(key, r);
            }
            config.rules = nextRules;
        } else if (message?.key) {
            const existing = config.rules[message.key] || {};
            config.rules[message.key] = normalizeRule(message.key, { ...existing, ...message });
        }

        let clearedAny = false;
        for (const key of [...new Set([...Object.keys(config.states || {}), ...activeOrders.keys()])]) {
            const { symbol, positionSide } = splitPositionKey(key);
            const pos = positions.get(key) || { key, symbol, positionSide };
            if (!resolveSymbolDcaRule(pos)) {
                const canceled = await cancelActiveOrder(key);
                if (canceled || config.states[key]) clearedAny = true;
                delete config.states[key];
                diagMap.delete(key);
            }
        }

        await persistConfig();
        if (clearedAny) onMutatedCallback?.();
        await watchService.syncStreams();
        for (const key of watchedEvalKeys()) {
            await evaluateKey(key);
        }
        return status();
    });
}

export function syncSnapshotPositions(snapshotPositions) {
    if (!Array.isArray(snapshotPositions)) return;
    const list = snapshotPositions;
    const seenKeys = new Set();
    const now = Date.now();
    for (const pos of list) {
        if (!pos?.key) continue;
        seenKeys.add(pos.key);
        positions.set(pos.key, { ...pos });
        if (pos.lastPrice || pos.markPrice) {
            latestPrices.set(pos.symbol, {
                ...(latestPrices.get(pos.symbol) || {}),
                ...(pos.lastPrice ? { LAST: pos.lastPrice, lastAt: now } : {}),
                ...(pos.markPrice ? { MARK: pos.markPrice, markAt: now } : {}),
            });
        }
    }
    for (const existingKey of [...positions.keys()]) {
        if (!seenKeys.has(existingKey)) positions.delete(existingKey);
    }
    const staleKeys = new Set([
        ...Object.keys(config.states || {}),
        ...activeOrders.keys(),
    ]);
    for (const key of staleKeys) {
        if (!seenKeys.has(key)) {
            enqueue(() => cancelAndClearPosition(key, `${splitPositionKey(key).symbol} 포지션 종료로 자동 물타기 초기화`));
        }
    }
    for (const key of seenKeys) {
        if (resolveSymbolDcaRule(positions.get(key))) {
            enqueue(() => evaluateKey(key));
        }
    }
}

/**
 * auto-sl 이 손절 발주를 시작할 때 진행 중인 물타기 주문/대기를 즉시 해제한다.
 * (auto-sl 이 이미 operationLock 을 보유 중이므로 별도 락 획득 없이 취소만 수행한다.)
 */
export async function abortDcaForStopLoss(key) {
    let changed = false;
    if (activeOrders.has(key)) {
        await cancelActiveOrder(key);
        changed = true;
    }
    if (config.states?.[key]?.armed) {
        config.states[key] = { ...config.states[key], armed: false, peakPrice: null };
        changed = true;
    }
    diagMap.set(key, {
        at: Date.now(),
        basis: 'MARK',
        refPrice: null,
        triggerPrice: null,
        action: 'DISARM_FOR_SL',
        reason: '손절 손실 한도 도달(손절 우선)',
    });
    if (changed) {
        await persistConfig();
        onMutatedCallback?.();
        await watchService.syncStreams();
    }
}

async function startDcaOrder({ key, rule }) {
    try {
        await exec.operationLock.run('dca-auto', async () => {
            if (activeOrders.has(key)) return;
            const latestPos = positions.get(key);
            const activeRule = (latestPos && resolveSymbolDcaRule(latestPos)) || rule;
            if (!activeRule?.dcaEnabled) return;

            const { symbol, positionSide } = splitPositionKey(key);
            const rawPositions = await api.positionRiskFresh();
            const fresh = pickPosition(rawPositions, symbol, positionSide);
            if (!fresh) {
                await cancelAndClearPosition(key, `${symbol} 포지션 종료로 자동 물타기 초기화`);
                return;
            }
            const freshPos = { ...fresh, key, symbol };
            positions.set(key, freshPos);

            const basis = activeRule.dcaBasis || 'LAST';
            const confirmPrice = basis === 'MARK'
                ? (await api.premiumIndex(symbol))?.markPrice
                : (await api.tickerPrice(symbol))?.price;
            if (!confirmPrice) return;
            const pnlStr = computePnlString(freshPos, confirmPrice);
            if (!pnlStr) return;

            const currentState = config.states[key] || { armed: false, peakPrice: null, count: 0, lastDcaPrice: null };
            const gap = (activeRule.dcaGap === undefined || activeRule.dcaGap === null)
                ? defaultGapFor(symbol)
                : String(activeRule.dcaGap).trim();
            const offset = (activeRule.dcaOffset === undefined || activeRule.dcaOffset === null)
                ? defaultOffsetFor(symbol)
                : String(activeRule.dcaOffset).trim();
            const recheck = evaluateDcaState({
                state: currentState,
                position: freshPos,
                refPrice: confirmPrice,
                unrealizedPnl: pnlStr,
                dcaGap: gap,
                dcaGapUnit: activeRule.dcaGapUnit || defaultUnitFor(symbol),
                dcaOffset: offset,
                dcaUnit: activeRule.dcaUnit || defaultUnitFor(symbol),
                dcaQtyPct: activeRule.dcaQtyPct ?? '100',
                slLoss: activeRule.slLoss,
                slEnabled: activeRule.slEnabled,
                dcaMaxCount: activeRule.dcaMaxCount,
            });
            if (recheck.action !== 'TRIGGER') {
                diagMap.set(key, {
                    at: Date.now(),
                    basis,
                    refPrice: String(confirmPrice),
                    peakPrice: recheck.peakPrice || currentState.peakPrice || null,
                    triggerPrice: recheck.triggerPrice || null,
                    startPrice: recheck.startPrice || null,
                    action: recheck.action,
                    reason: recheck.reason || null,
                });
                return;
            }

            const rules = toSymbolRules(await api.symbolInfo(symbol));
            const qtyRes = computeDcaSliceQuantity({
                sizeAbs: freshPos.sizeAbs,
                dcaQtyPct: activeRule.dcaQtyPct ?? '100',
                rules,
            });
            if (!qtyRes.ok) {
                lastStatus = { at: Date.now(), message: `${symbol} 물타기 불가: ${qtyRes.reason}` };
                cooldowns.set(key, Date.now() + ERROR_COOLDOWN_MS);
                onMutatedCallback?.();
                return;
            }

            const result = await placeGtxWithOffsets({
                symbol,
                buildAtOffset: (book, tickOffset) => {
                    orderSeq += 1;
                    const clientOrderId = dcaClientOrderId(orderSeq, Date.now());
                    const built = buildReentryEntryParams({
                        symbol,
                        positionSide,
                        direction: freshPos.direction,
                        quantity: qtyRes.quantity,
                        bidPrice: book.bidPrice,
                        askPrice: book.askPrice,
                        tickOffset,
                        rules,
                        clientOrderId,
                    });
                    if (!built.ok) return built;
                    return {
                        ok: true,
                        price: built.params.price,
                        orderSide: built.orderSide,
                        params: built.params,
                        clientOrderId,
                    };
                },
            });
            if (!result.ok) {
                lastStatus = { at: Date.now(), message: `${symbol} 물타기 주문 불가: ${result.reason}` };
                cooldowns.set(key, Date.now() + ERROR_COOLDOWN_MS);
                onMutatedCallback?.();
                return;
            }

            if (result.order?.status === 'FILLED') {
                await settleTerminalOrder({
                    key,
                    symbol,
                    orderId: result.order.orderId,
                    status: 'FILLED',
                    price: result.order.price ?? result.price,
                    avgPrice: result.order.avgPrice,
                    executedQty: result.order.executedQty ?? result.params.quantity,
                });
                return;
            }

            activeOrders.set(key, {
                key,
                symbol,
                positionSide,
                direction: freshPos.direction,
                orderId: String(result.order.orderId),
                clientOrderId: result.clientOrderId,
                side: result.orderSide,
                origQty: String(result.order.origQty ?? result.params.quantity),
                executedQty: String(result.order.executedQty ?? '0'),
                price: String(result.order.price ?? result.price),
                status: result.order.status || 'NEW',
                peakPrice: recheck.peakPrice || currentState.peakPrice || String(confirmPrice),
                lastDcaPrice: currentState.lastDcaPrice || null,
                expectedAmendments: [],
                modifyTimes: [],
            });
            await persistConfig();
            lastStatus = {
                at: Date.now(),
                message: `${symbol} 자동 물타기 Chase 시작 (${result.orderSide} ${result.params.quantity} @ ${result.order.price ?? result.price})`,
            };
            onMutatedCallback?.();
            await watchService.syncStreams();
        });
    } catch (error) {
        if (!(error instanceof MutexBusyError)) {
            cooldowns.set(key, Date.now() + ERROR_COOLDOWN_MS);
            lastStatus = { at: Date.now(), message: `물타기 처리 오류: ${error?.message || '알 수 없는 오류'}` };
            onMutatedCallback?.();
        }
    }
}

async function settleTerminalOrder({
    key,
    symbol,
    orderId,
    status,
    price = null,
    avgPrice = null,
    lastPrice = null,
    executedQty = '0',
}) {
    const cleanId = String(orderId ?? '');
    if (cleanId && settledOrderIds.has(cleanId)) return false;

    const active = activeOrders.get(key);
    if (active && (!cleanId || active.orderId === cleanId)) {
        activeOrders.delete(key);
    }

    const effectiveQty = executedQty ?? active?.executedQty ?? '0';
    const isCanceledWithZero = status !== 'FILLED' && Number(effectiveQty || 0) <= 0;
    if (isCanceledWithZero && cleanId && selfCancelingOrderIds.delete(cleanId)) {
        return false;
    }

    if (cleanId) markSettledOrder(cleanId);
    const prev = config.states[key] || { count: 0 };
    const settled = settleDcaFillState({
        prevState: prev,
        status,
        price: price ?? active?.price,
        avgPrice,
        lastPrice,
        executedQty: effectiveQty,
    });
    config.states[key] = settled.nextState;
    lastStatus = {
        at: Date.now(),
        message: settled.filled
            ? `${symbol} 자동 물타기 체결 완료 (${effectiveQty} @ ${settled.fillPrice || '-'})`
            : `${symbol} 자동 물타기 주문 종료(${status})`,
    };
    await persistConfig();
    if (settled.filled) api.clearAccountCache();
    onMutatedCallback?.();
    await watchService.syncStreams();
    return true;
}

async function chaseOrderForKey(key, book) {
    const active = activeOrders.get(key);
    if (!active || !['NEW', 'PARTIALLY_FILLED'].includes(active.status)) return;
    const bestSameSide = active.side === 'BUY' ? book?.bid : book?.ask;
    return executeChaseModify({
        lockName: 'dca-chase',
        getCurrent: () => activeOrders.get(key),
        modifyIdGen,
        bestSameSide,
        onChased: ({ current, price }) => {
            lastStatus = { at: Date.now(), message: `${current.symbol} 물타기 Chase: → ${price}` };
            onMutatedCallback?.();
        },
        onGone: async (current, finalOrder) => {
            await enqueue(async () => {
                const finalStatus = finalOrder?.status;
                if (TERMINAL_ORDER_STATUSES.has(finalStatus)) {
                    await settleTerminalOrder({
                        key,
                        symbol: current.symbol,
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

async function abortChaseOrder(key, refPrice, reason) {
    try {
        await exec.operationLock.run('dca-abort', async () => {
            const active = activeOrders.get(key);
            if (!active) return;
            const orderId = String(active.orderId);
            selfCancelingOrderIds.add(orderId);
            let finalOrder = null;
            try {
                finalOrder = await api.cancelOrder(active.symbol, orderId);
            } catch {
                selfCancelingOrderIds.delete(orderId);
                finalOrder = await api.orderById(active.symbol, orderId).catch(() => null);
            }
            activeOrders.delete(key);

            const execQty = finalOrder?.executedQty ?? active.executedQty ?? '0';
            const prev = config.states[key] || { armed: false, peakPrice: null, count: 0, lastDcaPrice: null };
            if (finalOrder?.status === 'FILLED' || Number(execQty) > 0) {
                markSettledOrder(orderId);
                const settled = settleDcaFillState({
                    prevState: prev,
                    status: finalOrder?.status || 'FILLED',
                    price: active.price,
                    avgPrice: finalOrder?.avgPrice,
                    executedQty: execQty,
                });
                config.states[key] = settled.nextState;
                lastStatus = { at: Date.now(), message: `${active.symbol} 물타기 중단 중 체결 반영` };
            } else if (reason === 'SL_PRIORITY' || reason === 'NO_LONGER_IMPROVING_ENTRY') {
                config.states[key] = { ...prev, armed: false, peakPrice: null };
                lastStatus = {
                    at: Date.now(),
                    message: `${active.symbol} ${reason === 'SL_PRIORITY' ? '손절 한도 도달로 물타기 중단' : '수익구간 복귀로 물타기 중단'}`,
                };
            } else {
                config.states[key] = {
                    ...prev,
                    armed: true,
                    peakPrice: refPrice ? String(refPrice) : prev.peakPrice,
                };
                lastStatus = { at: Date.now(), message: `${active.symbol} 고점/저점 갱신으로 물타기 Chase 재대기` };
            }

            await persistConfig();
            onMutatedCallback?.();
            await watchService.syncStreams();
        });
    } catch {
        // 락 경합 시 다음 시세 틱에서 재검사된다.
    }
}

async function evaluateKey(key) {
    if (!(await hasCredentials())) return;
    const pos = positions.get(key);
    if (!pos) return;
    const rule = resolveSymbolDcaRule(pos);
    if (!rule) return;

    const priceBag = latestPrices.get(pos.symbol) || {};
    const dcaBasis = rule.dcaBasis || 'LAST';
    const refPrice = dcaBasis === 'MARK' ? priceBag.MARK : priceBag.LAST;
    const priceAt = dcaBasis === 'MARK' ? priceBag.markAt : priceBag.lastAt;

    if (activeOrders.has(key)) {
        const active = activeOrders.get(key);
        if (!refPrice || !priceAt || Date.now() - priceAt > STALE_PRICE_MS) return;
        const pnlStr = computePnlString(pos, refPrice);
        const abortCheck = shouldAbortDcaChaseForPrice({
            direction: active.direction,
            peakPrice: active.peakPrice,
            refPrice,
            entryPrice: pos.entryPrice,
            lastDcaPrice: active.lastDcaPrice,
            unrealizedPnl: pnlStr,
            slLoss: rule.slLoss,
            slEnabled: rule.slEnabled,
        });
        if (abortCheck.abort) {
            await abortChaseOrder(key, refPrice, abortCheck.reason);
        }
        return;
    }

    if (!refPrice || !priceAt || Date.now() - priceAt > STALE_PRICE_MS) {
        diagMap.set(key, {
            at: Date.now(),
            basis: dcaBasis,
            refPrice: refPrice ? String(refPrice) : null,
            triggerPrice: null,
            action: 'WAITING_FEED',
            reason: `${dcaBasis} 시세 수신 대기중`,
        });
        return;
    }

    const pnlStr = computePnlString(pos, refPrice);
    if (!pnlStr) return;

    const prevState = config.states[key] || { armed: false, peakPrice: null, count: 0, lastDcaPrice: null };
    const dcaGap = (rule.dcaGap === undefined || rule.dcaGap === null)
        ? defaultGapFor(pos.symbol)
        : String(rule.dcaGap).trim();
    const dcaOffset = (rule.dcaOffset === undefined || rule.dcaOffset === null)
        ? defaultOffsetFor(pos.symbol)
        : String(rule.dcaOffset).trim();
    const evalDca = evaluateDcaState({
        state: prevState,
        position: pos,
        refPrice,
        unrealizedPnl: pnlStr,
        dcaGap,
        dcaGapUnit: rule.dcaGapUnit || defaultUnitFor(pos.symbol),
        dcaOffset,
        dcaUnit: rule.dcaUnit || defaultUnitFor(pos.symbol),
        dcaQtyPct: rule.dcaQtyPct ?? '100',
        slLoss: rule.slLoss,
        slEnabled: rule.slEnabled,
        dcaMaxCount: rule.dcaMaxCount,
    });

    let stateChanged = false;
    let onlyPeakChanged = false;
    if (evalDca.action === 'DISARM' || evalDca.action === 'DISARM_FOR_SL') {
        if (prevState.armed || prevState.peakPrice) {
            config.states[key] = { ...prevState, armed: false, peakPrice: null };
            stateChanged = true;
        }
    } else if (evalDca.armed !== undefined) {
        if (Boolean(prevState.armed) !== Boolean(evalDca.armed)) {
            config.states[key] = { ...prevState, armed: Boolean(evalDca.armed), peakPrice: evalDca.peakPrice || null };
            stateChanged = true;
        } else if (evalDca.peakUpdated && evalDca.peakPrice && evalDca.peakPrice !== prevState.peakPrice) {
            config.states[key] = { ...prevState, peakPrice: evalDca.peakPrice };
            onlyPeakChanged = true;
        }
    }

    diagMap.set(key, {
        at: Date.now(),
        basis: dcaBasis,
        refPrice: String(refPrice),
        peakPrice: evalDca.peakPrice || config.states[key]?.peakPrice || null,
        triggerPrice: evalDca.triggerPrice || null,
        startPrice: evalDca.startPrice || null,
        action: evalDca.action,
        reason: evalDca.reason || null,
    });

    if (stateChanged) {
        await persistConfig();
        onMutatedCallback?.();
    } else if (onlyPeakChanged) {
        markPeakDirty();
    }

    if (evalDca.action === 'TRIGGER' && Date.now() >= (cooldowns.get(key) || 0)) {
        await startDcaOrder({ key, rule });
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
    if (!matchedKey && !isManagedDcaOrder({ c: cid })) return;
    if (!matchedKey) {
        matchedKey = order?.s ? positionKeyOf(order.s, order.ps || 'BOTH') : null;
    }
    if (!matchedKey) return;

    const active = activeOrders.get(matchedKey) || null;
    const statusText = order?.X;
    if (active) {
        if (order?.p) active.price = String(order.p);
        if (order?.z !== undefined) active.executedQty = String(order.z);
        if (statusText) active.status = statusText;
    }

    if (TERMINAL_ORDER_STATUSES.has(statusText)) {
        await settleTerminalOrder({
            key: matchedKey,
            symbol: active?.symbol || order?.s || splitPositionKey(matchedKey).symbol,
            orderId,
            status: statusText,
            price: order?.p ?? active?.price,
            avgPrice: order?.ap,
            lastPrice: order?.L,
            executedQty: order?.z ?? active?.executedQty,
        });
    }
}

async function handleAccountEvent(rawPositions) {
    const updates = parseAccountUpdatePositions(rawPositions);
    if (!updates.length) return;
    let streamNeedsRefresh = false;
    for (const u of updates) {
        if (u.closed) {
            positions.delete(u.key);
            if (config.states[u.key] !== undefined || activeOrders.has(u.key)) {
                await cancelAndClearPosition(u.key, `${u.symbol} 포지션 종료로 자동 물타기 초기화`);
            }
            continue;
        }
        const isNewOpen = !positions.has(u.key);
        const prev = positions.get(u.key);
        positions.set(u.key, {
            ...(prev || {}),
            key: u.key,
            symbol: u.symbol,
            positionSide: u.positionSide,
            direction: u.direction,
            sizeAbs: u.sizeAbs,
            entryPrice: u.entryPrice,
        });
        if (isNewOpen && resolveSymbolDcaRule(u)) {
            streamNeedsRefresh = true;
        }
    }
    onMutatedCallback?.();
    if (streamNeedsRefresh) {
        await watchService.syncStreams();
    }
}

async function reconcileState() {
    if (!(await hasCredentials())) return;
    const activeSymbols = [...new Set([...positions.values()].map((p) => p?.symbol).filter(Boolean))];
    const [rawPositions, openOrderLists] = await Promise.all([
        api.positionRiskFresh().catch(() => null),
        activeSymbols.length
            ? Promise.all(activeSymbols.map((sym) => api.openOrders(sym).catch(() => [])))
            : Promise.resolve([]),
    ]);

    if (Array.isArray(rawPositions)) {
        const nextPositions = new Map();
        for (const raw of rawPositions) {
            const amt = Number(raw?.positionAmt || 0);
            if (!amt) continue;
            const side = raw.positionSide || 'BOTH';
            const k = positionKeyOf(raw.symbol, side);
            const dir = side === 'LONG' ? 'LONG' : side === 'SHORT' ? 'SHORT' : (amt > 0 ? 'LONG' : 'SHORT');
            nextPositions.set(k, {
                key: k,
                symbol: raw.symbol,
                positionSide: side,
                direction: dir,
                sizeAbs: String(Math.abs(amt)),
                entryPrice: String(raw.entryPrice),
            });
        }
        positions.clear();
        for (const [k, v] of nextPositions.entries()) positions.set(k, v);

        for (const k of Object.keys(config.states || {})) {
            if (!positions.has(k)) {
                await cancelAndClearPosition(k, null);
            }
        }
    }

    if (Array.isArray(openOrderLists) && openOrderLists.length) {
        for (const o of openOrderLists.flat()) {
            if (!isManagedDcaOrder(o) || TERMINAL_ORDER_STATUSES.has(o.status)) continue;
            const k = positionKeyOf(o.symbol, o.positionSide || 'BOTH');
            if (!activeOrders.has(k) && positions.has(k)) {
                const pos = positions.get(k);
                activeOrders.set(k, {
                    key: k,
                    symbol: o.symbol,
                    positionSide: o.positionSide || 'BOTH',
                    direction: pos.direction,
                    orderId: String(o.orderId),
                    clientOrderId: String(o.clientOrderId || ''),
                    side: o.side,
                    origQty: String(o.origQty),
                    executedQty: String(o.executedQty || '0'),
                    price: String(o.price),
                    status: o.status,
                    peakPrice: config.states?.[k]?.peakPrice ?? String(o.price),
                    lastDcaPrice: config.states?.[k]?.lastDcaPrice ?? null,
                    expectedAmendments: [],
                    modifyTimes: [],
                });
            }
        }
    }

    onMutatedCallback?.();
    await watchService.syncStreams();
}

watchService.registerStreamConsumer('auto-dca', {
    wantsPrivate: () => hasEnabledRulesOrPendingWork(),
    marketStreams: () => wantedMarketStreams(),
    publicStreams: () => wantedPublicStreams(),
    onPrice: (symbol, update) => {
        const now = Date.now();
        const prev = latestPrices.get(symbol) || {};
        latestPrices.set(symbol, {
            ...prev,
            ...update,
            lastAt: update.LAST !== undefined ? now : prev.lastAt,
            markAt: update.MARK !== undefined ? now : prev.markAt,
        });
        const streamBasis = update.LAST !== undefined ? 'LAST' : 'MARK';
        for (const key of watchedEvalKeys()) {
            const pos = positions.get(key);
            if (!pos || pos.symbol !== symbol) continue;
            const rule = resolveSymbolDcaRule(pos);
            const matchDca = Boolean(rule || activeOrders.has(key))
                && shouldUpdatePriceByBasis(streamBasis, rule?.dcaBasis);
            if (!matchDca) continue;
            if (pendingEvalKeys.has(key)) continue;
            pendingEvalKeys.add(key);
            enqueue(async () => {
                pendingEvalKeys.delete(key);
                await evaluateKey(key);
            });
        }
    },
    onBook: (symbol, book) => {
        for (const [key, active] of activeOrders.entries()) {
            if (active.symbol === symbol) {
                enqueue(() => chaseOrderForKey(key, book));
            }
        }
    },
    onOrder: (order) => enqueue(() => handleOrderEvent(order)),
    onAccount: (rawPositions) => enqueue(() => handleAccountEvent(rawPositions)),
    onReconnect: () => enqueue(() => reconcileState()),
});
