// 백그라운드 공통 Post-Only(GTX) 발주 재시도·Maker Chase(@bookTicker 수정)·안전 취소 실행기.

import * as api from './binance.js';
import * as exec from './execution.js';
import { MutexBusyError } from '../core/mutex.js';
import { buildStopLossOrderParams, makerClosePrice } from '../core/stop-loss.js';
import { shouldModify } from '../core/watch.js';
import {
    CHASE_RETRY_DELAY_MS,
    CHASE_RETRY_OFFSETS,
    DEFAULT_CHASE_SETTINGS,
    chaseParamsOf,
    classifyModifyResponse,
    isOrderAlreadyGoneError,
    isPostOnlyRejectError,
} from '../core/chase.js';

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 틱 오프셋 배열을 순회하며 Post-Only(GTX) 주문을 발주한다.
 * -5022(즉시 체결 거부) 발생 시 다음 오프셋으로 재시도한다.
 */
export async function placeGtxWithOffsets({
    symbol,
    offsets = CHASE_RETRY_OFFSETS,
    delayMs = CHASE_RETRY_DELAY_MS,
    buildAtOffset,
}) {
    let lastError = null;
    for (let i = 0; i < offsets.length; i += 1) {
        const book = await api.bookTicker(symbol);
        if (!book?.bidPrice || !book?.askPrice) {
            return { ok: false, reason: '최우선 호가를 읽을 수 없습니다' };
        }
        const built = await buildAtOffset(book, offsets[i], i);
        if (!built?.ok) {
            return { ok: false, reason: built?.reason || '주문 파라미터 생성에 실패했습니다' };
        }

        try {
            const order = await api.placeOrder(built.params, { test: false });
            return {
                ok: true,
                order,
                price: String(built.price ?? built.params.price),
                orderSide: built.orderSide ?? built.params.side,
                params: built.params,
                clientOrderId: built.clientOrderId ?? built.params.newClientOrderId ?? null,
            };
        } catch (error) {
            lastError = error;
            if (isPostOnlyRejectError(error) && i < offsets.length - 1) {
                await sleep(delayMs);
                continue;
            }
            throw error;
        }
    }
    throw lastError || new Error('GTX 주문 발주에 실패했습니다');
}

/** 포지션 청산용 GTX 주문을 최우선 Maker 호가로 발주한다. */
export async function placeGtxCloseWithRetry({
    position,
    quantity,
    rules,
    clientOrderId,
    offsets = CHASE_RETRY_OFFSETS,
}) {
    return placeGtxWithOffsets({
        symbol: position.symbol,
        offsets,
        buildAtOffset: (book, tickOffset) => {
            const priced = makerClosePrice({
                direction: position.direction,
                bidPrice: book.bidPrice,
                askPrice: book.askPrice,
                rules,
                tickOffset,
            });
            if (!priced.ok) return priced;
            const built = buildStopLossOrderParams({
                position,
                quantity,
                price: priced.price,
                rules,
                clientOrderId,
            });
            if (!built.ok) return built;
            return {
                ok: true,
                price: priced.price,
                orderSide: built.orderSide,
                params: built.params,
                clientOrderId,
            };
        },
    });
}

