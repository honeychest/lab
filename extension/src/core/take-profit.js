// 목표가 익절 Close (chs-tp) 순수 계산·검증·주문 대조 모듈.
// 네트워크나 크롬 API 를 모른다.

import * as D from './decimal.js';
import { checkSymbolTradable } from './filters.js';
import { OPEN_ORDER_STATUSES, buildPrefixedOrderId, hasOrderPrefix } from './chase.js';
import {
    SL_PREFIX,
    TP_PREFIX,
    buildOrderByProfile,
    computeTargetPrice,
    orderMatchesPositionSide,
    parsePositionDirection,
    remainingOrderQty,
    remainingOrderQtyStrict,
} from './order-strategy.js';

const STOP_ORDER_TYPES = new Set(['STOP', 'STOP_MARKET', 'TRAILING_STOP_MARKET']);
export const GLOBAL_BTC_RULE_KEY = '__GLOBAL_BTC__:ANY';
export const GLOBAL_ALT_RULE_KEY = '__GLOBAL_ALT__:ANY';

export const DEFAULT_AUTO_RULE = Object.freeze({
    tpDelta: '200',
    tpUnit: 'USD',
    autoTp: false,
    tpExceededChase: true,
    slEnabled: false,
    slLoss: '400',
    slPct: '10',
    slBasis: 'MARK',
    slCooldown: '10',
});

export const AUTO_VALUE_KEYS = Object.freeze([
    'tpDelta',
    'tpUnit',
    'tpExceededChase',
    'slLoss',
    'slPct',
    'slBasis',
    'slCooldown',
]);

export const SHARED_AUTO_KEYS = Object.freeze([
    'autoTp',
    'tpExceededChase',
    'slEnabled',
    'slLoss',
    'slPct',
    'slBasis',
    'slCooldown',
]);

export const GROUP_UNIT_KEYS = Object.freeze([
    'tpDelta',
    'tpUnit',
]);

export function autoGroupForSymbol(symbol) {
    const upper = String(symbol || '').toUpperCase();
    return (upper === '__GLOBAL_BTC__' || upper.startsWith('BTC')) ? 'BTC' : 'ALT';
}

export function defaultAutoRuleFor(symbol) {
    if (autoGroupForSymbol(symbol) === 'BTC') return { ...DEFAULT_AUTO_RULE };
    return {
        ...DEFAULT_AUTO_RULE,
        tpDelta: '1',
        tpUnit: 'PCT',
    };
}

export function autoRuleSchema() {
    return {
        GLOBAL_BTC_RULE_KEY,
        GLOBAL_ALT_RULE_KEY,
        DEFAULT_AUTO_RULE,
        AUTO_VALUE_KEYS,
        SHARED_AUTO_KEYS,
        GROUP_UNIT_KEYS,
        ALT_DEFAULT_OVERRIDES: {
            tpDelta: '1',
            tpUnit: 'PCT',
        },
    };
}

export function isGlobalRuleKey(key) {
    return key === GLOBAL_BTC_RULE_KEY || key === GLOBAL_ALT_RULE_KEY;
}

export function resolveRuleForPosition(rules, { key, symbol, positionSide }) {
    if (!rules || typeof rules !== 'object') return null;
    const exactKey = key || (symbol && positionSide ? `${symbol}:${positionSide}` : null);
    if (exactKey && rules[exactKey]) return { ruleKey: exactKey, rule: rules[exactKey] };
    const anyKey = symbol ? `${symbol}:ANY` : null;
    if (anyKey && rules[anyKey]) return { ruleKey: anyKey, rule: rules[anyKey] };
    if (symbol && !isGlobalRuleKey(key)) {
        const globalKey = String(symbol).toUpperCase().startsWith('BTC')
            ? GLOBAL_BTC_RULE_KEY
            : GLOBAL_ALT_RULE_KEY;
        if (rules[globalKey]) return { ruleKey: globalKey, rule: rules[globalKey] };
    }
    return null;
}

