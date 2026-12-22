// 바이낸스 선물 페이지 Shadow DOM 패널 엔트리 및 상태·폴링·탭 조율기.

import { send } from './messaging.js';
import { clampBarCount, symbolFromUrl } from './format.js';
import { applyPosition, el, enableDrag, fill, note, setRichText } from './dom.js';
import { createExpectedPnlController } from './expected-pnl.js';
import {
    autoKeyCandidates,
    migrateGlobalAutoRules,
    normalizeLastAutoValues,
    resolvePreferredAutoKey,
    setAutoSchema,
} from './auto-rules.js';
import { buildAutoView } from './views/auto-view.js';
import { buildAccumView } from './views/accum-view.js';
import { buildGtxMiniPanel } from './views/gtx-view.js';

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
    gtxSnapshot: null,
    gtxLoading: false,
    gtxLoadedSymbol: null,
    gtxDrafts: {},
    gtxMiniOpen: false,
    gtxMiniPos: null,
    gtxLastMessage: '',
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
let gtxMiniView = null;

function syncGtxMini() {
    if (!gtxMiniView) return;
    gtxMiniView.sync();
}

function setGtxMiniOpen(nextOpen) {
    state.gtxMiniOpen = Boolean(nextOpen);
    savePrefs();
    syncHeader();
    syncGtxMini();
    updateWatchPolling();
    if (activeGtxView()) {
        refreshGtxSnapshot({ silent: Boolean(state.gtxSnapshot), keepMessage: true });
    }
}

gtxMiniView = buildGtxMiniPanel({
    state,
    savePrefs,
    refreshGtxSnapshot,
    onToggleOpen: setGtxMiniOpen,
});
shadow.append(style, root, gtxMiniView.root);
document.documentElement.append(host);

const expectedPnl = createExpectedPnlController();

let autoPollTimer = null;
let accumPollTimer = null;
let gtxPollTimer = null;
let panelPort = null;
let panelPortReconnectTimer = null;
let dirtyRefreshTimer = null;
let dirtyRefreshPendingKind = null;
let autoSnapshotSeq = 0;
let accumSnapshotSeq = 0;
let gtxSnapshotSeq = 0;
let autoView = null;
let accumView = null;

