import assert from 'node:assert/strict';
import test from 'node:test';
import { addReconciliation, planImportedBatchReversal, reconciliationOrder, transferSides } from '../src/reconciliation.mjs';
import { applyOperations, availableRefundMinor, createWorkspace, report, transactionSources, validateWorkspace } from '../src/core.mjs';

const op = (id, type, data) => ({ id, type, data });
const source = (externalId, props = {}) => ({ provider: 'wechat', externalId, ...props });
const workspace = () => applyOperations(createWorkspace({ id: 'synthetic-reconciliation', name: '合成对账账本' }), [
  op('wallet', 'account.add', { name: '合成钱包', kind: 'asset' }),
  op('bank', 'account.add', { name: '合成银行', kind: 'asset' }),
  op('other', 'account.add', { name: '合成第三方支付账户', kind: 'asset' }),
]);
const entry = (id, kind, data = {}) => op(id, 'transaction.add', {
  kind, date: '2026-11-10', amountMinor: '10000', accountId: 'wallet', merchant: '合成商户', ...data,
});
const row = (line, kind, data = {}) => ({
  line, kind, date: '2026-11-10', time: '12:00:00', amountMinor: '10000', accountId: 'wallet',
  disposition: kind === 'expense' ? 'ready' : 'review', externalId: `synth-row-${line}`, ...data,
});

function preview(state, rows) {
  return {
    accountId: 'wallet',
    rows: addReconciliation(state, rows, { provider: 'wechat', accountId: 'wallet' }),
  };
}

test('same-file refunds resolve explicit original references, sort after their original, and need confirmation of both rows', () => {
  const state = workspace();
  const purchase = row(8, 'expense', { time: '11:58:00', rawExternalId: 'raw-order-purchase', amountMinor: '1890' });
  const listed = preview(state, [
    row(2, 'refund', { originalOrderId: 'raw-order-purchase', amountMinor: '700' }),
    row(3, 'refund', { originalOrderId: 'raw-order-purchase', amountMinor: '1190', time: '12:01:00' }),
    purchase,
  ]);
  assert.deepEqual(listed.rows[0].refundCandidates, [{
    transactionId: null, line: 8, date: purchase.date, accountId: 'wallet', amountMinor: '1890', merchant: undefined,
    availableMinor: '1890', eligible: true, score: 4, reason: '平台原交易编号相同',
  }]);
  const selection = { 2: { include: true, linkedLine: 8 }, 3: { include: true, linkedLine: '8' }, 8: { include: true } };
  const plan = reconciliationOrder(listed, selection);
  assert.deepEqual(plan.map(step => step.row.line), [8, 2, 3]);
  assert.equal(plan[2].selection.linkedLine, 8);
  assert.throws(() => reconciliationOrder(listed, { 2: selection[2] }), /同时确认/);
  const refunded = applyOperations(state, plan.map(({ row: item, selection: picked }) => entry(`batch-${item.line}`,
    item.kind, { amountMinor: item.amountMinor, ...(picked.linkedLine ? { linkedTransactionId: `batch-${picked.linkedLine}` } : {}) })));
  assert.equal(report(refunded).expenseMinor, '0');
  assert.equal(report(refunded).refundMinor, '1890');
});

test('same-file candidates exclude a purchase later the same day and prevent aggregate over-refund', () => {
  const state = workspace();
  const listed = preview(state, [
    row(2, 'refund', { originalOrderId: 'raw-order-purchase', amountMinor: '6000' }),
    row(3, 'refund', { originalOrderId: 'raw-order-purchase', amountMinor: '6000', time: '12:01:00' }),
    row(8, 'expense', { time: '11:58:00', rawExternalId: 'raw-order-purchase' }),
    row(9, 'expense', { time: '12:03:00', orderId: 'raw-order-purchase' }),
  ]);
  assert.deepEqual(listed.rows[0].refundCandidates.map(item => item.line), [8]);
  assert.throws(() => reconciliationOrder(listed, {
    2: { include: true, linkedLine: 8 },
    3: { include: true, linkedLine: 8 },
    8: { include: true },
  }), /合计超过/);
  const dateOnly = preview(state, [
    row(2, 'refund', { originalOrderId: 'raw-order-purchase', time: '00:00:00', timeKnown: false }),
    row(8, 'expense', { time: '11:58:00', rawExternalId: 'raw-order-purchase' }),
  ]);
  assert.equal(dateOnly.rows[0].refundCandidates[0].line, 8);
});

