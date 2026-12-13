// 메시지 라우팅. content script 는 여기에 요청만 보내고 키는 절대 받지 않는다.

import * as api from './binance.js';
import * as exec from './execution.js';
import { MutexBusyError } from '../core/mutex.js';
import {
    amendmentTraced,
    chaseParamsOf,
    classifyModifyResponse,
    createModifyIdGenerator,
    sameOrder,
    symbolFromPageUrl,
} from '../core/chase.js';
import { isCloseOrder, pickPosition, pnlAt } from '../core/watch.js';
import * as D from '../core/decimal.js';
import {
    buildPlan,
    canonicalOf,
    digestOf,
    MULTIPLIER_MIN,
    MULTIPLIER_MAX,
    MULTIPLIER_STEP,
    LEVEL_MIN,
    LEVEL_MAX,
    RANGE_MAX,
} from '../core/plan.js';
import { toSymbolRules, checkPercentPrice } from '../core/filters.js';
import { decimalsOf } from '../core/decimal.js';
import { availableBalanceForAccount, checkMargin, marginAssetForSymbol } from '../core/margin.js';
import { autoRuleSchema } from '../core/take-profit.js';
import { validateExpectedPnlOrders } from '../core/expected-pnl-validation.js';
import { hasCredentials, saveCredentials, clearCredentials } from './keys.js';
import * as watchService from './watch.js';
import * as autoTp from './auto-tp.js';
import * as autoSl from './auto-sl.js';
import * as autoDca from './auto-dca.js';
import * as autoReentry from './auto-reentry.js';
import * as autoTwap from './auto-twap.js';
import * as autoVol from './auto-vol.js';
import * as candleChase from './candle-chase.js';

const PLAN_PREFIX = 'plan:';
const PLAN_TTL_MS = 5 * 60 * 1000;
const modifyIdGenerator = createModifyIdGenerator();
const POSITION_DISPLAY_CACHE_TTL_MS = 3_000;
const SNAPSHOT_CACHE_TTL_MS = 3_000;
let positionDisplayCache = { at: 0, value: null };
let positionDisplayPending = null;
let autoSnapshotCache = { at: 0, cacheKey: '', value: null };
let autoSnapshotPending = null;
let autoSnapshotPendingKey = '';
let snapshotGeneration = 0;
const candlesCache = new Map();
const candlesPending = new Map();
const panelPorts = new Set();
const portCandleWatch = new Map();
let notifyDirtyTimer = null;
let notifyCandleChaseTimer = null;
let notifyAccumTimer = null;

function setPortCandleWatch(port, symbol, interval) {
    const cleanSymbol = typeof symbol === 'string' && /^[A-Z0-9]{4,20}$/.test(symbol) ? symbol : null;
    const cleanInterval = ['1m', '5m', '15m'].includes(interval) ? interval : '1m';
    const prev = portCandleWatch.get(port);
    if (!cleanSymbol) {
        if (!prev) return;
        portCandleWatch.delete(port);
        watchService.syncStreams().catch(() => {});
        return;
    }
    if (prev && prev.symbol === cleanSymbol && prev.interval === cleanInterval) return;
    portCandleWatch.set(port, { symbol: cleanSymbol, interval: cleanInterval });
    watchService.syncStreams().catch(() => {});
}

watchService.registerStreamConsumer('candle-chart', {
    marketStreams: () => {
        const streams = new Set();
        for (const watch of portCandleWatch.values()) {
            if (watch?.symbol && watch?.interval) {
                streams.add(`${watch.symbol.toLowerCase()}@kline_${watch.interval}`);
            }
        }
        return [...streams];
    },
    onKline: (symbol, kline) => {
        if (!kline?.x) return;
        const sym = String(symbol || kline.s || '').toUpperCase();
        const interval = String(kline.i || '');
        const candle = {
            openTime: Number(kline.t),
            open: String(kline.o),
            high: String(kline.h),
            low: String(kline.l),
            close: String(kline.c),
            closeTime: Number(kline.T),
        };
        const key = `${sym}:${interval}`;
        const cached = candlesCache.get(key);
        if (cached?.value?.candles) {
            const merged = [...cached.value.candles.filter((c) => c.openTime !== candle.openTime), candle]
                .sort((a, b) => a.openTime - b.openTime)
                .slice(-20);
            candlesCache.set(key, {
                at: Date.now(),
                value: { ...cached.value, candles: merged, fetchedAt: Date.now() },
            });
        }
        for (const [port, watch] of portCandleWatch.entries()) {
            if (watch?.symbol === sym && watch?.interval === interval) {
                try { port.postMessage({ kind: 'CANDLE_CLOSED', symbol: sym, interval, candle }); } catch {}
            }
        }
    },
});

chrome.runtime.onConnect.addListener((port) => {
    if (port?.name !== 'chs-panel') return;
    panelPorts.add(port);
    port.onMessage.addListener((msg) => {
        if (msg?.kind === 'CANDLE_WATCH_SET') {
            setPortCandleWatch(port, msg.symbol, msg.interval);
        }
    });
    port.onDisconnect.addListener(() => {
        panelPorts.delete(port);
        if (portCandleWatch.delete(port)) {
            watchService.syncStreams().catch(() => {});
        }
    });
});

