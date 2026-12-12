import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { createWorkspace } from '../src/core.mjs';
import { previewCompanyAssistantRequest } from '../src/company-assist.mjs';
import { createHttpServer, openStore } from '../src/platform.mjs';
import { readReceipt, receiptDuplicate, reviewReceipt } from '../src/receipts.mjs';

const personal = () => createWorkspace({ id: 'test-book', name: '合成个人账本' });
const synthetic = '合成小票\n\n商户 : 校园 食堂\n日 期 : 2026-12-01\n实 付 金额 : 28.50\n订单 号 : 20261201001';
const invoice = '电子发票\n开票日期 2026-10-19\n价税合计（小写） ￥1,234.56\n发票号码 SYNTH-0001';

test('中文 OCR 间隔、空行和全角符号保留对应行号，预览沿用商户分类，未写入账本', () => {
  const workspace = personal();
  workspace.rules.push({ direction: 'expense', field: 'merchant', match: 'equals', text: '校园食堂', categoryId: 'expense-campus-meals' });
  const before = structuredClone(workspace);
  const preview = readReceipt(synthetic);
  assert.deepEqual(preview.sources, { merchant: 3, date: 4, amountMinor: 5, reference: 6 });
  assert.equal(preview.values.kind, '');
  const draft = reviewReceipt(workspace, preview, { ...preview.values, kind: 'expense' });
  assert.deepEqual(draft, { kind: 'expense', date: '2026-12-01', amount: '28.50', merchant: '校园食堂',
    note: '票据编号 20261201001', 'category-1': 'expense-campus-meals', optionsOpen: true });
  assert.deepEqual(workspace, before);
});

test('个人票据尊重关闭历史推荐与明确指定的商户偏好', () => {
  const workspace = personal();
  workspace.transactions.push({ kind: 'expense', merchant: '校园食堂', splits: [{ categoryId: 'expense-campus-meals' }] });
  const preview = readReceipt(synthetic);
  const fields = { ...preview.values, kind: 'expense' };
  const category = memory => reviewReceipt(workspace, preview, fields, memory)['category-1'];
  assert.equal(category(), 'expense-campus-meals');
  assert.equal(category({ history: false, pins: [] }), 'expense-uncategorized');
  assert.equal(category({ history: false, pins: [{ kind: 'expense', merchant: '校园食堂', categoryId: 'expense-coffee' }] }), 'expense-coffee');
});

test('日期与金额冲突时留空，外币、负数、过多小数与疑似截断金额均不预填', () => {
  const preview = readReceipt(synthetic + '\n日期：2026-12-02\n金额：28.51\n实付金额：28.52');
  assert.equal(preview.values.amount, '');
  assert.equal(preview.values.date, '');
  for (const amount of ['1.234', '0', '-2.30', '2 USD', '$20', '1e6', '12 .45', '12 . 45', '1 O0.00', '1 000']) {
    assert.equal(readReceipt('实付金额：' + amount).values.amount, '', amount);
  }
  assert.throws(() => readReceipt(' '));
  assert.throws(() => readReceipt('1'.repeat(12_001)));
});

test('超过浮点安全整数的十进制逐分保持一致，纠错拒绝无效字段', () => {
  const workspace = personal();
  const preview = readReceipt('支付日期：2026-01-03\n实付：9007199254740993.01');
  const values = { ...preview.values, kind: 'income' };
  assert.equal(reviewReceipt(workspace, preview, values).amount, '9007199254740993.01');
  for (const patch of [{ kind: 'transfer' }, { date: '2026-02-29' }, { amount: '1e3' }, { amount: '0' },
    { amount: '-1' }, { reference: '星号*' }, { merchant: '名'.repeat(121) }]) {
    assert.throws(() => reviewReceipt(workspace, preview, { ...values, ...patch }));
  }
});

