// 수동 Post-Only(GTX) 지정가 발주 및 1호가 즉시 발주·Chase 백그라운드 컨트롤러.

import * as api from './binance.js';
import * as exec from './execution.js';
import { hasCredentials } from './keys.js';
import * as watchService from './watch.js';
import {
    cancelOrdersSafe,
    createKeyedChaseHelper,
    placeGtxWithOffsets,
    reconcileTrackedOrder,
} from './chase-runner.js';
import { createActiveOrderRecord, createUiNotifier } from './strategy-runtime.js';
import { toSymbolRules } from '../core/filters.js';
import { decimalsOf } from '../core/decimal.js';
import { MutexBusyError } from '../core/mutex.js';
import {
    CHASE_RETRY_OFFSETS,
    createModifyIdGenerator,
    createSettledOrderTracker,
    isPostOnlyRejectError,
    isTerminalOrderStatus,
    normalizeSymbol,
} from '../core/chase.js';
import { createSerialQueue } from '../core/watch.js';
import {
    alignEntryQuantity,
    buildManualGtxOrderParams,
    manualGtxClientOrderId,
    resolveMakerQuotePrice,
    resolveOffsetMakerQuotePrice,
} from '../core/order-strategy.js';

const BACKUP_RECONCILE_MS = 3_000;
const MANUAL_CHASE_SETTINGS = Object.freeze({ minIntervalMs: 300, maxPerMinute: 60 });

const enqueue = createSerialQueue();
const modifyIdGen = createModifyIdGenerator();
const settledOrders = createSettledOrderTracker(200);
const selfCancelingOrderIds = new Set();
const activeChases = new Map();
const notifier = createUiNotifier({ throttleMs: 250 });

let registered = false;
let orderSeq = 0;
let backupTimer = null;
let backupRunning = false;

function chaseKeyOf(symbol, intent, direction) {
    const clean = normalizeSymbol(symbol);
    const cleanIntent = intent === 'CLOSE' ? 'CLOSE' : 'ENTRY';
    const cleanDir = direction === 'SHORT' ? 'SHORT' : 'LONG';
    return clean ? `${clean}:${cleanIntent}:${cleanDir}` : null;
}

function wantsPrivate() {
    return activeChases.size > 0;
}

function publicStreams() {
    return [...new Set(
        [...activeChases.values()]
            .map((entry) => entry?.symbol)
            .filter(Boolean)
            .map((s) => `${s.toLowerCase()}@bookTicker`),
    )];
}

function syncBackupTimer() {
    const needed = activeChases.size > 0;
    if (needed && !backupTimer) {
        backupTimer = setInterval(() => {
            if (backupRunning || activeChases.size === 0) return;
            backupRunning = true;
            enqueue(() => reconcileActiveChases()).finally(() => {
                backupRunning = false;
            });
        }, BACKUP_RECONCILE_MS);
    } else if (!needed && backupTimer) {
        clearInterval(backupTimer);
        backupTimer = null;
    }
}

async function settleTerminalChase(key, { orderId, status, executedQty = '0', avgPrice = null, price = null }) {
    const cleanId = String(orderId ?? '');
    if (!cleanId || settledOrders.has(cleanId)) return;
    const active = activeChases.get(key);
    if (!active || String(active.orderId) !== cleanId) return;
    settledOrders.mark(cleanId);
    activeChases.delete(key);
    syncBackupTimer();

    const fillPrice = Number(avgPrice) > 0 ? String(avgPrice) : String(price || active.price || '');
    const qtyNum = Number(executedQty || 0);
    if (status === 'FILLED' || qtyNum > 0) {
        const effectiveQty = qtyNum > 0 ? String(executedQty) : String(active.origQty || '0');
        notifier.setStatus(
            `${active.symbol} 1호가 GTX Chase 체결 완료 (${active.side} ${effectiveQty} @ ${fillPrice || '-'})`,
            { symbol: active.symbol },
        );
        api.clearAccountCache();
    } else {
        notifier.setStatus(`${active.symbol} 1호가 GTX Chase 종료 (${status || 'ENDED'})`, { symbol: active.symbol });
    }
    await watchService.syncStreams().catch(() => {});
    notifier.notify({ force: true });
}