test('refund capacity accounts for existing partial refunds, their reversals and reversed purchases', () => {
  const state = applyOperations(workspace(), [
    entry('purchase', 'expense', { source: source('purchase-number') }),
    entry('known-refund', 'refund', { date: '2026-11-12', amountMinor: '6000', linkedTransactionId: 'purchase' }),
    entry('reversed-refund', 'reversal', { date: '2026-11-16', amountMinor: '6000', linkedTransactionId: 'known-refund' }),
    entry('other-purchase', 'expense', { source: source('other-order') }),
    entry('reversed-purchase', 'reversal', { date: '2026-11-15', linkedTransactionId: 'other-purchase' }),
  ]);
  assert.equal(availableRefundMinor(state, 'purchase', '2026-11-11'), '4000');
  assert.equal(availableRefundMinor(state, 'purchase', '2026-11-17'), '10000');
  assert.equal(availableRefundMinor(state, 'other-purchase', '2026-11-12'), '0');
  const listed = preview(state, [
    row(3, 'refund', { date: '2026-11-11', amountMinor: '4001', originalOrderId: 'purchase-number' }),
    row(4, 'refund', { date: '2026-11-17', amountMinor: '4001', originalOrderId: 'purchase-number' }),
  ]);
  assert.equal(listed.rows[0].refundCandidates.find(item => item.transactionId === 'purchase').eligible, false);
  assert.equal(listed.rows[1].refundCandidates[0].availableMinor, '10000');
  assert.throws(() => reconciliationOrder(listed, { 3: { include: true, linkedTransactionId: 'purchase' } }), /金额不足/);
});

test('selected refunds before and after an existing reversal use date-specific split capacity', () => {
  const state = applyOperations(workspace(), [
    entry('purchase', 'expense', {
      source: source('platform-order'),
      splits: [{ categoryId: 'expense-food', amountMinor: '6000' },
        { categoryId: 'expense-supplies', amountMinor: '4000' }],
    }),
    entry('old-refund', 'refund', { date: '2026-11-12', amountMinor: '4500', linkedTransactionId: 'purchase' }),
    entry('old-refund-reversal', 'reversal', { date: '2026-11-15', amountMinor: '4500', linkedTransactionId: 'old-refund' }),
  ]);
  const listing = preview(state, [
    row(2, 'refund', { date: '2026-11-18', amountMinor: '5000', originalOrderId: 'platform-order' }),
    row(3, 'refund', { date: '2026-11-13', amountMinor: '5000', originalOrderId: 'platform-order' }),
  ]);
  assert.deepEqual(listing.rows.map(item => item.refundCandidates[0].availableMinor), ['10000', '5500']);
  const choices = { 2: { include: true, linkedTransactionId: 'purchase' }, 3: { include: true, linkedTransactionId: 'purchase' } };
  const plan = reconciliationOrder(listing, choices);
  assert.deepEqual(plan.map(step => step.row.line), [3, 2]);
  const refunded = applyOperations(state, plan.map(({ row: item }) => entry(`batch-${item.line}`, 'refund', {
    date: item.date, amountMinor: item.amountMinor, linkedTransactionId: 'purchase',
  })));
  assert.equal(report(refunded).expenseMinor, '0');
  assert.equal(report(refunded).refundMinor, '10000');
  assert.deepEqual(refunded.transactions.slice(-2).map(tx => tx.splits), [
    [{ categoryId: 'expense-food', amountMinor: '1500' }, { categoryId: 'expense-supplies', amountMinor: '3500' }],
    [{ categoryId: 'expense-food', amountMinor: '4500' }, { categoryId: 'expense-supplies', amountMinor: '500' }],
  ]);
});

