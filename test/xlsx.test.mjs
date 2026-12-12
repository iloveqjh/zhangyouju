import test from 'node:test';
import assert from 'node:assert/strict';
import { readXlsx } from '../src/xlsx.mjs';
import { makeFixtureZip, makeSyntheticXlsx } from './fixtures/xlsx-fixtures.mjs';

const baseSheets = [{ name: '合成账单', rows: [['普通文本']] }];
const stylesheet = '<numFmts count="2"><numFmt numFmtId="164" formatCode="yyyy&quot;年&quot;mm&quot;月&quot;dd&quot;日&quot; hh:mm:ss"/>'
  + '<numFmt numFmtId="165" formatCode="00000000"/></numFmts>'
  + '<cellXfs count="4"><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="165"/><xf numFmtId="22"/></cellXfs>';

test('XLSX 读取可见工作表、共享文本、富文本、原始行号和零填充编号', async () => {
  const bytes = makeSyntheticXlsx([
    { name: '合成说明', rows: [['本工作簿仅用于测试']] },
    { name: '合成账单 & 明细', rows: [{
      line: 5, cells: [
        '0012345678901234567890123', null, { type: 's', value: '0' }, { type: 's', value: '1' },
        { value: '1.201E+2' }, { value: '1356', style: 2 }, { value: '1.23456789012345e+16' },
        { value: '-1' }, { value: '12.123456789123456789' }, '_x005F_x0041_',
      ],
    }] },
    { name: '隐藏工作表', hidden: true, rows: [['不能参与识别']] },
  ], {
    stylesXml: stylesheet,
    sharedStrings: ['样本 & 文具', { xml: '<si><r><t>茶</t></r><r><t>点</t></r><rPh sb="0" eb="1"><t>注音</t></rPh></si>' }],
    descriptor: true,
  });
  assert.deepEqual(await readXlsx(bytes), [
    { name: '合成说明', rows: [{
      line: 1, cells: ['本工作簿仅用于测试'], unsafeNumericIds: [], unsafeCells: [], numericCells: [], moneyDisplayCells: [],
    }] },
    { name: '合成账单 & 明细', rows: [{
      line: 5,
      cells: ['0012345678901234567890123', '', '样本 & 文具', '茶点', '120.1', '00001356',
        '12345678901234500', '-1', '12.123456789123456789', '_x0041_'],
      unsafeNumericIds: [4, 6, 7, 8], unsafeCells: [], numericCells: [4, 5, 6, 7, 8], moneyDisplayCells: [],
    }] },
  ]);
});

test('XLSX 1900 与 1904 日期转换、内置或自定义样式、带偏移的 ISO 日期', async () => {
  const [first] = await readXlsx(makeSyntheticXlsx([{ name: '1900 日期', rows: [[
    { value: '40729.625', style: 1 }, { value: '40729.00001157407', style: 3 },
    { value: '60', style: 1 }, { type: 'd', value: '2011-07-05T18:20:11Z' },
    { type: 'd', value: '2011-07-05T18:20:11.987+08:00' }, { type: 'd', value: '2011-02-30' },
  ]] }], { stylesXml: stylesheet, storage: 'store' }));
  assert.deepEqual(first.rows[0], { line: 1,
    cells: ['2011-07-05 15:00:00', '2011-07-05 00:00:01', '', '2011-07-06 02:20:11', '2011-07-05 18:20:11', ''],
    unsafeNumericIds: [0, 1, 3, 4], unsafeCells: [2, 5], numericCells: [], moneyDisplayCells: [] });
  const [second] = await readXlsx(makeSyntheticXlsx([{ name: '1904 日期', rows: [[
    { value: '39267.625', style: 1 }, { value: '0', style: 1 },
  ]] }], { stylesXml: stylesheet, date1904: true }));
  assert.deepEqual(second.rows[0].cells, ['2011-07-05 15:00:00', '1904-01-01 00:00:00']);
});

test('XLSX 丢弃公式及其缓存值、错误单元格和无法精确读取的数字', async () => {
  const [sheet] = await readXlsx(makeSyntheticXlsx([{ name: '合成损坏行', rows: [[
    { type: 'n', formula: '1+1', value: '2' }, { type: 'str', formula: 'TEXT(A1,"0000")', value: '0011' },
    { type: 'e', value: '#REF!' }, { type: 'n', value: '1e9999' }, { type: 'str', value: '保留原文本' },
  ]] }]));
  assert.deepEqual(sheet.rows[0], { line: 1, cells: ['', '', '', '', '保留原文本'],
    unsafeNumericIds: [], unsafeCells: [0, 1, 2, 3], numericCells: [], moneyDisplayCells: [] });
});