/** 활성 Maker Chase 주문 1건을 최신 호가로 수정(QUEUE 우선 + 명시 호가 폴백)한다. */
export async function executeChaseModify({
    lockName,
    getCurrent,
    modifyIdGen,
    bestSameSide,
    settings = DEFAULT_CHASE_SETTINGS,
    onChased,
    onGone,
}) {
    const active = getCurrent();
    if (!active || !['NEW', 'PARTIALLY_FILLED'].includes(active.status || 'NEW')) return;

    const now = Date.now();
    const watchShape = {
        state: 'CHASING',
        orderId: active.orderId,
        side: active.side,
        known: { price: active.price },
        modifyTimes: active.modifyTimes || [],
        expectedAmendments: active.expectedAmendments || [],
    };
    if (!shouldModify(watchShape, bestSameSide, now, settings)) return;

    const modifyId = modifyIdGen.next(now);
    const preCheck = chaseParamsOf({
        type: 'LIMIT',
        status: active.status || 'NEW',
        symbol: active.symbol,
        orderId: active.orderId,
        side: active.side,
        origQty: active.origQty,
        executedQty: active.executedQty ?? '0',
    }, modifyId);
    if (!preCheck.ok) return;

    try {
        await exec.operationLock.run(lockName, async () => {
            const current = getCurrent();
            if (!current || String(current.orderId) !== String(active.orderId)) return;
            const liveNow = Date.now();
            const liveShape = {
                state: 'CHASING',
                orderId: current.orderId,
                side: current.side,
                known: { price: current.price },
                modifyTimes: current.modifyTimes || [],
                expectedAmendments: current.expectedAmendments || [],
            };
            if (!shouldModify(liveShape, bestSameSide, liveNow, settings)) return;

            const built = chaseParamsOf({
                type: 'LIMIT',
                status: current.status || 'NEW',
                symbol: current.symbol,
                orderId: current.orderId,
                side: current.side,
                origQty: current.origQty,
                executedQty: current.executedQty ?? '0',
            }, modifyId);
            if (!built.ok) return;

            current.expectedAmendments.push({ orderId: current.orderId, modifyId, sentAt: liveNow });
            current.modifyTimes = current.modifyTimes.filter((t) => liveNow - t < 60_000).concat(liveNow);

            try {
                const response = await api.modifyOrder(built.params);
                const classified = classifyModifyResponse(built.params, response);
                if (classified.kind === 'CHASED') {
                    current.price = String(classified.price);
                    current.status = classified.status;
                    await onChased?.({ current, price: String(classified.price), status: classified.status });
                }
            } catch (error) {
                if (isOrderAlreadyGoneError(error)) {
                    const finalOrder = await api.orderById(current.symbol, String(current.orderId)).catch(() => null);
                    await onGone?.(current, finalOrder);
                    return;
                }
                if (error?.kind === 'REJECTED') {
                    const fallbackParams = {
                        symbol: current.symbol,
                        orderId: current.orderId,
                        side: current.side,
                        quantity: current.origQty,
                        price: String(bestSameSide),
                        modifyId: modifyIdGen.next(Date.now()),
                    };
                    const response = await api.modifyOrder(fallbackParams).catch(() => null);
                    if (response && String(response.orderId) === String(current.orderId) && response.price) {
                        current.price = String(response.price);
                        current.status = response.status || current.status;
                        await onChased?.({ current, price: String(response.price), status: current.status });
                    }
                }
            } finally {
                const latest = getCurrent();
                if (latest && Array.isArray(latest.expectedAmendments)) {
                    latest.expectedAmendments = latest.expectedAmendments.filter((item) => item.modifyId !== modifyId);
                }
            }
        });
    } catch (error) {
        if (!(error instanceof MutexBusyError)) {
            const latest = getCurrent();
            if (latest && Array.isArray(latest.expectedAmendments)) {
                latest.expectedAmendments = latest.expectedAmendments.filter((item) => item.modifyId !== modifyId);
            }
        }
    }
}

/** 미체결 주문 목록을 순회 취소하며 이미 사라진 주문(-2011/-2013)은 무시한다. */
export async function cancelOrdersSafe(symbol, orders, { selfCancelingOrderIds = null, onRemovedOrderId = null } = {}) {
    for (const order of orders || []) {
        const orderId = String(order.orderId);
        selfCancelingOrderIds?.add(orderId);
        try {
            await api.cancelOrder(symbol, orderId);
        } catch (error) {
            if (!isOrderAlreadyGoneError(error)) {
                selfCancelingOrderIds?.delete(orderId);
                throw error;
            }
        }
        onRemovedOrderId?.(orderId);
    }
}
