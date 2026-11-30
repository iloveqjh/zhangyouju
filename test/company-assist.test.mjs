import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import {
  askCompanyAssistant, explainCompanyDifferences, matchCompanyBankRow,
  previewCompanyAssistantRequest, recognizeCompanyEvidence, requestCompanyAssistant,
} from '../src/company-assist.mjs';
import { createHttpServer } from '../src/platform.mjs';

const recognizeInvoice = () => recognizeCompanyEvidence([
  '电子发票（普通发票）',
  '发票号码：０００７５２４６９１００２',
  '开票日期：2026年11月6日',
  '金额：¥1,000.00',
  '税额：¥10.00',
  '价税合计（小写）：￥1,010.00',
  '合成公司：SYNTHETIC_PRIVATE_COMPANY',
].join('\n'));

test('本地识别优先价税合计并保留发票号码与其前导零', () => {
  const result = recognizeInvoice();
  assert.equal(result.provider, 'local');
  assert.equal(result.kind, 'invoice');
  assert.equal(result.date, '2026-11-06');
  assert.equal(result.amountMinor, '101000');
  assert.equal(result.reference, '0007524691002');
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.fields.amountMinor, [{ label: '价税合计(小写)', value: '101000' }]);
});

test('本地识别不猜凭证总额、无效日期、单价或冲突编号，支持确定的负金额', () => {
  const malformed = recognizeCompanyEvidence([
    '电子银行回单 银行回单',
    '交易日期 2026-02-31',
    '交易金额 ¥1,02.345',
    '回单编号 SYNTH_REF_A',
    '回单编号 SYNTH_REF_B',
  ].join('\n'));
  assert.equal(malformed.kind, 'bank-receipt');
  assert.equal(malformed.date, null);
  assert.equal(malformed.amountMinor, null);
  assert.equal(malformed.reference, null);
  assert.equal(malformed.issues.length, 3);
  const negative = recognizeCompanyEvidence('银行回单，交易日期:2026/11/6；交易金额：−￥2 000.01，流水号：0000012345');
  assert.equal(negative.date, '2026-11-06');
  assert.equal(negative.amountMinor, '-200001');
  assert.equal(negative.reference, '0000012345');
  const netOnly = recognizeCompanyEvidence('数电发票\n金额 123.45\n发票号码 INVOICE_ONLY\n开票日期 2026-11-07');
  assert.equal(netOnly.amountMinor, null);
});

test('本地识别保留人民币明确金额，拒绝截断科学计数、外币和比例', () => {
  for (const text of ['12.50E2', '12.50 E2', '250USD', '250 USD', '250 (USD)', '250 美元', '250港元', '250 €', '12.50 %', '2026-11-03']) {
    const recognition = recognizeCompanyEvidence(`银行回单\n交易金额：${text}\n回单编号 SYNTHETIC_REF`);
    assert.equal(recognition.amountMinor, null, text);
    assert.ok(recognition.issues.includes('未识别到有效的凭证总额'));
  }
  for (const text of ['人民币 1,000.11', '1 000.11 元整', '1,000.11 CNY', 'RMB 1,000.11']) {
    const recognition = recognizeCompanyEvidence(`银行回单\n交易金额：${text}\n回单编号 SYNTHETIC_REF`);
    assert.equal(recognition.amountMinor, '100011', text);
  }
});

const line = (accountId, side, amountMinor) => ({ accountId, side, amountMinor });
const candidateVoucher = (id, date, status, side = 'debit', sourceRefs = [], amountMinor = '120300') => ({
  id, date, status, summary: '合成业务 ' + id, sourceRefs,
  lines: [line('bank-private', side, amountMinor), line('revenue-private', side === 'debit' ? 'credit' : 'debit', amountMinor)],
});
const bank = {
  id: 'private-bank-row-id', externalId: 'SYNTHETIC_BANK_RECEIPT_20261106',
  accountId: 'bank-private', date: '2026-11-06', amountMinor: '120300', description: 'SYNTHETIC_PRIVATE DESCRIPTION',
};
const bankBook = {
  bankRows: [bank],
  vouchers: [
    candidateVoucher('best-reference', '2026-11-06', 'posted', 'debit', [bank.id]),
    candidateVoucher('same-amount-day', '2026-11-06', 'posted'),
    candidateVoucher('not-posted-yet', '2026-11-06', 'approved'),
    candidateVoucher('date-gap', '2026-11-08', 'posted'),
    candidateVoucher('known-different-amount', '2026-11-06', 'posted', 'debit', [bank.externalId], '135600'),
    candidateVoucher('reserve', '2026-11-06', 'posted'),
    candidateVoucher('wrong-direction', '2026-11-06', 'posted', 'credit'),
    candidateVoucher('too-old', '2026-10-10', 'posted'),
  ],
  matches: [{ bankRowId: 'different-row', voucherId: 'reserve', lineIndex: 0 }],
};

