const SCHEMA_VERSION = 1;
const CURRENCY = 'CNY';
const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u;
const MINOR_PATTERN = /^(?:0|-?[1-9]\d*)$/u;
const DATE_PATTERN = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/u;
const TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/u;
const MAX_CATEGORY_DEPTH = 8;

export const COUNTERPARTS = Object.freeze({ income: '@income', expense: '@expense', equity: '@equity' });
export const FALLBACK_CATEGORIES = Object.freeze({
  income: 'income-uncategorized',
  expense: 'expense-uncategorized',
});

// Seed identifiers and labels are part of backup schema v1 and must remain stable.
const CATEGORY_SEED = [
  ['expense-uncategorized', '未分类支出'],
  ['expense-living', '生活消费'],
  ['expense-food', '餐饮', 'expense-living'],
  ['expense-campus-meals', '学校食堂', 'expense-food'],
  ['expense-delivery', '外卖', 'expense-food'],
  ['expense-coffee', '咖啡饮品', 'expense-food'],
  ['expense-transport', '交通', 'expense-living'],
  ['expense-transit', '公交地铁', 'expense-transport'],
  ['expense-housing', '住房水电', 'expense-living'],
  ['expense-supplies', '日用品', 'expense-living'],
  ['expense-education', '学习教育'],
  ['expense-tuition', '学费', 'expense-education'],
  ['expense-books', '教材资料', 'expense-education'],
  ['expense-shopping', '购物消费'],
  ['expense-electronics', '数码设备', 'expense-shopping'],
  ['expense-clothing', '服装鞋包', 'expense-shopping'],
  ['expense-leisure', '娱乐休闲'],
  ['expense-travel', '旅行', 'expense-leisure'],
  ['expense-entertainment', '运动娱乐', 'expense-leisure'],
  ['expense-health', '医疗健康'],
  ['expense-finance', '金融支出'],
  ['expense-fees', '手续费与利息', 'expense-finance'],
  ['income-uncategorized', '未分类收入'],
  ['income-work', '劳动收入'],
  ['income-salary', '工资', 'income-work'],
  ['income-part-time', '兼职', 'income-work'],
  ['income-family', '家庭支持'],
  ['income-support', '专项补助', 'income-family'],
  ['income-grant', '奖学金与奖金'],
  ['income-project', '项目收入'],
  ['income-investment', '投资收益'],
];

export class LedgerError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'LedgerError';
    this.code = code;
    this.status = status;
  }
}

function check(condition, code, message, status) {
  if (!condition) throw new LedgerError(code, message, status);
}

function record(value, allowed, label) {
  check(value !== null && typeof value === 'object' && !Array.isArray(value)
    && [null, Object.prototype].includes(Object.getPrototypeOf(value)), 'invalid_input', `${label}必须为对象`);
  check(Object.keys(value).every(key => allowed.includes(key)), 'invalid_input', `${label}包含不支持的字段`);
  return value;
}

function identifier(value, label = 'ID') {
  check(typeof value === 'string' && ID_PATTERN.test(value), 'invalid_id', `${label}格式无效`);
  return value;
}

function textValue(value, label, limit, optional = false) {
  if (optional && value === undefined) return '';
  check(typeof value === 'string', 'invalid_input', `${label}必须为文本`);
  const trimmed = value.trim();
  check((optional || trimmed.length > 0) && trimmed.length <= limit, 'invalid_input', `${label}长度无效`);
  return trimmed;
}

function choice(value, allowed, label) {
  check(allowed.includes(value), 'invalid_input', `${label}无效`);
  return value;
}

function calendarDate(value, label = '交易日期') {
  const parsed = typeof value === 'string' && DATE_PATTERN.test(value) && value.slice(0, 4) !== '0000'
    ? new Date(`${value}T00:00:00Z`) : null;
  check(parsed && Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value,
    'invalid_date', `${label}应为有效日期 YYYY-MM-DD`);
  return value;
}

function minor(value, label = '金额', positive = false) {
  check(typeof value === 'string' && MINOR_PATTERN.test(value), 'invalid_amount', `${label}须使用整数分的字符串`);
  if (positive) check(value !== '0' && !value.startsWith('-') && value.length <= 38,
    'invalid_amount', `${label}须为正数且最多 38 位整数分`);
  return BigInt(value);
}

