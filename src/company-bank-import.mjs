import { LedgerError } from './core.mjs';
import { decodeStatement, MAX_IMPORT_BYTES, parseCsv, parseStatementAmount } from './imports.mjs';
import { readXlsx } from './xlsx.mjs';

const MAX_ROWS = 5000;
const labels = {
  date: '入账日期', externalId: '银行流水号', amount: '金额', direction: '收付方向',
  income: '收入金额', expense: '支出金额', description: '摘要', currency: '币种',
};
const normalize = value => value.normalize('NFKC').trim().toLowerCase();
const headerKey = value => normalize(value).replace(/[\s\uFEFF]/gu, '');
const aliases = Object.fromEntries(Object.entries({
  date: ['date', '记账日', '记账日期', '记账时间', '入账日期', '入账时间', '交易日', '交易日期', '交易时间', '发生日期', '日期'],
  externalId: ['externalId', '银行流水号', '流水号', '交易流水号', '交易编号', '银行交易号', '交易序号', '银行参考号', '交易参考号', 'reference'],
  amount: ['amount', '金额', '金额(元)', '交易金额', '交易金额(元)', '发生金额', '发生额', '发生额(元)', '人民币金额'],
  // Bare 借方/贷方 are deliberately left for the operator to map using the bank export's convention.
  income: ['income', '收入', '收入金额', '收入金额(元)', '入账金额', '收款金额', '流入金额', '收入发生额'],
  expense: ['expense', '支出', '支出金额', '支出金额(元)', '出账金额', '付款金额', '流出金额', '支出发生额'],
  direction: ['direction', '收/支', '收支', '收支方向', '收付方向', '收支类型', '收付标志', '资金方向', '交易方向',
    '借贷', '借贷方向', '借贷标志', '借贷标识', '借贷代码', '借贷类型'],
  description: ['description', 'memo', '摘要', '交易摘要', '附言', '用途', '交易用途', '备注'],
  currency: ['currency', '币种', '货币', '交易币种', '货币代码'],
}).map(([key, values]) => [key, new Set(values.map(headerKey))]));

const incoming = new Set(['收', '收入', '收款', '入账', '转入', '流入', 'in', 'income', 'receipt']);
const outgoing = new Set(['付', '支', '支出', '付款', '出账', '转出', '流出', 'out', 'expense', 'payment']);
const debits = new Set(['借', '借方', '借记', 'd', 'debit', 'dr']);
const credits = new Set(['贷', '贷方', '贷记', 'c', 'credit', 'cr']);
const yuan = new Set(['cny', 'rmb', '人民币', '人民币元', '人民币(cny)', '人民币(rmb)', '¥', '156']);

function requireInput(condition, message) {
  if (!condition) throw new LedgerError('company_bank_import', message);
}

export async function readCompanyBankFile({ bytes, filename = '', text } = {}) {
  const hasText = typeof text === 'string' && Boolean(text.trim());
  requireInput(!(hasText && bytes !== undefined), '请选择上传文件或粘贴 CSV 文本之一。');
  if (hasText) {
    requireInput(text.length <= MAX_IMPORT_BYTES && new TextEncoder().encode(text).byteLength <= MAX_IMPORT_BYTES,
      '银行流水超过 4 MiB，请分批导出。');
    return readCsv(text);
  }
  const data = bytes instanceof Uint8Array ? bytes : bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : null;
  requireInput(data?.byteLength > 0 && data.byteLength <= MAX_IMPORT_BYTES, '请选择 4 MiB 以内的非空 CSV 或 XLSX 文件。');
  requireInput(!(data[0] === 0xd0 && data[1] === 0xcf), '请选择未加密的 XLSX 或 CSV 银行流水。');
  const zip = data[0] === 0x50 && data[1] === 0x4b;
  requireInput(!/\.(?:xls|xlsm|zip|ods|pdf)$/iu.test(filename), '请选择已解压的 CSV 或没有宏的 XLSX 银行流水。');
  if (zip || /\.xlsx$/iu.test(filename)) {
    requireInput(zip, '文件内容与 XLSX 格式不符，请重新导出。');
    return inspection('XLSX', await readXlsx(data));
  }
  return readCsv(decodeStatement(data));
}

function inspection(format, sheets) {
  requireInput(sheets.some(sheet => sheet.rows.length > 0), '银行流水文件中未找到可读取的内容。');
  return { format, sheets };
}

function readCsv(text) {
  return inspection('CSV', [{ name: '', rows: parseCsv(text.replace(/^\uFEFF/u, '')) }]);
}

