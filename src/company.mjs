import { LedgerError } from './core.mjs';

const schemaVersion = 1;
export const COMPANY_BANK_MATCH_MAX_DAYS = 7;
export const COMPANY_BANK_MATCH_MAX_LEGS = 10;
const MAX_JOURNAL_LINES = 200;
const MAX_JOURNAL_MINOR = 10n ** 38n - 1n;
const accountKinds = ['asset', 'liability', 'equity', 'revenue', 'expense'];
const balanceKinds = ['asset', 'liability', 'equity'];
const chart = [
  ['1001', '库存现金', 'asset'],
  ['1002', '银行存款', 'asset', true],
  ['1122', '应收账款', 'asset'],
  ['1123', '预付账款', 'asset'],
  ['1221', '其他应收款', 'asset'],
  ['1601', '固定资产', 'asset'],
  ['2202', '应付账款', 'liability'],
  ['2203', '预收账款', 'liability'],
  ['2211', '应付职工薪酬', 'liability'],
  ['2221', '应交税费', 'liability'],
  ['2241', '其他应付款', 'liability'],
  ['4001', '实收资本', 'equity'],
  ['4104', '利润分配', 'equity'],
  ['5001', '主营业务收入', 'revenue'],
  ['5401', '主营业务成本', 'expense'],
  ['5403', '税金及附加', 'expense'],
  ['5602', '管理费用', 'expense'],
  ['5603', '财务费用', 'expense'],
];

function check(condition, code, message) {
  if (!condition) throw new LedgerError(code, message);
}

function fields(input, keys, label) {
  check(input && typeof input === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(input)),
    'company_input', `${label}须为对象`);
  check(Object.keys(input).every(key => keys.includes(key)), 'company_input', `${label}含不支持的字段`);
  return input;
}

function identifier(value, label) {
  check(typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u.test(value),
    'company_id', `${label}格式无效`);
  return value;
}

function string(value, label, limit, optional = false) {
  const text = typeof value === 'string' ? value.trim() : value === undefined && optional ? '' : null;
  check(text !== null && (optional || text.length > 0) && text.length <= limit, 'company_input', `${label}长度无效`);
  return text;
}

function periodValue(value) {
  check(typeof value === 'string' && /^(?!0000)\d{4}-(?:0[1-9]|1[0-2])$/u.test(value),
    'company_period', '会计期间须为有效月份 YYYY-MM');
  return value;
}

function dateValue(value) {
  const parsed = typeof value === 'string' && /^(?!0000)\d{4}-\d{2}-\d{2}$/u.test(value) ? new Date(`${value}T00:00:00Z`) : null;
  check(parsed && Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value,
    'company_date', '业务日期须为有效日期 YYYY-MM-DD');
  return value;
}

export function companyBankMatchDayDistance(firstDate, lastDate) {
  const first = Date.parse(`${dateValue(firstDate)}T00:00:00Z`);
  const last = Date.parse(`${dateValue(lastDate)}T00:00:00Z`);
  return Math.abs(last - first) / 86_400_000;
}

function nextPeriod(period) {
  const [year, month] = period.split('-').map(Number);
  return month === 12 ? `${String(year + 1).padStart(4, '0')}-01` : `${period.slice(0, 5)}${String(month + 1).padStart(2, '0')}`;
}

function minor(value, label, positive = false) {
  check(typeof value === 'string' && /^(?:0|-?[1-9]\d{0,37})$/u.test(value),
    'company_amount', `${label}须为最多 38 位的整数分文本`);
  const amount = BigInt(value);
  check(!positive || amount > 0n, 'company_amount', `${label}须为正数`);
  return amount;
}

function profileValue(input) {
  fields(input, ['creditCode', 'region', 'startDate', 'vatStatus', 'vatPeriod', 'accountingStandard', 'confirmed', 'demo'], '公司资料');
  const confirmed = input.confirmed ?? false;
  const demo = input.demo ?? false;
  check(typeof confirmed === 'boolean' && typeof demo === 'boolean', 'company_profile', '公司资料确认状态无效');
  const creditCode = string(input.creditCode, '统一社会信用代码', 18, true).toUpperCase();
  const region = string(input.region, '主管地区', 100, true);
  const startDate = dateValue(input.startDate);
  const vatStatus = input.vatStatus || 'unconfirmed';
  const vatPeriod = input.vatPeriod || 'unconfirmed';
  const accountingStandard = input.accountingStandard || 'unconfirmed';
  check(creditCode === '' || /^[A-Z0-9]{18}$/u.test(creditCode), 'company_profile', '统一社会信用代码需填写 18 位字母或数字');
  check(['small-scale', 'unconfirmed'].includes(vatStatus), 'company_profile', '此版本支持小规模和待确认增值税身份');
  check(['monthly', 'quarterly', 'unconfirmed'].includes(vatPeriod), 'company_profile', '增值税申报周期无效');
  check(['small-enterprise', 'unconfirmed'].includes(accountingStandard), 'company_profile', '会计制度无效');
  check(!confirmed || (demo || creditCode) && region && vatStatus !== 'unconfirmed' && vatPeriod !== 'unconfirmed',
    'company_profile', '确认公司资料前请补齐主体、地区、增值税身份和申报周期');
  return { creditCode, region, startDate, vatStatus, vatPeriod, accountingStandard, confirmed, demo };
}