const chaseHelper = createKeyedChaseHelper({
    activeOrders: activeChases,
    selfCancelingOrderIds,
    modifyIdGen,
    enqueue,
    chaseLockName: 'manual-gtx-chase',
    abortLockName: 'manual-gtx-abort',
    settings: MANUAL_CHASE_SETTINGS,
    syncStreams: () => watchService.syncStreams(),
    onChased: (_key, { current, price }) => {
        notifier.setStatus(`${current.symbol} 1호가 GTX Chase 수정 → ${price}`, { symbol: current.symbol });
        notifier.notify({ force: true });
    },
    onTerminal: (key, current, finalOrder) => settleTerminalChase(key, {
        orderId: finalOrder?.orderId ?? current.orderId,
        status: finalOrder?.status,
        executedQty: finalOrder?.executedQty ?? current.executedQty,
        avgPrice: finalOrder?.avgPrice,
        price: finalOrder?.price ?? current.price,
    }),
    onMissing: async (key, current) => {
        activeChases.delete(key);
        syncBackupTimer();
        notifier.setStatus(`${current?.symbol || ''} 1호가 GTX 주문이 거래소에서 종료되었습니다`.trim(), {
            symbol: current?.symbol || null,
        });
        notifier.notify({ force: true });
    },
});

async function reconcileActiveChases() {
    if (activeChases.size === 0 || !(await hasCredentials())) return;
    for (const [key, entry] of [...activeChases.entries()]) {
        await reconcileTrackedOrder({
            symbol: entry.symbol,
            entry,
            onTerminal: (cur, actual) => settleTerminalChase(key, {
                orderId: actual.orderId ?? cur.orderId,
                status: actual.status,
                executedQty: actual.executedQty,
                avgPrice: actual.avgPrice,
                price: actual.price,
            }),
            onMissing: async (cur) => {
                if (activeChases.get(key)?.orderId === cur.orderId) {
                    activeChases.delete(key);
                }
                syncBackupTimer();
                notifier.setStatus(`${cur.symbol} 1호가 GTX 주문이 종료되었습니다`, { symbol: cur.symbol });
                notifier.notify({ force: true });
            },
        });
    }
    syncBackupTimer();
}

export function ensureReady() {
    if (!registered) {
        registered = true;
        watchService.registerStreamConsumer('manual-gtx', {
            wantsPrivate,
            marketStreams: () => [],
            publicStreams,
            onBook: (symbol, book) => chaseHelper.dispatchBook(normalizeSymbol(symbol), book),
            onOrder: (order) => enqueue(() => chaseHelper.handleOrderEvent(order, {
                ignoreSelfCanceled: true,
                onNonTerminal: () => notifier.notify({ force: true }),
            })),
            onReconnect: (name) => {
                if (name === 'private' && activeChases.size > 0) {
                    return enqueue(() => reconcileActiveChases());
                }
            },
        });
    }
    return Promise.resolve();
}

export function setOnMutated(cb) {
    notifier.setOnMutated(cb);
}

