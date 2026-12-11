import test from 'node:test';
import assert from 'node:assert/strict';

import {
    DCA_PREFIX,
    computeDcaSliceQuantity,
    computeDcaStartTarget,
    dcaClientOrderId,
    evaluateDcaState,
    isManagedDcaOrder,
    settleDcaFillState,
    shouldAbortDcaChaseForPrice,
    simulateDcaSchedule,
} from '../src/core/dca.js';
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

test('독립 물타기 수량 계산은 dcaQtyPct% 비율을 그대로 따르며 100%는 현재 보유수량과 같다', () => {
    const half = computeDcaSliceQuantity({ sizeAbs: '0.2', dcaQtyPct: '50', rules: BTC_RULES });
    assert.equal(half.ok, true);
    assert.equal(half.quantity, '0.100');

    const full = computeDcaSliceQuantity({ sizeAbs: '0.2', dcaQtyPct: '100', rules: BTC_RULES });
    assert.equal(full.ok, true);
    assert.equal(full.quantity, '0.200');

    const dbl = computeDcaSliceQuantity({ sizeAbs: '0.2', dcaQtyPct: '200', rules: BTC_RULES });
    assert.equal(dbl.ok, true);
    assert.equal(dbl.quantity, '0.400');

    const cid = dcaClientOrderId(2, 1700000000000);
    assert.equal(cid.startsWith(DCA_PREFIX), true);
    assert.equal(isManagedDcaOrder({ clientOrderId: cid }), true);
});

test('computeDcaStartTarget과 simulateDcaSchedule은 등간격 발동선·예상손실·완주수량·손절충돌을 정확히 계산한다', () => {
    assert.equal(computeDcaStartTarget({ direction: 'SHORT', basePrice: '50000', gap: '500', gapUnit: 'USD' }).startPrice, '50500');
    assert.equal(computeDcaStartTarget({ direction: 'LONG', basePrice: '50000', gap: '500', gapUnit: 'USD' }).startPrice, '49500');
    assert.equal(computeDcaStartTarget({ direction: 'LONG', basePrice: '100', gap: '2', gapUnit: 'PCT' }).startPrice, '98');

    // 0.01 BTC @ 50000 SHORT, 갭 500$, 물타기 100%, 5회 -> 50500(-5) -> 51000(-15) -> 51500(-35) -> 52000(-75) -> 52500(-155), 완주 0.320
    const sched = simulateDcaSchedule({
        currentSize: '0.01',
        entryPrice: '50000',
        direction: 'SHORT',
        completedCount: 0,
        maxCount: 5,
        dcaGap: '500',
        dcaGapUnit: 'USD',
        dcaQtyPct: '100',
        stepSize: '0.001',
        minQty: '0.001',
        priceDecimals: 1,
        slEnabled: true,
        slLoss: '100',
    });
    assert.equal(sched.doneCount, 0);
    assert.equal(sched.remainingCount, 5);
    assert.equal(sched.finalQty, '0.320');
    assert.equal(sched.finalAvgPrice, '52015.6');
    assert.deepEqual(
        sched.steps.map((s) => ({ price: s.price, lossText: s.lossText })),
        [
            { price: '50500', lossText: '5' },
            { price: '51000', lossText: '15' },
            { price: '51500', lossText: '35' },
            { price: '52000', lossText: '75' },
            { price: '52500', lossText: '155' },
        ],
    );
    assert.equal(sched.slCollision?.stepNum, 5);
    assert.equal(sched.slCollision?.lossText, '155');
});