function notifyPanelsDirty() {
    if (notifyDirtyTimer !== null) return;
    notifyDirtyTimer = setTimeout(() => {
        notifyDirtyTimer = null;
        for (const port of panelPorts) {
            try { port.postMessage({ kind: 'AUTO_DIRTY' }); } catch {}
        }
    }, 150);
}

const invalidateSnapshots = () => {
    snapshotGeneration += 1;
    positionDisplayCache = { at: 0, value: null };
    positionDisplayPending = null;
    autoSnapshotCache = { at: 0, cacheKey: '', value: null };
    autoSnapshotPending = null;
    autoSnapshotPendingKey = '';
    notifyPanelsDirty();
};

function notifyCandleChaseDirty() {
    if (notifyCandleChaseTimer !== null) return;
    notifyCandleChaseTimer = setTimeout(() => {
        notifyCandleChaseTimer = null;
        for (const port of panelPorts) {
            try { port.postMessage({ kind: 'CANDLE_CHASE_DIRTY' }); } catch {}
        }
    }, 150);
}

function notifyAccumDirty() {
    if (notifyAccumTimer !== null) return;
    notifyAccumTimer = setTimeout(() => {
        notifyAccumTimer = null;
        for (const port of panelPorts) {
            try { port.postMessage({ kind: 'ACCUM_DIRTY' }); } catch {}
        }
    }, 150);
}

autoTp.setOnMutated(invalidateSnapshots);
autoSl.setOnMutated(invalidateSnapshots);
autoDca.setOnMutated(invalidateSnapshots);
autoReentry.setOnMutated(invalidateSnapshots);
autoTwap.setOnMutated(() => {
    notifyAccumDirty();
    invalidateSnapshots();
});
autoVol.setOnMutated(() => {
    notifyAccumDirty();
    invalidateSnapshots();
});
candleChase.setOnMutated(() => {
    notifyCandleChaseDirty();
    invalidateSnapshots();
});

if (chrome.alarms?.onAlarm) {
    chrome.alarms.onAlarm.addListener((alarm) => {
        if (alarm?.name === 'chs-twap-tick') autoTwap.onAlarm();
    });
    chrome.alarms.create('chs-twap-tick', { periodInMinutes: 0.5 });
}

Promise.all([
    autoTp.ensureReady(),
    autoSl.ensureReady(),
    autoDca.ensureReady(),
    autoReentry.ensureReady(),
    autoTwap.ensureReady(),
    autoVol.ensureReady(),
])
    .then(() => {
        candleChase.ensureReady();
        return watchService.syncStreams();
    })
    .catch(() => {});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    handle(message, sender)
        .then(sendResponse)
        .catch((error) => sendResponse({ kind: 'FAILED', message: error.message }));
    return true; // 비동기 응답을 끝까지 유지한다.
});

