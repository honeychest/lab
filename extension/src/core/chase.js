import { fromString } from './decimal.js';

export const DEFAULT_CHASE_SETTINGS = Object.freeze({ minIntervalMs: 1000, maxPerMinute: 20 });
export const CHASE_RETRY_OFFSETS = Object.freeze([0, 0, 1, 2]);
export const CHASE_RETRY_DELAY_MS = 120;
export const STALE_PRICE_MS = 15_000;
export const TERMINAL_ORDER_STATUSES = Object.freeze(new Set(['FILLED', 'CANCELED', 'EXPIRED', 'REJECTED']));

export function isTerminalOrderStatus(status) {
    return TERMINAL_ORDER_STATUSES.has(status);
}

/** 중복 체결 정산을 막기 위해 최근 종결된 주문 번호를 제한 개수까지 추적한다. */
export function createSettledOrderTracker(limit = 200) {
    const ids = new Set();
    const max = Math.max(1, Math.floor(Number(limit) || 200));
    return {
        has(orderId) {
            const id = String(orderId ?? '');
            return Boolean(id) && ids.has(id);
        },
        mark(orderId) {
            const id = String(orderId ?? '');
            if (!id) return;
            ids.add(id);
            if (ids.size > max) {
                const oldest = ids.values().next().value;
                if (oldest !== undefined) ids.delete(oldest);
            }
        },
    };
}

/** 1 이상의 최대 횟수 입력을 파싱한다(미지정만 fallback, 0·빈 문자열은 0 반환으로 안전 대기). */
export function parsePositiveCount(raw, { fallback = 4, cap = 20 } = {}) {
    if (raw === undefined || raw === null) return fallback;
    const text = String(raw).trim();
    const num = Math.floor(Number(text));
    if (!text || !Number.isFinite(num) || num <= 0) return 0;
    return Math.min(cap, num);
}

export function positionKeyOf(symbol, positionSide = 'BOTH') {
    return `${symbol}:${positionSide}`;
}

export function splitPositionKey(key) {
    const text = String(key || '');
    const idx = text.lastIndexOf(':');
    if (idx < 0) return { symbol: text, positionSide: 'BOTH' };
    return { symbol: text.slice(0, idx), positionSide: text.slice(idx + 1) || 'BOTH' };
}

/** 포지션 객체(Hedge/One-Way 공용)에서 실제 방향('LONG' | 'SHORT' | null)을 판별한다. */
export function resolvePositionDirection(position) {
    const posSide = String(position?.positionSide || '').trim().toUpperCase();
    if (posSide === 'LONG' || posSide === 'SHORT') return posSide;
    const rawDir = String(position?.direction || '').trim().toUpperCase();
    if (rawDir === 'LONG' || rawDir === 'SHORT') return rawDir;
    const amt = Number(position?.positionAmt ?? 0);
    if (Number.isFinite(amt) && amt !== 0) return amt > 0 ? 'LONG' : 'SHORT';
    return null;
}

export function isOrderAlreadyGoneError(error) {
    const code = Number(error?.code);
    return code === -2011 || code === -2013;
}

export function isPostOnlyRejectError(error) {
    return Number(error?.code) === -5022;
}

const OPEN_STATUSES = new Set(['NEW', 'PARTIALLY_FILLED']);
const ORDER_FIELDS = [
    'orderId',
    'symbol',
    'side',
    'positionSide',
    'type',
    'timeInForce',
    'reduceOnly',
    'price',
    'origQty',
    'executedQty',
    'status',
];
const DECIMAL_FIELDS = new Set(['price', 'origQty', 'executedQty']);

export function chaseParamsOf(order, modifyId) {
    if (order?.type !== 'LIMIT') return { ok: false, reason: 'LIMIT 주문만 Chase할 수 있습니다' };
    if (!OPEN_STATUSES.has(order.status)) {
        return { ok: false, reason: '미체결 또는 부분 체결 주문만 Chase할 수 있습니다' };
    }

    let remaining;
    try {
        remaining = fromString(order.origQty) > fromString(order.executedQty);
    } catch {
        return { ok: false, reason: '주문 수량을 읽을 수 없습니다' };
    }
    if (!remaining) return { ok: false, reason: '남은 수량이 없습니다' };

    return {
        ok: true,
        params: {
            symbol: order.symbol,
            orderId: String(order.orderId),
            side: order.side,
            quantity: order.origQty,
            priceMatch: 'QUEUE',
            modifyId,
        },
    };
}

function trimFractionZeros(value) {
    const [intPart, fraction = ''] = value.split('.');
    const trimmed = fraction.replace(/0+$/, '');
    return trimmed ? `${intPart}.${trimmed}` : intPart;
}

