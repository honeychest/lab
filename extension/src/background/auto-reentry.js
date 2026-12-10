// 손절 물량 회귀 재진입(Trailing Peak ± 회귀폭 · Maker Chase) 백그라운드 컨트롤러.

import * as api from './binance.js';
import * as exec from './execution.js';
import { hasCredentials } from './keys.js';
import * as watchService from './watch.js';
import * as D from '../core/decimal.js';
import { toSymbolRules } from '../core/filters.js';
import { MutexBusyError } from '../core/mutex.js';
import { chaseParamsOf, classifyModifyResponse, createModifyIdGenerator } from '../core/chase.js';
import { createSerialQueue, pickPosition, shouldModify } from '../core/watch.js';
import { parseAccountUpdatePositions, resolveRuleForPosition } from '../core/take-profit.js';
import {
    buildReentryEntryParams,
    evaluateReentrySlot,
    isManagedReentryOrder,
    reentryClientOrderId,
    shouldAbortChaseForPrice,
    shouldUpdatePriceByBasis,
    updateSlotPeak,
} from '../core/reentry.js';

const STORAGE_KEY = 'autoReentryConfig';
const STALE_PRICE_MS = 15_000;
const CHASE_MIN_INTERVAL_MS = 350;
const CHASE_MAX_PER_MINUTE = 60;
const ERROR_COOLDOWN_MS = 5_000;
const PEAK_PERSIST_INTERVAL_MS = 1_000;
const MAX_PROCESSED_SL_RECORDS = 100;

const enqueue = createSerialQueue();
const modifyIdGen = createModifyIdGenerator();

const positions = new Map();       // key: `${symbol}:${positionSide}` -> position snapshot
const latestPrices = new Map();    // symbol -> { LAST, MARK, lastAt, markAt }
const latestBooks = new Map();     // symbol -> { bid, ask, updatedAt }
const activeOrders = new Map();    // key -> active chase order record
const cooldowns = new Map();       // key -> timestamp ms
const slotDiag = new Map();        // key -> { at, basis, refPrice, triggerPrice, action, reason }
const selfCancelingOrderIds = new Set();
const pendingEvalKeys = new Set();

let config = {
    rules: {},
    slots: {},
    processedSlExecs: [],
    cycleCounts: {},
};
let readyPromise = null;
let lastStatus = null;
let onMutatedCallback = null;
let orderSeq = 0;
let lastPeakPersistAt = 0;
let dirty = false;

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function keyFor(symbol, positionSide = 'BOTH') {
    return `${symbol}:${positionSide}`;
}

function splitKey(key) {
    const idx = String(key || '').lastIndexOf(':');
    if (idx < 0) return { symbol: String(key || ''), positionSide: 'BOTH' };
    return { symbol: key.slice(0, idx), positionSide: key.slice(idx + 1) };
}

function defaultOffsetFor(symbol) {
    return String(symbol || '').toUpperCase().startsWith('BTC') ? '100' : '0.3';
}

function defaultUnitFor(symbol) {
    return String(symbol || '').toUpperCase().startsWith('BTC') ? 'USD' : 'PCT';
}

function maxCountFor(rule) {
    const num = Math.floor(Number(rule?.reentryMaxCount) || 3);
    return Math.max(1, Math.min(20, num));
}