export function createCompanyWorkspace(input) {
  const { id, name, profile } = fields(input, ['id', 'name', 'profile'], '公司账本参数');
  const initialProfile = profileValue(profile);
  const activeFrom = initialProfile.startDate.slice(0, 7);
  return {
    kind: 'company', schemaVersion, id: identifier(id, '公司账本 ID'), name: string(name, '公司账本名称', 100),
    currency: 'CNY', revision: 0, profile: initialProfile, initialProfile,
    accounts: chart.map(([id, name, kind, bank = false]) => ({ id, name, kind, bank, activeFrom })),
    openingConfirmed: false, openingBalances: [], vouchers: [], bankRows: [], bankStatements: [], matches: [],
    closedPeriods: [], operations: [],
  };
}

function company(state) {
  check(state?.kind === 'company' && state.schemaVersion === schemaVersion && state.currency === 'CNY',
    'company_schema', '公司账本类型或版本无效');
}

function accountFor(state, id, period) {
  const account = state.accounts.find(item => item.id === id && item.activeFrom <= period);
  check(account, 'company_account', '会计科目不存在或在该期间尚未启用');
  return account;
}

function openPeriod(state, period) {
  periodValue(period);
  check(period >= state.profile.startDate.slice(0, 7), 'company_period', '会计期间早于账本启用月份');
  check(!state.closedPeriods.includes(period), 'company_closed', '该会计期间已结账');
  return period;
}

function openDate(state, date) {
  dateValue(date);
  check(date >= state.profile.startDate, 'company_period', '业务日期早于账本启用日');
  return openPeriod(state, date.slice(0, 7));
}

const signedLine = line => BigInt(line.amountMinor) * (line.side === 'debit' ? 1n : -1n);

function journalLines(state, input, period, opening = false) {
  check(Array.isArray(input) && input.length <= MAX_JOURNAL_LINES && (opening || input.length >= 2),
    'company_lines', opening ? '期初科目最多 200 项' : '凭证须有 2 至 200 行分录');
  const lines = input.map(line => {
    fields(line, ['accountId', 'side', 'amountMinor'], '分录');
    const { accountId, side, amountMinor } = line;
    const account = accountFor(state, accountId, period);
    check(!opening || balanceKinds.includes(account.kind), 'company_opening', '期初只允许资产、负债和所有者权益科目');
    check(['debit', 'credit'].includes(side), 'company_lines', '分录须明确借方或贷方');
    return { accountId, side, amountMinor: minor(amountMinor, '分录金额', true).toString() };
  });
  check(lines.reduce((total, line) => total + signedLine(line), 0n) === 0n, 'company_unbalanced', '借贷金额必须相等');
  return lines;
}

function voucherFields(state, input) {
  const period = openDate(state, input.date);
  const lines = journalLines(state, input.lines, period);
  const sourceRefs = input.sourceRefs ?? [];
  check(Array.isArray(sourceRefs) && sourceRefs.length <= 30, 'company_source', '凭证来源须为最多 30 条的列表');
  return {
    date: input.date, summary: string(input.summary, '凭证摘要', 300), lines,
    sourceRefs: [...new Set(sourceRefs.map(ref => string(ref, '来源引用', 250)))],
  };
}

function addVoucher(state, data, id) {
  fields(data, ['date', 'summary', 'lines', 'sourceRefs'], '凭证草稿');
  const voucher = { id, ...voucherFields(state, data), status: 'draft', number: null };
  return { vouchers: [...state.vouchers, voucher] };
}

function voucherReversalBlocker(state, original) {
  if (original?.status !== 'posted') {
    return { code: 'company_reversal_original', message: '请选择本公司已记账的原凭证' };
  }
  if (original.reversalOf) {
    return { code: 'company_reversal_original', message: '对冲凭证不能再次对冲' };
  }
  if (original.carryPeriod) {
    return { code: 'company_reversal_carry', message: '损益结转凭证应按年度核对调整' };
  }
  const bankAccountIds = new Set(state.accounts.filter(account => account.bank).map(account => account.id));
  if (original.lines.some(line => bankAccountIds.has(line.accountId))) {
    return { code: 'company_reversal_bank', message: '涉及银行科目的凭证需要先核对原流水及更正分录' };
  }
  if (state.vouchers.some(voucher => voucher.reversalOf === original.id && voucher.status !== 'void')) {
    return { code: 'company_reversal_duplicate', message: '原凭证已有待处理或已记账的对冲凭证' };
  }
  return null;
}

export function companyVoucherReversalBlocker(state, voucherId) {
  company(state);
  return voucherReversalBlocker(state, state.vouchers.find(voucher => voucher.id === voucherId));
}

function reverseVoucher(state, data, id) {
  const { voucherId, date, reason } = fields(data, ['voucherId', 'date', 'reason'], '对冲凭证');
  const original = state.vouchers.find(voucher => voucher.id === voucherId);
  const blocker = voucherReversalBlocker(state, original);
  if (blocker) throw new LedgerError(blocker.code, blocker.message);

  const reversal = voucherFields(state, {
    date, summary: `对冲凭证 ${original.number}`, sourceRefs: original.sourceRefs,
    lines: original.lines.map(line => ({ ...line, side: line.side === 'debit' ? 'credit' : 'debit' })),
  });
  check(reversal.date >= original.date, 'company_reversal_date', '对冲日期不能早于原凭证日期');
  check(reversal.date.slice(0, 4) === original.date.slice(0, 4), 'company_reversal_year', '跨年度更正需要另行核对并录入调整凭证');
  const voucher = {
    id, ...reversal, status: 'draft', number: null,
    reversalOf: original.id, reversalReason: string(reason, '对冲原因', 250),
  };
  return { vouchers: [...state.vouchers, voucher] };
}

function replaceVoucher(state, id, change) {
  return { vouchers: state.vouchers.map(item => item.id === id ? { ...item, ...change } : item) };
}

