import test from 'node:test';
import assert from 'node:assert/strict';

import { toSymbolRules } from '../src/core/filters.js';
import {
    VOL_PREFIX,
    DEFAULT_VOL_FLASH_PCT,
    alignEntryQuantity,
    buildMirroredOppositeConfig,
    buildVolOrderParams,
    computeBaselineAvgVolume,
    computeContextExtremum,
    computeMinGapTargetPrice,
    computeVolStepQuantity,
    computeVolStepTotals,
    defaultSignalSymbolFor,
    entryHistoryBarLimit,
    evaluateVolCandleTrigger,
    evaluateVolumeCandleSignal,
    isManagedVolOrder,
    mirrorVolMoveMode,
    normalizeVolConfig,
    volClientOrderId,
    volEntryPrice,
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
    assert.equal(withDefaultSignal.flashVal, DEFAULT_VOL_FLASH_PCT);
    assert.equal(withDefaultSignal.flashUnit, 'PCT');
    assert.equal(withDefaultSignal.closeOnly, true);

    const withZeroMove = normalizeVolConfig({
        symbol: 'BTCUSDC',
        signalSymbol: 'ETHUSDT',
        quantity: 0.02,
        moveThreshold: 0,
        flashVal: 0,
        closeOnly: false,
        maxCount: 1500,
    });
    assert.equal(withZeroMove.signalSymbol, 'ETHUSDT');
    assert.equal(withZeroMove.moveThreshold, 0);
    assert.equal(withZeroMove.flashVal, 0);
    assert.equal(withZeroMove.closeOnly, false);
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

test('거래량 분할 진입 호가·수량 정렬·GTX 파라미터는 헤지 및 단방향 규격을 정확히 생성한다', () => {
    const longEntry = volEntryPrice({
        direction: 'LONG',
        bidPrice: '46500.0',
        askPrice: '46500.5',
        rules: BTC_RULES,
        tickOffset: 1,
    });
    assert.equal(longEntry.ok, true);
    assert.equal(longEntry.price, '46499.9');

    const shortEntry = volEntryPrice({
        direction: 'SHORT',
        bidPrice: '46500.0',
        askPrice: '46500.5',
        rules: BTC_RULES,
        tickOffset: 1,
    });
    assert.equal(shortEntry.ok, true);
    assert.equal(shortEntry.price, '46500.6');

    const aligned = alignEntryQuantity({ quantity: '0.0209', rules: BTC_RULES });
    assert.equal(aligned.ok, true);
    assert.equal(aligned.quantity, '0.020');

    const built = buildVolOrderParams({
        symbol: 'BTCUSDC',
        positionSide: 'LONG',
        direction: 'LONG',
        quantity: aligned.quantity,
        price: '49800.0',
        rules: BTC_RULES,
        clientOrderId: volClientOrderId(1),
    });
    assert.equal(built.ok, true);
    assert.equal(built.params.side, 'BUY');
    assert.equal(built.params.timeInForce, 'GTX');
    assert.equal(built.params.positionSide, 'LONG');
    assert.equal(built.params.reduceOnly, undefined);

    const oneWayShort = buildVolOrderParams({
        symbol: 'BTCUSDC',
        positionSide: 'BOTH',
        direction: 'SHORT',
        quantity: aligned.quantity,
        price: '49800.0',
        rules: BTC_RULES,
        clientOrderId: volClientOrderId(2),
    });
    assert.equal(oneWayShort.ok, true);
    assert.equal(oneWayShort.params.side, 'SELL');
    assert.equal(oneWayShort.params.positionSide, undefined);
});

test('공통 기준봉 수(N), 상위봉 고저 필터, 직전가 최소 갭을 정확히 판정한다', () => {
    const norm = normalizeVolConfig({
        symbol: 'BTCUSDC',
        baselineBars: 10,
        contextInterval: '15m',
        minGapVal: 0.5,
        minGapUnit: 'PCT',
        closeOnly: false,
    });
    assert.equal(norm.baselineBars, 10);
    assert.equal(norm.contextBars, 10);
    assert.equal(norm.contextInterval, '15m');
    assert.equal(norm.minGapVal, 0.5);
    assert.equal(norm.closeOnly, false);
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

    // 직전가(50000) - 0.5% = 49750 보다 낮으므로(49400 <= 49750) 통과
    assert.equal(computeMinGapTargetPrice({ direction: 'LONG', lastFillPrice: 50000, minGapVal: 0.5, minGapUnit: 'PCT' }), 49750);
    assert.equal(
        evaluateVolumeCandleSignal({
            candle: spikeAtLow,
            avgVolume: 100,
            sampleCount: 10,
            contextExtremum: extremum,
            config: cfgLong,
            lastFillPrice: 50000,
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
        }).matched,
        true,
    );

    const splitRejected = evaluateVolumeCandleSignal({
        candle: spikeHigh,
        avgVolume: 100,
        sampleCount: 240,
        contextExtremum: extremum,
        config: { ...cfgLong, baselineBars: 240, contextBars: 20 },
    });
    assert.equal(splitRejected.matched, false);
    assert.match(splitRejected.reason, /15m 20봉 저점 위/);
});

test('롱·숏 조건 동일화 시 양봉·음봉은 대칭 반전하고, 1회 수량·최대 횟수는 기존 반대쪽 값을 보존한다', () => {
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
        stepPct: 25,
        maxCount: 8,
        volumeMultiplier: 3.2,
        moveMode: 'DROP',
        moveUnit: 'USD',
        moveThreshold: 150,
        lossOnly: true,
        minGapVal: 0.5,
        minGapUnit: 'PCT',
        flashVal: 1.5,
        flashUnit: 'PCT',
        closeOnly: true,
    };
    const prevShortCfg = {
        symbol: 'BTCUSDC',
        direction: 'SHORT',
        quantity: 0.01,
        stepPct: 10,
        maxCount: 3,
    };
    const mirroredShort = buildMirroredOppositeConfig(longCfg, prevShortCfg);
    assert.equal(mirroredShort.direction, 'SHORT');
    assert.equal(mirroredShort.moveMode, 'RISE');
    assert.equal(mirroredShort.signalSymbol, 'BTCUSDT');
    assert.equal(mirroredShort.interval, '5m');
    assert.equal(mirroredShort.contextInterval, '15m');
    assert.equal(mirroredShort.baselineBars, 120);
    assert.equal(mirroredShort.contextBars, 20);
    assert.equal(mirroredShort.quantity, 0.01);
    assert.equal(mirroredShort.stepPct, 10);
    assert.equal(mirroredShort.maxCount, 3);
    assert.equal(mirroredShort.volumeMultiplier, 3.2);
    assert.equal(mirroredShort.moveUnit, 'USD');
    assert.equal(mirroredShort.moveThreshold, 150);
    assert.equal(mirroredShort.lossOnly, true);
    assert.equal(mirroredShort.minGapVal, 0.5);
    assert.equal(mirroredShort.flashVal, 1.5);
    assert.equal(mirroredShort.flashUnit, 'PCT');
    assert.equal(mirroredShort.closeOnly, true);

    const freshShort = buildMirroredOppositeConfig(longCfg, null);
    assert.equal(freshShort.quantity, 0.03);
    assert.equal(freshShort.stepPct, 25);
    assert.equal(freshShort.maxCount, 8);

    const anyBackToLong = buildMirroredOppositeConfig({ ...mirroredShort, moveMode: 'ANY', closeOnly: false }, longCfg);
    assert.equal(anyBackToLong.direction, 'LONG');
    assert.equal(anyBackToLong.moveMode, 'ANY');
    assert.equal(anyBackToLong.closeOnly, false);
    assert.equal(anyBackToLong.quantity, 0.03);
    assert.equal(anyBackToLong.stepPct, 25);
    assert.equal(anyBackToLong.maxCount, 8);
});

