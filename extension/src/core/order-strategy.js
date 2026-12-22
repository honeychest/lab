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

/** 전략별 LIMIT 주문 기본 정책 프로필 테이블. */
export const ORDER_STRATEGY_PROFILES = Object.freeze({
    BREAKOUT_ENTRY: Object.freeze({
        intent: 'ENTRY',
        clientOrderPrefix: BREAKOUT_PREFIX,
        timeInForce: 'GTX',
        allowGtcFallback: false,
        requireMinNotional: true,
        reduceOnlyOnOneWay: false,
    }),
    VOL_ENTRY: Object.freeze({
        intent: 'ENTRY',
        clientOrderPrefix: VOL_PREFIX,
        timeInForce: 'GTX',
        allowGtcFallback: false,
        requireMinNotional: true,
        reduceOnlyOnOneWay: false,
    }),
    BREAKOUT_TP: Object.freeze({
        intent: 'CLOSE',
        clientOrderPrefix: BREAKOUT_TP_PREFIX,
        timeInForce: 'GTX',
        allowGtcFallback: true,
        requireMinNotional: false,
        reduceOnlyOnOneWay: true,
    }),
    SL_CLOSE: Object.freeze({
        intent: 'CLOSE',
        clientOrderPrefix: SL_PREFIX,
        timeInForce: 'GTX',
        allowGtcFallback: false,
        requireMinNotional: false,
        reduceOnlyOnOneWay: true,
    }),
    TP_CLOSE: Object.freeze({
        intent: 'CLOSE',
        clientOrderPrefix: TP_PREFIX,
        timeInForce: 'GTC',
        allowGtcFallback: true,
        requireMinNotional: false,
        reduceOnlyOnOneWay: true,
    }),
    MANUAL_GTX: Object.freeze({
        clientOrderPrefix: MANUAL_GTX_PREFIX,
        timeInForce: 'GTX',
        allowGtcFallback: false,
    }),
});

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

/** 0 이상의 유한한 숫자 설정값을 파싱하고 비어 있으면 기본값을 반환한다. */
export function parseNonNegativeNumber(raw, fallback = 0) {
    const trimmed = typeof raw === 'string' ? raw.trim() : raw;
    const parsed = (trimmed === '' || trimmed === null || trimmed === undefined)
        ? fallback
        : Number(trimmed);
    return Number.isFinite(parsed) ? Math.max(0, parsed) : fallback;
}

/** positionSide 와 수량 부호로 포지션 방향(LONG/SHORT)을 판정한다. */
export function parsePositionDirection(positionSide, amountScaled) {
    if (positionSide === 'LONG' || positionSide === 'SHORT') return positionSide;
    return amountScaled > 0n ? 'LONG' : 'SHORT';
}

/** 심볼 호가단위(tickSize)를 BigInt 스케일과 소수 자릿수로 파싱한다. */
export function parseTickRule(rules) {
    if (!rules?.tickSize) return { ok: false, reason: '심볼 호가단위가 없습니다' };
    try {
        const tickSize = D.fromString(rules.tickSize);
        if (tickSize <= 0n) return { ok: false, reason: '심볼 호가단위가 올바르지 않습니다' };
        return {
            ok: true,
            tickSize,
            priceDecimals: D.decimalsOf(rules.tickSize),
        };
    } catch {
        return { ok: false, reason: '심볼 호가단위가 올바르지 않습니다' };
    }
}

/** 기준 값(baseScaled)에 USD 절대값 또는 PCT(%) 비율 델타를 적용해 가격 차이(scaled BigInt)를 계산한다. */
export function computeUnitDelta({ baseScaled, deltaScaled, unit = 'USD' }) {
    if (unit === 'PCT') {
        return D.mul(baseScaled, D.div(deltaScaled, D.fromString('100')));
    }
    return deltaScaled;
}

/**
 * 기준가 + 델타(USD 또는 PCT)를 방향별 안전 반올림(LONG 올림 · SHORT 내림)으로 양자화한다.
 */
export function computeTargetPrice({
    direction,
    basePrice,
    delta,
    unit = 'USD',
    rules,
    allowZeroDelta = false,
    invalidValuesReason = '기준 가격·목표 값 형식이 올바르지 않습니다',
    nonPositiveReason = '기준 가격과 목표 값은 0보다 커야 합니다',
    belowZeroReason = '계산된 목표가가 0 이하입니다',
    quantizedZeroReason = '양자화된 목표가가 0 이하입니다',
}) {
    if (!['LONG', 'SHORT'].includes(direction)) {
        return { ok: false, reason: '방향이 올바르지 않습니다' };
    }
    const tickRule = parseTickRule(rules);
    if (!tickRule.ok) return tickRule;

    let base;
    let deltaScaled;
    try {
        base = D.fromString(String(basePrice ?? '').trim());
        deltaScaled = D.fromString(String(delta ?? '').trim());
    } catch {
        return { ok: false, reason: invalidValuesReason };
    }
    if (base <= 0n || (allowZeroDelta ? deltaScaled < 0n : deltaScaled <= 0n)) {
        return { ok: false, reason: nonPositiveReason };
    }

    const cleanUnit = String(unit || '').toUpperCase() === 'PCT' ? 'PCT' : 'USD';
    const priceDelta = computeUnitDelta({ baseScaled: base, deltaScaled, unit: cleanUnit });
    const rawTarget = direction === 'LONG' ? base + priceDelta : base - priceDelta;
    if (rawTarget <= 0n) return { ok: false, reason: belowZeroReason };

    const target = direction === 'LONG'
        ? D.ceilToStep(rawTarget, tickRule.tickSize)
        : D.floorToStep(rawTarget, tickRule.tickSize);
    if (target <= 0n) return { ok: false, reason: quantizedZeroReason };
    return { ok: true, price: D.format(target, tickRule.priceDecimals) };
}

