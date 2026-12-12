import { FALLBACK_CATEGORIES, isActiveCategory, parseMinor, transactionSources } from './core.mjs';
import { normalizeMemory } from './memory.mjs';
import { addReconciliation, hasStatementReceipt, isStatementFee, reconciliationOrder, transferSides } from './reconciliation.mjs';

export const MAX_IMPORT_BYTES = 4 * 1024 * 1024;
const MAX_ROWS = 5000;
const MAX_CHARGE_CANDIDATES = 10;
const completed = /^(?:(?:支付|交易|退款|还款|转账|充值|提现|退税|收款|付款)?成功|(?:交易|退款|还款|转账|充值|提现|已)?完成|(?:对方)?已收(?:钱|款)|(?:退款|提现|转账)?已到账|已入账|已(?:存入|转入|退回)零钱|已(?:全额|部分)?退款|等待确认收货|待收货)$/u;
const unsuccessful = /(?:等待付款|等待支付|未付款|未支付|失败|关闭|取消|已撤销|已退还|处理中|进行中|待到账|待入账|待付款)/u;
const internalTransfer = /^(?:(?:微信|支付宝)?(?:零钱通|零钱|账户余额|余额宝|余额|银行卡)?(?:充值|提现)(?:到卡|到银行卡)?$|信用卡还款|还信用卡|还款至信用卡|(?:花呗|借呗)(?:主动|自动|提前)?还款|(?:余额|余额宝|零钱|零钱通|银行卡)(?:资金)?转(?:入|出)|转出到(?:卡|银行卡)|转入(?:余额|余额宝|零钱|零钱通))/u;

export function parseCsv(text) {
  const rows = [];
  let cells = [];
  let field = '';
  let quoted = false;
  let closed = false;
  let literalWrapper = false;
  let line = 1;
  let rowLine = 1;
  const append = () => {
    cells.push(field.trim());
    if (cells.length > 128) throw new Error(`第 ${rowLine} 行的 CSV 列数超过 128 列。`);
  };
  const saveRow = () => {
    append();
    if (!cells.some(Boolean)) return;
    if (rows.length > MAX_ROWS + 1000) throw new Error('CSV 行数过多，请分批导出。');
    rows.push({ line: rowLine, cells });
  };
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (char === '"') {
        quoted = false;
        closed = true;
        if (literalWrapper) field += '"';
      } else {
        if (char === '\n' || char === '\r' && text[i + 1] !== '\n') line += 1;
        field += char;
      }
      continue;
    }
    if (char === '"') {
      if (closed || field && field !== '=') throw new Error(`第 ${line} 行的引号格式有误。`);
      literalWrapper = field === '=';
      if (literalWrapper) field += '"';
      quoted = true;
    } else if (char === ',') {
      append();
      field = '';
      closed = false;
      literalWrapper = false;
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] === '\n') i += 1;
      saveRow();
      cells = [];
      field = '';
      closed = false;
      literalWrapper = false;
      line += 1;
      rowLine = line;
    } else {
      if (closed && char.trim()) throw new Error(`第 ${line} 行的引号后有非法字符。`);
      field += char;
    }
  }
  if (quoted) throw new Error('CSV 中存在未闭合的引号。');
  saveRow();
  return rows;
}

export function decodeStatement(bytes) {
  if (bytes.byteLength > MAX_IMPORT_BYTES) throw new Error('账单文件超过 4 MiB，请分批导出。');
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (data[0] === 0x50 && data[1] === 0x4b) throw new Error('请选择已解压的 CSV 文件，或使用 XLSX 预览。');
  if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder('utf-16le', { fatal: true }).decode(data);
  if (data[0] === 0xfe && data[1] === 0xff) return new TextDecoder('utf-16be', { fatal: true }).decode(data);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    return new TextDecoder('gb18030', { fatal: true }).decode(data);
  }
}

function parseDate(value) {
  const match = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\+08:00)?)?$/.exec(value);
  if (!match || match[1] === '0000') throw new Error('无法识别交易时间');
  const date = [match[1], match[2].padStart(2, '0'), match[3].padStart(2, '0')].join('-');
  const time = match[4] ? [match[4].padStart(2, '0'), match[5], match[6] || '00'].join(':') : '00:00:00';
  const iso = new Date(`${date}T${time}Z`);
  if (!Number.isFinite(iso.getTime()) || iso.toISOString().slice(0, 19) !== `${date}T${time}`) {
    throw new Error('交易时间无效');
  }
  return { date, time, timeKnown: Boolean(match[4]) };
}

