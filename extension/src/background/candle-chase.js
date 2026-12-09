// 캔들주문 실행 및 즉시 Maker 추격(GTX + @bookTicker Chase) 백그라운드 모듈.

import * as api from './binance.js';
import * as exec from './execution.js';
import { hasCredentials } from './keys.js';
import * as watchService from './watch.js';
import { MutexBusyError } from '../core/mutex.js';
import * as D from '../core/decimal.js';
import { toSymbolRules } from '../core/filters.js';
import { chaseParamsOf, classifyModifyResponse, createModifyIdGenerator } from '../core/chase.js';
import {
    alignEntryQuantity,
    buildCandleEntryParams,
    candleEntryClientOrderId,
    candleTriggerPrice,
    makerEntryPrice,
} from '../core/candle-order.js';

const DEFAULT_CHASE_SETTINGS = Object.freeze({ minIntervalMs: 1000, maxPerMinute: 20 });
const TERMINAL_ORDER_STATUSES = new Set(['FILLED', 'CANCELED', 'EXPIRED', 'REJECTED']);

const activeChases = new Map();
const modifyIdGen = createModifyIdGenerator();
let ceSequence = 0;
let queue = Promise.resolve();
let onMutatedCallback = null;
let lastStatus = null;
let initialized = false;

export function setOnMutated(cb) {
    onMutatedCallback = cb;
}

function enqueue(task) {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
}

function isPostOnlyRejectError(error) {
    return error?.code === -5022 || /post only/i.test(String(error?.message || ''));
}

function isOrderAlreadyGoneError(error) {
    return error?.code === -2011;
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

async function sendChaseModify(orderId, bestSameSide) {
    const entry = activeChases.get(orderId);
    if (!entry || !bestSameSide) return;
    try {
        if (D.fromString(entry.price) === D.fromString(String(bestSameSide))) return;
    } catch {
        return;
    }

    const now = Date.now();
    entry.modifyTimes = entry.modifyTimes.filter((t) => now - t < 60_000);
    if (entry.modifyTimes.length >= DEFAULT_CHASE_SETTINGS.maxPerMinute) return;
    const lastMod = entry.modifyTimes[entry.modifyTimes.length - 1] || 0;
    if (now - lastMod < DEFAULT_CHASE_SETTINGS.minIntervalMs) return;
    if (entry.expectedAmendments.some((item) => now - item.sentAt < 10_000)) return;

    const modifyId = modifyIdGen.next(now);
    const params = chaseParamsOf(entry, modifyId);
    if (!params.ok) return;

    entry.expectedAmendments.push({ modifyId, sentAt: now });
    entry.modifyTimes.push(now);

    try {
        await exec.operationLock.run('candle-chase', async () => {
            const current = activeChases.get(orderId);
            if (!current) return;
            try {
                const response = await api.modifyOrder(params.params);
                const classified = classifyModifyResponse(params.params, response);
                if (classified.kind === 'CHASED') {
                    current.price = String(classified.price);
                    current.status = classified.status;
                    lastStatus = { at: Date.now(), message: `${current.symbol} ${current.direction} Chase: → ${classified.price}` };
                    onMutatedCallback?.();
                }
            } catch (error) {
                if (isOrderAlreadyGoneError(error)) {
                    activeChases.delete(orderId);
                    await watchService.syncStreams();
                    onMutatedCallback?.();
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
                    if (response && String(response.orderId) === current.orderId && response.price) {
                        current.price = String(response.price);
                        current.status = response.status || current.status;
                        lastStatus = { at: Date.now(), message: `${current.symbol} ${current.direction} Chase: → ${response.price}` };
                        onMutatedCallback?.();
                    }
                }
            } finally {
                const latest = activeChases.get(orderId);
                if (latest) {
                    latest.expectedAmendments = latest.expectedAmendments.filter((item) => item.modifyId !== modifyId);
                }
            }
        });
    } catch (error) {
        if (!(error instanceof MutexBusyError)) {
            entry.expectedAmendments = entry.expectedAmendments.filter((item) => item.modifyId !== modifyId);
        }
    }
}

async function handleOrderEvent(order) {
    const id = String(order?.i || '');
    const entry = activeChases.get(id);
    if (!entry) return;

    if (order.p) entry.price = String(order.p);
    if (order.z !== undefined) entry.executedQty = String(order.z);
    if (order.X) entry.status = order.X;

    if (TERMINAL_ORDER_STATUSES.has(order.X)) {
        activeChases.delete(id);
        await watchService.syncStreams();
        if (order.X === 'FILLED') {
            api.clearAccountCache();
            lastStatus = { at: Date.now(), message: `${entry.symbol} ${entry.direction} Chase 체결 완료 (${entry.origQty} @ ${entry.price})` };
        } else {
            lastStatus = { at: Date.now(), message: `${entry.symbol} ${entry.direction} Chase 종료 (${order.X})` };
        }
    }
    onMutatedCallback?.();
}

async function reconcileActive() {
    if (!activeChases.size || !(await hasCredentials())) return;
    let changed = false;
    for (const [id, entry] of [...activeChases.entries()]) {
        try {
            const actual = await api.orderById(entry.symbol, id);
            if (!actual || TERMINAL_ORDER_STATUSES.has(actual.status)) {
                activeChases.delete(id);
                changed = true;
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

        // 즉시 Maker 추격 진입: 최우선 Maker 호가(0틱 -> -5022 시 1~2틱 안쪽)로 GTX 발주 후 Chase 등록
        const offsets = [0, 1, 2];
        let lastError = null;
        for (let i = 0; i < offsets.length; i += 1) {
            const book = await api.bookTicker(symbol);
            const priced = makerEntryPrice({
                direction,
                bidPrice: book.bidPrice,
                askPrice: book.askPrice,
                rules,
                tickOffset: offsets[i],
            });
            if (!priced.ok) return { kind: 'REJECTED', message: priced.reason };

            const built = buildCandleEntryParams({
                symbol,
                positionSide,
                direction,
                quantity: qtyCheck.quantity,
                price: priced.price,
                rules,
                clientOrderId: candleEntryClientOrderId(++ceSequence),
            });
            if (!built.ok) return { kind: 'REJECTED', message: built.reason };
            attemptContext = `${symbol} ${built.orderSide}(${positionSide}) qty=${qtyCheck.quantity} @ ${priced.price}`;

            try {
                const order = await api.placeOrder(built.params, { test: false });
                registerActiveChase(order, direction);
                await watchService.syncStreams();
                api.clearAccountCache();
                lastStatus = {
                    at: Date.now(),
                    message: `${symbol} ${direction} 즉시 Maker Chase 시작: ${built.orderSide} ${qtyCheck.quantity} @ ${order.price || priced.price}`,
                };
                onMutatedCallback?.();
                return {
                    kind: 'CANDLE_ORDER_PLACED',
                    chasing: true,
                    order,
                    price: String(order.price || priced.price),
                    quantity: qtyCheck.quantity,
                    side: built.orderSide,
                    message: lastStatus.message,
                };
            } catch (error) {
                lastError = error;
                if (isPostOnlyRejectError(error) && i < offsets.length - 1) {
                    await new Promise((resolve) => setTimeout(resolve, 120));
                    continue;
                }
                throw error;
            }
        }
        throw lastError || new Error('즉시 Maker Chase 발주에 실패했습니다');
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
