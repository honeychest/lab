// 바이낸스 선물 페이지 Shadow DOM 패널 엔트리 및 상태·폴링·탭 조율기.

import { send } from './messaging.js';
import { clampBarCount, symbolFromUrl } from './format.js';
import { applyPosition, el, enableDrag, fill, note, renderIfChanged, setRichText } from './dom.js';
import { createExpectedPnlController } from './expected-pnl.js';
import {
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
const PERSISTED_PREF_KEYS = [
    'tab',
    'collapsed',
    'position',
    'gtxMiniOpen',
    'gtxMiniPos',
    'gtxDrafts',
    'autoRules',
    'lastAutoValues',
    'accumVolSyncBySymbol',
];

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
        refreshGtxSnapshot({ silent: Boolean(state.gtxSnapshot) });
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

let panelPort = null;
let panelPortReconnectTimer = null;
let dirtyRefreshTimer = null;
let dirtyRefreshPendingKind = null;
let autoView = null;
let accumView = null;

function savePrefs() {
    const prefs = {};
    for (const key of PERSISTED_PREF_KEYS) {
        prefs[key] = state[key];
    }
    chrome.storage.local.set({ [PREFS_KEY]: prefs });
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
    for (const objKey of ['gtxDrafts', 'accumVolSyncBySymbol']) {
        if (prefs[objKey] && typeof prefs[objKey] === 'object') {
            state[objKey] = { ...prefs[objKey] };
        }
    }
    if (prefs.autoRules && typeof prefs.autoRules === 'object') state.autoRules = prefs.autoRules;
    if (prefs.lastAutoValues && typeof prefs.lastAutoValues === 'object') {
        state.lastAutoValues = normalizeLastAutoValues(prefs.lastAutoValues);
    }
    migrateGlobalAutoRules(state, savePrefs);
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

function updateMessageBanner() {
    const msgText = state.symbol ? String(state.message || '') : '';
    const sig = `${state.needKey ? '1' : '0'}|${Boolean(state.symbol) ? '1' : '0'}|${msgText}`;
    renderIfChanged(boxes.message, sig, () => {
        if (state.needKey) fill(boxes.banner, banner());
        else fill(boxes.banner);
        if (!state.symbol) return;
        fill(boxes.message, messageArea());
        boxes.message.hidden = boxes.message.childElementCount === 0;
        applyPosition(root, state);
    });
}

let headerUi = null;

function syncHeader() {
    const showRefresh = !state.collapsed && Boolean(state.symbol);
    const showApiBtn = !state.collapsed;
    const showGtxToggle = Boolean(state.symbol);
    const headerSig = `${state.collapsed ? '1' : '0'}|${showRefresh ? '1' : '0'}|${showApiBtn ? '1' : '0'}|${showGtxToggle ? '1' : '0'}`;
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
        let apiBtn = null;
        if (showApiBtn) {
            apiBtn = el('button', 'api-btn', 'API');
            apiBtn.title = 'API 키 설정 창 열기';
            apiBtn.addEventListener('click', () => send({ kind: 'OPEN_OPTIONS' }));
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
        bar.append(symbolSpan, metaSpan);
        if (gtxBtn) bar.append(gtxBtn);
        if (apiBtn) bar.append(apiBtn);
        bar.append(toggle);
        let refresh = null;
        if (showRefresh) {
            refresh = el('button', 'resume', '새로고침');
            refresh.addEventListener('click', () => {
                if (state.tab === 'accum') refreshAccumSnapshot();
                else refreshAutoSnapshot();
                if (activeGtxView()) refreshGtxSnapshot({ silent: true });
            });
            bar.append(refresh);
        }
        if (state.collapsed) enableDrag(bar, root, state, savePrefs);
        headerUi = { sig: headerSig, bar, symbolSpan, refresh, gtxBtn, apiBtn };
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

const snapshotChannels = {
    auto: {
        dirtyKind: 'AUTO_DIRTY',
        intervalMs: 3000,
        pauseOnFocus: true,
        isActive: activeAutoView,
        loadingKey: 'autoLoading',
        seq: 0,
        timer: null,
        refresh({ silent = false, keepMessage = false } = {}) {
            return runChannelSnapshot(this, {
                silent,
                onLoadingChange: renderData,
                buildRequest: () => ({
                    kind: 'AUTO_SNAPSHOT',
                    symbols: (typeof state.symbol === 'string' && /^[A-Z0-9]{4,20}$/.test(state.symbol))
                        ? [state.symbol]
                        : [],
                    targetSymbol: state.symbol,
                }),
                onSuccess: (response) => {
                    state.needKey = false;
                    state.autoPositionMode = response.positionMode;
                    state.autoSnapshot = response;
                    if (!keepMessage && state.transientErrorMessage && state.message === state.transientErrorMessage) {
                        state.message = '';
                        state.transientErrorMessage = null;
                    }
                    syncSelectedAutoKey({ reloadInputs: true });
                },
                onError: (response) => {
                    if (!keepMessage && response?.message && (!silent || !state.autoSnapshot)) {
                        state.transientErrorMessage = response.message;
                        state.message = response.message;
                    }
                },
                onFinish: renderData,
            });
        },
    },
    accum: {
        dirtyKind: 'ACCUM_DIRTY',
        intervalMs: 2000,
        pauseOnFocus: false,
        isActive: activeAccumView,
        loadingKey: 'accumLoading',
        seq: 0,
        timer: null,
        refresh({ silent = false } = {}) {
            return runChannelSnapshot(this, {
                silent,
                onLoadingChange: renderData,
                buildRequest: () => {
                    const payload = { kind: 'ACCUM_SNAPSHOT', symbol: state.symbol };
                    if (accumView?.volContextInterval && accumView.volContextInterval.value !== 'OFF') {
                        payload.signalSymbol = accumView.volSignalSymbol.value.trim().toUpperCase();
                        payload.contextInterval = accumView.volContextInterval.value;
                        payload.contextBars = clampBarCount(accumView.volContextBars.value, 20);
                    }
                    return payload;
                },
                onSuccess: (response) => {
                    state.accumSnapshot = response;
                    const editingInsideAccum = Boolean(shadow.activeElement?.closest?.('.accum-wrap'));
                    if (state.accumLoadedSymbol !== state.symbol && !editingInsideAccum) {
                        accumView?.loadSavedForSymbol?.(state.symbol, response);
                        state.accumLoadedSymbol = state.symbol;
                    }
                },
                onFinish: renderData,
            });
        },
    },
    gtx: {
        dirtyKind: 'GTX_DIRTY',
        intervalMs: 1500,
        pauseOnFocus: false,
        isActive: activeGtxView,
        loadingKey: 'gtxLoading',
        seq: 0,
        timer: null,
        refresh({ silent = false } = {}) {
            return runChannelSnapshot(this, {
                silent,
                onLoadingChange: syncGtxMini,
                buildRequest: () => ({ kind: 'MANUAL_GTX_SNAPSHOT', symbol: state.symbol }),
                onSuccess: (response) => {
                    state.gtxSnapshot = response;
                },
                onFinish: syncGtxMini,
            });
        },
    },
};

const DIRTY_KIND_TO_CHANNEL = {
    AUTO_DIRTY: snapshotChannels.auto,
    ACCUM_DIRTY: snapshotChannels.accum,
    GTX_DIRTY: snapshotChannels.gtx,
};

async function runChannelSnapshot(channel, { silent, onLoadingChange, buildRequest, onSuccess, onError, onFinish }) {
    if (!channel.isActive()) return;
    const seq = ++channel.seq;
    if (!silent) {
        state[channel.loadingKey] = true;
        onLoadingChange();
    }
    const req = buildRequest();
    const response = await send(req);
    if (!channel.isActive() || seq !== channel.seq) return;
    state[channel.loadingKey] = false;
    if (response?.kind === 'NEED_KEY') {
        state.needKey = true;
    } else if (response?.kind === req.kind) {
        onSuccess(response);
    } else {
        onError?.(response);
    }
    onFinish();
}

function refreshAutoSnapshot(opts) {
    return snapshotChannels.auto.refresh(opts);
}

function refreshAccumSnapshot(opts) {
    return snapshotChannels.accum.refresh(opts);
}

function refreshGtxSnapshot(opts) {
    return snapshotChannels.gtx.refresh(opts);
}

function isFocusedInput() {
    const focused = shadow.activeElement;
    return Boolean(focused && (focused.tagName === 'INPUT' || focused.tagName === 'SELECT'));
}

function updateWatchPolling() {
    expectedPnl.ensureStarted();

    for (const channel of Object.values(snapshotChannels)) {
        if (channel.isActive()) {
            if (!channel.timer) {
                channel.timer = setInterval(() => {
                    if (!channel.isActive() || state[channel.loadingKey] || state.busy) return;
                    if (channel.pauseOnFocus && isFocusedInput()) return;
                    channel.refresh({ silent: true, keepMessage: true });
                }, channel.intervalMs);
            }
        } else if (channel.timer) {
            clearInterval(channel.timer);
            channel.timer = null;
        }
    }

    const anyActive = Object.values(snapshotChannels).some((ch) => ch.isActive());
    if (anyActive) {
        if (!panelPort) {
            try {
                panelPort = chrome.runtime.connect({ name: 'chs-panel' });
                panelPort.onMessage.addListener((msg) => {
                    const kind = msg?.kind;
                    const targetChannel = DIRTY_KIND_TO_CHANNEL[kind];
                    if (!targetChannel) return;
                    if (kind === 'AUTO_DIRTY') expectedPnl.invalidate();
                    dirtyRefreshPendingKind = kind;
                    if (dirtyRefreshTimer) return;
                    dirtyRefreshTimer = setTimeout(() => {
                        dirtyRefreshTimer = null;
                        const target = DIRTY_KIND_TO_CHANNEL[dirtyRefreshPendingKind];
                        dirtyRefreshPendingKind = null;
                        if (isFocusedInput()) return;
                        if (target && target.isActive() && !state[target.loadingKey]) {
                            target.refresh({ silent: true, keepMessage: true });
                        }
                    }, 250);
                });
                panelPort.onDisconnect.addListener(() => {
                    panelPort = null;
                    if (Object.values(snapshotChannels).some((ch) => ch.isActive()) && !panelPortReconnectTimer) {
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
            refreshAccumSnapshot();
        }
    }
    if (activeGtxView()) {
        refreshGtxSnapshot({ silent: Boolean(state.gtxSnapshot) });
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
            if (areaName !== 'local') return;
            if (changes.credentials) {
                send({ kind: 'KEY_STATUS' }).then((res) => {
                    const hasCred = res?.kind === 'READY';
                    state.needKey = !hasCred;
                    state.message = hasCred ? 'API 키가 갱신되었습니다' : '';
                    render();
                    if (hasCred && state.symbol && !state.collapsed) {
                        if (state.tab === 'accum') refreshAccumSnapshot();
                        else refreshAutoSnapshot();
                    }
                    if (hasCred && activeGtxView()) refreshGtxSnapshot({ silent: true });
                });
            }
            if (!changes[PREFS_KEY]?.newValue) return;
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
