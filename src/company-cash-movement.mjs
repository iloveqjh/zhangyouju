import { companyTrialBalance } from './company.mjs';
import { LedgerError } from './core.mjs';

function cashAccounts(state, period, accountIds) {
  const eligible = state.accounts.filter(account => account.kind === 'asset' && account.activeFrom <= period
    && (account.id === '1001' || account.bank));
  if (accountIds === undefined) return eligible;
  if (!Array.isArray(accountIds) || !accountIds.length || new Set(accountIds).size !== accountIds.length
    || !accountIds.every(id => eligible.some(account => account.id === id))) {
    throw new LedgerError('company_cash_scope', '请选择当前期间可用的库存现金或银行科目。');
  }
  const selected = new Set(accountIds);
  return eligible.filter(account => selected.has(account.id));
}

function endOfMonth(period) {
  const date = new Date(`${period}-01T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + 1, 0);
  return date.toISOString().slice(0, 10);
}

function aggregateVoucher(voucher, openAccounts) {
  let net = 0n;
  const legs = [];
  for (const [lineIndex, line] of voucher.lines.entries()) {
    const account = openAccounts.get(line.accountId);
    if (!account) continue;
    const unsigned = BigInt(line.amountMinor);
    const signed = line.side === 'debit' ? unsigned : -unsigned;
    net += signed;
    legs.push({ accountId: account.id, accountName: account.name, lineIndex, side: line.side,
      amountMinor: line.amountMinor, signedMinor: signed.toString() });
  }
  if (!legs.length) return null;
  return { voucherId: voucher.id, number: voucher.number, date: voucher.date, summary: voucher.summary,
    sourceRefs: [...voucher.sourceRefs], netMinor: net.toString(),
    type: net > 0n ? 'inflow' : net < 0n ? 'outflow' : 'net-zero', legs };
}

function scopedBalance(trial, openAccounts, field) {
  return trial.rows.reduce((total, row) => openAccounts.has(row.accountId) ? total + BigInt(row[field]) : total, 0n);
}

function summarize(entries, { from, through, opening, ending }) {
  let inflow = 0n;
  let outflow = 0n;
  for (const entry of entries) {
    const movement = BigInt(entry.netMinor);
    if (movement > 0n) inflow += movement;
    if (movement < 0n) outflow -= movement;
  }
  const net = inflow - outflow;
  return { from, through, openingMinor: opening.toString(), endingMinor: ending.toString(),
    inflowMinor: inflow.toString(), outflowMinor: outflow.toString(), netMinor: net.toString(),
    balanced: opening + net === ending, entries };
}

export function companyCashMovement(state, inputPeriod, { accountIds } = {}) {
  const trial = companyTrialBalance(state, inputPeriod);
  const { period } = trial;
  const accounts = cashAccounts(state, period, accountIds);
  const openAccounts = new Map(accounts.map(account => [account.id, account]));
  const openingDate = state.profile.startDate;
  const monthStart = `${period}-01`;
  const yearStart = `${period.slice(0, 4)}-01-01`;
  const monthlyFrom = openingDate > monthStart ? openingDate : monthStart;
  const yearToDateFrom = openingDate > yearStart ? openingDate : yearStart;
  const through = endOfMonth(period);
  const yearOpeningPeriod = yearToDateFrom.slice(0, 7);
  const yearOpeningTrial = yearOpeningPeriod === period ? trial : companyTrialBalance(state, yearOpeningPeriod);
  const ending = scopedBalance(trial, openAccounts, 'closingMinor');

  const yearEntries = [];
  for (const voucher of state.vouchers) {
    if (voucher.status !== 'posted' || voucher.date < yearToDateFrom || voucher.date > through) continue;
    const entry = aggregateVoucher(voucher, openAccounts);
    if (entry) yearEntries.push(entry);
  }
  yearEntries.sort((left, right) => left.date.localeCompare(right.date));

  return {
    period,
    periodClosed: state.closedPeriods.includes(period),
    openingConfirmed: state.openingConfirmed,
    accounts: accounts.map(({ id, name, bank }) => ({ id, name, bank })),
    monthly: summarize(yearEntries.filter(entry => entry.date >= monthlyFrom), {
      from: monthlyFrom, through, opening: scopedBalance(trial, openAccounts, 'openingMinor'), ending,
    }),
    yearToDate: summarize(yearEntries, {
      from: yearToDateFrom, through, opening: scopedBalance(yearOpeningTrial, openAccounts, 'openingMinor'), ending,
    }),
  };
}
