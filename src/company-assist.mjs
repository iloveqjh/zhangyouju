import { formatMinor, parseMinor } from './core.mjs';
import { COMPANY_BANK_MATCH_MAX_DAYS, companyBankGroupVoucherLines } from './company.mjs';

const recognitionFlags = ['invoice-marker', 'bank-marker', 'date-found', 'amount-found', 'reference-found', 'needs-review'];
const differenceDirections = ['above', 'below', 'equal', 'missing'];
const signalKeys = ['signedAmountEqual', 'exactDate', 'referenceHint', 'posted', 'available'];
const keyPattern = /^[a-zA-Z][a-zA-Z0-9_-]{0,79}$/;
const maximumCandidates = 12;
const maximumDifferenceRows = 64;

export class CompanyAssistError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CompanyAssistError';
    this.code = code;
  }
}

const badInput = message => new CompanyAssistError('invalid_input', message);

function dayNumber(iso) {
  if (typeof iso !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(iso)) return NaN;
  const timestamp = Date.parse(iso + 'T00:00:00.000Z');
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== iso) return NaN;
  return timestamp / 86_400_000;
}

function readDate(text) {
  const parts = text.match(/\d+/g).map((part, index) => part.padStart(index === 0 ? 4 : 2, '0'));
  const date = parts.join('-');
  return Number.isFinite(dayNumber(date)) ? date : null;
}

function readAmount(text) {
  try {
    return parseMinor(text.replace(/CNY|RMB|人民币|元(?:整|正)?/gi, '').replace(/[¥,\s]/g, '').replace(/^\+/, ''));
  } catch {
    return null;
  }
}

function collectFields(text, labels, valuePattern, convert) {
  const pattern = new RegExp(
    '(?:^|[\\s;,，。()【】])(' + labels + ')[ \\t]*(?:[:：][ \\t]*)?(' + valuePattern + ')',
    'g',
  );
  const values = new Map();
  for (const [, label, captured] of text.matchAll(pattern)) {
    const value = convert(captured);
    if (value !== null && !values.has(value)) values.set(value, label);
  }
  return [...values].map(([value, label]) => ({ label, value }));
}

const dateValue = '\\d{4}(?:-\\d{1,2}-\\d{1,2}|/\\d{1,2}/\\d{1,2}|年\\d{1,2}月\\d{1,2}日)(?![\\d/年月-])';
const yuan = '(?:¥|[Cc][Nn][Yy]|[Rr][Mm][Bb]|人民币|元(?:整|正)?)';
const foreignCurrency = '(?:[A-Za-z]{3}\\b|美元|欧元|港[元币幣]|日[元圆圓]|英镑|加元|澳元|韩[元币幣]|[$€£₽₩])';
const amountValue = '(?:[+\\-]?[ \\t]*' + yuan + '?|' + yuan + '[ \\t]*[+\\-]?)[ \\t]*'
  + '(?:\\d{1,3}(?:,\\d{3})+|\\d{1,3}(?:[ \\t]\\d{3})+|\\d+)(?:\\.\\d{1,2})?'
  + '(?:[ \\t]*' + yuan + ')?(?![\\d.a-zA-Z%/×*+\\-]|,\\d|[ \\t]+(?:\\d|%|[eE][+\\-]?\\d)|[ \\t]*(?:\\([ \\t]*)?' + foreignCurrency + ')';
const referenceValue = '[a-zA-Z0-9][a-zA-Z0-9_\\-]{4,79}(?![a-zA-Z0-9_\\-])';

