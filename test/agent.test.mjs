import assert from 'node:assert/strict';
import test from 'node:test';
import { applyOperations, createWorkspace } from '../src/core.mjs';
import { parseAgentTurn, resolveAgentTask, runLedgerAgent } from '../src/agent.mjs';
import { createClassificationAdvisor } from '../src/imports.mjs';
import { merchantHabits, normalizeMemory, rememberMerchant } from '../src/memory.mjs';
import { createBackup, readBackup, devicePreferences } from '../src/local.mjs';
import { routeAssistantQuestion } from '../src/providers.mjs';

const selected = '2026-01', today = selected + '-12';
const buy = (id, date, amountMinor, extra = {}) => ({ id, type: 'transaction.add', data: {
  date, merchant: '合成店', accountId: 'cash', kind: 'expense', amountMinor,
  splits: [{ categoryId: 'expense-coffee', amountMinor }], ...extra,
} });
const snapshot = applyOperations(createWorkspace({ id: 'sample', name: '合成样本' }), [
  buy('a', '2025-11-29', '900719925474099301'),
  buy('b', '2025-12-11', '112'),
  buy('c', '2025-12-13', '110'),
  buy('d', '2026-01-06', '150', { merchant: '书店', splits: [
    { categoryId: 'expense-food', amountMinor: '100' }, { categoryId: 'expense-books', amountMinor: '50' },
  ] }),
  { id: 'e', type: 'transaction.add', data: { kind: 'refund', date: '2026-01-07', accountId: 'cash', linkedTransactionId: 'b', amountMinor: '12' } },
  buy('future', '2026-01-25', '999'),
]);
const parse = (input, context) => parseAgentTurn(input, { snapshot, selected, today, context });
const ask = (input, context) => runLedgerAgent({ snapshot }, resolveAgentTask(parse(input, context), context, selected), selected, today);

test('连续追问保留分类，跨年按自然月汇总，比较则按相同天数，明细包含跨月退款', () => {
  const trend = ask('最近三个月餐饮花了多少？');
  assert.equal(trend.amountMinor, '900719925474099611');
  assert.deepEqual(trend.series.map(item => item.amountMinor), ['900719925474099301', '222', '88']);
  assert.deepEqual(trend.series[2].transactions.map(item => item.transactionId), ['d', 'e']);
  const compare = ask('和上月比呢？', trend.context);
  assert.equal(compare.amountMinor, '-24');
  assert.equal(compare.context.categoryId, 'expense-food');
  assert.equal(compare.series[0].range.to, '2025-12-12');
  const prior = ask('那上个月呢', compare.context);
  assert.equal(prior.category.amountMinor, '222');
  assert.equal(ask('那上个月呢', prior.context).category.amountMinor, '900719925474099301');
  assert.equal(ask('只看交通', prior.context).category.amountMinor, '0');
  assert.equal(ask('2025年11月餐饮支出').range.to, '2025-11-30');
  assert.equal(ask('明细呢', trend.context).amountMinor, trend.amountMinor);
});

test('复盘联查月报、大额、提醒与待分类，商户筛选不会退化为全账本', () => {
  const result = ask('帮我复盘这个月');
  assert.equal(result.watch.expenseMinor, result.summary.current.expenseMinor);
  assert.equal(result.largest[0].amountMinor, '150');
  assert.equal(result.queue.length, 0);
  const merchant = ask('商户合成店支出');
  assert.equal(merchant.filtered.amountMinor, '-12');
  assert.equal(ask('和上个月比', merchant.context).amountMinor, '-124');
  assert.throws(() => ask('商户没有这家支出'), /唯一/);
  assert.throws(() => ask('最近13个月支出'), /12/);
  assert.throws(() => ask('那上个月呢'), /先查询/);
  assert.throws(() => runLedgerAgent({ snapshot: { kind: 'company' } }, parse('复盘'), selected, today), /个人账本/);
  for (const query of ['2025年10月上月预算', '近3个月上月支出', '近3个月商户合成店支出并删除', '只看未识别', '近3个月账户余额']) {
    assert.equal(parse(query, merchant.context), null, query);
  }
});

test('自然语言仅生成草稿，拒绝方向、时间或精度不明的交易', () => {
  const before = JSON.stringify(snapshot);
  assert.deepEqual(parse('记一笔 星巴克 18.50元').booking, { date: today, merchant: '星巴克', kind: 'expense', amount: '18.50' });
  assert.equal(parse('记一笔收入 工资 5000').booking.kind, 'income');
  for (const text of ['记一笔星巴克1.001','记一笔上周午饭18','记一笔给室友转了50','记一笔还款200','记一笔退款50','记一笔工资200']) assert.equal(parse(text), null);
  assert.equal(JSON.stringify(snapshot), before);
});

test('可解释偏好不学习拆分、退款，停用历史后只采用明确偏好，备份不含会话和密钥', () => {
  const habits = merchantHabits(snapshot, undefined, today);
  assert.deepEqual(habits[0].entries.map(row => row.transactionId), ['a', 'c']);
  const row = { kind: 'expense', merchant: '合成店' };
  assert.equal(createClassificationAdvisor(snapshot)(row).evidenceCount, 3);
  const off = { history: false, pins: [] };
  const memory = rememberMerchant(snapshot, off, { ...row, categoryId: 'expense-books' });
  assert.equal(createClassificationAdvisor(snapshot, undefined, off)(row).source, 'unresolved');
  assert.equal(createClassificationAdvisor(snapshot, undefined, memory)(row).source, 'memory');
  assert.equal(rememberMerchant(snapshot, memory, { ...row, categoryId: 'expense-food' }).pins.length, 1);
  assert.throws(() => normalizeMemory(snapshot, { history: true, pins: [...memory.pins, ...memory.pins] }));
  const preferences = { memory, watch: { budgets: [{ period: selected, categoryId: null, limitMinor: '50000' }], ignored: [] } };
  const backup = createBackup({ snapshot, demo: true, preferences: { ...preferences, token: 'secret', turns: ['private'] } });
  assert.equal(backup.demo, true);
  assert.deepEqual(backup.preferences, preferences);
  assert.deepEqual(readBackup(JSON.stringify(backup)), snapshot);
  assert.throws(() => devicePreferences(snapshot, { memory: { history: true, pins: [{ ...row, categoryId: 'income-work' }] } }));
  backup.preferences.watch.budgets[0].categoryId = 'unknown';
  assert.throws(() => readBackup(JSON.stringify(backup)), /预算/);
});

test('模型只提议有限工作流，额外金额或写指令无法穿过结构化校验', async () => {
  const query = '帮我全面核查消费情况';
  const call = async reply => routeAssistantQuestion({ question: query, consent: true, provider: 'openai' }, {
    agent: true, env: { OPENAI_MODEL: 'fixture', OPENAI_API_KEY: 'fixture' },
    fetchImpl: async (_, data) => {
      const body = JSON.parse(data.body);
      assert.deepEqual(JSON.parse(body.input), { question: query });
      assert.ok(body.text.format.schema.properties.intent.enum.includes('audit'));
      return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(reply) }] }] });
    },
  });
  const audit = { intent: 'audit', period: 'current' };
  assert.deepEqual(await call(audit), audit);
  await assert.rejects(call({ ...audit, amountMinor: '400' }));
  await assert.rejects(call({ ...audit, intent: 'transaction.add' }));
});