export function parseMinor(value) {
  const input = typeof value === 'string' ? value.trim() : '';
  const decimal = /^(-?)(\d{1,36})(?:\.(\d{1,2}))?$/u.exec(input);
  check(decimal, 'invalid_amount', '人民币金额须为十进制文本，最多两位小数');
  return BigInt(`${decimal[1]}${decimal[2]}${(decimal[3] ?? '').padEnd(2, '0')}`).toString();
}

export function formatMinor(value) {
  const amount = minor(value);
  const digits = (amount < 0n ? -amount : amount).toString().padStart(3, '0');
  return `${amount < 0n ? '-' : ''}${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

export function createWorkspace(input) {
  const { id, name } = record(input, ['id', 'name'], '账本参数');
  return {
    schemaVersion: SCHEMA_VERSION,
    id: identifier(id, '账本 ID'),
    name: textValue(name, '账本名称', 100),
    revision: 0,
    currency: CURRENCY,
    categories: CATEGORY_SEED.map(([categoryId, categoryName, parentId = null]) => ({
      id: categoryId,
      name: categoryName,
      direction: categoryId.startsWith('expense-') ? 'expense' : 'income',
      parentId,
      archived: false,
    })),
    accounts: [{ id: 'cash', name: '现金', kind: 'asset' }],
    tags: [],
    projects: [],
    rules: [],
    transactions: [],
    operations: [],
  };
}

export function randomId() {
  if (typeof globalThis.crypto.randomUUID === 'function') return globalThis.crypto.randomUUID();
  // getRandomValues is also available when a LAN dev origin is served over HTTP.
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function createOperation(type, data, id = randomId()) {
  return { id: identifier(id, '操作 ID'), type, data };
}

function lookup(collection, id, label) {
  const entity = collection.find(item => item.id === id);
  check(entity, 'unknown_reference', `${label}在此账本中不存在`);
  return entity;
}

function unusedId(collection, id, label) {
  check(!collection.some(item => item.id === id), 'duplicate_id', `${label} ID 已存在`, 409);
  return id;
}

function nameKey(name) {
  return name.normalize('NFKC').toLowerCase();
}

function uniqueName(collection, name, label) {
  check(!collection.some(item => nameKey(item.name) === nameKey(name)), 'duplicate_name', `${label}名称已存在`, 409);
  return name;
}

function ancestors(category, categories) {
  const chain = [category];
  let current = category;
  while (current.parentId !== null) {
    current = lookup(categories, current.parentId, '父分类');
    check(!chain.some(item => item.id === current.id), 'category_cycle', '分类不能移动到自身或子分类');
    chain.push(current);
    check(chain.length <= MAX_CATEGORY_DEPTH, 'category_depth', `分类最多 ${MAX_CATEGORY_DEPTH} 级`);
  }
  return chain;
}

function activeCategory(categories, id, direction) {
  const category = lookup(categories, identifier(id, '分类 ID'), '分类');
  check(category.direction === direction, 'category_direction', '分类收支方向与交易不符');
  check(ancestors(category, categories).every(item => !item.archived), 'category_archived', '分类已归档');
  return category;
}

export function isActiveCategory(categories, id, direction) {
  const category = categories.find(item => item.id === id);
  return Boolean(category && (direction === undefined || category.direction === direction)
    && ancestors(category, categories).every(item => !item.archived));
}

function changeCategory(state, type, raw, opId) {
  const update = type === 'category.update';
  const keys = update ? ['id', 'name', 'parentId', 'archived'] : ['id', 'name', 'direction', 'parentId'];
  const data = record(raw, keys, '分类');
  const id = identifier(update ? data.id : data.id ?? opId, '分类 ID');
  const current = update ? lookup(state.categories, id, '分类') : null;
  if (!update) unusedId(state.categories, id, '分类');
  const direction = current?.direction ?? choice(data.direction, ['expense', 'income'], '分类方向');
  const parentId = data.parentId === undefined ? current?.parentId ?? null : data.parentId;
  const archived = data.archived === undefined ? current?.archived ?? false : data.archived;
  check(typeof archived === 'boolean', 'invalid_input', '归档标记须为布尔值');
  check(id !== FALLBACK_CATEGORIES[direction] || (!archived && parentId === null),
    'reserved_category', '未分类入口须保留为启用的根分类');
  if (parentId !== null) {
    const parent = lookup(state.categories, identifier(parentId, '父分类 ID'), '父分类');
    check(direction === parent.direction, 'category_direction', '父子分类须属同一方向');
    if (!archived && parentId !== current?.parentId) activeCategory(state.categories, parentId, direction);
  }
  const siblings = state.categories.filter(item => item.id !== id && item.parentId === parentId && item.direction === direction);
  const name = data.name === undefined && current ? current.name : textValue(data.name, '分类名称', 100);
  const category = { id, name: uniqueName(siblings, name, '同级分类'), direction, parentId, archived };
  const categories = update
    ? state.categories.map(item => item.id === id ? category : item)
    : [...state.categories, category];
  for (const item of categories) ancestors(item, categories);
  return { categories };
}

function addNamed(state, type, raw, opId) {
  const collections = { 'account.add': 'accounts', 'tag.add': 'tags', 'project.add': 'projects' };
  const collection = collections[type];
  const isAccount = type === 'account.add';
  const keys = isAccount ? ['id', 'name', 'kind'] : ['id', 'name'];
  const data = record(raw, keys, '新增记录');
  const id = unusedId(state[collection], identifier(data.id ?? opId), '记录');
  const name = uniqueName(state[collection], textValue(data.name, '名称', 100), '记录');
  const entity = isAccount ? { id, name, kind: choice(data.kind, ['asset', 'liability'], '账户类型') } : { id, name };
  return { [collection]: [...state[collection], entity] };
}

function addRule(state, raw, opId) {
  const data = record(raw, ['id', 'direction', 'categoryId', 'field', 'match', 'text', 'priority'], '分类规则');
  const id = unusedId(state.rules, identifier(data.id ?? opId, '规则 ID'), '规则');
  const direction = choice(data.direction, ['expense', 'income'], '规则方向');
  const category = activeCategory(state.categories, data.categoryId, direction);
  const priority = data.priority === undefined ? 0 : data.priority;
  check(Number.isSafeInteger(priority) && priority >= 0 && priority <= 1000, 'invalid_input', '规则优先级应在 0 至 1000');
  const rule = {
    id,
    direction,
    categoryId: category.id,
    field: choice(data.field, ['merchant', 'description'], '匹配字段'),
    match: choice(data.match, ['equals', 'contains'], '匹配方式'),
    text: textValue(data.text, '规则内容', 150),
    priority,
  };
  const duplicate = state.rules.some(item => item.direction === rule.direction && item.field === rule.field
    && item.match === rule.match && nameKey(item.text) === nameKey(rule.text) && item.priority === rule.priority);
  check(!duplicate, 'duplicate_rule', '已有相同优先级的匹配规则', 409);
  return { rules: [...state.rules, rule] };
}

export function transactionSources(transaction) {
  return [...(transaction.source ? [transaction.source] : []), ...(transaction.linkedSources ?? [])];
}

function normalizeSource(value, transactions) {
  if (value === undefined || value === null) return null;
  const data = record(value, ['provider', 'externalId', 'identity', 'orderId', 'batchId', 'evidence'], '交易来源');
  const source = {
    provider: identifier(data.provider, '来源平台'),
    externalId: textValue(data.externalId, '来源交易标识', 250),
  };
  if (data.identity !== undefined) source.identity = textValue(data.identity, '来源去重标识', 800);
  if (data.orderId !== undefined && data.orderId !== null) {
    source.orderId = textValue(data.orderId, '来源订单号', 250, true);
  }
  if (data.batchId !== undefined && data.batchId !== null) source.batchId = identifier(data.batchId, '导入批次');
  if (data.evidence !== undefined && data.evidence !== null) {
    const evidence = record(data.evidence,
      ['line', 'accountLabel', 'status', 'time', 'counterparty', 'date', 'direction', 'statementId', 'sheet',
        'originalOrderId', 'refundId', 'amountMinor'], '来源凭证');
    check(Number.isSafeInteger(evidence.line) && evidence.line > 0, 'invalid_input', '来源凭证行号无效');
    source.evidence = {
      line: evidence.line,
      accountLabel: textValue(evidence.accountLabel, '原始账户标签', 250, true),
      status: textValue(evidence.status, '原始状态', 150, true),
    };
    if (evidence.time !== undefined) {
      check(typeof evidence.time === 'string' && TIME_PATTERN.test(evidence.time), 'invalid_input', '原始交易时间应为 HH:MM:SS');
      source.evidence.time = evidence.time;
    }
    if (evidence.counterparty !== undefined) {
      source.evidence.counterparty = textValue(evidence.counterparty, '原始交易对方', 250, true);
    }
    if (evidence.date !== undefined) source.evidence.date = calendarDate(evidence.date, '原始交易日期');
    if (evidence.direction !== undefined) {
      source.evidence.direction = choice(evidence.direction, ['incoming', 'outgoing'], '原始资金方向');
    }
    if (evidence.statementId !== undefined) {
      source.evidence.statementId = textValue(evidence.statementId, '原始交易编号', 250);
    }
    if (evidence.sheet !== undefined) source.evidence.sheet = textValue(evidence.sheet, '工作表名称', 100);
    if (evidence.originalOrderId !== undefined) {
      source.evidence.originalOrderId = textValue(evidence.originalOrderId, '原单编号', 250);
    }
    if (evidence.refundId !== undefined) source.evidence.refundId = textValue(evidence.refundId, '退款编号', 250);
    if (evidence.amountMinor !== undefined) source.evidence.amountMinor = minor(evidence.amountMinor, '凭证金额', true).toString();
  }
  const alreadyUsed = transactions.some(item => transactionSources(item)
    .some(ref => ref.provider === source.provider
      && (ref.identity ?? ref.externalId) === (source.identity ?? source.externalId)));
  check(!alreadyUsed, 'duplicate_source', '该平台交易标识已经入账', 409);
  return source;
}

function linkSource(state, raw) {
  const data = record(raw, ['transactionId', 'source'], '关联来源');
  const transaction = lookup(state.transactions, identifier(data.transactionId, '交易 ID'), '交易');
  const source = normalizeSource(data.source, state.transactions);
  check(source, 'invalid_input', '请选择关联的来源凭证');
  const updated = { ...transaction, linkedSources: [...(transaction.linkedSources ?? []), source] };
  return { transactions: state.transactions.map(item => item === transaction ? updated : item) };
}

function normalizeSplits(input, amount, validateCategory) {
  check(Array.isArray(input) && input.length > 0 && input.length <= 100, 'invalid_splits', '分类拆分应包含 1 至 100 项');
  let total = 0n;
  const splits = input.map(value => {
    const data = record(value, ['categoryId', 'amountMinor'], '拆分明细');
    const categoryId = validateCategory(data.categoryId);
    const splitAmount = minor(data.amountMinor, '拆分金额', true);
    total += splitAmount;
    return { categoryId, amountMinor: splitAmount.toString() };
  });
  check(total === amount, 'split_total', '拆分合计须与交易金额一致');
  return splits;
}

function totalsByCategory(splits) {
  const totals = new Map();
  for (const split of splits) {
    totals.set(split.categoryId, (totals.get(split.categoryId) ?? 0n) + minor(split.amountMinor));
  }
  return totals;
}

function refundFamily(transactions, expenseId) {
  const refunds = transactions.filter(item => item.kind === 'refund' && item.linkedTransactionId === expenseId);
  const refundsById = new Map(refunds.map(item => [item.id, item]));
  const reversals = transactions.filter(item => item.kind === 'reversal' && refundsById.has(item.linkedTransactionId));
  return { refunds, reversals };
}

function refundCapacity(transactions, expense, date) {
  const { refunds, reversals } = refundFamily(transactions, expense.id);
  const totals = totalsByCategory(expense.splits);
  const current = new Map();
  const peak = new Map();
  const changesByDate = new Map();
  for (const item of [...refunds, ...reversals]) {
    const sameDay = changesByDate.get(item.date) ?? new Map();
    const direction = item.kind === 'refund' ? 1n : -1n;
    for (const { categoryId, amountMinor } of item.splits) {
      sameDay.set(categoryId, (sameDay.get(categoryId) ?? 0n) + direction * minor(amountMinor));
    }
    changesByDate.set(item.date, sameDay);
  }
  const days = [...new Set([...changesByDate.keys(), date])].sort();
  for (const day of days) {
    for (const [categoryId, delta] of changesByDate.get(day) ?? []) {
      current.set(categoryId, (current.get(categoryId) ?? 0n) + delta);
    }
    if (day >= date) {
      for (const [categoryId, total] of current) {
        if (total > (peak.get(categoryId) ?? 0n)) peak.set(categoryId, total);
      }
    }
  }
  return new Map([...totals].map(([categoryId, total]) => [categoryId, total - (peak.get(categoryId) ?? 0n)]));
}

export function availableRefundMinor(state, expenseId, date) {
  calendarDate(date, '退款日期');
  const expense = state.transactions.find(item => item.id === expenseId && item.kind === 'expense');
  if (!expense || expense.date > date || state.transactions.some(item =>
    item.kind === 'reversal' && item.linkedTransactionId === expenseId)) return '0';
  return [...refundCapacity(state.transactions, expense, date).values()]
    .reduce((total, amount) => total + amount, 0n).toString();
}

function refundSplits(input, amount, capacity) {
  if (input !== undefined) {
    const splits = normalizeSplits(input, amount, id => {
      check(capacity.has(id), 'refund_category', '退款须使用原支出的分类');
      return id;
    });
    for (const [categoryId, total] of totalsByCategory(splits)) {
      check(total <= capacity.get(categoryId), 'refund_limit', '退款超过原分类可退金额', 409);
    }
    return splits;
  }
  const splits = [];
  let remaining = amount;
  // Preserve original split order when the importer supplies no explicit allocations.
  for (const [categoryId, limit] of capacity) {
    const refund = remaining < limit ? remaining : limit;
    if (refund > 0n) splits.push({ categoryId, amountMinor: refund.toString() });
    remaining -= refund;
  }
  check(remaining === 0n, 'refund_limit', '退款超过原支出可退金额', 409);
  return splits;
}

function linkedTransaction(data, state, date) {
  const target = lookup(state.transactions, identifier(data.linkedTransactionId, '原交易 ID'), '原交易');
  check(date >= target.date, 'linked_date', '退款或冲正日期不能早于原交易');
  check(!state.transactions.some(item => item.kind === 'reversal' && item.linkedTransactionId === target.id),
    'already_reversed', '原交易已冲正', 409);
  return target;
}

function transactionEntries(data, state, kind, accountId, date, amount) {
  const entry = (id, signed) => ({ accountId: id, amountMinor: signed.toString() });
  const toAccountId = data.toAccountId ?? null;
  const linkId = data.linkedTransactionId ?? null;
  if (kind === 'opening') {
    check(toAccountId === null && linkId === null && data.splits === undefined,
      'invalid_opening', '期初余额只使用一个资金账户');
    const direction = choice(data.balanceDirection, ['debit', 'credit'], '余额方向');
    const last = state.transactions.findLast(item => item.kind === 'opening' && item.accountId === accountId);
    if (last) {
      const reversal = state.transactions.find(item => item.kind === 'reversal' && item.linkedTransactionId === last.id);
      check(reversal && reversal.date <= date, 'duplicate_opening', '同一账户在同一时间仅有一笔有效期初余额', 409);
    }
    const delta = direction === 'debit' ? amount : -amount;
    return { splits: [], postings: [entry(accountId, delta), entry(COUNTERPARTS.equity, -delta)] };
  }
  check(data.balanceDirection === undefined, 'invalid_transaction', '余额方向仅用于期初余额');
  if (kind === 'income' || kind === 'expense') {
    check(toAccountId === null && linkId === null, 'invalid_transaction', '收支交易只使用一个资金账户');
    const splits = normalizeSplits(data.splits ?? [{ categoryId: FALLBACK_CATEGORIES[kind], amountMinor: amount.toString() }],
      amount, id => activeCategory(state.categories, id, kind).id);
    const accountDelta = kind === 'income' ? amount : -amount;
    return { splits, postings: [entry(accountId, accountDelta), entry(COUNTERPARTS[kind], -accountDelta)] };
  }
  if (kind === 'transfer') {
    check(linkId === null && (data.splits === undefined || Array.isArray(data.splits) && data.splits.length === 0),
      'invalid_transaction', '转账无需收支分类或原交易');
    lookup(state.accounts, identifier(toAccountId, '转入账户 ID'), '转入账户');
    check(toAccountId !== accountId, 'invalid_transaction', '转出与转入账户必须不同');
    return { splits: [], postings: [entry(accountId, -amount), entry(toAccountId, amount)] };
  }

  const original = linkedTransaction(data, state, date);
  if (kind === 'refund') {
    check(original.kind === 'expense' && toAccountId === null, 'invalid_refund', '退款须关联原支出');
    const splits = refundSplits(data.splits, amount, refundCapacity(state.transactions, original, date));
    return { splits, postings: [entry(accountId, amount), entry(COUNTERPARTS.expense, -amount)] };
  }

  check(original.kind !== 'reversal' && accountId === original.accountId && amount === minor(original.amountMinor)
    && (toAccountId === null || toAccountId === original.toAccountId) && data.splits === undefined,
  'invalid_reversal', '冲正须沿用原交易账户与全额金额');
  if (original.kind === 'expense') {
    const { refunds, reversals } = refundFamily(state.transactions, original.id);
    check(refunds.length === reversals.length && reversals.every(item => item.date <= date),
      'active_refunds', '冲正支出前需要先冲正其关联退款，并检查冲正日期', 409);
  }
  return {
    splits: original.splits.map(item => ({ ...item })),
    postings: original.postings.map(item => entry(item.accountId, -minor(item.amountMinor))),
    toAccountId: original.toAccountId,
  };
}

function addTransaction(state, raw, opId) {
  const data = record(raw, ['id', 'kind', 'date', 'amountMinor', 'accountId', 'toAccountId', 'splits', 'tagIds',
    'projectId', 'projectFunding', 'balanceDirection', 'merchant', 'note', 'linkedTransactionId', 'source'], '交易');
  const id = unusedId(state.transactions, identifier(data.id ?? opId, '交易 ID'), '交易');
  const kind = choice(data.kind, ['expense', 'income', 'transfer', 'refund', 'reversal', 'opening'], '交易类型');
  const date = calendarDate(data.date);
  const amount = minor(data.amountMinor, '交易金额', true);
  const accountId = lookup(state.accounts, identifier(data.accountId, '账户 ID'), '账户').id;
  const tagIds = data.tagIds === undefined ? [] : data.tagIds;
  check(Array.isArray(tagIds) && tagIds.length <= 100 && new Set(tagIds).size === tagIds.length,
    'invalid_tags', '标签最多 100 个，不能重复');
  for (const tagId of tagIds) lookup(state.tags, identifier(tagId, '标签 ID'), '标签');
  const projectId = data.projectId ?? null;
  if (projectId !== null) lookup(state.projects, identifier(projectId, '事项 ID'), '事项');
  check(data.projectFunding === undefined || data.projectFunding === false
    || (data.projectFunding === true && kind === 'income' && projectId !== null),
  'invalid_funding', '专项支持须关联收入交易和事项');
  const entries = transactionEntries(data, state, kind, accountId, date, amount);
  const transaction = {
    id,
    kind,
    date,
    amountMinor: amount.toString(),
    currency: state.currency,
    accountId,
    toAccountId: entries.toAccountId ?? data.toAccountId ?? null,
    splits: entries.splits,
    postings: entries.postings,
    tagIds: [...tagIds],
    projectId,
    ...(data.projectFunding === true ? { projectFunding: true } : {}),
    ...(kind === 'opening' ? { balanceDirection: data.balanceDirection } : {}),
    merchant: textValue(data.merchant, '商户名称', 200, true),
    note: textValue(data.note, '备注', 2000, true),
    linkedTransactionId: data.linkedTransactionId ?? null,
    source: normalizeSource(data.source, state.transactions),
  };
  return { transactions: [...state.transactions, transaction] };
}

// A change replaces only the category of a single, unlinked allocation. Prior
// operations remain immutable and the old category is a compare-and-set guard.
function reclassify(state, raw) {
  const data = record(raw, ['transactionId', 'fromCategoryId', 'categoryId'], '分类调整');
  const tx = lookup(state.transactions, identifier(data.transactionId, '交易 ID'), '交易');
  check(['expense', 'income'].includes(tx.kind) && tx.splits.length === 1
    && !state.transactions.some(other => other.linkedTransactionId === tx.id),
  'locked_classification', '仅可调整未拆分且未关联退款或冲正的收支分类', 409);
  const from = identifier(data.fromCategoryId, '原分类 ID');
  check(from === tx.splits[0].categoryId, 'classification_conflict', '原分类已变更，请重新核对', 409);
  const categoryId = activeCategory(state.categories, data.categoryId, tx.kind).id;
  check(categoryId !== from, 'unchanged_category', '请选择不同的分类');
  const updated = { ...tx, splits: [{ categoryId, amountMinor: tx.amountMinor }] };
  return { transactions: state.transactions.map(item => item === tx ? updated : item) };
}

function canonicalJSON(value, depth = 0) {
  check(depth <= 16, 'invalid_input', '数据嵌套太深或存在循环');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    check(Number.isSafeInteger(value), 'invalid_input', '数据必须为可精确保存的 JSON');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${Array.from(value, item => canonicalJSON(item, depth + 1)).join(',')}]`;
  check(value && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value)),
    'invalid_input', '数据必须为 JSON');
  const fields = Object.keys(value).filter(key => value[key] !== undefined).sort();
  return `{${fields.map(key => `${JSON.stringify(key)}:${canonicalJSON(value[key], depth + 1)}`).join(',')}}`;
}

