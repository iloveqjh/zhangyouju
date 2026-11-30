import { LedgerError } from './core.mjs';
import { COMPANY_BANK_MATCH_MAX_DAYS, COMPANY_BANK_MATCH_MAX_LEGS, companyBankGroupVoucherLines,
  companyBankMatchDayDistance } from './company.mjs';

const maximumCandidates = 12;
const maximumCombinationInputs = 22;
const maximumSplitTargets = 32;
const maximumSearchSteps = 12_000;

const lineKey = ({ voucherId, lineIndex }) => JSON.stringify([voucherId, lineIndex]);
const compareText = (left, right) => left < right ? -1 : left > right ? 1 : 0;
const sameDirection = (left, right) => left.startsWith('-') === right.startsWith('-');
const magnitude = value => BigInt(value.startsWith('-') ? value.slice(1) : value);
const nearby = (left, right) => companyBankMatchDayDistance(left, right) <= COMPANY_BANK_MATCH_MAX_DAYS;

export function companyBankGroupPool(state, bankRowId) {
  const row = state?.kind === 'company' && state.bankRows.find(item => item.id === bankRowId);
  if (!row) throw new LedgerError('company_bank_suggestions_input', '未找到该公司的银行流水');

  const usedRows = new Set(state.matches.map(match => match.bankRowId));
  const usedLines = new Set(state.matches.map(lineKey));
  for (const group of state.bankMatchGroups ?? []) {
    for (const id of group.bankRowIds) usedRows.add(id);
    for (const line of companyBankGroupVoucherLines(group)) usedLines.add(lineKey(line));
  }
  const closedPeriods = new Set(state.closedPeriods);
  const closed = closedPeriods.has(row.date.slice(0, 7));
  const matched = usedRows.has(row.id);
  if (closed || matched) return { row, closed, matched, bankRows: [], voucherEntries: [] };

  const openAndNearby = date => !closedPeriods.has(date.slice(0, 7)) && nearby(row.date, date);
  const bankRows = state.bankRows.filter(item => item.id !== row.id && item.accountId === row.accountId
    && sameDirection(item.amountMinor, row.amountMinor) && !usedRows.has(item.id) && openAndNearby(item.date));
  const voucherEntries = [];
  for (const voucher of state.vouchers) {
    if (voucher.status !== 'posted' || !openAndNearby(voucher.date)) continue;
    for (const [lineIndex, line] of voucher.lines.entries()) {
      if (line.accountId !== row.accountId || (line.side === 'credit') !== row.amountMinor.startsWith('-')) continue;
      const entry = { voucherId: voucher.id, lineIndex, date: voucher.date, number: voucher.number,
        summary: voucher.summary, sourceRefs: voucher.sourceRefs, amountMinor: line.side === 'credit' ? `-${line.amountMinor}` : line.amountMinor };
      if (!usedLines.has(lineKey(entry))) voucherEntries.push(entry);
    }
  }
  return { row, closed, matched, bankRows, voucherEntries };
}

function references(row, entry) {
  return entry.sourceRefs.includes(row.externalId) || entry.sourceRefs.includes(row.id);
}

function rankInputs(items, focus, evidence, key) {
  return items.map(item => ({ item, amount: magnitude(item.amountMinor), evidence: evidence(item),
    dateDistance: companyBankMatchDayDistance(item.date, focus), id: key(item) }))
    .sort((left, right) => Number(right.evidence) - Number(left.evidence) || left.dateDistance - right.dateDistance
      || (left.amount === right.amount ? 0 : left.amount > right.amount ? -1 : 1) || compareText(left.id, right.id));
}

function capInputs(items, count, search) {
  if (items.length > count) search.limited = true;
  return items.slice(0, count);
}

function findSubsets(items, target, { min, max, firstDate, lastDate, search }, display) {
  const chosen = [];
  function explore(from, remaining, first, last) {
    for (let index = from; index < items.length; index += 1) {
      if (search.steps >= maximumSearchSteps) {
        search.limited = true;
        return;
      }
      search.steps += 1;
      const { item, amount } = items[index];
      if (amount > remaining) continue;
      const nextFirst = item.date < first ? item.date : first;
      const nextLast = item.date > last ? item.date : last;
      if (!nearby(nextFirst, nextLast)) continue;
      chosen.push(item);
      if (amount === remaining && chosen.length >= min) display(chosen);
      if (amount < remaining && chosen.length < max) explore(index + 1, remaining - amount, nextFirst, nextLast);
      chosen.pop();
    }
  }
  explore(0, target, firstDate, lastDate);
}