const normalized = value => value.normalize('NFKC').trim().toLowerCase();
const columnName = value => normalized(value).replace(/[\s\uFEFF]/gu, '');
const blankStatementField = value => /^(?:[\s/—-]*|无)$/u.test(value) ? '' : value;
const csvBom = /^\uFEFF/u;
export const statementCurrencyHeaders = Object.freeze(['币种', '货币', '交易币种', '支付币种', '结算币种', '币种代码', '货币代码', 'currency']);
const common = {
  direction: ['收/支', '收支', '收支类型'],
  merchant: ['交易对方', '对方', '商户名称'],
  currency: statementCurrencyHeaders,
  refundId: ['退款单号', '退款交易号', '退款交易单号', '退款订单号'],
  originalOrderId: ['原交易单号', '原交易订单号', '原交易号', '原订单号', '原商户单号', '原商家订单号'],
};
const layouts = {
  wechat: {
    label: '微信支付', date: ['交易时间'], type: ['交易类型'], status: ['当前状态', '交易状态'],
    amount: ['金额(元)', '交易金额(元)'], description: ['商品', '商品名称'],
    account: ['支付方式', '收/付款方式'], id: ['交易单号', '微信支付订单号'], order: ['商户单号', '商户订单号'],
    discriminator: ['交易单号', '当前状态', '微信支付订单号', '支付方式'],
  },
  alipay: {
    label: '支付宝', date: ['付款时间', '交易时间', '交易创建时间'], type: ['交易分类', '交易类型'],
    status: ['交易状态', '当前状态'], amount: ['金额', '金额(元)', '交易金额(元)'],
    description: ['商品说明', '商品名称'], account: ['收/付款方式', '收付款方式', '付款方式'],
    id: ['交易订单号', '支付宝交易号', '交易号'], order: ['商家订单号', '商户订单号'],
    discriminator: ['交易分类', '商品说明', '收/付款方式', '交易订单号', '交易创建时间', '支付宝交易号'],
  },
};
const statementYuan = new Set(['cny', 'rmb', '人民币', '人民币元', '人民币(cny)', '人民币(rmb)', '¥', '156']);
export const isStatementYuan = value => statementYuan.has(columnName(value));

function trimTrailingBlank(cells) {
  let last = cells.length;
  while (last > 0 && !cells[last - 1].trim()) last -= 1;
  return cells.slice(0, last);
}

function headerColumns(row, layout) {
  if (!row) return null;
  const names = trimTrailingBlank(row.cells).map(columnName);
  if (!layout.discriminator.some(name => names.includes(columnName(name)))) return null;
  const indexes = aliases => aliases.map(alias => names.indexOf(columnName(alias))).filter(index => index >= 0);
  const columns = Object.fromEntries(Object.entries({ ...common, ...layout })
    .filter(([key]) => !['label', 'discriminator', 'currency'].includes(key))
    .map(([key, aliases]) => [key, indexes(aliases)[0] ?? -1]));
  if (['date', 'direction', 'amount', 'status'].some(key => columns[key] < 0)) return null;
  return { names, columns, dateColumns: indexes(layout.date), currencyColumns: indexes(common.currency) };
}

