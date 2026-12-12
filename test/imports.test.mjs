import test from 'node:test';
import assert from 'node:assert/strict';
import { applyOperations, createWorkspace, report } from '../src/core.mjs';
import {
  createClassificationAdvisor, decodeStatement, parseCsv, planStatement, prepareStatement,
  previewStatement, readStatementFile, suggestClassification, summarizeStatementOperations,
} from '../src/imports.mjs';
import { mergeDeviceOperations } from '../src/local.mjs';
import { makeSyntheticXlsx } from './fixtures/xlsx-fixtures.mjs';
import { syntheticWechatXlsx } from './fixtures/statement-samples.mjs';

const blank = () => createWorkspace({ id: 'synthetic-book', name: '合成测试账本' });
const bytes = value => new TextEncoder().encode(value);
const op = (id, type, data) => ({ id, type, data });
const wechatHeader = '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注';
const alipayHeader = '交易时间,交易分类,交易对方,对方账号,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号,商家订单号,备注';
const wechat = (state, records, batchId = 'sample-wx') => previewStatement(state, {
  provider: 'wechat', accountId: 'cash', batchId,
  bytes: bytes(`\uFEFF微信支付账单（合成）\r\n----\r\n${wechatHeader}\r\n${records}`),
});
const expenseSample = '2026-11-10 12:11:12,商户消费,合成食堂,"午餐,加菜",支出,￥18.01,零钱,支付成功,SYNTH-WX-1,SYNTH-ORDER-1,';

test('微信合成 CSV：预览允许改类，写入保留来源且重复导入不改账', () => {
  const state = applyOperations(blank(), [op('rule-1', 'rule.add', {
    direction: 'expense', categoryId: 'expense-campus-meals', field: 'merchant', match: 'contains', text: '食堂', priority: 3,
  })]);
  const first = wechat(state, expenseSample);
  assert.equal(first.rows[0].category.ruleId, 'rule-1');
  assert.equal(first.rows[0].description, '午餐,加菜');
  assert.equal(first.rows[0].amountMinor, '1801');
  const committed = applyOperations(state, planStatement(first, { 4: { include: true, categoryId: 'expense-food' } }));
  assert.equal(committed.transactions[0].splits[0].categoryId, 'expense-food');
  assert.deepEqual(committed.transactions[0].source.evidence, {
    line: 4, accountLabel: '零钱', status: '支付成功', time: '12:11:12', date: '2026-11-10',
    direction: 'outgoing', statementId: 'SYNTH-WX-1', amountMinor: '1801', counterparty: '合成食堂',
  });
  assert.equal(report(committed).expenseMinor, '1801');
  assert.equal(wechat(committed, expenseSample, 'retry').rows[0].disposition, 'duplicate');
  assert.equal(wechat(state, `${expenseSample}\n${expenseSample}`).rows[1].disposition, 'duplicate');
});

test('分类建议跳过已冲正的同商户流水，保留最新有效的分类', () => {
  const expense = { kind: 'expense', accountId: 'cash', merchant: '合成食堂', amountMinor: '100' };
  const state = applyOperations(blank(), [
    op('active-purchase', 'transaction.add', { ...expense, date: '2026-11-08',
      splits: [{ categoryId: 'expense-campus-meals', amountMinor: '100' }] }),
    op('void-purchase', 'transaction.add', { ...expense, date: '2026-11-09',
      splits: [{ categoryId: 'expense-books', amountMinor: '100' }] }),
    op('void-purchase-reversal', 'transaction.add', { kind: 'reversal', accountId: 'cash', amountMinor: '100',
      linkedTransactionId: 'void-purchase', date: '2026-11-09' }),
  ]);
  assert.equal(wechat(state, expenseSample).rows[0].category.categoryId, 'expense-campus-meals');
});

test('批量分类按商品区分同商户消费，引用有效凭证并隔离歧义、方向、归档分类和其他账本', () => {
  const purchase = (id, note, date, categoryId) => op(id, 'transaction.add', {
    date, kind: 'expense', accountId: 'cash', merchant: '合成食堂', note, amountMinor: '1000',
    splits: [{ categoryId, amountMinor: '1000' }],
  });
  const state = applyOperations(blank(), [
    purchase('newer', '午餐,加菜', '2026-11-09', 'expense-campus-meals'),
    purchase('older', '午餐，加菜', '2026-11-01', 'expense-campus-meals'),
    purchase('other', '咖啡', '2026-11-08', 'expense-coffee'),
    purchase('book', '午餐,加菜', '2026-11-09', 'expense-books'),
    op('archive', 'category.update', { id: 'expense-education', archived: true }),
  ]);
  const before = structuredClone(state);
  const advise = createClassificationAdvisor(state);
  const preview = wechat(state, [expenseSample, expenseSample.replace('午餐,加菜', '其他').replace('SYNTH-WX-1', 'SYNTH-WX-2')].join('\n'));
  const [known, uncertain] = preview.rows;
  assert.deepEqual(advise(known), suggestClassification(state, known));
  assert.deepEqual(advise(known), known.category);
  assert.equal(known.disposition, 'ready');
  assert.equal(known.category.categoryId, 'expense-campus-meals');
  assert.equal(known.category.source, 'merchant');
  assert.equal(known.category.transactionId, 'newer');
  assert.equal(known.category.evidenceCount, 2);
  assert.equal(uncertain.disposition, 'review');
  assert.equal(uncertain.category.ambiguous, true);
  assert.equal(uncertain.category.categoryId, 'expense-uncategorized');
  assert.match(uncertain.category.reason, /不同分类/);
  assert.equal(advise({ ...known, kind: 'income' }).categoryId, 'income-uncategorized');
  assert.equal(advise({ ...known, kind: 'transfer' }), null);
  assert.equal(createClassificationAdvisor(blank())(known).source, 'unresolved');
  assert.deepEqual(state, before);
});

