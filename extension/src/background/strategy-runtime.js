// 백그라운드 전략 컨트롤러가 공통으로 쓰는 상태 알림·저장 복원·활성 주문·포지션 추적·락 명령 런타임.

import * as api from './binance.js';
import * as exec from './execution.js';
import { hasCredentials } from './keys.js';
import { MutexBusyError } from '../core/mutex.js';
import { decimalsOf } from '../core/decimal.js';
import { toSymbolRules } from '../core/filters.js';
import { isPostOnlyRejectError, normalizeSymbol, splitPositionKey } from '../core/chase.js';
import { pickPosition } from '../core/watch.js';

const breakoutTpPriorityUntil = new Map();

/** 돌파 주문 체결 및 전용 익절(chs-btp) 등록 중 auto-tp 합산을 잠시 유예한다. */
export function claimBreakoutTpPriority(key, ttlMs = 10_000) {
    if (!key) return;
    breakoutTpPriorityUntil.set(key, Date.now() + Math.max(500, Number(ttlMs) || 10_000));
}

export function releaseBreakoutTpPriority(key) {
    if (!key) return;
    breakoutTpPriorityUntil.delete(key);
}

export function hasBreakoutTpPriority(key) {
    if (!key) return false;
    const until = breakoutTpPriorityUntil.get(key) || 0;
    if (until <= 0) return false;
    if (Date.now() > until) {
        breakoutTpPriorityUntil.delete(key);
        return false;
    }
    return true;
}

/** UI 갱신 콜백, 스로틀 notifyUi, 심볼별/전역 상태 메시지를 통합 관리한다. */
export function createUiNotifier({ throttleMs = 400 } = {}) {
    let onMutatedCallback = null;
    let lastStatus = null;
    let lastUiNotifyAt = 0;
    const symbolStatuses = new Map();

    return {
        setOnMutated(cb) {
            onMutatedCallback = cb;
        },
        notify({ force = false } = {}) {
            const now = Date.now();
            if (!force && throttleMs > 0 && (now - lastUiNotifyAt) < throttleMs) return;
            lastUiNotifyAt = now;
            onMutatedCallback?.();
        },
        setStatus(message, { symbol = null, job = null } = {}) {
            const at = Date.now();
            lastStatus = { at, message };
            if (symbol) symbolStatuses.set(symbol, { at, message });
            if (job) {
                job.lastStatusMessage = message;
                job.lastStatusAt = at;
            }
        },
        getLastStatus() {
            return lastStatus;
        },
        getSymbolStatus(symbol) {
            return symbol ? (symbolStatuses.get(symbol) || null) : null;
        },
    };
}

/** `SYMBOL:DIRECTION` 형태의 저장 맵을 정규화해 대상 Map 또는 일반 객체로 복원한다. */
export function hydrateKeyedEntries(rawMap, { resolveKey, normalizeValue, target = null } = {}) {
    const out = target ?? {};
    if (!rawMap || typeof rawMap !== 'object') return out;
    for (const [rawKey, value] of Object.entries(rawMap)) {
        if (!value) continue;
        const [rawSym, rawDir] = String(rawKey).split(':');
        const dirHint = rawDir === 'SHORT' ? 'SHORT' : 'LONG';
        const key = resolveKey(value, rawSym, dirHint);
        if (!key) continue;
        const normalized = normalizeValue ? normalizeValue(value, rawSym, dirHint, key) : value;
        if (!normalized) continue;
        if (out instanceof Map) out.set(key, normalized);
        else out[key] = normalized;
    }
    return out;
}

/** Chase 대상 활성 주문 레코드를 일관된 필드로 생성한다. */
export function createActiveOrderRecord(order, {
    fallbackSymbol = '',
    fallbackSide = '',
    fallbackPositionSide = 'BOTH',
    fallbackPrice = '',
    fallbackQty = '',
    extras = null,
} = {}) {
    return {
        orderId: String(order.orderId),
        clientOrderId: String(order.clientOrderId || ''),
        symbol: order.symbol || fallbackSymbol,
        side: order.side || fallbackSide,
        positionSide: order.positionSide || fallbackPositionSide,
        type: order.type || 'LIMIT',
        price: String(order.price || fallbackPrice),
        origQty: String(order.origQty || fallbackQty),
        executedQty: String(order.executedQty ?? '0'),
        status: order.status || 'NEW',
        modifyTimes: [],
        expectedAmendments: [],
        ...(extras || {}),
    };
}

/** ORDER_TRADE_UPDATE 이벤트를 활성 주문 목록([key, active])과 대조한다. */
export function matchTrackedOrderEvent(order, entries) {
    const cid = String(order?.c ?? order?.clientOrderId ?? '');
    const orderId = String(order?.i ?? order?.orderId ?? '');
    for (const [key, active] of entries) {
        if (!active) continue;
        if ((cid && active.clientOrderId === cid) || (orderId && active.orderId === orderId)) {
            return { key, active, orderId, clientOrderId: cid };
        }
    }
    return null;
}

