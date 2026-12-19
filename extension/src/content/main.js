// 바이낸스 선물 페이지 Shadow DOM 패널 엔트리 및 상태·폴링·탭 조율기.

import { send } from './messaging.js';
import { clampBarCount, symbolFromUrl } from './format.js';
import { applyPosition, el, enableDrag, fill, note, setRichText } from './dom.js';
import { createExpectedPnlController } from './expected-pnl.js';
import {
    extraStandbyKeys,
    migrateGlobalAutoRules,
    normalizeLastAutoValues,
    setAutoSchema,
    standbyEntryKeys,
} from './auto-rules.js';
import { buildAutoView } from './views/auto-view.js';
import { buildAccumView } from './views/accum-view.js';

const HOST_ID = 'chs-scale-order-host';
const PREFS_KEY = 'panelPrefs';

if (!document.getElementById(HOST_ID)) {
    const state = {
    symbol: null,
    tab: 'auto',
    busy: false,
    collapsed: false,
    message: '',
    position: null,
    needKey: false,
    autoSnapshot: null,
    autoLoading: false,
    autoPositionMode: null,
    autoSelectedKey: 'BTCUSDC:ANY',
    autoRules: {},
    lastAutoValues: {},
    accumSnapshot: null,
    accumLoading: false,
    accumLoadedSymbol: null,
    accumVolDrafts: {},
    accumVolSelectedDir: {},
    accumVolSyncBySymbol: {},
    breakoutDrafts: {},
    breakoutSelectedDir: {},
    breakoutLastErrorBySymbol: {},
    breakoutLoadedSymbol: null,
    globalGuard: { maxPositionUsd: 0, exposureUsd: 0, exposureByKey: {} },
    transientErrorMessage: null,
};

const host = document.createElement('div');
host.id = HOST_ID;
const shadow = host.attachShadow({ mode: 'open' });
const style = document.createElement('link');
style.rel = 'stylesheet';
style.href = chrome.runtime.getURL('src/content/panel.css');
const root = document.createElement('div');
root.className = 'panel';
const boxes = {
    header: document.createElement('div'),
    banner: document.createElement('div'),
    tabs: document.createElement('div'),
    message: document.createElement('div'),
    body: document.createElement('div'),
    table: document.createElement('div'),
};
boxes.body.className = 'panel-body';
boxes.body.append(boxes.table);
root.append(boxes.header, boxes.banner, boxes.tabs, boxes.message, boxes.body);
shadow.append(style, root);
document.documentElement.append(host);

const expectedPnl = createExpectedPnlController();

let autoPollTimer = null;
let accumPollTimer = null;
let panelPort = null;
let panelPortReconnectTimer = null;
let autoSnapshotSeq = 0;
let accumSnapshotSeq = 0;
let autoView = null;
let accumView = null;

function savePrefs() {
    chrome.storage.local.set({
        [PREFS_KEY]: {
            tab: state.tab,
            collapsed: state.collapsed,
            position: state.position,
            autoRules: state.autoRules,
            lastAutoValues: state.lastAutoValues,
            autoSelectedKey: state.autoSelectedKey,
            accumVolSyncBySymbol: state.accumVolSyncBySymbol,
        },
    });
}

async function loadPrefs() {
    const stored = await chrome.storage.local.get(PREFS_KEY);
    const prefs = stored[PREFS_KEY];
    if (!prefs) return;
    if (['auto', 'accum'].includes(prefs.tab)) state.tab = prefs.tab;
    if (typeof prefs.collapsed === 'boolean') state.collapsed = prefs.collapsed;
    if (prefs.position) state.position = prefs.position;
    if (prefs.autoRules && typeof prefs.autoRules === 'object') state.autoRules = prefs.autoRules;
    if (prefs.lastAutoValues && typeof prefs.lastAutoValues === 'object') {
        state.lastAutoValues = normalizeLastAutoValues(prefs.lastAutoValues);
    }
    migrateGlobalAutoRules(state, savePrefs);
    if (typeof prefs.autoSelectedKey === 'string') state.autoSelectedKey = prefs.autoSelectedKey;
    if (prefs.accumVolSyncBySymbol && typeof prefs.accumVolSyncBySymbol === 'object') {
        state.accumVolSyncBySymbol = { ...prefs.accumVolSyncBySymbol };
    }
}

function activeAutoView() {
    return state.tab === 'auto' && !state.collapsed && Boolean(state.symbol);
}

function activeAccumView() {
    return state.tab === 'accum' && !state.collapsed && Boolean(state.symbol);
}

function banner() {
    const box = el('div', 'banner');
    box.append(el('span', null, 'API 키가 없습니다 — 주문을 보낼 수 없습니다'));
    const open = el('button', 'open-options', '옵션 열기');
    open.addEventListener('click', () => send({ kind: 'OPEN_OPTIONS' }));
    box.append(open);
    return box;
}

function messageArea() {
    const box = el('div', 'message-area');
    if (state.message) box.append(setRichText(el('div', 'message'), state.message));
    return box;
}

function updateMessageBanner() {
    if (state.needKey) fill(boxes.banner, banner());
    else fill(boxes.banner);
    if (!state.symbol) return;
    fill(boxes.message, messageArea());
    boxes.message.hidden = boxes.message.childElementCount === 0;
    applyPosition(root, state);
}

function header() {
    const bar = el('div', 'header');
    bar.append(el('span', 'symbol', state.symbol ?? '-'));
    bar.append(el('span', 'meta', ''));

    const toggle = el('button', 'toggle', state.collapsed ? '펼치기' : '접기');
    toggle.addEventListener('click', () => {
        state.collapsed = !state.collapsed;
        savePrefs();
        render();
        if (!state.collapsed && state.symbol) {
            if (state.tab === 'auto' && !state.autoSnapshot) refreshAutoSnapshot();
            else if (state.tab === 'accum' && !state.accumSnapshot) refreshAccumSnapshot();
        }
    });

    if (!state.collapsed && state.symbol) {
        const refreshSpec = state.tab === 'accum'
            ? { loading: state.accumLoading, onClick: () => refreshAccumSnapshot() }
            : { loading: state.autoLoading, onClick: () => refreshAutoSnapshot() };
        const refresh = el('button', 'resume', refreshSpec.loading ? '읽는 중' : '새로고침');
        refresh.disabled = refreshSpec.loading;
        refresh.addEventListener('click', refreshSpec.onClick);
        bar.append(refresh);
    }

    bar.append(toggle);
    return bar;
}

function tabBar() {
    const bar = el('div', 'tabs');
    for (const [tab, label] of [
        ['auto', '자동관리'],
        ['accum', '거래량주문'],
    ]) {
        const button = el('button', `tab ${state.tab === tab ? 'on' : ''}`, label);
        button.addEventListener('click', () => {
            if (state.tab === tab) return;
            state.tab = tab;
            state.message = '';
            savePrefs();
            render();
            if (tab === 'auto') {
                if (!state.autoSnapshot || state.autoSnapshot.targetSymbol !== state.symbol) {
                    refreshAutoSnapshot({ silent: Boolean(state.autoSnapshot), keepMessage: true });
                }
            } else if (tab === 'accum') {
                refreshAccumSnapshot({ silent: Boolean(state.accumSnapshot) });
            }
        });
        bar.append(button);
    }
    return bar;
}

function syncAutoTpConfig() {
    return send({ kind: 'AUTO_TP_CONFIG_SET', rules: state.autoRules });
}

async function syncAutoSlConfig() {
    const res = await send({ kind: 'AUTO_SL_CONFIG_SET', rules: state.autoRules });
    if (res?.kind === 'FAILED' && res.message) {
        state.message = res.message;
    }
    return res;
}

async function refreshAutoSnapshot({ silent = false, keepMessage = false } = {}) {
    if (!activeAutoView()) return;
    const seq = ++autoSnapshotSeq;
    if (!silent) {
        state.autoLoading = true;
        renderData();
    }
    const symbols = [...new Set([
        state.symbol,
        String(state.autoSelectedKey || '').split(':')[0],
    ].filter((s) => typeof s === 'string' && /^[A-Z0-9]{4,20}$/.test(s)))];
    const response = await send({ kind: 'AUTO_SNAPSHOT', symbols, targetSymbol: state.symbol });
    if (!activeAutoView() || seq !== autoSnapshotSeq) return;
    state.autoLoading = false;
    if (response.kind === 'NEED_KEY') {
        state.needKey = true;
    } else if (response.kind === 'AUTO_SNAPSHOT') {
        state.needKey = false;
        state.autoPositionMode = response.positionMode;
        state.autoSnapshot = response;
        if (!keepMessage && state.transientErrorMessage && state.message === state.transientErrorMessage) {
            state.message = '';
            state.transientErrorMessage = null;
        }
        const livePositions = response.positions || [];
        if (livePositions.length && !livePositions.some((p) => p.key === state.autoSelectedKey)) {
            const selectedSym = String(state.autoSelectedKey || '').split(':')[0];
            const candidateMap = new Map(livePositions.map((p) => [p.key, p]));
            const validStandby = extraStandbyKeys(state, candidateMap);
            const liveForSelected = livePositions.find((p) => p.symbol === selectedSym);
            if (!liveForSelected && validStandby.includes(state.autoSelectedKey)) {
                // 현재 탭 심볼 대기 선택을 유지한다.
            } else {
                const preferred = liveForSelected
                    || livePositions.find((p) => p.symbol === state.symbol)
                    || livePositions.find((p) => p.symbol === 'BTCUSDC')
                    || livePositions[0];
                state.autoSelectedKey = preferred.key;
                savePrefs();
                autoView?.loadInputsForSelected?.();
            }
        } else if (!livePositions.length) {
            const standby = standbyEntryKeys(state);
            if (!standby.includes(state.autoSelectedKey)) {
                state.autoSelectedKey = standby[0];
                savePrefs();
                autoView?.loadInputsForSelected?.();
            }
        }
    } else if (!keepMessage && response?.message && (!silent || !state.autoSnapshot)) {
        state.transientErrorMessage = response.message;
        state.message = response.message;
    }
    renderData();
}

async function refreshAccumSnapshot({ silent = false } = {}) {
    if (!activeAccumView()) return;
    const seq = ++accumSnapshotSeq;
    if (!silent) {
        state.accumLoading = true;
        renderData();
    }
    const payload = { kind: 'ACCUM_SNAPSHOT', symbol: state.symbol };
    if (accumView?.volContextInterval && accumView.volContextInterval.value !== 'OFF') {
        payload.signalSymbol = accumView.volSignalSymbol.value.trim().toUpperCase();
        payload.contextInterval = accumView.volContextInterval.value;
        payload.contextBars = clampBarCount(accumView.volContextBars.value, 20);
    }
    const response = await send(payload);
    if (!activeAccumView() || seq !== accumSnapshotSeq) return;
    state.accumLoading = false;
    if (response?.kind === 'ACCUM_SNAPSHOT') {
        state.accumSnapshot = response;
        const editingInsideAccum = Boolean(shadow.activeElement?.closest?.('.accum-wrap'));
        if (state.accumLoadedSymbol !== state.symbol && !editingInsideAccum) {
            accumView?.loadSavedForSymbol?.(state.symbol, response);
            state.accumLoadedSymbol = state.symbol;
        }
    } else if (response?.kind === 'NEED_KEY') {
        state.needKey = true;
    }
    renderData();
}

function updateWatchPolling() {
    expectedPnl.ensureStarted();

    if (activeAutoView()) {
        if (!autoPollTimer) {
            autoPollTimer = setInterval(() => {
                if (!activeAutoView() || state.autoLoading || state.busy) return;
                const focused = shadow.activeElement;
                if (focused && (focused.tagName === 'INPUT' || focused.tagName === 'SELECT')) return;
                refreshAutoSnapshot({ silent: true, keepMessage: true });
            }, 3000);
        }
    } else if (autoPollTimer) {
        clearInterval(autoPollTimer);
        autoPollTimer = null;
    }

    if (activeAccumView()) {
        if (!accumPollTimer) {
            accumPollTimer = setInterval(() => {
                if (!activeAccumView() || state.accumLoading || state.busy) return;
                refreshAccumSnapshot({ silent: true });
            }, 2000);
        }
    } else if (accumPollTimer) {
        clearInterval(accumPollTimer);
        accumPollTimer = null;
    }

    if (activeAutoView() || activeAccumView()) {
        if (!panelPort) {
            try {
                panelPort = chrome.runtime.connect({ name: 'chs-panel' });
                panelPort.onMessage.addListener((msg) => {
                    if (msg?.kind === 'AUTO_DIRTY') {
                        expectedPnl.invalidate();
                        if (activeAutoView()) refreshAutoSnapshot({ silent: true, keepMessage: true });
                    } else if (msg?.kind === 'ACCUM_DIRTY' && activeAccumView()) {
                        refreshAccumSnapshot({ silent: true });
                    }
                });
                panelPort.onDisconnect.addListener(() => {
                    panelPort = null;
                    if ((activeAutoView() || activeAccumView()) && !panelPortReconnectTimer) {
                        panelPortReconnectTimer = setTimeout(() => {
                            panelPortReconnectTimer = null;
                            updateWatchPolling();
                        }, 1000);
                    }
                });
            } catch {
                panelPort = null;
                if (!panelPortReconnectTimer) {
                    panelPortReconnectTimer = setTimeout(() => {
                        panelPortReconnectTimer = null;
                        updateWatchPolling();
                    }, 1500);
                }
            }
        }
    } else {
        if (panelPortReconnectTimer) {
            clearTimeout(panelPortReconnectTimer);
            panelPortReconnectTimer = null;
        }
        if (panelPort) {
            try { panelPort.disconnect(); } catch {}
            panelPort = null;
        }
    }
}

function renderData() {
    const bar = header();
    fill(boxes.header, bar);
    if (state.collapsed) {
        enableDrag(bar, root, state, savePrefs);
        applyPosition(root, state);
        return;
    }
    updateMessageBanner();
    if (!state.symbol) return;
    if (state.tab === 'accum') {
        if (!accumView || !boxes.table.contains(accumView.root)) {
            accumView = buildAccumView({
                state,
                shadow,
                savePrefs,
                renderData,
                updateMessageBanner,
                reclampPosition: () => applyPosition(root, state),
                refreshAccumSnapshot,
            });
            fill(boxes.table, accumView.root);
        }
        accumView.sync();
    } else {
        if (!autoView || !boxes.table.contains(autoView.root)) {
            autoView = buildAutoView({
                state,
                shadow,
                savePrefs,
                renderData,
                updateMessageBanner,
                reclampPosition: () => applyPosition(root, state),
                refreshAutoSnapshot,
                syncAutoTpConfig,
                syncAutoSlConfig,
            });
            fill(boxes.table, autoView.root);
        }
        autoView.sync();
    }
    applyPosition(root, state);
    updateWatchPolling();
}

function render() {
    root.classList.toggle('collapsed', state.collapsed);
    const bar = header();
    fill(boxes.header, bar);
    if (state.collapsed) enableDrag(bar, root, state, savePrefs);

    const open = !state.collapsed && Boolean(state.symbol);
    boxes.banner.hidden = state.collapsed;
    boxes.tabs.hidden = !open;
    boxes.message.hidden = !open;
    boxes.body.hidden = state.collapsed;
    boxes.table.hidden = false;

    if (open) {
        fill(boxes.tabs, tabBar());
        autoView = null;
        accumView = null;
        state.accumLoadedSymbol = null;
        state.breakoutLoadedSymbol = null;
        renderData();
    } else if (!state.collapsed) {
        boxes.tabs.hidden = true;
        boxes.message.hidden = true;
        boxes.body.hidden = false;
        boxes.table.hidden = false;
        fill(boxes.tabs);
        fill(boxes.table, note('선물 거래 화면에서 열어 주세요'));
    }
    applyPosition(root, state);
    updateWatchPolling();
}

async function onSymbolChanged() {
    const symbol = symbolFromUrl();
    if (symbol === state.symbol) return;
    state.symbol = symbol;
    state.message = '';
    state.accumLoadedSymbol = null;
    state.breakoutLoadedSymbol = null;
    if (symbol) {
        const livePos = (state.autoSnapshot?.positions || []).find((p) => p.symbol === symbol);
        const nextAutoKey = livePos ? livePos.key : `${symbol}:ANY`;
        if (nextAutoKey !== state.autoSelectedKey) {
            state.autoSelectedKey = nextAutoKey;
            savePrefs();
            autoView?.loadInputsForSelected?.();
        }
    }
    render();
    if (symbol && !state.collapsed) {
        if (state.tab === 'auto') {
            refreshAutoSnapshot({ silent: Boolean(state.autoSnapshot), keepMessage: true });
        } else if (state.tab === 'accum') {
            state.accumLoadedSymbol = null;
            refreshAccumSnapshot();
        }
    }
}

function watchUrl() {
    let last = location.href;
    const check = () => {
        if (location.href !== last) {
            last = location.href;
            onSymbolChanged();
        }
    };
    for (const name of ['pushState', 'replaceState']) {
        const original = history[name];
        history[name] = function patched(...args) {
            const result = original.apply(this, args);
            setTimeout(check, 0);
            return result;
        };
    }
    addEventListener('popstate', check);
    addEventListener('hashchange', check);
    setInterval(check, 1000);
}

(async () => {
    await loadPrefs();
    syncAutoTpConfig();
    syncAutoSlConfig();
    const limits = await send({ kind: 'LIMITS' });
    if (limits?.kind === 'LIMITS' && limits.autoSchema) {
        setAutoSchema(limits.autoSchema);
        migrateGlobalAutoRules(state, savePrefs);
    }
    const key = await send({ kind: 'KEY_STATUS' });
    state.needKey = key.kind !== 'READY';
    render();
    watchUrl();
    expectedPnl.ensureStarted();
    if (chrome.storage?.onChanged) {
        chrome.storage.onChanged.addListener((changes, areaName) => {
            if (areaName !== 'local' || !changes[PREFS_KEY]?.newValue) return;
            const nextPrefs = changes[PREFS_KEY].newValue;
            let changed = false;
            if (nextPrefs.autoRules && typeof nextPrefs.autoRules === 'object') {
                if (JSON.stringify(nextPrefs.autoRules) !== JSON.stringify(state.autoRules)) {
                    state.autoRules = nextPrefs.autoRules;
                    changed = true;
                }
            }
            if (nextPrefs.lastAutoValues && typeof nextPrefs.lastAutoValues === 'object') {
                const normalized = normalizeLastAutoValues(nextPrefs.lastAutoValues);
                if (JSON.stringify(normalized) !== JSON.stringify(state.lastAutoValues)) {
                    state.lastAutoValues = normalized;
                    changed = true;
                }
            }
            if (changed && autoView) {
                const editingInsideAuto = Boolean(shadow.activeElement?.closest?.('.auto-wrap'));
                if (!editingInsideAuto) autoView.loadInputsForSelected?.();
                autoView.sync();
            }
        });
    }
    await onSymbolChanged();
})();
}
