import assert from 'node:assert/strict';
import test from 'node:test';
import { compareSmallScaleVatDraft, prepareSmallScaleVatDraft, smallScaleVatPeriodMonths } from '../src/company-tax.mjs';

function sale(overrides = {}) {
  return {
    id: 'sale-1',
    occurredOn: '2026-10-06',
    amountMinor: '8080000',
    gross: true,
    invoice: 'ordinary',
    treatment: 'standard-service',
    evidenceId: 'voucher-1',
    ...overrides,
  };
}

function draft(overrides = {}) {
  return prepareSmallScaleVatDraft({
    period: '2026-10',
    filingCycle: 'monthly',
    status: 'small-scale',
    jurisdiction: 'guangdong',
    cityTaxRatePercent: '7',
    factsConfirmed: true,
    sales: [sale()],
    ...overrides,
  });
}

function amounts(result, keys) {
  const amountByKey = Object.fromEntries(result.fields.map(({ key, amountMinor }) => [key, amountMinor]));
  return keys.map((key) => amountByKey[key]);
}

test('synthetic ordinary-invoiced and uninvoiced service sales feed 2026 VAT and surtax form fields', () => {
  const result = draft({ sales: [sale(), sale({
    id: 'sale-2', occurredOn: '2026-10-12', amountMinor: '4000000', gross: false, invoice: 'none', evidenceId: 'voucher-2',
  })] });

  assert.equal(result.state, 'ready');
  assert.equal(result.thresholdTreatment, 'taxable');
  assert.deepEqual(result.sales.map(({ netAmountMinor }) => netAmountMinor), ['8000000', '4000000']);
  assert.deepEqual(amounts(result, [
    'salesMinor', 'invoicedSalesMinor', 'uninvoicedSalesMinor', 'taxableSalesMinor', 'taxableInvoicedSalesMinor',
    'vatBeforeReliefMinor', 'vatReliefMinor', 'vatTotalMinor', 'vatPrepaidMinor', 'vatMinor',
    'cityTaxMinor', 'educationMinor', 'localEducationMinor', 'totalDueMinor',
  ]), [
    '12000000', '8000000', '4000000', '12000000', '8000000', '360000', '240000', '120000', '0', '120000',
    '4200', '1800', '1200', '127200',
  ]);

  const indexedFields = Object.fromEntries(result.fields.map((field) => [field.key, field]));
  assert.equal(indexedFields.taxableInvoicedSalesMinor.formLine, 3);
  assert.equal(indexedFields.vatMinor.formLine, 22);
  assert.deepEqual(indexedFields.invoicedSalesMinor.evidenceIds, ['voucher-1']);
  assert.deepEqual(indexedFields.uninvoicedSalesMinor.evidenceIds, ['voucher-2']);
  assert.ok(result.fields.every(({ evidenceIds, policyUrls }) => evidenceIds.length && policyUrls.length));
  assert.deepEqual(result.vatReductionDetail.map(({ code, currentMinor, appliedMinor }) => [code, currentMinor, appliedMinor]), [
    ['01011608', '240000', '240000'],
  ]);
  assert.deepEqual(result.surtaxes.map(({ assessedMinor, directExemptionMinor, reliefMinor, dueMinor }) => [
    assessedMinor, directExemptionMinor, reliefMinor, dueMinor,
  ]), [['8400', '0', '4200', '4200'], ['3600', '0', '1800', '1800'], ['2400', '0', '1200', '1200']]);
  assert.doesNotThrow(() => JSON.stringify(result));
});

test('2026 monthly VAT threshold is strict, while education fee thresholds remain inclusive', () => {
  const at = (amountMinor) => draft({ sales: [sale({ amountMinor, gross: false })] });
  const below = at('9999999');
  assert.equal(below.thresholdTreatment, 'exempt');
  assert.deepEqual(amounts(below, ['taxableSalesMinor', 'exemptTotalSalesMinor', 'exemptSalesMinor', 'exemptVatTotalMinor', 'exemptVatMinor', 'vatMinor']), [
    '0', '9999999', '9999999', '300000', '300000', '0',
  ]);
  assert.equal(below.fields.find(({ key }) => key === 'exemptSalesMinor').formLine, 10);
  assert.equal(below.fields.find(({ key }) => key === 'exemptVatMinor').formLine, 18);
  assert.deepEqual(below.vatReductionDetail, []);

  const equal = at('10000000');
  assert.equal(equal.thresholdTreatment, 'taxable');
  assert.deepEqual(amounts(equal, ['vatMinor', 'cityTaxMinor', 'educationMinor', 'localEducationMinor', 'totalDueMinor']), [
    '100000', '3500', '0', '0', '103500',
  ]);
  assert.deepEqual(equal.surtaxes.map(({ directExemptionMinor }) => directExemptionMinor), ['0', '3000', '2000']);

  assert.deepEqual(amounts(at('10000001'), ['vatMinor', 'cityTaxMinor', 'educationMinor', 'localEducationMinor', 'totalDueMinor']), [
    '100000', '3500', '1500', '1000', '106000',
  ]);
});

