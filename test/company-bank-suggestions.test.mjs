import assert from 'node:assert/strict';
import test from 'node:test';
import { companyBankGroupPool, suggestCompanyBankGroups } from '../src/company-bank-suggestions.mjs';
import { applyCompanyOperations, createCompanyWorkspace } from '../src/company.mjs';

const op = (id, type, data) => ({ id, type, data });
const row = (externalId, date, amountMinor, accountId = '1002') => ({ externalId, date, amountMinor, accountId });
const rowId = (externalId, accountId = '1002') => JSON.stringify([accountId, externalId]);
const voucher = (id, date, amountMinor, details = {}) => ({ id, date, amountMinor, ...details });

function seed(vouchers, bankRows) {
  const company = createCompanyWorkspace({ id: 'synthetic-suggestions', name: '待核对的合成流水', profile: { startDate: '2026-10-01' } });
  const operations = [
    op('opening', 'opening.set', { lines: [] }),
    op('other-bank', 'account.add', { accountId: '1003', name: '其他银行', kind: 'asset', bank: true }),
    op('load-bank', 'bank.import', { rows: bankRows }),
  ];
  for (const entry of vouchers) {
    const { id, date, accountId = '1002', status = 'posted', sourceRefs = [] } = entry;
    const payout = entry.amountMinor.startsWith('-');
    const amountMinor = payout ? entry.amountMinor.slice(1) : entry.amountMinor;
    operations.push(op(id, 'voucher.draft', { date, summary: `合成 ${id}`, sourceRefs, lines: [
      { accountId, side: payout ? 'credit' : 'debit', amountMinor },
      { accountId: '1122', side: payout ? 'debit' : 'credit', amountMinor },
    ] }));
    if (status === 'draft') continue;
    operations.push(op(`${id}-approve`, 'voucher.approve', { voucherId: id }));
    if (status === 'posted') operations.push(op(`${id}-post`, 'voucher.post', { voucherId: id }));
  }
  return applyCompanyOperations(company, operations);
}

test('跨日一对一按来源、日期及稳定标识排序，只读且仅使用可用的同银行同方向已记账分录', () => {
  const bankRowId = rowId('SYNTH-REF-001');
  const state = seed([
    voucher('sameday', '2026-10-10', '1234'),
    voucher('evidence', '2026-10-17', '1234', { sourceRefs: ['SYNTH-REF-001', 'SYNTH-RECEIPT'] }),
    voucher('later', '2026-10-18', '1234'),
    voucher('opposite', '2026-10-10', '-1234', { sourceRefs: ['SYNTH-REF-001'] }),
    voucher('elsewhere', '2026-10-10', '1234', { accountId: '1003' }),
    voucher('draft', '2026-10-10', '1234', { status: 'draft' }),
    voucher('approved', '2026-10-10', '1234', { status: 'approved' }),
  ], [row('SYNTH-REF-001', '2026-10-10', '1234')]);
  const prior = JSON.stringify(state);
  const result = suggestCompanyBankGroups(state, bankRowId);
  assert.equal(result.ambiguous, true);
  assert.equal(result.searchLimited, false);
  assert.deepEqual(result.candidates.map(item => [item.type, item.voucherLines[0].voucherId, item.referenceHits, item.daySpan]), [
    ['one-to-one', 'evidence', 1, 7], ['one-to-one', 'sameday', 0, 0],
  ]);
  assert.deepEqual(result.candidates[0].voucherEntries[0].sourceRefs, ['SYNTH-REF-001', 'SYNTH-RECEIPT']);
  assert.deepEqual(result.candidates[0].bankRowIds, [bankRowId]);
  assert.deepEqual(result.candidates.map(item => item.id), suggestCompanyBankGroups(state, bankRowId).candidates.map(item => item.id));
  assert.equal(JSON.stringify(state), prior);
  assert.throws(() => suggestCompanyBankGroups(state, rowId('UNKNOWN')), { code: 'company_bank_suggestions_input' });
});

test('合并付款可逐分匹配超出浮点安全整数的负金额并复用真实分录索引', () => {
  const bankRowId = rowId('SYNTH-MERGED');
  const state = seed([
    voucher('part-a', '2026-10-10', '-9007199254740992'),
    voucher('part-b', '2026-10-11', '-1'),
    voucher('wrong-sign', '2026-10-12', '1'),
  ], [row('SYNTH-MERGED', '2026-10-12', '-9007199254740993')]);
  const [candidate] = suggestCompanyBankGroups(state, bankRowId).candidates;
  assert.deepEqual({ type: candidate.type, bankRowIds: candidate.bankRowIds, legs: candidate.voucherLines, net: candidate.totalMinor }, {
    type: 'one-to-many', bankRowIds: [bankRowId], legs: [{ voucherId: 'part-a', lineIndex: 0 }, { voucherId: 'part-b', lineIndex: 0 }],
    net: '-9007199254740993',
  });
  const matched = applyCompanyOperations(state, [op('confirm', 'bank.match-group', {
    bankRowIds: candidate.bankRowIds, voucherLines: candidate.voucherLines, evidenceRef: 'SYNTH-MERGE-RECEIPT',
  })]);
  assert.equal(suggestCompanyBankGroups(matched, bankRowId).matched, true);
});