function parsePriceOrNull(raw) {
    if (raw === undefined || raw === null || raw === '') return null;
    try {
        const parsed = D.fromString(String(raw).trim());
        return parsed > 0n ? parsed : null;
    } catch {
        return null;
    }
}

export function evaluateTakeProfitExceeded({
    direction,
    targetPrice,
    lastPrice,
    bidPrice = null,
    askPrice = null,
}) {
    const target = parsePriceOrNull(targetPrice);
    const last = parsePriceOrNull(lastPrice);
    if (!target || !last || !['LONG', 'SHORT'].includes(direction)) {
        return { exceeded: false };
    }
    if (direction === 'LONG') {
        const bid = parsePriceOrNull(bidPrice);
        return { exceeded: last >= target || (bid !== null && bid >= target) };
    }
    const ask = parsePriceOrNull(askPrice);
    return { exceeded: last <= target || (ask !== null && ask <= target) };
}

export function evaluateTakeProfitReturn({
    direction,
    targetPrice,
    lastPrice,
    bidPrice = null,
    askPrice = null,
    chaseOnReturn = true,
}) {
    const target = parsePriceOrNull(targetPrice);
    const last = parsePriceOrNull(lastPrice);
    if (!target || !last || !['LONG', 'SHORT'].includes(direction)) {
        return { action: 'WAIT' };
    }
    if (chaseOnReturn) {
        const reached = direction === 'LONG' ? last <= target : last >= target;
        return { action: reached ? 'TRIGGER_CHASE' : 'WAIT' };
    }
    if (direction === 'LONG') {
        const bid = parsePriceOrNull(bidPrice);
        const safe = last < target && (bid === null || bid < target);
        return { action: safe ? 'TRIGGER_LIMIT' : 'WAIT' };
    }
    const ask = parsePriceOrNull(askPrice);
    const safe = last > target && (ask === null || ask > target);
    return { action: safe ? 'TRIGGER_LIMIT' : 'WAIT' };
}

export function isManagedTakeProfitOrder(order) {
    return hasOrderPrefix(order, TP_PREFIX);
}

export function tpClientOrderId(seq = 0, now = Date.now()) {
    return buildPrefixedOrderId(TP_PREFIX, seq, now);
}

export function buildTakeProfitPlan({
    position,
    delta,
    unit = 'USD',
    rules,
    markPrice = null,
    clientOrderId = null,
    targetQty = null,
    timeInForce = 'GTC',
}) {
    if (!position?.symbol || !position?.direction) {
        return { ok: false, reason: '보유 포지션 정보가 올바르지 않습니다' };
    }
    if (!['LONG', 'SHORT'].includes(position.direction)) {
        return { ok: false, reason: `지원하지 않는 포지션 방향입니다: ${position.direction}` };
    }
    if (!['BOTH', 'LONG', 'SHORT'].includes(position.positionSide)) {
        return { ok: false, reason: `지원하지 않는 positionSide 입니다: ${position.positionSide}` };
    }
    if (!['USD', 'PCT'].includes(unit)) {
        return { ok: false, reason: `지원하지 않는 목표 단위입니다: ${unit}` };
    }

    const tradableReasons = checkSymbolTradable(rules);
    if (tradableReasons.length) {
        return { ok: false, reason: tradableReasons.join(' / ') };
    }

    const priced = computeTargetPrice({
        direction: position.direction,
        basePrice: position.entryPrice,
        delta,
        unit,
        rules,
        allowZeroDelta: true,
        invalidValuesReason: '진입가·수량·목표 값을 숫자로 읽을 수 없습니다',
        nonPositiveReason: '목표 값은 0 이상이어야 합니다',
        belowZeroReason: '계산된 익절 목표가가 0 이하입니다',
        quantizedZeroReason: '양자화된 익절 목표가가 0 이하입니다',
    });
    if (!priced.ok) {
        // 기존 entry <= 0n 오류 메시지를 유지하기 위해 entry 먼저 검증
        try {
            if (D.fromString(String(position.entryPrice ?? '').trim()) <= 0n) {
                return { ok: false, reason: '진입가가 0 이하입니다' };
            }
        } catch {
            return { ok: false, reason: '진입가·수량·목표 값을 숫자로 읽을 수 없습니다' };
        }
        return priced;
    }

    let size;
    try {
        size = D.fromString(targetQty ?? position.sizeAbs);
    } catch {
        return { ok: false, reason: '진입가·수량·목표 값을 숫자로 읽을 수 없습니다' };
    }
    if (size <= 0n) return { ok: false, reason: '보유 수량이 0입니다' };

    const stepSize = D.fromString(rules.stepSize);
    const qtyDecimals = D.decimalsOf(rules.stepSize);
    const quantity = D.floorToStep(size, stepSize);
    if (quantity <= 0n) {
        return { ok: false, reason: '주문 가능한 최소 수량 미만입니다' };
    }

    const quantityStr = D.format(quantity, qtyDecimals);
    return buildOrderByProfile('TP_CLOSE', {
        symbol: position.symbol,
        positionSide: position.positionSide,
        direction: position.direction,
        quantity: quantityStr,
        price: priced.price,
        rules,
        markPrice,
        timeInForce: timeInForce || 'GTC',
        clientOrderId: clientOrderId || tpClientOrderId(),
    });
}

