import test from 'node:test';
import assert from 'node:assert/strict';

import * as D from '../src/core/decimal.js';
import { toSymbolRules } from '../src/core/filters.js';
import {
    BREAKOUT_PREFIX,
    SL_PREFIX,
    TP_PREFIX,
    VOL_PREFIX,
    buildManagedLimitOrderParams,
    buildOrderByProfile,
    computeTargetPrice,
    computeUnitDelta,
    directionJobKey,
    orderMatchesPositionSide,
    parsePositionDirection,
    quoteStrategyFor,
    remainingOrderQty,
    resolveMakerQuotePrice,
    MANUAL_GTX_PREFIX,
    alignOrderPrice,
    buildManualGtxOrderParams,
    isManagedManualGtxOrder,
    manualGtxClientOrderId,
    resolveOffsetMakerQuotePrice,
} from '../src/core/order-strategy.js';
import { formatFinalUsdTag, formatPrice, previewStopLossSlice } from '../src/content/format.js';
import { computeSliceQuantity, findTpOrdersToCancelForSl } from '../src/core/stop-loss.js';
import { diffManagedTakeProfitOrders, isAutoTpOrderUnmodified } from '../src/core/take-profit.js';
import {
    DEFAULT_CANCEL_GAP_USD,
    clampBreakoutEntryPrice,
    normalizeBreakoutConfig,
} from '../src/core/breakout.js';
import { normalizeVolConfig } from '../src/core/volume-dca.js';
import { autoKeyCandidates, resolvePreferredAutoKey } from '../src/content/auto-rules.js';

