// UI 표시용 수치 포맷 및 core 도메인 계산 어댑터.

import { trimFractionZeros } from '../core/decimal.js';
import { formatQuantity, symbolFromPageUrl } from '../core/chase.js';
import { computeSliceQuantity } from '../core/stop-loss.js';

export { trimFractionZeros, formatQuantity };

export const DIRECTION_OPTIONS = Object.freeze([
    ['LONG', 'LONG (매수)', 'long'],
    ['SHORT', 'SHORT (매도)', 'short'],
]);

export const UNIT_OPTIONS = Object.freeze([
    ['PCT', '%'],
    ['USD', '$'],
]);

export function validDecimal(value) {
    return typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value);
}

export function formatPrice(price, decimals) {
    if (!validDecimal(price)) return price;
    if (!Number.isInteger(decimals) || decimals < 0) return trimFractionZeros(price);

    const sign = price.startsWith('-') ? '-' : '';
    const [intPart, fraction = ''] = price.slice(sign.length).split('.');
    if (fraction.length <= decimals) {
        return `${sign}${trimFractionZeros(decimals === 0 ? intPart : `${intPart}.${fraction}`)}`;
    }
    const kept = fraction.slice(0, decimals).padEnd(decimals, '0');
    const rounded = BigInt(`${intPart}${kept || '0'}`) + (fraction[decimals] >= '5' ? 1n : 0n);
    const text = rounded.toString().padStart(decimals + 1, '0');
    if (decimals === 0) return `${sign}${text}`;
    return `${sign}${trimFractionZeros(`${text.slice(0, -decimals)}.${text.slice(-decimals)}`)}`;
}

export function symbolFromUrl() {
    return symbolFromPageUrl(location.href);
}

export function clampBarCount(value, fallback = 20, max = 500) {
    const parsed = Math.round(Number(value) || fallback);
    return Math.min(max, Math.max(1, parsed));
}

export function previewStopLossSlice({ currentSize, baselineQty, pct, stepSize, minQty, stepDecimals }) {
    const dec = Number.isInteger(stepDecimals) && stepDecimals >= 0 ? Math.min(18, stepDecimals) : 3;
    const fallbackStep = dec === 0 ? '1' : `0.${'0'.repeat(dec - 1)}1`;
    const resolvedStep = stepSize || fallbackStep;
    const resolvedMin = minQty || resolvedStep;
    if (!validDecimal(String(resolvedStep)) || Number(resolvedStep) <= 0) return null;
    if (!validDecimal(String(resolvedMin)) || Number(resolvedMin) <= 0) return null;
    const curStr = String(currentSize ?? '').trim();
    if (!validDecimal(curStr) || Number(curStr) <= 0) return null;
    const baseStr = String(baselineQty ?? '').trim();
    const safeBaseline = validDecimal(baseStr) && Number(baseStr) > 0 ? baseStr : curStr;
    try {
        const res = computeSliceQuantity({
            currentSize: curStr,
            baselineQty: safeBaseline,
            pct,
            rules: {
                stepSize: String(resolvedStep),
                minQty: String(resolvedMin),
            },
        });
        if (!res.ok) return null;
        return {
            quantity: res.quantity,
            clampedToMin: Boolean(res.clampedToMin),
            isFull: Boolean(res.isFinalSlice),
        };
    } catch {
        return null;
    }
}

export function formatFinalUsdTag(totalQty, unitPrice, guardData = null) {
    const qty = Number(totalQty);
    const price = Number(unitPrice);
    if (!(qty > 0) || !(price > 0)) return '';
    const finalUsd = Math.round(qty * price);
    if (!(finalUsd > 0)) return '';
    const maxUsd = Number(guardData?.maxPositionUsd || 0);
    const exceeded = maxUsd > 0 && finalUsd > maxUsd;
    return `${exceeded ? '한도초과 ≈' : '≈'} $${finalUsd.toLocaleString('en-US')}`;
}
