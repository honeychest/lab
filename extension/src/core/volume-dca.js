import { buildCandleEntryParams, makerEntryPrice } from './candle-order.js';
import { buildPrefixedOrderId, hasOrderPrefix, normalizeSymbol } from './chase.js';

export const VOL_PREFIX = 'chs-vol-';
export const VALID_VOL_INTERVALS = ['1m', '5m', '15m'];
export const VALID_VOL_CONTEXT_INTERVALS = ['OFF', '1m', '5m', '15m', '1h'];
export const DEFAULT_VOL_BASELINE_BARS = 20;
export const DEFAULT_VOL_CONTEXT_BARS = 20;
export const MAX_VOL_BASELINE_BARS = 500;
export const MAX_VOL_COUNT = 1000;

function clampBarCount(value, fallback = DEFAULT_VOL_BASELINE_BARS, max = MAX_VOL_BASELINE_BARS) {
    const parsed = Math.round(Number(value));
    if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
    return Math.min(max, Math.max(1, parsed));
}

export function entryHistoryBarLimit(config = {}) {
    const baseBars = clampBarCount(config?.baselineBars, DEFAULT_VOL_BASELINE_BARS, MAX_VOL_BASELINE_BARS);
    const ctxBars = config?.contextInterval && config.contextInterval !== 'OFF' && config.contextInterval === config.interval
        ? clampBarCount(config?.contextBars ?? baseBars, baseBars, MAX_VOL_BASELINE_BARS)
        : 0;
    return Math.max(baseBars, ctxBars);
}

export function volClientOrderId(seq, now = Date.now()) {
    return buildPrefixedOrderId(VOL_PREFIX, seq, now);
}

export function isManagedVolOrder(order) {
    return hasOrderPrefix(order, VOL_PREFIX);
}

export function volJobKey(symbol, direction) {
    const clean = normalizeSymbol(symbol);
    if (!clean) return null;
    const dir = String(direction || '').toUpperCase() === 'SHORT' ? 'SHORT' : 'LONG';
    return `${clean}:${dir}`;
}

export function mirrorVolMoveMode(moveMode) {
    const upper = String(moveMode || '').toUpperCase();
    if (upper === 'DROP') return 'RISE';
    if (upper === 'RISE') return 'DROP';
    return 'ANY';
}

export function buildMirroredOppositeConfig(raw = {}) {
    const cfg = normalizeVolConfig(raw);
    return {
        ...cfg,
        direction: cfg.direction === 'SHORT' ? 'LONG' : 'SHORT',
        moveMode: mirrorVolMoveMode(cfg.moveMode),
    };
}

export function defaultSignalSymbolFor(symbol) {
    const clean = String(symbol || '').trim().toUpperCase();
    if (!clean) return '';
    if (clean.endsWith('USDC') && clean.length > 4) {
        return `${clean.slice(0, -4)}USDT`;
    }
    return clean;
}

