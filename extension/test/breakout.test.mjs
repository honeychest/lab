import test from 'node:test';
import assert from 'node:assert/strict';

import {
    DEFAULT_CANCEL_GAP_USD,
    adverseBreakoutDistance,
    breakoutClientOrderId,
    breakoutJobKey,
    breakoutTpClientOrderId,
    buildBreakoutTpOrderParams,
    canChaseBreakoutPrice,
    clampBreakoutEntryPrice,
    computeBreakoutTpPrice,
    evaluateBreakoutTrigger,
    isManagedBreakoutOrder,
    isManagedBreakoutTpOrder,
    normalizeBreakoutConfig,
    resolveBreakoutTriggerSide,
    shouldCancelBreakoutOrder,
} from '../src/core/breakout.js';
import { toSymbolRules } from '../src/core/filters.js';
import { isManagedTakeProfitOrder, planTakeProfitAdjustment } from '../src/core/take-profit.js';

test('목표가와 시작가를 비교해 상향·하향 돌파 모드를 자동 판정하고 동일 가격은 거부한다', () => {
    const above = resolveBreakoutTriggerSide({ targetPrice: 1450, startPrice: 1400 });
    assert.equal(above.ok, true);
    assert.equal(above.triggerMode, 'ABOVE');

    const below = resolveBreakoutTriggerSide({ targetPrice: 1350, startPrice: 1400 });
    assert.equal(below.ok, true);
    assert.equal(below.triggerMode, 'BELOW');

    const same = resolveBreakoutTriggerSide({ targetPrice: 1400, startPrice: 1400 });
    assert.equal(same.ok, false);

    const invalid = resolveBreakoutTriggerSide({ targetPrice: 0, startPrice: 1400 });
    assert.equal(invalid.ok, false);

    const crossedAbove = resolveBreakoutTriggerSide({ targetPrice: 1450, startPrice: 1451, expectedTriggerMode: 'ABOVE' });
    assert.equal(crossedAbove.ok, false);

    const crossedBelow = resolveBreakoutTriggerSide({ targetPrice: 1350, startPrice: 1349, expectedTriggerMode: 'BELOW' });
    assert.equal(crossedBelow.ok, false);

    const validExpected = resolveBreakoutTriggerSide({ targetPrice: 1450, startPrice: 1440, expectedTriggerMode: 'ABOVE' });
    assert.equal(validExpected.ok, true);
    assert.equal(validExpected.triggerMode, 'ABOVE');
});

test('normalizeBreakoutConfig 는 기본 이탈 취소폭 100$ 를 적용하고 0 입력은 끄기로 보존한다', () => {
    const def = normalizeBreakoutConfig({ symbol: 'ethusdc', direction: 'LONG', targetPrice: '1450', quantity: '0.1', startPrice: '1400' });
    assert.equal(def.symbol, 'ETHUSDC');
    assert.equal(def.cancelGapUsd, DEFAULT_CANCEL_GAP_USD);
    assert.equal(def.triggerMode, 'ABOVE');

    const off = normalizeBreakoutConfig({ symbol: 'ETHUSDC', direction: 'SHORT', targetPrice: 1350, startPrice: 1400, quantity: 0.2, cancelGapUsd: 0 });
    assert.equal(off.cancelGapUsd, 0);
    assert.equal(off.triggerMode, 'BELOW');
    assert.equal(off.direction, 'SHORT');
});

