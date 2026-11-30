import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyOperation, createWorkspace } from '../src/core.mjs';
import { applyDeviceOperations, checkDeviceRemoteHistory, MAX_SYNC_BODY_BYTES, mergeDeviceOperations, planDeviceSyncBatch } from '../src/local.mjs';

const id = 'synthetic-local-workspace';
const initial = () => createWorkspace({ id, name: '同步测试' });
const tag = (tagId, name = tagId) => ({ id: tagId, type: 'tag.add', data: { name } });
const edit = (editId, name) => ({ id: editId, type: 'category.update', data: { name, id: 'expense-education' } });
const envelope = snapshot => ({ snapshot, version: snapshot.revision });
const device = snapshot => ({ id, snapshot, serverVersion: snapshot.revision, pending: [], connected: true });

test('personal sync rejects rollback and a divergent acknowledged history with no pending edits', () => {
  const original = initial();
  const snapshot = applyOperation(original, tag('acknown', '保留这笔'));
  const local = device(snapshot);
  const diverged = applyOperation(original, tag('acknown', '同 ID 但内容不同'));
  assert.throws(() => checkDeviceRemoteHistory(local, envelope(original)), /早于本机/);
  assert.throws(() => mergeDeviceOperations(local, envelope(diverged)), /历史.*不一致/);
  assert.throws(() => mergeDeviceOperations(local, envelope(applyOperation(diverged, tag('later')))), /历史.*不一致/);
  const next = applyOperation(snapshot, tag('synced-next'));
  assert.deepEqual(mergeDeviceOperations(local, envelope(next)), device(next));
  assert.deepEqual(local.snapshot, snapshot);
});

test('retry recognizes a category edit already acknowledged before a later edit from another device', () => {
  const original = initial();
  const ownEdit = edit('local-cat-edited', '本机旧名称');
  const nextEdit = edit('remote-cat-edited', '服务器新名称');
  const local = applyDeviceOperations(device(original), [ownEdit, tag('pending-tag')]);
  const remote = applyOperation(applyOperation(original, ownEdit), nextEdit);
  const merged = mergeDeviceOperations(local, envelope(remote));
  assert.equal(merged.snapshot.categories.find(category => category.id === 'expense-education').name, '服务器新名称');
  assert.deepEqual(merged.pending.map(operation => operation.id), ['pending-tag']);
  assert.equal(merged.serverVersion, remote.revision);
});

test('sync still keeps unacknowledged conflicting edits for manual resolution', () => {
  const original = initial();
  const local = applyDeviceOperations(device(original), [edit('still-pending', '仍应保留')]);
  const remote = applyOperation(original, edit('another-edit', '另一设备'));
  assert.throws(() => mergeDeviceOperations(local, envelope(remote)), /同一分类/);
  assert.equal(local.pending.length, 1);
  assert.equal(local.snapshot.categories.find(category => category.id === 'expense-education').name, '仍应保留');
});

test('device sync splits legitimate large multibyte transaction batches before the server byte cap', () => {
  const note = '备'.repeat(2000);
  const counterparty = '例'.repeat(250);
  const source = index => ({ provider: 'wechat', externalId: `synthetic-source-${index}`, identity: '测'.repeat(790) + index,
    evidence: { line: index + 1, counterparty, accountLabel: '账'.repeat(240) } });
  const many = Array.from({ length: 250 }, (_, index) => ({ id: `local-entry-${index}`, type: 'transaction.add', data: {
    kind: 'expense', date: '2026-10-10', amountMinor: '100', accountId: 'cash', note, source: source(index),
    splits: [{ categoryId: 'expense-education', amountMinor: '100' }],
  } }));
  const local = applyDeviceOperations(device(initial()), many);
  assert.equal(local.pending.length, 250);
  assert.ok(Buffer.byteLength(JSON.stringify({ baseVersion: 0, operations: many })) > MAX_SYNC_BODY_BYTES);
  const first = planDeviceSyncBatch(local);
  assert.ok(first.operations.length > 0 && first.operations.length < many.length);
  assert.ok(Buffer.byteLength(JSON.stringify(first)) <= MAX_SYNC_BODY_BYTES);
  const nextOperation = many[first.operations.length];
  assert.ok(Buffer.byteLength(JSON.stringify({ ...first, operations: [...first.operations, nextOperation] })) > MAX_SYNC_BODY_BYTES);
  const stillPending = many.slice(first.operations.length);
  const second = planDeviceSyncBatch({ serverVersion: first.operations.length, pending: stillPending });
  assert.deepEqual([...first.operations, ...second.operations], many);
  assert.equal(second.baseVersion, first.operations.length);
});
