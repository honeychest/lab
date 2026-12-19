// 가격 돌파 진입(LAST 돌파 감지 + GTX Maker Chase + 이탈 취소폭 자동 취소) 백그라운드 컨트롤러.

import * as api from './binance.js';
import * as exec from './execution.js';
import { hasCredentials } from './keys.js';
import * as watchService from './watch.js';
import {
    cancelOrdersSafe,
    createKeyedChaseHelper,
    placeGtxWithOffsets,
    reconcileTrackedOrder,
    syncActiveOrderEvent,
} from './chase-runner.js';
import { createPersistedStore } from './storage-state.js';
import { createUiNotifier, hydrateKeyedEntries, createActiveOrderRecord, matchTrackedOrderEvent } from './strategy-runtime.js';
import { toSymbolRules } from '../core/filters.js';
import { MutexBusyError } from '../core/mutex.js';
import {
    createModifyIdGenerator,
    createSettledOrderTracker,
    isPostOnlyRejectError,
    isTerminalOrderStatus,
    normalizeSymbol,
} from '../core/chase.js';
import { createSerialQueue } from '../core/watch.js';
import {
    alignEntryQuantity,
    breakoutClientOrderId,
    breakoutEntryPrice,
    breakoutJobKey,
    buildBreakoutOrderParams,
    canChaseBreakoutPrice,
    clampBreakoutEntryPrice,
    evaluateBreakoutTrigger,
    normalizeBreakoutConfig,
    resolveBreakoutTriggerSide,
    shouldCancelBreakoutOrder,
} from '../core/breakout.js';

const STORAGE_KEY = 'autoBreakoutState';
const UI_NOTIFY_THROTTLE_MS = 400;
const BACKUP_RECONCILE_MS = 3_000;
const POST_ONLY_RETRY_COOLDOWN_MS = 250;
const BREAKOUT_RETRY_OFFSETS = Object.freeze([0, 1, 2, 4, 8]);
const BREAKOUT_CHASE_SETTINGS = Object.freeze({ minIntervalMs: 300, maxPerMinute: 60 });

const enqueue = createSerialQueue();
const modifyIdGen = createModifyIdGenerator();
const settledOrders = createSettledOrderTracker(200);
const selfCancelingOrderIds = new Set();
const jobs = new Map();
const latestPrices = new Map();
const notifier = createUiNotifier({ throttleMs: UI_NOTIFY_THROTTLE_MS });

let savedConfigs = {};
let orderSeq = 0;
let backupTimer = null;
let backupRunning = false;

function syncBackupTimer() {
    const needsBackup = jobs.size > 0;
    if (needsBackup && !backupTimer) {
        backupTimer = setInterval(() => {
            if (backupRunning || jobs.size === 0) return;
            backupRunning = true;
            enqueue(() => pollAndReconcileBreakoutJobs({ forceAllSymbols: false })).finally(() => {
                backupRunning = false;
            });
        }, BACKUP_RECONCILE_MS);
    } else if (!needsBackup && backupTimer) {
        clearInterval(backupTimer);
        backupTimer = null;
    }
}

function setJobStatus(symbol, message, job = null) {
    notifier.setStatus(message, { symbol, job });
}

export function setOnMutated(cb) {
    notifier.setOnMutated(cb);
}

function notifyUi(opts) {
    notifier.notify(opts);
}