function savePrefs() {
    chrome.storage.local.set({
        [PREFS_KEY]: {
            tab: state.tab,
            collapsed: state.collapsed,
            position: state.position,
            gtxMiniOpen: state.gtxMiniOpen,
            gtxMiniPos: state.gtxMiniPos,
            gtxDrafts: state.gtxDrafts,
            autoRules: state.autoRules,
            lastAutoValues: state.lastAutoValues,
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
    if (typeof prefs.gtxMiniOpen === 'boolean') state.gtxMiniOpen = prefs.gtxMiniOpen;
    if (prefs.gtxMiniPos && typeof prefs.gtxMiniPos === 'object') state.gtxMiniPos = prefs.gtxMiniPos;
    if (prefs.gtxDrafts && typeof prefs.gtxDrafts === 'object') state.gtxDrafts = { ...prefs.gtxDrafts };
    if (prefs.autoRules && typeof prefs.autoRules === 'object') state.autoRules = prefs.autoRules;
    if (prefs.lastAutoValues && typeof prefs.lastAutoValues === 'object') {
        state.lastAutoValues = normalizeLastAutoValues(prefs.lastAutoValues);
    }
    migrateGlobalAutoRules(state, savePrefs);
    if (prefs.accumVolSyncBySymbol && typeof prefs.accumVolSyncBySymbol === 'object') {
        state.accumVolSyncBySymbol = { ...prefs.accumVolSyncBySymbol };
    }
}

function syncSelectedAutoKey({ reloadInputs = true } = {}) {
    const nextKey = resolvePreferredAutoKey(state);
    if (!nextKey || nextKey === state.autoSelectedKey) return false;
    state.autoSelectedKey = nextKey;
    if (reloadInputs) autoView?.loadInputsForSelected?.();
    return true;
}

function activeAutoView() {
    return state.tab === 'auto' && !state.collapsed && Boolean(state.symbol);
}

function activeAccumView() {
    return state.tab === 'accum' && !state.collapsed && Boolean(state.symbol);
}

function activeGtxView() {
    return Boolean(state.gtxMiniOpen && state.symbol);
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

let lastBannerSig = null;

function updateMessageBanner() {
    const msgText = state.symbol ? String(state.message || '') : '';
    const sig = `${state.needKey ? '1' : '0'}|${Boolean(state.symbol) ? '1' : '0'}|${msgText}`;
    if (sig === lastBannerSig) return;
    lastBannerSig = sig;
    if (state.needKey) fill(boxes.banner, banner());
    else fill(boxes.banner);
    if (!state.symbol) return;
    fill(boxes.message, messageArea());
    boxes.message.hidden = boxes.message.childElementCount === 0;
    applyPosition(root, state);
}

let headerUi = null;

function syncHeader() {
    const showRefresh = !state.collapsed && Boolean(state.symbol);
    const showGtxToggle = Boolean(state.symbol);
    const headerSig = `${state.collapsed ? '1' : '0'}|${showRefresh ? '1' : '0'}|${showGtxToggle ? '1' : '0'}`;
    if (!headerUi || headerUi.sig !== headerSig) {
        const bar = el('div', 'header');
        const symbolSpan = el('span', 'symbol', state.symbol ?? '-');
        const metaSpan = el('span', 'meta', '');
        let gtxBtn = null;
        if (showGtxToggle) {
            gtxBtn = el('button', 'gtx-launch-btn', 'GTX');
            gtxBtn.title = '독립 GTX 미니 주문창 열기/닫기';
            gtxBtn.addEventListener('click', () => setGtxMiniOpen(!state.gtxMiniOpen));
        }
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
        if (gtxBtn) bar.append(symbolSpan, metaSpan, gtxBtn, toggle);
        else bar.append(symbolSpan, metaSpan, toggle);
        let refresh = null;
        if (showRefresh) {
            refresh = el('button', 'resume', '새로고침');
            refresh.addEventListener('click', () => {
                if (state.tab === 'accum') refreshAccumSnapshot();
                else refreshAutoSnapshot();
                if (activeGtxView()) refreshGtxSnapshot({ silent: true, keepMessage: true });
            });
            bar.append(refresh);
        }
        if (state.collapsed) enableDrag(bar, root, state, savePrefs);
        headerUi = { sig: headerSig, bar, symbolSpan, refresh, gtxBtn };
        fill(boxes.header, bar);
    }
    headerUi.symbolSpan.textContent = state.symbol ?? '-';
    if (headerUi.gtxBtn) {
        headerUi.gtxBtn.classList.toggle('on', Boolean(state.gtxMiniOpen));
    }
    if (headerUi.refresh) {
        const loading = state.tab === 'accum' ? state.accumLoading : state.autoLoading;
        headerUi.refresh.textContent = loading ? '읽는 중' : '새로고침';
        headerUi.refresh.disabled = Boolean(loading);
    }
    return headerUi.bar;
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
    const symbols = (typeof state.symbol === 'string' && /^[A-Z0-9]{4,20}$/.test(state.symbol))
        ? [state.symbol]
        : [];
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
        syncSelectedAutoKey({ reloadInputs: true });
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

async function refreshGtxSnapshot({ silent = false, keepMessage = false } = {}) {
    if (!activeGtxView()) return;
    const seq = ++gtxSnapshotSeq;
    if (!silent) {
        state.gtxLoading = true;
        syncGtxMini();
    }
    const response = await send({ kind: 'MANUAL_GTX_SNAPSHOT', symbol: state.symbol });
    if (!activeGtxView() || seq !== gtxSnapshotSeq) return;
    state.gtxLoading = false;
    if (response?.kind === 'MANUAL_GTX_SNAPSHOT') {
        state.gtxSnapshot = response;
    } else if (response?.kind === 'NEED_KEY') {
        state.needKey = true;
    }
    syncGtxMini();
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

    if (activeGtxView()) {
        if (!gtxPollTimer) {
            gtxPollTimer = setInterval(() => {
                if (!activeGtxView() || state.gtxLoading || state.busy) return;
                refreshGtxSnapshot({ silent: true, keepMessage: true });
            }, 1500);
        }
    } else if (gtxPollTimer) {
        clearInterval(gtxPollTimer);
        gtxPollTimer = null;
    }

    if (activeAutoView() || activeAccumView() || activeGtxView()) {
        if (!panelPort) {
            try {
                panelPort = chrome.runtime.connect({ name: 'chs-panel' });
                panelPort.onMessage.addListener((msg) => {
                    const kind = msg?.kind;
                    if (kind !== 'AUTO_DIRTY' && kind !== 'ACCUM_DIRTY' && kind !== 'GTX_DIRTY') return;
                    if (kind === 'AUTO_DIRTY') expectedPnl.invalidate();
                    dirtyRefreshPendingKind = kind;
                    if (dirtyRefreshTimer) return;
                    dirtyRefreshTimer = setTimeout(() => {
                        dirtyRefreshTimer = null;
                        const targetKind = dirtyRefreshPendingKind;
                        dirtyRefreshPendingKind = null;
                        const focused = shadow.activeElement;
                        if (focused && (focused.tagName === 'INPUT' || focused.tagName === 'SELECT')) return;
                        if (targetKind === 'AUTO_DIRTY' && activeAutoView() && !state.autoLoading) {
                            refreshAutoSnapshot({ silent: true, keepMessage: true });
                        } else if (targetKind === 'ACCUM_DIRTY' && activeAccumView() && !state.accumLoading) {
                            refreshAccumSnapshot({ silent: true });
                        } else if (targetKind === 'GTX_DIRTY' && activeGtxView() && !state.gtxLoading) {
                            refreshGtxSnapshot({ silent: true, keepMessage: true });
                        }
                    }, 250);
                });
                panelPort.onDisconnect.addListener(() => {
                    panelPort = null;
                    if ((activeAutoView() || activeAccumView() || activeGtxView()) && !panelPortReconnectTimer) {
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
    syncHeader();
    syncGtxMini();
    if (state.collapsed) {
        applyPosition(root, state);
        updateWatchPolling();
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
    syncHeader();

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
        state.gtxLoadedSymbol = null;
        renderData();
    } else if (!state.collapsed) {
        boxes.tabs.hidden = true;
        boxes.message.hidden = true;
        boxes.body.hidden = false;
        boxes.table.hidden = false;
        fill(boxes.tabs);
        fill(boxes.table, note('선물 거래 화면에서 열어 주세요'));
    }
    syncGtxMini();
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
    state.gtxLoadedSymbol = null;
    state.gtxLastMessage = '';
    if (symbol) {
        syncSelectedAutoKey({ reloadInputs: true });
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
    if (activeGtxView()) {
        refreshGtxSnapshot({ silent: Boolean(state.gtxSnapshot), keepMessage: true });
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
