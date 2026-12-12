import { LedgerError, report, formatMinor } from './core.mjs';
import { monthRange, previousMonth, PERIOD_PATTERN } from './assistant.mjs';

const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const validId = value => typeof value === 'string' && /^[a-zA-Z0-9][\w.:-]{0,127}$/u.test(value);
const alertId = /^\d{4}-(?:0[1-9]|1[0-2])\/(?:budget|large|duplicate|recurring)\/[a-zA-Z0-9@_.:/-]{1,200}$/u;
const check = (test, message) => {
  if (!test) throw new LedgerError('invalid_watch', message);
};

// This is a device preference, never a ledger operation or an instruction from a model.
export function normalizeWatchPreferences(value = {}) {
  check(plain(value) && Object.keys(value).every(key => ['budgets', 'ignored'].includes(key)), '预算设置格式错误');
  const { budgets = [], ignored = [] } = value;
  check(Array.isArray(budgets) && budgets.length <= 5000, '预算设置须为列表，最多 5000 项');
  check(Array.isArray(ignored) && ignored.length <= 10000
    && ignored.every(id => typeof id === 'string' && alertId.test(id)), '忽略记录无效或超过 10000 项，请清理记录');
  const keys = new Set();
  const normalized = budgets.map(item => {
    check(plain(item) && Object.keys(item).every(key => ['period', 'categoryId', 'limitMinor'].includes(key)), '预算字段无效');
    const { period, categoryId, limitMinor } = item;
    check(typeof period === 'string' && PERIOD_PATTERN.test(period), '请指定预算月份');
    check(categoryId === null || validId(categoryId), '预算分类 ID 无效');
    check(typeof limitMinor === 'string' && /^[1-9]\d{0,37}$/u.test(limitMinor), '预算须大于 0，最多 38 位整数分');
    const key = period + '/' + (categoryId ?? '@total');
    check(!keys.has(key), '同一月、同一分类只能设置一项预算');
    keys.add(key);
    return { period, categoryId, limitMinor };
  });
  return { budgets: normalized, ignored: [...new Set(ignored)] };
}

// Allocate a single core report to calendar months. The core owns refund, reversal,
// split and parent-category calculations. Never add parent and child totals together.
function ledgerMonths(snapshot, periods, through, transactions) {
  const months = new Map(periods.map(period => [period, new Map()]));
  const data = report(snapshot, { from: periods[0] + '-01', to: through });
  function contribute(categoryId, transactionId, amountMinor) {
    if (amountMinor === '0') return;
    const month = months.get(transactions.get(transactionId).date.slice(0, 7));
    const group = month.get(categoryId) ?? { total: 0n, entries: [] };
    group.total += BigInt(amountMinor);
    group.entries.push({ transactionId, amountMinor });
    month.set(categoryId, group);
  }
  for (const row of data.details) contribute(null, row.transactionId, row.expenseMinor);
  for (const category of data.byCategory) {
    if (category.direction !== 'expense') continue;
    for (const entry of category.transactions) contribute(category.categoryId, entry.transactionId, entry.amountMinor);
  }
  return (period, categoryId = null) => {
    const row = months.get(period).get(categoryId);
    return { period, expenseMinor: String(row?.total ?? 0n), entries: row?.entries ?? [] };
  };
}

function suggestion(categoryId, prior, readMonth) {
  const basis = prior.map(period => readMonth(period, categoryId)).filter(item => item.entries.length);
  if (basis.filter(item => BigInt(item.expenseMinor) > 0n).length < 2) return null;
  const sum = basis.reduce((value, item) => value + BigInt(item.expenseMinor), 0n);
  const count = BigInt(basis.length);
  const limit = (sum + count / 2n) / count;
  if (limit <= 0n || String(limit).length > 38) return null;
  return { categoryId, limitMinor: String(limit), basis };
}

const ids = entries => entries.map(row => row.transactionId);
function budgetState(budget, readMonth) {
  const row = readMonth(budget.period, budget.categoryId);
  const limit = BigInt(budget.limitMinor);
  const used = BigInt(row.expenseMinor);
  const status = used > limit ? 'over' : used === limit ? 'reached' : used * 5n >= limit * 4n ? 'near' : 'ok';
  return { ...budget, ...row, remainingMinor: String(limit - used), status, transactionIds: ids(row.entries) };
}

function budgetAlert(budget, categories) {
  const { period, categoryId, limitMinor, status, expenseMinor, remainingMinor, transactionIds } = budget;
  const name = categoryId === null ? '总预算' : (categories.get(categoryId)?.name ?? '原分类') + '预算';
  const text = status === 'over' ? '已超出 ¥' + formatMinor(String(-BigInt(remainingMinor)))
    : status === 'reached' ? '已用完' : '已使用至少 80%';
  return {
    id: `${period}/budget/${categoryId ?? '@total'}/${limitMinor}/${status}`,
    kind: 'budget', categoryId, title: name + text, transactionIds,
    message: `净支出 ¥${formatMinor(expenseMinor)}，上限 ¥${formatMinor(limitMinor)}。`,
  };
}

