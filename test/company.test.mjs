import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWorkspace, validateWorkspace } from '../src/core.mjs';
import {
  applyCompanyOperation, applyCompanyOperations, companyReconciliation, companyTrialBalance,
  createCompanyWorkspace, validateCompanyWorkspace,
} from '../src/company.mjs';

const op = (id, type, data) => ({ id, type, data });
const line = (accountId, side, amountMinor) => ({ accountId, side, amountMinor });
const data = (date, summary, lines, sourceRefs = []) => ({ date, summary, lines, sourceRefs });
const bankRow = (date, externalId, amountMinor, accountId = '1002') => ({ accountId, date, externalId, amountMinor });
const statement = (period, openingMinor, closingMinor, accountId = '1002') => ({
  accountId, period, openingMinor, closingMinor, reference: '合成月度对账单',
});
const newCompany = (profile = {}) => createCompanyWorkspace({
  id: 'demo-company', name: '合成服务公司',
  profile: { startDate: '2026-10-01', demo: true, ...profile },
});
const balance = (state, period, accountId) => companyTrialBalance(state, period).rows.find(row => row.accountId === accountId);
const opening = (minor = '300000') => op('opening', 'opening.set', {
  lines: [line('1002', 'debit', minor), line('4001', 'credit', minor)],
});

function postCompanyVoucher(id, input) {
  return [
    op(id, 'voucher.draft', input),
    op(`${id}-approved`, 'voucher.approve', { voucherId: id }),
    op(`${id}-posted`, 'voucher.post', { voucherId: id }),
  ];
}

function syntheticMonth() {
  return applyCompanyOperations(newCompany(), [
    opening(),
    ...postCompanyVoucher('service', data('2026-10-06', '一项已验收的服务',
      [line('1122', 'debit', '1000000'), line('5001', 'credit', '1000000')], ['合成合同-A'])),
    ...postCompanyVoucher('partial', data('2026-10-16', '收取部分服务款',
      [line('1002', 'debit', '600000'), line('1122', 'credit', '600000')], ['合成回单-A'])),
    ...postCompanyVoucher('bank-fee', data('2026-10-17', '对公账户手续费',
      [line('5603', 'debit', '123'), line('1002', 'credit', '123')])),
    op('bank-list', 'bank.import', { rows: [
      bankRow('2026-10-16', 'ABC123', '600000'), bankRow('2026-10-17', 'DEF456', '-123'),
    ] }),
    op('oct-statement', 'bank.statement', statement('2026-10', '300000', '899877')),
  ]);
}

test('company and personal records remain distinct; draft company profile can later be confirmed', () => {
  const first = newCompany({ demo: false });
  const personal = createWorkspace({ id: 'personal', name: '个人账本' });
  assert.throws(() => validateWorkspace(first), { code: 'invalid_backup' });
  assert.throws(() => applyCompanyOperation(personal, opening()), { code: 'company_schema' });
  assert.throws(() => applyCompanyOperations(personal, []), { code: 'company_schema' });
  assert.throws(() => validateCompanyWorkspace(personal), { code: 'company_schema' });
  assert.equal(first.profile.confirmed, false);
  assert.throws(() => applyCompanyOperation(first, op('profile', 'profile.confirm', {
    vatStatus: 'small-scale', vatPeriod: 'quarterly', region: '广东省',
  })), { code: 'company_profile' });
  const confirmed = applyCompanyOperation(newCompany(), op('profile', 'profile.confirm', {
    vatStatus: 'small-scale', vatPeriod: 'quarterly', region: '广东省（合成）', accountingStandard: 'small-enterprise',
  }));
  assert.equal(confirmed.profile.confirmed, true);
  assert.equal(confirmed.profile.creditCode, '');
  assert.equal(confirmed.initialProfile.confirmed, false);
  assert.deepEqual(validateCompanyWorkspace(confirmed), confirmed);
});

test('opening and voucher arithmetic retains exact cents beyond Number.MAX_SAFE_INTEGER', () => {
  const large = '9007199254740993123456789';
  const starting = newCompany();
  assert.throws(() => applyCompanyOperation(starting, op('invalid-open', 'opening.set', {
    lines: [line('1002', 'debit', '1'), line('5001', 'credit', '1')],
  })), { code: 'company_opening' });
  assert.throws(() => applyCompanyOperation(starting, op('unbalanced-open', 'opening.set', {
    lines: [line('1002', 'debit', '1'), line('4001', 'credit', '2')],
  })), { code: 'company_unbalanced' });
  const posted = applyCompanyOperations(starting, [opening(large), ...postCompanyVoucher('exact',
    data('2026-10-05', '合成资方投入', [line('1002', 'debit', '1'), line('4001', 'credit', '1')]))]);
  assert.equal(balance(posted, '2026-10', '1002').closingMinor, '9007199254740993123456790');
  assert.equal(companyTrialBalance(posted, '2026-10').totalClosingMinor, '0');
  assert.throws(() => applyCompanyOperation(posted, op('opening-second', 'opening.set', { lines: [] })), {
    code: 'company_opening_locked',
  });
  assert.equal(starting.openingConfirmed, false);
});

