import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyOperation, applyOperations, createOperation, createWorkspace, formatMinor, isActiveCategory,
  parseMinor, report, transactionSources, validateWorkspace,
} from '../src/core.mjs';

const start = () => createWorkspace({ id: 'test-workspace', name: '合成测试账本' });

function op(id, type, data) {
  return createOperation(type, data, id);
}

function tx(id, data) {
  return op(id, 'transaction.add', { date: '2026-11-16', accountId: 'cash', ...data });
}

const code = expected => error => error.code === expected;

test('yuan converts exactly, even above Number.MAX_SAFE_INTEGER', () => {
  assert.equal(parseMinor('9007199254740993.01'), '900719925474099301');
  assert.equal(parseMinor(' 00012.3 '), '1230');
  assert.equal(parseMinor('-0.01'), '-1');
  assert.equal(parseMinor('-0'), '0');
  assert.equal(formatMinor('-1'), '-0.01');
  assert.equal(formatMinor('900719925474099301'), '9007199254740993.01');
  for (const invalid of ['0.001', '1,000.00', '1e2', 'Infinity', 1]) {
    assert.throws(() => parseMinor(invalid), code('invalid_amount'));
  }
});

test('operations are immutable with deterministic rejection of malformed or changed retries', () => {
  const initial = start();
  const first = op('new-account', 'account.add', { name: '银行卡', kind: 'asset' });
  const workspace = applyOperation(initial, first);
  assert.equal(initial.accounts.length, 1);
  assert.equal(workspace.revision, 1);
  first.data.name = '篡改';
  assert.equal(workspace.operations[0].data.name, '银行卡');
  assert.equal(applyOperation(workspace, op('new-account', 'account.add', { kind: 'asset', name: '银行卡' })), workspace);
  assert.throws(() => applyOperation(workspace, first), code('operation_conflict'));
  assert.throws(() => applyOperation(workspace, { ...first, workspaceId: 'ignored' }), code('invalid_input'));
  assert.throws(() => applyOperation(workspace, tx('bad-date', {
    kind: 'expense', date: '2026-02-29', amountMinor: '1',
  })), code('invalid_date'));
  assert.throws(() => applyOperation(workspace, tx('bad-amount', {
    kind: 'expense', amountMinor: 1,
  })), code('invalid_amount'));
});

test('custom category IDs survive move, archive and restore with intact historical rows', () => {
  let workspace = applyOperations(start(), [
    op('coffee-special', 'category.add', { direction: 'expense', name: '实验室咖啡', parentId: 'expense-coffee' }),
    tx('coffee', { kind: 'expense', amountMinor: '1210', splits: [{ categoryId: 'coffee-special', amountMinor: '1210' }] }),
    op('move', 'category.update', { id: 'coffee-special', parentId: 'expense-education', name: '实验室饮品' }),
    op('archive', 'category.update', { id: 'expense-education', archived: true }),
  ]);
  assert.equal(isActiveCategory(workspace.categories, 'coffee-special'), false);
  assert.equal(workspace.transactions[0].splits[0].categoryId, 'coffee-special');
  assert.equal(report(workspace).byCategory.find(row => row.categoryId === 'expense-education').amountMinor, '1210');
  assert.throws(() => applyOperation(workspace, tx('new-coffee', {
    kind: 'expense', amountMinor: '1', splits: [{ categoryId: 'coffee-special', amountMinor: '1' }],
  })), code('category_archived'));
  workspace = applyOperation(workspace, op('restore', 'category.update', { id: 'expense-education', archived: false }));
  assert.equal(isActiveCategory(workspace.categories, 'coffee-special', 'expense'), true);
  assert.throws(() => applyOperation(workspace, op('cycle', 'category.update', {
    id: 'expense-education', parentId: 'coffee-special',
  })), code('category_cycle'));
  assert.throws(() => applyOperation(workspace, op('duplicate', 'category.add', {
    direction: 'expense', name: ' 实验室饮品 ', parentId: 'expense-education',
  })), code('duplicate_name'));
  assert.throws(() => applyOperation(workspace, op('wrong-type', 'category.add', {
    direction: 'income', name: '分类', parentId: 'expense-education',
  })), code('category_direction'));
});