const store = createPersistedStore(STORAGE_KEY, {
    onLoad: (saved) => {
        const data = saved || {};
        savedConfigs = hydrateKeyedEntries(data.configs, {
            resolveKey: (cfg, rawSym, dirHint) => breakoutJobKey(normalizeSymbol(cfg.symbol || rawSym), cfg.direction || dirHint),
            normalizeValue: (cfg, rawSym, dirHint) => {
                const sym = normalizeSymbol(cfg.symbol || rawSym);
                const dir = cfg.direction || dirHint;
                return normalizeBreakoutConfig({ ...cfg, symbol: sym, direction: dir });
            },
        });
        hydrateKeyedEntries(data.jobs, {
            target: jobs,
            resolveKey: (job, rawSym, dirHint) => job?.config
                ? breakoutJobKey(normalizeSymbol(job.config.symbol || rawSym), job.config.direction || dirHint)
                : null,
            normalizeValue: (job, rawSym, dirHint) => {
                const sym = normalizeSymbol(job.config.symbol || rawSym);
                const dir = job.config.direction || dirHint;
                job.config = normalizeBreakoutConfig({ ...job.config, symbol: sym, direction: dir });
                job.placing = false;
                return job;
            },
        });

        watchService.registerStreamConsumer('auto-breakout', {
            wantsPrivate,
            marketStreams,
            publicStreams,
            onPrice: (symbol, prices) => enqueue(() => handlePrice(symbol, prices)),
            onBook: (symbol, book) => handleBook(symbol, book),
            onOrder: (order) => enqueue(() => handleOrderEvent(order)),
            onReconnect: (name) => {
                if (name === 'private' || name === 'market') {
                    return enqueue(() => pollAndReconcileBreakoutJobs({ forceAllSymbols: true }));
                }
            },
        });

        if (jobs.size) {
            syncBackupTimer();
            enqueue(() => pollAndReconcileBreakoutJobs({ forceAllSymbols: true }));
        }
    },
    getSnapshot: () => {
        const serializedJobs = {};
        for (const [jobKey, job] of jobs.entries()) {
            serializedJobs[jobKey] = { ...job, placing: false };
        }
        return {
            configs: savedConfigs,
            jobs: serializedJobs,
        };
    },
});

function persistState() {
    return store.persist();
}

function wantsPrivate() {
    return jobs.size > 0;
}

function marketStreams() {
    return [...new Set([...jobs.values()].map((job) => `${job.config.symbol.toLowerCase()}@aggTrade`))];
}

function publicStreams() {
    return [...new Set(
        [...jobs.values()]
            .filter((job) => Boolean(job.activeOrder))
            .map((job) => `${job.config.symbol.toLowerCase()}@bookTicker`),
    )];
}

function finishJob(jobKey, message) {
    const prevSym = jobs.get(jobKey)?.config?.symbol || String(jobKey).split(':')[0];
    jobs.delete(jobKey);
    syncBackupTimer();
    setJobStatus(prevSym, message);
    persistState();
    watchService.syncStreams().catch(() => {});
    notifyUi({ force: true });
}

const chaseHelper = createKeyedChaseHelper({
    activeOrders: null,
    getActive: (jobKey) => jobs.get(jobKey)?.activeOrder || null,
    deleteActive: (jobKey) => {
        const job = jobs.get(jobKey);
        if (job) job.activeOrder = null;
    },
    listActive: () => [...jobs.entries()]
        .filter(([, job]) => Boolean(job.activeOrder))
        .map(([jobKey, job]) => [jobKey, job.activeOrder]),
    selfCancelingOrderIds,
    modifyIdGen,
    enqueue,
    chaseLockName: 'breakout-chase',
    abortLockName: 'breakout-abort',
    settings: BREAKOUT_CHASE_SETTINGS,
    syncStreams: () => watchService.syncStreams(),
    onChased: async (jobKey, { price }) => {
        const job = jobs.get(jobKey);
        if (!job) return;
        setJobStatus(job.config.symbol, `${job.config.symbol} ${job.config.direction} 돌파 Chase 수정 → ${price}`, job);
        await persistState();
        notifyUi({ force: true });
    },
    onTerminal: (jobKey, current, finalOrder) => settleTerminalBreakoutOrder(jobKey, {
        orderId: finalOrder?.orderId ?? current.orderId,
        status: finalOrder?.status,
        executedQty: finalOrder?.executedQty ?? current.executedQty,
        avgPrice: finalOrder?.avgPrice,
        price: finalOrder?.price ?? current.price,
    }),
    beforeChase: (jobKey, book, active) => {
        const job = jobs.get(jobKey);
        if (!job) return false;
        const bestSameSide = active.side === 'BUY' ? book?.bid : book?.ask;
        const cancelCheck = shouldCancelBreakoutOrder({
            direction: job.config.direction,
            targetPrice: job.config.targetPrice,
            cancelGapUsd: job.config.cancelGapUsd,
            refPrice: bestSameSide,
        });
        if (cancelCheck.cancel) {
            enqueue(() => chaseHelper.abortForKey(jobKey, bestSameSide, cancelCheck.reason));
            return false;
        }
        return canChaseBreakoutPrice({ config: job.config, bestSameSide });
    },
    onMissing: async (jobKey) => {
        const job = jobs.get(jobKey);
        if (job) {
            finishJob(jobKey, `${job.config.symbol} ${job.config.direction} 돌파 주문이 거래소에서 종료되었습니다`);
        }
    },
    onAbortSettled: async ({ key: jobKey, active, orderId, finalOrder, reason }) => {
        settledOrders.mark(orderId);
        const sym = active?.symbol || String(jobKey).split(':')[0];
        const dir = jobs.get(jobKey)?.config?.direction || (active?.side === 'SELL' ? 'SHORT' : 'LONG');
        if (finalOrder?.status === 'FILLED') {
            api.clearAccountCache();
            const fillPrice = Number(finalOrder.avgPrice) > 0 ? finalOrder.avgPrice : (finalOrder.price || '-');
            finishJob(jobKey, `${sym} ${dir} 돌파 체결 완료 (${finalOrder.executedQty || '-'} @ ${fillPrice})`);
            return;
        }
        finishJob(jobKey, `${sym} ${dir} 이탈 자동 취소 (${reason})`);
    },
});