/** 포지션 보호형 전략(TP/SL)이 공유하는 포지션·시세 캐시 및 스냅샷 동기화 추적기. */
export function createPositionTracker() {
    const positions = new Map();
    const latestPrices = new Map();

    function updatePrice(symbol, update, combined = null) {
        if (!symbol) return;
        const prev = latestPrices.get(symbol) || {};
        const now = Date.now();
        latestPrices.set(symbol, {
            ...prev,
            ...(combined || {}),
            ...(update?.LAST !== undefined ? { LAST: String(update.LAST), lastAt: now } : {}),
            ...(update?.MARK !== undefined ? { MARK: String(update.MARK), markAt: now } : {}),
        });
    }

    function syncSnapshotPositions(enrichedPositions, { onPresent = null, onRemoved = null } = {}) {
        if (!Array.isArray(enrichedPositions)) return false;
        const presentKeys = new Set();
        let removedDirty = false;
        for (const pos of enrichedPositions) {
            presentKeys.add(pos.key);
            const normalized = {
                key: pos.key,
                symbol: pos.symbol,
                positionSide: pos.positionSide,
                direction: pos.direction,
                sizeAbs: pos.sizeAbs,
                entryPrice: pos.entryPrice,
            };
            positions.set(pos.key, normalized);
            onPresent?.(normalized, pos);
            if (pos.lastPrice || pos.markPrice) {
                const existing = latestPrices.get(pos.symbol) || {};
                const now = Date.now();
                const update = {};
                if (pos.lastPrice && (!existing.lastAt || now - existing.lastAt > 10_000)) {
                    update.LAST = pos.lastPrice;
                }
                if (pos.markPrice && (!existing.markAt || now - existing.markAt > 10_000)) {
                    update.MARK = pos.markPrice;
                }
                if (Object.keys(update).length) updatePrice(pos.symbol, update);
            }
        }
        for (const key of [...positions.keys()]) {
            if (!presentKeys.has(key)) {
                positions.delete(key);
                if (onRemoved?.(key)) removedDirty = true;
            }
        }
        return removedDirty;
    }

    async function refreshFreshPosition(key, { onMissing = null } = {}) {
        const { symbol, positionSide } = splitPositionKey(key);
        const rawPositions = await api.positionRiskFresh();
        const found = pickPosition(rawPositions, symbol, positionSide);
        if (!found) {
            positions.delete(key);
            await onMissing?.(key, symbol, positionSide);
            return null;
        }
        const position = { ...found, key, symbol };
        positions.set(key, position);
        return position;
    }

    return {
        positions,
        latestPrices,
        updatePrice,
        syncSnapshotPositions,
        refreshFreshPosition,
    };
}

/** 자격증명·키 파싱·Mutex 잠금·MutexBusyError 응답 처리를 공통으로 감싼 포지션 명령 실행기. */
export async function runLockedPositionCommand({ lockName, key, ensureReady, handler }) {
    await ensureReady();
    if (!(await hasCredentials())) return { kind: 'NEED_KEY' };
    const { symbol, positionSide } = splitPositionKey(key);
    if (!symbol) return { kind: 'REJECTED', message: '선택된 포지션이 없습니다' };

    return exec.operationLock.run(lockName, () => handler({ key, symbol, positionSide }))
        .catch((error) => {
            if (error instanceof MutexBusyError) {
                return { kind: 'BUSY', message: `다른 작업이 진행 중입니다(${error.label})` };
            }
            throw error;
        });
}

/** 심볼 단위의 자격증명·정규화·Mutex 잠금·Post-Only(-5022)/오류 매핑을 공통 처리한다. */
export async function runLockedSymbolCommand({
    lockName,
    symbol,
    ensureReady,
    invalidSymbolMessage = '심볼을 확인할 수 없습니다',
    fallbackMessage = '작업에 실패했습니다',
    onPostOnlyReject = null,
    handler,
}) {
    await ensureReady();
    if (!(await hasCredentials())) return { kind: 'NEED_KEY' };
    const cleanSymbol = normalizeSymbol(symbol);
    if (!cleanSymbol) return { kind: 'REJECTED', message: invalidSymbolMessage };

    try {
        return await exec.operationLock.run(lockName, () => handler({ symbol: cleanSymbol }));
    } catch (error) {
        if (error instanceof MutexBusyError) {
            return { kind: 'BUSY', message: `다른 작업이 진행 중입니다(${error.label})` };
        }
        if (onPostOnlyReject && isPostOnlyRejectError(error)) {
            return onPostOnlyReject(error, { symbol: cleanSymbol });
        }
        return { kind: 'REJECTED', message: error?.message || fallbackMessage };
    }
}

