import { analyzeLedger, ASSISTANT_INTENTS, comparisonRange, monthRange, parseQuestion, previousMonth, reviewQueue } from './assistant.mjs';
import { LedgerError, parseMinor, formatMinor } from './core.mjs';
import { buildWatch } from './watch.mjs';
import { merchantHabits, normalizeMemory } from './memory.mjs';

const todayRoute = intent => ({ intent, period: 'current' });
export const AGENT_TASKS = Object.freeze([...ASSISTANT_INTENTS, 'audit', 'watch', 'memory', 'trend', 'focusCompare', 'focusPrevious']);
const numeric = new Map(['一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二'].map((n, i) => [n, i + 1]));
const amountTasks = ['spending', 'income', 'refunds', 'overview'];
const normalize = text => text.normalize('NFKC').replace(/\s+/gu, '').toLowerCase();

function scope(context) {
  if (!context) throw new Error('请先查询一个月份或分类，再继续追问。');
  const { intent, categoryId, filter, alertKind, merchant } = context;
  return { intent, categoryId, filter, alertKind, merchant };
}

export function resolveAgentTask(task, context, selected) {
  if (!AGENT_TASKS.includes(task?.intent) || !['current', 'previous'].includes(task.period)) throw new Error('未找到匹配的查询，请选择快捷查询。');
  const month = task.month ?? (task.period === 'previous' ? previousMonth(selected) : selected);
  monthRange(month);
  if (task.intent === 'trend') return { ...todayRoute('spending'), span: 3 };
  if (task.intent === 'focusPrevious') return { ...todayRoute('overview'), ...scope(context), month: previousMonth(context.month) };
  if (task.intent === 'focusCompare') {
    const focus = scope(context);
    if (['audit', 'compare', 'overview', 'largest'].includes(focus.intent) || (focus.intent === 'spending' && !focus.categoryId && !focus.filter)) {
      return { ...todayRoute('compare'), month: context.month };
    }
    if (!amountTasks.includes(focus.intent)) throw new Error('请先查询支出、收入或退款，再做比较。');
    return { period: 'current', ...focus, month: context.month, compare: true };
  }
  return task;
}

export function parseAgentTurn(input, { snapshot, context, selected, today }) {
  if (typeof input !== 'string' || input.length > 200) return null;
  const text = input.normalize('NFKC').trim().replace(/[?。!]+$/u, '').replace(/^(?:请)?(?:帮我|给我)?(?:查一下|看看|看一下)?/u, '');
  if (!text) return null;
  const booking = /^(?:记一笔|记账)\s*(收入|支出)?\s*([^\d.,+\-¥]{1,60}?)\s*¥?(\d{1,36}(?:\.\d{1,2})?)元?$/u.exec(text);
  if (booking && booking[2].trim() && !/转|退|冲正|还款|借款|还钱|收款|欠款|昨天|明天|前天|[年月日周]|星期|收入|支出|[昨明前]午|昨晚|上次/u.test(booking[2])
    && (booking[1] || !/工资|奖金|补贴|奖学金|收[到取]/u.test(booking[2]))) {
    const amount = parseMinor(booking[3]);
    if (amount === '0') throw new Error('记账金额须大于零。');
    return { booking: { kind: booking[1] === '收入' ? 'income' : 'expense', merchant: booking[2].trim(), date: today, amount: formatMinor(amount) } };
  }
  const q = text.replace(/\s+/gu, '').replace(/[呢呀吧]$/u, '');
  if (/^(?:那|换成|再看)?(?:本月|这个月|当月|上个?月|前一个月|再往前一个月|再上个?月)$/u.test(q)) {
    if (/前一个月|再上|那上|再看上/u.test(q)) return resolveAgentTask(todayRoute('focusPrevious'), context, selected);
    return { ...scope(context), period: q.includes('上') ? 'previous' : 'current' };
  }
  if (/^(?:那|再)?(?:和上个?月比(?:较|一下)?|跟上个?月比|相比上月|为什么|差在哪|为什么多了|为什么少了|有什么变化)$/u.test(q)) {
    return resolveAgentTask(todayRoute('focusCompare'), context, selected);
  }
  if (/^(?:看|看看|查看|列出)?(?:明细|详情|对应流水|这几笔|具体明细)$/u.test(q)) return { details: true, ...scope(context), month: context.month, period: 'current', span: context.span, compare: context.compare };
  const change = /^(?:那|只看|换成|改成|再看)(.+)$/u.exec(q);
  if (change && context) {
    const next = parseQuestion(change[1], snapshot.categories) ?? parseQuestion(change[1] + (context.intent === 'income' ? '收入' : '支出'), snapshot.categories);
    if (next?.period === 'current' && amountTasks.includes(next.intent)) return { ...next, month: context.month, span: context.span };
    return null;
  }
  const windows = /^(?:最近|过去|近)(\d{1,2}|[一二三四五六七八九十]{1,2}|两)个?月(?:的)?(.*)$/u.exec(q);
  const absolute = /^(\d{4})[-年](\d{1,2})月?(?:的)?(.*)$/u.exec(q);
  let body = windows?.[2] ?? absolute?.[3] ?? q;
  const month = absolute ? absolute[1] + '-' + absolute[2].padStart(2, '0') : undefined;
  if (month) monthRange(month);
  const span = windows ? (numeric.get(windows[1]) ?? (windows[1] === '两' ? 2 : Number(windows[1]))) : undefined;
  if (windows && (!Number.isInteger(span) || span < 1 || span > 12)) throw new Error('一次可查最近 1 至 12 个月。');
  if (windows && (!body || body === '趋势')) {
    const focus = context ? scope(context) : todayRoute('spending');
    return { ...(amountTasks.includes(focus.intent) ? focus : todayRoute('spending')), month: context?.month, span, period: 'current' };
  }
  const period = /^上个?月/u.test(body) ? 'previous' : 'current';
  const clean = body.replace(/^(?:本月|当月|这个月|上个?月)(?:的)?/u, '');
  if ((absolute || windows) && clean !== body) return null;
  if (!windows) {
    const plan = { period, month };
    if (/^(?:复盘(?:一下)?(?:这个月|本月|账单|收支)?|月度复盘|全面分析|整理并核对账单|核对账单|财务体检)$/u.test(clean)) return { ...plan, intent: 'audit' };
    if (/^(?:消费习惯|常去商户|记忆|商户偏好|分类偏好|我的习惯)$/u.test(clean) && body === clean && !absolute) return todayRoute('memory');
    const watch = /^(?:查查|检查|有无|有没有|有哪些)?(异常(?:支出|扣款)?|提醒|重复(?:扣款|消费)|订阅(?:费用)?|自动续费|预算(?:还剩多少|情况|执行)?|预算与提醒)(?:吗)?$/u.exec(clean);
    if (watch) return { ...plan, intent: 'watch', alertKind: /重复/u.test(clean) ? 'duplicate' : /订阅|续费/u.test(clean) ? 'recurring' : undefined };
    const organize = /^整理(?:商户)?(.+?)的?未分类(?:流水|账单)?$/u.exec(clean);
    if (organize) return { ...plan, intent: 'review', merchant: organize[1] };
    const comp = /^(.+?)(?:和|跟|比)上个?月比(?:较|一下)?$/u.exec(clean);
    if (comp) {
      const parsed = parseQuestion(comp[1], snapshot.categories) ?? parseQuestion(comp[1] + '支出', snapshot.categories);
      if (parsed && amountTasks.includes(parsed.intent)) return { ...parsed, ...plan, compare: true };
      return null;
    }
  }
  body = body.replace(/趋势$/u, '');
  const parsed = parseQuestion(body, snapshot.categories) ?? (windows && snapshot.categories.some(item => normalize(item.name) === normalize(body))
    ? parseQuestion(body + '支出', snapshot.categories) : null);
  if (!parsed || ((month || span) && parsed.period !== 'current') || (span && !amountTasks.includes(parsed.intent))) return null;
  return { ...parsed, month, span };
}