async function handle(message, sender) {
    try {
        await watchService.ensureReady();
        await autoTp.ensureReady();
        await autoSl.ensureReady();
        await autoDca.ensureReady();
        await autoReentry.ensureReady();
        await autoTwap.ensureReady();
        await autoVol.ensureReady();
        candleChase.ensureReady();
    } catch (error) {
        return { kind: 'FAILED', message: `확장 초기화 실패: ${error?.message || '알 수 없는 오류'}` };
    }
    switch (message?.kind) {
        case 'LIMITS':
            // 경계값·자동규칙 스키마의 원본은 core 모듈이다. 화면이 따로 갖지 않는다.
            return {
                kind: 'LIMITS',
                multiplierMin: MULTIPLIER_MIN,
                multiplierMax: MULTIPLIER_MAX,
                multiplierStep: Number(MULTIPLIER_STEP),
                levelMin: LEVEL_MIN,
                levelMax: LEVEL_MAX,
                rangeMax: RANGE_MAX,
                autoSchema: autoRuleSchema(),
            };
        case 'KEY_STATUS':
            return (await hasCredentials()) ? { kind: 'READY' } : { kind: 'NEED_KEY' };
        case 'SAVE_KEY':
            await saveCredentials(message.apiKey, message.secretKey);
            return { kind: 'READY' };
        case 'OPEN_OPTIONS':
            await chrome.runtime.openOptionsPage();
            return { kind: 'OPENED' };
        case 'CLEAR_KEY':
            await clearCredentials();
            return { kind: 'NEED_KEY' };
        case 'PRICE':
            return currentPrice(message.symbol);
        case 'TICKER':
            return ticker(message.symbol);
        case 'PREVIEW':
            return preview(message.input);
        case 'PLACE':
            return runLocked('place', () => place(message.planId, message.digest));
        case 'RESUME':
            return runLocked('resume', () => resume(message.planId));
        case 'ACCOUNT':
            return account(message.symbol);
        case 'CANCEL_ALL':
            return runLocked('cancel-all', () => cancelAll(message.symbol));
        case 'OPEN_ORDERS_ALL':
            return openOrdersAll();
        case 'EXPECTED_PNL':
            return expectedPnl(message.orders);
        case 'CHASE_ONE':
            return chaseOne(message, sender);
        case 'WATCH_ARM':
            return watchArm(message, sender);
        case 'WATCH_LIST':
            return watchService.listWatches();
        case 'WATCH_DISARM':
            return watchService.disarmWatch(message.id);
        case 'WATCH_STOP_ALL':
            return watchService.stopAll();
        case 'WATCH_REFRESH':
            return watchService.refresh();
        case 'WATCH_RESUME_PREVIEW':
            return watchService.resumePreview(message.ids ?? 'all');
        case 'WATCH_RESUME':
            return watchService.resume(message.ids ?? 'all');
        case 'WATCH_SETTINGS_GET':
            return { kind: 'WATCH_SETTINGS', settings: await watchService.getSettings() };
        case 'WATCH_SETTINGS_SET':
            return { kind: 'WATCH_SETTINGS', settings: await watchService.setSettings(message.settings || {}) };
        case 'AUTO_SNAPSHOT':
            return autoSnapshot(message);
        case 'AUTO_TP_CONFIG_SET':
            return { kind: 'AUTO_TP_STATUS', status: await autoTp.setConfig(message) };
        case 'AUTO_TP_PLACE':
            return autoTp.placeTakeProfitNow(message);
        case 'AUTO_SL_CONFIG_SET':
            return { kind: 'AUTO_SL_STATUS', status: await autoSl.setConfig(message) };
        case 'AUTO_SL_PLACE':
            return autoSl.executeStopLossNow(message);
        case 'AUTO_DCA_CONFIG_SET':
            return { kind: 'AUTO_DCA_STATUS', status: await autoDca.setConfig(message) };
        case 'AUTO_REENTRY_CONFIG_SET':
            return { kind: 'AUTO_REENTRY_STATUS', status: await autoReentry.setConfig(message) };
        case 'CANDLES':
            return candles(message.symbol, message.interval);
        case 'CANDLE_ORDER_PLACE':
            return candleChase.placeCandleOrder(message);
        case 'CANDLE_CHASE_CANCEL':
            return candleChase.cancelCandleChase(message.orderId);
        case 'CANDLE_CHASE_STATUS':
            return { kind: 'CANDLE_CHASE_STATUS', status: candleChase.status() };
        case 'ACCUM_SNAPSHOT':
            return {
                kind: 'ACCUM_SNAPSHOT',
                symbol: message.symbol || null,
                twap: autoTwap.status(message.symbol),
                vol: autoVol.status(message.symbol),
                streams: watchService.streamStates(),
            };
        case 'TWAP_START':
            return autoTwap.start(message.config || message);
        case 'TWAP_STOP':
            return autoTwap.stop(message.symbol);
        case 'VOL_START':
            return autoVol.start(message.config || message);
        case 'VOL_STOP':
            return autoVol.stop(message.symbol);
        default:
            return { kind: 'FAILED', message: `알 수 없는 요청입니다: ${message?.kind}` };
    }
}

async function watchArm(message, sender) {
    return watchService.armWatch(async () => {
        if (
            sender?.id !== chrome.runtime.id
            || sender?.frameId !== 0
            || symbolFromPageUrl(sender?.url) !== message.symbol
        ) {
            return { kind: 'REJECTED', reason: '이 심볼 화면에서만 감시를 켤 수 있습니다' };
        }
        if (!(await hasCredentials())) return { kind: 'REJECTED', reason: 'API 키가 없습니다' };

        const actual = await api.orderById(message.symbol, String(message.orderId));
        const diff = sameOrder(message.expected, actual);
        if (diff.length) return { kind: 'REJECTED', reason: `주문이 바뀌었습니다: ${diff.join(', ')}` };
        const [last, mark] = await Promise.all([
            api.tickerPrice(message.symbol),
            api.premiumIndex(message.symbol),
        ]);
        const position = message.triggers?.pnl
            ? pickPosition(await api.positionRiskFresh(), message.symbol, actual.positionSide)
            : undefined;
        return {
            order: actual,
            triggers: message.triggers,
            position,
            current: { LAST: last?.price, MARK: mark?.markPrice },
            limits: { maxSymbols: 10, maxOrders: 30 },
        };
    });
}

async function runLocked(label, fn) {
    try {
        return await exec.operationLock.run(label, fn);
    } catch (error) {
        if (error instanceof MutexBusyError) {
            return { kind: 'BUSY', message: `다른 작업이 진행 중입니다(${error.label})` };
        }
        throw error;
    }
}

// 기준가 자동 입력용. 공개 호가라 키가 없어도 된다.
async function currentPrice(symbol) {
    const book = await api.bookTicker(symbol);
    return { kind: 'PRICE', symbol, bid: book.bidPrice, ask: book.askPrice };
}

async function ticker(symbol) {
    const [last, mark] = await Promise.all([
        api.tickerPrice(symbol),
        api.premiumIndex(symbol),
    ]);
    return { kind: 'TICKER', symbol, last: last?.price, mark: mark?.markPrice };
}