function updateVoucher(state, data, type) {
  const edit = type === 'voucher.update';
  fields(data, edit ? ['voucherId', 'date', 'summary', 'lines', 'sourceRefs'] : ['voucherId'], '凭证操作');
  const voucher = state.vouchers.find(item => item.id === data.voucherId);
  check(voucher, 'company_voucher', '凭证不存在');
  const period = openDate(state, voucher.date);
  const status = voucher.status;
  if (edit) {
    check(status === 'draft', 'company_voucher_state', '只有草稿可以修改');
    check(!voucher.reversalOf, 'company_reversal_locked', '对冲草稿的日期、分录与来源已锁定，请作废后重建');
    check(!voucher.carryPeriod, 'company_carry_locked', '损益结转草稿的日期与分录已锁定，请作废后重新计算');
    return replaceVoucher(state, voucher.id, voucherFields(state, data));
  }
  if (type === 'voucher.approve') {
    check(status === 'draft', 'company_voucher_state', '只有草稿可以审核');
    checkProfitCarryBasis(state, voucher);
    return replaceVoucher(state, voucher.id, { status: 'approved' });
  }
  if (type === 'voucher.reject') {
    check(status === 'approved', 'company_voucher_state', '只有已审核未记账的凭证可以退回');
    return replaceVoucher(state, voucher.id, { status: 'draft' });
  }
  if (type === 'voucher.void') {
    check(status === 'draft' || status === 'approved', 'company_voucher_state', '只有未记账的凭证可以作废');
    return replaceVoucher(state, voucher.id, { status: 'void' });
  }
  check(status === 'approved', 'company_voucher_state', '凭证审核后才能记账');
  check(state.openingConfirmed, 'company_opening', '请先确认期初余额再正式记账');
  checkProfitCarryBasis(state, voucher);
  const sequence = 1 + state.vouchers.filter(item => item.status === 'posted' && item.date.startsWith(period)).length;
  return replaceVoucher(state, voucher.id, { status: 'posted', number: `${period}-${String(sequence).padStart(4, '0')}` });
}

function profitCarryYearBalances(state, year) {
  const balances = new Map(state.accounts.filter(account => ['revenue', 'expense'].includes(account.kind))
    .map(account => [account.id, 0n]));
  let basisPostedCount = 0;
  for (const voucher of state.vouchers) {
    if (voucher.status !== 'posted' || voucher.date.slice(0, 4) !== year) continue;
    let contributes = false;
    for (const line of voucher.lines) {
      if (!balances.has(line.accountId)) continue;
      balances.set(line.accountId, balances.get(line.accountId) + signedLine(line));
      contributes = true;
    }
    if (contributes) basisPostedCount += 1;
  }
  return { balances, basisPostedCount };
}

function appendCarryLines(lines, accountId, value) {
  const side = value < 0n ? 'credit' : 'debit';
  let remaining = value < 0n ? -value : value;
  while (remaining > 0n) {
    check(lines.length < MAX_JOURNAL_LINES, 'company_carry_size', '待结转分录超过 200 行，需要另行核对并分笔记账');
    const amount = remaining > MAX_JOURNAL_MINOR ? MAX_JOURNAL_MINOR : remaining;
    lines.push({ accountId, side, amountMinor: amount.toString() });
    remaining -= amount;
  }
}

export function companyProfitCarryPreview(state, inputPeriod, equityAccountId) {
  company(state);
  const period = openPeriod(state, inputPeriod);
  const year = period.slice(0, 4);
  check(period.endsWith('-12'), 'company_carry_period', '年末损益结转仅可在 12 月操作');
  const november = `${year}-11`;
  check(state.profile.startDate.slice(0, 7) > november || state.closedPeriods.includes(november),
    'company_carry_order', '请先结账本年已启用的较早月份');
  check(state.openingConfirmed, 'company_opening', '请先确认期初余额');
  const equityAccount = accountFor(state, equityAccountId, period);
  check(equityAccount.kind === 'equity', 'company_carry_account', '请选择适用的权益科目承接损益');
  const { balances, basisPostedCount } = profitCarryYearBalances(state, year);
  const lines = [];
  let net = 0n;
  for (const [accountId, balance] of balances) {
    appendCarryLines(lines, accountId, -balance);
    net += balance;
  }
  appendCarryLines(lines, equityAccountId, net);
  return { period, date: `${period}-31`, equityAccountId, resultMinor: (-net).toString(), lines, basisPostedCount };
}

function addProfitCarry(state, data, id) {
  const { period, equityAccountId } = fields(data, ['period', 'equityAccountId'], '年末损益结转');
  const preview = companyProfitCarryPreview(state, period, equityAccountId);
  check(!state.vouchers.some(voucher => voucher.carryPeriod === period && ['draft', 'approved'].includes(voucher.status)),
    'company_carry_pending', '本期已有待处理的损益结转草稿');
  check(preview.lines.length > 0, 'company_carry_empty', '本年损益科目已经无待结转余额');
  const voucher = { id, ...voucherFields(state, { date: preview.date, summary: `${period.slice(0, 4)} 年末损益结转`, lines: preview.lines }),
    status: 'draft', number: null, carryPeriod: period, carryEquityAccountId: equityAccountId,
    carryBasisPostedCount: preview.basisPostedCount };
  return { vouchers: [...state.vouchers, voucher] };
}

function checkProfitCarryBasis(state, voucher) {
  if (!voucher.carryPeriod) return;
  const preview = companyProfitCarryPreview(state, voucher.carryPeriod, voucher.carryEquityAccountId);
  check(voucher.carryBasisPostedCount === preview.basisPostedCount && canonical(voucher.lines) === canonical(preview.lines),
    'company_carry_stale', '结转依据的已记账分录已变化，请作废该草稿并重新计算');
}