test('approval and posting require distinct stages; posted vouchers cannot be edited or voided', () => {
  const input = data('2026-10-06', '业务待查', [line('1122', 'debit', '505'), line('5001', 'credit', '505')]);
  const draft = applyCompanyOperation(newCompany(), op('V-100', 'voucher.draft', input));
  assert.equal(companyTrialBalance(draft, '2026-10').totalDebitMinor, '0');
  assert.throws(() => applyCompanyOperation(draft, op('skip', 'voucher.post', { voucherId: 'V-100' })), {
    code: 'company_voucher_state',
  });
  const approved = applyCompanyOperations(draft, [
    op('approved-first', 'voucher.approve', { voucherId: 'V-100' }),
    op('returned', 'voucher.reject', { voucherId: 'V-100' }),
    op('corrected', 'voucher.update', { ...input, summary: '资料已补全', voucherId: 'V-100' }),
    op('approved-second', 'voucher.approve', { voucherId: 'V-100' }),
  ]);
  assert.throws(() => applyCompanyOperation(approved, op('without-opening', 'voucher.post', { voucherId: 'V-100' })), {
    code: 'company_opening',
  });
  const returned = applyCompanyOperations(approved, [
    opening(),
    op('posted', 'voucher.post', { voucherId: 'V-100' }),
  ]);
  assert.equal(returned.vouchers[0].number, '2026-10-0001');
  assert.equal(returned.vouchers[0].summary, '资料已补全');
  assert.equal(companyTrialBalance(returned, '2026-10').totalDebitMinor, '505');
  assert.throws(() => applyCompanyOperation(returned, op('void', 'voucher.void', { voucherId: 'V-100' })), {
    code: 'company_voucher_state',
  });
  assert.throws(() => applyCompanyOperation(returned, op('amend-record', 'voucher.update', { ...input, voucherId: 'V-100' })), {
    code: 'company_voucher_state',
  });
  assert.equal(draft.vouchers[0].status, 'draft');
});

test('bank imports deduplicate qualified IDs and reject conflicting duplicates atomically', () => {
  const first = bankRow('2026-10-06', '000000000000000027', '500');
  const stored = applyCompanyOperation(newCompany(), op('import-1', 'bank.import', { rows: [first, first] }));
  assert.equal(stored.bankRows[0].id, JSON.stringify(['1002', '000000000000000027']));
  assert.equal(stored.bankRows.length, 1);
  assert.strictEqual(applyCompanyOperation(stored, op('import-again', 'bank.import', { rows: [first] })), stored);
  assert.throws(() => applyCompanyOperation(stored, op('import-2', 'bank.import', { rows: [
    bankRow('2026-10-16', 'new-row', '600'), { ...first, amountMinor: '501' },
  ] })), { code: 'company_bank_conflict' });
  assert.equal(stored.bankRows.length, 1);
});

test('partial payment only reduces receivables and reconciliation preserves both signed bank sides', () => {
  const state = syntheticMonth();
  assert.equal(balance(state, '2026-10', '1122').closingMinor, '400000');
  assert.equal(balance(state, '2026-10', '5001').closingMinor, '-1000000');
  assert.equal(balance(state, '2026-10', '1002').closingMinor, '899877');
  const first = companyReconciliation(state, '2026-10');
  assert.equal(first.ready, false);
  assert.equal(first.unmatchedVoucherCount, 2);
  assert.equal(first.unmatchedBankCount, 2);
  assert.equal(first.accounts[0].statementMovementMinor, '599877');
  assert.throws(() => applyCompanyOperation(state, op('wrong-match', 'bank.match', {
    bankRowId: state.bankRows[0].id, voucherId: 'partial', lineIndex: 1,
  })), { code: 'company_bank_match' });
  const matched = applyCompanyOperations(state, [
    op('receipt-link', 'bank.match', { bankRowId: state.bankRows[0].id, voucherId: 'partial', lineIndex: 0 }),
    op('fee-link', 'bank.match', { bankRowId: state.bankRows[1].id, voucherId: 'bank-fee', lineIndex: 1 }),
  ]);
  assert.equal(companyReconciliation(matched, '2026-10').ready, true);
  assert.throws(() => applyCompanyOperation(matched, op('double-match', 'bank.match', {
    bankRowId: state.bankRows[0].id, voucherId: 'partial', lineIndex: 0,
  })), { code: 'company_already_matched' });
  assert.equal(companyReconciliation(applyCompanyOperation(matched, op('unmatch', 'bank.unmatch', {
    bankRowId: state.bankRows[1].id,
  })), '2026-10').ready, false);
});

