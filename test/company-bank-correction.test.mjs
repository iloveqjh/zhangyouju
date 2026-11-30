import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyCompanyOperation, applyCompanyOperations, companyBankRowCorrectionHistory, companyReconciliation,
  createCompanyWorkspace, validateCompanyWorkspace } from '../src/company.mjs';
import { createCompanyBackup, readCompanyBackup } from '../src/company-device.mjs';

const op = (id, type, data) => ({ id, type, data });
const line = (accountId, side, amountMinor) => ({ accountId, side, amountMinor });
const rowId = JSON.stringify(['1002', 'DEMO-CORRECT-001']);
const source = { filename: '银行流水.xlsx', sheet: '10月', line: 27 };
const original = { accountId: '1002', externalId: 'DEMO-CORRECT-001', date: '2026-10-05', amountMinor: '50000',
  description: '合成银行导出', source };

function workspace(operations = []) {
  return applyCompanyOperations(createCompanyWorkspace({ id: 'synthetic-bank-correction', name: '合成流水更正',
    profile: { startDate: '2026-10-01', demo: true } }), [
    op('opening', 'opening.set', { lines: [line('1002', 'debit', '100000'), line('4001', 'credit', '100000')] }),
    op('initial-import', 'bank.import', { rows: [original] }), ...operations,
  ]);
}

function correction(id, overrides = {}) {
  return op(id, 'bank.correct', { bankRowId: rowId, date: '2026-10-06', amountMinor: '60000',
    description: ' 更正后摘要 ', reason: ' 补核原合成对账单 ', evidenceRef: ' DEMO-REVISED-BANK ', ...overrides });
}

function matchedBook(grouped) {
  const book = workspace([
    op('receipt', 'voucher.draft', { date: original.date, summary: '合成凭证', lines: [
      line('1002', 'debit', original.amountMinor), line('1122', 'credit', original.amountMinor),
    ] }),
    op('approve', 'voucher.approve', { voucherId: 'receipt' }), op('post', 'voucher.post', { voucherId: 'receipt' }),
    op('statement', 'bank.statement', { accountId: '1002', period: '2026-10', openingMinor: '100000', closingMinor: '150000',
      reference: 'DEMO-STATEMENT' }),
  ]);
  const leg = { voucherId: 'receipt', lineIndex: 0 };
  return applyCompanyOperation(book, grouped
    ? op('match', 'bank.match-group', { bankRowIds: [rowId], voucherLines: [leg], evidenceRef: 'DEMO-GROUP' })
    : op('match', 'bank.match', { bankRowId: rowId, ...leg }));
}

test('bank correction preserves immutable import provenance and exposes exact before-and-after evidence', () => {
  const old = workspace();
  assert.deepEqual(companyBankRowCorrectionHistory(old, rowId), []);
  assert.deepEqual(companyBankRowCorrectionHistory(old, 'unknown'), []);
  const first = correction('correct-one', { amountMinor: '90071992547410031' });
  const updated = applyCompanyOperation(old, first);
  const second = correction('correct-two', { amountMinor: '-90071992547410031', date: '2026-10-10', description: '',
    reason: '重新辨认银行收付方向', evidenceRef: 'DEMO-FINAL-BANK' });
  const final = applyCompanyOperation(updated, second);
  assert.deepEqual(old.bankRows[0], { id: rowId, ...original });
  assert.deepEqual(final.bankRows[0], { ...old.bankRows[0], date: '2026-10-10', amountMinor: '-90071992547410031', description: '' });
  const expectedFirst = { date: '2026-10-06', amountMinor: '90071992547410031', description: '更正后摘要', source };
  const expectedFinal = { date: '2026-10-10', amountMinor: '-90071992547410031', description: '', source };
  assert.deepEqual(companyBankRowCorrectionHistory(final, rowId), [
    { id: 'correct-one', reason: '补核原合成对账单', evidenceRef: 'DEMO-REVISED-BANK',
      before: { date: original.date, amountMinor: original.amountMinor, description: original.description, source }, after: expectedFirst },
    { id: 'correct-two', reason: '重新辨认银行收付方向', evidenceRef: 'DEMO-FINAL-BANK', before: expectedFirst, after: expectedFinal },
  ]);
  assert.equal(companyReconciliation(final, '2026-10').accounts[0].statementMovementMinor, '-90071992547410031');
  assert.strictEqual(applyCompanyOperation(final, second), final);
  const repeatedImport = { ...original, ...expectedFinal, source: { filename: '同一个更正文件.csv', line: 28 } };
  assert.strictEqual(applyCompanyOperation(final, op('known-reimport', 'bank.import', { rows: [repeatedImport] })), final);
  assert.throws(() => applyCompanyOperation(final, op('original-reimport', 'bank.import', { rows: [original] })),
    { code: 'company_bank_conflict' });

  const backup = JSON.parse(JSON.stringify(createCompanyBackup({ snapshot: final })));
  const recovered = readCompanyBackup(backup, 'correction-backup');
  assert.deepEqual(companyBankRowCorrectionHistory(recovered.snapshot, rowId), companyBankRowCorrectionHistory(final, rowId));
  assert.deepEqual(validateCompanyWorkspace(old), old);
  backup.snapshot.bankRows[0].amountMinor = '1';
  assert.throws(() => readCompanyBackup(backup, 'invalid-backup'), { code: 'company_snapshot' });
});

test('bank correction requires an open same-month valid row and nonblank reason and evidence', () => {
  const active = workspace();
  const reject = (overrides, code) => assert.throws(() => applyCompanyOperation(active, correction('bad-operation', overrides)), { code });
  reject({ bankRowId: 'wrong-id' }, 'company_bank_row_missing');
  reject({ date: '2026-10-32' }, 'company_date');
  reject({ date: '2026-11-01' }, 'company_bank_correction_period');
  reject({ amountMinor: '0' }, 'company_amount');
  reject({ amountMinor: '60000.01' }, 'company_amount');
  reject({ amountMinor: '060000' }, 'company_amount');
  reject({ reason: '  ' }, 'company_input');
  reject({ evidenceRef: '  ' }, 'company_input');
  reject({ source: { filename: 'new.csv', line: 2 } }, 'company_input');
  assert.throws(() => applyCompanyOperation(active, correction('forbidden-account', { accountId: '1001' })), { code: 'company_input' });
  const closed = applyCompanyOperation(matchedBook(false), op('close', 'period.close', { period: '2026-10' }));
  assert.throws(() => applyCompanyOperation(closed, correction('locked-change')), { code: 'company_closed' });
});

test('regular and group matches must be explicitly undone before correction', () => {
  for (const grouped of [false, true]) {
    const matched = matchedBook(grouped);
    assert.equal(companyReconciliation(matched, '2026-10').ready, true);
    assert.throws(() => applyCompanyOperation(matched, correction('blocked')), { code: 'company_bank_correction_matched' });
    const undone = applyCompanyOperation(matched, grouped
      ? op('unmatch', 'bank.unmatch-group', { groupId: 'match' }) : op('unmatch', 'bank.unmatch', { bankRowId: rowId }));
    const corrected = applyCompanyOperation(undone, correction('allowed'));
    assert.equal(corrected.bankRows[0].amountMinor, '60000');
    assert.equal(corrected.vouchers[0].lines[0].amountMinor, '50000');
    assert.equal(companyReconciliation(corrected, '2026-10').ready, false);
    assert.deepEqual(validateCompanyWorkspace(corrected), corrected);
  }
});