const ETH_RULES = toSymbolRules({
    symbol: 'ETHUSDC',
    status: 'TRADING',
    orderTypes: ['LIMIT', 'MARKET'],
    timeInForce: ['GTC', 'GTX'],
    filters: [
        { filterType: 'PRICE_FILTER', tickSize: '0.01', minPrice: '1', maxPrice: '1000000' },
        { filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001', maxQty: '1000' },
        { filterType: 'MIN_NOTIONAL', notional: '5' },
        { filterType: 'PERCENT_PRICE', multiplierUp: '1.10', multiplierDown: '0.90' },
    ],
});

test('quoteStrategyFor 와 resolveMakerQuotePrice 는 ENTRY/CLOSE × LONG/SHORT 호가 전략을 정확히 선택한다', () => {
    assert.equal(quoteStrategyFor('ENTRY', 'LONG')?.orderSide, 'BUY');
    assert.equal(quoteStrategyFor('ENTRY', 'SHORT')?.orderSide, 'SELL');
    assert.equal(quoteStrategyFor('CLOSE', 'LONG')?.orderSide, 'SELL');
    assert.equal(quoteStrategyFor('CLOSE', 'SHORT')?.orderSide, 'BUY');

    const entryLong = resolveMakerQuotePrice({
        intent: 'ENTRY',
        direction: 'LONG',
        bidPrice: '2000.00',
        askPrice: '2000.10',
        rules: ETH_RULES,
        tickOffset: 2,
    });
    assert.equal(entryLong.price, '1999.98');

    const closeLong = resolveMakerQuotePrice({
        intent: 'CLOSE',
        direction: 'LONG',
        bidPrice: '2000.00',
        askPrice: '2000.10',
        rules: ETH_RULES,
        tickOffset: 2,
    });
    assert.equal(closeLong.price, '2000.12');
});

test('buildManagedLimitOrderParams 는 ENTRY/CLOSE 정책(minNotional·reduceOnly·접두사)을 일관되게 생성한다', () => {
    const entry = buildManagedLimitOrderParams({
        intent: 'ENTRY',
        symbol: 'ETHUSDC',
        positionSide: 'BOTH',
        direction: 'LONG',
        quantity: '0.100',
        price: '2000.00',
        rules: ETH_RULES,
        clientOrderPrefix: BREAKOUT_PREFIX,
    });
    assert.equal(entry.ok, true);
    assert.equal(entry.params.side, 'BUY');
    assert.equal(entry.params.reduceOnly, undefined);
    assert.equal(entry.params.newClientOrderId.startsWith(BREAKOUT_PREFIX), true);

    const lowNotionalEntry = buildManagedLimitOrderParams({
        intent: 'ENTRY',
        symbol: 'ETHUSDC',
        positionSide: 'BOTH',
        direction: 'LONG',
        quantity: '0.001',
        price: '2000.00',
        rules: ETH_RULES,
        clientOrderPrefix: VOL_PREFIX,
    });
    assert.equal(lowNotionalEntry.ok, false);

    const lowNotionalClose = buildManagedLimitOrderParams({
        intent: 'CLOSE',
        symbol: 'ETHUSDC',
        positionSide: 'BOTH',
        direction: 'LONG',
        quantity: '0.001',
        price: '2000.00',
        rules: ETH_RULES,
        clientOrderPrefix: SL_PREFIX,
    });
    assert.equal(lowNotionalClose.ok, true);
    assert.equal(lowNotionalClose.params.side, 'SELL');
    assert.equal(lowNotionalClose.params.reduceOnly, 'true');
    assert.equal(lowNotionalClose.params.newClientOrderId.startsWith(SL_PREFIX), true);
});

test('directionJobKey, orderMatchesPositionSide, remainingOrderQty, computeUnitDelta 가 일관되게 동작한다', () => {
    assert.equal(directionJobKey(' ethusdc ', 'short'), 'ETHUSDC:SHORT');
    assert.equal(directionJobKey('bad', 'LONG'), null);
    assert.equal(orderMatchesPositionSide({ positionSide: 'BOTH' }, 'BOTH'), true);
    assert.equal(orderMatchesPositionSide({}, 'BOTH'), true);
    assert.equal(orderMatchesPositionSide({ positionSide: 'LONG' }, 'SHORT'), false);

    assert.equal(D.format(remainingOrderQty({ origQty: '1.500', executedQty: '0.250' }), 3), '1.250');
    assert.equal(remainingOrderQty({ origQty: '1.000', executedQty: '1.500' }), 0n);

    const pctDelta = computeUnitDelta({
        baseScaled: D.fromString('2000'),
        deltaScaled: D.fromString('1.5'),
        unit: 'PCT',
    });
    assert.equal(D.format(pctDelta, 2), '30.00');
    assert.equal(TP_PREFIX, 'chs-tp-');
});

test('content/format.js 는 core/stop-loss.js 기반 SL 미리보기와 표시 포맷을 제공한다', () => {
    const slice = previewStopLossSlice({
        currentSize: '1.000',
        baselineQty: '1.000',
        pct: 10,
        stepSize: '0.001',
        minQty: '0.001',
        stepDecimals: 3,
    });
    assert.deepEqual(slice, { quantity: '0.100', clampedToMin: false, isFull: false });
    assert.equal(formatPrice('1234.567', 2), '1234.57');
    assert.equal(formatFinalUsdTag(1, 3000, { maxPositionUsd: 2000 }), '한도초과 ≈ $3,000');
});

test('회귀: findTpOrdersToCancelForSl 과 diffManagedTakeProfitOrders 는 잘못된 origQty 에 대해 보수적 폴백을 유지한다', () => {
    const malformedTpOrders = [
        {
            symbol: 'BTCUSDC',
            orderId: '901',
            clientOrderId: 'chs-tp-bad',
            positionSide: 'LONG',
            price: '50000.0',
            origQty: 'not-a-number',
            executedQty: '0',
            status: 'NEW',
        },
    ];
    const slToCancel = findTpOrdersToCancelForSl({
        openOrders: malformedTpOrders,
        symbol: 'BTCUSDC',
        positionSide: 'LONG',
        currentSize: '1.000',
        slQty: '0.100',
    });
    assert.deepEqual(slToCancel.map((o) => o.orderId), ['901']);

    const diff = diffManagedTakeProfitOrders({
        openOrders: malformedTpOrders,
        symbol: 'BTCUSDC',
        positionSide: 'LONG',
        targetPrice: '50000.0',
        targetQty: '0',
    });
    assert.equal(diff.action, 'REPLACE');
    assert.deepEqual(diff.cancelOrders.map((o) => o.orderId), ['901']);

    const placedOrders = {
        '301': { symbol: 'BTCUSDC', positionSide: 'LONG', price: '50200.0', origQty: '1.000' },
    };
    assert.equal(isAutoTpOrderUnmodified({ i: '301', c: 'chs-tp-1', p: '50200.00', q: '1.000' }, placedOrders), true);
    assert.equal(isAutoTpOrderUnmodified({ i: '301', c: 'chs-tp-1', p: '50300.0', q: '1.000' }, placedOrders), false);
});

test('회귀: previewStopLossSlice, resolveMakerQuotePrice, buildManagedLimitOrderParams 는 비정상 입력에서도 예외 없이 안전하게 처리한다', () => {
    assert.equal(previewStopLossSlice({
        currentSize: '1.000',
        baselineQty: '1.000',
        pct: 10,
        stepSize: '0',
        minQty: '0.001',
    }), null);
    assert.equal(previewStopLossSlice({
        currentSize: '1.000',
        baselineQty: '1.000',
        pct: 10,
        stepSize: '0.001',
        minQty: '0',
    }), null);
    assert.equal(previewStopLossSlice({
        currentSize: 'invalid',
        baselineQty: '1.000',
        pct: 10,
        stepSize: '0.001',
        minQty: '0.001',
    }), null);
    assert.deepEqual(previewStopLossSlice({
        currentSize: '1.000',
        baselineQty: 'broken',
        pct: 10,
        stepSize: '0.001',
        minQty: '0.001',
        stepDecimals: 3,
    }), { quantity: '0.100', clampedToMin: false, isFull: false });

    const invalidDir = resolveMakerQuotePrice({
        intent: 'ENTRY',
        direction: 'SIDEWAYS',
        bidPrice: '2000.00',
        askPrice: '2000.10',
        rules: {},
    });
    assert.equal(invalidDir.ok, false);
    assert.match(invalidDir.reason, /방향|전략/);

    const badMark = buildManagedLimitOrderParams({
        intent: 'ENTRY',
        symbol: 'ETHUSDC',
        positionSide: 'BOTH',
        direction: 'LONG',
        quantity: '0.100',
        price: '2000.00',
        markPrice: 'abc',
        rules: ETH_RULES,
        clientOrderPrefix: BREAKOUT_PREFIX,
    });
    assert.equal(badMark.ok, false);
    assert.equal(badMark.reason, '마크가 형식이 올바르지 않습니다');
});

test('회귀: breakout 과 volume-dca 설정 정규화 및 극소 목표가 내림을 안전하게 처리한다', () => {
    const brk = normalizeBreakoutConfig({
        symbol: 'ETHUSDC',
        direction: 'LONG',
        targetPrice: 1500,
        startPrice: 1400,
        quantity: 0.1,
        cancelGapUsd: '   ',
    });
    assert.equal(brk.cancelGapUsd, DEFAULT_CANCEL_GAP_USD);

    const clamped = clampBreakoutEntryPrice({
        config: { triggerMode: 'BELOW', direction: 'LONG', targetPrice: '0.05' },
        candidatePrice: '0.2',
        rules: { tickSize: '0.1' },
    });
    assert.equal(clamped, '0.2');

    const vol = normalizeVolConfig({
        symbol: 'ETHUSDC',
        direction: 'LONG',
        moveThreshold: '   ',
        flashVal: '  1.25  ',
    });
    assert.equal(vol.moveThreshold, 0.1);
    assert.equal(vol.flashVal, 1.25);
});

test('회귀: autoKeyCandidates 와 resolvePreferredAutoKey 는 현재 탭 코인 스코프만 표시하고 타 코인으로 튀지 않는다', () => {
    const solLong = { key: 'SOLUSDC:LONG', symbol: 'SOLUSDC', positionSide: 'LONG', direction: 'LONG', sizeAbs: '1' };
    const ethLong = { key: 'ETHUSDC:LONG', symbol: 'ETHUSDC', positionSide: 'LONG', direction: 'LONG', sizeAbs: '0.5' };
    const ethShort = { key: 'ETHUSDC:SHORT', symbol: 'ETHUSDC', positionSide: 'SHORT', direction: 'SHORT', sizeAbs: '0.5' };

    // 현재 페이지(ETHUSDC) 포지션만 후보에 포함되고 타 코인(SOLUSDC)은 섞이지 않는다.
    const ordered = autoKeyCandidates({
        symbol: 'ETHUSDC',
        autoSnapshot: { positions: [solLong, ethLong] },
    });
    assert.deepEqual([...ordered.keys()], ['ETHUSDC:LONG']);

    // 타 코인(SOLUSDC)만 보유 중이거나 현재 코인(ETHUSDC) 포지션이 청산되어도 ETHUSDC:ANY 대기를 유지한다.
    const afterClose = resolvePreferredAutoKey({
        symbol: 'ETHUSDC',
        autoSelectedKey: 'ETHUSDC:LONG',
        autoSnapshot: { positions: [solLong] },
    });
    assert.equal(afterClose, 'ETHUSDC:ANY');

    // 이전에 다른 코인 키가 남아 있었더라도 현재 탭 코인(ETHUSDC)으로 교정된다.
    const crossTabCorrected = resolvePreferredAutoKey({
        symbol: 'ETHUSDC',
        autoSelectedKey: 'SOLUSDC:LONG',
        autoSnapshot: { positions: [solLong] },
    });
    assert.equal(crossTabCorrected, 'ETHUSDC:ANY');

    // ETHUSDC:LONG 만 종료되고 ETHUSDC:SHORT 가 남아 있으면 같은 코인 남은 포지션을 선택한다.
    const remainingSameCoin = resolvePreferredAutoKey({
        symbol: 'ETHUSDC',
        autoSelectedKey: 'ETHUSDC:LONG',
        autoSnapshot: { positions: [solLong, ethShort] },
    });
    assert.equal(remainingSameCoin, 'ETHUSDC:SHORT');

    // ETHUSDC:ANY 대기 상태에서 ETHUSDC 포지션이 새로 열리면 즉시 해당 포지션으로 전환한다.
    const upgraded = resolvePreferredAutoKey({
        symbol: 'ETHUSDC',
        autoSelectedKey: 'ETHUSDC:ANY',
        autoSnapshot: { positions: [solLong, ethLong] },
    });
    assert.equal(upgraded, 'ETHUSDC:LONG');
});

test('수동 GTX 지정가 주문은 항상 GTX 전용으로 호가·수량을 Maker 안전 정렬한다', () => {
    const cid = manualGtxClientOrderId(1, 1797000000000);
    assert.equal(isManagedManualGtxOrder({ clientOrderId: cid }), true);
    assert.equal(cid.startsWith(MANUAL_GTX_PREFIX), true);

    // 매수 진입: 호가단위(0.01) 내림 정렬
    const buyAlign = alignOrderPrice({ price: '2500.129', intent: 'ENTRY', direction: 'LONG', rules: ETH_RULES });
    assert.equal(buyAlign.ok, true);
    assert.equal(buyAlign.price, '2500.12');

    // 매도 청산(LONG CLOSE): 호가단위 올림 정렬
    const sellAlign = alignOrderPrice({ price: '2500.121', intent: 'CLOSE', direction: 'LONG', rules: ETH_RULES });
    assert.equal(sellAlign.ok, true);
    assert.equal(sellAlign.price, '2500.13');

    const fixedEntry = buildManualGtxOrderParams({
        intent: 'ENTRY',
        symbol: 'ETHUSDC',
        positionSide: 'LONG',
        direction: 'LONG',
        quantity: '0.0109',
        price: '2500.129',
        rules: ETH_RULES,
        clientOrderId: cid,
    });
    assert.equal(fixedEntry.ok, true);
    assert.equal(fixedEntry.quantity, '0.010');
    assert.equal(fixedEntry.price, '2500.12');
    assert.equal(fixedEntry.orderSide, 'BUY');
    assert.equal(fixedEntry.params.timeInForce, 'GTX');
    assert.equal(fixedEntry.params.positionSide, 'LONG');

    const oneWayClose = buildManualGtxOrderParams({
        intent: 'CLOSE',
        symbol: 'ETHUSDC',
        positionSide: 'BOTH',
        direction: 'LONG',
        quantity: '0.010',
        price: '2500.121',
        rules: ETH_RULES,
        clientOrderId: cid,
    });
    assert.equal(oneWayClose.ok, true);
    assert.equal(oneWayClose.orderSide, 'SELL');
    assert.equal(oneWayClose.params.timeInForce, 'GTX');
    assert.equal(oneWayClose.params.reduceOnly, 'true');

    // GTX 미지원 심볼이면 GTC로 다운그레이드하지 않고 거부해야 한다
    const noGtx = buildManualGtxOrderParams({
        intent: 'ENTRY',
        symbol: 'ETHUSDC',
        positionSide: 'BOTH',
        direction: 'LONG',
        quantity: '0.010',
        price: '2500.00',
        rules: { ...ETH_RULES, timeInForce: ['GTC'] },
    });
    assert.equal(noGtx.ok, false);
    assert.match(noGtx.reason, /Post-Only|GTX/);

    // USD 이격(offsetUsd) 계산: 진입 LONG은 Bid1 - 100$, 진입 SHORT는 Ask1 + 100$
    const offLong = resolveOffsetMakerQuotePrice({
        intent: 'ENTRY',
        direction: 'LONG',
        bidPrice: '96500.25',
        askPrice: '96500.75',
        offsetUsd: 100,
        rules: ETH_RULES,
    });
    assert.equal(offLong.ok, true);
    assert.equal(offLong.price, '96400.25');

    const offShort = resolveOffsetMakerQuotePrice({
        intent: 'ENTRY',
        direction: 'SHORT',
        bidPrice: '96500.25',
        askPrice: '96500.75',
        offsetUsd: 50,
        rules: ETH_RULES,
    });
    assert.equal(offShort.ok, true);
    assert.equal(offShort.price, '96550.75');

    // 청산 LONG은 Ask1 + offset$, 청산 SHORT는 Bid1 - offset$
    const offCloseLong = resolveOffsetMakerQuotePrice({
        intent: 'CLOSE',
        direction: 'LONG',
        bidPrice: '96500.25',
        askPrice: '96500.75',
        offsetUsd: 100,
        rules: ETH_RULES,
    });
    assert.equal(offCloseLong.ok, true);
    assert.equal(offCloseLong.price, '96600.75');
});

test('buildOrderByProfile, computeTargetPrice, parsePositionDirection 및 computeSliceQuantity 예외 방어를 검증한다', () => {
    const volBuilt = buildOrderByProfile('VOL_ENTRY', {
        symbol: 'ETHUSDC',
        positionSide: 'LONG',
        direction: 'LONG',
        quantity: '0.010',
        price: '2500.00',
        rules: ETH_RULES,
    });
    assert.equal(volBuilt.ok, true);
    assert.equal(volBuilt.price, '2500.00');
    assert.equal(volBuilt.quantity, '0.010');
    assert.equal(volBuilt.params.timeInForce, 'GTX');
    assert.equal(volBuilt.params.newClientOrderId.startsWith(VOL_PREFIX), true);

    const unknownProfile = buildOrderByProfile('UNKNOWN_PROFILE', {});
    assert.equal(unknownProfile.ok, false);

    const target = computeTargetPrice({
        direction: 'SHORT',
        basePrice: '2500.00',
        delta: '2',
        unit: 'PCT',
        rules: ETH_RULES,
    });
    assert.equal(target.ok, true);
    assert.equal(target.price, '2450.00');

    assert.equal(parsePositionDirection('BOTH', 1n), 'LONG');
    assert.equal(parsePositionDirection('BOTH', -1n), 'SHORT');
    assert.equal(parsePositionDirection('SHORT', 1n), 'SHORT');

    const badRulesSl = computeSliceQuantity({
        currentSize: '0.100',
        pct: 10,
        rules: { stepSize: 'invalid', minQty: '0.001' },
    });
    assert.equal(badRulesSl.ok, false);
});
