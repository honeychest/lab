import * as D from './decimal.js';
import { checkLevel, checkSymbolTradable } from './filters.js';
import { makerClosePrice } from './stop-loss.js';
import { buildPrefixedOrderId, hasOrderPrefix, normalizeSymbol } from './chase.js';

export const VOL_PREFIX = 'chs-vol-';
export const VALID_VOL_INTERVALS = ['1m', '5m', '15m'];
export const VALID_VOL_CONTEXT_INTERVALS = ['OFF', '1m', '5m', '15m', '1h'];
export const DEFAULT_VOL_BASELINE_BARS = 20;
export const DEFAULT_VOL_CONTEXT_BARS = 20;
export const DEFAULT_VOL_FLASH_PCT = 1;
export const MAX_VOL_BASELINE_BARS = 500;
export const MAX_VOL_COUNT = 1000;
export const MAX_VOL_STEP_PCT = 500;
const ONE_SCALED = 10n ** BigInt(D.SCALE);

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

export function buildMirroredOppositeConfig(raw = {}, prevOpposite = null) {
    const cfg = normalizeVolConfig(raw);
    const hasPrevOpp = prevOpposite && typeof prevOpposite === 'object';
    const prevOppCfg = hasPrevOpp ? normalizeVolConfig(prevOpposite) : null;
    const preservedQty = prevOppCfg && prevOppCfg.quantity > 0
        ? prevOppCfg.quantity
        : cfg.quantity;
    const hasExplicitOppMaxCount = hasPrevOpp
        && prevOpposite.maxCount !== undefined
        && prevOpposite.maxCount !== null
        && prevOpposite.maxCount !== ''
        && Number.isFinite(Number(prevOpposite.maxCount))
        && Number(prevOpposite.maxCount) >= 1;
    const preservedMaxCount = hasExplicitOppMaxCount
        ? prevOppCfg.maxCount
        : cfg.maxCount;
    const hasExplicitOppStepPct = hasPrevOpp
        && prevOpposite.stepPct !== undefined
        && prevOpposite.stepPct !== null
        && prevOpposite.stepPct !== ''
        && Number.isFinite(Number(prevOpposite.stepPct))
        && Number(prevOpposite.stepPct) >= 0;
    const preservedStepPct = hasExplicitOppStepPct
        ? prevOppCfg.stepPct
        : cfg.stepPct;
    return {
        ...cfg,
        direction: cfg.direction === 'SHORT' ? 'LONG' : 'SHORT',
        moveMode: mirrorVolMoveMode(cfg.moveMode),
        quantity: preservedQty,
        stepPct: preservedStepPct,
        maxCount: preservedMaxCount,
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
    const parsedStepPct = Number(raw.stepPct);
    const stepPct = Number.isFinite(parsedStepPct) ? Math.min(MAX_VOL_STEP_PCT, Math.max(0, parsedStepPct)) : 0;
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
    const rawFlash = raw.flashVal;
    const parsedFlash = (rawFlash === '' || rawFlash === null || rawFlash === undefined)
        ? DEFAULT_VOL_FLASH_PCT
        : Number(rawFlash);
    const flashVal = Number.isFinite(parsedFlash) ? Math.max(0, parsedFlash) : DEFAULT_VOL_FLASH_PCT;
    const flashUnit = String(raw.flashUnit || '').toUpperCase() === 'USD' ? 'USD' : 'PCT';
    const closeOnly = raw.closeOnly === undefined || raw.closeOnly === null ? true : Boolean(raw.closeOnly);
    return {
        symbol,
        signalSymbol,
        direction,
        interval,
        contextInterval,
        baselineBars,
        contextBars,
        quantity,
        stepPct,
        maxCount,
        volumeMultiplier,
        moveMode,
        moveUnit,
        moveThreshold,
        lossOnly,
        minGapVal,
        minGapUnit,
        flashVal,
        flashUnit,
        closeOnly,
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

function checkEntryGuards({
    candle,
    contextExtremum = null,
    config,
    position = null,
    orderPrice = null,
    lastFillPrice = null,
}) {
    const cfg = normalizeVolConfig(config);
    const close = Number(candle?.close);

    if (cfg.contextInterval !== 'OFF') {
        const targetLevel = cfg.direction === 'LONG' ? Number(contextExtremum?.low) : Number(contextExtremum?.high);
        if (!(contextExtremum?.sampleCount > 0) || !Number.isFinite(targetLevel) || !(targetLevel > 0)) {
            return { ok: false, reason: `기준봉(${cfg.contextInterval}) 고저 로딩 중` };
        }
        if (cfg.direction === 'LONG' && close > targetLevel) {
            return { ok: false, reason: `${cfg.contextInterval} ${cfg.contextBars}봉 저점 위 (${close} > ${targetLevel})` };
        }
        if (cfg.direction === 'SHORT' && close < targetLevel) {
            return { ok: false, reason: `${cfg.contextInterval} ${cfg.contextBars}봉 고점 아래 (${close} < ${targetLevel})` };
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
                return { ok: false, reason: '진입가 확인 대기 중' };
            }
            const delta = cfg.direction === 'LONG' ? (refPrice - entryPrice) : (entryPrice - refPrice);
            const pnlUsd = delta * sizeAbs;
            if (!Number.isFinite(pnlUsd) || pnlUsd >= 0) {
                return { ok: false, reason: `손실 상태 아님 (PnL ${Number.isFinite(pnlUsd) ? pnlUsd.toFixed(2) : '?'}$)` };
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
            return { ok: false, reason: `직전가 갭 미달 (${refPrice} > ${Number(gapTarget.toFixed(2))})` };
        }
        if (cfg.direction === 'SHORT' && refPrice < gapTarget) {
            return { ok: false, reason: `직전가 갭 미달 (${refPrice} < ${Number(gapTarget.toFixed(2))})` };
        }
    }

    return { ok: true, refPrice };
}

function checkCandleMove({ moveMode, unit, threshold, metrics }) {
    const magnitude = unit === 'USD' ? metrics.absUsd : metrics.absPct;
    if (moveMode === 'DROP') {
        if (metrics.diff > 0 || (threshold > 0 && metrics.diff >= 0)) {
            return { ok: false, reason: '하락 캔들 아님', magnitude };
        }
        if (magnitude < threshold) {
            return { ok: false, reason: `하락폭 부족 (${magnitude.toFixed(2)} < ${threshold})`, magnitude };
        }
    } else if (moveMode === 'RISE') {
        if (metrics.diff < 0 || (threshold > 0 && metrics.diff <= 0)) {
            return { ok: false, reason: '상승 캔들 아님', magnitude };
        }
        if (magnitude < threshold) {
            return { ok: false, reason: `상승폭 부족 (${magnitude.toFixed(2)} < ${threshold})`, magnitude };
        }
    } else if (threshold > 0 && magnitude < threshold) {
        return { ok: false, reason: `변동폭 부족 (${magnitude.toFixed(2)} < ${threshold})`, magnitude };
    }
    return { ok: true, magnitude };
}

function isStrictlyBetterEntryPrice(direction, candidatePrice, referencePrice) {
    const cur = Number(candidatePrice);
    const ref = Number(referencePrice);
    if (!(cur > 0) || !(ref > 0)) return true;
    return direction === 'SHORT' ? cur > ref : cur < ref;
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
    if (!(sampleCount > 0) || !(avgVolume > 0)) {
        return { matched: false, reason: '기준 거래량 로딩 중', metrics };
    }
    if (metrics.volumeRatio < cfg.volumeMultiplier) {
        return { matched: false, reason: `거래량 부족 (${metrics.volumeRatio.toFixed(2)}x < ${cfg.volumeMultiplier}x)`, metrics };
    }

    const moveCheck = checkCandleMove({
        moveMode: cfg.moveMode,
        unit: cfg.moveUnit,
        threshold: cfg.moveThreshold,
        metrics,
    });
    if (!moveCheck.ok) {
        return { matched: false, reason: moveCheck.reason, metrics };
    }

    const guard = checkEntryGuards({
        candle,
        contextExtremum,
        config: cfg,
        position,
        orderPrice,
        lastFillPrice,
    });
    if (!guard.ok) {
        return { matched: false, reason: guard.reason, metrics };
    }

    return { matched: true, reason: '조건 충족', metrics };
}

/**
 * 피뢰침 즉시(flashVal, 거래량 무관) + closeOnly(봉마감 시 진입) 옵션을 포함해 최종 진입 발동 여부를 판정한다.
 * 같은 봉에서 피뢰침 발동 후 봉 마감 가격이 피뢰침 기준가보다 더 유리하면 최대 2회까지 발동한다.
 */
export function evaluateVolCandleTrigger({
    candle,
    avgVolume,
    sampleCount,
    contextExtremum = null,
    config,
    position = null,
    orderPrice = null,
    executedCount = 0,
    triggeredOpenTime = null,
    signalRefPrice = null,
    flashTriggeredOpenTime = null,
    flashRefPrice = null,
    lastFillPrice = null,
    isClosed = false,
}) {
    const cfg = normalizeVolConfig(config);
    const sig = evaluateVolumeCandleSignal({
        candle,
        avgVolume,
        sampleCount,
        contextExtremum,
        config: cfg,
        position,
        orderPrice,
        executedCount,
        triggeredOpenTime,
        lastFillPrice,
    });
    const openTime = Number(candle?.openTime);
    const open = Number(candle?.open);
    const close = Number(candle?.close);
    const volume = Number(candle?.volume);
    const validCandle = Number.isFinite(openTime) && openTime > 0
        && Number.isFinite(open) && open > 0
        && Number.isFinite(close) && close > 0
        && Number.isFinite(volume);

    if (executedCount >= cfg.maxCount || !validCandle) {
        return { matched: false, kind: null, waitClose: false, reason: sig.reason, metrics: sig.metrics };
    }

    const flashAvailable = cfg.flashVal > 0 && flashTriggeredOpenTime !== openTime;
    const evaluateFlash = () => {
        if (!flashAvailable) return null;
        const flashMove = checkCandleMove({
            moveMode: cfg.moveMode,
            unit: cfg.flashUnit,
            threshold: cfg.flashVal,
            metrics: sig.metrics,
        });
        if (!flashMove.ok) return null;
        if (triggeredOpenTime === openTime && !isStrictlyBetterEntryPrice(cfg.direction, close, signalRefPrice)) {
            return null;
        }
        const guard = checkEntryGuards({
            candle,
            contextExtremum,
            config: cfg,
            position,
            orderPrice,
            lastFillPrice,
        });
        if (!guard.ok) return null;
        const unitSign = cfg.flashUnit === 'USD' ? '$' : '%';
        return {
            matched: true,
            kind: 'FLASH',
            waitClose: false,
            reason: `피뢰침 급변 (${flashMove.magnitude.toFixed(2)}${unitSign}) 즉시 발동`,
            metrics: sig.metrics,
            triggerPrice: close,
        };
    };

    // 봉 진행 중(!isClosed)에는 피뢰침 급변 도달 시 즉시 1차 발동
    if (!isClosed) {
        const flashHit = evaluateFlash();
        if (flashHit) return flashHit;
    }

    if (sig.matched) {
        if (flashTriggeredOpenTime === openTime && !isStrictlyBetterEntryPrice(cfg.direction, close, flashRefPrice)) {
            return {
                matched: false,
                kind: null,
                waitClose: Boolean(cfg.closeOnly && !isClosed),
                reason: `피뢰침(${flashRefPrice}) 대비 유리한 가격 아님`,
                metrics: sig.metrics,
            };
        }
        if (cfg.closeOnly && !isClosed) {
            return {
                matched: false,
                kind: null,
                waitClose: true,
                reason: flashTriggeredOpenTime === openTime
                    ? '피뢰침 1회 체결 · 더 유리 시 봉마감 2차 대기'
                    : '조건 달성 · 봉 마감 대기',
                metrics: sig.metrics,
            };
        }
        return {
            matched: true,
            kind: 'SIGNAL',
            waitClose: false,
            reason: cfg.closeOnly ? '봉 마감 조건 충족' : sig.reason,
            metrics: sig.metrics,
            triggerPrice: close,
        };
    }

    // 봉 마감 순간(isClosed) 일반 조건 미충족(예: 거래량 부족)이어도 피뢰침 기준은 달성됐으면 1회 발동
    if (isClosed) {
        const flashAtClose = evaluateFlash();
        if (flashAtClose) return flashAtClose;
    }

    if (flashTriggeredOpenTime === openTime && cfg.closeOnly && !isClosed) {
        return {
            matched: false,
            kind: null,
            waitClose: true,
            reason: `피뢰침 1회 완료 (${sig.reason})`,
            metrics: sig.metrics,
        };
    }

    return { matched: false, kind: null, waitClose: false, reason: sig.reason, metrics: sig.metrics };
}

/**
 * 즉시 Maker 진입용 최우선 호가(LONG: bid - ticks, SHORT: ask + ticks)를 계산한다.
 */
export function volEntryPrice({ direction, bidPrice, askPrice, rules, tickOffset = 0 }) {
    if (!['LONG', 'SHORT'].includes(direction)) return { ok: false, reason: '방향이 올바르지 않습니다' };
    return makerClosePrice({
        direction: direction === 'LONG' ? 'SHORT' : 'LONG',
        bidPrice,
        askPrice,
        rules,
        tickOffset,
    });
}

/** 입력 수량을 stepSize 배수로 내리고 minQty 이상인지 검증한다. */
export function alignEntryQuantity({ quantity, rules }) {
    if (!rules?.stepSize || !rules?.minQty) return { ok: false, reason: '심볼 수량 규칙이 없습니다' };
    let qty;
    let step;
    let minQty;
    try {
        qty = D.fromString(String(quantity ?? '').trim());
        step = D.fromString(rules.stepSize);
        minQty = D.fromString(rules.minQty);
    } catch {
        return { ok: false, reason: '주문 수량을 읽을 수 없습니다' };
    }
    if (qty <= 0n || step <= 0n) return { ok: false, reason: '주문 수량은 0보다 커야 합니다' };

    const aligned = D.floorToStep(qty, step);
    if (aligned < minQty) {
        return { ok: false, reason: `최소 주문 수량(${rules.minQty}) 미만입니다` };
    }
    return {
        ok: true,
        quantity: D.format(aligned, D.decimalsOf(rules.stepSize)),
    };
}

/**
 * 회차별 선형 증량(+N%)을 적용한 단건 진입 수량을 계산·정렬한다.
 * formula: baseQty * (1 + executedCount * stepPct / 100)
 */
export function computeVolStepQuantity({ baseQty, executedCount = 0, stepPct = 0, rules }) {
    const count = Math.max(0, Math.floor(Number(executedCount) || 0));
    const pctNum = Math.min(MAX_VOL_STEP_PCT, Math.max(0, Number(stepPct) || 0));
    let base;
    let pct;
    try {
        base = D.fromString(String(baseQty ?? '').trim());
        pct = D.fromString(String(pctNum));
    } catch {
        return { ok: false, reason: '주문 수량을 읽을 수 없습니다' };
    }
    if (base <= 0n) return { ok: false, reason: '주문 수량은 0보다 커야 합니다' };

    const multiplier = ONE_SCALED + (BigInt(count) * pct) / 100n;
    const rawScaled = D.mul(base, multiplier);
    const rawQtyStr = D.trimDecimalText(rawScaled, D.SCALE);
    return alignEntryQuantity({ quantity: rawQtyStr, rules });
}

/** 회차별 선형 증량을 반영한 다음 회차 수량 · 잔여 합계 · 완주 총 합계를 계산한다. */
export function computeVolStepTotals({ baseQty, maxCount = 1, executedCount = 0, stepPct = 0, rules = null }) {
    const totalRounds = Math.min(MAX_VOL_COUNT, Math.max(1, Math.round(Number(maxCount) || 1)));
    const done = Math.max(0, Math.min(totalRounds, Math.floor(Number(executedCount) || 0)));
    const pctNum = Math.min(MAX_VOL_STEP_PCT, Math.max(0, Number(stepPct) || 0));
    const baseNum = Math.max(0, Number(baseQty) || 0);
    if (!(baseNum > 0)) {
        return { nextQty: 0, remainQty: 0, totalQty: 0 };
    }

    const roundQtyAt = (idx) => {
        if (rules?.stepSize && rules?.minQty) {
            const aligned = computeVolStepQuantity({ baseQty: baseNum, executedCount: idx, stepPct: pctNum, rules });
            return aligned.ok ? Number(aligned.quantity) : 0;
        }
        return Number((baseNum * (1 + (idx * pctNum) / 100)).toFixed(8));
    };

    let nextQty = 0;
    let remainQty = 0;
    let totalQty = 0;
    for (let i = 0; i < totalRounds; i += 1) {
        const q = roundQtyAt(i);
        totalQty += q;
        if (i >= done) remainQty += q;
        if (i === done) nextQty = q;
    }
    return {
        nextQty: Number(nextQty.toFixed(8)),
        remainQty: Number(remainQty.toFixed(8)),
        totalQty: Number(totalQty.toFixed(8)),
    };
}

/** 거래량 분할 진입용 Post-Only(GTX) LIMIT 주문 파라미터를 생성·검증한다. */
export function buildVolOrderParams({ symbol, positionSide = 'BOTH', direction, quantity, price, rules, clientOrderId = null }) {
    if (!symbol || !['LONG', 'SHORT'].includes(direction)) {
        return { ok: false, reason: '심볼 또는 방향이 올바르지 않습니다' };
    }
    if (!['BOTH', 'LONG', 'SHORT'].includes(positionSide)) {
        return { ok: false, reason: `지원하지 않는 positionSide 입니다: ${positionSide}` };
    }
    const tradableReasons = checkSymbolTradable(rules);
    if (tradableReasons.length) return { ok: false, reason: tradableReasons.join(' / ') };
    if (rules.timeInForce?.length && !rules.timeInForce.includes('GTX')) {
        return { ok: false, reason: '이 심볼은 Post-Only(GTX) 주문을 지원하지 않습니다' };
    }

    let notionalStr;
    try {
        notionalStr = D.trimDecimalText(D.mul(D.fromString(String(price)), D.fromString(String(quantity))), D.SCALE);
    } catch {
        return { ok: false, reason: '주문 가격·수량을 읽을 수 없습니다' };
    }

    const levelReason = checkLevel({ price: String(price), quantity: String(quantity), actualNotional: notionalStr }, rules);
    if (levelReason) return { ok: false, reason: levelReason };

    const orderSide = direction === 'LONG' ? 'BUY' : 'SELL';
    const params = {
        symbol,
        side: orderSide,
        type: 'LIMIT',
        timeInForce: 'GTX',
        quantity: String(quantity),
        price: String(price),
        newClientOrderId: clientOrderId || volClientOrderId(),
    };
    if (positionSide !== 'BOTH') {
        params.positionSide = positionSide;
    }

    return {
        ok: true,
        orderSide,
        params,
    };
}
