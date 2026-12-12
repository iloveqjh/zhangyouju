import test from 'node:test';
import assert from 'node:assert/strict';
import { applyOperations, createWorkspace } from '../src/core.mjs';
import { draftBatch, planBatch } from '../src/batch.mjs';

const record = { id: 'sample', sequence: 1, snapshot: createWorkspace({ id: 'sample', name: '合成' }) };
const day = '2026-12-12';
const config = row => ({ accountId: 'cash', categoryId: row.suggestion.categoryId, include: true });

test('识别多行和分号，整批校验分录，重复、旧账本、跨日都不能静默写入', () => {
  const draft = draftBatch(record, '记一笔 午餐 18.70；午餐 18.70\n收入 兼职 9007199254740993.98', day);
  const selections = draft.rows.map(config);
  assert.equal(draft.rows[1].previous, 0);
  assert.throws(() => planBatch(record, draft, selections, day), /重复/);
  selections[1].acceptRepeat = true;
  assert.throws(() => planBatch({ ...record, sequence: 2 }, draft, selections, day), /变化/);
  assert.throws(() => planBatch({ ...record, id: 'another' }, draft, selections, day), /变化/);
  assert.throws(() => planBatch(record, draft, selections, '2026-12-13'), /变化/);
  const { expenseMinor, incomeMinor, operations } = planBatch(record, draft, selections, day);
  assert.equal(expenseMinor, '3740');
  assert.equal(incomeMinor, '900719925474099398');
  const updated = { ...record, sequence: 2, snapshot: applyOperations(record.snapshot, operations) };
  const duplicate = draftBatch(updated, '午餐 18.70', day);
  assert.ok(duplicate.rows[0].existingId);
  assert.throws(() => planBatch(updated, duplicate, [config(duplicate.rows[0])], day), /重复/);
  selections[2].categoryId = 'expense-food';
  assert.throws(() => planBatch(record, draft, selections, day));
  assert.equal(record.snapshot.transactions.length, 0);
});

test('拒绝混杂交易、负数、小数精度异常与超过批次上限的输入', () => {
  for (const input of ['早餐 1.001', '早餐 -1', '转账 3', '昨天 午餐 12', '食堂 12 咖啡 15', '早餐 1,000', '退款 16', '咖啡 3；'.repeat(21)]) {
    assert.throws(() => draftBatch(record, input, day), undefined, input);
  }
});
