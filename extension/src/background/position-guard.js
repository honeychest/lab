// 전역 자동매수 최대 포지션 크기($) 설정 저장·공용 가드레일 검사 모듈.

import * as api from './binance.js';
import { createPersistedStore } from './storage-state.js';
import { createUiNotifier } from './strategy-runtime.js';
import {
    computeExposureByKey,
    computeTargetExposureUsd,
    computeTotalExposureUsd,
    evaluateMaxPositionGuard,
    normalizeGlobalGuardConfig,
} from '../core/position-guard.js';

const STORAGE_KEY = 'globalAutoGuardState';
const notifier = createUiNotifier({ throttleMs: 0 });

let config = { maxPositionUsd: 0 };

const store = createPersistedStore(STORAGE_KEY, {
    onLoad: (saved) => {
        config = normalizeGlobalGuardConfig(saved || {});
    },
    getSnapshot: () => config,
});

export function setOnMutated(cb) {
    notifier.setOnMutated(cb);
}

export function ensureReady() {
    return store.ensureReady();
}

export function getConfig() {
    return { ...config };
}

export async function setConfig(raw = {}) {
    await ensureReady();
    config = normalizeGlobalGuardConfig(raw);
    await store.persist();
    notifier.notify({ force: true });
    return { ...config };
}

export function computeExposureFromPositions(positions = [], symbol = null, direction = null, priceMap = null) {
    if (symbol) {
        return computeTargetExposureUsd({ positions, symbol, direction, priceMap });
    }
    return computeTotalExposureUsd(positions, priceMap);
}

export function computeExposureMap(positions = [], priceMap = null) {
    return computeExposureByKey(positions, priceMap);
}

/**
 * 자동매수(거래량 · 물타기 · 회귀 재진입) 발주 직전 개별 코인 · 방향별 노출 상한을 검사한다.
 */
export async function checkAutoBuyGuard({
    positions = null,
    orderSymbol,
    orderDirection = null,
    orderQty,
    orderPrice = null,
    priceMap = null,
} = {}) {
    await ensureReady();
    const maxUsd = config.maxPositionUsd;
    if (!(maxUsd > 0)) {
        return { allowed: true, maxPositionUsd: 0, currentExposureUsd: 0, orderNotionalUsd: 0, projectedExposureUsd: 0, reason: null };
    }

    const cleanSym = String(orderSymbol || '').trim().toUpperCase();
    const needPositions = !Array.isArray(positions);
    const needPrice = !(Number(orderPrice) > 0) && Boolean(cleanSym);

    const [fetchedPositions, fetchedTicker] = await Promise.all([
        needPositions ? api.positionRiskFresh() : Promise.resolve(positions),
        needPrice ? api.tickerPrice(cleanSym).catch(() => null) : Promise.resolve(null),
    ]);

    const resolvedPrice = Number(orderPrice) > 0 ? Number(orderPrice) : Number(fetchedTicker?.price || 0);
    return evaluateMaxPositionGuard({
        maxPositionUsd: maxUsd,
        positions: Array.isArray(fetchedPositions) ? fetchedPositions : [],
        orderSymbol: cleanSym,
        orderDirection,
        orderQty,
        orderPrice: resolvedPrice,
        priceMap,
    });
}
