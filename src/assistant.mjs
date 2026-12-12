import { FALLBACK_CATEGORIES, LedgerError, report } from './core.mjs';

export const ASSISTANT_INTENTS = Object.freeze([
  'overview', 'spending', 'income', 'refunds', 'review', 'largest', 'accounts', 'compare',
]);

export const PERIOD_PATTERN = /^(?!0000)\d{4}-(?:0[1-9]|1[0-2])$/u;

export function monthRange(period, through) {
  if (typeof period !== 'string' || !PERIOD_PATTERN.test(period)) {
    throw new LedgerError('invalid_period', '请选择有效的年月 YYYY-MM');
  }
  const start = period + '-01';
  const end = new Date(start + 'T00:00:00Z');
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  const last = end.toISOString().slice(0, 10);
  if (through !== undefined && (typeof through !== 'string' || !/^\d{4}-\d\d-\d\d$/u.test(through)
    || through < start || through > last)) {
    throw new LedgerError('invalid_period', '截止日必须在所选月份内');
  }
  return { from: start, to: through ?? last };
}

export function previousMonth(period) {
  const end = new Date(monthRange(period).from + 'T00:00:00Z');
  end.setUTCDate(0);
  const previous = end.toISOString().slice(0, 7);
  if (!PERIOD_PATTERN.test(previous)) throw new LedgerError('invalid_period', '没有更早的月份');
  return previous;
}

export function comparisonRange(period, current) {
  const previous = monthRange(previousMonth(period));
  if (monthRange(period).to === current.to) return previous;
  // An unfinished month is compared with the same elapsed days, capped at month-end.
  const through = previous.from.slice(0, 8) + current.to.slice(8);
  return { from: previous.from, to: through < previous.to ? through : previous.to };
}

// Conservative local grammar. Never interpret a merchant, note, or a model-generated
// command as a program. An unrecognised qualifier must not turn into a global total.
const questions = [
  ['compare', /^(?:环比|对比|月度对比|收支变化|(?:净?支出|开销|消费|收入)?(?:跟|和|相比|比|对比)?上个?月(?:相比)?(?:多花了?多少|少花了?多少|[多少]了?多少|差多少|比怎么样|有什么变化|有什么不同|对比|相比)|(?:为什么)?(?:支出|开销|花费)(?:变化|增加了多少|变多了|变少了))$/u],
  ['overview', /^(?:收支(?:情况|总结|概览|是多少|怎么样|分析)?|概览|总结|月报|净收支|结余(?:多少|了多少)?|存下了多少(?:钱)?)$/u],
  ['largest', /^(?:(?:最大|最高)(?:的)?(?:一笔|几笔)?(?:开销|消费|支出)(?:是哪些|是什么|是多少)?|哪(?:一笔|几笔|笔)(?:支出|消费)?(?:花得最多|最大|最高)|大额支出)$/u],
  ['review', /^(?:未分类(?:的)?(?:交易|流水|账单|收支)?|待整理|有哪些未分类(?:的)?(?:交易|流水|账单)?|哪些(?:交易|流水|账单)?(?:还)?没(?:有)?分类|整理(?:一下)?(?:流水|账单|分类|未分类(?:流水|账单)?)?)$/u],
  ['accounts', /^(?:(?:各个?|所有)?账户(?:余额|还?有多少|还?剩多少)|还?剩多少|余额(?:多少|是多少)?|净资产|资金余额)$/u],
  ['refunds', /^(?:退款(?:明细|情况|总额|多少|有多少|是多少|了多少)?|退(?:回)?了多少(?:款|钱)?|有哪些退款)$/u],
  ['income', /^(?:收入(?:明细|来源|情况|有多少|多少|是多少)?|赚(?:了)?多少|钱从哪(?:里|儿)?来(?:的)?)$/u],
  ['spending', /^(?:净?支出(?:明细|分布|分类|多少|是多少|情况)?|消费(?:明细|多少|情况)?|开销|花(?:费)?(?:了)?多少|钱(?:都)?花(?:到|在|去)?哪(?:里|儿)?(?:了|最多)?|哪(?:一|个)?类(?:别)?(?:花(?:得|的)?|支出|消费)最多)$/u],
];