function bankImportSource(input) {
  const { filename, sheet, line } = fields(input, ['filename', 'sheet', 'line'], '银行流水来源');
  const name = string(filename, '来源文件名', 255);
  const tab = string(sheet ?? '', '来源工作表', 120, true);
  check(!/[\\/\u0000-\u001f\u007f]/u.test(name) && name !== '.' && name !== '..',
    'company_bank_source', '来源文件名须为有效的文件名');
  check(Number.isInteger(line) && line >= 1 && line <= 1_048_576,
    'company_bank_source', '来源行号须在 1 至 1048576 之间');
  return { filename: name, sheet: tab, line };
}

function bankRowValues({ date, amountMinor, description }) {
  check(minor(amountMinor, '银行流水金额') !== 0n, 'company_amount', '银行流水金额不可为零');
  return { date, amountMinor, description: string(description, '银行摘要', 300, true) };
}

function importBank(state, data) {
  fields(data, ['rows'], '银行流水批次');
  check(Array.isArray(data.rows) && data.rows.length > 0 && data.rows.length <= 5000,
    'company_bank_rows', '每批须包含 1 至 5000 条银行流水');
  const byId = new Map(state.bankRows.map(row => [row.id, row]));
  for (const input of data.rows) {
    fields(input, ['accountId', 'date', 'externalId', 'amountMinor', 'description', 'source'], '银行流水');
    const { accountId, date, amountMinor } = input;
    const externalId = string(input.externalId, '银行流水号', 250);
    const account = accountFor(state, accountId, dateValue(date).slice(0, 7));
    check(account.bank, 'company_bank_account', '流水须属于银行科目');
    const id = JSON.stringify([accountId, externalId]);
    const row = { id, accountId, externalId, ...bankRowValues(input) };
    if (input.source !== undefined) row.source = bankImportSource(input.source);
    const prior = byId.get(id);
    if (prior) {
      check(prior.amountMinor === amountMinor && prior.date === date, 'company_bank_conflict', '同一银行流水号的金额或日期不一致');
      continue;
    }
    openDate(state, date);
    byId.set(id, row);
  }
  return byId.size === state.bankRows.length ? null : { bankRows: [...byId.values()] };
}

function correctBankRow(state, data) {
  const { bankRowId, date, reason, evidenceRef } = fields(data,
    ['bankRowId', 'date', 'amountMinor', 'description', 'reason', 'evidenceRef'], '银行流水更正');
  const original = state.bankRows.find(row => row.id === bankRowId);
  check(original, 'company_bank_row_missing', '找不到需要更正的银行流水');
  const period = openDate(state, original.date);
  check(openDate(state, date) === period, 'company_bank_correction_period', '跨月流水需要另行核对原银行对账单');
  check(!bankMatchOccupancy(state).bank.has(bankRowId), 'company_bank_correction_matched', '更正前请先撤销该流水的匹配');
  string(reason, '银行流水更正原因', 250);
  string(evidenceRef, '银行流水更正依据', 250);
  const updated = { ...original, ...bankRowValues(data) };
  return { bankRows: state.bankRows.map(row => row.id === bankRowId ? updated : row) };
}

export function companyBankRowCorrectionHistory(state, bankRowId) {
  company(state);
  const row = state.bankRows.find(item => item.id === bankRowId);
  if (!row) return [];
  const history = [];
  const readValues = input => ({ ...bankRowValues(input), ...(row.source ? { source: { ...row.source } } : {}) });
  let before;
  for (const operation of state.operations) {
    const { id, type, data } = operation;
    if (!before && type === 'bank.import') {
      const firstImport = data.rows.find(input => input.accountId === row.accountId && input.externalId.trim() === row.externalId);
      if (firstImport) before = readValues(firstImport);
    }
    if (!before || type !== 'bank.correct' || data.bankRowId !== bankRowId) continue;
    const after = readValues(data);
    history.push({ id, reason: data.reason.trim(), evidenceRef: data.evidenceRef.trim(), before, after });
    before = after;
  }
  return history;
}

function recordStatement(state, data) {
  fields(data, ['accountId', 'period', 'openingMinor', 'closingMinor', 'reference'], '银行对账单');
  const period = openPeriod(state, data.period);
  const account = accountFor(state, data.accountId, period);
  check(account.bank, 'company_bank_account', '对账单须属于银行科目');
  const statement = {
    accountId: account.id, period, openingMinor: minor(data.openingMinor, '对账单期初余额').toString(),
    closingMinor: minor(data.closingMinor, '对账单期末余额').toString(),
    reference: string(data.reference, '对账单来源引用', 250),
  };
  return { bankStatements: [...state.bankStatements.filter(item => item.accountId !== account.id || item.period !== period), statement] };
}

function matchBank(state, data) {
  fields(data, ['bankRowId', 'voucherId', 'lineIndex'], '银行匹配');
  const { bankRowId, voucherId, lineIndex } = data;
  const row = state.bankRows.find(item => item.id === bankRowId);
  const voucher = state.vouchers.find(item => item.id === voucherId && item.status === 'posted');
  check(row && voucher && Number.isInteger(lineIndex), 'company_bank_match', '请选择该公司账本的银行流水和已入账分录');
  openDate(state, row.date);
  const line = voucher.lines[lineIndex];
  check(line && line.accountId === row.accountId && voucher.date === row.date && signedLine(line) === BigInt(row.amountMinor),
    'company_bank_match', '银行流水与凭证的账户、日期或金额方向不一致');
  const { bank, journal } = bankMatchOccupancy(state);
  check(!bank.has(bankRowId) && !journal.has(voucherLineKey(data)),
    'company_already_matched', '银行流水或凭证分录已匹配');
  return { matches: [...state.matches, { bankRowId, voucherId, lineIndex }] };
}

