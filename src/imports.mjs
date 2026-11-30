import { isActiveCategory, parseMinor, transactionSources } from './core.mjs';
import { addReconciliation, hasStatementReceipt, reconciliationOrder, transferSides } from './reconciliation.mjs';

export const MAX_IMPORT_BYTES = 4 * 1024 * 1024;
const MAX_ROWS = 5000;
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
const common = {
  direction: ['收/支', '收支', '收支类型'],
  merchant: ['交易对方', '对方', '商户名称'],
  currency: ['币种', '货币', '交易币种', '支付币种', '结算币种', '币种代码', '货币代码', 'currency'],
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
    label: '支付宝', date: ['交易时间', '付款时间', '交易创建时间'], type: ['交易分类', '交易类型'],
    status: ['交易状态', '当前状态'], amount: ['金额', '金额(元)', '交易金额(元)'],
    description: ['商品说明', '商品名称'], account: ['收/付款方式', '收付款方式', '付款方式'],
    id: ['交易订单号', '支付宝交易号', '交易号'], order: ['商家订单号', '商户订单号'],
    discriminator: ['交易分类', '商品说明', '收/付款方式', '交易订单号', '交易创建时间', '支付宝交易号'],
  },
};
const statementYuan = new Set(['cny', 'rmb', '人民币', '人民币元', '人民币(cny)', '人民币(rmb)', '¥', '156']);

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

