import test from 'node:test';
import assert from 'node:assert/strict';
import { activeVatFacts, appendCompanyOperations, appendVatFact, clearVatFormConfirmation, COMPANY_VAT_NATIONAL_FORM, createCompanyBackup, newCompanyDevice,
  readCompanyBackup, saveVatReview, vatEvidenceIssues, voidVatFact } from '../src/company-device.mjs';
import { compileCompanyPeriodReview } from '../src/company-period-review.mjs';

function company(accountingStandard = 'small-enterprise', demo = true) {
  const record = newCompanyDevice({ id: 'paper-company', name: '合成公司', profile: {
    demo, confirmed: true, creditCode: 'SYNTHETIC000000000', region: 'guangdong', startDate: '2026-10-01',
    vatStatus: 'small-scale', vatPeriod: 'monthly', accountingStandard,
  } });
  return appendCompanyOperations(record, [
    { id: 'opening', type: 'opening.set', data: { lines: [] } },
    { id: 'sale', type: 'voucher.draft', data: { date: '2026-10-05', summary: '合成现金服务收入', lines: [
      { accountId: '1001', side: 'debit', amountMinor: '1000000' },
      { accountId: '5001', side: 'credit', amountMinor: '1000000' },
    ] } },
    { id: 'approve', type: 'voucher.approve', data: { voucherId: 'sale' } },
    { id: 'post', type: 'voucher.post', data: { voucherId: 'sale' } },
    { id: 'statement', type: 'bank.statement', data: { accountId: '1002', period: '2026-10',
      openingMinor: '0', closingMinor: '0', reference: 'DEMO-STATEMENT' } },
    { id: 'close', type: 'period.close', data: { period: '2026-10' } },
  ]);
}

const sale = { id: 'sale-fact', voucherId: 'sale', occurredOn: '2026-10-05', amountMinor: '1000000',
  gross: false, invoice: 'ordinary', evidenceId: 'SYNTHETIC-001' };
const review = { rate: '7', confirmed: true, official: { salesMinor: '1000000' } };

test('already-confirmed company can finish accounting standard setup and save VAT review after restoring an older backup', () => {
  const original = appendVatFact(company('unconfirmed'), sale);
  const restored = readCompanyBackup(createCompanyBackup(original), 'company-awaiting-standard');
  assert.throws(() => saveVatReview(restored, '2026-10', review), /确认公司资料/);
  const confirm = { id: 'confirm-standard', type: 'profile.confirm-standard', data: { accountingStandard: 'small-enterprise' } };
  assert.throws(() => appendCompanyOperations(restored, [{ ...confirm, data: { ...confirm.data, vatPeriod: 'quarterly' } }]), /不支持的字段/);
  const confirmed = appendCompanyOperations(restored, [confirm]);
  assert.deepEqual(confirmed.snapshot.profile, { ...restored.snapshot.profile, accountingStandard: 'small-enterprise' });
  assert.throws(() => appendCompanyOperations(confirmed, [{ ...confirm, id: 'confirm-standard-again' }]), /会计制度/);
  const reviewed = saveVatReview(confirmed, '2026-10', review);
  assert.deepEqual(readCompanyBackup(createCompanyBackup(reviewed), 'replayed').vatReviews['2026-10'], review);
});

test('real profile must confirm the national VAT form, while legacy review inputs restore intact', () => {
  const period = '2026-10';
  const record = appendVatFact(company('small-enterprise', false), sale);
  const backup = { ...createCompanyBackup(record), vatReviews: { [period]: review } };
  const restored = readCompanyBackup(backup, 'company-form-check');
  assert.deepEqual(restored.vatReviews[period], review);
  assert.deepEqual(compileCompanyPeriodReview(restored, period).vat, {
    filingPeriod: period, filingCycle: 'monthly', reviewSaved: false, formConfirmationNeeded: true,
    facts: [sale].map(fact => ({ ...fact, treatment: 'standard-service' })), evidenceIssues: [],
  });
  assert.throws(() => saveVatReview(restored, period, review), /核对本期申报表/);
  assert.throws(() => saveVatReview(restored, period, { ...review, vatForm: 'unknown' }), /核对本期申报表/);
  assert.throws(() => saveVatReview(restored, period, { ...review, vatForm: 'pilot' }), /尚不支持试点新版/);
  const approved = saveVatReview(restored, period, { ...review, vatForm: COMPANY_VAT_NATIONAL_FORM });
  const copy = readCompanyBackup(createCompanyBackup(approved), 'company-confirmed-form');
  assert.deepEqual(copy.vatReviews[period], approved.vatReviews[period]);
  const { reviewSaved, vatForm } = compileCompanyPeriodReview(copy, period).vat;
  assert.deepEqual({ reviewSaved, vatForm }, { reviewSaved: true, vatForm: COMPANY_VAT_NATIONAL_FORM });
  assert.deepEqual(clearVatFormConfirmation(approved, period).vatReviews[period], review);
});

