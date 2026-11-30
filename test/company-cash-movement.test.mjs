import assert from 'node:assert/strict';
import test from 'node:test';
import { applyCompanyOperations, createCompanyWorkspace } from '../src/company.mjs';
import { companyCashMovement } from '../src/company-cash-movement.mjs';
import { createWorkspace } from '../src/core.mjs';

const operation = (id, type, data) => ({ id, type, data });
const line = (accountId, side, amountMinor) => ({ accountId, side, amountMinor });
const company = (startDate = '2026-10-01') => createCompanyWorkspace({ id: 'cash-company', name: '合成资金账本',
  profile: { startDate, demo: true } });
const draft = (id, date, lines) => operation(id, 'voucher.draft', { date, summary: `合成业务 ${id}`, sourceRefs: [`source-${id}`], lines });

function posted(id, date, lines) {
  return [draft(id, date, lines), operation(`${id}-approved`, 'voucher.approve', { voucherId: id }),
    operation(`${id}-posted`, 'voucher.post', { voucherId: id })];
}

function amountSummary({ entries, ...result }) {
  return result;
}

test('scope movements net each posted voucher without inflating internal transfer receipts or payments', () => {
  const state = applyCompanyOperations(company(), [
    operation('create-bank-2', 'account.add', { accountId: '1002-alt', name: '补充银行科目', kind: 'asset', bank: true }),
    operation('opening', 'opening.set', { lines: [line('1001', 'debit', '25000'), line('1002', 'debit', '100000'), line('4001', 'credit', '125000')] }),
    ...posted('internal', '2026-10-05', [line('1002', 'debit', '10000'), line('1001', 'credit', '10000')]),
    ...posted('mixed-fee', '2026-10-08', [line('1002-alt', 'debit', '20000'), line('5603', 'debit', '500'), line('1002', 'credit', '20500')]),
    ...posted('money-in', '2026-10-09', [line('1002', 'debit', '6000'), line('1122', 'credit', '6000')]),
    ...posted('money-out', '2026-10-10', [line('5602', 'debit', '1000'), line('1001', 'credit', '1000')]),
    ...posted('non-cash', '2026-10-11', [line('1122', 'debit', '80000'), line('5001', 'credit', '80000')]),
    draft('waiting', '2026-10-12', [line('1001', 'debit', '1200'), line('5001', 'credit', '1200')]),
    draft('not-posted', '2026-10-13', [line('5602', 'debit', '1300'), line('1002', 'credit', '1300')]),
    operation('approve-only', 'voucher.approve', { voucherId: 'not-posted' }),
  ]);
  const before = structuredClone(state);
  const report = companyCashMovement(state, '2026-10');
  assert.deepEqual(report.accounts.map(({ id, bank }) => [id, bank]), [['1001', false], ['1002', true], ['1002-alt', true]]);
  assert.deepEqual(amountSummary(report.monthly), { from: '2026-10-01', through: '2026-10-31', openingMinor: '125000', endingMinor: '129500',
    inflowMinor: '6000', outflowMinor: '1500', netMinor: '4500', balanced: true });
  assert.deepEqual(report.monthly, report.yearToDate);
  assert.deepEqual(report.monthly.entries.map(({ voucherId, netMinor, type }) => [voucherId, netMinor, type]), [
    ['internal', '0', 'net-zero'], ['mixed-fee', '-500', 'outflow'], ['money-in', '6000', 'inflow'], ['money-out', '-1000', 'outflow'],
  ]);
  const mixed = report.monthly.entries[1];
  assert.equal(mixed.number, '2026-10-0002');
  assert.equal(mixed.date, '2026-10-08');
  assert.equal(mixed.summary, '合成业务 mixed-fee');
  assert.deepEqual(mixed.sourceRefs, ['source-mixed-fee']);
  assert.deepEqual(mixed.legs.map(leg => [leg.accountId, leg.lineIndex, leg.side, leg.amountMinor, leg.signedMinor]), [
    ['1002-alt', 0, 'debit', '20000', '20000'], ['1002', 2, 'credit', '20500', '-20500'],
  ]);
  assert.deepEqual(state, before);
});