test('closeOnly(봉마감 시 진입)가 ON이면 진행 중 대기하고 봉 마감 순간에만 발동하며 OFF면 즉시 발동한다', () => {
    const cfg = {
        symbol: 'BTCUSDC',
        direction: 'LONG',
        interval: '1m',
        quantity: 0.02,
        maxCount: 5,
        volumeMultiplier: 3,
        moveMode: 'DROP',
        moveUnit: 'PCT',
        moveThreshold: 0.2,
        flashVal: 1,
        flashUnit: 'PCT',
        closeOnly: true,
    };

    // 진행 중(isClosed: false)에는 조건 충족해도 봉 마감 대기
    const mid = evaluateVolCandleTrigger({
        candle: { openTime: 1000, open: 10000, close: 9970, volume: 350 },
        avgVolume: 100,
        sampleCount: 20,
        config: cfg,
        isClosed: false,
    });
    assert.equal(mid.matched, false);
    assert.equal(mid.waitClose, true);

    // 봉 마감(isClosed: true) 시 -0.6% 바닥 조건 충족이면 진입
    const closedPass = evaluateVolCandleTrigger({
        candle: { openTime: 1000, open: 10000, close: 9940, volume: 500 },
        avgVolume: 100,
        sampleCount: 20,
        config: cfg,
        isClosed: true,
    });
    assert.equal(closedPass.matched, true);
    assert.equal(closedPass.waitClose, false);

    // 봉 마감 시 꼬리 말아올려 변동폭 미달(-0.1%)이면 보류
    const closedMiss = evaluateVolCandleTrigger({
        candle: { openTime: 1000, open: 10000, close: 9990, volume: 500 },
        avgVolume: 100,
        sampleCount: 20,
        config: cfg,
        isClosed: true,
    });
    assert.equal(closedMiss.matched, false);
    assert.equal(closedMiss.waitClose, false);

    // minGap 가드 불통과 시 봉 마감에도 진입하지 않는다
    const closedGapBlocked = evaluateVolCandleTrigger({
        candle: { openTime: 1000, open: 10000, close: 9970, volume: 500 },
        avgVolume: 100,
        sampleCount: 20,
        config: { ...cfg, minGapVal: 0.5, minGapUnit: 'PCT' },
        lastFillPrice: 10000,
        isClosed: true,
    });
    assert.equal(closedGapBlocked.matched, false);

    // closeOnly: false 이면 진행 중(isClosed: false)에도 즉시 발동
    const immediate = evaluateVolCandleTrigger({
        candle: { openTime: 1000, open: 10000, close: 9970, volume: 350 },
        avgVolume: 100,
        sampleCount: 20,
        config: { ...cfg, closeOnly: false },
        isClosed: false,
    });
    assert.equal(immediate.matched, true);
});