test('cross-account refunds require a platform original ID; an existing active refund can be attached instead of reposted', () => {
  const state = applyOperations(workspace(), [
    entry('wallet-purchase', 'expense', { source: source('platform-original', { orderId: 'merchant-order' }) }),
    entry('bank-refund', 'refund', { date: '2026-11-13', amountMinor: '2000', accountId: 'bank', linkedTransactionId: 'wallet-purchase' }),
  ]);
  const listed = preview(state, [
    row(2, 'refund', { accountId: 'bank', amountMinor: '1200', date: '2026-11-14', orderId: 'merchant-order' }),
    row(3, 'refund', { accountId: 'bank', amountMinor: '2000', date: '2026-11-13', originalOrderId: 'platform-original' }),
  ]);
  assert.deepEqual(listed.rows[0].refundCandidates, []);
  assert.equal(listed.rows[1].refundCandidates[0].transactionId, 'wallet-purchase');
  assert.equal(listed.rows[1].refundCandidates[0].availableMinor, '8000');
  assert.deepEqual(listed.rows[1].evidenceCandidates, ['bank-refund']);
  const steps = reconciliationOrder(listed, { 3: { include: true, attachTo: 'bank-refund' } });
  assert.equal(steps[0].selection.attachTo, 'bank-refund');
  assert.throws(() => reconciliationOrder(listed, { 2: { include: true, linkedTransactionId: 'wallet-purchase' } }), /关联条件/);
});

test('known original IDs suppress unrelated same-merchant refunds and disclose exhausted capacity', () => {
  const state = applyOperations(workspace(), [
    entry('original-a', 'expense', { source: source('platform-a') }),
    entry('original-b', 'expense', { source: source('platform-b') }),
    entry('refund-a', 'refund', { date: '2026-11-12', linkedTransactionId: 'original-a' }),
    entry('refund-b', 'refund', { date: '2026-11-12', linkedTransactionId: 'original-b' }),
  ]);
  const listing = preview(state, [row(2, 'refund', {
    date: '2026-11-12', merchant: '合成商户', originalOrderId: 'platform-a',
  })]);
  assert.deepEqual(listing.rows[0].evidenceCandidates, ['refund-a']);
  assert.deepEqual(listing.rows[0].refundCandidates.map(item => [item.transactionId, item.availableMinor, item.eligible]), [
    ['original-a', '0', false],
  ]);
});

test('明确平台原单时，不能把退款凭证附到另一平台碰巧同号的消费', () => {
  const state = applyOperations(workspace(), [
    entry('wx', 'expense', { source: source('SAME-ID') }),
    entry('ali', 'expense', { source: { provider: 'alipay', externalId: 'SAME-ID' } }),
    entry('wx-refund', 'refund', { linkedTransactionId: 'wx' }),
    entry('ali-refund', 'refund', { linkedTransactionId: 'ali' }),
  ]);
  const [pick] = preview(state, [row(3, 'refund', { originalOrderId: 'SAME-ID' })]).rows;
  assert.deepEqual(pick.evidenceCandidates, ['wx-refund']);
  assert.deepEqual(pick.refundCandidates.map(item => item.transactionId), ['wx']);
});

test('原消费未映射或有标识冲突时，禁止自动退回到相同商户的其他原单', () => {
  const state = applyOperations(workspace(), [entry('unrelated', 'expense')]);
  for (const blocked of [{ accountId: null }, { disposition: 'conflict' }]) {
    const listed = preview(state, [
      row(2, 'expense', { ...blocked, rawExternalId: 'BLOCKED' }),
      row(3, 'refund', { merchant: '合成商户', originalOrderId: 'BLOCKED' }),
    ]);
    assert.deepEqual(listed.rows[1].refundCandidates, []);
  }
});

test('大量无法覆盖此次退款的同商户历史订单不会挤掉仍可退款的手动候选', () => {
  const state = applyOperations(workspace(), [
    ...Array.from({ length: 20 }, (_, i) => entry(`small-${i}`, 'expense', { amountMinor: '20' })),
    entry('eligible', 'expense', { merchant: '另一商户', amountMinor: '100' }),
  ]);
  const [refund] = preview(state, [row(3, 'refund', { merchant: '合成商户', amountMinor: '50' })]).rows;
  assert.equal(refund.refundCandidates.length, 15);
  assert.equal(refund.refundCandidates[0].transactionId, 'eligible');
  assert.equal(refund.refundCandidates[0].eligible, true);
});

