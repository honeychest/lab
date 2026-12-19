// 전략 모듈이 공유하는 바이낸스 WebSocket 스트림 허브.

import { createSerialQueue } from '../core/watch.js';
import { createStreamController } from './stream.js';

const prices = new Map();
const streamConsumers = new Map();
const enqueue = createSerialQueue();
const connection = {
    market: { state: 'DOWN' },
    public: { state: 'DOWN' },
    private: { state: 'DOWN' },
};

const ALARM_NAME = 'chs-stream-keepalive';
let alarmRegistered = false;

function fanOut(method, ...args) {
    for (const consumer of streamConsumers.values()) {
        try {
            const res = consumer?.[method]?.(...args);
            if (res && typeof res.catch === 'function') res.catch(() => {});
        } catch {}
    }
}

const stream = createStreamController({
    onPrice: (symbol, update) => {
        const current = prices.get(symbol) || {};
        const next = { ...current, ...update };
        prices.set(symbol, next);
        fanOut('onPrice', symbol, update, next);
    },
    onBook: (symbol, book) => fanOut('onBook', symbol, book),
    onOrder: (order) => fanOut('onOrder', order),
    onAccount: (positions) => fanOut('onAccount', positions),
    onKline: (symbol, kline) => fanOut('onKline', symbol, kline),
    onState: (name, state) => {
        connection[name] = state;
    },
    onReconnect: async (name) => {
        const results = await Promise.allSettled(
            [...streamConsumers.values()].map((consumer) => Promise.resolve(consumer?.onReconnect?.(name))),
        );
        const failed = results.find((r) => r.status === 'rejected');
        if (failed) throw failed.reason;
    },
    onReconnectFailed: () => {
        // 개별 전략 컨트롤러가 각자의 상태·재시도 타이머를 유지한다.
    },
});

function syncKeepaliveAlarm(active) {
    if (!chrome?.alarms) return;
    if (active && !alarmRegistered) {
        chrome.alarms.onAlarm?.addListener((alarm) => {
            if (alarm?.name === ALARM_NAME) {
                enqueue(refreshStreams).catch(() => {});
            }
        });
        chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
        alarmRegistered = true;
    } else if (!active && alarmRegistered) {
        chrome.alarms.clear?.(ALARM_NAME);
        alarmRegistered = false;
    }
}

async function refreshStreams() {
    const market = new Set();
    const publicStreams = new Set();
    let wantsPrivate = false;
    for (const consumer of streamConsumers.values()) {
        if (consumer?.wantsPrivate?.()) wantsPrivate = true;
        for (const s of consumer?.marketStreams?.() || []) market.add(s);
        for (const s of consumer?.publicStreams?.() || []) publicStreams.add(s);
    }
    syncKeepaliveAlarm(wantsPrivate || market.size > 0 || publicStreams.size > 0);
    await stream.update({
        market: [...market],
        public: [...publicStreams],
        private: wantsPrivate,
    });
}

export function ensureReady() {
    return Promise.resolve();
}

export function registerStreamConsumer(name, consumer) {
    streamConsumers.set(name, consumer);
}

export async function syncStreams() {
    return enqueue(refreshStreams);
}

export function privateStreamState() {
    return { ...connection.private };
}

export function streamStates() {
    return {
        market: { ...connection.market },
        public: { ...connection.public },
        private: { ...connection.private },
    };
}
