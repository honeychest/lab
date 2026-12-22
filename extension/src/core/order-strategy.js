// 주문 방향별 호가 산정·수량 정렬·필터 검증·Managed Limit 파라미터 생성을 통합하는 전략 모듈.
// 네트워크나 크롬 API 를 모른다.

import * as D from './decimal.js';
import { checkLevel, checkPercentPrice, checkSymbolTradable } from './filters.js';
import { buildPrefixedOrderId, hasOrderPrefix, normalizeSymbol } from './chase.js';

export const TP_PREFIX = 'chs-tp-';
export const SL_PREFIX = 'chs-sl-';
export const VOL_PREFIX = 'chs-vol-';
export const BREAKOUT_PREFIX = 'chs-brk-';
export const BREAKOUT_TP_PREFIX = 'chs-btp-';
export const MANUAL_GTX_PREFIX = 'chs-gtx-';

/**
 * 포지션 의도(ENTRY 진입 | CLOSE 청산)와 방향(LONG | SHORT)에 따른
 * 주문 방향(BUY/SELL), 참조 호가(bid/ask), 틱 오프셋 방향, 가격 양자화 전략 테이블.
 */
const QUOTE_STRATEGIES = Object.freeze({
    'ENTRY:LONG': Object.freeze({
        orderSide: 'BUY',
        refField: 'bidPrice',
        missingMsg: '매수호가를 읽을 수 없습니다',
        offsetSign: -1n,
        roundFn: D.floorToStep,
    }),
    'ENTRY:SHORT': Object.freeze({
        orderSide: 'SELL',
        refField: 'askPrice',
        missingMsg: '매도호가를 읽을 수 없습니다',
        offsetSign: 1n,
        roundFn: D.ceilToStep,
    }),
    'CLOSE:LONG': Object.freeze({
        orderSide: 'SELL',
        refField: 'askPrice',
        missingMsg: '매도호가를 읽을 수 없습니다',
        offsetSign: 1n,
        roundFn: D.ceilToStep,
    }),
    'CLOSE:SHORT': Object.freeze({
        orderSide: 'BUY',
        refField: 'bidPrice',
        missingMsg: '매수호가를 읽을 수 없습니다',
        offsetSign: -1n,
        roundFn: D.floorToStep,
    }),
});

export function quoteStrategyFor(intent, direction) {
    const cleanIntent = intent === 'ENTRY' ? 'ENTRY' : intent === 'CLOSE' ? 'CLOSE' : null;
    const cleanDir = direction === 'LONG' || direction === 'SHORT' ? direction : null;
    if (!cleanIntent || !cleanDir) return null;
    return QUOTE_STRATEGIES[`${cleanIntent}:${cleanDir}`] || null;
}

/** 심볼과 방향(LONG/SHORT)으로 독립 작업 키(예: ETHUSDC:LONG)를 생성한다. */
export function directionJobKey(symbol, direction) {
    const clean = normalizeSymbol(symbol);
    if (!clean) return null;
    const dir = String(direction || '').toUpperCase() === 'SHORT' ? 'SHORT' : 'LONG';
    return `${clean}:${dir}`;
}

/** 주문 객체가 지정한 positionSide 스코프에 속하는지 판정한다. */
export function orderMatchesPositionSide(order, positionSide) {
    if (positionSide !== 'BOTH') return order?.positionSide === positionSide;
    return order?.positionSide === 'BOTH' || order?.positionSide === undefined;
}

/** 미체결 주문의 남은 수량(origQty - executedQty)을 파싱하며 실패 시 예외를 던진다. */
export function remainingOrderQtyStrict(order) {
    const remaining = D.fromString(order.origQty) - D.fromString(order.executedQty ?? '0');
    return remaining > 0n ? remaining : 0n;
}

