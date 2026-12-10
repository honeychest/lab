import test from 'node:test';
import assert from 'node:assert/strict';

import {
    DCA_PREFIX,
    REENTRY_PREFIX,
    buildReentryEntryParams,
    computeDcaSliceQuantity,
    computeReentryTriggerPrice,
    dcaClientOrderId,
    evaluateDcaState,
    evaluateReentrySlot,
    isBetterThanSlPrice,
    isFullSlMode,
    isManagedDcaOrder,
    isManagedReentryOrder,
    isPriceImprovingEntry,
    reentryClientOrderId,
    shouldAbortChaseForPrice,
    shouldAbortDcaChaseForPrice,
    shouldUpdatePriceByBasis,
    updateSlotPeak,
} from '../src/core/reentry.js';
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

test('재진입 주문 식별자(chs-re-) 생성과 판별이 정확하다', () => {
    const cid = reentryClientOrderId(1, 1700000000000);
    assert.equal(cid.startsWith(REENTRY_PREFIX), true);
    assert.equal(isManagedReentryOrder({ clientOrderId: cid }), true);
    assert.equal(isManagedReentryOrder({ c: cid }), true);
    assert.equal(isManagedReentryOrder({ clientOrderId: 'chs-sl-abc' }), false);
    assert.equal(isManagedReentryOrder({ clientOrderId: 'manual-1' }), false);
});

test('USD 와 PCT 단위로 Peak ± 회귀폭 발동가를 정확히 계산한다', () => {
    const shortUsd = computeReentryTriggerPrice({
        direction: 'SHORT',
        peakPrice: '48200',
        offset: '100',
        unit: 'USD',
    });
    assert.equal(shortUsd.ok, true);
    assert.equal(shortUsd.triggerPrice, '48100');

    const longPct = computeReentryTriggerPrice({
        direction: 'LONG',
        peakPrice: '100',
        offset: '0.3',
        unit: 'PCT',
    });
    assert.equal(longPct.ok, true);
    assert.equal(longPct.triggerPrice, '100.3');

    const bad = computeReentryTriggerPrice({
        direction: 'SHORT',
        peakPrice: '50',
        offset: '100',
        unit: 'USD',
    });
    assert.equal(bad.ok, false);

    // 0 회귀폭 허용: Peak === 발동가 (즉각 재진입/테스트용), 음수는 거부
    const zeroOffset = computeReentryTriggerPrice({
        direction: 'SHORT',
        peakPrice: '50457.1',
        offset: '0',
        unit: 'USD',
    });
    assert.equal(zeroOffset.ok, true);
    assert.equal(zeroOffset.triggerPrice, '50457.1');

    const negOffset = computeReentryTriggerPrice({
        direction: 'SHORT',
        peakPrice: '50457.1',
        offset: '-1',
        unit: 'USD',
    });
    assert.equal(negOffset.ok, false);

    const zeroEval = evaluateReentrySlot({
        slot: { direction: 'SHORT', slPrice: '50457.1', peakPrice: '50457.1', qty: '0.008' },
        position: { sizeAbs: '0.034', direction: 'SHORT', entryPrice: '50251.7' },
        refPrice: '50457.1',
        offset: '0',
        unit: 'USD',
    });
    assert.equal(zeroEval.action, 'TRIGGER');
});

