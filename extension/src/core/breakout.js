// 가격 돌파 진입(GTX + Chase) 및 이탈 자동 취소 순수 판정 모듈.
// 네트워크나 크롬 API 를 모른다.

import * as D from './decimal.js';
import { buildPrefixedOrderId, hasOrderPrefix } from './chase.js';
import {
    BREAKOUT_PREFIX,
    BREAKOUT_TP_PREFIX,
    alignEntryQuantity,
    buildManagedLimitOrderParams,
    computeUnitDelta,
    directionJobKey,
    resolveMakerQuotePrice,
} from './order-strategy.js';

export const DEFAULT_CANCEL_GAP_USD = 100;

export function breakoutJobKey(symbol, direction) {
    return directionJobKey(symbol, direction) || '';
}

export function breakoutClientOrderId(seq = 0, now = Date.now()) {
    return buildPrefixedOrderId(BREAKOUT_PREFIX, seq, now);
}

export function isManagedBreakoutOrder(order) {
    return hasOrderPrefix(order, BREAKOUT_PREFIX);
}

export function breakoutTpClientOrderId(seq = 0, now = Date.now()) {
    return buildPrefixedOrderId(BREAKOUT_TP_PREFIX, seq, now);
}

export function isManagedBreakoutTpOrder(order) {
    return hasOrderPrefix(order, BREAKOUT_TP_PREFIX);
}

export function computeBreakoutTpPrice({ direction, fillPrice, tpGap, tpUnit = 'USD', rules }) {
    if (!['LONG', 'SHORT'].includes(direction)) {
        return { ok: false, reason: '방향이 올바르지 않습니다' };
    }
    if (!rules?.tickSize) {
        return { ok: false, reason: '심볼 호가단위가 없습니다' };
    }
    let base;
    let gap;
    let tickSize;
    let priceDecimals;
    try {
        base = D.fromString(String(fillPrice ?? '').trim());
        gap = D.fromString(String(tpGap ?? '').trim());
        tickSize = D.fromString(rules.tickSize);
        priceDecimals = D.decimalsOf(rules.tickSize);
    } catch {
        return { ok: false, reason: '익절 기준 가격·갭 형식이 올바르지 않습니다' };
    }
    if (base <= 0n || gap <= 0n || tickSize <= 0n) {
        return { ok: false, reason: '체결가와 익절 갭은 0보다 커야 합니다' };
    }
    const unit = String(tpUnit || '').toUpperCase() === 'PCT' ? 'PCT' : 'USD';
    const delta = computeUnitDelta({ baseScaled: base, deltaScaled: gap, unit });
    const rawTarget = direction === 'LONG' ? base + delta : base - delta;
    if (rawTarget <= 0n) {
        return { ok: false, reason: '계산된 돌파 익절 목표가가 0 이하입니다' };
    }
    const target = direction === 'LONG' ? D.ceilToStep(rawTarget, tickSize) : D.floorToStep(rawTarget, tickSize);
    if (target <= 0n) {
        return { ok: false, reason: '양자화된 돌파 익절 목표가가 0 이하입니다' };
    }
    return {
        ok: true,
        price: D.format(target, priceDecimals),
    };
}

export function buildBreakoutTpOrderParams({
    symbol,
    positionSide = 'BOTH',
    direction,
    quantity,
    fillPrice,
    tpGap,
    tpUnit = 'USD',
    rules,
    markPrice = null,
    clientOrderId = null,
}) {
    if (!rules?.stepSize || !rules?.minQty) {
        return { ok: false, reason: '심볼 수량 규칙이 없습니다' };
    }
    const priced = computeBreakoutTpPrice({ direction, fillPrice, tpGap, tpUnit, rules });
    if (!priced.ok) return priced;

    let alignedQtyStr;
    try {
        const rawQty = D.fromString(String(quantity ?? '').trim());
        const stepSize = D.fromString(rules.stepSize);
        const minQty = D.fromString(rules.minQty);
        const qtyDecimals = D.decimalsOf(rules.stepSize);
        const aligned = D.floorToStep(rawQty, stepSize);
        if (aligned <= 0n || aligned < minQty) {
            return { ok: false, reason: `청산 가능 수량(${rules.minQty}) 미만입니다` };
        }
        alignedQtyStr = D.format(aligned, qtyDecimals);
    } catch {
        return { ok: false, reason: '돌파 체결 수량을 읽을 수 없습니다' };
    }

    const built = buildManagedLimitOrderParams({
        intent: 'CLOSE',
        symbol,
        positionSide,
        direction,
        quantity: alignedQtyStr,
        price: priced.price,
        rules,
        markPrice,
        timeInForce: 'GTX',
        allowGtcFallback: true,
        requireMinNotional: false,
        reduceOnlyOnOneWay: true,
        clientOrderId: clientOrderId || breakoutTpClientOrderId(),
        clientOrderPrefix: BREAKOUT_TP_PREFIX,
    });
    if (!built.ok) return built;
    return {
        ok: true,
        price: priced.price,
        quantity: alignedQtyStr,
        orderSide: built.orderSide,
        params: built.params,
    };
}