test('피뢰침 즉시(1%): 거래량 배수 없이 즉시 1차 발동하고, 봉마감 가격이 더 유리할 때만 2차 발동한다', () => {
    const cfgLong = {
        symbol: 'BTCUSDC',
        direction: 'LONG',
        interval: '1m',
        quantity: 0.02,
        maxCount: 5,
        volumeMultiplier: 3,
        moveMode: 'DROP',
        moveUnit: 'PCT',
        moveThreshold: 0.2,
        flashVal: 1,
        flashUnit: 'PCT',
        closeOnly: true,
    };

    // 1) 거래량 1.2x (< 3x) 상태에서 -1.0% (9900) 피뢰침 도달 -> 거래량 무관 즉시 FLASH 발동!
    const flashHit = evaluateVolCandleTrigger({
        candle: { openTime: 1000, open: 10000, close: 9900, volume: 120 },
        avgVolume: 100,
        sampleCount: 20,
        config: cfgLong,
        isClosed: false,
    });
    assert.equal(flashHit.matched, true);
    assert.equal(flashHit.kind, 'FLASH');

    // 2) 같은 봉 마감 시 반등해 9960 (-0.4%)으로 닫히면 피뢰침가(9900)보다 비싸므로 2차 발동 안 함
    const closeWorse = evaluateVolCandleTrigger({
        candle: { openTime: 1000, open: 10000, close: 9960, volume: 400 },
        avgVolume: 100,
        sampleCount: 20,
        config: cfgLong,
        executedCount: 1,
        flashTriggeredOpenTime: 1000,
        flashRefPrice: 9900,
        lastFillPrice: 9900,
        isClosed: true,
    });
    assert.equal(closeWorse.matched, false);

    // 3) 같은 봉 마감 시 9850 (-1.5%)으로 더 싸게 닫히고 거래량 충족 -> 봉마감 2차 발동!
    const closeBetter = evaluateVolCandleTrigger({
        candle: { openTime: 1000, open: 10000, close: 9850, volume: 400 },
        avgVolume: 100,
        sampleCount: 20,
        config: cfgLong,
        executedCount: 1,
        flashTriggeredOpenTime: 1000,
        flashRefPrice: 9900,
        lastFillPrice: 9900,
        isClosed: true,
    });
    assert.equal(closeBetter.matched, true);
    assert.equal(closeBetter.kind, 'SIGNAL');

    // 4) SHORT 대칭: +1% (10100) 피뢰침 후 10150 마감이면 2차 발동, 10040 마감이면 미발동
    const cfgShort = { ...cfgLong, direction: 'SHORT', moveMode: 'RISE' };
    assert.equal(
        evaluateVolCandleTrigger({
            candle: { openTime: 2000, open: 10000, close: 10150, volume: 400 },
            avgVolume: 100,
            sampleCount: 20,
            config: cfgShort,
            executedCount: 1,
            flashTriggeredOpenTime: 2000,
            flashRefPrice: 10100,
            lastFillPrice: 10100,
            isClosed: true,
        }).matched,
        true,
    );
    assert.equal(
        evaluateVolCandleTrigger({
            candle: { openTime: 2000, open: 10000, close: 10040, volume: 400 },
            avgVolume: 100,
            sampleCount: 20,
            config: cfgShort,
            executedCount: 1,
            flashTriggeredOpenTime: 2000,
            flashRefPrice: 10100,
            lastFillPrice: 10100,
            isClosed: true,
        }).matched,
        false,
    );

    // 5) flashVal: 0 이면 -1% 도 봉 진행 중 피뢰침 발동 안 하고 마감 대기
    const flashDisabled = evaluateVolCandleTrigger({
        candle: { openTime: 3000, open: 10000, close: 9850, volume: 400 },
        avgVolume: 100,
        sampleCount: 20,
        config: { ...cfgLong, flashVal: 0 },
        isClosed: false,
    });
    assert.equal(flashDisabled.matched, false);
    assert.equal(flashDisabled.waitClose, true);
});