test('同优先级分类规则冲突时不按创建顺序套用，优先级更高的有效规则可以消歧', () => {
  const rule = (id, field, text, categoryId, priority = 5) => op(id, 'rule.add',
    { direction: 'expense', match: 'contains', text, field, categoryId, priority });
  const rules = [rule('merchant', 'merchant', '食堂', 'expense-coffee'), rule('noon', 'description', '午餐', 'expense-food')];
  for (const ordered of [rules, [...rules].reverse()]) {
    const state = applyOperations(blank(), ordered);
    const [item] = wechat(state, expenseSample).rows;
    assert.equal(item.disposition, 'review');
    assert.equal(item.category.ambiguous, true);
    assert.equal(item.category.ruleId, null);
    assert.match(item.category.reason, /同优先级/);
    const chosen = applyOperations(state, [rule('exact', 'merchant', '合成食堂', 'expense-campus-meals', 6)]);
    const [matched] = wechat(chosen, expenseSample).rows;
    assert.equal(matched.category.ruleId, 'exact');
    assert.equal(matched.category.source, 'rule');
    assert.equal(matched.disposition, 'ready');
  }
});

test('信用卡还款手续费单列为费用，消费退款不记收入，负向不计收支退款被隔离', () => {
  const listed = wechat(blank(), [
    expenseSample,
    '2026-11-10 13:00:00,信用卡还款手续费,合成商户,手续费,支出,0.05,零钱,支付成功,FEE-1,,',
    '2026-11-10 13:02:00,商户消费-退款,合成食堂,午餐,收入,3.01,零钱,交易成功,REF-1,SYNTH-ORDER-1,',
    '2026-11-10 13:03:00,商户退款,合成食堂,午餐,不计收支,-3.01,零钱,退款成功,REF-2,SYNTH-ORDER-1,',
  ].join('\n'));
  assert.deepEqual(listed.rows.map(item => item.kind), ['expense', 'expense', 'refund', 'refund']);
  assert.equal(listed.rows[1].category.source, 'fee');
  assert.equal(listed.rows[1].category.categoryId, 'expense-fees');
  assert.equal(listed.rows[3].disposition, 'skipped');
  const state = applyOperations(blank(), planStatement(listed,
    { 4: { include: true }, 5: { include: true }, 6: { include: true, linkedLine: 4 } }));
  assert.equal(report(state).expenseMinor, '1505');
  assert.equal(report(state).incomeMinor, '0');
  assert.throws(() => planStatement(listed, { 4: { include: true, asKind: 'income', categoryId: 'income-work' } }), /不能更改/);
  assert.throws(() => planStatement(listed, { 6: { include: true, asKind: 'income', linkedLine: 4 } }), /不能更改/);
});

test('同文件原消费仅附到手记支出后，退款引用真实交易并沿用原分类和可退额', () => {
  const initial = applyOperations(blank(), [
    op('existing', 'transaction.add', { kind: 'expense', accountId: 'cash', date: '2026-11-10',
      merchant: '合成食堂', amountMinor: '1801', splits: [{ categoryId: 'expense-campus-meals', amountMinor: '1801' }] }),
    op('returned', 'transaction.add', { kind: 'refund', accountId: 'cash', date: '2026-11-11',
      linkedTransactionId: 'existing', amountMinor: '1000' }),
  ]);
  const records = [
    '2026-11-12 12:30:00,商户退款,合成食堂,部分退款,收入,8.01,零钱,退款成功,R-1,,,SYNTH-WX-1',
    expenseSample,
    '2026-11-12 13:00:00,商户退款,合成食堂,部分退款,收入,0.01,零钱,退款成功,R-2,,,SYNTH-WX-1',
    '2026-11-12 13:30:00,商户退款,合成食堂,部分退款,收入,8.02,零钱,退款成功,R-3,,,SYNTH-WX-1',
  ];
  const preview = previewStatement(initial, { provider: 'wechat', accountId: 'cash', batchId: 'same-file',
    bytes: bytes([`${wechatHeader},原交易单号`, ...records].join('\n')) });
  assert.deepEqual(preview.errors, []);
  const pick = { include: true, linkedLine: 3 };
  const attach = { include: true, attachTo: 'existing' };
  assert.deepEqual(preview.rows[0].refundCandidates[0].attachedCapacities, [{ transactionId: 'existing', availableMinor: '801' }]);
  assert.throws(() => planStatement(preview, { 2: pick, 3: attach, 4: pick }), /合计超过/);
  assert.throws(() => planStatement(preview, { 5: pick, 3: attach }), /可退款金额不足/);
  const tasks = planStatement(preview, { 2: pick, 3: attach });
  assert.deepEqual(tasks.map(item => item.type), ['source.link', 'transaction.add']);
  const saved = applyOperations(initial, tasks);
  assert.equal(saved.transactions.at(-1).linkedTransactionId, 'existing');
  assert.equal(saved.transactions.at(-1).splits[0].categoryId, 'expense-campus-meals');
  assert.equal(report(saved).expenseMinor, '0');
});