test('manual refund searches find older expenses by ledger or receipt fields beyond the default candidates', () => {
  const state = applyOperations(workspace(), [
    entry('old-ledger-id', 'expense', {
      date: '2025-03-01', merchant: '合成旧商户', note: '保修单 [Case-X66]',
      source: source('TXT-0000000034521', { orderId: 'SYNTH-OLD-MERCHANT-ORDER' }),
    }),
    ...Array.from({ length: 20 }, (_, index) => entry(`recent-${index}`, 'expense')),
  ]);
  const refund = row(3, 'refund', { amountMinor: '300' });
  assert.ok(!preview(state, [refund]).rows[0].refundCandidates.some(item => item.transactionId === 'old-ledger-id'));
  for (const query of [
    'old-ledger-id', '2025-03-01', '旧商户', '[case-x66] 保修单',
    'ＴＸＴ-0000000034521', 'old-merchant-order',
  ]) {
    const matches = addReconciliation(state, [refund], {
      provider: 'wechat', accountId: 'wallet', refundQueries: { 3: query },
    })[0].refundCandidates;
    assert.deepEqual(matches.map(item => item.transactionId), ['old-ledger-id'], query);
  }
});

test('refund search cannot bypass the original reference, account, date, reversal or available amount', () => {
  const state = applyOperations(workspace(), [
    entry('foreign', 'expense', { accountId: 'bank', note: 'lookup' }),
    entry('future', 'expense', { date: '2026-11-15', note: 'lookup' }),
    entry('exhausted', 'expense', { note: 'lookup' }),
    entry('prior-refund', 'refund', { linkedTransactionId: 'exhausted' }),
    entry('reversed', 'expense', { note: 'lookup' }),
    entry('purchase-reversal', 'reversal', { linkedTransactionId: 'reversed' }),
    entry('known-original', 'expense', { source: source('exact-source-identity') }),
    entry('unrelated-good', 'expense', { note: 'other' }),
  ]);
  const refund = row(3, 'refund', { date: '2026-11-12', amountMinor: '1000' });
  const matches = (originalOrderId, query) => addReconciliation(state, [{ ...refund, originalOrderId }], {
    provider: 'wechat', accountId: 'wallet', refundQueries: { 3: query },
  })[0].refundCandidates;
  assert.deepEqual(matches('', 'lookup'), []);
  assert.deepEqual(matches('exact-source-identity', 'other').map(item => item.transactionId), ['known-original']);
});

test('opposing same-file legs use one transfer with outgoing date and both evidence sources', () => {
  const listed = preview(workspace(), [
    row(2, 'transfer', { accountId: 'bank', date: '2026-11-11', time: '00:00:12', transferDirection: 'incoming', orderId: 'common-transfer-id' }),
    row(6, 'transfer', { date: '2026-11-10', time: '23:59:58', transferDirection: 'outgoing', orderId: 'common-transfer-id' }),
    row(7, 'transfer', { date: '2026-11-11', accountId: 'other', transferDirection: 'outgoing', amountMinor: '10001' }),
  ]);
  assert.deepEqual(listed.rows[0].transferCandidates.map(candidate => candidate.line), [6]);
  assert.equal(listed.rows[0].transferCandidates[0].score, 4);
  const [step] = reconciliationOrder(listed, { 2: { include: true, pairLine: 6 } });
  assert.equal(step.row.line, 6);
  assert.equal(step.pair.line, 2);
  const sides = transferSides(step.row, step.selection, listed);
  assert.deepEqual(sides, { accountId: 'wallet', toAccountId: 'bank' });
  const evidence = item => source(item.externalId, { evidence: {
    line: item.line, accountLabel: item.accountId, status: '成功', date: item.date, time: item.time,
    direction: item.transferDirection, statementId: item.externalId, sheet: '合成工作表',
  } });
  const state = applyOperations(workspace(), [
    entry('transfer', 'transfer', { ...sides, date: step.row.date, source: evidence(step.row) }),
    op('incoming-proof', 'source.link', { transactionId: 'transfer', source: evidence(step.pair) }),
  ]);
  const restored = validateWorkspace(JSON.parse(JSON.stringify(state)));
  assert.equal(restored.transactions.length, 1);
  assert.equal(report(restored).expenseMinor, '0');
  assert.equal(report(restored).incomeMinor, '0');
  assert.deepEqual(transactionSources(restored.transactions[0]).map(ref => [ref.evidence.date, ref.evidence.direction]), [
    ['2026-11-10', 'outgoing'], ['2026-11-11', 'incoming'],
  ]);
  assert.throws(() => reconciliationOrder(listed, {
    2: { include: true, pairLine: 6 }, 6: { include: true, toAccountId: 'bank' },
  }), /另外|另一侧/);
});

