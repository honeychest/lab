// background 서비스 워커와의 chrome.runtime.sendMessage 요청 래퍼.

export function send(message) {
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
