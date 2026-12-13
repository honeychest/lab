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
    const DEBOUNCE_MS = 500;
    const expectedPnlRowKeys = new WeakMap();
    let expectedPnlRowSequence = 0;

    function sameOrderId(a, b) {
        return String(a) === String(b);
    }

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
        input: {
            side: 'LONG',
            rangePercent: 40,
            levelCount: 9,
            totalNotional: '1000',
            multiplier: '2.0',
            anchorPrice: '',
        },
        tab: 'auto',
        plan: null,
        planId: null,
        digest: null,
        busy: false,
        collapsed: false,
        message: '',
        account: null,
        lastExecution: null,
        // 경계값은 background(core/plan.js)에서 받아 온다. 화면이 따로 갖지 않는다.
        limits: null,
        // 2단 확인 대기 중인 동작. 'place' | 'cancel' | { action: 'chase', order } | null
        // native confirm() 은 크롬이 "추가 대화상자 차단"을 걸면 조용히 false 를
        // 돌려준다. 돈이 나가는 버튼에서 그건 무음 고장이라 패널 안에서 확인받는다.
        confirming: null,
        // 패널 위치. null 이면 CSS 기본 자리(우측 상단). 접은 채로 끌어 옮기면 기억한다.
        position: null,
        // 페이지의 호가를 클릭하면 기준가로 가져올지. 끄면 직접 입력만 받는다.
        pickFromBook: true,
        // 오독 판정용 기준. 클릭해서 읽은 값이 이 근처가 아니면 버린다.
        reference: null,
        // 입력이 바뀌어 표가 아직 최신이 아닌 상태. 표를 지우지 않고 흐리게 둔다.
        stale: false,
        // 키가 없는 상태. 표는 나오지만 전송은 못 한다 — 그걸 화면에 드러낸다.
        needKey: false,
        chaseOrders: [],
        positions: null,
        chaseLoading: false,
        chaseExpandedSymbols: new Set(),
        watches: [],
        watchConnection: {},
        watchSettings: null,
        watchResumePreview: null,
        conditionForm: null,
        settingsOpen: false,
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
    // 입력칸을 다시 그리면 포커스가 빠진다. 그래서 화면을 영역으로 나누고
    // 데이터가 바뀔 때는 입력 영역(boxes.controls)을 건드리지 않는다.
    const boxes = {
        header: document.createElement('div'),
        banner: document.createElement('div'),
        tabs: document.createElement('div'),
        message: document.createElement('div'),
        body: document.createElement('div'),
        controls: document.createElement('div'),
        table: document.createElement('div'),
        footer: document.createElement('div'),
    };
    boxes.body.className = 'panel-body';
    boxes.body.append(boxes.controls, boxes.table);
    root.append(boxes.header, boxes.banner, boxes.tabs, boxes.message, boxes.body, boxes.footer);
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
        Object.assign(state.input, prefs.input ?? {});
        if (['auto', 'candle', 'accum', 'scale', 'chase'].includes(prefs.tab)) state.tab = prefs.tab;
        if (typeof prefs.collapsed === 'boolean') state.collapsed = prefs.collapsed;
        if (prefs.position) state.position = prefs.position;
        if (typeof prefs.pickFromBook === 'boolean') state.pickFromBook = prefs.pickFromBook;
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
    }

    function savePrefs() {
        const { anchorPrice, ...rest } = state.input;
        chrome.storage.local.set({
            [PREFS_KEY]: {
                input: rest,
                tab: state.tab,
                collapsed: state.collapsed,
                position: state.position,
                pickFromBook: state.pickFromBook,
                autoRules: state.autoRules,
                lastAutoValues: state.lastAutoValues,
                dcaSimBySymbol: state.dcaSimBySymbol,
                autoSelectedKey: state.autoSelectedKey,
                candleSymbol: state.candleSymbol,
                candleCustomSymbol: state.candleCustomSymbol,
                candleInterval: state.candleInterval,
                candleOffset: state.candleOffset,
                candleQty: state.candleQty,
            },
        });
    }

    let confirmTimer = null;
    function askConfirm(action) {
        state.confirming = action;
        clearTimeout(confirmTimer);
        confirmTimer = setTimeout(() => {
            state.confirming = null;
            renderData();
        }, 8000);
        renderData();
    }

    function clearConfirm() {
        clearTimeout(confirmTimer);
        state.confirming = null;
    }

    let debounceTimer = null;
    function flushPreview() {
        clearTimeout(debounceTimer);
        refreshPreview();
    }

    function schedulePreview() {
        clearConfirm();
        clearTimeout(debounceTimer);
        // 이전 표를 지우지 않는다. 지우면 한 글자 칠 때마다 화면이 비어 깜빡인다.
        // 대신 흐리게 두고 실행 버튼만 잠근다.
        state.planId = null;
        state.digest = null;
        state.stale = true;
        renderData();
        debounceTimer = setTimeout(refreshPreview, DEBOUNCE_MS);
    }

    async function refreshPreview() {
        if (!state.symbol || !state.input.anchorPrice) return;
        const response = await send({
            kind: 'PREVIEW',
            input: {
                symbol: state.symbol,
                side: state.input.side,
                anchorPrice: String(state.input.anchorPrice).trim(),
                rangePct: Number(state.input.rangePercent) / 100,
                levelCount: Number(state.input.levelCount),
                totalNotional: String(state.input.totalNotional).trim(),
                multiplier: state.input.multiplier,
            },
        });

        state.stale = false;
        if (typeof response.needKey === 'boolean') state.needKey = response.needKey;
        if (response.kind === 'PLAN') {
            state.plan = response;
            state.planId = response.planId;
            state.digest = response.digest;
            state.message = '';
        } else if (response.kind === 'INVALID') {
            state.plan = null;
            state.message = response.reasons.join(' / ');
        } else {
            state.plan = null;
            state.message = response.message ?? '계산에 실패했습니다';
        }
        renderData();
    }

    async function refreshAccount() {
        if (!state.symbol) return;
        const response = await send({ kind: 'ACCOUNT', symbol: state.symbol });
        state.account = response.kind === 'ACCOUNT' ? response : null;
        if (response.kind === 'NEED_KEY') state.needKey = true;
        renderData();
    }

    let chaseRequestGeneration = 0;
    let watchPollTimer = null;
    let autoPollTimer = null;
    let accumPollTimer = null;
    let panelPort = null;
    let panelPortReconnectTimer = null;
    let autoSnapshotSeq = 0;
    let accumSnapshotSeq = 0;
    let lastCandleWatchSig = '';
    let candleChaseConfirm = null;
    let chaseView = null;
    let autoView = null;
    let candleView = null;
    let accumView = null;
    let lastConditionPriceInput = null;
    let conditionFormSequence = 0;

    function activeChaseView() {
        return state.tab === 'chase' && !state.collapsed && Boolean(state.symbol);
    }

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
        if (activeChaseView()) {
            if (!watchPollTimer) {
                refreshWatchList();
                watchPollTimer = setInterval(refreshWatchList, 2000);
            }
        } else if (watchPollTimer) {
            clearInterval(watchPollTimer);
            watchPollTimer = null;
        }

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

    async function refreshWatchList({ refresh = false } = {}) {
        if (!activeChaseView()) return;
        const response = await send({ kind: refresh ? 'WATCH_REFRESH' : 'WATCH_LIST' });
        if (!activeChaseView()) return;
        if (response?.watches) {
            state.watches = response.watches.filter((watch) => watch.state !== 'DONE');
            state.watchConnection = response.connection || {};
            if (response.settings) state.watchSettings = response.settings;
            if (chaseView) renderWatchListInto(chaseView.watchBox);
            else renderData();
        } else if (response?.message) {
            state.message = response.message;
            fill(boxes.message, messageArea());
            boxes.message.hidden = boxes.message.childElementCount === 0;
        }
    }

    async function refreshChase({ reset = false } = {}) {
        if (!state.symbol) return;
        const requestGeneration = ++chaseRequestGeneration;
        const requestSymbol = state.symbol;
        const requestTab = state.tab;
        state.chaseExpandedSymbols.clear();
        if (reset) {
            clearConfirm();
            state.message = '';
        }
        state.chaseLoading = true;
        renderData();
        const [response] = await Promise.all([
            send({ kind: 'OPEN_ORDERS_ALL' }),
            refreshWatchList({ refresh: reset }),
        ]);
        if (
            requestGeneration !== chaseRequestGeneration ||
            requestSymbol !== state.symbol ||
            requestTab !== state.tab
        ) {
            return;
        }
        state.chaseLoading = false;
        if (response.kind === 'OPEN_ORDERS') {
            state.chaseOrders = response.orders;
            state.positions = response.positions;
            if (state.conditionForm
                && !state.chaseOrders.some((order) => String(order.orderId) === String(state.conditionForm.orderId))) {
                state.conditionForm = null;
                lastConditionPriceInput = null;
                clearConfirm();
                state.message = '주문이 목록에서 사라졌습니다';
            }
        } else {
            state.chaseOrders = [];
            state.positions = null;
            if (response.kind === 'NEED_KEY') state.needKey = true;
            const message = response.message ?? '미체결 주문을 읽지 못했습니다';
            state.message = state.message ? `${state.message} · ${message}` : message;
        }
        renderData();
    }

    async function loadWatchSettings() {
        const response = await send({ kind: 'WATCH_SETTINGS_GET' });
        if (response.kind === 'WATCH_SETTINGS') state.watchSettings = response.settings;
    }

    async function fillAnchorPrice() {
        const response = await send({ kind: 'PRICE', symbol: state.symbol });
        if (response.kind === 'PRICE') {
            state.reference = { bid: Number(response.bid), ask: Number(response.ask) };
            state.input.anchorPrice = state.input.side === 'LONG' ? response.bid : response.ask;
            syncInput('anchorPrice');
            schedulePreview();
        }
    }

    // 페이지의 호가를 클릭하면 기준가로 가져온다.
    //
    // 바이낸스 DOM 을 읽는 유일한 곳이다. 마크업이 바뀌면 못 읽게 되는데,
    // 그때는 "아무 일도 안 일어남" 이 되어야지 엉뚱한 값이 들어가면 안 된다.
    // 그래서 두 겹으로 거른다 — 수량 표기(45.46K)를 후보에서 빼고,
    // 현재 호가에서 너무 먼 값은 버린다.
    const BOOK_BAND = 0.5;

    function inBand(value) {
        if (!state.reference || !Number.isFinite(value) || value <= 0) return false;
        const low = state.reference.bid * (1 - BOOK_BAND);
        const high = state.reference.ask * (1 + BOOK_BAND);
        return value >= low && value <= high;
    }

    function priceCandidate(text) {
        const trimmed = (text ?? '').trim();
        // 45.46K, 1.30M 은 수량이다. 가격에는 접미사가 붙지 않는다.
        if (!/^-?[\d,]+(\.\d+)?$/.test(trimmed)) return null;
        const value = Number(trimmed.replace(/,/g, ''));
        return inBand(value) ? trimmed.replace(/,/g, '') : null;
    }

    // 클릭한 자리에서 위로 올라가며 "칸이 여럿인 줄" 을 찾고, 그 칸들 중
    // 가격으로 읽히는 첫 값을 쓴다.
    function priceFromClick(target) {
        let node = target;
        for (let depth = 0; node && depth < 6; depth += 1) {
            const cells = [...node.children].filter((child) => (child.textContent ?? '').trim());
            if (cells.length >= 2 && cells.length <= 6) {
                for (const cell of cells) {
                    const price = priceCandidate(cell.textContent);
                    if (price) return price;
                }
            }
            node = node.parentElement;
        }
        return null;
    }

    function watchBookClicks() {
        document.addEventListener(
            'click',
            (event) => {
                if (!state.pickFromBook || !state.symbol || state.busy) return;
                // 우리 패널 안의 클릭은 대상이 아니다.
                const path = event.composedPath ? event.composedPath() : [];
                if (path.includes(host)) return;

                const price = priceFromClick(event.target);
                if (!price) return;
                if (state.tab === 'chase' && state.conditionForm
                    && state.conditionForm.priceElement === lastConditionPriceInput) {
                    state.conditionForm.price = price;
                    lastConditionPriceInput.value = price;
                    state.message = `호가 ${price} 를 조건 가격으로 가져왔습니다`;
                    return;
                }
                state.input.anchorPrice = price;
                state.message = `호가 ${price} 를 기준가로 가져왔습니다`;
                syncInput('anchorPrice');
                schedulePreview();
            },
            true, // 캡처 단계 — 바이낸스가 이벤트를 멈춰도 먼저 본다.
        );
    }

    async function onSymbolChanged() {
        const symbol = symbolFromUrl();
        if (symbol === state.symbol) return;
        state.symbol = symbol;
        state.plan = null;
        state.planId = null;
        state.lastExecution = null;
        state.chaseOrders = [];
        state.positions = null;
        state.chaseExpandedSymbols.clear();
        state.conditionForm = null;
        state.watchResumePreview = null;
        lastConditionPriceInput = null;
        chaseRequestGeneration += 1;
        state.input.anchorPrice = '';
        state.message = '';
        state.accumLoadedSymbol = null;
        clearConfirm();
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
            if (state.tab === 'scale') {
                await fillAnchorPrice();
                refreshAccount();
            } else if (state.tab === 'chase') {
                refreshChase();
            } else if (state.tab === 'auto') {
                refreshAutoSnapshot({ silent: Boolean(state.autoSnapshot), keepMessage: true });
            } else if (state.tab === 'candle' && !state.candleData) {
                refreshCandles();
            } else if (state.tab === 'accum') {
                state.accumLoadedSymbol = null;
                refreshAccumSnapshot();
            }
        }
    }

    async function place() {
        if (!state.planId || state.busy) return;
        if (state.confirming !== 'place') {
            askConfirm('place');
            return;
        }
        clearConfirm();
        state.busy = true;
        state.message = '전송 중입니다';
        renderData();
        const response = await send({
            kind: 'PLACE',
            planId: state.planId,
            digest: state.digest,
        });
        state.busy = false;
        handleExecutionResponse(response);
        refreshAccount();
    }

    async function resume() {
        if (!state.planId || state.busy) return;
        state.busy = true;
        state.message = '접수 여부를 조회하고 있습니다';
        renderData();
        const response = await send({ kind: 'RESUME', planId: state.planId });
        state.busy = false;
        handleExecutionResponse(response);
        refreshAccount();
    }

    function chase(order) {
        if (state.busy) return;
        const confirming = state.confirming;
        if (confirming?.action !== 'chase' || !sameOrderId(confirming.order.orderId, order.orderId)) {
            clearConfirm();
            askConfirm({ action: 'chase', order });
            return;
        }
        clearConfirm();
        state.busy = true;
        state.message = '주문 수정 중입니다';
        renderData();
        send({
            kind: 'CHASE_ONE',
            symbol: order.symbol,
            orderId: order.orderId,
            expected: order,
        }).then(async (response) => {
            state.busy = false;
            handleChaseResponse(response, order.priceDecimals);
            await refreshChase();
        });
    }

    function handleChaseResponse(response, priceDecimals = null) {
        switch (response.kind) {
            case 'CHASED':
                state.message = `Chase 완료: ${formatPrice(response.before.price, priceDecimals)} → ${formatPrice(response.after.price, priceDecimals)} (${response.after.status}) · 수정 이력 ${response.traced ? '확인됨' : '미확인'}`;
                break;
            case 'REJECTED':
                state.message = response.message;
                break;
            case 'STALE':
                state.message = `주문이 바뀌었습니다: ${response.diff.join(', ')}`;
                break;
            case 'NOT_SENT':
            case 'FORBIDDEN':
            case 'INVALID':
            case 'RATE_LIMIT':
            case 'BUSY':
            case 'UNKNOWN':
            case 'NEED_KEY':
                state.message = response.message ?? '주문 수정에 실패했습니다';
                if (response.kind === 'NEED_KEY') state.needKey = true;
                break;
            default:
                state.message = response.message ?? '주문 수정에 실패했습니다';
        }
        renderData();
    }

    function handleExecutionResponse(response) {
        if (response.kind === 'PLACED' || response.kind === 'HALTED' || response.kind === 'RECONCILED') {
            state.lastExecution = response;
            const s = response.summary;
            state.message =
                response.kind === 'PLACED'
                    ? `${s.total}건 중 ${s.accepted}건 접수, ${s.rejected}건 거부`
                    : `${response.reason} (접수 ${s.accepted} / 거부 ${s.rejected} / 불명 ${s.unknown} / 남음 ${s.pending})`;
        } else if (response.kind === 'STALE') {
            state.message = response.message;
            schedulePreview();
        } else if (response.kind === 'NEED_KEY') {
            state.needKey = true;
            state.message = '확장 옵션에서 API 키를 먼저 입력하세요';
        } else if (response.kind === 'INVALID') {
            state.message = response.reasons.join(' / ');
        } else {
            state.message = response.message ?? '전송에 실패했습니다';
        }
        renderData();
    }

    async function cancelAll() {
        if (!state.symbol || state.busy) return;
        if (state.confirming !== 'cancel') {
            askConfirm('cancel');
            return;
        }
        clearConfirm();
        state.busy = true;
        renderData();
        const response = await send({ kind: 'CANCEL_ALL', symbol: state.symbol });
        state.busy = false;
        state.message =
            response.kind === 'CANCELLED'
                ? `취소 확인: ${response.before}건에서 ${response.after}건으로`
                : (response.message ?? '취소에 실패했습니다');
        refreshAccount();
    }

    function stepMultiplier(direction) {
        if (!state.limits) return;
        const step = state.limits.multiplierStep;
        const next = Math.round((Number(state.input.multiplier) + direction * step) * 10) / 10;
        if (next < state.limits.multiplierMin || next > state.limits.multiplierMax) return;
        state.input.multiplier = next.toFixed(1);
        savePrefs();
        render();
        schedulePreview();
    }

    function money(value) {
        const n = Number(value);
        if (!Number.isFinite(n)) return String(value ?? '');
        return n.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
    }

    // 입력 요소 참조. 호가 클릭이나 자동 채우기로 값이 바뀔 때
    // 전체를 다시 그리지 않고 그 칸만 갱신하려고 들고 있는다.
    const inputs = {};

    function syncInput(key) {
        if (inputs[key] && document.activeElement !== inputs[key]) {
            inputs[key].value = state.input[key] ?? '';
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
        boxes.controls.hidden = !open || state.tab !== 'scale';
        boxes.table.hidden = false;
        boxes.footer.hidden = !open;

        if (open) {
            fill(boxes.tabs, tabBar());
            if (state.tab === 'scale') fill(boxes.controls, controls());
            else fill(boxes.controls);
            autoView = null;
            candleView = null;
            accumView = null;
            renderData();
        } else if (!state.collapsed) {
            boxes.tabs.hidden = true;
            boxes.message.hidden = true;
            boxes.body.hidden = false;
            boxes.controls.hidden = true;
            boxes.table.hidden = false;
            fill(boxes.tabs);
            fill(boxes.controls);
            fill(boxes.table, note('선물 거래 화면에서 열어 주세요'));
            fill(boxes.footer);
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
        if (state.tab === 'scale') {
            fill(boxes.table, table());
            fill(boxes.footer, footer());
            boxes.footer.hidden = false;
        } else if (state.tab === 'auto') {
            if (!autoView || !boxes.table.contains(autoView.root)) {
                fill(boxes.table, buildAutoView());
            }
            syncAutoView();
            fill(boxes.footer);
            boxes.footer.hidden = true;
        } else if (state.tab === 'candle') {
            if (!candleView || !boxes.table.contains(candleView.root)) {
                fill(boxes.table, buildCandleView());
            }
            syncCandleView();
            fill(boxes.footer);
            boxes.footer.hidden = true;
        } else if (state.tab === 'accum') {
            if (!accumView || !boxes.table.contains(accumView.root)) {
                fill(boxes.table, buildAccumView());
            }
            syncAccumView();
            fill(boxes.footer);
            boxes.footer.hidden = true;
        } else {
            fill(boxes.table, chaseTable());
            fill(boxes.footer);
            boxes.footer.hidden = true;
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
        const meta = [];
        if (state.plan?.positionMode) meta.push(state.plan.positionMode === 'HEDGE' ? '양방향' : '단방향');
        if (state.plan?.leverage) meta.push(`${state.plan.leverage}x`);
        if (state.account) meta.push(`가용 ${money(state.account.availableBalance)} ${state.account.marginAsset || 'USDT'}`);
        bar.append(el('span', 'meta', meta.join(' · ')));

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
        if (!state.collapsed && state.symbol && state.tab === 'chase') {
            const refresh = el('button', 'resume', state.chaseLoading ? '읽는 중' : '새로고침');
            refresh.disabled = state.busy || state.chaseLoading;
            refresh.addEventListener('click', () => refreshChase({ reset: true }));
            bar.append(refresh);
        } else if (!state.collapsed && state.symbol && state.tab === 'auto') {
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
            ['accum', 'TWAP/거래량'],
            ['scale', '기존:분할'],
            ['chase', '기존:Chase'],
        ]) {
            const button = el('button', `tab ${state.tab === tab ? 'on' : ''}`, label);
            button.addEventListener('click', () => {
                if (state.tab === tab) return;
                state.tab = tab;
                chaseRequestGeneration += 1;
                state.chaseExpandedSymbols.clear();
                state.conditionForm = null;
                state.watchResumePreview = null;
                lastConditionPriceInput = null;
                clearConfirm();
                clearCandleChaseConfirm();
                state.message = '';
                savePrefs();
                render();
                if (tab === 'chase') refreshChase();
                else if (tab === 'auto') {
                    if (!state.autoSnapshot) refreshAutoSnapshot();
                } else if (tab === 'candle') {
                    if (!state.candleData || Date.now() - (state.candleData.fetchedAt || 0) > 15_000) {
                        refreshCandles({ silent: Boolean(state.candleData) });
                    }
                } else if (tab === 'accum') {
                    refreshAccumSnapshot({ silent: Boolean(state.accumSnapshot) });
                } else if (tab === 'scale') {
                    if (!state.input.anchorPrice) fillAnchorPrice();
                    refreshAccount();
                }
            });
            bar.append(button);
        }
        return bar;
    }

    function controls() {
        const box = el('div', 'controls');

        const sideRow = el('div', 'row');
        for (const side of ['LONG', 'SHORT']) {
            const button = el('button', `side ${state.input.side === side ? 'on' : ''}`, side === 'LONG' ? '롱' : '숏');
            button.addEventListener('click', () => {
                state.input.side = side;
                savePrefs();
                render();
                fillAnchorPrice();
            });
            sideRow.append(button);
        }
        const pick = el('button', `pick ${state.pickFromBook ? 'on' : ''}`, state.pickFromBook ? '호가클릭 켬' : '호가클릭 끔');
        pick.title = '페이지의 호가를 클릭하면 기준가로 가져옵니다';
        pick.addEventListener('click', () => {
            state.pickFromBook = !state.pickFromBook;
            savePrefs();
            render();
        });
        sideRow.append(pick);
        box.append(sideRow);

        box.append(
            field('기준가', 'anchorPrice', (value) => {
                state.input.anchorPrice = value;
                schedulePreview();
            }),
            field('범위 %', 'rangePercent', (value) => {
                state.input.rangePercent = value;
                savePrefs();
                schedulePreview();
            }),
            field('회차', 'levelCount', (value) => {
                state.input.levelCount = value;
                savePrefs();
                schedulePreview();
            }),
            field('총액 USDT', 'totalNotional', (value) => {
                state.input.totalNotional = value;
                savePrefs();
                schedulePreview();
            }),
        );

        const stepper = el('div', 'row stepper');
        stepper.append(el('label', null, '배율'));
        const minus = el('button', 'step', '-');
        minus.addEventListener('click', () => stepMultiplier(-1));
        const plus = el('button', 'step', '+');
        plus.addEventListener('click', () => stepMultiplier(1));
        stepper.append(minus, el('span', 'value', state.input.multiplier), plus);
        const bounds = state.limits
            ? `${state.limits.multiplierMin.toFixed(1)} 균등 · 2.0 마틴게일 · ${state.limits.multiplierMax.toFixed(1)} 하단 집중`
            : '';
        stepper.append(el('span', 'hint', bounds));
        box.append(stepper);
        return box;
    }

    function field(label, key, onInput) {
        const row = el('div', 'row');
        row.append(el('label', null, label));
        const input = el('input');
        input.value = state.input[key] ?? '';
        input.addEventListener('input', () => onInput(input.value));
        // 칸을 벗어나면 기다리지 않고 바로 계산한다.
        input.addEventListener('blur', flushPreview);
        input.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') flushPreview();
        });
        inputs[key] = input;
        row.append(input);
        return row;
    }

    function table() {
        const box = el('div', `table ${state.stale ? 'stale' : ''}`);
        if (!state.plan) {
            box.append(note(state.message || '값을 입력하면 표가 나옵니다'));
            return box;
        }

        const head = el('div', 'tr th');
        const columns = [
            ['회차', ''],
            ['가격', '호가단위에 맞춘 지정가'],
            ['목표', '마틴게일로 배분한 목표 금액 (USDT). 이 열의 합이 총액과 같다'],
            ['수량', '목표금액 / 가격 을 주문단위로 내린 것. 실제 주문 수량'],
            ['실제', '수량 x 가격. 실제로 나가는 금액. 내림 때문에 목표보다 작거나 같다'],
            ['비고', '전송에서 빠지는 사유'],
        ];
        for (const [label, hint] of columns) {
            const cell = el('span', null, label);
            if (hint) cell.title = hint;
            head.append(cell);
        }
        box.append(head);

        const executed = new Map((state.lastExecution?.levels ?? []).map((l) => [l.seq, l]));
        for (const level of state.plan.levels) {
            const row = el('div', `tr ${level.skipReason ? 'skip' : ''}`);
            row.append(el('span', null, String(level.seq)));
            row.append(el('span', null, level.price));
            row.append(el('span', null, money(level.targetNotional)));
            row.append(el('span', null, level.quantity));
            row.append(el('span', null, level.skipReason ? '-' : money(level.actualNotional)));
            const executedLevel = executed.get(level.seq);
            row.append(el('span', 'reason', level.skipReason ?? (executedLevel ? executedLevel.status : '')));
            box.append(row);
        }

        const totals = state.plan.totals;
        box.append(
            el(
                'div',
                'totals',
                `목표 ${money(totals.targetNotional)} · 실제 ${money(totals.actualNotional)} · ` +
                    `평균단가 ${totals.averagePrice} · 전송 ${totals.sendCount}건 제외 ${totals.skipCount}건`,
            ),
        );

        // 필요 증거금 = 실제 명목금액 / 레버리지.
        const margin = state.plan.margin;
        if (margin && margin.kind !== 'UNKNOWN') {
            const leverage = state.plan.leverage ? `${state.plan.leverage}x` : '';
            box.append(
                el(
                    'div',
                    margin.kind === 'INSUFFICIENT' ? 'margin short' : 'margin',
                    `필요 증거금 ${money(margin.required)} ${leverage} · 가용 ${money(margin.available)} USDT` +
                        (margin.kind === 'INSUFFICIENT' ? ` — ${money(margin.shortfall)} 모자람` : ''),
                ),
            );
        }
        for (const warning of state.plan.warnings ?? []) box.append(el('div', 'warn', warning));
        return box;
    }

    function chaseDirection(order) {
        if (order.positionSide === 'LONG') {
            if (order.side === 'BUY') return 'Open Long';
            if (order.side === 'SELL') return 'Close Long';
            return null;
        }
        if (order.positionSide === 'SHORT') {
            if (order.side === 'SELL') return 'Open Short';
            if (order.side === 'BUY') return 'Close Short';
            return null;
        }
        if (order.positionSide === 'BOTH') {
            if (order.side === 'BUY') return order.reduceOnly === true ? 'Buy (Close)' : 'Buy';
            if (order.side === 'SELL') return order.reduceOnly === true ? 'Sell (Close)' : 'Sell';
            return null;
        }
        return null;
    }

    function chaseDirectionClass(order) {
        if (!chaseDirection(order)) return '';
        if (order.side === 'BUY') return 'buy';
        if (order.side === 'SELL') return 'sell';
        return '';
    }

    function chaseVisible(order) {
        return order.type === 'LIMIT' && ['NEW', 'PARTIALLY_FILLED'].includes(order.status);
    }

    function chaseEnabled(order) {
        return order.symbol === state.symbol && chaseVisible(order) && Boolean(chaseDirection(order));
    }

    function chaseReason(order) {
        if (order.symbol !== state.symbol) return '이 심볼 화면에서만 수정 가능';
        if (order.type !== 'LIMIT') return 'LIMIT 주문만 수정 가능';
        if (!['NEW', 'PARTIALLY_FILLED'].includes(order.status)) return '미체결 주문만 수정 가능';
        if (!chaseDirection(order)) return 'Unknown';
        return '';
    }

    function isCloseOrder(order) {
        if (order.positionSide === 'LONG') return order.side === 'SELL';
        if (order.positionSide === 'SHORT') return order.side === 'BUY';
        return order.positionSide === 'BOTH' && order.reduceOnly === true;
    }

    function watchedOrder(order) {
        return state.watches.find((watch) => ['ARMED', 'TRIGGERED', 'CHASING'].includes(watch.state)
            && String(watch.orderId) === String(order.orderId));
    }

    function validNumber(value, { positive = false } = {}) {
        const text = String(value ?? '').trim();
        if (!/^-?\d+(\.\d+)?$/.test(text)) return false;
        const number = Number(text);
        return Number.isFinite(number) && (!positive || number > 0);
    }

    function conditionSignature(order, form) {
        return JSON.stringify([
            order.orderId,
            String(form.price ?? '').trim(),
            form.ref,
            String(form.pnl ?? '').trim(),
        ]);
    }

    function conditionTriggers(form) {
        const triggers = {};
        const price = String(form.price ?? '').trim();
        const pnl = String(form.pnl ?? '').trim();
        if (price) triggers.price = { ref: form.ref, target: price };
        if (pnl) triggers.pnl = { target: pnl };
        return triggers;
    }

    function conditionValid(order, form) {
        const price = String(form.price ?? '').trim();
        const pnl = String(form.pnl ?? '').trim();
        if (!price && !pnl) return false;
        if (price && (!validNumber(price, { positive: true }) || !['LAST', 'MARK'].includes(form.ref))) return false;
        if (pnl && (!isCloseOrder(order) || !validNumber(pnl))) return false;
        return true;
    }

    function conditionSummary(order, form) {
        const parts = [];
        const price = String(form.price ?? '').trim();
        const pnl = String(form.pnl ?? '').trim();
        if (price) parts.push(`${form.ref} ${form.ref === 'LAST' ? '가격' : '마크'} ${price}`);
        if (pnl) parts.push(`손익 ${pnl} USDT (LAST 기준)`);
        return parts.join(' 또는 ') || '조건 없음';
    }

    function watchConditionSummary(watch) {
        const parts = [];
        const price = watch.triggers?.price;
        const pnl = watch.triggers?.pnl;
        if (price) parts.push(`${price.ref} ${price.dir === 'UP' ? '≥' : '≤'} ${price.target}`);
        if (pnl) parts.push(`손익 ${pnl.dir === 'UP' ? '≥' : '≤'} ${pnl.target}`);
        return parts.join(' 또는 ');
    }

    function watchStateText(watch) {
        if (watch.state === 'ARMED') return '대기';
        if (watch.state === 'TRIGGERED') return '발동';
        if (watch.state === 'CHASING') return `추격 중(${watch.modifyCount || 0}회)`;
        if (watch.state === 'PAUSED') return `멈춤(${watch.reason || '사유 없음'})`;
        if (watch.state === 'DISARMED') return `해제(${watch.reason || '사유 없음'})`;
        return watch.state;
    }

    const resumeFieldLabels = {
        orderId: '주문 ID',
        symbol: '심볼',
        side: '주문 방향',
        positionSide: '포지션 방향',
        type: '주문 유형',
        timeInForce: '유효 시간',
        reduceOnly: '감소 전용',
        price: '가격',
        origQty: '주문 수량',
        executedQty: '체결 수량',
        status: '주문 상태',
        'position.entryPrice': '포지션 진입가',
        'position.direction': '포지션 방향',
        'position.sizeAbs': '포지션 수량',
    };

    function resumePreviewText(item) {
        if (item.error) return `오류: ${item.error}`;
        const changed = item.unchanged
            ? '그대로'
            : `바뀐 필드: ${(item.changes || []).map((field) => resumeFieldLabels[field] || field).join(', ') || '확인 불가'}`;
        const notes = [];
        if (item.firesImmediately) notes.push('현재 조건 발동 가능');
        if (item.reachedDuringGap) {
            const reached = (item.reachedConditions || []).map((condition) => ({ price: '가격 조건', pnl: '손익 조건' }[condition] || condition));
            notes.push(`공백 중 도달${reached.length ? `(${reached.join(', ')})` : ''}`);
        }
        return [changed, ...notes].join(' · ');
    }

    function openCondition(order) {
        if (watchedOrder(order)) return;
        const same = sameOrderId(state.conditionForm?.order.orderId, order.orderId);
        state.conditionForm = same ? null : {
            formId: ++conditionFormSequence,
            orderId: String(order.orderId),
            order: { ...order },
            price: '',
            ref: 'LAST',
            pnl: '',
        };
        lastConditionPriceInput = null;
        clearConfirm();
        renderData();
    }

    function currentConditionForm(form, orderId) {
        return state.conditionForm === form
            && String(form.formId) === String(state.conditionForm.formId)
            && String(form.orderId) === String(orderId);
    }

    async function tickerValue(ref, order) {
        const response = await send({ kind: 'TICKER', symbol: state.symbol });
        if (response.kind !== 'TICKER') throw new Error(response.message || '현재가를 읽지 못했습니다');
        const value = ref === 'MARK' ? response.mark : response.last;
        if (!validNumber(String(value), { positive: true })) throw new Error('현재가가 올바르지 않습니다');
        return formatPrice(String(value), conditionPriceDecimals(order));
    }

    function conditionPriceDecimals(order) {
        if (Number.isInteger(order?.priceDecimals)) return order.priceDecimals;
        const fraction = String(order?.price ?? '').split('.')[1] || '';
        return fraction.replace(/0+$/, '').length;
    }

    function conditionPriceDelta(order, price) {
        if (!validNumber(String(price ?? ''), { positive: true })
            || !validNumber(String(order?.price ?? ''), { positive: true })) return '';
        const input = Number(price);
        const orderPrice = Number(order.price);
        const percent = (input / orderPrice - 1) * 100;
        return `주문가 대비 ${percent >= 0 ? '+' : ''}${percent.toFixed(1)}%`;
    }

    function updateConditionInput() {
        if (!state.conditionForm) return;
        if (state.conditionForm.priceElement === lastConditionPriceInput) {
            lastConditionPriceInput.value = state.conditionForm.price;
        }
        if (state.conditionForm.priceDeltaElement) {
            const delta = conditionPriceDelta(state.conditionForm.order, state.conditionForm.price);
            state.conditionForm.priceDeltaElement.textContent = delta;
            state.conditionForm.priceDeltaElement.hidden = !delta;
        }
        if (state.conditionForm.statusElement) {
            state.conditionForm.statusElement.textContent = conditionSummary(state.conditionForm.order, state.conditionForm);
        }
        if (state.conditionForm.armButton) {
            state.conditionForm.armButton.disabled = !conditionValid(state.conditionForm.order, state.conditionForm) || state.busy;
        }
    }

    async function fillConditionPrice() {
        const form = state.conditionForm;
        if (!form) return;
        const orderId = form.orderId;
        try {
            const price = await tickerValue(form.ref, form.order);
            if (!currentConditionForm(form, orderId)) return;
            form.price = price;
            updateConditionInput();
        } catch (error) {
            if (!currentConditionForm(form, orderId)) return;
            state.message = error.message;
            renderData();
        }
    }

    async function adjustConditionPrice(percent) {
        const form = state.conditionForm;
        if (!form) return;
        const orderId = form.orderId;
        try {
            if (!String(form.price).trim()) {
                const price = await tickerValue(form.ref, form.order);
                if (!currentConditionForm(form, orderId)) return;
                form.price = price;
            }
            const value = Number(form.price) * (1 + percent);
            const decimals = conditionPriceDecimals(form.order);
            form.price = value.toFixed(decimals);
            updateConditionInput();
        } catch (error) {
            if (!currentConditionForm(form, orderId)) return;
            state.message = error.message;
            renderData();
        }
    }

    async function armCondition(order) {
        const form = state.conditionForm;
        if (!form || !sameOrderId(form.orderId, order.orderId) || !conditionValid(order, form) || state.busy) return;
        const snapshot = form.order;
        const signature = conditionSignature(snapshot, form);
        if (state.confirming?.action !== 'watch-arm'
            || !sameOrderId(state.confirming.orderId, order.orderId)
            || state.confirming.signature !== signature) {
            askConfirm({ action: 'watch-arm', orderId: String(order.orderId), signature });
            state.message = `조건 감시: ${conditionSummary(order, form)}`;
            renderData();
            return;
        }
        clearConfirm();
        state.busy = true;
        state.message = '조건 감시를 켜는 중입니다';
        renderData();
        const response = await send({
            kind: 'WATCH_ARM',
            symbol: order.symbol,
            orderId: String(order.orderId),
            expected: snapshot,
            triggers: conditionTriggers(form),
        });
        state.busy = false;
        if (response.kind === 'ARMED') {
            state.conditionForm = null;
            state.message = '조건 감시를 켰습니다';
        } else {
            state.message = response.reason || response.message || '조건 감시를 켜지 못했습니다';
        }
        await refreshWatchList();
        renderData();
    }

    function futuresUrl(symbol) {
        if (!/^[A-Z0-9]{4,20}$/.test(symbol)) return null;
        const language = location.pathname.match(/^\/([A-Za-z-]+)\/futures\//)?.[1];
        return `${language ? `/${language}` : ''}/futures/${symbol}`;
    }

    function moveToSymbol(symbol) {
        const url = futuresUrl(symbol);
        if (url) location.assign(url);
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
    function setRichText(node, text) {
        const str = String(text ?? '');
        node.textContent = '';
        if (!str) return node;
        const pattern = /(PnL\s*[+-]?\d+(?:\.\d+)?\$?|\b(?:LONG|BUY|TP|LIVE|SHORT|SELL|SL|DOWN)\b|(?<=^|[\s([≤≥:])[+-]\d+(?:\.\d+)?\$)/g;
        let lastIndex = 0;
        let match;
        while ((match = pattern.exec(str)) !== null) {
            if (match.index > lastIndex) {
                node.append(document.createTextNode(str.slice(lastIndex, match.index)));
            }
            const token = match[0];
            let cls = null;
            if (token.startsWith('PnL')) {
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

    function positionForOrder(order) {
        return Array.isArray(state.positions)
            ? state.positions.find((position) => position.symbol === order.symbol
                && position.positionSide === order.positionSide)
            : null;
    }

    function formatExpectedPnl(value) {
        if (!validDecimal(String(value ?? ''))) return null;
        const number = Number(value);
        if (!Number.isFinite(number)) return null;
        return `${number >= 0 ? '+' : ''}${number.toLocaleString('en-US', {
            minimumFractionDigits: 1,
            maximumFractionDigits: 1,
        })}`;
    }

    function expectedPnlText(order) {
        const formatted = formatExpectedPnl(order?.expectedPnl);
        const position = positionForOrder(order);
        if (formatted === null || !position) return null;
        const orderDecimals = order.priceDecimals;
        const entryDecimals = Number.isInteger(orderDecimals) ? orderDecimals + 2 : null;
        return `체결 시 예상 손익 ${formatted} USDT (진입 ${formatPrice(position.entryPrice, entryDecimals)} → 주문 ${formatPrice(order.price, orderDecimals)}) · 수수료·펀딩 제외`;
    }

    function expectedPnlLine(order) {
        const formatted = formatExpectedPnl(order?.expectedPnl);
        const position = positionForOrder(order);
        if (formatted === null || !position) return null;
        const line = el('div', `confirm-detail expected-pnl ${Number(order.expectedPnl) >= 0 ? 'profit' : 'loss'}`);
        const orderDecimals = order.priceDecimals;
        const entryDecimals = Number.isInteger(orderDecimals) ? orderDecimals + 2 : null;
        line.textContent = `예상 손익 ${formatted} USDT (진입 ${formatPrice(position.entryPrice, entryDecimals)} → 주문 ${formatPrice(order.price, orderDecimals)}) · 수수료·펀딩 제외`;
        return line;
    }

    function chaseSymbolLabel(symbol, symbols) {
        const short = symbol.replace(/(?:USDT|USDC|BUSD|FDUSD)$/, '');
        if (!short || symbols.filter((candidate) => candidate !== symbol && candidate.replace(/(?:USDT|USDC|BUSD|FDUSD)$/, '') === short).length) {
            return symbol;
        }
        return short;
    }

    function chaseRow(order, { current = false, symbols = [] } = {}) {
        const direction = chaseDirection(order) ?? 'Unknown';
        const symbolLabel = chaseSymbolLabel(order.symbol, symbols);
        const executed = Number(order.executedQty);
        const quantity = `${formatQuantity(order.origQty)}${executed > 0 ? ` (체결 ${formatQuantity(order.executedQty)})` : ''}`;
        const row = el('div', 'chase-tr');
        const symbol = el('span', 'chase-symbol', symbolLabel);
        symbol.title = order.symbol;
        const priceElement = el('span', 'chase-price', formatPrice(order.price, order.priceDecimals));
        const pnlTitle = expectedPnlText(order);
        if (pnlTitle) priceElement.title = pnlTitle;
        row.append(
            symbol,
            el('span', 'chase-quantity', quantity),
            el('span', `chase-direction ${chaseDirectionClass(order)}`, direction),
            priceElement,
        );
        if (current) {
            const enabled = chaseEnabled(order);
            const action = el('span', 'chase-action');
            const armed = state.confirming?.action === 'chase' && sameOrderId(state.confirming.order.orderId, order.orderId);
            const button = el('button', `chase-button ${armed ? 'armed' : ''}`, armed ? '정말 Chase' : 'Chase');
            button.disabled = state.busy || !enabled;
            button.title = enabled ? `주문 ID ${order.orderId}` : chaseReason(order);
            button.addEventListener('click', () => chase(order));
            action.append(button);
            const watch = watchedOrder(order);
            if (watch) {
                action.append(el('span', 'watching', '감시 중'));
            } else {
                const condition = el('button', 'condition-button', sameOrderId(state.conditionForm?.order.orderId, order.orderId) ? '닫기' : '조건');
                condition.disabled = !enabled || state.busy;
                condition.title = enabled ? '조건 감시를 설정합니다' : chaseReason(order);
                condition.addEventListener('click', () => openCondition(order));
                action.append(condition);
            }
            row.append(action);
        } else {
            const action = el('span', 'chase-action');
            const button = el('button', 'chase-button', 'Chase');
            button.disabled = true;
            button.title = chaseReason(order);
            action.append(button);
            row.append(action);
        }
        const block = el('div', 'chase-order-block');
        block.append(row);
        if (current && sameOrderId(state.conditionForm?.order.orderId, order.orderId) && !watchedOrder(order)) {
            block.append(conditionForm(order));
        }
        return block;
    }

    function conditionForm(order) {
        const form = state.conditionForm;
        const box = el('div', 'condition-form');
        const priceRow = el('div', 'condition-price-row');
        const priceTools = el('div', 'condition-price-tools');
        priceTools.append(el('span', 'condition-label', '가격'));
        const price = el('input', 'condition-input');
        price.type = 'text';
        price.inputMode = 'decimal';
        price.value = form.price;
        price.placeholder = '가격 조건 선택';
        price.addEventListener('focus', () => {
            if (state.conditionForm === form) lastConditionPriceInput = price;
        });
        price.addEventListener('input', () => {
            if (state.conditionForm !== form) return;
            form.price = price.value;
            state.confirming = state.confirming?.action === 'watch-arm' ? null : state.confirming;
            updateConditionInput();
        });
        form.priceElement = price;
        lastConditionPriceInput = price;
        const now = el('button', 'condition-small-button', '현재가');
        now.addEventListener('click', fillConditionPrice);
        const ref = document.createElement('select');
        ref.className = 'condition-ref';
        for (const name of ['LAST', 'MARK']) {
            const option = el('option', null, name);
            option.value = name;
            option.selected = form.ref === name;
            ref.append(option);
        }
        ref.addEventListener('change', () => {
            if (state.conditionForm !== form) return;
            form.ref = ref.value;
            if (!form.price) fillConditionPrice();
            updateConditionInput();
        });
        priceTools.append(now, ref);
        priceRow.append(priceTools, price);
        box.append(priceRow);
        const delta = el('span', 'condition-price-delta');
        delta.hidden = true;
        form.priceDeltaElement = delta;
        box.append(delta);
        const percentRow = el('div', 'condition-percent-row');
        for (const [label, percent] of [['-1%', -0.01], ['-0.5%', -0.005], ['-0.1%', -0.001], ['+0.1%', 0.001], ['+0.5%', 0.005], ['+1%', 0.01]]) {
            const button = el('button', 'condition-small-button', label);
            button.addEventListener('click', () => adjustConditionPrice(percent));
            percentRow.append(button);
        }
        box.append(percentRow);

        if (isCloseOrder(order)) {
            const pnlRow = el('div', 'condition-row');
            pnlRow.append(el('span', 'condition-label', '손익'));
            const pnl = el('input', 'condition-input');
            pnl.type = 'text';
            pnl.inputMode = 'decimal';
            pnl.value = form.pnl;
            pnl.placeholder = 'USDT (음수 손실, 양수 이익)';
            pnl.addEventListener('input', () => {
                if (state.conditionForm !== form) return;
                form.pnl = pnl.value;
                state.confirming = state.confirming?.action === 'watch-arm' ? null : state.confirming;
                updateConditionInput();
            });
            pnlRow.append(pnl, el('span', 'condition-hint', 'LAST 기준 · 수수료 제외'));
            box.append(pnlRow);
        }

        const actions = el('div', 'condition-actions');
        const arm = el('button', `condition-arm ${state.confirming?.action === 'watch-arm' && sameOrderId(state.confirming.orderId, order.orderId) ? 'armed' : ''}`, state.confirming?.action === 'watch-arm' && sameOrderId(state.confirming.orderId, order.orderId) ? '정말 켜기' : '켜기');
        arm.disabled = !conditionValid(order, form) || state.busy;
        form.armButton = arm;
        arm.addEventListener('click', () => armCondition(order));
        const close = el('button', 'condition-close', '닫기');
        close.addEventListener('click', () => {
            state.conditionForm = null;
            lastConditionPriceInput = null;
            clearConfirm();
            renderData();
        });
        const status = el('div', 'condition-status', conditionSummary(order, form));
        form.statusElement = status;
        box.append(status);
        actions.append(arm, close);
        box.append(actions);
        updateConditionInput();
        return box;
    }

    function connectionStatus() {
        const active = state.watches.some((watch) => ['ARMED', 'TRIGGERED', 'CHASING'].includes(watch.state));
        if (!active) return ['대기', 'idle'];
        const states = Object.values(state.watchConnection).map((value) => value?.state || value);
        if (states.some((value) => value === 'DOWN')) return ['끊김', 'down'];
        if (states.some((value) => value === 'REST_FALLBACK' || value === 'RECONCILING')) return ['조회 감시', 'fallback'];
        if (states.some((value) => value === 'LIVE')) return ['실시간', 'live'];
        return ['대기', 'idle'];
    }

    function watchAction(watch, action, label) {
        const button = el('button', 'watch-action-button', label);
        button.disabled = state.busy;
        button.addEventListener('click', () => {
            if (action === 'disarm') return disarmWatch(watch.id);
            return resumeWatch(watch.id);
        });
        return button;
    }

    async function disarmWatch(id) {
        if (state.confirming?.action !== 'watch-disarm' || state.confirming.id !== id) {
            askConfirm({ action: 'watch-disarm', id });
            state.message = '감시를 해제하려면 한 번 더 누르세요';
            renderData();
            return;
        }
        clearConfirm();
        state.busy = true;
        const response = await send({ kind: 'WATCH_DISARM', id });
        state.busy = false;
        state.message = response.kind === 'DISARMED' ? '감시를 해제했습니다' : (response.message || '감시 해제에 실패했습니다');
        await refreshWatchList();
        renderData();
    }

    async function resumeWatch(ids) {
        const same = state.confirming?.action === 'watch-resume'
            && JSON.stringify(state.confirming.ids) === JSON.stringify(ids);
        if (!same) {
            const response = await send({ kind: 'WATCH_RESUME_PREVIEW', ids });
            state.watchResumePreview = response.kind === 'RESUME_PREVIEW' ? response.previews : null;
            state.message = response.message || '재개 전 상태를 확인하세요';
            askConfirm({ action: 'watch-resume', ids });
            renderData();
            return;
        }
        clearConfirm();
        state.busy = true;
        const response = await send({ kind: 'WATCH_RESUME', ids });
        state.busy = false;
        state.watchResumePreview = null;
        state.message = response.kind === 'CANCELLED' ? response.reason : '감시 재개 결과를 반영했습니다';
        await refreshWatchList();
        renderData();
    }

    async function stopAllWatches() {
        if (state.confirming?.action !== 'watch-stop-all') {
            askConfirm({ action: 'watch-stop-all' });
            state.message = '활성 감시를 모두 멈추려면 한 번 더 누르세요';
            renderData();
            return;
        }
        clearConfirm();
        state.busy = true;
        const response = await send({ kind: 'WATCH_STOP_ALL' });
        state.busy = false;
        state.message = response.message || '활성 감시를 모두 멈췄습니다';
        await refreshWatchList();
        renderData();
    }

    function renderWatchListInto(box) {
        if (!box) return;
        fill(box);
        const paused = state.watches.filter((watch) => watch.state === 'PAUSED');
        const active = state.watches.some((watch) => ['ARMED', 'TRIGGERED', 'CHASING'].includes(watch.state));
        const [connection, connectionClass] = connectionStatus();
        const head = el('div', 'watch-head');
        head.append(el('strong', null, `감시 중 ${state.watches.length}`));
        head.append(el('span', `watch-connection ${connectionClass}`, `● ${connection}`));
        if (paused.length) {
            const resume = el('button', 'watch-action-button', state.confirming?.action === 'watch-resume' ? '정말 모두 재개' : '모두 재개');
            resume.disabled = state.busy;
            resume.addEventListener('click', () => resumeWatch('all'));
            head.append(resume);
        }
        if (active) {
            const stop = el('button', `watch-action-button ${state.confirming?.action === 'watch-stop-all' ? 'armed' : ''}`, state.confirming?.action === 'watch-stop-all' ? '정말 전체 정지' : '전체 정지');
            stop.disabled = state.busy;
            stop.addEventListener('click', stopAllWatches);
            head.append(stop);
        }
        box.append(head);
        if (!state.watches.length) {
            box.append(note('조건 감시 중인 주문이 없습니다'));
            return;
        }
        const table = el('div', 'watch-table');
        const columns = el('div', 'watch-row watch-header');
        for (const label of ['심볼', '수량', '구분', '가격', '조건 요약', '상태', '']) columns.append(el('span', null, label));
        table.append(columns);
        for (const watch of state.watches) {
            const row = el('div', 'watch-row');
            const direction = chaseDirection(watch.known || watch);
            row.append(
                el('span', 'watch-symbol', chaseSymbolLabel(watch.symbol, [watch.symbol])),
                el('span', 'watch-quantity', formatQuantity(watch.known?.origQty ?? '')),
                el('span', `chase-direction ${direction?.includes('Long') || direction === 'Buy' ? 'buy' : 'sell'}`, direction || `${watch.side}`),
                el('span', 'watch-price', formatPrice(watch.known?.price ?? '', null)),
                el('span', 'watch-condition', watchConditionSummary(watch)),
                el('span', 'watch-state', watchStateText(watch)),
            );
            const actions = el('span', 'watch-actions');
            if (['ARMED', 'TRIGGERED', 'CHASING'].includes(watch.state)) actions.append(watchAction(watch, 'disarm', state.confirming?.action === 'watch-disarm' && state.confirming.id === watch.id ? '정말 해제' : '해제'));
            if (watch.state === 'PAUSED') actions.append(watchAction(watch, 'resume', state.confirming?.action === 'watch-resume' && state.confirming.ids === watch.id ? '정말 재개' : '재개'), watchAction(watch, 'disarm', '해제'));
            row.append(actions);
            table.append(row);
        }
        box.append(table);
        if (state.watchResumePreview) {
            const preview = el('div', 'resume-preview');
            for (const item of state.watchResumePreview) {
                preview.append(el('div', null, `${item.symbol || item.id}: ${resumePreviewText(item)}`));
            }
            box.append(preview);
        }
    }

    function settingsBox() {
        const box = el('div', 'watch-settings');
        const toggle = el('button', 'settings-toggle', `설정 ${state.settingsOpen ? 'v' : '>'}`);
        toggle.addEventListener('click', async () => {
            state.settingsOpen = !state.settingsOpen;
            if (state.settingsOpen && !state.watchSettings) await loadWatchSettings();
            renderData();
        });
        box.append(toggle);
        if (!state.settingsOpen) return box;
        const settings = state.watchSettings || {};
        const fields = [
            ['minIntervalMs', '수정 최소 간격(ms)', 200],
            ['maxPerMinute', '분당 최대 수정', 1],
            ['restIntervalMs', '조회 감시 간격(ms)', 1000],
            ['gapMs', '공백 기준(ms)', 15000],
        ];
        const inputs = {};
        for (const [key, label, min] of fields) {
            const row = el('div', 'settings-row');
            row.append(el('label', null, label));
            const input = el('input', 'settings-input');
            input.type = 'number';
            input.min = String(min);
            input.step = '1';
            input.value = settings[key] ?? '';
            inputs[key] = input;
            row.append(input, el('span', 'condition-hint', `최소 ${min}`));
            box.append(row);
        }
        const save = el('button', 'condition-arm', '저장');
        save.addEventListener('click', async () => {
            const next = {};
            for (const [key, label, min] of fields) {
                const value = Number(inputs[key].value);
                if (!Number.isInteger(value) || value < min) {
                    state.message = `${label}: ${min} 이상의 양의 정수만 입력하세요`;
                    renderData();
                    return;
                }
                next[key] = value;
            }
            const response = await send({ kind: 'WATCH_SETTINGS_SET', settings: next });
            const invalid = response.kind === 'INVALID'
                ? response
                : response.settings?.kind === 'INVALID' ? response.settings : null;
            if (!invalid && response.kind === 'WATCH_SETTINGS') state.watchSettings = response.settings;
            state.message = invalid?.reason || (response.kind === 'WATCH_SETTINGS' ? '감시 설정을 저장했습니다' : (response.message || '감시 설정을 저장하지 못했습니다'));
            renderData();
        });
        box.append(save);
        return box;
    }

    function chaseHeader() {
        const row = el('div', 'chase-tr chase-th');
        row.append(
            el('span', 'chase-symbol', '심볼'),
            el('span', 'chase-quantity', '수량'),
            el('span', 'chase-direction', '구분'),
            el('span', 'chase-price', '가격'),
            el('span', 'chase-action', ''),
        );
        return row;
    }

    function chaseTable() {
        const box = el('div', 'table chase-table');
        const watchBox = el('div', 'watch-list');
        renderWatchListInto(watchBox);
        box.append(watchBox);
        if (state.chaseLoading) {
            box.append(note('미체결 주문을 읽는 중입니다'));
            chaseView = { root: box, watchBox };
            return box;
        }

        const orderBox = el('div', 'chase-orders');
        const orders = state.chaseOrders.filter(chaseVisible);
        const symbols = [...new Set(orders.map((order) => order.symbol))];
        const currentOrders = orders
            .filter((order) => order.symbol === state.symbol)
            .sort((a, b) => String(a.orderId).localeCompare(String(b.orderId)));
        if (!currentOrders.length) {
            orderBox.append(note(`이 심볼(${state.symbol})에는 Chase할 주문이 없습니다`));
            if (orders.some((order) => order.symbol !== state.symbol)) {
                orderBox.append(note('다른 심볼 주문은 그 심볼 화면에서 Chase할 수 있습니다'));
            }
        }

        const grouped = new Map();
        for (const order of orders) {
            if (order.symbol === state.symbol) continue;
            if (!grouped.has(order.symbol)) grouped.set(order.symbol, []);
            grouped.get(order.symbol).push(order);
        }
        const hasExpandedOrders = [...grouped.entries()].some(([symbol]) => state.chaseExpandedSymbols.has(symbol));
        if (currentOrders.length || hasExpandedOrders) orderBox.append(chaseHeader());
        for (const order of currentOrders) orderBox.append(chaseRow(order, { current: true, symbols }));
        for (const [symbol, symbolOrders] of [...grouped.entries()].sort(([a], [b]) => a.localeCompare(b))) {
            symbolOrders.sort((a, b) => String(a.orderId).localeCompare(String(b.orderId)));
            const expanded = state.chaseExpandedSymbols.has(symbol);
            const group = el('div', 'chase-group');
            const toggle = el('button', 'chase-group-toggle');
            toggle.append(
                el('span', null, `다른 심볼 ${symbol} ${symbolOrders.length}건 ${expanded ? 'v' : '>'}`),
                el('span', 'chase-hint', ' · 그 심볼 화면에서 Chase'),
            );
            toggle.addEventListener('click', () => {
                if (expanded) state.chaseExpandedSymbols.delete(symbol);
                else state.chaseExpandedSymbols.add(symbol);
                renderData();
            });
            const move = el('button', 'chase-move', '이동');
            move.disabled = !futuresUrl(symbol);
            move.addEventListener('click', () => moveToSymbol(symbol));
            group.append(toggle, move);
            orderBox.append(group);
            if (expanded) for (const order of symbolOrders) orderBox.append(chaseRow(order, { symbols }));
        }
        box.append(orderBox, settingsBox());
        chaseView = { root: box, watchBox, orderBox };
        return box;
    }

    function messageArea() {
        const box = el('div', 'message-area');
        if (state.message) box.append(setRichText(el('div', 'message'), state.message));
        const confirming = state.confirming?.action === 'chase' ? state.confirming.order : null;
        if (confirming) {
            const direction = chaseDirection(confirming) ?? 'Unknown';
            const symbols = [...new Set(state.chaseOrders.filter(chaseVisible).map((order) => order.symbol))];
            const symbolLabel = chaseSymbolLabel(confirming.symbol, symbols);
            const detail = el('div', 'confirm-detail');
            detail.append(
                el('span', null, `주문 ID ${confirming.orderId} · ${symbolLabel} · 수량 ${formatQuantity(confirming.origQty)} · `),
                el('span', `chase-direction ${chaseDirectionClass(confirming)}`, direction),
                el(
                    'span',
                    null,
                    ` · 가격 ${formatPrice(confirming.price, confirming.priceDecimals)} · 감소전용 ${confirming.reduceOnly === true ? '예' : '아니오'}`,
                ),
            );
            box.append(detail);
            const pnl = expectedPnlLine(confirming);
            if (pnl) box.append(pnl);
            if (confirming.reduceOnly !== true) box.append(el('div', 'warn', '체결되면 포지션이 늘어납니다'));
            const back = el('button', 'back', '되돌리기');
            back.addEventListener('click', () => {
                clearConfirm();
                renderData();
            });
            box.append(back);
        }
        const watchConfirm = state.confirming;
        if (watchConfirm?.action === 'watch-arm' && state.conditionForm) {
            box.append(el('div', 'confirm-detail', `조건 감시 확인: ${conditionSummary(state.conditionForm.order, state.conditionForm)}`));
            const pnl = expectedPnlLine(state.conditionForm.order);
            if (pnl) box.append(pnl);
        }
        if (watchConfirm?.action === 'watch-disarm') box.append(el('div', 'confirm-detail', '이 감시를 해제하려면 목록의 해제 버튼을 한 번 더 누르세요'));
        if (watchConfirm?.action === 'watch-stop-all') box.append(el('div', 'confirm-detail', '활성 감시를 모두 멈추려면 전체 정지 버튼을 한 번 더 누르세요'));
        if (watchConfirm?.action === 'watch-resume' && state.watchResumePreview) {
            box.append(el('div', 'confirm-detail', '재개 미리보기'));
            for (const item of state.watchResumePreview) {
                box.append(el('div', 'resume-preview-line', `${item.symbol || item.id}: ${resumePreviewText(item)}`));
            }
        }
        return box;
    }

    function footer() {
        const box = el('div', 'footer');
        const sendCount = state.plan?.totals?.sendCount ?? 0;

        const runLabel =
            state.confirming === 'place'
                ? `정말 실행 — ${state.symbol} ${state.input.side} ${sendCount}건`
                : `${sendCount}건 주문 실행`;
        const button = el('button', `run live ${state.confirming === 'place' ? 'armed' : ''}`, runLabel);
        const unknown = state.lastExecution?.summary?.unknown ?? 0;
        const shortMargin = state.plan?.margin?.kind === 'INSUFFICIENT';
        button.disabled =
            state.busy || state.needKey || !state.planId || sendCount === 0 || unknown > 0 || shortMargin;
        button.addEventListener('click', place);
        box.append(button);

        if (unknown > 0 || (state.lastExecution?.summary?.pending ?? 0) > 0) {
            const resumeButton = el('button', 'resume', '조회 후 이어서 보내기');
            resumeButton.disabled = state.busy;
            resumeButton.addEventListener('click', resume);
            box.append(resumeButton);
        }

        const cancelLabel =
            state.confirming === 'cancel'
                ? `정말 취소 — 직접 건 주문도 사라집니다`
                : `${state.symbol} 미체결 전체 취소`;
        const cancelButton = el('button', `cancel ${state.confirming === 'cancel' ? 'armed' : ''}`, cancelLabel);
        cancelButton.disabled = state.busy;
        cancelButton.addEventListener('click', cancelAll);
        box.append(cancelButton);

        if (state.confirming) {
            const back = el('button', 'back', '되돌리기');
            back.addEventListener('click', () => {
                clearConfirm();
                render();
            });
            box.append(back);
        }

        if (state.account) {
            box.append(el('div', 'open', `미체결 ${state.account.openOrders.length}건`));
        }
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
        const mkField = (labelText, control, unitText = '') => {
            const box = el('label', 'auto-field');
            box.append(el('span', 'auto-field-label', labelText), control);
            if (unitText) box.append(el('span', 'auto-field-unit', unitText));
            return box;
        };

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
        rootBox.append(posCard, tpCard, slCard, dcaCard, reentryCard, footerNote);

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
            let idleCommitTimer = null;
            const clearIdleTimer = () => {
                if (idleCommitTimer) {
                    clearTimeout(idleCommitTimer);
                    idleCommitTimer = null;
                }
            };
            const commitValue = ({ silentInvalid = false, keepRawValue = false } = {}) => {
                clearIdleTimer();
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
            input.addEventListener('keydown', (event) => {
                if (event.key === 'Enter') {
                    event.preventDefault();
                    commitValue();
                    input.blur();
                } else if (event.key === 'Escape') {
                    clearIdleTimer();
                    event.preventDefault();
                    const saved = ruleForKey(state.autoSelectedKey)[field];
                    input.value = saved !== undefined ? String(saved) : '';
                    input.blur();
                    syncAutoView();
                }
            });
            input.addEventListener('input', () => {
                clearIdleTimer();
                // 0.7초 동안 추가 입력이 없으면 유효한 값에 한해 자동 저장·백엔드 동기화한다.
                idleCommitTimer = setTimeout(() => {
                    idleCommitTimer = null;
                    commitValue({ silentInvalid: true, keepRawValue: true });
                }, 700);
                syncAutoView();
            });
            input.addEventListener('change', () => {
                commitValue();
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
            const finalAvgTag = sim.finalAvgPrice ? ` · 평단 ${sim.finalAvgPrice}` : '';
            const finalSummary = sim.finalQty ? `완주 시 ${sim.finalQty} ${baseAsset}${finalAvgTag}` : '';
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
                const finalAvgTag = hasRealPrice && sim.finalAvgPrice ? ` · 평단 ${sim.finalAvgPrice}` : '';
                setRichText(
                    autoView.dcaStatusText,
                    `가정(${simDir} ${simQty} ${baseAsset}${priceTag}) · 0/${dcaMaxCount}회 · 갭 ${dcaGap}${dcaGapSign} · 완주 시 ${sim.finalQty} ${baseAsset}${finalAvgTag}`,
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
        const response = await send({ kind: 'ACCUM_SNAPSHOT', symbol: state.symbol });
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

        function makeField(labelText, inputEl, unitText = '') {
            const box = el('label', 'auto-field');
            box.append(el('span', 'auto-field-label', labelText), inputEl);
            if (unitText) box.append(el('span', 'auto-field-unit', unitText));
            return box;
        }

        // --- 1. Maker Chase TWAP 카드 ---
        const twapCard = el('div', 'auto-card');
        const twapHead = el('div', 'auto-card-head');
        const twapTitle = el('span', 'auto-title', '1) Maker Chase TWAP (시간 분할)');
        const twapBadge = el('span', 'auto-badge', '대기');
        twapHead.append(twapTitle, twapBadge);

        const twapDir = el('select', 'auto-select wide');
        for (const [val, txt] of [['LONG', 'LONG (매수)'], ['SHORT', 'SHORT (매도)']]) {
            const opt = el('option', val.toLowerCase(), txt);
            opt.value = val;
            twapDir.append(opt);
        }
        twapDir.value = 'LONG';

        const twapMode = el('select', 'auto-select wide');
        for (const [val, txt] of [['OPEN', '신규 진입'], ['CLOSE', '포지션 청산']]) {
            const opt = el('option', '', txt);
            opt.value = val;
            twapMode.append(opt);
        }
        twapMode.value = 'OPEN';

        const twapTotalQty = el('input');
        twapTotalQty.type = 'number';
        twapTotalQty.step = 'any';
        twapTotalQty.min = '0';
        twapTotalQty.value = '0.1';

        const twapSplitCount = el('input');
        twapSplitCount.type = 'number';
        twapSplitCount.step = '1';
        twapSplitCount.min = '1';
        twapSplitCount.value = '5';

        const twapMinutes = el('input');
        twapMinutes.type = 'number';
        twapMinutes.step = 'any';
        twapMinutes.min = '0';
        twapMinutes.value = '10';

        const twapLimit = el('input');
        twapLimit.type = 'number';
        twapLimit.step = 'any';
        twapLimit.min = '0';
        twapLimit.placeholder = '선택';
        twapLimit.value = '';

        const twapRow1 = el('div', 'auto-grid-3');
        twapRow1.append(
            makeField('방향', twapDir),
            makeField('유형', twapMode),
            makeField('총수량', twapTotalQty),
        );
        const twapRow2 = el('div', 'auto-grid-3');
        twapRow2.append(
            makeField('분할', twapSplitCount, '회'),
            makeField('시간', twapMinutes, '분'),
            makeField('가격제한', twapLimit, '$'),
        );

        const twapInfo = el('div', 'auto-hint', '');
        const twapStatusLine = el('div', 'auto-hint', '');
        const twapOtherJobs = el('div', 'auto-hint', '');

        const twapActions = el('div', 'auto-inline');
        const twapBtn = el('button', 'auto-btn primary', 'TWAP 시작');
        twapBtn.type = 'button';
        twapActions.append(twapBtn);

        twapBtn.addEventListener('click', async () => {
            if (state.busy || !state.symbol) return;
            const activeJob = state.accumSnapshot?.twap?.currentJob;
            state.busy = true;
            renderData();
            try {
                if (activeJob) {
                    const res = await send({ kind: 'TWAP_STOP', symbol: state.symbol });
                    state.message = res?.status?.lastStatus?.message || res?.message || 'TWAP 정지 완료';
                } else {
                    const res = await send({
                        kind: 'TWAP_START',
                        config: {
                            symbol: state.symbol,
                            direction: twapDir.value,
                            mode: twapMode.value,
                            totalQty: Number(twapTotalQty.value),
                            splitCount: Number(twapSplitCount.value),
                            totalMinutes: Number(twapMinutes.value),
                            limitPrice: twapLimit.value.trim() ? Number(twapLimit.value) : null,
                        },
                    });
                    if (res?.kind === 'NEED_KEY') state.needKey = true;
                    else if (res?.kind === 'TWAP_STARTED') state.message = `${state.symbol} TWAP 시작 (1회차 즉시 발주)`;
                    else state.message = res?.message || 'TWAP 시작 실패';
                }
            } finally {
                state.busy = false;
            }
            await refreshAccumSnapshot({ silent: true });
        });

        twapCard.append(twapHead, twapRow1, twapRow2, twapInfo, twapStatusLine, twapOtherJobs, twapActions);

        for (const ctrl of [twapDir, twapMode, twapTotalQty, twapSplitCount, twapMinutes, twapLimit]) {
            ctrl.addEventListener('input', () => syncAccumView());
            ctrl.addEventListener('change', () => syncAccumView());
        }

        // --- 2. 거래량 급증 분할 진입 카드 ---
        const volCard = el('div', 'auto-card');
        const volHead = el('div', 'auto-card-head');
        const volTitle = el('span', 'auto-title', '2) 거래량 급증 분할 진입 (Chase)');
        const volBadge = el('span', 'auto-badge', '대기');
        volHead.append(volTitle, volBadge);

        const volDir = el('select', 'auto-select wide');
        for (const [val, txt] of [['LONG', 'LONG (매수)'], ['SHORT', 'SHORT (매도)']]) {
            const opt = el('option', val.toLowerCase(), txt);
            opt.value = val;
            volDir.append(opt);
        }
        volDir.value = 'LONG';

        const volSignalSymbol = el('input');
        volSignalSymbol.type = 'text';
        volSignalSymbol.placeholder = 'BTCUSDT';
        volSignalSymbol.style.textTransform = 'uppercase';
        volSignalSymbol.value = state.symbol?.endsWith('USDC') && state.symbol.length > 4
            ? `${state.symbol.slice(0, -4)}USDT`
            : (state.symbol || 'BTCUSDT');

        const volInterval = el('select', 'auto-select');
        for (const tf of ['1m', '5m', '15m']) {
            const opt = el('option', '', tf);
            opt.value = tf;
            volInterval.append(opt);
        }
        volInterval.value = '1m';

        const volQty = el('input');
        volQty.type = 'number';
        volQty.step = 'any';
        volQty.min = '0';
        volQty.value = '0.02';

        const volMult = el('input');
        volMult.type = 'number';
        volMult.step = '0.1';
        volMult.min = '0.1';
        volMult.value = '2.5';

        const volMoveMode = el('select', 'auto-select');
        for (const [val, txt] of [['DROP', '음봉'], ['RISE', '양봉'], ['ANY', '무관']]) {
            const opt = el('option', '', txt);
            opt.value = val;
            volMoveMode.append(opt);
        }
        volMoveMode.value = 'DROP';

        const volMoveVal = el('input');
        volMoveVal.type = 'number';
        volMoveVal.step = 'any';
        volMoveVal.min = '0';
        volMoveVal.value = '0.1';

        const volMoveUnit = el('select', 'auto-select');
        for (const [val, txt] of [['PCT', '%'], ['USD', '$']]) {
            const opt = el('option', '', txt);
            opt.value = val;
            volMoveUnit.append(opt);
        }
        volMoveUnit.value = 'PCT';

        const volMaxCount = el('input');
        volMaxCount.type = 'number';
        volMaxCount.step = '1';
        volMaxCount.min = '1';
        volMaxCount.max = '1000';
        volMaxCount.value = '5';

        const volLossOnly = el('input');
        volLossOnly.type = 'checkbox';
        const volLossLabel = el('label', 'auto-check');
        volLossLabel.append(volLossOnly, el('span', '', '현재 포지션 손실일 때만 물타기'));

        const volRow1 = el('div', 'auto-grid-3');
        volRow1.append(
            makeField('방향', volDir),
            makeField('신호심볼', volSignalSymbol),
            makeField('봉', volInterval),
        );

        const moveComboWrap = el('div', 'auto-field-combo');
        moveComboWrap.append(volMoveVal, volMoveUnit);

        const volRow2 = el('div', 'auto-grid-3');
        volRow2.append(
            makeField('1회 수량', volQty),
            makeField('거래량 배수', volMult, 'x'),
            makeField('최대 횟수', volMaxCount, '회'),
        );

        const volRow3 = el('div', 'auto-grid-2');
        volRow3.append(
            makeField('캔들', volMoveMode),
            makeField('변동폭', moveComboWrap),
        );

        const volRow4 = el('div', 'auto-inline');
        volRow4.append(volLossLabel);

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

        const volInfo = el('div', 'auto-hint', '');
        const volStatusLine = el('div', 'auto-hint', '');
        const volOtherJobs = el('div', 'auto-hint', '');

        const volActions = el('div', 'auto-inline');
        const volBtn = el('button', 'auto-btn primary', '거래량 감시 시작');
        volBtn.type = 'button';
        volActions.append(volBtn);

        volBtn.addEventListener('click', async () => {
            if (state.busy || !state.symbol) return;
            const activeJob = state.accumSnapshot?.vol?.currentJob;
            state.busy = true;
            renderData();
            try {
                if (activeJob) {
                    const res = await send({ kind: 'VOL_STOP', symbol: state.symbol });
                    state.message = res?.status?.lastStatus?.message || res?.message || '거래량 감시 정지 완료';
                } else {
                    const res = await send({
                        kind: 'VOL_START',
                        config: {
                            symbol: state.symbol,
                            signalSymbol: volSignalSymbol.value.trim().toUpperCase(),
                            direction: volDir.value,
                            interval: volInterval.value,
                            quantity: Number(volQty.value),
                            volumeMultiplier: Number(volMult.value),
                            moveMode: volMoveMode.value,
                            moveThreshold: volMoveVal.value === '' ? 0.1 : Number(volMoveVal.value),
                            moveUnit: volMoveUnit.value,
                            maxCount: Number(volMaxCount.value),
                            lossOnly: volLossOnly.checked,
                        },
                    });
                    if (res?.kind === 'NEED_KEY') state.needKey = true;
                    else if (res?.kind === 'VOL_STARTED') state.message = `${state.symbol} 거래량 급증 감시 시작`;
                    else state.message = res?.message || '거래량 감시 시작 실패';
                }
            } finally {
                state.busy = false;
            }
            await refreshAccumSnapshot({ silent: true });
        });

        volCard.append(volHead, volRow1, volRow2, volRow3, volRow4, volGauge, volInfo, volStatusLine, volOtherJobs, volActions);
        rootBox.append(twapCard, volCard);

        volSignalSymbol.addEventListener('blur', () => {
            volSignalSymbol.value = volSignalSymbol.value.trim().toUpperCase();
        });
        for (const ctrl of [volDir, volSignalSymbol, volInterval, volQty, volMult, volMoveMode, volMoveVal, volMoveUnit, volMaxCount, volLossOnly]) {
            ctrl.addEventListener('input', () => syncAccumView());
            ctrl.addEventListener('change', () => syncAccumView());
        }

        function loadSavedForSymbol(sym, snapshot) {
            const twapCfg = snapshot?.twap?.currentJob || snapshot?.twap?.savedConfig;
            if (twapCfg) {
                twapDir.value = twapCfg.direction || 'LONG';
                twapMode.value = twapCfg.mode || 'OPEN';
                if (twapCfg.totalQty > 0) twapTotalQty.value = String(twapCfg.totalQty);
                if (twapCfg.splitCount >= 1) twapSplitCount.value = String(twapCfg.splitCount);
                if (twapCfg.totalMinutes >= 0) twapMinutes.value = String(twapCfg.totalMinutes);
                twapLimit.value = twapCfg.limitPrice > 0 ? String(twapCfg.limitPrice) : '';
            }
            const volJobCfg = snapshot?.vol?.currentJob?.config || snapshot?.vol?.savedConfig;
            const defaultSigSym = sym && sym.endsWith('USDC') && sym.length > 4
                ? `${sym.slice(0, -4)}USDT`
                : (sym || 'BTCUSDT');
            if (volJobCfg) {
                volDir.value = volJobCfg.direction || 'LONG';
                volSignalSymbol.value = volJobCfg.signalSymbol || defaultSigSym;
                volInterval.value = volJobCfg.interval || '1m';
                if (volJobCfg.quantity > 0) volQty.value = String(volJobCfg.quantity);
                if (volJobCfg.volumeMultiplier > 0) volMult.value = String(volJobCfg.volumeMultiplier);
                volMoveMode.value = volJobCfg.moveMode || 'DROP';
                if (volJobCfg.moveThreshold >= 0) volMoveVal.value = String(volJobCfg.moveThreshold);
                volMoveUnit.value = volJobCfg.moveUnit || 'PCT';
                if (volJobCfg.maxCount >= 1) volMaxCount.value = String(volJobCfg.maxCount);
                volLossOnly.checked = Boolean(volJobCfg.lossOnly);
            } else {
                volSignalSymbol.value = defaultSigSym;
                volMoveVal.value = '0.1';
            }
        }

        accumView = {
            root: rootBox,
            twapBadge,
            twapDir,
            twapMode,
            twapTotalQty,
            twapSplitCount,
            twapMinutes,
            twapLimit,
            twapInfo,
            twapStatusLine,
            twapOtherJobs,
            twapBtn,
            volBadge,
            volDir,
            volSignalSymbol,
            volInterval,
            volQty,
            volMult,
            volMoveMode,
            volMoveVal,
            volMoveUnit,
            volMaxCount,
            volLossOnly,
            volGauge,
            volGaugeText,
            volGaugeFill,
            volGaugeCond,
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
        const twapStatus = snap?.twap;
        const twapJob = twapStatus?.currentJob || null;

        // 1. TWAP 동기화
        const tLocked = Boolean(twapJob);
        for (const ctrl of [
            accumView.twapDir,
            accumView.twapMode,
            accumView.twapTotalQty,
            accumView.twapSplitCount,
            accumView.twapMinutes,
            accumView.twapLimit,
        ]) {
            ctrl.disabled = tLocked;
        }
        accumView.twapDir.className = `auto-select wide ${accumView.twapDir.value === 'SHORT' ? 'short' : 'long'}`;

        if (twapJob) {
            const statusText = twapJob.activeOrder
                ? `추격중 ${twapJob.executedCount + 1}/${twapJob.splitCount}`
                : (twapJob.waitingForPrice ? `가격대기 ${twapJob.executedCount}/${twapJob.splitCount}` : `대기중 ${twapJob.executedCount}/${twapJob.splitCount}`);
            accumView.twapBadge.textContent = statusText;
            accumView.twapBadge.className = 'auto-badge on';
            accumView.twapBtn.textContent = 'TWAP 정지 (미체결 취소)';
            accumView.twapBtn.disabled = state.busy;

            const remainQty = Math.max(0, Number((twapJob.totalQty - twapJob.executedQty).toFixed(8)));
            if (twapJob.activeOrder) {
                setRichText(
                    accumView.twapInfo,
                    `진행 ${twapJob.executedCount}/${twapJob.splitCount}회 · 체결 ${twapJob.executedQty}/${twapJob.totalQty} (잔여 ${remainQty}) · Chase @ ${twapJob.activeOrder.price}`,
                );
            } else if (twapJob.waitingForPrice) {
                setRichText(
                    accumView.twapInfo,
                    `진행 ${twapJob.executedCount}/${twapJob.splitCount}회 · 가격 조건 대기 (${twapJob.waitReason})`,
                );
            } else {
                const remainMs = Math.max(0, Number(twapJob.nextRunAt || 0) - Date.now());
                setRichText(
                    accumView.twapInfo,
                    `진행 ${twapJob.executedCount}/${twapJob.splitCount}회 · 누적 ${twapJob.executedQty} · 다음 회차 ${formatCountdownMs(remainMs)} 후 (완전 체결 후 대기)`,
                );
            }
        } else {
            accumView.twapBadge.textContent = '대기';
            accumView.twapBadge.className = 'auto-badge';
            accumView.twapBtn.textContent = 'TWAP 시작';
            accumView.twapBtn.disabled = state.busy;

            const qty = Math.max(0, Number(accumView.twapTotalQty.value) || 0);
            const splits = Math.max(1, Math.round(Number(accumView.twapSplitCount.value) || 1));
            const mins = Math.max(0, Number(accumView.twapMinutes.value) || 0);
            const sliceEst = splits > 0 ? (qty / splits).toFixed(4) : '0';
            const intervalSec = splits > 1 ? Math.round((mins * 60) / (splits - 1)) : 0;
            const limitTxt = accumView.twapLimit.value.trim()
                ? `${accumView.twapDir.value === 'LONG' && accumView.twapMode.value === 'OPEN' || accumView.twapDir.value === 'SHORT' && accumView.twapMode.value === 'CLOSE' ? '상한' : '하한'} ${accumView.twapLimit.value}$`
                : '가격제한 없음';
            setRichText(
                accumView.twapInfo,
                `회당 ≈ ${sliceEst} · 1회 즉시 + 이후 ${formatCountdownMs(intervalSec * 1000)} 간격(체결 후 카운트) · ${limitTxt}`,
            );
        }

        const otherTwap = (twapStatus?.activeJobs || []).filter((j) => j.symbol !== state.symbol);
        accumView.twapOtherJobs.hidden = otherTwap.length === 0;
        if (otherTwap.length) {
            accumView.twapOtherJobs.textContent = `다른 실행 중: ${otherTwap.map((j) => `${j.symbol}(${j.executedCount}/${j.splitCount})`).join(', ')}`;
        }
        accumView.twapStatusLine.hidden = !twapStatus?.lastStatus?.message;
        if (twapStatus?.lastStatus?.message) {
            setRichText(accumView.twapStatusLine, `최근: ${twapStatus.lastStatus.message}`);
        }

        // 2. 거래량 급증 동기화
        const volStatus = snap?.vol;
        const volJob = volStatus?.currentJob || null;
        const vLocked = Boolean(volJob);
        for (const ctrl of [
            accumView.volDir,
            accumView.volSignalSymbol,
            accumView.volInterval,
            accumView.volQty,
            accumView.volMult,
            accumView.volMoveMode,
            accumView.volMoveVal,
            accumView.volMoveUnit,
            accumView.volMaxCount,
            accumView.volLossOnly,
        ]) {
            ctrl.disabled = vLocked;
        }
        accumView.volDir.className = `auto-select wide ${accumView.volDir.value === 'SHORT' ? 'short' : 'long'}`;

        if (volJob) {
            const cfg = volJob.config;
            accumView.volBadge.textContent = volJob.activeOrder
                ? `체결추격 ${volJob.executedCount + 1}/${cfg.maxCount}`
                : `감시중 ${volJob.executedCount}/${cfg.maxCount}`;
            accumView.volBadge.className = 'auto-badge on';
            accumView.volBtn.textContent = '감시 정지';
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
                    `[${sigLabel} ${cfg.interval}] 거래량 ${candle.volume.toFixed(1)} / 20봉 평균 ${base.avgVolume.toFixed(1)} = ${ratio.toFixed(2)}x (목표 ${cfg.volumeMultiplier}x) · 변동 ${movePct >= 0 ? '+' : ''}${movePct.toFixed(2)}% (${moveDiff >= 0 ? '+' : ''}${moveDiff.toFixed(1)}$)`,
                );
                const condLabel = volJob.activeOrder
                    ? `Chase 주문 중(${cfg.symbol}): ${volJob.activeOrder.side} ${volJob.activeOrder.origQty} @ ${volJob.activeOrder.price}`
                    : (evalInfo?.reason || '조건 감시 중');
                setRichText(accumView.volGaugeCond, `상태: ${condLabel}`);
            } else {
                accumView.volGauge.hidden = true;
            }
            const routeText = cfg.signalSymbol && cfg.signalSymbol !== cfg.symbol
                ? `${cfg.signalSymbol}→${cfg.symbol}`
                : cfg.symbol;
            const perAligned = Number(volJob.alignedQty || 0);
            const plannedTotal = Number((perAligned * cfg.maxCount).toFixed(8));
            const remainTotal = Number((Math.max(0, cfg.maxCount - volJob.executedCount) * perAligned).toFixed(8));
            setRichText(
                accumView.volInfo,
                `${routeText} ${cfg.interval}봉 · 회당 ${volJob.alignedQty} × ${cfg.maxCount}회 · 누적 ${volJob.executedQty}/${plannedTotal} (잔여 ${remainTotal}) · ${cfg.lossOnly ? '손실 시만' : '손실 무관'} · 1봉 1회`,
            );
        } else {
            accumView.volBadge.textContent = '대기';
            accumView.volBadge.className = 'auto-badge';
            accumView.volBtn.textContent = '거래량 감시 시작';
            accumView.volBtn.disabled = state.busy;
            accumView.volGauge.hidden = true;

            const moveText = accumView.volMoveMode.value === 'DROP'
                ? '음봉'
                : (accumView.volMoveMode.value === 'RISE' ? '양봉' : '무관');
            const unitText = accumView.volMoveUnit.value === 'USD' ? '$' : '%';
            const sigPreview = accumView.volSignalSymbol.value.trim().toUpperCase() || state.symbol || 'BTCUSDT';
            const thresholdText = accumView.volMoveVal.value === '' ? '0.1' : accumView.volMoveVal.value;
            const perQty = Math.max(0, Number(accumView.volQty.value) || 0);
            const maxCnt = Math.min(1000, Math.max(1, Math.round(Number(accumView.volMaxCount.value) || 1)));
            const totalQty = Number((perQty * maxCnt).toFixed(8));
            setRichText(
                accumView.volInfo,
                `[${sigPreview}] 직전 20봉 평균 × ${accumView.volMult.value || 2.5}배 & ${moveText} ${thresholdText}${unitText} 이상 → ${state.symbol} 회당 ${perQty} × ${maxCnt}회 (완주 시 총 ${totalQty} · ${accumView.volLossOnly.checked ? '손실 시만' : '무관'})`,
            );
        }

        const otherVol = (volStatus?.activeJobs || []).filter((j) => j.symbol !== state.symbol);
        accumView.volOtherJobs.hidden = otherVol.length === 0;
        if (otherVol.length) {
            accumView.volOtherJobs.textContent = `다른 감시 중: ${otherVol.map((j) => `${j.symbol}(${j.executedCount}/${j.config.maxCount})`).join(', ')}`;
        }
        accumView.volStatusLine.hidden = !volStatus?.lastStatus?.message;
        if (volStatus?.lastStatus?.message) {
            setRichText(accumView.volStatusLine, `최근: ${volStatus.lastStatus.message}`);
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
        if (limits.kind === 'LIMITS') {
            state.limits = limits;
            if (limits.autoSchema) {
                AUTO_SCHEMA = limits.autoSchema;
                migrateGlobalAutoRules();
            }
        }
        const key = await send({ kind: 'KEY_STATUS' });
        state.needKey = key.kind !== 'READY';
        render();
        watchUrl();
        watchBookClicks();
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