test('unequal legs need a shared reference, positive fee, opposite direction and explicit fee category', () => {
  const outgoing = row(8, 'transfer', { transferDirection: 'outgoing', amountMinor: '10007', orderId: 'TRANSFER-001' });
  const incoming = row(9, 'transfer', { accountId: 'bank', transferDirection: 'incoming', orderId: 'TRANSFER-001' });
  const options = { 9: { include: true, pairLine: 8, feeCategoryId: 'expense-fees' } };
  const listed = preview(workspace(), [outgoing, incoming]);
  assert.equal(listed.rows[0].transferCandidates[0].feeMinor, '7');
  assert.equal(listed.rows[1].transferCandidates[0].feeMinor, '7');
  assert.deepEqual(reconciliationOrder(listed, {}), []);
  assert.throws(() => reconciliationOrder(listed, { 8: { include: true, pairLine: 9 } }), /确认手续费分类/);
  const [step] = reconciliationOrder(listed, options);
  assert.deepEqual([step.row.line, step.pair.line, step.feeMinor, step.selection.feeCategoryId], [8, 9, '7', 'expense-fees']);
  assert.throws(() => reconciliationOrder(listed, {
    ...options, 8: { include: true, pairLine: 9, feeCategoryId: 'expense-coffee' },
  }), /手续费分类不一致/);
  for (const override of [
    { orderId: 'different' }, { amountMinor: '10008' }, { transferDirection: null },
    { accountId: 'wallet' }, { date: '2026-11-12' },
  ]) {
    const incompatible = preview(workspace(), [outgoing, { ...incoming, ...override }]);
    assert.deepEqual(incompatible.rows[0].transferCandidates, []);
  }
});

test('a separate structured fee receipt or existing fee blocks creating another amount difference charge', () => {
  const outgoing = row(8, 'transfer', { transferDirection: 'outgoing', amountMinor: '10007', orderId: 'TRANSFER-001' });
  const incoming = row(9, 'transfer', { accountId: 'bank', transferDirection: 'incoming', orderId: 'TRANSFER-001' });
  const receipt = row(10, 'expense', { type: '提现手续费', amountMinor: '7', originalOrderId: 'TRANSFER-001' });
  const options = { 8: { include: true, pairLine: 9, feeCategoryId: 'expense-fees' } };
  const withReceipt = preview(workspace(), [outgoing, incoming, receipt]);
  assert.match(withReceipt.rows[0].transferCandidates[0].feeConflict, /第 10 行/);
  assert.throws(() => reconciliationOrder(withReceipt, options), /另有匹配的手续费凭证/);
  const cancelled = { ...receipt, disposition: 'skipped', skipReason: '平台交易未完成或已关闭' };
  assert.equal(reconciliationOrder(preview(workspace(), [outgoing, incoming, cancelled]), options)[0].feeMinor, '7');
  const late = { ...receipt, type: '充值服务费', date: '2026-11-14' };
  assert.throws(() => reconciliationOrder(preview(workspace(), [outgoing, incoming, late]), options), /另有匹配的手续费凭证/);

  const existing = applyOperations(workspace(), [
    entry('known-fee', 'expense', { merchant: '转账手续费', amountMinor: '7', source: source('RAW-FEE', { orderId: 'TRANSFER-001' }) }),
  ]);
  const withExisting = preview(existing, [outgoing, incoming]);
  assert.match(withExisting.rows[0].transferCandidates[0].feeConflict, /账本已有/);
  assert.throws(() => reconciliationOrder(withExisting, options), /账本已有同编号和金额的手续费/);
  const synthesized = applyOperations(workspace(), [
    entry('old-synthesized-fee', 'expense', { merchant: '转账手续费', amountMinor: '7',
      source: { provider: 'import-adjustment', externalId: 'ADJUST-FEE', orderId: 'TRANSFER-001' } }),
  ]);
  assert.throws(() => reconciliationOrder(preview(synthesized, [outgoing, incoming]), options), /账本已有/);
  const noMatch = preview(existing, [outgoing, incoming].map(item => ({ ...item, orderId: 'INDEPENDENT-TRANSFER' })));
  assert.equal(reconciliationOrder(noMatch, options)[0].feeMinor, '7');
});

