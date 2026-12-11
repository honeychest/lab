// 목표가 익절 Close (chs-tp) 순수 계산·검증·주문 대조 모듈.
// 네트워크나 크롬 API 를 모른다.

import * as D from './decimal.js';
import { checkLevel, checkPercentPrice, checkSymbolTradable } from './filters.js';

const OPEN_STATUSES = new Set(['NEW', 'PARTIALLY_FILLED']);
const STOP_ORDER_TYPES = new Set(['STOP', 'STOP_MARKET', 'TRAILING_STOP_MARKET']);
const TP_PREFIX = 'chs-tp-';
const SL_PREFIX = 'chs-sl-';
export const GLOBAL_BTC_RULE_KEY = '__GLOBAL_BTC__:ANY';
export const GLOBAL_ALT_RULE_KEY = '__GLOBAL_ALT__:ANY';

export const DEFAULT_AUTO_RULE = Object.freeze({
    tpDelta: '200',
    tpUnit: 'USD',
    autoTp: false,
    tpExceededChase: false,
    slEnabled: false,
    slLoss: '400',
    slPct: '10',
    slBasis: 'MARK',
    slCooldown: '10',
    dcaEnabled: false,
    dcaGap: '400',
    dcaGapUnit: 'USD',
    dcaQtyPct: '100',
    dcaOffset: '100',
    dcaUnit: 'USD',
    dcaBasis: 'LAST',
    dcaMaxCount: '4',
    reentryEnabled: false,
    reentryOffset: '100',
    reentryUnit: 'USD',
    reentryBasis: 'LAST',
    reentryMaxCount: '3',
    reentryOnlyBetter: true,
});

export const AUTO_VALUE_KEYS = Object.freeze([
    'tpDelta',
    'tpUnit',
    'tpExceededChase',
    'slLoss',
    'slPct',
    'slBasis',
    'slCooldown',
    'dcaGap',
    'dcaGapUnit',
    'dcaQtyPct',
    'dcaOffset',
    'dcaUnit',
    'dcaBasis',
    'dcaMaxCount',
    'reentryOffset',
    'reentryUnit',
    'reentryBasis',
    'reentryMaxCount',
    'reentryOnlyBetter',
]);

export const SHARED_AUTO_KEYS = Object.freeze([
    'autoTp',
    'tpExceededChase',
    'slEnabled',
    'reentryEnabled',
    'slLoss',
    'slPct',
    'slBasis',
    'slCooldown',
    'reentryBasis',
    'reentryMaxCount',
    'reentryOnlyBetter',
]);