test('支付宝合成 CSV：异常状态与非法金额隔离，跨来源相似项由用户确认', () => {
  const purchase = wechat(blank(), expenseSample);
  const state = applyOperations(blank(), planStatement(purchase, { 4: { include: true } }));
  const row = '2026-11-10 12:11:12,餐饮,合成食堂,,午餐,支出,18.01,余额,交易成功,SYNTH-ALI-1,SYNTH-ORDER-1,';
  const decoded = previewStatement(state, {
    provider: 'alipay', accountId: 'cash', batchId: 'sample-ali',
    bytes: bytes([alipayHeader, row, row.replace('交易成功', '未成功'),
      row.replace('18.01', '18.001'), '-------------------------------------------------'].join('\n')),
  });
  assert.equal(decoded.rows[0].disposition, 'review');
  assert.deepEqual(decoded.rows[0].candidates, ['sample-wx-4']);
  assert.equal(decoded.rows[1].disposition, 'skipped');
  assert.equal(decoded.errors[0].line, 4);
  assert.equal(planStatement(decoded, {}).length, 0);
  assert.equal(planStatement(decoded, { 2: { include: true } }).length, 1);
  const linked = applyOperations(state, planStatement(decoded, { 2: { include: true, attachTo: 'sample-wx-4' } }));
  assert.equal(linked.transactions.length, 1);
  assert.equal(linked.transactions[0].linkedSources[0].externalId, 'SYNTH-ALI-1');
  assert.equal(report(linked).expenseMinor, '1801');
  assert.equal(previewStatement(linked, { provider: 'alipay', accountId: 'cash', batchId: 'linked-replay',
    bytes: bytes([alipayHeader, row].join('\n')),
  }).rows[0].disposition, 'duplicate');
});

test('导入退款和转账提示候选，确认后退款冲减支出、转账保持收支口径', () => {
  const purchase = wechat(blank(), expenseSample);
  const state = applyOperations(blank(), [
    ...planStatement(purchase, { 4: { include: true } }),
    op('bank', 'account.add', { name: '合成银行卡', kind: 'asset' }),
    op('bank-transfer', 'transaction.add', { kind: 'transfer', date: '2026-11-11', amountMinor: '10000', accountId: 'bank', toAccountId: 'cash' }),
  ]);
  const refund = '2026-11-11 12:11:12,商户退款,合成食堂,原账单退款,收入,8.01,零钱,退款成功,SYNTH-R-1,SYNTH-ORDER-1,';
  const topup = '2026-11-11 12:11:12,零钱充值,合成银行,充值,不计收支,100,零钱,充值成功,SYNTH-T-1,,';
  const next = wechat(state, `${refund}\n${topup}`, 'sample-review');
  assert.deepEqual(next.rows.map(row => row.candidates), [['sample-wx-4'], ['bank-transfer']]);
  assert.throws(() => planStatement(next, { 4: { include: true } }), /原消费/);
  const refunded = applyOperations(state, planStatement(next, { 4: { include: true, linkedTransactionId: 'sample-wx-4' } }));
  assert.equal(report(refunded).expenseMinor, '1000');
  assert.equal(report(refunded).refundMinor, '801');
  assert.equal(report(refunded).incomeMinor, '0');
  assert.equal(report(refunded).balances.find(row => row.accountId === 'cash').amountMinor, '9000');
  const linked = applyOperations(refunded, planStatement(next, { 5: { include: true, attachTo: 'bank-transfer' } }));
  assert.equal(linked.transactions.length, refunded.transactions.length);
  assert.equal(linked.transactions.find(tx => tx.id === 'bank-transfer').linkedSources[0].externalId, 'SYNTH-T-1');
});

test('导入中的文本编码、引号行号及错误格式受到校验', () => {
  assert.equal(decodeStatement(Uint8Array.of(0xc4, 0xe3, 0xba, 0xc3)), '你好');
  assert.equal(decodeStatement(Uint8Array.of(0xff, 0xfe, 0x60, 0x4f)), '你');
  assert.deepEqual(parseCsv('header\r\n"a\r\nb"\r\nlast').map(row => row.line), [1, 2, 4]);
  assert.throws(() => parseCsv('"bad'), /未闭合/);
  assert.throws(() => decodeStatement(Uint8Array.of(0x50, 0x4b)), /解压/);
  assert.throws(() => previewStatement(blank(), {
    provider: 'wechat', accountId: 'cash', batchId: 'invalid', bytes: bytes('unrelated'),
  }), /未找到/);
});

test('分页导出可以重复相同表头，列换位时禁止沿用旧映射', async () => {
  const other = expenseSample.replace('SYNTH-WX-1', 'SYNTH-WX-2');
  const repeated = wechat(blank(), [expenseSample, wechatHeader, other].join('\n'));
  assert.deepEqual(repeated.rows.map(item => item.line), [4, 6]);
  const reordered = wechatHeader.replace('金额(元)', '商户单号').replace('交易单号,商户单号', '交易单号,金额(元)');
  assert.throws(() => wechat(blank(), [expenseSample, reordered, other].join('\n')), /第 5 行.*表头/);
  const workbook = makeSyntheticXlsx([{ name: '合成表', rows: [wechatHeader.split(','),
    reordered.replace('交易时间', ' 交易 时间 ').split(',')] }]);
  await assert.rejects(readStatementFile({ provider: 'wechat', bytes: workbook, filename: '合成表.xlsx' }), /第 2 行.*表头/);
});

test('影响分类的商户与商品含公式时不信任缓存值，也不按缺失数据使用其他规则', async () => {
  const row = ['2026-11-10 12:11:12', '商户消费', '合成食堂', '午餐', '支出', '18.01', '零钱',
    '支付成功', 'SYNTH-XLSX', '', ''];
  const formula = { type: 'str', formula: 'A1', value: '合成商户' };
  const workbook = makeSyntheticXlsx([{ name: '合成表', rows: [wechatHeader.split(','),
    row.with(2, formula), row.with(3, formula), row] }]);
  const { sheets: [sheet] } = await readStatementFile({ provider: 'wechat', bytes: workbook, filename: '账单.xlsx' });
  assert.deepEqual(sheet.errors.map(item => item.line), [2, 3]);
  assert.deepEqual(sheet.rows.map(item => item.line), [4]);
});