/** 미체결 주문의 남은 수량(origQty - executedQty)을 1e18 스케일 BigInt 로 반환한다(오류 시 0n). */
export function remainingOrderQty(order) {
    try {
        return remainingOrderQtyStrict(order);
    } catch {
        return 0n;
    }
}

/** 기준 값(baseScaled)에 USD 절대값 또는 PCT(%) 비율 델타를 적용해 가격 차이(scaled BigInt)를 계산한다. */
export function computeUnitDelta({ baseScaled, deltaScaled, unit = 'USD' }) {
    if (unit === 'PCT') {
        return D.mul(baseScaled, D.div(deltaScaled, D.fromString('100')));
    }
    return deltaScaled;
}

/** 의도(ENTRY/CLOSE)와 방향(LONG/SHORT)에 맞는 Maker 최우선 지정가(Post-Only 호가)를 계산한다. */
export function resolveMakerQuotePrice({
    intent = 'CLOSE',
    direction,
    bidPrice,
    askPrice,
    rules,
    tickOffset = 0,
}) {
    const strategy = quoteStrategyFor(intent, direction);
    if (!strategy) return { ok: false, reason: '방향이 올바르지 않습니다' };
    if (!rules?.tickSize) return { ok: false, reason: '심볼 호가단위가 없습니다' };

    let tickSize;
    let priceDecimals;
    try {
        tickSize = D.fromString(rules.tickSize);
        priceDecimals = D.decimalsOf(rules.tickSize);
    } catch {
        return { ok: false, reason: '심볼 호가단위가 올바르지 않습니다' };
    }
    const offsetTicks = BigInt(Math.max(0, Math.trunc(Number(tickOffset) || 0)));

    try {
        const refRaw = strategy.refField === 'askPrice' ? askPrice : bidPrice;
        const ref = D.fromString(refRaw);
        if (ref <= 0n) return { ok: false, reason: strategy.missingMsg };
        const raw = ref + strategy.offsetSign * offsetTicks * tickSize;
        if (raw <= 0n) return { ok: false, reason: '계산된 가격이 0 이하입니다' };
        const price = strategy.roundFn(raw, tickSize);
        if (price <= 0n) return { ok: false, reason: '계산된 가격이 0 이하입니다' };
        return { ok: true, price: D.format(price, priceDecimals) };
    } catch {
        return { ok: false, reason: '최우선 호가를 읽을 수 없습니다' };
    }
}

/** 입력 수량을 stepSize 배수로 내림 정렬하고 minQty 이상인지 검증한다. */
export function alignEntryQuantity({ quantity, rules }) {
    if (!rules?.stepSize || !rules?.minQty) return { ok: false, reason: '심볼 수량 규칙이 없습니다' };
    let qty;
    let step;
    let minQty;
    try {
        qty = D.fromString(String(quantity ?? '').trim());
        step = D.fromString(rules.stepSize);
        minQty = D.fromString(rules.minQty);
    } catch {
        return { ok: false, reason: '주문 수량을 읽을 수 없습니다' };
    }
    if (qty <= 0n || step <= 0n) return { ok: false, reason: '주문 수량은 0보다 커야 합니다' };

    const aligned = D.floorToStep(qty, step);
    if (aligned < minQty) {
        return { ok: false, reason: `최소 주문 수량(${rules.minQty}) 미만입니다` };
    }
    return {
        ok: true,
        quantity: D.format(aligned, D.decimalsOf(rules.stepSize)),
    };
}

/**
 * ENTRY(신규 진입) / CLOSE(청산) 전략에 따른 LIMIT 주문 파라미터를 공통 파이프라인으로 생성·검증한다.
 */