function formatDecimalDiff(a, b) {
    try {
        const diff = D.fromString(String(a)) - D.fromString(String(b));
        if (diff <= 0n) return '0';
        const raw = D.format(diff, 8);
        return raw.includes('.') ? raw.replace(/0+$/, '').replace(/\.$/, '') : raw;
    } catch {
        return '0';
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

function hasEnabledRulesOrPendingWork() {
    if (activeOrders.size > 0) return true;
    for (const list of Object.values(config.slots || {})) {
        if (Array.isArray(list) && list.length > 0) return true;
    }
    for (const rule of Object.values(config.rules || {})) {
        if (rule?.reentryEnabled) return true;
    }
    return false;
}

function watchedSlotKeys() {
    const keys = new Set();
    for (const key of activeOrders.keys()) keys.add(key);
    for (const [key, list] of Object.entries(config.slots || {})) {
        if (Array.isArray(list) && list.length > 0) keys.add(key);
    }
    return [...keys];
}

function wantedMarketStreams() {
    const streams = new Set();
    const keys = new Set(watchedSlotKeys());
    for (const [key, pos] of positions.entries()) {
        if (!pos?.symbol) continue;
        const rule = resolveRuleForPosition(config.rules, pos)?.rule;
        if (rule?.reentryEnabled) keys.add(key);
    }
    for (const key of keys) {
        const { symbol, positionSide } = splitKey(key);
        if (!symbol) continue;
        const rule = resolveRuleForPosition(config.rules, { key, symbol, positionSide })?.rule;
        const basis = rule?.reentryBasis || 'LAST';
        streams.add(basis === 'MARK'
            ? `${symbol.toLowerCase()}@markPrice@1s`
            : `${symbol.toLowerCase()}@aggTrade`);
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

function clearPositionCycle(key) {
    let changed = false;
    if (Array.isArray(config.slots?.[key]) && config.slots[key].length > 0) {
        delete config.slots[key];
        changed = true;
    }
    if (config.cycleCounts?.[key] !== undefined) {
        delete config.cycleCounts[key];
        changed = true;
    }
    cooldowns.delete(key);
    slotDiag.delete(key);
    return changed;
}

async function cancelAndClearPosition(key, reasonMessage) {
    const active = activeOrders.get(key);
    if (active) {
        selfCancelingOrderIds.add(String(active.orderId));
        try {
            await api.cancelOrder(active.symbol, active.orderId);
        } catch {
            selfCancelingOrderIds.delete(String(active.orderId));
        }
        activeOrders.delete(key);
    }
    const cleared = clearPositionCycle(key);
    if (cleared) {
        await persistConfig();
        if (reasonMessage) {
            lastStatus = { at: Date.now(), message: reasonMessage };
        }
        onMutatedCallback?.();
        await watchService.syncStreams();
    }
}

function addProcessedSlOrder(orderId) {
    const id = String(orderId);
    if (config.processedSlExecs.includes(id)) return;
    config.processedSlExecs = [...config.processedSlExecs, id].slice(-MAX_PROCESSED_SL_RECORDS);
}

export function setOnMutated(fn) {
    onMutatedCallback = typeof fn === 'function' ? fn : null;
}

export function status() {
    const slots = {};
    let waitingCount = 0;
    for (const [key, list] of Object.entries(config.slots || {})) {
        if (!Array.isArray(list) || !list.length) continue;
        slots[key] = list.map((s) => ({ ...s }));
        waitingCount += list.length;
    }
    const active = {};
    for (const [key, order] of activeOrders.entries()) {
        active[key] = {
            orderId: order.orderId,
            symbol: order.symbol,
            side: order.side,
            origQty: order.origQty,
            executedQty: order.executedQty,
            price: order.price,
            status: order.status,
            slPrice: order.slot?.slPrice,
        };
    }
    const diag = {};
    for (const [key, list] of Object.entries(slots)) {
        if (slotDiag.has(key)) {
            diag[key] = { ...slotDiag.get(key) };
            continue;
        }
        const first = list[0];
        if (!first) continue;
        const { symbol, positionSide } = splitKey(key);
        const pos = positions.get(key);
        const rule = resolveRuleForPosition(config.rules, { key, symbol, positionSide })?.rule;
        const basis = rule?.reentryBasis || 'LAST';
        const offset = String(rule?.reentryOffset ?? '').trim() || defaultOffsetFor(symbol);
        const unit = rule?.reentryUnit || defaultUnitFor(symbol);
        const bag = latestPrices.get(symbol) || {};
        const refPrice = basis === 'MARK' ? bag.MARK : bag.LAST;
        if (pos && refPrice) {
            const evalRes = evaluateReentrySlot({ slot: first, position: pos, refPrice, offset, unit });
            diag[key] = {
                at: Date.now(),
                basis,
                refPrice: String(refPrice),
                triggerPrice: evalRes.triggerPrice || null,
                action: evalRes.action,
                reason: evalRes.reason || null,
            };
        } else {
            diag[key] = {
                at: Date.now(),
                basis,
                refPrice: refPrice ? String(refPrice) : null,
                triggerPrice: null,
                action: pos ? 'WAITING_FEED' : 'NO_POSITION',
                reason: pos ? `${basis} 시세 수신 대기중` : '포지션 정보 동기화 대기중',
            };
        }
    }
    for (const [key, item] of slotDiag.entries()) {
        if (!diag[key] && active[key]) {
            diag[key] = { ...item };
        }
    }
    return {
        rules: config.rules,
        slots,
        waitingCount,
        activeOrders: active,
        activeCount: activeOrders.size,
        cycleCounts: { ...config.cycleCounts },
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
                slots: saved.slots && typeof saved.slots === 'object' ? saved.slots : {},
                processedSlExecs: Array.isArray(saved.processedSlExecs) ? saved.processedSlExecs : [],
                cycleCounts: saved.cycleCounts && typeof saved.cycleCounts === 'object' ? saved.cycleCounts : {},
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
                nextRules[key] = {
                    reentryEnabled: Boolean(r.reentryEnabled),
                    reentryOffset: String(r.reentryOffset ?? defaultOffsetFor(splitKey(key).symbol)),
                    reentryUnit: r.reentryUnit === 'PCT' ? 'PCT' : 'USD',
                    reentryBasis: r.reentryBasis === 'MARK' ? 'MARK' : 'LAST',
                    reentryMaxCount: String(maxCountFor(r)),
                };
            }
            config.rules = nextRules;
        } else if (message?.key) {
            const existing = config.rules[message.key] || {};
            const sym = splitKey(message.key).symbol;
            config.rules[message.key] = {
                reentryEnabled: message.reentryEnabled !== undefined ? Boolean(message.reentryEnabled) : Boolean(existing.reentryEnabled),
                reentryOffset: String(message.reentryOffset ?? existing.reentryOffset ?? defaultOffsetFor(sym)),
                reentryUnit: (message.reentryUnit ?? existing.reentryUnit) === 'PCT' ? 'PCT' : defaultUnitFor(sym),
                reentryBasis: (message.reentryBasis ?? existing.reentryBasis) === 'MARK' ? 'MARK' : 'LAST',
                reentryMaxCount: String(maxCountFor({ reentryMaxCount: message.reentryMaxCount ?? existing.reentryMaxCount })),
            };
        }

        // 재진입 스위치를 끈 심볼/포지션의 활성 Chase 및 대기 슬롯은 안전하게 해제한다.
        for (const key of Object.keys(config.slots || {})) {
            const { symbol, positionSide } = splitKey(key);
            const rule = resolveRuleForPosition(config.rules, { key, symbol, positionSide })?.rule;
            if (!rule?.reentryEnabled) {
                await cancelAndClearPosition(key, `${symbol} 재진입 감시 해제로 대기 슬롯 정리`);
            }
        }

        await persistConfig();
        onMutatedCallback?.();
        await watchService.syncStreams();
        for (const key of watchedSlotKeys()) {
            await evaluateKey(key);
        }
        return status();
    });
}

export function syncSnapshotPositions(snapshotPositions) {
    const list = Array.isArray(snapshotPositions) ? snapshotPositions : [];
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
        if (!seenKeys.has(existingKey)) {
            positions.delete(existingKey);
        }
    }
    const staleKeys = new Set([
        ...Object.keys(config.slots || {}),
        ...Object.keys(config.cycleCounts || {}),
        ...activeOrders.keys(),
    ]);
    for (const key of staleKeys) {
        if (!seenKeys.has(key)) {
            enqueue(() => cancelAndClearPosition(key, `${splitKey(key).symbol} 포지션 종료로 재진입 대기 초기화`));
        }
    }
    for (const key of watchedSlotKeys()) {
        if (seenKeys.has(key)) {
            enqueue(() => evaluateKey(key));
        }
    }
}