test('existing transfer matches respect known opposite sides, settlement windows, valid account mapping and reversals', () => {
  const state = applyOperations(workspace(), [
    entry('wallet-to-bank', 'transfer', { toAccountId: 'bank' }),
    entry('bank-to-wallet', 'transfer', { accountId: 'bank', toAccountId: 'wallet' }),
    entry('bank-to-other', 'transfer', { accountId: 'bank', toAccountId: 'other' }),
    entry('reverted-transfer', 'reversal', { accountId: 'bank', linkedTransactionId: 'bank-to-other' }),
  ]);
  const listed = preview(state, [
    row(2, 'transfer', { date: '2026-11-11', accountId: 'bank', transferDirection: 'incoming' }),
    row(3, 'transfer', { accountId: 'bank', transferDirection: 'outgoing' }),
    row(4, 'transfer', { date: '2026-11-12', accountId: 'bank' }),
    row(5, 'transfer', { accountId: null, transferDirection: 'outgoing' }),
  ]);
  assert.deepEqual(listed.rows.map(item => item.evidenceCandidates ?? []), [
    ['wallet-to-bank'], ['bank-to-wallet'], [], [],
  ]);
  assert.throws(() => reconciliationOrder(listed, { 2: { include: true, attachTo: 'bank-to-wallet' } }), /无效/);
  assert.throws(() => transferSides(listed.rows[1], { toAccountId: 'wallet', incoming: true }, listed), /相反/);
  assert.throws(() => transferSides(listed.rows[1], { toAccountId: 'bank' }, listed), /不同/);
});

test('existing transfers allow complementary receipt sides but exclude occupied sides and duplicate batch attachment', () => {
  const transfers = [
    row(2, 'transfer', { accountId: 'wallet', transferDirection: 'outgoing' }),
    row(3, 'transfer', { accountId: 'wallet', transferDirection: 'outgoing' }),
    row(4, 'transfer', { accountId: 'bank', transferDirection: 'incoming' }),
  ];
  const unpaid = applyOperations(workspace(), [entry('existing-transfer', 'transfer', { toAccountId: 'bank' })]);
  const attach = { include: true, attachTo: 'existing-transfer' };
  const listed = preview(unpaid, transfers);
  assert.equal(reconciliationOrder(listed, { 2: attach, 4: attach }).length, 2);
  assert.throws(() => reconciliationOrder(listed, { 2: attach, 3: attach }), /同一侧/);

  const posted = applyOperations(unpaid, [op('out-proof', 'source.link', {
    transactionId: 'existing-transfer', source: source('OUT-RECEIPT', { evidence: {
      line: 8, accountLabel: '合成钱包', status: '成功', direction: 'outgoing',
    } }),
  })]);
  const after = preview(posted, transfers);
  assert.deepEqual(after.rows.map(item => item.evidenceCandidates), [[], [], ['existing-transfer']]);
  assert.deepEqual(validateWorkspace(posted), posted);
});

