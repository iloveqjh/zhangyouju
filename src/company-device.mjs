import { applyCompanyOperations, createCompanyWorkspace, validateCompanyWorkspace } from './company.mjs';
import { prepareSmallScaleVatDraft, smallScaleVatPeriodMonths } from './company-tax.mjs';

export const companyTaxCompareFields = [['salesMinor', '合计不含税销售额'], ['vatTotalMinor', '第 20 栏 应纳税额合计'],
  ['cityTaxMinor', '城建税'], ['educationMinor', '教育费附加'], ['localEducationMinor', '地方教育附加']];
export const COMPANY_VAT_NATIONAL_FORM = 'national-2026-6';

export function companyVatFormIssue(form) {
  if (form === COMPANY_VAT_NATIONAL_FORM) return null;
  if (form === 'pilot') return '本底稿尚不支持试点新版。请按电子税务局本期显示的申报表核对。';
  return '请先在电子税务局核对本期申报表，确认使用国家税务总局 2026 年第 6 号公告所列的小规模申报表。';
}

export function companyVatReviewUsable(record, review) {
  return Boolean(review && (record.snapshot.profile.demo || !companyVatFormIssue(review.vatForm)));
}

export function clearVatFormConfirmation(record, period) {
  const review = record.vatReviews?.[period];
  if (!review?.vatForm) return record;
  const { vatForm, ...inputs } = review;
  return { ...record, vatReviews: { ...record.vatReviews, [period]: inputs } };
}

export function newCompanyDevice({ id, name, profile }) {
  return { snapshot: createCompanyWorkspace({ id, name, profile }), vatFacts: [], voidedVatFacts: [], vatReviews: {} };
}

export function appendCompanyOperations(record, operations) {
  if (record?.snapshot.kind !== 'company') throw new Error('请选择公司账本。');
  const snapshot = applyCompanyOperations(record.snapshot, operations);
  const before = postedReversals(record.snapshot);
  const after = postedReversals(snapshot);
  let updated = { ...record, snapshot };
  for (const fact of activeVatFacts(record)) {
    if (after.has(fact.voucherId) && !before.has(fact.voucherId)) {
      updated = { ...updated, vatReviews: omitFactPeriod(updated, fact.occurredOn) };
    }
  }
  for (const operation of snapshot.operations.slice(record.snapshot.operations.length)) {
    if (operation.type === 'period.reopen') updated = { ...updated, vatReviews: omitFactPeriod(updated, `${operation.data.period}-01`) };
  }
  return updated;
}

function postedReversals(snapshot) {
  return new Map(snapshot.vouchers.filter(item => item.status === 'posted' && item.reversalOf).map(item => [item.reversalOf, item]));
}

export function eligibleVatVouchers(snapshot) {
  const reversed = postedReversals(snapshot);
  return snapshot.vouchers.filter(voucher => voucher.status === 'posted' && !voucher.reversalOf && !voucher.carryPeriod && !reversed.has(voucher.id));
}

export function vatEvidenceIssues(record, months) {
  const reversed = postedReversals(record.snapshot);
  const vouchers = new Map(record.snapshot.vouchers.map(voucher => [voucher.id, voucher]));
  return activeVatFacts(record).filter(fact => months.includes(fact.occurredOn.slice(0, 7)) && reversed.has(fact.voucherId))
    .map(fact => ({ fact, number: vouchers.get(fact.voucherId).number, reversal: reversed.get(fact.voucherId).number }));
}

export function appendVatFact(record, input) {
  return addVatFact(record, input, false);
}

function addVatFact(record, input, historical) {
  const { id, voucherId, occurredOn, amountMinor, gross, invoice, evidenceId, treatment = 'standard-service' } = input;
  if (record?.snapshot.kind !== 'company') throw new Error('请选择公司账本。');
  const vouchers = historical ? record.snapshot.vouchers.filter(voucher => voucher.status === 'posted' && !voucher.reversalOf && !voucher.carryPeriod)
    : eligibleVatVouchers(record.snapshot);
  if (!vouchers.some(voucher => voucher.id === voucherId)) throw new Error('请选择本公司已记账、且未被对冲的业务凭证。');
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/u.test(id)
    || typeof evidenceId !== 'string' || !evidenceId.trim() || evidenceId.length > 120
    || typeof occurredOn !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(occurredOn)
    || !Number.isFinite(Date.parse(occurredOn)) || new Date(occurredOn).toISOString().slice(0, 10) !== occurredOn
    || occurredOn < record.snapshot.profile.startDate) throw new Error('请填写有效的来源编号和建账后的纳税义务发生日。');
  if (typeof amountMinor !== 'string' || !/^[1-9]\d{0,37}$/u.test(amountMinor)
    || typeof gross !== 'boolean' || !['ordinary', 'none'].includes(invoice)) {
    throw new Error('请确认正金额、含税口径和开票状态。');
  }
  if (treatment !== 'standard-service') throw new Error('销售事实的计税口径超出当前底稿支持范围。');
  const facts = record.vatFacts ?? [];
  if (facts.some(item => item.id === id) || activeVatFacts(record).some(item => item.evidenceId === evidenceId.trim())) {
    throw new Error('该销售来源编号已录入。请核对原业务，避免重复计税。');
  }
  return { ...record, vatReviews: omitFactPeriod(record, occurredOn), vatFacts: [...facts, {
    id, voucherId, occurredOn, amountMinor, gross, invoice, evidenceId: evidenceId.trim(), treatment,
  }] };
}

export function activeVatFacts(record) {
  const voided = new Set((record.voidedVatFacts ?? []).map(item => item.factId));
  return (record.vatFacts ?? []).filter(fact => !voided.has(fact.id));
}