test('가격 갭 기반 독립 물타기는 빔 피크 추적 후 회귀폭 꺾임 Chase, 손절 우선, 직전가 가드를 검증한다', () => {
    const shortPos = { sizeAbs: '0.01', direction: 'SHORT', entryPrice: '50000' };

    // 1회차(진입 50000, 갭 500 -> 시작선 50500): 50400은 아직 IDLE
    const idle1 = evaluateDcaState({
        state: { armed: false, count: 0 },
        position: shortPos,
        refPrice: '50400',
        unrealizedPnl: '-4',
        dcaGap: '500',
        dcaGapUnit: 'USD',
        dcaOffset: '100',
        dcaUnit: 'USD',
        dcaQtyPct: '100',
        slLoss: '200',
        slEnabled: false,
        dcaMaxCount: 5,
    });
    assert.equal(idle1.action, 'IDLE');
    assert.equal(idle1.startPrice, '50500');

    // 피뢰침으로 50700(+700$)까지 쏘면 즉시 물타지 않고 ARMED (Peak 50700, 발동 50600)
    const armed = evaluateDcaState({
        state: { armed: false, count: 0 },
        position: shortPos,
        refPrice: '50700',
        unrealizedPnl: '-7',
        dcaGap: '500',
        dcaGapUnit: 'USD',
        dcaOffset: '100',
        dcaUnit: 'USD',
        dcaQtyPct: '100',
        slLoss: '200',
        slEnabled: false,
        dcaMaxCount: 5,
    });
    assert.equal(armed.action, 'ARMED');
    assert.equal(armed.peakPrice, '50700');
    assert.equal(armed.triggerPrice, '50600');

    // 50700에서 회귀폭 100$ 내려온 50600에서 TRIGGER!
    const trig1 = evaluateDcaState({
        state: { armed: true, peakPrice: '50700', count: 0 },
        position: shortPos,
        refPrice: '50600',
        unrealizedPnl: '-6',
        dcaGap: '500',
        dcaGapUnit: 'USD',
        dcaOffset: '100',
        dcaUnit: 'USD',
        dcaQtyPct: '100',
        slLoss: '200',
        slEnabled: false,
        dcaMaxCount: 5,
    });
    assert.equal(trig1.action, 'TRIGGER');

    // 2회차(1차 체결 50600 기준 + 500 = 시작선 51100): 51000은 IDLE
    const idle2 = evaluateDcaState({
        state: { armed: false, count: 1, lastDcaPrice: '50600' },
        position: { sizeAbs: '0.02', direction: 'SHORT', entryPrice: '50300' },
        refPrice: '51000',
        unrealizedPnl: '-14',
        dcaGap: '500',
        dcaGapUnit: 'USD',
        dcaOffset: '100',
        dcaUnit: 'USD',
        dcaQtyPct: '100',
        slLoss: '200',
        slEnabled: false,
        dcaMaxCount: 5,
    });
    assert.equal(idle2.action, 'IDLE');
    assert.equal(idle2.startPrice, '51100');

    // 직전 물타기가(50800) 이하로 밀리면 BLOCKED_LAST_DCA (시작선 50800+200=51000 돌파 후 200 회귀)
    const blockedEqual = evaluateDcaState({
        state: { armed: true, peakPrice: '51000', count: 2, lastDcaPrice: '50800' },
        position: { sizeAbs: '0.04', direction: 'SHORT', entryPrice: '50400' },
        refPrice: '50800',
        unrealizedPnl: '-16',
        dcaGap: '200',
        dcaGapUnit: 'USD',
        dcaOffset: '200',
        dcaUnit: 'USD',
        dcaQtyPct: '100',
        slLoss: '200',
        slEnabled: true,
        dcaMaxCount: 5,
    });
    assert.equal(blockedEqual.action, 'BLOCKED_LAST_DCA');

    // ARMED 중 갭을 넓혀 기존 Peak가 새 시작선에 못 미치면 IDLE로 해제
    const disarmedAfterGapWiden = evaluateDcaState({
        state: { armed: true, peakPrice: '50550', count: 0 },
        position: shortPos,
        refPrice: '50500',
        unrealizedPnl: '-5',
        dcaGap: '800',
        dcaGapUnit: 'USD',
        dcaOffset: '100',
        dcaUnit: 'USD',
        dcaQtyPct: '100',
        slLoss: '200',
        slEnabled: false,
        dcaMaxCount: 4,
    });
    assert.equal(disarmedAfterGapWiden.action, 'IDLE');
    assert.equal(disarmedAfterGapWiden.armed, false);
    assert.equal(disarmedAfterGapWiden.peakPrice, null);
    assert.equal(disarmedAfterGapWiden.startPrice, '50800');

    // 손절 한도 도달 시 DISARM_FOR_SL
    const slPriority = evaluateDcaState({
        state: { armed: true, peakPrice: '51500', count: 2, lastDcaPrice: '50800' },
        position: { sizeAbs: '0.04', direction: 'SHORT', entryPrice: '50400' },
        refPrice: '55400',
        unrealizedPnl: '-200',
        dcaGap: '500',
        dcaGapUnit: 'USD',
        dcaOffset: '200',
        dcaUnit: 'USD',
        dcaQtyPct: '100',
        slLoss: '200',
        slEnabled: true,
        dcaMaxCount: 5,
    });
    assert.equal(slPriority.action, 'DISARM_FOR_SL');

    assert.deepEqual(
        shouldAbortDcaChaseForPrice({
            direction: 'SHORT',
            peakPrice: '51000',
            refPrice: '51010',
            entryPrice: '50000',
        }),
        { abort: true, reason: 'NEW_PEAK' },
    );

    // 갭·비율·최대횟수가 0 또는 빈 문자열이면 WAIT로 안전 차단
    for (const patch of [
        { dcaGap: '0' },
        { dcaGap: '' },
        { dcaQtyPct: '0' },
        { dcaMaxCount: '0' },
        { dcaMaxCount: '' },
    ]) {
        const guarded = evaluateDcaState({
            state: { armed: false, count: 0 },
            position: shortPos,
            refPrice: '50500',
            unrealizedPnl: '-5',
            dcaGap: '400',
            dcaGapUnit: 'USD',
            dcaOffset: '50',
            dcaUnit: 'USD',
            dcaQtyPct: '100',
            slLoss: '200',
            slEnabled: false,
            dcaMaxCount: 4,
            ...patch,
        });
        assert.equal(guarded.action, 'WAIT');
    }

    const settledFill = settleDcaFillState({
        prevState: { count: 0, armed: true, peakPrice: '46330', lastDcaPrice: null },
        status: 'FILLED',
        price: '46346.5',
        avgPrice: '46346.5',
        executedQty: '0.050',
    });
    assert.equal(settledFill.filled, true);
    assert.deepEqual(settledFill.nextState, {
        count: 1,
        armed: false,
        peakPrice: null,
        lastDcaPrice: '46346.5',
    });

    const settledCancelEmpty = settleDcaFillState({
        prevState: { count: 1, armed: true, peakPrice: '46200', lastDcaPrice: '46346.5' },
        status: 'CANCELED',
        price: '46210',
        avgPrice: '0',
        executedQty: '0',
    });
    assert.equal(settledCancelEmpty.filled, false);
    assert.deepEqual(settledCancelEmpty.nextState, {
        count: 1,
        armed: false,
        peakPrice: null,
        lastDcaPrice: '46346.5',
    });
});