test('负金额不会按明确收入方向导入退款，无效公元年份在预览隔离', () => {
  const imported = wechat(blank(), [
    '2026-11-11 12:11:12,商户退款,合成食堂,原账单退款,收入,-8.01,零钱,退款成功,SYNTH-BAD-NEGATIVE,合成原单,',
    expenseSample.replace('2026-', '0000-'),
  ].join('\n'));
  assert.equal(imported.rows.length, 1);
  assert.equal(imported.rows[0].kind, 'refund');
  assert.equal(imported.rows[0].disposition, 'skipped');
  assert.match(imported.rows[0].skipReason, /负金额与收入方向冲突/);
  assert.deepEqual(imported.errors, [{ line: 5, message: '无法识别交易时间' }]);
  assert.deepEqual(planStatement(imported, { 4: { include: true }, 5: { include: true } }), []);
});

test('XLSX 映射的币种列含公式或错误值时不当作人民币账目', async () => {
  const fields = [...wechatHeader.split(','), '币种'];
  const row = ['2026-11-10 12:11:12', '商户消费', '合成食堂', '午餐', '支出', '18.01', '零钱',
    '支付成功', 'SYNTH-XLSX-CURRENCY', '', ''];
  const { sheets } = await readStatementFile({ provider: 'wechat', filename: '合成币种.xlsx',
    bytes: makeSyntheticXlsx([{ name: '账单', rows: [
      fields, [...row, { type: 'str', formula: 'B1', value: 'USD' }], [...row, { type: 'e', value: '#REF!' }],
      [...row, '人民币'], ['', '', '', '', '', { type: 'n', formula: 'A1', value: '42' }],
    ] }]) });
  assert.deepEqual(sheets[0].errors.map(item => item.line), [2, 3, 5]);
  assert.deepEqual(sheets[0].rows.map(item => item.line), [4]);
});

test('金额列外币样式、百分比及超过分位精度的数值单独隔离，超大原始文本继续精确导入', async () => {
  const number = '12345678901234.56';
  const amounts = [{ value: '12.34', style: 1 }, { value: '0.5', style: 2 }, { value: number },
    { value: '9999999999999.99' }, number];
  const rows = amounts.map((amount, index) => ['2026-11-10', '商户消费', '合成商户', '午餐', '支出', amount, '零钱',
    '支付成功', `SYNTH-MONEY-${index}`, '', '', 'CNY']);
  const workbook = makeSyntheticXlsx([{ name: '合成金额', rows: [[...wechatHeader.split(','), '币种'], ...rows] }], {
    stylesXml: '<numFmts><numFmt numFmtId="164" formatCode="[$$-409]#,##0.00"/></numFmts>'
      + '<cellXfs><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="9"/></cellXfs>',
  });
  const { sheets: [sheet] } = await readStatementFile({ provider: 'wechat', bytes: workbook, filename: '账单.xlsx' });
  assert.deepEqual(sheet.errors.map(item => item.line), [2, 3, 4]);
  assert.match(sheet.errors[0].message, /外币/);
  assert.match(sheet.errors[1].message, /百分比/);
  assert.match(sheet.errors[2].message, /分位精度/);
  assert.deepEqual(sheet.rows.map(item => item.amountMinor), ['999999999999999', '1234567890123456']);
});

test('个人 CSV 核对所有已识别的币种字段，同一行存在外币时不按人民币写入', () => {
  const fields = `${wechatHeader},币种,交易币种,货币代码`;
  const multiple = previewStatement(blank(), { provider: 'wechat', accountId: 'cash', batchId: 'multi-currency',
    bytes: bytes([fields, `${expenseSample},CNY,USD,156`, `${expenseSample},RMB,人民币,156`].join('\n')) });
  assert.deepEqual(multiple.errors.map(item => item.line), [2]);
  assert.match(multiple.errors[0].message, /非人民币/);
  assert.deepEqual(multiple.rows.map(item => [item.line, item.amountMinor]), [[3, '1801']]);

  const single = previewStatement(blank(), { provider: 'alipay', accountId: 'cash', batchId: 'alipay-currency',
    bytes: bytes([`${alipayHeader},交易币种`,
      '2026-11-10 12:11:12,餐饮,合成食堂,,午餐,支出,18.01,余额,交易成功,SYNTH-ALI-1,SYNTH-ORDER-1,,USD'].join('\n')) });
  assert.deepEqual(single.rows, []);
  assert.match(single.errors[0].message, /非人民币/);
});

test('XLSX 安全的短数值按 Excel 显示格式保留超过 15 位的前导零单号', async () => {
  const { sheets } = await readStatementFile({ provider: 'wechat', filename: '合成前导零.xlsx',
    bytes: makeSyntheticXlsx([{ name: '账单', rows: [
      wechatHeader.split(','),
      ['2026-11-10 12:11:12', '商户消费', '合成食堂', '午餐', '支出', '18.01', '零钱',
        '支付成功', { type: 'n', value: '123', style: 1 }, '', ''],
    ] }], { stylesXml: '<numFmts><numFmt numFmtId="164" formatCode="00000000000000000000"/></numFmts>'
      + '<cellXfs><xf numFmtId="0"/><xf numFmtId="164"/></cellXfs>' }) });
  assert.deepEqual(sheets[0].errors, []);
  assert.deepEqual(sheets[0].rows.map(row => row.rawExternalId), ['00000000000000000123']);
});

test('同平台同日同金额的两笔真实标识支出不能附成一笔', () => {
  const state = applyOperations(blank(), planStatement(wechat(blank(), expenseSample), { 4: { include: true } }));
  const second = wechat(state, expenseSample.replace('SYNTH-WX-1', 'SYNTH-WX-2').replace('SYNTH-ORDER-1', 'SYNTH-ORDER-2'),
    'sample-two-real-purchases');
  assert.deepEqual(second.rows[0].candidates, ['sample-wx-4']);
  assert.deepEqual(second.rows[0].evidenceCandidates, []);
  assert.throws(() => planStatement(second, { 4: { include: true, attachTo: 'sample-wx-4' } }), /匹配流水无效/);
  const booked = applyOperations(state, planStatement(second, { 4: { include: true } }));
  assert.equal(report(booked).expenseMinor, '3602');
});