test('numbered equal and fee candidates rank ahead of a long list of equally valued transfers', () => {
  const anchor = row(2, 'transfer', { transferDirection: 'outgoing', orderId: 'PAIR-REF' });
  const unrelated = Array.from({ length: 30 }, (_, index) =>
    row(index + 3, 'transfer', { accountId: 'bank', transferDirection: 'incoming' }));
  const numbered = row(33, 'transfer', { accountId: 'bank', transferDirection: 'incoming', orderId: 'PAIR-REF' });
  const fee = row(34, 'transfer', { accountId: 'bank', transferDirection: 'incoming', orderId: 'PAIR-REF', amountMinor: '9980' });
  const { rows } = preview(workspace(), [anchor, ...unrelated, numbered, fee]);
  const candidates = rows[0].transferCandidates;
  assert.equal(candidates.length, 15);
  assert.equal(candidates[0].line, 33);
  assert.equal(candidates[1].line, 34);
  assert.equal(candidates[1].feeMinor, '20');
  assert.deepEqual(candidates.slice(2).map(item => item.line), unrelated.slice(0, 13).map(item => item.line));
});

test('an already imported original keeps its known same-day timestamp during refund matching', () => {
  const state = applyOperations(workspace(), [entry('known-time-purchase', 'expense', {
    source: source('ORIGINAL-TIME', { evidence: {
      line: 8, accountLabel: '合成钱包', status: '支付成功', date: '2026-11-10', time: '16:00:00',
    } }),
  })]);
  const listed = preview(state, [
    row(2, 'refund', { originalOrderId: 'ORIGINAL-TIME', time: '15:59:59' }),
    row(3, 'refund', { originalOrderId: 'ORIGINAL-TIME', time: '16:00:01' }),
  ]);
  assert.deepEqual(listed.rows[0].refundCandidates, []);
  assert.equal(listed.rows[1].refundCandidates[0].transactionId, 'known-time-purchase');
});

test('only a confirmed interpersonal transfer may be posted as an external income or expense', () => {
  const listed = preview(workspace(), [
    row(2, 'transfer', { transferDirection: 'incoming', allowExternal: true }),
    row(3, 'transfer', { transferDirection: 'incoming' }),
  ]);
  assert.equal(reconciliationOrder(listed, { 2: { include: true, asKind: 'income' } })[0].selection.asKind, 'income');
  assert.throws(() => reconciliationOrder(listed, { 2: { include: true, asKind: 'expense' } }), /不能/);
  assert.throws(() => reconciliationOrder(listed, { 3: { include: true, asKind: 'income' } }), /不能/);
});

test('typed source identities keep reused raw IDs while preserving legacy duplicate checks', () => {
  const legacy = applyOperations(workspace(), [
    entry('purchase', 'expense', { source: source('shared-platform-id') }),
  ]);
  const reimbursement = entry('refund', 'refund', {
    amountMinor: '2000', linkedTransactionId: 'purchase',
    source: source('shared-platform-id', { identity: 'refund:shared-platform-id' }),
  });
  const both = applyOperations(legacy, [reimbursement]);
  assert.deepEqual(validateWorkspace(both), both);
  assert.deepEqual(both.transactions.map(tx => tx.source.externalId), ['shared-platform-id', 'shared-platform-id']);
  assert.equal(both.transactions[1].source.identity, 'refund:shared-platform-id');
  assert.throws(() => applyOperations(both, [{
    ...reimbursement, id: 'copy-refund',
  }]), error => error.code === 'duplicate_source');
  assert.throws(() => applyOperations(both, [
    entry('copy-purchase', 'expense', { source: source('shared-platform-id') }),
  ]), error => error.code === 'duplicate_source');
});