function resolveQuoteWithStrategy({
    intent,
    direction,
    bidPrice,
    askPrice,
    rules,
    strategyInvalidReason = '방향이 올바르지 않습니다',
    zeroPriceReason = '계산된 가격이 0 이하입니다',
    computeRawPrice,
}) {
    const strategy = quoteStrategyFor(intent, direction);
    if (!strategy) return { ok: false, reason: strategyInvalidReason };
    const tickRule = parseTickRule(rules);
    if (!tickRule.ok) return tickRule;

    try {
        const refRaw = strategy.refField === 'askPrice' ? askPrice : bidPrice;
        const ref = D.fromString(refRaw);
        if (ref <= 0n) return { ok: false, reason: strategy.missingMsg };
        const raw = computeRawPrice({ ref, strategy, tickSize: tickRule.tickSize });
        if (raw <= 0n) return { ok: false, reason: zeroPriceReason };
        const price = strategy.roundFn(raw, tickRule.tickSize);
        if (price <= 0n) return { ok: false, reason: zeroPriceReason };
        return { ok: true, price: D.format(price, tickRule.priceDecimals) };
    } catch {
        return { ok: false, reason: '최우선 호가를 읽을 수 없습니다' };
    }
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
    const offsetTicks = BigInt(Math.max(0, Math.trunc(Number(tickOffset) || 0)));
    return resolveQuoteWithStrategy({
        intent,
        direction,
        bidPrice,
        askPrice,
        rules,
        computeRawPrice: ({ ref, strategy, tickSize }) => ref + strategy.offsetSign * offsetTicks * tickSize,
    });
}

/** 입력 수량을 stepSize 배수로 내림 정렬하고 minQty 이상인지 검증한다. */
export function alignEntryQuantity({ quantity, rules, minQtyLabel = '최소 주문 수량' }) {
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
        return { ok: false, reason: `${minQtyLabel}(${rules.minQty}) 미만입니다` };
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
        price: priceStr,
        quantity: qtyStr,
        orderSide: strategy.orderSide,
        params,
    };
}

/** 사전 정의된 전략 프로필(ORDER_STRATEGY_PROFILES)에 따라 LIMIT 주문 파라미터를 생성한다. */
export function buildOrderByProfile(profileKey, options = {}) {
    const profile = ORDER_STRATEGY_PROFILES[profileKey];
    if (!profile) {
        return { ok: false, reason: `알 수 없는 주문 프로필입니다: ${profileKey}` };
    }
    const resolvedIntent = options.intent ?? profile.intent ?? 'ENTRY';
    const timeInForce = options.timeInForce ?? profile.timeInForce ?? 'GTX';
    return buildManagedLimitOrderParams({
        ...options,
        intent: resolvedIntent,
        clientOrderPrefix: options.clientOrderPrefix ?? profile.clientOrderPrefix,
        timeInForce,
        allowGtcFallback: options.allowGtcFallback ?? (timeInForce === 'GTX' ? profile.allowGtcFallback : false),
        requireMinNotional: options.requireMinNotional ?? profile.requireMinNotional ?? (resolvedIntent === 'ENTRY'),
        reduceOnlyOnOneWay: options.reduceOnlyOnOneWay ?? profile.reduceOnlyOnOneWay ?? (resolvedIntent === 'CLOSE'),
    });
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
    const tickRule = parseTickRule(rules);
    if (!tickRule.ok) return tickRule;

    let parsed;
    try {
        parsed = D.fromString(String(price ?? '').trim());
    } catch {
        return { ok: false, reason: '주문 가격을 읽을 수 없습니다' };
    }
    if (parsed <= 0n) return { ok: false, reason: '주문 가격은 0보다 커야 합니다' };

    const aligned = strategy.roundFn(parsed, tickRule.tickSize);
    if (aligned <= 0n) return { ok: false, reason: '정렬된 가격이 0 이하입니다' };
    return {
        ok: true,
        price: D.format(aligned, tickRule.priceDecimals),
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

    return buildOrderByProfile('MANUAL_GTX', {
        intent,
        symbol,
        positionSide,
        direction,
        quantity: qtyCheck.quantity,
        price: priceCheck.price,
        rules,
        markPrice,
        clientOrderId: clientOrderId || manualGtxClientOrderId(),
    });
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
    let offset;
    try {
        const cleanOffset = String(offsetUsd ?? '0').trim() || '0';
        offset = D.fromString(cleanOffset);
    } catch {
        return { ok: false, reason: '이격 금액($)을 읽을 수 없습니다' };
    }
    if (offset < 0n) {
        return { ok: false, reason: '이격 금액($)은 0 이상이어야 합니다' };
    }
    return resolveQuoteWithStrategy({
        intent,
        direction,
        bidPrice,
        askPrice,
        rules,
        strategyInvalidReason: '주문 구분 또는 방향이 올바르지 않습니다',
        zeroPriceReason: '계산된 이격 가격이 0 이하입니다',
        computeRawPrice: ({ ref, strategy }) => ref + strategy.offsetSign * offset,
    });
}