test('company tax facts need local posted evidence and invalidate the corresponding saved review on correction', () => {
  const initial = company();
  assert.throws(() => appendVatFact(initial, { ...sale, voucherId: 'another-company' }), /本公司/);
  assert.throws(() => saveVatReview(initial, '2026-10', review), /销售明细/);
  assert.throws(() => saveVatReview(initial, '2026-10', { ...review, official: {}, zeroConfirmed: true }), /收入分录/);
  const record = saveVatReview(appendVatFact(initial, sale), '2026-10', review);
  assert.deepEqual(record.vatReviews['2026-10'], review);
  assert.throws(() => appendVatFact(record, { ...sale, id: 'duplicate' }), /避免重复/);
  const voided = voidVatFact(record, { factId: sale.id, reason: '更正原始口径' });
  assert.equal(voided.vatReviews['2026-10'], undefined);
  assert.equal(activeVatFacts(voided).length, 0);
  assert.equal(voided.vatFacts.length, 1);
  assert.throws(() => voidVatFact(voided, { factId: sale.id, reason: '再次作废' }), /有效的销售事实/);
});

test('company backup replays posted evidence and restores corrected facts and review into an isolated copy', () => {
  const previous = appendVatFact(company(), sale);
  const record = saveVatReview(appendVatFact(voidVatFact(previous, { factId: sale.id, reason: '编号不变，纠正金额' }),
    { ...sale, id: 'replacement', amountMinor: '999999' }), '2026-10', review);
  const backup = createCompanyBackup(record);
  const copy = readCompanyBackup(backup, 'copy-company');
  assert.equal(record.snapshot.id, 'paper-company');
  assert.equal(copy.snapshot.id, 'copy-company');
  assert.deepEqual(copy.vatFacts, record.vatFacts);
  assert.deepEqual(copy.voidedVatFacts, record.voidedVatFacts);
  assert.deepEqual(copy.vatReviews, record.vatReviews);
  assert.deepEqual(activeVatFacts(copy).map(fact => fact.id), ['replacement']);
  assert.throws(() => readCompanyBackup({ ...backup, voidedVatFacts: [{ factId: 'missing', reason: '缺原单' }] }, 'bad-copy'));
  const legacy = { ...backup, vatFacts: [sale], voidedVatFacts: undefined, vatReviews: undefined };
  assert.deepEqual(activeVatFacts(readCompanyBackup(legacy, 'legacy-copy')).map(fact => fact.id), [sale.id]);
});

test('company backup preserves correction order and does not reclassify an unsupported tax treatment', () => {
  let record = appendVatFact(company(), sale);
  record = appendVatFact(record, { ...sale, id: 'later', evidenceId: 'SYNTHETIC-002' });
  record = voidVatFact(record, { factId: 'later', reason: '先更正第二条' });
  record = voidVatFact(record, { factId: sale.id, reason: '再更正第一条' });
  record = appendVatFact(record, { ...sale, id: 'replacement' });
  const backup = createCompanyBackup(record);
  const restored = readCompanyBackup(backup, 'corrected-copy');
  assert.deepEqual(restored.voidedVatFacts, record.voidedVatFacts);
  assert.deepEqual(activeVatFacts(restored), activeVatFacts(record));
  const unsupported = { ...backup,
    vatFacts: backup.vatFacts.map(fact => fact.id === 'replacement' ? { ...fact, treatment: 'differential' } : fact) };
  assert.throws(() => readCompanyBackup(unsupported, 'unsupported-copy'), /计税口径/);
});

test('posting a later reversal invalidates the original tax period and restores the evidence as review pending', () => {
  const original = saveVatReview(appendVatFact(company(), sale), '2026-10', review);
  const pending = appendCompanyOperations(original, [
    { id: 'reverse', type: 'voucher.reverse', data: { voucherId: 'sale', date: '2026-11-01', reason: '更正合成现金凭证' } },
    { id: 'review-reversal', type: 'voucher.approve', data: { voucherId: 'reverse' } },
  ]);
  assert.deepEqual(pending.vatReviews['2026-10'], review);
  assert.deepEqual(vatEvidenceIssues(pending, ['2026-10']), []);
  const operation = { id: 'post-reversal', type: 'voucher.post', data: { voucherId: 'reverse' } };
  const posted = appendCompanyOperations(pending, [operation]);
  assert.equal(posted.vatReviews['2026-10'], undefined);
  assert.deepEqual(vatEvidenceIssues(posted, ['2026-11']), []);
  assert.equal(vatEvidenceIssues(posted, ['2026-10'])[0].reversal, '2026-11-0001');
  assert.throws(() => saveVatReview(posted, '2026-10', review), /关联凭证已对冲/);
  for (const voucherId of ['sale', 'reverse']) {
    assert.throws(() => appendVatFact(posted, { ...sale, id: 'new-fact', evidenceId: 'NEW-001', voucherId }), /未被对冲的业务凭证/);
  }
  assert.deepEqual(appendCompanyOperations(posted, [operation]), posted);
  const backup = createCompanyBackup(posted);
  const copy = readCompanyBackup(backup, 'reversed-copy');
  assert.deepEqual(activeVatFacts(copy), activeVatFacts(original));
  assert.equal(vatEvidenceIssues(copy, ['2026-10'])[0].number, '2026-10-0001');
  assert.throws(() => readCompanyBackup({ ...backup, vatReviews: original.vatReviews }, 'stale-copy'), /关联凭证已对冲/);
});
