// background 서비스 워커와의 chrome.runtime.sendMessage 요청 래퍼.

export function send(message) {
    return new Promise((resolve) => {
        try {
            chrome.runtime.sendMessage(message, (response) => {
                if (chrome.runtime.lastError) {
                    resolve({ kind: 'FAILED', message: chrome.runtime.lastError.message });
                    return;
                }
                resolve(response ?? { kind: 'FAILED', message: '응답이 없습니다' });
            });
        } catch (error) {
            const raw = error?.message || '메시지 전송 실패';
            const friendly = raw.includes('Extension context invalidated')
                ? '확장이 새로고침되어 연결이 끊어졌습니다 — 바이낸스 페이지를 새로고침(F5)하세요'
                : raw;
            resolve({ kind: 'FAILED', message: friendly });
        }
    });
}