test('선형 회차 증량(+N%)은 체결 횟수에 따라 수량을 계산·정렬하고 완주 합계·잔여 합계를 반환한다', () => {
    assert.equal(normalizeVolConfig({ symbol: 'BTCUSDC', quantity: 0.1 }).stepPct, 0);
    assert.equal(normalizeVolConfig({ symbol: 'BTCUSDC', quantity: 0.1, stepPct: -10 }).stepPct, 0);
    assert.equal(normalizeVolConfig({ symbol: 'BTCUSDC', quantity: 0.1, stepPct: 900 }).stepPct, 500);

    // 0.1 * (1 + i * 20%) -> 0.100, 0.120, 0.140, 0.160, 0.180 (합 0.7)
    const expected = ['0.100', '0.120', '0.140', '0.160', '0.180'];
    for (let i = 0; i < expected.length; i += 1) {
        const res = computeVolStepQuantity({ baseQty: 0.1, executedCount: i, stepPct: 20, rules: BTC_RULES });
        assert.equal(res.ok, true);
        assert.equal(res.quantity, expected[i]);
    }

    const plan = computeVolStepTotals({ baseQty: 0.1, maxCount: 5, executedCount: 2, stepPct: 20, rules: BTC_RULES });
    assert.equal(plan.nextQty, 0.14);
    assert.equal(plan.remainQty, 0.48); // 0.14 + 0.16 + 0.18
    assert.equal(plan.totalQty, 0.7);

    // stepSize(0.001) 내림 확인: 0.002 + 10% -> 0.0022 -> 0.002
    const tiny = computeVolStepQuantity({ baseQty: 0.002, executedCount: 1, stepPct: 10, rules: BTC_RULES });
    assert.equal(tiny.ok, true);
    assert.equal(tiny.quantity, '0.002');
});