test('quarterly filing includes all three months and uses a 300,000 yuan sales threshold', () => {
  const result = draft({
    period: '2026-Q4', filingCycle: 'quarterly', cityTaxRatePercent: '5',
    sales: [sale({ amountMinor: '30300000', occurredOn: '2026-12-31' })],
  });
  assert.deepEqual(result.months, ['2026-10', '2026-11', '2026-12']);
  assert.equal(result.thresholdMinor, '30000000');
  assert.deepEqual(amounts(result, ['vatMinor', 'cityTaxMinor', 'educationMinor', 'localEducationMinor', 'totalDueMinor']), [
    '300000', '7500', '0', '0', '307500',
  ]);
  assert.deepEqual(smallScaleVatPeriodMonths('2026-Q1', 'quarterly'), ['2026-01', '2026-02', '2026-03']);
  assert.deepEqual(smallScaleVatPeriodMonths('2026-Q1', 'monthly'), []);
  assert.deepEqual(smallScaleVatPeriodMonths('2026-13', 'monthly'), []);
});

test('cent rounding follows separate form line arithmetic and keeps exact integers', () => {
  const result = draft({ cityTaxRatePercent: '1', sales: [sale({ amountMinor: '10000017', gross: false })] });
  assert.deepEqual(amounts(result, ['vatBeforeReliefMinor', 'vatReliefMinor', 'vatTotalMinor', 'cityTaxMinor']), [
    '300001', '200000', '100001', '500',
  ]);
  const large = draft({ sales: [sale({ amountMinor: '9007199254740993', gross: false })] });
  assert.deepEqual(amounts(large, ['salesMinor']), ['9007199254740993']);
});

test('blocks a draft when company status, period, jurisdiction, rate or facts are unconfirmed', () => {
  const result = draft({
    period: '2028-01', status: 'unconfirmed', jurisdiction: 'unknown', cityTaxRatePercent: undefined,
    factsConfirmed: false, sales: [sale({ occurredOn: '2028-01-01' })],
  });
  assert.equal(result.state, 'blocked');
  assert.deepEqual(result.issues.map(({ code }) => code), [
    'unsupported-period', 'unconfirmed-taxpayer', 'unsupported-jurisdiction', 'unconfirmed-city-rate', 'unconfirmed-facts',
  ]);
  assert.deepEqual(result.fields, []);
  assert.deepEqual(compareSmallScaleVatDraft(result, { vatMinor: '0' }), []);
  assert.equal(draft({ filingCycle: 'unconfirmed' }).issues[0].code, 'invalid-period');
  assert.equal(draft({ sales: [] }).issues[0].code, 'missing-sales');
});

test('requires supported, unique, in-period sales facts with evidence and positive exact amounts', () => {
  const result = draft({ sales: [
    sale(),
    sale({ evidenceId: 'duplicate-evidence' }),
    sale({ id: 'bad-date', occurredOn: '2026-10-32' }),
    sale({ id: 'out-of-period', occurredOn: '2026-09-30' }),
    sale({ id: 'VAT-special-invoice', invoice: 'special' }),
    sale({ id: 'special-treatment', treatment: 'differential' }),
    sale({ id: 'negative-refund', amountMinor: '-1000' }),
    sale({ id: 'float', amountMinor: 1000.1 }),
    sale({ id: 'unspecified-source', evidenceId: undefined }),
  ] });

  assert.equal(result.state, 'blocked');
  assert.deepEqual(result.issues.map(({ code }) => code), [
    'duplicate-sale', 'sale-outside-period', 'sale-outside-period', 'unsupported-sale', 'unsupported-sale',
    'invalid-sales-amount', 'invalid-sales-amount', 'missing-evidence',
  ]);
  assert.deepEqual(result.issues[0].evidenceIds, ['duplicate-evidence']);
  assert.deepEqual(result.fields, []);
});

