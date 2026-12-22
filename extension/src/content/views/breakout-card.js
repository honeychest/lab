// 자동관리 탭 내 3) 가격 돌파 진입 (GTX + Chase) 카드 뷰.

import { send } from '../messaging.js';
import {
    DEFAULT_CANCEL_GAP_USD,
    adverseBreakoutDistance,
    breakoutJobKey,
} from '../../core/breakout.js';
import {
    DIRECTION_OPTIONS,
    UNIT_OPTIONS,
    formatFinalUsdTag,
} from '../format.js';
import {
    bindIdleAutoCommit,
    el,
    makeActionButton,
    makeAutoField,
    makeNumInput,
    makeSelectBox,
    makeUnitCombo,
    setRichText,
} from '../dom.js';

export function buildBreakoutCard({
    state,
    shadow,
    renderData,
    updateMessageBanner,
    reclampPosition,
    refreshAutoSnapshot,
    syncParentView,
}) {
    const brkCard = el('div', 'auto-card');
    const brkHead = el('div', 'auto-card-head');
    brkHead.append(el('span', 'auto-title', '3) 가격 돌파 진입 (GTX + Chase)'));
    const brkBadge = el('span', 'auto-badge', '대기');
    brkHead.append(brkBadge);

    const brkGrid = el('div', 'auto-grid-2');
    const brkDir = makeSelectBox(DIRECTION_OPTIONS, 'LONG', 'auto-select wide');
    const brkTargetInput = makeNumInput({ value: '', step: 'any', min: '0', placeholder: '목표가' });
    const brkQtyInput = makeNumInput({ value: '0.02', step: 'any', min: '0' });
    const brkCancelGapInput = makeNumInput({ value: String(DEFAULT_CANCEL_GAP_USD), step: 'any', min: '0' });
    const brkTpGapInput = makeNumInput({ value: '0', step: 'any', min: '0', placeholder: '0=끄기' });
    const brkTpUnitSelect = makeSelectBox(UNIT_OPTIONS, 'USD');
    const brkTpField = makeAutoField('체결 시 익절갭', makeUnitCombo(brkTpGapInput, brkTpUnitSelect));
    brkTpField.classList.add('span-2');
    brkGrid.append(
        makeAutoField('방향', brkDir),
        makeAutoField('목표 돌파가', brkTargetInput, '$'),
        makeAutoField('1회 수량', brkQtyInput),
        makeAutoField('이탈 취소폭', brkCancelGapInput, '$'),
        brkTpField,
    );

    const brkStatusText = el('div', 'auto-hint auto-hint-stable', '');
    const brkOtherJobs = el('div', 'auto-hint', '');
    brkOtherJobs.hidden = true;
    const brkLastLine = el('div', 'auto-hint', '');
    brkLastLine.hidden = true;
    const brkBtn = makeActionButton('가격 돌파 감시 시작', 'auto-btn primary block');

    const saveBrkDraft = () => {
        const sym = state.symbol;
        if (!sym) return;
        const cleanDir = brkDir.value === 'SHORT' ? 'SHORT' : 'LONG';
        state.breakoutDrafts[breakoutJobKey(sym, cleanDir)] = {
            direction: cleanDir,
            targetPrice: brkTargetInput.value,
            quantity: brkQtyInput.value,
            cancelGapUsd: brkCancelGapInput.value,
            tpGap: brkTpGapInput.value,
            tpUnit: brkTpUnitSelect.value,
        };
    };

    const loadBrkForDirection = (sym, dir, snapshot) => {
        if (!sym) return;
        const cleanDir = dir === 'SHORT' ? 'SHORT' : 'LONG';
        const draft = state.breakoutDrafts[breakoutJobKey(sym, cleanDir)];
        const jobCfg = snapshot?.autoBreakoutStatus?.currentJobs?.[cleanDir]?.config;
        const savedCfg = snapshot?.autoBreakoutStatus?.savedConfigsByDir?.[cleanDir];
        const src = draft || jobCfg || savedCfg || null;
        if (src) {
            brkTargetInput.value = draft ? (src.targetPrice ?? '') : (src.targetPrice > 0 ? String(src.targetPrice) : '');
            brkQtyInput.value = draft ? (src.quantity ?? '0.02') : (src.quantity > 0 ? String(src.quantity) : '0.02');
            brkCancelGapInput.value = draft
                ? (src.cancelGapUsd ?? String(DEFAULT_CANCEL_GAP_USD))
                : (src.cancelGapUsd >= 0 ? String(src.cancelGapUsd) : String(DEFAULT_CANCEL_GAP_USD));
            brkTpGapInput.value = draft
                ? (src.tpGap ?? '0')
                : (src.tpGap > 0 ? String(src.tpGap) : '0');
            brkTpUnitSelect.value = src.tpUnit === 'PCT' ? 'PCT' : 'USD';
        } else {
            brkTargetInput.value = '';
            brkQtyInput.value = '0.02';
            brkCancelGapInput.value = String(DEFAULT_CANCEL_GAP_USD);
            brkTpGapInput.value = '0';
            brkTpUnitSelect.value = 'USD';
        }
    };

    const loadBrkForSymbol = (sym, snapshot) => {
        if (!sym) return;
        const remembered = state.breakoutSelectedDir[sym];
        const currentJobs = snapshot?.autoBreakoutStatus?.currentJobs || {};
        const initDir = (remembered === 'LONG' || remembered === 'SHORT')
            ? remembered
            : (currentJobs.LONG ? 'LONG' : (currentJobs.SHORT ? 'SHORT' : 'LONG'));
        brkDir.value = initDir;
        loadBrkForDirection(sym, initDir, snapshot);
    };

    let brkConfirming = false;
    let brkConfigUpdateSeq = 0;
    let brkCommitPromise = null;
    const errorKeyFor = (sym, dir) => breakoutJobKey(sym, dir) || sym || '';

    const runCommit = async ({ isTargetEdit = false, restoreOnError = true } = {}) => {
        if (brkConfirming || !state.symbol) return false;
        const sym = state.symbol;
        const selectedDir = brkDir.value === 'SHORT' ? 'SHORT' : 'LONG';
        const draftKey = breakoutJobKey(sym, selectedDir);
        const matchedBrkStatus = state.autoSnapshot?.targetSymbol === sym ? state.autoSnapshot?.autoBreakoutStatus : null;
        const activeBrk = matchedBrkStatus?.currentJobs?.[selectedDir] || null;
        if (!activeBrk) {
            saveBrkDraft();
            syncParentView();
            return true;
        }
        const cfg = activeBrk.config;
        const isChasing = Boolean(activeBrk.activeOrder);
        const targetNum = isChasing ? cfg.targetPrice : Number(String(brkTargetInput.value ?? '').trim());
        const qtyNum = isChasing ? cfg.quantity : Number(String(brkQtyInput.value ?? '').trim());
        const rawGap = String(brkCancelGapInput.value ?? '').trim();
        const gapNum = rawGap === '' ? DEFAULT_CANCEL_GAP_USD : Number(rawGap);
        const rawTpGap = String(brkTpGapInput.value ?? '').trim();
        const tpGapNum = rawTpGap === '' ? 0 : Number(rawTpGap);
        const tpUnitVal = brkTpUnitSelect.value === 'PCT' ? 'PCT' : 'USD';

        const revertInvalid = (input, prevVal, msg) => {
            input.value = String(prevVal);
            saveBrkDraft();
            state.message = msg;
            updateMessageBanner();
            sync();
            reclampPosition?.();
            return false;
        };

        if (!isChasing && (!(targetNum > 0) || !Number.isFinite(targetNum))) {
            return revertInvalid(brkTargetInput, cfg.targetPrice, `목표 돌파가는 0보다 커야 해 이전 값(${cfg.targetPrice})으로 복원했습니다`);
        }
        if (!isChasing && (!(qtyNum > 0) || !Number.isFinite(qtyNum))) {
            return revertInvalid(brkQtyInput, cfg.quantity, `1회 수량은 0보다 커야 해 이전 값(${cfg.quantity})으로 복원했습니다`);
        }
        if (!Number.isFinite(gapNum) || gapNum < 0) {
            return revertInvalid(brkCancelGapInput, cfg.cancelGapUsd, `이탈 취소폭은 0 이상이어야 해 이전 값(${cfg.cancelGapUsd})으로 복원했습니다`);
        }
        if (!Number.isFinite(tpGapNum) || tpGapNum < 0) {
            return revertInvalid(brkTpGapInput, cfg.tpGap || 0, `돌파 익절갭은 0 이상이어야 해 이전 값(${cfg.tpGap || 0})으로 복원했습니다`);
        }

        if (
            targetNum === cfg.targetPrice
            && qtyNum === cfg.quantity
            && gapNum === cfg.cancelGapUsd
            && tpGapNum === (cfg.tpGap || 0)
            && tpUnitVal === (cfg.tpUnit || 'USD')
        ) {
            brkTargetInput.value = String(cfg.targetPrice);
            brkQtyInput.value = String(cfg.quantity);
            brkCancelGapInput.value = String(cfg.cancelGapUsd);
            brkTpGapInput.value = String(cfg.tpGap || 0);
            brkTpUnitSelect.value = cfg.tpUnit === 'PCT' ? 'PCT' : 'USD';
            delete state.breakoutDrafts[draftKey];
            syncParentView();
            return true;
        }

        const curPrice = Number(activeBrk.lastPrice || state.autoSnapshot?.marketMeta?.[sym]?.lastPrice || 0);
        let expectedTriggerMode = cfg.triggerMode === 'BELOW' ? 'BELOW' : 'ABOVE';
        if (!isChasing && targetNum !== cfg.targetPrice && curPrice > 0) {
            if (targetNum === curPrice) {
                brkTargetInput.value = String(cfg.targetPrice);
                delete state.breakoutDrafts[draftKey];
                state.message = `목표 돌파가(${targetNum})가 현재가와 같아 예약 감시를 유지할 수 없어 이전 값(${cfg.targetPrice})으로 복원했습니다`;
                updateMessageBanner();
                sync();
                reclampPosition?.();
                return false;
            }
            const prevMode = cfg.triggerMode === 'BELOW' ? 'BELOW' : 'ABOVE';
            const alreadyCrossedPrev = prevMode === 'ABOVE' ? curPrice >= targetNum : curPrice <= targetNum;
            if (alreadyCrossedPrev) {
                const nextMode = targetNum > curPrice ? 'ABOVE' : 'BELOW';
                const prevLabel = prevMode === 'ABOVE' ? '상향(≥)' : '하향(≤)';
                const nextLabel = nextMode === 'ABOVE' ? '상향(≥)' : '하향(≤)';
                brkConfirming = true;
                let accepted = false;
                try {
                    accepted = window.confirm(
                        `⚠️ 돌파 방향 전환 확인\n입력한 목표가(${targetNum})는 기존 ${prevLabel} 감시 기준으로 현재가(${curPrice})가 이미 도달한 구간입니다.\n\n현재가 기준 ${nextLabel} 예약 감시로 전환해 유지할까요? (취소 시 이전 값 유지)`,
                    );
                } finally {
                    brkConfirming = false;
                }
                if (!accepted) {
                    brkTargetInput.value = String(cfg.targetPrice);
                    delete state.breakoutDrafts[draftKey];
                    state.message = `목표 돌파가 변경을 취소해 이전 값(${cfg.targetPrice})을 유지했습니다`;
                    updateMessageBanner();
                    sync();
                    reclampPosition?.();
                    return false;
                }
                expectedTriggerMode = nextMode;
            } else {
                expectedTriggerMode = targetNum > curPrice ? 'ABOVE' : 'BELOW';
            }
        } else if (!isChasing && isTargetEdit && curPrice > 0) {
            expectedTriggerMode = targetNum > curPrice ? 'ABOVE' : 'BELOW';
        }

        const reqSeq = ++brkConfigUpdateSeq;
        const res = await send({
            kind: 'BREAKOUT_UPDATE_CONFIG',
            config: {
                symbol: sym,
                direction: selectedDir,
                targetPrice: targetNum,
                quantity: qtyNum,
                cancelGapUsd: gapNum,
                tpGap: tpGapNum,
                tpUnit: tpUnitVal,
                expectedTriggerMode,
            },
        });
        if (reqSeq !== brkConfigUpdateSeq) return false;
        if (res?.kind === 'BREAKOUT_CONFIG_UPDATED' && res.status) {
            delete state.breakoutDrafts[draftKey];
            delete state.breakoutLastErrorBySymbol[errorKeyFor(sym, selectedDir)];
            state.autoSnapshot = {
                ...(state.autoSnapshot || {}),
                targetSymbol: sym,
                autoBreakoutStatus: res.status,
            };
            state.message = res.status?.symbolLastStatus?.message || `${sym} ${selectedDir} 돌파 설정 반영 완료`;
            loadBrkForDirection(sym, selectedDir, state.autoSnapshot);
            updateMessageBanner();
            sync();
            reclampPosition?.();
            return true;
        }
        const errMsg = res?.message || '돌파 설정 변경 실패';
        state.breakoutLastErrorBySymbol[errorKeyFor(sym, selectedDir)] = errMsg;
        state.message = errMsg;
        if (restoreOnError) {
            delete state.breakoutDrafts[draftKey];
            loadBrkForDirection(sym, selectedDir, state.autoSnapshot);
        }
        updateMessageBanner();
        sync();
        reclampPosition?.();
        return false;
    };

    const commitBreakoutConfig = (opts) => {
        const p = runCommit(opts).finally(() => {
            if (brkCommitPromise === p) brkCommitPromise = null;
        });
        brkCommitPromise = p;
        return p;
    };

    brkDir.addEventListener('change', () => {
        const sym = state.symbol;
        const selectedDir = brkDir.value === 'SHORT' ? 'SHORT' : 'LONG';
        if (sym) state.breakoutSelectedDir[sym] = selectedDir;
        loadBrkForDirection(sym, selectedDir, state.autoSnapshot);
        sync();
    });

    for (const ctrl of [brkTargetInput, brkQtyInput, brkCancelGapInput, brkTpGapInput]) {
        bindIdleAutoCommit(ctrl, {
            idleCommit: false,
            onInput: () => {
                saveBrkDraft();
                sync();
            },
            onCommit: () => {
                void commitBreakoutConfig({ isTargetEdit: ctrl === brkTargetInput });
            },
            onEscape: () => {
                const sym = state.symbol;
                const selectedDir = brkDir.value === 'SHORT' ? 'SHORT' : 'LONG';
                if (sym) {
                    delete state.breakoutDrafts[breakoutJobKey(sym, selectedDir)];
                    const matchedSnap = state.autoSnapshot?.targetSymbol === sym ? state.autoSnapshot : null;
                    loadBrkForDirection(sym, selectedDir, matchedSnap);
                }
                sync();
            },
        });
    }
    brkTpUnitSelect.addEventListener('change', () => {
        saveBrkDraft();
        void commitBreakoutConfig({ isTargetEdit: false });
    });

    brkBtn.addEventListener('click', async () => {
        if (brkCommitPromise) await brkCommitPromise;
        if (state.busy || !state.symbol) return;
        const sym = state.symbol;
        const selectedDir = brkDir.value === 'SHORT' ? 'SHORT' : 'LONG';
        const matchedBrkStatus = state.autoSnapshot?.targetSymbol === sym ? state.autoSnapshot?.autoBreakoutStatus : null;
        const activeBrk = matchedBrkStatus?.currentJobs?.[selectedDir] || null;
        const errKey = errorKeyFor(sym, selectedDir);
        if (!activeBrk) {
            const targetNum = Number(brkTargetInput.value);
            const curPrice = Number(state.autoSnapshot?.marketMeta?.[sym]?.lastPrice || 0);
            if (curPrice > 0 && targetNum > 0 && targetNum === curPrice) {
                const eqMsg = '목표 돌파가가 현재가와 같아 예약 감시를 시작할 수 없습니다';
                state.breakoutLastErrorBySymbol[errKey] = eqMsg;
                state.message = eqMsg;
                updateMessageBanner();
                sync();
                reclampPosition?.();
                return;
            }
        }
        state.busy = true;
        renderData();
        try {
            if (activeBrk) {
                const res = await send({ kind: 'BREAKOUT_STOP', symbol: sym, direction: selectedDir });
                delete state.breakoutLastErrorBySymbol[errKey];
                state.message = res?.status?.symbolLastStatus?.message || res?.message || `${sym} ${selectedDir} 돌파 감시 정지`;
            } else {
                const targetNum = Number(brkTargetInput.value);
                const curPrice = Number(state.autoSnapshot?.marketMeta?.[sym]?.lastPrice || 0);
                const expectedTriggerMode = (curPrice > 0 && targetNum > 0 && targetNum !== curPrice)
                    ? (targetNum > curPrice ? 'ABOVE' : 'BELOW')
                    : null;
                const cancelVal = brkCancelGapInput.value.trim() === ''
                    ? DEFAULT_CANCEL_GAP_USD
                    : Math.max(0, Number(brkCancelGapInput.value) || 0);
                const tpGapVal = brkTpGapInput.value.trim() === ''
                    ? 0
                    : Math.max(0, Number(brkTpGapInput.value) || 0);
                const tpUnitVal = brkTpUnitSelect.value === 'PCT' ? 'PCT' : 'USD';
                const res = await send({
                    kind: 'BREAKOUT_START',
                    config: {
                        symbol: sym,
                        direction: selectedDir,
                        targetPrice: targetNum,
                        quantity: Number(brkQtyInput.value),
                        cancelGapUsd: cancelVal,
                        tpGap: tpGapVal,
                        tpUnit: tpUnitVal,
                        expectedTriggerMode,
                    },
                });
                if (res?.kind === 'NEED_KEY') {
                    state.needKey = true;
                    state.message = '확장 옵션에서 API 키를 먼저 입력하세요';
                } else if (res?.kind === 'BREAKOUT_STARTED') {
                    delete state.breakoutDrafts[breakoutJobKey(sym, selectedDir)];
                    delete state.breakoutLastErrorBySymbol[errKey];
                    state.message = res?.status?.symbolLastStatus?.message || `${sym} ${selectedDir} 가격 돌파 감시 시작`;
                } else {
                    const failMsg = res?.message || '돌파 감시 시작 실패';
                    state.breakoutLastErrorBySymbol[errKey] = failMsg;
                    state.message = failMsg;
                }
            }
        } finally {
            state.busy = false;
        }
        await refreshAutoSnapshot({ silent: true, keepMessage: true });
    });

    brkCard.append(brkHead, brkGrid, brkStatusText, brkOtherJobs, brkLastLine, brkBtn);

    function sync() {
        const brkSym = state.symbol;
        const brkStatus = (brkSym && state.autoSnapshot?.targetSymbol === brkSym)
            ? state.autoSnapshot?.autoBreakoutStatus
            : null;
        const brkCurrentJobs = brkStatus?.currentJobs || {};
        if (brkSym && brkStatus && state.breakoutLoadedSymbol !== brkSym) {
            const editingBrk = [brkDir, brkTargetInput, brkQtyInput, brkCancelGapInput, brkTpGapInput, brkTpUnitSelect].includes(shadow.activeElement);
            if (!editingBrk) {
                loadBrkForSymbol(brkSym, state.autoSnapshot);
                state.breakoutLoadedSymbol = brkSym;
            }
        }
        const brkActiveDir = brkDir.value === 'SHORT' ? 'SHORT' : 'LONG';
        const brkJob = brkSym ? (brkCurrentJobs[brkActiveDir] || null) : null;
        const longBrk = brkSym ? (brkCurrentJobs.LONG || null) : null;
        const shortBrk = brkSym ? (brkCurrentJobs.SHORT || null) : null;
        const bothBrkLabel = longBrk && shortBrk ? 'L+S ' : '';
        brkDir.className = `auto-select wide ${brkActiveDir === 'SHORT' ? 'short' : 'long'}`;
        const brkChasing = Boolean(brkJob?.activeOrder);
        brkDir.disabled = false;
        brkTargetInput.disabled = brkChasing;
        brkQtyInput.disabled = brkChasing;
        brkCancelGapInput.disabled = false;
        brkTpGapInput.disabled = false;
        brkTpUnitSelect.disabled = false;
        const brkCurPrice = Number(brkJob?.lastPrice || longBrk?.lastPrice || shortBrk?.lastPrice || state.autoSnapshot?.marketMeta?.[brkSym]?.lastPrice || 0);

        if (brkJob) {
            const cfg = brkJob.config;
            const modeText = cfg.triggerMode === 'BELOW' ? '하향(≤)' : '상향(≥)';
            const usdTag = formatFinalUsdTag(brkJob.alignedQty, cfg.targetPrice, null);
            const editingBrk = [brkTargetInput, brkQtyInput, brkCancelGapInput, brkTpGapInput, brkTpUnitSelect].includes(shadow.activeElement);
            const curTpGap = Number(String(brkTpGapInput.value ?? '').trim() || 0);
            const curTpUnit = brkTpUnitSelect.value === 'PCT' ? 'PCT' : 'USD';
            const hasUnsavedBrk = editingBrk
                || String(brkTargetInput.value ?? '').trim() !== String(cfg.targetPrice)
                || String(brkQtyInput.value ?? '').trim() !== String(cfg.quantity)
                || String(brkCancelGapInput.value ?? '').trim() !== String(cfg.cancelGapUsd)
                || curTpGap !== Number(cfg.tpGap || 0)
                || curTpUnit !== (cfg.tpUnit || 'USD');
            const pendingBrkTag = hasUnsavedBrk ? ' (미저장)' : '';
            const tpTag = cfg.tpGap > 0 ? ` · 익절 +${cfg.tpGap}${cfg.tpUnit === 'PCT' ? '%' : '$'}` : '';
            if (brkJob.activeOrder) {
                const adverseDist = brkCurPrice > 0
                    ? adverseBreakoutDistance({ direction: cfg.direction, targetPrice: cfg.targetPrice, refPrice: brkCurPrice }).toFixed(2)
                    : '-';
                brkBadge.textContent = `${bothBrkLabel}${cfg.direction} 추격중`;
                brkBadge.className = 'auto-badge on';
                setRichText(
                    brkStatusText,
                    `추격중 ${brkJob.activeOrder.side} ${brkJob.activeOrder.origQty} @ ${brkJob.activeOrder.price} · 현재 ${brkCurPrice || '-'} (불리이탈 ${adverseDist}$/${cfg.cancelGapUsd}$${tpTag})${pendingBrkTag}`,
                );
            } else {
                brkBadge.textContent = `${bothBrkLabel}${cfg.direction} ${modeText}`;
                brkBadge.className = 'auto-badge on';
                setRichText(
                    brkStatusText,
                    `현재 ${brkCurPrice || cfg.startPrice || '-'} → ${cfg.targetPrice} ${modeText} · ${cfg.direction} ${brkJob.alignedQty}${usdTag ? ` (${usdTag})` : ''} · 한도무관${tpTag}${pendingBrkTag}`,
                );
            }
            brkBtn.textContent = `${brkSym} ${brkActiveDir} 돌파 감시 정지`;
            brkBtn.disabled = state.busy || state.needKey;
        } else {
            const otherDir = brkActiveDir === 'LONG' && shortBrk ? 'SHORT' : (brkActiveDir === 'SHORT' && longBrk ? 'LONG' : null);
            const otherAnyCount = (brkStatus?.activeJobs || []).filter((j) => j.symbol !== brkSym || j.direction !== brkActiveDir).length;
            const targetNum = Number(brkTargetInput.value);
            const qtyNum = Number(brkQtyInput.value);
            const tpGapVal = Math.max(0, Number(brkTpGapInput.value) || 0);
            const tpUnitTag = brkTpUnitSelect.value === 'PCT' ? '%' : '$';
            const tpTag = tpGapVal > 0 ? ` · 체결 시 익절 +${tpGapVal}${tpUnitTag}` : '';
            brkBadge.textContent = otherDir
                ? `${otherDir} 실행중`
                : (otherAnyCount ? `타종목 ${otherAnyCount}건` : '대기');
            brkBadge.className = (otherDir || otherAnyCount) ? 'auto-badge on' : 'auto-badge';
            if (brkSym && targetNum > 0 && qtyNum > 0) {
                const sideGuess = brkCurPrice > 0
                    ? (targetNum > brkCurPrice ? '상향(≥)' : (targetNum < brkCurPrice ? '하향(≤)' : '동일가(불가)'))
                    : '돌파';
                const usdTag = formatFinalUsdTag(qtyNum, targetNum, null);
                setRichText(
                    brkStatusText,
                    `현재 ${brkCurPrice || '-'} → ${targetNum} ${sideGuess} · ${brkActiveDir} ${qtyNum}${usdTag ? ` (${usdTag})` : ''} · 한도무관${tpTag}`,
                );
            } else {
                const lastBrkMsg = brkStatus?.symbolLastStatus?.message;
                setRichText(
                    brkStatusText,
                    lastBrkMsg || `${brkSym || '심볼'} ${brkActiveDir} 목표 돌파가와 수량을 입력하고 시작을 누르세요 (1회성)`,
                );
            }
            brkBtn.textContent = `${brkSym || ''} ${brkActiveDir} 가격 돌파 감시 시작`.trim();
            brkBtn.disabled = state.busy || state.needKey || !brkSym;
        }

        const otherBrkList = (brkStatus?.activeJobs || []).filter((j) => j.symbol !== brkSym || j.direction !== brkActiveDir);
        brkOtherJobs.hidden = otherBrkList.length === 0;
        if (otherBrkList.length) {
            setRichText(
                brkOtherJobs,
                `함께 감시 중: ${otherBrkList.map((j) => `${j.symbol} ${j.direction}(${j.config.targetPrice}${j.config.triggerMode === 'BELOW' ? '≤' : '≥'})`).join(', ')}`,
            );
        }
        const brkNotice = (brkSym && state.breakoutLastErrorBySymbol?.[errorKeyFor(brkSym, brkActiveDir)])
            || brkJob?.lastStatusMessage
            || brkStatus?.symbolLastStatus?.message
            || '';
        brkLastLine.hidden = !brkNotice;
        if (brkNotice) {
            setRichText(brkLastLine, `최근: ${brkNotice}`);
        }
        return { brkStatus, brkJob };
    }

    return {
        root: brkCard,
        loadBrkForSymbol,
        sync,
    };
}