function handleBook(symbol, book) {
    const cleanSymbol = normalizeSymbol(symbol);
    if (!cleanSymbol) return;
    chaseHelper.dispatchBook(cleanSymbol, book);
}

async function settleTerminalBreakoutOrder(jobKey, { orderId, status, executedQty = '0', avgPrice = null, price = null }) {
    const cleanId = String(orderId ?? '');
    if (!cleanId || settledOrders.has(cleanId)) return;
    const job = jobs.get(jobKey);
    if (!job?.activeOrder || String(job.activeOrder.orderId) !== cleanId) return;
    settledOrders.mark(cleanId);

    const symbol = job.config.symbol;
    const qtyNum = Number(executedQty || 0);
    const fillPrice = Number(avgPrice) > 0
        ? String(avgPrice)
        : (String(price || job.activeOrder.price || ''));

    if (status === 'FILLED' || qtyNum > 0) {
        api.clearAccountCache();
        finishJob(jobKey, `${symbol} ${job.config.direction} 돌파 체결 완료 (${executedQty} @ ${fillPrice || '-'})`);
        return;
    }

    finishJob(jobKey, `${symbol} ${job.config.direction} 돌파 주문 종료(${status})`);
}

async function handlePrice(symbol, prices) {
    const cleanSymbol = normalizeSymbol(symbol);
    const lastPrice = Number(prices?.LAST);
    if (!cleanSymbol || !(lastPrice > 0)) return;
    latestPrices.set(cleanSymbol, lastPrice);

    for (const [jobKey, job] of [...jobs.entries()]) {
        if (job.config.symbol !== cleanSymbol) continue;
        if (job.activeOrder) {
            const cancelCheck = shouldCancelBreakoutOrder({
                direction: job.config.direction,
                targetPrice: job.config.targetPrice,
                cancelGapUsd: job.config.cancelGapUsd,
                refPrice: lastPrice,
            });
            if (cancelCheck.cancel) {
                await chaseHelper.abortForKey(jobKey, lastPrice, cancelCheck.reason);
            }
            continue;
        }

        if (job.placing) continue;
        if (job.retryAfter && Date.now() < job.retryAfter) continue;
        const evalResult = evaluateBreakoutTrigger({ config: job.config, lastPrice });
        if (evalResult.abortedByGap) {
            finishJob(jobKey, `${cleanSymbol} ${job.config.direction} ${evalResult.reason}`);
            continue;
        }
        if (evalResult.triggered) {
            await placeBreakoutOrder(jobKey, lastPrice);
        }
    }
}

