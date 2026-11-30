import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyCompanyOperation, applyCompanyOperations, createCompanyWorkspace } from '../src/company.mjs';
import { ACCUMULATED_RESULT_ACCOUNT, companyFinancialReports, companyReportAccountDetail } from '../src/company-reports.mjs';
import { createWorkspace } from '../src/core.mjs';

const op = (id, type, data) => ({ id, type, data });
const line = (accountId, side, amountMinor) => ({ accountId, side, amountMinor });
const getAccount = (rows, id) => rows.find(row => row.accountId === id);
const newCompany = (startDate = '2026-12-03') => createCompanyWorkspace({
  id: 'report-company', name: '合成报表公司', profile: { startDate, demo: true },
});
const voucher = (id, date, amount, debit, credit) => op(id, 'voucher.draft', {
  date, summary: `合成凭证 ${id}`, sourceRefs: [`合成来源 ${id}`],
  lines: [line(debit, 'debit', amount), line(credit, 'credit', amount)],
});

function posted(id, date, amount, debit, credit) {
  return [voucher(id, date, amount, debit, credit), op(`${id}-approved`, 'voucher.approve', { voucherId: id }),
    op(`${id}-posted`, 'voucher.post', { voucherId: id })];
}

function december() {
  return applyCompanyOperations(newCompany(), [
    op('opening', 'opening.set', { lines: [line('1002', 'debit', '300000'), line('4001', 'credit', '300000')] }),
    ...posted('dec-sale', '2026-12-08', '100000', '1122', '5001'),
    ...posted('dec-cost', '2026-12-20', '34567', '5401', '2202'),
    op('dec-statement', 'bank.statement', { accountId: '1002', period: '2026-12', openingMinor: '300000',
      closingMinor: '300000', reference: '合成对账单' }),
    op('dec-close', 'period.close', { period: '2026-12' }),
  ]);
}

function january(prior = december()) {
  return applyCompanyOperations(prior, [
    op('new-account', 'account.add', { accountId: '5602-A', name: '自建费用', kind: 'expense' }),
    ...posted('jan-receipt', '2027-01-02', '65000', '1002', '1122'),
    ...posted('jan-rent', '2027-01-08', '12345', '5602-A', '1002'),
    ...posted('jan-sale', '2027-01-12', '99999', '1122', '5001'),
    ...posted('jan-review-needed', '2027-01-15', '6789', '2203', '1001'),
    voucher('jan-draft', '2027-01-20', '999999', '1122', '5001'),
    voucher('jan-void', '2027-01-21', '999999', '1122', '5001'),
    op('void-the-draft', 'voucher.void', { voucherId: 'jan-void' }),
    voucher('jan-approved', '2027-01-22', '999999', '1122', '5001'),
    op('approve-but-not-post', 'voucher.approve', { voucherId: 'jan-approved' }),
    ...posted('feb-correction', '2027-02-08', '10000', '5001', '1122'),
  ]);
}

test('management views separate receivables, cash receipts, booked results and capital by normal side', () => {
  const summary = companyFinancialReports(january(), '2027-01');
  assert.equal(summary.openingConfirmed, true);
  assert.equal(summary.periodClosed, false);
  assert.equal(summary.yearToDateFrom, '2027-01-01');
  assert.equal(summary.yearToDateClosed, false);
  const { rows, ...balance } = summary.balance;
  assert.deepEqual(balance, { assetsMinor: '480865', liabilitiesMinor: '27778', recordedEquityMinor: '300000',
    accumulatedResultMinor: '153087', equityMinor: '453087', liabilitiesAndEquityMinor: '480865',
    differenceMinor: '0', balanced: true });
  assert.equal(getAccount(rows, '1122').amountMinor, '134999');
  assert.equal(getAccount(rows, '1002').amountMinor, '352655');
  assert.equal(getAccount(rows, '1001').abnormal, true);
  assert.equal(getAccount(rows, '2203').abnormal, true);
  assert.equal(getAccount(rows, '2203').amountMinor, '-6789');
  const expectedIncome = { revenueMinor: '99999', expenseMinor: '12345', resultMinor: '87654' };
  assert.deepEqual(summary.income.monthly, expectedIncome);
  assert.deepEqual(summary.income.yearToDate, expectedIncome);
  assert.equal(getAccount(summary.income.rows, '5001').accumulatedMinor, '199999');
  assert.equal(getAccount(summary.income.rows, '5602-A').yearToDateMinor, '12345');
});

test('cross-year reports retain prior booked results in equity while YTD begins in January', () => {
  const before = december();
  const state = january(before);
  const decemberReports = companyFinancialReports(state, '2026-12');
  assert.deepEqual(decemberReports, companyFinancialReports(before, '2026-12'));
  assert.equal(decemberReports.periodClosed, true);
  assert.equal(decemberReports.yearToDateClosed, true);
  assert.equal(decemberReports.yearToDateFrom, '2026-12-03');
  assert.deepEqual(decemberReports.income.yearToDate, { revenueMinor: '100000', expenseMinor: '34567', resultMinor: '65433' });
  assert.equal(getAccount(decemberReports.income.rows, '5602-A'), undefined);

  const february = companyFinancialReports(state, '2027-02');
  assert.deepEqual(february.income.monthly, { revenueMinor: '-10000', expenseMinor: '0', resultMinor: '-10000' });
  assert.deepEqual(february.income.yearToDate, { revenueMinor: '89999', expenseMinor: '12345', resultMinor: '77654' });
  assert.equal(february.balance.accumulatedResultMinor, '143087');
  assert.equal(february.balance.balanced, true);
  assert.equal(getAccount(february.income.rows, '5001').monthlyAbnormal, true);
  assert.equal(getAccount(february.income.rows, '5001').yearToDateAbnormal, false);
});

