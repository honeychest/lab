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
    runBusyAction,
} from '../dom.js';

export function buildGtxMiniPanel({
    state,
    savePrefs,
    refreshGtxSnapshot,
    onToggleOpen,
}) {
    const miniRoot = el('div', 'gtx-mini-panel');
    miniRoot.hidden = true;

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
    enableDrag(head, miniRoot, state, savePrefs, 'gtxMiniPos');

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
    const offsetLongBtn = makeActionButton('', 'auto-btn gtx-btn-offset is-long');
    const offsetShortBtn = makeActionButton('', 'auto-btn gtx-btn-offset is-short');
    offsetActions.append(offsetLongBtn, offsetShortBtn);

    const bboActions = el('div', 'gtx-mini-actions');
    const bboLongBtn = makeActionButton('', 'auto-btn gtx-btn-bbo is-long');
    const bboShortBtn = makeActionButton('', 'auto-btn gtx-btn-bbo is-short');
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

    for (const [dir, fillBtn] of [['LONG', closeLongFill], ['SHORT', closeShortFill]]) {
        fillBtn.addEventListener('click', (event) => {
            event.preventDefault();
            const pos = findPositionsByDir()[dir];
            if (!pos) return;
            qtyInput.value = String(pos.sizeAbs);
            saveDraft({ immediate: true });
            sync();
        });
    }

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

    function runGtxCommand({ task, fallbackMsg }) {
        return runBusyAction({
            state,
            onStart: sync,
            task,
            onNeedKey: () => {
                state.gtxLastMessage = 'API 키가 없습니다';
            },
            onResult: (res) => {
                state.gtxLastMessage = res?.message || fallbackMsg;
            },
            after: () => refreshGtxSnapshot({ silent: true }),
        });
    }

    function fireOrder(direction, { buildPayload, extraValidate = null, fallbackLabel }) {
        if (!state.symbol) return;
        saveDraft({ immediate: true });
        const quantity = Number(qtyInput.value);
        if (!(quantity > 0)) {
            state.gtxLastMessage = '수량을 입력하세요';
            sync();
            return;
        }
        const extra = extraValidate ? extraValidate() : { ok: true };
        if (!extra.ok) {
            state.gtxLastMessage = extra.message;
            sync();
            return;
        }
        return runGtxCommand({
            task: () => send(buildPayload(state.symbol, quantity, extra)),
            fallbackMsg: `${direction} ${fallbackLabel}`,
        });
    }

    offsetLongBtn.addEventListener('click', () => fireOrder('LONG', {
        fallbackLabel: '이격 발주 완료',
        extraValidate: () => {
            const rawOffset = String(offsetInput.value ?? '').trim();
            const offsetUsd = rawOffset === '' ? 0 : Number(rawOffset);
            return Number.isFinite(offsetUsd) && offsetUsd >= 0
                ? { ok: true, offsetUsd }
                : { ok: false, message: '이격($)은 0 이상이어야 합니다' };
        },
        buildPayload: (sym, quantity, extra) => ({
            kind: 'MANUAL_GTX_PLACE_OFFSET',
            symbol: sym,
            intent: uiState.intent,
            direction: 'LONG',
            offsetUsd: extra.offsetUsd,
            quantity,
        }),
    }));
    offsetShortBtn.addEventListener('click', () => fireOrder('SHORT', {
        fallbackLabel: '이격 발주 완료',
        extraValidate: () => {
            const rawOffset = String(offsetInput.value ?? '').trim();
            const offsetUsd = rawOffset === '' ? 0 : Number(rawOffset);
            return Number.isFinite(offsetUsd) && offsetUsd >= 0
                ? { ok: true, offsetUsd }
                : { ok: false, message: '이격($)은 0 이상이어야 합니다' };
        },
        buildPayload: (sym, quantity, extra) => ({
            kind: 'MANUAL_GTX_PLACE_OFFSET',
            symbol: sym,
            intent: uiState.intent,
            direction: 'SHORT',
            offsetUsd: extra.offsetUsd,
            quantity,
        }),
    }));
    bboLongBtn.addEventListener('click', () => fireOrder('LONG', {
        fallbackLabel: '1호가 발주 완료',
        buildPayload: (sym, quantity) => ({
            kind: 'MANUAL_GTX_PLACE_BBO',
            symbol: sym,
            intent: uiState.intent,
            direction: 'LONG',
            quantity,
            chase: Boolean(chaseCheck.checked),
        }),
    }));
    bboShortBtn.addEventListener('click', () => fireOrder('SHORT', {
        fallbackLabel: '1호가 발주 완료',
        buildPayload: (sym, quantity) => ({
            kind: 'MANUAL_GTX_PLACE_BBO',
            symbol: sym,
            intent: uiState.intent,
            direction: 'SHORT',
            quantity,
            chase: Boolean(chaseCheck.checked),
        }),
    }));

    stopBtn.addEventListener('click', () => runGtxCommand({
        task: () => send({ kind: 'MANUAL_GTX_STOP', symbol: state.symbol }),
        fallbackMsg: 'Chase 정지됨',
    }));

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

        const canPlaceBase = !state.busy && !state.needKey && qtyVal > 0;
        const dirButtons = [
            { dir: 'LONG', offsetBtn: offsetLongBtn, bboBtn: bboLongBtn },
            { dir: 'SHORT', offsetBtn: offsetShortBtn, bboBtn: bboShortBtn },
        ];
        for (const { dir, offsetBtn, bboBtn } of dirButtons) {
            const strat = quoteStrategyFor(uiState.intent, dir);
            const colorClass = strat?.orderSide === 'BUY' ? 'is-long' : 'is-short';
            const title = isClose ? `${dir}청산` : dir;
            const signTag = validOffset ? (strat?.orderSide === 'BUY' ? `-${offsetNum}$` : `+${offsetNum}$`) : '';
            const offPrice = validOffset ? previewOffsetPrice(snap, dir, offsetNum) : null;

            offsetBtn.className = `auto-btn gtx-btn-offset ${colorClass}`;
            offsetBtn.textContent = offPrice
                ? `${title} ${signTag} · ${formatPrice(offPrice, decimals)}`
                : `${title} ${signTag}`.trim();
            offsetBtn.disabled = !(canPlaceBase && validOffset);

            const bboRaw = strat?.orderSide === 'BUY' ? snap?.bidPrice : snap?.askPrice;
            const bboStr = bboRaw ? formatPrice(String(bboRaw), decimals) : '';
            bboBtn.className = `auto-btn gtx-btn-bbo ${colorClass}`;
            bboBtn.textContent = bboStr ? `⚡ ${title} ${bboStr}` : `⚡ ${title} 1호가`;
            bboBtn.disabled = !canPlaceBase;
        }

        const activeChases = snap?.activeChases || [];
        stopBtn.hidden = activeChases.length === 0;
        stopBtn.disabled = state.busy;

        const activeText = activeChases.length
            ? `추격: ${activeChases.map((c) => `${c.side} ${formatQuantity(c.origQty)}@${formatPrice(String(c.price), decimals)}`).join(', ')}`
            : '';
        const msgText = activeText || state.gtxLastMessage || snap?.symbolLastStatus?.message || '';
        statusLine.hidden = !msgText;
        statusLine.textContent = msgText;

        applyPosition(miniRoot, state, 'gtxMiniPos');
    }

    return {
        root: miniRoot,
        sync,
    };
}