function buildCandidate(rows, entries) {
  const bankRows = [...rows].sort((left, right) => compareText(left.date, right.date) || compareText(left.id, right.id));
  const voucherEntries = [...entries].sort((left, right) => compareText(left.date, right.date) || compareText(lineKey(left), lineKey(right)));
  const bankRowIds = bankRows.map(row => row.id);
  const voucherLines = voucherEntries.map(({ voucherId, lineIndex }) => ({ voucherId, lineIndex }));
  const dates = [...bankRows, ...voucherEntries].map(item => item.date).sort();
  const referenceHits = bankRows.reduce((count, row) => count + voucherEntries.filter(entry => references(row, entry)).length, 0);
  return {
    id: JSON.stringify([[...bankRowIds].sort(), voucherLines.map(lineKey).sort()]),
    type: bankRows.length > 1 ? 'many-to-one' : voucherEntries.length > 1 ? 'one-to-many' : 'one-to-one',
    bankRowIds, voucherLines, bankRows, voucherEntries, referenceHits,
    totalMinor: bankRows.reduce((sum, row) => sum + BigInt(row.amountMinor), 0n).toString(),
    daySpan: companyBankMatchDayDistance(dates[0], dates.at(-1)),
  };
}

function compareCandidates(left, right) {
  return right.referenceHits - left.referenceHits || left.daySpan - right.daySpan
    || (left.bankRowIds.length + left.voucherLines.length) - (right.bankRowIds.length + right.voucherLines.length)
    || compareText(left.id, right.id);
}

export function suggestCompanyBankGroups(state, bankRowId) {
  const { row, closed, matched, bankRows, voucherEntries } = companyBankGroupPool(state, bankRowId);
  const candidates = [];
  let found = 0;
  function offer(rows, entries) {
    found += 1;
    candidates.push(buildCandidate(rows, entries));
    candidates.sort(compareCandidates);
    if (candidates.length > maximumCandidates) candidates.pop();
  }

  const target = magnitude(row.amountMinor);
  const orderedEntries = rankInputs(voucherEntries, row.date, entry => references(row, entry), lineKey);
  for (const { item, amount } of orderedEntries) {
    if (amount === target) offer([row], [item]);
  }

  const mergeSearch = { steps: 0, limited: false };
  const parts = capInputs(orderedEntries.filter(entry => entry.amount < target), maximumCombinationInputs, mergeSearch);
  findSubsets(parts, target, { min: 2, max: COMPANY_BANK_MATCH_MAX_LEGS,
    firstDate: row.date, lastDate: row.date, search: mergeSearch }, matchedEntries => offer([row], matchedEntries));

  const splitSearch = { steps: 0, limited: false };
  const splitTargets = bankRows.length ? capInputs(orderedEntries.filter(entry => entry.amount > target), maximumSplitTargets, splitSearch) : [];
  for (const { item: voucher, amount } of splitTargets) {
    const openAmount = amount - target;
    const nearbyRows = bankRows.filter(item => nearby(voucher.date, item.date) && magnitude(item.amountMinor) <= openAmount);
    const orderedRows = rankInputs(nearbyRows, voucher.date, item => references(item, voucher), item => item.id);
    const splitRows = capInputs(orderedRows, maximumCombinationInputs, splitSearch);
    const firstDate = row.date < voucher.date ? row.date : voucher.date;
    const lastDate = row.date > voucher.date ? row.date : voucher.date;
    findSubsets(splitRows, openAmount, { min: 1, max: COMPANY_BANK_MATCH_MAX_LEGS - 1,
      firstDate, lastDate, search: splitSearch }, matchedRows => offer([row, ...matchedRows], [voucher]));
  }

  return { bankRowId, matched, closed, candidates, ambiguous: found > 1,
    searchLimited: found > maximumCandidates || mergeSearch.limited || splitSearch.limited };
}