test('different sale references cannot reuse the same original evidence in a tax draft', () => {
  const result = draft({ sales: [sale(), sale({ id: 'sale-2', occurredOn: '2026-10-07' })] });
  assert.equal(result.state, 'blocked');
  assert.deepEqual(result.issues.map(({ code, evidenceIds }) => [code, evidenceIds]), [['duplicate-evidence', ['voucher-1']]]);
  assert.deepEqual(result.fields, []);
});

test('manually supplied electronic tax office fields show signed differences without altering the draft', () => {
  const result = draft({ official: { salesMinor: '8000000', vatMinor: '-100', cityTaxMinor: '', ignored: '2' } });
  assert.deepEqual(result.comparison.map(({ key, draftMinor, officialMinor, differenceMinor }) => [key, draftMinor, officialMinor, differenceMinor]), [
    ['salesMinor', '8000000', '8000000', '0'], ['vatMinor', '0', '-100', '100'],
  ]);
  assert.deepEqual(result.comparison[1].evidenceIds, ['voucher-1']);
  assert.equal(compareSmallScaleVatDraft(result, { vatMinor: '1250' })[0].differenceMinor, '-1250');
  assert.throws(() => compareSmallScaleVatDraft(result, { vatMinor: '12.50' }), TypeError);
});

test('confirmed no VAT activity creates a separate zero review for the full filing period', () => {
  const result = draft({ period: '2026-Q4', filingCycle: 'quarterly', sales: [], zeroConfirmed: true,
    official: { salesMinor: '0', vatTotalMinor: '0', cityTaxMinor: '' } });

  assert.equal(result.state, 'ready');
  assert.equal(result.title, '无业务复核底稿');
  assert.equal(result.zeroActivity, true);
  assert.equal(result.thresholdTreatment, 'not-applicable');
  assert.deepEqual(result.months, ['2026-10', '2026-11', '2026-12']);
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.sales, []);
  assert.deepEqual(result.vatReductionDetail, []);
  assert.deepEqual(amounts(result, ['salesMinor', 'vatMinor', 'vatPrepaidMinor', 'cityTaxMinor', 'educationMinor', 'localEducationMinor', 'totalDueMinor']), Array(7).fill('0'));
  assert.ok(result.fields.every(({ amountMinor, evidenceIds, formLine, policyUrls }) => amountMinor === '0'
    && evidenceIds.length === 0 && formLine === undefined && policyUrls.includes('https://12366.chinatax.gov.cn/bzds/116/116-5-2.html')));
  assert.deepEqual(result.surtaxes.map(({ assessedMinor, reliefPercent, dueMinor }) => [assessedMinor, reliefPercent, dueMinor]),
    Array.from({ length: 3 }, () => ['0', '0', '0']));
  assert.deepEqual(result.comparison.map(({ key, differenceMinor }) => [key, differenceMinor]), [['salesMinor', '0'], ['vatTotalMinor', '0']]);
});

test('missing data, sales facts, scope or prefill conflicts cannot become a no-activity review', () => {
  const blocked = [
    [{ sales: [] }, 'missing-sales'],
    [{ sales: [], zeroConfirmed: 'true' }, 'missing-sales'],
    [{ sales: undefined, zeroConfirmed: true }, 'missing-sales'],
    [{ sales: [sale()], zeroConfirmed: true }, 'zero-activity-sales-conflict'],
    [{ sales: [], zeroConfirmed: true, factsConfirmed: false }, 'unconfirmed-facts'],
    [{ sales: [], zeroConfirmed: true, jurisdiction: 'unknown' }, 'unsupported-jurisdiction'],
    [{ sales: [], zeroConfirmed: true, status: 'unconfirmed' }, 'unconfirmed-taxpayer'],
    [{ sales: [], zeroConfirmed: true, period: '2028-01' }, 'unsupported-period'],
    [{ sales: [], zeroConfirmed: true, cityTaxRatePercent: undefined }, 'unconfirmed-city-rate'],
    [{ sales: [], zeroConfirmed: true, official: { salesMinor: '1', vatTotalMinor: '0' } }, 'zero-activity-prefill-conflict'],
    [{ sales: [], zeroConfirmed: true, official: { cityTaxMinor: '-1' } }, 'zero-activity-prefill-conflict'],
  ];
  for (const [inputs, code] of blocked) {
    const result = draft(inputs);
    assert.equal(result.state, 'blocked');
    assert.ok(result.issues.some(issue => issue.code === code), code);
    assert.deepEqual(result.fields, []);
    assert.deepEqual(result.comparison, []);
  }
  assert.equal(draft().zeroActivity, undefined);
});