export function applyOperation(state, input) {
  const operation = record(input, ['id', 'type', 'data'], '操作');
  const id = identifier(operation.id, '操作 ID');
  const data = JSON.parse(canonicalJSON(operation.data));
  const prior = state.operations.find(item => item.id === id);
  if (prior) {
    check(prior.type === operation.type && canonicalJSON(prior.data) === canonicalJSON(data),
      'operation_conflict', '同一操作 ID 已用于不同内容', 409);
    return state;
  }

  let changes;
  switch (operation.type) {
    case 'category.add':
    case 'category.update':
      changes = changeCategory(state, operation.type, data, id);
      break;
    case 'account.add':
    case 'tag.add':
    case 'project.add':
      changes = addNamed(state, operation.type, data, id);
      break;
    case 'rule.add':
      changes = addRule(state, data, id);
      break;
    case 'transaction.add':
      changes = addTransaction(state, data, id);
      break;
    case 'transaction.reclassify':
      changes = reclassify(state, data);
      break;
    case 'source.link':
      changes = linkSource(state, data);
      break;
    default:
      throw new LedgerError('unknown_operation', '不支持的操作');
  }
  return {
    ...state,
    ...changes,
    revision: state.revision + 1,
    operations: [...state.operations, { id, type: operation.type, data }],
  };
}