function omitFactPeriod(record, date) {
  const reviews = { ...record.vatReviews };
  delete reviews[date.slice(0, 7)];
  delete reviews[`${date.slice(0, 4)}-Q${Math.ceil(Number(date.slice(5, 7)) / 3)}`];
  return reviews;
}

export function voidVatFact(record, { factId, reason }) {
  const fact = activeVatFacts(record).find(item => item.id === factId);
  if (record.snapshot.kind !== 'company' || !fact || typeof reason !== 'string' || !reason.trim() || reason.length > 250) {
    throw new Error('请选择有效的销售事实，并填写更正原因。');
  }
  return { ...record, vatReviews: omitFactPeriod(record, fact.occurredOn),
    voidedVatFacts: [...(record.voidedVatFacts ?? []), { factId, reason: reason.trim() }] };
}

export function saveVatReview(record, period, review) {
  if (!record.snapshot.profile.demo) {
    const issue = companyVatFormIssue(review.vatForm);
    if (issue) throw new Error(issue);
  }
  return storeVatReview(record, period, review);
}

function storeVatReview(record, period, { rate, confirmed, official, zeroConfirmed, vatForm }) {
  const { profile, closedPeriods } = record.snapshot;
  if (vatForm !== undefined && vatForm !== COMPANY_VAT_NATIONAL_FORM) throw new Error('备份中的申报表样无效。');
  const months = smallScaleVatPeriodMonths(period, profile.vatPeriod);
  if (record.snapshot.kind !== 'company' || !profile.confirmed || profile.accountingStandard !== 'small-enterprise'
    || !months.length || months.some(month => !closedPeriods.includes(month))) throw new Error('请在确认公司资料并完成所属期月结后生成底稿。');
  if (vatEvidenceIssues(record, months).length) throw new Error('请先复核关联凭证已对冲的销售事实。');
  if (zeroConfirmed === true) {
    const revenue = new Set(record.snapshot.accounts.filter(account => account.kind === 'revenue').map(account => account.id));
    const hasRevenue = record.snapshot.vouchers.some(voucher => voucher.status === 'posted' && !voucher.carryPeriod
      && months.includes(voucher.date.slice(0, 7)) && voucher.lines.some(line => revenue.has(line.accountId)));
    if (hasRevenue) throw new Error('所属期内有已记账的收入分录，请核对税务事实，暂无法生成无业务复核底稿。');
  }
  if (!official || typeof official !== 'object' || Array.isArray(official) || Object.entries(official).some(([key, value]) =>
    !companyTaxCompareFields.some(([allowed]) => allowed === key) || typeof value !== 'string' || !/^(?:0|-?[1-9]\d{0,37})$/u.test(value))) {
    throw new Error('预填对照必须使用指定栏次及有效的整数分金额。');
  }
  const draft = prepareSmallScaleVatDraft({ period, filingCycle: profile.vatPeriod, status: profile.vatStatus,
    jurisdiction: profile.region, cityTaxRatePercent: rate, factsConfirmed: confirmed, official, zeroConfirmed,
    sales: activeVatFacts(record).filter(fact => months.includes(fact.occurredOn.slice(0, 7))) });
  if (draft.state !== 'ready') throw new Error(draft.issues[0].message);
  return { ...record, vatReviews: { ...record.vatReviews,
    [period]: { rate, confirmed, official: { ...official }, ...(zeroConfirmed === true ? { zeroConfirmed: true } : {}),
      ...(vatForm === COMPANY_VAT_NATIONAL_FORM ? { vatForm } : {}) } } };
}

export function createCompanyBackup(record) {
  if (record?.snapshot.kind !== 'company') throw new Error('请选择公司账本。');
  return { format: 'ledger-company', version: 1, exportedAt: new Date().toISOString(),
    snapshot: record.snapshot, vatFacts: record.vatFacts ?? [], voidedVatFacts: record.voidedVatFacts ?? [],
    vatReviews: record.vatReviews ?? {} };
}

export function readCompanyBackup(backup, id) {
  if (backup?.format !== 'ledger-company' || backup.version !== 1 || !Array.isArray(backup.vatFacts)
    || !Array.isArray(backup.voidedVatFacts ?? []) || typeof (backup.vatReviews ?? {}) !== 'object'
    || Array.isArray(backup.vatReviews)) {
    throw new Error('无法识别公司备份版本。');
  }
  const validated = validateCompanyWorkspace(backup.snapshot);
  let record = { snapshot: { ...validated, id }, vatFacts: [], voidedVatFacts: [], vatReviews: {} };
  validateCompanyWorkspace(record.snapshot);
  const voided = new Map();
  for (const event of backup.voidedVatFacts ?? []) {
    if (!event || voided.has(event.factId)) throw new Error('销售事实作废记录无效。');
    voided.set(event.factId, event);
  }
  const voidOrder = [...voided.keys()];
  for (const fact of backup.vatFacts) {
    record = addVatFact(record, fact, true);
    if (!voided.has(fact.id)) continue;
    record = voidVatFact(record, voided.get(fact.id));
    voided.delete(fact.id);
  }
  if (voided.size) throw new Error('销售事实作废记录缺少原始事实。');
  // Replay removals alongside facts to validate replacements that reuse an evidence number.
  // The stored correction order is independent of the order in which those facts were entered.
  const validatedVoids = new Map(record.voidedVatFacts.map(event => [event.factId, event]));
  record = { ...record, voidedVatFacts: voidOrder.map(factId => validatedVoids.get(factId)) };
  for (const [period, review] of Object.entries(backup.vatReviews ?? {})) record = storeVatReview(record, period, review);
  return record;
}