async function placeBreakoutOrder(jobKey, triggerPrice) {
    const job = jobs.get(jobKey);
    if (!job || job.activeOrder || job.placing) return;
    const symbol = job.config.symbol;
    if (!(await hasCredentials())) {
        finishJob(jobKey, `${symbol} ${job.config.direction} 돌파 진입 중단: API 키가 없습니다`);
        return;
    }

    job.placing = true;
    try {
        await exec.operationLock.run('breakout-place', async () => {
            const latestJob = jobs.get(jobKey);
            if (!latestJob || latestJob.activeOrder) return;

            const ticker = await api.tickerPrice(symbol).catch(() => null);
            const livePrice = Number(ticker?.price) > 0 ? Number(ticker.price) : Number(triggerPrice);
            if (livePrice > 0) latestPrices.set(symbol, livePrice);

            const recheck = evaluateBreakoutTrigger({ config: latestJob.config, lastPrice: livePrice });
            if (recheck.abortedByGap) {
                finishJob(jobKey, `${symbol} ${latestJob.config.direction} ${recheck.reason}`);
                return;
            }
            if (!recheck.triggered) return;

            const placed = await placeGtxWithOffsets({
                symbol,
                offsets: BREAKOUT_RETRY_OFFSETS,
                buildAtOffset: (book, tickOffset) => {
                    const priced = breakoutEntryPrice({
                        direction: latestJob.config.direction,
                        bidPrice: book.bidPrice,
                        askPrice: book.askPrice,
                        rules: latestJob.rules,
                        tickOffset,
                    });
                    if (!priced.ok) return priced;
                    const preGap = shouldCancelBreakoutOrder({
                        direction: latestJob.config.direction,
                        targetPrice: latestJob.config.targetPrice,
                        cancelGapUsd: latestJob.config.cancelGapUsd,
                        refPrice: priced.price,
                    });
                    if (preGap.cancel) {
                        return { ok: false, reason: `발주 직전 호가(${priced.price}) ${preGap.reason}` };
                    }
                    const orderPrice = clampBreakoutEntryPrice({
                        config: latestJob.config,
                        candidatePrice: priced.price,
                        rules: latestJob.rules,
                    });
                    const built = buildBreakoutOrderParams({
                        symbol,
                        positionSide: latestJob.positionSide,
                        direction: latestJob.config.direction,
                        quantity: latestJob.alignedQty,
                        price: orderPrice,
                        rules: latestJob.rules,
                        clientOrderId: breakoutClientOrderId(++orderSeq),
                    });
                    if (!built.ok) return built;
                    return {
                        ok: true,
                        price: orderPrice,
                        orderSide: built.orderSide,
                        params: built.params,
                    };
                },
            });

            if (!placed.ok) {
                finishJob(jobKey, `${symbol} ${latestJob.config.direction} 돌파 발주 실패: ${placed.reason}`);
                return;
            }

            latestJob.activeOrder = createActiveOrderRecord(placed.order, {
                fallbackSymbol: symbol,
                fallbackSide: placed.orderSide,
                fallbackPositionSide: latestJob.positionSide,
                fallbackPrice: placed.price,
                fallbackQty: latestJob.alignedQty,
                extras: { placedAt: Date.now() },
            });

            if (isTerminalOrderStatus(latestJob.activeOrder.status)) {
                await settleTerminalBreakoutOrder(jobKey, {
                    orderId: latestJob.activeOrder.orderId,
                    status: latestJob.activeOrder.status,
                    executedQty: latestJob.activeOrder.executedQty,
                    avgPrice: placed.order.avgPrice,
                    price: latestJob.activeOrder.price,
                });
                return;
            }

            setJobStatus(
                symbol,
                `${symbol} ${latestJob.config.direction} 돌파 GTX 발주 → Chase (${latestJob.activeOrder.origQty} @ ${latestJob.activeOrder.price})`,
                latestJob,
            );
            await persistState();
            await watchService.syncStreams();
            syncBackupTimer();
            notifyUi({ force: true });

            const latestTick = latestPrices.get(symbol);
            const postCheck = shouldCancelBreakoutOrder({
                direction: latestJob.config.direction,
                targetPrice: latestJob.config.targetPrice,
                cancelGapUsd: latestJob.config.cancelGapUsd,
                refPrice: latestTick,
            });
            if (postCheck.cancel) {
                await chaseHelper.abortForKey(jobKey, latestTick, postCheck.reason, { useLock: false });
            }
        });
    } catch (error) {
        if (error instanceof MutexBusyError) return;
        const latestJob = jobs.get(jobKey);
        if (latestJob && isPostOnlyRejectError(error)) {
            const curTick = latestPrices.get(symbol) || triggerPrice;
            const gapCheck = shouldCancelBreakoutOrder({
                direction: latestJob.config.direction,
                targetPrice: latestJob.config.targetPrice,
                cancelGapUsd: latestJob.config.cancelGapUsd,
                refPrice: curTick,
            });
            if (gapCheck.cancel) {
                finishJob(jobKey, `${symbol} ${latestJob.config.direction} 이탈 자동 취소 (${gapCheck.reason})`);
                return;
            }
            latestJob.retryAfter = Date.now() + POST_ONLY_RETRY_COOLDOWN_MS;
            setJobStatus(
                symbol,
                `${symbol} ${latestJob.config.direction} GTX(-5022) 즉시체결 거부 → 다음 시세 재시도`,
                latestJob,
            );
            notifyUi({ force: true });
            return;
        }
        finishJob(jobKey, `${symbol} ${latestJob?.config?.direction || job?.config?.direction || ''} 돌파 발주 오류: ${error?.message || '알 수 없는 오류'}`);
    } finally {
        const current = jobs.get(jobKey);
        if (current) current.placing = false;
    }
}