function matchesExpectedTpOrder(existing, { targetPrice, expectedQtyScaled, remainingFn, expectedTimeInForce = null }) {
    try {
        const existingPrice = D.fromString(existing.price);
        const expectedPrice = D.fromString(targetPrice);
        const tifMatches = !expectedTimeInForce || existing.timeInForce === expectedTimeInForce;
        return existingPrice === expectedPrice && remainingFn(existing) === expectedQtyScaled && tifMatches;
    } catch {
        return false;
    }
}

export function diffManagedTakeProfitOrders({ openOrders, symbol, positionSide, targetPrice, targetQty }) {
    const list = Array.isArray(openOrders) ? openOrders : [];
    const matching = list.filter((order) => (
        order?.symbol === symbol
        && OPEN_ORDER_STATUSES.has(order?.status)
        && isManagedTakeProfitOrder(order)
        && orderMatchesPositionSide(order, positionSide)
    ));

    if (matching.length === 1) {
        try {
            const expectedQtyScaled = D.fromString(targetQty);
            if (matchesExpectedTpOrder(matching[0], { targetPrice, expectedQtyScaled, remainingFn: remainingOrderQtyStrict })) {
                return { action: 'KEEP', order: matching[0], cancelOrders: [] };
            }
        } catch {
            // 숫자 파싱 실패 시 안전하게 교체한다.
        }
    }

    return { action: 'REPLACE', order: null, cancelOrders: matching };
}

function isTruthyFlag(value) {
    return value === true || value === 'true';
}

export function isPositionCloseOrder(order, position) {
    if (!order || !position?.symbol || !position?.direction) return false;
    if (order.symbol !== position.symbol || !OPEN_ORDER_STATUSES.has(order.status)) return false;
    if (STOP_ORDER_TYPES.has(order.type)) return false;
    if (!orderMatchesPositionSide(order, position.positionSide)) return false;

    const closeSide = position.direction === 'LONG' ? 'SELL' : 'BUY';
    if (order.side !== closeSide) return false;

    if (position.positionSide !== 'BOTH') return true;
    return isTruthyFlag(order.reduceOnly) || isTruthyFlag(order.closePosition);
}

export function isAutoTpOrderUnmodified(order, placedOrders = {}) {
    if (!isManagedTakeProfitOrder(order)) return false;
    const orderId = String(order?.orderId ?? order?.i ?? '');
    const record = placedOrders?.[orderId];
    // 기록이 없는 chs-tp- 주문(이전 버전·타 기기·수정 이력 유실)은 임의로 덮어쓰지 않고 보호한다.
    if (!record) return false;
    try {
        return D.fromString(order?.price ?? order?.p) === D.fromString(record.price)
            && D.fromString(order?.origQty ?? order?.q) === D.fromString(record.origQty);
    } catch {
        return false;
    }
}