function identifierText(value) {
  const unwrapped = blankStatementField(value).replace(/^[\t']+/u, '').replace(/^="([^"]*)"$/u, '$1').trim();
  if (/^\d+(?:\.\d+)?[eE][+-]?\d+$/u.test(unwrapped)) throw new Error('单号为科学计数法，请保留原始文本单号');
  if (unwrapped.length > 250) throw new Error('单号超过 250 个字符');
  return unwrapped;
}

export function parseStatementAmount(text, fromFixedTwoDecimalCell) {
  const value = normalized(text).replace(/^(?:cny|rmb|人民币)\s*/u, '').replace(/^¥\s*/u, '').replace(/\s*元$/u, '');
  const amount = /^([+−-]?)(?:¥\s*)?(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d{1,22}))?$/u.exec(value);
  if (!amount) throw new Error('金额格式不受支持，请核对币种、小数位和千位分隔符');
  const whole = amount[2].replaceAll(',', '');
  const decimals = amount[3] ?? '';
  const negative = ['-', '−'].includes(amount[1]);
  const base = parseMinor(`${whole}.${decimals.slice(0, 2).padEnd(2, '0')}`);
  const tail = decimals.slice(2);
  if (!/[^0]/u.test(tail)) return { amountMinor: base, negative };
  if (!fromFixedTwoDecimalCell) throw new Error('金额精度超过人民币的两位小数');
  // Spreadsheet writers can store 0.01-exact displayed values with tiny binary residues.
  // Allow at most 10^-8 yuan away from the displayed cent, using only integer arithmetic.
  const scale = 10n ** BigInt(tail.length);
  const residue = BigInt(tail);
  const tolerance = scale / 1_000_000n;
  if (residue <= tolerance) return { amountMinor: base, negative, restoredExcelCents: true };
  if (scale - residue <= tolerance) {
    return { amountMinor: (BigInt(base) + 1n).toString(), negative, restoredExcelCents: true };
  }
  throw new Error('Excel 原值与两位小数的显示金额不一致，请核对原账单');
}

export function parseStatementCellAmount(row, column) {
  if (row.unsupportedMoneyCells?.includes(column)) {
    throw new Error('金额单元格含外币、百分比或缩放格式，请核对原表并按人民币元导出');
  }
  const amount = parseStatementAmount(row.cells[column] ?? '', row.moneyDisplayCells?.includes(column));
  if (row.numericCells?.includes(column) && amount.amountMinor.length > 15) {
    throw new Error('Excel 数值金额换算为分后超过 15 位，请使用原始文本金额或 CSV 以保留分位精度');
  }
  return amount;
}

function classifyRow({ direction, type, description, merchant, status, refundId }) {
  const normalizedType = columnName(type);
  const directionText = columnName(direction);
  const state = columnName(status);
  const moneyDirection = directionText === '收入' ? 'incoming' : directionText === '支出' ? 'outgoing' : null;
  const notCounted = /^(?:[/—-]|不计(?:入)?收支)$/u.test(directionText);
  const transferDescription = `${normalizedType} ${columnName(description)}`;
  const peer = /^(?:转账|转账收款|个人转账|转账给他人|转账到支付宝账户|转账到银行卡)$/u.test(normalizedType);
  const internal = !isStatementFee(normalizedType) && (internalTransfer.test(normalizedType)
    || (peer || notCounted) && /(?:信用卡还款|零钱充值|零钱提现|余额宝转入|余额宝转出)/u.test(
      `${columnName(description)} ${columnName(merchant)}`));
  const investment = /(?:买入|卖出|申购|赎回|基金|^理财)/u.test(normalizedType) && !internal
    || notCounted && /(?:买入|卖出|申购|赎回|基金)/u.test(transferDescription);
  const refund = /^退款|退款到账|商户退款|交易退款|(?:商户消费|商品消费|消费)[-—]?退款$/u.test(normalizedType)
    || Boolean(refundId) || directionText === '收入' && /退款/u.test(state)
    || notCounted && /^(?:退款成功|退款完成)$/u.test(state);

  let kind = moneyDirection === 'incoming' ? 'income' : moneyDirection === 'outgoing' ? 'expense' : 'unknown';
  let transferDirection = null;
  const allowExternal = peer && !internal;
  if (investment) {
    kind = 'unknown';
  } else if (refund) {
    kind = moneyDirection === 'outgoing' ? 'unknown' : 'refund';
  } else if (internal || peer) {
    kind = 'transfer';
    transferDirection = moneyDirection;
  }
  let skipReason = '';
  if (unsuccessful.test(state)) skipReason = '平台交易未完成或已关闭';
  else if (!completed.test(state)) skipReason = '账单状态尚未识别';
  else if (kind === 'unknown') skipReason = investment ? '投资本金变动需要单独核对' : '无法确定资金方向或用途';
  return { kind, moneyDirection, transferDirection, allowExternal, skipReason,
    purchaseRefundStatus: kind === 'expense' && /退款/u.test(state) };
}

function statementTable(rows, headerIndex, layout, sheet) {
  const header = headerColumns(rows[headerIndex], layout);
  const { columns, names, dateColumns, currencyColumns } = header;
  if (names.some(Boolean) && new Set(names.filter(Boolean)).size !== names.filter(Boolean).length) {
    throw new Error('账单表头有重复列名，请保留原始导出表头。');
  }
  const parsed = [];
  const errors = [];
  const identityColumns = ['id', 'order', 'refundId', 'originalOrderId'].map(name => columns[name]);
  const neededColumns = [...identityColumns, ...dateColumns, ...currencyColumns,
    ...['amount', 'direction', 'status', 'type', 'account', 'merchant', 'description'].map(name => columns[name])];
  let recordCount = 0;
  for (const row of rows.slice(headerIndex + 1)) {
    const cells = trimTrailingBlank(row.cells);
    const start = cells[0]?.trim() ?? '';
    if (!cells.length && !row.unsafeCells?.some(index => neededColumns.includes(index))) continue;
    if (/^[-—=]{3,}$/u.test(start) && cells.length === 1) break;
    if (/^(?:共|合计|总计)\s*\d+\s*(?:笔|条|项)/u.test(start)) break;
    // A second table with reordered fields must never be read using the first table's offsets.
    if (cells.some(value => value.includes('时') && layout.date.includes(columnName(value)))) {
      const repeated = headerColumns(row, layout);
      if (repeated) {
        if (repeated.names.length !== names.length || names.some((name, i) => repeated.names[i] !== name)) {
          throw new Error(`第 ${row.line} 行的账单表头顺序或列名有变化，请分表导入。`);
        }
        continue;
      }
    }
    recordCount += 1;
    if (recordCount > MAX_ROWS) throw new Error('一次可预览 5,000 行，请分批导出。');
    try {
      if (cells.length > names.length) throw new Error('非空列超出表头，请检查带逗号的字段是否使用了引号');
      const get = name => blankStatementField((cells[columns[name]] ?? '').trim());
      if (row.unsafeCells?.some(index => neededColumns.includes(index))) throw new Error('关键信息包含公式或读取错误');
      if (row.unsafeNumericIds?.some(index => identityColumns.includes(index))) throw new Error('Excel 数值单号精度不足，请以文本保留单号后重新导出');
      const currencies = currencyColumns.map(index => blankStatementField((cells[index] ?? '').trim()));
      if (currencies.some(currency => currency && !isStatementYuan(currency))) throw new Error('该行的币种包含非人民币或无法识别的值');
      const status = get('status');
      const type = get('type');
      const description = get('description');
      const refundId = identifierText(get('refundId'));
      const originalOrderId = identifierText(get('originalOrderId'));
      const rawExternalId = identifierText(get('id'));
      const orderId = identifierText(get('order'));
      const accountLabel = get('account');
      const merchant = get('merchant');
      if (merchant.length > 200 || description.length > 2000 || accountLabel.length > 250 || status.length > 150) {
        throw new Error('商户、商品、支付方式或状态超出可保存长度');
      }
      const classification = classifyRow({ direction: cells[columns.direction] ?? '', type, description, merchant, status, refundId });
      const { amountMinor, negative, restoredExcelCents } = parseStatementCellAmount(row, columns.amount);
      let { skipReason } = classification;
      if (!skipReason && negative && (classification.moneyDirection === 'incoming' || classification.kind === 'refund')) {
        skipReason = '负金额与收入方向冲突';
      }
      if (amountMinor === '0') skipReason = '平台金额为零';
      parsed.push({
        ...classification, line: row.line, ...(sheet ? { sheet } : {}),
        ...parseDate(dateColumns.map(index => blankStatementField((cells[index] ?? '').trim())).find(Boolean) ?? ''),
        amountMinor, restoredExcelCents: Boolean(restoredExcelCents), merchant, description, accountLabel,
        status, type, rawExternalId, refundId, originalOrderId,
        externalId: rawExternalId, orderId, skipped: Boolean(skipReason), skipReason,
      });
    } catch (error) {
      errors.push({ line: row.line, ...(sheet ? { sheet } : {}), message: error.message });
    }
  }
  return { rows: parsed, errors };
}

function readRows(text, layout) {
  // Exports begin with human-readable metadata, including lines that are not CSV.
  const rawLines = text.replace(csvBom, '').split(/\r\n|\n|\r/u);
  const index = rawLines.findIndex(line => layout.date.some(label => line.includes(label)) && line.includes(',') && (() => {
    try {
      return Boolean(headerColumns(parseCsv(line)[0], layout));
    } catch {
      return false;
    }
  })());
  if (index < 0) throw new Error(`未找到${layout.label}个人账单表头，请确认平台及导出格式。`);
  return statementTable(parseCsv(rawLines.slice(index).join('\n')).map(row => ({ ...row, line: row.line + index })), 0, layout);
}

export const statementParsers = Object.freeze(Object.fromEntries(
  Object.entries(layouts).map(([provider, layout]) => [provider, text => readRows(text, layout)]),
));

export async function readStatementFile({ provider, bytes, filename = '' }) {
  if (!Object.hasOwn(layouts, provider)) throw new Error('请选择支持的账单来源。');
  if (!bytes?.byteLength || bytes.byteLength > MAX_IMPORT_BYTES) throw new Error('请选择 4 MiB 以内的非空账单文件。');
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (data[0] === 0xd0 && data[1] === 0xcf) throw new Error('请选择未加密的 XLSX 或 CSV 账单。');
  const zip = data[0] === 0x50 && data[1] === 0x4b;
  if (!zip && !/\.xlsx$/iu.test(filename)) {
    if (/\.(?:xls|xlsm|ods|pdf)$/iu.test(filename)) throw new Error('请选择 CSV 或 XLSX 账单文件。');
    return { format: 'CSV', sheets: [{ name: '', ...statementParsers[provider](decodeStatement(data)) }] };
  }
  if (!zip || /\.(?:zip|xlsm)$/iu.test(filename)) throw new Error('请选择已解压的 XLSX 或 CSV 账单文件。');
  const { readXlsx } = await import('./xlsx.mjs');
  const sheets = [];
  const layout = layouts[provider];
  for (const { name, rows } of await readXlsx(data)) {
    const headerIndex = rows.findIndex(row => headerColumns(row, layout));
    if (headerIndex >= 0) sheets.push({ name, ...statementTable(rows, headerIndex, layout, name) });
  }
  if (!sheets.length) throw new Error(`未找到${layout.label}个人账单工作表，请检查文件和账单来源。`);
  return { format: 'XLSX', sheets };
}

function reversedTransactionIds(workspace) {
  return new Set(workspace.transactions.filter(tx => tx.kind === 'reversal').map(tx => tx.linkedTransactionId));
}

// Build once per immutable ledger snapshot. Keep only a representative transaction
// and whether the supporting entries agree; never learn from the unconfirmed file.
export function createClassificationAdvisor(workspace, reversed = reversedTransactionIds(workspace), memory) {
  const preferences = normalizeMemory(workspace, memory);
  const pinned = new Map(preferences.pins.map(pin => [JSON.stringify([pin.kind, normalized(pin.merchant)]), pin.categoryId]));
  const active = new Map();
  const enabled = (id, kind) => {
    if (!active.has(id)) active.set(id, isActiveCategory(workspace.categories, id, kind));
    return active.get(id);
  };
  const rules = (workspace.rules ?? []).filter(rule => enabled(rule.categoryId, rule.direction))
    .map(rule => ({ ...rule, needle: normalized(rule.text), priority: rule.priority ?? 0 }))
    .sort((left, right) => right.priority - left.priority);
  const history = new Map();
  const linked = new Set(workspace.transactions.map(tx => tx.linkedTransactionId).filter(Boolean));
  function remember(key, tx, categoryId) {
    const previous = history.get(key);
    if (!previous) history.set(key, { categoryId, tx, count: 1 });
    else {
      previous.count += 1;
      if (previous.categoryId !== categoryId) previous.ambiguous = true;
      if (previous.tx.date <= tx.date) previous.tx = tx;
    }
  }
  for (const tx of preferences.history ? workspace.transactions : []) {
    if (!Object.hasOwn(FALLBACK_CATEGORIES, tx.kind) || linked.has(tx.id) || reversed.has(tx.id) || tx.splits?.length !== 1) continue;
    const merchant = normalized(tx.merchant ?? '');
    const { categoryId } = tx.splits[0];
    if (!merchant || categoryId === FALLBACK_CATEGORIES[tx.kind] || !enabled(categoryId, tx.kind)) continue;
    remember(JSON.stringify([tx.kind, merchant]), tx, categoryId);
    const note = normalized(tx.note ?? '');
    if (note) remember(JSON.stringify([tx.kind, merchant, note]), tx, categoryId);
  }
  return row => {
    const { kind } = row;
    if (!Object.hasOwn(FALLBACK_CATEGORIES, kind)) return null;
    const unresolved = { categoryId: FALLBACK_CATEGORIES[kind], ruleId: null, source: 'unresolved' };
    const fields = { merchant: normalized(row.merchant ?? ''), description: normalized(row.description ?? '') };
    let chosen;
    for (const rule of rules) {
      if (chosen && rule.priority < chosen.priority) break;
      if (rule.direction !== kind) continue;
      const value = fields[rule.field];
      if (!(rule.match === 'equals' ? value === rule.needle : value.includes(rule.needle))) continue;
      if (chosen && chosen.categoryId !== rule.categoryId) {
        return { ...unresolved, ambiguous: true, reason: '同优先级规则建议不同分类，请核对' };
      }
      chosen ??= rule;
    }
    if (chosen) return { categoryId: chosen.categoryId, ruleId: chosen.id, source: 'rule',
      reason: chosen.field === 'merchant' ? '命中商户规则' : '命中商品规则' };
    if (kind === 'expense' && isStatementFee(row.type) && enabled('expense-fees', kind)) {
      return { categoryId: 'expense-fees', ruleId: null, source: 'fee', reason: '账单标注手续费或服务费' };
    }
    const preference = pinned.get(JSON.stringify([kind, fields.merchant]));
    if (preference && enabled(preference, kind)) {
      return { categoryId: preference, ruleId: null, source: 'memory', reason: '已记住的商户偏好' };
    }
    const item = fields.description && history.get(JSON.stringify([kind, fields.merchant, fields.description]));
    const prior = item || history.get(JSON.stringify([kind, fields.merchant]));
    if (!prior) return { ...unresolved, reason: '没有匹配的规则或已分类记录' };
    if (prior.ambiguous) return { ...unresolved, ambiguous: true, reason: '该商户曾使用不同分类，请核对' };
    return { categoryId: prior.categoryId, ruleId: null, source: 'merchant',
      reason: item ? '同商户、同商品历史分类一致' : '同商户历史分类一致',
      transactionId: prior.tx.id, evidenceCount: prior.count };
  };
}

export function suggestClassification(workspace, row, reversed) {
  return createClassificationAdvisor(workspace, reversed)(row);
}

function sourceIdentity(row) {
  if (row.kind === 'refund') {
    if (row.refundId) return JSON.stringify(['refund', row.refundId]);
    if (row.rawExternalId) return JSON.stringify(['refund', row.rawExternalId, row.date, row.time, row.amountMinor]);
  }
  if (row.kind === 'transfer' && row.rawExternalId) {
    return JSON.stringify(['transfer', row.rawExternalId,
      row.platformTransferDirection ?? columnName(row.accountLabel)]);
  }
  return '';
}

function pushIndex(index, key, value) {
  if (!index.has(key)) index.set(key, []);
  index.get(key).push(value);
}

const partiesKey = (kind, date, amountMinor, merchant) => JSON.stringify([kind, date, amountMinor, normalized(merchant || '')]);
const refundReceiptKey = (rawId, date, amountMinor) => JSON.stringify([rawId, date, amountMinor]);
const ambiguousRefund = '同一交易单号的退款缺少可区分的退款单号或时间，暂不能入账。请核对原账单。';

function chargeMatches(row, byOrder, byParty, provider) {
  const matches = new Set();
  const evidence = new Set();
  const collect = records => {
    for (const tx of records ?? []) {
      if (evidence.size >= MAX_CHARGE_CANDIDATES) return;
      if (tx.kind !== row.kind || matches.has(tx)) continue;
      if (matches.size < MAX_CHARGE_CANDIDATES) matches.add(tx);
      if (tx.date === row.date && tx.amountMinor === row.amountMinor && tx.accountId === row.accountId
        && !hasStatementReceipt(tx, provider)) evidence.add(tx);
    }
  };
  collect(byOrder.get(row.rawExternalId));
  collect(byOrder.get(row.orderId));
  if (row.merchant) {
    const party = byParty.get(partiesKey(row.kind, row.date, row.amountMinor, row.merchant));
    // Do not let ten already-receipted purchases hide a matching manual entry.
    collect(party?.unclaimed.get(row.accountId));
    if (matches.size < MAX_CHARGE_CANDIDATES) collect(party?.all);
  }
  const candidates = [...new Set([...evidence, ...matches])].slice(0, MAX_CHARGE_CANDIDATES);
  return { candidates: candidates.map(tx => tx.id), evidenceCandidates: [...evidence].map(tx => tx.id) };
}

function trackRefundReceipt(receipts, conflictReasons, row) {
  const key = refundReceiptKey(row.rawExternalId, row.date, row.amountMinor);
  const time = row.timeKnown ? row.time : undefined;
  for (const previous of receipts.get(key) ?? []) {
    if ((row.refundId && previous.refundId) || (time && previous.time && time !== previous.time)) continue;
    // Prefer a distinct refund ID over a weaker row in the same batch. Booked receipts are kept.
    if (previous.line && !previous.refundId) conflictReasons.set(previous.line, ambiguousRefund);
    if (!previous.line || !row.refundId) conflictReasons.set(row.line, ambiguousRefund);
  }
  pushIndex(receipts, key, { refundId: row.refundId, time, line: row.line });
}

export function prepareStatement(workspace, {
  memory,
  provider, rows, errors = [], accountId, accountMap, transferDirections = {}, refundQueries = {}, batchId, sheet = '', format = 'CSV',
}) {
  if (!Object.hasOwn(layouts, provider)) throw new Error('请选择支持的账单来源。');
  if (!batchId || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,75}$/u.test(batchId)) throw new Error('账单批次编号无效。');
  const accounts = new Set(workspace.accounts.map(account => account.id));
  if (accountId && !accounts.has(accountId)) throw new Error('请选择入账账户。');
  const mappedAccounts = accountMap instanceof Map ? accountMap : new Map();
  const seen = new Map();
  const seenRaw = new Map();
  const transferReceipts = new Map();
  const refundReceipts = new Map();
  const priorByOrder = new Map();
  const priorByParty = new Map();
  const conflictReasons = new Map();
  const reversed = reversedTransactionIds(workspace);
  const classify = createClassificationAdvisor(workspace, reversed, memory);
  for (const tx of workspace.transactions) {
    const receipts = transactionSources(tx);
    for (const source of receipts) {
      if (source.provider === provider) {
        const date = source.evidence?.date ?? tx.date;
        const amountMinor = source.evidence?.amountMinor ?? tx.amountMinor;
        const receipt = { id: tx.id, amountMinor, date, direction: source.evidence?.direction,
          originalOrderId: source.evidence?.originalOrderId, accountLabel: source.evidence?.accountLabel };
        seen.set(source.identity ?? source.externalId, receipt);
        if (source.identity && tx.kind === 'transfer') {
          pushIndex(transferReceipts, source.evidence?.statementId ?? source.externalId, receipt);
        }
        if (!source.identity) pushIndex(seenRaw, source.externalId, { tx, source });
        if (tx.kind === 'refund') {
          const key = refundReceiptKey(source.evidence?.statementId ?? source.externalId, date, amountMinor);
          pushIndex(refundReceipts, key, { refundId: source.evidence?.refundId, time: source.evidence?.time });
        }
      }
      if (reversed.has(tx.id)) continue;
      for (const id of new Set([source.evidence?.statementId, source.externalId, source.orderId].filter(Boolean))) {
        pushIndex(priorByOrder, id, tx);
      }
    }
    if (tx.merchant && !reversed.has(tx.id) && ['expense', 'income'].includes(tx.kind)) {
      const key = partiesKey(tx.kind, tx.date, tx.amountMinor, tx.merchant);
      const party = priorByParty.get(key) ?? { all: [], unclaimed: new Map() };
      if (party.all.length < MAX_CHARGE_CANDIDATES) party.all.push(tx);
      if (!hasStatementReceipt(tx, provider)) pushIndex(party.unclaimed, tx.accountId, tx);
      priorByParty.set(key, party);
    }
  }
  const normalizedRows = rows.map(input => {
    const platformTransferDirection = Object.hasOwn(input, 'platformTransferDirection')
      ? input.platformTransferDirection : input.transferDirection;
    const row = { ...input, platformTransferDirection, transferDirection: platformTransferDirection };
    const mapped = mappedAccounts.has(row.accountLabel) ? mappedAccounts.get(row.accountLabel) : accountId;
    row.accountId = accounts.has(mapped) ? mapped : null;
    const override = transferDirections[row.line];
    if (row.kind === 'transfer' && !row.transferDirection && ['incoming', 'outgoing'].includes(override)) row.transferDirection = override;
    const identity = sourceIdentity(row);
    const rawId = row.rawExternalId || row.refundId;
    const externalId = rawId || `row-${batchId}-${row.line}`;
    const incomingDirection = row.transferDirection ?? row.moneyDirection
      ?? (row.kind === 'refund' ? 'incoming' : null);
    let entry = rawId ? seen.get(identity || externalId) : undefined;
    // The same transfer may be exported once with no direction and once with an explicit
    // direction. Preserve both legitimate sides, but never book a known side twice.
    if (!entry && row.kind === 'transfer' && rawId) {
      entry = transferReceipts.get(rawId)?.find(receipt => receipt.direction && incomingDirection
        ? receipt.direction === incomingDirection
        : receipt.accountLabel && columnName(receipt.accountLabel) === columnName(row.accountLabel));
    }
    let duplicateId = entry?.id;
    const originalMismatch = row.kind === 'refund' && row.originalOrderId && entry?.originalOrderId
      && entry.originalOrderId !== row.originalOrderId;
    const disputed = entry && !row.skipped && (entry.amountMinor !== row.amountMinor || entry.date !== row.date
      || entry.direction && incomingDirection && entry.direction !== incomingDirection || originalMismatch);
    if (disputed) {
      const reason = originalMismatch ? '同一退款凭证对应不同原单，请核对原账单' : null;
      if (reason) conflictReasons.set(row.line, reason);
      if (entry.line && !conflictReasons.has(entry.line)) conflictReasons.set(entry.line, reason);
    }
    if (!duplicateId && identity && rawId) {
      duplicateId = (seenRaw.get(rawId) ?? []).find(({ tx, source }) => tx.kind === row.kind
        && (source.evidence?.date ?? tx.date) === row.date && tx.amountMinor === row.amountMinor
        && (!source.evidence?.time || source.evidence.time === row.time)
        && (!source.evidence?.accountLabel || columnName(source.evidence.accountLabel) === columnName(row.accountLabel))
        && (!source.evidence?.direction || source.evidence.direction === row.transferDirection))?.tx.id;
    }
    if (!row.skipped && !duplicateId && rawId) {
      if (row.kind === 'refund' && row.rawExternalId) trackRefundReceipt(refundReceipts, conflictReasons, row);
      const receipt = {
        id: `line:${row.line}`, line: row.line, amountMinor: row.amountMinor, date: row.date, direction: incomingDirection,
        originalOrderId: row.originalOrderId, accountLabel: row.accountLabel,
      };
      seen.set(identity || externalId, receipt);
      if (row.kind === 'transfer') pushIndex(transferReceipts, rawId, receipt);
    }
    const charge = ['expense', 'income'].includes(row.kind);
    const { candidates, evidenceCandidates } = charge ? chargeMatches(row, priorByOrder, priorByParty, provider)
      : { candidates: [], evidenceCandidates: [] };
    const category = charge ? classify(row) : null;
    const disposition = row.skipped ? 'skipped' : disputed ? 'conflict' : duplicateId ? 'duplicate'
      : !row.accountId || !charge || category.ambiguous || row.purchaseRefundStatus || row.restoredExcelCents
        || candidates.length || !rawId ? 'review' : 'ready';
    return { ...row, externalId, identity, duplicateId, missingId: !rawId, candidates,
      evidenceCandidates, category, disposition };
  });
  const reconciledRows = normalizedRows.map(row => {
    if (!conflictReasons.has(row.line)) return row;
    const reason = conflictReasons.get(row.line);
    return { ...row, disposition: 'conflict', ...(reason ? { conflictReason: reason } : {}) };
  });
  return { provider, accountId, batchId, errors, sheet, format,
    rows: addReconciliation(workspace, reconciledRows, { provider, accountId, refundQueries }) };
}

