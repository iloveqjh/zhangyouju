const policy = {
  vatLaw: 'https://fgk.chinatax.gov.cn/zcfgk/c100009/c5237365/content.html',
  vatRelief: 'https://fgk.chinatax.gov.cn/zcfgk/c102416/c5247434/content.html',
  invoiceRules: 'https://fgk.chinatax.gov.cn/zcfgk/c100012/c5247426/content.html',
  mainForm: 'https://12366.chinatax.gov.cn/bzds/003/003.html',
  formUpdate: 'https://fgk.chinatax.gov.cn/zcfgk/c100012/c5247507/content.html',
  formInstructions: 'https://shanghai.chinatax.gov.cn/tax/bsfw/xzzx/bgxz/sbzsl/202107/t459066.html',
  declarationDuties: 'https://12366.chinatax.gov.cn/bzds/116/116-5-2.html',
  guangdongFilingGuide: 'https://guangdong.chinatax.gov.cn/gdsw/zssw_nsrwkt_tjss/2024-03/27/content_781ed93d739a42fb9460600763ba7853.shtml',
  exemptExample: 'https://liaoning.chinatax.gov.cn/art/2026/3/6/art_99_161785.html',
  reducedExample: 'https://guangxi.chinatax.gov.cn/nsfw/nszx/rdwd/202610/t20261019_441386.html',
  cityTax: 'https://fgk.chinatax.gov.cn/zcfgk/c100009/c5193055/content.html',
  surtaxBase: 'https://fgk.chinatax.gov.cn/zcfgk/c102416/c5194989/content.html',
  educationRates: 'https://12366.chinatax.gov.cn/bzds/pdfview/pdf/021-2-2.pdf',
  guangdongEducation: 'https://guangdong.chinatax.gov.cn/stcyzfgspt/qlhzr/2025-11/28/content_4e2b5baf14b34b33b38e3001135d82ee.shtml',
  educationExemption: 'https://fgk.chinatax.gov.cn/zcfgk/c102416/c5194616/content.html',
  guangdongTaxGuide: 'https://guangdong.chinatax.gov.cn/gdsw/qtxz/2026-04/17/37543df3370840ec90ae489a0fc71de7/files/14fd34f87f304a90be28eec2a52cdf15.pdf',
  surtaxRelief: 'https://fgk.chinatax.gov.cn/zcfgk/c102416/c5210453/content.html',
  surtaxForm: 'https://12366.chinatax.gov.cn/bzds/124/124.html',
};

export const SMALL_SCALE_VAT_RULES = Object.freeze({
  version: 'cn-gd-small-scale-domestic-service-2026.1',
  checkedOn: '2026-11-16',
  effectiveFrom: '2026-01-01',
  effectiveThrough: '2027-12-31',
  filingInstructionsEffectiveFrom: '2026-02-01',
  scope: '广东公司小规模纳税人，适用 3% 减按 1% 且归入主表服务栏的单一境内服务，例如设计和咨询',
  rounding: '含税销售额逐笔换算并四舍五入到分，申报栏次计算各自四舍五入到分，再按栏次公式相减。',
  formColumn: '本期数 · 服务、不动产和无形资产',
});

const vatThresholdByCycle = { monthly: 10_000_000n, quarterly: 30_000_000n };
const educationThresholdByCycle = { monthly: 10_000_000n, quarterly: 30_000_000n };
const vatSalesSources = [policy.vatLaw, policy.vatRelief, policy.invoiceRules, policy.guangdongTaxGuide];
const mainFormSources = [policy.mainForm, policy.formUpdate, policy.formInstructions];
const surtaxSources = [policy.surtaxBase, policy.surtaxRelief, policy.surtaxForm];
const educationSources = [...surtaxSources, policy.educationExemption, policy.educationRates, policy.guangdongEducation, policy.guangdongTaxGuide];
const zeroActivitySources = [policy.declarationDuties, policy.formUpdate, policy.guangdongFilingGuide];

function requiredText(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.trim() === value;
}

function isCalendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function smallScaleVatPeriodMonths(period, filingCycle) {
  if (typeof period !== 'string') return [];
  if (filingCycle === 'monthly' && /^\d{4}-(0[1-9]|1[0-2])$/.test(period)) return [period];
  if (filingCycle !== 'quarterly' || !/^\d{4}-Q[1-4]$/.test(period)) return [];
  const firstMonth = (Number(period.slice(-1)) - 1) * 3 + 1;
  return [0, 1, 2].map((offset) => `${period.slice(0, 4)}-${String(firstMonth + offset).padStart(2, '0')}`);
}

function positiveMinor(value) {
  return typeof value === 'string' && /^[1-9]\d*$/.test(value);
}