test('SHORT 피뢰침 즉시 회귀 vs 추가 상승 후 회귀(Trailing Peak) 시나리오를 정확히 판정한다', () => {
    const shortPos = { positionAmt: '-0.3', entryPrice: '47000' };
    const slot = {
        id: 'BTCUSDC:BOTH:1001',
        direction: 'SHORT',
        slPrice: '47900',
        peakPrice: '47900',
        qty: '0.1',
    };

    // 1) 피뢰침: 47900 손절 직후 47800 으로 100$ 바로 내려오면 즉시 발동
    const immediate = evaluateReentrySlot({
        slot,
        position: shortPos,
        refPrice: '47800',
        offset: '100',
        unit: 'USD',
    });
    assert.equal(immediate.action, 'TRIGGER');
    assert.equal(immediate.peakPrice, '47900');

    // 2) 오버슈트: 48200 까지 더 치솟으면 Peak 가 48200 으로 따라 올라감 (발동가 48100)
    const overshoot = evaluateReentrySlot({
        slot,
        position: shortPos,
        refPrice: '48200',
        offset: '100',
        unit: 'USD',
    });
    assert.equal(overshoot.action, 'WAIT');
    assert.equal(overshoot.peakPrice, '48200');
    assert.equal(overshoot.peakUpdated, true);
    assert.equal(overshoot.triggerPrice, '48100');

    // 48150 아직 50$만 내려왔으면 대기
    const slotAfterOvershoot = { ...slot, peakPrice: overshoot.peakPrice };
    const halfway = evaluateReentrySlot({
        slot: slotAfterOvershoot,
        position: shortPos,
        refPrice: '48150',
        offset: '100',
        unit: 'USD',
    });
    assert.equal(halfway.action, 'WAIT');
    assert.equal(halfway.peakPrice, '48200');

    // 48100 도달 시 손절가(47900)보다 더 비싼 48100 에서 재진입 발동
    const pullback = evaluateReentrySlot({
        slot: slotAfterOvershoot,
        position: shortPos,
        refPrice: '48100',
        offset: '100',
        unit: 'USD',
    });
    assert.equal(pullback.action, 'TRIGGER');
    assert.equal(pullback.qty, '0.1');
});

test('LONG 포지션은 저점(min Peak) 갱신 후 회귀 상승(+offset) 시 발동한다', () => {
    const longPos = { positionAmt: '0.3', entryPrice: '47000' };
    let peak = '45100';

    const p1 = updateSlotPeak({ direction: 'LONG', peakPrice: peak, refPrice: '44800' });
    assert.equal(p1.updated, true);
    assert.equal(p1.peakPrice, '44800');
    peak = p1.peakPrice;

    const slot = { direction: 'LONG', slPrice: '45100', peakPrice: peak, qty: '0.1' };
    const waitRes = evaluateReentrySlot({ slot, position: longPos, refPrice: '44850', offset: '100', unit: 'USD' });
    assert.equal(waitRes.action, 'WAIT');
    assert.equal(waitRes.triggerPrice, '44900');

    const hitRes = evaluateReentrySlot({ slot, position: longPos, refPrice: '44900', offset: '100', unit: 'USD' });
    assert.equal(hitRes.action, 'TRIGGER');
});

test('평균단가를 유리하게 개선하지 못하는 구간(이미 수익권 복귀)에서는 재진입하지 않는다', () => {
    assert.equal(isPriceImprovingEntry({ direction: 'SHORT', refPrice: '47001', entryPrice: '47000' }), true);
    assert.equal(isPriceImprovingEntry({ direction: 'SHORT', refPrice: '47000', entryPrice: '47000' }), false);
    assert.equal(isPriceImprovingEntry({ direction: 'LONG', refPrice: '46999', entryPrice: '47000' }), true);
    assert.equal(isPriceImprovingEntry({ direction: 'LONG', refPrice: '47000', entryPrice: '47000' }), false);

    const shortPos = { positionAmt: '-0.2', entryPrice: '47000' };
    const slot = { direction: 'SHORT', slPrice: '47900', peakPrice: '47900', qty: '0.05' };
    const blocked = evaluateReentrySlot({
        slot,
        position: shortPos,
        refPrice: '46950',
        offset: '100',
        unit: 'USD',
    });
    assert.equal(blocked.action, 'BLOCKED_ENTRY_PRICE');
});

