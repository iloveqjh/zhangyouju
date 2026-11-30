import assert from 'node:assert/strict';
import test from 'node:test';
import { appendCompanyOperations, newCompanyDevice } from '../src/company-device.mjs';
import { compileCompanyPeriodReview } from '../src/company-period-review.mjs';

const bank = '1002';
const bankId = externalId => JSON.stringify([bank, externalId]);
const dr = (accountId, amountMinor) => ({ accountId, side: 'debit', amountMinor });
const cr = (accountId, amountMinor) => ({ accountId, side: 'credit', amountMinor });
const entry = (id, date, summary, lines) => [
  { id, type: 'voucher.draft', data: { date, summary, lines, sourceRefs: ['SOURCE-' + id] } },
  { id: id + '-approval', type: 'voucher.approve', data: { voucherId: id } },
  { id: id + '-post', type: 'voucher.post', data: { voucherId: id } },
];

test('company review package traces cross-month settlement and excludes unrelated adjacent activity', () => {
  const original = newCompanyDevice({ id: 'demo-monthly', name: 'Synthetic firm', profile: {
    startDate: '2026-10-01', demo: true, creditCode: 'SYNTHETIC000000000', vatPeriod: 'monthly',
  } });
  const record = appendCompanyOperations(original, [
    { id: 'opening', type: 'opening.set', data: { lines: [] } },
    ...entry('selected-income', '2026-10-31', 'October cash entry', [dr(bank, '10000'), cr('5001', '10000')]),
    ...entry('separate-november', '2026-11-03', 'November private entry', [dr('1001', '5000'), cr('5001', '5000')]),
    { id: 'bank', type: 'bank.import', data: { rows: [
      { accountId: bank, date: '2026-11-02', externalId: 'NOV-SETTLEMENT', amountMinor: '10000', description: 'October collection' },
      { accountId: bank, date: '2026-11-03', externalId: 'NOV-UNRELATED', amountMinor: '5000', description: 'Unrelated' },
    ] } },
    { id: 'october-statement', type: 'bank.statement', data: { accountId: bank, period: '2026-10',
      openingMinor: '0', closingMinor: '0', reference: 'OCT-STATEMENT' } },
    { id: 'settlement', type: 'bank.match-group', data: { bankRowIds: [bankId('NOV-SETTLEMENT')],
      voucherLines: [{ voucherId: 'selected-income', lineIndex: 0 }], evidenceRef: 'EVIDENCE-01' } },
    { id: 'close-october', type: 'period.close', data: { period: '2026-10' } },
  ]);
  const review = compileCompanyPeriodReview({ ...record, sequence: 31 }, '2026-10');
  assert.equal(review.status, 'closed');
  assert.equal(review.deviceSequence, 31);
  assert.equal(review.checks.every(check => check.passed), true);
  assert.deepEqual(review.vouchers.map(voucher => voucher.id), ['selected-income']);
  assert.deepEqual(review.bank.rows.map(row => row.externalId), ['NOV-SETTLEMENT']);
  assert.equal(review.bank.groups[0].evidenceRef, 'EVIDENCE-01');
  assert.equal(review.bank.reconciliation.accounts[0].timingClosingMinor, '10000');
  assert.equal(review.cashMovement.monthly.netMinor, '10000');
  assert.equal(Object.hasOwn(review.cashMovement.yearToDate, 'entries'), false);
  assert.equal(review.periodEvents[0].id, 'close-october');
  assert.doesNotMatch(JSON.stringify(review), /SYNTHETIC000000000|NOV-UNRELATED|separate-november/);
  review.bank.rows[0].description = 'only changed copy';
  assert.equal(record.snapshot.bankRows[0].description, 'October collection');

  const november = compileCompanyPeriodReview(record, '2026-11');
  assert.equal(november.status, 'open');
  assert.deepEqual(november.bank.adjacentEvidenceVouchers.map(voucher => voucher.id), ['selected-income']);
  assert.deepEqual(november.vouchers.map(voucher => voucher.id), ['separate-november']);
  assert.equal(november.checks.find(check => check.code === 'company_statement_missing').passed, false);
});