async function runManualGtxPlacement({
    lockName,
    symbol,
    intent = 'ENTRY',
    direction = 'LONG',
    quantity,
    resolvePrice,
    modeTag = '지정가',
    failFallback = 'GTX 주문 실패',
}) {
    await ensureReady();
    if (!(await hasCredentials())) return { kind: 'NEED_KEY' };
    const cleanSymbol = normalizeSymbol(symbol);
    const cleanIntent = intent === 'CLOSE' ? 'CLOSE' : 'ENTRY';
    const cleanDir = direction === 'SHORT' ? 'SHORT' : 'LONG';
    if (!cleanSymbol) return { kind: 'REJECTED', message: '심볼을 확인할 수 없습니다' };

    let attemptedPrice = null;
    try {
        return await exec.operationLock.run(lockName, async () => {
            const [info, mode, mark, resolvedTarget] = await Promise.all([
                api.symbolInfo(cleanSymbol),
                api.positionMode(),
                api.markPrice(cleanSymbol).catch(() => null),
                resolvePrice({ cleanSymbol, cleanIntent, cleanDir }),
            ]);
            if (!resolvedTarget?.ok) {
                return { kind: 'REJECTED', message: resolvedTarget?.reason || '주문 가격을 계산할 수 없습니다' };
            }
            attemptedPrice = resolvedTarget.price;
            const rules = toSymbolRules(info);
            const positionSide = mode === 'HEDGE' ? cleanDir : 'BOTH';
            const finalPrice = resolvedTarget.recomputeWithRules
                ? resolvedTarget.recomputeWithRules(rules)
                : resolvedTarget;
            if (!finalPrice?.ok) {
                return { kind: 'REJECTED', message: finalPrice?.reason || '주문 가격을 계산할 수 없습니다' };
            }
            attemptedPrice = finalPrice.price;

            const built = buildManualGtxOrderParams({
                intent: cleanIntent,
                symbol: cleanSymbol,
                positionSide,
                direction: cleanDir,
                quantity,
                price: finalPrice.price,
                rules,
                markPrice: mark?.markPrice ?? null,
                clientOrderId: manualGtxClientOrderId(++orderSeq),
            });
            if (!built.ok) return { kind: 'REJECTED', message: built.reason };

            const order = await api.placeOrder(built.params, { test: false });
            api.clearAccountCache();
            const label = cleanIntent === 'CLOSE' ? '청산' : '진입';
            const msg = `${cleanSymbol} ${modeTag} Post-Only ${cleanDir} ${label}: ${built.orderSide} ${built.quantity} @ ${built.price} (GTX)`;
            notifier.setStatus(msg, { symbol: cleanSymbol });
            notifier.notify({ force: true });
            return {
                kind: 'MANUAL_GTX_PLACED',
                order,
                price: built.price,
                quantity: built.quantity,
                side: built.orderSide,
                message: msg,
            };
        });
    } catch (error) {
        if (error instanceof MutexBusyError) {
            return { kind: 'BUSY', message: `다른 작업이 진행 중입니다(${error.label})` };
        }
        if (isPostOnlyRejectError(error)) {
            return {
                kind: 'REJECTED',
                message: `즉시체결 거부(-5022): 계산가(${attemptedPrice ?? '-'})가 상대 호가와 겹쳐 취소되었습니다`,
            };
        }
        return { kind: 'REJECTED', message: error?.message || failFallback };
    }
}

/** 지정가(입력가 고정) Post-Only(GTX) 주문을 즉시 1회 발주한다. */
export async function placeFixedOrder({
    symbol,
    intent = 'ENTRY',
    direction = 'LONG',
    price,
    quantity,
} = {}) {
    return runManualGtxPlacement({
        lockName: 'manual-gtx-fixed',
        symbol,
        intent,
        direction,
        quantity,
        modeTag: '지정가',
        failFallback: '지정가 GTX 주문 실패',
        resolvePrice: async () => ({ ok: true, price }),
    });
}

/** 현재 1호가 기준 USD 이격(offsetUsd)으로 Post-Only(GTX) 주문을 발주한다. */
export async function placeOffsetOrder({
    symbol,
    intent = 'ENTRY',
    direction = 'LONG',
    offsetUsd = 100,
    quantity,
} = {}) {
    const cleanOffset = Number(offsetUsd);
    return runManualGtxPlacement({
        lockName: 'manual-gtx-offset',
        symbol,
        intent,
        direction,
        quantity,
        modeTag: `이격(${Number.isFinite(cleanOffset) ? cleanOffset : 0}$)`,
        failFallback: '이격 GTX 주문 실패',
        resolvePrice: async ({ cleanSymbol, cleanIntent, cleanDir }) => {
            const book = await api.bookTicker(cleanSymbol);
            if (!book?.bidPrice || !book?.askPrice) {
                return { ok: false, reason: '최우선 호가를 읽을 수 없습니다' };
            }
            return {
                ok: true,
                price: book.bidPrice,
                recomputeWithRules: (rules) => resolveOffsetMakerQuotePrice({
                    intent: cleanIntent,
                    direction: cleanDir,
                    bidPrice: book.bidPrice,
                    askPrice: book.askPrice,
                    offsetUsd,
                    rules,
                }),
            };
        },
    });
}