test('split and transfer postings balance and calendar report rows can be reconciled exactly', () => {
  const workspace = applyOperations(start(), [
    op('bank', 'account.add', { name: '银行账户', kind: 'asset' }),
    op('project', 'project.add', { name: '校园研究项目' }),
    op('tag', 'tag.add', { name: '校园' }),
    tx('earlier', { kind: 'income', date: '2026-11-01', amountMinor: '50' }),
    tx('salary', { kind: 'income', amountMinor: '900719925474099301' }),
    tx('shopping', {
      kind: 'expense', amountMinor: '20000', tagIds: ['tag'], projectId: 'project',
      splits: [
        { categoryId: 'expense-campus-meals', amountMinor: '8000' },
        { categoryId: 'expense-supplies', amountMinor: '12000' },
      ],
    }),
    tx('transfer', { kind: 'transfer', toAccountId: 'bank', amountMinor: '2500' }),
    tx('future', { kind: 'expense', date: '2026-12-01', amountMinor: '5000' }),
  ]);
  for (const transaction of workspace.transactions) {
    assert.equal(transaction.postings.reduce((sum, posting) => sum + BigInt(posting.amountMinor), 0n), 0n);
  }
  const summary = report(workspace, { from: '2026-11-16', to: '2026-11-16' });
  assert.equal(summary.incomeMinor, '900719925474099301');
  assert.equal(summary.expenseMinor, '20000');
  assert.equal(summary.netMinor, '900719925474079301');
  assert.deepEqual(summary.transactionIds, ['salary', 'shopping', 'transfer']);
  assert.equal(summary.timeline[0].expenseMinor, '20000');
  const living = summary.byCategory.find(row => row.categoryId === 'expense-living');
  assert.equal(living.amountMinor, '20000');
  assert.equal(living.directMinor, '0');
  assert.deepEqual(living.transactions, [{ transactionId: 'shopping', amountMinor: '20000' }]);
  const cash = summary.balances.find(row => row.accountId === 'cash');
  assert.equal(cash.amountMinor, '900719925474076851');
  assert.equal(cash.transactions[0].transactionId, 'earlier');
  assert.equal(cash.transactions.reduce((total, item) => total + BigInt(item.amountMinor), 0n).toString(), cash.amountMinor);
  assert.throws(() => applyOperation(workspace, tx('bad-split', {
    kind: 'expense', amountMinor: '50', splits: [{ categoryId: 'expense-food', amountMinor: '49' }],
  })), code('split_total'));
  assert.throws(() => applyOperation(workspace, tx('foreign-category', {
    kind: 'expense', amountMinor: '50', splits: [{ categoryId: 'other-workspace', amountMinor: '50' }],
  })), code('unknown_reference'));
});

test('refund caps account for partial splits, backdated refunds and reversal dates', () => {
  function refund(id, date, amountMinor, splits) {
    return tx(id, { kind: 'refund', linkedTransactionId: 'shop', date, amountMinor, splits });
  }
  const workspace = applyOperations(start(), [
    tx('shop', {
      kind: 'expense', date: '2026-11-01', amountMinor: '1000',
      splits: [
        { categoryId: 'expense-food', amountMinor: '300' },
        { categoryId: 'expense-supplies', amountMinor: '700' },
      ],
    }),
    refund('back', '2026-11-10', '500'),
  ]);
  assert.deepEqual(workspace.transactions[1].splits, [
    { categoryId: 'expense-food', amountMinor: '300' },
    { categoryId: 'expense-supplies', amountMinor: '200' },
  ]);
  assert.throws(() => applyOperation(workspace, refund('over', '2026-11-04', '501')), code('refund_limit'));
  assert.throws(() => applyOperation(workspace, refund('wrong-split', '2026-11-13', '1', [
    { categoryId: 'expense-food', amountMinor: '1' },
  ])), code('refund_limit'));
  assert.throws(() => applyOperation(workspace, tx('reverse-shop', {
    kind: 'reversal', amountMinor: '1000', linkedTransactionId: 'shop',
  })), code('active_refunds'));
  const reversed = applyOperations(workspace, [
    tx('reverse-back', { kind: 'reversal', amountMinor: '500', linkedTransactionId: 'back' }),
    tx('reverse-shop', { kind: 'reversal', amountMinor: '1000', linkedTransactionId: 'shop' }),
  ]);
  assert.equal(report(reversed).expenseMinor, '0');
  assert.equal(report(reversed).refundMinor, '0');
  assert.equal(report(reversed).balances[0].amountMinor, '0');
  const asOf = report(reversed, { from: '2026-11-10', to: '2026-11-15' });
  assert.equal(asOf.expenseMinor, '-500');
  assert.equal(asOf.refundMinor, '500');
  assert.equal(asOf.balances[0].amountMinor, '-500');
});

