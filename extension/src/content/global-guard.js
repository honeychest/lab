// 전역 최대 포지션 상한($) 스트립 빌더·동기화.

import { send } from './messaging.js';
import { bindIdleAutoCommit, el, makeAutoField, makeNumInput } from './dom.js';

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

export function buildGlobalGuardStrip({ state, onUpdated }) {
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
            onUpdated?.();
        } else {
            state.message = res?.message || '전역 한도 저장 실패';
            onUpdated?.();
        }
    };

    bindIdleAutoCommit(input, {
        onCommit: () => {
            void commitGuard();
        },
    });
    return { root: card, input, badge };
}

export function syncGlobalGuardStrip(guardView, guardData, state, shadow, { symbol = null, direction = null } = {}) {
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
