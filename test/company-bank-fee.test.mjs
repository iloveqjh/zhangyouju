import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyCompanyOperation, applyCompanyOperations, companyBankGroupVoucherLines, companyReconciliation,
  companyTrialBalance, createCompanyWorkspace, validateCompanyWorkspace } from '../src/company.mjs';
import { createCompanyBackup, readCompanyBackup } from '../src/company-device.mjs';

const op = (id, type, data) => ({ id, type, data });
const line = (accountId, side, amountMinor) => ({ accountId, side, amountMinor });
const bankRow = (externalId, date, amountMinor) => ({ accountId: '1002', date, externalId, amountMinor });
const rowId = externalId => JSON.stringify(['1002', externalId]);
const voucherLine = (voucherId, lineIndex = 0) => ({ voucherId, lineIndex });
const statement = (id, period, openingMinor, closingMinor) => op(id, 'bank.statement', {
  accountId: '1002', period, openingMinor, closingMinor, reference: 'DEMO-STATEMENT',
});

function fresh(operations = []) {
  const state = createCompanyWorkspace({ id: 'synthetic-bank-fees', name: '合成公司银行手续费',
    profile: { startDate: '2026-10-01', demo: true } });
  return applyCompanyOperations(state, [
    op('opening', 'opening.set', { lines: [line('1002', 'debit', '100000'), line('4001', 'credit', '100000')] }),
    ...operations,
  ]);
}

function posted(id, date, lines, sourceRefs = []) {
  return [op(id, 'voucher.draft', { date, summary: '合成原始凭证', lines, sourceRefs }),
    op(`${id}-approve`, 'voucher.approve', { voucherId: id }),
    op(`${id}-post`, 'voucher.post', { voucherId: id })];
}

function receipt(id, date, amount) {
  return posted(id, date, [line('1002', 'debit', amount), line('1122', 'credit', amount)]);
}

function payment(id, date, amount) {
  return posted(id, date, [line('1002', 'credit', amount), line('2202', 'debit', amount)]);
}

function feeVoucher(id, date, amount, bankAccount = '1002', feeAccount = '5603') {
  return posted(id, date, [line(feeAccount, 'debit', amount), line(bankAccount, 'credit', amount)], ['DEMO-FEE-DETAIL']);
}

function feeMatch(id, rows, entries, feeLine, feeEvidenceRef = 'DEMO-FEE-DETAIL') {
  return op(id, 'bank.match-fee', { bankRowIds: rows.map(rowId), voucherLines: entries, feeLine,
    evidenceRef: 'DEMO-SETTLEMENT', feeEvidenceRef });
}

test('net receipts match a separately posted fee exactly beyond Number safe integers', () => {
  const date = '2026-10-05';
  const state = fresh([
    ...receipt('gross', date, '9007199254741003'),
    ...feeVoucher('fee', date, '417'),
    op('bank-rows', 'bank.import', { rows: [bankRow('net-receipt', date, '9007199254740586')] }),
    statement('statement', '2026-10', '100000', '9007199254840586'),
  ]);
  const conversion = feeMatch('match', ['net-receipt'], [voucherLine('gross')], voucherLine('fee', 1), '  DEMO-FEE-DETAIL  ');
  assert.throws(() => applyCompanyOperation(state, { ...conversion, type: 'bank.match-group' }), { code: 'company_input' });
  assert.equal(companyReconciliation(state, '2026-10').unmatchedVoucherCount, 2);
  const matched = applyCompanyOperation(state, conversion);
  const [group] = matched.bankMatchGroups;
  assert.deepEqual(group, { id: 'match', ...conversion.data, feeEvidenceRef: 'DEMO-FEE-DETAIL' });
  assert.deepEqual(companyBankGroupVoucherLines(group), [voucherLine('gross'), voucherLine('fee', 1)]);
  assert.equal(companyReconciliation(matched, '2026-10').ready, true);
  assert.equal(companyTrialBalance(matched, '2026-10').rows.find(row => row.accountId === '5603').closingMinor, '417');
  assert.strictEqual(applyCompanyOperation(matched, conversion), matched);

  const restored = readCompanyBackup(JSON.parse(JSON.stringify(createCompanyBackup({ snapshot: matched }))), 'fee-copy');
  assert.deepEqual(restored.snapshot.bankMatchGroups, matched.bankMatchGroups);
  assert.equal(companyReconciliation(restored.snapshot, '2026-10').ready, true);
  const undone = applyCompanyOperation(matched, op('unmatch', 'bank.unmatch-group', { groupId: 'match' }));
  assert.equal(companyReconciliation(undone, '2026-10').unmatchedVoucherCount, 2);
  assert.deepEqual(validateCompanyWorkspace(undone), undone);
});

test('multi-row outgoing settlement reconciles signed payments plus extra debit', () => {
  const date = '2026-10-05';
  const state = fresh([
    ...payment('pay-one', date, '15000'),
    ...payment('pay-two', date, '8000'),
    ...feeVoucher('fee', date, '50'),
    op('bank-rows', 'bank.import', { rows: [bankRow('settlement-one', date, '-18000'), bankRow('settlement-two', date, '-5050')] }),
    statement('statement', '2026-10', '100000', '76950'),
  ]);
  const operation = feeMatch('with-fee', ['settlement-one', 'settlement-two'], [voucherLine('pay-one'), voucherLine('pay-two')], voucherLine('fee', 1));
  const matched = applyCompanyOperation(state, operation);
  const reconciliation = companyReconciliation(matched, '2026-10');
  assert.equal(reconciliation.ready, true);
  assert.equal(reconciliation.accounts[0].bookClosingMinor, '76950');
  assert.equal(reconciliation.accounts[0].statementMovementMinor, '-23050');
});