export const GROUP_UNIT_KEYS = Object.freeze([
    'tpDelta',
    'tpUnit',
    'reentryOffset',
    'reentryUnit',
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
        dcaGap: '1',
        dcaGapUnit: 'PCT',
        dcaOffset: '0.3',
        dcaUnit: 'PCT',
        reentryOffset: '0.3',
        reentryUnit: 'PCT',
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
            dcaGap: '1',
            dcaGapUnit: 'PCT',
            dcaOffset: '0.3',
            dcaUnit: 'PCT',
            reentryOffset: '0.3',
            reentryUnit: 'PCT',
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
    chaseOnReturn = false,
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
    return typeof order?.clientOrderId === 'string' && order.clientOrderId.startsWith(TP_PREFIX);
}

export function tpClientOrderId(seq = 0, now = Date.now()) {
    const timePart = Number(now).toString(36);
    const seqPart = Math.max(0, Number(seq) || 0).toString(36);
    return `${TP_PREFIX}${timePart}-${seqPart}`.slice(0, 36);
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

    let entry;
    let size;
    let deltaScaled;
    try {
        entry = D.fromString(position.entryPrice);
        size = D.fromString(targetQty ?? position.sizeAbs);
        deltaScaled = D.fromString(String(delta ?? '').trim());
    } catch {
        return { ok: false, reason: '진입가·수량·목표 값을 숫자로 읽을 수 없습니다' };
    }

    if (entry <= 0n) return { ok: false, reason: '진입가가 0 이하입니다' };
    if (size <= 0n) return { ok: false, reason: '보유 수량이 0입니다' };
    if (deltaScaled < 0n) return { ok: false, reason: '목표 값은 0 이상이어야 합니다' };

    const tickSize = D.fromString(rules.tickSize);
    const stepSize = D.fromString(rules.stepSize);
    const priceDecimals = D.decimalsOf(rules.tickSize);
    const qtyDecimals = D.decimalsOf(rules.stepSize);

    const priceDelta = unit === 'PCT'
        ? D.mul(entry, D.div(deltaScaled, D.fromString('100')))
        : deltaScaled;
    const rawTarget = position.direction === 'LONG' ? entry + priceDelta : entry - priceDelta;
    if (rawTarget <= 0n) {
        return { ok: false, reason: '계산된 익절 목표가가 0 이하입니다' };
    }

    const targetPrice = position.direction === 'LONG'
        ? D.ceilToStep(rawTarget, tickSize)
        : D.floorToStep(rawTarget, tickSize);
    if (targetPrice <= 0n) {
        return { ok: false, reason: '양자화된 익절 목표가가 0 이하입니다' };
    }

    const quantity = D.floorToStep(size, stepSize);
    if (quantity <= 0n) {
        return { ok: false, reason: '주문 가능한 최소 수량 미만입니다' };
    }

    const priceStr = D.format(targetPrice, priceDecimals);
    const quantityStr = D.format(quantity, qtyDecimals);
    const actualNotionalStr = D.trimDecimalText(D.mul(targetPrice, quantity), D.SCALE);

    // reduceOnly 청산 주문도 minQty/maxQty/minPrice/maxPrice/step 배수는 맞아야 한다.
    const levelReason = checkLevel(
        { price: priceStr, quantity: quantityStr, actualNotional: actualNotionalStr },
        { ...rules, minNotional: undefined },
    );
    if (levelReason) return { ok: false, reason: levelReason };

    const orderSide = position.direction === 'LONG' ? 'SELL' : 'BUY';
    const percentSide = orderSide === 'BUY' ? 'LONG' : 'SHORT';
    const percentReason = checkPercentPrice(priceStr, markPrice ? String(markPrice) : null, rules, percentSide);
    if (percentReason) return { ok: false, reason: `목표가가 거래소 허용범위 밖입니다 (${percentReason})` };

    const resolvedTif = timeInForce === 'GTX' && rules.timeInForce?.length && !rules.timeInForce.includes('GTX')
        ? 'GTC'
        : (timeInForce || 'GTC');
    const params = {
        symbol: position.symbol,
        side: orderSide,
        type: 'LIMIT',
        timeInForce: resolvedTif,
        quantity: quantityStr,
        price: priceStr,
        newClientOrderId: clientOrderId || tpClientOrderId(),
    };
    if (position.positionSide !== 'BOTH') {
        params.positionSide = position.positionSide;
    } else {
        params.reduceOnly = 'true';
    }

    return {
        ok: true,
        price: priceStr,
        quantity: quantityStr,
        orderSide,
        params,
    };
}

function orderMatchesPositionSide(order, positionSide) {
    if (positionSide !== 'BOTH') return order?.positionSide === positionSide;
    return order?.positionSide === 'BOTH' || order?.positionSide === undefined;
}

export function diffManagedTakeProfitOrders({ openOrders, symbol, positionSide, targetPrice, targetQty }) {
    const list = Array.isArray(openOrders) ? openOrders : [];
    const matching = list.filter((order) => (
        order?.symbol === symbol
        && OPEN_STATUSES.has(order?.status)
        && isManagedTakeProfitOrder(order)
        && orderMatchesPositionSide(order, positionSide)
    ));

    if (matching.length === 1) {
        const existing = matching[0];
        try {
            const existingPrice = D.fromString(existing.price);
            const expectedPrice = D.fromString(targetPrice);
            const remaining = D.fromString(existing.origQty) - D.fromString(existing.executedQty ?? '0');
            const expectedQty = D.fromString(targetQty);
            if (existingPrice === expectedPrice && remaining === expectedQty) {
                return { action: 'KEEP', order: existing, cancelOrders: [] };
            }
        } catch {
            // 숫자 파싱 실패 시 안전하게 교체한다.
        }
    }

    return { action: 'REPLACE', order: null, cancelOrders: matching };
}

function isManagedStopLossOrder(order) {
    return typeof order?.clientOrderId === 'string' && order.clientOrderId.startsWith(SL_PREFIX);
}

function isTruthyFlag(value) {
    return value === true || value === 'true';
}

export function isPositionCloseOrder(order, position) {
    if (!order || !position?.symbol || !position?.direction) return false;
    if (order.symbol !== position.symbol || !OPEN_STATUSES.has(order.status)) return false;
    if (STOP_ORDER_TYPES.has(order.type)) return false;
    if (!orderMatchesPositionSide(order, position.positionSide)) return false;

    const closeSide = position.direction === 'LONG' ? 'SELL' : 'BUY';
    if (order.side !== closeSide) return false;

    if (position.positionSide !== 'BOTH') return true;
    return isTruthyFlag(order.reduceOnly) || isTruthyFlag(order.closePosition);
}

export function isAutoTpOrderUnmodified(order, placedOrders = {}) {
    if (!isManagedTakeProfitOrder(order)) return false;
    const record = placedOrders?.[String(order.orderId ?? '')];
    // 기록이 없는 chs-tp- 주문(이전 버전·타 기기·수정 이력 유실)은 임의로 덮어쓰지 않고 보호한다.
    if (!record) return false;
    try {
        return D.fromString(order.price) === D.fromString(record.price)
            && D.fromString(order.origQty) === D.fromString(record.origQty);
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

function remainingOrderQty(order) {
    try {
        const remaining = D.fromString(order.origQty) - D.fromString(order.executedQty ?? '0');
        return remaining > 0n ? remaining : 0n;
    } catch {
        return 0n;
    }
}

export function planTakeProfitAdjustment({
    openOrders,
    position,
    targetPrice,
    rules,
    placedOrders = {},
    forceReplaceModified = false,
}) {
    const list = Array.isArray(openOrders) ? openOrders : [];
    const closeOrders = list.filter((order) => (
        isPositionCloseOrder(order, position) && !isManagedStopLossOrder(order)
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
    if (unmodifiedManaged.length === 1) {
        const existing = unmodifiedManaged[0];
        try {
            const existingPrice = D.fromString(existing.price);
            const expectedPrice = D.fromString(targetPrice);
            if (existingPrice === expectedPrice && remainingOrderQty(existing) === quantizedTarget) {
                return {
                    action: 'KEEP',
                    order: existing,
                    cancelOrders: [],
                    targetQty: targetQtyStr,
                    protectedCount: protectedOrders.length,
                };
            }
        } catch {
            // 숫자 파싱 실패 시 안전하게 교체한다.
        }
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
        const direction = positionSide === 'LONG'
            ? 'LONG'
            : positionSide === 'SHORT'
                ? 'SHORT'
                : amount > 0n ? 'LONG' : 'SHORT';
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