function purchaseAlerts(periods, transactions) {
  const period = periods.at(-1);
  const reversed = new Set(transactions.filter(item => item.kind === 'reversal').map(item => item.linkedTransactionId));
  const refunded = new Set(transactions.filter(item => item.kind === 'refund' && !reversed.has(item.id))
    .map(item => item.linkedTransactionId));
  const purchases = transactions.filter(item => item.kind === 'expense' && !reversed.has(item.id) && !refunded.has(item.id))
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  const history = purchases.filter(item => !item.date.startsWith(period));
  const alerts = [];
  const groups = new Map();
  const days = new Map();
  function append(map, key, item) {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(item);
  }

  for (const item of purchases) {
    const merchant = item.merchant.normalize('NFKC').trim().toLowerCase();
    if (merchant.length < 2 || /^(?:其他|未知|无商户|未填写|未分类|不详|商户|消费|支付|\/+|-+)$/u.test(merchant)) continue;
    const key = JSON.stringify([item.accountId, merchant, item.amountMinor]);
    if (item.date.startsWith(period)) append(days, item.date + key, item);
    if (item.date.slice(0, 7) >= periods.at(-3)) append(groups, key, item);
  }

  for (const group of days.values()) {
    if (group.length < 2) continue;
    const first = group[0];
    alerts.push({
      id: `${period}/duplicate/${first.id}/${group.length}`, kind: 'duplicate', title: '疑似重复扣款',
      message: `${first.date} 同一账户向同一商户支付 ${group.length} 笔，每笔 ¥${formatMinor(first.amountMinor)}。请核对是否分别消费。`,
      transactionIds: group.map(item => item.id),
    });
  }

  for (const group of groups.values()) {
    if (group.length !== 3 || new Set(group.map(item => item.date.slice(0, 7))).size !== 3) continue;
    const dates = group.map(item => Number(item.date.slice(-2)));
    if (Math.max(...dates) - Math.min(...dates) > 3) continue;
    alerts.push({
      id: period + '/recurring/' + group[2].id, kind: 'recurring', title: '可能有按月订阅',
      message: `同一账户、商户连续 3 个月各扣 ¥${formatMinor(group[2].amountMinor)}，扣款日相差至多 3 天。请核对是否续费。`,
      transactionIds: group.map(item => item.id),
    });
  }

  // Twice the median keeps even-sized samples exact, including half a cent.
  if (history.length >= 5 && new Set(history.map(item => item.date.slice(0, 7))).size >= 2) {
    const sorted = history.map(item => BigInt(item.amountMinor)).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
    const middle = Math.floor(sorted.length / 2);
    const twiceMedian = sorted[middle] + sorted[Math.floor((sorted.length - 1) / 2)];
    const threshold = (twiceMedian * 3n + 1n) / 2n;
    const basisIds = history.map(item => item.id);
    for (const item of purchases) {
      if (!item.date.startsWith(period) || BigInt(item.amountMinor) < 50000n || BigInt(item.amountMinor) < threshold) continue;
      alerts.push({
        id: period + '/large/' + item.id, kind: 'large', title: '单笔支出偏高',
        message: `¥${formatMinor(item.amountMinor)} 达到前 3 个月 ${history.length} 笔样本中位数的 3 倍且至少 ¥500.00。`,
        transactionIds: [item.id], basisIds,
      });
    }
  }
  return alerts;
}

export function buildWatch(snapshot, { period, through, preferences } = {}) {
  check(snapshot && snapshot.kind !== 'company', '预算提醒仅适用于个人账本');
  const { to } = monthRange(period, through);
  const settings = normalizeWatchPreferences(preferences);
  const periods = [period];
  while (periods.length < 4 && periods[0] !== '0001-01') periods.unshift(previousMonth(periods[0]));
  const transactions = snapshot.transactions.filter(item => item.date >= periods[0] + '-01' && item.date <= to);
  const readMonth = ledgerMonths(snapshot, periods, to, new Map(transactions.map(item => [item.id, item])));
  const categories = new Map(snapshot.categories.filter(row => row.direction === 'expense').map(row => [row.id, row]));
  const budgets = settings.budgets.filter(item => item.period === period).map(item => budgetState(item, readMonth));
  const trend = periods.map(month => readMonth(month));
  const suggestions = [null, ...categories.keys()].map(id => suggestion(id, periods.slice(0, -1), readMonth)).filter(Boolean);
  const candidates = budgets.filter(row => row.status !== 'ok').map(row => budgetAlert(row, categories))
    .concat(purchaseAlerts(periods, transactions));
  const ignored = new Set(settings.ignored);
  const alerts = candidates.filter(item => !ignored.has(item.id));
  return {
    period, through: to, expenseMinor: trend.at(-1).expenseMinor, trend, suggestions, budgets,
    total: budgets.find(item => item.categoryId === null) ?? null,
    alerts, alertCount: alerts.length, dismissed: candidates.filter(item => ignored.has(item.id)),
  };
}
