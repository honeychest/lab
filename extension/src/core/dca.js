// 독립 자동 물타기(가격 갭 돌파 → Peak 꺾임 · Maker Chase) 순수 계산·상태 머신 모듈.
// 네트워크나 크롬 API 를 모른다.

import * as D from './decimal.js';
import { alignEntryQuantity } from './candle-order.js';
import { buildPrefixedOrderId, hasOrderPrefix } from './chase.js';
import {
    computeOffsetDelta,
    computeReentryTriggerPrice,
    isPriceImprovingEntry,
    readPositionIdentity,
    updateSlotPeak,
} from './reentry.js';

export const DCA_PREFIX = 'chs-dca-';
export const DCA_MAX_COUNT_CAP = 10;

export function isManagedDcaOrder(order) {
    return hasOrderPrefix(order, DCA_PREFIX);
}

export function dcaClientOrderId(seq = 0, now = Date.now()) {
    return buildPrefixedOrderId(DCA_PREFIX, seq, now);
}

/** 기준가(1차: 진입가, 2차~: 직전 체결가)에서 역행 갭만큼 떨어진 추적 시작 가격을 계산한다. */
export function computeDcaStartTarget({ direction, basePrice, gap, gapUnit = 'USD' }) {
    if (!['LONG', 'SHORT'].includes(direction)) {
        return { ok: false, reason: '방향이 올바르지 않습니다' };
    }
    let base;
    try {
        base = typeof basePrice === 'bigint' ? basePrice : D.fromString(String(basePrice));
    } catch {
        return { ok: false, reason: '기준 가격을 읽을 수 없습니다' };
    }
    if (base <= 0n) return { ok: false, reason: '기준 가격이 0 이하입니다' };

    const deltaRes = computeOffsetDelta({ basePrice: base, offset: gap, unit: gapUnit });
    if (!deltaRes.ok) return deltaRes;
    if (deltaRes.delta <= 0n) return { ok: false, reason: '역행 갭은 0보다 커야 합니다' };

    const startScaled = direction === 'SHORT'
        ? base + deltaRes.delta
        : base - deltaRes.delta;
    if (startScaled <= 0n) {
        return { ok: false, reason: '계산된 시작 가격이 0 이하입니다' };
    }
    return {
        ok: true,
        startScaled,
        deltaScaled: deltaRes.delta,
        startPrice: D.trimDecimalText(startScaled, 12),
    };
}

/** 독립 물타기 수량 비율(dcaQtyPct%, 예: 100=현재 수량만큼)로 주문 수량을 계산·정렬한다. */
export function computeDcaSliceQuantity({ sizeAbs, dcaQtyPct = '100', rules }) {
    let size;
    let pct;
    try {
        size = D.fromString(String(sizeAbs ?? '0').trim());
        pct = D.fromString(String(dcaQtyPct ?? '100').trim());
    } catch {
        return { ok: false, reason: '수량 또는 비율을 읽을 수 없습니다' };
    }
    if (size <= 0n || pct <= 0n) {
        return { ok: false, reason: '물타기 수량 또는 비율이 0 이하입니다' };
    }
    const rawQty = D.mul(size, D.div(pct, D.fromNumber(100)));
    return alignEntryQuantity({ quantity: D.trimDecimalText(rawQty, 12), rules });
}

/**
 * 남은 물타기 회차별 예상 발동 가격, 그 시점 예상 손실($), 최종 보유 수량, 손절 충돌 여부를 시뮬레이션한다.
 */
