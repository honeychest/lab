import test from 'node:test';
import assert from 'node:assert/strict';

import {
    computeExposureByKey,
    computeTargetExposureUsd,
    computeTotalExposureUsd,
    evaluateMaxPositionGuard,
    normalizeGlobalGuardConfig,
    positionNotionalUsd,
} from '../src/core/position-guard.js';

test('전역 최대 포지션 설정값을 0 이상의 유한한 값으로 정규화한다', () => {
    assert.deepEqual(normalizeGlobalGuardConfig({}), { maxPositionUsd: 0 });
    assert.deepEqual(normalizeGlobalGuardConfig({ maxPositionUsd: -100 }), { maxPositionUsd: 0 });
    assert.deepEqual(normalizeGlobalGuardConfig({ maxPositionUsd: 50000 }), { maxPositionUsd: 50000 });
});

test('개별 코인 및 롱·숏 방향별로 포지션 노출과 상한 초과 여부를 독립 판정한다', () => {
    const positions = [
        { symbol: 'BTCUSDC', positionSide: 'LONG', positionAmt: '0.45', markPrice: '100000', entryPrice: '98000' }, // BTCUSDC LONG 45,000$
        { symbol: 'BTCUSDC', positionSide: 'SHORT', positionAmt: '-0.10', markPrice: '100000', entryPrice: '99000' }, // BTCUSDC SHORT 10,000$
        { symbol: 'ETHUSDC', positionSide: 'SHORT', positionAmt: '-5', markPrice: '3000', entryPrice: '2900' },     // ETHUSDC SHORT 15,000$
        { symbol: 'SOLUSDC', positionSide: 'LONG', positionAmt: '0', markPrice: '200', entryPrice: '190' },          // 0$
    ];
    assert.equal(positionNotionalUsd(positions[0]), 45000);
    assert.equal(computeTotalExposureUsd(positions), 70000);
    assert.deepEqual(computeExposureByKey(positions), {
        'BTCUSDC:LONG': 45000,
        'BTCUSDC:SHORT': 10000,
        'ETHUSDC:SHORT': 15000,
    });
    assert.equal(computeTargetExposureUsd({ positions, symbol: 'BTCUSDC', direction: 'LONG' }), 45000);
    assert.equal(computeTargetExposureUsd({ positions, symbol: 'BTCUSDC', direction: 'SHORT' }), 10000);
    assert.equal(computeTargetExposureUsd({ positions, symbol: 'ETHUSDC', direction: 'LONG' }), 0);

    // 한도 0 = 제한 없음
    assert.equal(
        evaluateMaxPositionGuard({
            maxPositionUsd: 0,
            positions,
            orderSymbol: 'BTCUSDC',
            orderDirection: 'LONG',
            orderQty: 1,
            orderPrice: 100000,
        }).allowed,
        true,
    );

    // BTCUSDC LONG 45,000 + 4,000 = 49,000 <= 50,000 -> 허용
    const passSameDir = evaluateMaxPositionGuard({
        maxPositionUsd: 50000,
        positions,
        orderSymbol: 'BTCUSDC',
        orderDirection: 'LONG',
        orderQty: 0.04,
        orderPrice: 100000,
    });
    assert.equal(passSameDir.allowed, true);
    assert.equal(passSameDir.currentExposureUsd, 45000);
    assert.equal(passSameDir.orderNotionalUsd, 4000);
    assert.equal(passSameDir.projectedExposureUsd, 49000);

    // BTCUSDC LONG 45,000 + 6,000 = 51,000 > 50,000 -> 차단
    const blockSameDir = evaluateMaxPositionGuard({
        maxPositionUsd: 50000,
        positions,
        orderSymbol: 'BTCUSDC',
        orderDirection: 'LONG',
        orderQty: 0.06,
        orderPrice: 100000,
    });
    assert.equal(blockSameDir.allowed, false);
    assert.equal(blockSameDir.projectedExposureUsd, 51000);
    assert.match(blockSameDir.reason, /BTCUSDC LONG 최대 포지션 한도 초과/);

    // 같은 코인 반대 방향(BTCUSDC SHORT: 10,000)은 LONG 45,000과 무관하게 허용
    const passOppositeDir = evaluateMaxPositionGuard({
        maxPositionUsd: 50000,
        positions,
        orderSymbol: 'BTCUSDC',
        orderDirection: 'SHORT',
        orderQty: 0.35,
        orderPrice: 100000,
    });
    assert.equal(passOppositeDir.allowed, true);
    assert.equal(passOppositeDir.currentExposureUsd, 10000);
    assert.equal(passOppositeDir.projectedExposureUsd, 45000);

    // 다른 코인(ETHUSDC LONG: 0)도 BTC/ETH SHORT와 무관하게 허용
    const passOtherCoin = evaluateMaxPositionGuard({
        maxPositionUsd: 50000,
        positions,
        orderSymbol: 'ETHUSDC',
        orderDirection: 'LONG',
        orderQty: 10,
        orderPrice: 3000,
    });
    assert.equal(passOtherCoin.allowed, true);
    assert.equal(passOtherCoin.currentExposureUsd, 0);
    assert.equal(passOtherCoin.projectedExposureUsd, 30000);
});

test('단방향(BOTH) 포지션도 실제 보유 방향과 일치할 때만 상한에 합산한다', () => {
    const oneWayPositions = [
        { symbol: 'ETHUSDC', positionSide: 'BOTH', positionAmt: '-5', markPrice: '3000' }, // ETHUSDC SHORT 15,000$
    ];
    assert.deepEqual(computeExposureByKey(oneWayPositions), { 'ETHUSDC:SHORT': 15000 });
    assert.equal(
        evaluateMaxPositionGuard({
            maxPositionUsd: 20000,
            positions: oneWayPositions,
            orderSymbol: 'ETHUSDC',
            orderDirection: 'SHORT',
            orderQty: 2,
            orderPrice: 3000,
        }).allowed,
        false,
    );
    assert.equal(
        evaluateMaxPositionGuard({
            maxPositionUsd: 20000,
            positions: oneWayPositions,
            orderSymbol: 'ETHUSDC',
            orderDirection: 'LONG',
            orderQty: 2,
            orderPrice: 3000,
        }).allowed,
        true,
    );
});
