// Shadow DOM 패널이 공통으로 쓰는 DOM 빌더·입력 바인딩·드래그·리치텍스트 유틸.

export function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

export function fill(box, ...children) {
    box.innerHTML = '';
    box.append(...children);
}

export function note(text) {
    return el('div', 'note', text);
}

export function makeAutoField(labelText, control, unitText = '') {
    const box = el('label', 'auto-field');
    box.append(el('span', 'auto-field-label', labelText), control);
    if (unitText) box.append(el('span', 'auto-field-unit', unitText));
    return box;
}

export function makeSelectBox(options, initialValue, className = 'auto-select') {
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

export function makeNumInput({
    value = '',
    step = 'any',
    min = '0',
    max = null,
    placeholder = '',
    className = '',
} = {}) {
    const input = el('input', className);
    input.type = 'number';
    input.step = String(step);
    if (min !== null && min !== undefined) input.min = String(min);
    if (max !== null && max !== undefined) input.max = String(max);
    if (placeholder) input.placeholder = placeholder;
    input.value = value;
    return input;
}

export function makeUnitCombo(input, unitSelect) {
    const wrap = el('div', 'auto-field-combo');
    wrap.append(input, unitSelect);
    return wrap;
}

export function makeCheckLabel(text, checked = false) {
    const label = el('label', 'auto-check');
    const checkbox = el('input');
    checkbox.type = 'checkbox';
    checkbox.checked = Boolean(checked);
    label.append(checkbox, el('span', null, text));
    return { label, checkbox };
}

export function makeActionButton(text, className = 'auto-btn') {
    const btn = el('button', className, text);
    btn.type = 'button';
    return btn;
}

export function bindIdleAutoCommit(input, { delayMs = 700, idleCommit = true, onInput, onCommit, onEscape } = {}) {
    let timer = null;
    let suppressNextChange = false;
    const clearTimer = () => {
        if (timer) {
            clearTimeout(timer);
            timer = null;
        }
    };
    input.addEventListener('focus', () => {
        suppressNextChange = false;
    });
    input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
            clearTimer();
            suppressNextChange = false;
            event.preventDefault();
            onCommit?.({ fromTimer: false });
            input.blur();
        } else if (event.key === 'Escape' && onEscape) {
            clearTimer();
            suppressNextChange = true;
            event.preventDefault();
            onEscape();
            input.blur();
        }
    });
    input.addEventListener('input', () => {
        clearTimer();
        suppressNextChange = false;
        onInput?.();
        if (idleCommit && delayMs > 0) {
            timer = setTimeout(() => {
                timer = null;
                onCommit?.({ fromTimer: true });
            }, delayMs);
        }
    });
    input.addEventListener('change', () => {
        clearTimer();
        if (suppressNextChange) {
            suppressNextChange = false;
            return;
        }
        onCommit?.({ fromTimer: false });
    });
}

/** 텍스트 내 LONG/SHORT/BUY/SELL/TP/SL/PnL 토큰을 색상 span 으로 강조한다. */
export function setRichText(node, text) {
    const str = String(text ?? '');
    if (node._chsRichStr === str && (str === '' ? node.childNodes.length === 0 : node.childNodes.length > 0)) {
        return node;
    }
    node._chsRichStr = str;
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

function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
}

/** DOM 시그니처가 바뀐 경우에만 renderFn 을 실행한다. */
export function renderIfChanged(node, signature, renderFn) {
    if (!node) return false;
    if (node._chsSig === signature) return false;
    node._chsSig = signature;
    renderFn(node);
    return true;
}

/**
 * UI 버튼 중복 클릭 방지(state.busy), NEED_KEY 처리, 후속 스냅샷/렌더 갱신을 공통화한다.
 */
export async function runBusyAction({
    state,
    requireSymbol = true,
    pendingMessage = null,
    onStart = null,
    task,
    onNeedKey = null,
    onResult = null,
    onError = null,
    after = null,
}) {
    if (!state || state.busy) return null;
    if (requireSymbol && !state.symbol) return null;
    state.busy = true;
    if (pendingMessage !== null) state.message = pendingMessage;
    onStart?.();
    let result = null;
    try {
        result = await task();
        if (result?.kind === 'NEED_KEY') {
            state.needKey = true;
            onNeedKey?.(result);
        } else {
            await onResult?.(result);
        }
    } catch (error) {
        if (onError) {
            onError(error);
        } else {
            state.message = error?.message || '요청 처리 중 오류가 발생했습니다';
        }
    } finally {
        state.busy = false;
    }
    try {
        await after?.(result);
    } catch (error) {
        if (!state.message) {
            state.message = error?.message || '화면 갱신 중 오류가 발생했습니다';
        }
        onStart?.();
    }
    return result;
}

export function applyPosition(root, state, posKey = 'position') {
    const rect = root.getBoundingClientRect();
    const pos = state?.[posKey];
    if (!pos) {
        if (root.style.left !== '') root.style.left = '';
        if (root.style.right !== '') root.style.right = '';
        const defaultTop = Math.min(56, Math.max(0, innerHeight - rect.height));
        const nextTop = defaultTop < 56 ? `${defaultTop}px` : '';
        if (root.style.top !== nextTop) root.style.top = nextTop;
        return;
    }
    const maxLeft = Math.max(0, innerWidth - rect.width);
    const maxTop = Math.max(0, innerHeight - rect.height);
    const left = clamp(pos.left, 0, maxLeft);
    const top = clamp(pos.top, 0, maxTop);
    const leftStr = `${left}px`;
    const topStr = `${top}px`;
    if (root.style.right !== 'auto') root.style.right = 'auto';
    if (root.style.left !== leftStr) root.style.left = leftStr;
    if (root.style.top !== topStr) root.style.top = topStr;
}

export function enableDrag(handle, root, state, onSave, posKey = 'position') {
    handle.classList.add('draggable');
    handle.addEventListener('pointerdown', (event) => {
        if (event.button !== 0 || event.target.closest('button')) return;
        event.preventDefault();
        const rect = root.getBoundingClientRect();
        const offsetX = event.clientX - rect.left;
        const offsetY = event.clientY - rect.top;
        handle.setPointerCapture(event.pointerId);

        const move = (moveEvent) => {
            state[posKey] = {
                left: clamp(moveEvent.clientX - offsetX, 0, Math.max(0, innerWidth - rect.width)),
                top: clamp(moveEvent.clientY - offsetY, 0, Math.max(0, innerHeight - rect.height)),
            };
            applyPosition(root, state, posKey);
        };
        const up = () => {
            handle.removeEventListener('pointermove', move);
            handle.removeEventListener('pointerup', up);
            handle.releasePointerCapture(event.pointerId);
            onSave?.();
        };
        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', up);
    });
}
