import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectCompanyBankSheet, mapCompanyBankRows, readCompanyBankFile } from '../src/company-bank-import.mjs';
import { makeSyntheticXlsx } from './fixtures/xlsx-fixtures.mjs';

const account = { accountId: '1002', period: '2026-10' };

async function csv(text) {
  const parsed = await readCompanyBankFile({ text });
  assert.equal(parsed.format, 'CSV');
  return parsed.sheets[0];
}

function map(sheet, options = {}) {
  const { headerLine, suggestedMapping } = inspectCompanyBankSheet(sheet);
  return mapCompanyBankRows(sheet, { ...account, headerLine, mapping: suggestedMapping, ...options });
}

test('原格式 CSV 支持真实列位置、分列、空值与精确金额，预览保留物理来源行', async () => {
  const sheet = await csv(`\uFEFF本文件仅为合成测试,"银行\n说明"

银行流水号,附言,入账日期,交易币种,收入金额(元),支出金额(元)
="00001234567890000090","内部往来,合成",2026/10/8 9:03:14,人民币,"90,071,992,547,409,931.23",—
000001,"采购\n已完成",20261009,156,-,2.01
合计,,,,,`);
  const inspected = inspectCompanyBankSheet(sheet);
  assert.equal(inspected.headerLine, 4);
  assert.deepEqual(inspected.headers.slice(0, 2), [{ index: 0, label: '银行流水号' }, { index: 1, label: '附言' }]);
  assert.equal(inspected.suggestedMapping.mode, 'split');
  assert.match(map(sheet).errors[0].message, /币种/);
  const result = map(sheet, { lastLine: 6 });
  assert.deepEqual(result.errors, []);
  assert.equal(result.sourceCount, 2);
  assert.deepEqual(result.rowLines, [5, 6]);
  assert.deepEqual(result.rows, [
    { accountId: '1002', externalId: '00001234567890000090', date: '2026-10-08', amountMinor: '9007199254740993123', description: '内部往来,合成' },
    { accountId: '1002', externalId: '000001', date: '2026-10-09', amountMinor: '-201', description: '采购\n已完成' },
  ]);
  assert.equal(result.preview[1].cells, sheet.rows.find(row => row.line === 6).cells);
});

test('多表 XLSX 保留可见工作表和稀疏原始行，安全读取日期、文本单号及 Excel 显示分值', async () => {
  const bytes = makeSyntheticXlsx([
    { name: '封面', rows: [['仅合成夹具']] },
    { name: '银行明细', rows: [
      { line: 1, cells: ['合成账户摘要'] },
      { line: 6, cells: ['交易日期', '银行流水号', '交易金额（元）', '收付方向', '摘要'] },
      { line: 10, cells: [{ type: 'd', value: '2026-10-12' }, { value: '2450', style: 1 },
        { value: '99.49000000000001', style: 2 }, '付款', '测试手续费'] },
      { line: 12, cells: ['2026年10月13日', '00000029287479474849312', '12.01', '入账', '测试收款'] },
    ] },
    { name: '隐藏明细', hidden: true, rows: [['隐藏数据']] },
  ], {
    stylesXml: '<numFmts count="1"><numFmt numFmtId="164" formatCode="00000000"/></numFmts>'
      + '<cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="2"/></cellXfs>',
  });
  const parsed = await readCompanyBankFile({ bytes, filename: 'synthetic.xlsx' });
  assert.equal(parsed.format, 'XLSX');
  assert.deepEqual(parsed.sheets.map(sheet => sheet.name), ['封面', '银行明细']);
  const sheet = parsed.sheets[1];
  assert.equal(inspectCompanyBankSheet(sheet).headerLine, 6);
  assert.equal(inspectCompanyBankSheet(sheet).suggestedMapping.mode, 'direction');
  const result = map(sheet);
  assert.deepEqual(result.rowLines, [10, 12]);
  assert.deepEqual(result.rows.map(row => [row.date, row.externalId, row.amountMinor]), [
    ['2026-10-12', '00002450', '-9949'], ['2026-10-13', '00000029287479474849312', '1201'],
  ]);
  assert.equal(result.preview[0].normalizedExcelCents, true);
});

