// 백그라운드 모듈 공용 chrome.storage.local 초기화·직렬 저장 헬퍼.

/**
 * 단일 ensureReady 초기화와 순서가 보장된 persist 직렬 쓰기 큐를 생성한다.
 */
export function createPersistedStore(storageKey, { onLoad, getSnapshot } = {}) {
    let readyPromise = null;
    let persistQueue = Promise.resolve();

    function ensureReady() {
        if (!readyPromise) {
            readyPromise = Promise.resolve()
                .then(() => chrome.storage.local.get(storageKey).catch(() => ({})))
                .then((stored) => onLoad?.(stored?.[storageKey] ?? null))
                .catch((error) => {
                    readyPromise = null;
                    throw error;
                });
        }
        return readyPromise;
    }

    function persist() {
        const run = persistQueue.then(() => {
            const snapshot = typeof getSnapshot === 'function' ? getSnapshot() : undefined;
            if (snapshot === undefined) return;
            return chrome.storage.local.set({ [storageKey]: snapshot }).catch(() => {});
        });
        persistQueue = run;
        return run;
    }

    return { ensureReady, persist };
}