export function breakoutEntryPrice({ direction, bidPrice, askPrice, rules, tickOffset = 0 }) {
    return resolveMakerQuotePrice({
        intent: 'ENTRY',
        direction,
        bidPrice,
        askPrice,
        rules,
        tickOffset,
    });
}

export function buildBreakoutOrderParams({ symbol, positionSide = 'BOTH', direction, quantity, price, rules, clientOrderId = null }) {
    return buildManagedLimitOrderParams({
        intent: 'ENTRY',
        symbol,
        positionSide,
        direction,
        quantity,
        price,
        rules,
        timeInForce: 'GTX',
        allowGtcFallback: false,
        requireMinNotional: true,
        reduceOnlyOnOneWay: false,
        clientOrderId: clientOrderId || breakoutClientOrderId(),
        clientOrderPrefix: BREAKOUT_PREFIX,
    });
}

/** 시작 시점 현재가와 목표가를 비교해 상향 돌파(ABOVE) / 하향 돌파(BELOW) 방향을 결정한다. */
export function resolveBreakoutTriggerSide({ targetPrice, startPrice, expectedTriggerMode = null }) {
    const target = Number(targetPrice);
    const start = Number(startPrice);
    if (!(target > 0) || !(start > 0)) {
        return { ok: false, reason: '목표 돌파가와 현재가는 0보다 커야 합니다' };
    }
    if (target === start) {
        return { ok: false, reason: '목표 돌파가가 현재가와 같아 예약 감시를 시작할 수 없습니다' };
    }
    const triggerMode = target > start ? 'ABOVE' : 'BELOW';
    if ((expectedTriggerMode === 'ABOVE' || expectedTriggerMode === 'BELOW') && triggerMode !== expectedTriggerMode) {
        return {
            ok: false,
            reason: `현재가(${start})가 이미 목표가(${target})에 도달·돌파해 예약 감시를 시작할 수 없습니다`,
        };
    }
    return {
        ok: true,
        triggerMode,
        targetPrice: target,
        startPrice: start,
    };
}

export function normalizeBreakoutConfig(raw = {}) {
    const symbol = String(raw.symbol || '').trim().toUpperCase();
    const direction = String(raw.direction || '').toUpperCase() === 'SHORT' ? 'SHORT' : 'LONG';
    const parsedTarget = Number(raw.targetPrice);
    const targetPrice = Number.isFinite(parsedTarget) && parsedTarget > 0 ? parsedTarget : 0;
    const parsedQty = Number(raw.quantity);
    const quantity = Number.isFinite(parsedQty) && parsedQty > 0 ? parsedQty : 0;
    const rawGap = typeof raw.cancelGapUsd === 'string' ? raw.cancelGapUsd.trim() : raw.cancelGapUsd;
    const parsedGap = (rawGap === '' || rawGap === null || rawGap === undefined)
        ? DEFAULT_CANCEL_GAP_USD
        : Number(rawGap);
    const cancelGapUsd = Number.isFinite(parsedGap) ? Math.max(0, parsedGap) : DEFAULT_CANCEL_GAP_USD;
    const rawTpGap = typeof raw.tpGap === 'string' ? raw.tpGap.trim() : raw.tpGap;
    const parsedTpGap = (rawTpGap === '' || rawTpGap === null || rawTpGap === undefined)
        ? 0
        : Number(rawTpGap);
    const tpGap = Number.isFinite(parsedTpGap) && parsedTpGap > 0 ? parsedTpGap : 0;
    const tpUnit = String(raw.tpUnit || '').toUpperCase() === 'PCT' ? 'PCT' : 'USD';
    const parsedStart = Number(raw.startPrice);
    const startPrice = Number.isFinite(parsedStart) && parsedStart > 0 ? parsedStart : 0;
    const triggerMode = raw.triggerMode === 'BELOW'
        ? 'BELOW'
        : (raw.triggerMode === 'ABOVE'
            ? 'ABOVE'
            : (targetPrice > 0 && startPrice > 0 && targetPrice < startPrice ? 'BELOW' : 'ABOVE'));

    return {
        symbol,
        direction,
        targetPrice,
        quantity,
        cancelGapUsd,
        tpGap,
        tpUnit,
        triggerMode,
        startPrice,
    };
}

/** 포지션 방향 기준 불리한 이탈 거리(LONG: 현재가-목표가, SHORT: 목표가-현재가)를 반환한다. 유리한 방향은 0. */
export function adverseBreakoutDistance({ direction, targetPrice, refPrice }) {
    const dir = String(direction || '').toUpperCase() === 'SHORT' ? 'SHORT' : 'LONG';
    const target = Number(targetPrice);
    const ref = Number(refPrice);
    if (!(target > 0) || !(ref > 0)) return 0;
    return Math.max(0, dir === 'SHORT' ? (target - ref) : (ref - target));
}