// 계획을 만든다. 심볼 규칙과 호가는 매번 새로 읽는다.
async function computePlan(input) {
    const info = await api.symbolInfo(input.symbol);
    const rules = toSymbolRules(info);
    const plan = buildPlan(input, rules);
    if (!plan.ok) return { plan, rules };

    // 지정가를 쌓으려던 게 즉시 체결되는 것을 막는다.
    // ticker/price 는 최근 체결가라 호가가 아니므로 bookTicker 를 쓴다.
    const book = await api.bookTicker(input.symbol).catch(() => null);
    if (book) {
        const ask = Number(book.askPrice);
        const bid = Number(book.bidPrice);
        for (const level of plan.levels) {
            if (level.skipReason) continue;
            const price = Number(level.price);
            const crosses = input.side === 'LONG' ? price >= ask : price <= bid;
            if (crosses) level.skipReason = '즉시체결(호가교차)';
        }
    }

    // PERCENT_PRICE 는 마크가 기준이라 별도로 본다.
    const mark = await api.markPrice(input.symbol).catch(() => null);
    if (mark?.markPrice) {
        for (const level of plan.levels) {
            if (level.skipReason) continue;
            const reason = checkPercentPrice(level.price, mark.markPrice, rules, input.side);
            if (reason) level.skipReason = reason;
        }
    }

    recount(plan);
    return { plan, rules };
}

// 즉시체결·PERCENT_PRICE 로 제외가 늘어났으면 합계를 다시 센다.
function recount(plan) {
    const sendable = plan.levels.filter((l) => !l.skipReason);
    plan.totals.sendCount = sendable.length;
    plan.totals.skipCount = plan.levels.length - sendable.length;
    if (plan.totals.skipCount > 0 && !plan.warnings.some((w) => w.includes('제외'))) {
        plan.warnings.push(`${plan.totals.skipCount}건이 제외됩니다`);
    }
}

async function positionMetaOf(symbol, side) {
    const info = await api.symbolInfo(symbol).catch(() => null);
    const symbolMarginAsset = marginAssetForSymbol(symbol, info);
    if (!(await hasCredentials())) {
        return {
            needKey: true,
            positionSide: 'BOTH',
            mode: null,
            leverage: null,
            availableBalance: null,
            marginAsset: symbolMarginAsset,
        };
    }
    const mode = await api.positionMode();
    const positionSide = mode === 'HEDGE' ? (side === 'LONG' ? 'LONG' : 'SHORT') : 'BOTH';

    let leverage = null;
    try {
        const risks = await api.positionRisk(symbol);
        leverage = Array.isArray(risks) && risks.length ? risks[0].leverage : null;
    } catch {
        leverage = null;
    }

    // 지갑 잔고가 아니라 가용 잔고를 쓴다 — 이미 걸어 둔 주문과 포지션이 잡아 둔
    // 증거금이 빠진 값이라, 그걸 써야 이중으로 세지 않는다.
    let availableBalance = null;
    let marginAsset = symbolMarginAsset;
    try {
        const account = await api.futuresAccount();
        const resolved = availableBalanceForAccount(account, symbolMarginAsset);
        availableBalance = resolved.availableBalance;
        marginAsset = resolved.asset;
    } catch {
        availableBalance = null;
    }

    return { needKey: false, positionSide, mode, leverage, availableBalance, marginAsset };
}

function marginOf(plan, position) {
    return checkMargin({
        actualNotional: plan.totals.actualNotional,
        leverage: position.leverage,
        availableBalance: position.availableBalance,
    });
}

async function preview(input) {
    const { plan } = await computePlan(input);
    if (!plan.ok) return { kind: 'INVALID', reasons: plan.reasons };

    const position = await positionMetaOf(input.symbol, input.side);
    const meta = {
        symbol: input.symbol,
        positionSide: position.positionSide,
        timeInForce: 'GTC',
    };
    const digest = await digestOf(canonicalOf(plan, meta));
    const planId = exec.newPlanId();

    await chrome.storage.session.set({
        [PLAN_PREFIX + planId]: { input, meta, digest, at: Date.now() },
    });

    if (position.mode === 'ONE_WAY') {
        plan.warnings.push('단방향 모드입니다 — 반대 포지션이 있으면 이 주문이 그 포지션을 줄입니다');
    }

    const margin = marginOf(plan, position);
    if (margin.kind === 'INSUFFICIENT') {
        plan.warnings.push(
            `증거금이 ${margin.shortfall} ${position.marginAsset} 모자랍니다 (필요 ${margin.required} / 가용 ${margin.available})`,
        );
    }

    return {
        kind: 'PLAN',
        margin,
        planId,
        digest,
        levels: plan.levels,
        totals: plan.totals,
        warnings: plan.warnings,
        positionMode: position.mode,
        positionSide: position.positionSide,
        leverage: position.leverage,
        needKey: position.needKey,
    };
}