test('포지션 종료 또는 방향 전환 시 대기 슬롯은 DISCARD 처리한다', () => {
    const slot = { direction: 'SHORT', slPrice: '47900', peakPrice: '47900', qty: '0.1' };
    assert.equal(
        evaluateReentrySlot({ slot, position: null, refPrice: '47800', offset: '100', unit: 'USD' }).action,
        'DISCARD',
    );
    assert.equal(
        evaluateReentrySlot({ slot, position: { positionAmt: '0', entryPrice: '0' }, refPrice: '47800', offset: '100', unit: 'USD' }).action,
        'DISCARD',
    );
    assert.equal(
        evaluateReentrySlot({ slot, position: { positionAmt: '0.2', entryPrice: '47000' }, refPrice: '47800', offset: '100', unit: 'USD' }).action,
        'DISCARD',
    );

    // 백그라운드 내부 정규화 포지션 형태(sizeAbs + direction, positionAmt 없음) 검증
    assert.equal(
        evaluateReentrySlot({ slot, position: { sizeAbs: '0.034', direction: 'SHORT', entryPrice: '47000' }, refPrice: '47800', offset: '100', unit: 'USD' }).action,
        'TRIGGER',
    );
    assert.equal(
        evaluateReentrySlot({ slot, position: { sizeAbs: '0', direction: 'SHORT', entryPrice: '47000' }, refPrice: '47800', offset: '100', unit: 'USD' }).action,
        'DISCARD',
    );
});

test('Maker Chase 진행 중 손절가 재돌파 또는 평단가 불리 구간 진입 시 추적을 중단한다', () => {
    assert.deepEqual(
        shouldAbortChaseForPrice({ direction: 'SHORT', slPrice: '47900', refPrice: '47901', entryPrice: '47000' }),
        { abort: true, reason: 'WORSENED_PAST_SL' },
    );
    assert.deepEqual(
        shouldAbortChaseForPrice({ direction: 'SHORT', slPrice: '47900', refPrice: '46990', entryPrice: '47000' }),
        { abort: true, reason: 'NO_LONGER_IMPROVING_ENTRY' },
    );
    assert.deepEqual(
        shouldAbortChaseForPrice({ direction: 'SHORT', slPrice: '47900', refPrice: '47750', entryPrice: '47000' }),
        { abort: false },
    );

    assert.deepEqual(
        shouldAbortChaseForPrice({ direction: 'LONG', slPrice: '45100', refPrice: '45099', entryPrice: '47000' }),
        { abort: true, reason: 'WORSENED_PAST_SL' },
    );
    assert.deepEqual(
        shouldAbortChaseForPrice({ direction: 'LONG', slPrice: '45100', refPrice: '47010', entryPrice: '47000' }),
        { abort: true, reason: 'NO_LONGER_IMPROVING_ENTRY' },
    );
});

test('buildReentryEntryParams 는 수량 정렬과 GTX Maker 진입 파라미터를 생성한다', () => {
    const shortOrder = buildReentryEntryParams({
        symbol: 'BTCUSDC',
        positionSide: 'BOTH',
        direction: 'SHORT',
        quantity: '0.0254',
        bidPrice: '47799.0',
        askPrice: '47800.0',
        tickOffset: 0,
        rules: BTC_RULES,
        clientOrderId: 'chs-re-test-1',
    });
    assert.equal(shortOrder.ok, true);
    assert.equal(shortOrder.orderSide, 'SELL');
    assert.equal(shortOrder.params.side, 'SELL');
    assert.equal(shortOrder.params.quantity, '0.025');
    assert.equal(shortOrder.params.price, '47800.0');
    assert.equal(shortOrder.params.timeInForce, 'GTX');
    assert.equal(shortOrder.params.reduceOnly, undefined);
    assert.equal(shortOrder.params.newClientOrderId, 'chs-re-test-1');

    const longOrder = buildReentryEntryParams({
        symbol: 'BTCUSDC',
        positionSide: 'BOTH',
        direction: 'LONG',
        quantity: '0.01',
        bidPrice: '45200.0',
        askPrice: '45201.0',
        tickOffset: 1,
        rules: BTC_RULES,
        clientOrderId: 'chs-re-test-2',
    });
    assert.equal(longOrder.ok, true);
    assert.equal(longOrder.orderSide, 'BUY');
    assert.equal(longOrder.params.price, '45199.9');
});

test('기준가격 필터(shouldUpdatePriceByBasis)는 규칙과 일치하는 스트림만 허용한다', () => {
    assert.equal(shouldUpdatePriceByBasis('LAST', undefined), true);
    assert.equal(shouldUpdatePriceByBasis('LAST', 'LAST'), true);
    assert.equal(shouldUpdatePriceByBasis('MARK', 'LAST'), false);
    assert.equal(shouldUpdatePriceByBasis('MARK', 'MARK'), true);
});