/**
 * 실시간 LAST 가격이 목표 돌파가를 돌파했는지 판정한다.
 * 돌파 순간 불리한 방향으로 이탈 취소폭 이상 벌어져 있으면 발주 대신 중단(abortedByGap)으로 반환한다.
 */
export function evaluateBreakoutTrigger({ config, lastPrice }) {
    const price = Number(lastPrice);
    const target = Number(config?.targetPrice);
    const direction = config?.direction === 'SHORT' ? 'SHORT' : 'LONG';
    const gapLimit = Math.max(0, Number(config?.cancelGapUsd) || 0);
    const mode = config?.triggerMode === 'BELOW' ? 'BELOW' : 'ABOVE';
    if (!(price > 0) || !(target > 0)) {
        return { triggered: false, abortedByGap: false, distance: 0, reason: '시세 또는 목표가 없음' };
    }
    const distance = adverseBreakoutDistance({ direction, targetPrice: target, refPrice: price });
    const crossed = mode === 'ABOVE' ? price >= target : price <= target;
    if (!crossed) {
        return { triggered: false, abortedByGap: false, distance, reason: '목표가 대기 중' };
    }
    if (gapLimit > 0 && distance >= gapLimit) {
        return {
            triggered: false,
            abortedByGap: true,
            distance,
            price,
            reason: `돌파 시점 가격(${price})이 목표가(${target}) 대비 불리하게 ${distance.toFixed(2)}$ 벌어져 취소 (한도 ${gapLimit}$)`,
        };
    }
    return {
        triggered: true,
        abortedByGap: false,
        distance,
        price,
        reason: `${mode === 'ABOVE' ? '상향' : '하향'} 돌파 (${price})`,
    };
}

/**
 * 발주 후 Chase 대기/수정 중 현재가 또는 호가가 목표가 대비 불리한 방향으로 이탈 취소폭 이상 벌어졌는지 판정한다.
 */
export function shouldCancelBreakoutOrder({ direction = 'LONG', targetPrice, cancelGapUsd, refPrice }) {
    const target = Number(targetPrice);
    const ref = Number(refPrice);
    const limit = Math.max(0, Number(cancelGapUsd) || 0);
    if (!(target > 0) || !(ref > 0)) {
        return { cancel: false, distance: 0, reason: null };
    }
    const distance = adverseBreakoutDistance({ direction, targetPrice: target, refPrice: ref });
    if (!(limit > 0) || distance < limit) {
        return { cancel: false, distance, reason: null };
    }
    return {
        cancel: true,
        distance,
        reason: `목표가(${target}) 대비 불리하게 ${distance.toFixed(2)}$ 이탈 (≥ ${limit}$)`,
    };
}

/**
 * 상향 저항 숏(ABOVE+SHORT) / 하향 지지 롱(BELOW+LONG) 진입 시
 * 최초 발주 호가가 목표가보다 불리하면 목표가(틱 정렬)로 고정한다.
 */
export function clampBreakoutEntryPrice({ config, candidatePrice, rules }) {
    const mode = config?.triggerMode === 'BELOW' ? 'BELOW' : 'ABOVE';
    const dir = config?.direction === 'SHORT' ? 'SHORT' : 'LONG';
    const target = Number(config?.targetPrice);
    const cand = Number(candidatePrice);
    if (!(target > 0) || !(cand > 0) || !rules?.tickSize) {
        return String(candidatePrice ?? '');
    }
    try {
        const tickSize = D.fromString(rules.tickSize);
        const dec = D.decimalsOf(rules.tickSize);
        if (mode === 'ABOVE' && dir === 'SHORT' && cand < target) {
            return D.format(D.ceilToStep(D.fromString(target), tickSize), dec);
        }
        if (mode === 'BELOW' && dir === 'LONG' && cand > target) {
            const floored = D.floorToStep(D.fromString(target), tickSize);
            if (floored > 0n) return D.format(floored, dec);
        }
    } catch {
        return String(candidatePrice ?? '');
    }
    return String(candidatePrice);
}

/**
 * 역추세 터치(ABOVE+SHORT, BELOW+LONG) 주문 추격 시 목표가보다 불리한 가격으로는
 * 주문을 이동시키지 않고 원래 목표가 자리에 유지한다.
 */
export function canChaseBreakoutPrice({ config, bestSameSide }) {
    const mode = config?.triggerMode === 'BELOW' ? 'BELOW' : 'ABOVE';
    const dir = config?.direction === 'SHORT' ? 'SHORT' : 'LONG';
    const target = Number(config?.targetPrice);
    const best = Number(bestSameSide);
    if (!(target > 0) || !(best > 0)) return false;
    if (mode === 'ABOVE' && dir === 'SHORT') return best >= target;
    if (mode === 'BELOW' && dir === 'LONG') return best <= target;
    return true;
}

export { alignEntryQuantity };