async function handleOrderEvent(order) {
    const rawId = String(order?.i ?? '');
    if (rawId && selfCancelingOrderIds.has(rawId) && isTerminalOrderStatus(order?.X)) {
        selfCancelingOrderIds.delete(rawId);
        return;
    }
    const symbol = normalizeSymbol(order?.s);
    if (!symbol) return;
    const matched = matchTrackedOrderEvent(
        order,
        [...jobs.entries()].filter(([, job]) => job.config.symbol === symbol).map(([k, job]) => [k, job.activeOrder]),
    );
    if (!matched) return;
    const { key: jobKey, active, orderId: id } = matched;
    if (syncActiveOrderEvent(active, order)) {
        await settleTerminalBreakoutOrder(jobKey, {
            orderId: id,
            status: order.X,
            executedQty: order.z ?? active.executedQty,
            avgPrice: order.ap,
            price: order.p ?? active.price,
        });
        return;
    }
    notifyUi({ force: true });
}

async function pollAndReconcileBreakoutJobs({ forceAllSymbols = false } = {}) {
    if (forceAllSymbols) await ensureReady();
    if (jobs.size === 0 || !(await hasCredentials())) return;

    const marketLive = watchService.streamStates()?.market?.state === 'LIVE';
    const symbolsToPoll = new Set();

    for (const [jobKey, job] of [...jobs.entries()]) {
        const symbol = job.config.symbol;
        if (forceAllSymbols || !marketLive) symbolsToPoll.add(symbol);
        if (job.activeOrder) {
            symbolsToPoll.add(symbol);
            await reconcileTrackedOrder({
                symbol,
                entry: job.activeOrder,
                onTerminal: (entry, actual) => settleTerminalBreakoutOrder(jobKey, {
                    orderId: actual.orderId ?? entry.orderId,
                    status: actual.status,
                    executedQty: actual.executedQty,
                    avgPrice: actual.avgPrice,
                    price: actual.price,
                }),
                onMissing: async () => {
                    finishJob(jobKey, `${symbol} ${job.config.direction} 돌파 주문이 거래소에서 종료되었습니다`);
                },
            });
        }
    }

    for (const symbol of symbolsToPoll) {
        const ticker = await api.tickerPrice(symbol).catch(() => null);
        const curPrice = Number(ticker?.price);
        if (curPrice > 0) {
            await handlePrice(symbol, { LAST: curPrice });
        }
    }
    if (forceAllSymbols) await watchService.syncStreams();
    syncBackupTimer();
    if (forceAllSymbols) notifyUi({ force: true });
}

export function ensureReady() {
    return store.ensureReady();
}