test('year rollover uses a separate opening and future accounts and vouchers do not alter prior month values', () => {
  const december = applyCompanyOperations(company('2026-12-03'), [
    operation('opening', 'opening.set', { lines: [line('1002', 'debit', '100000'), line('4001', 'credit', '100000')] }),
    ...posted('dec-cash', '2026-12-05', [line('1001', 'debit', '444'), line('5001', 'credit', '444')]),
    operation('dec-bank-balance', 'bank.statement', { accountId: '1002', period: '2026-12', openingMinor: '100000', closingMinor: '100000', reference: '合成对账单' }),
    operation('dec-close', 'period.close', { period: '2026-12' }),
  ]);
  const state = applyCompanyOperations(december, [
    operation('bank-active-january', 'account.add', { accountId: '1002-jan', name: '新银行科目', kind: 'asset', bank: true }),
    ...posted('jan-cash', '2027-01-05', [line('1002-jan', 'debit', '200'), line('5001', 'credit', '200')]),
    ...posted('feb-cash', '2027-02-15', [line('5602', 'debit', '20'), line('1001', 'credit', '20')]),
    ...posted('march-cash', '2027-03-01', [line('1002', 'debit', '30'), line('5001', 'credit', '30')]),
  ]);
  const previous = companyCashMovement(state, '2026-12');
  assert.deepEqual(previous, companyCashMovement(december, '2026-12'));
  assert.equal(previous.periodClosed, true);
  assert.equal(previous.monthly.from, '2026-12-03');
  assert.equal(previous.yearToDate.from, '2026-12-03');
  assert.deepEqual(previous.accounts.map(({ id }) => id), ['1001', '1002']);

  const current = companyCashMovement(state, '2027-02');
  assert.equal(current.periodClosed, false);
  assert.equal(current.openingConfirmed, true);
  assert.deepEqual(amountSummary(current.monthly), { from: '2027-02-01', through: '2027-02-28', openingMinor: '100644', endingMinor: '100624',
    inflowMinor: '0', outflowMinor: '20', netMinor: '-20', balanced: true });
  assert.deepEqual(amountSummary(current.yearToDate), { from: '2027-01-01', through: '2027-02-28', openingMinor: '100444', endingMinor: '100624',
    inflowMinor: '200', outflowMinor: '20', netMinor: '180', balanced: true });
  assert.deepEqual(current.yearToDate.entries.map(({ voucherId }) => voucherId), ['jan-cash', 'feb-cash']);
  assert.throws(() => companyCashMovement(state, '2026-12', { accountIds: ['1002-jan'] }), { code: 'company_cash_scope' });
});

test('explicit scope only contains eligible accounts and preserves amounts beyond the JS safe integer range', () => {
  const blank = company();
  assert.equal(companyCashMovement(blank, '2026-10').openingConfirmed, false);
  const exact = '9007199254740993123';
  const state = applyCompanyOperations(blank, [
    operation('opening', 'opening.set', { lines: [line('1002', 'debit', exact), line('4001', 'credit', exact)] }),
    ...posted('deposit', '2026-10-02', [line('1001', 'debit', exact), line('1002', 'credit', exact)]),
    ...posted('receive', '2026-10-03', [line('1001', 'debit', exact), line('5001', 'credit', exact)]),
  ]);
  const onlyCash = companyCashMovement(state, '2026-10', { accountIds: ['1001'] });
  assert.deepEqual(onlyCash.accounts.map(({ id }) => id), ['1001']);
  assert.deepEqual([onlyCash.monthly.openingMinor, onlyCash.monthly.endingMinor, onlyCash.monthly.inflowMinor],
    ['0', '18014398509481986246', '18014398509481986246']);
  assert.equal(onlyCash.monthly.entries[0].legs.length, 1);
  assert.equal(onlyCash.monthly.balanced, true);
  for (const accountIds of [[], ['1001', '1001'], ['1122'], ['2202'], ['unknown']]) {
    assert.throws(() => companyCashMovement(state, '2026-10', { accountIds }), { code: 'company_cash_scope' });
  }
  assert.throws(() => companyCashMovement(state, '2026-09'), { code: 'company_period' });
  assert.throws(() => companyCashMovement(createWorkspace({ id: 'personal', name: '个人' }), '2026-10'), { code: 'company_schema' });
});
