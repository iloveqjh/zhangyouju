import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyCompanyOperation, applyCompanyOperations, companyCloseChecklist, companyReconciliation, companyTrialBalance, createCompanyWorkspace,
  validateCompanyWorkspace } from '../src/company.mjs';
import { createCompanyBackup, readCompanyBackup } from '../src/company-device.mjs';

const op = (id, type, data) => ({ id, type, data });
const line = (accountId, side, amountMinor) => ({ accountId, side, amountMinor });
const statement = (id, period, openingMinor, closingMinor) => op(id, 'bank.statement', {
  accountId: '1002', period, openingMinor, closingMinor, reference: 'DEMO-MONTHLY-STATEMENT',
});
const close = (id, period) => op(id, 'period.close', { period });
const reopen = (id, period, reason = '补充合成测试更正资料') => op(id, 'period.reopen', { period, reason });

function fresh(operations = []) {
  return applyCompanyOperations(createCompanyWorkspace({ id: 'synthetic-reopen', name: '合成反结账试点',
    profile: { startDate: '2026-10-01', demo: true } }), [
    op('open', 'opening.set', { lines: [line('1002', 'debit', '100000'), line('4001', 'credit', '100000')] }),
    ...operations,
  ]);
}

function posted(id, date, debitAccount, creditAccount, amountMinor) {
  return [op(id, 'voucher.draft', { date, summary: '合成凭证', lines: [
    line(debitAccount, 'debit', amountMinor), line(creditAccount, 'credit', amountMinor),
  ] }),
  op(`${id}-approve`, 'voucher.approve', { voucherId: id }), op(`${id}-post`, 'voucher.post', { voucherId: id })];
}

test('reopen permits only the latest locked period with an explicit reason and preserves the audit log', () => {
  const active = fresh([
    ...posted('existing', '2026-11-12', '1001', '5001', '5000'),
    statement('oct-statement', '2026-10', '100000', '100000'),
    statement('nov-statement', '2026-11', '100000', '100000'),
  ]);
  assert.throws(() => applyCompanyOperation(active, reopen('nothing-closed', '2026-10')), { code: 'company_reopen_order' });
  const locked = applyCompanyOperations(active, [close('oct-close', '2026-10'), close('nov-close', '2026-11')]);
  assert.throws(() => applyCompanyOperation(locked, reopen('invalid-date', '2026-13')), { code: 'company_period' });
  assert.throws(() => applyCompanyOperation(locked, reopen('wrong', '2026-10')), { code: 'company_reopen_order' });
  assert.throws(() => applyCompanyOperation(locked, reopen('reason-required', '2026-11', '　 ')), { code: 'company_input' });
  const opening = reopen('nov-reopen', '2026-11');
  const unlocked = applyCompanyOperation(locked, opening);
  assert.deepEqual(unlocked.closedPeriods, ['2026-10']);
  assert.strictEqual(unlocked.vouchers, locked.vouchers);
  assert.strictEqual(unlocked.bankStatements, locked.bankStatements);
  assert.deepEqual(unlocked.operations.at(-1), opening);
  assert.strictEqual(applyCompanyOperation(unlocked, opening), unlocked);
  assert.throws(() => applyCompanyOperation(unlocked, { ...opening, data: { ...opening.data, reason: '不同原因' } }),
    { code: 'company_replay_conflict' });

  assert.throws(() => applyCompanyOperation(unlocked, statement('replace-oct', '2026-10', '100000', '100001')),
    { code: 'company_closed' });
  assert.throws(() => applyCompanyOperation(unlocked, op('wrong-edit', 'voucher.update', {
    voucherId: 'existing', date: '2026-11-12', summary: '已记账凭证', lines: [],
  })), { code: 'company_voucher_state' });
  const draft = applyCompanyOperation(unlocked, posted('correction', '2026-11-13', '1001', '5001', '5000')[0]);
  assert.throws(() => applyCompanyOperation(draft, close('premature', '2026-11')), { code: 'company_pending_voucher' });
  const completed = applyCompanyOperations(draft, [
    ...posted('correction', '2026-11-13', '1001', '5001', '5000').slice(1), close('nov-reclose', '2026-11'),
  ]);
  assert.equal(completed.vouchers[0].number, '2026-11-0001');
  assert.equal(completed.vouchers[1].number, '2026-11-0002');
  assert.deepEqual(companyTrialBalance(completed, '2026-10'), companyTrialBalance(locked, '2026-10'));
  assert.deepEqual(completed.closedPeriods, ['2026-10', '2026-11']);

  const backup = JSON.parse(JSON.stringify(createCompanyBackup({ snapshot: completed })));
  const restored = readCompanyBackup(backup, 'restored-reopen');
  assert.deepEqual(restored.snapshot, { ...completed, id: 'restored-reopen' });
  assert.deepEqual(validateCompanyWorkspace(locked), locked);
});