export function applyOperations(state, operations) {
  check(Array.isArray(operations), 'invalid_input', '操作批次须为数组');
  return operations.reduce(applyOperation, state);
}

export function validateWorkspace(input) {
  check(input && input.schemaVersion === SCHEMA_VERSION && input.currency === CURRENCY
    && Array.isArray(input.operations) && input.revision === input.operations.length,
  'invalid_backup', '备份版本或操作历史不匹配');
  const rebuilt = applyOperations(createWorkspace({ id: input.id, name: input.name }), input.operations);
  check(canonicalJSON(input) === canonicalJSON(rebuilt), 'invalid_backup', '备份内容与完整操作历史不一致');
  return rebuilt;
}

function addContribution(contributions, transactionId, delta) {
  contributions.set(transactionId, (contributions.get(transactionId) ?? 0n) + delta);
}

function contributionRows(contributions) {
  return [...contributions].map(([transactionId, amount]) => ({ transactionId, amountMinor: amount.toString() }));
}

function reportAmounts(income, expense, refund) {
  return {
    incomeMinor: income.toString(),
    expenseMinor: expense.toString(),
    refundMinor: refund.toString(),
    netMinor: (income - expense).toString(),
  };
}

function projectAmounts(income, expense, refund, funding) {
  return {
    ...reportAmounts(income, expense, refund),
    grossExpenseMinor: (expense + refund).toString(),
    earmarkedFundingMinor: funding.toString(),
    personalCostMinor: (expense - funding).toString(),
  };
}