function voucherLineKey({ voucherId, lineIndex }) {
  return JSON.stringify([voucherId, lineIndex]);
}

export function companyBankGroupVoucherLines({ voucherLines, feeLine }) {
  return feeLine ? [...voucherLines, feeLine] : voucherLines;
}

function bankMatchOccupancy(state) {
  const bank = new Set(state.matches.map(match => match.bankRowId));
  const journal = new Set(state.matches.map(voucherLineKey));
  for (const group of state.bankMatchGroups ?? []) {
    for (const id of group.bankRowIds) bank.add(id);
    for (const line of companyBankGroupVoucherLines(group)) journal.add(voucherLineKey(line));
  }
  return { bank, journal };
}

function bankMatchIndex(state) {
  return {
    rowsById: new Map(state.bankRows.map(row => [row.id, row])),
    vouchersById: new Map(state.vouchers.filter(voucher => voucher.status === 'posted').map(voucher => [voucher.id, voucher])),
  };
}

function groupParticipants({ rowsById, vouchersById }, group) {
  const rows = group.bankRowIds.map(id => rowsById.get(id));
  const entries = companyBankGroupVoucherLines(group).map(({ voucherId, lineIndex }) => {
    const voucher = vouchersById.get(voucherId);
    const line = voucher?.lines[lineIndex];
    return line ? { date: voucher.date, accountId: line.accountId, amount: signedLine(line) } : null;
  });
  check(rows.every(Boolean) && entries.every(Boolean), 'company_bank_match', '请选择本公司实际流水与已记账的凭证分录');
  return { rows, entries };
}

function checkFeeVoucher(state, index, { feeLine, feeEvidenceRef, voucherLines }) {
  const voucher = index.vouchersById.get(feeLine.voucherId);
  const bank = voucher.lines[feeLine.lineIndex];
  const expense = voucher.lines[1 - feeLine.lineIndex];
  const expenseAccount = state.accounts.find(account => account.id === expense?.accountId);
  check(!voucherLines.some(line => line.voucherId === feeLine.voucherId) && voucher.lines.length === 2
    && bank.side === 'credit' && expense?.side === 'debit' && expenseAccount?.kind === 'expense'
    && bank.amountMinor === expense.amountMinor, 'company_bank_fee_voucher', '请选择单独已记账的手续费凭证，须借记费用、贷记银行存款');
  check(voucher.sourceRefs.includes(feeEvidenceRef), 'company_bank_fee_evidence', '手续费凭证须包含所填的手续费依据编号');
}

function matchBankGroup(state, data, id, withFee = false) {
  const keys = ['bankRowIds', 'voucherLines', 'evidenceRef'];
  if (withFee) keys.push('feeLine', 'feeEvidenceRef');
  const { bankRowIds, voucherLines, evidenceRef, feeLine, feeEvidenceRef } = fields(data, keys, '成组匹配');
  const maxLines = COMPANY_BANK_MATCH_MAX_LEGS - Number(withFee);
  check(Array.isArray(bankRowIds) && bankRowIds.length >= 1 && bankRowIds.length <= COMPANY_BANK_MATCH_MAX_LEGS
    && Array.isArray(voucherLines) && voucherLines.length >= 1 && voucherLines.length <= maxLines,
  'company_bank_group_size', `须选择 1 至 ${COMPANY_BANK_MATCH_MAX_LEGS} 条银行流水和 1 至 ${maxLines} 条业务分录`);
  check(bankRowIds.every(rowId => typeof rowId === 'string' && rowId.length > 0), 'company_bank_match', '所选银行流水无效');
  const selectedLines = withFee ? [...voucherLines, feeLine] : voucherLines;
  for (const line of selectedLines) {
    fields(line, ['voucherId', 'lineIndex'], '凭证分录');
    check(typeof line.voucherId === 'string' && Number.isInteger(line.lineIndex) && line.lineIndex >= 0,
      'company_bank_match', '所选凭证分录无效');
  }
  const journalKeys = selectedLines.map(voucherLineKey);
  check(new Set(bankRowIds).size === bankRowIds.length && new Set(journalKeys).size === journalKeys.length,
    'company_bank_group_duplicate', '同一组内不能重复选择流水或分录');
  const group = { id, bankRowIds, voucherLines, evidenceRef: string(evidenceRef, '成组匹配依据编号', 250) };
  if (withFee) {
    group.feeLine = feeLine;
    group.feeEvidenceRef = string(feeEvidenceRef, '手续费依据编号', 250);
  }
  const index = bankMatchIndex(state);
  const { rows, entries } = groupParticipants(index, group);
  const bankAmounts = rows.map(row => BigInt(row.amountMinor));
  const outflow = bankAmounts[0] < 0n;
  const accountId = rows[0].accountId;
  const participants = [...rows, ...entries];
  const businessEntries = withFee ? entries.slice(0, -1) : entries;
  check(participants.every(item => item.accountId === accountId) && bankAmounts.every(amount => (amount < 0n) === outflow)
    && businessEntries.every(entry => (entry.amount < 0n) === outflow), 'company_bank_group_direction', '银行流水和业务分录须属于同一银行科目及收支方向');
  if (withFee) checkFeeVoucher(state, index, group);
  const bankTotal = bankAmounts.reduce((sum, amount) => sum + amount, 0n);
  const journalTotal = entries.reduce((sum, entry) => sum + entry.amount, 0n);
  check(bankTotal === journalTotal, 'company_bank_group_total', withFee
    ? '银行流水合计必须等于业务分录合计扣除手续费后的金额' : '流水合计与凭证分录合计必须相等');
  const dates = participants.map(item => item.date).sort();
  for (const date of dates) openDate(state, date);
  check(companyBankMatchDayDistance(dates[0], dates.at(-1)) <= COMPANY_BANK_MATCH_MAX_DAYS,
    'company_bank_group_dates', `成组匹配最早和最晚日期的间隔不能超过 ${COMPANY_BANK_MATCH_MAX_DAYS} 天`);
  const { bank, journal } = bankMatchOccupancy(state);
  check(!bankRowIds.some(rowId => bank.has(rowId)) && !journalKeys.some(key => journal.has(key)),
    'company_already_matched', '银行流水或凭证分录已匹配');
  return { bankMatchGroups: [...(state.bankMatchGroups ?? []), group] };
}