/** 현재 최우선 1호가(Bid1/Ask1)에 Post-Only(GTX) 주문을 즉시 발주한다(선택 시 체결까지 Chase 추적). */
export async function placeBboOrder({
    symbol,
    intent = 'ENTRY',
    direction = 'LONG',
    quantity,
    chase = false,
} = {}) {
    await ensureReady();
    if (!(await hasCredentials())) return { kind: 'NEED_KEY' };
    const cleanSymbol = normalizeSymbol(symbol);
    const cleanIntent = intent === 'CLOSE' ? 'CLOSE' : 'ENTRY';
    const cleanDir = direction === 'SHORT' ? 'SHORT' : 'LONG';
    const key = chaseKeyOf(cleanSymbol, cleanIntent, cleanDir);
    if (!cleanSymbol || !key) return { kind: 'REJECTED', message: '심볼을 확인할 수 없습니다' };

    try {
        return await exec.operationLock.run('manual-gtx-bbo', async () => {
            const [info, mode] = await Promise.all([
                api.symbolInfo(cleanSymbol),
                api.positionMode(),
            ]);
            const rules = toSymbolRules(info);
            const qtyCheck = alignEntryQuantity({ quantity, rules });
            if (!qtyCheck.ok) return { kind: 'REJECTED', message: qtyCheck.reason };

            const positionSide = mode === 'HEDGE' ? cleanDir : 'BOTH';
            if (chase && activeChases.has(key)) {
                await cancelOrdersSafe(cleanSymbol, [activeChases.get(key)], { selfCancelingOrderIds });
                activeChases.delete(key);
            }

            const placed = await placeGtxWithOffsets({
                symbol: cleanSymbol,
                offsets: CHASE_RETRY_OFFSETS,
                buildAtOffset: (book, tickOffset) => {
                    const priced = resolveMakerQuotePrice({
                        intent: cleanIntent,
                        direction: cleanDir,
                        bidPrice: book.bidPrice,
                        askPrice: book.askPrice,
                        rules,
                        tickOffset,
                    });
                    if (!priced.ok) return priced;
                    return buildManualGtxOrderParams({
                        intent: cleanIntent,
                        symbol: cleanSymbol,
                        positionSide,
                        direction: cleanDir,
                        quantity: qtyCheck.quantity,
                        price: priced.price,
                        rules,
                        clientOrderId: manualGtxClientOrderId(++orderSeq),
                    });
                },
            });
            if (!placed.ok) return { kind: 'REJECTED', message: placed.reason };

            api.clearAccountCache();
            const label = cleanIntent === 'CLOSE' ? '청산' : '진입';
            const chasing = Boolean(chase && !isTerminalOrderStatus(placed.order?.status));
            if (chasing) {
                activeChases.set(key, createActiveOrderRecord(placed.order, {
                    fallbackSymbol: cleanSymbol,
                    fallbackSide: placed.orderSide,
                    fallbackPositionSide: positionSide,
                    fallbackPrice: placed.price,
                    fallbackQty: qtyCheck.quantity,
                    extras: { key, intent: cleanIntent, direction: cleanDir, placedAt: Date.now() },
                }));
                syncBackupTimer();
                await watchService.syncStreams().catch(() => {});
            }

            const modeNote = chasing ? ' → Chase 추적 시작' : '';
            const msg = `${cleanSymbol} 1호가 Post-Only ${label} 완료: ${placed.orderSide} ${qtyCheck.quantity} @ ${placed.price}${modeNote}`;
            notifier.setStatus(msg, { symbol: cleanSymbol });
            notifier.notify({ force: true });
            return {
                kind: 'MANUAL_GTX_PLACED',
                chasing,
                order: placed.order,
                price: placed.price,
                quantity: qtyCheck.quantity,
                side: placed.orderSide,
                message: msg,
            };
        });
    } catch (error) {
        if (error instanceof MutexBusyError) {
            return { kind: 'BUSY', message: `다른 작업이 진행 중입니다(${error.label})` };
        }
        if (isPostOnlyRejectError(error)) {
            return {
                kind: 'REJECTED',
                message: '호가 급변(-5022): 1호가 Post-Only 재시도 모두 즉시 체결 구간에 걸려 취소되었습니다',
            };
        }
        return { kind: 'REJECTED', message: error?.message || '1호가 GTX 주문 실패' };
    }
}