test('同一商户的同日同额记录较多时，优先列出可附凭证的手记流水', () => {
  const purchase = { accountId: 'cash', date: '2026-11-10', merchant: '合成食堂', kind: 'expense', amountMinor: '1801' };
  const state = applyOperations(blank(), [
    ...Array.from({ length: 12 }, (_, i) => op(`known-${i}`, 'transaction.add',
      { ...purchase, source: { provider: 'wechat', externalId: `ref-${i}` } })),
    op('manual', 'transaction.add', purchase),
  ]);
  const listed = wechat(state, expenseSample);
  assert.equal(listed.rows[0].candidates.length, 10);
  assert.equal(listed.rows[0].candidates[0], 'manual');
  assert.deepEqual(listed.rows[0].evidenceCandidates, ['manual']);
  const attached = applyOperations(state, planStatement(listed, { 4: { include: true, attachTo: 'manual' } }));
  assert.equal(attached.transactions.length, 13);
});

test('同一 XLSX 工作表的部分退款和跨日转账成对入账，重导全部去重', async () => {
  const state = applyOperations(blank(), [op('bank', 'account.add', { name: '合成银行卡', kind: 'asset' })]);
  const result = await readStatementFile({ provider: 'wechat', bytes: syntheticWechatXlsx(), filename: 'synthetic-bill.xlsx' });
  assert.equal(result.format, 'XLSX');
  assert.deepEqual(result.sheets.map(sheet => sheet.name), ['账单明细']);
  const { name: sheet, rows, errors } = result.sheets[0];
  assert.equal(errors.length, 0);
  const accountMap = new Map([['零钱', 'cash'], ['合成银行卡', 'bank']]);
  const context = { provider: 'wechat', rows, errors, sheet, format: result.format, accountMap };
  const first = prepareStatement(state, { ...context, batchId: 'synthetic-batch' });
  assert.equal(first.rows.find(row => row.line === 3).refundCandidates[0].line, 6);
  assert.equal(first.rows.find(row => row.line === 4).transferCandidates[0].line, 5);
  const operations = planStatement(first, { 3: { include: true, linkedLine: 6 },
    4: { include: true, pairLine: 5 }, 6: { include: true, categoryId: 'expense-books' } });
  assert.deepEqual(summarizeStatementOperations(operations), { journalCount: 3, evidenceCount: 1,
    amounts: { income: '0', expense: '12011', refund: '2010', transfer: '10000' } });
  const imported = applyOperations(state, operations);
  assert.equal(report(imported).expenseMinor, '10001');
  assert.equal(report(imported).balances.find(row => row.accountId === 'cash').amountMinor, '-1');
  assert.equal(report(imported).balances.find(row => row.accountId === 'bank').amountMinor, '-10000');
  const transfer = imported.transactions.find(tx => tx.kind === 'transfer');
  assert.equal(transfer.date, '2026-11-11');
  assert.equal(transfer.source.evidence.direction, 'outgoing');
  assert.equal(transfer.linkedSources[0].evidence.date, '2026-11-12');
  assert.equal(transfer.linkedSources[0].evidence.sheet, '账单明细');
  assert.equal(prepareStatement(imported, { ...context, batchId: 'synthetic-retry' })
    .rows.filter(row => row.disposition === 'duplicate').length, 4);
});

test('XLSX 只有日期的退款行仍能关联当天带时间的原单，明确午夜的退款仍排除较晚的原单', async () => {
  const original = ['2011-07-05 12:00:00', '商户消费', '合成食堂', '午餐', '支出', '12.00', '零钱', '支付成功', 'ORIGINAL', 'ORDER'];
  const refund = ['商户退款', '合成食堂', '退餐', '收入', '1.00', '零钱', '退款成功'];
  const workbook = makeSyntheticXlsx([{ name: '账单', rows: [wechatHeader.split(','), original,
    [{ type: 'd', value: '2011-07-05' }, ...refund, 'REFUND-ISO', 'ORDER'],
    [{ value: '40729', style: 1 }, ...refund, 'REFUND-SERIAL', 'ORDER'],
    [{ value: '40729', style: 2 }, ...refund, 'REFUND-MIDNIGHT', 'ORDER'],
    [{ value: '40729', style: 3 }, ...refund, 'REFUND-LOCAL-DAY', 'ORDER'],
    [{ value: '40729', style: 4 }, ...refund, 'REFUND-LOCAL-TIME', 'ORDER'],
  ] }], { stylesXml: '<cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="22"/>'
    + '<xf numFmtId="31"/><xf numFmtId="32"/></cellXfs>' });
  const { sheets: [sheet] } = await readStatementFile({ provider: 'wechat', bytes: workbook, filename: '合成账单.xlsx' });
  const state = blank();
  const preview = prepareStatement(state, { ...sheet, provider: 'wechat', accountId: 'cash', batchId: 'date-only' });
  assert.deepEqual(preview.rows.map(row => row.timeKnown), [true, false, false, true, false, true]);
  assert.deepEqual(preview.rows.slice(1).map(row => row.refundCandidates.map(candidate => candidate.line)), [[2], [2], [], [2], []]);
  const checked = applyOperations(state, planStatement(preview, {
    2: { include: true }, 3: { include: true, linkedLine: 2 }, 4: { include: true, linkedLine: 2 },
  }));
  assert.equal(report(checked).expenseMinor, '1000');
  assert.ok(checked.transactions.slice(1).every(tx => !Object.hasOwn(tx.source.evidence, 'time')));
});