function unmatchBankGroup(state, data) {
  const { groupId } = fields(data, ['groupId'], '取消成组匹配');
  const groups = state.bankMatchGroups ?? [];
  const group = groups.find(item => item.id === groupId);
  check(group, 'company_bank_match', '找不到需要取消的成组匹配');
  const { rows, entries } = groupParticipants(bankMatchIndex(state), group);
  for (const { date } of [...rows, ...entries]) openDate(state, date);
  return { bankMatchGroups: groups.filter(item => item.id !== groupId) };
}

export function companyTrialBalance(state, inputPeriod) {
  company(state);
  const period = periodValue(inputPeriod);
  check(period >= state.profile.startDate.slice(0, 7), 'company_period', '期间早于账本启用月份');
  const values = new Map(state.accounts.filter(item => item.activeFrom <= period)
    .map(account => [account.id, { account, opening: 0n, debit: 0n, credit: 0n }]));
  for (const line of state.openingBalances) values.get(line.accountId).opening += signedLine(line);
  for (const voucher of state.vouchers) {
    const month = voucher.date.slice(0, 7);
    if (voucher.status !== 'posted' || month > period) continue;
    for (const line of voucher.lines) {
      const entry = values.get(line.accountId);
      if (month < period) entry.opening += signedLine(line);
      else entry[line.side] += BigInt(line.amountMinor);
    }
  }
  let totalOpening = 0n;
  let totalDebit = 0n;
  let totalCredit = 0n;
  const rows = [];
  for (const { account, opening, debit, credit } of values.values()) {
    rows.push({
      accountId: account.id, name: account.name, kind: account.kind,
      openingMinor: opening.toString(), debitMinor: debit.toString(), creditMinor: credit.toString(),
      closingMinor: (opening + debit - credit).toString(),
    });
    totalOpening += opening;
    totalDebit += debit;
    totalCredit += credit;
  }
  return {
    period, rows, balanced: totalOpening === 0n && totalDebit === totalCredit, totalOpeningMinor: totalOpening.toString(),
    totalDebitMinor: totalDebit.toString(), totalCreditMinor: totalCredit.toString(),
    totalClosingMinor: (totalOpening + totalDebit - totalCredit).toString(),
  };
}

function bankTimingByAccount(state, period) {
  const byAccount = new Map();
  if (!state.bankMatchGroups?.length) return byAccount;
  const index = bankMatchIndex(state);
  for (const group of state.bankMatchGroups) {
    const { rows, entries } = groupParticipants(index, group);
    const movements = [...entries, ...rows.map(row => ({ date: row.date, amount: -BigInt(row.amountMinor) }))];
    let opening = 0n;
    let withinPeriod = 0n;
    for (const { date, amount } of movements) {
      const month = date.slice(0, 7);
      if (month < period) opening += amount;
      if (month === period) withinPeriod += amount;
    }
    const closing = opening + withinPeriod;
    if (opening === 0n && closing === 0n) continue;
    const accountId = rows[0].accountId;
    const total = byAccount.get(accountId) ?? { opening: 0n, closing: 0n, groups: [] };
    total.opening += opening;
    total.closing += closing;
    total.groups.push({ id: group.id, evidenceRef: group.evidenceRef, openingMinor: opening.toString(), closingMinor: closing.toString() });
    byAccount.set(accountId, total);
  }
  return byAccount;
}

export function companyReconciliation(state, period) {
  return reconciliationForTrial(state, companyTrialBalance(state, period));
}

