// 자동관리(TP/SL) 규칙 조회·저장·그룹 동기화·후보 키 계산.

import {
    GLOBAL_ALT_RULE_KEY,
    GLOBAL_BTC_RULE_KEY,
    autoGroupForSymbol,
    autoRuleSchema,
    defaultAutoRuleFor,
    isGlobalRuleKey,
} from '../core/take-profit.js';

export {
    GLOBAL_ALT_RULE_KEY,
    GLOBAL_BTC_RULE_KEY,
    autoGroupForSymbol,
    isGlobalRuleKey,
};

let activeSchema = autoRuleSchema();

export function getAutoSchema() {
    return activeSchema;
}

export function setAutoSchema(schema) {
    if (schema && typeof schema === 'object') {
        activeSchema = schema;
    }
}

export function normalizeLastAutoValues(raw) {
    if (!raw || typeof raw !== 'object') return { BTC: {}, ALT: {} };
    if ('BTC' in raw || 'ALT' in raw) {
        return {
            BTC: raw.BTC && typeof raw.BTC === 'object' ? { ...raw.BTC } : {},
            ALT: raw.ALT && typeof raw.ALT === 'object' ? { ...raw.ALT } : {},
        };
    }
    return { BTC: { ...raw }, ALT: {} };
}

export function migrateGlobalAutoRules(state, savePrefs) {
    const hasGlobalBtc = Boolean(state.autoRules[GLOBAL_BTC_RULE_KEY]);
    const hasGlobalAlt = Boolean(state.autoRules[GLOBAL_ALT_RULE_KEY]);
    if (hasGlobalBtc && hasGlobalAlt) return;

    const entries = Object.entries(state.autoRules || {}).filter(([k, r]) => !isGlobalRuleKey(k) && r && typeof r === 'object');
    const activeBtc = entries.find(([k, r]) => autoGroupForSymbol(k.split(':')[0]) === 'BTC' && (r.autoTp || r.slEnabled));
    const activeAny = activeBtc || entries.find(([, r]) => r.autoTp || r.slEnabled) || entries[0];
    const source = activeAny ? activeAny[1] : null;
    if (!source) return;

    const sharedSeed = {};
    for (const f of activeSchema.SHARED_AUTO_KEYS) {
        if (source[f] !== undefined) sharedSeed[f] = source[f];
    }
    const btcBase = {
        ...defaultAutoRuleFor('BTCUSDC'),
        ...(state.lastAutoValues?.BTC || {}),
        ...sharedSeed,
    };
    const altBase = {
        ...defaultAutoRuleFor('ETHUSDT'),
        ...(state.lastAutoValues?.ALT || {}),
        ...sharedSeed,
    };
    if (!hasGlobalBtc) state.autoRules[GLOBAL_BTC_RULE_KEY] = btcBase;
    if (!hasGlobalAlt) state.autoRules[GLOBAL_ALT_RULE_KEY] = altBase;

    for (const [k, existing] of Object.entries(state.autoRules)) {
        if (isGlobalRuleKey(k) || !existing) continue;
        if (!existing.autoTp && !existing.slEnabled) {
            state.autoRules[k] = { ...existing, ...sharedSeed };
        }
    }
    savePrefs?.();
}

export function ruleForKey(state, key) {
    const [sym] = String(key || '').split(':');
    const group = autoGroupForSymbol(sym);
    const savedGroup = state.lastAutoValues?.[group];
    const globalKey = group === 'BTC' ? GLOBAL_BTC_RULE_KEY : GLOBAL_ALT_RULE_KEY;
    const base = {
        ...defaultAutoRuleFor(sym),
        ...(savedGroup && typeof savedGroup === 'object' ? savedGroup : {}),
    };
    if (state.autoRules[key]) return { ...base, ...state.autoRules[key] };
    if (sym && state.autoRules[`${sym}:ANY`]) {
        return { ...base, ...state.autoRules[`${sym}:ANY`] };
    }
    if (state.autoRules[globalKey]) {
        return { ...base, ...state.autoRules[globalKey] };
    }
    return base;
}

