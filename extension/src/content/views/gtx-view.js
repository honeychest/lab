// 독립 드래그 가능 1클릭 수동 Post-Only(GTX) 미니 창: 이격(LONG/SHORT) + ⚡ 1호가(LONG/SHORT).

import { send } from '../messaging.js';
import { formatPrice, formatQuantity } from '../format.js';
import { quoteStrategyFor, resolveOffsetMakerQuotePrice } from '../../core/order-strategy.js';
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

    // 2. 상단 1줄: [진입 | 청산] + 수량(청산 시 보유 L/S 버튼)
    const topRow = el('div', 'gtx-mini-top-row');
    const intentGroup = el('div', 'gtx-seg gtx-seg-compact');
    const entryPill = makeActionButton('진입', 'gtx-seg-btn on');
    const closePill = makeActionButton('청산', 'gtx-seg-btn');
    intentGroup.append(entryPill, closePill);

    const qtyBox = el('label', 'gtx-mini-field gtx-mini-qty-field');
    qtyBox.append(el('span', 'gtx-mini-lbl', '수량'));
    const qtyInput = makeNumInput({ value: '0.02', step: 'any', min: '0', placeholder: '수량' });
    const closeLongFill = makeActionButton('L', 'gtx-mini-inline-btn gtx-fill-long');
    const closeShortFill = makeActionButton('S', 'gtx-mini-inline-btn gtx-fill-short');
    closeLongFill.hidden = true;
    closeShortFill.hidden = true;
    qtyBox.append(qtyInput, closeLongFill, closeShortFill);
    topRow.append(intentGroup, qtyBox);

    // 3. 이격 폭($) 설정 줄: [이격 $] + [50$] [100$]
    const offsetRow = el('div', 'gtx-mini-offset-row');
    const offsetBox = el('label', 'gtx-mini-field gtx-mini-offset-field');
    offsetBox.append(el('span', 'gtx-mini-lbl', '이격'));
    const offsetInput = makeNumInput({ value: '100', step: 'any', min: '0', placeholder: '100' });
    offsetBox.append(offsetInput, el('span', 'gtx-mini-unit', '$'));

    const presetWrap = el('div', 'gtx-offset-presets');
    const presetButtons = [50, 100].map((usd) => {
        const pBtn = makeActionButton(`${usd}$`, 'gtx-mini-preset');
        pBtn.dataset.usd = String(usd);
        pBtn.addEventListener('click', (event) => {
            event.preventDefault();
            offsetInput.value = String(usd);
            saveDraft({ immediate: true });
            sync();
        });
        presetWrap.append(pBtn);
        return pBtn;
    });
    offsetRow.append(offsetBox, presetWrap);

    // 4. 1클릭 실행 버튼 2줄 (모두 롱·숏 바로 노출, 디자인 완전 분리)
    const offsetActions = el('div', 'gtx-mini-actions');
    const offsetLongBtn = makeActionButton('LONG 이격', 'auto-btn gtx-btn-fixed is-long');
    const offsetShortBtn = makeActionButton('SHORT 이격', 'auto-btn gtx-btn-fixed is-short');
    offsetActions.append(offsetLongBtn, offsetShortBtn);

    const bboActions = el('div', 'gtx-mini-actions');
    const bboLongBtn = makeActionButton('⚡ LONG 1호가', 'auto-btn gtx-btn-bbo is-long');
    const bboShortBtn = makeActionButton('⚡ SHORT 1호가', 'auto-btn gtx-btn-bbo is-short');
    bboActions.append(bboLongBtn, bboShortBtn);

    // 5. 하단 Chase 옵션 + 1줄 결과
    const footRow = el('div', 'gtx-mini-foot');
    const { label: chaseLabel, checkbox: chaseCheck } = makeCheckLabel('1호가 Chase', false);
    chaseLabel.classList.add('gtx-mini-chase');
    const stopBtn = makeActionButton('추격정지', 'auto-btn gtx-stop-btn');
    stopBtn.hidden = true;
    footRow.append(chaseLabel, stopBtn);

    const statusLine = el('div', 'gtx-mini-status', '');
    statusLine.hidden = true;

    miniRoot.append(head, topRow, offsetRow, offsetActions, bboActions, footRow, statusLine);

    const uiState = {
        intent: 'ENTRY',
    };
    let persistTimer = null;

    const saveDraft = ({ immediate = true } = {}) => {
        const sym = state.symbol;
        if (!sym) return;
        state.gtxDrafts[sym] = {
            intent: uiState.intent,
            offsetUsd: offsetInput.value,
            quantity: qtyInput.value,
            chase: chaseCheck.checked,
        };
        if (persistTimer) {
            clearTimeout(persistTimer);
            persistTimer = null;
        }
        if (immediate) {
            savePrefs?.();
        } else {
            persistTimer = setTimeout(() => {
                persistTimer = null;
                savePrefs?.();
            }, 250);
        }
    };

    const loadForSymbol = (sym) => {
        if (!sym) return;
        const draft = state.gtxDrafts[sym];
        if (draft) {
            uiState.intent = draft.intent === 'CLOSE' ? 'CLOSE' : 'ENTRY';
            offsetInput.value = draft.offsetUsd ?? '100';
            qtyInput.value = draft.quantity ?? '0.02';
            chaseCheck.checked = Boolean(draft.chase);
        } else {
            uiState.intent = 'ENTRY';
            offsetInput.value = '100';
            qtyInput.value = '0.02';
            chaseCheck.checked = false;
        }
    };

    function findPositionsByDir() {
        const snap = state.gtxSnapshot?.symbol === state.symbol ? state.gtxSnapshot : null;
        const list = snap?.positions || [];
        return {
            LONG: list.find((p) => p.direction === 'LONG') || null,
            SHORT: list.find((p) => p.direction === 'SHORT') || null,
        };
    }

    entryPill.addEventListener('click', () => {
        uiState.intent = 'ENTRY';
        saveDraft({ immediate: true });
        sync();
    });
    closePill.addEventListener('click', () => {
        uiState.intent = 'CLOSE';
        saveDraft({ immediate: true });
        sync();
    });

    closeLongFill.addEventListener('click', (event) => {
        event.preventDefault();
        const pos = findPositionsByDir().LONG;
        if (!pos) return;
        qtyInput.value = String(pos.sizeAbs);
        saveDraft({ immediate: true });
        sync();
    });
    closeShortFill.addEventListener('click', (event) => {
        event.preventDefault();
        const pos = findPositionsByDir().SHORT;
        if (!pos) return;
        qtyInput.value = String(pos.sizeAbs);
        saveDraft({ immediate: true });
        sync();
    });

    chaseCheck.addEventListener('change', () => {
        saveDraft({ immediate: true });
        sync();
    });
    for (const input of [offsetInput, qtyInput]) {
        input.addEventListener('input', () => {
            saveDraft({ immediate: false });
            sync();
        });
    }

    async function fireOffset(direction) {
        if (state.busy || !state.symbol) return;
        saveDraft({ immediate: true });
        const sym = state.symbol;
        const quantity = Number(qtyInput.value);
        const rawOffset = String(offsetInput.value ?? '').trim();
        const offsetUsd = rawOffset === '' ? 0 : Number(rawOffset);
        if (!(quantity > 0)) {
            state.gtxLastMessage = '수량을 입력하세요';
            sync();
            return;
        }
        if (!Number.isFinite(offsetUsd) || offsetUsd < 0) {
            state.gtxLastMessage = '이격($)은 0 이상이어야 합니다';
            sync();
            return;
        }
        state.busy = true;
        sync();
        try {
            const res = await send({
                kind: 'MANUAL_GTX_PLACE_OFFSET',
                symbol: sym,
                intent: uiState.intent,
                direction,
                offsetUsd,
                quantity,
            });
            if (res?.kind === 'NEED_KEY') {
                state.needKey = true;
                state.gtxLastMessage = 'API 키가 없습니다';
            } else {
                state.gtxLastMessage = res?.message || `${direction} 이격 발주 완료`;
            }
        } finally {
            state.busy = false;
        }
        await refreshGtxSnapshot({ silent: true, keepMessage: true });
    }

    async function fireBbo(direction) {
        if (state.busy || !state.symbol) return;
        saveDraft({ immediate: true });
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
                direction,
                quantity,
                chase: Boolean(chaseCheck.checked),
            });
            if (res?.kind === 'NEED_KEY') {
                state.needKey = true;
                state.gtxLastMessage = 'API 키가 없습니다';
            } else {
                state.gtxLastMessage = res?.message || `${direction} 1호가 발주 완료`;
            }
        } finally {
            state.busy = false;
        }
        await refreshGtxSnapshot({ silent: true, keepMessage: true });
    }

    offsetLongBtn.addEventListener('click', () => void fireOffset('LONG'));
    offsetShortBtn.addEventListener('click', () => void fireOffset('SHORT'));
    bboLongBtn.addEventListener('click', () => void fireBbo('LONG'));
    bboShortBtn.addEventListener('click', () => void fireBbo('SHORT'));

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

    function previewOffsetPrice(snap, direction, offsetUsd) {
        if (!snap?.bidPrice || !snap?.askPrice || !snap?.tickSize) return null;
        const res = resolveOffsetMakerQuotePrice({
            intent: uiState.intent,
            direction,
            bidPrice: snap.bidPrice,
            askPrice: snap.askPrice,
            offsetUsd,
            rules: { tickSize: snap.tickSize },
        });
        return res.ok ? res.price : null;
    }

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

        const isClose = uiState.intent === 'CLOSE';
        entryPill.classList.toggle('on', !isClose);
        closePill.classList.toggle('on', isClose);

        const posByDir = findPositionsByDir();
        closeLongFill.hidden = !isClose || !posByDir.LONG;
        closeShortFill.hidden = !isClose || !posByDir.SHORT;
        if (posByDir.LONG) closeLongFill.title = `LONG 보유 ${formatQuantity(posByDir.LONG.sizeAbs)} 채움`;
        if (posByDir.SHORT) closeShortFill.title = `SHORT 보유 ${formatQuantity(posByDir.SHORT.sizeAbs)} 채움`;

        const qtyVal = Number(qtyInput.value);
        const rawOffsetStr = String(offsetInput.value ?? '').trim();
        const offsetNum = rawOffsetStr === '' ? 0 : Number(rawOffsetStr);
        const validOffset = Number.isFinite(offsetNum) && offsetNum >= 0;
        for (const pBtn of presetButtons) {
            pBtn.classList.toggle('on', validOffset && Number(pBtn.dataset.usd) === offsetNum);
        }

        const longStrat = quoteStrategyFor(uiState.intent, 'LONG');
        const shortStrat = quoteStrategyFor(uiState.intent, 'SHORT');
        const longColorClass = longStrat?.orderSide === 'BUY' ? 'is-long' : 'is-short';
        const shortColorClass = shortStrat?.orderSide === 'BUY' ? 'is-long' : 'is-short';

        const longOffPrice = validOffset ? previewOffsetPrice(snap, 'LONG', offsetNum) : null;
        const shortOffPrice = validOffset ? previewOffsetPrice(snap, 'SHORT', offsetNum) : null;
        const longSignTag = longStrat?.orderSide === 'BUY' ? `-${offsetNum}$` : `+${offsetNum}$`;
        const shortSignTag = shortStrat?.orderSide === 'BUY' ? `-${offsetNum}$` : `+${offsetNum}$`;
        const longTitle = isClose ? 'LONG청산' : 'LONG';
        const shortTitle = isClose ? 'SHORT청산' : 'SHORT';

        offsetLongBtn.className = `auto-btn gtx-btn-fixed ${longColorClass}`;
        offsetShortBtn.className = `auto-btn gtx-btn-fixed ${shortColorClass}`;
        offsetLongBtn.textContent = longOffPrice
            ? `${longTitle} ${longSignTag} · ${formatPrice(longOffPrice, decimals)}`
            : `${longTitle} ${validOffset ? longSignTag : ''}`.trim();
        offsetShortBtn.textContent = shortOffPrice
            ? `${shortTitle} ${shortSignTag} · ${formatPrice(shortOffPrice, decimals)}`
            : `${shortTitle} ${validOffset ? shortSignTag : ''}`.trim();

        const canPlaceOffset = !state.busy && !state.needKey && qtyVal > 0 && validOffset;
        offsetLongBtn.disabled = !canPlaceOffset;
        offsetShortBtn.disabled = !canPlaceOffset;

        const longBboRaw = longStrat?.orderSide === 'BUY' ? snap?.bidPrice : snap?.askPrice;
        const shortBboRaw = shortStrat?.orderSide === 'BUY' ? snap?.bidPrice : snap?.askPrice;
        const longBboStr = longBboRaw ? formatPrice(String(longBboRaw), decimals) : '';
        const shortBboStr = shortBboRaw ? formatPrice(String(shortBboRaw), decimals) : '';

        bboLongBtn.className = `auto-btn gtx-btn-bbo ${longColorClass}`;
        bboShortBtn.className = `auto-btn gtx-btn-bbo ${shortColorClass}`;
        bboLongBtn.textContent = longBboStr ? `⚡ ${longTitle} ${longBboStr}` : `⚡ ${longTitle} 1호가`;
        bboShortBtn.textContent = shortBboStr ? `⚡ ${shortTitle} ${shortBboStr}` : `⚡ ${shortTitle} 1호가`;

        const canPlaceBbo = !state.busy && !state.needKey && qtyVal > 0;
        bboLongBtn.disabled = !canPlaceBbo;
        bboShortBtn.disabled = !canPlaceBbo;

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
