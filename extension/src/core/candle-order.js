// 캔들주문(지정가 GTX · 즉시 Maker Chase 진입) 순수 계산·검증 모듈.
// 네트워크나 크롬 API 를 모른다.

import * as D from './decimal.js';
import { checkLevel, checkSymbolTradable } from './filters.js';
import { makerClosePrice } from './stop-loss.js';

export const CANDLE_ENTRY_PREFIX = 'chs-ce-';
const OPEN_STATUSES = new Set(['NEW', 'PARTIALLY_FILLED']);

export function isCandleEntryOrder(order) {
    const cid = order?.clientOrderId ?? order?.c;
    return typeof cid === 'string' && cid.startsWith(CANDLE_ENTRY_PREFIX);
}

export function candleEntryClientOrderId(seq = 0, now = Date.now()) {
    const timePart = Number(now).toString(36);
    const seqPart = Math.max(0, Number(seq) || 0).toString(36);
    return `${CANDLE_ENTRY_PREFIX}${timePart}-${seqPart}`.slice(0, 36);
}

function trimDecimalText(value, decimals) {
    const raw = D.format(value, decimals);
    if (!raw.includes('.')) return raw;
    return raw.replace(/0+$/, '').replace(/\.$/, '');
}

/**
 * 선택된 캔들의 저가/고가 ± 오프셋 가격을 심볼 tickSize 에 맞춰 계산한다.
 * LONG 은 저가 - offset 내림, SHORT 는 고가 + offset 올림.
 */
export function candleTriggerPrice({ candle, direction, offset = '0', rules }) {
    if (!candle) return { ok: false, reason: '기준 봉이 없습니다' };
    if (!['LONG', 'SHORT'].includes(direction)) return { ok: false, reason: '방향이 올바르지 않습니다' };
    if (!rules?.tickSize) return { ok: false, reason: '심볼 호가단위가 없습니다' };

    let tickSize;
    let priceDecimals;
    let basePrice;
    let delta;
    try {
        tickSize = D.fromString(rules.tickSize);
        priceDecimals = D.decimalsOf(rules.tickSize);
        basePrice = D.fromString(String(direction === 'LONG' ? candle.low : candle.high));
        const offsetText = String(offset ?? '0').trim() || '0';
        delta = D.fromString(offsetText);
    } catch {
        return { ok: false, reason: '봉 가격 또는 오프셋을 읽을 수 없습니다' };
    }
    if (tickSize <= 0n || basePrice <= 0n) return { ok: false, reason: '유효한 호가·봉 가격이 아닙니다' };

    const raw = direction === 'LONG' ? basePrice - delta : basePrice + delta;
    if (raw <= 0n) return { ok: false, reason: '계산된 진입 가격이 0 이하입니다' };

    const aligned = direction === 'LONG' ? D.floorToStep(raw, tickSize) : D.ceilToStep(raw, tickSize);
    if (aligned <= 0n) return { ok: false, reason: '계산된 진입 가격이 0 이하입니다' };

    return {
        ok: true,
        price: D.format(aligned, priceDecimals),
    };
}

/**
 * 즉시 Maker 진입용 최우선 호가(LONG: bid - ticks, SHORT: ask + ticks)를 계산한다.
 */
export function makerEntryPrice({ direction, bidPrice, askPrice, rules, tickOffset = 0 }) {
    if (!['LONG', 'SHORT'].includes(direction)) return { ok: false, reason: '방향이 올바르지 않습니다' };
    // LONG 진입(BUY)은 청산 SHORT(BUY on bid-ticks), SHORT 진입(SELL)은 청산 LONG(SELL on ask+ticks)과 호가 계산이 같다.
    return makerClosePrice({
        direction: direction === 'LONG' ? 'SHORT' : 'LONG',
        bidPrice,
        askPrice,
        rules,
        tickOffset,
    });
}

/** 입력 수량을 stepSize 배수로 내리고 minQty 이상인지 검증한다. */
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

/** 캔들 진입용 Post-Only(GTX) LIMIT 주문 파라미터를 생성·검증한다. */
export function buildCandleEntryParams({ symbol, positionSide = 'BOTH', direction, quantity, price, rules, clientOrderId = null }) {
    if (!symbol || !['LONG', 'SHORT'].includes(direction)) {
        return { ok: false, reason: '심볼 또는 방향이 올바르지 않습니다' };
    }
    if (!['BOTH', 'LONG', 'SHORT'].includes(positionSide)) {
        return { ok: false, reason: `지원하지 않는 positionSide 입니다: ${positionSide}` };
    }
    const tradableReasons = checkSymbolTradable(rules);
    if (tradableReasons.length) return { ok: false, reason: tradableReasons.join(' / ') };
    if (rules.timeInForce?.length && !rules.timeInForce.includes('GTX')) {
        return { ok: false, reason: '이 심볼은 Post-Only(GTX) 주문을 지원하지 않습니다' };
    }

    let notionalStr;
    try {
        notionalStr = trimDecimalText(D.mul(D.fromString(String(price)), D.fromString(String(quantity))), D.SCALE);
    } catch {
        return { ok: false, reason: '주문 가격·수량을 읽을 수 없습니다' };
    }

    const levelReason = checkLevel({ price: String(price), quantity: String(quantity), actualNotional: notionalStr }, rules);
    if (levelReason) return { ok: false, reason: levelReason };

    const orderSide = direction === 'LONG' ? 'BUY' : 'SELL';
    const params = {
        symbol,
        side: orderSide,
        type: 'LIMIT',
        timeInForce: 'GTX',
        quantity: String(quantity),
        price: String(price),
        newClientOrderId: clientOrderId || candleEntryClientOrderId(),
    };
    if (positionSide !== 'BOTH') {
        params.positionSide = positionSide;
    }

    return {
        ok: true,
        orderSide,
        params,
    };
}

export function isOpenCandleOrder(order) {
    return OPEN_STATUSES.has(order?.status);
}