test('fee voucher needs independent valid legs, exact attached evidence and unused occupancy', () => {
  const date = '2026-10-05';
  const state = fresh([
    op('other-bank-account', 'account.add', { accountId: 'other-bank', name: '其他银行', kind: 'asset', bank: true }),
    ...receipt('gross', date, '1000'),
    ...feeVoucher('fee', date, '41'),
    ...feeVoucher('wrong-amount', date, '42'),
    ...feeVoucher('wrong-account', date, '41', 'other-bank'),
    ...feeVoucher('wrong-category', date, '41', '1002', '1122'),
    feeVoucher('unposted-fee', date, '41')[0],
    op('bank-rows', 'bank.import', { rows: [bankRow('net', date, '959'), bankRow('separate-fee', date, '-41')] }),
  ]);
  const standard = id => feeMatch('with-fee', ['net'], [voucherLine('gross')], voucherLine(id, 1));
  assert.throws(() => applyCompanyOperation(state, standard('wrong-amount')), { code: 'company_bank_group_total' });
  assert.throws(() => applyCompanyOperation(state, standard('wrong-account')), { code: 'company_bank_group_direction' });
  assert.throws(() => applyCompanyOperation(state, standard('wrong-category')), { code: 'company_bank_fee_voucher' });
  assert.throws(() => applyCompanyOperation(state, standard('unposted-fee')), { code: 'company_bank_match' });
  const { data } = standard('fee');
  assert.throws(() => applyCompanyOperation(state, { ...standard('fee'), data: { ...data, feeEvidenceRef: 'UNKNOWN' } }),
    { code: 'company_bank_fee_evidence' });
  assert.throws(() => applyCompanyOperation(state, { ...standard('fee'), data: { ...data, feeEvidenceRef: ' ' } }),
    { code: 'company_input' });
  const reused = feeMatch('with-fee', ['separate-fee'], [voucherLine('fee', 1)], voucherLine('fee', 1));
  assert.throws(() => applyCompanyOperation(state, reused), { code: 'company_bank_group_duplicate' });
  const exactFee = op('separate-match', 'bank.match', { bankRowId: rowId('separate-fee'), ...voucherLine('fee', 1) });
  const alreadyMatched = applyCompanyOperation(state, exactFee);
  assert.throws(() => applyCompanyOperation(alreadyMatched, standard('fee')), { code: 'company_already_matched' });
  const withFee = applyCompanyOperation(state, standard('fee'));
  assert.throws(() => applyCompanyOperation(withFee, exactFee), { code: 'company_already_matched' });
});

test('closing the fee-only period locks the entire group and carries the bank timing difference', () => {
  const state = fresh([
    ...feeVoucher('separate-fee', '2026-10-31', '41'),
    ...receipt('gross', '2026-11-01', '1000'),
    op('bank-rows', 'bank.import', { rows: [bankRow('net', '2026-11-01', '959')] }),
    statement('october', '2026-10', '100000', '100000'),
    statement('november', '2026-11', '100000', '100959'),
  ]);
  const matched = applyCompanyOperation(state, feeMatch('cross-period', ['net'], [voucherLine('gross')], voucherLine('separate-fee', 1)));
  assert.equal(companyReconciliation(matched, '2026-10').accounts[0].timingClosingMinor, '-41');
  assert.equal(companyReconciliation(matched, '2026-11').accounts[0].timingOpeningMinor, '-41');
  const closed = applyCompanyOperation(matched, op('close-oct', 'period.close', { period: '2026-10' }));
  assert.throws(() => applyCompanyOperation(closed, op('undo', 'bank.unmatch-group', { groupId: 'cross-period' })),
    { code: 'company_closed' });
  const completed = applyCompanyOperation(closed, op('close-nov', 'period.close', { period: '2026-11' }));
  assert.deepEqual(completed.closedPeriods, ['2026-10', '2026-11']);
  assert.deepEqual(validateCompanyWorkspace(completed), completed);
});

test('mapped imports preserve original file and physical row through replay without mutating duplicates', () => {
  const initial = fresh();
  const source = { filename: '公司银行流水.xlsx', sheet: '十一月', line: 1048576 };
  const first = bankRow('legacy-transaction', '2026-11-01', '20');
  const second = { ...bankRow('mapped-transaction', '2026-11-02', '-10'), source };
  const imported = applyCompanyOperation(initial, op('bank-rows', 'bank.import', { rows: [first, second] }));
  assert.equal(Object.hasOwn(imported.bankRows[0], 'source'), false);
  assert.deepEqual(imported.bankRows[1].source, source);
  const copy = { ...second, source: { filename: '同一流水.csv', line: 4 } };
  const deduped = applyCompanyOperation(imported, op('new-file', 'bank.import', { rows: [copy] }));
  assert.strictEqual(deduped, imported);
  assert.deepEqual(validateCompanyWorkspace(deduped), imported);
  for (const badSource of [{ ...source, filename: '..\\财务.xlsx' }, { ...source, line: 1048577 }, { ...source, line: 0 }]) {
    const rows = [{ ...bankRow('reserved', '2026-11-03', '5'), source: badSource }];
    assert.throws(() => applyCompanyOperation(imported, op('bad-source', 'bank.import', { rows })), { code: 'company_bank_source' });
  }
});