function classifyRow({ direction, type, description, merchant, status, refundId }) {
  const normalizedType = columnName(type);
  const directionText = columnName(direction);
  const state = columnName(status);
  const moneyDirection = directionText === '收入' ? 'incoming' : directionText === '支出' ? 'outgoing' : null;
  const notCounted = /^(?:[/—-]|不计(?:入)?收支)$/u.test(directionText);
  const transferDescription = `${normalizedType} ${columnName(description)}`;
  const peer = /^(?:转账|转账收款|个人转账|转账给他人|转账到支付宝账户|转账到银行卡)$/u.test(normalizedType);
  const internal = internalTransfer.test(normalizedType)
    || (peer || notCounted) && /(?:信用卡还款|零钱充值|零钱提现|余额宝转入|余额宝转出)/u.test(
      `${columnName(description)} ${columnName(merchant)}`);
  const investment = /(?:买入|卖出|申购|赎回|基金|^理财)/u.test(normalizedType) && !internal
    || notCounted && /(?:买入|卖出|申购|赎回|基金)/u.test(transferDescription);
  const refund = /^退款|退款到账|商户退款|交易退款/u.test(normalizedType)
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
    ...['amount', 'direction', 'status', 'type', 'account'].map(name => columns[name])];
  let recordCount = 0;
  for (const row of rows.slice(headerIndex + 1)) {
    const cells = trimTrailingBlank(row.cells);
    const start = cells[0]?.trim() ?? '';
    if (!cells.length && !row.unsafeCells?.some(index => neededColumns.includes(index))) continue;
    if (/^[-—=]{3,}$/u.test(start) && cells.length === 1) break;
    if (/^(?:共|合计|总计)\s*\d+\s*(?:笔|条|项)/u.test(start)) break;
    if (headerColumns(row, layout)) continue;
    recordCount += 1;
    if (recordCount > MAX_ROWS) throw new Error('一次可预览 5,000 行，请分批导出。');
    try {
      if (cells.length > names.length) throw new Error('非空列超出表头，请检查带逗号的字段是否使用了引号');
      const get = name => blankStatementField((cells[columns[name]] ?? '').trim());
      if (row.unsafeCells?.some(index => neededColumns.includes(index))) throw new Error('关键信息包含公式或读取错误');
      if (row.unsafeNumericIds?.some(index => identityColumns.includes(index))) throw new Error('Excel 数值单号精度不足，请以文本保留单号后重新导出');
      const currencies = currencyColumns.map(index => columnName(blankStatementField((cells[index] ?? '').trim())));
      if (currencies.some(currency => currency && !statementYuan.has(currency))) throw new Error('该行的币种包含非人民币或无法识别的值');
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
      const { amountMinor, negative, restoredExcelCents } = parseStatementAmount(
        get('amount'), row.moneyDisplayCells?.includes(columns.amount));
      let { skipReason } = classification;
      if (!skipReason && negative && classification.moneyDirection === 'incoming') {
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

export function suggestClassification(workspace, row, reversed = reversedTransactionIds(workspace)) {
  const rules = (workspace.rules ?? []).filter(rule => rule.direction === row.kind)
    .sort((left, right) => (right.priority ?? 0) - (left.priority ?? 0));
  for (const rule of rules) {
    if (!isActiveCategory(workspace.categories, rule.categoryId, row.kind)) continue;
    const haystack = normalized(row[rule.field] ?? '');
    const needle = normalized(rule.text);
    if ((rule.match === 'equals' && haystack === needle) || (rule.match === 'contains' && haystack.includes(needle))) {
      return { categoryId: rule.categoryId, ruleId: rule.id };
    }
  }
  if (row.kind === 'expense' && /^(?:转账|提现|充值|交易)?(?:手续费|服务费)$/u.test(columnName(row.type ?? ''))
    && isActiveCategory(workspace.categories, 'expense-fees', 'expense')) {
    return { categoryId: 'expense-fees', ruleId: null };
  }
  const merchant = normalized(row.merchant ?? '');
  const previous = merchant && workspace.transactions.findLast(tx =>
    tx.kind === row.kind && !reversed.has(tx.id) && normalized(tx.merchant ?? '') === merchant && tx.splits?.length === 1
    && isActiveCategory(workspace.categories, tx.splits[0].categoryId, row.kind)
    && !tx.splits[0].categoryId.endsWith('-uncategorized'));
  return { categoryId: previous?.splits[0].categoryId ?? `${row.kind}-uncategorized`, ruleId: null };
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
  provider, rows, errors = [], accountId, accountMap, transferDirections = {}, refundQueries = {}, batchId, sheet = '', format = 'CSV',
}) {
  if (!Object.hasOwn(layouts, provider)) throw new Error('请选择支持的账单来源。');
  if (!batchId || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,75}$/u.test(batchId)) throw new Error('账单批次编号无效。');
  const accounts = new Set(workspace.accounts.map(account => account.id));
  if (accountId && !accounts.has(accountId)) throw new Error('请选择入账账户。');
  const mappedAccounts = accountMap instanceof Map ? accountMap : new Map();
  const seen = new Map();
  const seenRaw = new Map();
  const refundReceipts = new Map();
  const priorByOrder = new Map();
  const priorByParty = new Map();
  const conflictReasons = new Map();
  const reversed = reversedTransactionIds(workspace);
  for (const tx of workspace.transactions) {
    const receipts = transactionSources(tx);
    for (const source of receipts) {
      if (source.provider === provider) {
        const date = source.evidence?.date ?? tx.date;
        const amountMinor = source.evidence?.amountMinor ?? tx.amountMinor;
        seen.set(source.identity ?? source.externalId, {
          id: tx.id, amountMinor, date, direction: source.evidence?.direction,
        });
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
    if (tx.merchant && !reversed.has(tx.id)) pushIndex(priorByParty, partiesKey(tx.kind, tx.date, tx.amountMinor, tx.merchant), tx);
  }
  const normalizedRows = rows.map(input => {
    const row = { ...input, platformTransferDirection: input.transferDirection };
    const mapped = mappedAccounts.has(row.accountLabel) ? mappedAccounts.get(row.accountLabel) : accountId;
    row.accountId = accounts.has(mapped) ? mapped : null;
    const override = transferDirections[row.line];
    if (!row.transferDirection && ['incoming', 'outgoing'].includes(override)) row.transferDirection = override;
    const identity = sourceIdentity(row);
    const rawId = row.rawExternalId || row.refundId;
    const externalId = rawId || `row-${batchId}-${row.line}`;
    const incomingDirection = row.platformTransferDirection ?? row.moneyDirection
      ?? (row.kind === 'refund' ? 'incoming' : null);
    const entry = rawId ? seen.get(identity || externalId) : undefined;
    let duplicateId = entry?.id;
    const disputed = entry && !row.skipped && (entry.amountMinor !== row.amountMinor || entry.date !== row.date
      || entry.direction && incomingDirection && entry.direction !== incomingDirection);
    if (disputed && entry.line && !conflictReasons.has(entry.line)) conflictReasons.set(entry.line, null);
    if (!duplicateId && identity && rawId) {
      duplicateId = (seenRaw.get(rawId) ?? []).find(({ tx, source }) => tx.kind === row.kind
        && (source.evidence?.date ?? tx.date) === row.date && tx.amountMinor === row.amountMinor
        && (!source.evidence?.time || source.evidence.time === row.time)
        && (!source.evidence?.accountLabel || columnName(source.evidence.accountLabel) === columnName(row.accountLabel))
        && (!source.evidence?.direction || source.evidence.direction === row.transferDirection))?.tx.id;
    }
    if (!row.skipped && !duplicateId && rawId) {
      if (row.kind === 'refund' && row.rawExternalId) trackRefundReceipt(refundReceipts, conflictReasons, row);
      seen.set(identity || externalId, {
        id: `line:${row.line}`, line: row.line, amountMinor: row.amountMinor, date: row.date, direction: incomingDirection,
      });
    }
    const charge = ['expense', 'income'].includes(row.kind);
    const candidates = charge
      ? [...new Set([...(priorByOrder.get(row.orderId) ?? []), ...(priorByOrder.get(row.rawExternalId) ?? []),
        ...(row.merchant ? priorByParty.get(partiesKey(row.kind, row.date, row.amountMinor, row.merchant)) ?? [] : [])])]
        .filter(tx => tx.kind === row.kind).slice(0, 10)
      : [];
    const evidenceCandidates = candidates.filter(tx => tx.amountMinor === row.amountMinor
      && tx.date === row.date && tx.accountId === row.accountId && !hasStatementReceipt(tx, provider)).map(tx => tx.id);
    const category = charge ? suggestClassification(workspace, row, reversed) : null;
    const disposition = row.skipped ? 'skipped' : disputed ? 'conflict' : duplicateId ? 'duplicate'
      : !row.accountId || !charge || row.purchaseRefundStatus || row.restoredExcelCents || candidates.length || !rawId ? 'review' : 'ready';
    return { ...row, externalId, identity, duplicateId, missingId: !rawId, candidates: candidates.map(tx => tx.id),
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
