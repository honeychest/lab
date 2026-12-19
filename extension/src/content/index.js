// 콘텐츠 스크립트 부트스트랩: 중복 주입을 막고 모듈화된 main.js(ES Module)를 동적으로 불러온다.

(() => {
    if (document.getElementById('chs-scale-order-host')) return;
    import(chrome.runtime.getURL('src/content/main.js')).catch((error) => {
        console.error('[chs] panel bootstrap failed:', error);
    });
})();
