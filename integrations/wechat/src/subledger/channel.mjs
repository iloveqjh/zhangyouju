import { applyOperations, createWorkspace, formatMinor, parseMinor } from '../../../../src/core.mjs'
import { previousMonth } from '../../../../src/assistant.mjs'
import { parseAgentTurn, resolveAgentTask, runLedgerAgent } from '../../../../src/agent.mjs'

const merchantKey = text => text.normalize('NFKC').trim().toLowerCase()

function entry(id, kind, date, merchant, amountMinor, categoryId) {
  return { id, type: 'transaction.add', data: {
    kind, date, merchant, amountMinor, accountId: 'cash',
    splits: [{ categoryId, amountMinor }],
  } }
}

function fixtures(book, day) {
  if (book !== 'sample-a') return []
  return [
    entry('prior', 'expense', previousMonth(day.slice(0, 7)) + '-01', '教学区食堂', '1560', 'expense-campus-meals'),
    entry('scholarship', 'income', day, '合成助学金', '80000', 'income-grant'),
    entry('lunch', 'expense', day, '教学区食堂', '1830', 'expense-campus-meals'),
    entry('coffee', 'expense', day, '校内咖啡', '1150', 'expense-coffee'),
    entry('textbook', 'expense', day, '教材', '4650', 'expense-books'),
  ]
}

// The page never receives a credential or the raw ledger. Scope every action to a
// fresh identity and to the exact journal version used for its preview.
export function openChannel({ identity, storage, day }) {
  const owner = identity()
  if (!owner || !['sample-a', 'sample-b'].includes(owner.book)) throw new Error('请先选择演示账本。')
  const { book, generation } = owner
  const key = 'ledger-trial:v1:' + book
  let context, pending, closed = false
  const empty = createWorkspace({ id: book, name: '合成试用' })
  const check = () => {
    const current = identity()
    if (closed || current?.book !== book || current.generation !== generation) {
      close()
      throw new Error('本次会话已结束，请重新进入。')
    }
  }
  function read() {
    check()
    const value = storage.getStorageSync(key)
    if (value === '' || value === undefined) return { raw: '', snapshot: applyOperations(empty, fixtures(book, day())) }
    try {
      const decoded = JSON.parse(value)
      if (decoded?.book !== book || !Array.isArray(decoded.operations) || decoded.operations.length > 500) throw new Error()
      return { raw: value, snapshot: applyOperations(empty, decoded.operations) }
    } catch {
      throw new Error('本机账本无法校验，已停止写入。')
    }
  }

  function ask(text) {
    pending = undefined
    const { raw, snapshot } = read()
    const today = day()
    const selected = today.slice(0, 7)
    const last = context
    context = undefined
    const parsed = parseAgentTurn(text, { snapshot, context: last, selected, today })
    if (parsed?.booking) {
      const { kind, date, merchant, amount } = parsed.booking
      const options = snapshot.categories.filter(item => item.direction === kind)
      const probable = options.find(item => item.name === merchant)
      const suggested = probable?.id || (kind === 'expense' && /午餐|晚餐|早餐|食堂|午饭|晚饭/u.test(merchant)
        ? 'expense-campus-meals' : kind + '-uncategorized')
      const index = Math.max(0, options.findIndex(item => item.id === suggested))
      const amountMinor = parseMinor(amount)
      const duplicate = snapshot.transactions.some(tx => tx.date === date && tx.kind === kind
        && tx.amountMinor === amountMinor && merchantKey(tx.merchant) === merchantKey(merchant))
      pending = { raw, snapshot, kind, date, merchant, amountMinor, options, duplicate }
      return { draft: { kind: kind === 'expense' ? '支出' : '收入', date, merchant, amount, index, duplicate,
        categories: options.map(category => category.name) } }
    }
    if (!parsed || !['overview', 'income', 'spending', 'compare', 'focusCompare', 'focusPrevious', 'refunds'].includes(parsed.intent)) {
      throw new Error('试试「本月支出」「最近三个月餐饮支出」或「记一笔 午餐 18」。')
    }
    const route = resolveAgentTask(parsed, last, selected)
    const result = runLedgerAgent({ snapshot }, route, selected, today)
    const field = { overview: 'netMinor', spending: 'expenseMinor', income: 'incomeMinor', compare: 'expenseMinor', refunds: 'refundMinor' }[route.intent]
    const label = { overview: '净收支', spending: '净支出', income: '收入', compare: '净支出', refunds: '净退款' }[route.intent]
    const title = result.filterTitle || result.filtered?.title || (route.categoryId ? snapshot.categories.find(c => c.id === route.categoryId).name + ' · ' + label : label)
    const item = result.category || result.filtered
    const byId = new Map(snapshot.transactions.map(tx => [tx.id, tx]))
    const rows = (entries, prefix = '') => entries.filter(row => (row.amountMinor ?? row[field]) !== '0').map(row => {
      const tx = byId.get(row.transactionId)
      return { id: tx.id, name: tx.merchant || '流水', date: prefix + tx.date, amount: formatMinor(row.amountMinor ?? row[field]) }
    })
    const comparing = !!(route.compare || result.delta)
    const points = result.series
    const entries = points ? points.slice().reverse().flatMap((point, i) => rows(point.transactions, comparing ? (i ? '上期 ' : '本期 ') : ''))
      : result.delta ? [...rows(result.details, '本期 '), ...rows(result.previousDetails, '上期 ')]
        : rows(item?.transactions ?? result.details).reverse()
    const range = period => period.from + ' 至 ' + period.to
    const dates = comparing ? [range(points ? points[1].range : result.range), '对比 ' + range(points ? points[0].range : result.previousRange)]
      : [(points ? points[0].range.from : result.range.from) + ' 至 ' + result.range.to]
    context = result.context
    return { title: title + (comparing ? '变化' : ''), dates, entries, amount: formatMinor(
      result.amountMinor ?? result.delta?.expenseMinor ?? item?.amountMinor ?? result.current[field]) }
  }

  function confirm(index, allowDuplicate = false) {
    check()
    if (!pending || !Number.isInteger(index) || !pending.options[index]) throw new Error('请重新生成并核对草稿。')
    const { raw, snapshot, kind, date, merchant, amountMinor, options } = pending
    if (day() !== date || read().raw !== raw) {
      pending = undefined
      throw new Error('日期或账本已变化，请重新核对。')
    }
    if (pending.duplicate && allowDuplicate !== true) throw new Error('这笔可能重复，请核对后勾选确认。')
    if (snapshot.revision >= 500) throw new Error('演示账本已满，未写入。')
    const op = entry('local-' + snapshot.revision, kind, date, merchant, amountMinor, options[index].id)
    const next = applyOperations(snapshot, [op])
    check()
    try { storage.setStorageSync(key, JSON.stringify({ book, operations: next.operations })) }
    catch { throw new Error('本机保存失败，请检查存储空间。') }
    pending = undefined
    context = undefined
  }
  function close() { closed = true; context = pending = undefined }
  return { ask, confirm, cancel() { pending = undefined }, close }
}
