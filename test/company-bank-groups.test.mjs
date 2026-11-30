import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyCompanyOperation, applyCompanyOperations, COMPANY_BANK_MATCH_MAX_DAYS, COMPANY_BANK_MATCH_MAX_LEGS,
  companyBankMatchDayDistance, companyReconciliation, createCompanyWorkspace, validateCompanyWorkspace,
} from '../src/company.mjs';
import { createCompanyBackup, readCompanyBackup } from '../src/company-device.mjs';

const op = (id, type, data) => ({ id, type, data });
const line = (accountId, side, amountMinor) => ({ accountId, side, amountMinor });
const bankRow = (externalId, date, amountMinor, accountId = '1002') => ({ accountId, date, externalId, amountMinor });
const rowId = (externalId, accountId = '1002') => JSON.stringify([accountId, externalId]);
const voucherLine = (voucherId, lineIndex = 0) => ({ voucherId, lineIndex });
const group = (id, bankRowIds, voucherLines, evidenceRef = '合成结算单-GROUP-A') =>
  op(id, 'bank.match-group', { bankRowIds, voucherLines, evidenceRef });
const statement = (id, period, openingMinor, closingMinor) => op(id, 'bank.statement', {
  accountId: '1002', period, openingMinor, closingMinor, reference: '合成月度对账单',
});

function fresh(operations = []) {
  const state = createCompanyWorkspace({ id: 'synthetic-bank-groups', name: '合成公司银行账本',
    profile: { startDate: '2026-10-01', demo: true } });
  return applyCompanyOperations(state, [
    op('opening', 'opening.set', { lines: [line('1002', 'debit', '10000'), line('4001', 'credit', '10000')] }),
    ...operations,
  ]);
}

function posted(id, date, amount, accountId = '1002') {
  const outgoing = amount.startsWith('-');
  const value = outgoing ? amount.slice(1) : amount;
  return [
    op(id, 'voucher.draft', { date, summary: '合成业务', lines: [
      line(accountId, outgoing ? 'credit' : 'debit', value), line(outgoing ? '5602' : '5001', outgoing ? 'debit' : 'credit', value),
    ] }),
    op(`${id}-approve`, 'voucher.approve', { voucherId: id }),
    op(`${id}-post`, 'voucher.post', { voucherId: id }),
  ];
}

test('split bank receipts with exact totals use one voucher leg and release both sides together', () => {
  const state = fresh([
    ...posted('large-voucher', '2026-10-05', '9007199254741003'),
    op('receipts', 'bank.import', { rows: [bankRow('split-a', '2026-10-06', '9007199254740993'), bankRow('split-b', '2026-10-07', '10')] }),
    statement('statement', '2026-10', '10000', '9007199254751003'),
  ]);
  const matching = group('split', [rowId('split-a'), rowId('split-b')], [voucherLine('large-voucher')], '  合成平台结算单  ');
  const matched = applyCompanyOperation(state, matching);
  assert.deepEqual(matched.bankMatchGroups, [{ ...matching.data, id: 'split', evidenceRef: '合成平台结算单' }]);
  assert.equal(matched.matches.length, 0);
  assert.equal(companyReconciliation(matched, '2026-10').ready, true);
  assert.equal(companyReconciliation(matched, '2026-10').accounts[0].statementMovementMinor, '9007199254741003');
  assert.strictEqual(applyCompanyOperation(matched, matching), matched);
  assert.throws(() => applyCompanyOperation(matched, { ...matching, data: { ...matching.data, evidenceRef: '另一编号' } }),
    { code: 'company_replay_conflict' });
  const undone = applyCompanyOperation(matched, op('undo-split', 'bank.unmatch-group', { groupId: 'split' }));
  const reconciliation = companyReconciliation(undone, '2026-10');
  assert.deepEqual(undone.bankMatchGroups, []);
  assert.equal(reconciliation.ready, false);
  assert.equal(reconciliation.unmatchedBankCount, 2);
  assert.equal(reconciliation.unmatchedVoucherCount, 1);
  assert.deepEqual(validateCompanyWorkspace(undone), undone);
});

