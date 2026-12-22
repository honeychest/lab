// 수동 Post-Only(GTX) 주문 탭 뷰: A) 입력 지정가 GTX 발주, B) 현재 1호가 즉시 GTX 발주(선택 Chase).

import { send } from '../messaging.js';
import { formatFinalUsdTag, formatPrice, formatQuantity } from '../format.js';
import { quoteStrategyFor } from '../../core/order-strategy.js';
import {
    el,
    makeActionButton,
    makeAutoField,
    makeCheckLabel,
    makeNumInput,
    makeSelectBox,
    setRichText,
} from '../dom.js';

const INTENT_OPTIONS = [
    ['ENTRY', '신규 진입 (Open)'],
    ['CLOSE', '포지션 청산 (Close)'],
];

const DIR_OPTIONS = [
    ['LONG', 'LONG'],
    ['SHORT', 'SHORT'],
];

export function buildGtxView({
    state,
    renderData,
    updateMessageBanner,
    reclampPosition,
    refreshGtxSnapshot,
}) {
    const wrap = el('div', 'auto-wrap');

    // 0) 공통 주문 설정 카드 (구분 · 방향 · 수량 · 실시간 1호가)
    const commonCard = el('div', 'auto-card');
    const commonHead = el('div', 'auto-card-head');
    commonHead.append(el('span', 'auto-title', '수동 Post-Only 주문 (Maker 100%)'));
    const sideBadge = el('span', 'auto-badge long', 'BUY');
    commonHead.append(sideBadge);

    const quoteBar = el('div', 'gtx-quote-bar');
    const bidText = el('span', 'gtx-quote-bid', 'Bid1 -');
    const askText = el('span', 'gtx-quote-ask', 'Ask1 -');
    const spreadText = el('span', 'gtx-quote-spread', '스프레드 -');
    quoteBar.append(bidText, askText, spreadText);

    const commonGrid = el('div', 'auto-grid-2');
    const intentSelect = makeSelectBox(INTENT_OPTIONS, 'ENTRY', 'auto-select wide');
    const dirSelect = makeSelectBox(DIR_OPTIONS, 'LONG', 'auto-select wide');
    const qtyInput = makeNumInput({ value: '0.02', step: 'any', min: '0', placeholder: '수량' });
    const qtyField = makeAutoField('주문 수량', qtyInput);
    qtyField.classList.add('span-2');
    commonGrid.append(
        makeAutoField('구분', intentSelect),
        makeAutoField('포지션 방향', dirSelect),
        qtyField,
    );

    const closePresetsRow = el('div', 'auto-inline spread');
    const heldPosHint = el('span', 'auto-hint', '');
    const closePresets = el('div', 'auto-presets');
    for (const [ratio, label] of [[0.25, '25%'], [0.5, '50%'], [1, '전량']]) {
        const pBtn = makeActionButton(label, 'auto-preset');
        pBtn.addEventListener('click', () => {
            const matchedPos = findMatchingPosition();
            if (!matchedPos) return;
            const raw = Number(matchedPos.sizeAbs) * ratio;
            const stepDecimals = state.gtxSnapshot?.stepDecimals;
            const qtyVal = ratio === 1
                ? matchedPos.sizeAbs
                : (Number.isInteger(stepDecimals) ? raw.toFixed(stepDecimals) : String(raw));
            qtyInput.value = String(Number(qtyVal) > 0 ? Number(qtyVal) : matchedPos.sizeAbs);
            saveDraft();
            sync();
        });
        closePresets.append(pBtn);
    }
    closePresetsRow.append(heldPosHint, closePresets);
    commonCard.append(commonHead, quoteBar, commonGrid, closePresetsRow);

    // A) 지정가 Post-Only (입력한 가격 그대로 발주 · 블루 점선 카드)
    const fixedCard = el('div', 'auto-card gtx-card-fixed');
    const fixedHead = el('div', 'auto-card-head');
    fixedHead.append(el('span', 'auto-title gtx-title-fixed', 'A. 지정가 Post-Only (입력 가격)'));
    fixedHead.append(el('span', 'auto-badge gtx-badge-fixed', '직접 가격 지정'));

    const fixedInputRow = el('div', 'gtx-fixed-row');
    const fixedPriceInput = makeNumInput({ value: '', step: 'any', min: '0', placeholder: '지정 가격' });
    const fixedPriceField = makeAutoField('지정 가격', fixedPriceInput, '$');
    fixedPriceField.classList.add('gtx-fixed-price-field');
    const fillBboBtn = makeActionButton('현재 1호가 넣기', 'auto-btn gtx-fill-btn');
    fixedInputRow.append(fixedPriceField, fillBboBtn);

    const fixedHint = el('div', 'auto-hint', '');
    const fixedBtn = makeActionButton('지정가 Post-Only 발주', 'auto-btn block gtx-btn-fixed');
    fixedCard.append(fixedHead, fixedInputRow, fixedHint, fixedBtn);

    // B) 1호가 즉시 Post-Only (시장 1호가 자동 발주 · 골드 고대비 카드)
    const bboCard = el('div', 'auto-card gtx-card-bbo');
    const bboHead = el('div', 'auto-card-head');
    bboHead.append(el('span', 'auto-title gtx-title-bbo', 'B. 1호가 즉시 Post-Only (자동 호가)'));
    bboHead.append(el('span', 'auto-badge gtx-badge-bbo', '⚡ 1호가 즉시'));

    const bboPreview = el('div', 'gtx-bbo-preview', '현재 1호가 조회 중...');
    const { label: bboChaseLabel, checkbox: bboChaseCheck } = makeCheckLabel('미체결 시 체결될 때까지 1호가 Chase 추적', false);
    bboChaseLabel.classList.add('gtx-chase-check');

    const bboBtnRow = el('div', 'gtx-bbo-actions');
    const bboBtn = makeActionButton('⚡ 1호가 GTX 즉시 발주', 'auto-btn block gtx-btn-bbo');
    const bboStopBtn = makeActionButton('Chase 정지', 'auto-btn gtx-stop-btn');
    bboStopBtn.hidden = true;
    bboBtnRow.append(bboBtn, bboStopBtn);

    const bboActiveHint = el('div', 'auto-hint', '');
    bboActiveHint.hidden = true;
    bboCard.append(bboHead, bboPreview, bboChaseLabel, bboBtnRow, bboActiveHint);

    const lastLine = el('div', 'auto-hint', '');
    lastLine.hidden = true;
    wrap.append(commonCard, fixedCard, bboCard, lastLine);

    const saveDraft = () => {
        const sym = state.symbol;
        if (!sym) return;
        state.gtxDrafts[sym] = {
            intent: intentSelect.value === 'CLOSE' ? 'CLOSE' : 'ENTRY',
            direction: dirSelect.value === 'SHORT' ? 'SHORT' : 'LONG',
            quantity: qtyInput.value,
            fixedPrice: fixedPriceInput.value,
            chase: bboChaseCheck.checked,
        };
    };

    const loadForSymbol = (sym) => {
        if (!sym) return;
        const draft = state.gtxDrafts[sym];
        if (draft) {
            intentSelect.value = draft.intent === 'CLOSE' ? 'CLOSE' : 'ENTRY';
            dirSelect.value = draft.direction === 'SHORT' ? 'SHORT' : 'LONG';
            qtyInput.value = draft.quantity ?? '0.02';
            fixedPriceInput.value = draft.fixedPrice ?? '';
            bboChaseCheck.checked = Boolean(draft.chase);
        } else {
            intentSelect.value = 'ENTRY';
            dirSelect.value = 'LONG';
            qtyInput.value = '0.02';
            fixedPriceInput.value = '';
            bboChaseCheck.checked = false;
        }
    };

    function findMatchingPosition() {
        const snap = state.gtxSnapshot?.symbol === state.symbol ? state.gtxSnapshot : null;
        const dir = dirSelect.value === 'SHORT' ? 'SHORT' : 'LONG';
        return (snap?.positions || []).find((p) => p.direction === dir) || null;
    }

    function currentOrderSide() {
        const intent = intentSelect.value === 'CLOSE' ? 'CLOSE' : 'ENTRY';
        const dir = dirSelect.value === 'SHORT' ? 'SHORT' : 'LONG';
        return quoteStrategyFor(intent, dir)?.orderSide || 'BUY';
    }

    fillBboBtn.addEventListener('click', () => {
        const snap = state.gtxSnapshot?.symbol === state.symbol ? state.gtxSnapshot : null;
        const side = currentOrderSide();
        const bbo = side === 'BUY' ? snap?.bidPrice : snap?.askPrice;
        if (!bbo) return;
        fixedPriceInput.value = String(bbo);
        saveDraft();
        sync();
    });

    for (const ctrl of [intentSelect, dirSelect, bboChaseCheck]) {
        ctrl.addEventListener('change', () => {
            saveDraft();
            sync();
        });
    }
    for (const input of [qtyInput, fixedPriceInput]) {
        input.addEventListener('input', () => {
            saveDraft();
            sync();
        });
    }

    fixedBtn.addEventListener('click', async () => {
        if (state.busy || !state.symbol) return;
        const sym = state.symbol;
        const intent = intentSelect.value === 'CLOSE' ? 'CLOSE' : 'ENTRY';
        const direction = dirSelect.value === 'SHORT' ? 'SHORT' : 'LONG';
        const quantity = Number(qtyInput.value);
        const price = Number(fixedPriceInput.value);
        if (!(quantity > 0) || !(price > 0)) {
            state.message = '지정 가격과 주문 수량은 0보다 커야 합니다';
            updateMessageBanner();
            return;
        }
        state.busy = true;
        renderData();
        try {
            const res = await send({
                kind: 'MANUAL_GTX_PLACE_FIXED',
                symbol: sym,
                intent,
                direction,
                price,
                quantity,
            });
            if (res?.kind === 'NEED_KEY') {
                state.needKey = true;
                state.message = '확장 옵션에서 API 키를 먼저 입력하세요';
            } else {
                state.message = res?.message || '지정가 Post-Only 주문 처리 완료';
            }
        } finally {
            state.busy = false;
        }
        await refreshGtxSnapshot({ silent: true, keepMessage: true });
    });

    bboBtn.addEventListener('click', async () => {
        if (state.busy || !state.symbol) return;
        const sym = state.symbol;
        const intent = intentSelect.value === 'CLOSE' ? 'CLOSE' : 'ENTRY';
        const direction = dirSelect.value === 'SHORT' ? 'SHORT' : 'LONG';
        const quantity = Number(qtyInput.value);
        if (!(quantity > 0)) {
            state.message = '주문 수량은 0보다 커야 합니다';
            updateMessageBanner();
            return;
        }
        state.busy = true;
        renderData();
        try {
            const res = await send({
                kind: 'MANUAL_GTX_PLACE_BBO',
                symbol: sym,
                intent,
                direction,
                quantity,
                chase: Boolean(bboChaseCheck.checked),
            });
            if (res?.kind === 'NEED_KEY') {
                state.needKey = true;
                state.message = '확장 옵션에서 API 키를 먼저 입력하세요';
            } else {
                state.message = res?.message || '1호가 Post-Only 주문 처리 완료';
            }
        } finally {
            state.busy = false;
        }
        await refreshGtxSnapshot({ silent: true, keepMessage: true });
    });

    bboStopBtn.addEventListener('click', async () => {
        if (state.busy || !state.symbol) return;
        state.busy = true;
        renderData();
        try {
            const res = await send({ kind: 'MANUAL_GTX_STOP', symbol: state.symbol });
            state.message = res?.message || '1호가 GTX Chase 정지';
        } finally {
            state.busy = false;
        }
        await refreshGtxSnapshot({ silent: true, keepMessage: true });
    });

    function sync() {
        const sym = state.symbol;
        const snap = sym && state.gtxSnapshot?.symbol === sym ? state.gtxSnapshot : null;
        if (sym && state.gtxLoadedSymbol !== sym) {
            loadForSymbol(sym);
            state.gtxLoadedSymbol = sym;
        }

        const intent = intentSelect.value === 'CLOSE' ? 'CLOSE' : 'ENTRY';
        const direction = dirSelect.value === 'SHORT' ? 'SHORT' : 'LONG';
        const orderSide = quoteStrategyFor(intent, direction)?.orderSide || 'BUY';
        const isBuy = orderSide === 'BUY';
        dirSelect.className = `auto-select wide ${direction === 'SHORT' ? 'short' : 'long'}`;
        sideBadge.textContent = `${intent === 'CLOSE' ? '청산' : '진입'} · ${orderSide} (${isBuy ? '매수' : '매도'})`;
        sideBadge.className = `auto-badge ${isBuy ? 'long' : 'short'}`;

        const decimals = snap?.priceDecimals ?? null;
        const bidStr = snap?.bidPrice ? formatPrice(String(snap.bidPrice), decimals) : '-';
        const askStr = snap?.askPrice ? formatPrice(String(snap.askPrice), decimals) : '-';
        const spreadNum = (snap?.bidPrice && snap?.askPrice)
            ? Number(snap.askPrice) - Number(snap.bidPrice)
            : null;
        bidText.textContent = `Bid1 ${bidStr}`;
        askText.textContent = `Ask1 ${askStr}`;
        spreadText.textContent = (spreadNum !== null && Number.isFinite(spreadNum))
            ? `폭 ${spreadNum.toFixed(decimals ?? 2)}$`
            : '스프레드 -';

        const matchedPos = findMatchingPosition();
        closePresetsRow.hidden = intent !== 'CLOSE' || !matchedPos;
        if (intent === 'CLOSE' && matchedPos) {
            heldPosHint.textContent = `${direction} 보유 ${formatQuantity(matchedPos.sizeAbs)} (${formatPrice(matchedPos.entryPrice, decimals)})`;
        }

        const qtyVal = Number(qtyInput.value);
        const fixedPriceVal = Number(fixedPriceInput.value);
        const fixedUsdTag = formatFinalUsdTag(qtyVal, fixedPriceVal, null);
        if (fixedPriceVal > 0 && qtyVal > 0) {
            setRichText(
                fixedHint,
                `입력가 ${fixedPriceVal} 그대로 Post-Only(${orderSide}) ${qtyVal}${fixedUsdTag ? ` (${fixedUsdTag})` : ''} 대기 · 상대 호가 겹치면 즉시 취소`,
            );
            fixedBtn.textContent = `[지정가 GTX] ${orderSide} ${qtyVal} @ ${fixedPriceVal} 발주`;
        } else {
            setRichText(fixedHint, '직접 입력한 가격에만 Maker로 주문합니다 (즉시 체결 방어)');
            fixedBtn.textContent = `[지정가 GTX] 입력 가격으로 ${orderSide} 발주`;
        }
        fixedBtn.disabled = state.busy || state.needKey || !sym || !(qtyVal > 0) || !(fixedPriceVal > 0);
        fillBboBtn.disabled = state.busy || !snap?.bidPrice;

        const targetBboRaw = isBuy ? snap?.bidPrice : snap?.askPrice;
        const targetBboStr = targetBboRaw ? formatPrice(String(targetBboRaw), decimals) : '-';
        const bboUsdTag = formatFinalUsdTag(qtyVal, Number(targetBboRaw), null);
        const refLabel = isBuy ? 'Bid1(매수1호가)' : 'Ask1(매도1호가)';
        setRichText(
            bboPreview,
            `현재 ${refLabel} ${targetBboStr} (${orderSide})${bboUsdTag ? ` · ${bboUsdTag}` : ''} · -5022 시 안쪽 틱 재시도`,
        );

        const activeChases = snap?.activeChases || [];
        bboStopBtn.hidden = activeChases.length === 0;
        bboStopBtn.disabled = state.busy;
        bboActiveHint.hidden = activeChases.length === 0;
        if (activeChases.length) {
            setRichText(
                bboActiveHint,
                `추격 중: ${activeChases.map((c) => `${c.side} ${formatQuantity(c.origQty)} @ ${formatPrice(String(c.price), decimals)}`).join(' / ')}`,
            );
        }

        bboBtn.textContent = targetBboRaw && qtyVal > 0
            ? `⚡ [1호가 GTX] ${orderSide} ${qtyVal} @ ${targetBboStr} 즉시 발주`
            : `⚡ [1호가 GTX] 현재 1호가(${orderSide}) 즉시 발주`;
        bboBtn.disabled = state.busy || state.needKey || !sym || !(qtyVal > 0);

        const lastNotice = snap?.symbolLastStatus?.message || '';
        lastLine.hidden = !lastNotice;
        if (lastNotice) {
            setRichText(lastLine, `최근: ${lastNotice}`);
        }
        reclampPosition?.();
    }

    return {
        root: wrap,
        loadForSymbol,
        sync,
    };
}