export function simulateDcaSchedule({
    currentSize,
    entryPrice,
    direction,
    lastDcaPrice = null,
    completedCount = 0,
    maxCount = 4,
    dcaGap = '400',
    dcaGapUnit = 'USD',
    dcaQtyPct = '100',
    stepSize = null,
    minQty = null,
    priceDecimals = null,
    slEnabled = false,
    slLoss = '400',
}) {
    const cappedMax = Math.max(1, Math.min(DCA_MAX_COUNT_CAP, Math.floor(Number(maxCount) || 4)));
    const done = Math.max(0, Math.min(cappedMax, Math.floor(Number(completedCount) || 0)));
    const remaining = Math.max(0, cappedMax - done);

    let q;
    let e;
    let anchor;
    let pct;
    try {
        q = D.fromString(String(currentSize ?? '0').trim());
        e = D.fromString(String(entryPrice ?? '0').trim());
        anchor = D.fromString(String(lastDcaPrice || entryPrice || '0').trim());
        pct = D.fromString(String(dcaQtyPct ?? '100').trim());
    } catch {
        return { doneCount: done, maxCount: cappedMax, remainingCount: remaining, finalQty: null, finalAvgPrice: null, steps: [], slCollision: null };
    }
    if (!['LONG', 'SHORT'].includes(direction) || q <= 0n || e <= 0n || anchor <= 0n || pct <= 0n) {
        return { doneCount: done, maxCount: cappedMax, remainingCount: remaining, finalQty: null, finalAvgPrice: null, steps: [], slCollision: null };
    }

    const hasRules = Boolean(stepSize && minQty);
    let step = 0n;
    let minQ = 0n;
    let qtyDec = 3;
    if (hasRules) {
        try {
            step = D.fromString(String(stepSize));
            minQ = D.fromString(String(minQty));
            qtyDec = D.decimalsOf(String(stepSize));
        } catch {
            return { doneCount: done, maxCount: cappedMax, remainingCount: remaining, finalQty: null, finalAvgPrice: null, steps: [], slCollision: null };
        }
    }

    let slLimit = 0n;
    if (slEnabled) {
        try {
            const parsedSl = D.fromString(String(slLoss ?? '0').trim());
            if (parsedSl > 0n) slLimit = parsedSl;
        } catch { /* ignore */ }
    }

    const hundred = D.fromNumber(100);
    const steps = [];
    let slCollision = null;

    for (let i = 0; i < remaining; i += 1) {
        const start = computeDcaStartTarget({
            direction,
            basePrice: anchor,
            gap: dcaGap,
            gapUnit: dcaGapUnit,
        });
        if (!start.ok) break;
        const triggerP = start.startScaled;

        const diff = direction === 'SHORT' ? triggerP - e : e - triggerP;
        const lossScaled = diff > 0n ? D.mul(diff, q) : 0n;
        const lossText = D.trimDecimalText(lossScaled, 1);
        const stepNum = done + i + 1;

        if (!slCollision && slLimit > 0n && lossScaled >= slLimit) {
            slCollision = { stepNum, lossText, slLossText: D.trimDecimalText(slLimit, 1) };
        }

        const rawAdd = D.mul(q, D.div(pct, hundred));
        const addQty = hasRules && step > 0n ? D.floorToStep(rawAdd, step) : rawAdd;
        const nextTotal = (!hasRules || (addQty >= minQ && addQty > 0n)) ? q + addQty : q;
        const nextAvg = nextTotal > q
            ? D.div(D.mul(e, q) + D.mul(triggerP, addQty), nextTotal)
            : e;

        const priceText = Number.isInteger(priceDecimals) && priceDecimals >= 0
            ? D.trimDecimalText(triggerP, priceDecimals)
            : D.trimDecimalText(triggerP, 4);

        steps.push({
            stepNum,
            price: priceText,
            lossText,
            totalAfter: hasRules ? D.format(nextTotal, qtyDec) : D.trimDecimalText(nextTotal, 6),
        });

        if (nextTotal <= q) break;
        q = nextTotal;
        e = nextAvg;
        anchor = triggerP;
    }

    const finalAvgPrice = Number.isInteger(priceDecimals) && priceDecimals >= 0
        ? D.trimDecimalText(e, priceDecimals)
        : D.trimDecimalText(e, 4);

    return {
        doneCount: done,
        maxCount: cappedMax,
        remainingCount: remaining,
        finalQty: hasRules ? D.format(q, qtyDec) : D.trimDecimalText(q, 6),
        finalAvgPrice,
        steps,
        slCollision,
    };
}

/**
 * 독립 자동 물타기 상태 머신 판정.
 * - 가격 갭(1차 진입가±갭, 2차~ 직전가±갭) 도달 시 Peak 추적을 시작하고, 회귀폭만큼 꺾이면 발동한다.
 * - 2) 손절(slEnabled)이 켜져 있고 손절 한도에 실제로 도달하면 손절이 우선 실행되도록 해제한다.
 * - 2회차 이상에서는 평단가 및 직전 물타기가(lastDcaPrice)보다 확실히 유리한 가격(> / <)일 때만 허용한다.
 */
