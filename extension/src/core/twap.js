import { alignEntryQuantity, buildCandleEntryParams, makerEntryPrice } from './candle-order.js';
import { buildPrefixedOrderId, hasOrderPrefix } from './reentry.js';
import { buildStopLossOrderParams, makerClosePrice } from './stop-loss.js';

export const TWAP_PREFIX = 'chs-twap-';
export const MAX_TWAP_SPLITS = 200;

export function twapClientOrderId(seq, now = Date.now()) {
    return buildPrefixedOrderId(TWAP_PREFIX, seq, now);
}

export function isManagedTwapOrder(order) {
    return hasOrderPrefix(order, TWAP_PREFIX);
}

export function normalizeTwapConfig(raw = {}) {
    const symbol = String(raw.symbol || '').trim().toUpperCase();
    const direction = String(raw.direction || '').toUpperCase() === 'SHORT' ? 'SHORT' : 'LONG';
    const mode = String(raw.mode || '').toUpperCase() === 'CLOSE' ? 'CLOSE' : 'OPEN';
    const totalQty = Math.max(0, Number(raw.totalQty) || 0);
    const splitCount = Math.min(MAX_TWAP_SPLITS, Math.max(1, Math.round(Number(raw.splitCount) || 1)));
    const totalMinutes = splitCount <= 1 ? 0 : Math.max(0, Number(raw.totalMinutes) || 0);
    const rawLimit = Number(raw.limitPrice);
    const limitPrice = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : null;
    return {
        symbol,
        direction,
        mode,
        totalQty,
        splitCount,
        totalMinutes,
        limitPrice,
    };
}

/**
 * Interval between slice N completion and slice N+1 start.
 * Slice 1 fires immediately, so totalMinutes spans (splitCount - 1) intervals.
 */
export function computeTwapIntervalMs({ totalMinutes, splitCount }) {
    const splits = Math.max(1, Math.round(Number(splitCount) || 1));
    if (splits <= 1) return 0;
    const mins = Math.max(0, Number(totalMinutes) || 0);
    return Math.round((mins * 60_000) / (splits - 1));
}

export function computeTwapSliceQty({
    totalQty,
    executedQty = 0,
    executedCount = 0,
    splitCount = 1,
    rules = null,
    maxAvailableQty = null,
}) {
    const splits = Math.max(1, Math.round(Number(splitCount) || 1));
    const done = Math.max(0, Math.round(Number(executedCount) || 0));
    const remainingSplits = splits - done;
    if (remainingSplits <= 0) {
        return { ok: false, reason: '모든 분할 회차가 완료되었습니다' };
    }

    let remainingTotal = Math.max(0, Number((Number(totalQty || 0) - Number(executedQty || 0)).toFixed(12)));
    if (maxAvailableQty !== null && maxAvailableQty !== undefined && Number.isFinite(Number(maxAvailableQty))) {
        remainingTotal = Math.min(remainingTotal, Math.max(0, Number(maxAvailableQty)));
    }
    if (remainingTotal <= 0) {
        return { ok: false, reason: '남은 목표 수량이 없습니다' };
    }

    const rawSlice = remainingSplits === 1
        ? remainingTotal
        : remainingTotal / remainingSplits;

    if (!rules) {
        const rounded = Math.max(0, Number(rawSlice.toFixed(8)));
        return rounded > 0
            ? { ok: true, quantity: String(rounded) }
            : { ok: false, reason: '회당 수량이 0보다 작거나 같습니다' };
    }

    const aligned = alignEntryQuantity({ quantity: rawSlice, rules });
    if (!aligned.ok) return aligned;
    if (Number(aligned.quantity) > remainingTotal) {
        return alignEntryQuantity({ quantity: remainingTotal, rules });
    }
    return aligned;
}

export function isTwapBuyOrder({ direction, mode }) {
    const dir = String(direction || '').toUpperCase() === 'SHORT' ? 'SHORT' : 'LONG';
    const isClose = String(mode || '').toUpperCase() === 'CLOSE';
    return isClose ? dir === 'SHORT' : dir === 'LONG';
}

export function checkTwapPriceGuard({ direction, mode, bidPrice, askPrice, limitPrice }) {
    const isBuy = isTwapBuyOrder({ direction, mode });
    const refPrice = isBuy ? Number(bidPrice) : Number(askPrice);
    const limit = Number(limitPrice);
    if (!Number.isFinite(limit) || limit <= 0) {
        return { allowed: true, isBuy, refPrice: Number.isFinite(refPrice) && refPrice > 0 ? refPrice : null, reason: '' };
    }
    if (!Number.isFinite(refPrice) || refPrice <= 0) {
        return { allowed: false, isBuy, refPrice: null, reason: '호가 정보 대기 중' };
    }
    if (isBuy && refPrice > limit) {
        return { allowed: false, isBuy, refPrice, reason: `상한가 초과 (${refPrice} > ${limit})` };
    }
    if (!isBuy && refPrice < limit) {
        return { allowed: false, isBuy, refPrice, reason: `하한가 미달 (${refPrice} < ${limit})` };
    }
    return { allowed: true, isBuy, refPrice, reason: '' };
}

export function twapOrderPrice({ direction, mode, bidPrice, askPrice, rules, tickOffset = 0 }) {
    if (String(mode || '').toUpperCase() === 'CLOSE') {
        return makerClosePrice({ direction, bidPrice, askPrice, rules, tickOffset });
    }
    return makerEntryPrice({ direction, bidPrice, askPrice, rules, tickOffset });
}

export function buildTwapOrderParams({
    symbol,
    positionSide,
    direction,
    mode,
    quantity,
    price,
    rules,
    clientOrderId,
    position,
}) {
    if (String(mode || '').toUpperCase() === 'CLOSE') {
        const size = position?.sizeAbs ?? String(Math.abs(Number(position?.positionAmt ?? quantity)));
        const dir = position?.direction
            || (Number(position?.positionAmt) > 0 ? 'LONG' : (Number(position?.positionAmt) < 0 ? 'SHORT' : direction));
        const effectivePos = {
            symbol,
            positionSide: position?.positionSide || positionSide,
            direction: dir,
            sizeAbs: String(size),
        };
        return buildStopLossOrderParams({
            position: effectivePos,
            quantity,
            price,
            rules,
            clientOrderId,
        });
    }
    return buildCandleEntryParams({
        symbol,
        positionSide,
        direction,
        quantity,
        price,
        rules,
        clientOrderId,
    });
}