/**
 * auto-sl 에서 손절(chs-sl-) 체결 시 호출한다.
 * 사용자 직접 물타기나 수동 주문은 절대 등록되지 않는다.
 */
export async function recordStopLossFill({ symbol, positionSide = 'BOTH', direction, orderId, executedQty, fillPrice }) {
    await ensureReady();
    if (!symbol || !orderId) return { recorded: false, reason: 'missing_fields' };
    if (!['LONG', 'SHORT'].includes(direction)) return { recorded: false, reason: 'invalid_direction' };
    try {
        if (D.fromString(String(executedQty)) <= 0n || D.fromString(String(fillPrice)) <= 0n) {
            return { recorded: false, reason: 'non_positive' };
        }
    } catch {
        return { recorded: false, reason: 'invalid_number' };
    }

    return enqueue(async () => {
        const slId = String(orderId);
        if (config.processedSlExecs.includes(slId)) {
            return { recorded: false, reason: 'duplicate' };
        }
        const key = keyFor(symbol, positionSide);
        const rule = resolveRuleForPosition(config.rules, { key, symbol, positionSide })?.rule;
        if (!rule?.reentryEnabled) {
            return { recorded: false, reason: 'disabled' };
        }

        addProcessedSlOrder(slId);
        const maxCount = maxCountFor(rule);
        const doneCount = Number(config.cycleCounts[key] || 0);
        const existingSlots = Array.isArray(config.slots[key]) ? config.slots[key] : [];
        if (doneCount + existingSlots.length >= maxCount) {
            await persistConfig();
            lastStatus = {
                at: Date.now(),
                message: `${symbol} 재진입 최대 횟수(${maxCount}회) 도달로 손절분 등록 생략`,
            };
            onMutatedCallback?.();
            return { recorded: false, reason: 'max_count_reached' };
        }

        const slot = {
            id: `${key}:${slId}`,
            key,
            symbol,
            positionSide,
            direction,
            slOrderId: slId,
            slPrice: String(fillPrice),
            peakPrice: String(fillPrice),
            qty: String(executedQty),
            state: 'WAITING',
            orderId: null,
            createdAt: Date.now(),
        };
        config.slots[key] = [...existingSlots, slot];
        await persistConfig();
        lastStatus = {
            at: Date.now(),
            message: `${symbol} 손절분(${executedQty} @ ${fillPrice}) 회귀 재진입 대기 등록`,
        };
        if (!positions.has(key)) {
            const rawPositions = await api.positionRiskFresh().catch(() => null);
            const fresh = rawPositions ? pickPosition(rawPositions, symbol, positionSide) : null;
            if (fresh) {
                positions.set(key, { ...fresh, key, symbol });
            }
        }
        onMutatedCallback?.();
        await watchService.syncStreams();
        await evaluateKey(key);
        return { recorded: true, slot };
    });
}

