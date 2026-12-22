// 수동 Post-Only(GTX) 지정가 발주 및 1호가 즉시 발주·Chase 백그라운드 컨트롤러.

import * as api from './binance.js';
import { hasCredentials } from './keys.js';
import * as watchService from './watch.js';
import {
    cancelOrdersSafe,
    createKeyedChaseHelper,
    mapOrderToSettlement,
    placeGtxWithOffsets,
    reconcileTrackedOrder,
} from './chase-runner.js';
import {
    createActiveOrderRecord,
    createBackupReconciler,
    createUiNotifier,
    extractRuleDecimals,
    fetchSymbolContext,
    publicBookStreams,
    runLockedSymbolCommand,
    serializeActiveOrder,
} from './strategy-runtime.js';
import { toSymbolRules } from '../core/filters.js';
import {
    CHASE_RETRY_OFFSETS,
    createModifyIdGenerator,
    createSettledOrderTracker,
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
    return publicBookStreams(activeChases.values(), (entry) => entry?.symbol);
}

const backupReconciler = createBackupReconciler({
    intervalMs: BACKUP_RECONCILE_MS,
    enqueue,
    isNeeded: () => activeChases.size > 0,
    onTick: () => reconcileActiveChases(),
});
const syncBackupTimer = () => backupReconciler.sync();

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
    onTerminal: (key, current, finalOrder) => settleTerminalChase(key, mapOrderToSettlement(finalOrder, current)),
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
            onTerminal: (cur, actual) => settleTerminalChase(key, mapOrderToSettlement(actual, cur)),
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

/**
 * 수동 Post-Only(GTX) 공통 실행기: 이격 발주·1호가 발주 전략 객체를 주입받아
 * 심볼 컨텍스트 조회, Mutex 잠금, 캐시 무효화, 상태 알림을 일관되게 처리한다.
 */
async function executeManualGtxPlacement({
    lockName,
    symbol,
    intent = 'ENTRY',
    direction = 'LONG',
    quantity,
    fallbackMessage,
    onPostOnlyReject,
    quoteStrategy,
}) {
    const cleanIntent = intent === 'CLOSE' ? 'CLOSE' : 'ENTRY';
    const cleanDir = direction === 'SHORT' ? 'SHORT' : 'LONG';
    const stateBag = { attemptedPrice: null };

    return runLockedSymbolCommand({
        lockName,
        symbol,
        ensureReady,
        fallbackMessage,
        onPostOnlyReject: () => onPostOnlyReject(stateBag.attemptedPrice),
        handler: async ({ symbol: cleanSymbol }) => {
            const ctx = await fetchSymbolContext(cleanSymbol, {
                direction: cleanDir,
                includeMark: Boolean(quoteStrategy.includeMark),
            });
            const outcome = await quoteStrategy.execute({
                cleanSymbol,
                cleanIntent,
                cleanDir,
                quantity,
                ctx,
                setAttemptedPrice: (price) => { stateBag.attemptedPrice = price; },
            });
            if (outcome.kind) return outcome;

            api.clearAccountCache();
            notifier.setStatus(outcome.message, { symbol: cleanSymbol });
            notifier.notify({ force: true });
            return {
                kind: 'MANUAL_GTX_PLACED',
                chasing: Boolean(outcome.chasing),
                order: outcome.order,
                price: outcome.price,
                quantity: outcome.quantity,
                side: outcome.side,
                message: outcome.message,
            };
        },
    });
}

function createOffsetQuoteStrategy(offsetUsd) {
    const cleanOffset = Number(offsetUsd);
    const modeTag = `이격(${Number.isFinite(cleanOffset) ? cleanOffset : 0}$)`;
    return {
        includeMark: true,
        async execute({ cleanSymbol, cleanIntent, cleanDir, quantity, ctx, setAttemptedPrice }) {
            const book = await api.bookTicker(cleanSymbol);
            if (!book?.bidPrice || !book?.askPrice) {
                return { kind: 'REJECTED', message: '최우선 호가를 읽을 수 없습니다' };
            }
            const priced = resolveOffsetMakerQuotePrice({
                intent: cleanIntent,
                direction: cleanDir,
                bidPrice: book.bidPrice,
                askPrice: book.askPrice,
                offsetUsd,
                rules: ctx.rules,
            });
            if (!priced.ok) return { kind: 'REJECTED', message: priced.reason };
            setAttemptedPrice(priced.price);

            const built = buildManualGtxOrderParams({
                intent: cleanIntent,
                symbol: cleanSymbol,
                positionSide: ctx.positionSide,
                direction: cleanDir,
                quantity,
                price: priced.price,
                rules: ctx.rules,
                markPrice: ctx.mark?.markPrice ?? null,
                clientOrderId: manualGtxClientOrderId(++orderSeq),
            });
            if (!built.ok) return { kind: 'REJECTED', message: built.reason };

            const order = await api.placeOrder(built.params, { test: false });
            const label = cleanIntent === 'CLOSE' ? '청산' : '진입';
            return {
                order,
                price: built.price,
                quantity: built.quantity,
                side: built.orderSide,
                chasing: false,
                message: `${cleanSymbol} ${modeTag} Post-Only ${cleanDir} ${label}: ${built.orderSide} ${built.quantity} @ ${built.price} (GTX)`,
            };
        },
    };
}

