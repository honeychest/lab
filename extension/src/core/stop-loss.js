// PnL 초과 손실 분할 손절 (chs-sl: GTX + Chase) 순수 계산·판정 모듈.
// 네트워크나 크롬 API 를 모른다.

import * as D from './decimal.js';
import { checkLevel, checkSymbolTradable } from './filters.js';
import { pnlAt } from './watch.js';

const OPEN_STATUSES = new Set(['NEW', 'PARTIALLY_FILLED']);
const SL_PREFIX = 'chs-sl-';
const TP_PREFIX = 'chs-tp-';

export function isManagedStopLossOrder(order) {
    const cid = order?.clientOrderId ?? order?.c;
    return typeof cid === 'string' && cid.startsWith(SL_PREFIX);
}

export function slClientOrderId(seq = 0, now = Date.now()) {
    const timePart = Number(now).toString(36);
    const seqPart = Math.max(0, Number(seq) || 0).toString(36);
    return `${SL_PREFIX}${timePart}-${seqPart}`.slice(0, 36);
}

function trimDecimalText(value, decimals) {
    const raw = D.format(value, decimals);
    if (!raw.includes('.')) return raw;
    return raw.replace(/0+$/, '').replace(/\.$/, '');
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

    if (slice < minQty) slice = minQty;
    if (slice >= curAligned) slice = curAligned;
    // 남은 잔여 수량이 최소주문수량 미만으로 찌꺼기가 되면 함께 전량 정리한다.
    const remainder = curAligned - slice;
    if (remainder > 0n && remainder < minQty) {
        slice = curAligned;
    }

    return {
        ok: true,
        quantity: D.format(slice, qtyDecimals),
        isFinalSlice: slice === curAligned,
    };
}

export function makerClosePrice({ direction, bidPrice, askPrice, rules, tickOffset = 0 }) {
    if (!rules?.tickSize) return { ok: false, reason: '심볼 호가단위가 없습니다' };
    if (!['LONG', 'SHORT'].includes(direction)) return { ok: false, reason: '방향이 올바르지 않습니다' };

    const tickSize = D.fromString(rules.tickSize);
    const priceDecimals = D.decimalsOf(rules.tickSize);
    const offsetTicks = BigInt(Math.max(0, Math.trunc(Number(tickOffset) || 0)));

    try {
        if (direction === 'LONG') {
            const ask = D.fromString(askPrice);
            if (ask <= 0n) return { ok: false, reason: '매도호가를 읽을 수 없습니다' };
            const price = D.ceilToStep(ask + offsetTicks * tickSize, tickSize);
            return { ok: true, price: D.format(price, priceDecimals) };
        }
        const bid = D.fromString(bidPrice);
        if (bid <= 0n) return { ok: false, reason: '매수호가를 읽을 수 없습니다' };
        const raw = bid - offsetTicks * tickSize;
        if (raw <= 0n) return { ok: false, reason: '계산된 가격이 0 이하입니다' };
        const price = D.floorToStep(raw, tickSize);
        if (price <= 0n) return { ok: false, reason: '계산된 가격이 0 이하입니다' };
        return { ok: true, price: D.format(price, priceDecimals) };
    } catch {
        return { ok: false, reason: '최우선 호가를 읽을 수 없습니다' };
    }
}

export function buildStopLossOrderParams({ position, quantity, price, rules, clientOrderId = null }) {
    if (!position?.symbol || !['LONG', 'SHORT'].includes(position?.direction)) {
        return { ok: false, reason: '포지션 정보가 올바르지 않습니다' };
    }
    if (!['BOTH', 'LONG', 'SHORT'].includes(position.positionSide)) {
        return { ok: false, reason: `지원하지 않는 positionSide 입니다: ${position.positionSide}` };
    }
    const tradableReasons = checkSymbolTradable(rules);
    if (tradableReasons.length) return { ok: false, reason: tradableReasons.join(' / ') };
    if (rules.timeInForce?.length && !rules.timeInForce.includes('GTX')) {
        return { ok: false, reason: '이 심볼은 Post-Only(GTX) 주문을 지원하지 않습니다' };
    }

    let notionalStr;
    try {
        notionalStr = trimDecimalText(D.mul(D.fromString(price), D.fromString(quantity)), D.SCALE);
    } catch {
        return { ok: false, reason: '주문 가격·수량을 읽을 수 없습니다' };
    }

    const levelReason = checkLevel(
        { price, quantity, actualNotional: notionalStr },
        { ...rules, minNotional: undefined },
    );
    if (levelReason) return { ok: false, reason: levelReason };

    const orderSide = position.direction === 'LONG' ? 'SELL' : 'BUY';
    const params = {
        symbol: position.symbol,
        side: orderSide,
        type: 'LIMIT',
        timeInForce: 'GTX',
        quantity,
        price,
        newClientOrderId: clientOrderId || slClientOrderId(),
    };
    if (position.positionSide !== 'BOTH') {
        params.positionSide = position.positionSide;
    } else {
        params.reduceOnly = 'true';
    }

    return { ok: true, orderSide, params };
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

function sameSideMatch(order, positionSide) {
    if (positionSide !== 'BOTH') return order?.positionSide === positionSide;
    return order?.positionSide === 'BOTH' || order?.positionSide === undefined;
}

export function findOpenStopLossOrders({ openOrders, symbol, positionSide }) {
    const list = Array.isArray(openOrders) ? openOrders : [];
    return list.filter((order) => (
        order?.symbol === symbol
        && OPEN_STATUSES.has(order?.status)
        && isManagedStopLossOrder(order)
        && sameSideMatch(order, positionSide)
    ));
}

export function findTpOrdersToCancelForSl({ openOrders, symbol, positionSide, currentSize, slQty }) {
    const list = Array.isArray(openOrders) ? openOrders : [];
    const tpOrders = list.filter((order) => (
        order?.symbol === symbol
        && OPEN_STATUSES.has(order?.status)
        && typeof order?.clientOrderId === 'string'
        && order.clientOrderId.startsWith(TP_PREFIX)
        && sameSideMatch(order, positionSide)
    ));
    if (!tpOrders.length) return [];
    try {
        const cur = D.fromString(currentSize);
        const sl = D.fromString(slQty);
        let tpSum = 0n;
        for (const order of tpOrders) {
            const left = D.fromString(order.origQty) - D.fromString(order.executedQty ?? '0');
            if (left > 0n) tpSum += left;
        }
        return tpSum + sl > cur ? tpOrders : [];
    } catch {
        return tpOrders;
    }
}
