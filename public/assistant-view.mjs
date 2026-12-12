import { reviewQueue } from '/src/assistant.mjs';
import { parseAgentTurn, resolveAgentTask, runLedgerAgent } from '/src/agent.mjs';
import { rememberMerchant } from '/src/memory.mjs';
import { createClassificationAdvisor } from '/src/imports.mjs';
import { applyOperations, createOperation, FALLBACK_CATEGORIES, isActiveCategory } from '/src/core.mjs';

const topics = {
  overview: '收支概览', compare: '月度对比', largest: '大额支出', review: '整理分类',
  spending: '支出去向', income: '收入来源', refunds: '退款明细', accounts: '账户余额',
  audit: '月度复盘', trend: '近三个月', watch: '预算提醒', memory: '商户偏好',
};
const mark = `<span class="assistant-symbol" aria-hidden="true"><svg viewBox="0 0 32 32" fill="none" stroke="currentColor"
  stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">
  <path d="M25 16v8a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4V10a4 4 0 0 1 4-4h7M10 22v-5m5 5V12m5 10v-3"/>
  <path fill="currentColor" stroke-width="1" d="m24 2 2 5 5 2-5 2-2 5-2-5-5-2 5-2z"/></svg></span>`;
const reviewSize = 12;
const detailSize = 40;
const difference = value => (BigInt(value) < 0n ? -BigInt(value) : BigInt(value)).toString();
const rangeLabel = range => range.from + ' 至 ' + range.to;
const total = entries => entries.reduce((sum, entry) => sum + BigInt(entry.amountMinor), 0n).toString();
const contribution = (details, key) => details.filter(row => row[key] !== '0')
  .map(row => ({ transactionId: row.transactionId, amountMinor: row[key] }));

