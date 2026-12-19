// 바이낸스 Open Orders 테이블에 체결 시 예상 손익(.chs-pnl)을 오버레이하는 컨트롤러.

import { send } from './messaging.js';
import { formatPrice } from './format.js';

export function createExpectedPnlController() {
    const rowKeys = new WeakMap();
    const requestTimes = [];
    let rowSequence = 0;
    let timer = null;
    let rateTimer = null;
    let signature = null;
    let lastResponse = null;
    let observer = null;

    function rowKey(row) {
        let key = rowKeys.get(row);
        if (!key) {
            key = `row-${++rowSequence}`;
            rowKeys.set(row, key);
        }
        return key;
    }

    function tableRows() {
        const table = document.querySelector('[data-testid="openOrdersTableInfo"]');
        if (!table) return [];
        return [...table.querySelectorAll('[data-chs-symbol]')].filter((row) => row.children.length >= 4);
    }

    function isTableCloseOrder(row) {
        const positionSide = row.dataset.chsPositionSide;
        const side = row.dataset.chsSide;
        return positionSide === 'LONG' && side === 'SELL'
            || positionSide === 'SHORT' && side === 'BUY'
            || positionSide === 'BOTH' && row.dataset.chsReduceOnly === 'true';
    }

    function cellOrderText(cell) {
        if (!cell) return '';
        let text = '';
        for (const node of cell.childNodes) {
            if (node.nodeType === 1 && node.classList?.contains('chs-pnl')) continue;
            text += node.textContent || '';
        }
        return text;
    }

    function priceColumnIndex(table, colCount) {
        if (!table) return -1;
        for (const candidate of table.querySelectorAll('div')) {
            if (candidate.children.length !== colCount || candidate.hasAttribute('data-chs-symbol')) continue;
            const idx = [...candidate.children].findIndex((c) => /^(Price|가격|주문가격|Order Price)$/i.test((c.textContent || '').trim()));
            if (idx >= 0) return idx;
        }
        return -1;
    }

    function priceCellOf(row, expectedPrice = row.dataset.chsPrice) {
        const table = row.closest('[data-testid="openOrdersTableInfo"]');
        const headerIdx = priceColumnIndex(table, row.children.length);
        if (headerIdx >= 0 && row.children[headerIdx]) return row.children[headerIdx];

        const price = Number(expectedPrice);
        if (Number.isFinite(price)) {
            const matched = [...row.children].find((cell) => {
                const raw = cellOrderText(cell).trim();
                if (!raw || /[:/]/.test(raw) || /[A-Z]{2,}/.test(raw)) return false;
                const numText = raw.match(/-?[\d,]+(?:\.\d+)?/u)?.[0];
                return numText !== undefined && Number(numText.replace(/,/g, '')) === price;
            });
            if (matched) return matched;
        }
        return row.children[4] || null;
    }

    function tablePriceMatches(row, expectedPrice = row.dataset.chsPrice, cellOverride = null) {
        const cell = cellOverride || priceCellOf(row, expectedPrice);
        const price = Number(expectedPrice);
        const text = cellOrderText(cell).match(/-?[\d,]+(?:\.\d+)?/u)?.[0];
        return Number.isFinite(price) && text !== undefined && Number(text.replace(/,/g, '')) === price;
    }

    function collectOrders() {
        return tableRows()
            .filter((row) => isTableCloseOrder(row) && tablePriceMatches(row))
            .map((row) => ({
                requestKey: rowKey(row),
                symbol: row.dataset.chsSymbol,
                positionSide: row.dataset.chsPositionSide,
                side: row.dataset.chsSide,
                reduceOnly: row.dataset.chsReduceOnly === 'true',
                price: row.dataset.chsPrice,
                origQty: row.dataset.chsOrigQty,
                executedQty: row.dataset.chsExecutedQty,
            }));
    }

    function formatTablePnl(value) {
        if (value === null || value === undefined || !/^-?\d+(\.\d+)?$/.test(String(value))) return null;
        const number = Number(value);
        if (!Number.isFinite(number)) return null;
        return `${number >= 0 ? '+' : ''}${number.toLocaleString('en-US', {
            minimumFractionDigits: 1,
            maximumFractionDigits: 1,
        })}`;
    }

    function applyResponse(response) {
        const resultByKey = new Map((response?.orders || []).map((item) => [String(item.requestKey), item]));
        const requestedByKey = new Map(collectOrders().map((order) => [String(order.requestKey), order]));
        for (const row of tableRows()) {
            const cell = priceCellOf(row, row.dataset.chsPrice);
            if (!cell) continue;
            const key = rowKey(row);
            const result = resultByKey.get(key);
            const requested = requestedByKey.get(key);
            const formatted = formatTablePnl(result?.expectedPnl);
            let span = cell.querySelector(':scope > .chs-pnl');
            const validAtInsert = requested
                && requested.requestKey === key
                && requested.price === row.dataset.chsPrice
                && requested.origQty === row.dataset.chsOrigQty
                && requested.executedQty === row.dataset.chsExecutedQty
                && tablePriceMatches(row, result?.price, cell)
                && result?.price === requested.price;
            if (!validAtInsert || !formatted || !result?.entryPrice) {
                span?.remove();
                continue;
            }
            if (!span) {
                span = document.createElement('span');
                span.className = 'chs-pnl';
                cell.append(span);
            }
            span.textContent = formatted;
            const orderDecimals = result.priceDecimals;
            const entryDecimals = Number.isInteger(orderDecimals) ? orderDecimals + 2 : null;
            span.title = `체결 시 예상 손익 ${formatted} USDT (수수료·펀딩 제외), 진입가 ${formatPrice(result.entryPrice, entryDecimals)} → 주문 ${formatPrice(result.price, orderDecimals)}`;
            span.style.display = 'inline-block';
            span.style.marginLeft = '4px';
            span.style.fontSize = '10px';
            span.style.fontWeight = '600';
            span.style.lineHeight = '1';
            span.style.color = Number(result.expectedPnl) >= 0 ? '#0ecb81' : '#f6465d';
        }
    }

    function isOwnMutation(mutations) {
        if (!Array.isArray(mutations) || !mutations.length) return false;
        return mutations.every((m) => {
            if (m.type !== 'childList') return false;
            const touched = [...m.addedNodes, ...m.removedNodes];
            return touched.length > 0 && touched.every((n) => n?.nodeType === 1 && n.classList?.contains('chs-pnl'));
        });
    }

    function rateDelay() {
        const now = Date.now();
        while (requestTimes[0] <= now - 1000) requestTimes.shift();
        return requestTimes.length >= 2 ? 1000 - (now - requestTimes[0]) : 0;
    }

    async function update() {
        timer = null;
        const orders = collectOrders().slice(0, 30);
        if (!orders.length) {
            signature = '[]';
            lastResponse = null;
            applyResponse({ orders: [] });
            return;
        }
        const nextSig = JSON.stringify(orders);
        if (nextSig === signature) {
            if (lastResponse) {
                const missingSpan = tableRows().some((row) => {
                    if (!isTableCloseOrder(row) || !tablePriceMatches(row)) return false;
                    const cell = priceCellOf(row, row.dataset.chsPrice);
                    return cell && !cell.querySelector(':scope > .chs-pnl');
                });
                if (missingSpan) applyResponse(lastResponse);
            }
            return;
        }
        const delay = rateDelay();
        if (delay > 0) {
            rateTimer = setTimeout(() => {
                rateTimer = null;
                schedule();
            }, delay);
            return;
        }
        signature = nextSig;
        requestTimes.push(Date.now());
        const response = await send({ kind: 'EXPECTED_PNL', orders });
        if (signature !== JSON.stringify(collectOrders().slice(0, 30))) {
            schedule();
            return;
        }
        if (response?.kind === 'EXPECTED_PNL') {
            lastResponse = response;
            applyResponse(response);
        }
    }

    function schedule(mutations) {
        if (isOwnMutation(mutations)) return;
        clearTimeout(timer);
        if (rateTimer !== null) return;
        timer = setTimeout(update, 300);
    }

    function ensureStarted() {
        if (observer) return;
        observer = new MutationObserver(schedule);
        observer.observe(document.documentElement, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: [
                'data-chs-symbol',
                'data-chs-side',
                'data-chs-position-side',
                'data-chs-price',
                'data-chs-orig-qty',
                'data-chs-executed-qty',
                'data-chs-reduce-only',
            ],
        });
        schedule();
    }

    function invalidate() {
        signature = null;
        schedule();
    }

    return { ensureStarted, invalidate };
}
