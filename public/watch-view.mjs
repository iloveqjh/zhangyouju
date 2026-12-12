import { buildWatch, normalizeWatchPreferences } from '/src/watch.mjs';
import { parseMinor, formatMinor, isActiveCategory } from '/src/core.mjs';
import { PERIOD_PATTERN } from '/src/assistant.mjs';

const magnitude = amount => BigInt(amount) < 0n ? -BigInt(amount) : BigInt(amount);
const button = (action, label, id = '', style = 'text-button') =>
  `<button type="button" class="${style}" data-watch="${action}" data-key="${id}">${label}</button>`;
const amountLeft = (budget, money) => budget.status === 'over' ? '超出 ' + money(String(-BigInt(budget.remainingMinor)))
  : budget.status === 'reached' ? '刚好用完' : '剩余 ' + money(budget.remainingMinor);

export function createWatchView({ root, getRecord, money, safe, localDay, categoryPath, categoryOptions,
  openDialog, dialog, status, isBusy, updatePreferences }) {
  const book = () => getRecord().snapshot;
  let period, current, settings, owner, byId, saving = false;
  let lists = [];

  function reset() {
    period = current = settings = owner = byId = undefined;
    lists = [];
  }

  function selectPeriod(value) {
    if (typeof value !== 'string' || !PERIOD_PATTERN.test(value) || value > localDay().slice(0, 7)) {
      throw new Error('请选择本月或更早的月份。');
    }
    if (owner !== book().id) reset();
    owner = book().id;
    period = value;
  }

  function meter(amount, max, label) {
    const value = amount > max ? 1000n : amount * 1000n / max;
    return `<progress max="1000" value="${value}" aria-label="${safe(label)}"></progress>`;
  }

  function budgetRow(item, index) {
    const name = categoryPath(item.categoryId);
    const archived = !isActiveCategory(book().categories, item.categoryId, 'expense');
    return `<li class="watch-budget" data-level="${item.status}">
      <div class="section-head"><strong>${safe(name)}${archived ? '（已停用）' : ''}</strong>
        ${button('edit', '管理', index)}</div>
      <div class="watch-line"><span>${money(item.expenseMinor)} / ${money(item.limitMinor)}</span>
        <strong>${amountLeft(item, money)}</strong></div>
      ${meter(BigInt(item.expenseMinor) > 0n ? BigInt(item.expenseMinor) : 0n, BigInt(item.limitMinor), name + '预算进度')}
      ${button('budget', '分摊明细 · ' + item.entries.length + ' 笔', index)}
    </li>`;
  }

  function alertRow(item, dismissed) {
    const first = byId.get(item.transactionIds[0]);
    const subject = item.kind === 'budget' ? '' : first?.merchant;
    return `<li class="watch-alert">
      <strong>${safe(item.title)}</strong>${subject ? `<span> · ${safe(subject)}</span>` : ''}
      <p>${safe(item.message)}</p>
      <div class="watch-line">${button('alert', '查看依据', item.id)}
        ${dismissed ? button('restore', '恢复提醒', item.id) : button('ignore', '忽略这条', item.id)}</div>
    </li>`;
  }

  function trend() {
    const peak = current.trend.reduce((high, row) => high > magnitude(row.expenseMinor) ? high : magnitude(row.expenseMinor), 1n);
    return `<section class="panel"><h2>净支出趋势</h2>
      <ul class="list">${current.trend.map((row, index) => `<li>
        <button class="list-row watch-trend" type="button" data-watch="trend" data-key="${index}">
          <span>${row.period}${row.period === period ? ' · 至 ' + current.through.slice(-2) + ' 日' : ''}</span>
          <strong>${row.entries.length ? money(row.expenseMinor) : '无记录'}</strong>
          ${meter(magnitude(row.expenseMinor), peak, row.period + ' 净支出绝对值')}
        </button></li>`).join('')}</ul>
      <small>按发生日计入退款与冲正，条长表示净额的绝对值。</small></section>`;
  }

  function render() {
    if (owner !== book().id) reset();
    owner = book().id;
    const today = localDay();
    const thisMonth = today.slice(0, 7);
    period ??= thisMonth;
    settings = normalizeWatchPreferences(getRecord().preferences?.watch);
    current = buildWatch(book(), { period, through: period === thisMonth ? today : undefined, preferences: settings });
    byId = new Map(book().transactions.map(tx => [tx.id, tx]));
    const total = current.total;
    const rows = current.budgets.map((item, index) => item.categoryId === null ? '' : budgetRow(item, index)).join('');
    lists = [];
    root.innerHTML = `<div class="watch-page">
      <div class="page-head"><h1>预算与提醒</h1><a href="#assistant">账本助手</a></div>
      <div class="watch-line watch-period"><input type="month" aria-label="预算月份" min="0001-01" max="${thisMonth}" value="${period}" data-watch-month>
        ${period !== thisMonth ? button('today', '回到本月') : current.alertCount ? button('jump', '核对 ' + current.alertCount + ' 项 ↓') : ''}</div>
      <div class="overview-grid">
        <div>
          <section class="panel watch-summary" data-level="${total?.status ?? 'none'}">
            <div class="watch-line"><span>${period} · 截至 ${current.through.slice(-2)} 日</span>
              ${total ? button('edit', '调整总预算', current.budgets.indexOf(total)) : button('total', '设置总预算')}</div>
            <strong>${total ? amountLeft(total, money) : '净支出 ' + money(current.expenseMinor)}</strong>
            ${total ? meter(BigInt(total.expenseMinor) > 0n ? BigInt(total.expenseMinor) : 0n, BigInt(total.limitMinor), '总预算进度') : ''}
            <div class="watch-line"><span>${total ? '净支出 ' + money(current.expenseMinor) + ' / ' + money(total.limitMinor) : '本月未设上限'}</span>
              ${button('trend', '净支出明细', current.trend.length - 1)}</div>
          </section>
          <section class="panel"><div class="section-head"><h2>分类预算</h2>${button('add', '添加分类预算', '', 'button')}</div>
            ${rows ? `<ul class="list">${rows}</ul>` : ''}
            <small>上级分类包含子分类。各项独立核对，不叠加到总预算。</small>
          </section>
          ${trend()}
        </div>
        <div>
          <section class="panel watch-reminders" tabindex="-1" aria-label="核对提醒"><div class="section-head"><h2>待核对 · ${current.alertCount}</h2></div>
            ${current.alerts.length ? `<ul class="list">${current.alerts.map(item => alertRow(item, false)).join('')}</ul>`
              : '<p class="muted">这个月暂无待核对的提醒。</p>'}
            ${current.dismissed.length ? `<details><summary>已忽略 · ${current.dismissed.length}</summary>
              <ul class="list">${current.dismissed.map(item => alertRow(item, true)).join('')}</ul></details>` : ''}
          </section>
          <details class="panel watch-settings"><summary>提醒规则与本机设置</summary>
            <p>预算用到 80%、用完或超出时提醒。级别升高会再次提示。</p>
            <p>同日同账户、同商户、同金额的多笔支出请分别核对。连续三个月各一笔、日期相差不超过三天时提示可能订阅。</p>
            <p>单笔至少 ¥500 且达到前 3 个月中位数的 3 倍时提醒。样本至少 5 笔并跨 2 个月。以上消费线索排除已退款或冲正的支出。</p>
            <p>预算与忽略记录保存在本机，随账本备份导出，不改动交易。</p>
            ${settings.ignored.length ? button('clear', '恢复全部忽略的提醒', 'ignored') : ''}
            ${settings.budgets.length ? button('clear', '清除所有月份的预算', 'budgets') : ''}
          </details>
        </div>
      </div>
    </div>`;
  }

  // Limit DOM work on import-heavy books while keeping every contribution reachable.
  function listChunk(index, offset = 0) {
    const entries = lists[index];
    const items = entries.slice(offset, offset + 40);
    const next = offset + items.length;
    const rows = items.map(({ transactionId, amountMinor }) => {
      const tx = byId.get(transactionId);
      const desc = { refund: '退款', reversal: '冲正', expense: '支出' }[tx.kind];
      return `<li><button type="button" class="list-row" data-action="detail" data-id="${safe(tx.id)}">
        <span class="row-main">${safe(tx.merchant || desc)}<small>${tx.date} · ${desc}</small></span>
        <strong class="amount">${money(amountMinor)}</strong><span class="chevron">›</span></button></li>`;
    });
    if (next < entries.length) rows.push(`<li>${button('more', '继续查看 · 剩余 ' + (entries.length - next) + ' 笔', index + ':' + next)}</li>`);
    return rows.join('');
  }

  function evidence(entries) {
    if (!entries.length) return '<p class="muted">这段时间没有相关支出。</p>';
    const index = lists.push(entries) - 1;
    return `<ul class="list">${listChunk(index)}</ul>`;
  }

  function reference(ids) {
    return evidence(ids.map(id => ({ transactionId: id, amountMinor: byId.get(id).amountMinor })));
  }

  function recommendation(categoryId) {
    const hint = current.suggestions.find(item => item.categoryId === categoryId);
    if (!hint) return '<small>前 3 个月中至少 2 个月有正净支出时，可参考历史月均。</small>';
    return `<div class="watch-suggestion">
      ${button('fill', '采用历史月均 ' + money(hint.limitMinor), hint.limitMinor)}
      <details><summary>查看计算依据</summary>
      <small>前 3 个月中有相关流水的 ${hint.basis.length} 个月，按月净支出取平均，四舍五入到分。</small>
      ${hint.basis.map(row => `<details><summary>${row.period} · ${money(row.expenseMinor)}</summary>${evidence(row.entries)}</details>`).join('')}
      </details></div>`;
  }

  function budgetFields(categoryId) {
    const row = current.budgets.find(item => item.categoryId === categoryId);
    const disabled = categoryId && !isActiveCategory(book().categories, categoryId, 'expense');
    lists = [];
    return `${disabled ? '<p>该分类已停用。可以移除预算，历史交易仍保留。</p>' : `
      <label>预算金额（元）<input name="limit" inputmode="decimal" required placeholder="0.00" value="${row ? formatMinor(row.limitMinor) : ''}"></label>
      ${recommendation(categoryId)}
      <button class="primary" type="submit">${row ? '更新预算' : '保存预算'}</button>`}
      ${row ? button('remove', '移除这项预算', current.budgets.indexOf(row)) : ''}`;
  }

  function editor(row, addCategory = false) {
    const name = addCategory ? '分类预算' : row?.categoryId ? categoryPath(row.categoryId) : '总预算';
    openDialog(period + ' · ' + name, `<form data-watch-editor>
      ${addCategory ? `<label>支出分类<select name="categoryId" required>
        <option value="">选择分类</option>${categoryOptions('expense')}</select></label>`
        : `<input type="hidden" name="categoryId" value="${safe(row?.categoryId)}">`}
      <div class="watch-fields">${addCategory ? '' : budgetFields(row?.categoryId ?? null)}</div>
      <p role="alert" class="form-error"></p>
    </form>`);
  }

  function setBudget(categoryId, limitMinor) {
    const budgets = settings.budgets.filter(row => row.period !== period || row.categoryId !== categoryId);
    if (limitMinor !== undefined) budgets.push({ period, categoryId, limitMinor });
    const prefix = `${period}/budget/${categoryId ?? '@total'}/`;
    return { budgets, ignored: settings.ignored.filter(id => !id.startsWith(prefix)) };
  }

  function feedback(error) {
    const box = dialog.open && dialog.querySelector('.form-error');
    if (box) box.textContent = error.message;
    else status(error.message, true);
  }

  async function save(next, message) {
    const id = owner;
    saving = true;
    try {
      await updatePreferences('watch', normalizeWatchPreferences(next));
      if (owner === id && book().id === id && location.hash === '#watch') {
        if (dialog.open) dialog.close();
        render();
        status(message);
      }
    } finally { saving = false; }
  }

  dialog.addEventListener('submit', async event => {
    if (!event.target.matches('form[data-watch-editor]')) return;
    event.preventDefault();
    if (!current || owner !== book().id || saving || isBusy()) return;
    try {
      const fields = new FormData(event.target);
      const categoryId = fields.get('categoryId') || null;
      if (categoryId && !isActiveCategory(book().categories, categoryId, 'expense')) throw new Error('请选择有效的支出分类。');
      const amount = parseMinor(fields.get('limit'));
      if (BigInt(amount) <= 0n) throw new Error('预算金额须大于 0。');
      await save(setBudget(categoryId, amount), '已保存 ' + period + ' 预算。');
    } catch (error) { feedback(error); }
  });

  dialog.addEventListener('change', event => {
    if (!event.target.matches('[data-watch-editor] select') || !current) return;
    const id = event.target.value;
    dialog.querySelector('.watch-fields').innerHTML = id ? budgetFields(id) : '';
    dialog.querySelector('.form-error').textContent = '';
  });

  root.addEventListener('change', event => {
    if (!event.target.matches('[data-watch-month]')) return;
    const value = event.target.value;
    if (saving || isBusy()) {
      event.target.value = period;
      return;
    }
    try { selectPeriod(value); render(); }
    catch (error) { event.target.value = period; feedback(error); }
  });

  async function click(event) {
    const target = event.target.closest('button[data-watch]');
    if (!target || !current || owner !== book().id || saving || isBusy()) return;
    const { watch, key } = target.dataset;
    try {
      switch (watch) {
        case 'jump': {
          const region = root.querySelector('.watch-reminders');
          region.focus({ preventScroll: true });
          region.scrollIntoView({ block: 'start' });
          return;
        }
        case 'today': period = undefined; return render();
        case 'edit': return editor(current.budgets[Number(key)]);
        case 'total': return editor(null);
        case 'add': return editor(null, true);
        case 'fill': {
          const input = dialog.querySelector('[name=limit]');
          input.value = formatMinor(key);
          input.focus();
          return;
        }
        case 'remove':
          return openDialog('移除这项月预算？', '<p>交易明细会保留。</p>' +
            button('confirm-remove', '确认移除', key, 'primary') + '<p role="alert" class="form-error"></p>');
        case 'confirm-remove':
          await save(setBudget(current.budgets[Number(key)].categoryId), '已移除预算。');
          return;
        case 'clear':
          return openDialog(key === 'ignored' ? '恢复此账本所有月份的已忽略提醒？' : '清除此账本所有月份的预算？',
            '<p>交易明细会保留。</p>' + button('confirm-clear', key === 'ignored' ? '确认恢复' : '确认清除', key, 'primary')
            + '<p role="alert" class="form-error"></p>');
        case 'confirm-clear':
          await save(key === 'ignored' ? { ...settings, ignored: [] }
            : { budgets: [], ignored: settings.ignored.filter(id => !id.includes('/budget/')) }, '设置已更新。');
          return;
        case 'ignore': await save({ ...settings, ignored: [...settings.ignored, key] }, '已忽略这条提醒。'); return;
        case 'restore': await save({ ...settings, ignored: settings.ignored.filter(id => id !== key) }, '已恢复提醒。'); return;
        case 'more': {
          const [index, offset] = key.split(':').map(Number);
          target.parentElement.outerHTML = listChunk(index, offset);
          return;
        }
        case 'budget':
        case 'trend': {
          lists = [];
          const row = (watch === 'trend' ? current.trend : current.budgets)[Number(key)];
          const name = row.categoryId ? categoryPath(row.categoryId) + ' · 分摊净额' : '净支出';
          return openDialog(row.period + ' · ' + name + ' ' + money(row.expenseMinor), evidence(row.entries));
        }
        case 'alert': {
          lists = [];
          const item = [...current.alerts, ...current.dismissed].find(row => row.id === key);
          const entries = item.kind === 'budget'
            ? evidence(current.budgets.find(row => row.categoryId === item.categoryId).entries)
            : reference(item.transactionIds);
          return openDialog(item.title, `<p>${safe(item.message)}</p>${entries}${item.basisIds
            ? `<details><summary>历史样本 · ${item.basisIds.length} 笔</summary>${reference(item.basisIds)}</details>` : ''}`);
        }
      }
    } catch (error) { feedback(error); }
  }

  root.addEventListener('click', click);
  dialog.addEventListener('click', click);
  return { render, reset, selectPeriod };
}