test('account and calculated equity drill-down retain opening, posted lines, dates and evidence', () => {
  const state = january();
  const bank = companyReportAccountDetail(state, '2027-01', '1002');
  assert.equal(bank.from, '2026-12-03');
  assert.equal(bank.amountMinor, '352655');
  assert.deepEqual(bank.openingLines, [{ side: 'debit', amountMinor: '300000', openingIndex: 0 }]);
  assert.deepEqual(bank.lines.map(row => [row.voucherId, row.side, row.amountMinor]), [
    ['jan-receipt', 'debit', '65000'], ['jan-rent', 'credit', '12345'],
  ]);
  const monthly = companyReportAccountDetail(state, '2027-02', '5001', 'monthly');
  assert.equal(monthly.from, '2027-02-01');
  assert.equal(monthly.amountMinor, '-10000');
  assert.deepEqual(monthly.lines, [{ voucherId: 'feb-correction', number: '2027-02-0001', date: '2027-02-08',
    summary: '合成凭证 feb-correction', lineIndex: 0, side: 'debit', amountMinor: '10000', accountId: '5001',
    accountName: '主营业务收入', sourceRefs: ['合成来源 feb-correction'] }]);
  const yearly = companyReportAccountDetail(state, '2027-02', '5001', 'year-to-date');
  assert.equal(yearly.amountMinor, '89999');
  assert.deepEqual(yearly.lines.map(row => row.voucherId), ['jan-sale', 'feb-correction']);
  const derived = companyReportAccountDetail(state, '2027-02', ACCUMULATED_RESULT_ACCOUNT);
  assert.equal(derived.amountMinor, '143087');
  assert.deepEqual(derived.openingLines, []);
  assert.deepEqual(derived.lines.map(row => row.voucherId), ['dec-sale', 'dec-cost', 'jan-rent', 'jan-sale', 'feb-correction']);

  assert.throws(() => companyReportAccountDetail(state, '2027-02', '5001'), { code: 'company_report_account' });
  assert.throws(() => companyReportAccountDetail(state, '2027-02', '4001', 'monthly'), { code: 'company_report_account' });
  assert.throws(() => companyReportAccountDetail(state, '2027-02', '1002', 'invalid'), { code: 'company_report_scope' });
  assert.throws(() => companyFinancialReports(state, '2026-11'), { code: 'company_period' });
  assert.throws(() => companyFinancialReports(createWorkspace({ id: 'p', name: '个人账本' }), '2027-01'),
    { code: 'company_schema' });
});

test('report sums preserve cents above safe integer and base voucher limits, and never mutate the ledger', () => {
  const exact = '99999999999999999999999999999999999999';
  const start = newCompany();
  assert.equal(companyFinancialReports(start, '2026-12').openingConfirmed, false);
  assert.equal(companyFinancialReports(start, '2026-12').income.monthly.resultMinor, '0');
  const state = applyCompanyOperations(start, [
    op('opening', 'opening.set', { lines: [] }),
    ...posted('one', '2026-12-09', exact, '1122', '5001'),
    ...posted('two', '2026-12-10', exact, '1122', '5001'),
  ]);
  const before = structuredClone(state);
  const summary = companyFinancialReports(state, '2026-12');
  const expected = (2n * BigInt(exact)).toString();
  assert.equal(summary.income.yearToDate.resultMinor, expected);
  assert.equal(summary.balance.equityMinor, expected);
  assert.equal(summary.balance.assetsMinor, expected);
  assert.equal(companyReportAccountDetail(state, '2026-12', '1122').amountMinor, expected);
  assert.deepEqual(state, before);

  const corrected = applyCompanyOperation(state, voucher('to-review', '2026-12-12', '1', '5001', '1122'));
  assert.deepEqual(companyFinancialReports(corrected, '2026-12'), summary);
});

test('net-zero rows remain drillable when postings or opening amounts cancel', () => {
  const state = applyCompanyOperations(newCompany(), [
    op('opening', 'opening.set', { lines: [line('4001', 'credit', '10000'), line('4001', 'debit', '10000')] }),
    ...posted('receivable', '2026-12-04', '10000', '1122', '5001'),
    ...posted('reversal', '2026-12-05', '10000', '5001', '1122'),
    voucher('waiting', '2026-12-06', '10000', '5602', '1001'),
  ]);
  const december = companyFinancialReports(state, '2026-12');
  const january = companyFinancialReports(state, '2027-01');
  assert.equal(getAccount(december.balance.rows, '1122').amountMinor, '0');
  assert.equal(getAccount(december.balance.rows, '1122').hasActivity, true);
  assert.equal(getAccount(january.balance.rows, '1122').hasActivity, true);
  assert.equal(getAccount(january.balance.rows, '4001').hasActivity, true);
  assert.equal(getAccount(december.balance.rows, '1001').hasActivity, false);
  assert.equal(getAccount(december.income.rows, '5001').monthlyMinor, '0');
  assert.equal(getAccount(december.income.rows, '5001').hasActivity, true);
  assert.equal(getAccount(january.income.rows, '5001').hasActivity, false);
  assert.equal(getAccount(december.income.rows, '5602').hasActivity, false);
  assert.equal(companyReportAccountDetail(state, '2026-12', '5001', 'monthly').lines.length, 2);
});