test('restore checks complete history, duplicate source IDs and derived postings', () => {
  const source = {
    provider: 'wechat', externalId: '190000000000000001', orderId: '订单 A', batchId: 'batch-1',
    evidence: { line: 14, accountLabel: '零钱', status: '支付成功' },
  };
  const workspace = applyOperations(start(), [
    op('rule', 'rule.add', { direction: 'expense', categoryId: 'expense-campus-meals', field: 'merchant',
      match: 'contains', text: '食堂', priority: 40 }),
    tx('imported', { kind: 'expense', amountMinor: '1800', source }),
  ]);
  assert.deepEqual(validateWorkspace(JSON.parse(JSON.stringify(workspace))), workspace);
  assert.deepEqual(workspace.transactions[0].source, source);
  assert.throws(() => applyOperation(workspace, tx('duplicate', { kind: 'expense', amountMinor: '1800', source })), code('duplicate_source'));

  const modified = structuredClone(workspace);
  modified.transactions[0].postings[0].amountMinor = '1';
  assert.throws(() => validateWorkspace(modified), code('invalid_backup'));
  modified.revision += 1;
  assert.throws(() => validateWorkspace(modified), code('invalid_backup'));
});

test('source links preserve external provenance on an existing journal entry without changing totals', () => {
  const primary = { provider: 'wechat', externalId: 'wx-424', orderId: 'shared-order' };
  const secondary = {
    provider: 'alipay', externalId: 'alipay-201', orderId: 'shared-order', batchId: 'other-batch',
    evidence: { line: 7, accountLabel: '银行卡', status: '成功', time: '12:30:41', counterparty: '合成测试商户' },
  };
  const workspace = applyOperation(start(), tx('entry', { kind: 'expense', amountMinor: '2450', source: primary }));
  const operation = op('attach-receipt', 'source.link', { transactionId: 'entry', source: secondary });
  const linked = applyOperation(workspace, operation);
  assert.equal(workspace.transactions[0].linkedSources, undefined);
  assert.equal(linked.transactions.length, 1);
  assert.equal(linked.transactions[0].postings, workspace.transactions[0].postings);
  assert.deepEqual(transactionSources(linked.transactions[0]), [primary, secondary]);
  assert.deepEqual(report(linked), report(workspace));
  assert.equal(applyOperation(linked, operation), linked);
  assert.throws(() => applyOperation(linked, tx('duplicate-evidence', {
    kind: 'expense', amountMinor: '2450', source: secondary,
  })), code('duplicate_source'));
  assert.throws(() => applyOperation(linked, op('link-again', 'source.link', {
    transactionId: 'entry', source: primary,
  })), code('duplicate_source'));
  assert.throws(() => applyOperation(linked, op('link-foreign', 'source.link', {
    transactionId: 'other-book-entry', source: { provider: 'alipay', externalId: 'new' },
  })), code('unknown_reference'));
  assert.throws(() => applyOperation(workspace, op('bad-source-time', 'source.link', {
    transactionId: 'entry', source: { ...secondary, evidence: { ...secondary.evidence, time: '12:60:41' } },
  })), code('invalid_input'));
  assert.deepEqual(validateWorkspace(JSON.parse(JSON.stringify(linked))), linked);
});