async function place(planId, digest) {
    const stored = await chrome.storage.session.get(PLAN_PREFIX + planId);
    const saved = stored[PLAN_PREFIX + planId];
    if (!saved) return { kind: 'STALE', message: '미리보기가 만료됐습니다. 다시 계산해 주세요' };
    if (Date.now() - saved.at > PLAN_TTL_MS) {
        return { kind: 'STALE', message: '미리보기가 만료됐습니다. 다시 계산해 주세요' };
    }
    if (saved.digest !== digest) {
        return { kind: 'STALE', message: '화면의 표와 저장된 계획이 다릅니다. 다시 계산해 주세요' };
    }

    // 전송 직전 재검증. 호가·필터·포지션 모드가 그 사이 바뀌었을 수 있다.
    const { plan } = await computePlan(saved.input);
    if (!plan.ok) return { kind: 'INVALID', reasons: plan.reasons };

    const position = await positionMetaOf(saved.input.symbol, saved.input.side);
    if (position.needKey) return { kind: 'NEED_KEY' };

    const meta = { symbol: saved.input.symbol, positionSide: position.positionSide, timeInForce: 'GTC' };
    const fresh = await digestOf(canonicalOf(plan, meta));
    if (fresh !== digest) {
        return {
            kind: 'STALE',
            message: '조건이 바뀌어 주문 내용이 달라졌습니다. 새 표를 확인해 주세요',
            levels: plan.levels,
            totals: plan.totals,
            warnings: plan.warnings,
        };
    }
    if (!plan.totals.sendCount) {
        return { kind: 'INVALID', reasons: ['전송할 회차가 없습니다'] };
    }

    // 전송 직전에 다시 잰다. 미리보기 이후 다른 주문이 증거금을 잡았을 수 있다.
    const margin = marginOf(plan, position);
    if (margin.kind === 'INSUFFICIENT') {
        return {
            kind: 'INVALID',
            reasons: [
                `증거금이 부족합니다 — 필요 ${margin.required} ${position.marginAsset} / 가용 ${margin.available} ${position.marginAsset} ` +
                    `(${margin.shortfall} 모자람). 총액을 줄이거나 레버리지를 올리세요`,
            ],
        };
    }

    // 이미 전송을 시작한 계획이면 상태를 새로 만들지 않는다.
    // 덮어쓰면 접수된 회차가 PENDING 으로 되돌아가 중복 주문이 된다.
    await exec.ensureState({ planId, plan, meta });
    try {
        return await exec.sendPending(planId);
    } finally {
        api.clearAccountCache();
    }
}

async function resume(planId) {
    const reconciled = await exec.reconcile(planId);
    if (reconciled.kind === 'FAILED') return reconciled;
    if (reconciled.stillUnknown > 0) {
        return { ...reconciled, kind: 'HALTED', reason: '아직 확정하지 못한 회차가 있습니다' };
    }
    return exec.sendPending(planId);
}

async function account(symbol) {
    if (!(await hasCredentials())) return { kind: 'NEED_KEY' };
    const [accountInfo, orders, position] = await Promise.all([
        api.futuresAccount(),
        api.openOrders(symbol),
        positionMetaOf(symbol, 'LONG'),
    ]);
    const targetAsset = position.marginAsset || marginAssetForSymbol(symbol);
    const assetEntry = (accountInfo.assets || []).find((a) => String(a?.asset || '').toUpperCase() === targetAsset);
    return {
        kind: 'ACCOUNT',
        marginAsset: position.marginAsset || targetAsset,
        availableBalance: position.availableBalance ?? assetEntry?.availableBalance ?? '0',
        walletBalance: assetEntry?.walletBalance ?? '0',
        positionMode: position.mode,
        leverage: position.leverage,
        openOrders: (orders || []).map((o) => ({
            orderId: o.orderId,
            clientOrderId: o.clientOrderId,
            side: o.side,
            positionSide: o.positionSide,
            price: o.price,
            quantity: o.origQty,
            status: o.status,
        })),
    };
}

async function openOrdersAll() {
    if (!(await hasCredentials())) return { kind: 'NEED_KEY' };
    const [orders, positions] = await Promise.all([
        api.allOpenOrders(),
        displayPositions(),
    ]);
    const openOrders = orders || [];
    const symbols = [...new Set(openOrders.map((order) => order.symbol))];
    const priceDecimals = new Map(await Promise.all(symbols.map(async (symbol) => {
        try {
            const info = await api.symbolInfo(symbol);
            const tickSize = info.filters?.find((filter) => filter.filterType === 'PRICE_FILTER')?.tickSize;
            if (typeof tickSize !== 'string' || !/^\d+(\.\d+)?$/.test(tickSize)) return [symbol, null];
            return [symbol, decimalsOf(tickSize)];
        } catch {
            return [symbol, null];
        }
    })));
    return {
        kind: 'OPEN_ORDERS',
        positions: positions?.items ?? null,
        orders: openOrders.map((order) => ({
            symbol: order.symbol,
            orderId: order.orderId,
            side: order.side,
            positionSide: order.positionSide,
            type: order.type,
            timeInForce: order.timeInForce,
            reduceOnly: order.reduceOnly,
            price: order.price,
            priceDecimals: priceDecimals.get(order.symbol) ?? null,
            origQty: order.origQty,
            executedQty: order.executedQty,
            status: order.status,
            updateTime: order.updateTime,
            expectedPnl: expectedPnlForOrder(order, positions?.raw ?? null),
        })),
    };
}