test('同日同额退款跨 CSV 和 XLSX 导入时，缺少可区分的时间与退款号会阻止重记', async () => {
  const initial = blank();
  const sale = '2011-07-05 10:00:00,商户消费,合成店,原交易,支出,12.00,零钱,支付成功,SALE-1,ORDER-1,';
  const refund = '2011-07-05 11:00:00,商户退款,合成店,部分退款,收入,2.00,零钱,退款成功,REF-1,ORDER-1,';
  const original = applyOperations(initial, planStatement(wechat(initial, sale, 'original'), { 4: { include: true } }));
  const csvPreview = wechat(original, refund, 'exact-time');
  const booked = applyOperations(original, planStatement(csvPreview, { 4: { include: true, linkedTransactionId: 'original-4' } }));
  const workbook = makeSyntheticXlsx([{ name: '账单', rows: [wechatHeader.split(','),
    [{ value: '40729', style: 1 }, ...refund.split(',').slice(1)],
  ] }], { stylesXml: '<cellXfs><xf numFmtId="0"/><xf numFmtId="54"/></cellXfs>' });
  const { sheets: [sheet] } = await readStatementFile({ provider: 'wechat', bytes: workbook, filename: '合成退款.xlsx' });
  const asXlsx = (state, batchId) => prepareStatement(state, { ...sheet, provider: 'wechat', accountId: 'cash', batchId, format: 'XLSX' });
  const repeat = asXlsx(booked, 'day-only-repeat');
  assert.equal(repeat.rows[0].disposition, 'conflict');
  assert.match(repeat.rows[0].conflictReason, /退款单号或时间/);
  assert.deepEqual(planStatement(repeat, { 2: { include: true, linkedTransactionId: 'original-4' } }), []);
  assert.equal(report(booked).refundMinor, '200');

  const earlierDayOnly = applyOperations(original, planStatement(asXlsx(original, 'day-only-first'),
    { 2: { include: true, linkedTransactionId: 'original-4' } }));
  assert.equal(wechat(earlierDayOnly, refund, 'exact-time-repeat').rows[0].disposition, 'conflict');
  assert.equal(wechat(booked, refund.replace('11:00:00', '12:00:00'), 'another-time').rows[0].disposition, 'review');

  const dated = refund.replace(' 11:00:00', '');
  const both = wechat(original, `${refund}\n${dated}`, 'one-file');
  assert.deepEqual(both.rows.map(row => row.disposition), ['conflict', 'conflict']);
  const explicit = previewStatement(original, { provider: 'wechat', accountId: 'cash', batchId: 'explicit-refunds',
    bytes: bytes([`${wechatHeader},退款单号`, `${dated},REFUND-A`, `${dated},REFUND-B`, `${dated},`].join('\n')) });
  assert.deepEqual(explicit.rows.map(row => row.disposition), ['review', 'review', 'conflict']);
  assert.equal(report(applyOperations(original, planStatement(explicit, { 2: { include: true, linkedTransactionId: 'original-4' },
    3: { include: true, linkedTransactionId: 'original-4' } }))).refundMinor, '400');
});

test('XLSX 数字或公式单号隔离，限于两位小数样式和极小 Excel 尾数的金额可复核', async () => {
  const header = wechatHeader.split(',');
  const sample = ['2026-11-10 12:00:00', '商户消费', '合成商户', '样例', '支出', '1.23', '零钱', '支付成功'];
  const workbook = makeSyntheticXlsx([{ name: '合成账单', rows: [header,
    [...sample, '0012345678901234567890123456'],
    [...sample, { type: 'n', value: '1000000000000010' }],
    [...sample, { type: 'n', value: '1234', formula: 'SUM(A1:A2)' }],
    [...sample.map((value, index) => index === 5 ? { type: 'n', value: '658.3200000000001', style: 1 } : value), 'SYNTH-DEC'],
    [...sample.map((value, index) => index === 5 ? { type: 'n', value: '658.3199999999999', style: 1 } : value), 'SYNTH-NEAR'],
    [...sample.map((value, index) => index === 5 ? { type: 'n', value: '12.345', style: 1 } : value), 'SYNTH-STRICT'],
  ] }], { stylesXml: '<cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="2"/></cellXfs>' });
  const { sheets } = await readStatementFile({ provider: 'wechat', bytes: workbook, filename: 'synthetic.xlsx' });
  const { rows, errors } = sheets[0];
  assert.deepEqual(rows.map(row => [row.rawExternalId, row.amountMinor, row.restoredExcelCents]), [
    ['0012345678901234567890123456', '123', false], ['SYNTH-DEC', '65832', true], ['SYNTH-NEAR', '65832', true],
  ]);
  assert.deepEqual(errors.map(error => error.line), [3, 4, 7]);
  assert.match(errors[0].message, /精度/);
  assert.match(errors[1].message, /公式/);
  assert.match(errors[2].message, /不一致/);
});

test('兼容支付宝尾空列、已付款待收货及微信千位金额，强制复核对外转账', () => {
  const ali = previewStatement(blank(), { provider: 'alipay', accountId: 'cash', batchId: 'alipay-tail',
    bytes: bytes([
      '支付宝个人账单（合成）',
      '交易时间,交易分类,交易对方,商品说明,收/支,金额,收/付款方式,交易状态,备注,',
      '2026/11/10 9:21,餐饮,合成餐馆,餐费,支出,"1,200.01",余额,等待确认收货,,',
      '2026/11/11 9:21,转账,合成对方,礼物,支出,20.00,余额,转账成功,,',
      '2026/11/11 10:21,基金赎回,合成账户,/ ,收入,500.00,余额,交易成功,,',
      '2026/11/11 11:21,转账,合成对方,礼物,支出,20.00,余额,交易关闭,,',
    ].join('\n')) });
  assert.deepEqual(ali.rows.map(row => [row.kind, row.amountMinor, row.disposition]), [
    ['expense', '120001', 'review'], ['transfer', '2000', 'review'],
    ['unknown', '50000', 'skipped'], ['transfer', '2000', 'skipped'],
  ]);
  assert.throws(() => planStatement(ali, { 4: { include: true, asKind: 'income' } }), /所选收支/);
  const posted = applyOperations(blank(), planStatement(ali, { 4: { include: true, asKind: 'expense' } }));
  assert.equal(report(posted).expenseMinor, '2000');
  const wx = wechat(blank(), '2026-11-10 12:00:00,商户消费,合成营业厅,话费充值,支出,"￥1,201.00",零钱,支付成功,="000123456789012345678901",,');
  assert.equal(wx.rows[0].kind, 'expense');
  assert.equal(wx.rows[0].rawExternalId, '000123456789012345678901');
  assert.equal(wx.rows[0].amountMinor, '120100');
});