test('evaluateBreakoutTrigger 와 shouldCancelBreakoutOrder 는 유리한 방향 갭은 허용하고 불리한 방향 이탈만 취소한다', () => {
    const longAboveCfg = normalizeBreakoutConfig({ symbol: 'ETHUSDC', direction: 'LONG', targetPrice: 1450, startPrice: 1400, quantity: 0.1, cancelGapUsd: 100 });
    assert.equal(evaluateBreakoutTrigger({ config: longAboveCfg, lastPrice: 1449.9 }).triggered, false);
    assert.equal(evaluateBreakoutTrigger({ config: longAboveCfg, lastPrice: 1450 }).triggered, true);
    assert.equal(evaluateBreakoutTrigger({ config: longAboveCfg, lastPrice: 1549.9 }).triggered, true);

    const longAdverse = evaluateBreakoutTrigger({ config: longAboveCfg, lastPrice: 1550 });
    assert.equal(longAdverse.triggered, false);
    assert.equal(longAdverse.abortedByGap, true);

    // LONG 지지 터치(BELOW)에서 100$ 더 싸게(1240) 빠져도 유리한 가격이므로 취소 없이 발동
    const longBelowCfg = normalizeBreakoutConfig({ symbol: 'ETHUSDC', direction: 'LONG', targetPrice: 1350, startPrice: 1400, quantity: 0.1, cancelGapUsd: 100 });
    assert.equal(evaluateBreakoutTrigger({ config: longBelowCfg, lastPrice: 1350.1 }).triggered, false);
    assert.equal(evaluateBreakoutTrigger({ config: longBelowCfg, lastPrice: 1350 }).triggered, true);
    assert.equal(evaluateBreakoutTrigger({ config: longBelowCfg, lastPrice: 1240 }).triggered, true);

    // SHORT 저항 터치(ABOVE)에서 150$ 더 비싸게(1550) 올라도 유리한 가격이므로 발동
    const shortAboveCfg = normalizeBreakoutConfig({ symbol: 'ETHUSDC', direction: 'SHORT', targetPrice: 1400, startPrice: 1350, quantity: 0.1, cancelGapUsd: 100 });
    assert.equal(evaluateBreakoutTrigger({ config: shortAboveCfg, lastPrice: 1550 }).triggered, true);

    // SHORT 하향 돌파(BELOW)에서 100$ 이상 아래로(1249) 빠지면 불리하므로 취소
    const shortBelowCfg = normalizeBreakoutConfig({ symbol: 'ETHUSDC', direction: 'SHORT', targetPrice: 1350, startPrice: 1400, quantity: 0.1, cancelGapUsd: 100 });
    const shortAdverse = evaluateBreakoutTrigger({ config: shortBelowCfg, lastPrice: 1249 });
    assert.equal(shortAdverse.triggered, false);
    assert.equal(shortAdverse.abortedByGap, true);

    // 발주 후 추격 중 이탈 판정: LONG은 목표가+100 이상만 취소, SHORT는 목표가-100 이하만 취소
    assert.equal(adverseBreakoutDistance({ direction: 'LONG', targetPrice: 1450, refPrice: 1300 }), 0);
    assert.equal(shouldCancelBreakoutOrder({ direction: 'LONG', targetPrice: 1450, cancelGapUsd: 100, refPrice: 1549 }).cancel, false);
    assert.equal(shouldCancelBreakoutOrder({ direction: 'LONG', targetPrice: 1450, cancelGapUsd: 100, refPrice: 1550 }).cancel, true);
    assert.equal(shouldCancelBreakoutOrder({ direction: 'LONG', targetPrice: 1450, cancelGapUsd: 100, refPrice: 1300 }).cancel, false);

    assert.equal(adverseBreakoutDistance({ direction: 'SHORT', targetPrice: 1450, refPrice: 1600 }), 0);
    assert.equal(shouldCancelBreakoutOrder({ direction: 'SHORT', targetPrice: 1450, cancelGapUsd: 100, refPrice: 1600 }).cancel, false);
    assert.equal(shouldCancelBreakoutOrder({ direction: 'SHORT', targetPrice: 1450, cancelGapUsd: 100, refPrice: 1351 }).cancel, false);
    assert.equal(shouldCancelBreakoutOrder({ direction: 'SHORT', targetPrice: 1450, cancelGapUsd: 100, refPrice: 1350 }).cancel, true);
    assert.equal(shouldCancelBreakoutOrder({ direction: 'LONG', targetPrice: 1450, cancelGapUsd: 0, refPrice: 1900 }).cancel, false);
});