test('对账候选使用银行侧方向、金额和日期，草稿、异日及已占用凭证保持只供核对', () => {
  const result = matchCompanyBankRow(bankBook, bank.id);
  assert.equal(result.provider, 'local');
  assert.equal(result.ambiguous, true);
  assert.deepEqual(result.candidates.filter(item => item.ready).map(item => item.voucherId), ['best-reference', 'same-amount-day']);
  assert.equal(result.candidates.some(item => item.voucherId === 'wrong-direction'), false);
  assert.equal(result.candidates.some(item => item.voucherId === 'too-old'), false);
  assert.deepEqual(Object.fromEntries(result.candidates.filter(item => !item.ready).map(item => [item.voucherId, item.reasonCode])), {
    'known-different-amount': 'amount-difference',
    'not-posted-yet': 'not-posted',
    'date-gap': 'date-difference',
    reserve: 'line-unavailable',
  });
  const matched = matchCompanyBankRow({
    ...bankBook, matches: [{ bankRowId: bank.id, voucherId: 'best-reference', lineIndex: 0 }],
  }, bank.id);
  assert.equal(matched.matched, true);
  assert.equal(matched.candidates.some(item => item.ready), false);

  const groups = [{ bankRowIds: ['other-group-row'], voucherLines: [{ voucherId: 'best-reference', lineIndex: 0 }] }];
  const withGroup = matchCompanyBankRow({ ...bankBook, bankMatchGroups: groups }, bank.id);
  assert.deepEqual(withGroup.candidates.filter(item => item.ready).map(item => item.voucherId), ['same-amount-day']);
  const groupedRow = matchCompanyBankRow({ ...bankBook, bankMatchGroups: [{ ...groups[0], bankRowIds: [bank.id] }] }, bank.id);
  assert.equal(groupedRow.matched, true);
  assert.equal(groupedRow.candidates.some(item => item.ready), false);
});

const fields = [
  { key: 'taxTotal', label: '合成计税结果', amountMinor: '900719925474099323', evidenceIds: ['private-source-a'], formula: '第 15 栏 − 第 16 栏' },
  { id: 'adjustedSales', label: '合成调整金额', amountMinor: '-403001', sourceIds: ['private-source-b'] },
  { key: 'exportedExempt', label: '合成其他', amountMinor: '0' },
];

test('底稿和官方栏次逐分比较，保留本地来源并区分缺失与零', () => {
  const result = explainCompanyDifferences(fields, { taxTotal: '900719925474099322', adjustedSales: '0' });
  assert.deepEqual(result.rows.map(row => [row.status, row.deltaMinor, row.sourceIds]), [
    ['above', '1', ['private-source-a']],
    ['below', '-403001', ['private-source-b']],
    ['missing', null, []],
  ]);
  assert.match(result.rows[0].message, /¥0\.01/);
  assert.match(result.rows[0].message, /第 15 栏 − 第 16 栏/);
  assert.equal(explainCompanyDifferences([{ ...fields[0], amountMinor: '1' + '0'.repeat(38) }], {
    taxTotal: '9'.repeat(38),
  }).rows[0].deltaMinor, '1');
  assert.equal(explainCompanyDifferences(fields, { exportedExempt: '0' }).rows[2].status, 'equal');
  assert.throws(() => explainCompanyDifferences(fields, { taxTotal: 9007199254740993 }), { code: 'invalid_input' });
});