async function startReentryOrder({ key, pos, slot, rule }) {
    try {
        await exec.operationLock.run('reentry-auto', async () => {
            if (activeOrders.has(key)) return;
            const list = config.slots[key] || [];
            const targetSlot = list.find((item) => item.id === slot.id);
            if (!targetSlot || targetSlot.state !== 'WAITING') return;

            const maxCount = maxCountFor(rule);
            if (Number(config.cycleCounts[key] || 0) >= maxCount) return;

            const { symbol, positionSide } = splitKey(key);
            const rawPositions = await api.positionRiskFresh();
            const fresh = pickPosition(rawPositions, symbol, positionSide);
            if (!fresh) {
                await cancelAndClearPosition(key, `${symbol} 포지션 종료로 재진입 대기 초기화`);
                return;
            }
            const freshPos = { ...fresh, key, symbol };
            positions.set(key, freshPos);

            const basis = rule.reentryBasis || 'LAST';
            const confirmPrice = basis === 'MARK'
                ? (await api.premiumIndex(symbol))?.markPrice
                : (await api.tickerPrice(symbol))?.price;
            if (!confirmPrice) return;

            const offset = String(rule.reentryOffset ?? '').trim() || defaultOffsetFor(symbol);
            const unit = rule.reentryUnit || defaultUnitFor(symbol);
            const recheck = evaluateReentrySlot({
                slot: targetSlot,
                position: freshPos,
                refPrice: confirmPrice,
                offset,
                unit,
            });
            if (recheck.action === 'DISCARD') {
                config.slots[key] = list.filter((item) => item.id !== targetSlot.id);
                if (!config.slots[key].length) delete config.slots[key];
                await persistConfig();
                onMutatedCallback?.();
                await watchService.syncStreams();
                return;
            }
            if (recheck.peakUpdated && recheck.peakPrice) {
                targetSlot.peakPrice = recheck.peakPrice;
                markPeakDirty();
            }
            if (recheck.action !== 'TRIGGER') {
                slotDiag.set(key, {
                    at: Date.now(),
                    basis,
                    refPrice: String(confirmPrice),
                    triggerPrice: recheck.triggerPrice || null,
                    action: recheck.action,
                    reason: recheck.reason || 'REST 재확인 미도달',
                });
                return;
            }

            const info = await api.symbolInfo(symbol);
            const rules = toSymbolRules(info);
            const offsets = [0, 1, 2];
            for (let i = 0; i < offsets.length; i += 1) {
                const book = await api.bookTicker(symbol);
                if (!book?.bidPrice || !book?.askPrice) break;
                orderSeq += 1;
                const clientOrderId = reentryClientOrderId(orderSeq, Date.now());
                const built = buildReentryEntryParams({
                    symbol,
                    positionSide,
                    direction: freshPos.direction,
                    quantity: targetSlot.qty,
                    bidPrice: book.bidPrice,
                    askPrice: book.askPrice,
                    tickOffset: offsets[i],
                    rules,
                    clientOrderId,
                });
                if (!built.ok) {
                    lastStatus = { at: Date.now(), message: `${symbol} 재진입 주문 불가: ${built.reason}` };
                    cooldowns.set(key, Date.now() + ERROR_COOLDOWN_MS);
                    onMutatedCallback?.();
                    return;
                }

                try {
                    const placed = await api.placeOrder(built.params);
                    targetSlot.state = 'CHASING';
                    targetSlot.orderId = String(placed.orderId);
                    activeOrders.set(key, {
                        key,
                        symbol,
                        positionSide,
                        direction: freshPos.direction,
                        orderId: String(placed.orderId),
                        clientOrderId,
                        side: built.orderSide,
                        origQty: String(placed.origQty ?? built.params.quantity),
                        executedQty: String(placed.executedQty ?? '0'),
                        price: String(placed.price ?? built.params.price),
                        status: placed.status || 'NEW',
                        slot: targetSlot,
                        expectedAmendments: [],
                        modifyTimes: [],
                    });
                    await persistConfig();
                    lastStatus = {
                        at: Date.now(),
                        message: `${symbol} 회귀 재진입 Chase 시작 (${built.orderSide} ${built.params.quantity} @ ${placed.price ?? built.params.price})`,
                    };
                    onMutatedCallback?.();
                    await watchService.syncStreams();
                    return;
                } catch (error) {
                    if (Number(error?.code) === -5022 && i < offsets.length - 1) {
                        await sleep(120);
                        continue;
                    }
                    lastStatus = { at: Date.now(), message: `${symbol} 재진입 발주 실패: ${error?.message || '알 수 없는 오류'}` };
                    cooldowns.set(key, Date.now() + ERROR_COOLDOWN_MS);
                    onMutatedCallback?.();
                    return;
                }
            }
            cooldowns.set(key, Date.now() + ERROR_COOLDOWN_MS);
        });
    } catch (error) {
        if (!(error instanceof MutexBusyError)) {
            cooldowns.set(key, Date.now() + ERROR_COOLDOWN_MS);
            lastStatus = { at: Date.now(), message: `재진입 처리 오류: ${error?.message || '알 수 없는 오류'}` };
            onMutatedCallback?.();
        }
    }
}