test('已导入的交易编号或同商户同日同额会提醒，已冲正不提醒', () => {
  const workspace = personal();
  const preview = readReceipt(synthetic);
  const draft = reviewReceipt(workspace, preview, { ...preview.values, kind: 'expense' });
  const tx = { id: 'tx', kind: 'expense', linkedSources: [{ orderId: '20261201001' }] };
  workspace.transactions.push(tx);
  assert.match(receiptDuplicate(workspace, draft), /相同票据编号/u);
  Object.assign(tx, { linkedSources: [], merchant: draft.merchant, date: draft.date, amountMinor: '2850' });
  assert.match(receiptDuplicate(workspace, draft), /同商户/u);
  workspace.transactions.push({ kind: 'reversal', linkedTransactionId: 'tx' });
  assert.equal(receiptDuplicate(workspace, draft), '');
});

test('公司沿用发票与回单识别，保留纠错原值，外部解释仅接收标记', () => {
  const workspace = { kind: 'company', vouchers: [{ status: 'draft', sourceRefs: ['SYNTH-0002'] }] };
  const preview = readReceipt(invoice, true);
  assert.equal(preview.values.kind, 'invoice');
  assert.equal(preview.values.amount, '1234.56');
  const result = reviewReceipt(workspace, preview, { ...preview.values, amount: '12.34', reference: 'SYNTH-0002' });
  assert.equal(result.amountMinor, '1234');
  assert.equal(result.fields.amountMinor[0].value, '123456');
  assert.match(receiptDuplicate(workspace, result), /相同编号/u);
  assert.deepEqual(previewCompanyAssistantRequest('recognition', result), { task: 'recognition',
    flags: ['invoice-marker', 'date-found', 'amount-found', 'reference-found', 'needs-review'] });
  const bank = readReceipt('银行电子回单\n交易日期 2026/2/1\n转账金额 42.01元\n回单编号 BANK-001', true);
  assert.equal(bank.values.kind, 'bank-receipt');
  assert.equal(bank.values.amount, '42.01');
  assert.equal(bank.values.date, '2026-02-01');
  assert.equal(bank.values.reference, 'BANK-001');
  assert.equal(workspace.vouchers.length, 1);
});

test('图片端点只允许回环同源 POST，禁止查询、转发、错误格式及超尺寸图片', async t => {
  const store = openStore();
  const server = createHttpServer({ store });
  const env = process.env.LEDGER_RECEIPT_OCR;
  process.env.LEDGER_RECEIPT_OCR = '1';
  t.after(async () => {
    if (env === undefined) delete process.env.LEDGER_RECEIPT_OCR;
    else process.env.LEDGER_RECEIPT_OCR = env;
    await new Promise(resolve => server.close(resolve));
    store.close();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const url = origin + '/v1/receipts/ocr';
  const post = (headers = {}, body = 'synthetic-input', path = url) => fetch(path, {
    method: 'POST', headers: { origin, 'content-type': 'image/png', ...headers }, body,
  });
  assert.equal((await post({ origin: 'null' })).status, 403);
  assert.equal((await post({ origin: 'https://example.org' })).status, 403);
  assert.equal((await post({ 'x-forwarded-host': 'outside.invalid' })).status, 403);
  assert.equal((await fetch(url, { headers: { origin } })).status, 405);
  assert.equal((await post({}, '', url + '?key=test')).status, 400);
  assert.equal((await post({ 'content-type': 'text/plain' })).status, 415);
  const bad = await post();
  assert.equal(bad.status, 400);
  assert.equal(bad.headers.get('cache-control'), 'no-store');
  assert.doesNotMatch(await bad.text(), /synthetic-input/u);
  const oversized = Buffer.alloc(64);
  oversized.set([137, 80, 78, 71, 13, 10, 26, 10]);
  oversized.writeUInt32BE(13, 8);
  oversized.write('IHDR', 12);
  oversized.writeUInt32BE(2401, 16);
  oversized.writeUInt32BE(100, 20);
  oversized.write('IEND', 56);
  assert.equal((await post({}, oversized)).status, 400);
  process.env.LEDGER_RECEIPT_OCR = '0';
  assert.equal((await post()).status, 503);
});