test('closing waits for audited opening, pending postings, statement reconciliation, and previous periods', () => {
  const oct = op('close-oct', 'period.close', { period: '2026-10' });
  const nov = op('close-nov', 'period.close', { period: '2026-11' });
  assert.throws(() => applyCompanyOperation(newCompany(), oct), { code: 'company_opening' });
  const starting = applyCompanyOperation(newCompany(), opening());
  assert.throws(() => applyCompanyOperation(starting, nov), { code: 'company_close_order' });
  assert.throws(() => applyCompanyOperation(starting, oct), { code: 'company_statement_missing' });
  const dirty = syntheticMonth();
  assert.throws(() => applyCompanyOperation(dirty, oct), { code: 'company_bank_unmatched' });
  const matched = applyCompanyOperations(dirty, [
    op('receipt-link', 'bank.match', { bankRowId: dirty.bankRows[0].id, voucherId: 'partial', lineIndex: 0 }),
    op('fee-link', 'bank.match', { bankRowId: dirty.bankRows[1].id, voucherId: 'bank-fee', lineIndex: 1 }),
  ]);
  const incorrect = applyCompanyOperation(matched, op('mistaken-statement', 'bank.statement', statement('2026-10', '300001', '899878')));
  assert.throws(() => applyCompanyOperation(incorrect, oct), { code: 'company_bank_discrepancy' });
  const pending = applyCompanyOperation(matched, op('pending', 'voucher.draft', data('2026-10-20', '待核对',
    [line('1122', 'debit', '1'), line('5001', 'credit', '1')])));
  assert.throws(() => applyCompanyOperation(pending, oct), { code: 'company_pending_voucher' });
  const done = applyCompanyOperations(pending, [op('void-pending', 'voucher.void', { voucherId: 'pending' }), oct]);
  assert.deepEqual(done.closedPeriods, ['2026-10']);
  assert.equal(balance(done, '2026-11', '1002').openingMinor, '899877');
  assert.throws(() => applyCompanyOperation(done, op('unmatch-after-close', 'bank.unmatch', {
    bankRowId: done.bankRows[0].id,
  })), { code: 'company_closed' });
  assert.throws(() => applyCompanyOperation(done, op('late-voucher', 'voucher.draft', data('2026-10-31', '补记',
    [line('1122', 'debit', '1'), line('5001', 'credit', '1')]))), { code: 'company_closed' });
  assert.throws(() => applyCompanyOperation(done, op('late-bank', 'bank.import', { rows: [bankRow('2026-10-21', 'late', '-1')] })),
    { code: 'company_closed' });
  assert.throws(() => applyCompanyOperation(done, op('late-statement', 'bank.statement', statement('2026-10', '0', '1'))),
    { code: 'company_closed' });
  assert.deepEqual(validateCompanyWorkspace(done), done);
});

test('new bank accounts do not retroactively change historical reconciliation', () => {
  const closed = applyCompanyOperations(newCompany(), [
    op('zero-opening', 'opening.set', { lines: [] }),
    op('empty-statement', 'bank.statement', statement('2026-10', '0', '0')),
    op('close-oct', 'period.close', { period: '2026-10' }),
    op('second-bank', 'account.add', { accountId: '1002-2', name: '第二个银行账户', kind: 'asset', bank: true }),
  ]);
  assert.equal(companyReconciliation(closed, '2026-10').accounts.length, 1);
  assert.equal(companyReconciliation(closed, '2026-11').accounts.length, 2);
  assert.throws(() => applyCompanyOperation(closed, op('close-nov', 'period.close', { period: '2026-11' })), {
    code: 'company_statement_missing',
  });
});

test('operation idempotency is key-order stable and snapshots detect changes outside history', () => {
  const first = newCompany();
  const action = opening();
  const state = applyCompanyOperation(first, action);
  const retry = { data: action.data, type: action.type, id: action.id };
  assert.strictEqual(applyCompanyOperation(state, retry), state);
  assert.throws(() => applyCompanyOperation(state, opening('432')), { code: 'company_replay_conflict' });
  assert.deepEqual(validateCompanyWorkspace(JSON.parse(JSON.stringify(state))), state);
  const modified = JSON.parse(JSON.stringify(state));
  modified.openingBalances[0].amountMinor = '0';
  assert.throws(() => validateCompanyWorkspace(modified), { code: 'company_snapshot' });
});