export function previewStatement(workspace, { provider, bytes, accountId, batchId }) {
  if (!Object.hasOwn(statementParsers, provider)) throw new Error('请选择支持的账单来源。');
  const parsed = statementParsers[provider](decodeStatement(bytes));
  return prepareStatement(workspace, { provider, accountId, batchId, ...parsed });
}

function rowSource(preview, row, direction) {
  return {
    provider: preview.provider, externalId: row.externalId, batchId: preview.batchId,
    ...(row.identity ? { identity: row.identity } : {}),
    ...(row.orderId ? { orderId: row.orderId } : {}),
    evidence: { line: row.line, accountLabel: row.accountLabel, status: row.status, date: row.date,
      amountMinor: row.amountMinor,
      ...(row.timeKnown ? { time: row.time } : {}),
      ...(row.sheet ? { sheet: row.sheet } : {}),
      ...(row.rawExternalId ? { statementId: row.rawExternalId } : {}),
      ...(row.originalOrderId ? { originalOrderId: row.originalOrderId } : {}),
      ...(row.refundId ? { refundId: row.refundId } : {}),
      ...(row.merchant ? { counterparty: row.merchant } : {}),
      ...(direction ? { direction } : {}) },
  };
}

function transferFeeOperation(preview, row, accountId, feeMinor, categoryId) {
  const id = `${preview.batchId}-${row.line}-fee`;
  const evidence = rowSource(preview, row, 'outgoing').evidence;
  return {
    id, type: 'transaction.add',
    data: {
      kind: 'expense', date: row.date, amountMinor: feeMinor, accountId,
      merchant: '转账手续费', note: '复核确认同一笔转账的实扣与到账差额为手续费',
      splits: [{ categoryId, amountMinor: feeMinor }],
      source: { provider: 'import-adjustment', externalId: id, batchId: preview.batchId,
        ...(row.orderId ? { orderId: row.orderId } : {}),
        evidence: { ...evidence, amountMinor: feeMinor, status: '人工确认转账手续费' } },
    },
  };
}