test('三种云端预览均只含确定的标记与临时编号', () => {
  const recognition = previewCompanyAssistantRequest('recognition', recognizeInvoice());
  const matching = previewCompanyAssistantRequest('matching', matchCompanyBankRow(bankBook, bank.id));
  const difference = previewCompanyAssistantRequest('difference', explainCompanyDifferences(fields, { adjustedSales: '0' }));
  assert.deepEqual(recognition, {
    task: 'recognition', flags: ['invoice-marker', 'date-found', 'amount-found', 'reference-found'],
  });
  assert.deepEqual(matching.candidates[0], {
    code: 'C1', signedAmountEqual: true, exactDate: true, referenceHint: true, posted: true, available: true,
  });
  assert.deepEqual(difference, {
    task: 'difference', rows: [{ code: 'F1', direction: 'missing' }, { code: 'F2', direction: 'below' }, { code: 'F3', direction: 'missing' }],
  });
  assert.doesNotMatch(JSON.stringify({ recognition, matching, difference }),
    /private|SYNTHETIC|2026|120300|403001|0007524691002|计税结果|调整金额/);
  const laterLine = previewCompanyAssistantRequest('difference', {
    rows: [...Array.from({ length: 19 }, () => ({ direction: 'equal' })), { direction: 'above' }],
  });
  assert.deepEqual(laterLine.rows.at(-1), { code: 'F20', direction: 'above' });
});

const testEnv = { OPENAI_API_KEY: 'synthetic-secret', OPENAI_MODEL: 'test-default-model', LEDGER_COMPANY_AI_MODEL: 'test-company-model' };

function completed(choice) {
  return Response.json({
    status: 'completed',
    output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ choice }) }] }],
  });
}

test('云端请求需明确同意，且服务端拒绝直接提交原始数据和越权载荷', async () => {
  const fetchImpl = () => assert.fail('network called');
  const valid = previewCompanyAssistantRequest('recognition', recognizeInvoice());
  await assert.rejects(requestCompanyAssistant(valid, { consent: 'true', env: testEnv, fetchImpl }), { code: 'consent_required' });
  await assert.rejects(requestCompanyAssistant(valid, { consent: true, env: {}, fetchImpl }), { code: 'provider_not_configured' });
  const malformed = [
    { ...valid, raw: 'SYNTHETIC_PRIVATE' },
    { task: 'recognition', flags: ['invoice-marker', 'PRIVATE_TOKEN'] },
    { task: 'matching', candidates: [{ code: 'C1', signedAmountEqual: true, exactDate: true,
      referenceHint: false, posted: false, available: true, externalId: 'PRIVATE_ID' }] },
    { task: 'difference', rows: [{ code: 'F2026', direction: 'below' }] },
  ];
  for (const request of malformed) {
    await assert.rejects(requestCompanyAssistant(request, { consent: true, env: testEnv, fetchImpl }), { code: 'invalid_input' });
  }
});

test('实际 OpenAI 适配器只请求匿名信号并将有效候选转换成有据可核查的本地说明', async () => {
  const input = explainCompanyDifferences(fields, { taxTotal: '900719925474099322', adjustedSales: '0', exportedExempt: '0' });
  const fetchImpl = async (url, request) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(request.method, 'POST');
    assert.equal(request.headers.authorization, 'Bearer synthetic-secret');
    assert.equal(request.redirect, 'error');
    const payload = JSON.parse(request.body);
    assert.equal(payload.model, 'test-company-model');
    assert.equal(payload.store, false);
    assert.equal(payload.text.format.strict, true);
    assert.deepEqual(payload.text.format.schema.properties.choice.enum, ['none', 'F1', 'F2']);
    assert.deepEqual(JSON.parse(payload.input), {
      task: 'difference', rows: [{ code: 'F1', direction: 'above' }, { code: 'F2', direction: 'below' }, { code: 'F3', direction: 'equal' }],
    });
    assert.doesNotMatch(request.body, /900719|403001|private-source|合成调整金额|synthetic-secret/);
    return completed('F2');
  };
  const result = await askCompanyAssistant('difference', input, { consent: true, env: testEnv, fetchImpl });
  assert.equal(result.provider, 'openai');
  assert.equal(result.task, 'difference');
  assert.equal(result.selectedCode, 'F2');
  assert.equal(result.reasonCode, 'below');
  assert.equal(result.sentExternally, true);
  assert.match(result.message, /底稿低于/);
});

