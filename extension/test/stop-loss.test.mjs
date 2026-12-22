import test from 'node:test';
import assert from 'node:assert/strict';

import {
    buildStopLossOrderParams,
    computeSliceQuantity,
    findOpenStopLossOrders,
    findTpOrdersToCancelForSl,
    isManagedStopLossOrder,
    makerClosePrice,
    shouldTriggerStopLoss,
    slClientOrderId,
    updateBaselineQty,
} from '../src/core/stop-loss.js';
import { toSymbolRules } from '../src/core/filters.js';

const BTC_RULES = toSymbolRules({
    symbol: 'BTCUSDC',
    status: 'TRADING',
    orderTypes: ['LIMIT', 'MARKET'],
    timeInForce: ['GTC', 'GTX'],
    filters: [
        { filterType: 'PRICE_FILTER', tickSize: '0.1', minPrice: '1', maxPrice: '1000000' },
        { filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001', maxQty: '100' },
    ],
});

test('시작 기준 수량(baselineQty)을 기억해 매번 동일 수량을 계산하고, 물타기 증가 시에만 갱신한다', () => {
    const first = updateBaselineQty({ currentSize: '1.000', previousSize: null, previousBaseline: null });
    assert.deepEqual(first, { baselineQty: '1.000', size: '1.000' });

    // 손절로 0.900 으로 줄어도 baselineQty 는 1.000 유지
    const reduced = updateBaselineQty({ currentSize: '0.900', previousSize: '1.000', previousBaseline: first.baselineQty });
    assert.deepEqual(reduced, { baselineQty: '1.000', size: '0.900' });

    const slice1 = computeSliceQuantity({ currentSize: '1.000', baselineQty: first.baselineQty, pct: 10, rules: BTC_RULES });
    const slice2 = computeSliceQuantity({ currentSize: '0.900', baselineQty: reduced.baselineQty, pct: 10, rules: BTC_RULES });
    assert.equal(slice1.quantity, '0.100');
    assert.equal(slice2.quantity, '0.100');

    // 물타기로 1.200 으로 늘어나면 baselineQty 도 1.200 으로 갱신
    const increased = updateBaselineQty({ currentSize: '1.200', previousSize: '0.900', previousBaseline: reduced.baselineQty });
    assert.deepEqual(increased, { baselineQty: '1.200', size: '1.200' });
});

test('최소수량 미만 찌꺼기가 남을 경우 마지막 회차에 잔여 수량을 전량 정리한다', () => {
    const dust = computeSliceQuantity({
        currentSize: '0.0015',
        baselineQty: '0.010',
        pct: 10,
        rules: BTC_RULES,
    });
    // 0.0015 은 stepSize 0.001 내림 -> 0.001, 10% 는 0.001 -> 전량 청산
    assert.equal(dust.quantity, '0.001');
    assert.equal(dust.isFinalSlice, true);
});

test('롱/숏 청산 Maker 최우선 호가 및 틱 오프셋과 GTX 파라미터를 생성한다', () => {
    const longPrice = makerClosePrice({ direction: 'LONG', bidPrice: '46470.0', askPrice: '46470.5', rules: BTC_RULES, tickOffset: 1 });
    assert.equal(longPrice.price, '46470.6');

    const shortPrice = makerClosePrice({ direction: 'SHORT', bidPrice: '46470.0', askPrice: '46470.5', rules: BTC_RULES, tickOffset: 2 });
    assert.equal(shortPrice.price, '46469.8');

    const built = buildStopLossOrderParams({
        position: { symbol: 'BTCUSDC', positionSide: 'LONG', direction: 'LONG' },
        quantity: '0.100',
        price: longPrice.price,
        rules: BTC_RULES,
        clientOrderId: 'chs-sl-test-1',
    });
    assert.equal(built.ok, true);
    assert.equal(built.params.timeInForce, 'GTX');
    assert.equal(built.params.side, 'SELL');
    assert.equal(built.params.positionSide, 'LONG');
    assert.equal(built.params.reduceOnly, undefined);
});

test('손실 기준 초과(실제 PnL <= -기준)만 발동으로 판정한다', () => {
    const pos = { direction: 'LONG', entryPrice: '50000', sizeAbs: '1' };
    assert.equal(shouldTriggerStopLoss({ position: pos, refPrice: '49601', lossThreshold: '400' }).triggered, false);
    assert.equal(shouldTriggerStopLoss({ position: pos, refPrice: '49600', lossThreshold: '400' }).triggered, true);
    assert.equal(shouldTriggerStopLoss({ position: pos, refPrice: '49500', lossThreshold: '400' }).triggered, true);
});

test('진행 중 손절 주문과 충돌 익절 주문(chs-tp)을 정확히 찾는다', () => {
    const cid = slClientOrderId(5, 1796649469308);
    assert.equal(isManagedStopLossOrder({ clientOrderId: cid }), true);

    const openOrders = [
        { symbol: 'BTCUSDC', orderId: '1', clientOrderId: cid, positionSide: 'LONG', origQty: '0.100', executedQty: '0', status: 'NEW' },
        { symbol: 'BTCUSDC', orderId: '2', clientOrderId: 'chs-tp-1', positionSide: 'LONG', origQty: '1.000', executedQty: '0', status: 'NEW' },
        { symbol: 'BTCUSDC', orderId: '3', clientOrderId: 'chs-tp-2', positionSide: 'SHORT', origQty: '0.500', executedQty: '0', status: 'NEW' },
    ];
    assert.equal(findOpenStopLossOrders({ openOrders, symbol: 'BTCUSDC', positionSide: 'LONG' }).length, 1);

    const toCancel = findTpOrdersToCancelForSl({
        openOrders,
        symbol: 'BTCUSDC',
        positionSide: 'LONG',
        currentSize: '1.000',
        slQty: '0.100',
    });
    assert.deepEqual(toCancel.map((o) => o.orderId), ['2']);
});

test('손절 시 돌파 전용 익절(chs-btp)과 수동 reduceOnly/청산 주문까지 수량 충돌 시 함께 정리한다', () => {
    const orders = [
        { symbol: 'BTCUSDC', orderId: '10', clientOrderId: 'chs-btp-1', side: 'SELL', positionSide: 'BOTH', origQty: '0.600', executedQty: '0', status: 'NEW' },
        { symbol: 'BTCUSDC', orderId: '11', clientOrderId: 'manual-ro', side: 'SELL', positionSide: 'BOTH', reduceOnly: true, origQty: '0.400', executedQty: '0', status: 'NEW' },
        { symbol: 'BTCUSDC', orderId: '12', clientOrderId: 'manual-entry', side: 'BUY', positionSide: 'BOTH', reduceOnly: false, origQty: '0.500', executedQty: '0', status: 'NEW' },
    ];
    // 0.6 + 0.4 + 0.2 = 1.2 > 1.0 이므로 청산 주문(10, 11) 모두 취소 대상, 매수 진입(12)은 보존
    const conflict = findTpOrdersToCancelForSl({
        openOrders: orders,
        symbol: 'BTCUSDC',
        positionSide: 'BOTH',
        direction: 'LONG',
        currentSize: '1.000',
        slQty: '0.200',
    });
    assert.deepEqual(conflict.map((o) => o.orderId), ['10', '11']);

    // 잔여 한도 내(0.6 + 0.2 = 0.8 <= 1.0)면 기존 익절 주문 유지
    const noConflict = findTpOrdersToCancelForSl({
        openOrders: [orders[0]],
        symbol: 'BTCUSDC',
        positionSide: 'BOTH',
        direction: 'LONG',
        currentSize: '1.000',
        slQty: '0.200',
    });
    assert.deepEqual(noConflict, []);
});
