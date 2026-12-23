// 거래량주문 탭 뷰: 거래량 급증 분할 진입 (GTX + Chase).

import { send } from '../messaging.js';
import {
    computeVolStepTotals,
    defaultSignalSymbolFor,
    mirrorVolMoveMode,
    volJobKey,
} from '../../core/volume-dca.js';
import {
    DIRECTION_OPTIONS,
    UNIT_OPTIONS,
    clampBarCount,
    formatFinalUsdTag,
    trimFractionZeros,
} from '../format.js';
import {
    bindIdleAutoCommit,
    el,
    makeActionButton,
    makeAutoField,
    makeCheckLabel,
    makeNumInput,
    makeSelectBox,
    makeUnitCombo,
    runBusyAction,
    setRichText,
} from '../dom.js';
import { buildGlobalGuardStrip, syncGlobalGuardStrip } from '../global-guard.js';

export function buildAccumView({
    state,
    shadow,
    savePrefs,
    renderData,
    updateMessageBanner,
    reclampPosition,
    refreshAccumSnapshot,
}) {
    const rootBox = el('div', 'auto-wrap accum-wrap');
    const guardStrip = buildGlobalGuardStrip({ state, onUpdated: renderData });

    const volCard = el('div', 'auto-card');
    const volHead = el('div', 'auto-card-head');
    const volTitle = el('span', 'auto-title', '거래량 급증 분할 진입 (Chase)');
    const volBadge = el('span', 'auto-badge', '대기');
    volHead.append(volTitle, volBadge);

    const volDir = makeSelectBox(DIRECTION_OPTIONS, 'LONG', 'auto-select wide');

    const volSignalSymbol = el('input', 'auto-input-upper');
    volSignalSymbol.type = 'text';
    volSignalSymbol.placeholder = 'BTCUSDT';
    volSignalSymbol.value = defaultSignalSymbolFor(state.symbol) || 'BTCUSDT';

    const volInterval = makeSelectBox(['1m', '5m', '15m'], '1m');
    const volQty = makeNumInput({ value: '0.02' });
    const volStepPct = makeNumInput({ value: '0', step: 'any', min: '0', max: '500' });
    const volMult = makeNumInput({ value: '2.5', step: '0.1', min: '0.1' });
    const volBaselineBars = makeNumInput({ value: '20', step: '1', min: '1', max: '500' });
    const volContextInterval = makeSelectBox([['OFF', '꺼짐'], ['1m', '1m'], ['5m', '5m'], ['15m', '15m'], ['1h', '1h']], 'OFF');
    const volContextBars = makeNumInput({ value: '20', step: '1', min: '1', max: '500' });
    const volMoveMode = makeSelectBox([['DROP', '음봉'], ['RISE', '양봉'], ['ANY', '무관']], 'DROP');
    const volMoveVal = makeNumInput({ value: '0.1' });
    const volMoveUnit = makeSelectBox(UNIT_OPTIONS, 'PCT');
    const volMinGapVal = makeNumInput({ value: '0' });
    const volMinGapUnit = makeSelectBox(UNIT_OPTIONS, 'PCT');
    const volFlashVal = makeNumInput({ value: '1' });
    const volFlashUnit = makeSelectBox(UNIT_OPTIONS, 'PCT');
    const volMaxCount = makeNumInput({ value: '5', step: '1', min: '1', max: '1000' });

    const { label: volCloseLabel, checkbox: volCloseOnly } = makeCheckLabel('봉마감 시 진입', true);
    const { label: volLossLabel, checkbox: volLossOnly } = makeCheckLabel('무포지션 진입 · 손실 시만 물타기', false);
    const { label: volSyncLabel, checkbox: volSyncCheck } = makeCheckLabel('롱·숏 동일', false);

    // 그룹 1: 방향별 개별 적용 (롱·숏 동일 체크 시에도 각자 유지)
    const volLocalGroup = el('div', 'vol-group vol-group-local');
    const volLocalHead = el('div', 'vol-group-head');
    volLocalHead.append(el('span', 'vol-group-title', '개별 설정 · 방향별 독립 (수량·증량·횟수)'));
    const volRow1 = el('div', 'auto-grid-2');
    volRow1.append(makeAutoField('방향', volDir), makeAutoField('최대 횟수', volMaxCount, '회'));
    const volRow2 = el('div', 'auto-grid-2');
    volRow2.append(makeAutoField('1회 수량', volQty), makeAutoField('회차 증량', volStepPct, '%'));
    const volPlanLine = el('div', 'vol-plan-line', '');
    volLocalGroup.append(volLocalHead, volRow1, volRow2, volPlanLine);

    // 그룹 2: 공통 조건 (롱·숏 동일 체크 시 함께 반영, 캔들만 음봉↔양봉 대칭)
    const volSharedGroup = el('div', 'vol-group vol-group-shared');
    const volSharedHead = el('div', 'vol-group-head');
    volSharedHead.append(el('span', 'vol-group-title', '공통 조건 · 동일 체크 시 함께 반영 (캔들 대칭)'), volSyncLabel);

    const volSharedRows = [
        [makeAutoField('신호심볼', volSignalSymbol), makeAutoField('진입봉', volInterval)],
        [makeAutoField('거래량 기준', volBaselineBars, '봉'), makeAutoField('거래량 배수', volMult, 'x')],
        [makeAutoField('캔들', volMoveMode), makeAutoField('변동폭', makeUnitCombo(volMoveVal, volMoveUnit))],
        [makeAutoField('고점추격 방지', volContextInterval), makeAutoField('고저점 기준', volContextBars, '봉')],
        [makeAutoField('재진입 최소 갭', makeUnitCombo(volMinGapVal, volMinGapUnit)), makeAutoField('피뢰침 즉시', makeUnitCombo(volFlashVal, volFlashUnit))],
    ].map(([left, right]) => {
        const row = el('div', 'auto-grid-2');
        row.append(left, right);
        return row;
    });

    const volSharedChecks = el('div', 'auto-inline spread');
    volSharedChecks.append(volCloseLabel, volLossLabel);
    volSharedGroup.append(volSharedHead, ...volSharedRows, volSharedChecks);

    const volGauge = el('div', 'accum-gauge');
    const volGaugeTop = el('div', 'auto-inline');
    const volGaugeText = el('span', 'auto-hint', '');
    const volGaugeTrack = el('div', 'accum-gauge-track');
    const volGaugeFill = el('div', 'accum-gauge-fill');
    volGaugeTrack.append(volGaugeFill);
    const volGaugeCond = el('div', 'auto-hint', '');
    volGaugeTop.append(volGaugeText);
    volGauge.append(volGaugeTop, volGaugeTrack, volGaugeCond);
    volGauge.hidden = true;

    const volContextLine = el('div', 'auto-hint', '');
    const volInfo = el('div', 'auto-hint', '');
    const volStatusLine = el('div', 'auto-hint', '');
    const volOtherJobs = el('div', 'auto-hint', '');

    const volFoot = el('div', 'auto-card-head');
    const volBtn = makeActionButton('거래량 감시 시작', 'auto-btn primary block');
    volFoot.append(volBtn);

    const readVolConfigPayload = () => ({
        symbol: state.symbol,
        signalSymbol: volSignalSymbol.value.trim().toUpperCase(),
        direction: volDir.value,
        interval: volInterval.value,
        contextInterval: volContextInterval.value,
        baselineBars: clampBarCount(volBaselineBars.value, 20),
        contextBars: clampBarCount(volContextBars.value, 20),
        quantity: Number(volQty.value),
        stepPct: volStepPct.value === '' ? 0 : Math.min(500, Math.max(0, Number(volStepPct.value) || 0)),
        volumeMultiplier: Number(volMult.value),
        moveMode: volMoveMode.value,
        moveThreshold: volMoveVal.value === '' ? 0.1 : Number(volMoveVal.value),
        moveUnit: volMoveUnit.value,
        minGapVal: volMinGapVal.value === '' ? 0 : Math.max(0, Number(volMinGapVal.value) || 0),
        minGapUnit: volMinGapUnit.value,
        flashVal: volFlashVal.value === '' ? 1 : Math.max(0, Number(volFlashVal.value) || 0),
        flashUnit: volFlashUnit.value,
        closeOnly: Boolean(volCloseOnly.checked),
        maxCount: Number(volMaxCount.value),
        lossOnly: volLossOnly.checked,
    });

    let volConfigUpdateSeq = 0;
    const applyVolConfigUpdate = async ({ restoreOnError = true } = {}) => {
        if (!state.symbol) return;
        const payload = readVolConfigPayload();
        const cleanDir = payload.direction === 'SHORT' ? 'SHORT' : 'LONG';
        const oppDir = cleanDir === 'SHORT' ? 'LONG' : 'SHORT';
        const draftKey = volJobKey(state.symbol, cleanDir);
        const mirrorOpposite = Boolean(volSyncCheck.checked);
        const reqSeq = ++volConfigUpdateSeq;
        const res = await send({
            kind: 'VOL_UPDATE_CONFIG',
            config: payload,
            mirrorOpposite,
        });
        if (reqSeq !== volConfigUpdateSeq) return;
        if (res?.kind === 'VOL_CONFIG_UPDATED' && res.status) {
            if (draftKey) delete state.accumVolDrafts[draftKey];
            if (mirrorOpposite) {
                const oppKey = volJobKey(state.symbol, oppDir);
                if (oppKey) delete state.accumVolDrafts[oppKey];
            }
            state.accumSnapshot = {
                ...(state.accumSnapshot || {}),
                vol: res.status,
            };
            sync();
            reclampPosition?.();
        } else if (res?.kind === 'NEED_KEY') {
            state.needKey = true;
            state.message = '확장 옵션에서 API 키를 먼저 입력하세요';
            updateMessageBanner();
        } else if (res?.kind === 'REJECTED' || res?.kind === 'FAILED') {
            state.message = res.message || '거래량 설정 반영 실패';
            if (restoreOnError && res.kind === 'REJECTED') {
                const editingInside = Boolean(shadow.activeElement?.closest?.('.accum-wrap'));
                if (!editingInside) {
                    if (draftKey) delete state.accumVolDrafts[draftKey];
                    loadSavedForSymbol(state.symbol, state.accumSnapshot);
                }
            }
            updateMessageBanner();
            sync();
            reclampPosition?.();
        }
    };

    volBtn.addEventListener('click', () => {
        if (!state.symbol) return;
        const selectedDir = volDir.value === 'SHORT' ? 'SHORT' : 'LONG';
        const oppDir = selectedDir === 'SHORT' ? 'LONG' : 'SHORT';
        const mirrorOpposite = Boolean(volSyncCheck.checked);
        const volSnap = state.accumSnapshot?.vol;
        const activeJob = volSnap?.currentJobs?.[selectedDir]
            || (volSnap?.currentJob?.config?.direction === selectedDir ? volSnap.currentJob : null);
        return runBusyAction({
            state,
            onStart: renderData,
            task: () => (
                activeJob
                    ? send({ kind: 'VOL_STOP', symbol: state.symbol, direction: selectedDir })
                    : send({ kind: 'VOL_START', config: readVolConfigPayload(), mirrorOpposite })
            ),
            onNeedKey: () => {
                state.message = '확장 옵션에서 API 키를 먼저 입력하세요';
            },
            onResult: (res) => {
                if (activeJob) {
                    state.message = res?.status?.lastStatus?.message || res?.message || `${selectedDir} 감시 정지 완료`;
                    return;
                }
                if (res?.kind === 'VOL_STARTED') {
                    const k = volJobKey(state.symbol, selectedDir);
                    const oppK = volJobKey(state.symbol, oppDir);
                    if (k) delete state.accumVolDrafts[k];
                    if (mirrorOpposite && oppK) delete state.accumVolDrafts[oppK];
                    state.message = `${state.symbol} ${selectedDir} 거래량 급증 감시 시작`;
                } else {
                    state.message = res?.message || `${selectedDir} 감시 시작 실패`;
                }
            },
            after: () => refreshAccumSnapshot({ silent: true }),
        });
    });

    volCard.append(volHead, volLocalGroup, volSharedGroup, volGauge, volContextLine, volInfo, volStatusLine, volOtherJobs, volFoot);
    rootBox.append(guardStrip.root, volCard);

    const saveVolDraft = () => {
        if (!state.symbol) return;
        const cleanDir = volDir.value === 'SHORT' ? 'SHORT' : 'LONG';
        const oppDir = cleanDir === 'SHORT' ? 'LONG' : 'SHORT';
        const draft = {
            signalSymbol: volSignalSymbol.value,
            interval: volInterval.value,
            contextInterval: volContextInterval.value,
            baselineBars: volBaselineBars.value,
            contextBars: volContextBars.value,
            quantity: volQty.value,
            stepPct: volStepPct.value,
            volumeMultiplier: volMult.value,
            moveMode: volMoveMode.value,
            moveThreshold: volMoveVal.value,
            moveUnit: volMoveUnit.value,
            minGapVal: volMinGapVal.value,
            minGapUnit: volMinGapUnit.value,
            flashVal: volFlashVal.value,
            flashUnit: volFlashUnit.value,
            closeOnly: volCloseOnly.checked,
            maxCount: volMaxCount.value,
            lossOnly: volLossOnly.checked,
        };
        const curKey = volJobKey(state.symbol, cleanDir);
        if (curKey) state.accumVolDrafts[curKey] = draft;
        if (volSyncCheck.checked) {
            const oppKey = volJobKey(state.symbol, oppDir);
            if (!oppKey) return;
            const prevOppDraft = state.accumVolDrafts[oppKey];
            const prevOppSaved = state.accumSnapshot?.vol?.currentJobs?.[oppDir]?.config
                || state.accumSnapshot?.vol?.savedConfigsByDir?.[oppDir];
            const pickPreserved = (field, validSaved, fallbackVal) => (
                prevOppDraft?.[field] !== undefined && prevOppDraft[field] !== ''
                    ? prevOppDraft[field]
                    : (validSaved(prevOppSaved?.[field]) ? String(prevOppSaved[field]) : fallbackVal)
            );
            state.accumVolDrafts[oppKey] = {
                ...draft,
                quantity: pickPreserved('quantity', (v) => v > 0, draft.quantity),
                stepPct: pickPreserved('stepPct', (v) => v >= 0, draft.stepPct),
                maxCount: pickPreserved('maxCount', (v) => v >= 1, draft.maxCount),
                moveMode: mirrorVolMoveMode(draft.moveMode),
            };
        }
    };

    const loadVolForDirection = (sym, dir, snapshot) => {
        const cleanDir = dir === 'SHORT' ? 'SHORT' : 'LONG';
        volSyncCheck.checked = Boolean(sym && state.accumVolSyncBySymbol?.[sym]);
        const k = sym ? volJobKey(sym, cleanDir) : null;
        const draft = k ? state.accumVolDrafts[k] : null;
        const volJobCfg = draft
            || snapshot?.vol?.currentJobs?.[cleanDir]?.config
            || snapshot?.vol?.savedConfigsByDir?.[cleanDir]
            || null;
        const defaultSigSym = defaultSignalSymbolFor(sym) || 'BTCUSDT';
        if (volJobCfg) {
            volSignalSymbol.value = volJobCfg.signalSymbol || defaultSigSym;
            volInterval.value = volJobCfg.interval || '1m';
            volContextInterval.value = volJobCfg.contextInterval || 'OFF';
            if (draft) {
                volBaselineBars.value = volJobCfg.baselineBars ?? '20';
                volContextBars.value = volJobCfg.contextBars ?? volJobCfg.baselineBars ?? '20';
                volQty.value = volJobCfg.quantity;
                volStepPct.value = volJobCfg.stepPct ?? '0';
                volMult.value = volJobCfg.volumeMultiplier;
                volMoveVal.value = volJobCfg.moveThreshold;
                volMinGapVal.value = volJobCfg.minGapVal ?? '0';
                volFlashVal.value = volJobCfg.flashVal ?? '1';
                volMaxCount.value = volJobCfg.maxCount;
            } else {
                const baseBars = volJobCfg.baselineBars >= 1 ? volJobCfg.baselineBars : 20;
                const ctxBars = volJobCfg.contextBars >= 1 ? volJobCfg.contextBars : baseBars;
                volBaselineBars.value = String(baseBars);
                volContextBars.value = String(ctxBars);
                if (volJobCfg.quantity > 0) volQty.value = String(volJobCfg.quantity);
                volStepPct.value = String(volJobCfg.stepPct >= 0 ? volJobCfg.stepPct : 0);
                if (volJobCfg.volumeMultiplier > 0) volMult.value = String(volJobCfg.volumeMultiplier);
                if (volJobCfg.moveThreshold >= 0) volMoveVal.value = String(volJobCfg.moveThreshold);
                volMinGapVal.value = String(volJobCfg.minGapVal >= 0 ? volJobCfg.minGapVal : 0);
                volFlashVal.value = String(volJobCfg.flashVal >= 0 ? volJobCfg.flashVal : 1);
                if (volJobCfg.maxCount >= 1) volMaxCount.value = String(volJobCfg.maxCount);
            }
            volMoveMode.value = volJobCfg.moveMode || (cleanDir === 'SHORT' ? 'RISE' : 'DROP');
            volMoveUnit.value = volJobCfg.moveUnit || 'PCT';
            volMinGapUnit.value = volJobCfg.minGapUnit || 'PCT';
            volFlashUnit.value = volJobCfg.flashUnit || 'PCT';
            volCloseOnly.checked = volJobCfg.closeOnly === undefined ? true : Boolean(volJobCfg.closeOnly);
            volLossOnly.checked = Boolean(volJobCfg.lossOnly);
        } else {
            volSignalSymbol.value = defaultSigSym;
            volContextInterval.value = 'OFF';
            volBaselineBars.value = '20';
            volContextBars.value = '20';
            volMoveMode.value = cleanDir === 'SHORT' ? 'RISE' : 'DROP';
            volStepPct.value = '0';
            volMoveVal.value = '0.1';
            volMinGapVal.value = '0';
            volMinGapUnit.value = 'PCT';
            volFlashVal.value = '1';
            volFlashUnit.value = 'PCT';
            volCloseOnly.checked = true;
            volLossOnly.checked = false;
        }
    };

    volSyncCheck.addEventListener('change', () => {
        if (!state.symbol) return;
        state.accumVolSyncBySymbol[state.symbol] = Boolean(volSyncCheck.checked);
        savePrefs();
        saveVolDraft();
        sync();
        if (volSyncCheck.checked) {
            void applyVolConfigUpdate({ restoreOnError: false });
        }
    });
    volDir.addEventListener('change', () => {
        if (state.symbol) state.accumVolSelectedDir[state.symbol] = volDir.value;
        loadVolForDirection(state.symbol, volDir.value, state.accumSnapshot);
        sync();
        if (volContextInterval.value !== 'OFF') refreshAccumSnapshot({ silent: true });
    });
    volSignalSymbol.addEventListener('blur', () => {
        volSignalSymbol.value = volSignalSymbol.value.trim().toUpperCase();
    });
    for (const ctrl of [volInterval, volContextInterval, volMoveMode, volMoveUnit, volMinGapUnit, volFlashUnit, volCloseOnly, volLossOnly]) {
        ctrl.addEventListener('change', () => {
            saveVolDraft();
            sync();
            void applyVolConfigUpdate();
            if (ctrl === volContextInterval && volContextInterval.value !== 'OFF') {
                refreshAccumSnapshot({ silent: true });
            }
        });
    }
    for (const ctrl of [volSignalSymbol, volBaselineBars, volContextBars, volQty, volStepPct, volMult, volMoveVal, volMinGapVal, volFlashVal, volMaxCount]) {
        bindIdleAutoCommit(ctrl, {
            onInput: () => {
                saveVolDraft();
                sync();
            },
            onCommit: ({ fromTimer }) => {
                saveVolDraft();
                sync();
                void applyVolConfigUpdate({ restoreOnError: !fromTimer });
                if ((ctrl === volSignalSymbol || ctrl === volContextBars) && volContextInterval.value !== 'OFF') {
                    refreshAccumSnapshot({ silent: true });
                }
            },
        });
    }

    function loadSavedForSymbol(sym, snapshot) {
        const rememberedDir = sym ? state.accumVolSelectedDir[sym] : null;
        const initDir = (rememberedDir === 'LONG' || rememberedDir === 'SHORT')
            ? rememberedDir
            : (snapshot?.vol?.currentJobs?.LONG
                ? 'LONG'
                : (snapshot?.vol?.currentJobs?.SHORT ? 'SHORT' : (volDir.value === 'SHORT' ? 'SHORT' : 'LONG')));
        volDir.value = initDir;
        loadVolForDirection(sym, initDir, snapshot);
    }

    if (state.symbol) {
        const matchedSnap = state.accumSnapshot?.symbol === state.symbol ? state.accumSnapshot : null;
        loadSavedForSymbol(state.symbol, matchedSnap);
        if (matchedSnap) state.accumLoadedSymbol = state.symbol;
    }

    const formatPriceHint = (value) => {
        const num = Number(value);
        if (!(num > 0)) return '-';
        return trimFractionZeros(num.toFixed(4));
    };

    function sync() {
        const snap = state.accumSnapshot;
        if (snap?.guard) state.globalGuard = snap.guard;
        const selectedDir = volDir.value === 'SHORT' ? 'SHORT' : 'LONG';
        syncGlobalGuardStrip(guardStrip, snap?.guard || state.globalGuard, state, shadow, {
            symbol: state.symbol,
            direction: selectedDir,
        });
        const volStatus = snap?.vol;
        const currentJobs = volStatus?.currentJobs || {};
        const volJob = currentJobs[selectedDir]
            || (volStatus?.currentJob?.config?.direction === selectedDir ? volStatus.currentJob : null);
        const longJob = currentJobs.LONG || null;
        const shortJob = currentJobs.SHORT || null;

        for (const ctrl of [
            volDir, volSignalSymbol, volInterval, volContextInterval,
            volBaselineBars, volContextBars, volQty, volStepPct,
            volMult, volMoveMode, volMoveVal, volMoveUnit,
            volMinGapVal, volMinGapUnit, volFlashVal, volFlashUnit,
            volCloseOnly, volMaxCount, volLossOnly, volSyncCheck,
        ]) {
            ctrl.disabled = false;
        }
        volContextBars.disabled = volContextInterval.value === 'OFF';
        volSharedGroup.classList.toggle('synced', Boolean(volSyncCheck.checked));
        volDir.className = `auto-select wide ${selectedDir === 'SHORT' ? 'short' : 'long'}`;

        if (volJob) {
            const cfg = volJob.config;
            const barsCount = cfg.baselineBars || 20;
            const ctxBarsCount = cfg.contextBars || barsCount;
            const bothLabel = longJob && shortJob ? 'L+S ' : '';
            const atMaxCap = !volJob.activeOrder && volJob.executedCount >= cfg.maxCount;
            volBadge.textContent = volJob.activeOrder
                ? `${bothLabel}${selectedDir} 추격중 ${volJob.executedCount + 1}/${cfg.maxCount}`
                : (atMaxCap
                    ? `${bothLabel}${selectedDir} 상한 ${volJob.executedCount}/${cfg.maxCount} (청산대기)`
                    : `${bothLabel}${selectedDir} 감시중 ${volJob.executedCount}/${cfg.maxCount}`);
            volBadge.className = `auto-badge ${atMaxCap ? 'warn' : 'on'}`;
            volBtn.textContent = `${selectedDir} 감시 정지`;
            volBtn.disabled = state.busy;

            const candle = volJob.liveCandle;
            const base = volJob.baseline;
            const evalInfo = volJob.lastEval;
            if (candle && base?.avgVolume > 0) {
                volGauge.hidden = false;
                const ratio = evalInfo?.metrics?.volumeRatio ?? (candle.volume / base.avgVolume);
                const fillPct = Math.min(100, Math.round((ratio / Math.max(0.1, cfg.volumeMultiplier)) * 100));
                const movePct = evalInfo?.metrics?.pct ?? 0;
                const moveDiff = evalInfo?.metrics?.diff ?? 0;
                volGaugeFill.style.width = `${fillPct}%`;
                volGaugeFill.className = `accum-gauge-fill ${ratio >= cfg.volumeMultiplier ? 'hot' : ''}`;
                const sigLabel = cfg.signalSymbol || cfg.symbol;
                setRichText(
                    volGaugeText,
                    `[${sigLabel} ${cfg.interval}] 거래량 ${candle.volume.toFixed(1)} / ${barsCount}봉 평균 ${base.avgVolume.toFixed(1)} = ${ratio.toFixed(2)}x (목표 ${cfg.volumeMultiplier}x) · 변동 ${movePct >= 0 ? '+' : ''}${movePct.toFixed(2)}% (${moveDiff >= 0 ? '+' : ''}${moveDiff.toFixed(1)}$)`,
                );
                const condLabel = volJob.activeOrder
                    ? `Chase 주문 중(${cfg.symbol} ${selectedDir}): ${volJob.activeOrder.side} ${volJob.activeOrder.origQty} @ ${volJob.activeOrder.price}`
                    : (evalInfo?.reason || '조건 감시 중');
                setRichText(volGaugeCond, `상태: ${condLabel}`);
            } else {
                volGauge.hidden = true;
            }

            const contextParts = [];
            if (cfg.contextInterval && cfg.contextInterval !== 'OFF') {
                if (volJob.context?.level > 0) {
                    const bound = selectedDir === 'LONG' ? '저점 ≤' : '고점 ≥';
                    const pass = candle ? (selectedDir === 'LONG' ? candle.close <= volJob.context.level : candle.close >= volJob.context.level) : false;
                    contextParts.push(`기준선(${cfg.contextInterval} ${volJob.context.sampleCount}봉 ${bound} ${formatPriceHint(volJob.context.level)}) · 현재 ${candle ? candle.close : '-'} (${pass ? '진입권' : '대기'})`);
                } else {
                    contextParts.push(`기준선(${cfg.contextInterval} ${ctxBarsCount}봉 고저 로딩 중)`);
                }
            }
            if (volJob.lastFillPrice > 0 && cfg.minGapVal > 0 && evalInfo?.gapTarget > 0) {
                contextParts.push(`직전 ${formatPriceHint(volJob.lastFillPrice)} → 다음 갭 ${selectedDir === 'LONG' ? '≤' : '≥'} ${formatPriceHint(evalInfo.gapTarget)}`);
            }
            if (evalInfo?.flashRefPrice > 0) {
                contextParts.push(`피뢰침 1차 ${formatPriceHint(evalInfo.flashRefPrice)} (${selectedDir === 'LONG' ? '더 낮으면' : '더 높으면'} 마감 2차)`);
            }
            volContextLine.hidden = contextParts.length === 0;
            if (contextParts.length) setRichText(volContextLine, contextParts.join(' · '));

            const routeText = cfg.signalSymbol && cfg.signalSymbol !== cfg.symbol ? `${cfg.signalSymbol}→${cfg.symbol}` : cfg.symbol;
            const perAligned = Number(volJob.alignedQty || 0);
            const fallbackTotal = Number((perAligned * cfg.maxCount).toFixed(8));
            const fallbackRemain = Number((Math.max(0, cfg.maxCount - volJob.executedCount) * perAligned).toFixed(8));
            const stepPlan = volJob.stepPlan || { nextQty: perAligned, remainQty: fallbackRemain, totalQty: fallbackTotal };
            const stepPctTag = (cfg.stepPct || 0) > 0 ? ` (+${cfg.stepPct}%/회)` : '';
            const refPrice = Number(snap?.symbolPrice || candle?.close || 0);
            const finalUsdTag = formatFinalUsdTag(stepPlan.totalQty, refPrice, snap?.guard || state.globalGuard);
            setRichText(
                volPlanLine,
                `체결 ${volJob.executedCount}/${cfg.maxCount}회 · 다음 ${volJob.nextQty || volJob.alignedQty}${stepPctTag} · 누적 ${volJob.executedQty}/${stepPlan.totalQty} (잔여 ${stepPlan.remainQty})${finalUsdTag ? ` · 완주 ${finalUsdTag}` : ''}`,
            );
            const guardTags = [
                `평균 ${barsCount}봉`,
                cfg.contextInterval && cfg.contextInterval !== 'OFF' ? `${cfg.contextInterval} ${ctxBarsCount}봉 ${selectedDir === 'LONG' ? '신저점' : '신고점'}` : null,
                cfg.minGapVal > 0 ? `갭 ${cfg.minGapVal}${cfg.minGapUnit === 'USD' ? '$' : '%'}` : null,
                cfg.flashVal > 0 ? `피뢰침 ${cfg.flashVal}${cfg.flashUnit === 'USD' ? '$' : '%'}` : null,
                cfg.closeOnly ? '봉마감 진입' : '즉시진입',
                cfg.lossOnly ? '무포지션/손실 시만' : '손실 무관',
                '청산 시 초기화',
            ].filter(Boolean).join(' · ');
            setRichText(
                volInfo,
                `${routeText} ${selectedDir} ${cfg.interval}봉${volJob.lastFillPrice > 0 ? ` · 직전체결 ${formatPriceHint(volJob.lastFillPrice)}` : ''} · ${guardTags}`,
            );
        } else {
            const otherRunningDir = selectedDir === 'LONG' && shortJob ? 'SHORT' : (selectedDir === 'SHORT' && longJob ? 'LONG' : null);
            volBadge.textContent = otherRunningDir ? `${otherRunningDir} 실행중` : '대기';
            volBadge.className = otherRunningDir ? 'auto-badge on' : 'auto-badge';
            volBtn.textContent = `${selectedDir} 감시 시작`;
            volBtn.disabled = state.busy;
            volGauge.hidden = true;

            const barsCount = clampBarCount(volBaselineBars.value, 20);
            const ctxBarsCount = clampBarCount(volContextBars.value, 20);
            const ctxInt = volContextInterval.value || 'OFF';
            const sigPreview = volSignalSymbol.value.trim().toUpperCase() || state.symbol || 'BTCUSDT';
            const ctxPreview = snap?.volContextPreview;
            if (ctxInt !== 'OFF') {
                volContextLine.hidden = false;
                if (ctxPreview && ctxPreview.symbol === sigPreview && ctxPreview.interval === ctxInt
                    && (!ctxPreview.requestedBars || ctxPreview.requestedBars === ctxBarsCount)) {
                    const targetLevel = selectedDir === 'LONG' ? ctxPreview.low : ctxPreview.high;
                    const bound = selectedDir === 'LONG' ? '저점 ≤' : '고점 ≥';
                    const pass = ctxPreview.close > 0 && targetLevel > 0
                        ? (selectedDir === 'LONG' ? ctxPreview.close <= targetLevel : ctxPreview.close >= targetLevel)
                        : false;
                    setRichText(
                        volContextLine,
                        `예상 기준선(${ctxInt} ${ctxPreview.sampleCount}봉 ${bound} ${formatPriceHint(targetLevel)}) · 현재 ${ctxPreview.close ?? '-'} (${pass ? '진입권' : '대기'})`,
                    );
                } else {
                    setRichText(volContextLine, `예상 기준선(${ctxInt} ${ctxBarsCount}봉) 조회 중...`);
                }
            } else {
                volContextLine.hidden = true;
            }

            const moveText = volMoveMode.value === 'DROP' ? '음봉' : (volMoveMode.value === 'RISE' ? '양봉' : '무관');
            const unitText = volMoveUnit.value === 'USD' ? '$' : '%';
            const thresholdText = volMoveVal.value === '' ? '0.1' : volMoveVal.value;
            const perQty = Math.max(0, Number(volQty.value) || 0);
            const stepPctNum = Math.min(500, Math.max(0, Number(volStepPct.value) || 0));
            const maxCnt = Math.min(1000, Math.max(1, Math.round(Number(volMaxCount.value) || 1)));
            const { totalQty } = computeVolStepTotals({ baseQty: perQty, maxCount: maxCnt, stepPct: stepPctNum });
            const idlePrice = Number(snap?.symbolPrice || (ctxPreview?.symbol === sigPreview ? ctxPreview.close : 0) || 0);
            const finalUsdTag = formatFinalUsdTag(totalQty, idlePrice, snap?.guard || state.globalGuard);
            const minGapNum = Math.max(0, Number(volMinGapVal.value) || 0);
            const minGapUnitTxt = volMinGapUnit.value === 'USD' ? '$' : '%';
            const flashNum = volFlashVal.value === '' ? 1 : Math.max(0, Number(volFlashVal.value) || 0);
            const flashUnitTxt = volFlashUnit.value === 'USD' ? '$' : '%';
            const extras = [
                ctxInt !== 'OFF' ? `${ctxInt} ${ctxBarsCount}봉 ${selectedDir === 'LONG' ? '저점이탈' : '고점돌파'}` : null,
                minGapNum > 0 ? `갭 ${minGapNum}${minGapUnitTxt}` : null,
                flashNum > 0 ? `피뢰침 ${flashNum}${flashUnitTxt}` : null,
                volCloseOnly.checked ? '봉마감 진입' : '즉시진입',
                volLossOnly.checked ? '무포지션/손실 시만' : '무관',
            ].filter(Boolean).join(' · ');
            const stepTag = stepPctNum > 0 ? ` (+${stepPctNum}%/회)` : '';
            setRichText(
                volPlanLine,
                perQty > 0
                    ? `회당 ${perQty}${stepTag} × ${maxCnt}회 · 완주 총 ${totalQty}${finalUsdTag ? ` (${finalUsdTag})` : ''}`
                    : '1회 수량을 입력해 주세요',
            );
            setRichText(
                volInfo,
                `[${sigPreview}] 직전 ${barsCount}봉 평균 × ${volMult.value || 2.5}배 & ${moveText} ${thresholdText}${unitText} 이상 → ${state.symbol} ${selectedDir}${extras ? ` · ${extras}` : ''}`,
            );
        }

        const otherVol = (volStatus?.activeJobs || []).filter((j) => j.symbol !== state.symbol || j.direction !== selectedDir);
        volOtherJobs.hidden = otherVol.length === 0;
        if (otherVol.length) {
            const otherText = `함께 감시 중: ${otherVol.map((j) => `${j.symbol} ${j.direction}(${j.executedCount}/${j.config.maxCount})`).join(', ')}`;
            if (volOtherJobs.textContent !== otherText) volOtherJobs.textContent = otherText;
        }
        const scopedStatus = volJob?.lastStatusMessage
            || volStatus?.symbolLastStatus?.message
            || volStatus?.lastStatus?.message
            || '';
        volStatusLine.hidden = !scopedStatus;
        if (scopedStatus) {
            setRichText(volStatusLine, `최근: ${scopedStatus}`);
        }
    }

    return {
        root: rootBox,
        volContextInterval,
        volSignalSymbol,
        volContextBars,
        loadSavedForSymbol,
        sync,
    };
}
