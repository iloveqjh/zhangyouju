import { LedgerError } from './core.mjs';
import { companyTrialBalance } from './company.mjs';

export const ACCUMULATED_RESULT_ACCOUNT = '@accumulated-result';

const incomeKinds = new Set(['revenue', 'expense']);
const creditKinds = new Set(['liability', 'equity', 'revenue']);

function signedLine(line) {
  const amount = BigInt(line.amountMinor);
  return line.side === 'debit' ? amount : -amount;
}

function naturalBalance(kind, amount) {
  return creditKinds.has(kind) ? -amount : amount;
}

function reportDates(state, period) {
  const opening = state.profile.startDate;
  const monthStart = `${period}-01`;
  const yearStart = `${period.slice(0, 4)}-01-01`;
  return {
    opening,
    monthly: opening > monthStart ? opening : monthStart,
    yearToDate: opening > yearStart ? opening : yearStart,
  };
}

function incomeSummary({ revenue, expense }) {
  return { revenueMinor: revenue.toString(), expenseMinor: expense.toString(), resultMinor: (revenue - expense).toString() };
}

export function companyFinancialReports(state, inputPeriod) {
  const trial = companyTrialBalance(state, inputPeriod);
  const { period } = trial;
  const dates = reportDates(state, period);
  const accounts = new Map(trial.rows.map(row => [row.accountId, row]));
  const positionActivity = new Set(state.openingBalances.map(line => line.accountId));
  const monthMovement = new Map();
  const yearMovement = new Map();
  for (const voucher of state.vouchers) {
    if (voucher.status !== 'posted' || voucher.date.slice(0, 7) > period) continue;
    for (const line of voucher.lines) {
      if (!incomeKinds.has(accounts.get(line.accountId).kind)) {
        positionActivity.add(line.accountId);
      } else if (!voucher.carryPeriod && voucher.date >= dates.yearToDate) {
        const signed = signedLine(line);
        yearMovement.set(line.accountId, (yearMovement.get(line.accountId) ?? 0n) + signed);
        if (voucher.date >= dates.monthly) {
          monthMovement.set(line.accountId, (monthMovement.get(line.accountId) ?? 0n) + signed);
        }
      }
    }
  }

  const position = { asset: 0n, liability: 0n, equity: 0n };
  const monthly = { revenue: 0n, expense: 0n };
  const yearToDate = { revenue: 0n, expense: 0n };
  const accumulated = { revenue: 0n, expense: 0n };
  const positionRows = [];
  const incomeRows = [];
  for (const { accountId, name, kind, closingMinor } of trial.rows) {
    const balance = naturalBalance(kind, BigInt(closingMinor));
    if (!incomeKinds.has(kind)) {
      position[kind] += balance;
      positionRows.push({ accountId, name, kind, amountMinor: balance.toString(), abnormal: balance < 0n,
        hasActivity: positionActivity.has(accountId) });
      continue;
    }
    const month = naturalBalance(kind, monthMovement.get(accountId) ?? 0n);
    const year = naturalBalance(kind, yearMovement.get(accountId) ?? 0n);
    monthly[kind] += month;
    yearToDate[kind] += year;
    accumulated[kind] += balance;
    incomeRows.push({ accountId, name, kind, monthlyMinor: month.toString(), yearToDateMinor: year.toString(),
      accumulatedMinor: balance.toString(), monthlyAbnormal: month < 0n, yearToDateAbnormal: year < 0n,
      hasActivity: yearMovement.has(accountId) });
  }

  const accumulatedResult = accumulated.revenue - accumulated.expense;
  const equity = position.equity + accumulatedResult;
  const liabilitiesAndEquity = position.liability + equity;
  const difference = position.asset - liabilitiesAndEquity;
  const firstYearMonth = Number(dates.yearToDate.slice(5, 7));
  const lastYearMonth = Number(period.slice(5, 7));
  const coveredMonths = state.closedPeriods.filter(month => month >= dates.yearToDate.slice(0, 7) && month <= period);
  return {
    period, periodClosed: state.closedPeriods.includes(period), openingConfirmed: state.openingConfirmed,
    yearToDateFrom: dates.yearToDate, yearToDateClosed: coveredMonths.length === lastYearMonth - firstYearMonth + 1,
    balance: {
      assetsMinor: position.asset.toString(), liabilitiesMinor: position.liability.toString(),
      recordedEquityMinor: position.equity.toString(), accumulatedResultMinor: accumulatedResult.toString(),
      equityMinor: equity.toString(), liabilitiesAndEquityMinor: liabilitiesAndEquity.toString(),
      differenceMinor: difference.toString(), balanced: difference === 0n, rows: positionRows,
    },
    income: { monthly: incomeSummary(monthly), yearToDate: incomeSummary(yearToDate), rows: incomeRows },
  };
}

export function companyReportAccountDetail(state, inputPeriod, accountId, scope = 'balance') {
  const trial = companyTrialBalance(state, inputPeriod);
  const { period } = trial;
  const dates = reportDates(state, period);
  const starts = { balance: dates.opening, monthly: dates.monthly, 'year-to-date': dates.yearToDate };
  if (!Object.hasOwn(starts, scope)) throw new LedgerError('company_report_scope', '报表明细期间无效');
  const from = starts[scope];
  const accounts = new Map(trial.rows.map(row => [row.accountId, row]));
  const derived = accountId === ACCUMULATED_RESULT_ACCOUNT;
  const account = derived ? { name: '累计账面损益', kind: 'equity' } : accounts.get(accountId);
  if (!account || (scope === 'balance' ? incomeKinds.has(account.kind) : !incomeKinds.has(account.kind))) {
    throw new LedgerError('company_report_account', '该科目不属于此报表');
  }
  const openingLines = [];
  let net = 0n;
  if (scope === 'balance' && !derived) {
    state.openingBalances.forEach((line, openingIndex) => {
      if (line.accountId !== accountId) return;
      net += signedLine(line);
      openingLines.push({ side: line.side, amountMinor: line.amountMinor, openingIndex });
    });
  }

  const lines = [];
  for (const { status, id, number, date, summary, sourceRefs, carryPeriod, lines: voucherLines } of state.vouchers) {
    if (status !== 'posted' || date < from || date.slice(0, 7) > period || (scope !== 'balance' && carryPeriod)) continue;
    voucherLines.forEach((line, lineIndex) => {
      const sourceAccount = accounts.get(line.accountId);
      if (derived ? !incomeKinds.has(sourceAccount.kind) : line.accountId !== accountId) return;
      net += signedLine(line);
      lines.push({ voucherId: id, number, date, summary, lineIndex, side: line.side, amountMinor: line.amountMinor,
        accountId: line.accountId, accountName: sourceAccount.name, sourceRefs: [...sourceRefs] });
    });
  }
  lines.sort((first, second) => first.date.localeCompare(second.date));
  return { accountId, name: account.name, kind: account.kind, scope, period, from, openingLines, lines,
    amountMinor: naturalBalance(account.kind, net).toString() };
}