test('a reopened month cannot revoke a group involving an earlier still-locked month', () => {
  const bankRowId = JSON.stringify(['1002', 'DEMO-RCV']);
  const state = fresh([
    ...posted('receivable', '2026-10-29', '1002', '1122', '900'),
    op('rows', 'bank.import', { rows: [{ accountId: '1002', date: '2026-11-01', externalId: 'DEMO-RCV', amountMinor: '900' }] }),
    op('group', 'bank.match-group', { bankRowIds: [bankRowId], voucherLines: [{ voucherId: 'receivable', lineIndex: 0 }],
      evidenceRef: 'DEMO-CROSS-MONTH' }),
    statement('oct-statement', '2026-10', '100000', '100000'),
    statement('nov-statement', '2026-11', '100000', '100900'),
    close('oct-close', '2026-10'), close('nov-close', '2026-11'), reopen('nov-reopen', '2026-11'),
  ]);
  assert.deepEqual(state.closedPeriods, ['2026-10']);
  assert.equal(companyReconciliation(state, '2026-10').ready, true);
  assert.throws(() => applyCompanyOperation(state, op('cannot-remove', 'bank.unmatch-group', { groupId: 'group' })),
    { code: 'company_closed' });
  const tampered = applyCompanyOperation(state, statement('nov-bad-statement', '2026-11', '100000', '100899'));
  assert.throws(() => applyCompanyOperation(tampered, close('bad-reclose', '2026-11')), { code: 'company_bank_discrepancy' });
  const reclosed = applyCompanyOperation(state, close('nov-reclose', '2026-11'));
  assert.deepEqual(reclosed.closedPeriods, ['2026-10', '2026-11']);
  assert.deepEqual(validateCompanyWorkspace(reclosed), reclosed);
});

test('close checklist exposes blockers in the same order as the close mutation', () => {
  const initial = fresh([
    posted('draft-nov', '2026-11-07', '1001', '5001', '5000')[0],
    statement('oct-statement', '2026-10', '100000', '100000'),
  ]);
  const review = companyCloseChecklist(initial, '2026-11');
  assert.equal(review.nextPeriod, '2026-10');
  assert.equal(review.ready, false);
  assert.deepEqual(review.checks.filter(item => !item.passed).map(item => item.code), [
    'company_close_order', 'company_pending_voucher', 'company_statement_missing', 'company_bank_discrepancy',
  ]);
  assert.throws(() => applyCompanyOperation(initial, close('premature', '2026-11')),
    { code: review.checks.find(item => !item.passed).code });
  assert.equal(companyCloseChecklist(initial, '2026-10').ready, true);
  const closed = applyCompanyOperation(initial, close('oct-close', '2026-10'));
  assert.equal(companyCloseChecklist(closed, '2026-10').closed, true);
  assert.equal(companyCloseChecklist(closed, '2026-10').ready, false);
  assert.equal(companyCloseChecklist(closed, '2026-11').nextPeriod, '2026-11');
  assert.throws(() => applyCompanyOperation(closed, close('pending', '2026-11')), { code: 'company_pending_voucher' });
  assert.deepEqual(validateCompanyWorkspace(closed), closed);
});