test('유리한 가격만(onlyBetter) 가드는 손절가보다 나쁜 재진입과 Chase 추격을 차단한다', () => {
    assert.equal(isBetterThanSlPrice({ direction: 'SHORT', refPrice: '50000', slPrice: '50000' }), true);
    assert.equal(isBetterThanSlPrice({ direction: 'SHORT', refPrice: '49999', slPrice: '50000' }), false);
    assert.equal(isBetterThanSlPrice({ direction: 'LONG', refPrice: '50000', slPrice: '50000' }), true);
    assert.equal(isBetterThanSlPrice({ direction: 'LONG', refPrice: '50001', slPrice: '50000' }), false);

    const shortPos = { sizeAbs: '0.2', direction: 'SHORT', entryPrice: '49000' };
    const flatPeakSlot = { direction: 'SHORT', slPrice: '50000', peakPrice: '50000', qty: '0.04' };
    assert.equal(
        evaluateReentrySlot({ slot: flatPeakSlot, position: shortPos, refPrice: '49975', offset: '25', unit: 'USD', onlyBetter: true }).action,
        'BLOCKED_WORSE_THAN_SL',
    );
    assert.equal(
        evaluateReentrySlot({ slot: flatPeakSlot, position: shortPos, refPrice: '49975', offset: '25', unit: 'USD', onlyBetter: false }).action,
        'TRIGGER',
    );

    const extendedPeakSlot = { direction: 'SHORT', slPrice: '50000', peakPrice: '50150', qty: '0.04' };
    assert.equal(
        evaluateReentrySlot({ slot: extendedPeakSlot, position: shortPos, refPrice: '50100', offset: '50', unit: 'USD', onlyBetter: true }).action,
        'TRIGGER',
    );

    assert.deepEqual(
        shouldAbortChaseForPrice({ direction: 'SHORT', slPrice: '50000', peakPrice: '50150', refPrice: '50120', entryPrice: '49000', onlyBetter: true }),
        { abort: false },
    );
    assert.deepEqual(
        shouldAbortChaseForPrice({ direction: 'SHORT', slPrice: '50000', peakPrice: '50150', refPrice: '50151', entryPrice: '49000', onlyBetter: true }),
        { abort: true, reason: 'WORSENED_PAST_SL' },
    );
    assert.deepEqual(
        shouldAbortChaseForPrice({ direction: 'SHORT', slPrice: '50000', peakPrice: '50150', refPrice: '49999', entryPrice: '49000', onlyBetter: true }),
        { abort: true, reason: 'WORSE_THAN_SL' },
    );
});

test('100% 전량 손절 모드에서는 물 먼저 타기와 수량 계산을 비활성화한다', () => {
    assert.equal(isFullSlMode('100'), true);
    assert.equal(isFullSlMode(100), true);
    assert.equal(isFullSlMode('50'), false);

    assert.equal(computeDcaSliceQuantity({ sizeAbs: '0.2', slPct: '100', rules: BTC_RULES }).ok, false);
    assert.equal(computeDcaSliceQuantity({ sizeAbs: '0.2', slPct: '20', rules: BTC_RULES }).quantity, '0.040');
    assert.equal(computeDcaSliceQuantity({ sizeAbs: '0.2', slPct: '50', rules: BTC_RULES }).quantity, '0.100');

    const cid = dcaClientOrderId(2, 1700000000000);
    assert.equal(cid.startsWith(DCA_PREFIX), true);
    assert.equal(isManagedDcaOrder({ clientOrderId: cid }), true);

    const shortPos = { sizeAbs: '0.2', direction: 'SHORT', entryPrice: '50000' };
    assert.equal(
        evaluateDcaState({
            position: shortPos,
            refPrice: '50500',
            unrealizedPnl: '-100',
            dcaLoss: '50',
            dcaOffset: '100',
            slPct: '100',
            slLoss: '200',
            slEnabled: true,
        }).action,
        'DISARM',
    );
});