function createBboQuoteStrategy({ key, chase }) {
    return {
        includeMark: false,
        async execute({ cleanSymbol, cleanIntent, cleanDir, quantity, ctx }) {
            const qtyCheck = alignEntryQuantity({ quantity, rules: ctx.rules });
            if (!qtyCheck.ok) return { kind: 'REJECTED', message: qtyCheck.reason };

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
                        rules: ctx.rules,
                        tickOffset,
                    });
                    if (!priced.ok) return priced;
                    return buildManualGtxOrderParams({
                        intent: cleanIntent,
                        symbol: cleanSymbol,
                        positionSide: ctx.positionSide,
                        direction: cleanDir,
                        quantity: qtyCheck.quantity,
                        price: priced.price,
                        rules: ctx.rules,
                        clientOrderId: manualGtxClientOrderId(++orderSeq),
                    });
                },
            });
            if (!placed.ok) return { kind: 'REJECTED', message: placed.reason };

            const chasing = Boolean(chase && !isTerminalOrderStatus(placed.order?.status));
            if (chasing) {
                activeChases.set(key, createActiveOrderRecord(placed.order, {
                    fallbackSymbol: cleanSymbol,
                    fallbackSide: placed.orderSide,
                    fallbackPositionSide: ctx.positionSide,
                    fallbackPrice: placed.price,
                    fallbackQty: qtyCheck.quantity,
                    extras: { key, intent: cleanIntent, direction: cleanDir, placedAt: Date.now() },
                }));
                syncBackupTimer();
                await watchService.syncStreams().catch(() => {});
            }

            const label = cleanIntent === 'CLOSE' ? '청산' : '진입';
            const modeNote = chasing ? ' → Chase 추적 시작' : '';
            return {
                order: placed.order,
                price: placed.price,
                quantity: qtyCheck.quantity,
                side: placed.orderSide,
                chasing,
                message: `${cleanSymbol} 1호가 Post-Only ${label} 완료: ${placed.orderSide} ${qtyCheck.quantity} @ ${placed.price}${modeNote}`,
            };
        },
    };
}

/** 현재 1호가 기준 USD 이격(offsetUsd)으로 Post-Only(GTX) 주문을 발주한다. */
export async function placeOffsetOrder({
    symbol,
    intent = 'ENTRY',
    direction = 'LONG',
    offsetUsd = 100,
    quantity,
} = {}) {
    return executeManualGtxPlacement({
        lockName: 'manual-gtx-offset',
        symbol,
        intent,
        direction,
        quantity,
        fallbackMessage: '이격 GTX 주문 실패',
        onPostOnlyReject: (attemptedPrice) => ({
            kind: 'REJECTED',
            message: `즉시체결 거부(-5022): 계산가(${attemptedPrice ?? '-'})가 상대 호가와 겹쳐 취소되었습니다`,
        }),
        quoteStrategy: createOffsetQuoteStrategy(offsetUsd),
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
    const cleanSymbol = normalizeSymbol(symbol);
    const cleanIntent = intent === 'CLOSE' ? 'CLOSE' : 'ENTRY';
    const cleanDir = direction === 'SHORT' ? 'SHORT' : 'LONG';
    const key = chaseKeyOf(cleanSymbol, cleanIntent, cleanDir);
    if (!cleanSymbol || !key) return { kind: 'REJECTED', message: '심볼을 확인할 수 없습니다' };

    return executeManualGtxPlacement({
        lockName: 'manual-gtx-bbo',
        symbol: cleanSymbol,
        intent: cleanIntent,
        direction: cleanDir,
        quantity,
        fallbackMessage: '1호가 GTX 주문 실패',
        onPostOnlyReject: () => ({
            kind: 'REJECTED',
            message: '호가 급변(-5022): 1호가 Post-Only 재시도 모두 즉시 체결 구간에 걸려 취소되었습니다',
        }),
        quoteStrategy: createBboQuoteStrategy({ key, chase }),
    });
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
    const ruleDecimals = extractRuleDecimals(rules);

    const chases = [];
    for (const [key, entry] of activeChases.entries()) {
        if (!cleanSymbol || entry.symbol === cleanSymbol) {
            chases.push({
                key,
                symbol: entry.symbol,
                intent: entry.intent,
                direction: entry.direction,
                ...serializeActiveOrder(entry, { includeSide: true, includeExecutedQty: true }),
            });
        }
    }

    return {
        symbol: cleanSymbol,
        positionMode: mode,
        bidPrice: book?.bidPrice ?? null,
        askPrice: book?.askPrice ?? null,
        ...ruleDecimals,
        activeChases: chases,
        symbolLastStatus: notifier.getSymbolStatus(cleanSymbol),
        lastStatus: notifier.getLastStatus(),
    };
}
