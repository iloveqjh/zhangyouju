import { applyOperations, availableRefundMinor, transactionSources } from './core.mjs';

const DAY = 86_400_000;
const MAX_CANDIDATES = 15;
const feeName = /^(?:余额|钱包|银行卡|转账|提现|充值|信用卡还款|付款|交易|平台|支付)?(?:手续费|服务费)$/u;
const at = (row, fallback) => Object.hasOwn(row, 'accountId') ? row.accountId : fallback;
const pending = (row, fallback) => ['ready', 'review'].includes(row.disposition) && Boolean(at(row, fallback));
const time = row => Date.parse(`${row.date}T${row.time ?? '00:00:00'}Z`);
const dayDistance = (left, right) => Math.abs(Date.parse(left.date) - Date.parse(right.date)) / DAY;
const merchantKey = value => (value ?? '').normalize('NFKC').trim().toLowerCase();
const meaningfulIds = values => values.filter(value => value && !/^[\s\-—/*]+$/u.test(value));
const rowIds = row => meaningfulIds([row.rawExternalId ?? row.externalId, row.orderId]);
const sourceIds = source => meaningfulIds([source.evidence?.statementId, source.externalId, source.orderId]);
const shares = (left, right) => left.some(value => right.includes(value));
const transferKey = (amount, side, date) => JSON.stringify([amount, side, date]);

function append(index, key, value) {
  if (key) {
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(value);
  }
}

function indexedPurchases(workspace, rows, provider, fallback, reversed) {
  const byId = new Map();
  const byMerchant = new Map();
  const byAccount = new Map();
  const existing = workspace.transactions.filter(tx => tx.kind === 'expense')
    .map(tx => ({ item: tx, transactionId: tx.id, line: null, refs: transactionSources(tx) }));
  const fresh = rows.filter(row => row.kind === 'expense' && pending(row, fallback))
    .map(row => ({ item: row, transactionId: null, line: row.line, refs: [{
      provider, externalId: row.rawExternalId ?? row.externalId, orderId: row.orderId,
    }] }));
  for (const entry of [...existing, ...fresh]) {
    const { item, refs } = entry;
    for (const id of new Set(refs.flatMap(sourceIds))) append(byId, id, entry);
    if (reversed.has(entry.transactionId)) continue;
    append(byMerchant, merchantKey(item.merchant), entry);
    append(byAccount, at(item, fallback), entry);
  }
  for (const entries of byAccount.values()) {
    entries.sort((left, right) => right.item.date.localeCompare(left.item.date));
  }
  return { byId, byMerchant, byAccount };
}

function matchesPlatformOriginal(id, refs, provider) {
  return id && refs.some(ref => ref.provider === provider
    && [ref.evidence?.statementId, ref.externalId].includes(id));
}

export function hasStatementReceipt(transaction, provider, direction) {
  return transactionSources(transaction).some(ref => {
    if (ref.provider !== provider) return false;
    if (direction) return ref.evidence?.direction === direction;
    const temporaryId = ref.batchId && ref.evidence?.line ? `row-${ref.batchId}-${ref.evidence.line}` : null;
    return ref.externalId !== temporaryId;
  });
}

function refundClue(row, entry, provider, accountId, fallback) {
  const { item, refs } = entry;
  if (item.date > row.date) return null;
  if (item.date === row.date && row.timeKnown !== false && row.time) {
    const originalTimes = entry.line !== null ? (item.timeKnown !== false && item.time ? [item.time] : [])
      : refs.filter(ref => ref.provider === provider && ref.evidence?.time && (ref.evidence.date ?? item.date) === item.date)
        .map(ref => ref.evidence.time);
    if (originalTimes.length && originalTimes.every(originalTime => originalTime > row.time)) return null;
  }
  const originalId = row.originalOrderId;
  const exact = matchesPlatformOriginal(originalId, refs, provider);
  if (at(item, fallback) !== accountId && (!exact || !at(item, fallback) || !accountId)) return null;
  if (exact) return { score: 4, reason: '平台原交易编号相同' };
  if (originalId && refs.some(ref => sourceIds(ref).includes(originalId))) {
    return { score: 3, reason: '原订单编号相同，请核对该笔消费' };
  }
  const ids = meaningfulIds([row.orderId, row.rawExternalId]);
  if (refs.some(ref => shares(ids, sourceIds(ref)))) {
    return { score: 2, reason: '订单编号有共同记录' };
  }
  if (merchantKey(row.merchant) && merchantKey(row.merchant) === merchantKey(item.merchant)
    && dayDistance(row, item) <= 120) return { score: 1, reason: '同账户、同商户，请核对原单' };
  return { score: 0, reason: '同账户的较早交易，请手动核对原单' };
}

function matchesRefundSearch(entry, terms) {
  if (!terms.length || entry.line !== null) return false;
  const { item, refs } = entry;
  const text = merchantKey([item.id, item.date, item.merchant, item.note, ...refs.flatMap(sourceIds)].join('\n'));
  return terms.every(term => text.includes(term));
}

function refundMatches(row, purchases, provider, fallback, capacity, query) {
  const accountId = at(row, fallback);
  if (!accountId) return [];
  const platformOriginals = (purchases.byId.get(row.originalOrderId) ?? [])
    .filter(entry => matchesPlatformOriginal(row.originalOrderId, entry.refs, provider));
  const terms = !platformOriginals.length && typeof query === 'string'
    ? merchantKey(query.slice(0, 160)).split(/\s+/u).filter(Boolean) : [];
  const candidates = new Set(platformOriginals.length ? platformOriginals : [
    ...meaningfulIds([row.originalOrderId, row.orderId, row.rawExternalId]).flatMap(id => purchases.byId.get(id) ?? []),
    ...(purchases.byMerchant.get(merchantKey(row.merchant)) ?? []),
  ]);
  const amount = BigInt(row.amountMinor);
  const matches = [];
  const searched = new Set();
  const examined = new Set();
  function examine(entry) {
    if (examined.has(entry)) return;
    examined.add(entry);
    const clue = refundClue(row, entry, provider, accountId, fallback);
    if (!clue) return;
    const queryMatch = matchesRefundSearch(entry, terms);
    if (terms.length && !queryMatch && clue.score < 2 && !(entry.line !== null && clue.score > 0)) return;
    if (BigInt(entry.item.amountMinor) < amount && clue.score === 0) return;
    const availableMinor = entry.line === null ? capacity(entry.transactionId, row.date) : entry.item.amountMinor;
    const eligible = BigInt(availableMinor) >= amount;
    if (eligible || clue.score > 0) {
      const candidate = { transactionId: entry.transactionId, line: entry.line,
        date: entry.item.date, accountId: at(entry.item, fallback), amountMinor: entry.item.amountMinor,
        merchant: entry.item.merchant, availableMinor, eligible, ...clue };
      if (queryMatch) searched.add(candidate);
      matches.push(candidate);
    }
  }
  for (const entry of candidates) examine(entry);
  if (terms.length) {
    for (const entry of purchases.byAccount.get(accountId) ?? []) examine(entry);
  } else if (!platformOriginals.length && matches.filter(match => match.eligible).length < MAX_CANDIDATES) {
    // Discover recent manual candidates for receipts with no matching order number or merchant.
    for (const entry of purchases.byAccount.get(accountId) ?? []) {
      if (matches.length >= MAX_CANDIDATES) break;
      examine(entry);
    }
  }
  const priority = candidate => candidate.score >= 2 ? 2 : searched.has(candidate) ? 1 : 0;
  return matches.sort((left, right) => Number(right.eligible) - Number(left.eligible)
    || priority(right) - priority(left) || right.score - left.score || right.date.localeCompare(left.date)).slice(0, MAX_CANDIDATES);
}

function refundReceiptMatches(row, accountId, existing, txById, provider, purchases) {
  const knownOriginal = (purchases.byId.get(row.originalOrderId) ?? [])
    .some(entry => matchesPlatformOriginal(row.originalOrderId, entry.refs, provider));
  return (existing.get(row.amountMinor) ?? []).filter(tx => {
    if (tx.accountId !== accountId || hasStatementReceipt(tx, provider)) return false;
    const original = txById.get(tx.linkedTransactionId);
    const explicitOriginal = original && row.originalOrderId
      && transactionSources(original).some(ref => sourceIds(ref).includes(row.originalOrderId));
    if (knownOriginal && !explicitOriginal) return false;
    return row.date === tx.date || (explicitOriginal && dayDistance(row, tx) <= 1);
  }).slice(0, MAX_CANDIDATES).map(tx => tx.id);
}

function transferMatches(row, provider, fallback, existingByAmount, pendingByAmount, pendingById, feeById) {
  const accountId = at(row, fallback);
  if (!accountId) return [];
  const existing = [];
  const anchorIds = rowIds(row);
  const byScore = (left, right) => right.score - left.score || right.date.localeCompare(left.date);
  for (const tx of existingByAmount.get(row.amountMinor) ?? []) {
    const side = tx.accountId === accountId ? 'outgoing' : tx.toAccountId === accountId ? 'incoming' : null;
    if (!side || row.transferDirection && row.transferDirection !== side || hasStatementReceipt(tx, provider, side)) continue;
    const otherId = side === 'outgoing' ? tx.toAccountId : tx.accountId;
    if (row.counterAccountId && row.counterAccountId !== otherId) continue;
    const gap = dayDistance(row, tx);
    if (gap > 1 || gap > 0 && !row.transferDirection) continue;
    const clue = transactionSources(tx).some(ref => shares(anchorIds, sourceIds(ref)));
    existing.push({
      transactionId: tx.id, line: null, date: tx.date, amountMinor: tx.amountMinor, accountId,
      toAccountId: otherId, direction: side, score: clue ? 4 : gap === 0 && row.transferDirection ? 3 : gap === 0 ? 2 : 1,
      reason: clue ? '已记转账的账户、金额和编号相符'
        : gap === 0 ? '已记转账的账户、金额和日期相符' : '已记转账相隔一天，请检查到账日期',
    });
  }
  const pendingMatches = [];
  function addPeer(peer, clue) {
    const otherId = at(peer, fallback);
    if (peer.line === row.line || !otherId || otherId === accountId || !peer.transferDirection
      || peer.transferDirection === row.transferDirection || !(dayDistance(row, peer) <= 1)
      || row.counterAccountId && row.counterAccountId !== otherId
      || peer.counterAccountId && peer.counterAccountId !== accountId) return;
    const sameDay = row.date === peer.date;
    let fee;
    if (row.amountMinor !== peer.amountMinor) {
      const outgoing = row.transferDirection === 'outgoing' ? row : peer;
      const incoming = outgoing === row ? peer : row;
      const difference = BigInt(outgoing.amountMinor) - BigInt(incoming.amountMinor);
      if (difference <= 0n) return;
      const feeMinor = difference.toString();
      const outgoingId = at(outgoing, fallback);
      const separate = [...rowIds(outgoing), ...rowIds(incoming)].flatMap(id => feeById.get(id) ?? [])
        .find(item => item.amountMinor === feeMinor
          && (item.line || item.accountId === outgoingId && dayDistance(outgoing, item) <= 1));
      const feeConflict = separate && (separate.line ? `第 ${separate.line} 行另有匹配的手续费凭证`
        : '账本已有同编号和金额的手续费');
      fee = { feeMinor, ...(feeConflict ? { feeConflict } : {}) };
    }
    pendingMatches.push({
      transactionId: null, line: peer.line, date: peer.date, amountMinor: peer.amountMinor, accountId,
      toAccountId: otherId, direction: row.transferDirection, score: fee ? 3 : clue ? 4 : sameDay ? 2 : 1,
      reason: fee ? fee.feeConflict || '转出与到账金额不同，请核对手续费'
        : clue ? '另一侧账户、方向、金额和编号相符'
        : sameDay ? '同日等额的反向流水，请核对是否同一笔' : '相隔一天的等额反向流水，请核对是否同一笔',
      ...fee,
    });
  }
  if (row.transferDirection) {
    // Evidence-backed matches rank above equally valued rows, including the fee cases.
    const referenced = new Set(anchorIds.flatMap(id => pendingById.get(id) ?? []));
    for (const peer of referenced) addPeer(peer, true);
    pendingMatches.sort((left, right) => byScore(left, right) || left.line - right.line);
    pendingMatches.splice(MAX_CANDIDATES);
    const day = Date.parse(row.date);
    if (Number.isFinite(day)) {
      const opposite = row.transferDirection === 'incoming' ? 'outgoing' : 'incoming';
      const dates = [row.date, ...[day + DAY, day - DAY].map(value => new Date(value).toISOString().slice(0, 10))];
      for (const date of dates) {
        for (const peer of pendingByAmount.get(transferKey(row.amountMinor, opposite, date)) ?? []) {
          if (pendingMatches.length >= MAX_CANDIDATES) break;
          if (!referenced.has(peer)) addPeer(peer, false);
        }
      }
    }
  }
  // Keep suggestions for both existing transfers and opposing rows when either list is long.
  return [...existing.sort(byScore).slice(0, MAX_CANDIDATES), ...pendingMatches];
}

export function addReconciliation(workspace, rows, { provider, accountId, refundQueries = {} } = {}) {
  if (!rows.some(row => pending(row, accountId) && ['refund', 'transfer'].includes(row.kind))) return rows;
  const txById = new Map(workspace.transactions.map(tx => [tx.id, tx]));
  const reversed = new Set(workspace.transactions.filter(tx => tx.kind === 'reversal').map(tx => tx.linkedTransactionId));
  const purchases = indexedPurchases(workspace, rows, provider, accountId, reversed);
  const existingTransfers = new Map();
  const existingRefunds = new Map();
  const pendingTransfers = new Map();
  const pendingTransferIds = new Map();
  const feeById = new Map();
  const capacityByDate = new Map();
  const capacity = (expenseId, date) => {
    const key = `${date}/${expenseId}`;
    if (!capacityByDate.has(key)) capacityByDate.set(key, availableRefundMinor(workspace, expenseId, date));
    return capacityByDate.get(key);
  };
  for (const tx of workspace.transactions) {
    if (reversed.has(tx.id)) continue;
    if (tx.kind === 'transfer') append(existingTransfers, tx.amountMinor, tx);
    if (tx.kind === 'refund') append(existingRefunds, tx.amountMinor, tx);
    if (tx.kind === 'expense' && (feeName.test(merchantKey(tx.merchant)) || tx.splits.some(item => item.categoryId === 'expense-fees'))) {
      for (const id of transactionSources(tx).filter(ref => ref.provider === provider || ref.provider === 'import-adjustment').flatMap(sourceIds)) {
        append(feeById, id, tx);
      }
    }
  }
  for (const row of rows) {
    if (row.kind === 'transfer' && pending(row, accountId)) {
      append(pendingTransfers, transferKey(row.amountMinor, row.transferDirection, row.date), row);
      for (const id of rowIds(row)) append(pendingTransferIds, id, row);
    }
    if (feeName.test(merchantKey(row.type)) && row.skipReason !== '平台交易未完成或已关闭') {
      for (const id of meaningfulIds([...rowIds(row), row.originalOrderId])) append(feeById, id, row);
    }
  }
  return rows.map(row => {
    if (!pending(row, accountId)) return row;
    if (row.kind === 'refund') {
      const refundCandidates = refundMatches(row, purchases, provider, accountId, capacity, refundQueries?.[row.line]);
      const evidenceCandidates = refundReceiptMatches(row, at(row, accountId), existingRefunds, txById, provider, purchases);
      const originalIds = refundCandidates.filter(match => match.transactionId && match.eligible).map(match => match.transactionId);
      return { ...row, refundCandidates, evidenceCandidates, candidates: [...originalIds, ...evidenceCandidates] };
    }
    if (row.kind === 'transfer') {
      const transferCandidates = transferMatches(row, provider, accountId, existingTransfers, pendingTransfers, pendingTransferIds, feeById);
      const evidenceCandidates = transferCandidates.flatMap(match => match.transactionId ?? []);
      return { ...row, transferCandidates, evidenceCandidates, candidates: evidenceCandidates };
    }
    return row;
  });
}

export function transferSides(row, selection, preview) {
  const account = at(row, preview.accountId);
  const other = selection.toAccountId || row.counterAccountId;
  const direction = typeof selection.incoming === 'boolean' ? selection.incoming ? 'incoming' : 'outgoing' : row.transferDirection;
  if (!account) throw new Error(`第 ${row.line} 行需要映射入账账户。`);
  if (!other || other === account) throw new Error(`第 ${row.line} 行需要选择不同的转账对方账户。`);
  if (!['incoming', 'outgoing'].includes(direction)) throw new Error(`第 ${row.line} 行需要确认资金方向。`);
  if (row.transferDirection && row.transferDirection !== direction) throw new Error(`第 ${row.line} 行资金方向与账单相反。`);
  if (row.counterAccountId && row.counterAccountId !== other) throw new Error(`第 ${row.line} 行转账对方账户与已确认映射不符。`);
  return direction === 'incoming' ? { accountId: other, toAccountId: account } : { accountId: account, toAccountId: other };
}

function selectedRefund(row, selection, chosen, rows) {
  const linkedLine = Number(selection.linkedLine || 0);
  const linkedId = selection.linkedTransactionId;
  if ((!linkedId && !linkedLine) || linkedId && linkedLine) throw new Error(`第 ${row.line} 行需要选择一笔原消费。`);
  const match = (row.refundCandidates ?? []).find(candidate =>
    linkedLine ? candidate.line === linkedLine : candidate.transactionId === linkedId);
  if (!match?.eligible) throw new Error(`第 ${row.line} 行的原消费不符合关联条件或可退款金额不足。`);
  if (linkedLine) {
    const original = rows.get(linkedLine);
    const originalSelection = chosen.get(linkedLine);
    if (original?.kind !== 'expense' || !originalSelection || originalSelection.attachTo) {
      throw new Error(`第 ${row.line} 行需要同时确认第 ${linkedLine} 行原消费新增入账。`);
    }
  }
  return match;
}

export function reconciliationOrder(preview, selections) {
  const rows = new Map(preview.rows.map(row => [row.line, row]));
  const chosen = new Map(preview.rows.filter(row => pending(row, preview.accountId) && selections[row.line]?.include)
    .map(row => [row.line, selections[row.line]]));
  const paired = new Set();
  const steps = [];
  for (const [line, selection] of chosen) {
    const peerLine = Number(selection.pairLine || 0);
    if (!peerLine || paired.has(line)) continue;
    const row = rows.get(line);
    const peer = rows.get(peerLine);
    const peerSelection = chosen.get(peerLine);
    const match = (row.transferCandidates ?? []).find(candidate => candidate.line === peerLine);
    if (row.kind !== 'transfer' || peer?.kind !== 'transfer' || !pending(peer, preview.accountId) || paired.has(peerLine)
      || !match
      || selection.attachTo || selection.asKind || (peerSelection && (Number(peerSelection.pairLine) !== line
        || peerSelection.attachTo || peerSelection.asKind))) {
      throw new Error(`第 ${line} 行配对无效，或另一侧流水已选择其他处理方式。`);
    }
    const outgoing = row.transferDirection === 'outgoing' ? row : peer;
    const incoming = outgoing === row ? peer : row;
    const direction = { incoming: false, toAccountId: at(incoming, preview.accountId) };
    const sides = transferSides(outgoing, direction, preview);
    transferSides(incoming, { incoming: true, toAccountId: sides.accountId }, preview);
    if (match.feeConflict) throw new Error(`第 ${line} 行无法生成差额手续费，${match.feeConflict}，请先核对。`);
    if (match.feeMinor) {
      const feeCategoryId = selection.feeCategoryId || peerSelection?.feeCategoryId;
      if (typeof feeCategoryId !== 'string' || !feeCategoryId.trim()) throw new Error(`第 ${line} 行需要确认手续费分类。`);
      if (selection.feeCategoryId && peerSelection?.feeCategoryId && selection.feeCategoryId !== peerSelection.feeCategoryId) {
        throw new Error(`第 ${line} 行与其配对流水的手续费分类不一致。`);
      }
      direction.feeCategoryId = feeCategoryId;
    }
    paired.add(line);
    paired.add(peerLine);
    steps.push({ row: outgoing, selection: direction, pair: incoming,
      ...(match.feeMinor ? { feeMinor: match.feeMinor } : {}) });
  }

  const refunds = [];
  const attachedSlots = new Set();
  for (const [line, selection] of chosen) {
    if (paired.has(line)) continue;
    const row = rows.get(line);
    if (selection.attachTo) {
      if (!(row.evidenceCandidates ?? []).includes(selection.attachTo) || selection.asKind) {
        throw new Error(`第 ${line} 行所选匹配流水无效。`);
      }
      const direction = row.transferCandidates?.find(candidate => candidate.transactionId === selection.attachTo)?.direction;
      const slot = JSON.stringify([selection.attachTo, direction ?? null]);
      if (attachedSlots.has(slot)) throw new Error(`第 ${line} 行与同批另一行选中了同一笔流水的同一侧，请分别核对。`);
      attachedSlots.add(slot);
    } else if (row.kind === 'refund') {
      const match = selectedRefund(row, selection, chosen, rows);
      refunds.push({ row, selection, match });
      continue;
    } else if (row.kind === 'transfer') {
      if (selection.asKind) {
        const expected = row.transferDirection === 'outgoing' ? 'expense' : row.transferDirection === 'incoming' ? 'income' : null;
        if (!row.allowExternal || !['income', 'expense'].includes(selection.asKind) || expected && selection.asKind !== expected) {
          throw new Error(`第 ${line} 行不能按所选收支类型入账。`);
        }
      } else transferSides(row, selection, preview);
    }
    steps.push({ row, selection });
  }
  const amounts = new Map();
  for (const { row, selection, match } of refunds.sort((left, right) => time(left.row) - time(right.row) || left.row.line - right.row.line)) {
    const key = match.transactionId ?? `line:${match.line}`;
    const total = (amounts.get(key) ?? 0n) + BigInt(row.amountMinor);
    if (total > BigInt(match.availableMinor)) throw new Error(`第 ${row.line} 行与同批其他退款合计超过原消费可退金额。`);
    amounts.set(key, total);
    steps.push({ row, selection: { ...selection, linkedLine: match.line } });
  }
  return steps;
}

export function planImportedBatchReversal(workspace, { batchId, date, operationPrefix }) {
  if (typeof batchId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u.test(batchId)) {
    throw new Error('请选择有效的导入批次。');
  }
  if (typeof operationPrefix !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,119}$/u.test(operationPrefix)) {
    throw new Error('批次冲正需要有效的操作编号。');
  }
  const reversed = new Set(workspace.transactions.filter(tx => tx.kind === 'reversal')
    .map(tx => tx.linkedTransactionId));
  const selected = workspace.transactions.filter(tx => tx.source?.batchId === batchId
    && tx.kind !== 'reversal' && !reversed.has(tx.id));
  const selectedIds = new Set(selected.map(tx => tx.id));
  const blocked = workspace.transactions.some(tx => tx.kind === 'refund' && !reversed.has(tx.id)
    && selectedIds.has(tx.linkedTransactionId) && !selectedIds.has(tx.id));
  if (blocked) throw new Error('批次中有原消费关联其他批次或手工登记的有效退款。请先处理这些退款，再冲正本批次。');
  const refundFirst = transaction => transaction.kind === 'refund' ? 0 : 1;
  selected.sort((left, right) => refundFirst(left) - refundFirst(right)
    || (left.date < right.date ? 1 : left.date > right.date ? -1 : 0)
    || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  const operations = selected.map((tx, index) => ({
    id: `${operationPrefix}-${index + 1}`,
    type: 'transaction.add',
    data: {
      kind: 'reversal', accountId: tx.accountId, linkedTransactionId: tx.id, amountMinor: tx.amountMinor,
      date, note: `冲正导入批次 ${batchId}`,
    },
  }));
  // Preflight the complete chain before returning work that may be persisted.
  applyOperations(workspace, operations);
  return operations;
}