export function report(state, input = {}) {
  const { from, to } = record(input, ['from', 'to'], '报表筛选');
  if (from !== undefined) calendarDate(from, '起始日期');
  if (to !== undefined) calendarDate(to, '截止日期');
  check(from === undefined || to === undefined || from <= to, 'invalid_date_range', '起始日期不能晚于截止日期');

  const accountTotals = new Map(state.accounts.map(item => [item.id, { total: 0n, transactions: new Map() }]));
  const categoryTotals = new Map(state.categories.map(category => [category.id, {
    category,
    chain: ancestors(category, state.categories),
    total: 0n,
    directTotal: 0n,
    transactions: new Map(),
  }]));
  const transactionsById = new Map(state.transactions.map(item => [item.id, item]));
  const transactions = state.transactions.filter(item => to === undefined || item.date <= to)
    .sort((left, right) => left.date.localeCompare(right.date));
  const days = new Map();
  const projects = new Map();
  const details = [];
  let income = 0n;
  let expense = 0n;
  let refund = 0n;

  for (const transaction of transactions) {
    let earned = 0n;
    let spent = 0n;
    for (const posting of transaction.postings) {
      const delta = minor(posting.amountMinor);
      if (posting.accountId === COUNTERPARTS.income) earned -= delta;
      else if (posting.accountId === COUNTERPARTS.expense) spent += delta;
      else if (posting.accountId !== COUNTERPARTS.equity) {
        const account = accountTotals.get(posting.accountId);
        account.total += delta;
        addContribution(account.transactions, transaction.id, delta);
      }
    }
    if (from !== undefined && transaction.date < from) continue;

    const original = transaction.kind === 'reversal' ? transactionsById.get(transaction.linkedTransactionId) : transaction;
    if (original.kind === 'opening') continue;
    const returned = original.kind === 'refund' ? -spent : 0n;
    const splitFactor = earned + spent < 0n ? -1n : 1n;
    for (const split of transaction.splits) {
      const delta = splitFactor * minor(split.amountMinor);
      const source = categoryTotals.get(split.categoryId);
      source.directTotal += delta;
      for (const category of source.chain) {
        const row = categoryTotals.get(category.id);
        row.total += delta;
        addContribution(row.transactions, transaction.id, delta);
      }
    }

    income += earned;
    expense += spent;
    refund += returned;
    const day = days.get(transaction.date) ?? { income: 0n, expense: 0n, refund: 0n, transactionIds: [] };
    day.income += earned;
    day.expense += spent;
    day.refund += returned;
    day.transactionIds.push(transaction.id);
    days.set(transaction.date, day);
    details.push({ transactionId: transaction.id, ...reportAmounts(earned, spent, returned) });

    const expenseProject = original.kind === 'refund' ? transactionsById.get(original.linkedTransactionId).projectId : null;
    const projectId = expenseProject ?? original.projectId;
    if (projectId !== null) {
      const funding = original.projectFunding ? earned : 0n;
      const project = projects.get(projectId) ?? { income: 0n, expense: 0n, refund: 0n, funding: 0n, transactions: [] };
      project.income += earned;
      project.expense += spent;
      project.refund += returned;
      project.funding += funding;
      project.transactions.push({ transactionId: transaction.id, ...projectAmounts(earned, spent, returned, funding) });
      projects.set(projectId, project);
    }
  }

  return {
    currency: state.currency,
    ...reportAmounts(income, expense, refund),
    grossExpenseMinor: (expense + refund).toString(),
    byCategory: [...categoryTotals.values()].filter(row => row.transactions.size).map(row => ({
      categoryId: row.category.id,
      direction: row.category.direction,
      amountMinor: row.total.toString(),
      directMinor: row.directTotal.toString(),
      transactions: contributionRows(row.transactions),
    })),
    timeline: [...days].map(([date, day]) => ({
      date,
      ...reportAmounts(day.income, day.expense, day.refund),
      transactionIds: day.transactionIds,
    })),
    balances: [...accountTotals].map(([accountId, row]) => ({
      accountId,
      amountMinor: row.total.toString(),
      transactions: contributionRows(row.transactions),
    })),
    byProject: [...projects].map(([projectId, row]) => ({
      projectId,
      ...projectAmounts(row.income, row.expense, row.refund, row.funding),
      transactions: row.transactions,
    })),
    details,
    transactionIds: details.map(item => item.transactionId),
  };
}