async function chaseOrderForKey(key, book) {
    const active = activeOrders.get(key);
    if (!active || !['NEW', 'PARTIALLY_FILLED'].includes(active.status)) return;
    const bestSameSide = active.side === 'BUY' ? book?.bid : book?.ask;
    const now = Date.now();
    const watchShape = {
        state: 'CHASING',
        orderId: active.orderId,
        known: { price: active.price },
        expectedAmendments: active.expectedAmendments,
        modifyTimes: active.modifyTimes,
    };
    if (!shouldModify(watchShape, bestSameSide, now, { minIntervalMs: CHASE_MIN_INTERVAL_MS, maxPerMinute: CHASE_MAX_PER_MINUTE })) {
        return;
    }
    const modifyId = modifyIdGen.next(now);
    try {
        await exec.operationLock.run('reentry-chase', async () => {
            const current = activeOrders.get(key);
            if (!current || String(current.orderId) !== String(active.orderId)) return;
            const liveWatch = {
                state: 'CHASING',
                orderId: current.orderId,
                known: { price: current.price },
                expectedAmendments: current.expectedAmendments,
                modifyTimes: current.modifyTimes,
            };
            if (!shouldModify(liveWatch, bestSameSide, Date.now(), { minIntervalMs: CHASE_MIN_INTERVAL_MS, maxPerMinute: CHASE_MAX_PER_MINUTE })) {
                return;
            }
            const built = chaseParamsOf({
                symbol: current.symbol,
                orderId: current.orderId,
                side: current.side,
                type: 'LIMIT',
                status: current.status,
                origQty: current.origQty,
                executedQty: current.executedQty,
            }, modifyId);
            if (!built.ok) return;

            current.expectedAmendments.push({ orderId: current.orderId, modifyId, sentAt: Date.now() });
            try {
                const response = await api.modifyOrder(built.params);
                const classified = classifyModifyResponse(built.params, response);
                if (classified.kind === 'CHASED') {
                    current.price = String(classified.price);
                    current.status = classified.status;
                    current.modifyTimes = [...current.modifyTimes, Date.now()].filter((t) => Date.now() - t < 60_000);
                    lastStatus = { at: Date.now(), message: `${current.symbol} 재진입 Chase: → ${classified.price}` };
                    onMutatedCallback?.();
                }
            } catch (error) {
                if (error?.kind === 'REJECTED') {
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
                        current.modifyTimes = [...current.modifyTimes, Date.now()].filter((t) => Date.now() - t < 60_000);
                        lastStatus = { at: Date.now(), message: `${current.symbol} 재진입 Chase: → ${response.price}` };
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
            const latest = activeOrders.get(key);
            if (latest) {
                latest.expectedAmendments = latest.expectedAmendments.filter((item) => item.modifyId !== modifyId);
            }
        }
    }
}

async function abortChaseOrder(key, refPrice, reason) {
    try {
        await exec.operationLock.run('reentry-abort', async () => {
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

            const list = config.slots[key] || [];
            const slot = list.find((item) => item.id === active.slot?.id);
            const execQty = finalOrder?.executedQty ?? active.executedQty ?? '0';
            if (finalOrder?.status === 'FILLED') {
                config.slots[key] = list.filter((item) => item.id !== active.slot?.id);
                if (!config.slots[key].length) delete config.slots[key];
                config.cycleCounts[key] = Number(config.cycleCounts[key] || 0) + 1;
                lastStatus = { at: Date.now(), message: `${active.symbol} 재진입 Chase 중단 중 전량 체결` };
            } else if (slot) {
                const remQty = formatDecimalDiff(slot.qty, execQty);
                if (remQty === '0') {
                    config.slots[key] = list.filter((item) => item.id !== slot.id);
                    if (!config.slots[key].length) delete config.slots[key];
                    config.cycleCounts[key] = Number(config.cycleCounts[key] || 0) + 1;
                } else {
                    slot.qty = remQty;
                    slot.state = 'WAITING';
                    slot.orderId = null;
                    if (refPrice) slot.peakPrice = String(refPrice);
                }
                const label = reason === 'WORSENED_PAST_SL'
                    ? '손절가 재돌파로 Chase 중단·대기 복귀'
                    : '평단가 개선 범위 이탈로 Chase 중단·대기 복귀';
                lastStatus = { at: Date.now(), message: `${active.symbol} ${label}` };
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

    const slots = config.slots[key];
    if (!Array.isArray(slots) || !slots.length) return;

    const pos = positions.get(key);
    if (!pos) {
        slotDiag.set(key, {
            at: Date.now(),
            basis: 'LAST',
            refPrice: null,
            triggerPrice: null,
            action: 'NO_POSITION',
            reason: '포지션 정보 동기화 대기중',
        });
        return;
    }
    const rule = resolveRuleForPosition(config.rules, pos)?.rule;
    if (!rule?.reentryEnabled) {
        slotDiag.set(key, {
            at: Date.now(),
            basis: rule?.reentryBasis || 'LAST',
            refPrice: null,
            triggerPrice: null,
            action: 'DISABLED',
            reason: '재진입 감시 꺼짐',
        });
        return;
    }

    const priceBag = latestPrices.get(pos.symbol) || {};
    const basis = rule.reentryBasis || 'LAST';
    const refPrice = basis === 'MARK' ? priceBag.MARK : priceBag.LAST;
    const priceAt = basis === 'MARK' ? priceBag.markAt : priceBag.lastAt;
    if (!refPrice || !priceAt || Date.now() - priceAt > STALE_PRICE_MS) {
        slotDiag.set(key, {
            at: Date.now(),
            basis,
            refPrice: refPrice ? String(refPrice) : null,
            triggerPrice: null,
            action: 'WAITING_FEED',
            reason: `${basis} 시세 수신 대기중`,
        });
        return;
    }

    if (activeOrders.has(key)) {
        const active = activeOrders.get(key);
        const abortCheck = shouldAbortChaseForPrice({
            direction: active.direction,
            slPrice: active.slot?.slPrice,
            refPrice,
            entryPrice: pos.entryPrice,
        });
        if (abortCheck.abort) {
            await abortChaseOrder(key, refPrice, abortCheck.reason);
            return;
        }
        // 진행 중이 아닌 나머지 대기 슬롯들도 Peak 추적은 계속 갱신한다.
        let updatedAny = false;
        for (const s of slots) {
            if (s.state !== 'WAITING') continue;
            const res = updateSlotPeak({ direction: s.direction, peakPrice: s.peakPrice || s.slPrice, refPrice });
            if (res.updated) {
                s.peakPrice = res.peakPrice;
                updatedAny = true;
            }
        }
        if (updatedAny) markPeakDirty();
        return;
    }

    const until = cooldowns.get(key) || 0;
    const canTrigger = Date.now() >= until && Number(config.cycleCounts[key] || 0) < maxCountFor(rule);
    const offset = String(rule.reentryOffset ?? '').trim() || defaultOffsetFor(pos.symbol);
    const unit = rule.reentryUnit || defaultUnitFor(pos.symbol);

    let peakChanged = false;
    let listChanged = false;
    let triggeredSlot = null;
    let firstDiag = null;
    const nextList = [];

    for (const slot of slots) {
        if (slot.state !== 'WAITING') {
            nextList.push(slot);
            continue;
        }
        const evalRes = evaluateReentrySlot({ slot, position: pos, refPrice, offset, unit });
        if (evalRes.action === 'DISCARD') {
            listChanged = true;
            continue;
        }
        if (evalRes.peakUpdated && evalRes.peakPrice && evalRes.peakPrice !== slot.peakPrice) {
            slot.peakPrice = evalRes.peakPrice;
            peakChanged = true;
        }
        if (!firstDiag) {
            firstDiag = {
                at: Date.now(),
                basis,
                refPrice: String(refPrice),
                triggerPrice: evalRes.triggerPrice || null,
                action: evalRes.action,
                reason: evalRes.reason || null,
            };
        }
        if (!triggeredSlot && canTrigger && evalRes.action === 'TRIGGER') {
            triggeredSlot = slot;
        }
        nextList.push(slot);
    }
    if (firstDiag) slotDiag.set(key, firstDiag);

    if (listChanged) {
        if (nextList.length) config.slots[key] = nextList;
        else delete config.slots[key];
        await persistConfig();
        onMutatedCallback?.();
        await watchService.syncStreams();
    } else if (peakChanged) {
        markPeakDirty();
    }

    if (triggeredSlot) {
        await startReentryOrder({ key, pos, slot: triggeredSlot, rule });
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
    if (!matchedKey && !isManagedReentryOrder({ c: cid })) return;
    if (!matchedKey) return;

    const active = activeOrders.get(matchedKey);
    const statusText = order?.X;
    if (order?.p) active.price = String(order.p);
    if (order?.z !== undefined) active.executedQty = String(order.z);
    if (statusText) active.status = statusText;

    if (statusText === 'FILLED') {
        activeOrders.delete(matchedKey);
        const list = config.slots[matchedKey] || [];
        config.slots[matchedKey] = list.filter((item) => item.id !== active.slot?.id);
        if (!config.slots[matchedKey].length) delete config.slots[matchedKey];
        config.cycleCounts[matchedKey] = Number(config.cycleCounts[matchedKey] || 0) + 1;
        await persistConfig();
        const fillPrice = Number(order?.ap) > 0 ? String(order.ap) : active.price;
        lastStatus = {
            at: Date.now(),
            message: `${active.symbol} 회귀 재진입 체결 완료 (${active.executedQty} @ ${fillPrice})`,
        };
        api.clearAccountCache();
        onMutatedCallback?.();
        await watchService.syncStreams();
        return;
    }

    if (statusText === 'CANCELED' || statusText === 'EXPIRED' || statusText === 'REJECTED') {
        if (selfCancelingOrderIds.has(orderId)) {
            selfCancelingOrderIds.delete(orderId);
            return;
        }
        activeOrders.delete(matchedKey);
        const list = config.slots[matchedKey] || [];
        config.slots[matchedKey] = list.filter((item) => item.id !== active.slot?.id);
        if (!config.slots[matchedKey].length) delete config.slots[matchedKey];
        if (Number(active.executedQty || 0) > 0) {
            config.cycleCounts[matchedKey] = Number(config.cycleCounts[matchedKey] || 0) + 1;
        }
        await persistConfig();
        lastStatus = {
            at: Date.now(),
            message: `${active.symbol} 재진입 주문 종료(${statusText})로 대기 슬롯 정리`,
        };
        onMutatedCallback?.();
        await watchService.syncStreams();
    }
}

async function handleAccountEvent(rawPositions) {
    const updates = parseAccountUpdatePositions(rawPositions);
    if (!updates.length) return;
    for (const u of updates) {
        if (u.closed) {
            positions.delete(u.key);
            if (config.slots[u.key]?.length || config.cycleCounts[u.key] !== undefined || activeOrders.has(u.key)) {
                await cancelAndClearPosition(u.key, `${u.symbol} 포지션 종료로 재진입 대기 초기화`);
            }
            continue;
        }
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
    }
    onMutatedCallback?.();
}

async function reconcileState() {
    if (!(await hasCredentials())) return;
    const chasingSymbols = [...new Set(
        Object.entries(config.slots || {})
            .flatMap(([key, list]) => (Array.isArray(list) ? list : [])
                .filter((s) => s.state === 'CHASING')
                .map(() => splitKey(key).symbol))
            .filter(Boolean),
    )];
    const [rawPositions, openOrderLists] = await Promise.all([
        api.positionRiskFresh().catch(() => null),
        chasingSymbols.length
            ? Promise.all(chasingSymbols.map((sym) => api.openOrders(sym).catch(() => [])))
            : Promise.resolve([]),
    ]);
    const openOrders = chasingSymbols.length ? openOrderLists.flat() : null;
    if (Array.isArray(rawPositions)) {
        const nextPositions = new Map();
        for (const raw of rawPositions) {
            const amt = Number(raw?.positionAmt || 0);
            if (!amt) continue;
            const side = raw.positionSide || 'BOTH';
            const k = keyFor(raw.symbol, side);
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

        for (const k of [...Object.keys(config.slots || {}), ...Object.keys(config.cycleCounts || {})]) {
            if (!positions.has(k)) {
                await cancelAndClearPosition(k, null);
            }
        }
    }

    if (Array.isArray(openOrders)) {
        const openByOrderId = new Map();
        for (const o of openOrders) {
            if (isManagedReentryOrder(o)) {
                openByOrderId.set(String(o.orderId), o);
            }
        }
        let changed = false;
        for (const [key, list] of Object.entries(config.slots || {})) {
            if (!Array.isArray(list)) continue;
            const nextList = [];
            for (const slot of list) {
                if (slot.state !== 'CHASING') {
                    nextList.push(slot);
                    continue;
                }
                const live = slot.orderId ? openByOrderId.get(String(slot.orderId)) : null;
                if (live) {
                    if (!activeOrders.has(key)) {
                        activeOrders.set(key, {
                            key,
                            symbol: live.symbol,
                            positionSide: live.positionSide || splitKey(key).positionSide,
                            direction: slot.direction,
                            orderId: String(live.orderId),
                            clientOrderId: String(live.clientOrderId || ''),
                            side: live.side,
                            origQty: String(live.origQty),
                            executedQty: String(live.executedQty || '0'),
                            price: String(live.price),
                            status: live.status,
                            slot,
                            expectedAmendments: [],
                            modifyTimes: [],
                        });
                    }
                    nextList.push(slot);
                    continue;
                }
                const queried = slot.orderId ? await api.orderById(slot.symbol, slot.orderId).catch(() => null) : null;
                changed = true;
                if (queried?.status === 'FILLED') {
                    config.cycleCounts[key] = Number(config.cycleCounts[key] || 0) + 1;
                } else {
                    const rem = queried ? formatDecimalDiff(slot.qty, queried.executedQty || '0') : slot.qty;
                    if (rem === '0') {
                        config.cycleCounts[key] = Number(config.cycleCounts[key] || 0) + 1;
                    } else {
                        slot.qty = rem;
                        slot.state = 'WAITING';
                        slot.orderId = null;
                        nextList.push(slot);
                    }
                }
            }
            if (nextList.length) config.slots[key] = nextList;
            else delete config.slots[key];
        }
        if (changed) await persistConfig();
    }

    await watchService.syncStreams();
}

watchService.registerStreamConsumer('auto-reentry', {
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
        const keys = watchedSlotKeys();
        for (const key of keys) {
            if (splitKey(key).symbol !== symbol) continue;
            const { positionSide } = splitKey(key);
            const rule = resolveRuleForPosition(config.rules, { key, symbol, positionSide })?.rule;
            const streamBasis = update.LAST !== undefined ? 'LAST' : 'MARK';
            if (!shouldUpdatePriceByBasis(streamBasis, rule?.reentryBasis)) continue;
            if (pendingEvalKeys.has(key)) continue;
            pendingEvalKeys.add(key);
            enqueue(async () => {
                pendingEvalKeys.delete(key);
                await evaluateKey(key);
            });
        }
    },
    onBook: (symbol, book) => {
        latestBooks.set(symbol, { ...book, updatedAt: Date.now() });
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
