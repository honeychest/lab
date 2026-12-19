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
    computeUnitDelta,
    directionJobKey,
    orderMatchesPositionSide,
    quoteStrategyFor,
    remainingOrderQty,
    resolveMakerQuotePrice,
} from '../src/core/order-strategy.js';
import { formatFinalUsdTag, formatPrice, previewStopLossSlice } from '../src/content/format.js';
import { findTpOrdersToCancelForSl } from '../src/core/stop-loss.js';
import { diffManagedTakeProfitOrders, isAutoTpOrderUnmodified } from '../src/core/take-profit.js';
import {
    DEFAULT_CANCEL_GAP_USD,
    clampBreakoutEntryPrice,
    normalizeBreakoutConfig,
} from '../src/core/breakout.js';
import { normalizeVolConfig } from '../src/core/volume-dca.js';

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