function measure(result) {
  if (result.category || result.filtered) return result.category ?? result.filtered;
  const field = { income: 'incomeMinor', spending: 'expenseMinor', refunds: 'refundMinor', overview: 'netMinor' }[result.intent];
  return { amountMinor: result.current[field], transactions: result.details.filter(row => row[field] !== '0')
    .map(row => ({ transactionId: row.transactionId, amountMinor: row[field] })) };
}

export function runLedgerAgent(record, task, selected, today) {
  const { snapshot, preferences = {} } = record;
  if (snapshot.kind === 'company') throw new Error('请切换到个人账本。');
  if (![...ASSISTANT_INTENTS, 'watch', 'audit', 'memory'].includes(task?.intent)) throw new Error('无法执行这个任务。');
  const month = task.month ?? (task.period === 'previous' ? previousMonth(selected) : selected);
  const through = month === today.slice(0, 7) ? today : undefined;
  const range = monthRange(month, through);
  const context = { ...task, month };
  const base = { context, range, version: snapshot.revision };
  if (task.intent === 'memory') {
    return { ...base, settings: normalizeMemory(snapshot, preferences.memory), habits: merchantHabits(snapshot, preferences.memory, today) };
  }
  if (task.intent === 'audit' || task.intent === 'watch') {
    if (month > today.slice(0, 7)) throw new Error('复盘和提醒请选择本月或更早的月份。');
    const watch = buildWatch(snapshot, { period: month, through, preferences: preferences.watch });
    const alerts = watch.alerts.filter(item => !task.alertKind || item.kind === task.alertKind);
    if (task.intent === 'watch') return { ...base, watch, alerts };
    const summary = analyzeLedger(snapshot, { intent: 'compare', period: month, through });
    const queue = reviewQueue(snapshot, range);
    const largest = analyzeLedger(snapshot, { intent: 'largest', period: month, through }).purchases;
    return { ...base, summary, watch, alerts, queue, largest };
  }
  const read = (period, cutoff) => analyzeLedger(snapshot, { ...task, period, through: cutoff });
  const result = read(month, through);
  if (task.merchant) {
    const matches = [...new Set(snapshot.transactions.map(tx => tx.merchant).filter(name => name && normalize(name) === normalize(task.merchant)))];
    if (matches.length !== 1 || !result.queue) throw new LedgerError('unknown_reference', '没有找到唯一匹配的商户。');
    result.queue = result.queue.filter(item => item.tx.merchant === matches[0]);
  }
  if (!task.span && !task.compare) return { ...base, ...result };
  if (!amountTasks.includes(task.intent)) throw new Error('这个查询暂不支持跨月汇总。');
  const count = task.compare ? 2 : task.span;
  if (!Number.isInteger(count) || count < 1 || count > 12) throw new Error('一次可查最近 1 至 12 个月。');
  const series = [{ period: month, range, ...measure(result) }];
  while (series.length < count) {
    const earlier = previousMonth(series[0].period);
    const cutoff = task.compare ? comparisonRange(month, range).to : undefined;
    const prior = read(earlier, cutoff);
    series.unshift({ period: earlier, range: prior.range, ...measure(prior) });
  }
  const total = task.compare ? BigInt(series[1].amountMinor) - BigInt(series[0].amountMinor)
    : series.reduce((sum, point) => sum + BigInt(point.amountMinor), 0n);
  return { ...base, series, amountMinor: total.toString(), filterTitle: result.filtered?.title };
}