export function parseQuestion(question, categories = []) {
  if (typeof question !== 'string' || question.length > 200) return null;
  let text = question.normalize('NFKC').trim().replace(/[?。！!]+$/u, '').replace(/\s+/gu, '')
    .replace(/^(?:请)?(?:帮我|给我)?(?:看看|查一下|分析一下|查查|查询|看一下|算一下|统计一下)?我?(?:的)?/u, '');
  const compare = questions[0][1];
  let period = 'current';
  if (!compare.test(text) && /^上个?月/u.test(text)) period = 'previous';
  if (!compare.test(text)) text = text.replace(/^(?:这(?:个)?月|本月|上个?月|当月)(?:里|的)?我?/u, '');
  text = text.replace(/^(?:一共|总共|合计)/u, '').replace(/(?:块钱|元|钱)$/u, '');
  const intent = questions.find(([, pattern]) => pattern.test(text))?.[0];
  if (intent) return { intent, period };
  const named = /^(商户|标签|事项)[:：]?(.+?)(?:的)?(净?支出|收入|花了多少|净承担)(?:多少|是多少)?$/u.exec(text);
  if (named && (named[3] !== '净承担' || named[1] === '事项')) {
    return { intent: named[3] === '收入' ? 'income' : 'spending', period,
      filter: { kind: named[1], name: named[2], personalCost: named[3] === '净承担' } };
  }
  const category = /^(.+?)(?:的)?(净?支出|收入|花了多少|消费|赚了多少)(?:多少|是多少)?$/u.exec(text);
  if (category) {
    const income = ['收入', '赚了多少'].includes(category[2]);
    const matches = categories.filter(item => item.direction === (income ? 'income' : 'expense')
      && item.name.normalize('NFKC').replace(/\s+/gu, '') === category[1]);
    if (matches.length === 1) return { intent: income ? 'income' : 'spending', period, categoryId: matches[0].id };
  }
  return null;
}

function totals(result) {
  const { incomeMinor, grossExpenseMinor, refundMinor, expenseMinor, netMinor } = result;
  return { incomeMinor, grossExpenseMinor, refundMinor, expenseMinor, netMinor };
}

// Export only an allow-list of amounts and counts. No IDs, labels, account balances,
// notes or arbitrary user-provided text belong in an aggregate-only tool response.
export function monthlyBrief(snapshot, period) {
  const range = monthRange(period);
  const result = report(snapshot, range);
  const activity = result.details.filter(row => row.incomeMinor !== '0' || row.expenseMinor !== '0');
  return {
    version: snapshot.revision, period, currency: result.currency, ...range, ...totals(result),
    activityCount: activity.length,
    refundEntryCount: activity.filter(row => row.refundMinor !== '0').length,
  };
}

const abs = value => value < 0n ? -value : value;
function descending(a, b) {
  return a === b ? 0 : a > b ? -1 : 1;
}

function categoryDrivers(snapshot, result, prior, direction) {
  const roots = new Set(snapshot.categories.filter(item => item.direction === direction && !item.parentId).map(item => item.id));
  const rows = new Map(result.byCategory.map(row => [row.categoryId, row]));
  const previous = new Map(prior?.byCategory.map(row => [row.categoryId, row]));
  return [...roots].filter(id => rows.has(id) || previous.has(id)).map(categoryId => {
    const row = rows.get(categoryId);
    const earlier = previous.get(categoryId);
    const amountMinor = row?.amountMinor ?? '0';
    const previousMinor = earlier?.amountMinor ?? '0';
    return { categoryId, amountMinor, transactions: row?.transactions ?? [],
      ...(prior ? { previousMinor, previousTransactions: earlier?.transactions ?? [],
        deltaMinor: (BigInt(amountMinor) - BigInt(previousMinor)).toString() } : {}) };
  }).sort((a, b) => prior ? descending(abs(BigInt(a.deltaMinor)), abs(BigInt(b.deltaMinor)))
    : descending(BigInt(a.amountMinor), BigInt(b.amountMinor)));
}

// Rank purchases made in the selected period by remaining cost through the cut-off.
// Refunds for older purchases affect the report, never the purchase ranking.
function largestPurchases(snapshot, result) {
  const byId = new Map(snapshot.transactions.map(tx => [tx.id, tx]));
  const costs = new Map();
  for (const { transactionId, expenseMinor } of result.details) {
    if (expenseMinor === '0') continue;
    const tx = byId.get(transactionId);
    const target = tx.kind === 'reversal' ? byId.get(tx.linkedTransactionId) : tx;
    const purchase = target.kind === 'refund' ? byId.get(target.linkedTransactionId) : target;
    const cost = costs.get(purchase.id) ?? { transactionId: purchase.id, amount: 0n, transactions: [] };
    cost.amount += BigInt(expenseMinor);
    cost.transactions.push({ transactionId, amountMinor: expenseMinor });
    costs.set(purchase.id, cost);
  }
  return [...costs.values()].filter(item => item.amount > 0n && item.transactions.some(tx => tx.transactionId === item.transactionId))
    .sort((a, b) => descending(a.amount, b.amount)).slice(0, 5)
    .map(({ transactionId, transactions, amount }) => ({ transactionId, amountMinor: amount.toString(), transactions }));
}