function reconciliationForTrial(state, trial) {
  const { period } = trial;
  const balances = new Map(trial.rows.map(item => [item.accountId, item]));
  const { bank: bankMatches, journal: journalMatches } = bankMatchOccupancy(state);
  const timings = bankTimingByAccount(state, period);
  const active = state.accounts.filter(item => item.bank && item.activeFrom <= period);
  const byAccount = new Map(active.map(account => [account.id, {
    statement: null, previousStatement: null, movement: 0n, unmatchedBankRowIds: [], unmatchedVoucherLines: [],
  }]));
  for (const statement of state.bankStatements) {
    const item = byAccount.get(statement.accountId);
    if (!item) continue;
    if (statement.period === period) item.statement = { ...statement };
    else if (nextPeriod(statement.period) === period) item.previousStatement = statement;
  }
  for (const row of state.bankRows) {
    if (!row.date.startsWith(period)) continue;
    const item = byAccount.get(row.accountId);
    item.movement += BigInt(row.amountMinor);
    if (!bankMatches.has(row.id)) item.unmatchedBankRowIds.push(row.id);
  }
  for (const voucher of state.vouchers) {
    if (voucher.status !== 'posted' || !voucher.date.startsWith(period)) continue;
    voucher.lines.forEach((line, lineIndex) => {
      const item = byAccount.get(line.accountId);
      if (!item) return;
      const ref = { voucherId: voucher.id, lineIndex };
      if (!journalMatches.has(voucherLineKey(ref))) item.unmatchedVoucherLines.push(ref);
    });
  }
  const accounts = active.map(account => {
    const accountId = account.id;
    const { openingMinor: bookOpeningMinor, closingMinor: bookClosingMinor } = balances.get(accountId);
    const { statement, previousStatement, movement, unmatchedBankRowIds, unmatchedVoucherLines } = byAccount.get(accountId);
    const statementMovementMinor = movement.toString();
    const timing = timings.get(accountId) ?? { opening: 0n, closing: 0n, groups: [] };
    const adjustedOpeningDifferenceMinor = statement ? (BigInt(bookOpeningMinor) - BigInt(statement.openingMinor) - timing.opening).toString() : null;
    const adjustedClosingDifferenceMinor = statement ? (BigInt(bookClosingMinor) - BigInt(statement.closingMinor) - timing.closing).toString() : null;
    const statementContinuous = statement && previousStatement ? statement.openingMinor === previousStatement.closingMinor : null;
    const statementMovementBalanced = statement !== null
      && BigInt(statement.openingMinor) + movement === BigInt(statement.closingMinor);
    const balanced = adjustedOpeningDifferenceMinor === '0' && adjustedClosingDifferenceMinor === '0'
      && statementContinuous !== false && statementMovementBalanced;
    return { accountId, bookOpeningMinor, bookClosingMinor, statement, statementMovementMinor, unmatchedBankRowIds, unmatchedVoucherLines,
      timingOpeningMinor: timing.opening.toString(), timingClosingMinor: timing.closing.toString(), timingGroups: timing.groups,
      adjustedOpeningDifferenceMinor, adjustedClosingDifferenceMinor, statementContinuous, statementMovementBalanced, balanced };
  });
  const unmatchedBankCount = accounts.reduce((count, row) => count + row.unmatchedBankRowIds.length, 0);
  const unmatchedVoucherCount = accounts.reduce((count, row) => count + row.unmatchedVoucherLines.length, 0);
  return {
    period, accounts, unmatchedBankCount, unmatchedVoucherCount,
    ready: unmatchedBankCount === 0 && unmatchedVoucherCount === 0 && accounts.every(item => item.balanced),
  };
}

export function companyPeriodChecks(state, period) {
  const trial = companyTrialBalance(state, period);
  const previous = state.closedPeriods.at(-1);
  const next = previous ? nextPeriod(previous) : state.profile.startDate.slice(0, 7);
  const closed = state.closedPeriods.includes(period);
  const hasCarry = state.vouchers.some(item => item.carryPeriod === period && item.status === 'posted');
  const carryComplete = !hasCarry || [...profitCarryYearBalances(state, period.slice(0, 4)).balances.values()].every(value => value === 0n);
  const reconciliation = reconciliationForTrial(state, trial);
  const hasStatements = reconciliation.accounts.every(item => item.statement);
  const checks = [
    [closed || period === next, 'company_close_order', '按会计期间顺序月结', '请先完成上一个会计期间的月结'],
    [state.openingConfirmed, 'company_opening', '确认期初余额', '请先确认期初余额'],
    [!state.vouchers.some(item => item.date.startsWith(period) && ['draft', 'approved'].includes(item.status)),
      'company_pending_voucher', '记账完成', '本期还有未记账凭证'],
    ...(hasCarry ? [[carryComplete, 'company_carry_remaining', '年末损益结转完毕', '年末损益科目仍有待结转余额，请先核对并补充结转']] : []),
    [trial.balanced, 'company_unbalanced', '试算平衡', '试算不平衡'],
    [hasStatements, 'company_statement_missing', '录入银行对账单及期初期末余额', '请补齐本期银行对账单与期初期末余额'],
    [reconciliation.unmatchedBankCount === 0 && reconciliation.unmatchedVoucherCount === 0,
      'company_bank_unmatched', '银行流水和凭证分录已匹配', '本期还有未匹配的银行流水或凭证分录'],
    [reconciliation.accounts.every(item => item.balanced), 'company_bank_discrepancy', '对账单、流水和账面余额核对一致',
      hasStatements ? '对账单、流水和账面余额仍有差异' : '等待银行对账单与余额核对'],
  ].map(([passed, code, label, message]) => ({ passed, code, label, message }));
  const checklist = { period, closed, ready: !closed && checks.every(item => item.passed), nextPeriod: next, checks };
  return { trial, reconciliation, checklist };
}

export function companyCloseChecklist(state, period) {
  return companyPeriodChecks(state, period).checklist;
}

function closePeriod(state, data) {
  fields(data, ['period'], '月结操作');
  const period = openPeriod(state, data.period);
  const failure = companyCloseChecklist(state, period).checks.find(item => !item.passed);
  if (failure) throw new LedgerError(failure.code, failure.message);
  return { closedPeriods: [...state.closedPeriods, period] };
}

function reopenPeriod(state, data) {
  const { period, reason } = fields(data, ['period', 'reason'], '反结账操作');
  periodValue(period);
  check(state.closedPeriods.at(-1) === period, 'company_reopen_order', '仅可反结账最近已结账月份');
  string(reason, '反结账原因', 250);
  return { closedPeriods: state.closedPeriods.slice(0, -1) };
}