test('breakoutClientOrderId 와 isManagedBreakoutOrder 는 chs-brk- 접두사를 식별한다', () => {
    const cid = breakoutClientOrderId(7);
    assert.equal(cid.startsWith('chs-brk-'), true);
    assert.equal(isManagedBreakoutOrder({ clientOrderId: cid }), true);
    assert.equal(isManagedBreakoutOrder({ clientOrderId: 'chs-vol-1' }), false);
});

test('breakoutJobKey 는 심볼과 롱·숏 방향별 독립 키를 만든다', () => {
    assert.equal(breakoutJobKey('ethusdc', 'long'), 'ETHUSDC:LONG');
    assert.equal(breakoutJobKey('ethusdc', 'short'), 'ETHUSDC:SHORT');
    assert.notEqual(breakoutJobKey('ETHUSDC', 'LONG'), breakoutJobKey('ETHUSDC', 'SHORT'));
    assert.equal(breakoutJobKey('', 'LONG'), '');
});

test('상향 저항 숏과 하향 지지 롱은 목표가보다 불리한 가격으로 초기 발주·추격하지 않는다', () => {
    const rules = { tickSize: '0.1' };
    const aboveShort = { triggerMode: 'ABOVE', direction: 'SHORT', targetPrice: 45620 };
    assert.equal(clampBreakoutEntryPrice({ config: aboveShort, candidatePrice: '45602.2', rules }), '45620.0');
    assert.equal(clampBreakoutEntryPrice({ config: aboveShort, candidatePrice: '45621.5', rules }), '45621.5');
    assert.equal(canChaseBreakoutPrice({ config: aboveShort, bestSameSide: '45602.2' }), false);
    assert.equal(canChaseBreakoutPrice({ config: aboveShort, bestSameSide: '45620.0' }), true);
    assert.equal(canChaseBreakoutPrice({ config: aboveShort, bestSameSide: '45625.0' }), true);

    const belowLong = { triggerMode: 'BELOW', direction: 'LONG', targetPrice: 45580 };
    assert.equal(clampBreakoutEntryPrice({ config: belowLong, candidatePrice: '45590.5', rules }), '45580.0');
    assert.equal(clampBreakoutEntryPrice({ config: belowLong, candidatePrice: '45579.2', rules }), '45579.2');
    assert.equal(canChaseBreakoutPrice({ config: belowLong, bestSameSide: '45590.5' }), false);
    assert.equal(canChaseBreakoutPrice({ config: belowLong, bestSameSide: '45580.0' }), true);

    const trendLong = { triggerMode: 'ABOVE', direction: 'LONG', targetPrice: 45620 };
    assert.equal(canChaseBreakoutPrice({ config: trendLong, bestSameSide: '45625.0' }), true);
    const trendShort = { triggerMode: 'BELOW', direction: 'SHORT', targetPrice: 45580 };
    assert.equal(canChaseBreakoutPrice({ config: trendShort, bestSameSide: '45575.0' }), true);
});

