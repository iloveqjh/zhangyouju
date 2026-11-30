import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyCompanyOperation, applyCompanyOperations, companyProfitCarryPreview, companyTrialBalance,
  createCompanyWorkspace, validateCompanyWorkspace } from '../src/company.mjs';
import { createCompanyBackup, readCompanyBackup } from '../src/company-device.mjs';
import { ACCUMULATED_RESULT_ACCOUNT, companyFinancialReports, companyReportAccountDetail } from '../src/company-reports.mjs';

const op = (id, type, data) => ({ id, type, data });
const line = (accountId, side, amountMinor) => ({ accountId, side, amountMinor });
const close = (id, period) => op(id, 'period.close', { period });
const carry = (id, period = '2026-12', equityAccountId = '4104') => op(id, 'voucher.carry', { period, equityAccountId });
const approve = id => op(`${id}-approve`, 'voucher.approve', { voucherId: id });
const post = id => op(`${id}-post`, 'voucher.post', { voucherId: id });
const statement = period => op(`statement-${period}`, 'bank.statement', {
  accountId: '1002', period, openingMinor: '500000', closingMinor: '500000', reference: 'DEMO-STATEMENT',
});

function fresh(startDate = '2026-12-01', operations = []) {
  return applyCompanyOperations(createCompanyWorkspace({ id: 'synthetic-profit-carry', name: '合成年末损益结转',
    profile: { startDate, demo: true } }), [
    op('opening', 'opening.set', { lines: [line('1002', 'debit', '500000'), line('4001', 'credit', '500000')] }),
    ...operations,
  ]);
}

function posted(id, date, debitAccount, creditAccount, amountMinor) {
  return [op(id, 'voucher.draft', { date, summary: '合成凭证', lines: [
    line(debitAccount, 'debit', amountMinor), line(creditAccount, 'credit', amountMinor),
  ] }), approve(id), post(id)];
}

test('year-end preview uses posted year balances and the chosen equity account', () => {
  const before = fresh('2026-10-01', [...posted('oct-sold', '2026-10-12', '1122', '5001', '10000'), statement('2026-10')]);
  assert.throws(() => companyProfitCarryPreview(before, '2026-11', '4104'), { code: 'company_carry_period' });
  assert.throws(() => companyProfitCarryPreview(before, '2026-12', '4104'), { code: 'company_carry_order' });
  const ready = applyCompanyOperations(before, [close('oct-close', '2026-10'), statement('2026-11'), close('nov-close', '2026-11'),
    ...posted('dec-sold', '2026-12-10', '1122', '5001', '20000'), ...posted('dec-expense', '2026-12-11', '5602', '2202', '5000'),
    statement('2026-12')]);
  assert.throws(() => companyProfitCarryPreview(ready, '2026-12', '1002'), { code: 'company_carry_account' });
  const lines = [line('5001', 'debit', '30000'), line('5602', 'credit', '5000'), line('4104', 'credit', '25000')];
  assert.deepEqual(companyProfitCarryPreview(ready, '2026-12', '4104'), {
    period: '2026-12', date: '2026-12-31', equityAccountId: '4104', resultMinor: '25000', lines, basisPostedCount: 3,
  });
  const usingLegacyOptional = applyCompanyOperation(ready, close('legacy-dec-close', '2026-12'));
  assert.deepEqual(validateCompanyWorkspace(usingLegacyOptional), usingLegacyOptional);
  const draft = applyCompanyOperation(ready, carry('result-carry'));
  assert.equal(draft.vouchers.at(-1).status, 'draft');
  assert.deepEqual(draft.vouchers.at(-1).lines, lines);
  assert.throws(() => applyCompanyOperation(draft, carry('duplicate-pending')), { code: 'company_carry_pending' });
  assert.throws(() => applyCompanyOperation(draft, op('no-edit', 'voucher.update', {
    voucherId: 'result-carry', date: '2026-12-31', summary: '不允许编辑', lines,
  })), { code: 'company_carry_locked' });
  const booked = applyCompanyOperations(draft, [approve('result-carry'), post('result-carry')]);
  assert.throws(() => applyCompanyOperation(booked, op('no-reverse', 'voucher.reverse', {
    voucherId: 'result-carry', date: '2026-12-31', reason: '合成测试',
  })), { code: 'company_reversal_carry' });
  assert.deepEqual(companyProfitCarryPreview(booked, '2026-12', '4104').lines, []);
  assert.throws(() => applyCompanyOperation(booked, carry('empty-followup')), { code: 'company_carry_empty' });
  const finished = applyCompanyOperation(booked, close('dec-close', '2026-12'));
  const beforeReport = companyFinancialReports(ready, '2026-12');
  const endReport = companyFinancialReports(finished, '2026-12');
  assert.deepEqual(endReport.income, {
    ...beforeReport.income,
    rows: beforeReport.income.rows.map(row => ({ ...row, accumulatedMinor: '0' })),
  });
  assert.equal(endReport.balance.accumulatedResultMinor, '0');
  assert.equal(endReport.balance.recordedEquityMinor, '525000');
  assert.equal(endReport.balance.equityMinor, beforeReport.balance.equityMinor);
  assert.equal(companyTrialBalance(finished, '2026-12').rows.find(row => row.accountId === '5001').closingMinor, '0');

  const activity = companyReportAccountDetail(finished, '2026-12', '5001', 'year-to-date');
  assert.deepEqual(activity.lines.map(row => row.voucherId), ['oct-sold', 'dec-sold']);
  assert.equal(activity.amountMinor, '30000');
  assert.equal(companyReportAccountDetail(finished, '2026-12', '5001', 'monthly').amountMinor, '20000');
  assert.equal(companyReportAccountDetail(finished, '2026-12', '4104', 'balance').lines[0].voucherId, 'result-carry');
  assert.equal(companyReportAccountDetail(finished, '2026-12', ACCUMULATED_RESULT_ACCOUNT, 'balance').amountMinor, '0');
  const restored = readCompanyBackup(createCompanyBackup({ snapshot: finished }), 'carry-backup');
  assert.deepEqual(restored.snapshot, { ...finished, id: 'carry-backup' });
});