export function updateRule(state, key, patch, savePrefs) {
    const next = { ...ruleForKey(state, key), ...patch };
    state.autoRules[key] = next;

    const [sym] = String(key || '').split(':');
    const group = autoGroupForSymbol(sym);
    const sharedPatch = {};
    for (const field of activeSchema.SHARED_AUTO_KEYS) {
        if (patch[field] !== undefined) sharedPatch[field] = patch[field];
    }
    const groupUnitPatch = {};
    for (const field of activeSchema.GROUP_UNIT_KEYS) {
        if (patch[field] !== undefined) groupUnitPatch[field] = patch[field];
    }
    const valuePatch = {};
    for (const field of activeSchema.AUTO_VALUE_KEYS) {
        if (patch[field] !== undefined) valuePatch[field] = patch[field];
    }

    const normalized = normalizeLastAutoValues(state.lastAutoValues);
    if (Object.keys(valuePatch).length > 0) {
        normalized[group] = { ...normalized[group], ...valuePatch };
    }
    const sharedValuePatch = {};
    for (const field of activeSchema.AUTO_VALUE_KEYS) {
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
            state.autoRules[anyKey] = { ...ruleForKey(state, anyKey), ...patch };
        }
    }

    if (Object.keys(sharedPatch).length > 0) {
        state.autoRules[GLOBAL_BTC_RULE_KEY] = { ...ruleForKey(state, GLOBAL_BTC_RULE_KEY), ...sharedPatch };
        state.autoRules[GLOBAL_ALT_RULE_KEY] = { ...ruleForKey(state, GLOBAL_ALT_RULE_KEY), ...sharedPatch };
        for (const existingKey of Object.keys(state.autoRules)) {
            if (existingKey !== key && !isGlobalRuleKey(existingKey)) {
                state.autoRules[existingKey] = { ...state.autoRules[existingKey], ...sharedPatch };
            }
        }
    }

    if (Object.keys(groupUnitPatch).length > 0) {
        const targetGlobalKey = group === 'BTC' ? GLOBAL_BTC_RULE_KEY : GLOBAL_ALT_RULE_KEY;
        state.autoRules[targetGlobalKey] = { ...ruleForKey(state, targetGlobalKey), ...groupUnitPatch };
        for (const existingKey of Object.keys(state.autoRules)) {
            if (existingKey === key || isGlobalRuleKey(existingKey)) continue;
            const existingSym = existingKey.split(':')[0];
            if (autoGroupForSymbol(existingSym) === group) {
                state.autoRules[existingKey] = { ...state.autoRules[existingKey], ...groupUnitPatch };
            }
        }
    }
    savePrefs?.();
}

export function standbyEntryKeys(state) {
    return state.symbol ? [`${state.symbol}:ANY`] : ['BTCUSDC:ANY'];
}

export function autoKeyCandidates(state) {
    const livePositions = state.autoSnapshot?.positions || [];
    const byKey = new Map();
    const currentSym = state.symbol;
    if (!currentSym) return byKey;
    for (const pos of livePositions) {
        if (pos?.symbol === currentSym) byKey.set(pos.key, pos);
    }
    return byKey;
}

/**
 * 자동관리 대상 선택 키를 현재 차트 코인(state.symbol) 스코프 안에서만 결정한다.
 * 타 코인 포지션은 후보에 포함하지 않아 포지션 탭이 다른 코인으로 튀지 않는다.
 */
export function resolvePreferredAutoKey(state, candidates = autoKeyCandidates(state)) {
    const standby = candidates.size === 0 ? standbyEntryKeys(state) : [];
    const validKeys = candidates.size > 0 ? [...candidates.keys()] : standby;
    if (validKeys.includes(state.autoSelectedKey)) {
        return state.autoSelectedKey;
    }
    return validKeys[0] || (state.symbol ? `${state.symbol}:ANY` : 'BTCUSDC:ANY');
}

export function formatRuleFlags(rule) {
    const flags = [];
    if (rule?.autoTp) flags.push('TP');
    if (rule?.slEnabled) flags.push('SL');
    return {
        hasActive: flags.length > 0,
        label: flags.length ? ` [${flags.join('/')}:ON]` : '',
    };
}
