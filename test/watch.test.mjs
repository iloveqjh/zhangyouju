import assert from 'node:assert/strict';
import test from 'node:test';
import { applyOperations, createWorkspace, report } from '../src/core.mjs';
import { buildWatch, normalizeWatchPreferences } from '../src/watch.mjs';

const period = '2026-12';
const budget = (limitMinor, categoryId = null) => ({ period, categoryId, limitMinor });
const make = ops => applyOperations(createWorkspace({ id: 'watch', name: '合成预算示例' }), ops);
const entry = (id, date, amountMinor, merchant = '校园餐厅', extra = {}) => ({
  id, type: 'transaction.add', data: { kind: 'expense', date, amountMinor, merchant, accountId: 'cash', ...extra },
});
const split = (categoryId, amountMinor) => ({ categoryId, amountMinor });
const view = (snapshot, budgets = [], ignored = []) => buildWatch(snapshot,
  { period, through: '2026-12-12', preferences: { budgets, ignored } });
const sum = row => String(row.entries.reduce((n, item) => n + BigInt(item.amountMinor), 0n));
const link = (kind, linkedTransactionId) => ({ kind, linkedTransactionId });

test('总额、父子分类、分摊明细与报表一致，跨月退款和冲正按实际发生日，不记转账和未来支出', () => {
  const snapshot = make([
    { id: 'bank', type: 'account.add', data: { name: '银行', kind: 'asset' } },
    entry('original', '2026-11-02', '20000', '上月餐厅', { splits: [split('expense-coffee', '20000')] }),
    entry('refund', '2026-12-01', '4000', '退款', link('refund', 'original')),
    entry('refund-reversal', '2026-12-02', '4000', '退款撤回', link('reversal', 'refund')),
    entry('partial', '2026-12-03', '5050', '退款', link('refund', 'original')),
    entry('split', '2026-12-04', '11000', '书店', { splits: [split('expense-coffee', '7000'), split('expense-books', '4000')] }),
    entry('meal', '2026-12-05', '3000', '校内餐厅', { splits: [split('expense-food', '3000')] }),
    entry('income', '2026-12-05', '60000', '奖金', { kind: 'income' }),
    entry('move', '2026-12-06', '100000', '周转', { kind: 'transfer', toAccountId: 'bank' }),
    entry('cancel', '2026-12-07', '1900'),
    entry('reverse', '2026-12-08', '1900', '取消', link('reversal', 'cancel')),
    entry('future', '2026-12-13', '9999999'),
  ]);
  const result = view(snapshot, [budget('10000'), budget('4950', 'expense-food'), budget('1949', 'expense-coffee')]);
  const [total, food, coffee] = result.budgets;
  assert.equal(result.expenseMinor, '8950');
  assert.equal(result.expenseMinor, report(snapshot, { from: '2026-12-01', to: '2026-12-12' }).expenseMinor);
  assert.equal(total.status, 'near');
  assert.equal(total.remainingMinor, '1050');
  assert.equal(food.status, 'reached');
  assert.equal(coffee.status, 'over');
  assert.equal(coffee.remainingMinor, '-1');
  assert.deepEqual(coffee.transactionIds, ['refund', 'refund-reversal', 'partial', 'split']);
  assert.equal(food.entries.find(item => item.transactionId === 'split').amountMinor, '7000');
  assert.equal(result.alertCount, 3);
  for (const row of [...result.budgets, ...result.trend]) assert.equal(sum(row), row.expenseMinor);
  assert.equal(result.trend.at(-2).expenseMinor, '20000');
  assert.equal(result.trend.at(-1).expenseMinor, '8950');
  assert.doesNotThrow(() => JSON.stringify(result));
});

test('跨年建议只参考本月以前有流水的月份，均值四舍五入到分，负净额保留', () => {
  const coffee = amount => ({ splits: [split('expense-coffee', amount)] });
  const snapshot = make([
    entry('old', '2026-09-01', '123456789', '窗口外'),
    entry('a', '2026-10-01', '1200', '咖啡', coffee('1200')),
    entry('b', '2026-12-01', '1201', '咖啡', coffee('1201')),
    entry('c', '2027-01-01', '301', '退咖啡', link('refund', 'b')),
  ]);
  const result = buildWatch(snapshot, {
    period: '2027-01', preferences: { budgets: [{ ...budget('1000'), period: '2027-01' }] },
  });
  assert.equal(result.total.expenseMinor, '-301');
  assert.equal(result.total.remainingMinor, '1301');
  assert.equal(result.total.status, 'ok');
  assert.equal(result.suggestions.find(row => row.categoryId === 'expense-food').limitMinor, '1201');
  const total = result.suggestions.find(row => row.categoryId === null);
  assert.equal(total.limitMinor, '1201');
  assert.deepEqual(total.basis.map(row => row.period), ['2026-10', '2026-12']);
  assert.deepEqual(total.basis.map(sum), ['1200', '1201']);
  assert.deepEqual(view(snapshot).suggestions.map(item => item.categoryId), [null]);
  assert.equal(buildWatch(snapshot, { period: '0001-01' }).trend.length, 1);
});