export function recognizeCompanyEvidence(input) {
  if (typeof input !== 'string' || !input.trim() || input.length > 12_000) {
    throw badInput('请粘贴 12,000 字以内的发票或银行回单文本');
  }
  const text = input.normalize('NFKC').replace(/[\u200B\uFEFF]/g, '').replaceAll('−', '-');
  const invoiceMarker = /数电发票|电子发票|增值税(?:专用|普通)发票|发票号码/.test(text);
  const bankMarker = /银行(?:电子)?回单|回单编号|银行流水号|银行交易凭证/.test(text);
  const kind = invoiceMarker === bankMarker ? 'unknown' : invoiceMarker ? 'invoice' : 'bank-receipt';

  const dateLabels = kind === 'invoice' ? '开票日期|凭证日期|日期'
    : kind === 'bank-receipt' ? '交易日期|交易时间|付款日期|入账日期|日期'
      : '开票日期|交易日期|交易时间|付款日期|入账日期|凭证日期|日期';
  const dates = collectFields(text, dateLabels, dateValue, readDate);
  const amountLabels = kind === 'invoice' ? '价税合计(?:\\(小写\\))?|含税总额|含税金额'
    : '转账金额|交易金额|实付金额|实收金额|收款金额|付款金额|价税合计(?:\\(小写\\))?';
  let amounts = collectFields(text, amountLabels, amountValue, readAmount);
  if (!amounts.length && kind !== 'invoice') amounts = collectFields(text, '金额', amountValue, readAmount);
  const referenceLabels = kind === 'invoice' ? '发票号码|发票编号'
    : '回单编号|交易流水号|银行流水号|流水号|参考号|凭证号|发票号码';
  const references = collectFields(text, referenceLabels, referenceValue, value => value);
  const issues = [];
  if (kind === 'unknown') issues.push('凭证类型需要人工选择');
  if (dates.length !== 1) issues.push(dates.length ? '发现多个不同日期，请核对' : '未识别到有效的凭证日期');
  if (amounts.length !== 1) issues.push(amounts.length ? '发现多个不同金额，请核对' : '未识别到有效的凭证总额');
  if (references.length !== 1) issues.push(references.length ? '发现多个不同编号，请核对' : '未识别到有效的凭证编号');
  return {
    provider: 'local', kind, invoiceMarker, bankMarker, issues,
    date: dates.length === 1 ? dates[0].value : null,
    amountMinor: amounts.length === 1 ? amounts[0].value : null,
    reference: references.length === 1 ? references[0].value : null,
    fields: { date: dates, amountMinor: amounts, reference: references },
  };
}

function minor(value) {
  if (typeof value !== 'string' || !/^(?:0|-?[1-9]\d*)$/.test(value)) {
    throw badInput('金额须为整数分字符串');
  }
  return BigInt(value);
}

function matchReason(candidate) {
  if (!candidate.available) return ['line-unavailable', '此流水或凭证分录已有对账关联'];
  if (!candidate.signedAmountEqual) return ['amount-difference', '银行侧方向或金额不同，核对是否为分次结算'];
  if (!candidate.exactDate) return ['date-difference', '金额和方向一致，日期不同，请查看相关银行回单'];
  if (!candidate.posted) return ['not-posted', '金额和日期相同，凭证仍待审核或过账'];
  return candidate.referenceHint
    ? ['same-reference', '日期、方向及金额相同，已有来源编号线索']
    : ['same-amount-date', '日期、方向及金额相同，请确认凭证与流水的业务关系'];
}

function referenceHint(row, voucher) {
  const knownIds = new Set([row.id, row.externalId].filter(Boolean));
  if ((voucher.sourceRefs ?? []).some(ref => knownIds.has(ref))) return true;
  if (typeof row.externalId !== 'string' || !/^[a-zA-Z0-9_-]{6,80}$/.test(row.externalId)) return false;
  const tokens = String(voucher.summary ?? '').split(/[^a-zA-Z0-9_-]+/);
  return tokens.includes(row.externalId);
}

