import { FALLBACK_CATEGORIES, isActiveCategory } from './core.mjs';

const key = (kind, merchant) => JSON.stringify([kind, merchant.normalize('NFKC').trim().toLowerCase()]);
const invalid = () => { throw new Error('商户偏好无效，请检查分类、重复商户和方向。'); };

export function normalizeMemory(snapshot, value = { history: true, pins: [] }) {
  if (typeof value?.history !== 'boolean' || !Array.isArray(value.pins) || value.pins.length > 500) invalid();
  const seen = new Set();
  const pins = value.pins.map(pin => {
    const { merchant, kind, categoryId } = pin ?? {};
    if (typeof merchant !== 'string' || !merchant.trim() || merchant.length > 200 || /[\p{Cc}]/u.test(merchant)
      || !Object.hasOwn(FALLBACK_CATEGORIES, kind) || categoryId === FALLBACK_CATEGORIES[kind]
      || !snapshot.categories.some(item => item.id === categoryId && item.direction === kind)) invalid();
    const id = key(kind, merchant);
    if (seen.has(id)) invalid();
    seen.add(id);
    return { kind, merchant: merchant.trim(), categoryId };
  });
  return { history: value.history, pins };
}

export function rememberMerchant(snapshot, value, pin) {
  const settings = normalizeMemory(snapshot, value);
  const [item] = normalizeMemory(snapshot, { history: true, pins: [pin] }).pins;
  if (!isActiveCategory(snapshot.categories, item.categoryId, item.kind)) throw new Error('请选择可用的分类。');
  const remaining = settings.pins.filter(old => key(old.kind, old.merchant) !== key(item.kind, item.merchant));
  return normalizeMemory(snapshot, { ...settings, pins: [item, ...remaining] });
}

// Derived, never persisted. Count only unambiguous, classified purchases or income.
// A linked correction can change the meaning of a sample, so skip it conservatively.
export function merchantHabits(snapshot, value, through) {
  const settings = normalizeMemory(snapshot, value);
  if (!settings.history) return [];
  const skipped = new Set(settings.pins.map(pin => key(pin.kind, pin.merchant)));
  const linked = new Set(snapshot.transactions.map(tx => tx.linkedTransactionId).filter(Boolean));
  const groups = new Map();
  for (const tx of snapshot.transactions) {
    if (!Object.hasOwn(FALLBACK_CATEGORIES, tx.kind) || tx.date > through || !tx.merchant
      || /[\p{Cc}]/u.test(tx.merchant) || linked.has(tx.id) || tx.splits.length !== 1) continue;
    const { categoryId } = tx.splits[0];
    const code = key(tx.kind, tx.merchant);
    if (categoryId === FALLBACK_CATEGORIES[tx.kind] || skipped.has(code)) continue;
    const group = groups.get(code) ?? { merchant: tx.merchant, kind: tx.kind, categoryId, entries: [], months: new Set() };
    if (group.categoryId !== categoryId || !isActiveCategory(snapshot.categories, categoryId, tx.kind)) {
      skipped.add(code);
      groups.delete(code);
      continue;
    }
    group.entries.push({ transactionId: tx.id, amountMinor: tx.amountMinor });
    group.months.add(tx.date.slice(0, 7));
    groups.set(code, group);
  }
  return [...groups.values()].filter(item => item.entries.length >= 2)
    .sort((a, b) => b.months.size - a.months.size || b.entries.length - a.entries.length)
    .map(item => ({ ...item, months: item.months.size }));
}