function roundHalfUp(numerator, denominator) {
  return (numerator * 2n + denominator) / (denominator * 2n);
}

function percent(amount, rate) {
  return roundHalfUp(amount * rate, 100n);
}

function addIssue(issues, code, message, evidenceId) {
  issues.push({ code, message, evidenceIds: requiredText(evidenceId) ? [evidenceId] : [] });
}

function readSales(sales, months, issues, zeroActivity) {
  if (zeroActivity && Array.isArray(sales)) {
    if (sales.length > 0) addIssue(issues, 'zero-activity-sales-conflict', '所属期内已有销售事实，请复核后选择适用底稿。');
    return [];
  }
  if (!Array.isArray(sales) || sales.length === 0) {
    addIssue(issues, 'missing-sales', '请录入并核验所属期的销售明细。零销售额申报需单独复核。');
    return [];
  }

  const seen = new Set();
  const seenEvidence = new Set();
  const normalized = [];
  for (const [index, sale] of sales.entries()) {
    const row = `第 ${index + 1} 条销售明细`;
    const { id, occurredOn, amountMinor, gross, invoice, treatment, evidenceId } = sale ?? {};
    if (!requiredText(id) || !requiredText(evidenceId)) {
      addIssue(issues, 'missing-evidence', `${row}需填写唯一记录编号并关联原始凭据。`, evidenceId);
      continue;
    }
    if (seen.has(id)) {
      addIssue(issues, 'duplicate-sale', `${row}的记录编号重复，请核对是否重复计入。`, evidenceId);
      continue;
    }
    seen.add(id);
    if (!isCalendarDate(occurredOn) || !months.includes(occurredOn.slice(0, 7))) {
      addIssue(issues, 'sale-outside-period', `${row}的增值税纳税义务日期必须属于本申报期。`, evidenceId);
      continue;
    }
    if (treatment !== 'standard-service' || !['ordinary', 'none'].includes(invoice)) {
      addIssue(issues, 'unsupported-sale', `${row}的业务或发票类型超出当前规则，请人工复核。`, evidenceId);
      continue;
    }
    if (!positiveMinor(amountMinor) || typeof gross !== 'boolean') {
      addIssue(issues, 'invalid-sales-amount', `${row}需提供正数的人民币分值，并确认不含税金额或按 1% 含税金额。`, evidenceId);
      continue;
    }
    if (seenEvidence.has(evidenceId)) {
      addIssue(issues, 'duplicate-evidence', `${row}的原始凭据已用于另一条销售记录，请核对以避免重复计税。`, evidenceId);
      continue;
    }
    seenEvidence.add(evidenceId);

    const amount = BigInt(amountMinor);
    const net = gross ? roundHalfUp(amount * 100n, 101n) : amount;
    normalized.push({ id, occurredOn, amountMinor, netAmountMinor: net.toString(), gross, invoice, treatment, evidenceId });
  }
  return normalized;
}

function evidenceFor(sales) {
  return [...new Set(sales.map(({ evidenceId }) => evidenceId))];
}

function surtax(vat, rate, exempt) {
  const assessed = percent(vat, rate);
  const exemption = exempt ? assessed : 0n;
  const relief = percent(assessed - exemption, 50n);
  return { assessed, exemption, relief, due: assessed - exemption - relief };
}

function surtaxDetail(key, rate, tax, evidenceIds, policyUrls, zeroActivity) {
  return {
    key,
    ratePercent: rate.toString(),
    assessedMinor: tax.assessed.toString(),
    directExemptionMinor: tax.exemption.toString(),
    reliefPercent: zeroActivity ? '0' : '50',
    reliefMinor: tax.relief.toString(),
    paidMinor: '0',
    dueMinor: tax.due.toString(),
    evidenceIds: [...evidenceIds],
    policyUrls: [...(zeroActivity ? zeroActivitySources : policyUrls)],
  };
}

export function compareSmallScaleVatDraft(draft, official = {}) {
  if (draft?.state !== 'ready') return [];
  if (!official || typeof official !== 'object' || Array.isArray(official)) {
    throw new TypeError('请输入按底稿字段对应的电子税务局金额。');
  }

  const comparison = [];
  for (const { key, label, amountMinor, evidenceIds, policyUrls } of draft.fields) {
    if (!Object.hasOwn(official, key)) continue;
    const officialMinor = official[key];
    if (officialMinor === '' || officialMinor === null || officialMinor === undefined) continue;
    if (typeof officialMinor !== 'string' || !/^(0|-?[1-9]\d*)$/.test(officialMinor)) {
      throw new TypeError(`${label}的电子税务局金额须以人民币分值填入。`);
    }
    comparison.push({
      key,
      label,
      draftMinor: amountMinor,
      officialMinor,
      differenceMinor: (BigInt(amountMinor) - BigInt(officialMinor)).toString(),
      evidenceIds: [...evidenceIds],
      policyUrls: [...policyUrls],
    });
  }
  return comparison;
}