test('물 먼저 타기(Trailing DCA) 상태 전이·손절 우선·직전 물타기가 가드를 검증한다', () => {
    const shortPos = { sizeAbs: '0.2', direction: 'SHORT', entryPrice: '50000' };

    // 손실 50$ 미만이면 IDLE
    const idle = evaluateDcaState({
        state: { armed: false, count: 0 },
        position: shortPos,
        refPrice: '50100',
        unrealizedPnl: '-20',
        dcaLoss: '50',
        dcaOffset: '200',
        slPct: '20',
        slLoss: '200',
        slEnabled: true,
        dcaMaxCount: 2,
    });
    assert.equal(idle.action, 'IDLE');
    assert.equal(idle.armed, false);

    // 손실 50$ 도달 시 ARMED & Peak 추적 시작
    const armed = evaluateDcaState({
        state: { armed: false, count: 0 },
        position: shortPos,
        refPrice: '50300',
        unrealizedPnl: '-60',
        dcaLoss: '50',
        dcaOffset: '200',
        slPct: '20',
        slLoss: '200',
        slEnabled: true,
        dcaMaxCount: 2,
    });
    assert.equal(armed.action, 'ARMED');
    assert.equal(armed.peakPrice, '50300');

    // 51000 찍으면 Peak 51000, 발동가 50800
    const peakUp = evaluateDcaState({
        state: { armed: true, peakPrice: armed.peakPrice, count: 0 },
        position: shortPos,
        refPrice: '51000',
        unrealizedPnl: '-200',
        dcaLoss: '50',
        dcaOffset: '200',
        slPct: '20',
        slLoss: '300',
        slEnabled: true,
        dcaMaxCount: 2,
    });
    assert.equal(peakUp.action, 'ARMED');
    assert.equal(peakUp.peakPrice, '51000');
    assert.equal(peakUp.triggerPrice, '50800');

    // 50800 으로 회귀 시 TRIGGER
    const triggered = evaluateDcaState({
        state: { armed: true, peakPrice: '51000', count: 0 },
        position: shortPos,
        refPrice: '50800',
        unrealizedPnl: '-160',
        dcaLoss: '50',
        dcaOffset: '200',
        slPct: '20',
        slLoss: '300',
        slEnabled: true,
        dcaMaxCount: 2,
    });
    assert.equal(triggered.action, 'TRIGGER');

    // 손절 기준(-300$) 도달 시 손절 우선 해제
    const slPriority = evaluateDcaState({
        state: { armed: true, peakPrice: '51000', count: 0 },
        position: shortPos,
        refPrice: '51500',
        unrealizedPnl: '-300',
        dcaLoss: '50',
        dcaOffset: '200',
        slPct: '20',
        slLoss: '300',
        slEnabled: true,
        dcaMaxCount: 2,
    });
    assert.equal(slPriority.action, 'DISARM_FOR_SL');

    // 2회차는 직전 물타기가(50800)보다 유리한 가격(> 50800)에서만 발동
    const blockedLast = evaluateDcaState({
        state: { armed: true, peakPrice: '50950', count: 1, lastDcaPrice: '50800' },
        position: shortPos,
        refPrice: '50750',
        unrealizedPnl: '-150',
        dcaLoss: '50',
        dcaOffset: '200',
        slPct: '20',
        slLoss: '300',
        slEnabled: true,
        dcaMaxCount: 2,
    });
    assert.equal(blockedLast.action, 'BLOCKED_LAST_DCA');

    assert.deepEqual(
        shouldAbortDcaChaseForPrice({
            direction: 'SHORT',
            peakPrice: '51000',
            refPrice: '51500',
            entryPrice: '50000',
            unrealizedPnl: '-300',
            slLoss: '300',
            slEnabled: true,
        }),
        { abort: true, reason: 'SL_PRIORITY' },
    );
    assert.deepEqual(
        shouldAbortDcaChaseForPrice({
            direction: 'SHORT',
            peakPrice: '51000',
            refPrice: '51010',
            entryPrice: '50000',
        }),
        { abort: true, reason: 'NEW_PEAK' },
    );
});
