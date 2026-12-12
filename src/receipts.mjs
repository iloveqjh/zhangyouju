import { formatMinor, parseMinor, transactionSources } from './core.mjs';
import { recognizeCompanyEvidence } from './company-assist.mjs';
import { createClassificationAdvisor } from './imports.mjs';

const merchantPattern = /^(?:商户(?:全称|名称)?|店名|门店名称|收款方|销售方名称|交易对方)\s*[:：]\s*(.{1,120})$/u;
const marker = { invoice: '电子发票', 'bank-receipt': '银行回单', unknown: '' };

function normalizedLine(line, personal) {
  // Remove OCR gaps in Chinese labels only. Never join digits or repair 0/O.
  let value = line.normalize('NFKC').trim().replace(/([\u3400-\u9fff])[ \t]+(?=[\u3400-\u9fff])/gu, '$1');
  if (personal) {
    value = value.replace(/^(?:支付时间|消费时间|下单时间|收款时间|支付日期|消费日期)(?=\s*:|\s)/u, '交易时间')
      .replace(/^(?:实付|实际支付|支付金额|实付合计|合计实付)(?=\s*:|\s)/u, '实付金额')
      .replace(/^(?:商户单号|订单编号|订单号|交易单号|交易号)(?=\s*:|\s)/u, '参考号');
  }
  return value;
}

export function readReceipt(input, company = false) {
  if (typeof input !== 'string' || !input.trim() || input.length > 12_000) throw new Error('请提供 12,000 字以内的票据文字');
  const lines = input.split(/\r\n?|\n/u).map(line => normalizedLine(line, !company));
  const evidence = recognizeCompanyEvidence(lines.join('\n'));
  const merchants = new Map();
  const sources = {};
  for (const [index, line] of lines.entries()) {
    if (!line) continue;
    const name = line.match(merchantPattern)?.[1].trim();
    if (name) merchants.set(name, index + 1);
    const context = marker[evidence.kind] + '\n' + line;
    if (context.length > 12_000 || !/\d/u.test(line)) continue;
    const row = recognizeCompanyEvidence(context);
    for (const field of ['date', 'amountMinor', 'reference']) {
      if (evidence[field] !== null && row[field] === evidence[field]) sources[field] ??= index + 1;
    }
  }
  const merchant = merchants.size === 1 ? [...merchants.keys()][0] : '';
  if (merchant) sources.merchant = merchants.get(merchant);
  const amountMinor = evidence.amountMinor;
  const positive = amountMinor !== null && BigInt(amountMinor) > 0n;
  // A space before a decimal point or a digit-like glyph can otherwise turn
  // "12 .45" or "1 O0" into a seemingly valid but truncated total.
  const uncertainAmount = lines.some(line => /(?:金额|合计|总额)/u.test(line)
    && /\d\s+(?:[.,]|[oOlI]\d|\d)|\d[.,]\s+\d/u.test(line));
  const issues = company ? [...evidence.issues] : evidence.issues.filter(item => !item.includes('凭证类型') && !item.includes('编号'));
  if (!positive && amountMinor !== null) issues.push('原单金额不是正数，请核对是否属于退款或冲正');
  if (positive && uncertainAmount) issues.push('金额中可能有空格或错字，请对照原件填写');
  if (!company && merchants.size > 1) issues.push('票据包含多个商户，请核对交易对方');
  if (!company && /退款|退货|转账|冲正|提现/u.test(input)) {
    issues.push('疑似退款或资金划转，请先核对原交易，避免重复计算收支');
  }
  return {
    evidence, sources, issues,
    values: {
      kind: company && evidence.kind !== 'unknown' ? evidence.kind : '',
      date: evidence.date ?? '', amount: positive && !uncertainAmount ? formatMinor(amountMinor) : '',
      reference: evidence.reference ?? '', merchant,
    },
  };
}

export function reviewReceipt(workspace, preview, fields, memory) {
  const { kind, date } = fields;
  const company = workspace.kind === 'company';
  if (!(company ? ['invoice', 'bank-receipt'] : ['expense', 'income']).includes(kind)) {
    throw new Error(company ? '请选择凭证类型' : '请选择收入或支出');
  }
  if (!/^(?!0000)\d{4}-\d{2}-\d{2}$/u.test(date) || !Number.isFinite(Date.parse(date))
    || new Date(date).toISOString().slice(0, 10) !== date) throw new Error('请核对票据日期');
  const amountMinor = parseMinor(fields.amount);
  if (BigInt(amountMinor) <= 0n) throw new Error('请输入核对后的正数金额');
  const reference = fields.reference?.trim() ?? '';
  if (reference && !/^[a-zA-Z0-9_-]{1,80}$/u.test(reference)) throw new Error('编号限 80 位英文字母、数字、下划线或短横线');
  if (company) {
    const result = { ...preview.evidence, kind, date, amountMinor, reference: reference || null, issues: [] };
    const corrected = Object.keys(result.fields).filter(key => result[key] !== preview.evidence[key]);
    if (kind !== preview.evidence.kind || corrected.length) result.issues.push('已手动核对，请用原件复查后填制凭证');
    if (!reference) result.issues.push('未填写来源编号');
    return result;
  }

  const merchant = fields.merchant?.trim() ?? '';
  if (merchant.length > 120) throw new Error('商户名称最多 120 字');
  const note = reference ? '票据编号 ' + reference : '';
  const category = createClassificationAdvisor(workspace, undefined, memory)({ kind, merchant, description: '' });
  return { kind, date, amount: formatMinor(amountMinor), merchant, note, 'category-1': category.categoryId, optionsOpen: !!note };
}

export function receiptDuplicate(workspace, result) {
  if (workspace.kind === 'company') {
    return result.reference && workspace.vouchers.some(voucher => voucher.status !== 'void' && voucher.sourceRefs.includes(result.reference))
      ? '已有凭证引用相同编号' : '';
  }
  const amountMinor = parseMinor(result.amount);
  const reversed = new Set(workspace.transactions.filter(tx => tx.kind === 'reversal').map(tx => tx.linkedTransactionId));
  for (const tx of workspace.transactions) {
    if (reversed.has(tx.id) || tx.kind !== result.kind) continue;
    if (result.note && (tx.note === result.note || transactionSources(tx).some(source =>
      [source.externalId, source.orderId].some(id => id && '票据编号 ' + id === result.note)))) return '账本已有相同票据编号';
    if (result.merchant && tx.merchant === result.merchant && tx.date === result.date && tx.amountMinor === amountMinor) {
      return '账本已有同日、同商户、同金额的交易';
    }
  }
  return '';
}