function validDecimal(value) {
    return typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value);
}

export function formatPrice(price, decimals) {
    if (!validDecimal(price)) return price;
    if (!Number.isInteger(decimals) || decimals < 0) return trimFractionZeros(price);

    const [intPart, fraction = ''] = price.split('.');
    if (fraction.length > decimals && /[1-9]/.test(fraction.slice(decimals))) {
        return trimFractionZeros(price);
    }
    return trimFractionZeros(decimals === 0 ? intPart : `${intPart}.${fraction.slice(0, decimals)}`);
}

export function formatQuantity(qty) {
    if (!validDecimal(qty)) return qty;
    const sign = qty.startsWith('-') ? '-' : '';
    const body = trimFractionZeros(qty.slice(sign.length));
    const [intPart, fraction] = body.split('.');
    const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return `${sign}${grouped}${fraction === undefined ? '' : `.${fraction}`}`;
}

export function sameOrder(expected, actual) {
    return ORDER_FIELDS.filter((field) => {
        if (DECIMAL_FIELDS.has(field)) {
            try {
                return fromString(expected?.[field]) !== fromString(actual?.[field]);
            } catch {
                return expected?.[field] !== actual?.[field];
            }
        }
        if (field === 'orderId') return String(expected?.[field]) !== String(actual?.[field]);
        return expected?.[field] !== actual?.[field];
    });
}

export function createModifyIdGenerator(state = {}) {
    let lastMs = state?.lastMs ?? null;
    let lastSequence = state?.lastSequence ?? -1;
    const maxMs = Math.floor((Number.MAX_SAFE_INTEGER - 999) / 1000);

    return {
        next(nowMs) {
            if (!Number.isSafeInteger(nowMs) || nowMs <= 0 || nowMs > maxMs) {
                throw new RangeError('수정 식별자에 쓸 시각이 안전 범위를 벗어났습니다');
            }

            let ms;
            let sequence;
            if (lastMs === null || nowMs > lastMs) {
                ms = nowMs;
                sequence = 0;
            } else if (nowMs === lastMs && lastSequence < 999) {
                ms = lastMs;
                sequence = lastSequence + 1;
            } else {
                ms = lastMs + 1;
                sequence = 0;
            }

            const value = ms * 1000 + sequence;
            if (!Number.isSafeInteger(value) || value <= 0) {
                throw new RangeError('수정 식별자가 안전한 정수 범위를 벗어났습니다');
            }
            lastMs = ms;
            lastSequence = sequence;
            return value;
        },
        snapshot() {
            return { lastMs, lastSequence };
        },
    };
}

export function normalizeSymbol(symbol) {
    const clean = String(symbol || '').trim().toUpperCase();
    return /^[A-Z0-9]{4,20}$/.test(clean) ? clean : null;
}

export function hasOrderPrefix(order, prefix) {
    const cid = order?.clientOrderId ?? order?.c;
    return typeof cid === 'string' && cid.startsWith(prefix);
}

export function buildPrefixedOrderId(prefix, seq = 0, now = Date.now()) {
    const timePart = Number(now).toString(36);
    const seqPart = Math.max(0, Number(seq) || 0).toString(36);
    return `${prefix}${timePart}-${seqPart}`.slice(0, 36);
}

export function symbolFromPageUrl(url) {
    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        return null;
    }
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'www.binance.com') return null;

    const match = parsed.pathname.match(/^\/(?:[A-Za-z-]+\/)?futures\/([A-Za-z0-9]+)$/);
    if (!match) return null;
    return normalizeSymbol(match[1]);
}

export function classifyModifyResponse(sent, response) {
    if (String(response?.orderId) !== String(sent?.orderId)) {
        return { kind: 'MISMATCH', reason: '수정 응답의 주문 ID가 다릅니다' };
    }
    if (String(response?.modifyId) !== String(sent?.modifyId)) {
        return { kind: 'MISMATCH', reason: '수정 응답의 수정 ID가 다릅니다' };
    }
    if (response?.price === undefined || response?.price === null || response.price === '') {
        return { kind: 'MISMATCH', reason: '수정 응답에 가격이 없습니다' };
    }
    if (!OPEN_STATUSES.has(response.status)) {
        return { kind: 'MISMATCH', reason: '수정 응답의 주문 상태가 미체결이 아닙니다' };
    }
    return { kind: 'CHASED', price: response.price, status: response.status, modifyId: response.modifyId };
}

export function amendmentTraced(amendments, modifyId) {
    return (amendments || []).some((amendment) => (
        String(amendment?.amendment?.modifyId) === String(modifyId)
        || String(amendment?.modifyId) === String(modifyId)
    ));
}