test('云端输出拒绝歧义凭证类型、不存在的候选或带额外断言的响应', async () => {
  const both = previewCompanyAssistantRequest('recognition', recognizeCompanyEvidence('数电发票\n银行回单\n日期2026-11-06'));
  await assert.rejects(requestCompanyAssistant(both, {
    consent: true, env: testEnv, fetchImpl: async () => completed('invoice'),
  }), { code: 'provider_invalid_output' });
  const request = previewCompanyAssistantRequest('matching', matchCompanyBankRow(bankBook, bank.id));
  for (const value of [
    completed('C99'),
    Response.json({ status: 'incomplete', output: [] }),
    Response.json({ status: 'completed', output: [{ type: 'message', content: [
      { type: 'output_text', text: '{"choice":"C1","inventedAmount":"12345"}' },
    ] }] }),
  ]) {
    await assert.rejects(requestCompanyAssistant(request, {
      consent: true, env: testEnv, fetchImpl: async () => value,
    }), { code: 'provider_invalid_output' });
  }
  const abstention = await requestCompanyAssistant(request, { consent: true, env: testEnv, fetchImpl: async () => completed('none') });
  assert.equal(abstention.selectedCode, 'none');
});

async function endpoint(t, { host = '127.0.0.1', companyAssistant } = {}) {
  const logs = [];
  const server = createHttpServer({ companyAssistant, logError: error => logs.push(error) });
  server.listen(0, host);
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    assert.deepEqual(logs, []);
  });
  const localOrigin = 'http://127.0.0.1:' + server.address().port;
  return async function send(body, { origin = localOrigin, additions = {}, method = 'POST' } = {}) {
    const headers = { 'content-type': 'application/json', ...additions };
    if (origin !== null) headers.origin = origin;
    const response = await fetch(localOrigin + '/v1/company-assist', { method, headers, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json(), headers: response.headers };
  };
}

test('云端辅助 HTTP 接口默认关闭，通配监听无法使用', async t => {
  let calls = 0;
  const dto = { task: 'recognition', flags: ['invoice-marker'] };
  const disabled = await endpoint(t);
  const wildcard = await endpoint(t, { host: '0.0.0.0', companyAssistant: () => { calls++; } });
  const off = await disabled({ consent: true, dto });
  assert.equal(off.status, 404);
  assert.equal(off.data.error.code, 'not_found');
  const broad = await wildcard({ consent: true, dto });
  assert.equal(broad.status, 403);
  assert.equal(broad.data.error.code, 'forbidden_origin');
  assert.equal(calls, 0);
});

test('云端辅助 HTTP 接口要求本机同源和明确同意，仅向提供方发送允许的信号', async t => {
  const outbound = [];
  const fetchImpl = async (_url, options) => {
    outbound.push(JSON.parse(options.body).input);
    return completed('invoice');
  };
  const companyAssistant = (request, options) => requestCompanyAssistant(request, { ...options, env: testEnv, fetchImpl });
  const send = await endpoint(t, { companyAssistant });
  const dto = { task: 'recognition', flags: ['invoice-marker'] };
  const body = { consent: true, dto };
  const attempts = [
    [body, { origin: 'http://other.invalid' }, 403, 'forbidden_origin'],
    [body, { origin: null }, 403, 'forbidden_origin'],
    [body, { additions: { 'sec-fetch-site': 'same-site' } }, 403, 'forbidden_origin'],
    [body, { additions: { 'x-forwarded-for': '198.51.100.10' } }, 403, 'forbidden_origin'],
    [{ dto }, {}, 400, 'consent_required'],
    [{ ...body, privateNote: '原始说明' }, {}, 400, 'invalid_input'],
    [{ consent: true, dto: { ...dto, privateNote: '原始说明' } }, {}, 400, 'invalid_input'],
    [{ consent: true, dto: { ...dto, privateNote: 'x'.repeat(8_193) } }, {}, 413, 'payload_too_large'],
  ];
  for (const [request, options, status, code] of attempts) {
    const response = await send(request, options);
    assert.equal(response.status, status);
    assert.equal(response.data.error.code, code);
  }
  assert.deepEqual(outbound, []);
  const ok = await send(body, { additions: { 'sec-fetch-site': 'same-origin' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('cache-control'), 'no-store');
  assert.equal(ok.data.provider, 'openai');
  assert.equal(ok.data.selectedCode, 'invoice');
  assert.deepEqual(outbound, [JSON.stringify(dto)]);
});