async function displayPositions() {
    const now = Date.now();
    if (now - positionDisplayCache.at < POSITION_DISPLAY_CACHE_TTL_MS) return positionDisplayCache.value;
    if (!positionDisplayPending) {
        const gen = snapshotGeneration;
        const pending = api.positionRiskFresh()
            .then((raw) => {
                const list = Array.isArray(raw) ? raw : null;
                const items = list
                    ? list.map((item) => ({
                        position: pickPosition([item], item?.symbol, item?.positionSide),
                        symbol: item?.symbol,
                    })).filter((item) => item.position).map((item) => ({
                        ...item.position,
                        symbol: item.symbol,
                    }))
                    : null;
                const result = { raw: list, items };
                if (gen === snapshotGeneration) {
                    positionDisplayCache = { at: Date.now(), value: result };
                }
                return result;
            })
            .catch(() => {
                if (gen === snapshotGeneration) {
                    positionDisplayCache = { at: Date.now(), value: null };
                }
                return null;
            })
            .finally(() => {
                if (positionDisplayPending === pending) positionDisplayPending = null;
            });
        positionDisplayPending = pending;
    }
    return positionDisplayPending;
}

function decimalText(value) {
    const raw = D.format(value, D.SCALE);
    return raw.includes('.') ? raw.replace(/0+$/, '').replace(/\.$/, '') : raw;
}

function remainingQuantity(order) {
    try {
        const left = D.fromString(order?.origQty) - D.fromString(order?.executedQty ?? '0');
        return left > 0n ? decimalText(left) : null;
    } catch {
        return null;
    }
}

function expectedPnlForOrder(order, positions) {
    if (!isCloseOrder(order) || !Array.isArray(positions)) return null;
    const position = pickPosition(positions, order.symbol, order.positionSide);
    const qtyLeft = remainingQuantity(order);
    if (!position || !qtyLeft) return null;
    try {
        return decimalText(pnlAt({ ...position, sizeAbs: qtyLeft }, order.price));
    } catch {
        return null;
    }
}

async function autoSnapshot(message = {}) {
    if (!(await hasCredentials())) return { kind: 'NEED_KEY' };
    const extraSymbols = [...new Set(
        (Array.isArray(message?.symbols) ? message.symbols : [])
            .filter((s) => typeof s === 'string' && /^[A-Z0-9]{4,20}$/.test(s)),
    )].sort();
    const cacheKey = extraSymbols.join(',');
    if (
        autoSnapshotCache.value
        && autoSnapshotCache.cacheKey === cacheKey
        && Date.now() - autoSnapshotCache.at < SNAPSHOT_CACHE_TTL_MS
    ) {
        return autoSnapshotCache.value;
    }
    if (autoSnapshotPending && autoSnapshotPendingKey === cacheKey) return autoSnapshotPending;
    const gen = snapshotGeneration;
    autoSnapshotPendingKey = cacheKey;
    const pending = buildAutoSnapshot(extraSymbols)
        .then((value) => {
            if (gen === snapshotGeneration) {
                autoSnapshotCache = { at: Date.now(), cacheKey, value };
            }
            return value;
        })
        .finally(() => {
            if (autoSnapshotPending === pending) {
                autoSnapshotPending = null;
                autoSnapshotPendingKey = '';
            }
        });
    autoSnapshotPending = pending;
    return autoSnapshotPending;
}

