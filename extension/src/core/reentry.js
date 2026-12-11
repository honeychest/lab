// 손절 물량 회귀 재진입(Trailing Peak ± 회귀폭 · Maker Chase) 순수 계산·검증 모듈.
// 네트워크나 크롬 API 를 모른다.

import * as D from './decimal.js';
import {
    alignEntryQuantity,
    buildCandleEntryParams,
    makerEntryPrice,
} from './candle-order.js';

export const REENTRY_PREFIX = 'chs-re-';

export function hasOrderPrefix(order, prefix) {
    const cid = order?.clientOrderId ?? order?.c;
    return typeof cid === 'string' && cid.startsWith(prefix);
}

export function buildPrefixedOrderId(prefix, seq = 0, now = Date.now()) {
    const timePart = Number(now).toString(36);
    const seqPart = Math.max(0, Number(seq) || 0).toString(36);
    return `${prefix}${timePart}-${seqPart}`.slice(0, 36);
}

export function isManagedReentryOrder(order) {
    return hasOrderPrefix(order, REENTRY_PREFIX);
}

export function reentryClientOrderId(seq = 0, now = Date.now()) {
    return buildPrefixedOrderId(REENTRY_PREFIX, seq, now);
}

export function isFullSlMode(slPct) {
    const num = Number(slPct);
    return Number.isFinite(num) && num >= 100;
}

function toScaled(value) {
    if (typeof value === 'bigint') return value;
    return D.fromString(String(value));
}

/**
 * 회귀폭(USD 고정 또는 Peak 대비 %)을 실제 가격 차이(delta)로 환산한다.
 */
export function computeOffsetDelta({ basePrice, offset, unit = 'USD' }) {
    let base;
    let offsetVal;
    try {
        base = toScaled(basePrice);
        offsetVal = toScaled(offset);
    } catch {
        return { ok: false, reason: '기준가 또는 회귀폭을 읽을 수 없습니다' };
    }
    if (base <= 0n) return { ok: false, reason: '기준가가 0 이하입니다' };
    if (offsetVal < 0n) return { ok: false, reason: '회귀폭은 0 이상이어야 합니다' };

    const delta = unit === 'PCT'
        ? D.mul(base, D.div(offsetVal, D.fromNumber(100)))
        : offsetVal;
    if (delta < 0n) return { ok: false, reason: '계산된 회귀폭은 0 이상이어야 합니다' };
    return { ok: true, delta };
}

/**
 * 피크가(Peak) 기준 회귀 재진입 발동 가격을 계산한다.
 * SHORT: Peak - offset (고점 대비 회귀 하락 시 재진입)
 * LONG:  Peak + offset (저점 대비 회귀 상승 시 재진입)
 */
export function computeReentryTriggerPrice({ direction, peakPrice, offset, unit = 'USD' }) {
    if (!['LONG', 'SHORT'].includes(direction)) {
        return { ok: false, reason: '방향이 올바르지 않습니다' };
    }
    let peak;
    try {
        peak = D.fromString(String(peakPrice));
    } catch {
        return { ok: false, reason: '피크 가격을 읽을 수 없습니다' };
    }
    if (peak <= 0n) return { ok: false, reason: '피크 가격이 0 이하입니다' };

    const deltaRes = computeOffsetDelta({ basePrice: peak, offset, unit });
    if (!deltaRes.ok) return deltaRes;

    const triggerScaled = direction === 'SHORT'
        ? peak - deltaRes.delta
        : peak + deltaRes.delta;
    if (triggerScaled <= 0n) {
        return { ok: false, reason: '발동 가격이 0 이하입니다' };
    }
    return {
        ok: true,
        triggerScaled,
        deltaScaled: deltaRes.delta,
        triggerPrice: D.trimDecimalText(triggerScaled, 12),
    };
}

/**
 * 실시간 시세에 따라 Trailing Peak 가격을 갱신한다.
 * SHORT 는 손절 이후 최고점(max), LONG 은 손절 이후 최저점(min)을 추적한다.
 */
export function updateSlotPeak({ direction, peakPrice, refPrice }) {
    let peak;
    let ref;
    try {
        peak = D.fromString(String(peakPrice));
        ref = D.fromString(String(refPrice));
    } catch {
        return { ok: false, peakPrice: String(peakPrice ?? ''), updated: false };
    }
    if (peak <= 0n || ref <= 0n) {
        return { ok: false, peakPrice: String(peakPrice ?? ''), updated: false };
    }
    if (direction === 'SHORT' && ref > peak) {
        return { ok: true, peakPrice: D.trimDecimalText(ref, 12), updated: true };
    }
    if (direction === 'LONG' && ref < peak) {
        return { ok: true, peakPrice: D.trimDecimalText(ref, 12), updated: true };
    }
    return { ok: true, peakPrice: D.trimDecimalText(peak, 12), updated: false };
}

