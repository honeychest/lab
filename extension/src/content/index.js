// 바이낸스 선물 페이지 위에 패널을 띄운다.
//
// 바이낸스 DOM 은 읽지 않는다 — URL 에서 심볼만 가져온다. 그래서 바이낸스가
// 화면 구조를 바꿔도 깨지지 않는다. 패널은 Shadow DOM 안에 두어 바이낸스
// 전역 CSS 와 서로 간섭하지 않게 한다.
//
// 계산과 전송은 전부 background 가 한다. 이 파일은 키를 만지지 않는다.

(() => {
    const HOST_ID = 'chs-scale-order-host';
    if (document.getElementById(HOST_ID)) return;

    const PREFS_KEY = 'panelPrefs';
    const expectedPnlRowKeys = new WeakMap();
    let expectedPnlRowSequence = 0;

    function rowKey(row) {
        let key = expectedPnlRowKeys.get(row);
        if (!key) {
            key = `row-${++expectedPnlRowSequence}`;
            expectedPnlRowKeys.set(row, key);
        }
        return key;
    }

    const state = {
        symbol: null,
        tab: 'auto',
        busy: false,
        collapsed: false,
        message: '',
        // 패널 위치. null 이면 CSS 기본 자리(우측 상단). 접은 채로 끌어 옮기면 기억한다.
        position: null,
        // 키가 없는 상태. 전송은 못 한다 — 그걸 화면에 드러낸다.
        needKey: false,
        autoSnapshot: null,
        autoLoading: false,
        autoPositionMode: null,
        autoSelectedKey: 'BTCUSDC:ANY',
        autoRules: {},
        lastAutoValues: {},
        dcaSimBySymbol: {},
        candleSymbol: 'BTCUSDC',
        candleCustomSymbol: '',
        candleInterval: '1m',
        candleData: null,
        candleLoading: false,
        candleSelectedTime: null,
        candleHoverTime: null,
        candleSvgSignature: '',
        candleOffset: '0',
        candleQty: '0.1',
        candleChaseStatus: null,
        accumSnapshot: null,
        accumLoading: false,
        accumLoadedSymbol: null,
        accumVolDrafts: {},
        accumVolSelectedDir: {},
        accumVolSyncBySymbol: {},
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

    function send(message) {
        return new Promise((resolve) => {
            chrome.runtime.sendMessage(message, (response) => {
                if (chrome.runtime.lastError) {
                    resolve({ kind: 'FAILED', message: chrome.runtime.lastError.message });
                    return;
                }
                resolve(response ?? { kind: 'FAILED', message: '응답이 없습니다' });
            });
        });
    }

    let expectedPnlTimer = null;
    let expectedPnlRateTimer = null;
    let expectedPnlSignature = null;
    let lastExpectedPnlResponse = null;
    const expectedPnlRequestTimes = [];

    function expectedPnlTableRows() {
        const table = document.querySelector('[data-testid="openOrdersTableInfo"]');
        if (!table) return [];
        return [...table.querySelectorAll('[data-chs-symbol]')].filter((row) => row.children.length >= 4);
    }

    function tableCloseOrder(row) {
        const positionSide = row.dataset.chsPositionSide;
        const side = row.dataset.chsSide;
        return positionSide === 'LONG' && side === 'SELL'
            || positionSide === 'SHORT' && side === 'BUY'
            || positionSide === 'BOTH' && row.dataset.chsReduceOnly === 'true';
    }

    function cellOrderText(cell) {
        if (!cell) return '';
        let text = '';
        for (const node of cell.childNodes) {
            if (node.nodeType === 1 && node.classList?.contains('chs-pnl')) continue;
            text += node.textContent || '';
        }
        return text;
    }

    function priceColumnIndex(table, colCount) {
        if (!table) return -1;
        for (const candidate of table.querySelectorAll('div')) {
            if (candidate.children.length !== colCount || candidate.hasAttribute('data-chs-symbol')) continue;
            const idx = [...candidate.children].findIndex((c) => /^(Price|가격|주문가격|Order Price)$/i.test((c.textContent || '').trim()));
            if (idx >= 0) return idx;
        }
        return -1;
    }

    function priceCellOf(row, expectedPrice = row.dataset.chsPrice) {
        const table = row.closest('[data-testid="openOrdersTableInfo"]');
        const headerIdx = priceColumnIndex(table, row.children.length);
        if (headerIdx >= 0 && row.children[headerIdx]) return row.children[headerIdx];

        const price = Number(expectedPrice);
        if (Number.isFinite(price)) {
            const matched = [...row.children].find((cell) => {
                const raw = cellOrderText(cell).trim();
                if (!raw || /[:/]/.test(raw) || /[A-Z]{2,}/.test(raw)) return false;
                const numText = raw.match(/-?[\d,]+(?:\.\d+)?/u)?.[0];
                return numText !== undefined && Number(numText.replace(/,/g, '')) === price;
            });
            if (matched) return matched;
        }
        return row.children[4] || null;
    }

    function tablePriceMatches(row, expectedPrice = row.dataset.chsPrice, cellOverride = null) {
        const cell = cellOverride || priceCellOf(row, expectedPrice);
        const price = Number(expectedPrice);
        const text = cellOrderText(cell).match(/-?[\d,]+(?:\.\d+)?/u)?.[0];
        return Number.isFinite(price) && text !== undefined && Number(text.replace(/,/g, '')) === price;
    }

    function expectedPnlOrders() {
        return expectedPnlTableRows()
            .filter((row) => tableCloseOrder(row) && tablePriceMatches(row))
            .map((row) => ({
                requestKey: rowKey(row),
                symbol: row.dataset.chsSymbol,
                positionSide: row.dataset.chsPositionSide,
                side: row.dataset.chsSide,
                reduceOnly: row.dataset.chsReduceOnly === 'true',
                price: row.dataset.chsPrice,
                origQty: row.dataset.chsOrigQty,
                executedQty: row.dataset.chsExecutedQty,
            }));
    }

    function formatTablePnl(value) {
        if (value === null || value === undefined || !/^-?\d+(\.\d+)?$/.test(String(value))) return null;
        const number = Number(value);
        if (!Number.isFinite(number)) return null;
        return `${number >= 0 ? '+' : ''}${number.toLocaleString('en-US', {
            minimumFractionDigits: 1,
            maximumFractionDigits: 1,
        })}`;
    }

    function applyExpectedPnl(response) {
        const resultByKey = new Map((response?.orders || []).map((item) => [String(item.requestKey), item]));
        const requestedByKey = new Map(expectedPnlOrders().map((order) => [String(order.requestKey), order]));
        for (const row of expectedPnlTableRows()) {
            const cell = priceCellOf(row, row.dataset.chsPrice);
            if (!cell) continue;
            const key = rowKey(row);
            const result = resultByKey.get(key);
            const requested = requestedByKey.get(key);
            const formatted = formatTablePnl(result?.expectedPnl);
            let span = cell.querySelector(':scope > .chs-pnl');
            const validAtInsert = requested
                && requested.requestKey === key
                && requested.price === row.dataset.chsPrice
                && requested.origQty === row.dataset.chsOrigQty
                && requested.executedQty === row.dataset.chsExecutedQty
                && tablePriceMatches(row, result?.price, cell)
                && result?.price === requested.price;
            if (!validAtInsert || !formatted || !result?.entryPrice) {
                span?.remove();
                continue;
            }
            if (!span) {
                span = document.createElement('span');
                span.className = 'chs-pnl';
                cell.append(span);
            }
            span.textContent = formatted;
            const orderDecimals = result.priceDecimals;
            const entryDecimals = Number.isInteger(orderDecimals) ? orderDecimals + 2 : null;
            span.title = `체결 시 예상 손익 ${formatted} USDT (수수료·펀딩 제외), 진입가 ${formatPrice(result.entryPrice, entryDecimals)} → 주문 ${formatPrice(result.price, orderDecimals)}`;
            span.style.display = 'inline-block';
            span.style.marginLeft = '4px';
            span.style.fontSize = '10px';
            span.style.fontWeight = '600';
            span.style.lineHeight = '1';
            span.style.color = Number(result.expectedPnl) >= 0 ? '#0ecb81' : '#f6465d';
        }
    }

    function isOwnExpectedPnlMutation(mutations) {
        if (!Array.isArray(mutations) || !mutations.length) return false;
        return mutations.every((m) => {
            if (m.type !== 'childList') return false;
            const touched = [...m.addedNodes, ...m.removedNodes];
            return touched.length > 0 && touched.every((n) => n?.nodeType === 1 && n.classList?.contains('chs-pnl'));
        });
    }

    function scheduleExpectedPnl(mutations) {
        if (isOwnExpectedPnlMutation(mutations)) return;
        clearTimeout(expectedPnlTimer);
        if (expectedPnlRateTimer !== null) return;
        expectedPnlTimer = setTimeout(updateExpectedPnl, 300);
    }

    function expectedPnlRateDelay() {
        const now = Date.now();
        while (expectedPnlRequestTimes[0] <= now - 1000) expectedPnlRequestTimes.shift();
        return expectedPnlRequestTimes.length >= 2 ? 1000 - (now - expectedPnlRequestTimes[0]) : 0;
    }

    async function updateExpectedPnl() {
        expectedPnlTimer = null;
        const orders = expectedPnlOrders().slice(0, 30);
        if (!orders.length) {
            expectedPnlSignature = '[]';
            lastExpectedPnlResponse = null;
            applyExpectedPnl({ orders: [] });
            return;
        }
        const signature = JSON.stringify(orders);
        if (signature === expectedPnlSignature) {
            if (lastExpectedPnlResponse) {
                const missingSpan = expectedPnlTableRows().some((row) => {
                    if (!tableCloseOrder(row) || !tablePriceMatches(row)) return false;
                    const cell = priceCellOf(row, row.dataset.chsPrice);
                    return cell && !cell.querySelector(':scope > .chs-pnl');
                });
                if (missingSpan) applyExpectedPnl(lastExpectedPnlResponse);
            }
            return;
        }
        const delay = expectedPnlRateDelay();
        if (delay > 0) {
            expectedPnlRateTimer = setTimeout(() => {
                expectedPnlRateTimer = null;
                scheduleExpectedPnl();
            }, delay);
            return;
        }
        expectedPnlSignature = signature;
        expectedPnlRequestTimes.push(Date.now());
        const response = await send({ kind: 'EXPECTED_PNL', orders });
        if (expectedPnlSignature !== JSON.stringify(expectedPnlOrders().slice(0, 30))) {
            scheduleExpectedPnl();
            return;
        }
        if (response?.kind === 'EXPECTED_PNL') {
            lastExpectedPnlResponse = response;
            applyExpectedPnl(response);
        }
    }

    let expectedPnlObserver = null;

    function syncExpectedPnlObserver() {
        if (!expectedPnlObserver) {
            expectedPnlObserver = new MutationObserver(scheduleExpectedPnl);
            expectedPnlObserver.observe(document.documentElement, {
                childList: true,
                subtree: true,
                attributes: true,
                attributeFilter: [
                    'data-chs-symbol',
                    'data-chs-side',
                    'data-chs-position-side',
                    'data-chs-price',
                    'data-chs-orig-qty',
                    'data-chs-executed-qty',
                    'data-chs-reduce-only',
                ],
            });
            scheduleExpectedPnl();
        }
    }

    function watchExpectedPnlTable() {
        syncExpectedPnlObserver();
    }

    function symbolFromUrl() {
        if (location.protocol !== 'https:' || location.hostname !== 'www.binance.com') return null;
        const match = location.pathname.match(/^\/(?:[A-Za-z-]+\/)?futures\/([A-Za-z0-9]+)$/);
        if (!match) return null;
        const symbol = match[1].toUpperCase();
        return /^[A-Z0-9]{4,20}$/.test(symbol) ? symbol : null;
    }

    async function loadPrefs() {
        const stored = await chrome.storage.local.get(PREFS_KEY);
        const prefs = stored[PREFS_KEY];
        if (!prefs) return;
        if (['auto', 'candle', 'accum'].includes(prefs.tab)) state.tab = prefs.tab;
        if (typeof prefs.collapsed === 'boolean') state.collapsed = prefs.collapsed;
        if (prefs.position) state.position = prefs.position;
        if (prefs.autoRules && typeof prefs.autoRules === 'object') state.autoRules = prefs.autoRules;
        if (prefs.lastAutoValues && typeof prefs.lastAutoValues === 'object') {
            state.lastAutoValues = normalizeLastAutoValues(prefs.lastAutoValues);
        }
        if (prefs.dcaSimBySymbol && typeof prefs.dcaSimBySymbol === 'object') {
            state.dcaSimBySymbol = { ...prefs.dcaSimBySymbol };
        }
        migrateGlobalAutoRules();
        if (typeof prefs.autoSelectedKey === 'string') state.autoSelectedKey = prefs.autoSelectedKey;
        if (typeof prefs.candleSymbol === 'string') state.candleSymbol = prefs.candleSymbol;
        if (typeof prefs.candleCustomSymbol === 'string') state.candleCustomSymbol = prefs.candleCustomSymbol;
        if (['1m', '5m', '15m'].includes(prefs.candleInterval)) state.candleInterval = prefs.candleInterval;
        if (typeof prefs.candleOffset === 'string') state.candleOffset = prefs.candleOffset;
        if (typeof prefs.candleQty === 'string') state.candleQty = prefs.candleQty;
        if (prefs.accumVolSyncBySymbol && typeof prefs.accumVolSyncBySymbol === 'object') {
            state.accumVolSyncBySymbol = { ...prefs.accumVolSyncBySymbol };
        }
    }

    function savePrefs() {
        chrome.storage.local.set({
            [PREFS_KEY]: {
                tab: state.tab,
                collapsed: state.collapsed,
                position: state.position,
                autoRules: state.autoRules,
                lastAutoValues: state.lastAutoValues,
                dcaSimBySymbol: state.dcaSimBySymbol,
                autoSelectedKey: state.autoSelectedKey,
                candleSymbol: state.candleSymbol,
                candleCustomSymbol: state.candleCustomSymbol,
                candleInterval: state.candleInterval,
                candleOffset: state.candleOffset,
                candleQty: state.candleQty,
                accumVolSyncBySymbol: state.accumVolSyncBySymbol,
            },
        });
    }

    let autoPollTimer = null;
    let accumPollTimer = null;
    let panelPort = null;
    let panelPortReconnectTimer = null;
    let autoSnapshotSeq = 0;
    let accumSnapshotSeq = 0;
    let lastCandleWatchSig = '';
    let candleChaseConfirm = null;
    let autoView = null;
    let candleView = null;
    let accumView = null;

    function activeAutoView() {
        return state.tab === 'auto' && !state.collapsed && Boolean(state.symbol);
    }

    function activeCandleView() {
        return state.tab === 'candle' && !state.collapsed && Boolean(state.symbol);
    }

    function activeAccumView() {
        return state.tab === 'accum' && !state.collapsed && Boolean(state.symbol);
    }

    function clearCandleChaseConfirm({ rerender = false } = {}) {
        if (!candleChaseConfirm) return;
        clearTimeout(candleChaseConfirm.timer);
        candleChaseConfirm = null;
        if (rerender && activeCandleView()) syncCandleView();
    }

    function syncCandleStreamSubscription() {
        const nextWatch = activeCandleView()
            ? { symbol: candleTargetSymbol(), interval: state.candleInterval }
            : { symbol: null, interval: null };
        const sig = `${nextWatch.symbol || ''}:${nextWatch.interval || ''}`;
        if (!panelPort) {
            lastCandleWatchSig = '';
            return;
        }
        if (sig === lastCandleWatchSig) return;
        lastCandleWatchSig = sig;
        try {
            panelPort.postMessage({ kind: 'CANDLE_WATCH_SET', ...nextWatch });
        } catch {
            lastCandleWatchSig = '';
        }
    }

    function applyClosedCandleUpdate(msg) {
        const sym = candleTargetSymbol();
        if (!msg?.candle || msg.symbol !== sym || msg.interval !== state.candleInterval) return;
        if (!state.candleData || state.candleData.symbol !== sym || state.candleData.interval !== state.candleInterval) {
            return;
        }
        const prevList = state.candleData.candles || [];
        const wasLatestSelected = !prevList.length
            || !state.candleSelectedTime
            || state.candleSelectedTime === prevList[prevList.length - 1].openTime;
        const merged = [...prevList.filter((c) => c.openTime !== msg.candle.openTime), msg.candle]
            .sort((a, b) => a.openTime - b.openTime)
            .slice(-20);
        state.candleData = {
            ...state.candleData,
            candles: merged,
            fetchedAt: Date.now(),
        };
        if (wasLatestSelected && merged.length) {
            state.candleSelectedTime = merged[merged.length - 1].openTime;
        }
        if (activeCandleView()) syncCandleView();
    }

    async function refreshCandleChaseStatus() {
        const res = await send({ kind: 'CANDLE_CHASE_STATUS' });
        if (res?.kind === 'CANDLE_CHASE_STATUS') {
            state.candleChaseStatus = res.status || null;
            if (activeCandleView()) syncCandleView();
        }
    }

    function updateWatchPolling() {
        syncExpectedPnlObserver();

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

        if (activeAutoView() || activeCandleView() || activeAccumView()) {
            if (!panelPort) {
                try {
                    panelPort = chrome.runtime.connect({ name: 'chs-panel' });
                    lastCandleWatchSig = '';
                    panelPort.onMessage.addListener((msg) => {
                        if (msg?.kind === 'AUTO_DIRTY') {
                            expectedPnlSignature = null;
                            scheduleExpectedPnl();
                            if (activeAutoView()) refreshAutoSnapshot({ silent: true, keepMessage: true });
                        } else if (msg?.kind === 'CANDLE_CLOSED') {
                            applyClosedCandleUpdate(msg);
                        } else if (msg?.kind === 'CANDLE_CHASE_DIRTY' && activeCandleView()) {
                            refreshCandleChaseStatus();
                        } else if (msg?.kind === 'ACCUM_DIRTY' && activeAccumView()) {
                            refreshAccumSnapshot({ silent: true });
                        }
                    });
                    panelPort.onDisconnect.addListener(() => {
                        panelPort = null;
                        lastCandleWatchSig = '';
                        if ((activeAutoView() || activeCandleView() || activeAccumView()) && !panelPortReconnectTimer) {
                            panelPortReconnectTimer = setTimeout(() => {
                                panelPortReconnectTimer = null;
                                updateWatchPolling();
                            }, 1000);
                        }
                    });
                } catch {
                    panelPort = null;
                    lastCandleWatchSig = '';
                    if (!panelPortReconnectTimer) {
                        panelPortReconnectTimer = setTimeout(() => {
                            panelPortReconnectTimer = null;
                            updateWatchPolling();
                        }, 1500);
                    }
                }
            }
            syncCandleStreamSubscription();
        } else {
            if (panelPortReconnectTimer) {
                clearTimeout(panelPortReconnectTimer);
                panelPortReconnectTimer = null;
            }
            if (panelPort) {
                lastCandleWatchSig = '';
                try { panelPort.disconnect(); } catch {}
                panelPort = null;
            }
        }
    }

    async function onSymbolChanged() {
        const symbol = symbolFromUrl();
        if (symbol === state.symbol) return;
        state.symbol = symbol;
        state.message = '';
        state.accumLoadedSymbol = null;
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
            } else if (state.tab === 'candle' && !state.candleData) {
                refreshCandles();
            } else if (state.tab === 'accum') {
                state.accumLoadedSymbol = null;
                refreshAccumSnapshot();
            }
        }
    }

    function fill(box, ...children) {
        box.innerHTML = '';
        box.append(...children);
    }

    // 전체 다시 그리기. 입력칸도 새로 만들어지므로 포커스가 빠진다.
    // 심볼·모드·접힘처럼 구조가 바뀔 때만 부른다.
    function render() {
        root.classList.toggle('collapsed', state.collapsed);
        const bar = header();
        fill(boxes.header, bar);
        // 이동은 접힌 상태에서만. 펼친 채로 끌면 값을 만지다가 창이 따라 움직인다.
        if (state.collapsed) enableDrag(bar);

        const open = !state.collapsed && Boolean(state.symbol);
        boxes.banner.hidden = state.collapsed;
        boxes.tabs.hidden = !open;
        boxes.message.hidden = !open;
        boxes.body.hidden = state.collapsed;
        boxes.table.hidden = false;

        if (open) {
            fill(boxes.tabs, tabBar());
            autoView = null;
            candleView = null;
            accumView = null;
            state.accumLoadedSymbol = null;
            renderData();
        } else if (!state.collapsed) {
            boxes.tabs.hidden = true;
            boxes.message.hidden = true;
            boxes.body.hidden = false;
            boxes.table.hidden = false;
            fill(boxes.tabs);
            fill(boxes.table, note('선물 거래 화면에서 열어 주세요'));
        }
        applyPosition();
        updateWatchPolling();
    }

    // 값만 다시 그린다. 입력 영역은 그대로 두므로 타이핑 중에도 포커스가 유지된다.
    function renderData() {
        const bar = header();
        fill(boxes.header, bar);
        if (state.collapsed) {
            enableDrag(bar);
            applyPosition();
            return;
        }
        if (state.needKey) fill(boxes.banner, banner());
        else fill(boxes.banner);
        if (!state.symbol) return;
        fill(boxes.message, messageArea());
        if (state.tab === 'candle') {
            if (!candleView || !boxes.table.contains(candleView.root)) {
                fill(boxes.table, buildCandleView());
            }
            syncCandleView();
        } else if (state.tab === 'accum') {
            if (!accumView || !boxes.table.contains(accumView.root)) {
                fill(boxes.table, buildAccumView());
            }
            syncAccumView();
        } else {
            if (!autoView || !boxes.table.contains(autoView.root)) {
                fill(boxes.table, buildAutoView());
            }
            syncAutoView();
        }
        boxes.message.hidden = boxes.message.childElementCount === 0;
        applyPosition();
        updateWatchPolling();
    }

    function clamp(value, min, max) {
        return Math.min(Math.max(value, min), max);
    }

    function applyPosition() {
        if (!state.position) {
            root.style.left = '';
            root.style.top = '';
            root.style.right = '';
            const rect = root.getBoundingClientRect();
            const top = clamp(rect.top, 0, Math.max(0, innerHeight - rect.height));
            if (top !== rect.top) root.style.top = `${top}px`;
            return;
        }
        root.style.right = 'auto';
        root.style.left = `${state.position.left}px`;
        root.style.top = `${state.position.top}px`;
        // 펼치면 키가 커진다. 화면 밖으로 밀려나면 보이는 데까지 끌어올린다.
        const rect = root.getBoundingClientRect();
        const maxLeft = Math.max(0, innerWidth - rect.width);
        const maxTop = Math.max(0, innerHeight - rect.height);
        const left = clamp(state.position.left, 0, maxLeft);
        const top = clamp(state.position.top, 0, maxTop);
        if (left !== state.position.left) root.style.left = `${left}px`;
        if (top !== state.position.top) root.style.top = `${top}px`;
    }

    function enableDrag(handle) {
        handle.classList.add('draggable');
        handle.addEventListener('pointerdown', (event) => {
            if (event.button !== 0 || event.target.closest('button')) return;
            event.preventDefault();
            const rect = root.getBoundingClientRect();
            const offsetX = event.clientX - rect.left;
            const offsetY = event.clientY - rect.top;
            handle.setPointerCapture(event.pointerId);

            const move = (moveEvent) => {
                state.position = {
                    left: clamp(moveEvent.clientX - offsetX, 0, Math.max(0, innerWidth - rect.width)),
                    top: clamp(moveEvent.clientY - offsetY, 0, Math.max(0, innerHeight - rect.height)),
                };
                applyPosition();
            };
            const up = () => {
                handle.removeEventListener('pointermove', move);
                handle.removeEventListener('pointerup', up);
                handle.releasePointerCapture(event.pointerId);
                savePrefs();
            };
            handle.addEventListener('pointermove', move);
            handle.addEventListener('pointerup', up);
        });
    }

    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    }

    function makeAutoField(labelText, control, unitText = '') {
        const box = el('label', 'auto-field');
        box.append(el('span', 'auto-field-label', labelText), control);
        if (unitText) box.append(el('span', 'auto-field-unit', unitText));
        return box;
    }

    function makeSelectBox(options, initialValue, className = 'auto-select') {
        const select = el('select', className);
        for (const item of options) {
            const [value, text, optClass] = Array.isArray(item) ? item : [item, item, ''];
            const opt = el('option', optClass || '', text);
            opt.value = value;
            select.append(opt);
        }
        if (initialValue !== undefined) select.value = initialValue;
        return select;
    }

    function makeNumInput({ value = '', step = 'any', min = '0', max = null, placeholder = '' } = {}) {
        const input = el('input');
        input.type = 'number';
        input.step = String(step);
        if (min !== null && min !== undefined) input.min = String(min);
        if (max !== null && max !== undefined) input.max = String(max);
        if (placeholder) input.placeholder = placeholder;
        input.value = value;
        return input;
    }

    function bindIdleAutoCommit(input, { delayMs = 700, onInput, onCommit, onEscape } = {}) {
        let timer = null;
        const clearTimer = () => {
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
        };
        input.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') {
                clearTimer();
                event.preventDefault();
                onCommit?.({ fromTimer: false });
                input.blur();
            } else if (event.key === 'Escape' && onEscape) {
                clearTimer();
                event.preventDefault();
                onEscape();
                input.blur();
            }
        });
        input.addEventListener('input', () => {
            clearTimer();
            onInput?.();
            timer = setTimeout(() => {
                timer = null;
                onCommit?.({ fromTimer: true });
            }, delayMs);
        });
        input.addEventListener('change', () => {
            clearTimer();
            onCommit?.({ fromTimer: false });
        });
    }

    function note(text) {
        return el('div', 'note', text);
    }

    // 키가 없으면 표는 나와도 전송은 못 한다. 눌러 봐야 아는 상태로 두지 않는다.
    function banner() {
        const box = el('div', 'banner');
        box.append(el('span', null, 'API 키가 없습니다 — 주문을 보낼 수 없습니다'));
        const open = el('button', 'open-options', '옵션 열기');
        open.addEventListener('click', () => send({ kind: 'OPEN_OPTIONS' }));
        box.append(open);
        return box;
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
                else if (state.tab === 'candle' && !state.candleData) refreshCandles();
                else if (state.tab === 'accum' && !state.accumSnapshot) refreshAccumSnapshot();
            }
        });
        if (!state.collapsed && state.symbol && state.tab === 'auto') {
            const refresh = el('button', 'resume', state.autoLoading ? '읽는 중' : '새로고침');
            refresh.disabled = state.autoLoading;
            refresh.addEventListener('click', () => refreshAutoSnapshot());
            bar.append(refresh);
        } else if (!state.collapsed && state.symbol && state.tab === 'candle') {
            const refresh = el('button', 'resume', state.candleLoading ? '읽는 중' : '새로고침');
            refresh.disabled = state.candleLoading;
            refresh.addEventListener('click', () => refreshCandles());
            bar.append(refresh);
        } else if (!state.collapsed && state.symbol && state.tab === 'accum') {
            const refresh = el('button', 'resume', state.accumLoading ? '읽는 중' : '새로고침');
            refresh.disabled = state.accumLoading;
            refresh.addEventListener('click', () => refreshAccumSnapshot());
            bar.append(refresh);
        }
        bar.append(toggle);
        return bar;
    }

    function tabBar() {
        const bar = el('div', 'tabs');
        for (const [tab, label] of [
            ['auto', '자동관리'],
            ['candle', '캔들주문'],
            ['accum', '거래량주문'],
        ]) {
            const button = el('button', `tab ${state.tab === tab ? 'on' : ''}`, label);
            button.addEventListener('click', () => {
                if (state.tab === tab) return;
                state.tab = tab;
                clearCandleChaseConfirm();
                state.message = '';
                savePrefs();
                render();
                if (tab === 'auto') {
                    if (!state.autoSnapshot) refreshAutoSnapshot();
                } else if (tab === 'candle') {
                    if (!state.candleData || Date.now() - (state.candleData.fetchedAt || 0) > 15_000) {
                        refreshCandles({ silent: Boolean(state.candleData) });
                    }
                } else if (tab === 'accum') {
                    refreshAccumSnapshot({ silent: Boolean(state.accumSnapshot) });
                }
            });
            bar.append(button);
        }
        return bar;
    }

    function trimFractionZeros(value) {
        const [intPart, fraction = ''] = value.split('.');
        const trimmed = fraction.replace(/0+$/, '');
        return trimmed ? `${intPart}.${trimmed}` : intPart;
    }

    function validDecimal(value) {
        return typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value);
    }

    function formatPrice(price, decimals) {
        if (!validDecimal(price)) return price;
        if (!Number.isInteger(decimals) || decimals < 0) return trimFractionZeros(price);

        const sign = price.startsWith('-') ? '-' : '';
        const [intPart, fraction = ''] = price.slice(sign.length).split('.');
        if (fraction.length <= decimals) {
            return `${sign}${trimFractionZeros(decimals === 0 ? intPart : `${intPart}.${fraction}`)}`;
        }
        const kept = fraction.slice(0, decimals).padEnd(decimals, '0');
        const rounded = BigInt(`${intPart}${kept || '0'}`) + (fraction[decimals] >= '5' ? 1n : 0n);
        const text = rounded.toString().padStart(decimals + 1, '0');
        if (decimals === 0) return `${sign}${text}`;
        return `${sign}${trimFractionZeros(`${text.slice(0, -decimals)}.${text.slice(-decimals)}`)}`;
    }

    function parseScaled18(value) {
        const str = String(value ?? '').trim();
        if (!/^\d+(\.\d+)?$/.test(str)) return null;
        const [intPart, frac = ''] = str.split('.');
        return BigInt(`${intPart}${frac.slice(0, 18).padEnd(18, '0')}`);
    }

    function formatScaled18(value, decimals) {
        const dec = Number.isInteger(decimals) && decimals >= 0 ? decimals : 0;
        const scale = 10n ** BigInt(Math.max(0, 18 - dec));
        const units = value / scale;
        if (dec === 0) return units.toString();
        const text = units.toString().padStart(dec + 1, '0');
        return `${text.slice(0, -dec)}.${text.slice(-dec)}`;
    }

    /** 실제 computeSliceQuantity(minQty·stepSize 보정 포함)와 동일 규칙으로 1회 손절 미리보기를 계산한다. */
    function previewStopLossSlice({ currentSize, baselineQty, pct, stepSize, minQty, stepDecimals }) {
        const dec = Number.isInteger(stepDecimals) && stepDecimals >= 0 ? Math.min(18, stepDecimals) : 3;
        const fallbackStep = dec === 0 ? '1' : `0.${'0'.repeat(dec - 1)}1`;
        const cur = parseScaled18(currentSize);
        const base = parseScaled18(baselineQty || currentSize) ?? cur;
        const step = parseScaled18(stepSize || fallbackStep);
        const minQ = parseScaled18(minQty) ?? step;
        if (!cur || cur <= 0n || !step || step <= 0n || !minQ) return null;

        const curAligned = (cur / step) * step;
        if (curAligned <= 0n) return null;
        const baseAligned = ((base ?? cur) / step) * step;
        const pctBp = BigInt(Math.round(pct * 100));
        let slice = (((baseAligned * pctBp) / 10000n) / step) * step;
        const clampedToMin = slice < minQ;
        if (clampedToMin) slice = minQ;
        if (slice >= curAligned) slice = curAligned;
        const remainder = curAligned - slice;
        if (remainder > 0n && remainder < minQ) slice = curAligned;

        const isFull = slice === curAligned;
        return {
            quantity: formatScaled18(slice, dec),
            clampedToMin: clampedToMin && !isFull,
            isFull,
        };
    }

    /** 남은 물타기 회차별 발동선·예상손실($)·완주시 총수량·손절 충돌을 시뮬레이션한다. */
    function previewDcaSchedule({
        currentSize,
        entryPrice,
        direction,
        lastDcaPrice = null,
        completedCount = 0,
        maxCount = 4,
        gap = '400',
        gapUnit = 'USD',
        qtyPct = '100',
        stepSize,
        minQty,
        stepDecimals,
        priceDecimals = 1,
        slEnabled = false,
        slLoss = '400',
    }) {
        const cappedMax = Math.max(1, Math.min(10, Math.floor(Number(maxCount) || 4)));
        const done = Math.max(0, Math.min(cappedMax, Math.floor(Number(completedCount) || 0)));
        const remaining = Math.max(0, cappedMax - done);
        const dec = Number.isInteger(stepDecimals) && stepDecimals >= 0 ? Math.min(18, stepDecimals) : 3;
        const pDec = Number.isInteger(priceDecimals) && priceDecimals >= 0 ? Math.min(8, priceDecimals) : 1;
        const fallbackStep = dec === 0 ? '1' : `0.${'0'.repeat(dec - 1)}1`;

        let q = parseScaled18(currentSize);
        let e = parseScaled18(entryPrice);
        let anchor = parseScaled18(lastDcaPrice || entryPrice);
        const gapVal = parseScaled18(gap);
        const step = parseScaled18(stepSize || fallbackStep);
        const minQ = parseScaled18(minQty) ?? step;
        const pctNum = Number(qtyPct);
        if (!['LONG', 'SHORT'].includes(direction) || !q || q <= 0n || !e || e <= 0n || !anchor || anchor <= 0n || !gapVal || gapVal <= 0n || !step || step <= 0n || !minQ || !Number.isFinite(pctNum) || pctNum <= 0) {
            return { doneCount: done, maxCount: cappedMax, remainingCount: remaining, finalQty: null, finalAvgPrice: null, steps: [], slCollision: null };
        }

        const scaleOne = 10n ** 18n;
        const pctBp = BigInt(Math.round(pctNum * 100));
        const slLimit = slEnabled ? (parseScaled18(slLoss) ?? 0n) : 0n;
        const steps = [];
        let slCollision = null;

        for (let i = 0; i < remaining; i += 1) {
            const delta = gapUnit === 'PCT'
                ? (anchor * gapVal) / (100n * scaleOne)
                : gapVal;
            if (delta <= 0n) break;
            const triggerP = direction === 'SHORT' ? anchor + delta : anchor - delta;
            if (triggerP <= 0n) break;

            const diff = direction === 'SHORT' ? triggerP - e : e - triggerP;
            const lossScaled = diff > 0n ? (diff * q) / scaleOne : 0n;
            const lossNum = Number(formatScaled18(lossScaled, 2));
            const lossText = Number.isFinite(lossNum)
                ? (Math.abs(lossNum - Math.round(lossNum)) < 0.05 ? String(Math.round(lossNum)) : lossNum.toFixed(1))
                : formatScaled18(lossScaled, 1);
            const stepNum = done + i + 1;

            if (!slCollision && slLimit > 0n && lossScaled >= slLimit) {
                slCollision = { stepNum, lossText, slLossText: String(slLoss) };
            }

            const addQty = (((q * pctBp) / 10000n) / step) * step;
            const nextTotal = addQty >= minQ && addQty > 0n ? q + addQty : q;
            const nextAvg = nextTotal > q ? ((e * q) + (triggerP * addQty)) / nextTotal : e;
            const priceText = formatScaled18(triggerP, pDec).replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');

            steps.push({ stepNum, price: priceText, lossText });
            if (nextTotal <= q) break;
            q = nextTotal;
            e = nextAvg;
            anchor = triggerP;
        }

        const finalAvgPrice = formatScaled18(e, pDec).replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
        return {
            doneCount: done,
            maxCount: cappedMax,
            remainingCount: remaining,
            finalQty: formatScaled18(q, dec),
            finalAvgPrice,
            steps,
            slCollision,
        };
    }

    /** 텍스트 내 LONG/SHORT/BUY/SELL/TP/SL/PnL 토큰을 초록/빨강 span으로 강조한다. */
    function formatFinalUsdTag(totalQty, unitPrice, guardData = null) {
        const qty = Number(totalQty);
        const price = Number(unitPrice);
        if (!(qty > 0) || !(price > 0)) return '';
        const finalUsd = Math.round(qty * price);
        if (!(finalUsd > 0)) return '';
        const maxUsd = Number(guardData?.maxPositionUsd || 0);
        const exceeded = maxUsd > 0 && finalUsd > maxUsd;
        return `${exceeded ? '한도초과 ≈' : '≈'} $${finalUsd.toLocaleString('en-US')}`;
    }

    function resolveTargetGuardExposure(guardData, symbol, direction) {
        const cleanSym = String(symbol || '').trim().toUpperCase();
        const cleanDir = direction === 'LONG' || direction === 'SHORT' ? direction : null;
        const byKey = guardData?.exposureByKey;
        if (cleanSym && byKey && typeof byKey === 'object') {
            if (cleanDir) return Number(byKey[`${cleanSym}:${cleanDir}`] || 0);
            return Number(byKey[`${cleanSym}:LONG`] || 0) + Number(byKey[`${cleanSym}:SHORT`] || 0);
        }
        return Number(guardData?.exposureUsd || 0);
    }

    function buildGlobalGuardStrip() {
        const card = el('div', 'auto-card global-guard-card');
        const row = el('div', 'global-guard-row');
        const input = makeNumInput({ value: '0', step: '100', min: '0', placeholder: '0=무제한' });
        const field = makeAutoField('전역 최대(종목·방향)', input, '$');
        const badge = el('span', 'auto-badge', '제한없음');
        row.append(field, badge);
        card.append(row);

        const commitGuard = async () => {
            const raw = input.value.trim();
            const val = raw === '' ? 0 : Math.max(0, Number(raw) || 0);
            const res = await send({ kind: 'GLOBAL_GUARD_SET', maxPositionUsd: val, symbol: state.symbol || null });
            if (res?.kind === 'GLOBAL_GUARD_STATUS') {
                const nextGuard = {
                    maxPositionUsd: res.maxPositionUsd || 0,
                    exposureUsd: res.exposureUsd || 0,
                    exposureByKey: res.exposureByKey || {},
                };
                state.globalGuard = nextGuard;
                if (state.autoSnapshot) state.autoSnapshot.guard = nextGuard;
                if (state.accumSnapshot) state.accumSnapshot.guard = nextGuard;
                renderData();
            }
        };

        bindIdleAutoCommit(input, {
            onCommit: () => {
                void commitGuard();
            },
        });
        return { root: card, input, badge };
    }

    function syncGlobalGuardStrip(guardView, guardData, { symbol = null, direction = null } = {}) {
        if (!guardView) return;
        const data = guardData || state.globalGuard || { maxPositionUsd: 0, exposureUsd: 0, exposureByKey: {} };
        const maxUsd = Number(data.maxPositionUsd || 0);
        const curUsd = Math.round(resolveTargetGuardExposure(data, symbol, direction));
        const cleanSym = String(symbol || '').trim().toUpperCase();
        const cleanDir = direction === 'LONG' || direction === 'SHORT' ? direction : '';
        const targetLabel = cleanSym ? `${cleanSym}${cleanDir ? ` ${cleanDir}` : ''}` : '노출';
        if (shadow.activeElement !== guardView.input) {
            guardView.input.value = String(maxUsd > 0 ? maxUsd : 0);
        }
        if (maxUsd > 0) {
            const pct = (curUsd / maxUsd) * 100;
            guardView.badge.textContent = `${targetLabel} $${curUsd.toLocaleString('en-US')} / $${Math.round(maxUsd).toLocaleString('en-US')}`;
            guardView.badge.className = `auto-badge ${pct >= 100 ? 'short' : (pct >= 80 ? 'warn' : 'long')}`;
        } else {
            guardView.badge.textContent = curUsd > 0 ? `${targetLabel} $${curUsd.toLocaleString('en-US')} (무제한)` : '제한없음';
            guardView.badge.className = 'auto-badge';
        }
    }

    function setRichText(node, text) {
        const str = String(text ?? '');
        node.textContent = '';
        if (!str) return node;
        const pattern = /(한도초과\s*≈\s*\$[\d,]+(?:\.\d+)?|≈\s*\$[\d,]+(?:\.\d+)?|PnL\s*[+-]?\d+(?:\.\d+)?\$?|\b(?:LONG|BUY|TP|LIVE|SHORT|SELL|SL|DOWN)\b|(?<=^|[\s([≤≥:])[+-]\d+(?:\.\d+)?\$)/g;
        let lastIndex = 0;
        let match;
        while ((match = pattern.exec(str)) !== null) {
            if (match.index > lastIndex) {
                node.append(document.createTextNode(str.slice(lastIndex, match.index)));
            }
            const token = match[0];
            let cls = null;
            if (token.startsWith('한도초과')) {
                cls = 'tok-neg';
            } else if (token.startsWith('≈')) {
                cls = 'tok-notional';
            } else if (token.startsWith('PnL')) {
                const num = Number(token.replace(/[^0-9.+-]/g, ''));
                cls = Number.isFinite(num) && num < 0 ? 'tok-neg' : 'tok-pos';
            } else if (/^[+-]/.test(token)) {
                cls = token.startsWith('-') ? 'tok-neg' : 'tok-pos';
            } else if (token === 'LONG' || token === 'BUY' || token === 'TP' || token === 'LIVE') {
                cls = 'tok-pos';
            } else if (token === 'SHORT' || token === 'SELL' || token === 'SL' || token === 'DOWN') {
                cls = 'tok-neg';
            }
            node.append(cls ? el('span', cls, token) : document.createTextNode(token));
            lastIndex = pattern.lastIndex;
        }
        if (lastIndex < str.length) {
            node.append(document.createTextNode(str.slice(lastIndex)));
        }
        return node;
    }

    function formatQuantity(qty) {
        if (!validDecimal(qty)) return qty;
        const sign = qty.startsWith('-') ? '-' : '';
        const body = trimFractionZeros(qty.slice(sign.length));
        const [intPart, fraction] = body.split('.');
        const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
        return `${sign}${grouped}${fraction === undefined ? '' : `.${fraction}`}`;
    }

    function messageArea() {
        const box = el('div', 'message-area');
        if (state.message) box.append(setRichText(el('div', 'message'), state.message));
        return box;
    }

    // 자동규칙 스키마 초기 부트스트랩값. 초기화 시 background LIMITS.autoSchema(원본: core/take-profit.js)로 동기화한다.
    let AUTO_SCHEMA = {
        GLOBAL_BTC_RULE_KEY: '__GLOBAL_BTC__:ANY',
        GLOBAL_ALT_RULE_KEY: '__GLOBAL_ALT__:ANY',
        DEFAULT_AUTO_RULE: {
            tpDelta: '200',
            tpUnit: 'USD',
            autoTp: false,
            tpExceededChase: false,
            slEnabled: false,
            slLoss: '400',
            slPct: '10',
            slBasis: 'MARK',
            slCooldown: '10',
            dcaEnabled: false,
            dcaGap: '400',
            dcaGapUnit: 'USD',
            dcaQtyPct: '100',
            dcaOffset: '100',
            dcaUnit: 'USD',
            dcaBasis: 'LAST',
            dcaMaxCount: '4',
            reentryEnabled: false,
            reentryOffset: '100',
            reentryUnit: 'USD',
            reentryBasis: 'LAST',
            reentryMaxCount: '3',
            reentryOnlyBetter: true,
        },
        AUTO_VALUE_KEYS: [
            'tpDelta',
            'tpUnit',
            'tpExceededChase',
            'slLoss',
            'slPct',
            'slBasis',
            'slCooldown',
            'dcaGap',
            'dcaGapUnit',
            'dcaQtyPct',
            'dcaOffset',
            'dcaUnit',
            'dcaBasis',
            'dcaMaxCount',
            'reentryOffset',
            'reentryUnit',
            'reentryBasis',
            'reentryMaxCount',
            'reentryOnlyBetter',
        ],
        SHARED_AUTO_KEYS: [
            'autoTp',
            'tpExceededChase',
            'slEnabled',
            'reentryEnabled',
            'slLoss',
            'slPct',
            'slBasis',
            'slCooldown',
            'reentryBasis',
            'reentryMaxCount',
            'reentryOnlyBetter',
        ],
        GROUP_UNIT_KEYS: ['tpDelta', 'tpUnit', 'reentryOffset', 'reentryUnit'],
        ALT_DEFAULT_OVERRIDES: {
            tpDelta: '1',
            tpUnit: 'PCT',
            dcaGap: '1',
            dcaGapUnit: 'PCT',
            dcaOffset: '0.3',
            dcaUnit: 'PCT',
            reentryOffset: '0.3',
            reentryUnit: 'PCT',
        },
    };
    const GLOBAL_BTC_RULE_KEY = AUTO_SCHEMA.GLOBAL_BTC_RULE_KEY;
    const GLOBAL_ALT_RULE_KEY = AUTO_SCHEMA.GLOBAL_ALT_RULE_KEY;

    function isGlobalRuleKey(key) {
        return key === GLOBAL_BTC_RULE_KEY || key === GLOBAL_ALT_RULE_KEY;
    }

    function autoGroupForSymbol(sym) {
        const upper = String(sym || '').toUpperCase();
        return (upper === '__GLOBAL_BTC__' || upper.startsWith('BTC')) ? 'BTC' : 'ALT';
    }

    function defaultAutoRuleFor(sym) {
        if (autoGroupForSymbol(sym) === 'BTC') return { ...AUTO_SCHEMA.DEFAULT_AUTO_RULE };
        return { ...AUTO_SCHEMA.DEFAULT_AUTO_RULE, ...AUTO_SCHEMA.ALT_DEFAULT_OVERRIDES };
    }

    function normalizeLastAutoValues(raw) {
        if (!raw || typeof raw !== 'object') return { BTC: {}, ALT: {} };
        if ('BTC' in raw || 'ALT' in raw) {
            return {
                BTC: raw.BTC && typeof raw.BTC === 'object' ? { ...raw.BTC } : {},
                ALT: raw.ALT && typeof raw.ALT === 'object' ? { ...raw.ALT } : {},
            };
        }
        // 기존 평면 lastAutoValues 는 BTC 설정으로만 마이그레이션해 알트코인 1% 기본값을 보존한다.
        return { BTC: { ...raw }, ALT: {} };
    }

    function migrateGlobalAutoRules() {
        let changed = false;
        for (const gKey of [GLOBAL_BTC_RULE_KEY, GLOBAL_ALT_RULE_KEY]) {
            if (state.autoRules[gKey]?.dcaEnabled) {
                state.autoRules[gKey] = { ...state.autoRules[gKey], dcaEnabled: false };
                changed = true;
            }
        }
        const hasGlobalBtc = Boolean(state.autoRules[GLOBAL_BTC_RULE_KEY]);
        const hasGlobalAlt = Boolean(state.autoRules[GLOBAL_ALT_RULE_KEY]);
        if (hasGlobalBtc && hasGlobalAlt) {
            if (changed) savePrefs();
            return;
        }

        const entries = Object.entries(state.autoRules || {}).filter(([k, r]) => !isGlobalRuleKey(k) && r && typeof r === 'object');
        const activeBtc = entries.find(([k, r]) => autoGroupForSymbol(k.split(':')[0]) === 'BTC' && (r.autoTp || r.slEnabled || r.reentryEnabled));
        const activeAny = activeBtc || entries.find(([, r]) => r.autoTp || r.slEnabled || r.reentryEnabled) || entries[0];
        const source = activeAny ? activeAny[1] : null;
        if (!source) {
            if (changed) savePrefs();
            return;
        }

        const sharedSeed = {};
        for (const f of AUTO_SCHEMA.SHARED_AUTO_KEYS) {
            if (source[f] !== undefined) sharedSeed[f] = source[f];
        }
        const btcBase = {
            ...defaultAutoRuleFor('BTCUSDC'),
            ...(state.lastAutoValues?.BTC || {}),
            ...sharedSeed,
            dcaEnabled: false,
        };
        const altBase = {
            ...defaultAutoRuleFor('ETHUSDT'),
            ...(state.lastAutoValues?.ALT || {}),
            ...sharedSeed,
            dcaEnabled: false,
        };
        if (!hasGlobalBtc) state.autoRules[GLOBAL_BTC_RULE_KEY] = btcBase;
        if (!hasGlobalAlt) state.autoRules[GLOBAL_ALT_RULE_KEY] = altBase;

        // 기존에 비활성 기본값으로만 저장돼 있던 다른 심볼 키에도 활성 공통 스위치를 동기화한다.
        for (const [k, existing] of Object.entries(state.autoRules)) {
            if (isGlobalRuleKey(k) || !existing) continue;
            if (!existing.autoTp && !existing.slEnabled && !existing.dcaEnabled && !existing.reentryEnabled) {
                state.autoRules[k] = { ...existing, ...sharedSeed };
            }
        }
        savePrefs();
    }

    function ruleForKey(key) {
        const [sym] = String(key || '').split(':');
        const group = autoGroupForSymbol(sym);
        const savedGroup = state.lastAutoValues?.[group];
        const globalKey = group === 'BTC' ? GLOBAL_BTC_RULE_KEY : GLOBAL_ALT_RULE_KEY;
        const base = {
            ...defaultAutoRuleFor(sym),
            ...(savedGroup && typeof savedGroup === 'object' ? savedGroup : {}),
            dcaEnabled: false,
        };
        if (state.autoRules[key]) return { ...base, ...state.autoRules[key] };
        if (sym && state.autoRules[`${sym}:ANY`]) {
            return { ...base, ...state.autoRules[`${sym}:ANY`] };
        }
        if (state.autoRules[globalKey]) {
            return { ...base, ...state.autoRules[globalKey], dcaEnabled: false };
        }
        return base;
    }

    function standbyEntryKeys() {
        const keys = [];
        if (state.symbol) keys.push(`${state.symbol}:ANY`);
        if (!keys.includes('BTCUSDC:ANY')) keys.push('BTCUSDC:ANY');
        return keys;
    }

    function enabledDcaSymbols() {
        const bySym = new Map();
        for (const [key, r] of Object.entries(state.autoRules || {})) {
            if (isGlobalRuleKey(key) || !r || !r.dcaEnabled) continue;
            const sym = String(key).split(':')[0];
            if (!sym) continue;
            if (!bySym.has(sym) || key === state.autoSelectedKey || key === `${sym}:ANY`) {
                bySym.set(sym, r);
            }
        }
        return [...bySym.entries()]
            .map(([sym, r]) => {
                const isBtc = autoGroupForSymbol(sym) === 'BTC';
                const gap = String(r.dcaGap ?? (isBtc ? '400' : '1')).trim() || (isBtc ? '400' : '1');
                const unitSign = (r.dcaGapUnit || (isBtc ? 'USD' : 'PCT')) === 'PCT' ? '%' : '$';
                const maxCount = Math.max(1, Math.min(10, Math.floor(Number(r.dcaMaxCount) || 4)));
                return { symbol: sym, gapText: `${gap}${unitSign}`, maxCount };
            })
            .sort((a, b) => a.symbol.localeCompare(b.symbol));
    }

    function extraStandbyKeys(candidates) {
        const openSymbols = new Set([...candidates.values()].map((pos) => pos.symbol));
        const keys = [];
        if (state.symbol && !openSymbols.has(state.symbol)) {
            keys.push(`${state.symbol}:ANY`);
        }
        for (const entry of enabledDcaSymbols()) {
            const standbyKey = `${entry.symbol}:ANY`;
            if (!openSymbols.has(entry.symbol) && !keys.includes(standbyKey)) {
                keys.push(standbyKey);
            }
        }
        return keys;
    }

    function updateRule(key, patch) {
        const next = { ...ruleForKey(key), ...patch };
        state.autoRules[key] = next;

        const [sym] = String(key || '').split(':');
        const group = autoGroupForSymbol(sym);
        const sharedPatch = {};
        for (const field of AUTO_SCHEMA.SHARED_AUTO_KEYS) {
            if (patch[field] !== undefined) sharedPatch[field] = patch[field];
        }
        const groupUnitPatch = {};
        for (const field of AUTO_SCHEMA.GROUP_UNIT_KEYS) {
            if (patch[field] !== undefined) groupUnitPatch[field] = patch[field];
        }
        const valuePatch = {};
        for (const field of AUTO_SCHEMA.AUTO_VALUE_KEYS) {
            if (patch[field] !== undefined) valuePatch[field] = patch[field];
        }

        const normalized = normalizeLastAutoValues(state.lastAutoValues);
        if (Object.keys(valuePatch).length > 0) {
            normalized[group] = { ...normalized[group], ...valuePatch };
        }
        const sharedValuePatch = {};
        for (const field of AUTO_SCHEMA.AUTO_VALUE_KEYS) {
            if (sharedPatch[field] !== undefined) sharedValuePatch[field] = sharedPatch[field];
        }
        if (Object.keys(sharedValuePatch).length > 0) {
            const otherGroup = group === 'BTC' ? 'ALT' : 'BTC';
            normalized[otherGroup] = { ...normalized[otherGroup], ...sharedValuePatch };
        }
        state.lastAutoValues = normalized;

        if (sym && !isGlobalRuleKey(key)) {
            const anyKey = `${sym}:ANY`;
            if (anyKey !== key) {
                state.autoRules[anyKey] = { ...ruleForKey(anyKey), ...patch };
            }
            const dcaPatch = {};
            for (const field of ['dcaEnabled', 'dcaGap', 'dcaGapUnit', 'dcaQtyPct', 'dcaOffset', 'dcaUnit', 'dcaBasis', 'dcaMaxCount']) {
                if (patch[field] !== undefined) dcaPatch[field] = patch[field];
            }
            if (Object.keys(dcaPatch).length > 0) {
                for (const existingKey of Object.keys(state.autoRules)) {
                    if (existingKey !== key && existingKey.startsWith(`${sym}:`)) {
                        state.autoRules[existingKey] = { ...state.autoRules[existingKey], ...dcaPatch };
                    }
                }
            }
        }

        if (Object.keys(sharedPatch).length > 0) {
            state.autoRules[GLOBAL_BTC_RULE_KEY] = { ...ruleForKey(GLOBAL_BTC_RULE_KEY), ...sharedPatch };
            state.autoRules[GLOBAL_ALT_RULE_KEY] = { ...ruleForKey(GLOBAL_ALT_RULE_KEY), ...sharedPatch };
            for (const existingKey of Object.keys(state.autoRules)) {
                if (existingKey !== key && !isGlobalRuleKey(existingKey)) {
                    state.autoRules[existingKey] = { ...state.autoRules[existingKey], ...sharedPatch };
                }
            }
        }

        if (Object.keys(groupUnitPatch).length > 0) {
            const targetGlobalKey = group === 'BTC' ? GLOBAL_BTC_RULE_KEY : GLOBAL_ALT_RULE_KEY;
            state.autoRules[targetGlobalKey] = { ...ruleForKey(targetGlobalKey), ...groupUnitPatch };
            for (const existingKey of Object.keys(state.autoRules)) {
                if (existingKey === key || isGlobalRuleKey(existingKey)) continue;
                const existingSym = existingKey.split(':')[0];
                if (autoGroupForSymbol(existingSym) === group) {
                    state.autoRules[existingKey] = { ...state.autoRules[existingKey], ...groupUnitPatch };
                }
            }
        }
        savePrefs();
    }

    function autoKeyCandidates() {
        const livePositions = state.autoSnapshot?.positions || [];
        const byKey = new Map();
        for (const pos of livePositions) byKey.set(pos.key, pos);
        return byKey;
    }

    function syncAutoTpConfig() {
        return send({
            kind: 'AUTO_TP_CONFIG_SET',
            rules: state.autoRules,
        });
    }

    async function syncAutoSlConfig() {
        const res = await send({
            kind: 'AUTO_SL_CONFIG_SET',
            rules: state.autoRules,
        });
        if (res?.kind === 'FAILED' && res.message) {
            state.message = res.message;
        }
        return res;
    }

    function syncAutoDcaConfig() {
        return send({
            kind: 'AUTO_DCA_CONFIG_SET',
            rules: state.autoRules,
        });
    }

    function syncAutoReentryConfig() {
        return send({
            kind: 'AUTO_REENTRY_CONFIG_SET',
            rules: state.autoRules,
        });
    }

    function simPrefsForSymbol(sym) {
        const cleanSym = String(sym || '').split(':')[0];
        const saved = cleanSym ? state.dcaSimBySymbol?.[cleanSym] : null;
        const fallbackQty = autoGroupForSymbol(cleanSym) === 'BTC' ? '0.025' : '1';
        return {
            qty: saved?.qty !== undefined ? String(saved.qty) : fallbackQty,
            direction: saved?.direction === 'LONG' ? 'LONG' : 'SHORT',
        };
    }

    function updateSimPrefs(sym, patch) {
        const cleanSym = String(sym || '').split(':')[0];
        if (!cleanSym) return;
        const prev = simPrefsForSymbol(cleanSym);
        state.dcaSimBySymbol = {
            ...(state.dcaSimBySymbol || {}),
            [cleanSym]: { ...prev, ...patch },
        };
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
        const response = await send({ kind: 'AUTO_SNAPSHOT', symbols });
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
                const validStandby = extraStandbyKeys(candidateMap);
                const liveForSelected = livePositions.find((p) => p.symbol === selectedSym);
                if (!liveForSelected && validStandby.includes(state.autoSelectedKey)) {
                    // 다른 포지션 보유 중에도 현재 탭 심볼 또는 활성 대기 심볼 선택은 유지한다.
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
                const standby = standbyEntryKeys();
                const allStandby = [...standby];
                for (const entry of enabledDcaSymbols()) {
                    const k = `${entry.symbol}:ANY`;
                    if (!allStandby.includes(k)) allStandby.push(k);
                }
                if (!allStandby.includes(state.autoSelectedKey)) {
                    state.autoSelectedKey = allStandby[0];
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

    function buildAutoView() {
        const rootBox = el('div', 'auto-wrap');
        const guardStrip = buildGlobalGuardStrip();

        // 1. 포지션 카드
        const posCard = el('div', 'auto-card');
        const posHead = el('div', 'auto-card-head');
        const posSelect = el('select', 'auto-select wide');
        const dirBadge = el('span', 'auto-badge', '-');
        const activeCountBadge = el('span', 'auto-badge', '규칙 0건');
        posHead.append(posSelect, dirBadge, activeCountBadge);

        const metrics = el('div', 'auto-metrics');
        const qtyBox = el('div');
        const qtyVal = el('div', 'auto-metric-val', '-');
        qtyBox.append(el('div', 'auto-metric-label', '수량'), qtyVal);

        const entryBox = el('div');
        const entryVal = el('div', 'auto-metric-val', '-');
        entryBox.append(el('div', 'auto-metric-label', '진입가'), entryVal);

        const pnlBox = el('div');
        const pnlVal = el('div', 'auto-metric-val', '-');
        pnlBox.append(el('div', 'auto-metric-label', '실시간 PnL'), pnlVal);

        metrics.append(qtyBox, entryBox, pnlBox);
        const ordersList = el('div', 'auto-orders-list');
        posCard.append(posHead, metrics, ordersList);

        // 2. 익절 카드
        const tpCard = el('div', 'auto-card');
        const tpHead = el('div', 'auto-card-head');
        tpHead.append(el('span', 'auto-title', '1) 목표가 익절 Close (chs-tp)'));
        const autoTpLabel = el('label', 'auto-check');
        const autoTpCheck = document.createElement('input');
        autoTpCheck.type = 'checkbox';
        autoTpLabel.append(autoTpCheck, el('span', null, '진입/변동 시 자동주문'));
        tpHead.append(autoTpLabel);

        const tpRow = el('div', 'auto-inline');
        const tpOpLabel = el('span', 'auto-hint', '진입가 ±');
        const tpDeltaInput = el('input', 'auto-input num');
        tpDeltaInput.type = 'number';
        tpDeltaInput.step = 'any';
        tpDeltaInput.min = '0';
        const tpUnitSelect = el('select', 'auto-select');
        for (const [val, label] of [['USD', '$'], ['PCT', '%']]) {
            const opt = el('option', null, label);
            opt.value = val;
            tpUnitSelect.append(opt);
        }
        tpRow.append(tpOpLabel, tpDeltaInput, tpUnitSelect);
        const presets = el('div', 'auto-presets');
        for (const val of ['0.5', '1', '2', '5']) {
            const btn = el('button', 'auto-preset', `${val}%`);
            btn.type = 'button';
            btn.addEventListener('click', () => {
                tpUnitSelect.value = 'PCT';
                tpDeltaInput.value = val;
                updateRule(state.autoSelectedKey, { tpUnit: 'PCT', tpDelta: val });
                syncAutoTpConfig();
                syncAutoView();
            });
            presets.append(btn);
        }
        const tpTargetText = el('span', 'auto-hint', '목표가: -');
        tpRow.append(presets, tpTargetText);

        const tpFoot = el('div', 'auto-card-head');
        const tpExceededChaseLabel = el('label', 'auto-check');
        const tpExceededChaseCheck = document.createElement('input');
        tpExceededChaseCheck.type = 'checkbox';
        tpExceededChaseLabel.append(tpExceededChaseCheck, el('span', null, '초과 복귀 시 Chase 청산'));
        const tpBtn = el('button', 'auto-btn primary', '지금 익절 주문');
        tpBtn.type = 'button';
        tpBtn.addEventListener('click', async () => {
            if (state.busy) return;
            const rule = ruleForKey(state.autoSelectedKey);
            state.busy = true;
            state.message = '익절 주문 처리 중입니다...';
            renderData();
            const response = await send({
                kind: 'AUTO_TP_PLACE',
                key: state.autoSelectedKey,
                tpDelta: rule.tpDelta,
                tpUnit: rule.tpUnit || 'USD',
                tpExceededChase: Boolean(rule.tpExceededChase),
            });
            state.busy = false;
            if (response.kind === 'NEED_KEY') {
                state.needKey = true;
                state.message = '확장 옵션에서 API 키를 먼저 입력하세요';
            } else {
                state.message = response.message || '익절 주문 처리에 실패했습니다';
            }
            if (response.kind === 'TP_PLACED' || response.kind === 'TP_KEPT' || response.kind === 'TP_EXCEEDED_WAIT') {
                await refreshAutoSnapshot({ silent: true, keepMessage: true });
            } else {
                renderData();
            }
        });
        tpFoot.append(tpExceededChaseLabel, tpBtn);
        const tpHint = el('div', 'auto-hint', '');
        tpCard.append(tpHead, tpRow, tpFoot, tpHint);

        // 3. 손절 카드
        const slCard = el('div', 'auto-card');
        const slHead = el('div', 'auto-card-head');
        slHead.append(el('span', 'auto-title', '2) PnL 초과 손실 분할 손절 (GTX + Chase)'));
        const slWatchLabel = el('label', 'auto-check');
        const slWatchCheck = document.createElement('input');
        slWatchCheck.type = 'checkbox';
        slWatchLabel.append(slWatchCheck, el('span', null, '감시 ON (수면/실시간)'));
        slHead.append(slWatchLabel);

        const slGrid = el('div', 'auto-grid-2');
        const mkField = makeAutoField;

        const slLossInput = document.createElement('input');
        slLossInput.type = 'number';
        slLossInput.step = '50';
        slLossInput.min = '0';

        const slPctInput = document.createElement('input');
        slPctInput.type = 'number';
        slPctInput.step = '5';
        slPctInput.min = '1';
        slPctInput.max = '100';

        const slBasisSelect = document.createElement('select');
        for (const b of ['MARK', 'LAST']) {
            const opt = el('option', null, b);
            opt.value = b;
            slBasisSelect.append(opt);
        }

        const slCooldownInput = document.createElement('input');
        slCooldownInput.type = 'number';
        slCooldownInput.step = '1';
        slCooldownInput.min = '1';

        slGrid.append(
            mkField('손실 ≥', slLossInput, '$'),
            mkField('1회 청산', slPctInput, '%'),
            mkField('기준가격', slBasisSelect),
            mkField('쿨다운', slCooldownInput, '초'),
        );

        const slFoot = el('div', 'auto-card-head');
        const slStatusText = el('span', 'auto-hint', '');
        const slTriggerText = el('div', 'auto-hint', '');
        slTriggerText.hidden = true;
        const slBtn = el('button', 'auto-btn', '수동 1회 손절');
        slBtn.type = 'button';
        slBtn.addEventListener('click', async () => {
            if (state.busy) return;
            const rule = ruleForKey(state.autoSelectedKey);
            state.busy = true;
            state.message = 'GTX 손절 주문 처리 중입니다...';
            renderData();
            const response = await send({
                kind: 'AUTO_SL_PLACE',
                key: state.autoSelectedKey,
                rule,
            });
            state.busy = false;
            if (response.kind === 'NEED_KEY') {
                state.needKey = true;
                state.message = '확장 옵션에서 API 키를 먼저 입력하세요';
            } else {
                state.message = response.message || '손절 주문 처리에 실패했습니다';
            }
            if (response.kind === 'SL_PLACED') {
                await refreshAutoSnapshot({ silent: true, keepMessage: true });
            } else {
                renderData();
            }
        });
        slFoot.append(slStatusText, slBtn);
        slCard.append(slHead, slGrid, slFoot, slTriggerText);

        const reentryCard = el('div', 'auto-card');
        const reentryHead = el('div', 'auto-card-head');
        reentryHead.append(el('span', 'auto-title', '4) 손절 물량 회귀 재진입 (Maker Chase)'));
        const reentryCheckLabel = el('label', 'auto-check');
        const reentryCheck = document.createElement('input');
        reentryCheck.type = 'checkbox';
        reentryCheckLabel.append(reentryCheck, el('span', null, '손절 체결 시 감시 (수면/실시간)'));
        reentryHead.append(reentryCheckLabel);

        const reentryGrid = el('div', 'auto-grid-2');
        const reentryOffsetInput = document.createElement('input');
        reentryOffsetInput.type = 'number';
        reentryOffsetInput.step = 'any';
        reentryOffsetInput.min = '0';

        const reentryUnitSelect = document.createElement('select');
        for (const [val, label] of [['USD', '$'], ['PCT', '%']]) {
            const opt = el('option', null, label);
            opt.value = val;
            reentryUnitSelect.append(opt);
        }

        const reentryBasisSelect = document.createElement('select');
        for (const b of ['LAST', 'MARK']) {
            const opt = el('option', null, b);
            opt.value = b;
            reentryBasisSelect.append(opt);
        }

        const reentryMaxInput = document.createElement('input');
        reentryMaxInput.type = 'number';
        reentryMaxInput.step = '1';
        reentryMaxInput.min = '1';
        reentryMaxInput.max = '20';

        reentryGrid.append(
            mkField('회귀폭', reentryOffsetInput),
            mkField('단위', reentryUnitSelect),
            mkField('기준가격', reentryBasisSelect),
            mkField('최대횟수', reentryMaxInput, '회'),
        );

        const reentryFoot = el('div', 'auto-card-head');
        const reentryStatusText = el('span', 'auto-hint', '');
        const reentryOnlyBetterLabel = el('label', 'auto-check');
        const reentryOnlyBetterCheck = document.createElement('input');
        reentryOnlyBetterCheck.type = 'checkbox';
        reentryOnlyBetterLabel.append(reentryOnlyBetterCheck, el('span', null, '유리한 가격만'));
        reentryFoot.append(reentryStatusText, reentryOnlyBetterLabel);
        reentryCard.append(reentryHead, reentryGrid, reentryFoot);

        // 3. 독립 자동 물타기 (Trailing DCA) 카드
        const dcaCard = el('div', 'auto-card');
        const dcaHead = el('div', 'auto-card-head');
        dcaHead.append(el('span', 'auto-title', '3) 자동 물타기 (독립 · Peak 꺾임)'));
        const dcaCheckLabel = el('label', 'auto-check');
        const dcaCheck = document.createElement('input');
        dcaCheck.type = 'checkbox';
        dcaCheckLabel.append(dcaCheck, el('span', null, '선택 심볼 ON (단독 적용)'));
        dcaHead.append(dcaCheckLabel);

        const dcaActiveBar = el('div', 'auto-active-bar');
        dcaActiveBar.hidden = true;

        const dcaSimGrid = el('div', 'auto-grid-2');
        const dcaSimQtyInput = document.createElement('input');
        dcaSimQtyInput.type = 'number';
        dcaSimQtyInput.step = 'any';
        dcaSimQtyInput.min = '0';
        const dcaSimUnitSpan = el('span', 'auto-field-unit', 'BTC');
        const dcaSimQtyField = el('label', 'auto-field');
        dcaSimQtyField.append(el('span', 'auto-field-label', '가정 수량'), dcaSimQtyInput, dcaSimUnitSpan);

        const dcaSimDirSelect = document.createElement('select');
        for (const [val, label] of [['SHORT', 'SHORT'], ['LONG', 'LONG']]) {
            const opt = el('option', null, label);
            opt.value = val;
            dcaSimDirSelect.append(opt);
        }
        dcaSimGrid.append(
            dcaSimQtyField,
            mkField('가정 방향', dcaSimDirSelect),
        );

        const dcaTopGrid = el('div', 'auto-grid-2');
        const dcaGapInput = document.createElement('input');
        dcaGapInput.type = 'number';
        dcaGapInput.step = 'any';
        dcaGapInput.min = '0';

        const dcaGapUnitSelect = document.createElement('select');
        for (const [val, label] of [['USD', '$'], ['PCT', '%']]) {
            const opt = el('option', null, label);
            opt.value = val;
            dcaGapUnitSelect.append(opt);
        }
        const dcaGapField = el('label', 'auto-field');
        dcaGapField.append(el('span', 'auto-field-label', '역행 갭'), dcaGapInput, dcaGapUnitSelect);

        const dcaQtyPctInput = document.createElement('input');
        dcaQtyPctInput.type = 'number';
        dcaQtyPctInput.step = '10';
        dcaQtyPctInput.min = '1';
        dcaQtyPctInput.max = '500';

        dcaTopGrid.append(
            dcaGapField,
            mkField('물타기 수량', dcaQtyPctInput, '%'),
        );

        const dcaSubGrid = el('div', 'auto-grid-3');
        const dcaOffsetInput = document.createElement('input');
        dcaOffsetInput.type = 'number';
        dcaOffsetInput.step = 'any';
        dcaOffsetInput.min = '0';

        const dcaUnitSelect = document.createElement('select');
        for (const [val, label] of [['USD', '$'], ['PCT', '%']]) {
            const opt = el('option', null, label);
            opt.value = val;
            dcaUnitSelect.append(opt);
        }
        const dcaOffsetField = el('label', 'auto-field');
        dcaOffsetField.append(el('span', 'auto-field-label', '회귀'), dcaOffsetInput, dcaUnitSelect);

        const dcaBasisSelect = document.createElement('select');
        for (const b of ['LAST', 'MARK']) {
            const opt = el('option', null, b);
            opt.value = b;
            dcaBasisSelect.append(opt);
        }

        const dcaMaxInput = document.createElement('input');
        dcaMaxInput.type = 'number';
        dcaMaxInput.step = '1';
        dcaMaxInput.min = '1';
        dcaMaxInput.max = '10';

        dcaSubGrid.append(
            dcaOffsetField,
            mkField('기준', dcaBasisSelect),
            mkField('최대', dcaMaxInput, '회'),
        );

        const dcaStatusText = el('div', 'auto-hint', '');
        const dcaScheduleText = el('div', 'auto-hint', '');
        const dcaWarnBox = el('div', 'auto-danger-banner', '');
        dcaWarnBox.hidden = true;
        dcaCard.append(dcaHead, dcaActiveBar, dcaSimGrid, dcaTopGrid, dcaSubGrid, dcaStatusText, dcaScheduleText, dcaWarnBox);

        const footerNote = el('div', 'auto-hint', '');
        rootBox.append(guardStrip.root, posCard, tpCard, slCard, dcaCard, reentryCard, footerNote);

        const loadInputsForSelected = () => {
            const rule = ruleForKey(state.autoSelectedKey);
            const isBtc = autoGroupForSymbol(state.autoSelectedKey) === 'BTC';
            const fallbackUnit = isBtc ? 'USD' : 'PCT';
            const fallbackGap = isBtc ? '400' : '1';
            const fallbackOffset = isBtc ? '100' : '0.3';
            autoTpCheck.checked = Boolean(rule.autoTp);
            tpExceededChaseCheck.checked = Boolean(rule.tpExceededChase);
            tpUnitSelect.value = rule.tpUnit || 'USD';
            tpDeltaInput.value = rule.tpDelta;
            dcaCheck.checked = Boolean(rule.dcaEnabled);
            dcaGapInput.value = rule.dcaGap ?? fallbackGap;
            dcaGapUnitSelect.value = rule.dcaGapUnit || fallbackUnit;
            dcaQtyPctInput.value = rule.dcaQtyPct ?? '100';
            dcaUnitSelect.value = rule.dcaUnit || fallbackUnit;
            dcaOffsetInput.value = rule.dcaOffset ?? fallbackOffset;
            dcaBasisSelect.value = rule.dcaBasis || 'LAST';
            dcaMaxInput.value = rule.dcaMaxCount ?? '4';
            reentryCheck.checked = Boolean(rule.reentryEnabled);
            reentryUnitSelect.value = rule.reentryUnit || fallbackUnit;
            reentryOffsetInput.value = rule.reentryOffset ?? fallbackOffset;
            reentryBasisSelect.value = rule.reentryBasis || 'LAST';
            reentryMaxInput.value = rule.reentryMaxCount ?? '3';
            reentryOnlyBetterCheck.checked = rule.reentryOnlyBetter !== false;
            slWatchCheck.checked = Boolean(rule.slEnabled);
            slLossInput.value = rule.slLoss;
            slPctInput.value = rule.slPct;
            slBasisSelect.value = rule.slBasis;
            slCooldownInput.value = rule.slCooldown;
            const simPref = simPrefsForSymbol(state.autoSelectedKey);
            dcaSimQtyInput.value = simPref.qty;
            dcaSimDirSelect.value = simPref.direction;
        };

        let lastAutoSlResyncAt = 0;

        const bindDeferredNumberInput = (
            input,
            field,
            { allowZero = false, min = null, max = null, integer = false, label = field, syncers = [] } = {},
        ) => {
            const commitValue = ({ silentInvalid = false, keepRawValue = false } = {}) => {
                const raw = String(input.value ?? '').trim();
                const prev = ruleForKey(state.autoSelectedKey)[field];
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
                    syncAutoView();
                    renderData();
                    return false;
                }
                const normalized = integer ? String(Math.floor(num)) : raw;
                if (!keepRawValue) input.value = normalized;
                if (String(prev ?? '') === normalized) {
                    syncAutoView();
                    return true;
                }
                updateRule(state.autoSelectedKey, { [field]: normalized });
                syncAutoView();
                for (const fn of syncers) fn();
                return true;
            };
            bindIdleAutoCommit(input, {
                onInput: () => syncAutoView(),
                onCommit: ({ fromTimer }) => commitValue({ silentInvalid: fromTimer, keepRawValue: fromTimer }),
                onEscape: () => {
                    const saved = ruleForKey(state.autoSelectedKey)[field];
                    input.value = saved !== undefined ? String(saved) : '';
                    syncAutoView();
                },
            });
        };

        posSelect.addEventListener('change', () => {
            state.autoSelectedKey = posSelect.value;
            savePrefs();
            loadInputsForSelected();
            syncAutoView();
            const nextSym = String(state.autoSelectedKey || '').split(':')[0];
            if (nextSym && !state.autoSnapshot?.marketMeta?.[nextSym]) {
                refreshAutoSnapshot({ silent: true, keepMessage: true });
            }
        });
        autoTpCheck.addEventListener('change', async () => {
            updateRule(state.autoSelectedKey, { autoTp: autoTpCheck.checked });
            syncAutoView();
            await syncAutoTpConfig();
            if (autoTpCheck.checked) {
                state.message = '자동 익절 감시(웹소켓)를 켰습니다';
                setTimeout(() => refreshAutoSnapshot({ silent: true, keepMessage: true }), 800);
            }
        });
        bindDeferredNumberInput(tpDeltaInput, 'tpDelta', {
            allowZero: false,
            label: '익절 목표가 폭',
            syncers: [syncAutoTpConfig],
        });
        tpUnitSelect.addEventListener('change', () => {
            updateRule(state.autoSelectedKey, { tpUnit: tpUnitSelect.value });
            syncAutoTpConfig();
            syncAutoView();
        });
        tpExceededChaseCheck.addEventListener('change', async () => {
            updateRule(state.autoSelectedKey, { tpExceededChase: tpExceededChaseCheck.checked });
            syncAutoView();
            await syncAutoTpConfig();
        });
        slWatchCheck.addEventListener('change', async () => {
            updateRule(state.autoSelectedKey, { slEnabled: slWatchCheck.checked });
            syncAutoView();
            await syncAutoSlConfig();
            await syncAutoDcaConfig();
            await syncAutoReentryConfig();
            if (slWatchCheck.checked) {
                state.message = 'PnL 분할 손절 감시(웹소켓)를 켰습니다';
                setTimeout(() => refreshAutoSnapshot({ silent: true, keepMessage: true }), 800);
            }
        });
        bindDeferredNumberInput(slLossInput, 'slLoss', {
            allowZero: false,
            label: '손절 손실금액',
            syncers: [syncAutoSlConfig, syncAutoDcaConfig, syncAutoReentryConfig],
        });
        bindDeferredNumberInput(slPctInput, 'slPct', {
            allowZero: false,
            min: 1,
            max: 100,
            label: '손절 1회 청산 비율',
            syncers: [syncAutoSlConfig, syncAutoReentryConfig],
        });
        slBasisSelect.addEventListener('change', () => {
            updateRule(state.autoSelectedKey, { slBasis: slBasisSelect.value });
            syncAutoSlConfig();
            syncAutoView();
        });
        bindDeferredNumberInput(slCooldownInput, 'slCooldown', {
            allowZero: true,
            integer: true,
            min: 0,
            max: 3600,
            label: '손절 쿨다운',
            syncers: [syncAutoSlConfig],
        });
        dcaCheck.addEventListener('change', async () => {
            updateRule(state.autoSelectedKey, { dcaEnabled: dcaCheck.checked });
            syncAutoView();
            await syncAutoDcaConfig();
            if (dcaCheck.checked) {
                const sym = String(state.autoSelectedKey || '').split(':')[0];
                state.message = `${sym} 단독 자동 물타기(Peak 꺾임 추격) 감시를 켰습니다`;
                setTimeout(() => refreshAutoSnapshot({ silent: true, keepMessage: true }), 800);
            }
        });
        bindDeferredNumberInput(dcaGapInput, 'dcaGap', {
            allowZero: false,
            label: '물타기 역행 갭',
            syncers: [syncAutoDcaConfig],
        });
        dcaSimQtyInput.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') {
                event.preventDefault();
                dcaSimQtyInput.blur();
            }
        });
        dcaSimQtyInput.addEventListener('input', () => {
            updateSimPrefs(state.autoSelectedKey, { qty: dcaSimQtyInput.value });
            syncAutoView();
        });
        dcaSimQtyInput.addEventListener('change', () => {
            updateSimPrefs(state.autoSelectedKey, { qty: String(dcaSimQtyInput.value ?? '').trim() });
            savePrefs();
            syncAutoView();
        });
        dcaSimDirSelect.addEventListener('change', () => {
            updateSimPrefs(state.autoSelectedKey, { direction: dcaSimDirSelect.value });
            savePrefs();
            syncAutoView();
        });
        dcaGapUnitSelect.addEventListener('change', () => {
            updateRule(state.autoSelectedKey, { dcaGapUnit: dcaGapUnitSelect.value });
            syncAutoDcaConfig();
            syncAutoView();
        });
        bindDeferredNumberInput(dcaQtyPctInput, 'dcaQtyPct', {
            allowZero: false,
            min: 1,
            max: 500,
            label: '물타기 수량 비율',
            syncers: [syncAutoDcaConfig],
        });
        bindDeferredNumberInput(dcaOffsetInput, 'dcaOffset', {
            allowZero: true,
            min: 0,
            label: '물타기 회귀폭',
            syncers: [syncAutoDcaConfig],
        });
        dcaUnitSelect.addEventListener('change', () => {
            updateRule(state.autoSelectedKey, { dcaUnit: dcaUnitSelect.value });
            syncAutoDcaConfig();
            syncAutoView();
        });
        dcaBasisSelect.addEventListener('change', () => {
            updateRule(state.autoSelectedKey, { dcaBasis: dcaBasisSelect.value });
            syncAutoDcaConfig();
            syncAutoView();
        });
        bindDeferredNumberInput(dcaMaxInput, 'dcaMaxCount', {
            allowZero: false,
            integer: true,
            min: 1,
            max: 10,
            label: '물타기 최대횟수',
            syncers: [syncAutoDcaConfig],
        });
        reentryCheck.addEventListener('change', async () => {
            updateRule(state.autoSelectedKey, { reentryEnabled: reentryCheck.checked });
            syncAutoView();
            await syncAutoReentryConfig();
            if (reentryCheck.checked) {
                state.message = Number(ruleForKey(state.autoSelectedKey).slPct) >= 100
                    ? '손절 100% 설정에서는 회귀 재진입이 비활성화됩니다'
                    : '손절 후 회귀 재진입 감시(웹소켓)를 켰습니다';
                setTimeout(() => refreshAutoSnapshot({ silent: true, keepMessage: true }), 800);
            }
        });
        reentryOnlyBetterCheck.addEventListener('change', async () => {
            updateRule(state.autoSelectedKey, { reentryOnlyBetter: reentryOnlyBetterCheck.checked });
            syncAutoView();
            await syncAutoReentryConfig();
        });
        bindDeferredNumberInput(reentryOffsetInput, 'reentryOffset', {
            allowZero: true,
            min: 0,
            label: '재진입 회귀폭',
            syncers: [syncAutoReentryConfig],
        });
        reentryUnitSelect.addEventListener('change', () => {
            updateRule(state.autoSelectedKey, { reentryUnit: reentryUnitSelect.value });
            syncAutoReentryConfig();
            syncAutoView();
        });
        reentryBasisSelect.addEventListener('change', () => {
            updateRule(state.autoSelectedKey, { reentryBasis: reentryBasisSelect.value });
            syncAutoReentryConfig();
            syncAutoView();
        });
        bindDeferredNumberInput(reentryMaxInput, 'reentryMaxCount', {
            allowZero: false,
            integer: true,
            min: 1,
            max: 20,
            label: '재진입 최대횟수',
            syncers: [syncAutoReentryConfig],
        });

        const readDraftNumbers = () => ({
            tpDelta: tpDeltaInput.value,
            slLoss: slLossInput.value,
            slPct: slPctInput.value,
            slCooldown: slCooldownInput.value,
            dcaGap: dcaGapInput.value,
            dcaQtyPct: dcaQtyPctInput.value,
            dcaOffset: dcaOffsetInput.value,
            dcaMaxCount: dcaMaxInput.value,
            dcaSimQty: dcaSimQtyInput.value,
            dcaSimDirection: dcaSimDirSelect.value,
            reentryOffset: reentryOffsetInput.value,
            reentryMaxCount: reentryMaxInput.value,
        });

        loadInputsForSelected();
        autoView = {
            loadInputsForSelected,
            readDraftNumbers,
            root: rootBox,
            guardStrip,
            posSelect,
            dirBadge,
            activeCountBadge,
            qtyVal,
            entryVal,
            pnlVal,
            ordersList,
            tpOpLabel,
            tpTargetText,
            tpHint,
            tpBtn,
            slLossInput,
            slStatusText,
            slTriggerText,
            slBtn,
            canResyncAutoSl: () => {
                if (Date.now() - lastAutoSlResyncAt < 5_000) return false;
                lastAutoSlResyncAt = Date.now();
                return true;
            },
            dcaActiveBar,
            dcaSimGrid,
            dcaSimQtyInput,
            dcaSimUnitSpan,
            dcaSimDirSelect,
            dcaStatusText,
            dcaScheduleText,
            dcaWarnBox,
            reentryStatusText,
            footerNote,
        };
        return rootBox;
    }

    function syncAutoView() {
        if (!autoView) return;
        if (state.autoSnapshot?.guard) state.globalGuard = state.autoSnapshot.guard;
        const candidates = autoKeyCandidates();
        const prevValue = state.autoSelectedKey;
        const activeDcaList = enabledDcaSymbols();
        autoView.posSelect.textContent = '';
        let activeRuleCount = 0;
        if (candidates.size === 0) {
            const standby = [...standbyEntryKeys()];
            for (const entry of activeDcaList) {
                const k = `${entry.symbol}:ANY`;
                if (!standby.includes(k)) standby.push(k);
            }
            if (!standby.includes(state.autoSelectedKey)) state.autoSelectedKey = standby[0];
            autoView.posSelect.disabled = false;
            for (const key of standby) {
                const rule = ruleForKey(key);
                const flags = [];
                if (rule.autoTp) flags.push('TP');
                if (rule.slEnabled) flags.push('SL');
                if (rule.reentryEnabled && Number(rule.slPct) < 100) flags.push('RE');
                if (rule.dcaEnabled) flags.push('DCA');
                if (flags.length) activeRuleCount += 1;
                const sym = key.split(':')[0];
                const flagLabel = flags.length ? ` [${flags.join('/')}:ON]` : '';
                const opt = el('option', null, `신규진입 대기 · ${sym} (롱/숏)${flagLabel}`);
                opt.value = key;
                if (key === state.autoSelectedKey) opt.selected = true;
                autoView.posSelect.append(opt);
            }
        } else {
            autoView.posSelect.disabled = false;
            const extraStandby = extraStandbyKeys(candidates);
            const allSelectableKeys = [...candidates.keys(), ...extraStandby];
            if (!allSelectableKeys.includes(state.autoSelectedKey)) {
                state.autoSelectedKey = allSelectableKeys[0];
            }
            for (const [key, pos] of candidates.entries()) {
                const rule = ruleForKey(key);
                const flags = [];
                if (rule.autoTp) flags.push('TP');
                if (rule.slEnabled) flags.push('SL');
                if (rule.reentryEnabled && Number(rule.slPct) < 100) flags.push('RE');
                if (rule.dcaEnabled) flags.push('DCA');
                if (flags.length) activeRuleCount += 1;
                const [sym, pSide] = key.split(':');
                const sideText = pSide === 'BOTH' ? '' : ` ${pSide}`;
                const flagLabel = flags.length ? ` [${flags.join('/')}:ON]` : '';
                const opt = el('option', pos.direction === 'LONG' ? 'long' : 'short', `${sym}${sideText} · ${formatQuantity(pos.sizeAbs)}${flagLabel}`);
                opt.value = key;
                if (key === state.autoSelectedKey) opt.selected = true;
                autoView.posSelect.append(opt);
            }
            for (const key of extraStandby) {
                const rule = ruleForKey(key);
                const flags = [];
                if (rule.autoTp) flags.push('TP');
                if (rule.slEnabled) flags.push('SL');
                if (rule.reentryEnabled && Number(rule.slPct) < 100) flags.push('RE');
                if (rule.dcaEnabled) flags.push('DCA');
                if (flags.length) activeRuleCount += 1;
                const sym = key.split(':')[0];
                const flagLabel = flags.length ? ` [${flags.join('/')}:ON]` : '';
                const opt = el('option', null, `신규진입 대기 · ${sym} (롱/숏)${flagLabel}`);
                opt.value = key;
                if (key === state.autoSelectedKey) opt.selected = true;
                autoView.posSelect.append(opt);
            }
        }

        if (state.autoSelectedKey !== prevValue) {
            autoView.loadInputsForSelected?.();
        }
        const activePos = candidates.get(state.autoSelectedKey) || null;
        const committedRule = ruleForKey(state.autoSelectedKey);
        const rule = {
            ...committedRule,
            ...(autoView.readDraftNumbers?.() || {}),
        };
        const guardTargetSym = activePos?.symbol || String(state.autoSelectedKey || state.symbol || '').split(':')[0] || null;
        const guardTargetDir = activePos?.direction || rule.dcaSimDirection || simPrefsForSymbol(guardTargetSym).direction;
        syncGlobalGuardStrip(autoView.guardStrip, state.autoSnapshot?.guard || state.globalGuard, {
            symbol: guardTargetSym,
            direction: guardTargetDir,
        });
        autoView.posSelect.className = activePos
            ? `auto-select wide ${activePos.direction === 'LONG' ? 'long' : 'short'}`
            : 'auto-select wide';

        autoView.activeCountBadge.hidden = activeRuleCount === 0;
        autoView.activeCountBadge.textContent = `자동 ${activeRuleCount}건`;
        autoView.activeCountBadge.className = `auto-badge ${activeRuleCount > 0 ? 'on' : ''}`;

        const slStatus = state.autoSnapshot?.autoSlStatus;
        if (activePos) {
            autoView.tpBtn.disabled = state.busy || state.needKey;
            autoView.slBtn.disabled = state.busy || state.needKey;
            autoView.dirBadge.textContent = activePos.direction;
            autoView.dirBadge.className = `auto-badge ${activePos.direction === 'LONG' ? 'long' : 'short'}`;
            const baseline = slStatus?.baselines?.[activePos.key]?.baselineQty;
            autoView.qtyVal.textContent = baseline && baseline !== activePos.sizeAbs
                ? `${formatQuantity(activePos.sizeAbs)} (기준 ${formatQuantity(baseline)})`
                : formatQuantity(activePos.sizeAbs);
            autoView.qtyVal.className = `auto-metric-val ${activePos.direction === 'LONG' ? 'long' : 'short'}`;
            autoView.entryVal.textContent = formatPrice(activePos.entryPrice, activePos.priceDecimals);

            const pnlRaw = rule.slBasis === 'LAST' ? activePos.unrealizedPnlLast : activePos.unrealizedPnlMark;
            const pnlNum = Number(pnlRaw);
            if (pnlRaw !== null && Number.isFinite(pnlNum)) {
                autoView.pnlVal.textContent = `${pnlNum >= 0 ? '+' : ''}${pnlNum.toFixed(2)} $`;
                autoView.pnlVal.className = `auto-metric-val ${pnlNum >= 0 ? 'long' : 'short'}`;
            } else {
                autoView.pnlVal.textContent = '-';
                autoView.pnlVal.className = 'auto-metric-val';
            }

            const unit = rule.tpUnit || 'USD';
            autoView.tpOpLabel.textContent = activePos.direction === 'LONG' ? '진입가 +' : '진입가 -';
            const deltaNum = Number(rule.tpDelta);
            const entryNum = Number(activePos.entryPrice);
            if (Number.isFinite(entryNum) && Number.isFinite(deltaNum) && deltaNum >= 0) {
                const diff = unit === 'PCT' ? (entryNum * deltaNum) / 100 : deltaNum;
                const target = activePos.direction === 'LONG' ? entryNum + diff : entryNum - diff;
                const dec = activePos.priceDecimals ?? 2;
                autoView.tpTargetText.textContent = '';
                autoView.tpTargetText.append(
                    document.createTextNode('목표가: '),
                    el('span', 'tok-pos', target.toFixed(dec)),
                );
            } else {
                autoView.tpTargetText.textContent = '목표가: -';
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
            const backendRule = slStatus?.resolvedRules?.[activePos.key];
            const editingSlLoss = shadow.activeElement === autoView.slLossInput || String(rule.slLoss ?? '') !== String(committedRule.slLoss ?? '');
            const slMismatch = !editingSlLoss
                && backendRule?.slLoss
                && String(backendRule.slLoss) !== String(committedRule.slLoss ?? '');
            if (slMismatch && autoView.canResyncAutoSl?.()) {
                syncAutoSlConfig().then(() => refreshAutoSnapshot({ silent: true, keepMessage: true }));
            }
            const slPendingTag = editingSlLoss
                ? ' (미저장)'
                : (slMismatch ? ` (백엔드:${backendRule.slLoss}$→재동기화)` : '');
            if (activeSl) {
                setRichText(autoView.slStatusText, `손절 Chase 중: ${activeSl.origQty} @ ${activeSl.price}`);
            } else if (cooldownUntil && cooldownUntil > Date.now()) {
                const remainSec = Math.ceil((cooldownUntil - Date.now()) / 1000);
                setRichText(autoView.slStatusText, `체결 후 쿨다운 ${remainSec}초 대기중`);
            } else {
                setRichText(
                    autoView.slStatusText,
                    `1회 손절: ${sliceText} (${sliceNote}) · 기준: ${rule.slBasis} ≤ -${rule.slLoss || 0}$${slPendingTag}`,
                );
            }

            autoView.ordersList.textContent = '';
            if (activePos.managedOrders?.length) {
                autoView.ordersList.hidden = false;
                for (const o of activePos.managedOrders) {
                    const cid = String(o.clientOrderId || '');
                    const tag = cid.startsWith('chs-tp-')
                        ? 'TP'
                        : cid.startsWith('chs-sl-')
                            ? 'SL'
                            : cid.startsWith('chs-dca-')
                                ? 'DCA'
                                : 'RE';
                    autoView.ordersList.append(
                        setRichText(
                            el('div'),
                            `관리중[${tag}] ${o.side} ${formatQuantity(o.origQty)} @ ${formatPrice(o.price, activePos.priceDecimals)} (${o.timeInForce})`,
                        ),
                    );
                }
            } else {
                autoView.ordersList.hidden = true;
            }
            const tpStatus = state.autoSnapshot?.autoTpStatus;
            const tpChase = tpStatus?.activeChaseOrders?.[activePos.key];
            const tpWait = tpStatus?.exceededWaits?.[activePos.key];
            if (tpChase) {
                setRichText(autoView.tpHint, `익절 Chase 중: ${tpChase.origQty} @ ${tpChase.price}`);
                autoView.tpHint.hidden = false;
            } else if (tpWait) {
                const modeLabel = tpWait.chaseOnReturn ? 'Chase 청산' : '지정가 복귀';
                setRichText(
                    autoView.tpHint,
                    `목표가(${tpWait.targetPrice}) 초과 대기중 · LAST ${tpWait.lastPrice || '-'} → 복귀 시 ${modeLabel}`,
                );
                autoView.tpHint.hidden = false;
            } else {
                autoView.tpHint.textContent = '';
                autoView.tpHint.hidden = true;
            }
        } else {
            autoView.tpOpLabel.textContent = '진입가 ±';
            autoView.tpBtn.disabled = true;
            autoView.slBtn.disabled = true;
            autoView.dirBadge.textContent = '미보유';
            autoView.dirBadge.className = 'auto-badge';
            autoView.qtyVal.textContent = '-';
            autoView.qtyVal.className = 'auto-metric-val';
            autoView.entryVal.textContent = '-';
            autoView.pnlVal.textContent = '-';
            autoView.pnlVal.className = 'auto-metric-val';
            autoView.tpTargetText.textContent = '목표가: 포지션 없음';
            autoView.tpHint.textContent = '포지션 진입 시 자동 계산됩니다';
            autoView.tpHint.hidden = false;
            const slSym = String(state.autoSelectedKey || '').split(':')[0];
            const slGroup = autoGroupForSymbol(slSym);
            const backendGlobalSl = slStatus?.globalSlLosses?.[slGroup];
            const editingSlLoss = shadow.activeElement === autoView.slLossInput || String(rule.slLoss ?? '') !== String(committedRule.slLoss ?? '');
            const slMismatch = !editingSlLoss
                && backendGlobalSl
                && String(backendGlobalSl) !== String(committedRule.slLoss ?? '');
            if (slMismatch && autoView.canResyncAutoSl?.()) {
                syncAutoSlConfig().then(() => refreshAutoSnapshot({ silent: true, keepMessage: true }));
            }
            const slPendingTag = editingSlLoss
                ? ' (미저장)'
                : (slMismatch ? ` (백엔드:${backendGlobalSl}$→재동기화)` : '');
            setRichText(autoView.slStatusText, `대기 규칙: 손실 ≥ ${rule.slLoss || 0}$${slPendingTag} 시 ${rule.slPct}% (${rule.slBasis})`);
            autoView.ordersList.textContent = '';
            autoView.ordersList.hidden = true;
        }

        const trig = slStatus?.lastTrigger;
        if (trig?.symbol) {
            autoView.slTriggerText.hidden = false;
            setRichText(
                autoView.slTriggerText,
                `최근 발동: ${trig.symbol} ${trig.basis} ${trig.refPrice} (진입 ${trig.entryPrice}) · PnL ${trig.pnl}$ ≤ -${trig.slLoss}$`,
            );
        } else {
            autoView.slTriggerText.hidden = true;
        }

        const modeText = state.autoPositionMode === 'HEDGE'
            ? '양방향(Hedge)'
            : state.autoPositionMode === 'ONE_WAY'
                ? '단방향(One-Way)'
                : '-';
        const tpStatus = state.autoSnapshot?.autoTpStatus;
        const dcaStatus = state.autoSnapshot?.autoDcaStatus;
        const reentryStatus = state.autoSnapshot?.autoReentryStatus;
        const fullSlMode = Number(rule.slPct) >= 100;
        const doneKey = activePos ? activePos.key : state.autoSelectedKey;

        // 3) 독립 자동 물타기 활성 목록 바 + 상태·예상선·손절 충돌 배너
        autoView.dcaActiveBar.textContent = '';
        if (activeDcaList.length > 0) {
            autoView.dcaActiveBar.hidden = false;
            autoView.dcaActiveBar.append(el('span', 'auto-active-label', '현재 ON:'));
            const selectedSym = String(state.autoSelectedKey || '').split(':')[0];
            for (const item of activeDcaList) {
                const chip = el('span', `auto-active-chip${item.symbol === selectedSym ? ' current' : ''}`);
                const jumpBtn = el('button', 'auto-active-chip-jump', `${item.symbol} (${item.gapText}/${item.maxCount}회)`);
                jumpBtn.type = 'button';
                jumpBtn.addEventListener('click', () => {
                    const liveMatch = [...candidates.values()].find((p) => p.symbol === item.symbol);
                    state.autoSelectedKey = liveMatch ? liveMatch.key : `${item.symbol}:ANY`;
                    savePrefs();
                    autoView?.loadInputsForSelected?.();
                    syncAutoView();
                    if (!state.autoSnapshot?.marketMeta?.[item.symbol]) {
                        refreshAutoSnapshot({ silent: true, keepMessage: true });
                    }
                });
                const offBtn = el('button', 'auto-active-chip-off', 'x');
                offBtn.type = 'button';
                offBtn.title = `${item.symbol} 자동 물타기 끄기`;
                offBtn.addEventListener('click', async () => {
                    for (const k of Object.keys(state.autoRules)) {
                        if (!isGlobalRuleKey(k) && k.split(':')[0] === item.symbol && state.autoRules[k]) {
                            state.autoRules[k] = { ...state.autoRules[k], dcaEnabled: false };
                        }
                    }
                    state.autoRules[`${item.symbol}:ANY`] = {
                        ...ruleForKey(`${item.symbol}:ANY`),
                        dcaEnabled: false,
                    };
                    savePrefs();
                    autoView?.loadInputsForSelected?.();
                    syncAutoView();
                    await syncAutoDcaConfig();
                    state.message = `${item.symbol} 자동 물타기를 껐습니다`;
                    renderData();
                });
                chip.append(jumpBtn, offBtn);
                autoView.dcaActiveBar.append(chip);
            }
            const clearBtn = el('button', 'auto-active-clear', '전체 끄기');
            clearBtn.type = 'button';
            clearBtn.addEventListener('click', async () => {
                for (const k of Object.keys(state.autoRules)) {
                    if (!isGlobalRuleKey(k) && state.autoRules[k]) {
                        state.autoRules[k] = { ...state.autoRules[k], dcaEnabled: false };
                    }
                }
                savePrefs();
                autoView?.loadInputsForSelected?.();
                syncAutoView();
                await syncAutoDcaConfig();
                state.message = '모든 심볼 자동 물타기를 껐습니다';
                renderData();
            });
            autoView.dcaActiveBar.append(clearBtn);
        } else {
            autoView.dcaActiveBar.hidden = true;
        }

        const isBtcSelected = autoGroupForSymbol(doneKey.split(':')[0]) === 'BTC';
        const dcaGap = rule.dcaGap ?? (isBtcSelected ? '400' : '1');
        const dcaGapUnit = rule.dcaGapUnit || (isBtcSelected ? 'USD' : 'PCT');
        const dcaGapSign = dcaGapUnit === 'PCT' ? '%' : '$';
        const dcaUnitSign = (rule.dcaUnit || (isBtcSelected ? 'USD' : 'PCT')) === 'PCT' ? '%' : '$';
        const dcaState = dcaStatus?.states?.[doneKey] || null;
        const dcaDoneCount = Number(dcaState?.count || 0);
        const dcaMaxCount = Math.max(1, Math.min(10, Math.floor(Number(rule.dcaMaxCount) || 4)));
        const dcaQtyPct = rule.dcaQtyPct ?? '100';
        const activeDca = activePos ? dcaStatus?.activeOrders?.[activePos.key] : null;
        const dcaDiag = activePos ? dcaStatus?.diag?.[activePos.key] : null;
        const renderDcaSchedulePreview = (sim, { showAssumeTag = false, hasRealPrice = true } = {}) => {
            if (!sim?.steps?.length) {
                autoView.dcaScheduleText.hidden = true;
                autoView.dcaScheduleText.textContent = '';
                autoView.dcaWarnBox.hidden = true;
                autoView.dcaWarnBox.textContent = '';
                return;
            }
            const prefix = showAssumeTag ? '예상선(가정): ' : '예상선: ';
            const formatStep = (s) => (hasRealPrice ? `${s.price}(-${s.lossText}$)` : `${s.stepNum}차(-${s.lossText}$)`);
            autoView.dcaScheduleText.hidden = false;
            autoView.dcaScheduleText.className = 'auto-hint';
            if (sim.slCollision) {
                const cutIdx = sim.steps.findIndex((s) => s.stepNum >= sim.slCollision.stepNum);
                const reachable = cutIdx > 0 ? sim.steps.slice(0, cutIdx) : [];
                const blocked = cutIdx >= 0 ? sim.steps.slice(cutIdx) : [];
                autoView.dcaScheduleText.textContent = '';
                const reachText = reachable.length
                    ? `${prefix}${reachable.map(formatStep).join(' → ')}`
                    : `${prefix}진입 가능 회차 없음`;
                const reachSpan = el('span');
                setRichText(reachSpan, reachText);
                autoView.dcaScheduleText.append(reachSpan);
                if (blocked.length) {
                    const blockedText = blocked
                        .map((s) => (hasRealPrice ? `${s.stepNum}차 ${s.price}(-${s.lossText}$)` : `${s.stepNum}차(-${s.lossText}$)`))
                        .join(' → ');
                    autoView.dcaScheduleText.append(
                        document.createTextNode(' · '),
                        el('span', 'auto-schedule-blocked', `손절 후 미도달: ${blockedText}`),
                    );
                }
                const possibleCount = sim.slCollision.stepNum - 1;
                const possibleNote = possibleCount > 0
                    ? `${possibleCount}회까지만 가능`
                    : '1차 전 손절로 실행 불가';
                autoView.dcaWarnBox.hidden = false;
                autoView.dcaWarnBox.textContent = `[위험] 손절(-${sim.slCollision.slLossText}$) 충돌: ${sim.slCollision.stepNum}차(-${sim.slCollision.lossText}$) 도달 전 손절 발동 → ${possibleNote}`;
            } else {
                const pathText = sim.steps.map(formatStep).join(' → ');
                setRichText(autoView.dcaScheduleText, `${prefix}${pathText}`);
                autoView.dcaWarnBox.hidden = true;
                autoView.dcaWarnBox.textContent = '';
            }
        };

        if (activePos) {
            autoView.dcaSimGrid.hidden = true;
            const sim = previewDcaSchedule({
                currentSize: activePos.sizeAbs,
                entryPrice: activePos.entryPrice,
                direction: activePos.direction,
                lastDcaPrice: dcaState?.lastDcaPrice || null,
                completedCount: dcaDoneCount,
                maxCount: dcaMaxCount,
                gap: dcaGap,
                gapUnit: dcaGapUnit,
                qtyPct: dcaQtyPct,
                stepSize: activePos.stepSize,
                minQty: activePos.minQty,
                stepDecimals: activePos.stepDecimals,
                priceDecimals: activePos.priceDecimals,
                slEnabled: Boolean(rule.slEnabled),
                slLoss: rule.slLoss,
            });
            const baseAsset = String(activePos.symbol).replace(/(USDT|USDC|BUSD|FDUSD)$/i, '') || activePos.symbol;
            const countSummary = `진행 ${sim.doneCount}/${sim.maxCount}회(남음 ${sim.remainingCount}회)`;
            const finalUsdTag = sim.finalQty
                ? formatFinalUsdTag(sim.finalQty, sim.finalAvgPrice || activePos.lastPrice || activePos.entryPrice, state.autoSnapshot?.guard || state.globalGuard)
                : '';
            const finalAvgTag = sim.finalAvgPrice ? ` · 평단 ${sim.finalAvgPrice}` : '';
            const finalSummary = sim.finalQty ? `완주 시 ${sim.finalQty} ${baseAsset}${finalUsdTag ? ` (${finalUsdTag})` : ''}${finalAvgTag}` : '';
            const nextStep = sim.steps[0];
            const nextText = nextStep ? `다음 ${nextStep.price}(-${nextStep.lossText}$)` : `갭 ${dcaGap}${dcaGapSign}`;
            if (activeDca) {
                setRichText(
                    autoView.dcaStatusText,
                    `${countSummary} · Chase ${activeDca.origQty} @ ${activeDca.price}${finalSummary ? ` · ${finalSummary}` : ''}`,
                );
            } else if (rule.dcaEnabled) {
                const extra = (dcaDiag?.action === 'ARMED' || dcaDiag?.action === 'BLOCKED_ENTRY_PRICE' || dcaDiag?.action === 'BLOCKED_LAST_DCA')
                    ? ` · Peak ${dcaDiag.peakPrice || '-'}→${dcaDiag.triggerPrice || '-'}${dcaDiag.reason ? ` (${dcaDiag.reason})` : ''}`
                    : (dcaDiag?.action === 'MAX_REACHED' ? ' · 최대횟수 완료' : ` · ${nextText}`);
                setRichText(
                    autoView.dcaStatusText,
                    `${countSummary}${extra}${finalSummary ? ` · ${finalSummary}` : ''}`,
                );
            } else {
                setRichText(
                    autoView.dcaStatusText,
                    `OFF · ${countSummary} · ${nextText}${finalSummary ? ` · ${finalSummary}` : ''}`,
                );
            }
            renderDcaSchedulePreview(sim, { showAssumeTag: false, hasRealPrice: true });
        } else {
            const sym = String(state.autoSelectedKey || '').split(':')[0] || '';
            const baseAsset = sym.replace(/(USDT|USDC|BUSD|FDUSD)$/i, '') || sym;
            autoView.dcaSimGrid.hidden = false;
            autoView.dcaSimUnitSpan.textContent = baseAsset || '';
            const simPref = simPrefsForSymbol(sym);
            if (shadow.activeElement !== autoView.dcaSimQtyInput) {
                autoView.dcaSimQtyInput.value = simPref.qty;
            }
            autoView.dcaSimDirSelect.value = simPref.direction;

            const simQty = String(rule.dcaSimQty ?? simPref.qty ?? '').trim();
            const simDir = rule.dcaSimDirection || simPref.direction;
            const simMeta = state.autoSnapshot?.marketMeta?.[sym] || null;
            const hasRealPrice = Boolean(simMeta?.lastPrice);
            const sim = (simQty && (hasRealPrice || dcaGapUnit === 'USD'))
                ? previewDcaSchedule({
                    currentSize: simQty,
                    entryPrice: simMeta?.lastPrice || '1000000',
                    direction: simDir,
                    completedCount: 0,
                    maxCount: dcaMaxCount,
                    gap: dcaGap,
                    gapUnit: dcaGapUnit,
                    qtyPct: dcaQtyPct,
                    stepSize: simMeta?.stepSize || null,
                    minQty: simMeta?.minQty || null,
                    stepDecimals: simMeta?.stepDecimals ?? null,
                    priceDecimals: simMeta?.priceDecimals ?? 1,
                    slEnabled: Boolean(rule.slEnabled),
                    slLoss: rule.slLoss,
                })
                : null;

            if (sim?.finalQty) {
                const priceTag = hasRealPrice ? ` @ ${simMeta.lastPrice}` : '';
                const finalUsdTag = hasRealPrice
                    ? formatFinalUsdTag(sim.finalQty, sim.finalAvgPrice || simMeta.lastPrice, state.autoSnapshot?.guard || state.globalGuard)
                    : '';
                const finalAvgTag = hasRealPrice && sim.finalAvgPrice ? ` · 평단 ${sim.finalAvgPrice}` : '';
                setRichText(
                    autoView.dcaStatusText,
                    `가정(${simDir} ${simQty} ${baseAsset}${priceTag}) · 0/${dcaMaxCount}회 · 갭 ${dcaGap}${dcaGapSign} · 완주 시 ${sim.finalQty} ${baseAsset}${finalUsdTag ? ` (${finalUsdTag})` : ''}${finalAvgTag}`,
                );
                renderDcaSchedulePreview(sim, { showAssumeTag: true, hasRealPrice });
            } else {
                setRichText(
                    autoView.dcaStatusText,
                    `대기 0/${dcaMaxCount}회(남음 ${dcaMaxCount}회) · 갭 ${dcaGap}${dcaGapSign}마다 ${dcaQtyPct}%씩 · Peak±${rule.dcaOffset || 0}${dcaUnitSign} (${baseAsset})`,
                );
                if (!hasRealPrice && dcaGapUnit === 'PCT' && Number(simQty) > 0) {
                    autoView.dcaScheduleText.hidden = false;
                    autoView.dcaScheduleText.className = 'auto-hint';
                    autoView.dcaScheduleText.textContent = '예상선(가정): 현재가 조회 중...';
                } else {
                    autoView.dcaScheduleText.hidden = true;
                    autoView.dcaScheduleText.textContent = '';
                }
                autoView.dcaWarnBox.hidden = true;
                autoView.dcaWarnBox.textContent = '';
            }
        }

        // 4) 손절 물량 회귀 재진입 상태 표시
        const unitSign = (rule.reentryUnit || 'USD') === 'PCT' ? '%' : '$';
        const doneCount = Number(reentryStatus?.cycleCounts?.[doneKey] || 0);
        const maxCount = Number(reentryStatus ? (rule.reentryMaxCount || 3) : (rule.reentryMaxCount || 3));
        const activeRe = activePos ? reentryStatus?.activeOrders?.[activePos.key] : null;
        const waitingSlots = activePos ? (reentryStatus?.slots?.[activePos.key] || []) : [];
        const diag = activePos ? reentryStatus?.diag?.[activePos.key] : null;
        if (fullSlMode) {
            setRichText(autoView.reentryStatusText, '100% 전량 손절 설정으로 비활성');
        } else if (activeRe) {
            setRichText(
                autoView.reentryStatusText,
                `재진입 Chase 중: ${activeRe.origQty} @ ${activeRe.price} (손절가 ${activeRe.slPrice || '-'})`,
            );
        } else if (waitingSlots.length > 0) {
            const firstSlot = waitingSlots[0];
            const dirOp = activePos.direction === 'SHORT' ? '≤' : '≥';
            const targetPart = diag?.triggerPrice ? ` → 발동 ${dirOp} ${diag.triggerPrice}` : '';
            const pricePart = diag?.refPrice ? ` (현재 ${diag.basis || (rule.reentryBasis || 'LAST')} ${diag.refPrice})` : '';
            const reasonPart = diag?.action === 'BLOCKED_ENTRY_PRICE'
                ? ' · 평단 이하 보류'
                : (diag?.reason && !['WAIT', 'TRIGGER'].includes(diag.action) ? ` · ${diag.reason}` : '');
            setRichText(
                autoView.reentryStatusText,
                `대기 ${waitingSlots.length}건 · Peak ${firstSlot.peakPrice}${targetPart}${pricePart}${reasonPart} · 수량 ${firstSlot.qty} (${doneCount}/${maxCount}회)`,
            );
        } else if (activePos) {
            const onlyText = rule.reentryOnlyBetter !== false ? '유리한가격만' : '자유';
            setRichText(
                autoView.reentryStatusText,
                `손절 시 ${rule.reentryBasis || 'LAST'} Peak ± ${rule.reentryOffset || 0}${unitSign} (${onlyText} · ${doneCount}/${maxCount}회)`,
            );
        } else {
            setRichText(
                autoView.reentryStatusText,
                `대기 규칙: 손절 시 ${rule.reentryBasis || 'LAST'} Peak ± ${rule.reentryOffset || 0}${unitSign} (최대 ${maxCount}회)`,
            );
        }

        const slParts = [];
        if (tpStatus?.activeCount > 0 || Object.keys(tpStatus?.exceededWaits || {}).length > 0 || Object.keys(tpStatus?.activeChaseOrders || {}).length > 0) {
            slParts.push(`자동TP WS ${tpStatus.privateStream?.state || 'DOWN'}`);
        }
        if (slStatus?.activeCount > 0) {
            slParts.push(`손절WS ${slStatus.streams?.market?.state || 'DOWN'}`);
        }
        if (reentryStatus?.activeCount > 0 || reentryStatus?.waitingCount > 0) {
            slParts.push(`재진입WS ${reentryStatus.streams?.market?.state || 'DOWN'}`);
        }
        if (dcaStatus?.activeCount > 0 || rule.dcaEnabled) {
            slParts.push(`물타기WS ${dcaStatus?.streams?.market?.state || 'DOWN'}`);
        }
        const wsText = slParts.length ? ` · ${slParts.join(' / ')}` : '';
        const notices = [tpStatus?.lastStatus, dcaStatus?.lastStatus, reentryStatus?.lastStatus, slStatus?.lastStatus]
            .filter((item) => item?.message);
        notices.sort((a, b) => (b.at || 0) - (a.at || 0));
        const latestNotice = notices[0]?.message;
        const lastSlMsg = latestNotice ? ` · 최근: ${latestNotice}` : '';
        setRichText(
            autoView.footerNote,
            `계정 모드: ${modeText} · 보고 있는 탭: ${state.symbol ?? '-'}${wsText}${lastSlMsg}`,
        );
    }

    function candleTargetSymbol() {
        if (state.candleSymbol === '__CURRENT__') return state.symbol || 'BTCUSDC';
        if (state.candleSymbol === '__CUSTOM__') {
            const raw = state.candleCustomSymbol.trim().toUpperCase();
            return /^[A-Z0-9]{4,20}$/.test(raw) ? raw : 'BTCUSDC';
        }
        return state.candleSymbol || 'BTCUSDC';
    }

    async function refreshCandles({ silent = false } = {}) {
        if (!activeCandleView()) return;
        const symbol = candleTargetSymbol();
        if (!silent) {
            state.candleLoading = true;
            renderData();
        }
        const response = await send({ kind: 'CANDLES', symbol, interval: state.candleInterval });
        if (!activeCandleView()) return;
        state.candleLoading = false;
        if (response.kind === 'CANDLES') {
            state.candleData = response;
            if (response.chaseStatus) state.candleChaseStatus = response.chaseStatus;
            if (state.transientErrorMessage && state.message === state.transientErrorMessage) {
                state.message = '';
                state.transientErrorMessage = null;
            }
            const list = response.candles || [];
            if (list.length && !list.some((c) => c.openTime === state.candleSelectedTime)) {
                state.candleSelectedTime = list[list.length - 1].openTime;
            }
        } else if (response?.message) {
            state.transientErrorMessage = response.message;
            state.message = response.message;
        }
        renderData();
    }

    function svgEl(tag, attrs = {}) {
        const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
        for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
        return node;
    }

    function formatCandleTime(ms) {
        const d = new Date(ms);
        const hh = String(d.getHours()).padStart(2, '0');
        const mm = String(d.getMinutes()).padStart(2, '0');
        return `${hh}:${mm}`;
    }

    function buildCandleView() {
        state.candleSvgSignature = '';
        const rootBox = el('div', 'candle-wrap');

        // 상단 선택 바
        const topCard = el('div', 'auto-card');
        const topRow = el('div', 'auto-inline');

        const symSelect = el('select', 'auto-select');
        for (const [val, label] of [
            ['BTCUSDC', 'BTCUSDC'],
            ['BTCUSDT', 'BTCUSDT'],
            ['__CURRENT__', '현재 화면 심볼'],
            ['__CUSTOM__', '직접입력'],
        ]) {
            const opt = el('option', null, label);
            opt.value = val;
            symSelect.append(opt);
        }
        symSelect.value = state.candleSymbol;

        const customInput = el('input', 'auto-input num');
        customInput.type = 'text';
        customInput.placeholder = '예: ETHUSDC';
        customInput.value = state.candleCustomSymbol;
        customInput.hidden = state.candleSymbol !== '__CUSTOM__';

        const intSelect = el('select', 'auto-select');
        for (const [val, label] of [['1m', '1m (20개)'], ['5m', '5m'], ['15m', '15m']]) {
            const opt = el('option', null, label);
            opt.value = val;
            intSelect.append(opt);
        }
        intSelect.value = state.candleInterval;

        const stepPrevBtn = el('button', 'auto-btn', '◀');
        stepPrevBtn.type = 'button';
        stepPrevBtn.title = '이전 봉 선택';
        const prevBtn = el('button', 'auto-btn', '최근 마감봉');
        prevBtn.type = 'button';
        const stepNextBtn = el('button', 'auto-btn', '▶');
        stepNextBtn.type = 'button';
        stepNextBtn.title = '다음 봉 선택';

        topRow.append(symSelect, customInput, intSelect, stepPrevBtn, prevBtn, stepNextBtn);
        topCard.append(topRow);

        // 차트 카드
        const chartCard = el('div', 'auto-card');
        const chartHead = el('div', 'auto-card-head');
        const chartTitle = el('span', 'auto-title', '최근 20개 캔들 (클릭해 기준 봉 선택)');
        const pickedLabel = el('span', 'auto-hint', '선택: -');
        chartHead.append(chartTitle, pickedLabel);

        const svg = svgEl('svg', { viewBox: '0 0 460 168', class: 'candle-svg' });
        const statsBar = el('div', 'candle-stats');
        const highEl = el('span');
        const lowEl = el('span');
        const bookEl = el('span');
        statsBar.append(highEl, lowEl, bookEl);
        chartCard.append(chartHead, svg, statsBar);

        // 입력 및 주문 카드
        const orderCard = el('div', 'auto-card');
        const inputGrid = el('div', 'auto-grid-2');

        const offsetInput = document.createElement('input');
        offsetInput.type = 'number';
        offsetInput.step = 'any';
        offsetInput.value = state.candleOffset;

        const qtyInput = document.createElement('input');
        qtyInput.type = 'number';
        qtyInput.step = 'any';
        qtyInput.min = '0';
        qtyInput.value = state.candleQty;

        const offsetBox = el('label', 'auto-field');
        offsetBox.append(el('span', 'auto-field-label', '오프셋 (xx$)'), offsetInput, el('span', 'auto-field-unit', '$'));
        const qtyBox = el('label', 'auto-field');
        qtyBox.append(el('span', 'auto-field-label', '주문 수량'), qtyInput);
        inputGrid.append(offsetBox, qtyBox);

        const actions = el('div', 'candle-actions');
        const longBtn = el('button', 'candle-order-btn long');
        longBtn.type = 'button';
        const longTitle = el('span', 'title', 'LONG GTX (저가 - xx$)');
        const longPrice = el('span', 'price', '-');
        const longWarn = el('span', 'warn-tag', '');
        longBtn.append(longTitle, longPrice, longWarn);

        const shortBtn = el('button', 'candle-order-btn short');
        shortBtn.type = 'button';
        const shortTitle = el('span', 'title', 'SHORT GTX (고가 + xx$)');
        const shortPrice = el('span', 'price', '-');
        const shortWarn = el('span', 'warn-tag', '');
        shortBtn.append(shortTitle, shortPrice, shortWarn);

        actions.append(longBtn, shortBtn);

        const chaseActions = el('div', 'candle-actions');
        const longChaseBtn = el('button', 'candle-order-btn long chase-long');
        longChaseBtn.type = 'button';
        const longChaseTitle = el('span', 'title', 'LONG 즉시 Chase (Maker)');
        const longChaseSub = el('span', 'sub', '최우선 매수호가 진입 · 체결까지 추격');
        longChaseBtn.append(longChaseTitle, longChaseSub);

        const shortChaseBtn = el('button', 'candle-order-btn short chase-short');
        shortChaseBtn.type = 'button';
        const shortChaseTitle = el('span', 'title', 'SHORT 즉시 Chase (Maker)');
        const shortChaseSub = el('span', 'sub', '최우선 매도호가 진입 · 체결까지 추격');
        shortChaseBtn.append(shortChaseTitle, shortChaseSub);
        chaseActions.append(longChaseBtn, shortChaseBtn);

        const chaseList = el('div', 'candle-chase-list');
        chaseList.hidden = true;

        orderCard.append(inputGrid, actions, chaseActions, chaseList);

        rootBox.append(topCard, chartCard, orderCard);

        symSelect.addEventListener('change', () => {
            state.candleSymbol = symSelect.value;
            customInput.hidden = state.candleSymbol !== '__CUSTOM__';
            state.candleSelectedTime = null;
            clearCandleChaseConfirm();
            savePrefs();
            syncCandleStreamSubscription();
            refreshCandles();
        });
        customInput.addEventListener('change', () => {
            state.candleCustomSymbol = customInput.value.trim().toUpperCase();
            state.candleSelectedTime = null;
            clearCandleChaseConfirm();
            savePrefs();
            syncCandleStreamSubscription();
            refreshCandles();
        });
        intSelect.addEventListener('change', () => {
            state.candleInterval = intSelect.value;
            state.candleSelectedTime = null;
            clearCandleChaseConfirm();
            savePrefs();
            syncCandleStreamSubscription();
            refreshCandles();
        });
        const stepCandle = (delta) => {
            const list = state.candleData?.symbol === candleTargetSymbol() ? (state.candleData?.candles || []) : [];
            if (!list.length) return;
            const curIdx = list.findIndex((c) => c.openTime === state.candleSelectedTime);
            const baseIdx = curIdx >= 0 ? curIdx : list.length - 1;
            const nextIdx = Math.max(0, Math.min(list.length - 1, baseIdx + delta));
            state.candleSelectedTime = list[nextIdx].openTime;
            syncCandleView();
        };
        const candleAtPointer = (event) => {
            const list = state.candleData?.symbol === candleTargetSymbol() ? (state.candleData?.candles || []) : [];
            if (!list.length) return null;
            const rect = svg.getBoundingClientRect();
            if (!rect.width) return null;
            const svgX = ((event.clientX - rect.left) / rect.width) * 460;
            const padL = 8;
            const plotW = 460 - 16;
            const step = plotW / list.length;
            const idx = Math.max(0, Math.min(list.length - 1, Math.floor((svgX - padL) / step)));
            return list[idx] || null;
        };
        svg.addEventListener('pointerdown', (event) => {
            if (event.button !== 0) return;
            const picked = candleAtPointer(event);
            if (!picked) return;
            state.candleSelectedTime = picked.openTime;
            syncCandleView();
        });
        svg.addEventListener('pointermove', (event) => {
            const hovered = candleAtPointer(event);
            const nextHover = hovered ? hovered.openTime : null;
            if (nextHover !== state.candleHoverTime) {
                state.candleHoverTime = nextHover;
                syncCandleView();
            }
        });
        svg.addEventListener('pointerleave', () => {
            if (state.candleHoverTime !== null) {
                state.candleHoverTime = null;
                syncCandleView();
            }
        });

        stepPrevBtn.addEventListener('click', () => stepCandle(-1));
        stepNextBtn.addEventListener('click', () => stepCandle(1));
        prevBtn.addEventListener('click', () => {
            const list = state.candleData?.candles || [];
            if (list.length) {
                state.candleSelectedTime = list[list.length - 1].openTime;
                syncCandleView();
            }
        });
        offsetInput.addEventListener('input', () => {
            state.candleOffset = offsetInput.value;
            savePrefs();
            syncCandleView();
        });
        qtyInput.addEventListener('input', () => {
            state.candleQty = qtyInput.value;
            savePrefs();
        });
        const selectedCandle = () => {
            const sym = candleTargetSymbol();
            const list = state.candleData?.symbol === sym ? (state.candleData?.candles || []) : [];
            if (!list.length) return null;
            return list.find((c) => c.openTime === state.candleSelectedTime) || list[list.length - 1];
        };

        const submitCandleOrder = async ({ direction, chase }) => {
            if (state.busy || state.needKey) return;
            const sym = candleTargetSymbol();
            const candle = selectedCandle();
            if (!chase && !candle) {
                state.message = '먼저 캔들 데이터를 불러와 기준 봉을 선택하세요';
                renderData();
                return;
            }
            if (!chase) {
                const list = state.candleData?.symbol === sym ? (state.candleData?.candles || []) : [];
                const maxP = list.length ? Math.max(...list.map((c) => Number(c.high))) : NaN;
                const minP = list.length ? Math.min(...list.map((c) => Number(c.low))) : NaN;
                const isH = Number(candle.high) >= maxP;
                const isL = Number(candle.low) <= minP;
                if (direction === 'LONG' && isH && !isL) return;
                if (direction === 'SHORT' && isL && !isH) return;
            }
            state.busy = true;
            state.message = chase
                ? `${sym} ${direction} 즉시 Maker Chase 주문 전송 중...`
                : `${sym} ${direction} GTX 대기 주문 전송 중...`;
            renderData();
            const response = await send({
                kind: 'CANDLE_ORDER_PLACE',
                symbol: sym,
                direction,
                quantity: state.candleQty,
                candle,
                offset: state.candleOffset || '0',
                chase,
            });
            state.busy = false;
            if (response?.kind === 'NEED_KEY') {
                state.needKey = true;
                state.message = '확장 옵션에서 API 키를 먼저 입력하세요';
            } else {
                state.message = response?.message || '캔들 주문 처리에 실패했습니다';
            }
            if (response?.kind === 'CANDLE_ORDER_PLACED') {
                await refreshCandleChaseStatus();
            }
            renderData();
        };

        const handleChaseButtonClick = (direction) => {
            if (state.busy || state.needKey) return;
            if (candleChaseConfirm?.direction === direction) {
                clearCandleChaseConfirm();
                submitCandleOrder({ direction, chase: true });
                return;
            }
            clearCandleChaseConfirm();
            candleChaseConfirm = {
                direction,
                timer: setTimeout(() => clearCandleChaseConfirm({ rerender: true }), 2000),
            };
            syncCandleView();
        };

        longBtn.addEventListener('click', () => submitCandleOrder({ direction: 'LONG', chase: false }));
        shortBtn.addEventListener('click', () => submitCandleOrder({ direction: 'SHORT', chase: false }));
        longChaseBtn.addEventListener('click', () => handleChaseButtonClick('LONG'));
        shortChaseBtn.addEventListener('click', () => handleChaseButtonClick('SHORT'));

        candleView = {
            loadInputsForSelected,
            root: rootBox,
            chartTitle,
            pickedLabel,
            svg,
            highEl,
            lowEl,
            bookEl,
            longBtn,
            shortBtn,
            longChaseBtn,
            shortChaseBtn,
            longChaseTitle,
            longChaseSub,
            shortChaseTitle,
            shortChaseSub,
            longPrice,
            longWarn,
            shortPrice,
            shortWarn,
            chaseList,
        };
        return rootBox;
    }

    function syncCandleView() {
        if (!candleView) return;
        const symbol = candleTargetSymbol();
        candleView.chartTitle.textContent = `${symbol} 마감 ${state.candleInterval} 봉 20개 · 봉마감 자동갱신`;
        const data = state.candleData;
        const list = data?.symbol === symbol ? (data.candles || []) : [];
        const disabled = state.busy || state.needKey;
        candleView.longChaseBtn.disabled = disabled;
        candleView.shortChaseBtn.disabled = disabled;

        const longArmed = candleChaseConfirm?.direction === 'LONG';
        candleView.longChaseBtn.className = `candle-order-btn long chase-long${longArmed ? ' armed' : ''}`;
        candleView.longChaseTitle.textContent = longArmed ? '한 번 더 클릭하세요 (2초)' : 'LONG 즉시 Chase (Maker)';
        candleView.longChaseSub.textContent = longArmed
            ? '다시 누르면 LONG 즉시 Maker Chase 전송'
            : '최우선 매수호가 진입 · 체결까지 추격';

        const shortArmed = candleChaseConfirm?.direction === 'SHORT';
        candleView.shortChaseBtn.className = `candle-order-btn short chase-short${shortArmed ? ' armed' : ''}`;
        candleView.shortChaseTitle.textContent = shortArmed ? '한 번 더 클릭하세요 (2초)' : 'SHORT 즉시 Chase (Maker)';
        candleView.shortChaseSub.textContent = shortArmed
            ? '다시 누르면 SHORT 즉시 Maker Chase 전송'
            : '최우선 매도호가 진입 · 체결까지 추격';

        const chaseItems = state.candleChaseStatus?.activeChases || [];
        candleView.chaseList.textContent = '';
        if (chaseItems.length || state.candleChaseStatus?.lastStatus?.message) {
            candleView.chaseList.hidden = false;
            for (const item of chaseItems) {
                const row = el('div', 'candle-chase-row');
                const label = setRichText(
                    el('span'),
                    `추격중 ${item.symbol} ${item.direction} ${formatQuantity(item.origQty)} @ ${item.price}`,
                );
                const cancelBtn = el('button', 'auto-btn', '취소');
                cancelBtn.type = 'button';
                cancelBtn.disabled = state.busy;
                cancelBtn.addEventListener('click', async () => {
                    if (state.busy) return;
                    state.busy = true;
                    renderData();
                    const res = await send({ kind: 'CANDLE_CHASE_CANCEL', orderId: item.orderId });
                    state.busy = false;
                    state.message = res?.message || '취소 처리 완료';
                    await refreshCandleChaseStatus();
                    renderData();
                });
                row.append(label, cancelBtn);
                candleView.chaseList.append(row);
            }
            if (!chaseItems.length && state.candleChaseStatus?.lastStatus?.message) {
                candleView.chaseList.append(
                    setRichText(el('div'), `최근: ${state.candleChaseStatus.lastStatus.message}`),
                );
            }
        } else {
            candleView.chaseList.hidden = true;
        }

        if (!list.length) {
            candleView.longBtn.disabled = true;
            candleView.shortBtn.disabled = true;
            state.candleSvgSignature = '';
            candleView.svg.textContent = '';
            candleView.pickedLabel.textContent = state.candleLoading ? '불러오는 중...' : '상단 [새로고침]을 눌러 봉을 불러오세요';
            candleView.highEl.textContent = '고가: -';
            candleView.lowEl.textContent = '저가: -';
            candleView.bookEl.textContent = '시/종: -';
            candleView.longPrice.textContent = '-';
            candleView.shortPrice.textContent = '-';
            candleView.longWarn.textContent = '';
            candleView.shortWarn.textContent = '';
            return;
        }

        const selectedIdxRaw = list.findIndex((c) => c.openTime === state.candleSelectedTime);
        const selectedIdx = selectedIdxRaw >= 0 ? selectedIdxRaw : list.length - 1;
        const selected = list[selectedIdx];
        const hoverIdx = list.findIndex((c) => c.openTime === state.candleHoverTime);
        const dec = data.priceDecimals ?? 2;
        const signature = [
            symbol,
            state.candleInterval,
            list.length,
            selected.openTime,
            state.candleHoverTime ?? '',
            list[0]?.openTime,
            list[list.length - 1]?.openTime,
            list[list.length - 1]?.high,
            list[list.length - 1]?.low,
            list[list.length - 1]?.close,
        ].join('|');

        if (signature !== state.candleSvgSignature) {
            state.candleSvgSignature = signature;
            candleView.svg.textContent = '';

            const lows = list.map((c) => Number(c.low));
            const highs = list.map((c) => Number(c.high));
            const minP = Math.min(...lows);
            const maxP = Math.max(...highs);
            let maxIdx = 0;
            let minIdx = 0;
            for (let i = 0; i < list.length; i += 1) {
                if (highs[i] === maxP) maxIdx = i;
                if (lows[i] === minP) minIdx = i;
            }
            const span = Math.max(maxP - minP, 1e-8);
            const pad = span * 0.14;
            const loBound = minP - pad;
            const hiBound = maxP + pad;

            const w = 460;
            const h = 168;
            const padL = 8;
            const padR = 8;
            const padT = 18;
            const padB = 22;
            const plotW = w - padL - padR;
            const plotH = h - padT - padB;
            const step = plotW / list.length;
            const yOf = (p) => padT + ((hiBound - p) / (hiBound - loBound)) * plotH;

            const yMax = yOf(maxP);
            const yMin = yOf(minP);

            // 조회된 20봉 최고가·최저가 수평 기준선 및 가격 라벨
            candleView.svg.append(svgEl('line', {
                x1: padL,
                y1: yMax.toFixed(1),
                x2: w - padR,
                y2: yMax.toFixed(1),
                stroke: 'rgba(14,203,129,0.55)',
                'stroke-width': 1,
                'stroke-dasharray': '3,3',
            }));
            candleView.svg.append(svgEl('line', {
                x1: padL,
                y1: yMin.toFixed(1),
                x2: w - padR,
                y2: yMin.toFixed(1),
                stroke: 'rgba(246,70,93,0.55)',
                'stroke-width': 1,
                'stroke-dasharray': '3,3',
            }));

            list.forEach((c, idx) => {
                const x = padL + idx * step + step / 2;
                const o = Number(c.open);
                const cl = Number(c.close);
                const hi = Number(c.high);
                const lo = Number(c.low);
                const up = cl >= o;
                const color = up ? '#0ecb81' : '#f6465d';
                const isSel = idx === selectedIdx;
                const isHover = idx === hoverIdx && !isSel;
                const top = yOf(Math.max(o, cl));
                const bot = yOf(Math.min(o, cl));
                const bodyH = Math.max(2, bot - top);

                if (isSel) {
                    candleView.svg.append(svgEl('rect', {
                        x: (padL + idx * step + 1).toFixed(1),
                        y: 2,
                        width: Math.max(4, step - 2).toFixed(1),
                        height: h - 4,
                        rx: 3,
                        fill: 'rgba(240,185,11,0.16)',
                        stroke: '#f0b90b',
                        'stroke-width': 1,
                    }));
                } else if (isHover) {
                    candleView.svg.append(svgEl('rect', {
                        x: (padL + idx * step + 1).toFixed(1),
                        y: 2,
                        width: Math.max(4, step - 2).toFixed(1),
                        height: h - 4,
                        rx: 3,
                        fill: 'rgba(234,236,239,0.08)',
                        stroke: '#5e6673',
                        'stroke-width': 1,
                    }));
                }
                candleView.svg.append(svgEl('line', {
                    x1: x.toFixed(1),
                    y1: yOf(hi).toFixed(1),
                    x2: x.toFixed(1),
                    y2: yOf(lo).toFixed(1),
                    stroke: color,
                    'stroke-width': 1.5,
                }));
                candleView.svg.append(svgEl('rect', {
                    x: (x - 5).toFixed(1),
                    y: top.toFixed(1),
                    width: 10,
                    height: bodyH.toFixed(1),
                    rx: 1,
                    fill: color,
                }));
                if (isSel || (idx % 4 === 0 && Math.abs(idx - selectedIdx) > 1)) {
                    const label = svgEl('text', {
                        x: x.toFixed(1),
                        y: h - 5,
                        'text-anchor': 'middle',
                        'font-size': 10,
                        fill: isSel ? '#f0b90b' : '#848e9c',
                    });
                    label.textContent = formatCandleTime(c.openTime);
                    candleView.svg.append(label);
                }
            });

            // 고점/저점 봉 마커 점 + 선 끝 가격 라벨
            const xMax = padL + maxIdx * step + step / 2;
            const xMin = padL + minIdx * step + step / 2;
            candleView.svg.append(svgEl('circle', {
                cx: xMax.toFixed(1),
                cy: yMax.toFixed(1),
                r: 3.2,
                fill: '#0ecb81',
                stroke: '#0b0e11',
                'stroke-width': 1,
            }));
            const maxCandleTag = svgEl('text', {
                x: xMax.toFixed(1),
                y: Math.max(10, yMax - 5).toFixed(1),
                'text-anchor': 'middle',
                'font-size': 9,
                'font-weight': 700,
                fill: '#0ecb81',
            });
            maxCandleTag.textContent = 'H';
            candleView.svg.append(maxCandleTag);

            candleView.svg.append(svgEl('circle', {
                cx: xMin.toFixed(1),
                cy: yMin.toFixed(1),
                r: 3.2,
                fill: '#f6465d',
                stroke: '#0b0e11',
                'stroke-width': 1,
            }));
            const minCandleTag = svgEl('text', {
                x: xMin.toFixed(1),
                y: Math.min(h - padB - 1, yMin + 11).toFixed(1),
                'text-anchor': 'middle',
                'font-size': 9,
                'font-weight': 700,
                fill: '#f6465d',
            });
            minCandleTag.textContent = 'L';
            candleView.svg.append(minCandleTag);

            const drawEdgePriceTag = (text, yPos, anchorRight, color) => {
                const tagW = Math.max(64, text.length * 6.2 + 8);
                const rx = anchorRight ? w - padR - tagW : padL;
                const ty = Math.max(11, Math.min(h - padB - 2, yPos));
                candleView.svg.append(svgEl('rect', {
                    x: rx.toFixed(1),
                    y: (ty - 10).toFixed(1),
                    width: tagW.toFixed(1),
                    height: 12,
                    rx: 2,
                    fill: 'rgba(11,14,17,0.88)',
                }));
                const t = svgEl('text', {
                    x: (anchorRight ? w - padR - 4 : padL + 4).toFixed(1),
                    y: ty.toFixed(1),
                    'text-anchor': anchorRight ? 'end' : 'start',
                    'font-size': 10,
                    'font-weight': 700,
                    fill: color,
                });
                t.textContent = text;
                candleView.svg.append(t);
            };
            // 고점/저점 봉이 우측에 몰려 있으면 라벨이 겹치지 않도록 반대편(좌측)에 배치한다.
            drawEdgePriceTag(`최고 ${formatPrice(list[maxIdx].high, dec)}`, yMax - 4, maxIdx < 14, '#0ecb81');
            drawEdgePriceTag(`최저 ${formatPrice(list[minIdx].low, dec)}`, yMin + 11, minIdx < 14, '#f6465d');
        }
        const off = Number(state.candleOffset) || 0;
        const selHigh = Number(selected.high);
        const selLow = Number(selected.low);
        const longP = selLow - off;
        const shortP = selHigh + off;

        const hoverCandle = hoverIdx >= 0 ? list[hoverIdx] : null;
        candleView.pickedLabel.textContent = hoverCandle && hoverCandle.openTime !== selected.openTime
            ? `선택: ${formatCandleTime(selected.openTime)} · 미리보기: ${formatCandleTime(hoverCandle.openTime)}`
            : `선택: ${formatCandleTime(selected.openTime)} 봉`;
        candleView.highEl.textContent = '';
        candleView.highEl.append('고 ', el('strong', null, formatPrice(selected.high, dec)));
        candleView.lowEl.textContent = '';
        candleView.lowEl.append('저 ', el('strong', null, formatPrice(selected.low, dec)));
        candleView.bookEl.textContent = '';
        candleView.bookEl.append('시/종 ', el('strong', null, `${formatPrice(selected.open, dec)}/${formatPrice(selected.close, dec)}`));

        candleView.longPrice.textContent = Number.isFinite(longP) ? longP.toFixed(dec) : '-';
        candleView.shortPrice.textContent = Number.isFinite(shortP) ? shortP.toFixed(dec) : '-';

        const maxHighAll = Math.max(...list.map((c) => Number(c.high)));
        const minLowAll = Math.min(...list.map((c) => Number(c.low)));
        const isHighCandle = selHigh >= maxHighAll;
        const isLowCandle = selLow <= minLowAll;
        const lockLong = isHighCandle && !isLowCandle;
        const lockShort = isLowCandle && !isHighCandle;

        candleView.longBtn.disabled = disabled || lockLong;
        candleView.shortBtn.disabled = disabled || lockShort;
        candleView.longWarn.textContent = lockLong ? '고점(H) 봉 — LONG 비활성' : '';
        candleView.shortWarn.textContent = lockShort ? '저점(L) 봉 — SHORT 비활성' : '';
    }

    function formatCountdownMs(ms) {
        const sec = Math.max(0, Math.ceil(Number(ms || 0) / 1000));
        const m = Math.floor(sec / 60);
        const s = sec % 60;
        return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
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
            payload.contextBars = Math.min(500, Math.max(1, Math.round(Number(accumView.volContextBars.value) || 20)));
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

    function buildAccumView() {
        const rootBox = el('div', 'auto-wrap accum-wrap');
        const guardStrip = buildGlobalGuardStrip();
        const makeField = makeAutoField;
        const dirOptions = [['LONG', 'LONG (매수)', 'long'], ['SHORT', 'SHORT (매도)', 'short']];

        // --- 거래량 급증 분할 진입 카드 ---
        const volCard = el('div', 'auto-card');
        const volHead = el('div', 'auto-card-head');
        const volTitle = el('span', 'auto-title', '거래량 급증 분할 진입 (Chase)');
        const volBadge = el('span', 'auto-badge', '대기');
        volHead.append(volTitle, volBadge);

        const volDir = makeSelectBox(dirOptions, 'LONG', 'auto-select wide');

        const volSignalSymbol = el('input');
        volSignalSymbol.type = 'text';
        volSignalSymbol.placeholder = 'BTCUSDT';
        volSignalSymbol.style.textTransform = 'uppercase';
        volSignalSymbol.value = state.symbol?.endsWith('USDC') && state.symbol.length > 4
            ? `${state.symbol.slice(0, -4)}USDT`
            : (state.symbol || 'BTCUSDT');

        const volInterval = makeSelectBox(['1m', '5m', '15m'], '1m');
        const volQty = makeNumInput({ value: '0.02' });
        const volMult = makeNumInput({ value: '2.5', step: '0.1', min: '0.1' });
        const volBaselineBars = makeNumInput({ value: '20', step: '1', min: '1', max: '500' });
        const volContextInterval = makeSelectBox([['OFF', '꺼짐'], ['1m', '1m'], ['5m', '5m'], ['15m', '15m'], ['1h', '1h']], 'OFF');
        const volContextBars = makeNumInput({ value: '20', step: '1', min: '1', max: '500' });
        const volMoveMode = makeSelectBox([['DROP', '음봉'], ['RISE', '양봉'], ['ANY', '무관']], 'DROP');
        const volMoveVal = makeNumInput({ value: '0.1' });
        const volMoveUnit = makeSelectBox([['PCT', '%'], ['USD', '$']], 'PCT');
        const volMinGapVal = makeNumInput({ value: '0' });
        const volMinGapUnit = makeSelectBox([['PCT', '%'], ['USD', '$']], 'PCT');
        const volCooldown = makeNumInput({ value: '0', step: '1', min: '0' });
        const volMaxCount = makeNumInput({ value: '5', step: '1', min: '1', max: '1000' });

        const volLossOnly = el('input');
        volLossOnly.type = 'checkbox';
        const volLossLabel = el('label', 'auto-check');
        volLossLabel.append(volLossOnly, el('span', '', '무포지션 진입 · 손실 시만 물타기'));

        const moveComboWrap = el('div', 'auto-field-combo');
        moveComboWrap.append(volMoveVal, volMoveUnit);

        const minGapComboWrap = el('div', 'auto-field-combo');
        minGapComboWrap.append(volMinGapVal, volMinGapUnit);

        // 1~2줄: 주문 기본·수량
        const volRow1 = el('div', 'auto-grid-2');
        volRow1.append(
            makeField('방향', volDir),
            makeField('신호심볼', volSignalSymbol),
        );

        const volRow2 = el('div', 'auto-grid-2');
        volRow2.append(
            makeField('1회 수량', volQty),
            makeField('최대 횟수', volMaxCount, '회'),
        );

        // 3~4줄: 거래량·캔들 신호
        const volRow3 = el('div', 'auto-grid-3');
        volRow3.append(
            makeField('진입봉', volInterval),
            makeField('거래량 기준', volBaselineBars, '봉'),
            makeField('거래량 배수', volMult, 'x'),
        );

        const volRow4 = el('div', 'auto-grid-2');
        volRow4.append(
            makeField('캔들', volMoveMode),
            makeField('변동폭', moveComboWrap),
        );

        // 5~6줄: 안전장치·간격
        const volRow5 = el('div', 'auto-grid-2');
        volRow5.append(
            makeField('고점추격 방지', volContextInterval),
            makeField('고저점 기준', volContextBars, '봉'),
        );

        const volRow6 = el('div', 'auto-grid-2');
        volRow6.append(
            makeField('재진입 최소 갭', minGapComboWrap),
            makeField('체결 쿨다운', volCooldown, '분'),
        );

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

        const mirrorVolMoveMode = (mode) => (mode === 'DROP' ? 'RISE' : (mode === 'RISE' ? 'DROP' : 'ANY'));

        const volSyncCheck = el('input');
        volSyncCheck.type = 'checkbox';
        const volSyncLabel = el('label', 'auto-check');
        volSyncLabel.append(volSyncCheck, el('span', '', '롱·숏 조건 동일 (음봉↔양봉 제외)'));
        const volSyncRow = el('div', 'auto-inline');
        volSyncRow.append(volSyncLabel);

        const volFoot = el('div', 'auto-card-head');
        const volBtn = el('button', 'auto-btn primary', '거래량 감시 시작');
        volBtn.type = 'button';
        volFoot.append(volLossLabel, volBtn);

        const readVolConfigPayload = () => ({
            symbol: state.symbol,
            signalSymbol: volSignalSymbol.value.trim().toUpperCase(),
            direction: volDir.value,
            interval: volInterval.value,
            contextInterval: volContextInterval.value,
            baselineBars: Math.min(500, Math.max(1, Math.round(Number(volBaselineBars.value) || 20))),
            contextBars: Math.min(500, Math.max(1, Math.round(Number(volContextBars.value) || 20))),
            quantity: Number(volQty.value),
            volumeMultiplier: Number(volMult.value),
            moveMode: volMoveMode.value,
            moveThreshold: volMoveVal.value === '' ? 0.1 : Number(volMoveVal.value),
            moveUnit: volMoveUnit.value,
            minGapVal: volMinGapVal.value === '' ? 0 : Math.max(0, Number(volMinGapVal.value) || 0),
            minGapUnit: volMinGapUnit.value,
            cooldownMinutes: volCooldown.value === '' ? 0 : Math.max(0, Number(volCooldown.value) || 0),
            maxCount: Number(volMaxCount.value),
            lossOnly: volLossOnly.checked,
        });

        let volConfigUpdateSeq = 0;
        const applyVolConfigUpdate = async ({ restoreOnError = true } = {}) => {
            if (!state.symbol) return;
            const payload = readVolConfigPayload();
            const cleanDir = payload.direction === 'SHORT' ? 'SHORT' : 'LONG';
            const oppDir = cleanDir === 'SHORT' ? 'LONG' : 'SHORT';
            const draftKey = `${state.symbol}:${cleanDir}`;
            const mirrorOpposite = Boolean(volSyncCheck.checked);
            const reqSeq = ++volConfigUpdateSeq;
            const res = await send({
                kind: 'VOL_UPDATE_CONFIG',
                config: payload,
                mirrorOpposite,
            });
            if (reqSeq !== volConfigUpdateSeq) return;
            if (res?.kind === 'VOL_CONFIG_UPDATED' && res.status) {
                delete state.accumVolDrafts[draftKey];
                if (mirrorOpposite) delete state.accumVolDrafts[`${state.symbol}:${oppDir}`];
                state.accumSnapshot = {
                    ...(state.accumSnapshot || {}),
                    vol: res.status,
                };
                renderData();
            } else if (res?.kind === 'REJECTED') {
                state.message = res.message || '거래량 설정 반영 실패';
                if (restoreOnError) {
                    const editing = shadow.activeElement?.closest?.('.accum-wrap');
                    if (!editing || editing !== shadow.activeElement) {
                        delete state.accumVolDrafts[draftKey];
                        loadSavedForSymbol(state.symbol, state.accumSnapshot);
                    }
                }
                renderData();
            }
        };

        volBtn.addEventListener('click', async () => {
            if (state.busy || !state.symbol) return;
            const selectedDir = volDir.value === 'SHORT' ? 'SHORT' : 'LONG';
            const oppDir = selectedDir === 'SHORT' ? 'LONG' : 'SHORT';
            const mirrorOpposite = Boolean(volSyncCheck.checked);
            const volSnap = state.accumSnapshot?.vol;
            const activeJob = volSnap?.currentJobs?.[selectedDir]
                || (volSnap?.currentJob?.config?.direction === selectedDir ? volSnap.currentJob : null);
            state.busy = true;
            renderData();
            try {
                if (activeJob) {
                    const res = await send({ kind: 'VOL_STOP', symbol: state.symbol, direction: selectedDir });
                    state.message = res?.status?.lastStatus?.message || res?.message || `${selectedDir} 감시 정지 완료`;
                } else {
                    const res = await send({
                        kind: 'VOL_START',
                        config: readVolConfigPayload(),
                        mirrorOpposite,
                    });
                    if (res?.kind === 'NEED_KEY') state.needKey = true;
                    else if (res?.kind === 'VOL_STARTED') {
                        delete state.accumVolDrafts[`${state.symbol}:${selectedDir}`];
                        if (mirrorOpposite) delete state.accumVolDrafts[`${state.symbol}:${oppDir}`];
                        state.message = `${state.symbol} ${selectedDir} 거래량 급증 감시 시작`;
                    } else state.message = res?.message || `${selectedDir} 감시 시작 실패`;
                }
            } finally {
                state.busy = false;
            }
            await refreshAccumSnapshot({ silent: true });
        });

        volCard.append(volHead, volRow1, volRow2, volRow3, volRow4, volRow5, volRow6, volGauge, volContextLine, volInfo, volStatusLine, volOtherJobs, volSyncRow, volFoot);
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
                volumeMultiplier: volMult.value,
                moveMode: volMoveMode.value,
                moveThreshold: volMoveVal.value,
                moveUnit: volMoveUnit.value,
                minGapVal: volMinGapVal.value,
                minGapUnit: volMinGapUnit.value,
                cooldownMinutes: volCooldown.value,
                maxCount: volMaxCount.value,
                lossOnly: volLossOnly.checked,
            };
            state.accumVolDrafts[`${state.symbol}:${cleanDir}`] = draft;
            if (volSyncCheck.checked) {
                state.accumVolDrafts[`${state.symbol}:${oppDir}`] = {
                    ...draft,
                    moveMode: mirrorVolMoveMode(draft.moveMode),
                };
            }
        };

        const loadVolForDirection = (sym, dir, snapshot) => {
            const cleanDir = dir === 'SHORT' ? 'SHORT' : 'LONG';
            volSyncCheck.checked = Boolean(sym && state.accumVolSyncBySymbol?.[sym]);
            const draft = sym ? state.accumVolDrafts[`${sym}:${cleanDir}`] : null;
            const volJobCfg = draft
                || snapshot?.vol?.currentJobs?.[cleanDir]?.config
                || snapshot?.vol?.savedConfigsByDir?.[cleanDir]
                || null;
            const defaultSigSym = sym && sym.endsWith('USDC') && sym.length > 4
                ? `${sym.slice(0, -4)}USDT`
                : (sym || 'BTCUSDT');
            if (volJobCfg) {
                volSignalSymbol.value = volJobCfg.signalSymbol || defaultSigSym;
                volInterval.value = volJobCfg.interval || '1m';
                volContextInterval.value = volJobCfg.contextInterval || 'OFF';
                if (draft) {
                    volBaselineBars.value = volJobCfg.baselineBars ?? '20';
                    volContextBars.value = volJobCfg.contextBars ?? volJobCfg.baselineBars ?? '20';
                    volQty.value = volJobCfg.quantity;
                    volMult.value = volJobCfg.volumeMultiplier;
                    volMoveVal.value = volJobCfg.moveThreshold;
                    volMinGapVal.value = volJobCfg.minGapVal ?? '0';
                    volCooldown.value = volJobCfg.cooldownMinutes ?? '0';
                    volMaxCount.value = volJobCfg.maxCount;
                } else {
                    const baseBars = volJobCfg.baselineBars >= 1 ? volJobCfg.baselineBars : 20;
                    const ctxBars = volJobCfg.contextBars >= 1 ? volJobCfg.contextBars : baseBars;
                    volBaselineBars.value = String(baseBars);
                    volContextBars.value = String(ctxBars);
                    if (volJobCfg.quantity > 0) volQty.value = String(volJobCfg.quantity);
                    if (volJobCfg.volumeMultiplier > 0) volMult.value = String(volJobCfg.volumeMultiplier);
                    if (volJobCfg.moveThreshold >= 0) volMoveVal.value = String(volJobCfg.moveThreshold);
                    volMinGapVal.value = String(volJobCfg.minGapVal >= 0 ? volJobCfg.minGapVal : 0);
                    volCooldown.value = String(volJobCfg.cooldownMinutes >= 0 ? volJobCfg.cooldownMinutes : 0);
                    if (volJobCfg.maxCount >= 1) volMaxCount.value = String(volJobCfg.maxCount);
                }
                volMoveMode.value = volJobCfg.moveMode || (cleanDir === 'SHORT' ? 'RISE' : 'DROP');
                volMoveUnit.value = volJobCfg.moveUnit || 'PCT';
                volMinGapUnit.value = volJobCfg.minGapUnit || 'PCT';
                volLossOnly.checked = Boolean(volJobCfg.lossOnly);
            } else {
                volSignalSymbol.value = defaultSigSym;
                volContextInterval.value = 'OFF';
                volBaselineBars.value = '20';
                volContextBars.value = '20';
                volMoveMode.value = cleanDir === 'SHORT' ? 'RISE' : 'DROP';
                volMoveVal.value = '0.1';
                volMinGapVal.value = '0';
                volMinGapUnit.value = 'PCT';
                volCooldown.value = '0';
                volLossOnly.checked = false;
            }
        };

        volSyncCheck.addEventListener('change', () => {
            if (!state.symbol) return;
            state.accumVolSyncBySymbol[state.symbol] = Boolean(volSyncCheck.checked);
            savePrefs();
            saveVolDraft();
            syncAccumView();
            if (volSyncCheck.checked) {
                void applyVolConfigUpdate({ restoreOnError: false });
            }
        });
        volDir.addEventListener('change', () => {
            if (state.symbol) state.accumVolSelectedDir[state.symbol] = volDir.value;
            loadVolForDirection(state.symbol, volDir.value, state.accumSnapshot);
            syncAccumView();
            if (volContextInterval.value !== 'OFF') refreshAccumSnapshot({ silent: true });
        });
        volSignalSymbol.addEventListener('blur', () => {
            volSignalSymbol.value = volSignalSymbol.value.trim().toUpperCase();
        });
        for (const ctrl of [volInterval, volContextInterval, volMoveMode, volMoveUnit, volMinGapUnit, volLossOnly]) {
            ctrl.addEventListener('change', () => {
                saveVolDraft();
                syncAccumView();
                void applyVolConfigUpdate();
                if (ctrl === volContextInterval && volContextInterval.value !== 'OFF') {
                    refreshAccumSnapshot({ silent: true });
                }
            });
        }
        for (const ctrl of [volSignalSymbol, volBaselineBars, volContextBars, volQty, volMult, volMoveVal, volMinGapVal, volCooldown, volMaxCount]) {
            bindIdleAutoCommit(ctrl, {
                onInput: () => {
                    saveVolDraft();
                    syncAccumView();
                },
                onCommit: ({ fromTimer }) => {
                    saveVolDraft();
                    syncAccumView();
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

        accumView = {
            root: rootBox,
            guardStrip,
            volBadge,
            volDir,
            volSignalSymbol,
            volInterval,
            volContextInterval,
            volBaselineBars,
            volContextBars,
            volQty,
            volMult,
            volMoveMode,
            volMoveVal,
            volMoveUnit,
            volMinGapVal,
            volMinGapUnit,
            volCooldown,
            volMaxCount,
            volLossOnly,
            volSyncCheck,
            volGauge,
            volGaugeText,
            volGaugeFill,
            volGaugeCond,
            volContextLine,
            volInfo,
            volStatusLine,
            volOtherJobs,
            volBtn,
            loadSavedForSymbol,
        };
        return rootBox;
    }

    function syncAccumView() {
        if (!accumView) return;
        const snap = state.accumSnapshot;
        if (snap?.guard) state.globalGuard = snap.guard;
        const selectedDir = accumView.volDir.value === 'SHORT' ? 'SHORT' : 'LONG';
        syncGlobalGuardStrip(accumView.guardStrip, snap?.guard || state.globalGuard, {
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
            accumView.volDir,
            accumView.volSignalSymbol,
            accumView.volInterval,
            accumView.volContextInterval,
            accumView.volBaselineBars,
            accumView.volContextBars,
            accumView.volQty,
            accumView.volMult,
            accumView.volMoveMode,
            accumView.volMoveVal,
            accumView.volMoveUnit,
            accumView.volMinGapVal,
            accumView.volMinGapUnit,
            accumView.volCooldown,
            accumView.volMaxCount,
            accumView.volLossOnly,
            accumView.volSyncCheck,
        ]) {
            ctrl.disabled = false;
        }
        accumView.volContextBars.disabled = accumView.volContextInterval.value === 'OFF';
        accumView.volDir.className = `auto-select wide ${selectedDir === 'SHORT' ? 'short' : 'long'}`;

        const formatPriceHint = (value) => {
            const num = Number(value);
            if (!(num > 0)) return '-';
            return trimFractionZeros(num.toFixed(4));
        };

        if (volJob) {
            const cfg = volJob.config;
            const barsCount = cfg.baselineBars || 20;
            const ctxBarsCount = cfg.contextBars || barsCount;
            const bothLabel = longJob && shortJob ? 'L+S ' : '';
            const atMaxCap = !volJob.activeOrder && volJob.executedCount >= cfg.maxCount;
            accumView.volBadge.textContent = volJob.activeOrder
                ? `${bothLabel}${selectedDir} 추격중 ${volJob.executedCount + 1}/${cfg.maxCount}`
                : (atMaxCap
                    ? `${bothLabel}${selectedDir} 상한 ${volJob.executedCount}/${cfg.maxCount} (청산대기)`
                    : `${bothLabel}${selectedDir} 감시중 ${volJob.executedCount}/${cfg.maxCount}`);
            accumView.volBadge.className = `auto-badge ${atMaxCap ? 'warn' : 'on'}`;
            accumView.volBtn.textContent = `${selectedDir} 감시 정지`;
            accumView.volBtn.disabled = state.busy;

            const candle = volJob.liveCandle;
            const base = volJob.baseline;
            const evalInfo = volJob.lastEval;
            if (candle && base?.avgVolume > 0) {
                accumView.volGauge.hidden = false;
                const ratio = evalInfo?.metrics?.volumeRatio ?? (candle.volume / base.avgVolume);
                const fillPct = Math.min(100, Math.round((ratio / Math.max(0.1, cfg.volumeMultiplier)) * 100));
                const movePct = evalInfo?.metrics?.pct ?? 0;
                const moveDiff = evalInfo?.metrics?.diff ?? 0;
                accumView.volGaugeFill.style.width = `${fillPct}%`;
                accumView.volGaugeFill.className = `accum-gauge-fill ${ratio >= cfg.volumeMultiplier ? 'hot' : ''}`;
                const sigLabel = cfg.signalSymbol || cfg.symbol;
                setRichText(
                    accumView.volGaugeText,
                    `[${sigLabel} ${cfg.interval}] 거래량 ${candle.volume.toFixed(1)} / ${barsCount}봉 평균 ${base.avgVolume.toFixed(1)} = ${ratio.toFixed(2)}x (목표 ${cfg.volumeMultiplier}x) · 변동 ${movePct >= 0 ? '+' : ''}${movePct.toFixed(2)}% (${moveDiff >= 0 ? '+' : ''}${moveDiff.toFixed(1)}$)`,
                );
                const condLabel = volJob.activeOrder
                    ? `Chase 주문 중(${cfg.symbol} ${selectedDir}): ${volJob.activeOrder.side} ${volJob.activeOrder.origQty} @ ${volJob.activeOrder.price}`
                    : (evalInfo?.reason || '조건 감시 중');
                setRichText(accumView.volGaugeCond, `상태: ${condLabel}`);
            } else {
                accumView.volGauge.hidden = true;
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
            if (cfg.cooldownMinutes > 0 && volJob.lastFillAt > 0) {
                const remainMs = Math.max(0, volJob.lastFillAt + cfg.cooldownMinutes * 60_000 - Date.now());
                if (remainMs > 0) contextParts.push(`쿨다운 ${formatCountdownMs(remainMs)}`);
            }
            accumView.volContextLine.hidden = contextParts.length === 0;
            if (contextParts.length) {
                setRichText(accumView.volContextLine, contextParts.join(' · '));
            }
            const routeText = cfg.signalSymbol && cfg.signalSymbol !== cfg.symbol
                ? `${cfg.signalSymbol}→${cfg.symbol}`
                : cfg.symbol;
            const perAligned = Number(volJob.alignedQty || 0);
            const plannedTotal = Number((perAligned * cfg.maxCount).toFixed(8));
            const remainTotal = Number((Math.max(0, cfg.maxCount - volJob.executedCount) * perAligned).toFixed(8));
            const refPrice = Number(snap?.symbolPrice || candle?.close || 0);
            const guardObj = snap?.guard || state.globalGuard;
            const finalUsdTag = formatFinalUsdTag(plannedTotal, refPrice, guardObj);
            const guardTags = [
                `평균 ${barsCount}봉`,
                cfg.contextInterval && cfg.contextInterval !== 'OFF' ? `${cfg.contextInterval} ${ctxBarsCount}봉 ${selectedDir === 'LONG' ? '신저점' : '신고점'}` : null,
                cfg.minGapVal > 0 ? `갭 ${cfg.minGapVal}${cfg.minGapUnit === 'USD' ? '$' : '%'}` : null,
                cfg.cooldownMinutes > 0 ? `쿨다운 ${cfg.cooldownMinutes}분` : null,
                cfg.lossOnly ? '무포지션/손실 시만' : '손실 무관',
                '청산 시 초기화',
            ].filter(Boolean).join(' · ');
            setRichText(
                accumView.volInfo,
                `${routeText} ${selectedDir} ${cfg.interval}봉 · 회당 ${volJob.alignedQty} × ${cfg.maxCount}회 · 체결 ${volJob.executedCount}/${cfg.maxCount}회 · 누적 ${volJob.executedQty}/${plannedTotal} (잔여 ${remainTotal}${volJob.lastFillPrice > 0 ? ` · 직전 ${formatPriceHint(volJob.lastFillPrice)}` : ''}${finalUsdTag ? ` · 완주 시 ${finalUsdTag}` : ''}) · ${guardTags}`,
            );
        } else {
            const otherRunningDir = selectedDir === 'LONG' && shortJob ? 'SHORT' : (selectedDir === 'SHORT' && longJob ? 'LONG' : null);
            accumView.volBadge.textContent = otherRunningDir ? `${otherRunningDir} 실행중` : '대기';
            accumView.volBadge.className = otherRunningDir ? 'auto-badge on' : 'auto-badge';
            accumView.volBtn.textContent = `${selectedDir} 감시 시작`;
            accumView.volBtn.disabled = state.busy;
            accumView.volGauge.hidden = true;

            const barsCount = Math.min(500, Math.max(1, Math.round(Number(accumView.volBaselineBars.value) || 20)));
            const ctxBarsCount = Math.min(500, Math.max(1, Math.round(Number(accumView.volContextBars.value) || 20)));
            const ctxInt = accumView.volContextInterval.value || 'OFF';
            const sigPreview = accumView.volSignalSymbol.value.trim().toUpperCase() || state.symbol || 'BTCUSDT';
            const ctxPreview = snap?.volContextPreview;
            if (ctxInt !== 'OFF') {
                accumView.volContextLine.hidden = false;
                if (ctxPreview && ctxPreview.symbol === sigPreview && ctxPreview.interval === ctxInt
                    && (!ctxPreview.requestedBars || ctxPreview.requestedBars === ctxBarsCount)) {
                    const targetLevel = selectedDir === 'LONG' ? ctxPreview.low : ctxPreview.high;
                    const bound = selectedDir === 'LONG' ? '저점 ≤' : '고점 ≥';
                    const pass = ctxPreview.close > 0 && targetLevel > 0
                        ? (selectedDir === 'LONG' ? ctxPreview.close <= targetLevel : ctxPreview.close >= targetLevel)
                        : false;
                    setRichText(
                        accumView.volContextLine,
                        `예상 기준선(${ctxInt} ${ctxPreview.sampleCount}봉 ${bound} ${formatPriceHint(targetLevel)}) · 현재 ${ctxPreview.close ?? '-'} (${pass ? '진입권' : '대기'})`,
                    );
                } else {
                    accumView.volContextLine.textContent = `예상 기준선(${ctxInt} ${ctxBarsCount}봉) 조회 중...`;
                }
            } else {
                accumView.volContextLine.hidden = true;
            }

            const moveText = accumView.volMoveMode.value === 'DROP'
                ? '음봉'
                : (accumView.volMoveMode.value === 'RISE' ? '양봉' : '무관');
            const unitText = accumView.volMoveUnit.value === 'USD' ? '$' : '%';
            const thresholdText = accumView.volMoveVal.value === '' ? '0.1' : accumView.volMoveVal.value;
            const perQty = Math.max(0, Number(accumView.volQty.value) || 0);
            const maxCnt = Math.min(1000, Math.max(1, Math.round(Number(accumView.volMaxCount.value) || 1)));
            const totalQty = Number((perQty * maxCnt).toFixed(8));
            const idlePrice = Number(snap?.symbolPrice || (ctxPreview?.symbol === sigPreview ? ctxPreview.close : 0) || 0);
            const finalUsdTag = formatFinalUsdTag(totalQty, idlePrice, snap?.guard || state.globalGuard);
            const minGapNum = Math.max(0, Number(accumView.volMinGapVal.value) || 0);
            const minGapUnitTxt = accumView.volMinGapUnit.value === 'USD' ? '$' : '%';
            const cdMin = Math.max(0, Number(accumView.volCooldown.value) || 0);
            const extras = [
                ctxInt !== 'OFF' ? `${ctxInt} ${ctxBarsCount}봉 ${selectedDir === 'LONG' ? '저점이탈' : '고점돌파'}` : null,
                minGapNum > 0 ? `갭 ${minGapNum}${minGapUnitTxt}` : null,
                cdMin > 0 ? `쿨다운 ${cdMin}분` : null,
                accumView.volLossOnly.checked ? '무포지션/손실 시만' : '무관',
            ].filter(Boolean).join(' · ');
            setRichText(
                accumView.volInfo,
                `[${sigPreview}] 직전 ${barsCount}봉 평균 × ${accumView.volMult.value || 2.5}배 & ${moveText} ${thresholdText}${unitText} 이상 → ${state.symbol} ${selectedDir} 회당 ${perQty} × ${maxCnt}회 (완주 시 총 ${totalQty}${finalUsdTag ? ` · ${finalUsdTag}` : ''} · ${extras})`,
            );
        }

        const otherVol = (volStatus?.activeJobs || []).filter((j) => j.symbol !== state.symbol || j.direction !== selectedDir);
        accumView.volOtherJobs.hidden = otherVol.length === 0;
        if (otherVol.length) {
            accumView.volOtherJobs.textContent = `함께 감시 중: ${otherVol.map((j) => `${j.symbol} ${j.direction}(${j.executedCount}/${j.config.maxCount})`).join(', ')}`;
        }
        const scopedStatus = volJob?.lastStatusMessage
            || volStatus?.symbolLastStatus?.message
            || volStatus?.lastStatus?.message
            || '';
        accumView.volStatusLine.hidden = !scopedStatus;
        if (scopedStatus) {
            setRichText(accumView.volStatusLine, `최근: ${scopedStatus}`);
        }
    }

    // 바이낸스는 SPA 라 페이지 이동 없이 URL 만 바뀐다. 심볼이 바뀌면
    // 이전 미리보기와 전송 상태를 버려야 다른 심볼에 주문이 나가지 않는다.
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
        syncAutoDcaConfig();
        syncAutoReentryConfig();
        const limits = await send({ kind: 'LIMITS' });
        if (limits?.kind === 'LIMITS' && limits.autoSchema) {
            AUTO_SCHEMA = limits.autoSchema;
            migrateGlobalAutoRules();
        }
        const key = await send({ kind: 'KEY_STATUS' });
        state.needKey = key.kind !== 'READY';
        render();
        watchUrl();
        watchExpectedPnlTable();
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
                    syncAutoView();
                }
            });
        }
        await onSymbolChanged();
    })();
})();
