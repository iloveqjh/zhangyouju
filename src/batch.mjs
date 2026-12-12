import { applyOperations, createOperation, parseMinor } from './core.mjs';
import { parseAgentTurn } from './agent.mjs';
import { createClassificationAdvisor } from './imports.mjs';

const key = tx => JSON.stringify([tx.date, tx.kind, tx.amountMinor,
  tx.merchant.normalize('NFKC').trim().toLowerCase()]);

export function draftBatch(record, input, date) {
  if (record.snapshot.kind === 'company') throw new Error('请先选择个人账本。');
  if (typeof input !== 'string' || input.length > 2000) throw new Error('一次最多输入 2,000 字。');
  const pieces = input.split(/[;；\r\n]+/u).map(text => text.trim()).filter(Boolean);
  if (pieces.length === 0 || pieces.length > 20) throw new Error('请填写 1 至 20 笔收支。');
  const { snapshot } = record;
  const advisor = createClassificationAdvisor(snapshot, undefined, record.preferences?.memory);
  const reversed = new Set(snapshot.transactions.filter(tx => tx.kind === 'reversal').map(tx => tx.linkedTransactionId));
  const existing = new Map();
  for (const tx of snapshot.transactions) {
    if (tx.date === date && ['income', 'expense'].includes(tx.kind) && !reversed.has(tx.id)) existing.set(key(tx), tx.id);
  }
  const seen = new Map();
  const rows = pieces.map((text, i) => {
    const prefix = '第 ' + (i + 1) + ' 笔';
    const line = text.replace(/^(?:记一笔|记账)\s*/u, '');
    if (!/^(?:收入|支出)?[^\d]+?\s+\d+(?:\.\d{1,2})?元?$/u.test(line) || /[,，、+]|(?:还有|加上|和一笔)/u.test(line)) {
      throw new Error(prefix + '无法拆分，请用「午餐 18.50」格式，每行一笔。');
    }
    const parsed = parseAgentTurn('记一笔 ' + line, { snapshot, today: date });
    if (!parsed?.booking) throw new Error(prefix + '无法确认方向或日期，请只填写当天的收入、支出。');
    const { merchant, kind, amount } = parsed.booking;
    const amountMinor = parseMinor(amount);
    const row = { date, merchant, kind, amountMinor };
    const code = key(row);
    const previous = seen.get(code);
    const existingId = existing.get(code);
    seen.set(code, i);
    return { ...row, suggestion: advisor(row), existingId, previous };
  });
  return { id: record.id, sequence: record.sequence, date, rows };
}

export function planBatch(record, draft, selections, date) {
  if (record.snapshot.kind === 'company' || record.id !== draft.id || record.sequence !== draft.sequence || date !== draft.date) {
    throw new Error('账本或日期已变化，请重新生成草稿。');
  }
  if (!Array.isArray(selections) || selections.length !== draft.rows.length) throw new Error('请重新核对每一笔。');
  let expense = 0n, income = 0n;
  const operations = [], included = new Set();
  draft.rows.forEach((row, i) => {
    const { include, accountId, categoryId, acceptRepeat } = selections[i];
    if (!include) return;
    if ((row.existingId || included.has(key(row))) && !acceptRepeat) throw new Error('第 ' + (i + 1) + ' 笔可能重复，请核对后确认或取消选择。');
    const { kind, amountMinor, merchant, date } = row;
    included.add(key(row));
    if (kind === 'expense') expense += BigInt(amountMinor);
    else income += BigInt(amountMinor);
    operations.push(createOperation('transaction.add', { kind, date, merchant, amountMinor, accountId,
      splits: [{ categoryId, amountMinor }] }));
  });
  if (!operations.length) throw new Error('请至少选择一笔。');
  applyOperations(record.snapshot, operations);
  return { operations, incomeMinor: String(income), expenseMinor: String(expense) };
}