async function buildAutoSnapshot(extraSymbols = []) {
    const [mode, positions] = await Promise.all([
        api.positionMode(),
        displayPositions(),
    ]);
    const hasValidPositions = Array.isArray(positions?.items);
    const list = hasValidPositions ? positions.items : [];
    const positionSymbols = new Set(list.map((item) => item.symbol));
    const symbols = [...new Set([...positionSymbols, ...extraSymbols])];
    const marketEntries = await Promise.all(symbols.map(async (symbol) => {
        const hasPosition = positionSymbols.has(symbol);
        const [last, mark, info, orders] = await Promise.all([
            api.tickerPrice(symbol).catch(() => null),
            hasPosition ? api.premiumIndex(symbol).catch(() => null) : Promise.resolve(null),
            api.symbolInfo(symbol).catch(() => null),
            hasPosition ? api.openOrders(symbol).catch(() => []) : Promise.resolve([]),
        ]);
        const lotFilter = info?.filters?.find((f) => f.filterType === 'LOT_SIZE');
        const tickSize = info?.filters?.find((f) => f.filterType === 'PRICE_FILTER')?.tickSize;
        const stepSize = lotFilter?.stepSize;
        const minQty = lotFilter?.minQty;
        return [symbol, {
            lastPrice: last?.price ?? null,
            markPrice: mark?.markPrice ?? null,
            priceDecimals: typeof tickSize === 'string' && /^\d+(\.\d+)?$/.test(tickSize) ? decimalsOf(tickSize) : null,
            stepDecimals: typeof stepSize === 'string' && /^\d+(\.\d+)?$/.test(stepSize) ? decimalsOf(stepSize) : null,
            tickSize: tickSize ?? null,
            stepSize: stepSize ?? null,
            minQty: minQty ?? null,
            orders: Array.isArray(orders) ? orders : [],
        }];
    }));
    const bySymbol = new Map(marketEntries);
    const enriched = list.map((pos) => {
        const meta = bySymbol.get(pos.symbol) || {};
        let pnlLast = null;
        let pnlMark = null;
        try {
            if (meta.lastPrice) pnlLast = decimalText(pnlAt(pos, meta.lastPrice));
        } catch { pnlLast = null; }
        try {
            if (meta.markPrice) pnlMark = decimalText(pnlAt(pos, meta.markPrice));
        } catch { pnlMark = null; }
        const managedOrders = (meta.orders || [])
            .filter((order) => {
                if (pos.positionSide !== 'BOTH' && order.positionSide !== pos.positionSide) return false;
                const cid = String(order.clientOrderId || '');
                return cid.startsWith('chs-tp-') || cid.startsWith('chs-sl-') || cid.startsWith('chs-re-') || cid.startsWith('chs-dca-');
            })
            .map((order) => ({
                orderId: order.orderId,
                clientOrderId: order.clientOrderId,
                side: order.side,
                positionSide: order.positionSide,
                price: order.price,
                origQty: order.origQty,
                executedQty: order.executedQty,
                timeInForce: order.timeInForce,
                status: order.status,
            }));
        return {
            key: `${pos.symbol}:${pos.positionSide}`,
            symbol: pos.symbol,
            positionSide: pos.positionSide,
            direction: pos.direction,
            sizeAbs: pos.sizeAbs,
            entryPrice: pos.entryPrice,
            lastPrice: meta.lastPrice ?? null,
            markPrice: meta.markPrice ?? null,
            priceDecimals: meta.priceDecimals ?? null,
            stepDecimals: meta.stepDecimals ?? null,
            tickSize: meta.tickSize ?? null,
            stepSize: meta.stepSize ?? null,
            minQty: meta.minQty ?? null,
            unrealizedPnlLast: pnlLast,
            unrealizedPnlMark: pnlMark,
            managedOrders,
        };
    });
    const snapshotPayload = hasValidPositions ? enriched : null;
    autoTp.syncSnapshotPositions(snapshotPayload);
    autoSl.syncSnapshotPositions(snapshotPayload);
    autoDca.syncSnapshotPositions(snapshotPayload);
    autoReentry.syncSnapshotPositions(snapshotPayload);
    return {
        kind: 'AUTO_SNAPSHOT',
        positionMode: mode,
        positions: enriched,
        marketMeta: Object.fromEntries([...bySymbol.entries()].map(([sym, meta]) => [sym, {
            lastPrice: meta.lastPrice ?? null,
            priceDecimals: meta.priceDecimals ?? null,
            stepDecimals: meta.stepDecimals ?? null,
            tickSize: meta.tickSize ?? null,
            stepSize: meta.stepSize ?? null,
            minQty: meta.minQty ?? null,
        }])),
        autoTpStatus: autoTp.status(),
        autoSlStatus: autoSl.status(),
        autoDcaStatus: autoDca.status(),
        autoReentryStatus: autoReentry.status(),
        fetchedAt: Date.now(),
    };
}

async function candles(symbol, interval = '1m') {
    if (typeof symbol !== 'string' || !/^[A-Z0-9]{4,20}$/.test(symbol)) {
        return { kind: 'FAILED', message: '유효하지 않은 심볼입니다' };
    }
    const safeInterval = ['1m', '5m', '15m'].includes(interval) ? interval : '1m';
    const key = `${symbol}:${safeInterval}`;
    const hit = candlesCache.get(key);
    if (hit && Date.now() - hit.at < SNAPSHOT_CACHE_TTL_MS) {
        return { ...hit.value, chaseStatus: candleChase.status() };
    }
    if (candlesPending.has(key)) return candlesPending.get(key);

    const pending = (async () => {
        const [rawKlines, info] = await Promise.all([
            api.recentKlines(symbol, safeInterval, 21),
            api.symbolInfo(symbol).catch(() => null),
        ]);
        const tickSize = info?.filters?.find((f) => f.filterType === 'PRICE_FILTER')?.tickSize;
        const stepSize = info?.filters?.find((f) => f.filterType === 'LOT_SIZE')?.stepSize;
        const now = Date.now();
        // 아직 마감되지 않은 현재 진행 봉은 제외하고 최근 마감 봉 20개만 돌려준다.
        const items = (Array.isArray(rawKlines) ? rawKlines : [])
            .map((row) => ({
                openTime: Number(row[0]),
                open: String(row[1]),
                high: String(row[2]),
                low: String(row[3]),
                close: String(row[4]),
                closeTime: Number(row[6]),
            }))
            .filter((item) => Number.isFinite(item.closeTime) && item.closeTime <= now)
            .slice(-20);
        const value = {
            kind: 'CANDLES',
            symbol,
            interval: safeInterval,
            candles: items,
            priceDecimals: typeof tickSize === 'string' && /^\d+(\.\d+)?$/.test(tickSize) ? decimalsOf(tickSize) : null,
            stepDecimals: typeof stepSize === 'string' && /^\d+(\.\d+)?$/.test(stepSize) ? decimalsOf(stepSize) : null,
            tickSize: tickSize ?? null,
            stepSize: stepSize ?? null,
            fetchedAt: now,
        };
        candlesCache.set(key, { at: Date.now(), value });
        return { ...value, chaseStatus: candleChase.status() };
    })().finally(() => {
        candlesPending.delete(key);
    });
    candlesPending.set(key, pending);
    return pending;
}

