import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWorkspace, applyOperation, applyOperations, report, validateWorkspace } from '../src/core.mjs';
import { applyDeviceOperations, createBackup, mergeDeviceOperations, readBackup } from '../src/local.mjs';

const base = createWorkspace({ id: 'synthetic', name: '合成账本' });
const purchase = { id: 'coffee', type: 'transaction.add', data: {
  kind: 'expense', date: '2026-11-01', amountMinor: '9007199254740993', accountId: 'cash',
  merchant: '合成咖啡馆', source: { provider: 'wechat', externalId: 'test-source' },
} };
const before = applyOperation(base, purchase);
const change = (categoryId, fromCategoryId = 'expense-uncategorized', id = 'change') => ({
  id, type: 'transaction.reclassify', data: { transactionId: 'coffee', fromCategoryId, categoryId },
});
const fix = change('expense-coffee');

test('调整可重放、可恢复，分录和来源不变，后续退款沿用新分类', () => {
  const after = applyOperation(before, fix);
  assert.equal(applyOperation(after, fix), after);
  assert.equal(before.transactions[0].splits[0].categoryId, 'expense-uncategorized');
  assert.deepEqual(after.transactions[0], { ...before.transactions[0], splits: [{ categoryId: 'expense-coffee', amountMinor: purchase.data.amountMinor }] });
  assert.deepEqual(report(before).balances, report(after).balances);
  assert.deepEqual(readBackup(JSON.stringify(createBackup({ snapshot: after }))), after);
  const refunded = applyOperation(after, { id: 'refund', type: 'transaction.add', data: {
    kind: 'refund', date: '2026-11-02', amountMinor: '102', accountId: 'cash', linkedTransactionId: 'coffee',
  } });
  assert.equal(report(refunded).byCategory.find(row => row.categoryId === 'expense-coffee').amountMinor, '9007199254740891');
  assert.deepEqual(validateWorkspace(refunded), refunded);
  assert.throws(() => applyOperation(refunded, change('expense-food', 'expense-coffee', 'edit')), { code: 'locked_classification' });
});

test('拒绝方向、归档、过期、拆分和改动金额等无效操作', () => {
  assert.throws(() => applyOperation(before, change('income-salary')), { code: 'category_direction' });
  assert.throws(() => applyOperation(before, { ...fix, data: { ...fix.data, amountMinor: '1' } }), { code: 'invalid_input' });
  assert.throws(() => applyOperations(before, [fix, change('expense-food', undefined, 'new')]), { code: 'classification_conflict' });
  assert.throws(() => applyOperations(before, [
    { type: 'category.update', id: 'archive', data: { id: 'expense-food', archived: true } }, fix,
  ]), { code: 'category_archived' });
  const split = { ...purchase, data: { ...purchase.data, splits: [
    { categoryId: 'expense-uncategorized', amountMinor: '9007199254740992' }, { categoryId: 'expense-food', amountMinor: '1' },
  ] } };
  assert.throws(() => applyOperations(base, [split, fix]), { code: 'locked_classification' });
});

test('离线重放拒绝并发改类，即使另一台设备已改回原分类，同一操作已同步则可重试', () => {
  const local = applyDeviceOperations({ id: base.id, snapshot: before, serverVersion: 1, pending: [] }, [fix]);
  const snapshot = applyOperations(before, [change('expense-food', undefined, 'a'), change('expense-uncategorized', 'expense-food', 'b')]);
  assert.throws(() => mergeDeviceOperations(local, { version: 3, snapshot }), /两台设备/);
  assert.deepEqual(mergeDeviceOperations(local, { version: 2, snapshot: local.snapshot }).pending, []);
});
