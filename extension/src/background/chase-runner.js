// 백그라운드 공통 Post-Only(GTX) 발주 재시도·Maker Chase(@bookTicker 수정)·안전 취소 실행기.

import * as api from './binance.js';
import * as exec from './execution.js';
import { matchTrackedOrderEvent } from './strategy-runtime.js';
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
    isTerminalOrderStatus,
    normalizeSymbol,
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

    const trackedModifyIds = new Set([modifyId]);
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
                    const fallbackNow = Date.now();
                    const fallbackModifyId = modifyIdGen.next(fallbackNow);
                    trackedModifyIds.add(fallbackModifyId);
                    current.expectedAmendments.push({ orderId: current.orderId, modifyId: fallbackModifyId, sentAt: fallbackNow });
                    const fallbackParams = {
                        symbol: current.symbol,
                        orderId: current.orderId,
                        side: current.side,
                        quantity: current.origQty,
                        price: String(bestSameSide),
                        modifyId: fallbackModifyId,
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
                    latest.expectedAmendments = latest.expectedAmendments.filter((item) => !trackedModifyIds.has(item.modifyId));
                }
            }
        });
    } catch (error) {
        if (!(error instanceof MutexBusyError)) {
            const latest = getCurrent();
            if (latest && Array.isArray(latest.expectedAmendments)) {
                latest.expectedAmendments = latest.expectedAmendments.filter((item) => !trackedModifyIds.has(item.modifyId));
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

/**
 * 직렬 큐 데드락 없이 executeChaseModify + 종결/유실 후속 처리를 수행한다.
 * onGone 콜백은 외부 큐 완료 이후 다음 순번으로 비동기 예약된다.
 */
export function runTrackedChaseModify({
    lockName,
    enqueue,
    getCurrent,
    modifyIdGen,
    bestSameSide,
    settings = DEFAULT_CHASE_SETTINGS,
    onChased,
    onTerminal,
    onMissing,
}) {
    return executeChaseModify({
        lockName,
        getCurrent,
        modifyIdGen,
        bestSameSide,
        settings,
        onChased,
        onGone: (current, finalOrder) => {
            void enqueue(async () => {
                if (isTerminalOrderStatus(finalOrder?.status)) {
                    await onTerminal?.(current, finalOrder);
                    return;
                }
                await onMissing?.(current);
            });
        },
    });
}

/** 웹소켓 ORDER_TRADE_UPDATE 필드를 활성 추적 주문 객체에 동기화하고 종결 여부를 반환한다. */
export function syncActiveOrderEvent(activeOrder, order) {
    if (!activeOrder || !order) return false;
    if (order.p) activeOrder.price = String(order.p);
    if (order.z !== undefined) activeOrder.executedQty = String(order.z);
    if (order.X) activeOrder.status = order.X;
    return isTerminalOrderStatus(order.X);
}

/** 재연결 시 REST orderById 조회로 활성 추적 주문을 종결·유실·유지 동기화한다. */
export async function reconcileTrackedOrder({ symbol, entry, onTerminal, onMissing }) {
    if (!entry?.orderId) return false;
    try {
        const actual = await api.orderById(symbol, String(entry.orderId));
        if (!actual) {
            await onMissing?.(entry);
            return true;
        }
        if (isTerminalOrderStatus(actual.status)) {
            await onTerminal?.(entry, actual);
            return true;
        }
        entry.price = String(actual.price);
        entry.executedQty = String(actual.executedQty ?? '0');
        entry.status = actual.status;
        return false;
    } catch (error) {
        if (isOrderAlreadyGoneError(error)) {
            await onMissing?.(entry);
            return true;
        }
        return false;
    }
}

/**
 * 키(포지션) 단위로 추격 주문 수정(chaseForKey)과 가격 이탈 중단(abortForKey)을
 * 공통 처리하는 전략 헬퍼를 생성한다.
 */
export function createKeyedChaseHelper({
    activeOrders,
    getActive = null,
    deleteActive = null,
    listActive = null,
    selfCancelingOrderIds,
    modifyIdGen,
    enqueue,
    chaseLockName,
    abortLockName,
    settings = DEFAULT_CHASE_SETTINGS,
    syncStreams,
    beforeChase = null,
    onChased,
    onTerminal,
    onMissing,
    onAbortSettled,
}) {
    const readActive = getActive || ((key) => activeOrders.get(key));
    const removeActive = deleteActive || ((key) => activeOrders.delete(key));
    const entriesOf = listActive || (() => activeOrders.entries());

    async function chaseForKey(key, book) {
        const active = readActive(key);
        if (!active || !['NEW', 'PARTIALLY_FILLED'].includes(active.status)) return;
        const bestSameSide = active.side === 'BUY' ? book?.bid : book?.ask;
        return runTrackedChaseModify({
            lockName: chaseLockName,
            enqueue,
            getCurrent: () => readActive(key),
            modifyIdGen,
            bestSameSide,
            settings,
            onChased: (info) => onChased?.(key, info),
            onTerminal: (current, finalOrder) => onTerminal?.(key, current, finalOrder),
            onMissing: async (current) => {
                if (readActive(key)?.orderId === String(current.orderId)) {
                    removeActive(key);
                    await onMissing?.(key, current);
                    await syncStreams?.();
                }
            },
        });
    }

    async function abortForKey(key, refPrice, reason, { useLock = true } = {}) {
        const executeAbort = async () => {
            const active = readActive(key);
            if (!active) return;
            const orderId = String(active.orderId);
            selfCancelingOrderIds.add(orderId);
            let finalOrder = null;
            let cancelError = null;
            try {
                finalOrder = await api.cancelOrder(active.symbol, orderId);
            } catch (error) {
                cancelError = error;
                selfCancelingOrderIds.delete(orderId);
                finalOrder = await api.orderById(active.symbol, orderId).catch(() => null);
            }
            const orderConfirmedGone = !cancelError
                || isTerminalOrderStatus(finalOrder?.status)
                || isOrderAlreadyGoneError(cancelError);
            if (!orderConfirmedGone) {
                return;
            }
            removeActive(key);
            await onAbortSettled?.({ key, active, orderId, finalOrder, refPrice, reason });
            await syncStreams?.();
        };
        try {
            if (useLock) {
                await exec.operationLock.run(abortLockName, executeAbort);
            } else {
                await executeAbort();
            }
        } catch {
            // 락 경합 시 다음 시세 틱에서 재검사된다.
        }
    }

    function dispatchBook(symbol, book) {
        for (const [key, active] of entriesOf()) {
            if (active.symbol !== symbol) continue;
            if (beforeChase && beforeChase(key, book, active) === false) continue;
            enqueue(() => chaseForKey(key, book));
        }
    }

    /** 추적 중인 주문에 대한 ORDER_TRADE_UPDATE 이벤트를 매칭·동기화·종결 정산까지 일괄 라우팅한다. */
    async function handleOrderEvent(order, {
        ignoreSelfCanceled = false,
        onMatch = null,
        onNonTerminal = null,
    } = {}) {
        const rawId = String(order?.i ?? order?.orderId ?? '');
        if (ignoreSelfCanceled && rawId && selfCancelingOrderIds.has(rawId) && isTerminalOrderStatus(order?.X)) {
            selfCancelingOrderIds.delete(rawId);
            return { handled: true, selfCanceled: true, matched: false, terminal: true };
        }
        const symbol = normalizeSymbol(order?.s);
        const candidates = symbol
            ? [...entriesOf()].filter(([, active]) => !active?.symbol || active.symbol === symbol)
            : [...entriesOf()];
        const matched = matchTrackedOrderEvent(order, candidates);
        if (!matched) {
            return { handled: false, selfCanceled: false, matched: false, terminal: false };
        }
        const { key, active, orderId } = matched;
        const resolvedId = orderId || active.orderId;
        await onMatch?.(key, active, order, resolvedId);
        if (syncActiveOrderEvent(active, order)) {
            await onTerminal?.(key, active, {
                orderId: resolvedId,
                status: order.X,
                executedQty: order.z ?? active.executedQty,
                avgPrice: order.ap,
                price: order.p ?? active.price,
                lastPrice: order.L,
                side: order.S ?? active.side,
                rawOrder: order,
            });
            return { handled: true, selfCanceled: false, matched: true, terminal: true, key, active, orderId: resolvedId };
        }
        await onNonTerminal?.(key, active, order, resolvedId);
        return { handled: true, selfCanceled: false, matched: true, terminal: false, key, active, orderId: resolvedId };
    }

    return {
        chaseForKey,
        abortForKey,
        dispatchBook,
        handleOrderEvent,
    };
}
