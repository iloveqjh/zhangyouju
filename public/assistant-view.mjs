import { analyzeLedger, ASSISTANT_INTENTS, monthRange, parseQuestion, previousMonth, reviewQueue } from '/src/assistant.mjs';
import { createClassificationAdvisor } from '/src/imports.mjs';
import { applyOperations, createOperation, FALLBACK_CATEGORIES } from '/src/core.mjs';

const topics = {
  overview: '收支概览', compare: '月度对比', largest: '大额支出', review: '整理分类',
  spending: '支出去向', income: '收入来源', refunds: '退款明细', accounts: '账户余额',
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
  categoryOptions, accountName, labels, dialog, openDialog, saveOps, nativeApp, isBusy, status }) {
  let period, route, draft, remote, evidence, changes, question, provider, reviewPage;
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
    const top = highlight('未分类收支', queue.length ? `${queue.length} 笔 · ${available} 笔可调整` : '没有待分类流水', rangeLabel(a.range));
    if (!queue.length) return top + '<div class="assistant-body"><div class="assistant-more"><a href="#import">导入账单</a><a href="#transactions">查看流水 →</a></div></div>';
    const advisor = createClassificationAdvisor(book());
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

  function render() {
    period ??= todayMonth();
    const actual = route.period === 'previous' ? previousMonth(period) : period;
    const through = actual === todayMonth() ? localDay() : undefined;
    const result = analyzeLedger(book(), { ...route, period: actual, through });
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
                value="${safe(question)}" placeholder="例如，上月餐饮花了多少？" enterkeyhint="search"></label>
              <button class="primary">查询</button>
            </form>
            <div class="assistant-choices" role="group" aria-label="快捷查询">${Object.entries(topics).map(([value, label]) =>
              `<button type="button" class="button" data-topic="${value}" aria-pressed="${value === route.intent}">${label}</button>`).join('')}</div>
            <div class="assistant-tools"><small>${provider ? safe(provider) + ' 识别 · 本地计算' : '本地查询'}${sync}</small>
              ${allowCloud ? '<button class="text-button" type="button" data-assist="cloud">用 AI 理解问题</button>' : ''}</div>
            <p role="alert" id="assistant-error" class="form-error" hidden></p>
            ${!record.demo && !book().transactions.length ? '<button class="button assistant-demo" type="button" data-action="assistant-demo">试用个人合成账本</button>' : ''}
          </section>
        </div>
        <section class="panel assistant-result${route.intent === 'review' ? ' assistant-review' : ''}" aria-label="查询结果" aria-live="polite">
          ${route.intent === 'review' ? review(result) : figures(result)}
        </section>
      </div></div>`;
    root.querySelector('#assistant-search').addEventListener('submit', event => {
      event.preventDefault();
      if (isBusy()) return;
      const input = event.target.elements.question.value.trim();
      const parsed = parseQuestion(input, book().categories);
      if (!parsed) return fail('没有识别这个问题。可试试“上月支出”或“餐饮花了多少”，也可以点快捷查询。');
      ask(parsed, input);
    });
    updateChoices();
  }

  function fail(message) {
    const error = root.querySelector('#assistant-error');
    if (!error) return;
    error.hidden = false;
    error.textContent = message;
    const result = root.querySelector('.assistant-result');
    result.hidden = true;
  }

  function ask(parsed, input = '', source = null, selected = period) {
    try {
      if (!parsed || !ASSISTANT_INTENTS.includes(parsed.intent) || !['previous', 'current'].includes(parsed.period)) {
        return fail('未找到匹配的查询，请选择快捷查询。');
      }
      const active = parsed.period === 'previous' ? previousMonth(selected) : selected;
      monthRange(active);
      if (parsed.intent === 'compare') previousMonth(active);
      if (parsed.intent !== 'review' || route.intent !== 'review' || period !== selected || route.period !== parsed.period) {
        changes.clear();
        reviewPage = 0;
      }
      const old = { route, period, question, provider };
      route = parsed;
      period = selected;
      question = input;
      provider = source;
      try {
        render();
      } catch (error) {
        ({ route, period, question, provider } = old);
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
    const local = parseQuestion(input, book().categories);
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
      <p class="muted">仅识别查询类型与月份。流水留在本机，金额由账本计算。</p>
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
    if (dialog.querySelector('#assistant-cloud, #assistant-loading')) dialog.replaceChildren();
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
    if (field.id === 'assistant-period') ask({ ...route, period: 'current' }, '', null, field.value);
    if (field.dataset.classify) {
      if (field.value) changes.set(field.dataset.classify, field.value);
      else changes.delete(field.dataset.classify);
      updateChoices();
    }
  });
  root.addEventListener('click', event => {
    if (isBusy()) return;
    const button = event.target.closest('[data-home-intent],[data-assist],[data-topic],[data-evidence]');
    if (!button) return;
    const { homeIntent, assist, topic, evidence: index } = button.dataset;
    if (homeIntent) route = { intent: homeIntent, period: 'current' };
    if (topic) return ask({ intent: topic, period: 'current' });
    if (index) return sources(Number(index));
    if (assist === 'cloud') return cloudPrompt();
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
  return { home, render, reset, classificationHistory, confirm };
}
