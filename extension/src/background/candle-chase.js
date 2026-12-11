// 캔들주문 실행 및 즉시 Maker 추격(GTX + @bookTicker Chase) 백그라운드 모듈.

import * as api from './binance.js';
import * as exec from './execution.js';
import { hasCredentials } from './keys.js';
import * as watchService from './watch.js';
import { executeChaseModify, placeGtxWithOffsets } from './chase-runner.js';
import { MutexBusyError } from '../core/mutex.js';
import { toSymbolRules } from '../core/filters.js';
import {
    createModifyIdGenerator,
    createSettledOrderTracker,
    isOrderAlreadyGoneError,
    isPostOnlyRejectError,
    isTerminalOrderStatus,
} from '../core/chase.js';
import { createSerialQueue } from '../core/watch.js';
import {
    alignEntryQuantity,
    buildCandleEntryParams,
    candleEntryClientOrderId,
    candleTriggerPrice,
    makerEntryPrice,
} from '../core/candle-order.js';

const activeChases = new Map();
const settledOrders = createSettledOrderTracker(200);
const modifyIdGen = createModifyIdGenerator();
let ceSequence = 0;
const enqueue = createSerialQueue();
let onMutatedCallback = null;
let lastStatus = null;
let initialized = false;

export function setOnMutated(cb) {
    onMutatedCallback = cb;
}

function wantsPrivate() {
    return activeChases.size > 0;
}

function publicStreams() {
    return [...new Set([...activeChases.values()].map((entry) => `${String(entry.symbol || '').toLowerCase()}@bookTicker`))];
}

function registerActiveChase(order, direction) {
    const id = String(order.orderId);
    activeChases.set(id, {
        orderId: id,
        symbol: order.symbol,
        direction,
        side: order.side,
        positionSide: order.positionSide || 'BOTH',
        type: order.type || 'LIMIT',
        price: String(order.price),
        origQty: String(order.origQty),
        executedQty: String(order.executedQty ?? '0'),
        status: order.status || 'NEW',
        modifyTimes: [],
        expectedAmendments: [],
    });
}

async function settleTerminalCandleChase({ orderId, symbol, direction, status, origQty, price, avgPrice }) {
    const id = String(orderId ?? '');
    if (settledOrders.has(id)) return;
    settledOrders.mark(id);
    activeChases.delete(id);
    await watchService.syncStreams();
    const fillPrice = Number(avgPrice) > 0 ? String(avgPrice) : String(price ?? '-');
    if (status === 'FILLED') {
        api.clearAccountCache();
        lastStatus = { at: Date.now(), message: `${symbol} ${direction} Chase 체결 완료 (${origQty} @ ${fillPrice})` };
    } else {
        lastStatus = { at: Date.now(), message: `${symbol} ${direction} Chase 종료 (${status})` };
    }
    onMutatedCallback?.();
}

async function sendChaseModify(orderId, bestSameSide) {
    return executeChaseModify({
        lockName: 'candle-chase',
        getCurrent: () => activeChases.get(orderId),
        modifyIdGen,
        bestSameSide,
        onChased: ({ current, price }) => {
            lastStatus = { at: Date.now(), message: `${current.symbol} ${current.direction} Chase: → ${price}` };
            onMutatedCallback?.();
        },
        onGone: async (current, finalOrder) => {
            await enqueue(async () => {
                if (isTerminalOrderStatus(finalOrder?.status)) {
                    await settleTerminalCandleChase({
                        orderId,
                        symbol: current.symbol,
                        direction: current.direction,
                        status: finalOrder.status,
                        origQty: finalOrder.origQty ?? current.origQty,
                        price: finalOrder.price ?? current.price,
                        avgPrice: finalOrder.avgPrice,
                    });
                    return;
                }
                activeChases.delete(orderId);
                await watchService.syncStreams();
                onMutatedCallback?.();
            });
        },
    });
}

async function handleOrderEvent(order) {
    const id = String(order?.i || '');
    const entry = activeChases.get(id);
    if (!entry) return;

    if (order.p) entry.price = String(order.p);
    if (order.z !== undefined) entry.executedQty = String(order.z);
    if (order.X) entry.status = order.X;

    if (isTerminalOrderStatus(order.X)) {
        await settleTerminalCandleChase({
            orderId: id,
            symbol: entry.symbol,
            direction: entry.direction,
            status: order.X,
            origQty: entry.origQty,
            price: entry.price,
            avgPrice: order.ap,
        });
        return;
    }
    onMutatedCallback?.();
}