function canonical(value, depth = 0) {
  check(depth <= 20, 'company_input', '账本数据层级异常');
  if (value === null || ['boolean', 'string'].includes(typeof value)) return JSON.stringify(value);
  if (Number.isSafeInteger(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${Array.from(value, item => canonical(item, depth + 1)).join(',')}]`;
  check(value && [Object.prototype, null].includes(Object.getPrototypeOf(value)), 'company_input', '账本数据必须可安全保存');
  const keys = Object.keys(value).filter(key => value[key] !== undefined).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${canonical(value[key], depth + 1)}`).join(',')}}`;
}

function companyChange(state, type, data, id) {
  switch (type) {
    case 'profile.confirm': {
      fields(data, ['creditCode', 'region', 'vatStatus', 'vatPeriod', 'accountingStandard'], '公司资料确认');
      check(!state.profile.confirmed, 'company_profile', '公司资料已经确认');
      return { profile: profileValue({ ...state.profile, ...data, confirmed: true }) };
    }
    case 'profile.confirm-standard': {
      const { accountingStandard } = fields(data, ['accountingStandard'], '会计制度确认');
      check(state.profile.confirmed && state.profile.accountingStandard === 'unconfirmed'
        && accountingStandard === 'small-enterprise', 'company_profile', '请选择待核验的会计制度，并确认适用小企业会计准则');
      return { profile: { ...state.profile, accountingStandard } };
    }
    case 'account.add': {
      fields(data, ['accountId', 'name', 'kind', 'bank'], '会计科目');
      const accountId = identifier(data.accountId, '科目编号');
      const bank = data.bank ?? false;
      check(!state.accounts.some(item => item.id === accountId), 'company_account', '科目编号已存在');
      check(accountKinds.includes(data.kind) && typeof bank === 'boolean' && (!bank || data.kind === 'asset'),
        'company_account', '只有资产科目可以用于银行对账');
      const previous = state.closedPeriods.at(-1);
      const activeFrom = previous ? nextPeriod(previous) : state.profile.startDate.slice(0, 7);
      return { accounts: [...state.accounts, { id: accountId, name: string(data.name, '科目名称', 100), kind: data.kind, bank, activeFrom }] };
    }
    case 'opening.set': {
      fields(data, ['lines'], '期初余额');
      check(state.closedPeriods.length === 0 && !state.vouchers.some(item => item.status === 'posted'),
        'company_opening_locked', '已有记账或结账，请用经审核的调整凭证纠正余额');
      const openingBalances = journalLines(state, data.lines, state.profile.startDate.slice(0, 7), true);
      return { openingBalances, openingConfirmed: true };
    }
    case 'voucher.draft':
      return addVoucher(state, data, id);
    case 'voucher.carry':
      return addProfitCarry(state, data, id);
    case 'voucher.reverse':
      return reverseVoucher(state, data, id);
    case 'voucher.update':
    case 'voucher.approve':
    case 'voucher.reject':
    case 'voucher.void':
    case 'voucher.post':
      return updateVoucher(state, data, type);
    case 'bank.import':
      return importBank(state, data);
    case 'bank.correct':
      return correctBankRow(state, data);
    case 'bank.statement':
      return recordStatement(state, data);
    case 'bank.match':
      return matchBank(state, data);
    case 'bank.match-group':
      return matchBankGroup(state, data, id);
    case 'bank.match-fee':
      return matchBankGroup(state, data, id, true);
    case 'bank.unmatch-group':
      return unmatchBankGroup(state, data);
    case 'bank.unmatch': {
      fields(data, ['bankRowId'], '取消银行匹配');
      const row = state.bankRows.find(item => item.id === data.bankRowId);
      check(row && state.matches.some(item => item.bankRowId === row.id), 'company_bank_match', '找不到需要取消的银行匹配');
      openDate(state, row.date);
      return { matches: state.matches.filter(item => item.bankRowId !== row.id) };
    }
    case 'period.close':
      return closePeriod(state, data);
    case 'period.reopen':
      return reopenPeriod(state, data);
    default:
      throw new LedgerError('company_operation', '公司账本没有此操作');
  }
}

export function applyCompanyOperation(state, input) {
  company(state);
  const { id, type, data } = fields(input, ['id', 'type', 'data'], '公司操作');
  identifier(id, '公司操作 ID');
  const serialized = canonical(data);
  const prior = state.operations.find(item => item.id === id);
  if (prior) {
    check(prior.type === type && canonical(prior.data) === serialized, 'company_replay_conflict', '操作编号冲突');
    return state;
  }
  const copy = JSON.parse(serialized);
  const change = companyChange(state, type, copy, id);
  if (change === null) return state;
  return { ...state, ...change, revision: state.revision + 1, operations: [...state.operations, { id, type, data: copy }] };
}

export function applyCompanyOperations(state, operations) {
  company(state);
  check(Array.isArray(operations), 'company_operation', '公司操作批次须为列表');
  return operations.reduce(applyCompanyOperation, state);
}

export function validateCompanyWorkspace(snapshot) {
  company(snapshot);
  check(Array.isArray(snapshot.operations) && snapshot.revision === snapshot.operations.length,
    'company_snapshot', '公司账本修订号与操作数量不一致');
  const initial = createCompanyWorkspace({ id: snapshot.id, name: snapshot.name, profile: snapshot.initialProfile });
  const rebuilt = applyCompanyOperations(initial, snapshot.operations);
  check(canonical(snapshot) === canonical(rebuilt), 'company_snapshot', '公司账本与操作历史不一致');
  return rebuilt;
}