async function expectedPnl(orders) {
    const validation = validateExpectedPnlOrders(orders);
    if (!validation.ok) return { kind: 'REJECTED', message: validation.message };
    const positions = await displayPositions();
    const list = validation.orders;
    const priceDecimals = new Map(await Promise.all([...new Set(list.map((order) => order.symbol))].map(async (symbol) => {
        try {
            const info = await api.symbolInfo(symbol);
            const tickSize = info.filters?.find((filter) => filter.filterType === 'PRICE_FILTER')?.tickSize;
            return [symbol, typeof tickSize === 'string' && /^\d+(\.\d+)?$/.test(tickSize) ? decimalsOf(tickSize) : null];
        } catch {
            return [symbol, null];
        }
    })));
    return {
        kind: 'EXPECTED_PNL',
        orders: list.map((order) => ({
            requestKey: order.requestKey,
            price: order.price,
            priceDecimals: priceDecimals.get(order.symbol) ?? null,
            expectedPnl: expectedPnlForOrder(order, positions?.raw ?? null),
            entryPrice: (() => {
                const position = Array.isArray(positions?.raw)
                    ? pickPosition(positions.raw, order?.symbol, order?.positionSide)
                    : null;
                return position?.entryPrice ?? null;
            })(),
        })),
    };
}

async function chaseOne(message, sender) {
    if (
        sender?.id !== chrome.runtime.id ||
        sender?.frameId !== 0 ||
        symbolFromPageUrl(sender?.url) !== message.symbol
    ) {
        return { kind: 'FORBIDDEN', message: '이 심볼 화면에서만 수정할 수 있습니다' };
    }
    if (!(await hasCredentials())) return { kind: 'NEED_KEY' };

    return runLocked('chase', async () => {
        try {
            const actual = await api.orderById(message.symbol, String(message.orderId));
            const diff = sameOrder(message.expected, actual);
            if (diff.length) return { kind: 'STALE', diff };

            const modifyId = modifyIdGenerator.next(Date.now());
            const params = chaseParamsOf(actual, modifyId);
            if (!params.ok) return { kind: 'INVALID', message: params.reason };

            try {
                const response = await api.modifyOrder(params.params);
                const classified = classifyModifyResponse(params.params, response);
                if (classified.kind === 'MISMATCH') {
                    return { kind: 'UNKNOWN', message: classified.reason };
                }

                let traced = false;
                try {
                    traced = amendmentTraced(await api.orderAmendments(message.symbol, String(message.orderId)), modifyId);
                } catch {
                    // 수정 성공 응답 뒤의 이력 조회 실패는 흔적 미확인으로만 남긴다.
                }
                return {
                    kind: 'CHASED',
                    orderId: actual.orderId,
                    modifyId,
                    before: { price: actual.price },
                    after: { price: classified.price, status: classified.status },
                    traced,
                };
            } catch (error) {
                if (error.kind === 'REJECTED') {
                    return { kind: 'REJECTED', code: error.code, message: error.message };
                }
                if (error.kind === 'RATE_LIMIT') {
                    return { kind: 'RATE_LIMIT', message: error.message };
                }

                try {
                    const amendments = await api.orderAmendments(message.symbol, String(message.orderId));
                    if (amendmentTraced(amendments, modifyId)) {
                        const after = await api.orderById(message.symbol, String(message.orderId));
                        return {
                            kind: 'CHASED',
                            orderId: after.orderId,
                            modifyId,
                            before: { price: actual.price },
                            after: { price: after.price, status: after.status },
                            traced: true,
                            confirmedBy: '조회',
                        };
                    }
                } catch {
                    // 흔적 조회 자체가 실패하면 재전송하지 않고 사용자가 확인하게 한다.
                }
                return { kind: 'UNKNOWN', message: '수정됐는지 확인하지 못했습니다. 바이낸스 화면에서 확인하세요' };
            }
        } finally {
            api.clearAccountCache();
        }
    });
}

async function cancelAll(symbol) {
    if (!(await hasCredentials())) return { kind: 'NEED_KEY' };
    const before = (await api.openOrders(symbol)) || [];
    await api.cancelAllOpenOrders(symbol);
    api.clearAccountCache();
    const after = (await api.openOrders(symbol)) || [];
    // 응답에 취소 건수가 없어서 전후 조회로 센다. 그 사이 체결이 있으면
    // 숫자가 정확하지 않을 수 있어 "확인된 개수" 로 표시한다.
    return { kind: 'CANCELLED', before: before.length, after: after.length };
}