export function evaluateDcaState({
    state = {},
    position,
    refPrice,
    unrealizedPnl,
    dcaGap = '400',
    dcaGapUnit = 'USD',
    dcaOffset = '100',
    dcaUnit = 'USD',
    dcaQtyPct = '100',
    slLoss = '400',
    slEnabled = false,
    dcaMaxCount = 4,
}) {
    const identity = readPositionIdentity(position);
    if (!identity.ok) {
        return { action: 'DISARM', reason: identity.reason };
    }

    let pnl;
    let count;
    let maxCount;
    try {
        pnl = D.fromString(String(unrealizedPnl));
        if (dcaMaxCount === undefined || dcaMaxCount === null) {
            maxCount = 4;
        } else {
            const rawMax = String(dcaMaxCount).trim();
            const parsedMax = Math.floor(Number(rawMax));
            if (!rawMax || !Number.isFinite(parsedMax) || parsedMax < 1) {
                return { action: 'WAIT', reason: '최대 횟수는 1 이상이어야 합니다' };
            }
            maxCount = Math.min(DCA_MAX_COUNT_CAP, parsedMax);
        }
        count = Math.max(0, Math.floor(Number(state.count) || 0));
    } catch {
        return { action: 'WAIT', reason: '손익 또는 횟수를 읽을 수 없습니다' };
    }

    const qtyPctNum = Number(dcaQtyPct);
    if (!Number.isFinite(qtyPctNum) || qtyPctNum <= 0) {
        return { action: 'WAIT', reason: '물타기 수량 비율은 0보다 커야 합니다' };
    }

    if (slEnabled) {
        try {
            const slLossScaled = D.fromString(String(slLoss));
            if (slLossScaled > 0n && pnl <= -slLossScaled) {
                return { action: 'DISARM_FOR_SL', reason: '손절 손실 한도 도달(손절 우선)' };
            }
        } catch { /* ignore invalid slLoss */ }
    }

    if (count >= maxCount) {
        return {
            action: 'MAX_REACHED',
            reason: `자동 물타기 최대 횟수(${maxCount}회) 완료`,
        };
    }

    const startRes = computeDcaStartTarget({
        direction: identity.direction,
        basePrice: state.lastDcaPrice || position.entryPrice,
        gap: dcaGap,
        gapUnit: dcaGapUnit,
    });
    if (!startRes.ok) {
        return { action: 'WAIT', reason: startRes.reason };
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

    let ref;
    try {
        ref = D.fromString(String(refPrice));
    } catch {
        return { action: 'WAIT', startPrice: startRes.startPrice, reason: '현재가를 읽을 수 없습니다' };
    }

    if (!state.armed) {
        const crossedGap = identity.direction === 'SHORT'
            ? ref >= startRes.startScaled
            : ref <= startRes.startScaled;
        if (!crossedGap || !improvingEntry || !betterThanLastDca) {
            return {
                action: 'IDLE',
                armed: false,
                peakPrice: null,
                triggerPrice: startRes.startPrice,
                startPrice: startRes.startPrice,
                reason: improvingEntry ? `갭선(${startRes.startPrice}) 도달 대기` : '수익/본전 구간',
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
            return {
                action: 'ARMED',
                armed: true,
                peakPrice: armedPeak,
                triggerPrice: null,
                startPrice: startRes.startPrice,
                reason: trig.reason,
            };
        }
        const hitNow = identity.direction === 'SHORT' ? ref <= trig.triggerScaled : ref >= trig.triggerScaled;
        if (hitNow) {
            return {
                action: 'TRIGGER',
                armed: true,
                peakPrice: armedPeak,
                triggerPrice: trig.triggerPrice,
                startPrice: startRes.startPrice,
            };
        }
        return {
            action: 'ARMED',
            armed: true,
            peakPrice: armedPeak,
            triggerPrice: trig.triggerPrice,
            startPrice: startRes.startPrice,
        };
    }

    const peakRes = updateSlotPeak({
        direction: identity.direction,
        peakPrice: state.peakPrice || refPrice,
        refPrice,
    });
    const nextPeak = peakRes.peakPrice;
    let peakScaled;
    try {
        peakScaled = D.fromString(String(nextPeak));
    } catch {
        peakScaled = ref;
    }
    const peakCrossedGap = identity.direction === 'SHORT'
        ? peakScaled >= startRes.startScaled
        : peakScaled <= startRes.startScaled;
    if (!peakCrossedGap) {
        return {
            action: 'IDLE',
            armed: false,
            peakPrice: null,
            triggerPrice: startRes.startPrice,
            startPrice: startRes.startPrice,
            reason: improvingEntry ? `갭선(${startRes.startPrice}) 도달 대기` : '수익/본전 구간',
        };
    }
    const trig = computeReentryTriggerPrice({
        direction: identity.direction,
        peakPrice: nextPeak,
        offset: dcaOffset,
        unit: dcaUnit,
    });
    if (!trig.ok) {
        return {
            action: 'ARMED',
            armed: true,
            peakPrice: nextPeak,
            peakUpdated: peakRes.updated,
            triggerPrice: null,
            startPrice: startRes.startPrice,
            reason: trig.reason,
        };
    }
    if (!improvingEntry) {
        return {
            action: 'BLOCKED_ENTRY_PRICE',
            armed: true,
            peakPrice: nextPeak,
            peakUpdated: peakRes.updated,
            triggerPrice: trig.triggerPrice,
            startPrice: startRes.startPrice,
            reason: '현재가가 평균단가 대비 불리(수익구간 복귀)하여 물타기 보류',
        };
    }

    const hit = identity.direction === 'SHORT' ? ref <= trig.triggerScaled : ref >= trig.triggerScaled;
    if (!hit) {
        return {
            action: 'ARMED',
            armed: true,
            peakPrice: nextPeak,
            peakUpdated: peakRes.updated,
            triggerPrice: trig.triggerPrice,
            startPrice: startRes.startPrice,
        };
    }
    if (!betterThanLastDca) {
        return {
            action: 'BLOCKED_LAST_DCA',
            armed: true,
            peakPrice: nextPeak,
            peakUpdated: peakRes.updated,
            triggerPrice: trig.triggerPrice,
            startPrice: startRes.startPrice,
            reason: `직전 물타기가(${state.lastDcaPrice})보다 불리해 보류`,
        };
    }
    return {
        action: 'TRIGGER',
        armed: true,
        peakPrice: nextPeak,
        peakUpdated: peakRes.updated,
        triggerPrice: trig.triggerPrice,
        startPrice: startRes.startPrice,
    };
}

/**
 * 자동 물타기 Maker Chase 진행 중 시세 역전·직전가 이탈·손절 한도 도달 시 추적을 중단해야 하는지 판정한다.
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
            const pnl = D.fromString(String(unrealizedPnl));
            const sl = D.fromString(String(slLoss));
            if (sl > 0n && pnl <= -sl) return { abort: true, reason: 'SL_PRIORITY' };
        } catch { /* ignore */ }
    }
    let ref;
    let peak;
    try {
        ref = D.fromString(String(refPrice));
        peak = D.fromString(String(peakPrice));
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

/** 자동 물타기 종결 주문(체결/부분체결/취소) 결과를 다음 포지션 상태에 순수 반영한다. */
export function settleDcaFillState({
    prevState = {},
    status,
    price = null,
    avgPrice = null,
    lastPrice = null,
    executedQty = '0',
}) {
    const prevCount = Number(prevState?.count || 0);
    const execNum = Number(executedQty || 0);
    const filled = status === 'FILLED'
        || ((status === 'CANCELED' || status === 'EXPIRED' || status === 'REJECTED') && execNum > 0);
    const fillPrice = Number(avgPrice) > 0
        ? String(avgPrice)
        : (Number(lastPrice) > 0 ? String(lastPrice) : (price ? String(price) : (prevState?.lastDcaPrice || null)));
    return {
        filled,
        fillPrice,
        nextState: {
            count: prevCount + (filled ? 1 : 0),
            armed: false,
            peakPrice: null,
            lastDcaPrice: filled ? (fillPrice || prevState?.lastDcaPrice || null) : (prevState?.lastDcaPrice || null),
        },
    };
}

export { buildReentryEntryParams, shouldUpdatePriceByBasis } from './reentry.js';
