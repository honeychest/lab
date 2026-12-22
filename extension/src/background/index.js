// 메시지 라우팅. content script 는 여기에 요청만 보내고 키는 절대 받지 않는다.

import * as api from './binance.js';
import { positionKeyOf } from '../core/chase.js';
import { toSymbolRules } from '../core/filters.js';
import { isManagedBreakoutTpOrder } from '../core/breakout.js';
import { isManagedStopLossOrder } from '../core/stop-loss.js';
import { autoRuleSchema, isManagedTakeProfitOrder } from '../core/take-profit.js';
import { isCloseOrder, pickPosition, pnlAt } from '../core/watch.js';
import * as D from '../core/decimal.js';
import { decimalsOf, trimDecimalText } from '../core/decimal.js';
import { validateExpectedPnlOrders } from '../core/expected-pnl-validation.js';
import { hasCredentials, saveCredentials, clearCredentials } from './keys.js';
import * as watchService from './watch.js';
import * as autoTp from './auto-tp.js';
import * as autoSl from './auto-sl.js';
import * as autoVol from './auto-vol.js';
import * as autoBreakout from './auto-breakout.js';
import * as manualGtx from './manual-gtx.js';
import * as positionGuard from './position-guard.js';

const POSITION_DISPLAY_CACHE_TTL_MS = 3_000;
const SNAPSHOT_CACHE_TTL_MS = 3_000;
let positionDisplayCache = { at: 0, value: null };
let positionDisplayPending = null;
let autoSnapshotCache = { at: 0, cacheKey: '', value: null };
let autoSnapshotPending = null;
let autoSnapshotPendingKey = '';
let snapshotGeneration = 0;
const panelPorts = new Set();
const dirtyTimers = new Map();

chrome.runtime.onConnect.addListener((port) => {
    if (port?.name !== 'chs-panel') return;
    panelPorts.add(port);
    port.onDisconnect.addListener(() => {
        panelPorts.delete(port);
    });
});

function schedulePanelNotify(kind) {
    if (dirtyTimers.has(kind)) return;
    const timer = setTimeout(() => {
        dirtyTimers.delete(kind);
        for (const port of panelPorts) {
            try { port.postMessage({ kind }); } catch {}
        }
    }, 150);
    dirtyTimers.set(kind, timer);
}

const invalidateSnapshots = () => {
    snapshotGeneration += 1;
    positionDisplayCache = { at: 0, value: null };
    positionDisplayPending = null;
    autoSnapshotCache = { at: 0, cacheKey: '', value: null };
    autoSnapshotPending = null;
    autoSnapshotPendingKey = '';
    schedulePanelNotify('AUTO_DIRTY');
};

const AUTO_STRATEGIES = [autoTp, autoSl, autoVol, autoBreakout, manualGtx, positionGuard];

for (const strategy of AUTO_STRATEGIES) {
    strategy.setOnMutated((strategy === autoVol || strategy === positionGuard)
        ? () => {
            if (strategy === positionGuard) {
                autoVol.clearGuardCooldowns();
            }
            schedulePanelNotify('ACCUM_DIRTY');
            schedulePanelNotify('GTX_DIRTY');
            invalidateSnapshots();
        }
        : () => {
            schedulePanelNotify('GTX_DIRTY');
            invalidateSnapshots();
        });
}
autoBreakout.setOnSettled((posKey) => autoTp.onBreakoutSettled(posKey));

async function ensureAllReady() {
    await watchService.ensureReady();
    await Promise.all(AUTO_STRATEGIES.map((strategy) => strategy.ensureReady()));
    await chrome.storage.local.remove(['autoDcaConfig', 'autoReentryConfig']).catch(() => {});
}

ensureAllReady()
    .then(() => watchService.syncStreams())
    .catch(() => {});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    handle(message, sender)
        .then(sendResponse)
        .catch((error) => sendResponse({ kind: 'FAILED', message: error.message }));
    return true; // 비동기 응답을 끝까지 유지한다.
});