test('batch reversal rolls back imported journals in dependency order and retains two-sided receipts', () => {
  const batchId = 'synthetic-batch';
  const state = applyOperations(workspace(), [
    entry('manual', 'expense', { amountMinor: '5100' }),
    op('manual-proof', 'source.link', {
      transactionId: 'manual', source: source('attached-only', { batchId }),
    }),
    entry('charge', 'expense', { source: source('charge-raw', { batchId }) }),
    entry('credit', 'refund', { date: '2026-11-11', linkedTransactionId: 'charge', amountMinor: '2800',
      source: source('refund-raw', { batchId }) }),
    entry('transfer', 'transfer', { toAccountId: 'bank', source: source('outgoing-raw', { batchId }) }),
    op('incoming-proof', 'source.link', {
      transactionId: 'transfer', source: source('incoming-raw', { batchId: 'other-statement' }),
    }),
    entry('income', 'income', { amountMinor: '1800', source: source('income-raw', { batchId }) }),
  ]);
  const options = { batchId, date: '2026-11-20', operationPrefix: 'reverse-this' };
  const operations = planImportedBatchReversal(state, options);
  assert.equal(operations[0].data.linkedTransactionId, 'credit');
  assert.deepEqual(operations.map(item => item.id), ['reverse-this-1', 'reverse-this-2', 'reverse-this-3', 'reverse-this-4']);
  assert.ok(!operations.some(item => item.data.linkedTransactionId === 'manual'));
  const reversed = applyOperations(state, operations);
  assert.equal(report(reversed).expenseMinor, '5100');
  assert.equal(report(reversed).incomeMinor, '0');
  assert.equal(report(reversed).refundMinor, '0');
  assert.equal(report(reversed).balances.find(account => account.accountId === 'bank').amountMinor, '0');
  assert.deepEqual(reversed.transactions.slice(0, state.transactions.length), state.transactions);
  assert.deepEqual(validateWorkspace(reversed), reversed);
  assert.deepEqual(planImportedBatchReversal(reversed, options), []);
  assert.throws(() => applyOperations(reversed, [
    entry('accidental-re-import', 'expense', { source: source('charge-raw', { batchId: 'future-import' }) }),
  ]), error => error.code === 'duplicate_source');
});

test('an active foreign refund blocks reversal of the original batch, but its own batch can be reversed first', () => {
  const state = applyOperations(workspace(), [
    entry('purchase', 'expense', { source: source('purchase-raw', { batchId: 'purchase-batch' }) }),
    entry('separate', 'income', { source: source('other-raw', { batchId: 'purchase-batch' }) }),
    entry('refund', 'refund', { date: '2026-11-12', linkedTransactionId: 'purchase', amountMinor: '1000',
      source: source('refund-raw', { batchId: 'refund-batch' }) }),
  ]);
  const first = { batchId: 'purchase-batch', date: '2026-11-18', operationPrefix: 'reverse-purchase' };
  assert.throws(() => planImportedBatchReversal(state, first), /有效退款/);
  assert.equal(state.transactions.length, 3);
  const clearRefund = planImportedBatchReversal(state, {
    batchId: 'refund-batch', date: '2026-11-18', operationPrefix: 'reverse-refund',
  });
  assert.deepEqual(clearRefund.map(item => item.data.linkedTransactionId), ['refund']);
  const onlyPurchase = applyOperations(state, clearRefund);
  assert.equal(report(onlyPurchase).expenseMinor, '10000');
  const cleared = applyOperations(onlyPurchase, planImportedBatchReversal(onlyPurchase, first));
  assert.equal(report(cleared).expenseMinor, '0');
  assert.equal(report(cleared).incomeMinor, '0');
});

test('batch reversal preflights real calendar dates and rejects backdating before dependent reversals', () => {
  const state = applyOperations(workspace(), [
    entry('purchase', 'expense', { source: source('purchase-raw', { batchId: 'batch' }) }),
    entry('refund', 'refund', { date: '2026-11-12', linkedTransactionId: 'purchase', amountMinor: '1000' }),
    entry('refund-reversal', 'reversal', { date: '2026-11-19', linkedTransactionId: 'refund', amountMinor: '1000' }),
  ]);
  const options = { batchId: 'batch', date: '2026-11-18', operationPrefix: 'disallowed' };
  assert.throws(() => planImportedBatchReversal(state, options), error => error.code === 'active_refunds');
  assert.throws(() => planImportedBatchReversal(state, { ...options, date: '2026-11-31' }),
    error => error.code === 'invalid_date');
  assert.throws(() => planImportedBatchReversal(state, { ...options, batchId: undefined }), /批次/);
  assert.equal(state.transactions.length, 3);
});
