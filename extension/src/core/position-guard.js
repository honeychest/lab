// 전역 자동매수 최대 포지션 크기($) 계산 및 검증 순수 모듈.
// 네트워크나 크롬 API 를 모른다.

import { normalizeSymbol, resolvePositionDirection } from './chase.js';

function normalizeDirection(direction) {
    const upper = String(direction || '').trim().toUpperCase();
    return (upper === 'LONG' || upper === 'SHORT') ? upper : null;
}

function buildGuardResult({ allowed, currentExposureUsd, orderNotionalUsd, projectedExposureUsd, maxPositionUsd, reason = null }) {
    return {
        allowed,
        currentExposureUsd,
        orderNotionalUsd,
        projectedExposureUsd,
        maxPositionUsd,
        reason,
    };
}

function toPositionList(positions) {
    if (Array.isArray(positions)) return positions;
    if (positions && typeof positions[Symbol.iterator] === 'function') return [...positions];
    return [];
}

function lookupFallbackPrice(priceMap, symbol) {
    if (!priceMap || !symbol) return null;
    return priceMap instanceof Map ? priceMap.get(symbol) : priceMap[symbol];
}

function positionMatchesTarget(position, targetSymbol, targetDirection = null) {
    if (!position) return false;
    const posSym = normalizeSymbol(position.symbol);
    if (!posSym || posSym !== targetSymbol) return false;
    if (!targetDirection) return true;
    return resolvePositionDirection(position) === targetDirection;
}

/** 전역 포지션 상한 설정값을 정규화한다. (0 이하 = 제한 없음) */
export function normalizeGlobalGuardConfig(raw = {}) {
    const parsed = Number(raw?.maxPositionUsd);
    const maxPositionUsd = Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed * 100) / 100 : 0;
    return { maxPositionUsd };
}

/** 포지션 1건의 명목가($)를 계산한다. */
export function positionNotionalUsd(position, fallbackPrice = null) {
    if (!position) return 0;
    const sizeAbs = Math.abs(Number(position.positionAmt ?? position.sizeAbs ?? 0));
    if (!(sizeAbs > 0)) return 0;
    const candidates = [position.markPrice, position.lastPrice, fallbackPrice, position.entryPrice];
    const price = candidates.map((v) => Number(v)).find((v) => Number.isFinite(v) && v > 0);
    if (!(price > 0)) return 0;
    return sizeAbs * price;
}

/** 계좌 내 전체 오픈 포지션 명목가($) 합계를 계산한다. */
export function computeTotalExposureUsd(positions = [], priceMap = null) {
    let total = 0;
    for (const pos of toPositionList(positions)) {
        const sym = normalizeSymbol(pos?.symbol);
        total += positionNotionalUsd(pos, lookupFallbackPrice(priceMap, sym));
    }
    return total;
}

/** 심볼:방향 키별(예: ETHUSDC:LONG) 오픈 포지션 명목가($) 맵을 계산한다. */
export function computeExposureByKey(positions = [], priceMap = null) {
    const byKey = {};
    for (const pos of toPositionList(positions)) {
        const sym = normalizeSymbol(pos?.symbol);
        if (!sym) continue;
        const usd = positionNotionalUsd(pos, lookupFallbackPrice(priceMap, sym));
        if (!(usd > 0)) continue;
        const dir = resolvePositionDirection(pos);
        const key = dir ? `${sym}:${dir}` : sym;
        byKey[key] = (byKey[key] || 0) + usd;
    }
    return byKey;
}

/** 특정 심볼(및 방향)의 현재 오픈 포지션 명목가($) 합계를 계산한다. */
export function computeTargetExposureUsd({ positions = [], symbol = '', direction = null, priceMap = null } = {}) {
    const targetSym = normalizeSymbol(symbol);
    if (!targetSym) return 0;
    const targetDir = normalizeDirection(direction);
    let total = 0;
    for (const pos of toPositionList(positions)) {
        if (!positionMatchesTarget(pos, targetSym, targetDir)) continue;
        total += positionNotionalUsd(pos, lookupFallbackPrice(priceMap, targetSym));
    }
    return total;
}

/**
 * 전역 최대 포지션 크기($) 초과 여부를 개별 코인 · 방향(심볼 + LONG/SHORT) 기준으로 판정한다.
 * @returns {{ allowed: boolean, currentExposureUsd: number, orderNotionalUsd: number, projectedExposureUsd: number, maxPositionUsd: number, reason: string|null }}
 */
export function evaluateMaxPositionGuard({
    maxPositionUsd = 0,
    positions = [],
    orderSymbol = '',
    orderDirection = null,
    orderQty = 0,
    orderPrice = 0,
    priceMap = null,
} = {}) {
    const cfg = normalizeGlobalGuardConfig({ maxPositionUsd });
    const cleanSymbol = normalizeSymbol(orderSymbol);
    const cleanDir = normalizeDirection(orderDirection);
    const currentExposureUsd = cleanSymbol
        ? computeTargetExposureUsd({ positions, symbol: cleanSymbol, direction: cleanDir, priceMap })
        : computeTotalExposureUsd(positions, priceMap);
    const qty = Math.abs(Number(orderQty) || 0);
    const price = Number(orderPrice) || 0;
    const orderNotionalUsd = (qty > 0 && price > 0) ? qty * price : 0;
    const projectedExposureUsd = currentExposureUsd + orderNotionalUsd;

    if (!(cfg.maxPositionUsd > 0)) {
        return buildGuardResult({
            allowed: true,
            currentExposureUsd,
            orderNotionalUsd,
            projectedExposureUsd,
            maxPositionUsd: 0,
        });
    }

    if (projectedExposureUsd > cfg.maxPositionUsd) {
        const projText = Math.round(projectedExposureUsd).toLocaleString('en-US');
        const maxText = Math.round(cfg.maxPositionUsd).toLocaleString('en-US');
        const dirTag = cleanDir ? ` ${cleanDir}` : '';
        const symPrefix = cleanSymbol ? `${cleanSymbol}${dirTag} ` : '';
        return buildGuardResult({
            allowed: false,
            currentExposureUsd,
            orderNotionalUsd,
            projectedExposureUsd,
            maxPositionUsd: cfg.maxPositionUsd,
            reason: `${symPrefix}최대 포지션 한도 초과 (예상 $${projText} > 상한 $${maxText})`,
        });
    }

    return buildGuardResult({
        allowed: true,
        currentExposureUsd,
        orderNotionalUsd,
        projectedExposureUsd,
        maxPositionUsd: cfg.maxPositionUsd,
    });
}
