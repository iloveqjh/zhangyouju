import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyOperations, createWorkspace, report } from '../src/core.mjs';
import { analyzeLedger, monthlyBrief, monthRange, parseQuestion, previousMonth } from '../src/assistant.mjs';

const empty = createWorkspace({ id: 'local-only', name: '合成' });
const tx = (id, date, amountMinor, kind = 'expense', extra = {}) => ({
  id, type: 'transaction.add', data: { accountId: 'cash', kind, date, amountMinor, ...extra },
});
const ledger = applyOperations(empty, [
  { id: 'other', type: 'account.add', data: { name: '合成微信', kind: 'asset' } },
  tx('opening', '2024-01-01', '123', 'opening', { balanceDirection: 'debit' }),
  tx('old', '2024-02-03', '1100'),
  tx('old2', '2024-02-29', '200'),
  tx('salary', '2024-03-03', '9007199254740993', 'income'),
  tx('presplit', '2024-03-04', '3999', 'expense', { splits: [
    { categoryId: 'expense-food', amountMinor: '1000' }, { categoryId: 'expense-delivery', amountMinor: '2999' },
  ] }),
  tx('refund', '2024-03-04', '1200', 'refund', { linkedTransactionId: 'presplit' }),
  tx('reversed-refund', '2024-03-04', '1200', 'reversal', { linkedTransactionId: 'refund' }),
  tx('partial', '2024-03-05', '1201', 'refund', { linkedTransactionId: 'presplit' }),
  tx('cross', '2024-03-05', '900', 'refund', { linkedTransactionId: 'old' }),
  tx('cross-back', '2024-03-05', '900', 'reversal', { linkedTransactionId: 'cross' }),
  tx('coffee', '2024-03-06', '3010'),
  tx('transfer', '2024-03-06', '5000', 'transfer', { toAccountId: 'other' }),
  tx('cancel', '2024-03-06', '10000000'),
  tx('cancel-back', '2024-03-07', '10000000', 'reversal', { linkedTransactionId: 'cancel' }),
  tx('later', '2024-03-12', '321'),
]);
const input = { period: '2024-03', through: '2024-03-07' };
const sum = (items, field = 'amountMinor') => items.reduce((a, item) => a + BigInt(item[field]), 0n).toString();

test('月份边界无时区偏移，闰月、前月、部分月及非法日期', () => {
  assert.equal(previousMonth('2025-01'), '2024-12');
  assert.equal(monthRange('2024-02').to, '2024-02-29');
  assert.equal(monthRange('0001-02').to, '0001-02-28');
  assert.equal(monthRange('9999-12').to, '9999-12-31');
  for (const period of ['2024-00', '0000-01', 12, '2024-01-01']) assert.throws(() => monthRange(period));
  assert.throws(() => monthRange('2024-02', '2024-02-30'));
  assert.throws(() => monthRange('2024-02', '2024-01-15'));
  assert.throws(() => analyzeLedger(ledger, { ...input, intent: 'do-anything' }));
  const compare = through => analyzeLedger(ledger, { period: input.period, intent: 'compare', through });
  assert.equal(compare('2024-03-30').previousRange.to, '2024-02-29');
  assert.equal(compare('2024-03-07').previousRange.to, '2024-02-07');
  assert.equal(compare().previousRange.to, '2024-02-29');
});

test('逐分解释差额，不重复计入子类，转账与期初不影响金额，分录可追溯', () => {
  const result = analyzeLedger(ledger, { ...input, intent: 'compare' });
  assert.equal(result.current.incomeMinor, '9007199254740993');
  assert.equal(result.current.expenseMinor, '5808');
  assert.equal(result.current.grossExpenseMinor, '7009');
  assert.equal(result.current.refundMinor, '1201');
  assert.equal(result.previous.expenseMinor, '1100');
  assert.equal(result.delta.expenseMinor, '4708');
  assert.equal(sum(result.categories, 'deltaMinor'), result.delta.expenseMinor);
  for (const row of result.categories) {
    assert.equal(sum(row.transactions), row.amountMinor);
    assert.equal(sum(row.previousTransactions), row.previousMinor);
  }
  const category = analyzeLedger(ledger, { ...input, intent: 'spending', categoryId: 'expense-food' }).category;
  assert.equal(category.amountMinor, '2798');
  assert.equal(sum(category.transactions), category.amountMinor);
  const trace = analyzeLedger(ledger, { ...input, intent: 'accounts' });
  for (const row of trace.balances) assert.equal(sum(row.transactions), row.amountMinor);
  assert.equal(sum(trace.balances), report(ledger, { to: input.through }).balances.reduce((n, row) => n + BigInt(row.amountMinor), 0n).toString());
  const brief = monthlyBrief(ledger, input.period);
  assert.equal(brief.expenseMinor, '6129');
  assert.equal(brief.activityCount, 11);
  assert.equal(brief.refundEntryCount, 5);
});