function suggestedMapping(cells) {
  const keys = cells.map(headerKey);
  const matchesByRole = Object.fromEntries(Object.entries(aliases).map(([role, names]) =>
    [role, keys.flatMap((key, index) => names.has(key) ? [index] : [])]));
  const mapping = Object.fromEntries(Object.entries(matchesByRole).map(([role, matches]) =>
    [role, matches.length === 1 ? matches[0] : -1]));
  // Keep a recognized layout even when its column identity is ambiguous. Treating an unsigned
  // amount column as signed could otherwise turn every outgoing row into an incoming row.
  const split = matchesByRole.income.length > 0 && matchesByRole.expense.length > 0;
  return { mode: split ? 'split' : matchesByRole.direction.length > 0 ? 'direction' : 'signed', ...mapping };
}

export function inspectCompanyBankSheet(sheet, requestedHeaderLine) {
  const { rows } = sheet ?? {};
  requireInput(Array.isArray(rows) && rows.length > 0, '此工作表中没有可读取的内容。');
  const header = requestedHeaderLine === undefined ? rows.slice(0, 100).find(row => {
    const map = suggestedMapping(row.cells);
    return map.date >= 0 && map.externalId >= 0 && (map.amount >= 0 || map.mode === 'split');
  }) ?? rows[0] : rows.find(row => row.line === requestedHeaderLine);
  requireInput(header && header.cells.some(Boolean), '请选择含有列名的原始表头行。');
  const columns = rows.reduce((max, row) => Math.max(max, row.cells.length), 0);
  const headers = Array.from({ length: columns }, (_, index) => ({ index, label: header.cells[index] || `第 ${index + 1} 列（无列名）` }));
  const currencyRequired = header.cells.some(cell => aliases.currency.has(headerKey(cell)));
  return { headerLine: header.line, headers, currencyRequired, suggestedMapping: suggestedMapping(header.cells) };
}

function isoDate(text) {
  const input = normalize(text);
  const match = /^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})(?=$|[ t])(.+)?$/u.exec(input);
  const alternative = /^(\d{4})年(\d{1,2})月(\d{1,2})日(.*)$/u.exec(input) ?? /^(\d{4})(\d{2})(\d{2})(.*)$/u.exec(input);
  const dateParts = match ? [match[1], match[3], match[4], match[5]] : alternative?.slice(1);
  requireInput(dateParts, '无法识别入账日期，请使用原始日期列。');
  const [year, month, day, suffix = ''] = dateParts;
  const date = [year, month.padStart(2, '0'), day.padStart(2, '0')].join('-');
  const timestamp = new Date(`${date}T00:00:00.000Z`);
  requireInput(year !== '0000' && Number.isFinite(timestamp.getTime()) && timestamp.toISOString().slice(0, 10) === date, '入账日期不是真实日历日期。');
  if (suffix) {
    const time = /^[ t]+([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:\.\d{1,9})?)?(?:\s*\+08:00)?$/u.exec(suffix);
    requireInput(time, '流水时间格式无效。');
  }
  return date;
}