export function buildManagedLimitOrderParams({
    intent = 'ENTRY',
    symbol,
    positionSide = 'BOTH',
    direction,
    quantity,
    price,
    rules,
    markPrice = null,
    timeInForce = 'GTX',
    allowGtcFallback = false,
    requireMinNotional = intent === 'ENTRY',
    reduceOnlyOnOneWay = intent === 'CLOSE',
    clientOrderId = null,
    clientOrderPrefix = '',
}) {
    if (!symbol || !['LONG', 'SHORT'].includes(direction)) {
        return { ok: false, reason: intent === 'CLOSE' ? '포지션 정보가 올바르지 않습니다' : '심볼 또는 방향이 올바르지 않습니다' };
    }
    if (!['BOTH', 'LONG', 'SHORT'].includes(positionSide)) {
        return { ok: false, reason: `지원하지 않는 positionSide 입니다: ${positionSide}` };
    }
    const strategy = quoteStrategyFor(intent, direction);
    if (!strategy) return { ok: false, reason: '주문 전략이 올바르지 않습니다' };

    const tradableReasons = checkSymbolTradable(rules);
    if (tradableReasons.length) return { ok: false, reason: tradableReasons.join(' / ') };

    let resolvedTif = timeInForce || 'GTC';
    if (resolvedTif === 'GTX' && rules.timeInForce?.length && !rules.timeInForce.includes('GTX')) {
        if (!allowGtcFallback) {
            return { ok: false, reason: '이 심볼은 Post-Only(GTX) 주문을 지원하지 않습니다' };
        }
        resolvedTif = 'GTC';
    }

    const priceStr = String(price);
    const qtyStr = String(quantity);
    let notionalStr;
    try {
        notionalStr = D.trimDecimalText(D.mul(D.fromString(priceStr), D.fromString(qtyStr)), D.SCALE);
    } catch {
        return { ok: false, reason: '주문 가격·수량을 읽을 수 없습니다' };
    }

    const levelRules = requireMinNotional ? rules : { ...rules, minNotional: undefined };
    const levelReason = checkLevel({ price: priceStr, quantity: qtyStr, actualNotional: notionalStr }, levelRules);
    if (levelReason) return { ok: false, reason: levelReason };

    if (markPrice) {
        let percentReason;
        try {
            percentReason = checkPercentPrice(priceStr, String(markPrice).trim(), rules, strategy.orderSide);
        } catch {
            return { ok: false, reason: '마크가 형식이 올바르지 않습니다' };
        }
        if (percentReason) return { ok: false, reason: `목표가가 거래소 허용범위 밖입니다 (${percentReason})` };
    }

    const params = {
        symbol,
        side: strategy.orderSide,
        type: 'LIMIT',
        timeInForce: resolvedTif,
        quantity: qtyStr,
        price: priceStr,
        newClientOrderId: clientOrderId || buildPrefixedOrderId(clientOrderPrefix),
    };
    if (positionSide !== 'BOTH') {
        params.positionSide = positionSide;
    } else if (reduceOnlyOnOneWay) {
        params.reduceOnly = 'true';
    }

    return {
        ok: true,
        orderSide: strategy.orderSide,
        params,
    };
}

export function isManagedManualGtxOrder(order) {
    return hasOrderPrefix(order, MANUAL_GTX_PREFIX);
}

export function manualGtxClientOrderId(seq = 0, now = Date.now()) {
    return buildPrefixedOrderId(MANUAL_GTX_PREFIX, seq, now);
}

/** 수동 GTX 지정가 가격을 심볼 호가단위(tickSize)에 맞게 Maker 안전 방향(매수 내림·매도 올림)으로 정렬한다. */
export function alignOrderPrice({ price, intent = 'ENTRY', direction = 'LONG', rules }) {
    const strategy = quoteStrategyFor(intent, direction);
    if (!strategy) return { ok: false, reason: '주문 구분 또는 방향이 올바르지 않습니다' };
    if (!rules?.tickSize) return { ok: false, reason: '심볼 호가단위가 없습니다' };

    let parsed;
    let tickSize;
    let priceDecimals;
    try {
        parsed = D.fromString(String(price ?? '').trim());
        tickSize = D.fromString(rules.tickSize);
        priceDecimals = D.decimalsOf(rules.tickSize);
    } catch {
        return { ok: false, reason: '주문 가격을 읽을 수 없습니다' };
    }
    if (parsed <= 0n || tickSize <= 0n) return { ok: false, reason: '주문 가격은 0보다 커야 합니다' };

    const aligned = strategy.roundFn(parsed, tickSize);
    if (aligned <= 0n) return { ok: false, reason: '정렬된 가격이 0 이하입니다' };
    return {
        ok: true,
        price: D.format(aligned, priceDecimals),
    };
}