test('预算全程使用整数分，极大金额、80% 临界、忽略后升级提醒都不丢精度', () => {
  const limit = '900719925474099312345';
  const below = make([entry('below', '2026-12-01', '720575940379279449875')]);
  assert.equal(view(below, [budget(limit)]).alertCount, 0);
  const near = applyOperations(below, [entry('tiny', '2026-12-02', '1')]);
  const initial = view(near, [budget(limit)]);
  assert.equal(initial.total.status, 'near');
  const ignored = [initial.alerts[0].id];
  const hidden = view(near, [budget(limit)], ignored);
  assert.equal(hidden.alertCount, 0);
  assert.deepEqual(hidden.dismissed, initial.alerts);
  const over = applyOperations(near, [entry('more', '2026-12-03', '180143985094819862470')]);
  const result = view(over, [budget(limit)], ignored);
  assert.equal(result.total.status, 'over');
  assert.equal(result.total.remainingMinor, '-1');
  assert.equal(result.alertCount, 1);
  assert.equal(result.dismissed.length, 0);
  assert.equal(view(over, [{ ...budget(limit), period: '2026-11' }]).total, null);
});

test('重复和周期模式要求同账户、商户、金额；退款冲正恢复样本，未来和不明商户不参与', () => {
  const snapshot = make([
    { id: 'bank', type: 'account.add', data: { name: '银行', kind: 'asset' } },
    entry('s1', '2026-10-03', '1800', '音乐月卡'),
    entry('s2', '2026-11-04', '1800', '音乐月卡'),
    entry('s3', '2026-12-06', '1800', '音乐月卡'),
    entry('a', '2026-12-03', '1234', 'Coffee'),
    entry('b', '2026-12-03', '1234', 'ＣＯＦＦＥＥ'),
    entry('different', '2026-12-03', '1234', 'Coffee', { accountId: 'bank' }),
    entry('unknown1', '2026-12-01', '100', ''),
    entry('unknown2', '2026-12-01', '100', ''),
    entry('cancel', '2026-12-03', '1234', 'Coffee'),
    entry('cancelled', '2026-12-03', '1234', '取消', link('reversal', 'cancel')),
    entry('ahead', '2026-12-31', '1800', '音乐月卡'),
  ]);
  const alerts = view(snapshot).alerts;
  assert.deepEqual(alerts.map(row => row.kind), ['duplicate', 'recurring']);
  assert.deepEqual(alerts[0].transactionIds, ['a', 'b']);
  assert.deepEqual(alerts[1].transactionIds, ['s1', 's2', 's3']);
  const changed = applyOperations(snapshot, [
    entry('returned', '2026-12-06', '1', '退回', link('refund', 'b')),
    entry('second', '2026-12-07', '1800', '音乐月卡'),
  ]);
  assert.equal(view(changed).alertCount, 0);
  const reversed = applyOperations(changed, [entry('undo', '2026-12-07', '1', '撤销', link('reversal', 'returned'))]);
  assert.deepEqual(view(reversed).alerts.map(row => row.kind), ['duplicate']);
});

test('大额线索要求跨月样本，偶数中位数含半分时临界值不误报，样本可追溯', () => {
  const ops = ['19000', '19000', '20000', '20001', '21000', '22000'].map((amount, index) =>
    entry('h' + index, '2026-11-0' + (index + 1), amount));
  ops.push(entry('below', '2026-12-06', '60001'), entry('at', '2026-12-07', '60002'));
  assert.equal(view(make(ops)).alertCount, 0);
  ops[0].data.date = '2026-10-01';
  const result = view(make(ops));
  assert.equal(result.alertCount, 1);
  assert.equal(result.alerts[0].kind, 'large');
  assert.deepEqual(result.alerts[0].transactionIds, ['at']);
  assert.deepEqual(result.alerts[0].basisIds, ['h0', 'h1', 'h2', 'h3', 'h4', 'h5']);
});

test('设置拒绝无效、重复预算和意外字段，分析不改账本或设置', () => {
  for (const value of [null, { budgets: [budget('0')] }, { budgets: [budget('-1')] }, { budgets: [budget('1.00')] },
    { budgets: [budget(200)] }, { budgets: [budget('10'), budget('20')] }, { budgets: [budget('10', '/')] },
    { ignored: ['2026-12/large/<script>'] }, { ignored: 'all' }, { token: 'forbidden' }]) {
    assert.throws(() => normalizeWatchPreferences(value), { code: 'invalid_watch' });
  }
  const settings = { budgets: [budget('10')] };
  const snapshot = make([entry('test', '2026-12-01', '20')]);
  const before = JSON.stringify({ snapshot, settings });
  const result = buildWatch(snapshot, { period, preferences: settings });
  result.budgets[0].limitMinor = '3000';
  assert.equal(JSON.stringify({ snapshot, settings }), before);
  assert.throws(() => buildWatch({ kind: 'company' }, { period }), { code: 'invalid_watch' });
});