test('돌파 전용 익절(chs-btp) 파라미터 계산 및 기존 chs-tp 독립 유지·취소 시 합산 동작을 검증한다', () => {
    const btcRules = toSymbolRules({
        symbol: 'BTCUSDC',
        status: 'TRADING',
        orderTypes: ['LIMIT'],
        timeInForce: ['GTC', 'GTX'],
        filters: [
            { filterType: 'PRICE_FILTER', tickSize: '0.1', minPrice: '1', maxPrice: '1000000' },
            { filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001', maxQty: '1000' },
            { filterType: 'MIN_NOTIONAL', notional: '5' },
        ],
    });

    const cfgUsd = normalizeBreakoutConfig({
        symbol: 'BTCUSDC',
        direction: 'LONG',
        targetPrice: 46448,
        startPrice: 46437,
        quantity: 0.002,
        tpGap: ' 200 ',
        tpUnit: 'usd',
    });
    assert.equal(cfgUsd.tpGap, 200);
    assert.equal(cfgUsd.tpUnit, 'USD');

    const tpLong = buildBreakoutTpOrderParams({
        symbol: 'BTCUSDC',
        positionSide: 'LONG',
        direction: 'LONG',
        quantity: '0.002',
        fillPrice: '46460.7',
        tpGap: cfgUsd.tpGap,
        tpUnit: cfgUsd.tpUnit,
        rules: btcRules,
        clientOrderId: breakoutTpClientOrderId(1),
    });
    assert.equal(tpLong.ok, true);
    assert.equal(tpLong.price, '46660.7');
    assert.equal(tpLong.quantity, '0.002');
    assert.equal(tpLong.params.side, 'SELL');
    assert.equal(tpLong.params.positionSide, 'LONG');
    assert.equal(tpLong.params.timeInForce, 'GTX');
    assert.equal(isManagedBreakoutTpOrder({ clientOrderId: tpLong.params.newClientOrderId }), true);
    assert.equal(isManagedTakeProfitOrder({ clientOrderId: tpLong.params.newClientOrderId }), false);

    const pctPrice = computeBreakoutTpPrice({
        direction: 'SHORT',
        fillPrice: '50000',
        tpGap: '1',
        tpUnit: 'PCT',
        rules: btcRules,
    });
    assert.equal(pctPrice.ok, true);
    assert.equal(pctPrice.price, '49500.0');

    // 기존 0.1 chs-tp 와 돌파 0.002 chs-btp 가 공존하면 0.1 주문은 그대로 KEEP 된다.
    const pos = {
        symbol: 'BTCUSDC',
        positionSide: 'LONG',
        direction: 'LONG',
        sizeAbs: '0.102',
        entryPrice: '46414.6',
    };
    const placedOrders = {
        '1001': { symbol: 'BTCUSDC', positionSide: 'LONG', price: '46614.6', origQty: '0.100' },
    };
    const coexist = planTakeProfitAdjustment({
        openOrders: [
            {
                symbol: 'BTCUSDC',
                orderId: '1001',
                clientOrderId: 'chs-tp-1',
                positionSide: 'LONG',
                side: 'SELL',
                price: '46614.6',
                origQty: '0.100',
                executedQty: '0',
                status: 'NEW',
            },
            {
                symbol: 'BTCUSDC',
                orderId: '1002',
                clientOrderId: tpLong.params.newClientOrderId,
                positionSide: 'LONG',
                side: 'SELL',
                price: '46660.7',
                origQty: '0.002',
                executedQty: '0',
                status: 'NEW',
            },
        ],
        position: pos,
        targetPrice: '46614.6',
        rules: btcRules,
        placedOrders,
    });
    assert.equal(coexist.action, 'KEEP');
    assert.equal(coexist.targetQty, '0.100');

    // 돌파 전용 익절(1002)을 취소하면 auto-tp 가 미커버 물량을 합쳐 0.102 로 재조정한다.
    const mergedAfterCancel = planTakeProfitAdjustment({
        openOrders: [
            {
                symbol: 'BTCUSDC',
                orderId: '1001',
                clientOrderId: 'chs-tp-1',
                positionSide: 'LONG',
                side: 'SELL',
                price: '46614.6',
                origQty: '0.100',
                executedQty: '0',
                status: 'NEW',
            },
        ],
        position: pos,
        targetPrice: '46614.6',
        rules: btcRules,
        placedOrders,
    });
    assert.equal(mergedAfterCancel.action, 'REPLACE');
    assert.equal(mergedAfterCancel.targetQty, '0.102');
    assert.deepEqual(mergedAfterCancel.cancelOrders.map((o) => o.orderId), ['1001']);
});
