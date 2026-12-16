// 실시간 시세 캐시(LAST/MARK) 및 키별 평가 예약(중복 디바운스) 공용 허브.

import { STALE_PRICE_MS } from '../core/chase.js';

export function createPriceEvalHub({
    enqueue,
    getKeys,
    shouldEvaluateKey,
    evaluateKey,
    staleMs = STALE_PRICE_MS,
}) {
    const latestPrices = new Map();
    const pendingEvalKeys = new Set();

    function syncFromPositions(list = [], now = Date.now()) {
        for (const pos of list) {
            if (!pos?.symbol || (!pos.lastPrice && !pos.markPrice)) continue;
            latestPrices.set(pos.symbol, {
                ...(latestPrices.get(pos.symbol) || {}),
                ...(pos.lastPrice ? { LAST: pos.lastPrice, lastAt: now } : {}),
                ...(pos.markPrice ? { MARK: pos.markPrice, markAt: now } : {}),
            });
        }
    }

    function readBasis(symbol, basis = 'LAST', now = Date.now()) {
        const bag = latestPrices.get(symbol) || {};
        const normBasis = basis === 'MARK' ? 'MARK' : 'LAST';
        const refPrice = normBasis === 'MARK' ? bag.MARK : bag.LAST;
        const priceAt = normBasis === 'MARK' ? bag.markAt : bag.lastAt;
        const fresh = Boolean(refPrice && priceAt && (now - priceAt <= staleMs));
        return { basis: normBasis, refPrice, priceAt, fresh };
    }

    function scheduleKey(key) {
        if (pendingEvalKeys.has(key)) return;
        pendingEvalKeys.add(key);
        enqueue(async () => {
            pendingEvalKeys.delete(key);
            await evaluateKey(key);
        });
    }

    function handlePriceUpdate(symbol, update, now = Date.now()) {
        const prev = latestPrices.get(symbol) || {};
        latestPrices.set(symbol, {
            ...prev,
            ...update,
            lastAt: update.LAST !== undefined ? now : prev.lastAt,
            markAt: update.MARK !== undefined ? now : prev.markAt,
        });
        const streamBasis = update.LAST !== undefined ? 'LAST' : 'MARK';
        for (const key of getKeys()) {
            if (!shouldEvaluateKey(key, symbol, streamBasis)) continue;
            scheduleKey(key);
        }
    }

    return {
        latestPrices,
        syncFromPositions,
        readBasis,
        scheduleKey,
        handlePriceUpdate,
    };
}