export function matchCompanyBankRow(company, bankRowId, page = 0) {
  if (!Number.isSafeInteger(page) || page < 0) throw badInput('匹配候选页码无效');
  const row = company?.bankRows?.find(item => item.id === bankRowId);
  if (!row) throw badInput('未找到该银行流水');
  const rowAmount = minor(row.amountMinor);
  const rowDay = dayNumber(row.date);
  if (!Number.isFinite(rowDay)) throw badInput('银行流水日期无效');
  const used = new Set((company.matches ?? []).map(match => JSON.stringify([match.voucherId, match.lineIndex])));
  const groups = company.bankMatchGroups ?? [];
  for (const group of groups) {
    for (const line of companyBankGroupVoucherLines(group)) used.add(JSON.stringify([line.voucherId, line.lineIndex]));
  }
  const matched = (company.matches ?? []).some(match => match.bankRowId === bankRowId)
    || groups.some(group => group.bankRowIds.includes(bankRowId));
  const candidates = [];
  for (const voucher of company.vouchers ?? []) {
    if (voucher.status === 'void') continue;
    const daysApart = Math.abs(dayNumber(voucher.date) - rowDay);
    if (!Number.isFinite(daysApart) || daysApart > COMPANY_BANK_MATCH_MAX_DAYS) continue;
    const hasReference = referenceHint(row, voucher);
    for (const [lineIndex, line] of voucher.lines.entries()) {
      if (line.accountId !== row.accountId || !['debit', 'credit'].includes(line.side)) continue;
      const signed = minor(line.amountMinor) * (line.side === 'debit' ? 1n : -1n);
      const signedAmountEqual = signed === rowAmount;
      if (!hasReference && (!signedAmountEqual || daysApart > 3)) continue;
      const candidate = {
        voucherId: voucher.id, number: voucher.number, lineIndex, date: voucher.date, summary: voucher.summary, status: voucher.status,
        amountMinor: signed.toString(), signedAmountEqual, exactDate: daysApart === 0,
        referenceHint: hasReference, posted: voucher.status === 'posted',
        available: !matched && !used.has(JSON.stringify([voucher.id, lineIndex])),
      };
      const ready = candidate.available && candidate.signedAmountEqual && candidate.exactDate && candidate.posted;
      const [reasonCode, reason] = matchReason(candidate);
      candidates.push({ ...candidate, daysApart, ready, reasonCode, reason });
    }
  }
  candidates.sort((a, b) => Number(b.ready) - Number(a.ready) || Number(b.available) - Number(a.available)
    || Number(b.referenceHint) - Number(a.referenceHint) || Number(b.signedAmountEqual) - Number(a.signedAmountEqual)
    || a.daysApart - b.daysApart || Number(b.posted) - Number(a.posted));
  const pageCount = Math.max(1, Math.ceil(candidates.length / maximumCandidates));
  if (page >= pageCount) throw badInput('候选已变化，请重新打开匹配');
  return {
    provider: 'local', bankRowId, matched, ambiguous: candidates.filter(item => item.ready).length > 1,
    page, pageCount, total: candidates.length, candidates: candidates.slice(page * maximumCandidates, (page + 1) * maximumCandidates),
  };
}

const differenceMessages = {
  above: '账簿底稿高于录入的官方数值。请核对所属期、申报栏次和该栏计算依据。',
  below: '账簿底稿低于录入的官方数值。请核对所属期、申报栏次和该栏计算依据。',
  equal: '该栏底稿与录入的官方数值一致。',
  missing: '该栏尚未填写官方数值。录入后即可逐分比较。',
};