/** 규칙 객체(tickSize/stepSize)에서 소수 자릿수와 주요 필터 메타데이터를 추출한다. */
export function extractRuleDecimals(rules) {
    const tickSize = rules?.tickSize ?? null;
    const stepSize = rules?.stepSize ?? null;
    const minQty = rules?.minQty ?? null;
    return {
        priceDecimals: (typeof tickSize === 'string' && /^\d+(\.\d+)?$/.test(tickSize)) ? decimalsOf(tickSize) : null,
        stepDecimals: (typeof stepSize === 'string' && /^\d+(\.\d+)?$/.test(stepSize)) ? decimalsOf(stepSize) : null,
        tickSize,
        stepSize,
        minQty,
    };
}

/** 심볼 규칙·포지션 모드·선택적 시세(mark/book/ticker)를 병렬 조회해 컨텍스트로 반환한다. */
export async function fetchSymbolContext(symbol, {
    direction = 'LONG',
    includeMark = false,
    includeBook = false,
    includeTicker = false,
} = {}) {
    const cleanSymbol = normalizeSymbol(symbol);
    const [info, mode, mark, book, ticker] = await Promise.all([
        api.symbolInfo(cleanSymbol),
        api.positionMode(),
        includeMark ? api.markPrice(cleanSymbol).catch(() => null) : Promise.resolve(null),
        includeBook ? api.bookTicker(cleanSymbol).catch(() => null) : Promise.resolve(null),
        includeTicker ? api.tickerPrice(cleanSymbol).catch(() => null) : Promise.resolve(null),
    ]);
    const rules = toSymbolRules(info);
    const dir = direction === 'SHORT' ? 'SHORT' : 'LONG';
    return {
        symbol: cleanSymbol,
        info,
        rules,
        mode,
        positionSide: mode === 'HEDGE' ? dir : 'BOTH',
        ...extractRuleDecimals(rules),
        mark,
        book,
        ticker,
    };
}

/** 백그라운드 전략별 백업 재동기화 타이머와 중복 실행 가드를 공통 관리한다. */
export function createBackupReconciler({ intervalMs = 5_000, enqueue, isNeeded, onTick }) {
    let timer = null;
    let running = false;

    function trigger(options = undefined) {
        if (running || !isNeeded()) return;
        running = true;
        enqueue(() => onTick(options)).finally(() => {
            running = false;
        });
    }

    function sync() {
        const needed = Boolean(isNeeded());
        if (needed && !timer) {
            timer = setInterval(() => trigger(), intervalMs);
        } else if (!needed && timer) {
            clearInterval(timer);
            timer = null;
        }
    }

    function stop() {
        if (timer) {
            clearInterval(timer);
            timer = null;
        }
    }

    return { sync, trigger, stop };
}

/** 활성 추적 목록에서 @bookTicker 공개 스트림 이름 집합을 추출한다. */
export function publicBookStreams(entries, extractSymbol = (item) => item?.symbol) {
    const streams = new Set();
    for (const item of entries) {
        const sym = normalizeSymbol(extractSymbol(item));
        if (sym) streams.add(`${sym.toLowerCase()}@bookTicker`);
    }
    return [...streams];
}

/** 활성 추적 주문을 UI 상태 스냅샷용 평문 객체로 직렬화한다. */
export function serializeActiveOrder(order, {
    includeClientOrderId = false,
    includeSide = false,
    includePositionSide = false,
    includeExecutedQty = false,
    includeTif = false,
} = {}) {
    if (!order) return null;
    const out = {
        orderId: order.orderId,
        price: order.price,
        origQty: order.origQty,
        status: order.status,
    };
    if (includeClientOrderId) out.clientOrderId = order.clientOrderId;
    if (includeSide) out.side = order.side;
    if (includePositionSide) out.positionSide = order.positionSide;
    if (includeExecutedQty) out.executedQty = order.executedQty;
    if (includeTif) out.timeInForce = order.timeInForce;
    return out;
}

/** 키별(또는 단일 슬롯) TTL + 동시 요청 병합 캐시를 생성한다. */
export function createTtlCache({ ttlMs = 3_000 } = {}) {
    const entries = new Map();
    const pending = new Map();
    let generation = 0;

    function getOrFetch(key, fetcher) {
        const hit = entries.get(key);
        if (hit && Date.now() - hit.at < ttlMs) return Promise.resolve(hit.value);
        const inflight = pending.get(key);
        if (inflight) return inflight;

        const gen = generation;
        const promise = Promise.resolve()
            .then(fetcher)
            .then((value) => {
                if (gen === generation) {
                    entries.set(key, { at: Date.now(), value });
                }
                return value;
            })
            .catch((error) => {
                if (gen === generation) entries.delete(key);
                throw error;
            })
            .finally(() => {
                if (pending.get(key) === promise) pending.delete(key);
            });
        pending.set(key, promise);
        return promise;
    }

    function invalidate(key = null) {
        if (key === null) {
            generation += 1;
            entries.clear();
            pending.clear();
            return;
        }
        entries.delete(key);
        pending.delete(key);
    }

    return { getOrFetch, invalidate };
}