export async function start(rawConfig = {}) {
    await ensureReady();
    if (!(await hasCredentials())) return { kind: 'NEED_KEY' };

    return enqueue(async () => {
        const cfgInput = normalizeBreakoutConfig(rawConfig);
        const symbol = normalizeSymbol(cfgInput.symbol);
        const jobKey = breakoutJobKey(symbol, cfgInput.direction);
        if (!symbol || !jobKey) return { kind: 'REJECTED', message: '심볼을 확인할 수 없습니다' };
        if (!(cfgInput.targetPrice > 0)) return { kind: 'REJECTED', message: '목표 돌파가는 0보다 커야 합니다' };
        if (!(cfgInput.quantity > 0)) return { kind: 'REJECTED', message: '1회 수량은 0보다 커야 합니다' };

        const [info, mode, ticker] = await Promise.all([
            api.symbolInfo(symbol),
            api.positionMode(),
            api.tickerPrice(symbol),
        ]);
        const rules = toSymbolRules(info);
        const qtyCheck = alignEntryQuantity({ quantity: cfgInput.quantity, rules });
        if (!qtyCheck.ok) return { kind: 'REJECTED', message: qtyCheck.reason };

        const startPrice = Number(ticker?.price);
        const sideCheck = resolveBreakoutTriggerSide({
            targetPrice: cfgInput.targetPrice,
            startPrice,
            expectedTriggerMode: rawConfig?.expectedTriggerMode || null,
        });
        if (!sideCheck.ok) return { kind: 'REJECTED', message: sideCheck.reason };

        latestPrices.set(symbol, startPrice);

        const prevJob = jobs.get(jobKey);
        if (prevJob?.activeOrder) {
            await cancelOrdersSafe(symbol, [prevJob.activeOrder], { selfCancelingOrderIds });
        }

        const cfg = normalizeBreakoutConfig({
            ...cfgInput,
            symbol,
            startPrice,
            triggerMode: sideCheck.triggerMode,
        });
        savedConfigs[jobKey] = cfg;

        const job = {
            config: cfg,
            rules,
            positionSide: mode === 'HEDGE' ? cfg.direction : 'BOTH',
            alignedQty: qtyCheck.quantity,
            activeOrder: null,
            placing: false,
            startedAt: Date.now(),
        };
        jobs.set(jobKey, job);
        const modeLabel = cfg.triggerMode === 'ABOVE' ? '이상(≥)' : '이하(≤)';
        setJobStatus(
            symbol,
            `${symbol} ${cfg.direction} ${cfg.targetPrice} ${modeLabel} 돌파 감시 시작 (${qtyCheck.quantity} · 이탈 ${cfg.cancelGapUsd}$ 취소)`,
            job,
        );
        await persistState();
        await watchService.syncStreams();
        syncBackupTimer();
        notifyUi({ force: true });

        return {
            kind: 'BREAKOUT_STARTED',
            status: status(symbol),
        };
    });
}

export async function updateConfig(rawConfig = {}) {
    await ensureReady();
    return enqueue(async () => {
        const cfgInput = normalizeBreakoutConfig(rawConfig);
        const symbol = normalizeSymbol(cfgInput.symbol);
        const jobKey = breakoutJobKey(symbol, cfgInput.direction);
        if (!symbol || !jobKey) return { kind: 'REJECTED', message: '심볼을 확인할 수 없습니다' };

        const job = jobs.get(jobKey);
        if (!job) {
            savedConfigs[jobKey] = cfgInput;
            await persistState();
            return { kind: 'BREAKOUT_CONFIG_UPDATED', status: status(symbol) };
        }

        if (job.activeOrder) {
            const nextCfg = {
                ...job.config,
                cancelGapUsd: cfgInput.cancelGapUsd,
            };
            job.config = nextCfg;
            savedConfigs[jobKey] = nextCfg;
            setJobStatus(symbol, `${symbol} ${nextCfg.direction} 추격 중 이탈 취소폭 변경 (${nextCfg.cancelGapUsd}$)`, job);
            await persistState();
            notifyUi({ force: true });
            const curTick = latestPrices.get(symbol);
            const postCheck = shouldCancelBreakoutOrder({
                direction: nextCfg.direction,
                targetPrice: nextCfg.targetPrice,
                cancelGapUsd: nextCfg.cancelGapUsd,
                refPrice: curTick,
            });
            if (postCheck.cancel) {
                await chaseHelper.abortForKey(jobKey, curTick, postCheck.reason);
            }
            return { kind: 'BREAKOUT_CONFIG_UPDATED', status: status(symbol) };
        }

        if (!(cfgInput.targetPrice > 0)) return { kind: 'REJECTED', message: '목표 돌파가는 0보다 커야 합니다' };
        if (!(cfgInput.quantity > 0)) return { kind: 'REJECTED', message: '1회 수량은 0보다 커야 합니다' };

        const qtyCheck = alignEntryQuantity({ quantity: cfgInput.quantity, rules: job.rules });
        if (!qtyCheck.ok) return { kind: 'REJECTED', message: qtyCheck.reason };

        const ticker = await api.tickerPrice(symbol).catch(() => null);
        const livePrice = Number(ticker?.price) > 0 ? Number(ticker.price) : (latestPrices.get(symbol) || 0);
        if (!(livePrice > 0)) return { kind: 'REJECTED', message: `${symbol} 현재가를 조회할 수 없습니다` };
        latestPrices.set(symbol, livePrice);

        const sideCheck = resolveBreakoutTriggerSide({
            targetPrice: cfgInput.targetPrice,
            startPrice: livePrice,
            expectedTriggerMode: rawConfig?.expectedTriggerMode || null,
        });
        if (!sideCheck.ok) return { kind: 'REJECTED', message: sideCheck.reason };

        const nextCfg = normalizeBreakoutConfig({
            ...cfgInput,
            symbol,
            startPrice: livePrice,
            triggerMode: sideCheck.triggerMode,
        });
        job.config = nextCfg;
        job.alignedQty = qtyCheck.quantity;
        job.positionSide = job.positionSide === 'BOTH' ? 'BOTH' : nextCfg.direction;
        savedConfigs[jobKey] = nextCfg;

        const modeLabel = nextCfg.triggerMode === 'ABOVE' ? '이상(≥)' : '이하(≤)';
        setJobStatus(
            symbol,
            `${symbol} ${nextCfg.direction} 돌파 설정 변경 (${nextCfg.targetPrice} ${modeLabel} · ${qtyCheck.quantity} · 이탈 ${nextCfg.cancelGapUsd}$)`,
            job,
        );
        await persistState();
        notifyUi({ force: true });

        return {
            kind: 'BREAKOUT_CONFIG_UPDATED',
            status: status(symbol),
        };
    });
}

