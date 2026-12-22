// 자동관리 탭 뷰: 포지션 요약 · 1) 목표가 익절(TP) · 2) PnL 초과 손절(SL) · 3) 가격 돌파 진입.

import { send } from '../messaging.js';
import { isManagedBreakoutTpOrder } from '../../core/breakout.js';
import { isManagedTakeProfitOrder } from '../../core/take-profit.js';
import {
    autoGroupForSymbol,
    autoKeyCandidates,
    formatRuleFlags,
    getAutoSchema,
    resolvePreferredAutoKey,
    ruleForKey,
    standbyEntryKeys,
    updateRule,
} from '../auto-rules.js';
import {
    UNIT_OPTIONS,
    formatPrice,
    formatQuantity,
    previewStopLossSlice,
} from '../format.js';
import {
    bindIdleAutoCommit,
    el,
    makeActionButton,
    makeAutoField,
    makeCheckLabel,
    makeNumInput,
    makeSelectBox,
    setRichText,
} from '../dom.js';
import { buildGlobalGuardStrip, syncGlobalGuardStrip } from '../global-guard.js';
import { buildBreakoutCard } from './breakout-card.js';

export function buildAutoView({
    state,
    shadow,
    savePrefs,
    renderData,
    updateMessageBanner,
    reclampPosition,
    refreshAutoSnapshot,
    syncAutoTpConfig,
    syncAutoSlConfig,
}) {
    const rootBox = el('div', 'auto-wrap');
    const guardStrip = buildGlobalGuardStrip({ state, onUpdated: renderData });

    // 1. 포지션 카드
    const posCard = el('div', 'auto-card');
    const posHead = el('div', 'auto-card-head');
    const posSelect = el('select', 'auto-select wide');
    const dirBadge = el('span', 'auto-badge', '-');
    const activeCountBadge = el('span', 'auto-badge', '규칙 0건');
    posHead.append(posSelect, dirBadge, activeCountBadge);

    const metrics = el('div', 'auto-metrics');
    const makeMetricBox = (label) => {
        const box = el('div');
        const valEl = el('div', 'auto-metric-val', '-');
        box.append(el('div', 'auto-metric-label', label), valEl);
        return { box, valEl };
    };
    const qtyMetric = makeMetricBox('수량');
    const entryMetric = makeMetricBox('진입가');
    const pnlMetric = makeMetricBox('실시간 PnL');
    metrics.append(qtyMetric.box, entryMetric.box, pnlMetric.box);
    const ordersList = el('div', 'auto-orders-list');
    posCard.append(posHead, metrics, ordersList);

    const runOrderAction = async ({ pendingMsg, payload, successKinds, failMsg }) => {
        if (state.busy) return;
        state.busy = true;
        state.message = pendingMsg;
        renderData();
        const response = await send(payload);
        state.busy = false;
        if (response.kind === 'NEED_KEY') {
            state.needKey = true;
            state.message = '확장 옵션에서 API 키를 먼저 입력하세요';
        } else {
            state.message = response.message || failMsg;
        }
        if (successKinds.includes(response.kind)) {
            await refreshAutoSnapshot({ silent: true, keepMessage: true });
        } else {
            renderData();
        }
    };

    // 2. 익절 카드
    const tpCard = el('div', 'auto-card');
    const tpHead = el('div', 'auto-card-head');
    tpHead.append(el('span', 'auto-title', '1) 목표가 익절 Close (chs-tp)'));
    const { label: autoTpLabel, checkbox: autoTpCheck } = makeCheckLabel('진입/변동 시 자동주문');
    tpHead.append(autoTpLabel);

    const tpRow = el('div', 'auto-inline');
    const tpOpLabel = el('span', 'auto-hint', '진입가 ±');
    const tpDeltaInput = makeNumInput({ className: 'auto-input num', step: 'any', min: '0' });
    const tpUnitSelect = makeSelectBox(
        UNIT_OPTIONS.map(([v, label]) => [v, label]).reverse(),
        'USD',
        'auto-select',
    );
    tpRow.append(tpOpLabel, tpDeltaInput, tpUnitSelect);
    const presets = el('div', 'auto-presets');
    for (const val of ['0.5', '1', '2', '5']) {
        const btn = makeActionButton(`${val}%`, 'auto-preset');
        btn.addEventListener('click', () => {
            tpUnitSelect.value = 'PCT';
            tpDeltaInput.value = val;
            updateRule(state, state.autoSelectedKey, { tpUnit: 'PCT', tpDelta: val }, savePrefs);
            syncAutoTpConfig();
            sync();
        });
        presets.append(btn);
    }
    const tpTargetText = el('span', 'auto-hint', '목표가: -');
    tpRow.append(presets, tpTargetText);

    const tpFoot = el('div', 'auto-card-head');
    const tpExceededModeHint = el('span', 'auto-hint', '초과 복귀 시 GTX Chase 청산');
    const tpBtn = makeActionButton('지금 익절 주문', 'auto-btn primary');
    tpBtn.addEventListener('click', () => {
        const rule = ruleForKey(state, state.autoSelectedKey);
        return runOrderAction({
            pendingMsg: '익절 주문 처리 중입니다...',
            payload: {
                kind: 'AUTO_TP_PLACE',
                key: state.autoSelectedKey,
                tpDelta: rule.tpDelta,
                tpUnit: rule.tpUnit || 'USD',
                tpExceededChase: true,
            },
            successKinds: ['TP_PLACED', 'TP_KEPT', 'TP_EXCEEDED_WAIT'],
            failMsg: '익절 주문 처리에 실패했습니다',
        });
    });
    tpFoot.append(tpExceededModeHint, tpBtn);
    const tpHint = el('div', 'auto-hint', '');
    tpCard.append(tpHead, tpRow, tpFoot, tpHint);

    // 3. 손절 카드
    const slCard = el('div', 'auto-card');
    const slHead = el('div', 'auto-card-head');
    slHead.append(el('span', 'auto-title', '2) PnL 초과 손실 분할 손절 (GTX + Chase)'));
    const { label: slWatchLabel, checkbox: slWatchCheck } = makeCheckLabel('감시 ON (수면/실시간)');
    slHead.append(slWatchLabel);

    const slGrid = el('div', 'auto-grid-2');
    const slLossInput = makeNumInput({ step: '50', min: '0' });
    const slPctInput = makeNumInput({ step: '5', min: '1', max: '100' });
    const slBasisSelect = makeSelectBox(['MARK', 'LAST'], 'MARK', '');
    const slCooldownInput = makeNumInput({ step: '1', min: '0' });

    slGrid.append(
        makeAutoField('손실 ≥', slLossInput, '$'),
        makeAutoField('1회 청산', slPctInput, '%'),
        makeAutoField('기준가격', slBasisSelect),
        makeAutoField('쿨다운', slCooldownInput, '초'),
    );

    const slFoot = el('div', 'auto-card-head');
    const slStatusText = el('span', 'auto-hint', '');
    const slTriggerText = el('div', 'auto-hint', '');
    slTriggerText.hidden = true;
    const slBtn = makeActionButton('수동 1회 손절');
    slBtn.addEventListener('click', () => {
        const rule = ruleForKey(state, state.autoSelectedKey);
        return runOrderAction({
            pendingMsg: 'GTX 손절 주문 처리 중입니다...',
            payload: {
                kind: 'AUTO_SL_PLACE',
                key: state.autoSelectedKey,
                rule,
            },
            successKinds: ['SL_PLACED'],
            failMsg: '손절 주문 처리에 실패했습니다',
        });
    });
    slFoot.append(slStatusText, slBtn);
    slCard.append(slHead, slGrid, slFoot, slTriggerText);

    // 4. 가격 돌파 진입 카드
    const breakoutCard = buildBreakoutCard({
        state,
        shadow,
        renderData,
        updateMessageBanner,
        reclampPosition,
        refreshAutoSnapshot,
        syncParentView: () => sync(),
    });

    const footerNote = el('div', 'auto-hint auto-hint-stable', '');
    rootBox.append(guardStrip.root, posCard, tpCard, slCard, breakoutCard.root, footerNote);

    const loadInputsForSelected = () => {
        const rule = ruleForKey(state, state.autoSelectedKey);
        autoTpCheck.checked = Boolean(rule.autoTp);
        tpUnitSelect.value = rule.tpUnit || 'USD';
        tpDeltaInput.value = rule.tpDelta;
        slWatchCheck.checked = Boolean(rule.slEnabled);
        slLossInput.value = rule.slLoss;
        slPctInput.value = rule.slPct;
        slBasisSelect.value = rule.slBasis;
        slCooldownInput.value = rule.slCooldown;
    };

    let lastAutoSlResyncAt = 0;
    const canResyncAutoSl = () => {
        if (Date.now() - lastAutoSlResyncAt < 5_000) return false;
        lastAutoSlResyncAt = Date.now();
        return true;
    };

    const buildImmediateTriggerWarning = (field, newValue) => {
        const positions = state.autoSnapshot?.positions || [];
        if (!positions.length) return null;

        if (field === 'slLoss') {
            const threshold = Number(newValue);
            if (!(threshold > 0)) return null;
            const hits = [];
            for (const pos of positions) {
                const posRule = ruleForKey(state, pos.key);
                if (!posRule?.slEnabled) continue;
                const basis = posRule.slBasis === 'LAST' ? 'LAST' : 'MARK';
                const pnlRaw = basis === 'LAST' ? pos.unrealizedPnlLast : pos.unrealizedPnlMark;
                const pnlNum = Number(pnlRaw);
                if (pnlRaw !== null && Number.isFinite(pnlNum) && pnlNum <= -threshold) {
                    const sideTag = pos.positionSide && pos.positionSide !== 'BOTH' ? ` ${pos.positionSide}` : '';
                    hits.push(`${pos.symbol}${sideTag} (${basis} PnL ${pnlNum.toFixed(2)}$ <= -${threshold}$)`);
                }
            }
            if (!hits.length) return null;
            return `⚠️ 즉시 손절 주의!\n현재 평가손실이 새 손절금액(-${threshold}$)을 이미 초과한 포지션이 있어 적용 즉시 손절 주문이 실행될 수 있습니다.\n\n대상: ${hits.join(', ')}\n\n정말 ${threshold}$ 로 적용할까요? (취소 시 이전 값 유지)`;
        }

        if (field === 'tpDelta') {
            const deltaNum = Number(newValue);
            if (!(deltaNum > 0)) return null;
            const selectedSym = String(state.autoSelectedKey || '').split(':')[0];
            const selectedGroup = autoGroupForSymbol(selectedSym);
            const isGroupShared = getAutoSchema().GROUP_UNIT_KEYS.includes('tpDelta');
            const hits = [];
            for (const pos of positions) {
                const sameScope = pos.key === state.autoSelectedKey
                    || (isGroupShared && autoGroupForSymbol(pos.symbol) === selectedGroup);
                if (!sameScope) continue;
                const posRule = ruleForKey(state, pos.key);
                if (!posRule?.autoTp) continue;
                const unit = (pos.key === state.autoSelectedKey ? tpUnitSelect.value : posRule.tpUnit) || 'USD';
                const entryNum = Number(pos.entryPrice);
                const refPrice = Number(pos.lastPrice ?? pos.markPrice);
                if (!(entryNum > 0) || !(refPrice > 0)) continue;
                const diff = unit === 'PCT' ? (entryNum * deltaNum) / 100 : deltaNum;
                const target = pos.direction === 'LONG' ? entryNum + diff : entryNum - diff;
                const crossed = pos.direction === 'LONG' ? refPrice >= target : refPrice <= target;
                if (crossed) {
                    const sideTag = pos.positionSide && pos.positionSide !== 'BOTH' ? ` ${pos.positionSide}` : '';
                    hits.push(`${pos.symbol}${sideTag} (현재 ${refPrice} / 목표 ${target.toFixed(pos.priceDecimals ?? 2)})`);
                }
            }
            if (!hits.length) return null;
            const unitLabel = tpUnitSelect.value === 'PCT' ? '%' : '$';
            return `⚠️ 즉시 익절/초과 주의!\n새 익절 폭(${newValue}${unitLabel}) 기준 목표가가 이미 현재가 이내여서 즉시 익절 또는 초과 대기로 전환될 수 있습니다.\n\n대상: ${hits.join(', ')}\n\n정말 적용할까요? (취소 시 이전 값 유지)`;
        }

        return null;
    };

    const bindDeferredNumberInput = (
        input,
        field,
        { allowZero = false, min = null, max = null, integer = false, label = field, syncers = [] } = {},
    ) => {
        let confirming = false;
        const commitValue = ({ silentInvalid = false, keepRawValue = false } = {}) => {
            if (confirming) return false;
            const raw = String(input.value ?? '').trim();
            const prev = ruleForKey(state, state.autoSelectedKey)[field];
            const num = Number(raw);
            const validValue = allowZero
                ? (raw !== '' && Number.isFinite(num) && num >= 0)
                : (raw !== '' && Number.isFinite(num) && num > 0);
            const withinBounds = (min === null || num >= min) && (max === null || num <= max);
            if (!validValue || !withinBounds) {
                if (silentInvalid) return false;
                input.value = prev !== undefined ? String(prev) : '';
                state.message = allowZero
                    ? `${label} 입력값이 올바르지 않아 이전 값(${input.value})으로 복원했습니다`
                    : `${label}은(는) 0보다 큰 유효한 숫자여야 해 이전 값(${input.value})으로 복원했습니다`;
                updateMessageBanner();
                sync();
                reclampPosition?.();
                return false;
            }
            const normalized = integer ? String(Math.floor(num)) : raw;
            if (!keepRawValue) input.value = normalized;
            if (String(prev ?? '') === normalized) {
                sync();
                return true;
            }
            const warningMsg = buildImmediateTriggerWarning(field, normalized);
            if (warningMsg) {
                confirming = true;
                let accepted = false;
                try {
                    accepted = window.confirm(warningMsg);
                } finally {
                    confirming = false;
                }
                if (!accepted) {
                    input.value = prev !== undefined ? String(prev) : '';
                    state.message = `${label} 변경을 취소해 이전 값(${input.value})을 유지했습니다`;
                    updateMessageBanner();
                    sync();
                    reclampPosition?.();
                    return false;
                }
            }
            updateRule(state, state.autoSelectedKey, { [field]: normalized }, savePrefs);
            sync();
            for (const fn of syncers) fn();
            return true;
        };
        bindIdleAutoCommit(input, {
            idleCommit: false,
            onInput: () => sync(),
            onCommit: ({ fromTimer }) => commitValue({ silentInvalid: fromTimer, keepRawValue: fromTimer }),
            onEscape: () => {
                const saved = ruleForKey(state, state.autoSelectedKey)[field];
                input.value = saved !== undefined ? String(saved) : '';
                sync();
            },
        });
    };

    posSelect.addEventListener('change', () => {
        state.autoSelectedKey = posSelect.value;
        loadInputsForSelected();
        sync();
    });

    autoTpCheck.addEventListener('change', async () => {
        updateRule(state, state.autoSelectedKey, { autoTp: autoTpCheck.checked }, savePrefs);
        sync();
        const res = await syncAutoTpConfig();
        if (res?.kind === 'FAILED' && res.message) {
            state.message = res.message;
        } else if (autoTpCheck.checked) {
            state.message = '자동 익절 감시(웹소켓)를 켰습니다';
            setTimeout(() => refreshAutoSnapshot({ silent: true, keepMessage: true }), 800);
        }
        updateMessageBanner();
    });
    bindDeferredNumberInput(tpDeltaInput, 'tpDelta', {
        allowZero: false,
        label: '익절 목표가 폭',
        syncers: [syncAutoTpConfig],
    });
    tpUnitSelect.addEventListener('change', () => {
        updateRule(state, state.autoSelectedKey, { tpUnit: tpUnitSelect.value }, savePrefs);
        syncAutoTpConfig();
        sync();
    });
    slWatchCheck.addEventListener('change', async () => {
        updateRule(state, state.autoSelectedKey, { slEnabled: slWatchCheck.checked }, savePrefs);
        sync();
        const res = await syncAutoSlConfig();
        if (res?.kind !== 'FAILED' && slWatchCheck.checked) {
            state.message = 'PnL 분할 손절 감시(웹소켓)를 켰습니다';
            setTimeout(() => refreshAutoSnapshot({ silent: true, keepMessage: true }), 800);
        }
        updateMessageBanner();
    });
    bindDeferredNumberInput(slLossInput, 'slLoss', {
        allowZero: false,
        label: '손절 손실금액',
        syncers: [syncAutoSlConfig],
    });
    bindDeferredNumberInput(slPctInput, 'slPct', {
        allowZero: false,
        min: 1,
        max: 100,
        label: '손절 1회 청산 비율',
        syncers: [syncAutoSlConfig],
    });
    slBasisSelect.addEventListener('change', () => {
        updateRule(state, state.autoSelectedKey, { slBasis: slBasisSelect.value }, savePrefs);
        syncAutoSlConfig();
        sync();
    });
    bindDeferredNumberInput(slCooldownInput, 'slCooldown', {
        allowZero: true,
        integer: true,
        min: 0,
        max: 3600,
        label: '손절 쿨다운',
        syncers: [syncAutoSlConfig],
    });

    const readDraftNumbers = () => ({
        tpDelta: tpDeltaInput.value,
        slLoss: slLossInput.value,
        slPct: slPctInput.value,
        slCooldown: slCooldownInput.value,
    });

    loadInputsForSelected();
    if (state.symbol) {
        const matchedSnap = state.autoSnapshot?.targetSymbol === state.symbol ? state.autoSnapshot : null;
        breakoutCard.loadBrkForSymbol(state.symbol, matchedSnap);
        if (matchedSnap?.autoBreakoutStatus) {
            state.breakoutLoadedSymbol = state.symbol;
        }
    }

    function sync() {
        if (state.autoSnapshot?.guard) state.globalGuard = state.autoSnapshot.guard;
        const candidates = autoKeyCandidates(state);
        const prevValue = state.autoSelectedKey;
        posSelect.disabled = false;
        let activeRuleCount = 0;

        const optionSpecs = [];
        const collectStandbySpec = (key) => {
            const r = ruleForKey(state, key);
            const { hasActive, label } = formatRuleFlags(r);
            if (hasActive) activeRuleCount += 1;
            const sym = key.split(':')[0];
            optionSpecs.push({ value: key, cls: '', text: `신규진입 대기 · ${sym} (롱/숏)${label}` });
        };

        if (candidates.size === 0) {
            const standby = standbyEntryKeys(state);
            state.autoSelectedKey = resolvePreferredAutoKey(state, candidates);
            standby.forEach(collectStandbySpec);
        } else {
            state.autoSelectedKey = resolvePreferredAutoKey(state, candidates);
            for (const [key, pos] of candidates.entries()) {
                const r = ruleForKey(state, key);
                const { hasActive, label } = formatRuleFlags(r);
                if (hasActive) activeRuleCount += 1;
                const [sym, pSide] = key.split(':');
                const sideText = pSide === 'BOTH' ? '' : ` ${pSide}`;
                optionSpecs.push({
                    value: key,
                    cls: pos.direction === 'LONG' ? 'long' : 'short',
                    text: `${sym}${sideText} · ${formatQuantity(pos.sizeAbs)}${label}`,
                });
            }
        }

        const selectSig = optionSpecs.map((o) => `${o.value}\t${o.cls}\t${o.text}`).join('\n');
        if (posSelect._chsSig !== selectSig) {
            posSelect._chsSig = selectSig;
            posSelect.textContent = '';
            for (const spec of optionSpecs) {
                const opt = el('option', spec.cls || null, spec.text);
                opt.value = spec.value;
                if (spec.value === state.autoSelectedKey) opt.selected = true;
                posSelect.append(opt);
            }
        } else if (posSelect.value !== state.autoSelectedKey) {
            posSelect.value = state.autoSelectedKey;
        }

        if (state.autoSelectedKey !== prevValue) {
            loadInputsForSelected();
        }
        const activePos = candidates.get(state.autoSelectedKey) || null;
        const committedRule = ruleForKey(state, state.autoSelectedKey);
        const rule = { ...committedRule, ...readDraftNumbers() };
        const guardTargetSym = activePos?.symbol || String(state.autoSelectedKey || state.symbol || '').split(':')[0] || null;
        const guardTargetDir = activePos?.direction || 'LONG';
        syncGlobalGuardStrip(guardStrip, state.autoSnapshot?.guard || state.globalGuard, state, shadow, {
            symbol: guardTargetSym,
            direction: guardTargetDir,
        });
        posSelect.className = activePos
            ? `auto-select wide ${activePos.direction === 'LONG' ? 'long' : 'short'}`
            : 'auto-select wide';

        activeCountBadge.hidden = activeRuleCount === 0;
        activeCountBadge.textContent = `자동 ${activeRuleCount}건`;
        activeCountBadge.className = `auto-badge ${activeRuleCount > 0 ? 'on' : ''}`;

        const slStatus = state.autoSnapshot?.autoSlStatus;
        const editingSlLoss = shadow.activeElement === slLossInput
            || String(rule.slLoss ?? '') !== String(committedRule.slLoss ?? '');
        const computeSlPendingTag = (backendSlLoss) => {
            const slMismatch = !editingSlLoss && backendSlLoss && String(backendSlLoss) !== String(committedRule.slLoss ?? '');
            if (slMismatch && canResyncAutoSl()) {
                syncAutoSlConfig().then(() => refreshAutoSnapshot({ silent: true, keepMessage: true }));
            }
            if (editingSlLoss) return ' (미저장)';
            if (slMismatch) return ` (백엔드:${backendSlLoss}$→재동기화)`;
            return '';
        };

        if (activePos) {
            tpBtn.disabled = state.busy || state.needKey;
            slBtn.disabled = state.busy || state.needKey;
            dirBadge.textContent = activePos.direction;
            dirBadge.className = `auto-badge ${activePos.direction === 'LONG' ? 'long' : 'short'}`;
            const baseline = slStatus?.baselines?.[activePos.key]?.baselineQty;
            qtyMetric.valEl.textContent = baseline && baseline !== activePos.sizeAbs
                ? `${formatQuantity(activePos.sizeAbs)} (기준 ${formatQuantity(baseline)})`
                : formatQuantity(activePos.sizeAbs);
            qtyMetric.valEl.className = `auto-metric-val ${activePos.direction === 'LONG' ? 'long' : 'short'}`;
            entryMetric.valEl.textContent = formatPrice(activePos.entryPrice, activePos.priceDecimals);

            const pnlRaw = rule.slBasis === 'LAST' ? activePos.unrealizedPnlLast : activePos.unrealizedPnlMark;
            const pnlNum = Number(pnlRaw);
            if (pnlRaw !== null && Number.isFinite(pnlNum)) {
                pnlMetric.valEl.textContent = `${pnlNum >= 0 ? '+' : ''}${pnlNum.toFixed(2)} $`;
                pnlMetric.valEl.className = `auto-metric-val ${pnlNum >= 0 ? 'long' : 'short'}`;
            } else {
                pnlMetric.valEl.textContent = '-';
                pnlMetric.valEl.className = 'auto-metric-val';
            }

            const unit = rule.tpUnit || 'USD';
            tpOpLabel.textContent = activePos.direction === 'LONG' ? '진입가 +' : '진입가 -';
            const deltaNum = Number(rule.tpDelta);
            const entryNum = Number(activePos.entryPrice);
            if (Number.isFinite(entryNum) && Number.isFinite(deltaNum) && deltaNum >= 0) {
                const diff = unit === 'PCT' ? (entryNum * deltaNum) / 100 : deltaNum;
                const target = activePos.direction === 'LONG' ? entryNum + diff : entryNum - diff;
                const dec = activePos.priceDecimals ?? 2;
                const editingTpDelta = shadow.activeElement === tpDeltaInput
                    || String(rule.tpDelta ?? '') !== String(committedRule.tpDelta ?? '');
                const targetPriceStr = target.toFixed(dec);
                const targetSig = `${targetPriceStr}|${editingTpDelta ? '1' : '0'}`;
                if (tpTargetText._chsSig !== targetSig) {
                    tpTargetText._chsSig = targetSig;
                    tpTargetText.textContent = '';
                    tpTargetText.append(
                        document.createTextNode('목표가: '),
                        el('span', 'tok-pos', targetPriceStr),
                        ...(editingTpDelta ? [document.createTextNode(' (미저장)')] : []),
                    );
                }
            } else if (tpTargetText._chsSig !== '-') {
                tpTargetText._chsSig = '-';
                tpTargetText.textContent = '목표가: -';
            }

            const pctNum = Math.min(100, Math.max(1, Number(rule.slPct) || 10));
            const preview = previewStopLossSlice({
                currentSize: activePos.sizeAbs,
                baselineQty: baseline || activePos.sizeAbs,
                pct: pctNum,
                stepSize: activePos.stepSize,
                minQty: activePos.minQty,
                stepDecimals: activePos.stepDecimals,
            });
            const sliceText = preview ? preview.quantity : '-';
            const sliceNote = preview?.isFull && pctNum < 100
                ? `${pctNum}%→전량`
                : preview?.clampedToMin
                    ? `${pctNum}%→최소`
                    : `${pctNum}%`;
            const activeSl = slStatus?.activeOrders?.[activePos.key];
            const cooldownUntil = slStatus?.cooldowns?.[activePos.key];
            const slPendingTag = computeSlPendingTag(slStatus?.resolvedRules?.[activePos.key]?.slLoss);
            if (activeSl) {
                setRichText(slStatusText, `손절 Chase 중: ${activeSl.origQty} @ ${activeSl.price}`);
            } else if (cooldownUntil && cooldownUntil > Date.now()) {
                const remainSec = Math.ceil((cooldownUntil - Date.now()) / 1000);
                setRichText(slStatusText, `체결 후 쿨다운 ${remainSec}초 대기중`);
            } else {
                setRichText(
                    slStatusText,
                    `1회 손절: ${sliceText} (${sliceNote}) · 기준: ${rule.slBasis} ≤ -${rule.slLoss || 0}$${slPendingTag}`,
                );
            }

            if (activePos.managedOrders?.length) {
                const orderLines = activePos.managedOrders.map((o) => {
                    const tag = isManagedBreakoutTpOrder(o) ? 'BTP' : (isManagedTakeProfitOrder(o) ? 'TP' : 'SL');
                    return `관리중[${tag}] ${o.side} ${formatQuantity(o.origQty)} @ ${formatPrice(o.price, activePos.priceDecimals)} (${o.timeInForce})`;
                });
                const ordersSig = orderLines.join('\n');
                ordersList.hidden = false;
                if (ordersList._chsSig !== ordersSig) {
                    ordersList._chsSig = ordersSig;
                    ordersList.textContent = '';
                    for (const line of orderLines) {
                        ordersList.append(setRichText(el('div'), line));
                    }
                }
            } else {
                ordersList._chsSig = '';
                ordersList.hidden = true;
            }
            const tpStatus = state.autoSnapshot?.autoTpStatus;
            const tpChase = tpStatus?.activeChaseOrders?.[activePos.key];
            const tpWait = tpStatus?.exceededWaits?.[activePos.key];
            if (tpChase) {
                setRichText(tpHint, `익절 Chase 중: ${tpChase.origQty} @ ${tpChase.price}`);
                tpHint.hidden = false;
            } else if (tpWait) {
                setRichText(
                    tpHint,
                    `목표가(${tpWait.targetPrice}) 초과 대기중 · LAST ${tpWait.lastPrice || '-'} → 복귀 시 GTX Chase 청산`,
                );
                tpHint.hidden = false;
            } else {
                setRichText(tpHint, '');
                tpHint.hidden = true;
            }
        } else {
            tpOpLabel.textContent = '진입가 ±';
            tpBtn.disabled = true;
            slBtn.disabled = true;
            dirBadge.textContent = '미보유';
            dirBadge.className = 'auto-badge';
            qtyMetric.valEl.textContent = '-';
            qtyMetric.valEl.className = 'auto-metric-val';
            entryMetric.valEl.textContent = '-';
            pnlMetric.valEl.textContent = '-';
            pnlMetric.valEl.className = 'auto-metric-val';
            if (tpTargetText._chsSig !== 'EMPTY') {
                tpTargetText._chsSig = 'EMPTY';
                tpTargetText.textContent = '목표가: 포지션 없음';
            }
            setRichText(tpHint, '포지션 진입 시 자동 계산됩니다');
            tpHint.hidden = false;
            const slSym = String(state.autoSelectedKey || '').split(':')[0];
            const slPendingTag = computeSlPendingTag(slStatus?.globalSlLosses?.[autoGroupForSymbol(slSym)]);
            setRichText(slStatusText, `대기 규칙: 손실 ≥ ${rule.slLoss || 0}$${slPendingTag} 시 ${rule.slPct}% (${rule.slBasis})`);
            ordersList._chsSig = '';
            ordersList.textContent = '';
            ordersList.hidden = true;
        }

        const trig = slStatus?.lastTrigger;
        if (trig?.symbol) {
            slTriggerText.hidden = false;
            setRichText(
                slTriggerText,
                `최근 발동: ${trig.symbol} ${trig.basis} ${trig.refPrice} (진입 ${trig.entryPrice}) · PnL ${trig.pnl}$ ≤ -${trig.slLoss}$`,
            );
        } else {
            slTriggerText.hidden = true;
        }

        const { brkStatus } = breakoutCard.sync();

        const modeText = state.autoPositionMode === 'HEDGE'
            ? '양방향(Hedge)'
            : state.autoPositionMode === 'ONE_WAY'
                ? '단방향(One-Way)'
                : '-';
        const tpStatus = state.autoSnapshot?.autoTpStatus;
        const slParts = [];
        if (tpStatus?.activeCount > 0 || Object.keys(tpStatus?.exceededWaits || {}).length > 0 || Object.keys(tpStatus?.activeChaseOrders || {}).length > 0) {
            slParts.push(`자동TP WS ${tpStatus.privateStream?.state || 'DOWN'}`);
        }
        if (slStatus?.activeCount > 0) {
            slParts.push(`손절WS ${slStatus.streams?.market?.state || 'DOWN'}`);
        }
        if (brkStatus?.activeCount > 0) {
            slParts.push(`돌파WS ${brkStatus.streams?.market?.state || 'DOWN'}`);
        }
        const wsText = slParts.length ? ` · ${slParts.join(' / ')}` : '';
        const notices = [tpStatus?.lastStatus, slStatus?.lastStatus, brkStatus?.lastStatus].filter((item) => item?.message);
        notices.sort((a, b) => (b.at || 0) - (a.at || 0));
        const latestNotice = notices[0]?.message;
        const lastSlMsg = latestNotice ? ` · 최근: ${latestNotice}` : '';
        setRichText(
            footerNote,
            `계정 모드: ${modeText} · 보고 있는 탭: ${state.symbol ?? '-'}${wsText}${lastSlMsg}`,
        );
    }

    return {
        root: rootBox,
        loadInputsForSelected,
        sync,
    };
}