test('내 방향 무포지션일 때 반대 방향 포지션이 손실 중이면 첫 진입을 보류하고, 수익 중이거나 이미 보유 중이면 허용한다', () => {
    const cfgLong = {
        symbol: 'ETHUSDC',
        signalSymbol: 'ETHUSDT',
        direction: 'LONG',
        interval: '1m',
        baselineBars: 20,
        quantity: 0.1,
        maxCount: 10,
        volumeMultiplier: 2,
        moveMode: 'DROP',
        moveUnit: 'PCT',
        moveThreshold: 0.1,
        flashVal: 1,
        flashUnit: 'PCT',
        closeOnly: true,
        lossOnly: false,
    };
    const candle = { openTime: 1000, open: 2000, close: 1990, volume: 300 };

    // 1) LONG 무포지션 + SHORT 손실 중 (진입 1950, 현재 1990 -> SHORT PnL -40$) -> 보류
    const oppLosingShort = { symbol: 'ETHUSDC', positionSide: 'SHORT', direction: 'SHORT', sizeAbs: '1', entryPrice: '1950' };
    const blocked = evaluateVolCandleTrigger({
        candle,
        avgVolume: 100,
        sampleCount: 20,
        config: cfgLong,
        position: null,
        oppositePosition: oppLosingShort,
        orderPrice: 1990,
        isClosed: true,
    });
    assert.equal(blocked.matched, false);
    assert.match(blocked.reason, /반대\(SHORT\) 손실 중/);

    // 2) 피뢰침 급변(-1%)도 반대 SHORT 손실 중이면 보류 및 사유 표시
    const flashBlocked = evaluateVolCandleTrigger({
        candle: { openTime: 2000, open: 2000, close: 1975, volume: 50 },
        avgVolume: 100,
        sampleCount: 20,
        config: cfgLong,
        position: null,
        oppositePosition: oppLosingShort,
        orderPrice: 1975,
        isClosed: false,
    });
    assert.equal(flashBlocked.matched, false);
    assert.match(flashBlocked.reason, /반대\(SHORT\) 손실 중/);

    // 3) SHORT가 수익 중(진입 2020, 현재 1990 -> SHORT PnL +30$)이면 LONG 첫 진입 허용
    const oppWinningShort = { symbol: 'ETHUSDC', positionSide: 'SHORT', direction: 'SHORT', sizeAbs: '1', entryPrice: '2020' };
    const allowedWin = evaluateVolCandleTrigger({
        candle,
        avgVolume: 100,
        sampleCount: 20,
        config: cfgLong,
        position: null,
        oppositePosition: oppWinningShort,
        orderPrice: 1990,
        isClosed: true,
    });
    assert.equal(allowedWin.matched, true);

    // 4) 이미 LONG 보유 중이면(물타기) 반대 SHORT가 손실 중이어도 허용
    const ownLong = { symbol: 'ETHUSDC', positionSide: 'LONG', direction: 'LONG', sizeAbs: '0.2', entryPrice: '2010' };
    const allowedExisting = evaluateVolCandleTrigger({
        candle,
        avgVolume: 100,
        sampleCount: 20,
        config: cfgLong,
        position: ownLong,
        oppositePosition: oppLosingShort,
        orderPrice: 1990,
        isClosed: true,
    });
    assert.equal(allowedExisting.matched, true);
});
