import test from 'node:test';
import assert from 'node:assert/strict';

import { toSymbolRules } from '../src/core/filters.js';
import {
    TWAP_PREFIX,
    buildTwapOrderParams,
    checkTwapPriceGuard,
    computeTwapIntervalMs,
    computeTwapSliceQty,
    isManagedTwapOrder,
    normalizeTwapConfig,
    twapClientOrderId,
} from '../src/core/twap.js';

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

test('TWAP clientOrderId 접두사와 정규화 값을 생성한다', () => {
    const id = twapClientOrderId(1, 1700000000000);
    assert.equal(id.startsWith(TWAP_PREFIX), true);
    assert.equal(isManagedTwapOrder({ clientOrderId: id }), true);
    assert.equal(isManagedTwapOrder({ clientOrderId: 'other-123' }), false);

    const cfg = normalizeTwapConfig({
        symbol: 'btcusdc',
        direction: 'short',
        mode: 'close',
        totalQty: '0.25',
        splitCount: 1,
        totalMinutes: 15,
        limitPrice: '0',
    });
    assert.deepEqual(cfg, {
        symbol: 'BTCUSDC',
        direction: 'SHORT',
        mode: 'CLOSE',
        totalQty: 0.25,
        splitCount: 1,
        totalMinutes: 0,
        limitPrice: null,
    });
});

test('TWAP 간격은 1회차 즉시 발주 후 (splitCount - 1) 등분으로 계산한다', () => {
    assert.equal(computeTwapIntervalMs({ totalMinutes: 10, splitCount: 1 }), 0);
    assert.equal(computeTwapIntervalMs({ totalMinutes: 10, splitCount: 5 }), 150_000);
    assert.equal(computeTwapIntervalMs({ totalMinutes: 3, splitCount: 4 }), 60_000);
});

test('TWAP 회당 수량은 잔여 수량과 stepSize에 맞춰 분할되고 청산 한도를 넘지 않는다', () => {
    const first = computeTwapSliceQty({
        totalQty: 0.1,
        executedQty: 0,
        executedCount: 0,
        splitCount: 3,
        rules: BTC_RULES,
    });
    assert.equal(first.ok, true);
    assert.equal(first.quantity, '0.033');

    const last = computeTwapSliceQty({
        totalQty: 0.1,
        executedQty: 0.066,
        executedCount: 2,
        splitCount: 3,
        rules: BTC_RULES,
    });
    assert.equal(last.ok, true);
    assert.equal(last.quantity, '0.034');

    const cappedClose = computeTwapSliceQty({
        totalQty: 0.1,
        executedQty: 0.05,
        executedCount: 1,
        splitCount: 2,
        rules: BTC_RULES,
        maxAvailableQty: 0.02,
    });
    assert.equal(cappedClose.ok, true);
    assert.equal(cappedClose.quantity, '0.020');

    const done = computeTwapSliceQty({
        totalQty: 0.1,
        executedQty: 0.1,
        executedCount: 3,
        splitCount: 3,
        rules: BTC_RULES,
    });
    assert.equal(done.ok, false);
});

test('TWAP 상한/하한 가격 가드는 방향과 진입·청산 유형에 맞게 동작한다', () => {
    assert.equal(checkTwapPriceGuard({ direction: 'LONG', mode: 'OPEN', bidPrice: 50000, askPrice: 50001, limitPrice: null }).allowed, true);
    assert.equal(checkTwapPriceGuard({ direction: 'LONG', mode: 'OPEN', bidPrice: 50000, askPrice: 50001, limitPrice: 50000 }).allowed, true);
    assert.equal(checkTwapPriceGuard({ direction: 'LONG', mode: 'OPEN', bidPrice: 50005, askPrice: 50006, limitPrice: 50000 }).allowed, false);

    assert.equal(checkTwapPriceGuard({ direction: 'SHORT', mode: 'OPEN', bidPrice: 49999, askPrice: 50000, limitPrice: 50000 }).allowed, true);
    assert.equal(checkTwapPriceGuard({ direction: 'SHORT', mode: 'OPEN', bidPrice: 49990, askPrice: 49995, limitPrice: 50000 }).allowed, false);

    assert.equal(checkTwapPriceGuard({ direction: 'LONG', mode: 'CLOSE', bidPrice: 50990, askPrice: 51000, limitPrice: 51000 }).allowed, true);
    assert.equal(checkTwapPriceGuard({ direction: 'LONG', mode: 'CLOSE', bidPrice: 50990, askPrice: 50995, limitPrice: 51000 }).allowed, false);

    assert.equal(checkTwapPriceGuard({ direction: 'SHORT', mode: 'CLOSE', bidPrice: 49000, askPrice: 49005, limitPrice: 49000 }).allowed, true);
    assert.equal(checkTwapPriceGuard({ direction: 'SHORT', mode: 'CLOSE', bidPrice: 49010, askPrice: 49015, limitPrice: 49000 }).allowed, false);
});

test('TWAP 주문 파라미터는 OPEN 과 CLOSE(Hedge/One-Way) 를 GTX 로 생성한다', () => {
    const openBuilt = buildTwapOrderParams({
        symbol: 'BTCUSDC',
        positionSide: 'LONG',
        direction: 'LONG',
        mode: 'OPEN',
        quantity: '0.025',
        price: '46500.0',
        rules: BTC_RULES,
        clientOrderId: twapClientOrderId(1),
    });
    assert.equal(openBuilt.ok, true);
    assert.equal(openBuilt.params.side, 'BUY');
    assert.equal(openBuilt.params.timeInForce, 'GTX');
    assert.equal(openBuilt.params.positionSide, 'LONG');
    assert.equal(openBuilt.params.reduceOnly, undefined);

    const closeOneWay = buildTwapOrderParams({
        symbol: 'BTCUSDC',
        positionSide: 'BOTH',
        direction: 'LONG',
        mode: 'CLOSE',
        quantity: '0.025',
        price: '47000.0',
        rules: BTC_RULES,
        clientOrderId: twapClientOrderId(2),
        position: { symbol: 'BTCUSDC', positionSide: 'BOTH', positionAmt: '0.05' },
    });
    assert.equal(closeOneWay.ok, true);
    assert.equal(closeOneWay.params.side, 'SELL');
    assert.equal(closeOneWay.params.timeInForce, 'GTX');
    assert.equal(closeOneWay.params.reduceOnly, 'true');
});