export function createAssistantView({ root, getRecord, money, safe, localDay, categoryPath,
  categoryOptions, accountName, labels, dialog, openDialog, saveOps, nativeApp, isBusy, status,
  updatePreferences, bookingDialog, openWatch, startBatch }) {
  let period, route, draft, remote, evidence, changes, question, provider, reviewPage;
  let answer, turns;
  const book = () => getRecord().snapshot;
  const todayMonth = () => localDay().slice(0, 7);
  const allowCloud = !nativeApp && location.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);

  function reset() {
    remote?.abort();
    remote = null;
    draft = null;
    period = null;
    provider = null;
    route = { intent: 'overview', period: 'current' };
    question = '';
    turns = [];
    answer = null;
    reviewPage = 0;
    evidence = [];
    changes = new Map();
  }
  reset();

  function home(today) {
    const queue = reviewQueue(book(), { from: today.slice(0, 7) + '-01', to: today });
    const action = queue.length ? `${queue.length} 笔未分类，去核对` : '查看支出去向，和上月对比';
    return `<a href="#assistant" class="assistant-entry" data-home-intent="${queue.length ? 'review' : 'overview'}">
      ${mark}<span class="row-main"><strong>账本助手</strong><small>${action}</small></span><span class="chevron">›</span></a>`;
  }

  function highlight(title, value, explanation) {
    const info = Array.isArray(explanation)
      ? `<p class="comparison-dates">${explanation.map(text => `<span>${safe(text)}</span>`).join('')}</p>`
      : `<p>${safe(explanation)}</p>`;
    return `<div class="assistant-highlight"><h2>${safe(title)}</h2><strong>${safe(value)}</strong>${info}</div>`;
  }

  function row(title, amount, entries, hint = '', earlier, bar) {
    const index = evidence.push({ title, entries, earlier }) - 1;
    const figure = (earlier && BigInt(amount) > 0n ? '+' : '') + money(amount);
    return `<li><button type="button" class="list-row assistant-row" data-evidence="${index}">
        <span class="row-main">${safe(title)}${hint ? `<small>${safe(hint)}</small>` : ''}</span>
        <strong class="amount">${figure}</strong><span class="chevron" aria-hidden="true">›</span>
        ${bar ? `<progress max="1000" value="${BigInt(difference(amount)) * 1000n / bar}" aria-label="金额幅度"></progress>` : ''}
      </button></li>`;
  }

  function figures(a) {
    const { current, range, intent, delta } = a;
    const dates = rangeLabel(range);
    const metric = (key, name) => row(name, delta?.[key] ?? current[key], contribution(a.details, key),
      delta ? `${money(a.previous[key])} → ${money(current[key])}` : '', delta && contribution(a.previousDetails, key));
    let top, rows = '', more = '';
    if (a.filtered) {
      top = highlight(a.filtered.title, money(a.filtered.amountMinor), dates);
      rows = row('查看贡献明细', a.filtered.amountMinor, a.filtered.transactions, '退款与冲正按原交易归属');
    } else if (a.category) {
      const name = categoryPath(a.category.categoryId);
      top = highlight(name, money(a.category.amountMinor), dates);
      rows = row('分类分摊明细', a.category.amountMinor, a.category.transactions, '包含下级分类');
    } else if (intent === 'accounts') {
      top = highlight('账户净余额', money(total(a.balances)), '截至 ' + range.to + '，含期初余额和负债');
      rows = a.balances.map(item => row(accountName(item.accountId), item.amountMinor, item.transactions)).join('');
    } else if (intent === 'largest') {
      const byId = new Map(book().transactions.map(tx => [tx.id, tx]));
      top = highlight('当月最大单笔净支出', a.purchases.length ? money(a.purchases[0].amountMinor) : '暂无净支出', dates);
      rows = a.purchases.map(item => {
        const tx = byId.get(item.transactionId);
        return row(tx.merchant || tx.note || labels[tx.kind], item.amountMinor, item.transactions, tx.date);
      }).join('');
      more = '<p class="muted">按本月原消费扣除截至当日的退款和冲正，列出前五笔。</p>';
    } else if (intent === 'refunds') {
      top = highlight('净退款', money(current.refundMinor), dates);
      rows = metric('refundMinor', '退款及其冲正') + metric('grossExpenseMinor', '退款前支出') + metric('expenseMinor', '净支出');
    } else {
      if (intent === 'compare') {
        const change = BigInt(delta.expenseMinor);
        const summary = change === 0n ? '净支出持平' : (change > 0n ? '多花 ' : '少花 ') + money(difference(change));
        const compact = item => item.from + ' 至 ' + item.to.slice(-2) + ' 日';
        top = highlight('与上月对比', summary, [compact(range), '对比 ' + compact(a.previousRange)]);
        rows = metric('expenseMinor', '净支出变化') + metric('incomeMinor', '收入变化') + metric('netMinor', '净收支变化');
      } else if (intent === 'income') {
        top = highlight('收入合计', money(current.incomeMinor), dates);
        rows = metric('incomeMinor', '收入及其冲正');
      } else if (intent === 'spending') {
        top = highlight('净支出', money(current.expenseMinor), dates);
        rows = metric('grossExpenseMinor', '退款前支出') + metric('refundMinor', '净退款') + metric('expenseMinor', '净支出明细');
      } else {
        top = highlight('净收支', money(current.netMinor), dates);
        rows = metric('incomeMinor', '收入') + metric('expenseMinor', '净支出') + metric('netMinor', '净收支明细');
      }
      const amount = item => delta ? item.deltaMinor : item.amountMinor;
      const drivers = a.categories.filter(item => amount(item) !== '0');
      const peak = drivers.reduce((max, item) => {
        const abs = BigInt(difference(amount(item)));
        return abs > max ? abs : max;
      }, 0n);
      const heading = delta ? '净支出变化最大的分类' : intent === 'income' ? '收入来源' : '支出去向';
      if (drivers.length) {
        more = `<h3>${heading}${drivers.length > 5 ? ' · 前五项' : ''}</h3><ul class="list">${drivers.slice(0, 5).map(item =>
          row(categoryPath(item.categoryId), amount(item), item.transactions,
            delta ? `${money(item.previousMinor)} → ${money(item.amountMinor)}` : '', item.previousTransactions, peak)
        ).join('')}</ul>`;
      } else if (!a.details.length && !a.previousDetails?.length) {
        more = '<p class="muted">这段时间还没有收支记录。可以切换月份，或先记一笔。</p>';
      }
    }
    return top + `<div class="assistant-body"><ul class="list">${rows}</ul>${more}
      <div class="assistant-more"><small>点金额核对流水</small><a href="#transactions">全部流水 →</a></div></div>`;
  }

  function review(a) {
    const queue = a.queue;
    const eligible = new Set(queue.filter(item => !item.locked).map(item => item.tx.id));
    const available = eligible.size;
    for (const id of changes.keys()) {
      if (!eligible.has(id)) changes.delete(id);
    }
    const top = highlight(route.merchant ? route.merchant + ' · 未分类' : '未分类收支', queue.length ? `${queue.length} 笔 · ${available} 笔可调整` : '没有待分类流水', rangeLabel(a.range));
    if (!queue.length) return top + '<div class="assistant-body"><div class="assistant-more"><a href="#import">导入账单</a><a href="#transactions">查看流水 →</a></div></div>';
    const advisor = createClassificationAdvisor(book(), undefined, getRecord().preferences?.memory);
    const pages = Math.ceil(queue.length / reviewSize);
    reviewPage = Math.min(reviewPage, pages - 1);
    const visible = queue.slice(reviewPage * reviewSize, (reviewPage + 1) * reviewSize);
    const categoryLists = new Map();
    let suggested = 0;
    const rows = visible.map(({ tx, locked }) => {
      const name = tx.merchant || tx.note || labels[tx.kind];
      const recommendation = locked ? null : advisor({ kind: tx.kind, merchant: tx.merchant, description: tx.note });
      const candidate = recommendation && recommendation.categoryId !== FALLBACK_CATEGORIES[tx.kind] ? recommendation.categoryId : '';
      if (!locked && !categoryLists.has(tx.kind)) categoryLists.set(tx.kind, categoryOptions(tx.kind, '', FALLBACK_CATEGORIES[tx.kind]));
      if (candidate) suggested++;
      return `<li class="review-item">
        <button type="button" class="list-row" data-action="detail" data-id="${safe(tx.id)}">
          <span class="row-main"><strong>${safe(name)}</strong><small>${tx.date} · ${safe(accountName(tx.accountId))} · ${labels[tx.kind]}</small></span>
          <strong class="amount">${money(tx.amountMinor)}</strong><span class="chevron">›</span>
        </button>
        ${locked ? '<small>已拆分或关联退款、冲正，仅供核对。</small>' : `<label>
          <span class="visually-hidden">${safe(name)} 的新分类</span>
          <select data-classify="${safe(tx.id)}" data-candidate="${safe(candidate)}"><option value="">保持原分类</option>${categoryLists.get(tx.kind)}</select></label>
          <div class="review-hint"><small>${safe(recommendation.reason)}${candidate ? ' · ' + safe(categoryPath(candidate)) : ''}</small>
          ${candidate ? '<button class="text-button" type="button" data-assist="accept">用此建议</button>' : ''}</div>
          ${recommendation.transactionId ? `<button class="text-button" type="button" data-action="detail" data-id="${safe(recommendation.transactionId)}">核对历史流水</button>` : ''}`}
        </li>`;
    }).join('');
    return `${top}<div class="assistant-body">
      ${suggested ? `<div class="assistant-more"><small>本页有 ${suggested} 条本地建议</small>
        <button class="text-button" type="button" data-assist="accept-page">填入本页建议</button></div>` : ''}
      <ul class="list">${rows}</ul>
      ${pages > 1 ? `<div class="actions"><button class="button" type="button" data-assist="back"${reviewPage ? '' : ' disabled'}>上一页</button>
        ${reviewPage + 1} / ${pages}<button class="button" type="button" data-assist="next"${reviewPage + 1 < pages ? '' : ' disabled'}>下一页</button></div>` : ''}
      ${available ? `<div class="assistant-sticky"><button type="button" class="primary" data-assist="preview" disabled>预览调整</button></div>` : ''}
    </div>`;
  }

  function updateChoices() {
    for (const select of root.querySelectorAll('[data-classify]')) select.value = changes.get(select.dataset.classify) ?? '';
    const button = root.querySelector('[data-assist="preview"]');
    if (!button) return;
    button.disabled = !changes.size;
    button.textContent = changes.size ? `预览 ${changes.size} 笔调整` : '预览调整';
  }

  function conversation() {
    if (!turns.length) return '';
    return `<div class="agent-thread">
      <details><summary><span>${safe(question)}</span> · ${turns.length} 轮</summary>
        <ol>${turns.map((turn, index) => `<li><button type="button" data-turn="${index}" class="text-button">
          ${safe(turn.question)} <small>${safe(turn.month)} · 重查</small></button></li>`).join('')}</ol>
        <small>本页保留最近 12 轮。重查使用当前流水。</small></details>
      <button type="button" class="text-button" data-assist="clear">新对话</button></div>`;
  }

  function series(a) {
    const { series: points, context, amountMinor } = a;
    const title = a.filterTitle || (context.categoryId && categoryPath(context.categoryId))
      || { income: '收入', spending: '净支出', overview: '净收支', refunds: '净退款' }[context.intent];
    const peak = points.reduce((max, point) => BigInt(difference(point.amountMinor)) > max ? BigInt(difference(point.amountMinor)) : max, 0n);
    const info = context.compare ? '本期减上期' : '按日历月累计';
    const value = context.compare && BigInt(amountMinor) > 0n ? '+' + money(amountMinor) : money(amountMinor);
    const all = context.compare ? row('变化明细', amountMinor, points[1].transactions, info, points[0].transactions)
      : row('全部明细', amountMinor, points.flatMap(item => item.transactions), info);
    return highlight(title + (context.compare ? ' · 同期变化' : ' · 近 ' + points.length + ' 个月'), value,
      context.compare ? points.map(item => rangeLabel(item.range)) : points[0].range.from + ' 至 ' + points.at(-1).range.to)
      + `<div class="assistant-body"><ul class="list">${all}${points.map(item => row(item.period, item.amountMinor,
        item.transactions, item.transactions.length + ' 笔', undefined, peak)).join('')}</ul></div>`;
  }

  function audit(a) {
    const { summary, watch, queue, alerts, largest } = a;
    const byId = new Map(book().transactions.map(tx => [tx.id, tx]));
    const title = a.context.alertKind === 'duplicate' ? '疑似重复扣款' : a.context.alertKind === 'recurring' ? '可能的订阅' : '预算与提醒';
    const top = summary ? highlight('月度复盘 · 净收支', money(summary.current.netMinor), rangeLabel(a.range))
      : highlight(title, alerts.length ? alerts.length + ' 项待核对' : '暂无待核对提醒', rangeLabel(a.range));
    let content = '';
    if (summary) {
      const metric = (name, field) => row(name, summary.current[field], contribution(summary.details, field));
      const driver = summary.categories.find(item => item.deltaMinor !== '0');
      const purchase = largest[0];
      const change = BigInt(summary.delta.expenseMinor);
      const changeText = change === 0n ? '净支出持平' : (change > 0n ? '多花 ' : '少花 ') + money(difference(change));
      const driverText = driver ? '，' + safe(categoryPath(driver.categoryId)) + '变化最大' : '';
      content += `<p class="agent-finding">较上月同期${changeText}${driverText}。</p>
        <ul class="list">${metric('净收支明细', 'netMinor')}${metric('收入', 'incomeMinor')}${metric('净支出', 'expenseMinor')}
        ${row('净支出变化', summary.delta.expenseMinor, contribution(summary.details, 'expenseMinor'), '对比 ' + rangeLabel(summary.previousRange), contribution(summary.previousDetails, 'expenseMinor'))}
        ${driver ? row('变化最大 · ' + categoryPath(driver.categoryId), driver.deltaMinor, driver.transactions, '', driver.previousTransactions) : ''}
        ${purchase ? row('最大一笔 · ' + (byId.get(purchase.transactionId).merchant || '支出'), purchase.amountMinor, purchase.transactions) : ''}</ul>`;
    }
    if (!a.context.alertKind) {
      const budgets = (summary ? [watch.total].filter(Boolean) : watch.budgets);
      content += budgets.length ? `<h3>预算执行</h3><ul class="list">${budgets.map(item => row(
        item.categoryId ? categoryPath(item.categoryId) : '当月净支出', item.expenseMinor, item.entries,
        '预算 ' + money(item.limitMinor) + (BigInt(item.remainingMinor) < 0n ? ' · 超出 ' : ' · 剩余 ') + money(difference(item.remainingMinor)))).join('')}</ul>`
        : `<p class="muted">${summary ? '本月未设总预算' : '本月未设预算'}</p>`;
    }
    if (alerts.length) content += `<h3>待核对 · ${alerts.length} 项</h3><ul class="list">${alerts.slice(0, 6).map(item => {
      const entries = item.kind === 'budget' ? watch.budgets.find(b => b.categoryId === item.categoryId).entries
        : item.transactionIds.map(transactionId => ({ transactionId, amountMinor: byId.get(transactionId).amountMinor }));
      const index = evidence.push({ title: item.title, entries }) - 1;
      return `<li><button type="button" data-evidence="${index}" class="list-row"><span class="row-main">${safe(item.title)}
        <small>${safe(item.message)}</small></span><span class="chevron">›</span></button></li>`;
    }).join('')}</ul>`;
    return top + `<div class="assistant-body">${content}<div class="assistant-more">
      <button type="button" class="text-button" data-assist="open-watch">查看预算与全部提醒 →</button>
      ${queue?.length ? `<button class="button" type="button" data-assist="organize">整理 ${queue.length} 笔未分类</button>` : ''}
    </div></div>`;
  }

  function memory({ settings, habits }) {
    const pinned = settings.pins.map((item, index) => `<li class="agent-pin">
      <span class="row-main">${safe(item.merchant)}<small>${safe(categoryPath(item.categoryId))}
      ${isActiveCategory(book().categories, item.categoryId) ? '' : ' · 已停用'}</small></span>
      <button type="button" class="text-button" data-memory="edit" data-index="${index}">修改</button>
      <button type="button" class="text-button" data-memory="forget" data-index="${index}">忘记</button></li>`).join('');
    return highlight('商户偏好', '已记住 ' + settings.pins.length + ' 条', '适用此账本全部月份，手动规则优先')
      + `<div class="assistant-body"><div class="assistant-more"><button class="button" type="button" data-memory="add">添加偏好</button>
        <button class="text-button" type="button" data-memory="toggle">${settings.history ? '停用历史建议' : '启用历史建议'}</button></div>
        <ul class="list">${pinned}</ul>${pinned ? '<button type="button" class="text-button" data-memory="clear">清除全部偏好</button>' : ''}
        ${settings.history ? `<h3>分类一致的常用商户</h3>${habits.length ? `<ul class="list">${habits.slice(0, 20).map((item, index) => {
          const ref = evidence.push({ title: item.merchant, entries: item.entries }) - 1;
          return `<li class="agent-pin"><button type="button" data-evidence="${ref}" class="list-row">
            <span class="row-main">${safe(item.merchant)}<small>${safe(categoryPath(item.categoryId))} · ${item.months} 个月 · ${item.entries.length} 笔</small></span></button>
            <button class="text-button" type="button" data-memory="learn" data-index="${index}">记住</button></li>`;
        }).join('')}</ul>` : '<p class="muted">同一商户有两笔以上一致的分类后，可在这里核对并记住。</p>'}`
          : '<p class="muted">已停用历史建议。手动规则和已记住的商户仍会使用。</p>'}
        <small>偏好保存在本机，随 JSON 备份导出。忘记偏好会保留原始流水。</small></div>`;
  }

  function editMemory(button) {
    const { memory: action, index } = button.dataset;
    const { settings, habits } = answer;
    const item = action === 'learn' ? habits[index] : settings.pins[index];
    const kind = item?.kind || 'expense';
    const remove = ['clear', 'forget', 'toggle'].includes(action);
    const title = { add: '添加偏好', edit: '修改偏好', learn: '记住分类', forget: '忘记偏好', clear: '清除全部偏好',
      toggle: settings.history ? '停用历史建议' : '启用历史建议' }[action];
    const consequence = action === 'toggle' ? '只影响本账本的历史分类建议。已记住的商户偏好仍保留。'
      : '将移除' + (item ? '「' + safe(item.merchant) + '」的' : '此账本全部') + '偏好。已有流水不变。';
    openDialog(title, `<form id="agent-preference" class="form-grid">${remove ? `<p class="wide">${consequence}</p>` : `
      <label class="wide">商户<input required name="merchant" maxlength="200" value="${safe(item?.merchant)}"${item ? ' readonly' : ''}></label>
      <label>方向<select name="kind"${item ? ' disabled' : ''}>${['expense', 'income'].map(k =>
        `<option value="${k}"${k === kind ? ' selected' : ''}>${labels[k]}</option>`).join('')}</select></label>
      <label>偏好分类<select name="categoryId" required>${categoryOptions(kind, item?.categoryId, FALLBACK_CATEGORIES[kind])}</select></label>
      <p class="wide muted">替换同方向同名商户的偏好，仅影响以后给出的建议。</p>`}
      <button class="primary wide">确认${title}</button><p class="form-error wide" role="alert"></p></form>`);
    const form = dialog.querySelector('#agent-preference');
    const owner = getRecord();
    form.elements.kind?.addEventListener('change', () => {
      const next = form.elements.kind.value;
      form.elements.categoryId.innerHTML = categoryOptions(next, '', FALLBACK_CATEGORIES[next]);
    });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (isBusy() || owner !== getRecord() || !form.isConnected) return;
      try {
        const next = action === 'toggle' ? { ...settings, history: !settings.history } :
          remove ? { ...settings, pins: action === 'clear' ? [] : settings.pins.filter(pin => pin !== item) }
            : rememberMerchant(book(), settings, { merchant: form.elements.merchant.value,
              kind: form.elements.kind.value, categoryId: form.elements.categoryId.value });
        await updatePreferences('memory', next);
        if (form.isConnected) dialog.close();
        if (root.querySelector('#assistant-search')) render();
        status('商户偏好已更新。');
      } catch (error) { form.querySelector('[role="alert"]').textContent = error.message; }
    });
  }

  // A successful save must stay successful even if it invalidates the preceding filter.
  function refresh() {
    try { render(); }
    catch (error) {
      if (!['unknown_reference', 'invalid_category'].includes(error.code)) throw error;
      reset();
      render();
      const alert = root.querySelector('#assistant-error');
      alert.textContent = error.message + ' 已返回收支概览。';
      alert.hidden = false;
    }
  }

  function render() {
    period ??= todayMonth();
    const result = runLedgerAgent(getRecord(), route, period, localDay());
    answer = result;
    if (turns.length) turns.at(-1).month = answer.context.month;
    evidence = [];
    const record = getRecord();
    const sync = record.demo ? ' · 合成演示' : record.connected && record.pending.length ? ` · ${record.pending.length} 条待同步` : '';
    root.innerHTML = `<div class="assistant-page">
      <div class="page-head"><h1>${mark}账本助手</h1>
        <label class="assistant-period"><span class="visually-hidden">查询月份</span>
        <input type="month" value="${period}" required id="assistant-period"></label></div>
      <div class="assistant-columns">
        <div class="assistant-controls">
          <section class="panel" aria-label="查询条件">
            <form id="assistant-search" autocomplete="off" class="assistant-search">
              <label><span class="visually-hidden">向账本提问</span><input type="search" name="question" maxlength="200" required
                placeholder="${turns.length ? '继续问，例如：那上个月呢？' : '问收支，或输入「记一笔 午餐 18」'}" enterkeyhint="search"></label>
              <button class="primary">查询</button>
            </form>
            <div class="assistant-choices" role="group" aria-label="快捷查询">${Object.entries(topics).map(([value, label]) =>
              `<button type="button" class="button" data-topic="${value}" aria-pressed="${value === (route.span === 3 ? 'trend' : route.intent)}">${label}</button>`).join('')}</div>
            <div class="assistant-tools"><small>${provider ? safe(provider) + ' 识别 · 本地计算' : '本地查询'}${sync}</small>
              <button class="text-button" type="button" data-assist="batch">连续记账</button>
              ${allowCloud ? '<button class="text-button" type="button" data-assist="cloud">用 AI 理解问题</button>' : ''}</div>
            <p role="alert" id="assistant-error" class="form-error" hidden></p>
            ${conversation()}
            ${!record.demo && !book().transactions.length ? '<button class="button assistant-demo" type="button" data-action="assistant-demo">试用个人合成账本</button>' : ''}
          </section>
        </div>
        <section class="panel assistant-result${route.intent === 'review' ? ' assistant-review' : ''}" aria-label="查询结果" aria-live="polite">
          ${result.series ? series(result) : route.intent === 'review' ? review(result) : route.intent === 'memory' ? memory(result) :
            result.watch ? audit(result) : figures(result)}
          ${turns.length && ['income', 'spending', 'refunds', 'overview'].includes(route.intent)
            ? `<div class="agent-follow" aria-label="继续追问">
              <button class="button" type="button" data-follow="那上个月呢">往前一个月</button>
              <button class="button" type="button" data-follow="和上月比呢">看同期变化</button>
              <button class="button" type="button" data-follow="最近三个月">看三个月</button></div>` : ''}
        </section>
      </div></div>`;
    root.querySelector('#assistant-search').addEventListener('submit', event => {
      event.preventDefault();
      if (isBusy()) return;
      const input = event.target.elements.question.value.trim();
      try {
        const parsed = parse(input);
        if (!parsed) return fail('没有识别这个问题。可试试“最近三个月餐饮支出”或“帮我复盘这个月”。');
        ask(parsed, input);
      } catch (error) { fail(error.message); }
    });
    updateChoices();
  }

  function fail(message) {
    answer = null;
    const error = root.querySelector('#assistant-error');
    if (!error) return;
    error.hidden = false;
    error.textContent = message;
    const result = root.querySelector('.assistant-result');
    result.hidden = true;
  }

  function parse(input) {
    if (/^(?:记账|记一笔)/u.test(input) && /[;；]/u.test(input)) return { batch: input };
    return parseAgentTurn(input, { snapshot: book(), context: answer?.context, selected: period, today: localDay() });
  }

  function ask(parsed, input = '', source = null, selected = period) {
    try {
      if (parsed?.batch || parsed?.booking) {
        root.querySelector('#assistant-search input').value = '';
        return parsed.batch ? startBatch(parsed.batch) : bookingDialog(parsed.booking);
      }
      const task = resolveAgentTask(parsed, answer?.context, selected);
      if (task.intent !== 'review' || route.intent !== 'review' || period !== selected || route.period !== task.period
        || route.month !== task.month || route.merchant !== task.merchant) {
        changes.clear();
        reviewPage = 0;
      }
      const old = { route, period, question, provider, turns, answer };
      route = task;
      period = selected;
      question = input || topics[parsed.intent];
      provider = source;
      turns = [...turns.slice(-11), { question, task, selected, source }];
      try {
        render();
        if (task.details && evidence.length) {
          const index = task.span || task.compare ? 0 : ['spending','overview'].includes(task.intent) && !task.categoryId && !task.filter ? 2 : 0;
          sources(Math.min(index, evidence.length - 1));
        }
      } catch (error) {
        ({ route, period, question, provider, turns, answer } = old);
        throw error;
      }
    } catch (error) {
      fail(error.message);
    }
  }

  function sources(index, page = 0) {
    const { title, entries, earlier } = evidence[index];
    const all = [...entries].reverse();
    if (earlier) all.push(...[...earlier].reverse());
    const offset = page * detailSize;
    const byId = new Map(book().transactions.map(tx => [tx.id, tx]));
    openDialog(title, `<div class="assistant-source">
      ${earlier ? `<p>本期 ${money(total(entries))} − 上期 ${money(total(earlier))} = ${money((BigInt(total(entries)) - BigInt(total(earlier))).toString())}</p>` : ''}
      ${!all.length ? '<p class="empty">当前范围没有相关流水。</p>' : `<ul class="list">
        ${all.slice(offset, offset + detailSize).map((item, i) => {
          const tx = byId.get(item.transactionId);
          const prefix = earlier ? (offset + i < entries.length ? '本期 · ' : '上期 · ') : '';
          return `<li><button type="button" class="list-row" data-action="detail" data-id="${safe(tx.id)}">
            <span class="row-main">${safe(tx.merchant || tx.note || labels[tx.kind])}<small>${prefix}${tx.date} · ${labels[tx.kind]}</small></span>
            <strong class="amount">${money(item.amountMinor)}</strong><span class="chevron">›</span></button></li>`;
        }).join('')}</ul>`}
      ${all.length > detailSize ? `<div class="actions"><button type="button" class="button" data-source="${index}" data-page="${page - 1}"${page ? '' : ' disabled'}>上一页</button>
        ${page + 1} / ${Math.ceil(all.length / detailSize)}
        <button type="button" class="button" data-source="${index}" data-page="${page + 1}"${offset + detailSize < all.length ? '' : ' disabled'}>下一页</button></div>` : ''}
      </div>`);
    dialog.scrollTop = 0;
  }

  function classificationHistory(tx) {
    const history = book().operations.filter(op => op.type === 'transaction.reclassify' && op.data.transactionId === tx.id);
    const editable = Object.hasOwn(FALLBACK_CATEGORIES, tx.kind) && tx.splits.length === 1
      && !book().transactions.some(other => other.linkedTransactionId === tx.id);
    return (history.length ? `<details><summary>分类调整记录 · ${history.length}</summary>
      <ol>${history.map(({ data }) => `<li>${safe(categoryPath(data.fromCategoryId))} → ${safe(categoryPath(data.categoryId))}</li>`).join('')}</ol></details>` : '')
      + (editable ? `<details><summary>调整分类</summary><div class="actions">
        <label>新分类<select data-single="${safe(tx.id)}"><option value="">请选择分类</option>${categoryOptions(tx.kind, '', tx.splits[0].categoryId)}</select></label>
        <button class="button" type="button" data-assist="single">预览分类调整</button></div></details>` : '');
  }

  function preview(selection) {
    const record = getRecord();
    const byId = new Map(book().transactions.map(tx => [tx.id, tx]));
    const ops = Array.from(selection, ([transactionId, categoryId]) => createOperation('transaction.reclassify', {
      transactionId, fromCategoryId: byId.get(transactionId).splits[0].categoryId, categoryId,
    }));
    try {
      applyOperations(record.snapshot, ops);
    } catch (error) {
      status(error.message, true);
      return;
    }
    openDialog('核对分类调整', `<form class="assistant-preview" data-form="assistant-confirm">
      <p>将调整 ${ops.length} 笔分类。账户余额和净收支保持不变。</p>
      <ul class="list">${ops.map(({ data }) => {
        const tx = byId.get(data.transactionId);
        return `<li class="list-row"><span class="row-main">${safe(tx.merchant || labels[tx.kind])} · ${tx.date}
          <small>${safe(categoryPath(data.fromCategoryId))} → ${safe(categoryPath(data.categoryId))}</small></span>
          <strong class="amount">${money(tx.amountMinor)}</strong></li>`;
      }).join('')}</ul><button class="primary">确认调整分类</button></form>`);
    draft = { ops, id: record.id, sequence: record.sequence, form: dialog.querySelector('form') };
  }

  async function confirm(form) {
    const record = getRecord();
    if (!draft || draft.form !== form || draft.id !== record.id || draft.sequence !== record.sequence) {
      throw new Error('账本已变化，请重新预览。');
    }
    const { ops } = draft;
    await saveOps(ops);
    draft = null;
    for (const op of ops) changes.delete(op.data.transactionId);
    return `已调整 ${ops.length} 笔分类，分录未变。`;
  }

  async function cloudPrompt() {
    if (!allowCloud) return;
    const input = root.querySelector('#assistant-search input').value.trim();
    if (!input) return status('先输入要识别的问题。', true);
    let local;
    try { local = parse(input); } catch (error) { return fail(error.message); }
    if (local) {
      ask(local, input);
      status('已在本机识别，问题没有外发。');
      return;
    }
    const id = getRecord().id;
    const check = new AbortController();
    remote = check;
    openDialog('用 AI 理解问题', '<p id="assistant-loading">正在检查本机配置…</p>');
    const loading = dialog.querySelector('#assistant-loading');
    const names = { openai: 'OpenAI', anthropic: 'Anthropic' };
    let providers;
    const timeout = setTimeout(() => check.abort(), 5000);
    try {
      const response = await fetch('/v1/assistant/providers', { method: 'POST', redirect: 'error', cache: 'no-store', signal: check.signal });
      if (!response.ok) throw new Error();
      const config = await response.json();
      providers = Object.keys(names).filter(key => config.providers.includes(key));
    } catch {
      loading.textContent = '无法连接本机服务。问题未发送，可以继续使用本地查询。';
      return;
    } finally {
      clearTimeout(timeout);
      if (remote === check) remote = null;
    }
    if (!dialog.open || !loading.isConnected || getRecord().id !== id) return;
    if (!providers.length) {
      loading.textContent = '本机服务尚未配置 AI。问题未发送，仍可用快捷查询或试试“商户书店支出”。';
      return;
    }
    openDialog('用 AI 理解问题', `<form id="assistant-cloud"><p>本次只发送下方问题。请去掉姓名、商户、金额和账号。模型服务商可能收费。</p>
      <p class="assistant-question">${safe(input)}</p>
      <label>模型服务商<select name="provider">${providers.map(key => `<option value="${key}">${names[key]}</option>`).join('')}</select></label>
      <p class="muted">模型只选择只读任务和月份。流水、偏好和上文留在本机。</p>
      <button class="primary">同意并发送一次</button><p class="form-error" role="alert" hidden></p></form>`);
    const form = dialog.querySelector('#assistant-cloud');
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (remote || isBusy() || id !== getRecord().id) return;
      const controller = new AbortController();
      remote = controller;
      const selector = form.elements.provider;
      const send = form.querySelector('button');
      send.disabled = selector.disabled = true;
      send.textContent = '正在识别…';
      const error = form.querySelector('[role="alert"]');
      error.hidden = true;
      try {
        const response = await fetch('/v1/assistant/route', {
          method: 'POST', headers: { 'content-type': 'application/json' }, cache: 'no-store', redirect: 'error',
          signal: controller.signal, body: JSON.stringify({ question: input, provider: selector.value, consent: true }),
        });
        const reply = await response.json();
        if (controller.signal.aborted || !dialog.open || !form.isConnected || id !== getRecord().id) return;
        if (!response.ok) {
          error.textContent = reply.error || '云端识别不可用，请改用本地查询。';
          error.hidden = false;
          return;
        }
        dialog.close();
        ask({ intent: reply.intent, period: reply.period }, input, selector.selectedOptions[0].textContent);
      } catch {
        error.textContent = '无法连接模型服务，可以关闭后使用本地查询。';
        error.hidden = false;
      } finally {
        if (remote === controller) remote = null;
        send.disabled = selector.disabled = false;
        send.textContent = '同意并发送一次';
      }
    });
  }

  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    draft = null;
    remote?.abort();
    remote = null;
    if (dialog.querySelector('#assistant-cloud, #assistant-loading, #agent-preference, .assistant-source, .assistant-preview')) dialog.replaceChildren();
  });
  dialog.addEventListener('click', event => {
    if (isBusy()) return;
    const button = event.target.closest('button');
    if (!button) return;
    if (button.dataset.source) sources(Number(button.dataset.source), Number(button.dataset.page));
    if (button.dataset.assist === 'single') {
      const select = dialog.querySelector('[data-single]');
      if (!select.value) return select.focus();
      preview(new Map([[select.dataset.single, select.value]]));
    }
  });

  root.addEventListener('change', event => {
    if (isBusy()) return;
    const field = event.target;
    if (field.id === 'assistant-period') ask({ ...route, month: undefined, details: false, period: 'current' }, '', null, field.value);
    if (field.dataset.classify) {
      if (field.value) changes.set(field.dataset.classify, field.value);
      else changes.delete(field.dataset.classify);
      updateChoices();
    }
  });
  root.addEventListener('click', event => {
    if (isBusy()) return;
    const button = event.target.closest('[data-home-intent],[data-assist],[data-topic],[data-evidence],[data-turn],[data-memory],[data-follow]');
    if (!button) return;
    const { homeIntent, assist, topic, evidence: index } = button.dataset;
    if (button.dataset.memory) return editMemory(button);
    if (button.dataset.follow) {
      try {
        const task = parse(button.dataset.follow);
        ask(task, button.dataset.follow);
      } catch (error) { fail(error.message); }
      return;
    }
    if (button.dataset.turn) {
      const turn = turns[Number(button.dataset.turn)];
      return ask(turn.task, turn.question, turn.source, turn.selected);
    }
    if (assist === 'open-watch') return openWatch(answer.context.month);
    if (assist === 'organize') return ask({ intent: 'review', period: 'current', month: answer.context.month });
    if (assist === 'clear') { reset(); render(); root.querySelector('#assistant-search input').focus(); return; }
    if (homeIntent) route = { intent: homeIntent, period: 'current' };
    if (topic) return ask({ intent: topic, period: 'current' });
    if (index) return sources(Number(index));
    if (assist === 'cloud') return cloudPrompt();
    if (assist === 'batch') return startBatch(root.querySelector('#assistant-search input').value);
    if (assist === 'preview') return preview(changes);
    if (assist === 'next' || assist === 'back') {
      reviewPage += assist === 'next' ? 1 : -1;
      render();
      root.querySelector('.assistant-result').scrollIntoView();
    }
    if (assist === 'accept' || assist === 'accept-page') {
      const scope = assist === 'accept' ? button.closest('.review-item') : root;
      for (const select of scope.querySelectorAll('[data-classify]')) {
        if (select.dataset.candidate && (!select.value || assist === 'accept')) changes.set(select.dataset.classify, select.dataset.candidate);
      }
      updateChoices();
    }
  });
  return { home, render: refresh, reset, classificationHistory, confirm };
}