function externalId(text) {
  const value = text.replace(/^\s*'/u, '').replace(/^="([^"]*)"$/u, '$1').trim();
  requireInput(value && value.length <= 250, '银行流水号须为原始非空文本，最多 250 个字符。');
  requireInput(!/^[+-]?\d+(?:\.\d*)?e[+-]?\d+$/iu.test(normalize(value)) && !value.startsWith('='),
    '银行流水号疑似科学计数法或公式，请使用原始文本编号。');
  return value;
}

function checkedColumns(mapping, count, currencyRequired) {
  const slots = { signed: ['amount'], split: ['income', 'expense'], direction: ['amount', 'direction'] };
  const mode = mapping?.mode;
  requireInput(typeof mode === 'string' && Object.hasOwn(slots, mode), '请选择流水金额的列结构。');
  const required = ['date', 'externalId', ...slots[mode]];
  if (currencyRequired) required.push('currency');
  const result = {};
  const optional = currencyRequired ? ['description'] : ['description', 'currency'];
  for (const key of [...required, ...optional]) {
    const column = mapping[key];
    if (!required.includes(key) && (column === undefined || column === null || column === -1)) continue;
    requireInput(Number.isInteger(column) && column >= 0 && column < count, `请指定有效的${labels[key]}列。`);
    result[key] = column;
  }
  requireInput(new Set(Object.values(result)).size === Object.values(result).length, '不同字段须选择不同的源列。');
  return result;
}

function directionIsExpense(value, debitDirection) {
  const direction = normalize(value);
  if (incoming.has(direction)) return false;
  if (outgoing.has(direction)) return true;
  if (debits.has(direction) || credits.has(direction)) {
    requireInput(debitDirection === 'income' || debitDirection === 'expense',
      '无法判断银行的借贷方向，请先按原始对账单确认借方是收入还是支出。');
    return debits.has(direction) ? debitDirection === 'expense' : debitDirection === 'income';
  }
  throw new LedgerError('company_bank_import', '无法判断收付方向。请核对收款、付款文字或手动映射收入与支出列。');
}

function amountFromColumns(source, columns, { mode, debitDirection }) {
  const cell = key => source.cells[columns[key]]?.trim() ?? '';
  const optionalZero = /^(?:|--?|[—–]+|无|\/)$/u;
  const readAmount = (key, optional) => optional && optionalZero.test(cell(key)) ? { amountMinor: '0', negative: false }
    : parseStatementAmount(cell(key), Boolean(source.moneyDisplayCells?.includes(columns[key])));
  if (mode === 'split') {
    const credit = readAmount('income', true);
    const debit = readAmount('expense', true);
    requireInput(!credit.negative && !debit.negative, '收入和支出分列时须填非负金额。');
    requireInput((credit.amountMinor === '0') !== (debit.amountMinor === '0'), '收入和支出分列时，每行须有且仅有一侧为正金额。');
    return { amountMinor: credit.amountMinor !== '0' ? credit.amountMinor : `-${debit.amountMinor}`,
      normalizedExcelCents: Boolean(credit.restoredExcelCents || debit.restoredExcelCents) };
  }
  const amount = readAmount('amount', false);
  requireInput(amount.amountMinor !== '0', '银行流水金额必须大于或小于零。');
  let negative = amount.negative;
  if (mode === 'direction') {
    const expense = directionIsExpense(cell('direction'), debitDirection);
    requireInput(!negative || expense, '银行流水的负金额与收款方向冲突。');
    negative = expense;
  }
  return { amountMinor: negative ? `-${amount.amountMinor}` : amount.amountMinor,
    normalizedExcelCents: Boolean(amount.restoredExcelCents) };
}

function mappedRow(source, columns, mapping, accountId, period) {
  const invalid = Object.entries(columns).find(([, column]) => source.unsafeCells?.includes(column));
  requireInput(!invalid, `${labels[invalid?.[0]] ?? '所选'}列含公式、错误或不可读取的单元格。`);
  requireInput(!source.unsafeNumericIds?.includes(columns.externalId), '银行流水号可能已被表格软件截断，请以原始文本格式导出。');
  const cell = key => source.cells[columns[key]]?.trim() ?? '';
  if (columns.currency !== undefined) requireInput(yuan.has(normalize(cell('currency'))), '所选币种列须为有效的人民币币种。');
  const date = isoDate(cell('date'));
  requireInput(date.startsWith(`${period}-`), `入账日期不属于 ${period}，请分月导入或调整所选数据行。`);
  const description = cell('description');
  requireInput(description.length <= 300, '银行摘要最多 300 个字符。');
  const { amountMinor, normalizedExcelCents } = amountFromColumns(source, columns, mapping);
  requireInput(amountMinor.replace(/^-/, '').length <= 38, '银行流水金额最多 38 位整数分。');
  return { line: source.line, cells: source.cells, normalizedExcelCents,
    row: { accountId, date, externalId: externalId(cell('externalId')), amountMinor, description } };
}

export function mapCompanyBankRows(sheet, { headerLine, mapping, accountId, period, firstLine, lastLine } = {}) {
  requireInput(typeof accountId === 'string' && accountId.trim() === accountId && accountId !== '', '请选择银行科目。');
  requireInput(typeof period === 'string' && /^(?!0000)\d{4}-(?:0[1-9]|1[0-2])$/u.test(period), '请选择有效的会计期间。');
  const source = inspectCompanyBankSheet(sheet, headerLine);
  const from = firstLine ?? source.headerLine + 1;
  const through = lastLine ?? sheet.rows.at(-1).line;
  requireInput(Number.isSafeInteger(from) && Number.isSafeInteger(through) && from > source.headerLine && through >= from,
    '数据行范围须位于表头之后。');
  const columns = checkedColumns(mapping, source.headers.length, source.currencyRequired);
  requireInput(mapping.mode !== 'direction' || ['', undefined, 'income', 'expense'].includes(mapping.debitDirection),
    '请为借贷符号指定有效的记账口径。');
  const selected = sheet.rows.filter(row => row.line >= from && row.line <= through);
  requireInput(selected.length >= 1 && selected.length <= MAX_ROWS, '每批须选取 1 至 5000 条银行流水。');
  const preview = [];
  const errors = [];
  for (const row of selected) {
    try {
      preview.push(mappedRow(row, columns, mapping, accountId, period));
    } catch (error) {
      errors.push({ line: row.line, message: error.message });
    }
  }
  return { rows: errors.length ? [] : preview.map(item => item.row), rowLines: errors.length ? [] : preview.map(item => item.line),
    preview, errors, sourceCount: selected.length };
}