export function reviewQueue(snapshot, range) {
  const links = new Set(snapshot.transactions.map(tx => tx.linkedTransactionId).filter(Boolean));
  const reversed = new Set(snapshot.transactions.filter(tx => tx.kind === 'reversal' && tx.date <= range.to).map(tx => tx.linkedTransactionId));
  return snapshot.transactions.filter(tx => tx.date >= range.from && tx.date <= range.to
    && Object.hasOwn(FALLBACK_CATEGORIES, tx.kind) && !reversed.has(tx.id)
    && tx.splits.some(split => split.categoryId === FALLBACK_CATEGORIES[tx.kind]))
    .map(tx => ({ tx, locked: tx.splits.length !== 1 || links.has(tx.id) }))
    .sort((a, b) => Number(a.locked) - Number(b.locked) || b.tx.date.localeCompare(a.tx.date));
}

function filteredContributions(snapshot, result, intent, filter) {
  const normalize = name => name.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
  const key = normalize(filter.name);
  const field = filter.personalCost ? 'personalCostMinor' : intent === 'income' ? 'incomeMinor' : 'expenseMinor';
  const label = filter.personalCost ? '净承担' : intent === 'income' ? '收入' : '净支出';
  const lookup = items => {
    const found = items.filter(item => normalize(item.name) === key);
    if (found.length !== 1) throw new LedgerError('unknown_reference', '没有找到唯一匹配的名称，请检查输入。');
    return found[0];
  };
  let name, entries;
  if (filter.kind === '事项') {
    const project = lookup(snapshot.projects);
    name = project.name;
    entries = result.byProject.find(row => row.projectId === project.id)?.transactions ?? [];
  } else {
    const tag = filter.kind === '标签' ? lookup(snapshot.tags) : null;
    const merchants = tag ? [] : [...new Set(snapshot.transactions.map(tx => tx.merchant).filter(Boolean))];
    name = tag ? tag.name : lookup(merchants.map(merchant => ({ name: merchant }))).name;
    const byId = new Map(snapshot.transactions.map(tx => [tx.id, tx]));
    entries = result.details.filter(row => {
      let tx = byId.get(row.transactionId);
      if (tx.kind === 'reversal') tx = byId.get(tx.linkedTransactionId);
      if (tx.kind === 'refund') tx = byId.get(tx.linkedTransactionId);
      return tag ? tx.tagIds.includes(tag.id) : tx.merchant === name;
    });
  }
  const transactions = entries.filter(row => row[field] !== '0')
    .map(row => ({ transactionId: row.transactionId, amountMinor: row[field] }));
  const amountMinor = transactions.reduce((sum, row) => sum + BigInt(row.amountMinor), 0n).toString();
  return { title: filter.kind + ' · ' + name + ' · ' + label, amountMinor, transactions };
}

export function analyzeLedger(snapshot, { period, through, intent = 'overview', categoryId, filter }) {
  if (!ASSISTANT_INTENTS.includes(intent)) throw new LedgerError('invalid_intent', '无法识别此次查询');
  const range = monthRange(period, through);
  const base = { version: snapshot.revision, currency: snapshot.currency, intent, period, range };
  if (filter !== undefined && (!['spending', 'income'].includes(intent) || categoryId !== undefined
    || !['事项', '商户', '标签'].includes(filter?.kind) || typeof filter.name !== 'string' || !filter.name
    || (filter.personalCost && (filter.kind !== '事项' || intent !== 'spending')))) {
    throw new LedgerError('invalid_filter', '请指定一个有效的收支查询条件');
  }
  if (intent === 'review') return { ...base, queue: reviewQueue(snapshot, range) };
  const current = report(snapshot, range);
  if (filter) return { ...base, filtered: filteredContributions(snapshot, current, intent, filter) };
  if (categoryId !== undefined) {
    const category = snapshot.categories.find(item => item.id === categoryId);
    if (!category || intent !== (category.direction === 'income' ? 'income' : 'spending')) {
      throw new LedgerError('invalid_category', '查询分类与方向不符');
    }
    return { ...base, category: current.byCategory.find(row => row.categoryId === categoryId)
      ?? { categoryId, amountMinor: '0', transactions: [] } };
  }
  if (intent === 'largest') return { ...base, purchases: largestPurchases(snapshot, current) };
  if (intent === 'accounts') return { ...base, balances: current.balances };
  const previousRange = intent === 'compare' ? comparisonRange(period, range) : null;
  const prior = previousRange ? report(snapshot, previousRange) : null;
  const delta = prior ? Object.fromEntries(Object.entries(totals(current))
    .map(([key, value]) => [key, (BigInt(value) - BigInt(prior[key])).toString()])) : null;
  return {
    ...base, current: totals(current), details: current.details,
    ...(prior ? { previousRange, previous: totals(prior), previousDetails: prior.details, delta } : {}),
    categories: intent === 'refunds' ? [] : categoryDrivers(snapshot, current, prior, intent === 'income' ? 'income' : 'expense'),
  };
}
