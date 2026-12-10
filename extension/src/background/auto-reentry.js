// 손절 전 물 먼저 타기(Trailing DCA) 및 손절 물량 회귀 재진입(Maker Chase) 백그라운드 컨트롤러.

import * as api from './binance.js';
import * as exec from './execution.js';
import { hasCredentials } from './keys.js';
import * as watchService from './watch.js';
import * as D from '../core/decimal.js';
import { toSymbolRules } from '../core/filters.js';
import { MutexBusyError } from '../core/mutex.js';
import { chaseParamsOf, classifyModifyResponse, createModifyIdGenerator } from '../core/chase.js';
import { createSerialQueue, pickPosition, pnlAt, shouldModify } from '../core/watch.js';
import { parseAccountUpdatePositions, resolveRuleForPosition } from '../core/take-profit.js';
import {
    buildReentryEntryParams,
    computeDcaSliceQuantity,
    dcaClientOrderId,
    evaluateDcaState,
    evaluateReentrySlot,
    isFullSlMode,
    isManagedDcaOrder,
    isManagedReentryOrder,
    reentryClientOrderId,
    shouldAbortChaseForPrice,
    shouldAbortDcaChaseForPrice,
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
const activeOrders = new Map();    // key -> active chase record ({ kind: 'REENTRY' | 'DCA', ... })
const cooldowns = new Map();       // key -> timestamp ms
const slotDiag = new Map();        // key -> reentry diagnostic
const dcaDiag = new Map();         // key -> dca diagnostic
const selfCancelingOrderIds = new Set();
const pendingEvalKeys = new Set();

let config = {
    rules: {},
    slots: {},
    dcaStates: {},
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

function isBtcGroupSymbol(symbol) {
    const upper = String(symbol || '').toUpperCase();
    return upper === '__GLOBAL_BTC__' || upper.startsWith('BTC');
}

function defaultOffsetFor(symbol) {
    return isBtcGroupSymbol(symbol) ? '100' : '0.3';
}

function defaultUnitFor(symbol) {
    return isBtcGroupSymbol(symbol) ? 'USD' : 'PCT';
}

function maxCountFor(raw, fallback = 3, cap = 20) {
    const num = Math.floor(Number(raw) || fallback);
    return Math.max(1, Math.min(cap, num));
}

function formatScaled(value, decimals = 8) {
    const raw = D.format(value, decimals);
    return raw.includes('.') ? raw.replace(/0+$/, '').replace(/\.$/, '') : raw;
}

function formatDecimalDiff(a, b) {
    try {
        const diff = D.fromString(String(a)) - D.fromString(String(b));
        return diff <= 0n ? '0' : formatScaled(diff, 8);
    } catch {
        return '0';
    }
}

function computePnlString(position, refPrice) {
    try {
        return formatScaled(pnlAt(position, refPrice), 8);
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

function hasEnabledRulesOrPendingWork() {
    if (activeOrders.size > 0) return true;
    for (const list of Object.values(config.slots || {})) {
        if (Array.isArray(list) && list.length > 0) return true;
    }
    for (const rule of Object.values(config.rules || {})) {
        if (isFullSlMode(rule?.slPct)) continue;
        if (rule?.reentryEnabled || rule?.dcaEnabled) return true;
    }
    return false;
}

function watchedEvalKeys() {
    const keys = new Set();
    for (const key of activeOrders.keys()) keys.add(key);
    for (const [key, list] of Object.entries(config.slots || {})) {
        if (Array.isArray(list) && list.length > 0) keys.add(key);
    }
    for (const [key, pos] of positions.entries()) {
        if (!pos?.symbol) continue;
        const rule = resolveRuleForPosition(config.rules, pos)?.rule;
        if (rule && !isFullSlMode(rule.slPct) && (rule.reentryEnabled || rule.dcaEnabled)) {
            keys.add(key);
        }
    }
    return [...keys];
}

function wantedMarketStreams() {
    const streams = new Set();
    for (const key of watchedEvalKeys()) {
        const { symbol, positionSide } = splitKey(key);
        if (!symbol) continue;
        const lower = symbol.toLowerCase();
        const rule = resolveRuleForPosition(config.rules, { key, symbol, positionSide })?.rule;
        const fullSl = isFullSlMode(rule?.slPct);
        const hasSlots = Boolean(config.slots?.[key]?.length);
        const hasActiveReentry = activeOrders.get(key)?.kind === 'REENTRY';
        if ((hasSlots || hasActiveReentry || (rule?.reentryEnabled && !fullSl))) {
            streams.add((rule?.reentryBasis || 'LAST') === 'MARK' ? `${lower}@markPrice@1s` : `${lower}@aggTrade`);
        }
        if (rule?.dcaEnabled && !fullSl) {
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
    if (config.dcaStates?.[key] !== undefined) {
        delete config.dcaStates[key];
        changed = true;
    }
    cooldowns.delete(key);
    slotDiag.delete(key);
    dcaDiag.delete(key);
    return changed;
}

async function cancelActiveOrderIfMatching(key, kind = null) {
    const active = activeOrders.get(key);
    if (!active || (kind && active.kind !== kind)) return false;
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
    await cancelActiveOrderIfMatching(key);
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

function normalizeRule(key, r = {}) {
    const sym = splitKey(key).symbol;
    return {
        slEnabled: Boolean(r.slEnabled),
        slLoss: String(r.slLoss ?? '400'),
        slPct: String(r.slPct ?? '10'),
        reentryEnabled: Boolean(r.reentryEnabled),
        reentryOffset: String(r.reentryOffset ?? defaultOffsetFor(sym)),
        reentryUnit: r.reentryUnit === 'PCT' ? 'PCT' : (r.reentryUnit === 'USD' ? 'USD' : defaultUnitFor(sym)),
        reentryBasis: r.reentryBasis === 'MARK' ? 'MARK' : 'LAST',
        reentryMaxCount: String(maxCountFor(r.reentryMaxCount, 3, 20)),
        reentryOnlyBetter: r.reentryOnlyBetter !== undefined ? Boolean(r.reentryOnlyBetter) : true,
        dcaEnabled: Boolean(r.dcaEnabled),
        dcaLoss: String(r.dcaLoss ?? '50'),
        dcaOffset: String(r.dcaOffset ?? defaultOffsetFor(sym)),
        dcaUnit: r.dcaUnit === 'PCT' ? 'PCT' : (r.dcaUnit === 'USD' ? 'USD' : defaultUnitFor(sym)),
        dcaBasis: r.dcaBasis === 'MARK' ? 'MARK' : 'LAST',
        dcaMaxCount: String(maxCountFor(r.dcaMaxCount, 1, 10)),
    };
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
    const activeDca = {};
    for (const [key, order] of activeOrders.entries()) {
        const summary = {
            kind: order.kind,
            orderId: order.orderId,
            symbol: order.symbol,
            side: order.side,
            origQty: order.origQty,
            executedQty: order.executedQty,
            price: order.price,
            status: order.status,
            slPrice: order.slot?.slPrice ?? null,
            peakPrice: order.peakPrice ?? order.slot?.peakPrice ?? null,
        };
        if (order.kind === 'DCA') activeDca[key] = summary;
        else active[key] = summary;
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
        const onlyBetter = rule?.reentryOnlyBetter !== false;
        const bag = latestPrices.get(symbol) || {};
        const refPrice = basis === 'MARK' ? bag.MARK : bag.LAST;
        if (pos && refPrice) {
            const evalRes = evaluateReentrySlot({ slot: first, position: pos, refPrice, offset, unit, onlyBetter });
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
        if (!diag[key] && active[key]) diag[key] = { ...item };
    }

    const dcaDiagObj = {};
    for (const [key, item] of dcaDiag.entries()) {
        dcaDiagObj[key] = { ...item };
    }

    return {
        rules: config.rules,
        slots,
        waitingCount,
        activeOrders: active,
        activeCount: Object.keys(active).length,
        activeDcaOrders: activeDca,
        activeDcaCount: Object.keys(activeDca).length,
        cycleCounts: { ...config.cycleCounts },
        dcaStates: { ...config.dcaStates },
        diag,
        dcaDiag: dcaDiagObj,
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
                dcaStates: saved.dcaStates && typeof saved.dcaStates === 'object' ? saved.dcaStates : {},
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
                nextRules[key] = normalizeRule(key, r);
            }
            config.rules = nextRules;
        } else if (message?.key) {
            const existing = config.rules[message.key] || {};
            config.rules[message.key] = normalizeRule(message.key, { ...existing, ...message });
        }

        // 스위치가 꺼졌거나 100% 전량 손절 모드인 포지션의 대기·Chase 상태는 정리한다.
        let clearedAny = false;
        for (const key of Object.keys(config.slots || {})) {
            const { symbol, positionSide } = splitKey(key);
            const rule = resolveRuleForPosition(config.rules, { key, symbol, positionSide })?.rule;
            if (!rule?.reentryEnabled || isFullSlMode(rule?.slPct)) {
                await cancelActiveOrderIfMatching(key, 'REENTRY');
                delete config.slots[key];
                delete config.cycleCounts[key];
                slotDiag.delete(key);
                clearedAny = true;
                lastStatus = {
                    at: Date.now(),
                    message: `${symbol} ${isFullSlMode(rule?.slPct) ? '100% 손절 설정' : '재진입 감시 해제'}로 대기 슬롯 정리`,
                };
            }
        }
        for (const key of [...new Set([...Object.keys(config.dcaStates || {}), ...activeOrders.keys()])]) {
            const { symbol, positionSide } = splitKey(key);
            const rule = resolveRuleForPosition(config.rules, { key, symbol, positionSide })?.rule;
            if (!rule?.dcaEnabled || isFullSlMode(rule?.slPct)) {
                const canceled = await cancelActiveOrderIfMatching(key, 'DCA');
                if (canceled || config.dcaStates[key]) clearedAny = true;
                delete config.dcaStates[key];
                dcaDiag.delete(key);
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
        if (!seenKeys.has(existingKey)) positions.delete(existingKey);
    }
    const staleKeys = new Set([
        ...Object.keys(config.slots || {}),
        ...Object.keys(config.cycleCounts || {}),
        ...Object.keys(config.dcaStates || {}),
        ...activeOrders.keys(),
    ]);
    for (const key of staleKeys) {
        if (!seenKeys.has(key)) {
            enqueue(() => cancelAndClearPosition(key, `${splitKey(key).symbol} 포지션 종료로 자동 물타기/재진입 초기화`));
        }
    }
    for (const key of seenKeys) {
        if (config.slots?.[key]?.length || resolveRuleForPosition(config.rules, positions.get(key))?.rule?.dcaEnabled) {
            enqueue(() => evaluateKey(key));
        }
    }
}

/**
 * auto-sl 이 손절 발주를 시작할 때 진행 중인 물 먼저 타기 주문/대기를 즉시 해제한다.
 * (auto-sl 이 이미 operationLock 을 보유 중이므로 별도 락 획득 없이 취소만 수행한다.)
 */
export async function abortDcaForStopLoss(key) {
    const active = activeOrders.get(key);
    let changed = false;
    if (active?.kind === 'DCA') {
        await cancelActiveOrderIfMatching(key, 'DCA');
        changed = true;
    }
    if (config.dcaStates?.[key]?.armed) {
        config.dcaStates[key] = { ...config.dcaStates[key], armed: false, peakPrice: null };
        changed = true;
    }
    dcaDiag.set(key, {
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

/**
 * auto-sl 에서 손절(chs-sl-) 체결 시 호출한다.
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
        if (!rule?.reentryEnabled || isFullSlMode(rule?.slPct)) {
            return { recorded: false, reason: isFullSlMode(rule?.slPct) ? 'full_sl_mode' : 'disabled' };
        }

        addProcessedSlOrder(slId);
        const maxCount = maxCountFor(rule.reentryMaxCount, 3, 20);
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

async function placeMakerChaseOrder({
    key,
    kind,
    symbol,
    positionSide,
    freshPos,
    quantity,
    rules,
    label,
    onSuccess,
}) {
    const offsets = [0, 1, 2];
    for (let i = 0; i < offsets.length; i += 1) {
        const book = await api.bookTicker(symbol);
        if (!book?.bidPrice || !book?.askPrice) break;
        orderSeq += 1;
        const clientOrderId = kind === 'DCA'
            ? dcaClientOrderId(orderSeq, Date.now())
            : reentryClientOrderId(orderSeq, Date.now());
        const built = buildReentryEntryParams({
            symbol,
            positionSide,
            direction: freshPos.direction,
            quantity,
            bidPrice: book.bidPrice,
            askPrice: book.askPrice,
            tickOffset: offsets[i],
            rules,
            clientOrderId,
        });
        if (!built.ok) {
            lastStatus = { at: Date.now(), message: `${symbol} ${label} 주문 불가: ${built.reason}` };
            cooldowns.set(key, Date.now() + ERROR_COOLDOWN_MS);
            onMutatedCallback?.();
            return false;
        }

        try {
            const placed = await api.placeOrder(built.params);
            await onSuccess({ placed, built, clientOrderId });
            await persistConfig();
            lastStatus = {
                at: Date.now(),
                message: `${symbol} ${label} Chase 시작 (${built.orderSide} ${built.params.quantity} @ ${placed.price ?? built.params.price})`,
            };
            onMutatedCallback?.();
            await watchService.syncStreams();
            return true;
        } catch (error) {
            if (Number(error?.code) === -5022 && i < offsets.length - 1) {
                await sleep(120);
                continue;
            }
            lastStatus = { at: Date.now(), message: `${symbol} ${label} 발주 실패: ${error?.message || '알 수 없는 오류'}` };
            cooldowns.set(key, Date.now() + ERROR_COOLDOWN_MS);
            onMutatedCallback?.();
            return false;
        }
    }
    cooldowns.set(key, Date.now() + ERROR_COOLDOWN_MS);
    return false;
}

async function startReentryOrder({ key, slot, rule }) {
    try {
        await exec.operationLock.run('reentry-auto', async () => {
            if (activeOrders.has(key)) return;
            const list = config.slots[key] || [];
            const targetSlot = list.find((item) => item.id === slot.id);
            if (!targetSlot || targetSlot.state !== 'WAITING') return;
            if (isFullSlMode(rule?.slPct)) return;

            const maxCount = maxCountFor(rule.reentryMaxCount, 3, 20);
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
            const onlyBetter = rule.reentryOnlyBetter !== false;
            const recheck = evaluateReentrySlot({
                slot: targetSlot,
                position: freshPos,
                refPrice: confirmPrice,
                offset,
                unit,
                onlyBetter,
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

            const rules = toSymbolRules(await api.symbolInfo(symbol));
            await placeMakerChaseOrder({
                key,
                kind: 'REENTRY',
                symbol,
                positionSide,
                freshPos,
                quantity: targetSlot.qty,
                rules,
                label: '회귀 재진입',
                onSuccess: async ({ placed, built, clientOrderId }) => {
                    targetSlot.state = 'CHASING';
                    targetSlot.orderId = String(placed.orderId);
                    activeOrders.set(key, {
                        kind: 'REENTRY',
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
                },
            });
        });
    } catch (error) {
        if (!(error instanceof MutexBusyError)) {
            cooldowns.set(key, Date.now() + ERROR_COOLDOWN_MS);
            lastStatus = { at: Date.now(), message: `재진입 처리 오류: ${error?.message || '알 수 없는 오류'}` };
            onMutatedCallback?.();
        }
    }
}

async function startDcaOrder({ key, rule }) {
    try {
        await exec.operationLock.run('dca-auto', async () => {
            if (activeOrders.has(key)) return;
            if (!rule?.dcaEnabled || isFullSlMode(rule?.slPct)) return;

            const { symbol, positionSide } = splitKey(key);
            const rawPositions = await api.positionRiskFresh();
            const fresh = pickPosition(rawPositions, symbol, positionSide);
            if (!fresh) {
                await cancelAndClearPosition(key, `${symbol} 포지션 종료로 물타기 대기 초기화`);
                return;
            }
            const freshPos = { ...fresh, key, symbol };
            positions.set(key, freshPos);

            const basis = rule.dcaBasis || 'LAST';
            const confirmPrice = basis === 'MARK'
                ? (await api.premiumIndex(symbol))?.markPrice
                : (await api.tickerPrice(symbol))?.price;
            if (!confirmPrice) return;
            const pnlStr = computePnlString(freshPos, confirmPrice);
            if (!pnlStr) return;

            const currentState = config.dcaStates[key] || { armed: false, peakPrice: null, count: 0, lastDcaPrice: null };
            const offset = String(rule.dcaOffset ?? '').trim() || defaultOffsetFor(symbol);
            const recheck = evaluateDcaState({
                state: currentState,
                position: freshPos,
                refPrice: confirmPrice,
                unrealizedPnl: pnlStr,
                dcaLoss: String(rule.dcaLoss ?? '50'),
                dcaOffset: offset,
                dcaUnit: rule.dcaUnit || defaultUnitFor(symbol),
                slPct: rule.slPct,
                slLoss: rule.slLoss,
                slEnabled: rule.slEnabled,
                dcaMaxCount: rule.dcaMaxCount,
            });
            if (recheck.action !== 'TRIGGER') {
                dcaDiag.set(key, {
                    at: Date.now(),
                    basis,
                    refPrice: String(confirmPrice),
                    peakPrice: recheck.peakPrice || currentState.peakPrice || null,
                    triggerPrice: recheck.triggerPrice || null,
                    action: recheck.action,
                    reason: recheck.reason || null,
                });
                return;
            }

            const rules = toSymbolRules(await api.symbolInfo(symbol));
            const qtyRes = computeDcaSliceQuantity({ sizeAbs: freshPos.sizeAbs, slPct: rule.slPct, rules });
            if (!qtyRes.ok) {
                lastStatus = { at: Date.now(), message: `${symbol} 물 먼저 타기 불가: ${qtyRes.reason}` };
                cooldowns.set(key, Date.now() + ERROR_COOLDOWN_MS);
                onMutatedCallback?.();
                return;
            }

            await placeMakerChaseOrder({
                key,
                kind: 'DCA',
                symbol,
                positionSide,
                freshPos,
                quantity: qtyRes.quantity,
                rules,
                label: '물 먼저 타기',
                onSuccess: async ({ placed, built, clientOrderId }) => {
                    activeOrders.set(key, {
                        kind: 'DCA',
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
                        peakPrice: recheck.peakPrice || currentState.peakPrice || String(confirmPrice),
                        lastDcaPrice: currentState.lastDcaPrice || null,
                        expectedAmendments: [],
                        modifyTimes: [],
                    });
                },
            });
        });
    } catch (error) {
        if (!(error instanceof MutexBusyError)) {
            cooldowns.set(key, Date.now() + ERROR_COOLDOWN_MS);
            lastStatus = { at: Date.now(), message: `물타기 처리 오류: ${error?.message || '알 수 없는 오류'}` };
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
    const label = active.kind === 'DCA' ? '물타기' : '재진입';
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
                    lastStatus = { at: Date.now(), message: `${current.symbol} ${label} Chase: → ${classified.price}` };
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
                        lastStatus = { at: Date.now(), message: `${current.symbol} ${label} Chase: → ${response.price}` };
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

            if (active.kind === 'DCA') {
                const execQty = finalOrder?.executedQty ?? active.executedQty ?? '0';
                const prev = config.dcaStates[key] || { armed: false, peakPrice: null, count: 0, lastDcaPrice: null };
                if (finalOrder?.status === 'FILLED' || Number(execQty) > 0) {
                    const fillPrice = Number(finalOrder?.avgPrice) > 0 ? String(finalOrder.avgPrice) : active.price;
                    config.dcaStates[key] = {
                        count: Number(prev.count || 0) + 1,
                        armed: false,
                        peakPrice: null,
                        lastDcaPrice: fillPrice,
                    };
                    lastStatus = { at: Date.now(), message: `${active.symbol} 물 먼저 타기 중단 중 체결 반영` };
                } else if (reason === 'SL_PRIORITY' || reason === 'NO_LONGER_IMPROVING_ENTRY') {
                    config.dcaStates[key] = { ...prev, armed: false, peakPrice: null };
                    lastStatus = {
                        at: Date.now(),
                        message: `${active.symbol} ${reason === 'SL_PRIORITY' ? '손절 한도 도달로 물타기 중단' : '수익구간 복귀로 물타기 중단'}`,
                    };
                } else {
                    config.dcaStates[key] = {
                        ...prev,
                        armed: true,
                        peakPrice: refPrice ? String(refPrice) : prev.peakPrice,
                    };
                    lastStatus = { at: Date.now(), message: `${active.symbol} 고점/저점 갱신으로 물타기 Chase 재대기` };
                }
            } else {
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
                        if (reason === 'WORSENED_PAST_SL' && refPrice) {
                            slot.peakPrice = String(refPrice);
                        } else if (reason === 'WORSE_THAN_SL') {
                            slot.peakPrice = slot.slPrice;
                        }
                    }
                    const label = reason === 'WORSENED_PAST_SL'
                        ? '고점/저점 재돌파로 Chase 중단·대기 복귀'
                        : reason === 'WORSE_THAN_SL'
                            ? '손절가보다 불리한 구간 이탈로 Chase 중단'
                            : '평단가 개선 범위 이탈로 Chase 중단·대기 복귀';
                    lastStatus = { at: Date.now(), message: `${active.symbol} ${label}` };
                }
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
    const hasSlots = Array.isArray(slots) && slots.length > 0;
    const pos = positions.get(key);
    const rule = pos ? resolveRuleForPosition(config.rules, pos)?.rule : null;

    if (!pos) {
        if (hasSlots) {
            slotDiag.set(key, {
                at: Date.now(),
                basis: 'LAST',
                refPrice: null,
                triggerPrice: null,
                action: 'NO_POSITION',
                reason: '포지션 정보 동기화 대기중',
            });
        }
        return;
    }

    const priceBag = latestPrices.get(pos.symbol) || {};
    const fullSl = isFullSlMode(rule?.slPct);

    if (activeOrders.has(key)) {
        const active = activeOrders.get(key);
        const basis = active.kind === 'DCA' ? (rule?.dcaBasis || 'LAST') : (rule?.reentryBasis || 'LAST');
        const refPrice = basis === 'MARK' ? priceBag.MARK : priceBag.LAST;
        const priceAt = basis === 'MARK' ? priceBag.markAt : priceBag.lastAt;
        if (!refPrice || !priceAt || Date.now() - priceAt > STALE_PRICE_MS) return;

        if (active.kind === 'DCA') {
            const pnlStr = computePnlString(pos, refPrice);
            const abortCheck = shouldAbortDcaChaseForPrice({
                direction: active.direction,
                peakPrice: active.peakPrice,
                refPrice,
                entryPrice: pos.entryPrice,
                lastDcaPrice: active.lastDcaPrice,
                unrealizedPnl: pnlStr,
                slLoss: rule?.slLoss,
                slEnabled: rule?.slEnabled,
            });
            if (abortCheck.abort) {
                await abortChaseOrder(key, refPrice, abortCheck.reason);
            }
            return;
        }

        const abortCheck = shouldAbortChaseForPrice({
            direction: active.direction,
            slPrice: active.slot?.slPrice,
            peakPrice: active.slot?.peakPrice,
            refPrice,
            entryPrice: pos.entryPrice,
            onlyBetter: rule?.reentryOnlyBetter !== false,
        });
        if (abortCheck.abort) {
            await abortChaseOrder(key, refPrice, abortCheck.reason);
            return;
        }
        if (hasSlots) {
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
        }
        return;
    }

    // 1) 손절 물량 회귀 재진입 평가
    if (hasSlots) {
        if (!rule?.reentryEnabled || fullSl) {
            slotDiag.set(key, {
                at: Date.now(),
                basis: rule?.reentryBasis || 'LAST',
                refPrice: null,
                triggerPrice: null,
                action: 'DISABLED',
                reason: fullSl ? '100% 전량 손절 설정으로 비활성' : '재진입 감시 꺼짐',
            });
        } else {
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
            } else {
                const until = cooldowns.get(key) || 0;
                const canTrigger = Date.now() >= until && Number(config.cycleCounts[key] || 0) < maxCountFor(rule.reentryMaxCount, 3, 20);
                const offset = String(rule.reentryOffset ?? '').trim() || defaultOffsetFor(pos.symbol);
                const unit = rule.reentryUnit || defaultUnitFor(pos.symbol);
                const onlyBetter = rule.reentryOnlyBetter !== false;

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
                    const evalRes = evaluateReentrySlot({ slot, position: pos, refPrice, offset, unit, onlyBetter });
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
                    await startReentryOrder({ key, slot: triggeredSlot, rule });
                    return;
                }
            }
        }
    }

    // 2) 손절 전 물 먼저 타기 (Trailing DCA) 평가 (손절 대기 슬롯이 없을 때만 동작)
    if (!hasSlots && rule?.dcaEnabled) {
        const dcaBasis = rule.dcaBasis || 'LAST';
        if (fullSl) {
            dcaDiag.set(key, {
                at: Date.now(),
                basis: dcaBasis,
                refPrice: null,
                triggerPrice: null,
                action: 'DISARM',
                reason: '100% 전량 손절 설정으로 비활성',
            });
            return;
        }
        const refPrice = dcaBasis === 'MARK' ? priceBag.MARK : priceBag.LAST;
        const priceAt = dcaBasis === 'MARK' ? priceBag.markAt : priceBag.lastAt;
        if (!refPrice || !priceAt || Date.now() - priceAt > STALE_PRICE_MS) {
            dcaDiag.set(key, {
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

        const prevState = config.dcaStates[key] || { armed: false, peakPrice: null, count: 0, lastDcaPrice: null };
        const dcaOffset = String(rule.dcaOffset ?? '').trim() || defaultOffsetFor(pos.symbol);
        const evalDca = evaluateDcaState({
            state: prevState,
            position: pos,
            refPrice,
            unrealizedPnl: pnlStr,
            dcaLoss: String(rule.dcaLoss ?? '50'),
            dcaOffset,
            dcaUnit: rule.dcaUnit || defaultUnitFor(pos.symbol),
            slPct: rule.slPct,
            slLoss: rule.slLoss,
            slEnabled: rule.slEnabled,
            dcaMaxCount: rule.dcaMaxCount,
        });

        let stateChanged = false;
        let onlyPeakChanged = false;
        if (evalDca.action === 'DISARM' || evalDca.action === 'DISARM_FOR_SL') {
            if (prevState.armed || prevState.peakPrice) {
                config.dcaStates[key] = { ...prevState, armed: false, peakPrice: null };
                stateChanged = true;
            }
        } else if (evalDca.armed !== undefined) {
            if (Boolean(prevState.armed) !== Boolean(evalDca.armed)) {
                config.dcaStates[key] = { ...prevState, armed: Boolean(evalDca.armed), peakPrice: evalDca.peakPrice || null };
                stateChanged = true;
            } else if (evalDca.peakUpdated && evalDca.peakPrice && evalDca.peakPrice !== prevState.peakPrice) {
                config.dcaStates[key] = { ...prevState, peakPrice: evalDca.peakPrice };
                onlyPeakChanged = true;
            }
        }

        dcaDiag.set(key, {
            at: Date.now(),
            basis: dcaBasis,
            refPrice: String(refPrice),
            peakPrice: evalDca.peakPrice || config.dcaStates[key]?.peakPrice || null,
            triggerPrice: evalDca.triggerPrice || null,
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
    if (!matchedKey && !isManagedReentryOrder({ c: cid }) && !isManagedDcaOrder({ c: cid })) return;
    if (!matchedKey) return;

    const active = activeOrders.get(matchedKey);
    const statusText = order?.X;
    if (order?.p) active.price = String(order.p);
    if (order?.z !== undefined) active.executedQty = String(order.z);
    if (statusText) active.status = statusText;

    if (statusText === 'FILLED') {
        activeOrders.delete(matchedKey);
        const fillPrice = Number(order?.ap) > 0 ? String(order.ap) : active.price;
        if (active.kind === 'DCA') {
            const prev = config.dcaStates[matchedKey] || { count: 0 };
            config.dcaStates[matchedKey] = {
                count: Number(prev.count || 0) + 1,
                armed: false,
                peakPrice: null,
                lastDcaPrice: fillPrice,
            };
            lastStatus = {
                at: Date.now(),
                message: `${active.symbol} 물 먼저 타기 체결 완료 (${active.executedQty} @ ${fillPrice})`,
            };
        } else {
            const list = config.slots[matchedKey] || [];
            config.slots[matchedKey] = list.filter((item) => item.id !== active.slot?.id);
            if (!config.slots[matchedKey].length) delete config.slots[matchedKey];
            config.cycleCounts[matchedKey] = Number(config.cycleCounts[matchedKey] || 0) + 1;
            lastStatus = {
                at: Date.now(),
                message: `${active.symbol} 회귀 재진입 체결 완료 (${active.executedQty} @ ${fillPrice})`,
            };
        }
        await persistConfig();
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
        if (active.kind === 'DCA') {
            const prev = config.dcaStates[matchedKey] || { count: 0 };
            const partialFilled = Number(active.executedQty || 0) > 0;
            const fillPrice = Number(order?.ap) > 0 ? String(order.ap) : active.price;
            config.dcaStates[matchedKey] = {
                count: Number(prev.count || 0) + (partialFilled ? 1 : 0),
                armed: false,
                peakPrice: null,
                lastDcaPrice: partialFilled ? fillPrice : (prev.lastDcaPrice || null),
            };
            lastStatus = {
                at: Date.now(),
                message: `${active.symbol} 물 먼저 타기 주문 종료(${statusText})`,
            };
        } else {
            const list = config.slots[matchedKey] || [];
            config.slots[matchedKey] = list.filter((item) => item.id !== active.slot?.id);
            if (!config.slots[matchedKey].length) delete config.slots[matchedKey];
            if (Number(active.executedQty || 0) > 0) {
                config.cycleCounts[matchedKey] = Number(config.cycleCounts[matchedKey] || 0) + 1;
            }
            lastStatus = {
                at: Date.now(),
                message: `${active.symbol} 재진입 주문 종료(${statusText})로 대기 슬롯 정리`,
            };
        }
        await persistConfig();
        onMutatedCallback?.();
        await watchService.syncStreams();
    }
}

async function handleAccountEvent(rawPositions) {
    const updates = parseAccountUpdatePositions(rawPositions);
    if (!updates.length) return;
    let streamNeedsRefresh = false;
    for (const u of updates) {
        if (u.closed) {
            positions.delete(u.key);
            if (config.slots[u.key]?.length || config.cycleCounts[u.key] !== undefined || config.dcaStates[u.key] !== undefined || activeOrders.has(u.key)) {
                await cancelAndClearPosition(u.key, `${u.symbol} 포지션 종료로 자동 물타기/재진입 초기화`);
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
        const rule = resolveRuleForPosition(config.rules, u)?.rule;
        if (isNewOpen && rule && !isFullSlMode(rule.slPct) && (rule.reentryEnabled || rule.dcaEnabled)) {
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

        const staleKeys = new Set([
            ...Object.keys(config.slots || {}),
            ...Object.keys(config.cycleCounts || {}),
            ...Object.keys(config.dcaStates || {}),
        ]);
        for (const k of staleKeys) {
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
                            kind: 'REENTRY',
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
        const streamBasis = update.LAST !== undefined ? 'LAST' : 'MARK';
        for (const key of watchedEvalKeys()) {
            if (splitKey(key).symbol !== symbol) continue;
            const { positionSide } = splitKey(key);
            const rule = resolveRuleForPosition(config.rules, { key, symbol, positionSide })?.rule;
            const matchReentry = Boolean(config.slots?.[key]?.length || activeOrders.get(key)?.kind === 'REENTRY')
                && shouldUpdatePriceByBasis(streamBasis, rule?.reentryBasis);
            const matchDca = Boolean(rule?.dcaEnabled || activeOrders.get(key)?.kind === 'DCA')
                && shouldUpdatePriceByBasis(streamBasis, rule?.dcaBasis);
            if (!matchReentry && !matchDca) continue;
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
