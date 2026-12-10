// 손절 물량 회귀 재진입(Trailing Peak ± 회귀폭 · Maker Chase) 순수 계산·검증 모듈.
// 네트워크나 크롬 API 를 모른다.

import * as D from './decimal.js';
import {
    alignEntryQuantity,
    buildCandleEntryParams,
    makerEntryPrice,
} from './candle-order.js';

export const REENTRY_PREFIX = 'chs-re-';
export const DCA_PREFIX = 'chs-dca-';

function hasOrderPrefix(order, prefix) {
    const cid = order?.clientOrderId ?? order?.c;
    return typeof cid === 'string' && cid.startsWith(prefix);
}

function buildPrefixedOrderId(prefix, seq = 0, now = Date.now()) {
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

export function isManagedDcaOrder(order) {
    return hasOrderPrefix(order, DCA_PREFIX);
}

export function dcaClientOrderId(seq = 0, now = Date.now()) {
    return buildPrefixedOrderId(DCA_PREFIX, seq, now);
}

export function isFullSlMode(slPct) {
    const num = Number(slPct);
    return Number.isFinite(num) && num >= 100;
}

function trimDecimalText(value, decimals = 12) {
    const raw = D.format(value, decimals);
    if (!raw.includes('.')) return raw;
    return raw.replace(/0+$/, '').replace(/\.$/, '');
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
        triggerPrice: trimDecimalText(triggerScaled),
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
        return { ok: true, peakPrice: trimDecimalText(ref), updated: true };
    }
    if (direction === 'LONG' && ref < peak) {
        return { ok: true, peakPrice: trimDecimalText(ref), updated: true };
    }
    return { ok: true, peakPrice: trimDecimalText(peak), updated: false };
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

function readPositionIdentity(position) {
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
            sizeAbs: trimDecimalText(posAmt < 0n ? -posAmt : posAmt),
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
    return { ok: true, direction, sizeAbs: trimDecimalText(sizeAbs) };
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
 * 손절 비율(slPct%)과 동일한 비율로 물 먼저 타기 주문 수량을 계산·정렬한다.
 */
export function computeDcaSliceQuantity({ sizeAbs, slPct, rules }) {
    if (isFullSlMode(slPct)) {
        return { ok: false, reason: '100% 전량 손절 설정에서는 물 먼저 타기를 사용하지 않습니다' };
    }
    let size;
    let pct;
    try {
        size = toScaled(sizeAbs);
        pct = toScaled(slPct);
    } catch {
        return { ok: false, reason: '수량 또는 비율을 읽을 수 없습니다' };
    }
    if (size <= 0n || pct <= 0n) {
        return { ok: false, reason: '물타기 수량 또는 비율이 0 이하입니다' };
    }
    const rawQty = D.mul(size, D.div(pct, D.fromNumber(100)));
    return alignEntryQuantity({ quantity: trimDecimalText(rawQty, 12), rules });
}

/**
 * 물 먼저 타기(Trailing DCA) 상태 머신 판정.
 * 손실 한도(dcaLoss) 도달 시 Peak 추적을 시작하고, 회귀폭만큼 꺾이면 Maker Chase 물타기를 발동한다.
 */
export function evaluateDcaState({
    state = {},
    position,
    refPrice,
    unrealizedPnl,
    dcaLoss = '50',
    dcaOffset = '100',
    dcaUnit = 'USD',
    slPct = '20',
    slLoss = '200',
    slEnabled = false,
    dcaMaxCount = 1,
}) {
    if (isFullSlMode(slPct)) {
        return { action: 'DISARM', reason: '100% 전량 손절 설정으로 비활성' };
    }
    const identity = readPositionIdentity(position);
    if (!identity.ok) {
        return { action: 'DISARM', reason: identity.reason };
    }

    let pnl;
    let dcaLossScaled;
    try {
        pnl = toScaled(unrealizedPnl);
        dcaLossScaled = toScaled(dcaLoss);
    } catch {
        return { action: 'WAIT', reason: '손익 또는 물타기 손실 기준을 읽을 수 없습니다' };
    }
    if (dcaLossScaled < 0n) {
        return { action: 'WAIT', reason: '물타기 시작 손실은 0 이상이어야 합니다' };
    }

    if (slEnabled) {
        try {
            const slLossScaled = toScaled(slLoss);
            if (slLossScaled > 0n && pnl <= -slLossScaled) {
                return { action: 'DISARM_FOR_SL', reason: '손절 손실 한도 도달(손절 우선)' };
            }
        } catch { /* ignore invalid slLoss */ }
    }

    const maxCount = Math.max(1, Math.min(10, Math.floor(Number(dcaMaxCount) || 1)));
    const count = Number(state.count || 0);
    if (count >= maxCount) {
        return { action: 'MAX_REACHED', reason: `물 먼저 타기 최대 횟수(${maxCount}회) 완료` };
    }

    const improvingEntry = isPriceImprovingEntry({
        direction: identity.direction,
        refPrice,
        entryPrice: position.entryPrice,
    });
    const betterThanLastDca = !state.lastDcaPrice || isPriceImprovingEntry({
        direction: identity.direction,
        refPrice,
        entryPrice: state.lastDcaPrice,
    });

    if (!state.armed) {
        if (!improvingEntry || pnl > -dcaLossScaled) {
            return {
                action: 'IDLE',
                armed: false,
                peakPrice: null,
                triggerPrice: null,
                reason: improvingEntry ? `손실 ${dcaLoss}$ 도달 대기` : '수익/본전 구간',
            };
        }
        const armedPeak = String(refPrice);
        const trig = computeReentryTriggerPrice({
            direction: identity.direction,
            peakPrice: armedPeak,
            offset: dcaOffset,
            unit: dcaUnit,
        });
        if (!trig.ok) {
            return { action: 'ARMED', armed: true, peakPrice: armedPeak, triggerPrice: null, reason: trig.reason };
        }
        let ref;
        try {
            ref = toScaled(refPrice);
        } catch {
            return { action: 'ARMED', armed: true, peakPrice: armedPeak, triggerPrice: trig.triggerPrice };
        }
        const hitNow = identity.direction === 'SHORT' ? ref <= trig.triggerScaled : ref >= trig.triggerScaled;
        if (hitNow && improvingEntry && betterThanLastDca) {
            return { action: 'TRIGGER', armed: true, peakPrice: armedPeak, triggerPrice: trig.triggerPrice };
        }
        return {
            action: hitNow && !betterThanLastDca ? 'BLOCKED_LAST_DCA' : 'ARMED',
            armed: true,
            peakPrice: armedPeak,
            triggerPrice: trig.triggerPrice,
            reason: hitNow && !betterThanLastDca ? `직전 물타기가(${state.lastDcaPrice})보다 불리해 보류` : null,
        };
    }

    const peakRes = updateSlotPeak({
        direction: identity.direction,
        peakPrice: state.peakPrice || refPrice,
        refPrice,
    });
    const nextPeak = peakRes.peakPrice;
    const trig = computeReentryTriggerPrice({
        direction: identity.direction,
        peakPrice: nextPeak,
        offset: dcaOffset,
        unit: dcaUnit,
    });
    if (!trig.ok) {
        return { action: 'ARMED', armed: true, peakPrice: nextPeak, peakUpdated: peakRes.updated, triggerPrice: null, reason: trig.reason };
    }
    if (!improvingEntry) {
        return {
            action: 'BLOCKED_ENTRY_PRICE',
            armed: true,
            peakPrice: nextPeak,
            peakUpdated: peakRes.updated,
            triggerPrice: trig.triggerPrice,
            reason: '현재가가 평균단가 대비 불리(수익구간 복귀)하여 물타기 보류',
        };
    }

    let ref;
    try {
        ref = toScaled(refPrice);
    } catch {
        return { action: 'ARMED', armed: true, peakPrice: nextPeak, peakUpdated: peakRes.updated, triggerPrice: trig.triggerPrice };
    }
    const hit = identity.direction === 'SHORT'
        ? ref <= trig.triggerScaled
        : ref >= trig.triggerScaled;
    if (!hit) {
        return {
            action: 'ARMED',
            armed: true,
            peakPrice: nextPeak,
            peakUpdated: peakRes.updated,
            triggerPrice: trig.triggerPrice,
        };
    }
    if (!betterThanLastDca) {
        return {
            action: 'BLOCKED_LAST_DCA',
            armed: true,
            peakPrice: nextPeak,
            peakUpdated: peakRes.updated,
            triggerPrice: trig.triggerPrice,
            reason: `직전 물타기가(${state.lastDcaPrice})보다 불리해 보류`,
        };
    }
    return {
        action: 'TRIGGER',
        armed: true,
        peakPrice: nextPeak,
        peakUpdated: peakRes.updated,
        triggerPrice: trig.triggerPrice,
    };
}

/**
 * 물 먼저 타기 Maker Chase 진행 중 시세 역전 또는 손절 한도 도달 시 추적을 중단해야 하는지 판정한다.
 */
export function shouldAbortDcaChaseForPrice({
    direction,
    peakPrice,
    refPrice,
    entryPrice,
    lastDcaPrice = null,
    unrealizedPnl = null,
    slLoss = null,
    slEnabled = false,
}) {
    if (slEnabled && unrealizedPnl !== null && slLoss !== null) {
        try {
            const pnl = toScaled(unrealizedPnl);
            const sl = toScaled(slLoss);
            if (sl > 0n && pnl <= -sl) return { abort: true, reason: 'SL_PRIORITY' };
        } catch { /* ignore */ }
    }
    let ref;
    let peak;
    try {
        ref = toScaled(refPrice);
        peak = toScaled(peakPrice);
    } catch {
        return { abort: false };
    }
    if (ref <= 0n || peak <= 0n) return { abort: false };
    if (direction === 'SHORT' && ref > peak) return { abort: true, reason: 'NEW_PEAK' };
    if (direction === 'LONG' && ref < peak) return { abort: true, reason: 'NEW_PEAK' };
    if (entryPrice && !isPriceImprovingEntry({ direction, refPrice, entryPrice })) {
        return { abort: true, reason: 'NO_LONGER_IMPROVING_ENTRY' };
    }
    if (lastDcaPrice && !isPriceImprovingEntry({ direction, refPrice, entryPrice: lastDcaPrice })) {
        return { abort: true, reason: 'WORSE_THAN_LAST_DCA' };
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