/**
 * 재진입 가격이 기존 평균 진입가를 유리하게 개선하는지 검사한다.
 * SHORT: 현재가 > 평단가 (더 비싸게 다시 팔아야 평단 상승)
 * LONG:  현재가 < 평단가 (더 싸게 다시 사야 평단 하락)
 */
export function isPriceImprovingEntry({ direction, refPrice, entryPrice }) {
    let ref;
    let entry;
    try {
        ref = D.fromString(String(refPrice));
        entry = D.fromString(String(entryPrice));
    } catch {
        return false;
    }
    if (ref <= 0n || entry <= 0n) return false;
    if (direction === 'SHORT') return ref > entry;
    if (direction === 'LONG') return ref < entry;
    return false;
}

/**
 * 재진입 가격이 직전 손절 체결가보다 불리하지 않은지 검사한다.
 * SHORT: 현재가 >= 손절가 (손절가 이상에서 재진입)
 * LONG:  현재가 <= 손절가 (손절가 이하에서 재진입)
 */
export function isBetterThanSlPrice({ direction, refPrice, slPrice }) {
    let ref;
    let sl;
    try {
        ref = toScaled(refPrice);
        sl = toScaled(slPrice);
    } catch {
        return false;
    }
    if (ref <= 0n || sl <= 0n) return false;
    if (direction === 'SHORT') return ref >= sl;
    if (direction === 'LONG') return ref <= sl;
    return false;
}

export function readPositionIdentity(position) {
    if (!position) return { ok: false, reason: '포지션이 종료되어 대기를 해제합니다' };
    if (position.positionAmt !== undefined && position.positionAmt !== null) {
        let posAmt;
        try {
            posAmt = D.fromString(String(position.positionAmt));
        } catch {
            return { ok: false, reason: '포지션 수량을 읽을 수 없습니다' };
        }
        if (posAmt === 0n) return { ok: false, reason: '포지션이 종료되어 대기를 해제합니다' };
        return {
            ok: true,
            direction: posAmt > 0n ? 'LONG' : 'SHORT',
            sizeAbs: D.trimDecimalText(posAmt < 0n ? -posAmt : posAmt, 12),
        };
    }
    let sizeAbs;
    try {
        sizeAbs = D.fromString(String(position.sizeAbs ?? '0'));
    } catch {
        return { ok: false, reason: '포지션 수량을 읽을 수 없습니다' };
    }
    if (sizeAbs <= 0n) return { ok: false, reason: '포지션이 종료되어 대기를 해제합니다' };
    const direction = ['LONG', 'SHORT'].includes(position.direction)
        ? position.direction
        : (['LONG', 'SHORT'].includes(position.positionSide) ? position.positionSide : null);
    if (!direction) return { ok: false, reason: '포지션 방향을 읽을 수 없습니다' };
    return { ok: true, direction, sizeAbs: D.trimDecimalText(sizeAbs, 12) };
}

/**
 * 대기 중인 재진입 슬롯 1건에 대해 Peak 갱신 및 발동 여부를 판정한다.
 */