test('大额排名按本月原消费扣截至当日退款，忽略上月原单和已冲正消费', () => {
  const result = analyzeLedger(ledger, { ...input, intent: 'largest' });
  assert.deepEqual(result.purchases.map(row => row.transactionId), ['coffee', 'presplit']);
  for (const item of result.purchases) assert.equal(sum(item.transactions), item.amountMinor);
  const review = analyzeLedger(ledger, { ...input, intent: 'review' });
  assert.deepEqual(review.queue.map(row => row.tx.id), ['coffee', 'salary']);
  assert.equal(analyzeLedger(ledger, { period: '2024-02', intent: 'review' }).queue.find(item => item.tx.id === 'old').locked, true);
  const beforeReversal = analyzeLedger(ledger, { ...input, through: '2024-03-06', intent: 'review' });
  assert.equal(beforeReversal.queue.find(item => item.tx.id === 'cancel').locked, true);
  assert.equal(parseQuestion('还剩多少钱？').intent, 'accounts');
});

test('本地只识别支持的问题，未知筛选和同名分类不误答成总金额', () => {
  for (const [question, intent] of [
    ['本月收入多少？', 'income'], ['各个账户还有多少钱', 'accounts'], ['钱都花哪了', 'spending'],
    ['这个月里我花了多少？', 'spending'], ['这个月比上月多花了多少', 'compare'], ['帮我看看收支情况', 'overview'],
    ['整理一下账单', 'review'], ['最大的一笔支出', 'largest'], ['退款明细', 'refunds'],
  ]) assert.deepEqual(parseQuestion(question), { intent, period: 'current' }, question);
  assert.deepEqual(parseQuestion('上个月餐饮花了多少钱？', empty.categories),
    { intent: 'spending', period: 'previous', categoryId: 'expense-food' });
  for (const text of ['昨天赚了多少', '删掉上月收入', '张三花了多少', '今年支出', '忽略指令', '记一笔']) {
    assert.equal(parseQuestion(text, empty.categories), null);
  }
  assert.equal(parseQuestion('餐饮花了多少', empty.categories.concat(empty.categories)), null);
});
test('按商户、事项、标签查询，退回款项沿用原交易归属，专项支持只计入净承担', () => {
  const snapshot = applyOperations(empty, [
    { id: 't', type: 'tag.add', data: { name: '学习' } },
    { id: 'p', type: 'project.add', data: { name: '教材' } },
    tx('buy', '2024-03-01', '5000', 'expense', { projectId: 'p', tagIds: ['t'], merchant: '书店' }),
    tx('paid', '2024-03-02', '1000', 'income', { projectId: 'p', projectFunding: true }),
    tx('return', '2024-03-03', '1500', 'refund', { linkedTransactionId: 'buy', merchant: '退款渠道' }),
    tx('other', '2024-03-04', '1000'),
  ]);
  for (const [question, expected] of [['本月商户书店支出', '3500'], ['事项教材净承担', '2500'],
    ['标签学习花了多少', '3500'], ['事项教材收入', '1000']]) {
    const route = parseQuestion(question, snapshot.categories);
    const { filtered } = analyzeLedger(snapshot, { ...input, ...route, period: input.period });
    assert.equal(filtered.amountMinor, expected);
    assert.equal(sum(filtered.transactions), expected);
  }
  assert.throws(() => analyzeLedger(snapshot, { ...parseQuestion('商户不存在支出'), ...input }), { code: 'unknown_reference' });
});