test('提取银行 UTF-16 CSV 以及 GB18030 CSV', async () => {
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('日期,银行流水号,交易金额\r\n2026.10.2,00071,−1.25', 'utf16le')]);
  const gb18030 = Buffer.concat([Buffer.from('date,externalId,amount,description\n2026-10-03,0008,+2.01,'), Buffer.from([0xbd, 0xbb, 0xd2, 0xd7])]);
  const [utfSheet] = (await readCompanyBankFile({ bytes: utf16, filename: 'synthetic.csv' })).sheets;
  const [gbSheet] = (await readCompanyBankFile({ bytes: gb18030, filename: 'synthetic.csv' })).sheets;
  assert.equal(map(utfSheet).rows[0].amountMinor, '-125');
  assert.equal(map(gbSheet).rows[0].description, '交易');
});

test('跨月、无效时间、来源编号与方向冲突逐行诊断，整个批次停止提交', async () => {
  const sheet = await csv(`入账时间,银行流水号,交易金额,收支方向,币种
2026-10-04 12:00:00+08:00,008,1.00,收款,CNY
2026-11-01,009,1.00,收款,CNY
2026-10-34,010,1.00,收款,CNY
2026-10-03 25:00:00,010,1.00,收款,CNY
2026-10-03,1.23E+18,1.00,收款,CNY
2026-10-03,012,-1.00,收款,CNY
2026-10-03,013,1.00,贷,CNY
2026-10-03,014,1.00,收款,USD
2026-10-03,015,1.005,收款,CNY
2026-10-03,016,0.00,收款,CNY`);
  const result = map(sheet);
  assert.deepEqual(result.rows, []);
  assert.deepEqual(result.rowLines, []);
  assert.deepEqual(result.preview.map(entry => entry.line), [2]);
  assert.deepEqual(result.errors.map(item => item.line), [3, 4, 5, 6, 7, 8, 9, 10, 11]);
  assert.deepEqual(result.errors.map(({ message }) => message.match(/不属于|日历|时间格式|科学计数法|方向冲突|无法判断|币种|两位小数|大于或小于/)?.[0]),
    ['不属于', '日历', '时间格式', '科学计数法', '方向冲突', '无法判断', '币种', '两位小数', '大于或小于']);
  assert.equal(map(sheet, { firstLine: 2, lastLine: 2 }).rows[0].externalId, '008');
});

test('银行借贷标志有专用方向列且必须明示银行口径', async () => {
  const sheet = await csv('日期,流水号,发生额,借贷标志\n2026-10-01,01,1.25,借方\n2026-10-02,02,2.34,贷\n2026-10-03,03,5.01,D\n2026-10-04,04,8.12,c');
  const { suggestedMapping } = inspectCompanyBankSheet(sheet);
  assert.equal(suggestedMapping.mode, 'direction');
  assert.equal(suggestedMapping.direction, 3);
  const undecided = map(sheet);
  assert.deepEqual(undecided.rows, []);
  assert.ok(undecided.errors.every(error => /无法判断银行的借贷方向/.test(error.message)));
  assert.deepEqual(map(sheet, { mapping: { ...suggestedMapping, debitDirection: 'expense' } }).rows.map(row => row.amountMinor),
    ['-125', '234', '-501', '812']);
  assert.deepEqual(map(sheet, { mapping: { ...suggestedMapping, debitDirection: 'income' } }).rows.map(row => row.amountMinor),
    ['125', '-234', '501', '-812']);
  assert.throws(() => map(sheet, { mapping: { ...suggestedMapping, debitDirection: 'unknown' } }), /有效的记账口径/);

  const conflict = await csv('日期,流水号,发生额,借贷方向\n2026-10-01,01,-1,借\n2026-10-02,02,1,1');
  const settings = { ...inspectCompanyBankSheet(conflict).suggestedMapping, debitDirection: 'income' };
  const blocked = map(conflict, { mapping: settings });
  assert.deepEqual(blocked.rows, []);
  assert.match(blocked.errors[0].message, /负金额与收款方向冲突/);
  assert.match(blocked.errors[1].message, /无法判断收付方向/);
});