export function evaluateReentrySlot({ slot, position, refPrice, offset, unit = 'USD', onlyBetter = false }) {
    if (!slot || !['LONG', 'SHORT'].includes(slot.direction)) {
        return { action: 'DISCARD', reason: '유효하지 않은 재진입 슬롯입니다' };
    }
    const identity = readPositionIdentity(position);
    if (!identity.ok) {
        return { action: 'DISCARD', reason: identity.reason };
    }
    if (identity.direction !== slot.direction) {
        return { action: 'DISCARD', reason: '포지션 방향이 변경되어 재진입 대기를 해제합니다' };
    }

    const peakRes = updateSlotPeak({
        direction: slot.direction,
        peakPrice: slot.peakPrice || slot.slPrice,
        refPrice,
    });
    const nextPeak = peakRes.peakPrice;

    const triggerRes = computeReentryTriggerPrice({
        direction: slot.direction,
        peakPrice: nextPeak,
        offset,
        unit,
    });
    if (!triggerRes.ok) {
        return {
            action: 'WAIT',
            peakPrice: nextPeak,
            peakUpdated: peakRes.updated,
            triggerPrice: null,
            reason: triggerRes.reason,
        };
    }

    if (!isPriceImprovingEntry({
        direction: slot.direction,
        refPrice,
        entryPrice: position.entryPrice,
    })) {
        return {
            action: 'BLOCKED_ENTRY_PRICE',
            peakPrice: nextPeak,
            peakUpdated: peakRes.updated,
            triggerPrice: triggerRes.triggerPrice,
            reason: '현재가가 평균단가 대비 불리(수익구간 복귀)하여 재진입을 보류합니다',
        };
    }

    let ref;
    try {
        ref = D.fromString(String(refPrice));
    } catch {
        return {
            action: 'WAIT',
            peakPrice: nextPeak,
            peakUpdated: peakRes.updated,
            triggerPrice: triggerRes.triggerPrice,
            reason: '현재가를 읽을 수 없습니다',
        };
    }

    const hit = slot.direction === 'SHORT'
        ? ref <= triggerRes.triggerScaled
        : ref >= triggerRes.triggerScaled;

    if (!hit) {
        return {
            action: 'WAIT',
            peakPrice: nextPeak,
            peakUpdated: peakRes.updated,
            triggerPrice: triggerRes.triggerPrice,
        };
    }

    if (onlyBetter && !isBetterThanSlPrice({
        direction: slot.direction,
        refPrice,
        slPrice: slot.slPrice,
    })) {
        return {
            action: 'BLOCKED_WORSE_THAN_SL',
            peakPrice: nextPeak,
            peakUpdated: peakRes.updated,
            triggerPrice: triggerRes.triggerPrice,
            reason: `손절가(${slot.slPrice})보다 불리해 재진입 보류`,
        };
    }

    return {
        action: 'TRIGGER',
        peakPrice: nextPeak,
        peakUpdated: peakRes.updated,
        triggerPrice: triggerRes.triggerPrice,
        qty: slot.qty,
    };
}

/**
 * Maker Chase 진행 중 시세가 역전되거나 가드 범위를 벗어나 추적을 중단해야 하는지 판정한다.
 * - Peak(또는 손절가)보다 불리한 가격으로 재돌파하면 Chase 를 취소하고 대기로 복귀한다.
 * - onlyBetter 가 켜진 경우 손절가보다 나쁜 구간으로 이탈 시 즉시 Chase 를 중단한다.
 * - 평균단가 개선 조건이 깨진 경우에도 추적을 중단한다.
 */
export function shouldAbortChaseForPrice({
    direction,
    slPrice,
    peakPrice = null,
    refPrice,
    entryPrice,
    onlyBetter = false,
}) {
    let sl;
    let ref;
    try {
        sl = D.fromString(String(slPrice));
        ref = D.fromString(String(refPrice));
    } catch {
        return { abort: false };
    }
    if (sl <= 0n || ref <= 0n) return { abort: false };

    let upper = sl;
    if (peakPrice !== null && peakPrice !== undefined) {
        try {
            const peak = D.fromString(String(peakPrice));
            if (peak > 0n) {
                upper = direction === 'SHORT' ? (peak > sl ? peak : sl) : (peak < sl ? peak : sl);
            }
        } catch { /* ignore invalid peak */ }
    }

    if (direction === 'SHORT' && ref > upper) {
        return { abort: true, reason: 'WORSENED_PAST_SL' };
    }
    if (direction === 'LONG' && ref < upper) {
        return { abort: true, reason: 'WORSENED_PAST_SL' };
    }
    if (onlyBetter && !isBetterThanSlPrice({ direction, refPrice, slPrice })) {
        return { abort: true, reason: 'WORSE_THAN_SL' };
    }
    if (entryPrice && !isPriceImprovingEntry({ direction, refPrice, entryPrice })) {
        return { abort: true, reason: 'NO_LONGER_IMPROVING_ENTRY' };
    }
    return { abort: false };
}

/**
 * 재진입용 GTX Maker 진입 주문 파라미터를 생성한다.
 * candle-order 의 수량 정렬 · Maker 호가 계산 · 파라미터 검증을 그대로 재사용한다.
 */
export function buildReentryEntryParams({
    symbol,
    positionSide = 'BOTH',
    direction,
    quantity,
    bidPrice,
    askPrice,
    tickOffset = 0,
    rules,
    clientOrderId = null,
}) {
    const qtyRes = alignEntryQuantity({ quantity, rules });
    if (!qtyRes.ok) return qtyRes;

    const priceRes = makerEntryPrice({ direction, bidPrice, askPrice, rules, tickOffset });
    if (!priceRes.ok) return priceRes;

    return buildCandleEntryParams({
        symbol,
        positionSide,
        direction,
        quantity: qtyRes.quantity,
        price: priceRes.price,
        rules,
        clientOrderId,
    });
}

export function shouldUpdatePriceByBasis(streamBasis, ruleBasis) {
    return streamBasis === (ruleBasis || 'LAST');
}