test('opening balances are signed equity postings with one active entry per account', () => {
  const workspace = applyOperations(start(), [
    op('credit-card', 'account.add', { name: '信用卡', kind: 'liability' }),
    tx('opening-cash', { kind: 'opening', date: '2026-11-01', amountMinor: '12300', balanceDirection: 'debit' }),
    tx('opening-card', { kind: 'opening', accountId: 'credit-card', amountMinor: '555', balanceDirection: 'credit' }),
  ]);
  assert.throws(() => applyOperation(workspace, tx('another', {
    kind: 'opening', amountMinor: '1', balanceDirection: 'debit',
  })), code('duplicate_opening'));
  assert.equal(workspace.transactions[1].postings[1].accountId, '@equity');
  const summary = report(workspace, { from: '2026-11-16' });
  assert.equal(summary.incomeMinor, '0');
  assert.equal(summary.expenseMinor, '0');
  assert.deepEqual(summary.transactionIds, []);
  assert.deepEqual(summary.balances, [
    { accountId: 'cash', amountMinor: '12300', transactions: [{ transactionId: 'opening-cash', amountMinor: '12300' }] },
    { accountId: 'credit-card', amountMinor: '-555', transactions: [{ transactionId: 'opening-card', amountMinor: '-555' }] },
  ]);
  const corrected = applyOperations(workspace, [
    tx('undo-opening-cash', { kind: 'reversal', date: '2026-11-01', amountMinor: '12300', linkedTransactionId: 'opening-cash' }),
    tx('correct-opening-cash', { kind: 'opening', date: '2026-11-01', amountMinor: '12500', balanceDirection: 'debit' }),
  ]);
  assert.equal(report(corrected).balances[0].amountMinor, '12500');
  assert.deepEqual(validateWorkspace(JSON.parse(JSON.stringify(corrected))), corrected);
});

test('project cost uses earmarked support and inherits project links when refunding and reversing', () => {
  const workspace = applyOperations(start(), [
    op('laptop', 'project.add', { name: '电脑购置（合成测试）' }),
    tx('computer', { kind: 'expense', amountMinor: '700000', projectId: 'laptop' }),
    tx('fund-one', { kind: 'income', amountMinor: '300000', projectId: 'laptop', projectFunding: true }),
    tx('fund-two', { kind: 'income', amountMinor: '200000', projectId: 'laptop', projectFunding: true }),
    tx('plain-income', { kind: 'income', amountMinor: '100000', projectId: 'laptop' }),
    tx('partial-refund', { kind: 'refund', amountMinor: '30000', linkedTransactionId: 'computer' }),
  ]);
  assert.throws(() => applyOperation(workspace, tx('unlinked-support', {
    kind: 'income', amountMinor: '1', projectFunding: true,
  })), code('invalid_funding'));
  assert.equal(Object.hasOwn(workspace.transactions[0], 'projectFunding'), false);
  const [project] = report(workspace).byProject;
  assert.equal(project.grossExpenseMinor, '700000');
  assert.equal(project.expenseMinor, '670000');
  assert.equal(project.incomeMinor, '600000');
  assert.equal(project.earmarkedFundingMinor, '500000');
  assert.equal(project.personalCostMinor, '170000');
  assert.equal(project.transactions.reduce((sum, item) => sum + BigInt(item.personalCostMinor), 0n), 170000n);

  const corrected = applyOperation(workspace, tx('undo-support', {
    kind: 'reversal', date: '2026-11-17', linkedTransactionId: 'fund-two', amountMinor: '200000',
  }));
  assert.equal(report(corrected).byProject[0].personalCostMinor, '370000');
  assert.equal(report(corrected, { to: '2026-11-16' }).byProject[0].personalCostMinor, '170000');
  assert.equal(report(corrected, { from: '2026-11-17' }).byProject[0].earmarkedFundingMinor, '-200000');
});