test('group and legacy matching cannot reuse a bank row or journal leg and old backups still replay', () => {
  const before = fresh([
    ...posted('first-voucher', '2026-10-05', '600'),
    ...posted('other-voucher', '2026-10-05', '600'),
    op('rows', 'bank.import', { rows: [bankRow('first', '2026-10-05', '600'), bankRow('other', '2026-10-05', '600')] }),
  ]);
  const legacy = applyCompanyOperation(before, op('old-match', 'bank.match', { bankRowId: rowId('first'), ...voucherLine('first-voucher') }));
  assert.throws(() => applyCompanyOperation(legacy, group('new-match', [rowId('first')], [voucherLine('other-voucher')])),
    { code: 'company_already_matched' });
  assert.throws(() => applyCompanyOperation(legacy, group('new-match', [rowId('other')], [voucherLine('first-voucher')])),
    { code: 'company_already_matched' });
  const oldBackup = readCompanyBackup(createCompanyBackup({ snapshot: legacy }), 'restored-legacy');
  assert.equal(Object.hasOwn(oldBackup.snapshot, 'bankMatchGroups'), false);
  assert.deepEqual(oldBackup.snapshot.matches, legacy.matches);

  const grouped = applyCompanyOperation(before, group('new-match', [rowId('first')], [voucherLine('first-voucher')]));
  assert.throws(() => applyCompanyOperation(grouped, op('old-match', 'bank.match', { bankRowId: rowId('first'), ...voucherLine('other-voucher') })),
    { code: 'company_already_matched' });
  assert.throws(() => applyCompanyOperation(grouped, op('old-match', 'bank.match', { bankRowId: rowId('other'), ...voucherLine('first-voucher') })),
    { code: 'company_already_matched' });
  assert.throws(() => applyCompanyOperation(grouped, group('second-group', [rowId('first')], [voucherLine('first-voucher')])),
    { code: 'company_already_matched' });
});

test('groups require distinct, posted legs, matching direction and account, evidence and full date span', () => {
  const state = fresh([
    op('second-account', 'account.add', { accountId: 'other-bank', name: '其他银行', kind: 'asset', bank: true }),
    ...posted('one-voucher', '2026-10-05', '10'),
    ...posted('second-voucher', '2026-10-05', '10'),
    ...posted('other-account', '2026-10-05', '10', 'other-bank'),
    posted('draft', '2026-10-05', '10')[0],
    op('rows', 'bank.import', { rows: [bankRow('same', '2026-10-05', '10'), bankRow('offset-7', '2026-10-12', '10'),
      bankRow('offset-8', '2026-10-13', '10'), bankRow('opposite', '2026-10-05', '-10'), bankRow('different-total', '2026-10-05', '9')] }),
  ]);
  const same = rowId('same');
  const first = voucherLine('one-voucher');
  const second = voucherLine('second-voucher');
  const attempt = (rows, entries, reason, code) => assert.throws(
    () => applyCompanyOperation(state, group('invalid-group', rows, entries, reason)), { code },
  );
  attempt([], [first], '合成依据', 'company_bank_group_size');
  attempt(Array(COMPANY_BANK_MATCH_MAX_LEGS + 1).fill(same), [first], '合成依据', 'company_bank_group_size');
  attempt([same, same], [first], '合成依据', 'company_bank_group_duplicate');
  attempt([same], [first, first], '合成依据', 'company_bank_group_duplicate');
  attempt([same], [first], '  ', 'company_input');
  attempt([rowId('missing')], [first], '合成依据', 'company_bank_match');
  attempt([same], [voucherLine('draft')], '合成依据', 'company_bank_match');
  attempt([same], [voucherLine('one-voucher', -1)], '合成依据', 'company_bank_match');
  attempt([same], [voucherLine('other-account')], '合成依据', 'company_bank_group_direction');
  attempt([rowId('opposite')], [first], '合成依据', 'company_bank_group_direction');
  attempt([rowId('different-total')], [first], '合成依据', 'company_bank_group_total');
  attempt([rowId('offset-8')], [first], '合成依据', 'company_bank_group_dates');
  assert.equal(companyBankMatchDayDistance('2026-11-01', '2026-10-25'), COMPANY_BANK_MATCH_MAX_DAYS);
  const atLimit = applyCompanyOperation(state, group('cross-date', [rowId('offset-7')], [first]));
  assert.equal(atLimit.bankMatchGroups.length, 1);
  const manyToMany = applyCompanyOperation(state, group('many-to-many', [same, rowId('offset-7')], [first, second]));
  assert.equal(manyToMany.bankMatchGroups[0].bankRowIds.length, 2);
  assert.equal(manyToMany.bankMatchGroups[0].voucherLines.length, 2);
  assert.deepEqual(validateCompanyWorkspace(manyToMany), manyToMany);
  assert.equal(Object.hasOwn(state, 'bankMatchGroups'), false);
});