test('重复表头及借贷列需要人工选择，分列金额有且仅有一侧为正', async () => {
  const sheet = await csv(`银行流水号,日期,借方金额,贷方金额,备注,备注
0005,2026-10-01,0,1.01,备用摘要,合成
0006,2026-10-02,3.00,2.00,备用摘要,合成
0007,2026-10-03,0,0,备用摘要,合成
0008,2026-10-04,-3.00,,备用摘要,合成`);
  const { suggestedMapping } = inspectCompanyBankSheet(sheet);
  assert.deepEqual([suggestedMapping.description, suggestedMapping.income, suggestedMapping.expense], [-1, -1, -1]);
  assert.throws(() => map(sheet), /有效的金额列/);
  const manual = { ...suggestedMapping, mode: 'split', income: 3, expense: 2, description: 5 };
  assert.throws(() => map(sheet, { mapping: { ...manual, direction: 1, description: 1 } }), /不同字段/);
  const result = map(sheet, { mapping: manual });
  assert.deepEqual(result.rows, []);
  assert.deepEqual(result.errors.map(item => item.line), [3, 4, 5]);
  assert.equal(map(sheet, { mapping: manual, lastLine: 2 }).rows[0].description, '合成');
});

test('有重复方向或分列金额表头时不会把无符号金额自动预览为收款', async () => {
  const direction = await csv('日期,流水号,金额,收付方向,借贷标志\n2026-10-01,01,10,付款,借');
  const suggestedDirection = inspectCompanyBankSheet(direction).suggestedMapping;
  assert.equal(suggestedDirection.mode, 'direction');
  assert.equal(suggestedDirection.direction, -1);
  assert.throws(() => map(direction), /有效的收付方向列/);

  const split = await csv('日期,流水号,金额,收入,收款金额,支出\n2026-10-01,01,10,,,10');
  const suggestedSplit = inspectCompanyBankSheet(split).suggestedMapping;
  assert.equal(suggestedSplit.mode, 'split');
  assert.equal(suggestedSplit.income, -1);
  assert.throws(() => map(split), /有效的收入金额列/);
  assert.equal(map(split, { mapping: { ...suggestedSplit, income: 3 } }).rows[0].amountMinor, '-1000');
});

test('原表有币种信息时，需选定对应金额的币种列才能预览', async () => {
  const sheet = await csv('日期,流水号,金额,交易币种,币种\n2026-10-01,USD-ONLY,10.00,USD,CNY\n2026-10-02,LOCAL,2.01,CNY,CNY');
  const { currencyRequired, suggestedMapping } = inspectCompanyBankSheet(sheet);
  assert.equal(currencyRequired, true);
  assert.equal(suggestedMapping.currency, -1);
  assert.throws(() => map(sheet), /有效的币种列/);
  const mapping = { ...suggestedMapping, currency: 3 };
  const mapped = map(sheet, { mapping });
  assert.deepEqual(mapped.rows, []);
  assert.deepEqual(mapped.errors.map(({ line }) => line), [2]);
  assert.match(mapped.errors[0].message, /人民币币种/);
  assert.equal(map(sheet, { mapping, firstLine: 3 }).rows[0].amountMinor, '201');

  const single = await csv('日期,流水号,金额,币种\n2026-10-01,USD-ONLY,10.00,USD');
  assert.throws(() => map(single, { mapping: { ...mapping, currency: -1 } }), /有效的币种列/);
  for (const label of ['支付币种', '结算币种', '币种代码']) {
    const source = await csv(`日期,流水号,金额,${label}\n2026-10-01,FOREIGN,3.00,USD\n2026-10-02,LOCAL,3.00,人民币（RMB）`);
    assert.equal(inspectCompanyBankSheet(source).currencyRequired, true);
    assert.deepEqual(map(source).errors.map(item => item.line), [2]);
    assert.equal(map(source, { firstLine: 3 }).rows[0].amountMinor, '300');
  }
});

