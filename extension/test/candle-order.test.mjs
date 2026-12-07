import test from 'node:test';
import assert from 'node:assert/strict';

import {
    alignEntryQuantity,
    buildCandleEntryParams,
    candleEntryClientOrderId,
    candleTriggerPrice,
    isCandleEntryOrder,
    makerEntryPrice,
} from '../src/core/candle-order.js';
import { toSymbolRules } from '../src/core/filters.js';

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

test('캔들 저가/고가 ± 오프셋을 tickSize 방향으로 맞춰 계산한다', () => {
    const candle = { high: '46850.25', low: '46410.15' };
    const longP = candleTriggerPrice({ candle, direction: 'LONG', offset: '10', rules: BTC_RULES });
    assert.equal(longP.ok, true);
    assert.equal(longP.price, '46400.1');

    const shortP = candleTriggerPrice({ candle, direction: 'SHORT', offset: '10', rules: BTC_RULES });
    assert.equal(shortP.ok, true);
    assert.equal(shortP.price, '46860.3');

    const bad = candleTriggerPrice({ candle, direction: 'LONG', offset: '50000', rules: BTC_RULES });
    assert.equal(bad.ok, false);
});

test('즉시 Maker 추격 진입가는 LONG 은 매수호가(이하), SHORT 는 매도호가(이상)를 사용한다', () => {
    const longEntry = makerEntryPrice({
        direction: 'LONG',
        bidPrice: '46500.0',
        askPrice: '46500.5',
        rules: BTC_RULES,
        tickOffset: 1,
    });
    assert.equal(longEntry.ok, true);
    assert.equal(longEntry.price, '46499.9');

    const shortEntry = makerEntryPrice({
        direction: 'SHORT',
        bidPrice: '46500.0',
        askPrice: '46500.5',
        rules: BTC_RULES,
        tickOffset: 1,
    });
    assert.equal(shortEntry.ok, true);
    assert.equal(shortEntry.price, '46500.6');
});

test('수량 정렬·최소명목·헤지/단방향 GTX 진입 파라미터를 생성한다', () => {
    const aligned = alignEntryQuantity({ quantity: '0.0029', rules: BTC_RULES });
    assert.equal(aligned.ok, true);
    assert.equal(aligned.quantity, '0.002');

    const cid = candleEntryClientOrderId(1, 1796650000000);
    assert.equal(isCandleEntryOrder({ clientOrderId: cid }), true);

    const hedgeLong = buildCandleEntryParams({
        symbol: 'BTCUSDC',
        positionSide: 'LONG',
        direction: 'LONG',
        quantity: aligned.quantity,
        price: '46500.0',
        rules: BTC_RULES,
        clientOrderId: cid,
    });
    assert.equal(hedgeLong.ok, true);
    assert.equal(hedgeLong.params.side, 'BUY');
    assert.equal(hedgeLong.params.positionSide, 'LONG');
    assert.equal(hedgeLong.params.timeInForce, 'GTX');
    assert.equal(hedgeLong.params.reduceOnly, undefined);

    const oneWayShort = buildCandleEntryParams({
        symbol: 'BTCUSDC',
        positionSide: 'BOTH',
        direction: 'SHORT',
        quantity: '0.002',
        price: '46500.0',
        rules: BTC_RULES,
        clientOrderId: cid,
    });
    assert.equal(oneWayShort.ok, true);
    assert.equal(oneWayShort.params.side, 'SELL');
    assert.equal(oneWayShort.params.positionSide, undefined);
});
