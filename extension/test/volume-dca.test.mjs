import test from 'node:test';
import assert from 'node:assert/strict';

import { toSymbolRules } from '../src/core/filters.js';
import {
    VOL_PREFIX,
    buildMirroredOppositeConfig,
    buildVolOrderParams,
    computeBaselineAvgVolume,
    computeContextExtremum,
    computeMinGapTargetPrice,
    defaultSignalSymbolFor,
    entryHistoryBarLimit,
    evaluateVolumeCandleSignal,
    isManagedVolOrder,
    mirrorVolMoveMode,
    normalizeVolConfig,
    volClientOrderId,
    volJobKey,
} from '../src/core/volume-dca.js';

const BTC_RULES = toSymbolRules({
    symbol: 'BTCUSDC',
    status: 'TRADING',
    orderTypes: ['LIMIT', 'MARKET'],
    timeInForce: ['GTC', 'GTX'],
    filters: [
        { filterType: 'PRICE_FILTER', tickSize: '0.1', minPrice: '1', maxPrice: '1000000' },
        { filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001', maxQty: '100' },
        { filterType: 'MIN_NOTIONAL', notional: '5' },
    ],
});

test('거래량 clientOrderId 와 20봉 기준 평균 거래량 계산 시 현재 봉을 제외한다', () => {
    const id = volClientOrderId(1, 1700000000000);
    assert.equal(id.startsWith(VOL_PREFIX), true);
    assert.equal(isManagedVolOrder({ clientOrderId: id }), true);

    const bars = [];
    for (let i = 1; i <= 25; i += 1) {
        bars.push([i * 60_000, '50000', '50100', '49900', '50010', String(i <= 24 ? 100 : 9999)]);
    }
    const base = computeBaselineAvgVolume(bars, 25 * 60_000, 20);
    assert.equal(base.sampleCount, 20);
    assert.equal(base.avgVolume, 100);
});

test('거래량 배수 및 하락/상승/무관 캔들 변동폭(% / $) 조건을 판정한다', () => {
    const baseConfig = {
        symbol: 'BTCUSDC',
        direction: 'LONG',
        interval: '1m',
        quantity: 0.02,
        maxCount: 5,
        volumeMultiplier: 2.5,
        moveMode: 'DROP',
        moveUnit: 'PCT',
        moveThreshold: 0.3,
        lossOnly: false,
    };

    const dropSpike = { openTime: 1000, open: 50000, close: 49800, volume: 300 }; // -0.4%, 3.0x
    assert.equal(
        evaluateVolumeCandleSignal({
            candle: dropSpike,
            avgVolume: 100,
            sampleCount: 20,
            config: baseConfig,
        }).matched,
        true,
    );

    const riseSpike = { openTime: 1000, open: 50000, close: 50300, volume: 300 }; // +0.6% 상승봉
    assert.equal(
        evaluateVolumeCandleSignal({
            candle: riseSpike,
            avgVolume: 100,
            sampleCount: 20,
            config: baseConfig,
        }).matched,
        false,
    );
    assert.equal(
        evaluateVolumeCandleSignal({
            candle: riseSpike,
            avgVolume: 100,
            sampleCount: 20,
            config: { ...baseConfig, moveMode: 'ANY', moveUnit: 'USD', moveThreshold: 250 },
        }).matched,
        true,
    );

    const weakVol = { openTime: 2000, open: 50000, close: 49500, volume: 200 }; // 2.0x < 2.5x
    assert.equal(
        evaluateVolumeCandleSignal({
            candle: weakVol,
            avgVolume: 100,
            sampleCount: 20,
            config: baseConfig,
        }).matched,
        false,
    );
});

test('동일 봉 1회 제한, 최대 횟수 제한, 손실중 물타기 조건을 정확히 적용한다', () => {
    const candle = { openTime: 1000, open: 50000, close: 49800, volume: 400 };
    const cfg = {
        symbol: 'BTCUSDC',
        direction: 'LONG',
        interval: '1m',
        quantity: 0.02,
        maxCount: 3,
        volumeMultiplier: 2.5,
        moveMode: 'DROP',
        moveUnit: 'PCT',
        moveThreshold: 0.3,
        lossOnly: true,
    };

    // 동일 봉 재발동 차단
    assert.equal(
        evaluateVolumeCandleSignal({
            candle,
            avgVolume: 100,
            sampleCount: 20,
            config: { ...cfg, lossOnly: false },
            triggeredOpenTime: 1000,
        }).matched,
        false,
    );

    // 최대 횟수 도달 차단
    assert.equal(
        evaluateVolumeCandleSignal({
            candle,
            avgVolume: 100,
            sampleCount: 20,
            config: { ...cfg, lossOnly: false },
            executedCount: 3,
        }).matched,
        false,
    );

    // 손실중일 때만 물타기: 포지션 없음(첫 진입) 허용, 수익 중 차단, 손실 중 허용
    assert.equal(
        evaluateVolumeCandleSignal({
            candle,
            avgVolume: 100,
            sampleCount: 20,
            config: cfg,
            position: null,
        }).matched,
        true,
    );
    assert.equal(
        evaluateVolumeCandleSignal({
            candle,
            avgVolume: 100,
            sampleCount: 20,
            config: cfg,
            position: { positionAmt: '0', entryPrice: '0' },
        }).matched,
        true,
    );
    assert.equal(
        evaluateVolumeCandleSignal({
            candle,
            avgVolume: 100,
            sampleCount: 20,
            config: cfg,
            position: { positionAmt: '0.05', entryPrice: '49000' },
        }).matched,
        false,
    );
    assert.equal(
        evaluateVolumeCandleSignal({
            candle,
            avgVolume: 100,
            sampleCount: 20,
            config: cfg,
            position: { positionAmt: '0.05', entryPrice: '50200' },
        }).matched,
        true,
    );
});

test('USDC 주문 심볼은 USDT 기준 심볼을 기본값으로 자동 매핑하고 0 변동폭·방향별 키를 보존한다', () => {
    assert.equal(defaultSignalSymbolFor('BTCUSDC'), 'BTCUSDT');
    assert.equal(defaultSignalSymbolFor('ethusdc'), 'ETHUSDT');
    assert.equal(defaultSignalSymbolFor('BTCUSDT'), 'BTCUSDT');
    assert.equal(volJobKey('btcusdc', 'LONG'), 'BTCUSDC:LONG');
    assert.equal(volJobKey('BTCUSDC', 'short'), 'BTCUSDC:SHORT');
    assert.equal(volJobKey('', 'LONG'), null);

    const withDefaultSignal = normalizeVolConfig({ symbol: 'BTCUSDC', quantity: 0.02 });
    assert.equal(withDefaultSignal.signalSymbol, 'BTCUSDT');
    assert.equal(withDefaultSignal.moveThreshold, 0.1);

    const withZeroMove = normalizeVolConfig({
        symbol: 'BTCUSDC',
        signalSymbol: 'ETHUSDT',
        quantity: 0.02,
        moveThreshold: 0,
        maxCount: 1500,
    });
    assert.equal(withZeroMove.signalSymbol, 'ETHUSDT');
    assert.equal(withZeroMove.moveThreshold, 0);
    assert.equal(withZeroMove.maxCount, 1000);
    assert.equal(normalizeVolConfig({ symbol: 'BTCUSDC', quantity: 0.02, maxCount: 1000 }).maxCount, 1000);
});

test('신호 심볼과 주문 심볼이 다를 때 손실 조건은 주문 심볼 현재가(orderPrice)를 기준으로 판정한다', () => {
    const candle = { openTime: 1000, open: 50000, close: 49900, volume: 400 };
    const cfg = {
        symbol: 'BTCUSDC',
        signalSymbol: 'BTCUSDT',
        direction: 'LONG',
        interval: '1m',
        quantity: 0.02,
        maxCount: 3,
        volumeMultiplier: 2.5,
        moveMode: 'DROP',
        moveUnit: 'PCT',
        moveThreshold: 0.1,
        lossOnly: true,
    };

    // BTCUSDT 캔들은 49900 이지만 BTCUSDC 포지션 평단 49950 대비 BTCUSDC 현재가(orderPrice) 49980 이면 수익 상태 -> 차단
    assert.equal(
        evaluateVolumeCandleSignal({
            candle,
            avgVolume: 100,
            sampleCount: 20,
            config: cfg,
            position: { positionAmt: '0.05', entryPrice: '49950' },
            orderPrice: 49980,
        }).matched,
        false,
    );

    // BTCUSDC 현재가가 49940 으로 손실이면 통과
    assert.equal(
        evaluateVolumeCandleSignal({
            candle,
            avgVolume: 100,
            sampleCount: 20,
            config: cfg,
            position: { positionAmt: '0.05', entryPrice: '49950' },
            orderPrice: 49940,
        }).matched,
        true,
    );
});

test('거래량 분할 진입 주문 파라미터는 GTX Post-Only 로 생성한다', () => {
    const built = buildVolOrderParams({
        symbol: 'BTCUSDC',
        positionSide: 'LONG',
        direction: 'LONG',
        quantity: '0.020',
        price: '49800.0',
        rules: BTC_RULES,
        clientOrderId: volClientOrderId(1),
    });
    assert.equal(built.ok, true);
    assert.equal(built.params.side, 'BUY');
    assert.equal(built.params.timeInForce, 'GTX');
    assert.equal(built.params.positionSide, 'LONG');
});

test('공통 기준봉 수(N), 상위봉 고저 필터, 직전가 최소 갭, 쿨다운을 정확히 판정한다', () => {
    const norm = normalizeVolConfig({
        symbol: 'BTCUSDC',
        baselineBars: 10,
        contextInterval: '15m',
        minGapVal: 0.5,
        minGapUnit: 'PCT',
        cooldownMinutes: 5,
    });
    assert.equal(norm.baselineBars, 10);
    assert.equal(norm.contextBars, 10);
    assert.equal(norm.contextInterval, '15m');
    assert.equal(norm.minGapVal, 0.5);
    assert.equal(norm.cooldownMinutes, 5);
    assert.equal(normalizeVolConfig({ symbol: 'BTCUSDC', baselineBars: 240 }).baselineBars, 240);
    assert.equal(normalizeVolConfig({ symbol: 'BTCUSDC', baselineBars: 240 }).contextBars, 240);
    assert.equal(normalizeVolConfig({ symbol: 'BTCUSDC', baselineBars: 999, contextBars: 999 }).baselineBars, 500);
    assert.equal(normalizeVolConfig({ symbol: 'BTCUSDC', baselineBars: 999, contextBars: 999 }).contextBars, 500);

    const splitCfg = normalizeVolConfig({ symbol: 'BTCUSDC', interval: '1m', baselineBars: 240, contextInterval: '15m', contextBars: 20 });
    assert.equal(splitCfg.baselineBars, 240);
    assert.equal(splitCfg.contextBars, 20);
    assert.equal(entryHistoryBarLimit(splitCfg), 240);
    assert.equal(entryHistoryBarLimit({ symbol: 'BTCUSDC', interval: '1m', baselineBars: 240, contextInterval: '1m', contextBars: 20 }), 240);
    assert.equal(entryHistoryBarLimit({ symbol: 'BTCUSDC', interval: '1m', baselineBars: 20, contextInterval: '1m', contextBars: 120 }), 120);

    const bars = [
        [1000, '50500', '51000', '50000', '50200', '10'],
        [2000, '50200', '50400', '49500', '49800', '10'],
        [3000, '49800', '52000', '48000', '50100', '99'], // excludeOpenTime 제외 대상
    ];
    const extremum = computeContextExtremum(bars, 3000, 10);
    assert.equal(extremum.high, 51000);
    assert.equal(extremum.low, 49500);
    assert.equal(extremum.sampleCount, 2);

    const cfgLong = {
        ...norm,
        direction: 'LONG',
        interval: '1m',
        quantity: 0.02,
        maxCount: 5,
        volumeMultiplier: 2.0,
        moveMode: 'DROP',
        moveUnit: 'PCT',
        moveThreshold: 0.1,
        lossOnly: false,
    };
    const spikeHigh = { openTime: 4000, open: 50000, close: 49900, volume: 300 }; // 15m 저점(49500) 위 -> 차단
    assert.equal(
        evaluateVolumeCandleSignal({
            candle: spikeHigh,
            avgVolume: 100,
            sampleCount: 10,
            contextExtremum: extremum,
            config: cfgLong,
            now: 100_000,
        }).matched,
        false,
    );

    const spikeAtLow = { openTime: 5000, open: 49600, close: 49400, volume: 300 }; // 15m 저점 이하 -> 통과
    assert.equal(
        evaluateVolumeCandleSignal({
            candle: spikeAtLow,
            avgVolume: 100,
            sampleCount: 10,
            contextExtremum: extremum,
            config: cfgLong,
            now: 100_000,
        }).matched,
        true,
    );

    // 쿨다운(5분 = 300,000ms) 미경과 시 차단, 경과 후 체크
    assert.equal(
        evaluateVolumeCandleSignal({
            candle: spikeAtLow,
            avgVolume: 100,
            sampleCount: 10,
            contextExtremum: extremum,
            config: cfgLong,
            lastFillPrice: 50000,
            lastFillAt: 100_000,
            now: 250_000,
        }).matched,
        false,
    );

    // 쿨다운 경과 후에도 직전가(50000) - 0.5% = 49750 보다 낮으므로(49400 <= 49750) 통과
    assert.equal(computeMinGapTargetPrice({ direction: 'LONG', lastFillPrice: 50000, minGapVal: 0.5, minGapUnit: 'PCT' }), 49750);
    assert.equal(
        evaluateVolumeCandleSignal({
            candle: spikeAtLow,
            avgVolume: 100,
            sampleCount: 10,
            contextExtremum: extremum,
            config: cfgLong,
            lastFillPrice: 50000,
            lastFillAt: 100_000,
            now: 400_000,
        }).matched,
        true,
    );

    // 직전가 49500 - 0.5% = 49252.5 인데 현재가 49400 이면 갭 미달 차단
    assert.equal(
        evaluateVolumeCandleSignal({
            candle: spikeAtLow,
            avgVolume: 100,
            sampleCount: 10,
            contextExtremum: extremum,
            config: cfgLong,
            lastFillPrice: 49500,
            lastFillAt: 100_000,
            now: 400_000,
        }).matched,
        false,
    );

    // SHORT 대칭: 15m 고점(51000) 이상 + 직전가(50500) + 500$ = 51000 이상 통과
    const cfgShort = { ...cfgLong, direction: 'SHORT', moveMode: 'RISE', minGapVal: 500, minGapUnit: 'USD' };
    const shortSpike = { openTime: 6000, open: 50900, close: 51100, volume: 300 };
    assert.equal(
        evaluateVolumeCandleSignal({
            candle: shortSpike,
            avgVolume: 100,
            sampleCount: 10,
            contextExtremum: extremum,
            config: cfgShort,
            lastFillPrice: 50500,
            lastFillAt: 100_000,
            now: 400_000,
        }).matched,
        true,
    );

    const splitRejected = evaluateVolumeCandleSignal({
        candle: spikeHigh,
        avgVolume: 100,
        sampleCount: 240,
        contextExtremum: extremum,
        config: { ...cfgLong, baselineBars: 240, contextBars: 20 },
        now: 100_000,
    });
    assert.equal(splitRejected.matched, false);
    assert.match(splitRejected.reason, /15m 20봉 저점 위/);
});

test('롱·숏 조건 동일화 시 양봉·음봉만 대칭 반전하고 무관 및 나머지 조건은 그대로 복제한다', () => {
    assert.equal(mirrorVolMoveMode('DROP'), 'RISE');
    assert.equal(mirrorVolMoveMode('RISE'), 'DROP');
    assert.equal(mirrorVolMoveMode('ANY'), 'ANY');

    const longCfg = {
        symbol: 'BTCUSDC',
        signalSymbol: 'BTCUSDT',
        direction: 'LONG',
        interval: '5m',
        contextInterval: '15m',
        baselineBars: 120,
        contextBars: 20,
        quantity: 0.03,
        maxCount: 8,
        volumeMultiplier: 3.2,
        moveMode: 'DROP',
        moveUnit: 'USD',
        moveThreshold: 150,
        lossOnly: true,
        minGapVal: 0.5,
        minGapUnit: 'PCT',
        cooldownMinutes: 3,
    };
    const mirroredShort = buildMirroredOppositeConfig(longCfg);
    assert.equal(mirroredShort.direction, 'SHORT');
    assert.equal(mirroredShort.moveMode, 'RISE');
    assert.equal(mirroredShort.signalSymbol, 'BTCUSDT');
    assert.equal(mirroredShort.interval, '5m');
    assert.equal(mirroredShort.contextInterval, '15m');
    assert.equal(mirroredShort.baselineBars, 120);
    assert.equal(mirroredShort.contextBars, 20);
    assert.equal(mirroredShort.quantity, 0.03);
    assert.equal(mirroredShort.maxCount, 8);
    assert.equal(mirroredShort.volumeMultiplier, 3.2);
    assert.equal(mirroredShort.moveUnit, 'USD');
    assert.equal(mirroredShort.moveThreshold, 150);
    assert.equal(mirroredShort.lossOnly, true);
    assert.equal(mirroredShort.minGapVal, 0.5);
    assert.equal(mirroredShort.cooldownMinutes, 3);

    const anyBackToLong = buildMirroredOppositeConfig({ ...mirroredShort, moveMode: 'ANY' });
    assert.equal(anyBackToLong.direction, 'LONG');
    assert.equal(anyBackToLong.moveMode, 'ANY');
});