export function normalizeVolConfig(raw = {}) {
    const symbol = String(raw.symbol || '').trim().toUpperCase();
    const signalSymbol = String(raw.signalSymbol || '').trim().toUpperCase() || defaultSignalSymbolFor(symbol);
    const direction = String(raw.direction || '').toUpperCase() === 'SHORT' ? 'SHORT' : 'LONG';
    const interval = VALID_VOL_INTERVALS.includes(raw.interval) ? raw.interval : '1m';
    const rawContext = String(raw.contextInterval || '').trim();
    const normContext = rawContext.toUpperCase() === 'OFF' ? 'OFF' : rawContext.toLowerCase();
    const contextInterval = VALID_VOL_CONTEXT_INTERVALS.includes(normContext) ? normContext : 'OFF';
    const baselineBars = clampBarCount(raw.baselineBars, DEFAULT_VOL_BASELINE_BARS, MAX_VOL_BASELINE_BARS);
    const hasExplicitContextBars = raw.contextBars !== undefined && raw.contextBars !== null && raw.contextBars !== '';
    const contextBars = clampBarCount(hasExplicitContextBars ? raw.contextBars : baselineBars, baselineBars, MAX_VOL_BASELINE_BARS);
    const quantity = Math.max(0, Number(raw.quantity) || 0);
    const maxCount = Math.min(MAX_VOL_COUNT, Math.max(1, Math.round(Number(raw.maxCount) || 1)));
    const volumeMultiplier = Math.max(0.1, Number(raw.volumeMultiplier) || 2.5);
    const rawMoveMode = String(raw.moveMode || '').toUpperCase();
    const moveMode = rawMoveMode === 'ANY' || rawMoveMode === 'RISE' ? rawMoveMode : 'DROP';
    const moveUnit = String(raw.moveUnit || '').toUpperCase() === 'USD' ? 'USD' : 'PCT';
    const rawThreshold = raw.moveThreshold;
    const parsedThreshold = (rawThreshold === '' || rawThreshold === null || rawThreshold === undefined)
        ? 0.1
        : Number(rawThreshold);
    const moveThreshold = Number.isFinite(parsedThreshold) ? Math.max(0, parsedThreshold) : 0.1;
    const lossOnly = Boolean(raw.lossOnly);
    const parsedMinGap = Number(raw.minGapVal);
    const minGapVal = Number.isFinite(parsedMinGap) ? Math.max(0, parsedMinGap) : 0;
    const minGapUnit = String(raw.minGapUnit || '').toUpperCase() === 'USD' ? 'USD' : 'PCT';
    const parsedCooldown = Number(raw.cooldownMinutes);
    const cooldownMinutes = Number.isFinite(parsedCooldown) ? Math.max(0, parsedCooldown) : 0;
    return {
        symbol,
        signalSymbol,
        direction,
        interval,
        contextInterval,
        baselineBars,
        contextBars,
        quantity,
        maxCount,
        volumeMultiplier,
        moveMode,
        moveUnit,
        moveThreshold,
        lossOnly,
        minGapVal,
        minGapUnit,
        cooldownMinutes,
    };
}

function readBarFields(bar) {
    if (Array.isArray(bar)) {
        return {
            openTime: Number(bar[0]),
            high: Number(bar[2]),
            low: Number(bar[3]),
            volume: Number(bar[5]),
        };
    }
    return {
        openTime: Number(bar?.openTime ?? bar?.t),
        high: Number(bar?.high ?? bar?.h),
        low: Number(bar?.low ?? bar?.l),
        volume: Number(bar?.volume ?? bar?.v),
    };
}

export function computeBaselineAvgVolume(klines = [], excludeOpenTime = null, windowSize = DEFAULT_VOL_BASELINE_BARS) {
    if (!Array.isArray(klines) || !klines.length) {
        return { avgVolume: 0, sampleCount: 0 };
    }
    const exclude = Number(excludeOpenTime);
    const samples = [];
    for (const bar of klines) {
        const { openTime, volume } = readBarFields(bar);
        if (!Number.isFinite(openTime) || !Number.isFinite(volume) || volume < 0) continue;
        if (Number.isFinite(exclude) && openTime === exclude) continue;
        samples.push(volume);
    }
    const tail = samples.slice(-Math.max(1, Math.round(Number(windowSize) || DEFAULT_VOL_BASELINE_BARS)));
    if (!tail.length) return { avgVolume: 0, sampleCount: 0 };
    const total = tail.reduce((acc, v) => acc + v, 0);
    return {
        avgVolume: total / tail.length,
        sampleCount: tail.length,
    };
}

export function computeContextExtremum(klines = [], excludeOpenTime = null, windowSize = DEFAULT_VOL_BASELINE_BARS) {
    if (!Array.isArray(klines) || !klines.length) {
        return { high: null, low: null, sampleCount: 0 };
    }
    const exclude = Number(excludeOpenTime);
    const samples = [];
    for (const bar of klines) {
        const { openTime, high, low } = readBarFields(bar);
        if (!Number.isFinite(openTime) || !(high > 0) || !(low > 0)) continue;
        if (Number.isFinite(exclude) && openTime === exclude) continue;
        samples.push({ high, low });
    }
    const tail = samples.slice(-Math.max(1, Math.round(Number(windowSize) || DEFAULT_VOL_BASELINE_BARS)));
    if (!tail.length) return { high: null, low: null, sampleCount: 0 };
    let high = -Infinity;
    let low = Infinity;
    for (const bar of tail) {
        if (bar.high > high) high = bar.high;
        if (bar.low < low) low = bar.low;
    }
    return { high, low, sampleCount: tail.length };
}