export async function stop({ symbol, direction = null } = {}) {
    await ensureReady();
    const cleanSymbol = normalizeSymbol(symbol);
    if (!cleanSymbol) return { kind: 'REJECTED', message: '심볼을 확인할 수 없습니다' };

    return enqueue(async () => {
        const targets = direction
            ? [breakoutJobKey(cleanSymbol, direction)].filter((k) => jobs.has(k))
            : [...jobs.keys()].filter((k) => jobs.get(k)?.config?.symbol === cleanSymbol);
        if (!targets.length) {
            return { kind: 'REJECTED', message: '실행 중인 돌파 감시가 없습니다' };
        }

        for (const jobKey of targets) {
            const job = jobs.get(jobKey);
            if (job?.activeOrder) {
                await cancelOrdersSafe(cleanSymbol, [job.activeOrder], { selfCancelingOrderIds });
            }
            finishJob(jobKey, `${cleanSymbol} ${job?.config?.direction || ''} 돌파 감시 정지됨`.trim());
        }
        return {
            kind: 'BREAKOUT_STOPPED',
            status: status(cleanSymbol),
        };
    });
}

export function status(targetSymbol = null) {
    const cleanTarget = normalizeSymbol(targetSymbol);
    const activeJobs = [];
    const currentJobs = { LONG: null, SHORT: null };
    for (const [jobKey, job] of jobs.entries()) {
        const snap = {
            jobKey,
            symbol: job.config.symbol,
            direction: job.config.direction,
            config: { ...job.config },
            positionSide: job.positionSide,
            alignedQty: job.alignedQty,
            lastPrice: latestPrices.get(job.config.symbol) ?? null,
            activeOrder: job.activeOrder ? {
                orderId: job.activeOrder.orderId,
                side: job.activeOrder.side,
                price: job.activeOrder.price,
                origQty: job.activeOrder.origQty,
                executedQty: job.activeOrder.executedQty,
                status: job.activeOrder.status,
            } : null,
            startedAt: job.startedAt,
            lastStatusMessage: job.lastStatusMessage || null,
            lastStatusAt: job.lastStatusAt || null,
        };
        activeJobs.push(snap);
        if (cleanTarget && snap.symbol === cleanTarget) {
            currentJobs[snap.direction] = snap;
        }
    }
    const savedConfigsByDir = cleanTarget
        ? {
            LONG: savedConfigs[breakoutJobKey(cleanTarget, 'LONG')] || null,
            SHORT: savedConfigs[breakoutJobKey(cleanTarget, 'SHORT')] || null,
        }
        : {};
    return {
        activeCount: activeJobs.length,
        activeJobs,
        currentJobs,
        savedConfigsByDir,
        savedConfigs: { ...savedConfigs },
        symbolLastStatus: notifier.getSymbolStatus(cleanTarget),
        lastStatus: notifier.getLastStatus(),
        streams: watchService.streamStates(),
    };
}