export function planStatement(preview, selections) {
  const operations = [];
  for (const { row, selection, pair, feeMinor } of reconciliationOrder(preview, selections)) {
    const accountId = row.accountId ?? preview.accountId;
    if (!accountId) throw new Error(`第 ${row.line} 行需要映射入账账户。`);
    const id = `${preview.batchId}-${row.line}`;
    const attachedSide = row.transferCandidates?.find(candidate => candidate.transactionId === selection.attachTo)?.direction;
    const direction = row.transferDirection ?? attachedSide ?? (row.kind === 'refund' ? 'incoming' : row.moneyDirection);
    const source = rowSource(preview, row, direction);
    if (selection.attachTo) {
      operations.push({ id, type: 'source.link', data: { transactionId: selection.attachTo, source } });
      continue;
    }
    const kind = selection.asKind || row.kind;
    const data = {
      kind, date: row.date, amountMinor: feeMinor ? pair.amountMinor : row.amountMinor, accountId,
      merchant: row.merchant, note: row.description,
      source,
    };
    if (['income', 'expense'].includes(kind)) {
      data.splits = [{ categoryId: selection.categoryId || row.category?.categoryId || `${kind}-uncategorized`, amountMinor: row.amountMinor }];
    }
    if (kind === 'transfer') {
      Object.assign(data, transferSides(row, selection, preview));
      if (!source.evidence.direction) source.evidence.direction = data.accountId === accountId ? 'outgoing' : 'incoming';
    }
    if (kind === 'refund') data.linkedTransactionId = selection.linkedLine
      ? `${preview.batchId}-${selection.linkedLine}` : selection.linkedTransactionId;
    operations.push({ id, type: 'transaction.add', data });
    if (pair) operations.push({ id: `${preview.batchId}-${pair.line}`, type: 'source.link',
      data: { transactionId: id, source: rowSource(preview, pair, 'incoming') } });
    if (feeMinor) operations.push(transferFeeOperation(preview, row, data.accountId, feeMinor, selection.feeCategoryId));
  }
  return operations;
}

export function summarizeStatementOperations(operations) {
  const totals = { income: 0n, expense: 0n, refund: 0n, transfer: 0n };
  let journalCount = 0;
  for (const operation of operations) {
    if (operation.type !== 'transaction.add') continue;
    totals[operation.data.kind] += BigInt(operation.data.amountMinor);
    journalCount += 1;
  }
  return { journalCount, evidenceCount: operations.length - journalCount,
    amounts: Object.fromEntries(Object.entries(totals).map(([kind, amount]) => [kind, amount.toString()])) };
}