async function reconcileActive() {
    if (!activeChases.size || !(await hasCredentials())) return;
    let changed = false;
    for (const [id, entry] of [...activeChases.entries()]) {
        try {
            const actual = await api.orderById(entry.symbol, id);
            if (!actual) {
                activeChases.delete(id);
                changed = true;
            } else if (isTerminalOrderStatus(actual.status)) {
                await settleTerminalCandleChase({
                    orderId: id,
                    symbol: entry.symbol,
                    direction: entry.direction,
                    status: actual.status,
                    origQty: actual.origQty ?? entry.origQty,
                    price: actual.price ?? entry.price,
                    avgPrice: actual.avgPrice,
                });
            } else {
                entry.price = String(actual.price);
                entry.executedQty = String(actual.executedQty ?? '0');
                entry.status = actual.status;
            }
        } catch (error) {
            if (isOrderAlreadyGoneError(error)) {
                activeChases.delete(id);
                changed = true;
            }
        }
    }
    if (changed) {
        await watchService.syncStreams();
        onMutatedCallback?.();
    }
}

export function ensureReady() {
    if (initialized) return;
    initialized = true;
    watchService.registerStreamConsumer('candle-chase', {
        wantsPrivate,
        publicStreams,
        onBook: (symbol, book) => {
            for (const [id, entry] of activeChases.entries()) {
                if (entry.symbol === symbol) {
                    const best = entry.side === 'BUY' ? book.bid : book.ask;
                    enqueue(() => sendChaseModify(id, best));
                }
            }
        },
        onOrder: (order) => enqueue(() => handleOrderEvent(order)),
        onReconnect: (name) => {
            if (name === 'private') enqueue(() => reconcileActive());
        },
    });
}