async function handle(message, _sender) {
    try {
        await ensureAllReady();
    } catch (error) {
        return { kind: 'FAILED', message: `확장 초기화 실패: ${error?.message || '알 수 없는 오류'}` };
    }
    switch (message?.kind) {
        case 'LIMITS':
            // 자동규칙 스키마의 원본은 core 모듈이다. 화면이 따로 갖지 않는다.
            return {
                kind: 'LIMITS',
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
        case 'EXPECTED_PNL':
            return expectedPnl(message.orders);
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
        case 'GLOBAL_GUARD_SET': {
            const nextGuard = await positionGuard.setConfig(message);
            const positions = (await hasCredentials()) ? await displayPositions() : null;
            return {
                kind: 'GLOBAL_GUARD_STATUS',
                ...nextGuard,
                exposureUsd: positionGuard.computeExposureFromPositions(positions?.raw || [], message.symbol, message.direction),
                exposureByKey: positionGuard.computeExposureMap(positions?.raw || []),
            };
        }
        case 'ACCUM_SNAPSHOT':
            return buildAccumSnapshot(message);
        case 'VOL_START':
            return autoVol.start(message.config || message, { mirrorOpposite: Boolean(message.mirrorOpposite) });
        case 'VOL_UPDATE_CONFIG':
            return autoVol.updateConfig(message.config || message, { mirrorOpposite: Boolean(message.mirrorOpposite) });
        case 'VOL_STOP':
            return autoVol.stop(message);
        case 'BREAKOUT_START':
            return autoBreakout.start(message.config || message);
        case 'BREAKOUT_UPDATE_CONFIG':
            return autoBreakout.updateConfig(message.config || message);
        case 'BREAKOUT_STOP':
            return autoBreakout.stop(message);
        case 'MANUAL_GTX_SNAPSHOT':
            return buildManualGtxSnapshot(message);
        case 'MANUAL_GTX_PLACE_FIXED':
            return manualGtx.placeFixedOrder(message);
        case 'MANUAL_GTX_PLACE_OFFSET':
            return manualGtx.placeOffsetOrder(message);
        case 'MANUAL_GTX_PLACE_BBO':
            return manualGtx.placeBboOrder(message);
        case 'MANUAL_GTX_STOP':
            return manualGtx.stopChase(message);
        default:
            return { kind: 'FAILED', message: `알 수 없는 요청입니다: ${message?.kind}` };
    }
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
                    positionDisplayCache = { at: 0, value: null };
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

function remainingQuantity(order) {
    try {
        const left = D.fromString(order?.origQty) - D.fromString(order?.executedQty ?? '0');
        return left > 0n ? trimDecimalText(left) : null;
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
        return trimDecimalText(pnlAt({ ...position, sizeAbs: qtyLeft }, order.price));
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
    const targetSymbol = typeof message?.targetSymbol === 'string' && /^[A-Z0-9]{4,20}$/.test(message.targetSymbol)
        ? message.targetSymbol
        : (extraSymbols[0] || null);
    const cacheKey = `${targetSymbol || ''}|${extraSymbols.join(',')}`;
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
    const pending = buildAutoSnapshot(extraSymbols, targetSymbol)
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

async function buildAutoSnapshot(extraSymbols = [], targetSymbol = null) {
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
            hasPosition ? api.markPrice(symbol).catch(() => null) : Promise.resolve(null),
            api.symbolInfo(symbol).catch(() => null),
            hasPosition ? api.openOrders(symbol).catch(() => []) : Promise.resolve([]),
        ]);
        const rules = info ? toSymbolRules(info) : {};
        const tickSize = rules.tickSize;
        const stepSize = rules.stepSize;
        const minQty = rules.minQty;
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
            if (meta.lastPrice) pnlLast = trimDecimalText(pnlAt(pos, meta.lastPrice));
        } catch { pnlLast = null; }
        try {
            if (meta.markPrice) pnlMark = trimDecimalText(pnlAt(pos, meta.markPrice));
        } catch { pnlMark = null; }
        const managedOrders = (meta.orders || [])
            .filter((order) => (
                (pos.positionSide === 'BOTH' || order.positionSide === pos.positionSide)
                && (isManagedTakeProfitOrder(order) || isManagedBreakoutTpOrder(order) || isManagedStopLossOrder(order))
            ))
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
            key: positionKeyOf(pos.symbol, pos.positionSide),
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
    if (hasValidPositions) {
        autoTp.syncSnapshotPositions(enriched);
        autoSl.syncSnapshotPositions(enriched);
    }
    const breakoutTargetSymbol = targetSymbol || extraSymbols[0] || null;
    return {
        kind: 'AUTO_SNAPSHOT',
        targetSymbol: breakoutTargetSymbol,
        positionMode: mode,
        positions: enriched,
        marketMeta: Object.fromEntries([...bySymbol.entries()].map(([symbol, meta]) => [symbol, {
            lastPrice: meta.lastPrice ?? null,
            priceDecimals: meta.priceDecimals ?? null,
            stepDecimals: meta.stepDecimals ?? null,
            tickSize: meta.tickSize ?? null,
            stepSize: meta.stepSize ?? null,
            minQty: meta.minQty ?? null,
        }])),
        autoTpStatus: autoTp.status(),
        autoSlStatus: autoSl.status(),
        autoBreakoutStatus: autoBreakout.status(breakoutTargetSymbol),
        guard: {
            ...positionGuard.getConfig(),
            exposureByKey: positionGuard.computeExposureMap(positions?.raw || []),
        },
        fetchedAt: Date.now(),
    };
}

const symbolPriceCache = new Map();
async function cachedSymbolPrice(symbol) {
    const clean = typeof symbol === 'string' && /^[A-Z0-9]{4,20}$/.test(symbol) ? symbol : null;
    if (!clean) return null;
    const hit = symbolPriceCache.get(clean);
    if (hit && Date.now() - hit.at < SNAPSHOT_CACHE_TTL_MS) return hit.price;
    const ticker = await api.tickerPrice(clean).catch(() => null);
    const price = Number(ticker?.price) > 0 ? Number(ticker.price) : null;
    symbolPriceCache.set(clean, { at: Date.now(), price });
    return price;
}

async function buildAccumSnapshot(message = {}) {
    const hasKey = await hasCredentials();
    const [volContextPreview, symbolPrice, positions] = await Promise.all([
        (message.contextInterval && message.contextInterval !== 'OFF')
            ? autoVol.previewContext({
                signalSymbol: message.signalSymbol,
                interval: message.contextInterval,
                contextBars: message.contextBars ?? message.baselineBars,
            })
            : Promise.resolve(null),
        cachedSymbolPrice(message.symbol),
        hasKey ? displayPositions() : Promise.resolve(null),
    ]);
    return {
        kind: 'ACCUM_SNAPSHOT',
        symbol: message.symbol || null,
        symbolPrice,
        vol: autoVol.status(message.symbol),
        volContextPreview,
        guard: {
            ...positionGuard.getConfig(),
            exposureUsd: positionGuard.computeExposureFromPositions(positions?.raw || [], message.symbol, message.direction),
            exposureByKey: positionGuard.computeExposureMap(positions?.raw || []),
        },
        streams: watchService.streamStates(),
    };
}

async function buildManualGtxSnapshot(message = {}) {
    const hasKey = await hasCredentials();
    const [gtx, positions] = await Promise.all([
        manualGtx.snapshot(message.symbol),
        hasKey ? displayPositions() : Promise.resolve(null),
    ]);
    const symbolPositions = (positions?.items || []).filter((p) => p.symbol === gtx.symbol);
    return {
        kind: 'MANUAL_GTX_SNAPSHOT',
        ...gtx,
        positions: symbolPositions,
    };
}

async function expectedPnl(orders) {
    const validation = validateExpectedPnlOrders(orders);
    if (!validation.ok) return { kind: 'REJECTED', message: validation.message };
    const positions = await displayPositions();
    const list = validation.orders;
    const priceDecimals = new Map(await Promise.all([...new Set(list.map((order) => order.symbol))].map(async (symbol) => {
        try {
            const { tickSize } = toSymbolRules(await api.symbolInfo(symbol));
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