export function explainCompanyDifferences(fields, officialValues = {}) {
  if (!Array.isArray(fields) || !officialValues || typeof officialValues !== 'object' || Array.isArray(officialValues)) {
    throw badInput('请提供申报栏次和录入的官方金额');
  }
  const seen = new Set();
  const rows = fields.map(field => {
    const id = field?.id ?? field?.key;
    const label = field?.label;
    if (typeof id !== 'string' || !keyPattern.test(id) || seen.has(id) || typeof label !== 'string' || !label.trim()) {
      throw badInput('申报栏次须有唯一标识和名称');
    }
    seen.add(id);
    const amount = minor(field.amountMinor);
    const value = Object.hasOwn(officialValues, id) ? officialValues[id] : null;
    const official = value === undefined || value === null || value === '' ? null : minor(value);
    const delta = official === null ? null : amount - official;
    const direction = delta === null ? 'missing' : delta > 0n ? 'above' : delta < 0n ? 'below' : 'equal';
    const formula = typeof field.formula === 'string' && field.formula.trim()
      ? ' 底稿计算依据为“' + field.formula.trim() + '”。'
      : '';
    const guidance = differenceMessages[direction] + (delta === null || delta === 0n ? '' : formula);
    return {
      id, label, amountMinor: amount.toString(), officialMinor: official?.toString() ?? null,
      deltaMinor: delta?.toString() ?? null, sourceIds: [...(field.sourceIds ?? field.evidenceIds ?? [])],
      status: direction, direction, guidance,
      message: delta === null || delta === 0n ? guidance
        : '差额 ¥' + formatMinor((delta < 0n ? -delta : delta).toString()) + '。' + guidance,
    };
  });
  return { provider: 'local', rows };
}

export function previewCompanyAssistantRequest(task, input) {
  switch (task) {
    case 'recognition': {
      const checks = [input?.invoiceMarker === true, input?.bankMarker === true,
        typeof input?.date === 'string', typeof input?.amountMinor === 'string', typeof input?.reference === 'string',
        Array.isArray(input?.issues) && input.issues.length > 0];
      return { task, flags: recognitionFlags.filter((_, index) => checks[index]) };
    }
    case 'matching':
      if (!Array.isArray(input?.candidates)) throw badInput('缺少已计算的匹配候选');
      return { task, candidates: input.candidates.slice(0, maximumCandidates).map((item, index) => ({
        code: 'C' + (index + 1),
        ...Object.fromEntries(signalKeys.map(key => [key, item?.[key] === true])),
      })) };
    case 'difference':
      if (!Array.isArray(input?.rows)) throw badInput('缺少已计算的栏次差额');
      return {
        task, rows: input.rows.slice(0, maximumDifferenceRows).map((item, index) => {
          if (!differenceDirections.includes(item?.direction)) throw badInput('栏次差额分类无效');
          return { code: 'F' + (index + 1), direction: item.direction };
        }),
      };
    default:
      throw badInput('请求的公司账本辅助功能无效');
  }
}

function exactKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && keys.length === Object.keys(value).length && keys.every(key => Object.hasOwn(value, key));
}

function verifyRequest(value) {
  const task = value?.task;
  if (task === 'recognition' && exactKeys(value, ['task', 'flags']) && Array.isArray(value.flags)
    && value.flags.length <= recognitionFlags.length && new Set(value.flags).size === value.flags.length
    && value.flags.every(flag => recognitionFlags.includes(flag))) {
    return { task, flags: [...value.flags] };
  }
  if (task === 'matching' && exactKeys(value, ['task', 'candidates']) && Array.isArray(value.candidates)
    && value.candidates.length <= maximumCandidates && value.candidates.every((item, index) =>
      exactKeys(item, ['code', ...signalKeys]) && item.code === 'C' + (index + 1)
      && signalKeys.every(key => typeof item[key] === 'boolean'))) {
    return { task, candidates: value.candidates.map(item => ({
      code: item.code, ...Object.fromEntries(signalKeys.map(key => [key, item[key]])),
    })) };
  }
  if (task === 'difference' && exactKeys(value, ['task', 'rows']) && Array.isArray(value.rows)
    && value.rows.length <= maximumDifferenceRows && value.rows.every((item, index) =>
      exactKeys(item, ['code', 'direction']) && item.code === 'F' + (index + 1)
      && differenceDirections.includes(item.direction))) {
    return { task, rows: value.rows.map(({ code, direction }) => ({ code, direction })) };
  }
  throw badInput('云端请求只接受允许的事实信号和临时标识');
}