/** 수동 Post-Only(GTX 고정, GTC 폴백 불가) 주문 파라미터를 생성한다. */
export function buildManualGtxOrderParams({
    intent = 'ENTRY',
    symbol,
    positionSide = 'BOTH',
    direction,
    quantity,
    price,
    rules,
    markPrice = null,
    clientOrderId = null,
}) {
    const qtyCheck = alignEntryQuantity({ quantity, rules });
    if (!qtyCheck.ok) return qtyCheck;
    const priceCheck = alignOrderPrice({ price, intent, direction, rules });
    if (!priceCheck.ok) return priceCheck;

    const built = buildManagedLimitOrderParams({
        intent,
        symbol,
        positionSide,
        direction,
        quantity: qtyCheck.quantity,
        price: priceCheck.price,
        rules,
        markPrice,
        timeInForce: 'GTX',
        allowGtcFallback: false,
        requireMinNotional: intent === 'ENTRY',
        reduceOnlyOnOneWay: intent === 'CLOSE',
        clientOrderId: clientOrderId || manualGtxClientOrderId(),
        clientOrderPrefix: MANUAL_GTX_PREFIX,
    });
    if (!built.ok) return built;
    return {
        ok: true,
        price: priceCheck.price,
        quantity: qtyCheck.quantity,
        orderSide: built.orderSide,
        params: built.params,
    };
}

/** 현재 1호가(Bid1/Ask1) 기준 USD 이격(offsetUsd >= 0)을 적용한 Maker 안전 지정가를 계산한다. */
export function resolveOffsetMakerQuotePrice({
    intent = 'ENTRY',
    direction = 'LONG',
    bidPrice,
    askPrice,
    offsetUsd = 0,
    rules,
}) {
    const strategy = quoteStrategyFor(intent, direction);
    if (!strategy) return { ok: false, reason: '주문 구분 또는 방향이 올바르지 않습니다' };
    if (!rules?.tickSize) return { ok: false, reason: '심볼 호가단위가 없습니다' };

    let offset;
    let tickSize;
    let priceDecimals;
    try {
        const cleanOffset = String(offsetUsd ?? '0').trim() || '0';
        offset = D.fromString(cleanOffset);
        tickSize = D.fromString(rules.tickSize);
        priceDecimals = D.decimalsOf(rules.tickSize);
    } catch {
        return { ok: false, reason: '이격 금액($)을 읽을 수 없습니다' };
    }
    if (offset < 0n || tickSize <= 0n) {
        return { ok: false, reason: '이격 금액($)은 0 이상이어야 합니다' };
    }

    try {
        const refRaw = strategy.refField === 'askPrice' ? askPrice : bidPrice;
        const ref = D.fromString(refRaw);
        if (ref <= 0n) return { ok: false, reason: strategy.missingMsg };
        const raw = ref + strategy.offsetSign * offset;
        if (raw <= 0n) return { ok: false, reason: '계산된 이격 가격이 0 이하입니다' };
        const price = strategy.roundFn(raw, tickSize);
        if (price <= 0n) return { ok: false, reason: '계산된 이격 가격이 0 이하입니다' };
        return { ok: true, price: D.format(price, priceDecimals) };
    } catch {
        return { ok: false, reason: '최우선 호가를 읽을 수 없습니다' };
    }
}