/**
 * A confirmed fact set covers the entire period for a company. The caller checks
 * entity/source ownership, period closure and evidence review. Confirmation also
 * excludes rate/registration changes, waiver, corrections, prepayment, offsets,
 * differential taxation, other sales and special incentives. It covers only the
 * service column, which uses a different category from processing and repairs.
 * Zero activity requires the caller to verify no sales or related VAT activity
 * for the entire filing period and pass an explicit empty array.
 */
export function prepareSmallScaleVatDraft(input = {}) {
  const { period, filingCycle, status, jurisdiction, cityTaxRatePercent, factsConfirmed, sales, official, zeroConfirmed } = input ?? {};
  const rules = SMALL_SCALE_VAT_RULES;
  const months = smallScaleVatPeriodMonths(period, filingCycle);
  const issues = [];
  const zeroActivity = zeroConfirmed === true;

  if (months.length === 0) {
    addIssue(issues, 'invalid-period', '请核验主管税务机关确认的申报频次及对应所属期。');
  } else if (months[0] < rules.effectiveFrom.slice(0, 7) || months.at(-1) > rules.effectiveThrough.slice(0, 7)) {
    addIssue(issues, 'unsupported-period', '当前规则仅覆盖 2026 年至 2027 年的税款所属期。');
  }
  if (status !== 'small-scale') {
    addIssue(issues, 'unconfirmed-taxpayer', '请核验公司在整个所属期的增值税小规模纳税人资格。');
  }
  if (jurisdiction !== 'guangdong') {
    addIssue(issues, 'unsupported-jurisdiction', '当前底稿仅覆盖广东范围内已核验的公司纳税属地。');
  }
  if (!['7', '5', '1'].includes(cityTaxRatePercent)) {
    addIssue(issues, 'unconfirmed-city-rate', '请核验主管税务机关适用的城建税税率后选择 7%、5% 或 1%。');
  }
  if (factsConfirmed !== true) {
    addIssue(issues, 'unconfirmed-facts', '请确认所属期内销售、发票、属地及减免等申报事实完整，且符合试算范围。');
  }

  const normalizedSales = months.length === 0 ? [] : readSales(sales, months, issues, zeroActivity);
  const header = { period, filingCycle, jurisdiction, months, ruleVersion: rules.version, rules,
    ...(zeroActivity ? { zeroActivity: true, title: '无业务复核底稿' } : {}) };
  if (issues.length > 0) {
    return { ...header, state: 'blocked', issues, fields: [], comparison: [] };
  }

  const ordinarySales = normalizedSales.filter(({ invoice }) => invoice === 'ordinary');
  const unbilledSales = normalizedSales.filter(({ invoice }) => invoice === 'none');
  const sum = (rows) => rows.reduce((total, { netAmountMinor }) => total + BigInt(netAmountMinor), 0n);
  const invoiced = sum(ordinarySales);
  const uninvoiced = sum(unbilledSales);
  const netSales = invoiced + uninvoiced;
  const threshold = vatThresholdByCycle[filingCycle];
  const exempt = netSales < threshold;
  const taxableSales = exempt ? 0n : netSales;
  const exemptSales = exempt ? netSales : 0n;
  const vatBeforeRelief = percent(taxableSales, 3n);
  const vatRelief = percent(taxableSales, 2n);
  const vatExempt = percent(exemptSales, 3n);
  const vatDue = vatBeforeRelief - vatRelief;
  const cityRate = BigInt(cityTaxRatePercent);
  const city = surtax(vatDue, cityRate, false);
  const educationThreshold = educationThresholdByCycle[filingCycle];
  const educationExempt = netSales <= educationThreshold;
  const education = surtax(vatDue, 3n, educationExempt);
  const localEducation = surtax(vatDue, 2n, educationExempt);
  const totalDue = vatDue + city.due + education.due + localEducation.due;

  const allEvidence = evidenceFor(normalizedSales);
  const ordinaryEvidence = evidenceFor(ordinarySales);
  const unbilledEvidence = evidenceFor(unbilledSales);
  const vatSources = [...vatSalesSources, ...mainFormSources];
  const exemptSources = [...vatSources, policy.exemptExample];
  const citySources = [...surtaxSources, policy.cityTax];
  const field = (key, label, amount, policyUrls, formula, formLine, evidenceIds = allEvidence) => ({
    key, label, amountMinor: amount.toString(), evidenceIds: [...evidenceIds],
    policyUrls: [...(zeroActivity ? zeroActivitySources : policyUrls)],
    formula: zeroActivity ? '已确认整个所属期无销售及相关增值税业务。该项金额供零值复核。' : formula,
    ...(!zeroActivity && formLine ? { formLine } : {}),
  });

  const fields = [
    field('salesMinor', '合计不含税销售额', netSales, vatSalesSources, '已开普票与未开票的不含税销售额合计'),
    field('invoicedSalesMinor', '已开普票不含税销售额', invoiced, vatSalesSources, '已开普票的销售额合计', undefined, ordinaryEvidence),
    field('uninvoicedSalesMinor', '未开票不含税销售额', uninvoiced, vatSalesSources, '纳税义务已发生的未开票销售额合计', undefined, unbilledEvidence),
    field('taxableSalesMinor', '应征增值税不含税销售额（3% 征收率）', taxableSales, vatSources, '达到起征点时计入全部不含税销售额', 1),
    field('taxableInvoicedSalesMinor', '其他增值税发票不含税销售额', exempt ? 0n : invoiced, vatSources, '应征增值税销售额中已开普票的部分', 3),
    field('exemptTotalSalesMinor', '免税销售额', exemptSales, exemptSources, '本场景为第 10 栏小微企业免税销售额', 9),
    field('exemptSalesMinor', '小微企业免税销售额', exemptSales, exemptSources, '低于起征点时计入全部不含税销售额', 10),
    field('vatBeforeReliefMinor', '本期应纳税额', vatBeforeRelief, vatSources, '第 1 栏 × 3%', 15),
    field('vatReliefMinor', '本期应纳税额减征额', vatRelief, vatSources, '第 1 栏 × 2%', 16),
    field('exemptVatTotalMinor', '本期免税额', vatExempt, exemptSources, '第 9 栏 × 3%', 17),
    field('exemptVatMinor', '小微企业免税额', vatExempt, exemptSources, '第 10 栏 × 3%', 18),
    field('vatTotalMinor', '应纳税额合计', vatDue, vatSources, '第 15 栏 − 第 16 栏', 20),
    field('vatPrepaidMinor', '本期预缴税额', 0n, mainFormSources, '适用范围限于已核验无预缴的所属期', 21),
    field('vatMinor', '增值税本期应补税额', vatDue, vatSources, '第 20 栏 − 第 21 栏', 22),
    field('cityTaxMinor', '城建税本期应补税额', city.due, citySources, `按第 22 栏 × ${cityTaxRatePercent}% 计税，再按“六税两费”减半`, 23),
    field('educationMinor', '教育费附加本期应补费额', education.due, educationSources, '销售额未超过规定标准时免征，否则按第 22 栏 × 3% 计费后减半', 24),
    field('localEducationMinor', '地方教育附加本期应补费额', localEducation.due, educationSources, '销售额未超过规定标准时免征，否则按第 22 栏 × 2% 计费后减半', 25),
    field('totalDueMinor', '本期应补税费合计', totalDue, [...new Set([...vatSources, ...educationSources, policy.cityTax])], '第 22 至 25 栏合计'),
  ];

  const draft = {
    ...header,
    state: 'ready',
    issues,
    thresholdMinor: threshold.toString(),
    educationThresholdMinor: educationThreshold.toString(),
    thresholdTreatment: zeroActivity ? 'not-applicable' : exempt ? 'exempt' : 'taxable',
    sales: normalizedSales,
    fields,
    vatReductionDetail: exempt ? [] : [{
      code: '01011608',
      currentMinor: vatRelief.toString(),
      appliedMinor: vatRelief.toString(),
      evidenceIds: allEvidence,
      policyUrls: [policy.vatRelief, policy.formInstructions, policy.reducedExample],
    }],
    surtaxes: [
      surtaxDetail('cityTaxMinor', cityRate, city, allEvidence, citySources, zeroActivity),
      surtaxDetail('educationMinor', 3n, education, allEvidence, educationSources, zeroActivity),
      surtaxDetail('localEducationMinor', 2n, localEducation, allEvidence, educationSources, zeroActivity),
    ],
  };
  const comparison = compareSmallScaleVatDraft(draft, official);
  if (zeroActivity) {
    const conflicting = comparison.filter(({ officialMinor }) => officialMinor !== '0');
    if (conflicting.length > 0) {
      addIssue(issues, 'zero-activity-prefill-conflict', `录入的预填数值中，${conflicting.map(({ label }) => label).join('、')}有非零金额。请先核对本期业务与电子税务局数据。`);
      return { ...header, state: 'blocked', issues, fields: [], comparison: [] };
    }
  }
  return { ...draft, comparison };
}