test('支付宝网页版优先使用实际付款时间，创建时间只作可用备选', () => {
  const preview = previewStatement(blank(), { provider: 'alipay', accountId: 'cash', batchId: 'synthetic-web',
    bytes: bytes([
      '支付宝交易记录明细（合成）',
      '交易创建时间,付款时间,交易号,交易对方,商品名称,金额（元）,收/支,交易状态,',
      '2026-11-08 23:00:00,2026-11-09 09:00:00,WEB-PAID,合成商铺,文具,11.21,支出,交易成功,',
      '2026-11-09 23:00:00,,WEB-CLOSED,合成商铺,文具,34.50,支出,交易关闭,',
    ].join('\n')) });
  assert.deepEqual(preview.rows.map(row => [row.date, row.time, row.disposition]), [
    ['2026-11-09', '09:00:00', 'ready'], ['2026-11-09', '23:00:00', 'skipped'],
  ]);
  const ali = previewStatement(blank(), { provider: 'alipay', accountId: 'cash', batchId: 'three-time-columns',
    bytes: bytes(['交易时间,交易创建时间,付款时间,交易号,金额,收/支,交易状态',
      '2026-11-09,2026-11-08,2026-11-10,ALIPAY-1,10.00,支出,交易成功',
      '2026-11-09,2026-11-08,,ALIPAY-2,10.00,支出,交易成功'].join('\n')) });
  assert.deepEqual(ali.rows.map(item => item.date), ['2026-11-10', '2026-11-09']);
});

test('同一退款号、日期和金额对应不同原交易编号时，隔离两侧而非忽略冲突', () => {
  const row = '2026-11-10,商户退款,合成商户,退货,收入,5,零钱,退款成功,REF,,,REF-01,';
  const { rows } = previewStatement(blank(), { provider: 'wechat', accountId: 'cash', batchId: 'refund-conflict',
    bytes: bytes([`${wechatHeader},退款单号,原交易单号`, row + 'ORDER-1', row + 'ORDER-2'].join('\n')) });
  assert.deepEqual(rows.map(item => item.disposition), ['conflict', 'conflict']);
  assert.ok(rows.every(item => item.conflictReason.includes('对应不同原单')));
});

test('转账两次导出一份无方向、一份有方向，原侧不重复入账，对侧仍可附凭证', () => {
  const state = applyOperations(blank(), [op('bank', 'account.add', { name: '银行卡', kind: 'asset' })]);
  const base = '2026-11-11,零钱提现,合成钱包,提现至卡,不计收支,80.00,零钱,提现已到账,TRANSFER-ID,,';
  const directed = base.replace('不计收支', '支出');
  const paired = '2026-11-11,银行卡转入,合成银行,到账,收入,80.00,银行卡,交易成功,TRANSFER-ID,,';
  const accountMap = new Map([['零钱', 'cash'], ['银行卡', 'bank']]);
  for (const [first, second] of [[base, directed], [directed, base]]) {
    const initial = wechat(state, first);
    const posted = applyOperations(state, planStatement(initial, { 4: { include: true, incoming: false, toAccountId: 'bank' } }));
    const replay = prepareStatement(posted, { ...wechat(posted, [second, paired].join('\n'), 'second-file'), accountMap });
    assert.deepEqual(replay.rows.map(item => item.disposition), ['duplicate', 'review']);
    const linked = applyOperations(posted, planStatement(replay, { 5: { include: true, attachTo: 'sample-wx-4' } }));
    assert.equal(linked.transactions.length, 1);
    assert.equal(linked.transactions[0].linkedSources[0].evidence.direction, 'incoming');
    const disputed = wechat(posted, second.replace('80.00', '81.00'), 'wrong-amount');
    assert.equal(disputed.rows[0].disposition, 'conflict');
    const sameFile = wechat(state, [first, second].join('\n'));
    assert.deepEqual(sameFile.rows.map(item => item.disposition), ['review', 'duplicate']);
  }
});

test('异额且缺乏共同单号的两侧不配对，方向和到账状态仍可预览', () => {
  const state = applyOperations(blank(), [op('bank', 'account.add', { name: '合成银行卡', kind: 'asset' })]);
  const accountMap = new Map([['零钱', 'cash'], ['合成银行卡', 'bank']]);
  const statement = wechat(state, [
    '2026-11-11 12:11:00,零钱提现,合成钱包,提现至卡,支出,100.00,零钱,提现已到账,SYNTH-FEE-XFER,SYNTH-FEE-ORDER,',
    '2026-11-11 12:12:00,银行卡转入,合成银行,提现到账,收入,99.50,合成银行卡,交易成功,SYNTH-OTHER-XFER,SYNTH-OTHER-ORDER,',
  ].join('\n'), 'fee-preview-raw');
  const preview = prepareStatement(state, { ...statement, accountMap, batchId: 'fee-preview' });
  assert.deepEqual(preview.rows.map(row => row.disposition), ['review', 'review']);
  assert.deepEqual(preview.rows.map(row => row.transferCandidates.length), [0, 0]);
  assert.throws(() => planStatement(preview, { 4: { include: true, pairLine: 5 } }), /配对无效/);
  assert.equal(state.transactions.length, 0);
});

