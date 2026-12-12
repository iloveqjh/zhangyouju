import { applyOperation, createWorkspace, randomId, validateWorkspace } from './core.mjs';

const DB_NAME = 'ledger-device';
const TABLE = 'workspaces';
export const MAX_SYNC_BODY_BYTES = 2_000_000;
const DEVICE_SYNC_BATCH_LIMIT = 250;

export function openLedgerDevice() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(TABLE, { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('请关闭此账本的其他页面，再重试。'));
  });
}

export function listDeviceWorkspaces(device) {
  return new Promise((resolve, reject) => {
    const transaction = device.transaction(TABLE);
    const request = transaction.objectStore(TABLE).getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export function writeDeviceWorkspace(device, id, expectedSequence, change) {
  return new Promise((resolve, reject) => {
    const transaction = device.transaction(TABLE, 'readwrite');
    const store = transaction.objectStore(TABLE);
    const load = store.get(id);
    let result;
    let failure;
    load.onsuccess = () => {
      try {
        if ((load.result?.sequence ?? null) !== expectedSequence) {
          throw new Error('此账本已在另一个标签页更新，请刷新后重试。');
        }
        result = { ...change(load.result), id, sequence: (expectedSequence ?? 0) + 1 };
        store.put(result);
      } catch (error) {
        failure = error;
        transaction.abort();
      }
    };
    transaction.oncomplete = () => resolve(result);
    transaction.onabort = () => reject(failure ?? transaction.error ?? new Error('本地写入中断。'));
  });
}

export function newDeviceWorkspace(name, id = randomId()) {
  return { snapshot: createWorkspace({ id, name }), serverVersion: 0, pending: [], connected: false };
}

export function ensureDeviceWorkspace(device, makeInitial = () => newDeviceWorkspace('个人账本')) {
  return new Promise((resolve, reject) => {
    const transaction = device.transaction(TABLE, 'readwrite');
    const store = transaction.objectStore(TABLE);
    const count = store.count();
    let failure;
    count.onsuccess = () => {
      if (count.result !== 0) return;
      try {
        const record = makeInitial();
        store.add({ ...record, id: record.snapshot.id, sequence: 1 });
      } catch (error) {
        failure = error;
        transaction.abort();
      }
    };
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(failure ?? transaction.error ?? new Error('初始化本地账本中断。'));
  });
}

export function applyDeviceOperations(record, operations) {
  let { snapshot } = record;
  const accepted = [];
  for (const operation of operations) {
    const updated = applyOperation(snapshot, operation);
    if (updated !== snapshot) accepted.push(operation);
    snapshot = updated;
  }
  return { ...record, snapshot, pending: record.pending.concat(accepted) };
}

export function planDeviceSyncBatch({ serverVersion, pending }) {
  const encoder = new TextEncoder();
  const batch = { baseVersion: serverVersion, operations: [] };
  let size = encoder.encode(JSON.stringify(batch)).length;
  for (const operation of pending.slice(0, DEVICE_SYNC_BATCH_LIMIT)) {
    const operationBytes = encoder.encode(JSON.stringify(operation)).length + (batch.operations.length ? 1 : 0);
    if (size + operationBytes > MAX_SYNC_BODY_BYTES) {
      if (!batch.operations.length) throw new Error('单条操作超过同步容量，本机账本已保留。');
      break;
    }
    size += operationBytes;
    batch.operations.push(operation);
  }
  return batch;
}

export function checkDeviceRemoteHistory(record, remote) {
  if (remote.snapshot.id !== record.id || remote.snapshot.revision !== remote.version) {
    throw new Error('无法合并不同的账本版本。');
  }
  if (remote.version < record.serverVersion) {
    throw new Error('服务器版本早于本机已同步的版本。本机账本已保留，请先核对服务器备份。');
  }
  for (let index = 0; index < record.serverVersion; index += 1) {
    if (!sameOperation(record.snapshot.operations[index], remote.snapshot.operations[index])) {
      throw new Error('服务器历史与本机已同步记录不一致。本机账本已保留，请先核对服务器备份。');
    }
  }
}

function sameOperation(left, right) {
  // The snapshots are normalized through applyOperation, which sorts every data object's keys.
  return Boolean(left && right && left.id === right.id && left.type === right.type && JSON.stringify(left.data) === JSON.stringify(right.data));
}

export function mergeDeviceOperations(record, remote) {
  checkDeviceRemoteHistory(record, remote);
  const recentRemoteOperations = remote.snapshot.operations.slice(record.serverVersion);
  const acceptedById = new Map(recentRemoteOperations.map(operation => [operation.id, operation]));
  const localById = new Map(record.snapshot.operations.slice(record.serverVersion).map(operation => [operation.id, operation]));
  const pending = record.pending.filter(operation =>
    !acceptedById.has(operation.id) || !sameOperation(localById.get(operation.id), acceptedById.get(operation.id)));
  const localCategoryEdits = new Set(pending.filter(operation => operation.type === 'category.update')
    .map(operation => operation.data.id));
  const pendingIds = new Set(record.pending.map(operation => operation.id));
  const overlappingEdits = recentRemoteOperations.some(operation =>
    operation.type === 'category.update' && localCategoryEdits.has(operation.data.id) && !pendingIds.has(operation.id));
  if (overlappingEdits) throw new Error('同一分类在两台设备被修改。本地改动已保留，请先备份并人工核对。');
  const reclassified = new Set(pending.filter(op => op.type === 'transaction.reclassify').map(op => op.data.transactionId));
  if (recentRemoteOperations.some(op => op.type === 'transaction.reclassify'
    && reclassified.has(op.data.transactionId) && !pendingIds.has(op.id))) {
    throw new Error('同一笔交易的分类在两台设备被调整。本地改动已保留，请先备份并人工核对。');
  }
  return applyDeviceOperations({
    ...record, snapshot: remote.snapshot, serverVersion: remote.version, pending: [],
  }, pending);
}

import { normalizeMemory } from './memory.mjs';
import { normalizeWatchPreferences } from './watch.mjs';

export function devicePreferences(snapshot, value) {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('账本设置格式无效。');
  const preferences = {};
  if (value.memory !== undefined) preferences.memory = normalizeMemory(snapshot, value.memory);
  if (value.watch !== undefined) {
    preferences.watch = normalizeWatchPreferences(value.watch);
    const ids = new Set(snapshot.categories.filter(item => item.direction === 'expense').map(item => item.id));
    if (preferences.watch.budgets.some(item => item.categoryId !== null && !ids.has(item.categoryId))) {
      throw new Error('预算包含未知支出分类。');
    }
  }
  return preferences;
}

export function createBackup(record) {
  return { format: 'ledger-workspace', version: 1, exportedAt: new Date().toISOString(), snapshot: record.snapshot,
    ...(record.preferences && { preferences: devicePreferences(record.snapshot, record.preferences) }),
    ...(record.demo && { demo: true }) };
}

export function readBackup(text) {
  const backup = JSON.parse(text);
  if (backup?.format !== 'ledger-workspace' || backup.version !== 1) throw new Error('无法识别备份版本。');
  const snapshot = validateWorkspace(backup.snapshot);
  devicePreferences(snapshot, backup.preferences);
  return snapshot;
}
