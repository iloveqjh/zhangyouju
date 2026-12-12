import assert from 'node:assert/strict';
import test from 'node:test';
import { matchCompanyBankRow, previewCompanyAssistantRequest } from '../src/company-assist.mjs';
import { companyPeriodBrief, compileCompanyPeriodReview } from '../src/company-period-review.mjs';
import { applyCompanyOperation, applyCompanyOperations, companyCloseChecklist, createCompanyWorkspace } from '../src/company.mjs';

const period = '2026-12';
const startDate = period + '-05';
const book = () => createCompanyWorkspace({ id: 'private-company', name: '私密合成公司', profile: {
  startDate, demo: true, creditCode: 'SYNTHETIC000000000',
} });
const op = (id, type, data) => ({ id, type, data });
const opening = op('open', 'opening.set', { lines: [] });
const draft = (id, amountMinor = '100', date = startDate) => op(id, 'voucher.draft', {
  date, summary: '私密摘要', sourceRefs: ['PRIVATE-REFERENCE'],
  lines: [{ accountId: '1002', side: 'debit', amountMinor }, { accountId: '5001', side: 'credit', amountMinor }],
});
const posted = (voucherId, amount, date) => [
  draft(voucherId, amount, date), op(voucherId + '-approved', 'voucher.approve', { voucherId }),
  op(voucherId + '-posted', 'voucher.post', { voucherId }),
];
const bank = (amountMinor, date = startDate) => ({ accountId: '1002', externalId: 'PRIVATE-BANK-' + date, amountMinor, date });
const statement = closingMinor => op('statement', 'bank.statement', {
  accountId: '1002', period, reference: 'PRIVATE-STMT', openingMinor: '0', closingMinor,
});

test('公司简报只统计所选期间，精确到分，与月结及财务报表一致，保留匿名待办', () => {
  const amount = '900719925474099301';
  const snapshot = applyCompanyOperations(book(), [
    opening, ...posted('private-posted', amount), draft('draft'), draft('approved'),
    op('approve', 'voucher.approve', { voucherId: 'approved' }),
    draft('void'), op('voided', 'voucher.void', { voucherId: 'void' }),
    ...posted('future', '200', '2027-01-03'), op('bank', 'bank.import', { rows: [bank(amount), bank('200', '2027-01-03')] }),
    statement(amount),
  ]);
  const copy = structuredClone(snapshot);
  const brief = companyPeriodBrief(snapshot, period);
  const review = compileCompanyPeriodReview({ snapshot }, period);
  assert.equal(brief.demo, true);
  assert.equal(brief.ledgerRevision, snapshot.revision);
  assert.deepEqual(brief.vouchers, { total: 4, draft: 1, approved: 1, void: 1, posted: 1 });
  assert.deepEqual(brief.monthly, { revenueMinor: amount, expenseMinor: '0', resultMinor: amount });
  assert.deepEqual(brief.monthly, review.financialReports.income.monthly);
  assert.deepEqual(brief.bank, { accountCount: 1, bookClosingMinor: amount, unmatchedVoucherCount: 1, unmatchedBankCount: 1,
    missingStatements: 0, discrepantAccounts: 0, ready: false });
  assert.equal(brief.ready, false);
  assert.deepEqual(brief.actions.map(item => item.route), ['company-vouchers', 'company-bank']);
  assert.deepEqual(brief.blockers.map(item => item.code), companyCloseChecklist(snapshot, period).checks.filter(item => !item.passed).map(item => item.code));
  assert.doesNotMatch(JSON.stringify(brief), /private|私密|SYNTHETIC|2027-01-03/i);
  review.bank.reconciliation.accounts[0].statement.reference = 'changed';
  assert.deepEqual(snapshot, copy);
  for (const month of ['2026-11', '2027-13', '0000-01', '2026-12-01']) {
    assert.throws(() => companyPeriodBrief(snapshot, month), { code: 'company_period' });
  }
});

test('月结助手区分缺单与实际差额，跨年明确接续月份，月结与重新打开会更新待办', () => {
  const initial = companyPeriodBrief(book(), period);
  assert.deepEqual(initial.actions.map(item => item.code), ['company_opening', 'company_statement_missing']);
  assert.equal(initial.bank.discrepantAccounts, 0);
  const discrepancy = applyCompanyOperations(book(), [
    opening, op('account', 'account.add', { accountId: 'second', name: '另一个银行', kind: 'asset', bank: true }), statement('1'),
  ]);
  const mixed = companyPeriodBrief(discrepancy, period);
  assert.equal(mixed.bank.missingStatements, 1);
  assert.equal(mixed.bank.discrepantAccounts, 1);
  assert.deepEqual(mixed.actions.map(item => item.code), ['company_statement_missing', 'company_bank_discrepancy']);
  const ready = applyCompanyOperations(book(), [opening, statement('0')]);
  const current = companyPeriodBrief(ready, period);
  assert.equal(current.ready, true);
  assert.deepEqual(current.blockers, []);
  assert.equal(current.actions[0].code, 'close');
  const future = companyPeriodBrief(ready, '2027-02');
  assert.equal(future.actions[0].period, period);
  assert.equal(future.actions[0].route, 'company-close');
  const closed = applyCompanyOperation(ready, op('close', 'period.close', { period }));
  const frozen = companyPeriodBrief(closed, period);
  assert.equal(frozen.closed, true);
  assert.equal(frozen.ready, false);
  assert.equal(frozen.nextPeriod, '2027-01');
  assert.deepEqual(frozen.actions.map(item => item.route), ['company-reports']);
  const reopened = applyCompanyOperation(closed, op('reopen', 'period.reopen', { period, reason: '合成测试' }));
  assert.equal(companyPeriodBrief(reopened, period).ready, true);
});

test('同日同额分录超过一页时仍可逐张核对，作废凭证不占用候选，外发只含当前页匿名信号', () => {
  const state = applyCompanyOperations(book(), [opening, draft('voided'), op('void', 'voucher.void', { voucherId: 'voided' }),
    ...Array.from({ length: 13 }, (_, i) => posted('private-' + i)).flat(),
    op('bank', 'bank.import', { rows: [bank('100')] })]);
  const id = state.bankRows[0].id;
  const first = matchCompanyBankRow(state, id);
  const last = matchCompanyBankRow(state, id, 1);
  assert.equal(first.total, 13);
  assert.equal(first.pageCount, 2);
  assert.equal(last.candidates.length, 1);
  assert.equal(last.candidates[0].number, '2026-12-0013');
  assert.equal(last.ambiguous, true);
  const preview = previewCompanyAssistantRequest('matching', last);
  assert.deepEqual(preview.candidates, [{ code: 'C1', signedAmountEqual: true, exactDate: true, posted: true, available: true, referenceHint: false }]);
  const selected = last.candidates[0];
  const matched = applyCompanyOperation(state, op('match', 'bank.match', {
    bankRowId: id, voucherId: selected.voucherId, lineIndex: selected.lineIndex,
  }));
  assert.equal(companyPeriodBrief(matched, period).bank.unmatchedVoucherCount, 12);
  for (const page of [-1, '1', 2, NaN]) assert.throws(() => matchCompanyBankRow(state, id, page), { code: 'invalid_input' });
});