test('cross-month groups explain timing separately and lock as soon as an affected period closes', () => {
  const state = fresh([
    ...posted('combined-a', '2026-10-29', '25000'),
    ...posted('combined-b', '2026-10-30', '15000'),
    ...posted('later-booked-payout', '2026-11-01', '-123'),
    op('bank-rows', 'bank.import', { rows: [bankRow('combined', '2026-11-03', '40000'), bankRow('bank-payout', '2026-10-31', '-123')] }),
    statement('oct-statement', '2026-10', '10000', '9877'),
    statement('nov-statement', '2026-11', '9877', '49877'),
  ]);
  const closeOct = op('close-oct', 'period.close', { period: '2026-10' });
  const closeNov = op('close-nov', 'period.close', { period: '2026-11' });
  assert.throws(() => applyCompanyOperation(state, closeOct), { code: 'company_bank_unmatched' });
  const matched = applyCompanyOperations(state, [
    group('combined-match', [rowId('combined')], [voucherLine('combined-a'), voucherLine('combined-b')]),
    group('bank-first-match', [rowId('bank-payout')], [voucherLine('later-booked-payout')]),
  ]);
  const oct = companyReconciliation(matched, '2026-10');
  const nov = companyReconciliation(matched, '2026-11');
  assert.equal(oct.ready, true);
  assert.equal(oct.accounts[0].bookClosingMinor, '50000');
  assert.equal(oct.accounts[0].statement.closingMinor, '9877');
  assert.equal(oct.accounts[0].timingOpeningMinor, '0');
  assert.equal(oct.accounts[0].timingClosingMinor, '40123');
  assert.equal(oct.accounts[0].adjustedClosingDifferenceMinor, '0');
  assert.deepEqual(oct.accounts[0].timingGroups.map(item => [item.id, item.closingMinor]), [
    ['combined-match', '40000'], ['bank-first-match', '123'],
  ]);
  assert.equal(nov.ready, true);
  assert.equal(nov.accounts[0].timingOpeningMinor, '40123');
  assert.equal(nov.accounts[0].timingClosingMinor, '0');
  assert.equal(nov.accounts[0].statementContinuous, true);

  const wrongStatement = applyCompanyOperation(matched, statement('wrong-statement', '2026-10', '10000', '9876'));
  assert.equal(companyReconciliation(wrongStatement, '2026-10').accounts[0].statementMovementBalanced, false);
  assert.throws(() => applyCompanyOperation(wrongStatement, closeOct), { code: 'company_bank_discrepancy' });
  const octoberClosed = applyCompanyOperation(matched, closeOct);
  assert.throws(() => applyCompanyOperation(octoberClosed, op('undo', 'bank.unmatch-group', { groupId: 'combined-match' })),
    { code: 'company_closed' });
  assert.throws(() => applyCompanyOperation(octoberClosed, group('extra', [rowId('bank-payout')], [voucherLine('later-booked-payout')])),
    { code: 'company_closed' });
  const bothClosed = applyCompanyOperation(octoberClosed, closeNov);
  assert.deepEqual(bothClosed.closedPeriods, ['2026-10', '2026-11']);
  const backup = createCompanyBackup({ snapshot: bothClosed });
  const backupCopy = JSON.parse(JSON.stringify(backup));
  const restored = readCompanyBackup(backupCopy, 'restored-groups');
  assert.deepEqual(restored.snapshot.bankMatchGroups, bothClosed.bankMatchGroups);
  assert.deepEqual(companyReconciliation(restored.snapshot, '2026-10'), oct);
  backupCopy.snapshot.bankMatchGroups[0].evidenceRef = '未经记录的修改';
  assert.throws(() => readCompanyBackup(backupCopy, 'bad-copy'), { code: 'company_snapshot' });
});