test('公司流水三种金额列结构均拒绝外币、百分比、缩放及无法保证分位精度的数字', async () => {
  const amount = '90071992547409931.23';
  const amounts = [{ value: '12.34', style: 1 }, { value: '0.2', style: 2 }, { value: '5000', style: 3 },
    { value: amount }, amount];
  for (const mode of ['signed', 'direction', 'split']) {
    const values = value => mode === 'signed' ? [value] : mode === 'direction' ? [value, '收入'] : [value, ''];
    const headers = mode === 'signed' ? ['金额'] : mode === 'direction' ? ['金额', '收付方向'] : ['收入', '支出'];
    const rows = amounts.map((value, i) => ['2026-10-01', `SYNTH-${i}`, 'CNY', ...values(value)]);
    const bytes = makeSyntheticXlsx([{ name: '合成流水', rows: [['日期', '银行流水号', '币种', ...headers], ...rows] }], {
      stylesXml: '<numFmts><numFmt numFmtId="164" formatCode="[$USD-409]0.00"/><numFmt numFmtId="165" formatCode="0.00,"/></numFmts>'
        + '<cellXfs><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="10"/><xf numFmtId="165"/></cellXfs>',
    });
    const [sheet] = (await readCompanyBankFile({ bytes, filename: '合成.xlsx' })).sheets;
    const result = map(sheet);
    assert.deepEqual(result.rows, []);
    assert.deepEqual(result.errors.map(item => item.line), [2, 3, 4, 5]);
    assert.equal(map(sheet, { firstLine: 6 }).rows[0].amountMinor, '9007199254740993123');
  }
});

test('XLSX 公式、超长数值编号及金额真实超分均被拒绝', async () => {
  const bytes = makeSyntheticXlsx([{ name: '不合法行', rows: [
    ['日期', '银行流水号', '金额', '摘要', '未选列'],
    ['2026-10-01', 'VALID-01', '3.00', '', { formula: '1+1', value: '2' }],
    ['2026-10-02', { value: '12345678901234567' }, '3.01'],
    ['2026-10-03', 'BAD-FORMULA', { formula: '1+2', value: '3' }],
    ['2026-10-04', 'BAD-ROUND', { value: '4.006', style: 1 }],
  ] }], { stylesXml: '<cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="2"/></cellXfs>' });
  const [sheet] = (await readCompanyBankFile({ bytes, filename: 'synthetic.xlsx' })).sheets;
  const result = map(sheet);
  assert.deepEqual(result.rows, []);
  assert.deepEqual(result.preview.map(item => item.line), [2]);
  assert.deepEqual(result.errors.map(({ line }) => line), [3, 4, 5]);
  assert.match(result.errors[0].message, /截断/);
  assert.match(result.errors[1].message, /公式/);
  assert.match(result.errors[2].message, /原值与两位小数/);
});

test('文件类型、来源数量、物理行区间和上限均有明确校验', async () => {
  const bytes = Buffer.from('date,externalId,amount,description\n2026-10-05,001,3.00,合成');
  await assert.rejects(readCompanyBankFile({ bytes, text: 'A,B' }), /之一/);
  await assert.rejects(readCompanyBankFile({ bytes, filename: 'synthetic.xlsx' }), /内容与 XLSX 格式不符/);
  await assert.rejects(readCompanyBankFile({ bytes, filename: 'synthetic.xlsm' }), /没有宏/);
  await assert.rejects(readCompanyBankFile({ bytes: new Uint8Array(4 * 1024 * 1024 + 1) }), /4 MiB/);
  await assert.rejects(readCompanyBankFile({ text: '合成'.repeat(1_000_000) }), /4 MiB/);
  const rows = Array.from({ length: 5001 }, (_, index) => `2026-10-01,${index + 1},1.00,`);
  const large = await csv(`date,externalId,amount,description\n${rows.join('\n')}`);
  assert.throws(() => map(large), /1 至 5000 条/);
  assert.throws(() => map(large, { firstLine: 1, lastLine: 2 }), /表头之后/);
  assert.throws(() => map(large, { accountId: '' }), /银行科目/);
  assert.throws(() => map(large, { period: '2026-99' }), /会计期间/);
  assert.throws(() => inspectCompanyBankSheet(large, 10000), /原始表头行/);
  const selected = map(large, { lastLine: 5001 });
  assert.equal(selected.rows.length, 5000);
  assert.equal(selected.rowLines.at(-1), 5001);
});
