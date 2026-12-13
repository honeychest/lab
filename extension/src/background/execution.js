// 백그라운드 직렬 실행 락. 주문 발주·수정·취소 작업이 동시에 겹치지 않도록 보장한다.

import { createMutex } from '../core/mutex.js';

export const operationLock = createMutex();