test('new posted year activity stales approved draft, and reopening requires supplemental carry before reclose', () => {
  const original = fresh('2026-12-09', [...posted('sale', '2026-12-10', '1122', '5001', '10000'), statement('2026-12'),
    carry('stale'), approve('stale')]);
  const changed = applyCompanyOperations(original, posted('net-zero-revenue', '2026-12-11', '5001', '5001', '1'));
  assert.equal(companyProfitCarryPreview(changed, '2026-12', '4104').resultMinor, '10000');
  assert.throws(() => applyCompanyOperation(changed, post('stale')), { code: 'company_carry_stale' });
  const closed = applyCompanyOperations(changed, [op('void-old', 'voucher.void', { voucherId: 'stale' }), carry('initial-carry'),
    approve('initial-carry'), post('initial-carry'), close('dec-close', '2026-12')]);
  const needed = applyCompanyOperations(closed, [op('dec-reopen', 'period.reopen', { period: '2026-12', reason: '补税外支出合成测试' }),
    ...posted('late-expense', '2026-12-12', '5401', '2202', '15000')]);
  assert.throws(() => applyCompanyOperation(needed, close('reclose-early', '2026-12')), { code: 'company_carry_remaining' });
  const preview = companyProfitCarryPreview(needed, '2026-12', '4104');
  assert.equal(preview.resultMinor, '-15000');
  assert.deepEqual(preview.lines, [line('5401', 'credit', '15000'), line('4104', 'debit', '15000')]);
  const finished = applyCompanyOperations(needed, [carry('supplement'), approve('supplement'), post('supplement'), close('dec-reclose', '2026-12')]);
  assert.equal(companyFinancialReports(finished, '2026-12').income.yearToDate.resultMinor, '-5000');
  assert.equal(companyFinancialReports(finished, '2026-12').balance.recordedEquityMinor, '495000');
  assert.deepEqual(validateCompanyWorkspace(finished), finished);
});

test('opposing revenue and expense with zero net still clear each account, with exact large values', () => {
  const amount = '9'.repeat(38);
  const ready = fresh('2026-12-01', [
    ...posted('one', '2026-12-20', '1122', '5001', amount),
    ...posted('two', '2026-12-21', '1122', '5001', amount),
    ...posted('three', '2026-12-22', '5602', '2202', amount),
    ...posted('four', '2026-12-23', '5602', '2202', amount),
    statement('2026-12'),
  ]);
  const preview = companyProfitCarryPreview(ready, '2026-12', '4104');
  assert.equal(preview.resultMinor, '0');
  assert.deepEqual(preview.lines, [line('5001', 'debit', amount), line('5001', 'debit', amount),
    line('5602', 'credit', amount), line('5602', 'credit', amount)]);
  const closed = applyCompanyOperations(ready, [carry('zero-net'), approve('zero-net'), post('zero-net'), close('dec-close', '2026-12')]);
  const report = companyFinancialReports(closed, '2026-12');
  assert.equal(report.income.yearToDate.revenueMinor, (BigInt(amount) * 2n).toString());
  assert.equal(report.balance.accumulatedResultMinor, '0');
  assert.equal(report.balance.recordedEquityMinor, '500000');
});
