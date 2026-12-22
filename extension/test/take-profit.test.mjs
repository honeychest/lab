import test from 'node:test';
import assert from 'node:assert/strict';

import {
    GLOBAL_ALT_RULE_KEY,
    GLOBAL_BTC_RULE_KEY,
    autoRuleSchema,
    buildTakeProfitPlan,
    diffManagedTakeProfitOrders,
    evaluateTakeProfitExceeded,
    evaluateTakeProfitReturn,
    hasAutoTpQtyChanged,
    isAutoTpOrderUnmodified,
    isGlobalRuleKey,
    isManagedTakeProfitOrder,
    isPositionCloseOrder,
    parseAccountUpdatePositions,
    planTakeProfitAdjustment,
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

test('직접 Close 주문이 일부 걸려 있으면 나머지 미커버 수량만 자동 익절하고, 전량 커버 시 스킵한다', () => {
    const position = {
        symbol: 'BTCUSDC',
        positionSide: 'BOTH',
        direction: 'LONG',
        sizeAbs: '1.000',
        entryPrice: '50000',
    };
    const partialOpenOrders = [
        {
            symbol: 'BTCUSDC',
            orderId: '201',
            clientOrderId: 'web-manual-close',
            positionSide: 'BOTH',
            side: 'SELL',
            reduceOnly: true,
            price: '51000.0',
            origQty: '0.300',
            executedQty: '0',
            status: 'NEW',
        },
        {
            symbol: 'BTCUSDC',
            orderId: '202',
            clientOrderId: 'chs-tp-1',
            positionSide: 'BOTH',
            side: 'SELL',
            reduceOnly: true,
            price: '50200.0',
            origQty: '1.000',
            executedQty: '0',
            status: 'NEW',
        },
    ];
    const placedOrders = {
        '202': { symbol: 'BTCUSDC', positionSide: 'BOTH', price: '50200.0', origQty: '1.000' },
    };

    const partialAdj = planTakeProfitAdjustment({
        openOrders: partialOpenOrders,
        position,
        targetPrice: '50200.0',
        rules: BTC_RULES,
        placedOrders,
    });
    assert.equal(partialAdj.action, 'REPLACE');
    assert.equal(partialAdj.targetQty, '0.700');
    assert.deepEqual(partialAdj.cancelOrders.map((o) => o.orderId), ['202']);

    // 이미 0.700으로 맞춰진 chs-tp 주문이 있으면 KEEP 된다.
    const matchedOpenOrders = [
        partialOpenOrders[0],
        { ...partialOpenOrders[1], orderId: '203', origQty: '0.700' },
    ];
    const keptAdj = planTakeProfitAdjustment({
        openOrders: matchedOpenOrders,
        position,
        targetPrice: '50200.0',
        rules: BTC_RULES,
        placedOrders: { '203': { price: '50200.0', origQty: '0.700' } },
    });
    assert.equal(keptAdj.action, 'KEEP');
    assert.equal(keptAdj.cancelOrders.length, 0);

    // 직접 Close 주문이 전량(1.000)이면 SKIP 하고 미수정 chs-tp 만 정리한다.
    const fullManualOrders = [
        { ...partialOpenOrders[0], origQty: '1.000' },
        partialOpenOrders[1],
    ];
    const skipAdj = planTakeProfitAdjustment({
        openOrders: fullManualOrders,
        position,
        targetPrice: '50200.0',
        rules: BTC_RULES,
        placedOrders,
    });
    assert.equal(skipAdj.action, 'SKIP');
    assert.deepEqual(skipAdj.cancelOrders.map((o) => o.orderId), ['202']);
});

test('가격·수량을 직접 수정한 chs-tp 주문은 보호하고, 물타기 시 증가분만 자동 익절한다', () => {
    const positionAfterAdd = {
        symbol: 'BTCUSDC',
        positionSide: 'LONG',
        direction: 'LONG',
        sizeAbs: '1.500',
        entryPrice: '49500',
    };
    const placedOrders = {
        '301': { symbol: 'BTCUSDC', positionSide: 'LONG', price: '50200.0', origQty: '1.000' },
    };
    // 사용자가 301 가격을 50800.0 으로 수정한 상태 + 물타기로 1.500 보유
    const modifiedOpenOrders = [
        {
            symbol: 'BTCUSDC',
            orderId: '301',
            clientOrderId: 'chs-tp-modified',
            positionSide: 'LONG',
            side: 'SELL',
            price: '50800.0',
            origQty: '1.000',
            executedQty: '0',
            status: 'NEW',
        },
    ];

    assert.equal(isAutoTpOrderUnmodified(modifiedOpenOrders[0], placedOrders), false);

    const adj = planTakeProfitAdjustment({
        openOrders: modifiedOpenOrders,
        position: positionAfterAdd,
        targetPrice: '49700.0',
        rules: BTC_RULES,
        placedOrders,
    });
    assert.equal(adj.action, 'REPLACE');
    assert.equal(adj.targetQty, '0.500');
    assert.equal(adj.cancelOrders.length, 0);

    // 부분 체결(origQty 동일, executedQty 만 증가)은 수동 수정으로 오인하지 않는다.
    const partiallyFilled = {
        ...modifiedOpenOrders[0],
        price: '50200.0',
        executedQty: '0.200',
    };
    assert.equal(isAutoTpOrderUnmodified(partiallyFilled, placedOrders), true);

    // 단방향 모드에서 reduceOnly 없는 일반 반대방향 주문은 Close 주문으로 차감하지 않는다.
    assert.equal(isPositionCloseOrder({
        symbol: 'BTCUSDC',
        status: 'NEW',
        positionSide: 'BOTH',
        side: 'SELL',
        reduceOnly: false,
    }, { symbol: 'BTCUSDC', positionSide: 'BOTH', direction: 'LONG' }), false);

    const customQtyPlan = buildTakeProfitPlan({
        position: positionAfterAdd,
        delta: '200',
        rules: BTC_RULES,
        markPrice: '49500',
        targetQty: '0.500',
    });
    assert.equal(customQtyPlan.ok, true);
    assert.equal(customQtyPlan.quantity, '0.500');
    assert.equal(customQtyPlan.price, '49700.0');

    // placedOrders 기록이 없는 chs-tp 주문은 타 기기·수정 이력 보호를 위해 덮어쓰지 않는다.
    assert.equal(isAutoTpOrderUnmodified(modifiedOpenOrders[0], {}), false);
    const unknownRecordAdj = planTakeProfitAdjustment({
        openOrders: [{ ...modifiedOpenOrders[0], origQty: '1.500' }],
        position: positionAfterAdd,
        targetPrice: '49700.0',
        rules: BTC_RULES,
        placedOrders: {},
    });
    assert.equal(unknownRecordAdj.action, 'SKIP');
    assert.equal(unknownRecordAdj.cancelOrders.length, 0);

    // 바이낸스 TP/SL closePosition=true(origQty=0) 익절 주문은 전량 커버로 보고, STOP_MARKET 손절은 익절 커버에서 제외한다.
    const tpSlOrders = [
        {
            symbol: 'BTCUSDC',
            orderId: '401',
            type: 'STOP_MARKET',
            positionSide: 'LONG',
            side: 'SELL',
            closePosition: true,
            origQty: '0',
            status: 'NEW',
        },
        {
            symbol: 'BTCUSDC',
            orderId: '402',
            type: 'TAKE_PROFIT_MARKET',
            positionSide: 'LONG',
            side: 'SELL',
            closePosition: true,
            origQty: '0',
            status: 'NEW',
        },
    ];
    assert.equal(isPositionCloseOrder(tpSlOrders[0], positionAfterAdd), false);
    assert.equal(isPositionCloseOrder(tpSlOrders[1], positionAfterAdd), true);
    const closePosAdj = planTakeProfitAdjustment({
        openOrders: tpSlOrders,
        position: positionAfterAdd,
        targetPrice: '49700.0',
        rules: BTC_RULES,
        placedOrders: {},
    });
    assert.equal(closePosAdj.action, 'SKIP');

    // WebSocket ORDER_TRADE_UPDATE(i, q) 기준 수량 변경(AMENDMENT) 감지 확인
    assert.equal(hasAutoTpQtyChanged({ i: '301', q: '0.500', p: '50200.0' }, placedOrders), true);
    assert.equal(hasAutoTpQtyChanged({ i: '301', q: '1.000', p: '50800.0' }, placedOrders), false);
});

test('신규 심볼(모바일 진입 등)은 BTC/ALT 글로벌 공통 규칙으로 폴백되고 개별 규칙이 우선한다', () => {
    assert.equal(isGlobalRuleKey(GLOBAL_BTC_RULE_KEY), true);
    assert.equal(isGlobalRuleKey(GLOBAL_ALT_RULE_KEY), true);
    assert.equal(isGlobalRuleKey('BTCUSDT:ANY'), false);

    const rules = {
        [GLOBAL_BTC_RULE_KEY]: { autoTp: true, tpDelta: '200', tpUnit: 'USD', slEnabled: true },
        [GLOBAL_ALT_RULE_KEY]: { autoTp: true, tpDelta: '1', tpUnit: 'PCT', slEnabled: true },
        'SOLUSDT:LONG': { autoTp: false, tpDelta: '2', tpUnit: 'PCT', slEnabled: false },
    };

    const btcUsdt = resolveRuleForPosition(rules, { key: 'BTCUSDT:SHORT', symbol: 'BTCUSDT', positionSide: 'SHORT' });
    assert.equal(btcUsdt?.ruleKey, GLOBAL_BTC_RULE_KEY);
    assert.equal(btcUsdt?.rule.tpDelta, '200');
    assert.equal(btcUsdt?.rule.tpUnit, 'USD');

    const ethUsdt = resolveRuleForPosition(rules, { key: 'ETHUSDT:BOTH', symbol: 'ETHUSDT', positionSide: 'BOTH' });
    assert.equal(ethUsdt?.ruleKey, GLOBAL_ALT_RULE_KEY);
    assert.equal(ethUsdt?.rule.tpDelta, '1');
    assert.equal(ethUsdt?.rule.tpUnit, 'PCT');

    const solOverride = resolveRuleForPosition(rules, { key: 'SOLUSDT:LONG', symbol: 'SOLUSDT', positionSide: 'LONG' });
    assert.equal(solOverride?.ruleKey, 'SOLUSDT:LONG');
    assert.equal(solOverride?.rule.autoTp, false);
});

test('목표가 초과 판정 및 LAST 복귀 시 일반 지정가/Chase 분기와 GTX timeInForce를 검증한다', () => {
    // 1. LONG 초과 판정 (목표 50200)
    assert.equal(evaluateTakeProfitExceeded({ direction: 'LONG', targetPrice: '50200', lastPrice: '50300' }).exceeded, true);
    assert.equal(evaluateTakeProfitExceeded({ direction: 'LONG', targetPrice: '50200', lastPrice: '50200' }).exceeded, true);
    assert.equal(evaluateTakeProfitExceeded({ direction: 'LONG', targetPrice: '50200', lastPrice: '50199.9', bidPrice: '50200.0' }).exceeded, true);
    assert.equal(evaluateTakeProfitExceeded({ direction: 'LONG', targetPrice: '50200', lastPrice: '50199.9', bidPrice: '50199.8' }).exceeded, false);

    // 2. SHORT 초과 판정 (목표 49800)
    assert.equal(evaluateTakeProfitExceeded({ direction: 'SHORT', targetPrice: '49800', lastPrice: '49700' }).exceeded, true);
    assert.equal(evaluateTakeProfitExceeded({ direction: 'SHORT', targetPrice: '49800', lastPrice: '49800' }).exceeded, true);
    assert.equal(evaluateTakeProfitExceeded({ direction: 'SHORT', targetPrice: '49800', lastPrice: '49800.1', askPrice: '49800.0' }).exceeded, true);
    assert.equal(evaluateTakeProfitExceeded({ direction: 'SHORT', targetPrice: '49800', lastPrice: '49800.1', askPrice: '49800.2' }).exceeded, false);

    // 3. 복귀 평가: 일반 지정가(chaseOnReturn: false) — 테이커 방지를 위해 정확히 안쪽으로 복귀해야 발동
    assert.equal(evaluateTakeProfitReturn({ direction: 'LONG', targetPrice: '50200', lastPrice: '50200', chaseOnReturn: false }).action, 'WAIT');
    assert.equal(evaluateTakeProfitReturn({ direction: 'LONG', targetPrice: '50200', lastPrice: '50199.5', bidPrice: '50200.0', chaseOnReturn: false }).action, 'WAIT');
    assert.equal(evaluateTakeProfitReturn({ direction: 'LONG', targetPrice: '50200', lastPrice: '50199.5', bidPrice: '50199.4', chaseOnReturn: false }).action, 'TRIGGER_LIMIT');
    assert.equal(evaluateTakeProfitReturn({ direction: 'SHORT', targetPrice: '49800', lastPrice: '49800', chaseOnReturn: false }).action, 'WAIT');
    assert.equal(evaluateTakeProfitReturn({ direction: 'SHORT', targetPrice: '49800', lastPrice: '49800.5', askPrice: '49800.0', chaseOnReturn: false }).action, 'WAIT');
    assert.equal(evaluateTakeProfitReturn({ direction: 'SHORT', targetPrice: '49800', lastPrice: '49800.5', askPrice: '49800.6', chaseOnReturn: false }).action, 'TRIGGER_LIMIT');

    // 4. 복귀 평가: Chase 옵션(chaseOnReturn: true) — 목표가 터치 순간 즉시 Maker Chase 전환
    assert.equal(evaluateTakeProfitReturn({ direction: 'LONG', targetPrice: '50200', lastPrice: '50200.1', chaseOnReturn: true }).action, 'WAIT');
    assert.equal(evaluateTakeProfitReturn({ direction: 'LONG', targetPrice: '50200', lastPrice: '50200.0', chaseOnReturn: true }).action, 'TRIGGER_CHASE');
    assert.equal(evaluateTakeProfitReturn({ direction: 'SHORT', targetPrice: '49800', lastPrice: '49799.9', chaseOnReturn: true }).action, 'WAIT');
    assert.equal(evaluateTakeProfitReturn({ direction: 'SHORT', targetPrice: '49800', lastPrice: '49800.0', chaseOnReturn: true }).action, 'TRIGGER_CHASE');
    // 기본값(chaseOnReturn 생략)도 항상 Chase 로 동작한다
    assert.equal(evaluateTakeProfitReturn({ direction: 'LONG', targetPrice: '50200', lastPrice: '50200.0' }).action, 'TRIGGER_CHASE');
    assert.equal(evaluateTakeProfitReturn({ direction: 'SHORT', targetPrice: '49800', lastPrice: '49800.0' }).action, 'TRIGGER_CHASE');

    // 5. buildTakeProfitPlan timeInForce: GTX 전달 및 미지원 심볼 폴백
    const gtxPlan = buildTakeProfitPlan({
        position: { symbol: 'BTCUSDC', positionSide: 'LONG', direction: 'LONG', sizeAbs: '0.01', entryPrice: '50000' },
        delta: '200',
        rules: BTC_RULES,
        timeInForce: 'GTX',
        clientOrderId: 'chs-tp-gtx-1',
    });
    assert.equal(gtxPlan.ok, true);
    assert.equal(gtxPlan.params.timeInForce, 'GTX');

    const gtcOnlyRules = { ...BTC_RULES, timeInForce: ['GTC'] };
    const fallbackPlan = buildTakeProfitPlan({
        position: { symbol: 'BTCUSDC', positionSide: 'LONG', direction: 'LONG', sizeAbs: '0.01', entryPrice: '50000' },
        delta: '200',
        rules: gtcOnlyRules,
        timeInForce: 'GTX',
        clientOrderId: 'chs-tp-gtc-fallback',
    });
    assert.equal(fallbackPlan.ok, true);
    assert.equal(fallbackPlan.params.timeInForce, 'GTC');
});

test('autoRuleSchema는 글로벌 키·공통 스키마·ALT 기본 오버라이드를 단일 원본으로 제공한다', () => {
    const schema = autoRuleSchema();
    assert.equal(schema.GLOBAL_BTC_RULE_KEY, GLOBAL_BTC_RULE_KEY);
    assert.equal(schema.GLOBAL_ALT_RULE_KEY, GLOBAL_ALT_RULE_KEY);
    assert.equal(schema.DEFAULT_AUTO_RULE.tpDelta, '200');
    assert.equal(schema.DEFAULT_AUTO_RULE.tpExceededChase, true);
    assert.equal(schema.SHARED_AUTO_KEYS.includes('tpExceededChase'), true);
    assert.equal(schema.SHARED_AUTO_KEYS.includes('slEnabled'), true);
    assert.equal(schema.ALT_DEFAULT_OVERRIDES.tpUnit, 'PCT');
    assert.equal(schema.ALT_DEFAULT_OVERRIDES.tpDelta, '1');
});

test('planTakeProfitAdjustment는 기대 timeInForce(GTX)와 기존 GTC 주문이 다르면 교체 대상으로 판정한다', () => {
    const gtcExisting = [{
        symbol: 'BTCUSDC',
        orderId: '9001',
        clientOrderId: 'chs-tp-old',
        side: 'SELL',
        positionSide: 'LONG',
        type: 'LIMIT',
        timeInForce: 'GTC',
        price: '50200.0',
        origQty: '0.010',
        executedQty: '0',
        status: 'NEW',
    }];
    const replaceAdj = planTakeProfitAdjustment({
        openOrders: gtcExisting,
        position: { symbol: 'BTCUSDC', positionSide: 'LONG', direction: 'LONG', sizeAbs: '0.010', entryPrice: '50000' },
        targetPrice: '50200.0',
        rules: BTC_RULES,
        placedOrders: { 9001: { price: '50200.0', origQty: '0.010' } },
        expectedTimeInForce: 'GTX',
    });
    assert.equal(replaceAdj.action, 'REPLACE');
    assert.equal(replaceAdj.cancelOrders.length, 1);

    const keepAdj = planTakeProfitAdjustment({
        openOrders: [{ ...gtcExisting[0], timeInForce: 'GTX' }],
        position: { symbol: 'BTCUSDC', positionSide: 'LONG', direction: 'LONG', sizeAbs: '0.010', entryPrice: '50000' },
        targetPrice: '50200.0',
        rules: BTC_RULES,
        placedOrders: { 9001: { price: '50200.0', origQty: '0.010' } },
        expectedTimeInForce: 'GTX',
    });
    assert.equal(keepAdj.action, 'KEEP');
});
