import { companyCashMovement } from './company-cash-movement.mjs';
import { activeVatFacts, companyVatReviewUsable, vatEvidenceIssues } from './company-device.mjs';
import { companyBankGroupVoucherLines, companyPeriodChecks } from './company.mjs';
import { companyFinancialReports } from './company-reports.mjs';
import { smallScaleVatPeriodMonths } from './company-tax.mjs';

function filingPeriodFor(month, cycle) {
  if (cycle === 'monthly') return month;
  if (cycle === 'quarterly') return month.slice(0, 4) + '-Q' + Math.ceil(Number(month.slice(5)) / 3);
  return null;
}

function reviewActions({ period, closed, ready, nextPeriod, blockers, vouchers, bank }) {
  if (closed) return [{ code: 'reports', label: '复核已结账报表', route: 'company-reports', period }];
  if (ready) return [{ code: 'close', label: '查看月结检查', route: 'company-close', period }];
  const actions = [];
  const add = (code, label, route, month = period) => actions.push({ code, label, route, period: month });
  for (const { code, label } of blockers) {
    switch (code) {
      case 'company_close_order':
        add(code, `先核对 ${nextPeriod} 的月结`, 'company-close', nextPeriod);
        break;
      case 'company_opening':
        add(code, label, 'company-settings');
        break;
      case 'company_pending_voucher':
        add(code, [vouchers.draft && `${vouchers.draft} 张待审核`, vouchers.approved && `${vouchers.approved} 张待记账`]
          .filter(Boolean).join(' · '), 'company-vouchers');
        break;
      case 'company_statement_missing':
        add(code, `${bank.missingStatements} 个银行科目缺对账单`, 'company-bank');
        break;
      case 'company_bank_unmatched':
        add(code, [bank.unmatchedBankCount && `${bank.unmatchedBankCount} 笔流水`,
          bank.unmatchedVoucherCount && `${bank.unmatchedVoucherCount} 条分录`].filter(Boolean).join('、') + '待匹配', 'company-bank');
        break;
      case 'company_bank_discrepancy':
        // A missing statement also fails the balance check. Only report observed differences here.
        if (bank.discrepantAccounts) add(code, `${bank.discrepantAccounts} 个银行科目有差异`, 'company-bank');
        break;
      case 'company_carry_remaining':
        add(code, '核对年末损益结转余额', 'company-close');
        break;
      default:
        add(code, label, 'company-close');
    }
  }
  return actions;
}

// Shared with read-only clients. Keep identifiers, evidence and all user-written text in the local review.
export function companyPeriodBrief(book, period) {
  const { reconciliation, checklist } = companyPeriodChecks(book, period);
  const { closed, ready, nextPeriod, checks } = checklist;
  const { accounts, unmatchedBankCount, unmatchedVoucherCount } = reconciliation;
  const vouchers = { total: 0, draft: 0, approved: 0, posted: 0, void: 0 };
  for (const voucher of book.vouchers) {
    if (!voucher.date.startsWith(period)) continue;
    vouchers.total++;
    vouchers[voucher.status]++;
  }
  const bank = {
    accountCount: accounts.length, unmatchedBankCount, unmatchedVoucherCount,
    missingStatements: accounts.filter(row => !row.statement).length,
    discrepantAccounts: accounts.filter(row => row.statement && !row.balanced).length,
    bookClosingMinor: accounts.reduce((sum, row) => sum + BigInt(row.bookClosingMinor), 0n).toString(),
    ready: reconciliation.ready,
  };
  const { revenueMinor, expenseMinor, resultMinor } = companyFinancialReports(book, period).income.monthly;
  const brief = {
    period, currency: book.currency, demo: book.profile.demo, ledgerRevision: book.revision,
    closed, ready, nextPeriod, openingConfirmed: book.openingConfirmed,
    blockers: checks.filter(item => !item.passed).map(({ code, label, message }) => ({ code, label, message })),
    vouchers, bank, monthly: { revenueMinor, expenseMinor, resultMinor },
  };
  return { ...brief, actions: reviewActions(brief) };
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
  const { trial, reconciliation, checklist } = companyPeriodChecks(book, month);
  const period = trial.period;
  const vouchers = new Map(book.vouchers.map(voucher => [voucher.id, voucher]));
  const periodVouchers = book.vouchers.filter(voucher => voucher.date.slice(0, 7) === period);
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