test('同单号实扣与到账差额经人工确认为手续费，精确影响支出并保留两个原始金额', () => {
  const state = applyOperations(blank(), [op('bank', 'account.add', { name: '合成银行卡', kind: 'asset' })]);
  const parsed = wechat(state, [
    '2026-11-11 12:11:00,零钱提现,合成钱包,提现至卡,支出,100.00,零钱,提现已到账,SYNTH-FEE-XFER,SYNTH-FEE-ORDER,',
    '2026-11-11 12:12:00,银行卡转入,合成银行,提现到账,收入,99.50,合成银行卡,交易成功,SYNTH-FEE-XFER,SYNTH-FEE-ORDER,',
  ].join('\n'), 'fee-confirmed');
  const preview = prepareStatement(state, { ...parsed, accountMap: new Map([['零钱', 'cash'], ['合成银行卡', 'bank']]) });
  assert.equal(preview.rows[0].transferCandidates[0].feeMinor, '50');
  assert.throws(() => planStatement(preview, { 4: { include: true, pairLine: 5 } }), /手续费/);
  const operations = planStatement(preview, { 4: { include: true, pairLine: 5, feeCategoryId: 'expense-fees' } });
  const book = applyOperations(state, operations);
  assert.deepEqual(summarizeStatementOperations(operations), { journalCount: 2, evidenceCount: 1,
    amounts: { income: '0', expense: '50', refund: '0', transfer: '9950' } });
  assert.equal(book.transactions[0].source.evidence.amountMinor, '10000');
  assert.equal(book.transactions[0].linkedSources[0].evidence.amountMinor, '9950');
  assert.equal(book.transactions[1].source.provider, 'import-adjustment');
  assert.equal(book.transactions[1].splits[0].categoryId, 'expense-fees');
  assert.equal(report(book).expenseMinor, '50');
  assert.equal(report(book).balances.find(row => row.accountId === 'cash').amountMinor, '-10000');
  assert.equal(report(book).balances.find(row => row.accountId === 'bank').amountMinor, '9950');
});

test('兼容早期转账凭证，识别原侧重复并允许确认同原单号的另一侧', () => {
  const state = applyOperations(blank(), [
    op('bank', 'account.add', { name: '合成银行卡', kind: 'asset' }),
    op('legacy-xfer', 'transaction.add', { kind: 'transfer', date: '2026-11-11', amountMinor: '10000', accountId: 'bank', toAccountId: 'cash',
      source: { provider: 'wechat', externalId: 'SYNTH-OLD-XFER', batchId: 'legacy',
        evidence: { line: 4, time: '23:59:00', status: '支付成功', accountLabel: '合成银行卡' } } }),
  ]);
  const statement = wechat(state, [
    '2026-11-11 23:59:00,银行卡转出,合成银行,充值,支出,100,合成银行卡,支付成功,SYNTH-OLD-XFER,,',
    '2026-11-12 00:03:00,零钱充值,合成钱包,充值到账,收入,100,零钱,充值成功,SYNTH-OLD-XFER,,',
  ].join('\n'), 'legacy-reimport');
  const preview = prepareStatement(state, { ...statement, accountMap: new Map([['零钱', 'cash'], ['合成银行卡', 'bank']]) });
  assert.deepEqual(preview.rows.map(row => row.disposition), ['duplicate', 'review']);
  assert.deepEqual(preview.rows[1].evidenceCandidates, ['legacy-xfer']);
  const result = applyOperations(state, planStatement(preview, { 5: { include: true, attachTo: 'legacy-xfer' } }));
  assert.equal(result.transactions.length, 1);
  assert.equal(result.transactions[0].linkedSources[0].externalId, 'SYNTH-OLD-XFER');
  assert.equal(report(result).balances.find(row => row.accountId === 'cash').amountMinor, '10000');
});

test('同一个平台标识出现不同金额时隔离冲突，不默认选入任何一行', () => {
  const revised = expenseSample.replace('18.01', '19.01');
  const sameFile = wechat(blank(), `${expenseSample}\n${revised}`, 'synthetic-conflict');
  assert.deepEqual(sameFile.rows.map(row => row.disposition), ['conflict', 'conflict']);
  assert.deepEqual(planStatement(sameFile, { 4: { include: true }, 5: { include: true } }), []);
  const existing = applyOperations(blank(), planStatement(wechat(blank(), expenseSample), { 4: { include: true } }));
  const conflict = wechat(existing, revised, 'synthetic-conflict-reimport');
  assert.equal(conflict.rows[0].disposition, 'conflict');
  assert.equal(report(existing).expenseMinor, '1801');
});

test('本地合并保留两端新增，重放去重并拒绝同分类并发编辑', () => {
  const state = blank();
  const add = op('local-project', 'project.add', { name: '待同步事项' });
  const remote = applyOperations(state, [op('remote-tag', 'tag.add', { name: '远程标签' })]);
  const local = { id: state.id, snapshot: applyOperations(state, [add]), serverVersion: 0, pending: [add] };
  const merged = mergeDeviceOperations(local, { snapshot: remote, version: 1 });
  assert.equal(merged.snapshot.tags[0].name, '远程标签');
  assert.equal(merged.snapshot.projects[0].name, '待同步事项');
  assert.equal(merged.pending.length, 1);
  assert.equal(mergeDeviceOperations(merged, { snapshot: merged.snapshot, version: 2 }).pending.length, 0);
  const localEdit = op('local-edit', 'category.update', { id: 'expense-food', name: '本地餐饮' });
  const remoteEdit = op('remote-edit', 'category.update', { id: 'expense-food', name: '远程餐饮' });
  assert.throws(() => mergeDeviceOperations({ ...local, pending: [localEdit] },
    { snapshot: applyOperations(state, [remoteEdit]), version: 1 }), /同一分类/);
});
