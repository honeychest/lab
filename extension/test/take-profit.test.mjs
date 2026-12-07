import test from 'node:test';
import assert from 'node:assert/strict';

import {
    buildTakeProfitPlan,
    diffManagedTakeProfitOrders,
    isManagedTakeProfitOrder,
    parseAccountUpdatePositions,
    resolveRuleForPosition,
    tpClientOrderId,
} from '../src/core/take-profit.js';
import { toSymbolRules } from '../src/core/filters.js';

const BTC_RULES = toSymbolRules({
    symbol: 'BTCUSDC',
    status: 'TRADING',
    orderTypes: ['LIMIT', 'MARKET'],
    timeInForce: ['GTC', 'GTX'],
    filters: [
        { filterType: 'PRICE_FILTER', tickSize: '0.1', minPrice: '1', maxPrice: '1000000' },
        { filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001', maxQty: '100' },
        { filterType: 'PERCENT_PRICE', multiplierUp: '1.10', multiplierDown: '0.90' },
    ],
});

test('롱 포지션 익절가는 진입가 + 델타를 tickSize 올림으로 계산하고 헤지 파라미터를 만든다', () => {
    const plan = buildTakeProfitPlan({
        position: {
            symbol: 'BTCUSDC',
            positionSide: 'LONG',
            direction: 'LONG',
            sizeAbs: '0.01',
            entryPrice: '46479.23',
        },
        delta: '200',
        rules: BTC_RULES,
        markPrice: '46473.4',
        clientOrderId: 'chs-tp-test-1',
    });

    assert.equal(plan.ok, true);
    assert.equal(plan.price, '46679.3');
    assert.equal(plan.quantity, '0.010');
    assert.equal(plan.params.side, 'SELL');
    assert.equal(plan.params.positionSide, 'LONG');
    assert.equal(plan.params.reduceOnly, undefined);
    assert.equal(plan.params.timeInForce, 'GTC');
});

test('숏 포지션과 단방향 모드는 진입가 - 델타 내림과 reduceOnly를 사용한다', () => {
    const plan = buildTakeProfitPlan({
        position: {
            symbol: 'BTCUSDC',
            positionSide: 'BOTH',
            direction: 'SHORT',
            sizeAbs: '0.25',
            entryPrice: '50000.06',
        },
        delta: '300',
        rules: BTC_RULES,
        markPrice: '50010.0',
        clientOrderId: 'chs-tp-test-2',
    });

    assert.equal(plan.ok, true);
    assert.equal(plan.price, '49700.0');
    assert.equal(plan.quantity, '0.250');
    assert.equal(plan.params.side, 'BUY');
    assert.equal(plan.params.positionSide, undefined);
    assert.equal(plan.params.reduceOnly, 'true');
});

test('음수 델타나 0 이하 목표가는 거부한다', () => {
    const neg = buildTakeProfitPlan({
        position: { symbol: 'BTCUSDC', positionSide: 'LONG', direction: 'LONG', sizeAbs: '0.01', entryPrice: '50000' },
        delta: '-10',
        rules: BTC_RULES,
    });
    assert.equal(neg.ok, false);

    const subZero = buildTakeProfitPlan({
        position: { symbol: 'BTCUSDC', positionSide: 'SHORT', direction: 'SHORT', sizeAbs: '0.01', entryPrice: '100' },
        delta: '150',
        rules: BTC_RULES,
    });
    assert.equal(subZero.ok, false);
});

test('퍼센트(PCT) 단위는 저가 알트코인에서도 롱 상승·숏 하락 목표가를 정확히 계산한다', () => {
    const altRules = toSymbolRules({
        symbol: 'ALTUSDT',
        status: 'TRADING',
        orderTypes: ['LIMIT'],
        timeInForce: ['GTC'],
        filters: [
            { filterType: 'PRICE_FILTER', tickSize: '0.000001', minPrice: '0.000001', maxPrice: '100' },
            { filterType: 'LOT_SIZE', stepSize: '1', minQty: '1', maxQty: '10000000' },
        ],
    });

    const longPct = buildTakeProfitPlan({
        position: { symbol: 'ALTUSDT', positionSide: 'BOTH', direction: 'LONG', sizeAbs: '10000', entryPrice: '0.000400' },
        delta: '2',
        unit: 'PCT',
        rules: altRules,
        clientOrderId: 'chs-tp-alt-1',
    });
    assert.equal(longPct.ok, true);
    assert.equal(longPct.price, '0.000408');
    assert.equal(longPct.params.side, 'SELL');

    const shortPct = buildTakeProfitPlan({
        position: { symbol: 'ALTUSDT', positionSide: 'BOTH', direction: 'SHORT', sizeAbs: '10000', entryPrice: '0.000400' },
        delta: '5',
        unit: 'PCT',
        rules: altRules,
        clientOrderId: 'chs-tp-alt-2',
    });
    assert.equal(shortPct.ok, true);
    assert.equal(shortPct.price, '0.000380');
    assert.equal(shortPct.params.side, 'BUY');
});

test('기존 chs-tp 주문이 목표가·남은 수량과 같으면 KEEP, 다르면 REPLACE로 분류한다', () => {
    const openOrders = [
        {
            symbol: 'BTCUSDC',
            orderId: '101',
            clientOrderId: 'chs-tp-abc-1',
            positionSide: 'LONG',
            price: '46679.3',
            origQty: '0.010',
            executedQty: '0',
            status: 'NEW',
        },
        {
            symbol: 'BTCUSDC',
            orderId: '102',
            clientOrderId: 'manual-order',
            positionSide: 'LONG',
            price: '47000.0',
            origQty: '0.010',
            executedQty: '0',
            status: 'NEW',
        },
        {
            symbol: 'BTCUSDC',
            orderId: '103',
            clientOrderId: 'chs-tp-short-1',
            positionSide: 'SHORT',
            price: '46000.0',
            origQty: '0.010',
            executedQty: '0',
            status: 'NEW',
        },
    ];

    const kept = diffManagedTakeProfitOrders({
        openOrders,
        symbol: 'BTCUSDC',
        positionSide: 'LONG',
        targetPrice: '46679.30',
        targetQty: '0.01',
    });
    assert.equal(kept.action, 'KEEP');
    assert.equal(kept.order.orderId, '101');
    assert.equal(kept.cancelOrders.length, 0);

    const replaced = diffManagedTakeProfitOrders({
        openOrders,
        symbol: 'BTCUSDC',
        positionSide: 'LONG',
        targetPrice: '46779.3',
        targetQty: '0.010',
    });
    assert.equal(replaced.action, 'REPLACE');
    assert.deepEqual(replaced.cancelOrders.map((o) => o.orderId), ['101']);
});

test('clientOrderId 규칙과 ACCOUNT_UPDATE 포지션 파싱을 정확히 처리한다', () => {
    const cid = tpClientOrderId(12, 1796649469308);
    assert.equal(isManagedTakeProfitOrder({ clientOrderId: cid }), true);
    assert.ok(cid.length <= 36);
    assert.match(cid, /^[A-Za-z0-9_-]+$/);

    const parsed = parseAccountUpdatePositions([
        { s: 'BTCUSDC', ps: 'LONG', pa: '0.010', ep: '46479.23' },
        { s: 'BTCUSDC', ps: 'SHORT', pa: '0', ep: '0' },
        { s: 'ETHUSDT', ps: 'BOTH', pa: '-1.5', ep: '3000' },
    ]);
    assert.deepEqual(parsed, [
        { key: 'BTCUSDC:LONG', symbol: 'BTCUSDC', positionSide: 'LONG', closed: false, direction: 'LONG', sizeAbs: '0.01', entryPrice: '46479.23' },
        { key: 'BTCUSDC:SHORT', symbol: 'BTCUSDC', positionSide: 'SHORT', closed: true, direction: null, sizeAbs: '0', entryPrice: '0' },
        { key: 'ETHUSDT:BOTH', symbol: 'ETHUSDT', positionSide: 'BOTH', closed: false, direction: 'SHORT', sizeAbs: '1.5', entryPrice: '3000' },
    ]);
});

test('포지션별 정확 키가 없으면 심볼 공용(:ANY) 규칙으로 폴백한다', () => {
    const rules = {
        'BTCUSDC:ANY': { autoTp: true, tpDelta: '1', tpUnit: 'PCT' },
        'BTCUSDC:SHORT': { autoTp: false, tpDelta: '300', tpUnit: 'USD' },
    };
    assert.equal(resolveRuleForPosition(rules, { symbol: 'BTCUSDC', positionSide: 'LONG' })?.ruleKey, 'BTCUSDC:ANY');
    assert.equal(resolveRuleForPosition(rules, { symbol: 'BTCUSDC', positionSide: 'SHORT' })?.ruleKey, 'BTCUSDC:SHORT');
    assert.equal(resolveRuleForPosition(rules, { symbol: 'ETHUSDT', positionSide: 'BOTH' }), null);
});