test('流水拆分保留所选银行行，显示等额组合歧义且要求每组总跨度七天以内', () => {
  const bankRowId = rowId('SYNTH-PIVOT');
  const state = seed([
    voucher('receipt', '2026-10-10', '400', { sourceRefs: ['SYNTH-2A'] }),
  ], [
    row('SYNTH-PIVOT', '2026-10-10', '310'), row('SYNTH-2A', '2026-10-09', '41'), row('SYNTH-2B', '2026-10-08', '49'),
    row('SYNTH-2C', '2026-10-11', '90'), row('SYNTH-ELSE', '2026-10-09', '90', '1003'),
    row('SYNTH-OUT', '2026-10-09', '-90'), row('SYNTH-TOO-FAR', '2026-10-03', '80'), row('SYNTH-TOO-LATE', '2026-10-17', '10'),
  ]);
  const result = suggestCompanyBankGroups(state, bankRowId);
  assert.equal(result.ambiguous, true);
  assert.deepEqual(result.candidates.map(item => [item.type, item.bankRows.map(bank => bank.externalId)]), [
    ['many-to-one', ['SYNTH-2B', 'SYNTH-2A', 'SYNTH-PIVOT']], ['many-to-one', ['SYNTH-PIVOT', 'SYNTH-2C']],
  ]);
  assert.ok(result.candidates.every(candidate => candidate.bankRowIds.includes(bankRowId) && candidate.totalMinor === '400'));
});

test('旧逐笔匹配、整组和已结账记录都不会被重复建议', () => {
  const state = seed([
    voucher('legacy', '2026-10-09', '60'), voucher('group', '2026-10-10', '40'),
    voucher('available', '2026-10-09', '100'),
  ], [
    row('SYNTH-LEGACY', '2026-10-09', '60'), row('SYNTH-GROUP', '2026-10-09', '40'), row('SYNTH-NEW', '2026-10-10', '100'),
  ]);
  const matched = applyCompanyOperations(state, [
    op('legacy-match', 'bank.match', { bankRowId: rowId('SYNTH-LEGACY'), voucherId: 'legacy', lineIndex: 0 }),
    op('group-match', 'bank.match-group', { bankRowIds: [rowId('SYNTH-GROUP')], voucherLines: [{ voucherId: 'group', lineIndex: 0 }],
      evidenceRef: 'SYNTH-BANK-RECEIPT' }),
  ]);
  const pool = companyBankGroupPool(matched, rowId('SYNTH-NEW'));
  assert.deepEqual(pool.bankRows, []);
  assert.deepEqual(pool.voucherEntries.map(entry => entry.voucherId), ['available']);
  assert.deepEqual(suggestCompanyBankGroups(matched, rowId('SYNTH-GROUP')).candidates, []);
  assert.deepEqual(suggestCompanyBankGroups(matched, rowId('SYNTH-LEGACY')).candidates, []);
  const closed = suggestCompanyBankGroups({ ...matched, closedPeriods: ['2026-10'] }, rowId('SYNTH-NEW'));
  assert.equal(closed.closed, true);
  assert.deepEqual(closed.candidates, []);
});

test('候选搜索明确报告被限制，且任何建议都不包含超过十条的合并分录', () => {
  const amountMinor = '11';
  const vouchers = Array.from({ length: 30 }, (_, index) => voucher(`p${index}`, '2026-10-12', '1'));
  const state = seed(vouchers, [row('SYNTH-MANY', '2026-10-12', amountMinor)]);
  const result = suggestCompanyBankGroups(state, rowId('SYNTH-MANY'));
  assert.equal(result.searchLimited, true);
  assert.deepEqual(result.candidates, []);
  const exactLimit = seed(vouchers, [row('SYNTH-MANY', '2026-10-12', '10')]);
  const bounded = suggestCompanyBankGroups(exactLimit, rowId('SYNTH-MANY'));
  assert.equal(bounded.searchLimited, true);
  assert.ok(bounded.candidates.length > 1 && bounded.candidates.length <= 12);
  assert.ok(bounded.candidates.every(candidate => candidate.voucherLines.length === 10));
});