function allowedSelections(dto) {
  if (dto.task === 'matching') return dto.candidates.filter(item => item.available).map(item => item.code);
  if (dto.task === 'difference') return dto.rows.filter(item => item.direction !== 'equal').map(item => item.code);
  const hasInvoice = dto.flags.includes('invoice-marker');
  const hasBank = dto.flags.includes('bank-marker');
  return hasInvoice === hasBank ? [] : [hasInvoice ? 'invoice' : 'bank-receipt'];
}

function localAnswer(dto, selectedCode) {
  if (selectedCode === 'none') return ['no-suggestion', '当前信号不足以选定优先处理项，请直接核对本地凭证或数据。'];
  if (dto.task === 'recognition') {
    return ['document-marker', selectedCode === 'invoice' ? '标记提示这可能是发票，请核对原件。' : '标记提示这可能是银行回单，请核对原件。'];
  }
  if (dto.task === 'matching') {
    const [reason, message] = matchReason(dto.candidates.find(item => item.code === selectedCode));
    return [reason, message];
  }
  const { direction } = dto.rows.find(item => item.code === selectedCode);
  return [direction, differenceMessages[direction]];
}

export async function requestCompanyAssistant(request, {
  consent = false, env = globalThis.process?.env ?? {}, fetchImpl = globalThis.fetch,
} = {}) {
  if (consent !== true) throw new CompanyAssistError('consent_required', '请先确认待发送的脱敏信号');
  const dto = verifyRequest(request);
  const model = env.LEDGER_COMPANY_AI_MODEL?.trim() || env.OPENAI_MODEL?.trim();
  const key = env.OPENAI_API_KEY?.trim();
  if (!model || !key) throw new CompanyAssistError('provider_not_configured', '公司账本的云模型尚未配置');
  const choices = ['none', ...allowedSelections(dto)];
  const shape = {
    type: 'object',
    properties: { choice: { type: 'string', enum: choices } },
    required: ['choice'],
    additionalProperties: false,
  };
  let response;
  try {
    response = await fetchImpl('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
      body: JSON.stringify({
        model, input: JSON.stringify(dto), store: false, max_output_tokens: 512,
        instructions: 'Choose one anonymous code to prioritize for a human reviewer. For recognition, use only the document marker. For matching, prefer an available posted candidate with equal signed amount and exact date, with a reference hint if available. For difference, prioritize a concrete difference over a missing comparison. Choose none when signals do not justify priority. The JSON data provides the entire evidence. Output only the chosen code under the specified schema.',
        text: { format: { type: 'json_schema', name: 'company_assist_choice', strict: true, schema: shape } },
      }),
      redirect: 'error', signal: AbortSignal.timeout(25_000),
    });
  } catch {
    throw new CompanyAssistError('provider_unreachable', '公司账本的云模型连接失败或超时');
  }
  if (!response.ok) throw new CompanyAssistError('provider_http_error', '云模型返回 HTTP ' + response.status);
  let parsed;
  try {
    const result = await response.json();
    if (result.status === 'completed' && Array.isArray(result.output)) {
      const blocks = result.output.filter(item => item?.type === 'message' && Array.isArray(item.content))
        .flatMap(item => item.content);
      if (!blocks.some(block => block?.type === 'refusal')) {
        parsed = JSON.parse(blocks.filter(block => block?.type === 'output_text').map(block => block.text).join(''));
      }
    }
  } catch {
    // Treat malformed and incomplete replies consistently.
  }
  if (!exactKeys(parsed, ['choice']) || !choices.includes(parsed.choice)) {
    throw new CompanyAssistError('provider_invalid_output', '云模型回复无法验证或超出本次候选范围');
  }
  const [reasonCode, message] = localAnswer(dto, parsed.choice);
  return { task: dto.task, provider: 'openai', selectedCode: parsed.choice, reasonCode, message, sentExternally: true };
}

export async function askCompanyAssistant(task, input, options) {
  return requestCompanyAssistant(previewCompanyAssistantRequest(task, input), options);
}