test('XLSX 标记固定两位小数的数字格式，原始数字尾数仍按文本精确保留', async () => {
  const stylesXml = '<numFmts><numFmt numFmtId="164" formatCode="&quot;人民币&quot;#,##0.00;(#,##0.00)"/>'
    + '<numFmt numFmtId="165" formatCode="0.00%"/><numFmt numFmtId="166" formatCode="0.00,"/></numFmts>'
    + '<cellXfs><xf numFmtId="0"/><xf numFmtId="2"/><xf numFmtId="164"/><xf numFmtId="165"/><xf numFmtId="166"/></cellXfs>';
  const raw = '658.3200000000001';
  const [sheet] = await readXlsx(makeSyntheticXlsx([{ name: '金额格式', rows: [[
    ...[0, 1, 2, 3, 4].map(style => ({ value: raw, style })), raw,
  ]] }], { stylesXml }));
  assert.deepEqual(sheet.rows[0].cells, Array(6).fill(raw));
  assert.deepEqual(sheet.rows[0].numericCells, [0, 1, 2, 3, 4]);
  assert.deepEqual(sheet.rows[0].moneyDisplayCells, [1, 2]);
  assert.deepEqual(sheet.rows[0].unsupportedMoneyCells, [3, 4]);
});

test('XLSX 识别人民币符号和区域代码，外币符号与内置百分比不授予金额精度恢复', async () => {
  const formats = ['[$￥-804]#,##0.00', '[$-804]0.00', '[$$-409]#,##0.00', '€0.00', '&quot;USD&quot;0.00'];
  const stylesXml = '<numFmts>' + formats.map((format, i) => `<numFmt numFmtId="${164 + i}" formatCode="${format}"/>`).join('')
    + '</numFmts><cellXfs>' + [0, 164, 165, 166, 167, 168, 9, 10].map(id => `<xf numFmtId="${id}"/>`).join('') + '</cellXfs>';
  const [sheet] = await readXlsx(makeSyntheticXlsx([{ name: '合成金额', rows: [
    Array.from({ length: 8 }, (_, style) => ({ style, value: '12.34' })),
  ] }], { stylesXml }));
  assert.deepEqual(sheet.rows[0].moneyDisplayCells, [1, 2]);
  assert.deepEqual(sheet.rows[0].unsupportedMoneyCells, [3, 4, 5, 6, 7]);
  assert.deepEqual(sheet.rows[0].cells, Array(8).fill('12.34'));
});

test('XLSX 拒绝普通 ZIP、加密工作簿、宏、重复条目和不可信路径', async () => {
  await assert.rejects(readXlsx(makeFixtureZip([['合成账单.csv', '金额,编号']])), /暂不直接读取账单 ZIP/);
  await assert.rejects(readXlsx(Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0])), /加密工作簿或旧版 XLS/);
  await assert.rejects(readXlsx(makeSyntheticXlsx(baseSheets, { parts: [['xl/vbaProject.bin', 'macro']] })), /含宏/);
  await assert.rejects(readXlsx(makeFixtureZip([['same', 'one'], ['same', 'two']])), /结构无效/);
  await assert.rejects(readXlsx(makeFixtureZip([['../escape.xml', 'synthetic']])), /结构无效/);
  const encrypted = makeSyntheticXlsx(baseSheets);
  encrypted.writeUInt16LE(0x0801, 6);
  const central = encrypted.readUInt32LE(encrypted.length - 6);
  encrypted.writeUInt16LE(0x0801, central + 8);
  await assert.rejects(readXlsx(encrypted), /密码保护/);
});

test('XLSX 拒绝外部部件、XML 自定义实体、损坏 CRC 和越界解压', async () => {
  const relationship = '<Relationships><Relationship Id="main" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="https://example.invalid/fake" TargetMode="External"/></Relationships>';
  await assert.rejects(readXlsx(makeSyntheticXlsx(baseSheets, { parts: [['_rels/.rels', relationship]] })), /外部组件/);
  await assert.rejects(readXlsx(makeSyntheticXlsx(baseSheets, {
    parts: [['xl/worksheets/sheet1.xml', '<!DOCTYPE worksheet [<!ENTITY name "合成">]><worksheet/>']],
  })), /DTD 和自定义实体/);
  await assert.rejects(readXlsx(makeSyntheticXlsx(baseSheets, {
    parts: [['xl/worksheets/sheet1.xml', '<worksheet><sheetData><row><c><v>1</v><v>2</v></c></row></sheetData></worksheet>']],
  })), /XML 结构无效/);
  const corrupt = makeSyntheticXlsx(baseSheets, { storage: 'store' });
  corrupt[30 + corrupt.readUInt16LE(26)] ^= 1;
  await assert.rejects(readXlsx(corrupt), /结构无效/);

  const tooLarge = makeSyntheticXlsx(baseSheets);
  const directory = tooLarge.readUInt32LE(tooLarge.length - 6);
  tooLarge.writeUInt32LE(9 * 1024 * 1024, directory + 24);
  await assert.rejects(readXlsx(tooLarge), /解压后超过大小限制/);

  const dishonest = makeSyntheticXlsx(baseSheets);
  const offset = dishonest.readUInt32LE(dishonest.length - 6);
  dishonest.writeUInt32LE(4, 22);
  dishonest.writeUInt32LE(4, offset + 24);
  await assert.rejects(readXlsx(dishonest), /结构无效/);
  await assert.rejects(readXlsx(new Uint8Array(4 * 1024 * 1024 + 1)), /超过 4 MiB/);
});