export async function placeCandleOrder({ symbol, direction, quantity, candle, offset = '0', chase = false } = {}) {
    ensureReady();
    if (!(await hasCredentials())) return { kind: 'NEED_KEY' };
    if (typeof symbol !== 'string' || !/^[A-Z0-9]{4,20}$/.test(symbol)) {
        return { kind: 'REJECTED', message: '유효하지 않은 심볼입니다' };
    }
    if (!['LONG', 'SHORT'].includes(direction)) {
        return { kind: 'REJECTED', message: '진입 방향이 올바르지 않습니다' };
    }

    return exec.operationLock.run('candle-place', async () => {
        let attemptContext = `${symbol} ${direction}`;
        const [info, mode] = await Promise.all([
            api.symbolInfo(symbol),
            api.positionMode(),
        ]);
        const rules = toSymbolRules(info);
        const qtyCheck = alignEntryQuantity({ quantity, rules });
        if (!qtyCheck.ok) return { kind: 'REJECTED', message: qtyCheck.reason };

        const positionSide = mode === 'HEDGE' ? direction : 'BOTH';

        if (!chase) {
            const trig = candleTriggerPrice({ candle, direction, offset, rules });
            if (!trig.ok) return { kind: 'REJECTED', message: trig.reason };

            const built = buildCandleEntryParams({
                symbol,
                positionSide,
                direction,
                quantity: qtyCheck.quantity,
                price: trig.price,
                rules,
                clientOrderId: candleEntryClientOrderId(++ceSequence),
            });
            if (!built.ok) return { kind: 'REJECTED', message: built.reason };
            attemptContext = `${symbol} ${built.orderSide}(${positionSide}) qty=${qtyCheck.quantity} @ ${trig.price}`;

            try {
                const order = await api.placeOrder(built.params, { test: false });
                api.clearAccountCache();
                lastStatus = {
                    at: Date.now(),
                    message: `${symbol} ${direction} GTX 대기 주문 완료: ${built.orderSide} ${qtyCheck.quantity} @ ${trig.price}`,
                };
                onMutatedCallback?.();
                return {
                    kind: 'CANDLE_ORDER_PLACED',
                    chasing: false,
                    order,
                    price: trig.price,
                    quantity: qtyCheck.quantity,
                    side: built.orderSide,
                    message: lastStatus.message,
                };
            } catch (error) {
                if (isPostOnlyRejectError(error)) {
                    return {
                        kind: 'REJECTED',
                        code: -5022,
                        message: `현재 호가가 이미 지정가(${trig.price})를 넘어 Post-Only(GTX) 대기 주문이 거절되었습니다`,
                    };
                }
                throw error;
            }
        }

        // 즉시 Maker 추격 진입: 최우선 Maker 호가(0틱 재시도 후 1~2틱 안쪽)로 GTX 발주 후 Chase 등록
        const placed = await placeGtxWithOffsets({
            symbol,
            buildAtOffset: (book, tickOffset) => {
                const priced = makerEntryPrice({
                    direction,
                    bidPrice: book.bidPrice,
                    askPrice: book.askPrice,
                    rules,
                    tickOffset,
                });
                if (!priced.ok) return priced;
                const built = buildCandleEntryParams({
                    symbol,
                    positionSide,
                    direction,
                    quantity: qtyCheck.quantity,
                    price: priced.price,
                    rules,
                    clientOrderId: candleEntryClientOrderId(++ceSequence),
                });
                if (!built.ok) return built;
                attemptContext = `${symbol} ${built.orderSide}(${positionSide}) qty=${qtyCheck.quantity} @ ${priced.price}`;
                return {
                    ok: true,
                    price: priced.price,
                    orderSide: built.orderSide,
                    params: built.params,
                };
            },
        });
        if (!placed.ok) return { kind: 'REJECTED', message: placed.reason };

        registerActiveChase(placed.order, direction);
        await watchService.syncStreams();
        api.clearAccountCache();
        lastStatus = {
            at: Date.now(),
            message: `${symbol} ${direction} 즉시 Maker Chase 시작: ${placed.orderSide} ${qtyCheck.quantity} @ ${placed.order.price || placed.price}`,
        };
        onMutatedCallback?.();
        return {
            kind: 'CANDLE_ORDER_PLACED',
            chasing: true,
            order: placed.order,
            price: String(placed.order.price || placed.price),
            quantity: qtyCheck.quantity,
            side: placed.orderSide,
            message: lastStatus.message,
        };
    }).catch((error) => {
        if (error instanceof MutexBusyError) {
            return { kind: 'BUSY', message: `다른 작업이 진행 중입니다(${error.label})` };
        }
        const codeText = error?.code != null ? `, code=${error.code}` : '';
        const detail = `${error?.message || '캔들 주문 실행에 실패했습니다'} [${attemptContext}${codeText}]`;
        return { kind: 'REJECTED', code: error?.code, message: detail };
    });
}

export async function cancelCandleChase(orderId) {
    ensureReady();
    const id = String(orderId || '');
    const entry = activeChases.get(id);
    if (!entry) return { kind: 'REJECTED', message: '진행 중인 캔들 추격 주문을 찾을 수 없습니다' };
    if (!(await hasCredentials())) return { kind: 'NEED_KEY' };

    return exec.operationLock.run('candle-chase-cancel', async () => {
        const current = activeChases.get(id);
        if (!current) return { kind: 'REJECTED', message: '이미 종료된 주문입니다' };
        try {
            await api.cancelOrder(current.symbol, id);
        } catch (error) {
            if (!isOrderAlreadyGoneError(error)) throw error;
        }
        activeChases.delete(id);
        await watchService.syncStreams();
        api.clearAccountCache();
        lastStatus = { at: Date.now(), message: `${current.symbol} ${current.direction} Chase 주문 취소` };
        onMutatedCallback?.();
        return { kind: 'CANDLE_CHASE_CANCELLED', orderId: id, message: lastStatus.message };
    }).catch((error) => {
        if (error instanceof MutexBusyError) {
            return { kind: 'BUSY', message: `다른 작업이 진행 중입니다(${error.label})` };
        }
        return { kind: 'REJECTED', message: error?.message || '취소에 실패했습니다' };
    });
}

export function status() {
    ensureReady();
    return {
        activeChases: [...activeChases.values()].map((item) => ({
            orderId: item.orderId,
            symbol: item.symbol,
            direction: item.direction,
            side: item.side,
            price: item.price,
            origQty: item.origQty,
            executedQty: item.executedQty,
            status: item.status,
        })),
        lastStatus,
    };
}
