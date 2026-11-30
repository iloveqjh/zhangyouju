import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyCompanyOperation, applyCompanyOperations, companyReconciliation, companyTrialBalance,
  companyVoucherReversalBlocker, createCompanyWorkspace, validateCompanyWorkspace,
} from '../src/company.mjs';

const op = (id, type, data) => ({ id, type, data });
const line = (accountId, side, amountMinor) => ({ accountId, side, amountMinor });
const voucher = (id, amountMinor, accountId = '1122') => op(id, 'voucher.draft', {
  date: '2026-10-06', summary: '合成应收业务', sourceRefs: ['合成合同-A', '合成确认单-A'],
  lines: [line(accountId, 'debit', amountMinor), line('5001', 'credit', amountMinor)],
});
const approve = (id, voucherId) => op(id, 'voucher.approve', { voucherId });
const post = (id, voucherId) => op(id, 'voucher.post', { voucherId });
const reverse = (id, date, voucherId = 'original') => op(id, 'voucher.reverse', {
  voucherId, date, reason: '  合成业务重复入账  ',
});
const statement = period => op(`${period}-statement`, 'bank.statement', {
  accountId: '1002', period, openingMinor: '0', closingMinor: '0', reference: '合成银行对账单',
});
const close = period => op(`${period}-close`, 'period.close', { period });

function postedOriginal(amountMinor = '12345') {
  const initial = createCompanyWorkspace({ id: 'demo-company', name: '合成服务公司',
    profile: { startDate: '2026-10-01', demo: true } });
  return applyCompanyOperations(initial, [op('open', 'opening.set', { lines: [] }), voucher('original', amountMinor),
    approve('original-approve', 'original'), post('original-post', 'original')]);
}

test('reversal drafts retain exact inverse lines, immutable links and original evidence through approval and posting', () => {
  const amount = '9007199254740993123456789';
  const originalBook = postedOriginal(amount);
  const [original] = originalBook.vouchers;
  assert.equal(companyVoucherReversalBlocker(originalBook, original.id), null);
  assert.equal(Object.hasOwn(original, 'reversalOf'), false);
  assert.deepEqual(validateCompanyWorkspace(originalBook), originalBook);

  const action = reverse('inverse', '2026-10-16');
  const draftBook = applyCompanyOperation(originalBook, action);
  assert.equal(companyTrialBalance(draftBook, '2026-10').totalDebitMinor, amount);
  assert.deepEqual(draftBook.vouchers[1], {
    id: 'inverse', date: '2026-10-16', summary: '对冲凭证 2026-10-0001',
    lines: [line('1122', 'credit', amount), line('5001', 'debit', amount)], sourceRefs: original.sourceRefs,
    status: 'draft', number: null, reversalOf: original.id, reversalReason: '合成业务重复入账',
  });
  assert.strictEqual(applyCompanyOperation(draftBook, action), draftBook);
  assert.throws(() => applyCompanyOperation(draftBook, post('refuse-post', 'inverse')), { code: 'company_voucher_state' });
  assert.throws(() => applyCompanyOperation(draftBook, op('change-inverse', 'voucher.update', {
    ...voucher('test', '1').data, voucherId: 'inverse',
  })), { code: 'company_reversal_locked' });
  const posted = applyCompanyOperations(draftBook, [approve('first-approve', 'inverse'),
    op('rollback-approval', 'voucher.reject', { voucherId: 'inverse' }), approve('ok-approve', 'inverse'), post('ok-post', 'inverse')]);
  assert.deepEqual(posted.vouchers[0], original);
  assert.equal(posted.vouchers[1].number, '2026-10-0002');
  const trial = companyTrialBalance(posted, '2026-10');
  assert.equal(trial.totalDebitMinor, (2n * BigInt(amount)).toString());
  assert.equal(trial.totalCreditMinor, trial.totalDebitMinor);
  assert.ok(trial.rows.every(row => row.closingMinor === '0'));
  assert.deepEqual(validateCompanyWorkspace(JSON.parse(JSON.stringify(posted))), posted);
  const tampered = structuredClone(posted);
  tampered.vouchers[1].reversalReason = '历史记录之外的改动';
  assert.throws(() => validateCompanyWorkspace(tampered), { code: 'company_snapshot' });
});

test('an open month can offset a closed month in the same year without altering the closed books', () => {
  const original = postedOriginal();
  assert.throws(() => applyCompanyOperation(original, reverse('early', '2026-10-05')), { code: 'company_reversal_date' });
  const closed = applyCompanyOperations(original, [statement('2026-10'), close('2026-10')]);
  const before = companyTrialBalance(closed, '2026-10');
  assert.throws(() => applyCompanyOperation(closed, reverse('closed', '2026-10-08')), { code: 'company_closed' });
  assert.throws(() => applyCompanyOperation(closed, reverse('next-year', '2027-01-02')), { code: 'company_reversal_year' });
  const prepared = applyCompanyOperations(closed, [reverse('new-month', '2026-11-01'), statement('2026-11')]);
  assert.throws(() => applyCompanyOperation(prepared, close('2026-11')), { code: 'company_pending_voucher' });
  const done = applyCompanyOperations(prepared, [approve('approve-month', 'new-month'), post('post-month', 'new-month'), close('2026-11')]);
  assert.deepEqual(companyTrialBalance(done, '2026-10'), before);
  assert.equal(done.vouchers[1].number, '2026-11-0001');
  const next = companyTrialBalance(done, '2026-11');
  assert.deepEqual(next.rows.find(row => row.accountId === '1122'), {
    accountId: '1122', name: '应收账款', kind: 'asset', openingMinor: '12345', debitMinor: '0', creditMinor: '12345', closingMinor: '0',
  });
  assert.equal(companyReconciliation(done, '2026-11').ready, true);
  assert.deepEqual(done.closedPeriods, ['2026-10', '2026-11']);
});

test('reversal guards require an eligible original and at most one non-void offset', () => {
  const withBank = applyCompanyOperations(postedOriginal(), [
    op('custom-account', 'account.add', { accountId: 'custom-bank', name: '自定义对公账户', kind: 'asset', bank: true }),
    voucher('bank', '100', 'custom-bank'), approve('approve-bank', 'bank'), post('post-bank', 'bank'), voucher('draft', '500'),
  ]);
  for (const [voucherId, code] of [['missing', 'company_reversal_original'], ['draft', 'company_reversal_original'], ['bank', 'company_reversal_bank']]) {
    assert.equal(companyVoucherReversalBlocker(withBank, voucherId).code, code);
    assert.throws(() => applyCompanyOperation(withBank, reverse('blocked', '2026-10-20', voucherId)), { code });
  }
  const draft = applyCompanyOperation(withBank, reverse('first', '2026-10-20'));
  assert.throws(() => applyCompanyOperation(draft, reverse('duplicate', '2026-10-20')), { code: 'company_reversal_duplicate' });
  const reissued = applyCompanyOperations(draft, [op('discard', 'voucher.void', { voucherId: 'first' }),
    reverse('replacement', '2026-10-21'), approve('approve-replacement', 'replacement'), post('post-replacement', 'replacement')]);
  assert.equal(reissued.vouchers.find(item => item.id === 'first').status, 'void');
  assert.throws(() => applyCompanyOperation(reissued, reverse('extra', '2026-10-22')), { code: 'company_reversal_duplicate' });
  assert.throws(() => applyCompanyOperation(reissued, reverse('nested', '2026-10-22', 'replacement')), { code: 'company_reversal_original' });
});