export function computeMinGapTargetPrice({ direction, lastFillPrice, minGapVal, minGapUnit = 'PCT' }) {
    const prev = Number(lastFillPrice);
    const gap = Number(minGapVal);
    if (!(prev > 0) || !(gap > 0)) return null;
    const delta = minGapUnit === 'USD' ? gap : prev * (gap / 100);
    if (!(delta > 0)) return null;
    const target = direction === 'SHORT' ? prev + delta : prev - delta;
    return target > 0 ? target : null;
}

export function computeCandleMetrics({ open, close, volume, avgVolume }) {
    const o = Number(open);
    const c = Number(close);
    const v = Math.max(0, Number(volume) || 0);
    const avg = Math.max(0, Number(avgVolume) || 0);
    const diff = Number.isFinite(o) && Number.isFinite(c) ? c - o : 0;
    const absUsd = Math.abs(diff);
    const pct = Number.isFinite(o) && o > 0 && Number.isFinite(c) ? (diff / o) * 100 : 0;
    const absPct = Math.abs(pct);
    const volumeRatio = avg > 0 ? v / avg : 0;
    return { diff, absUsd, pct, absPct, volumeRatio };
}

export function evaluateVolumeCandleSignal({
    candle,
    avgVolume,
    sampleCount,
    contextExtremum = null,
    config,
    position = null,
    orderPrice = null,
    executedCount = 0,
    triggeredOpenTime = null,
    lastFillPrice = null,
    lastFillAt = null,
    now = Date.now(),
}) {
    const cfg = normalizeVolConfig(config);
    const metrics = computeCandleMetrics({
        open: candle?.open,
        close: candle?.close,
        volume: candle?.volume,
        avgVolume,
    });

    if (executedCount >= cfg.maxCount) {
        return { matched: false, reason: '최대 횟수 도달 (포지션 청산 시 0 초기화)', metrics };
    }

    const openTime = Number(candle?.openTime);
    const open = Number(candle?.open);
    const close = Number(candle?.close);
    const volume = Number(candle?.volume);
    if (!Number.isFinite(openTime) || openTime <= 0 || !Number.isFinite(open) || open <= 0 || !Number.isFinite(close) || close <= 0 || !Number.isFinite(volume)) {
        return { matched: false, reason: '유효한 캔들 데이터 대기', metrics };
    }
    if (triggeredOpenTime === openTime) {
        return { matched: false, reason: '동일 캔들 이미 체결됨', metrics };
    }
    if (cfg.cooldownMinutes > 0 && Number(lastFillAt) > 0) {
        const remainMs = Number(lastFillAt) + cfg.cooldownMinutes * 60_000 - now;
        if (remainMs > 0) {
            return { matched: false, reason: `쿨다운 중 (${Math.ceil(remainMs / 1000)}초 남음)`, metrics };
        }
    }
    if (!(sampleCount > 0) || !(avgVolume > 0)) {
        return { matched: false, reason: '기준 거래량 로딩 중', metrics };
    }
    if (metrics.volumeRatio < cfg.volumeMultiplier) {
        return { matched: false, reason: `거래량 부족 (${metrics.volumeRatio.toFixed(2)}x < ${cfg.volumeMultiplier}x)`, metrics };
    }

    const magnitude = cfg.moveUnit === 'USD' ? metrics.absUsd : metrics.absPct;
    if (cfg.moveMode === 'DROP') {
        if (metrics.diff > 0 || (cfg.moveThreshold > 0 && metrics.diff >= 0)) {
            return { matched: false, reason: '하락 캔들 아님', metrics };
        }
        if (magnitude < cfg.moveThreshold) {
            return { matched: false, reason: `하락폭 부족 (${magnitude.toFixed(2)} < ${cfg.moveThreshold})`, metrics };
        }
    } else if (cfg.moveMode === 'RISE') {
        if (metrics.diff < 0 || (cfg.moveThreshold > 0 && metrics.diff <= 0)) {
            return { matched: false, reason: '상승 캔들 아님', metrics };
        }
        if (magnitude < cfg.moveThreshold) {
            return { matched: false, reason: `상승폭 부족 (${magnitude.toFixed(2)} < ${cfg.moveThreshold})`, metrics };
        }
    } else if (cfg.moveThreshold > 0 && magnitude < cfg.moveThreshold) {
        return { matched: false, reason: `변동폭 부족 (${magnitude.toFixed(2)} < ${cfg.moveThreshold})`, metrics };
    }

    if (cfg.contextInterval !== 'OFF') {
        const targetLevel = cfg.direction === 'LONG' ? Number(contextExtremum?.low) : Number(contextExtremum?.high);
        if (!(contextExtremum?.sampleCount > 0) || !Number.isFinite(targetLevel) || !(targetLevel > 0)) {
            return { matched: false, reason: `기준봉(${cfg.contextInterval}) 고저 로딩 중`, metrics };
        }
        if (cfg.direction === 'LONG' && close > targetLevel) {
            return { matched: false, reason: `${cfg.contextInterval} ${cfg.contextBars}봉 저점 위 (${close} > ${targetLevel})`, metrics };
        }
        if (cfg.direction === 'SHORT' && close < targetLevel) {
            return { matched: false, reason: `${cfg.contextInterval} ${cfg.contextBars}봉 고점 아래 (${close} < ${targetLevel})`, metrics };
        }
    }

    const parsedOrderPrice = Number(orderPrice);
    const refPrice = Number.isFinite(parsedOrderPrice) && parsedOrderPrice > 0 ? parsedOrderPrice : close;

    if (cfg.lossOnly) {
        const sizeAbs = Number(position?.sizeAbs ?? Math.abs(Number(position?.positionAmt || 0)));
        const rawDir = position?.direction
            || (Number(position?.positionAmt || 0) > 0 ? 'LONG' : (Number(position?.positionAmt || 0) < 0 ? 'SHORT' : null));
        // 해당 방향 포지션이 없으면 첫 진입을 허용하고, 이미 보유 중일 때만 손실 여부를 검사한다.
        if (sizeAbs > 0 && rawDir === cfg.direction) {
            const entryPrice = Number(position?.entryPrice || 0);
            if (!(entryPrice > 0)) {
                return { matched: false, reason: '진입가 확인 대기 중', metrics };
            }
            const delta = cfg.direction === 'LONG' ? (refPrice - entryPrice) : (entryPrice - refPrice);
            const pnlUsd = delta * sizeAbs;
            if (!Number.isFinite(pnlUsd) || pnlUsd >= 0) {
                return { matched: false, reason: `손실 상태 아님 (PnL ${Number.isFinite(pnlUsd) ? pnlUsd.toFixed(2) : '?'}$)`, metrics };
            }
        }
    }

    const gapTarget = computeMinGapTargetPrice({
        direction: cfg.direction,
        lastFillPrice,
        minGapVal: cfg.minGapVal,
        minGapUnit: cfg.minGapUnit,
    });
    if (gapTarget !== null) {
        if (cfg.direction === 'LONG' && refPrice > gapTarget) {
            return { matched: false, reason: `직전가 갭 미달 (${refPrice} > ${Number(gapTarget.toFixed(2))})`, metrics };
        }
        if (cfg.direction === 'SHORT' && refPrice < gapTarget) {
            return { matched: false, reason: `직전가 갭 미달 (${refPrice} < ${Number(gapTarget.toFixed(2))})`, metrics };
        }
    }

    return { matched: true, reason: '조건 충족', metrics };
}

export { makerEntryPrice as volEntryPrice, buildCandleEntryParams as buildVolOrderParams };