export function hasAutoTpQtyChanged(order, placedOrders = {}) {
    const orderId = String(order?.orderId ?? order?.i ?? '');
    const record = placedOrders?.[orderId];
    if (!record) return false;
    const qtyRaw = order?.origQty ?? order?.q;
    if (qtyRaw === undefined || qtyRaw === null) return false;
    try {
        return D.fromString(qtyRaw) !== D.fromString(record.origQty);
    } catch {
        return false;
    }
}

export function planTakeProfitAdjustment({
    openOrders,
    position,
    targetPrice,
    rules,
    placedOrders = {},
    forceReplaceModified = false,
    expectedTimeInForce = null,
}) {
    const list = Array.isArray(openOrders) ? openOrders : [];
    const closeOrders = list.filter((order) => (
        isPositionCloseOrder(order, position) && !hasOrderPrefix(order, SL_PREFIX)
    ));

    const unmodifiedManaged = [];
    const protectedOrders = [];
    for (const order of closeOrders) {
        if (isManagedTakeProfitOrder(order) && (forceReplaceModified || isAutoTpOrderUnmodified(order, placedOrders))) {
            unmodifiedManaged.push(order);
        } else {
            protectedOrders.push(order);
        }
    }

    const posSize = D.fromString(position.sizeAbs);
    let protectedRemaining = 0n;
    for (const order of protectedOrders) {
        if (isTruthyFlag(order.closePosition)) {
            protectedRemaining = posSize;
            break;
        }
        protectedRemaining += remainingOrderQty(order);
    }

    const uncovered = posSize > protectedRemaining ? posSize - protectedRemaining : 0n;
    const stepSize = D.fromString(rules.stepSize);
    const qtyDecimals = D.decimalsOf(rules.stepSize);
    const quantizedTarget = D.floorToStep(uncovered, stepSize);

    if (quantizedTarget <= 0n) {
        return {
            action: 'SKIP',
            order: null,
            cancelOrders: unmodifiedManaged,
            targetQty: '0',
            protectedCount: protectedOrders.length,
        };
    }

    const targetQtyStr = D.format(quantizedTarget, qtyDecimals);
    if (
        unmodifiedManaged.length === 1
        && matchesExpectedTpOrder(unmodifiedManaged[0], {
            targetPrice,
            expectedQtyScaled: quantizedTarget,
            remainingFn: remainingOrderQty,
            expectedTimeInForce,
        })
    ) {
        return {
            action: 'KEEP',
            order: unmodifiedManaged[0],
            cancelOrders: [],
            targetQty: targetQtyStr,
            protectedCount: protectedOrders.length,
        };
    }

    return {
        action: 'REPLACE',
        order: null,
        cancelOrders: unmodifiedManaged,
        targetQty: targetQtyStr,
        protectedCount: protectedOrders.length,
    };
}

export function parseAccountUpdatePositions(positions) {
    const list = Array.isArray(positions) ? positions : [];
    const parsed = [];
    for (const item of list) {
        const symbol = item?.s ?? item?.symbol;
        const positionSide = item?.ps ?? item?.positionSide;
        const amtRaw = item?.pa ?? item?.positionAmt;
        const entryRaw = item?.ep ?? item?.entryPrice ?? '0';
        if (!symbol || !['BOTH', 'LONG', 'SHORT'].includes(positionSide)) continue;
        let amount;
        try {
            amount = D.fromString(String(amtRaw));
        } catch {
            continue;
        }
        const key = `${symbol}:${positionSide}`;
        if (amount === 0n) {
            parsed.push({ key, symbol, positionSide, closed: true, direction: null, sizeAbs: '0', entryPrice: '0' });
            continue;
        }
        const direction = parsePositionDirection(positionSide, amount);
        const abs = amount < 0n ? -amount : amount;
        parsed.push({
            key,
            symbol,
            positionSide,
            closed: false,
            direction,
            sizeAbs: D.trimDecimalText(abs, D.SCALE),
            entryPrice: String(entryRaw),
        });
    }
    return parsed;
}
