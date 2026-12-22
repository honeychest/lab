// 독립 드래그 가능 초소형 수동 Post-Only(GTX) 플로팅 미니 창: 가격·수량·진입/청산·롱/숏·지정가 GTX / 1호가 GTX.

import { send } from '../messaging.js';
import { formatPrice, formatQuantity } from '../format.js';
import { quoteStrategyFor } from '../../core/order-strategy.js';
import {
    applyPosition,
    el,
    enableDrag,
    makeActionButton,
    makeCheckLabel,
    makeNumInput,
} from '../dom.js';

export function buildGtxMiniPanel({
    state,
    savePrefs,
    refreshGtxSnapshot,
    onToggleOpen,
}) {
    const miniRoot = el('div', 'gtx-mini-panel');
    miniRoot.hidden = true;

    const posAdapter = {
        get position() {
            return state.gtxMiniPos;
        },
        set position(value) {
            state.gtxMiniPos = value;
        },
    };

    // 1. 드래그 헤더: 심볼 + 실시간 Bid1/Ask1 + 닫기
    const head = el('div', 'gtx-mini-head');
    const symEl = el('span', 'gtx-mini-sym', '-');
    const quoteWrap = el('span', 'gtx-mini-quotes');
    const bidEl = el('span', 'gtx-quote-bid', '-');
    const sepEl = el('span', 'gtx-quote-sep', '/');
    const askEl = el('span', 'gtx-quote-ask', '-');
    quoteWrap.append(bidEl, sepEl, askEl);
    const closeBtn = makeActionButton('×', 'gtx-mini-close');
    closeBtn.title = '미니 GTX 창 닫기';
    closeBtn.addEventListener('click', () => onToggleOpen?.(false));
    head.append(symEl, quoteWrap, closeBtn);
    enableDrag(head, miniRoot, posAdapter, savePrefs);

    // 2. 토글 줄: [진입 | 청산] + [LONG | SHORT]
    const segRow = el('div', 'gtx-mini-seg-row');
    const intentGroup = el('div', 'gtx-seg');
    const entryPill = makeActionButton('진입', 'gtx-seg-btn on');
    const closePill = makeActionButton('청산', 'gtx-seg-btn');
    intentGroup.append(entryPill, closePill);

    const dirGroup = el('div', 'gtx-seg');
    const longPill = makeActionButton('LONG', 'gtx-seg-btn long on');
    const shortPill = makeActionButton('SHORT', 'gtx-seg-btn short');
    dirGroup.append(longPill, shortPill);
    segRow.append(intentGroup, dirGroup);

    // 3. 입력 줄: [가격 + 1호가채움] + [수량 + 전량]
    const inputRow = el('div', 'gtx-mini-inputs');

    const priceBox = el('label', 'gtx-mini-field');
    priceBox.append(el('span', 'gtx-mini-lbl', '가'));
    const priceInput = makeNumInput({ value: '', step: 'any', min: '0', placeholder: '지정가' });
    const fillBboBtn = makeActionButton('1', 'gtx-mini-inline-btn');
    fillBboBtn.title = '현재 1호가 입력';
    priceBox.append(priceInput, fillBboBtn);

    const qtyBox = el('label', 'gtx-mini-field');
    qtyBox.append(el('span', 'gtx-mini-lbl', '량'));
    const qtyInput = makeNumInput({ value: '0.02', step: 'any', min: '0', placeholder: '수량' });
    const maxQtyBtn = makeActionButton('전', 'gtx-mini-inline-btn');
    maxQtyBtn.title = '보유 수량 전량 입력';
    maxQtyBtn.hidden = true;
    qtyBox.append(qtyInput, maxQtyBtn);

    inputRow.append(priceBox, qtyBox);

    // 4. 두 가지 실행 버튼 (점선 아웃라인 지정가 vs 원색 솔리드 1호가)
    const btnRow = el('div', 'gtx-mini-actions');
    const fixedBtn = makeActionButton('지정가 GTX', 'auto-btn gtx-btn-fixed is-long');
    const bboBtn = makeActionButton('⚡ 1호가', 'auto-btn gtx-btn-bbo is-long');
    btnRow.append(fixedBtn, bboBtn);

    // 5. 하단 초간단 Chase 옵션 + 결과 1줄
    const footRow = el('div', 'gtx-mini-foot');
    const { label: chaseLabel, checkbox: chaseCheck } = makeCheckLabel('1호가 Chase', false);
    chaseLabel.classList.add('gtx-mini-chase');
    const stopBtn = makeActionButton('추격정지', 'auto-btn gtx-stop-btn');
    stopBtn.hidden = true;
    footRow.append(chaseLabel, stopBtn);

    const statusLine = el('div', 'gtx-mini-status', '');
    statusLine.hidden = true;

    miniRoot.append(head, segRow, inputRow, btnRow, footRow, statusLine);

    const uiState = {
        intent: 'ENTRY',
        direction: 'LONG',
    };

    const saveDraft = () => {
        const sym = state.symbol;
        if (!sym) return;
        state.gtxDrafts[sym] = {
            intent: uiState.intent,
            direction: uiState.direction,
            quantity: qtyInput.value,
            fixedPrice: priceInput.value,
            chase: chaseCheck.checked,
        };
    };

    const loadForSymbol = (sym) => {
        if (!sym) return;
        const draft = state.gtxDrafts[sym];
        if (draft) {
            uiState.intent = draft.intent === 'CLOSE' ? 'CLOSE' : 'ENTRY';
            uiState.direction = draft.direction === 'SHORT' ? 'SHORT' : 'LONG';
            qtyInput.value = draft.quantity ?? '0.02';
            priceInput.value = draft.fixedPrice ?? '';
            chaseCheck.checked = Boolean(draft.chase);
        } else {
            uiState.intent = 'ENTRY';
            uiState.direction = 'LONG';
            qtyInput.value = '0.02';
            priceInput.value = '';
            chaseCheck.checked = false;
        }
    };

    function findMatchingPosition() {
        const snap = state.gtxSnapshot?.symbol === state.symbol ? state.gtxSnapshot : null;
        return (snap?.positions || []).find((p) => p.direction === uiState.direction) || null;
    }

    function currentOrderSide() {
        return quoteStrategyFor(uiState.intent, uiState.direction)?.orderSide || 'BUY';
    }

    entryPill.addEventListener('click', () => {
        uiState.intent = 'ENTRY';
        saveDraft();
        sync();
    });
    closePill.addEventListener('click', () => {
        uiState.intent = 'CLOSE';
        saveDraft();
        sync();
    });
    longPill.addEventListener('click', () => {
        uiState.direction = 'LONG';
        saveDraft();
        sync();
    });
    shortPill.addEventListener('click', () => {
        uiState.direction = 'SHORT';
        saveDraft();
        sync();
    });

    fillBboBtn.addEventListener('click', (event) => {
        event.preventDefault();
        const snap = state.gtxSnapshot?.symbol === state.symbol ? state.gtxSnapshot : null;
        const bbo = currentOrderSide() === 'BUY' ? snap?.bidPrice : snap?.askPrice;
        if (!bbo) return;
        priceInput.value = String(bbo);
        saveDraft();
        sync();
    });

    maxQtyBtn.addEventListener('click', (event) => {
        event.preventDefault();
        const matched = findMatchingPosition();
        if (!matched) return;
        qtyInput.value = String(matched.sizeAbs);
        saveDraft();
        sync();
    });

    chaseCheck.addEventListener('change', () => {
        saveDraft();
        sync();
    });
    for (const input of [priceInput, qtyInput]) {
        input.addEventListener('input', () => {
            saveDraft();
            sync();
        });
    }

    fixedBtn.addEventListener('click', async () => {
        if (state.busy || !state.symbol) return;
        const sym = state.symbol;
        const quantity = Number(qtyInput.value);
        const price = Number(priceInput.value);
        if (!(quantity > 0) || !(price > 0)) {
            state.gtxLastMessage = '가격과 수량을 입력하세요';
            sync();
            return;
        }
        state.busy = true;
        sync();
        try {
            const res = await send({
                kind: 'MANUAL_GTX_PLACE_FIXED',
                symbol: sym,
                intent: uiState.intent,
                direction: uiState.direction,
                price,
                quantity,
            });
            if (res?.kind === 'NEED_KEY') {
                state.needKey = true;
                state.gtxLastMessage = 'API 키가 없습니다';
            } else {
                state.gtxLastMessage = res?.message || '지정가 발주 완료';
            }
        } finally {
            state.busy = false;
        }
        await refreshGtxSnapshot({ silent: true, keepMessage: true });
    });

    bboBtn.addEventListener('click', async () => {
        if (state.busy || !state.symbol) return;
        const sym = state.symbol;
        const quantity = Number(qtyInput.value);
        if (!(quantity > 0)) {
            state.gtxLastMessage = '수량을 입력하세요';
            sync();
            return;
        }
        state.busy = true;
        sync();
        try {
            const res = await send({
                kind: 'MANUAL_GTX_PLACE_BBO',
                symbol: sym,
                intent: uiState.intent,
                direction: uiState.direction,
                quantity,
                chase: Boolean(chaseCheck.checked),
            });
            if (res?.kind === 'NEED_KEY') {
                state.needKey = true;
                state.gtxLastMessage = 'API 키가 없습니다';
            } else {
                state.gtxLastMessage = res?.message || '1호가 발주 완료';
            }
        } finally {
            state.busy = false;
        }
        await refreshGtxSnapshot({ silent: true, keepMessage: true });
    });

    stopBtn.addEventListener('click', async () => {
        if (state.busy || !state.symbol) return;
        state.busy = true;
        sync();
        try {
            const res = await send({ kind: 'MANUAL_GTX_STOP', symbol: state.symbol });
            state.gtxLastMessage = res?.message || 'Chase 정지됨';
        } finally {
            state.busy = false;
        }
        await refreshGtxSnapshot({ silent: true, keepMessage: true });
    });

    function sync() {
        const visible = Boolean(state.gtxMiniOpen && state.symbol);
        miniRoot.hidden = !visible;
        if (!visible) return;

        const sym = state.symbol;
        const snap = state.gtxSnapshot?.symbol === sym ? state.gtxSnapshot : null;
        if (state.gtxLoadedSymbol !== sym) {
            loadForSymbol(sym);
            state.gtxLoadedSymbol = sym;
        }

        symEl.textContent = sym;
        const decimals = snap?.priceDecimals ?? null;
        const bidStr = snap?.bidPrice ? formatPrice(String(snap.bidPrice), decimals) : '-';
        const askStr = snap?.askPrice ? formatPrice(String(snap.askPrice), decimals) : '-';
        bidEl.textContent = bidStr;
        askEl.textContent = askStr;

        entryPill.classList.toggle('on', uiState.intent === 'ENTRY');
        closePill.classList.toggle('on', uiState.intent === 'CLOSE');
        longPill.classList.toggle('on', uiState.direction === 'LONG');
        shortPill.classList.toggle('on', uiState.direction === 'SHORT');

        const orderSide = currentOrderSide();
        const isBuy = orderSide === 'BUY';
        const sideClass = isBuy ? 'is-long' : 'is-short';

        const matchedPos = findMatchingPosition();
        maxQtyBtn.hidden = uiState.intent !== 'CLOSE' || !matchedPos;
        if (matchedPos) {
            maxQtyBtn.title = `보유 ${formatQuantity(matchedPos.sizeAbs)} 전량 입력`;
        }

        const qtyVal = Number(qtyInput.value);
        const priceVal = Number(priceInput.value);
        fixedBtn.className = `auto-btn gtx-btn-fixed ${sideClass}`;
        fixedBtn.textContent = `지정가 (${orderSide})`;
        fixedBtn.disabled = state.busy || state.needKey || !(qtyVal > 0) || !(priceVal > 0);
        fillBboBtn.disabled = state.busy || !snap?.bidPrice;

        const targetBboRaw = isBuy ? snap?.bidPrice : snap?.askPrice;
        const targetBboStr = targetBboRaw ? formatPrice(String(targetBboRaw), decimals) : '';
        bboBtn.className = `auto-btn gtx-btn-bbo ${sideClass}`;
        bboBtn.textContent = targetBboStr ? `⚡ 1호가 ${targetBboStr}` : `⚡ 1호가 (${orderSide})`;
        bboBtn.disabled = state.busy || state.needKey || !(qtyVal > 0);

        const activeChases = snap?.activeChases || [];
        stopBtn.hidden = activeChases.length === 0;
        stopBtn.disabled = state.busy;

        const activeText = activeChases.length
            ? `추격: ${activeChases.map((c) => `${c.side} ${formatQuantity(c.origQty)}@${formatPrice(String(c.price), decimals)}`).join(', ')}`
            : '';
        const msgText = activeText || state.gtxLastMessage || snap?.symbolLastStatus?.message || '';
        statusLine.hidden = !msgText;
        statusLine.textContent = msgText;

        applyPosition(miniRoot, posAdapter);
    }

    return {
        root: miniRoot,
        sync,
    };
}