export async function stopChase({ symbol, key = null } = {}) {
    await ensureReady();
    const cleanSymbol = normalizeSymbol(symbol);
    return enqueue(async () => {
        const targets = key
            ? (activeChases.has(key) ? [key] : [])
            : [...activeChases.keys()].filter((k) => activeChases.get(k)?.symbol === cleanSymbol);
        if (!targets.length) {
            return { kind: 'REJECTED', message: '추격 중인 수동 GTX 주문이 없습니다' };
        }
        for (const targetKey of targets) {
            const active = activeChases.get(targetKey);
            if (active) {
                await cancelOrdersSafe(active.symbol, [active], { selfCancelingOrderIds });
                activeChases.delete(targetKey);
            }
        }
        syncBackupTimer();
        await watchService.syncStreams().catch(() => {});
        const msg = `${cleanSymbol || ''} 1호가 GTX Chase 정지됨`.trim();
        notifier.setStatus(msg, { symbol: cleanSymbol });
        notifier.notify({ force: true });
        return { kind: 'MANUAL_GTX_STOPPED', message: msg };
    });
}

export async function snapshot(symbol = null) {
    await ensureReady();
    const cleanSymbol = normalizeSymbol(symbol);
    const [book, info, mode] = await Promise.all([
        cleanSymbol ? api.bookTicker(cleanSymbol).catch(() => null) : Promise.resolve(null),
        cleanSymbol ? api.symbolInfo(cleanSymbol).catch(() => null) : Promise.resolve(null),
        (await hasCredentials()) ? api.positionMode().catch(() => null) : Promise.resolve(null),
    ]);
    const rules = info ? toSymbolRules(info) : null;
    const priceDecimals = (typeof rules?.tickSize === 'string' && /^\d+(\.\d+)?$/.test(rules.tickSize))
        ? decimalsOf(rules.tickSize)
        : null;
    const stepDecimals = (typeof rules?.stepSize === 'string' && /^\d+(\.\d+)?$/.test(rules.stepSize))
        ? decimalsOf(rules.stepSize)
        : null;

    const chases = [];
    for (const [key, entry] of activeChases.entries()) {
        if (!cleanSymbol || entry.symbol === cleanSymbol) {
            chases.push({
                key,
                symbol: entry.symbol,
                intent: entry.intent,
                direction: entry.direction,
                side: entry.side,
                price: entry.price,
                origQty: entry.origQty,
                executedQty: entry.executedQty,
                status: entry.status,
            });
        }
    }

    return {
        symbol: cleanSymbol,
        positionMode: mode,
        bidPrice: book?.bidPrice ?? null,
        askPrice: book?.askPrice ?? null,
        priceDecimals,
        stepDecimals,
        tickSize: rules?.tickSize ?? null,
        stepSize: rules?.stepSize ?? null,
        minQty: rules?.minQty ?? null,
        activeChases: chases,
        symbolLastStatus: notifier.getSymbolStatus(cleanSymbol),
        lastStatus: notifier.getLastStatus(),
    };
}
