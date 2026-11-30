import { companyCashMovement } from './company-cash-movement.mjs';
import { activeVatFacts, companyVatReviewUsable, vatEvidenceIssues } from './company-device.mjs';
import { companyBankGroupVoucherLines, companyCloseChecklist, companyReconciliation, companyTrialBalance } from './company.mjs';
import { companyFinancialReports } from './company-reports.mjs';
import { smallScaleVatPeriodMonths } from './company-tax.mjs';

function filingPeriodFor(month, cycle) {
  if (cycle === 'monthly') return month;
  if (cycle === 'quarterly') return month.slice(0, 4) + '-Q' + Math.ceil(Number(month.slice(5)) / 3);
  return null;
}

function bankReview(book, period, reconciliation, vouchers) {
  const bankRows = new Map(book.bankRows.map(row => [row.id, row]));
  const rowIds = new Set(book.bankRows.filter(row => row.date.slice(0, 7) === period).map(row => row.id));
  const singles = book.matches.filter(match => rowIds.has(match.bankRowId));
  const groups = (book.bankMatchGroups ?? []).filter(group => group.bankRowIds.some(id => rowIds.has(id)) ||
    companyBankGroupVoucherLines(group).some(line => vouchers.get(line.voucherId).date.slice(0, 7) === period));
  const relatedVouchers = new Set();
  for (const group of groups) {
    for (const id of group.bankRowIds) rowIds.add(id);
    for (const line of companyBankGroupVoucherLines(group)) {
      if (vouchers.get(line.voucherId).date.slice(0, 7) !== period) relatedVouchers.add(line.voucherId);
    }
  }
  const rows = [...rowIds].map(id => structuredClone(bankRows.get(id)));
  return { reconciliation, rows, singles: structuredClone(singles), groups: structuredClone(groups),
    adjacentEvidenceVouchers: [...relatedVouchers].map(id => structuredClone(vouchers.get(id))) };
}

export function compileCompanyPeriodReview(record, month) {
  const book = record.snapshot;
  const trial = companyTrialBalance(book, month);
  const period = trial.period;
  const checklist = companyCloseChecklist(book, period);
  const vouchers = new Map(book.vouchers.map(voucher => [voucher.id, voucher]));
  const periodVouchers = book.vouchers.filter(voucher => voucher.date.slice(0, 7) === period);
  const reconciliation = companyReconciliation(book, period);
  const filingCycle = book.profile.vatPeriod;
  const filingPeriod = filingPeriodFor(period, filingCycle);
  const filingMonths = filingPeriod ? smallScaleVatPeriodMonths(filingPeriod, filingCycle) : [];
  const invalidTaxEvidence = vatEvidenceIssues(record, filingMonths);
  const taxReview = filingPeriod ? record.vatReviews?.[filingPeriod] : null;
  const taxReviewUsable = companyVatReviewUsable(record, taxReview);
  const taxReviewSaved = Boolean(taxReviewUsable && filingMonths.length &&
    filingMonths.every(month => book.closedPeriods.includes(month)) && invalidTaxEvidence.length === 0);
  const cash = companyCashMovement(book, period);
  const { entries: yearEntries, ...cashYearToDate } = cash.yearToDate;
  return {
    format: 'ledger-company-period-review', version: 1, period, currency: book.currency, demo: book.profile.demo,
    company: { id: book.id, name: book.name }, ledgerRevision: book.revision, deviceSequence: record.sequence ?? null,
    status: checklist.closed ? 'closed' : 'open',
    checks: checklist.checks,
    periodEvents: book.operations.filter(operation => ['period.close', 'period.reopen'].includes(operation.type)
      && operation.data.period === period).map(operation => structuredClone(operation)),
    trialBalance: trial,
    financialReports: companyFinancialReports(book, period),
    cashMovement: { ...cash, yearToDate: { ...cashYearToDate, voucherCount: yearEntries.length } },
    vouchers: structuredClone(periodVouchers),
    bank: bankReview(book, period, reconciliation, vouchers),
    vat: { filingPeriod, filingCycle, reviewSaved: taxReviewSaved,
      ...(taxReviewSaved && taxReview.vatForm ? { vatForm: taxReview.vatForm } : {}),
      ...(taxReview && !taxReviewUsable ? { formConfirmationNeeded: true } : {}),
      facts: activeVatFacts(record).filter(fact => fact.occurredOn.slice(0, 7) === period).map(fact => structuredClone(fact)),
      evidenceIssues: structuredClone(invalidTaxEvidence.filter(issue => issue.fact.occurredOn.slice(0, 7) === period)),
    },
  };
}
