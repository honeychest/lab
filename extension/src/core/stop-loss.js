// PnL 초과 손실 분할 손절 (chs-sl: GTX + Chase) 순수 계산·판정 모듈.
// 네트워크나 크롬 API 를 모른다.

import * as D from './decimal.js';
import { OPEN_ORDER_STATUSES, buildPrefixedOrderId, hasOrderPrefix } from './chase.js';
import { pnlAt } from './watch.js';
import {
    BREAKOUT_TP_PREFIX,
    SL_PREFIX,
    TP_PREFIX,
    buildManagedLimitOrderParams,
    orderMatchesPositionSide,
    remainingOrderQtyStrict,
    resolveMakerQuotePrice,
} from './order-strategy.js';

export function isManagedStopLossOrder(order) {
    return hasOrderPrefix(order, SL_PREFIX);
}

export function slClientOrderId(seq = 0, now = Date.now()) {
    return buildPrefixedOrderId(SL_PREFIX, seq, now);
}

export function updateBaselineQty({ currentSize, previousSize = null, previousBaseline = null }) {
    let cur;
    try {
        cur = D.fromString(currentSize);
    } catch {
        return { baselineQty: previousBaseline, size: previousSize };
    }
    if (cur <= 0n) {
        return { baselineQty: null, size: '0' };
    }
    if (!previousBaseline) {
        return { baselineQty: String(currentSize), size: String(currentSize) };
    }
    try {
        const prev = D.fromString(previousSize ?? '0');
        if (cur > prev) {
            return { baselineQty: String(currentSize), size: String(currentSize) };
        }
    } catch {
        return { baselineQty: String(currentSize), size: String(currentSize) };
    }
    return { baselineQty: String(previousBaseline), size: String(currentSize) };
}

export function computeSliceQuantity({ currentSize, baselineQty = null, pct, rules }) {
    if (!rules?.stepSize || !rules?.minQty) {
        return { ok: false, reason: '심볼 수량 규칙이 없습니다' };
    }
    const pctNum = Number(pct);
    if (!Number.isFinite(pctNum) || pctNum <= 0 || pctNum > 100) {
        return { ok: false, reason: '손절 비율(%)은 0 초과 100 이하이어야 합니다' };
    }

    let cur;
    let base;
    try {
        cur = D.fromString(currentSize);
        base = D.fromString(baselineQty || currentSize);
    } catch {
        return { ok: false, reason: '포지션 수량을 읽을 수 없습니다' };
    }
    if (cur <= 0n) return { ok: false, reason: '보유 수량이 0입니다' };

    const stepSize = D.fromString(rules.stepSize);
    const minQty = D.fromString(rules.minQty);
    const qtyDecimals = D.decimalsOf(rules.stepSize);

    const curAligned = D.floorToStep(cur, stepSize);
    if (curAligned <= 0n) return { ok: false, reason: '청산 가능한 수량이 없습니다' };

    const baseAligned = D.floorToStep(base, stepSize);
    const pctBasisPoints = BigInt(Math.round(pctNum * 100));
    const rawSlice = (baseAligned * pctBasisPoints) / 10000n;
    let slice = D.floorToStep(rawSlice, stepSize);

    const clampedToMin = slice < minQty;
    if (clampedToMin) slice = minQty;
    if (slice >= curAligned) slice = curAligned;
    // 남은 잔여 수량이 최소주문수량 미만으로 찌꺼기가 되면 함께 전량 정리한다.
    const remainder = curAligned - slice;
    if (remainder > 0n && remainder < minQty) {
        slice = curAligned;
    }

    const isFinalSlice = slice === curAligned;
    return {
        ok: true,
        quantity: D.format(slice, qtyDecimals),
        isFinalSlice,
        clampedToMin: clampedToMin && !isFinalSlice,
    };
}

export function makerClosePrice({ direction, bidPrice, askPrice, rules, tickOffset = 0 }) {
    return resolveMakerQuotePrice({
        intent: 'CLOSE',
        direction,
        bidPrice,
        askPrice,
        rules,
        tickOffset,
    });
}

export function buildStopLossOrderParams({ position, quantity, price, rules, clientOrderId = null }) {
    return buildManagedLimitOrderParams({
        intent: 'CLOSE',
        symbol: position?.symbol,
        positionSide: position?.positionSide,
        direction: position?.direction,
        quantity,
        price,
        rules,
        timeInForce: 'GTX',
        allowGtcFallback: false,
        requireMinNotional: false,
        reduceOnlyOnOneWay: true,
        clientOrderId: clientOrderId || slClientOrderId(),
        clientOrderPrefix: SL_PREFIX,
    });
}

export function shouldTriggerStopLoss({ position, refPrice, lossThreshold }) {
    if (!position || !refPrice) return { triggered: false, pnl: null };
    let threshold;
    let pnl;
    try {
        threshold = D.fromString(String(lossThreshold ?? '').trim());
        pnl = pnlAt(position, String(refPrice));
    } catch {
        return { triggered: false, pnl: null };
    }
    if (threshold <= 0n) return { triggered: false, pnl: D.format(pnl, 2) };
    return {
        triggered: pnl <= -threshold,
        pnl: D.format(pnl, 2),
    };
}

export function findOpenStopLossOrders({ openOrders, symbol, positionSide }) {
    const list = Array.isArray(openOrders) ? openOrders : [];
    return list.filter((order) => (
        order?.symbol === symbol
        && OPEN_ORDER_STATUSES.has(order?.status)
        && isManagedStopLossOrder(order)
        && orderMatchesPositionSide(order, positionSide)
    ));
}

export function findTpOrdersToCancelForSl({
    openOrders,
    symbol,
    positionSide,
    direction = null,
    currentSize,
    slQty,
}) {
    const list = Array.isArray(openOrders) ? openOrders : [];
    const expectedCloseSide = direction === 'LONG' ? 'SELL' : (direction === 'SHORT' ? 'BUY' : null);
    const closeOrders = list.filter((order) => {
        if (order?.symbol !== symbol || !OPEN_ORDER_STATUSES.has(order?.status)) return false;
        if (isManagedStopLossOrder(order)) return false;
        if (!orderMatchesPositionSide(order, positionSide)) return false;
        if (hasOrderPrefix(order, TP_PREFIX) || hasOrderPrefix(order, BREAKOUT_TP_PREFIX)) return true;
        if (!expectedCloseSide || order?.side !== expectedCloseSide) return false;
        return Boolean(order?.reduceOnly) || positionSide === 'LONG' || positionSide === 'SHORT';
    });
    if (!closeOrders.length) return [];
    try {
        const cur = D.fromString(currentSize);
        const sl = D.fromString(slQty);
        let closeSum = 0n;
        for (const order of closeOrders) {
            closeSum += remainingOrderQtyStrict(order);
        }
        return closeSum + sl > cur ? closeOrders : [];
    } catch {
        return closeOrders;
    }
}
