import { applyOperations, createOperation, formatMinor, isActiveCategory, parseMinor, randomId, report, transactionSources, validateWorkspace } from '/src/core.mjs';
import { createClassificationAdvisor, MAX_IMPORT_BYTES, planStatement, prepareStatement, readStatementFile, summarizeStatementOperations } from '/src/imports.mjs';
import { buildWatch } from '/src/watch.mjs';
import { createWatchView } from '/watch-view.mjs';
import { openReceiptDialog } from '/receipt-view.mjs';
import { planImportedBatchReversal } from '/src/reconciliation.mjs';
import { createCompanyUi, companyRoutes } from '/company-view.mjs';
import { createCompanyBankDemo, createCompanyDemo } from '/company-demo.mjs';
import { exportJson } from '/file-export.mjs';
import { createAssistantView } from '/assistant-view.mjs';
import { createBatchView } from '/batch-view.mjs';
import { createAssistantDemo } from '/assistant-demo.mjs';
import { openBriefGrants } from '/brief-grants.mjs';
import { createCompanyBackup, newCompanyDevice, readCompanyBackup } from '/src/company-device.mjs';
import {
  applyDeviceOperations, checkDeviceRemoteHistory, createBackup, ensureDeviceWorkspace, listDeviceWorkspaces, mergeDeviceOperations, newDeviceWorkspace,
  devicePreferences, openLedgerDevice, planDeviceSyncBatch, readBackup, writeDeviceWorkspace,
} from '/src/local.mjs';

const main = document.querySelector('#main');
const selector = document.querySelector('#workspace-select');
const workspaceShortcut = document.querySelector('.workspace-shortcut');
const notice = document.querySelector('#notice');
const dialog = document.querySelector('#dialog');
const androidApp = globalThis.Capacitor?.getPlatform?.() === 'android';
const nativeApp = androidApp || location.protocol === 'capacitor:';
const labels = { expense: '支出', income: '收入', transfer: '转账', refund: '退款', reversal: '冲正', opening: '期初余额' };
const pages = ['overview', 'transactions', 'reports', 'accounts', 'import', 'settings', 'assistant', 'watch'];
const themes = { campus: '江粤校园', forest: '森林绿', ocean: '海湾蓝', midnight: '夜幕紫', custom: '自定义' };
const themeKey = 'ledger-theme-v1';
const activeWorkspaceKey = 'ledger-active-id';
const defaultTheme = { palette: 'campus', accent: '#ca5599' };
const tokens = new Map();
let device;
let records = [];
let record;
let preview;
let importHistoryQuery = '';
let splitCount = 1;
let reportFilters = {};
let transactionFilters = {};
let transactionQuery = '';
let transactionPage = 0;
let activeKind = 'expense';
let busy = false;
let noticeTimer;
let offlineReady = nativeApp;
let theme = defaultTheme;

if (androidApp) {
  window.ledgerHandleAndroidBack = () => {
    if (busy) return true;
    if (!dialog.open) return false;
    dialog.close();
    return true;
  };
}

function blendColor(accent, target, weight) {
  const byte = (hex, offset) => Number.parseInt(hex.slice(offset, offset + 2), 16);
  const channels = [1, 3, 5].map(offset => Math.round(byte(accent, offset) * (1 - weight) + byte(target, offset) * weight));
  return `#${channels.map(value => value.toString(16).padStart(2, '0')).join('')}`;
}

function setTheme(preference, persist = true) {
  const palette = Object.hasOwn(themes, preference?.palette) ? preference.palette : defaultTheme.palette;
  const accent = /^#[0-9a-f]{6}$/i.test(preference?.accent) ? preference.accent.toLowerCase() : defaultTheme.accent;
  theme = { palette, accent };
  const root = document.documentElement;
  const light = weight => blendColor(accent, '#ffffff', weight);
  const deep = weight => blendColor(accent, '#191724', weight);
  const custom = {
    accent, paper: light(.94), soft: light(.87), hover: light(.82), line: light(.77),
    primary: deep(.65), pressed: deep(.78), hero: deep(.78), focus: deep(.59),
    chart: deep(.53), emphasis: light(.80),
  };
  for (const [name, value] of Object.entries(custom)) root.style.setProperty(`--custom-${name}`, value);
  root.dataset.theme = palette;
  const background = getComputedStyle(root).getPropertyValue('--paper').trim();
  document.querySelector('meta[name="theme-color"]').content = background;
  const appearance = androidApp && globalThis.Capacitor.Plugins?.LedgerAppearance;
  if (appearance) {
    appearance.setSystemBars({ background, dark: palette === 'midnight' }).catch(() => {
      console.warn('无法更新安卓系统栏样式。');
    });
  }
  if (persist) localStorage.setItem(themeKey, JSON.stringify(theme));
}

function loadTheme() {
  try {
    setTheme(JSON.parse(localStorage.getItem(themeKey)), false);
  } catch {
    setTheme(defaultTheme, false);
  }
}

function applyAccent(field) {
  if (theme.palette === 'custom' && theme.accent === field.value) return;
  setTheme({ palette: 'custom', accent: field.value });
  document.querySelector('input[name="ledger-theme"][value="custom"]').checked = true;
  document.querySelector('#theme-hex').textContent = theme.accent.toUpperCase();
}

const book = () => record.snapshot;
const safe = value => String(value ?? '').replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const money = amount => {
  const [whole, cents] = formatMinor(amount).replace(/^-/, '').split('.');
  return `${amount.startsWith('-') ? '−' : ''}¥${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${cents}`;
};
const isCompany = () => record?.snapshot.kind === 'company';
const workspacesByType = company => records.filter(item => (item.snapshot.kind === 'company') === company);
const page = () => {
  const requested = location.hash.slice(1);
  if (isCompany()) return companyRoutes.includes(requested) ? requested : 'company-overview';
  return pages.includes(requested) ? requested : 'overview';
};
const periodReport = () => report(book(), { from: reportFilters.from, to: reportFilters.to });
const monthReport = () => {
  const to = localDay();
  return report(book(), { from: `${to.slice(0, 7)}-01`, to });
};
const localDay = () => {
  const now = new Date();
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map(part => String(part).padStart(2, '0')).join('-');
};
const accountName = id => book().accounts.find(account => account.id === id)?.name
  ?? ({ '@income': '收入对方科目', '@expense': '支出对方科目', '@equity': '期初权益对方科目' })[id] ?? id;
const newOp = createOperation;
const placeholder = (value, text) => `<option value="${safe(value)}">${safe(text)}</option>`;
const options = (items, selected) => items.map(item =>
  `<option value="${safe(item.id)}"${selected === item.id ? ' selected' : ''}>${safe(item.name)}</option>`).join('');

function categoryPath(id) {
  const parts = [];
  let category = book().categories.find(item => item.id === id);
  while (category) {
    parts.unshift(category.name);
    category = book().categories.find(item => item.id === category.parentId);
  }
  return parts.join(' / ') || '未分类';
}

function categoryOptions(direction, selected, excluded) {
  return options(book().categories.filter(item =>
    item.id !== excluded && isActiveCategory(book().categories, item.id, direction))
    .map(item => ({ ...item, name: categoryPath(item.id) })).sort((left, right) => left.name.localeCompare(right.name, 'zh')), selected);
}

function heading(title, action = '') {
  return `<div class="page-head"><h1>${title}</h1>${action}</div>`;
}

function metric(label, amount, field, kind = '') {
  return `<button type="button" class="metric metric-button" data-action="metric" data-id="${field}">
    <span>${label}</span><strong class="${kind}">${money(amount)}</strong></button>`;
}

function status(message, error = false) {
  clearTimeout(noticeTimer);
  notice.textContent = message;
  notice.classList.toggle('error', error);
  notice.hidden = false;
  noticeTimer = setTimeout(() => { notice.hidden = true; }, error ? 12000 : 4500);
}

function transactionRows(transactions) {
  if (!transactions.length) return '<p class="empty">暂无流水</p>';
  const groups = new Map();
  for (const tx of transactions) {
    if (!groups.has(tx.date)) groups.set(tx.date, []);
    groups.get(tx.date).push(tx);
  }
  return [...groups].map(([date, rows]) => `<section class="ledger-day">
    <h3><time datetime="${safe(date)}">${safe(date)}</time></h3>
    <ul class="list">${rows.map(tx => {
      const category = tx.splits.length > 1 ? '拆分交易' : tx.splits.length ? categoryPath(tx.splits[0].categoryId) : labels[tx.kind];
      const account = accountName(tx.accountId);
      const description = tx.toAccountId ? `${account} → ${accountName(tx.toAccountId)}` : `${account} · ${category}`;
      const sign = tx.kind === 'expense' ? '−' : ['income', 'refund'].includes(tx.kind) ? '+' : '';
      return `<li><button type="button" class="list-row ledger-row" data-action="detail" data-id="${safe(tx.id)}">
        <span class="transaction-mark ${tx.kind}" aria-hidden="true">${labels[tx.kind][0]}</span>
        <span class="row-main"><strong>${safe(tx.merchant || tx.note || (tx.kind === 'transfer' ? labels.transfer : category))}</strong>
        <small>${safe(description)}</small></span>
        <strong class="amount ${tx.kind}">${sign}${money(tx.amountMinor)}</strong><span aria-hidden="true" class="chevron">›</span>
      </button></li>`;
    }).join('')}</ul></section>`).join('');
}

const sortedTransactions = () => [...book().transactions].reverse().sort((a, b) => b.date.localeCompare(a.date));
const importLink = '<a class="button" href="#import">导入账单</a>';
const accountKinds = { asset: '资产', liability: '负债' };

function accountRows(balances, manage = false) {
  const accounts = new Map(book().accounts.map(account => [account.id, account]));
  return `<ul class="list account-list">${balances.map(({ accountId, amountMinor }) => {
    const account = accounts.get(accountId);
    return `<li><button class="list-row account-row" type="button" data-action="balance" data-id="${safe(accountId)}">
      <span class="account-mark" aria-hidden="true">${accountKinds[account.kind][0]}</span>
      <span class="row-main"><strong>${safe(account.name)}</strong><small>${accountKinds[account.kind]}</small></span>
      <strong class="amount">${money(amountMinor)}</strong><span class="chevron" aria-hidden="true">›</span>
    </button>${manage ? `<div class="account-actions">
      <button type="button" class="text-button" aria-label="查看 ${safe(account.name)} 的流水" data-action="account-activity" data-id="${safe(accountId)}">查看流水</button>
      <button type="button" class="text-button" aria-label="${safe(account.name)} 登记期初余额" data-action="opening" data-id="${safe(accountId)}">期初余额</button>
    </div>` : ''}</li>`;
  }).join('')}</ul>`;
}

function renderOverview() {
  const today = localDay();
  const monthly = monthReport();
  const latest = sortedTransactions().filter(tx => tx.kind !== 'opening' && tx.date <= today).slice(0, 4);
  const balances = monthly.balances;
  const insight = buildWatch(book(), { period: today.slice(0, 7), through: today, preferences: record.preferences?.watch });
  const headline = insight.alertCount ? `${insight.alertCount} 项待核对` : insight.total
    ? (BigInt(insight.total.remainingMinor) < 0n ? '已超预算' : '剩余 ' + money(insight.total.remainingMinor)) : '';
  main.innerHTML = `${heading('账本总览', importLink)}
    <section class="panel period-summary" aria-labelledby="overview-period">
      <div class="section-head"><div><h2 id="overview-period">${Number(today.slice(5, 7))} 月收支</h2>
      <small>${safe(today.slice(0, 7))}-01 至 ${safe(today)}</small></div><a href="#reports" data-report-link="month">查看统计</a></div>
      <div class="metrics">${metric('收入', monthly.incomeMinor, 'incomeMinor', 'income')}
      ${metric('净支出', monthly.expenseMinor, 'expenseMinor')}${metric('净收支', monthly.netMinor, 'netMinor')}</div>
      ${monthly.refundMinor !== '0' ? `<button type="button" class="text-button summary-refund" data-action="metric" data-id="refundMinor">
        退款 ${money(monthly.refundMinor)}</button>` : ''}
    </section>
    ${assistant.home(today)}
    <div class="ledger-shortcuts"><a href="#watch" class="button">预算与提醒${headline ? `<small>${headline}</small>` : ''}</a>
      <button type="button" class="button" data-action="receipt">识别票据</button></div>
    <div class="overview-grid dashboard-grid">
      <section class="panel"><div class="section-head"><h2>账户余额</h2><a href="#accounts">全部账户</a></div>
      ${accountRows(balances.slice(0, 3))}</section>
      <section class="panel"><div class="section-head"><h2>最近流水</h2><a href="#transactions">查看流水</a></div>
      ${latest.length ? transactionRows(latest) : '<p class="empty">暂无交易。点击「记一笔」，或导入已有账单。</p>'}</section>
    </div>`;
}

function renderAccounts() {
  const today = localDay();
  const balances = report(book(), { to: today }).balances;
  const groups = Object.entries(accountKinds).map(([kind, name]) => {
    const rows = balances.filter(balance => book().accounts.some(account => account.id === balance.accountId && account.kind === kind));
    return rows.length ? `<section class="panel"><div class="section-head"><h2>${name}账户</h2></div>${accountRows(rows, true)}</section>` : '';
  });
  main.innerHTML = `${heading('账户')}
    <p class="muted account-date">余额截至 ${safe(today)}</p>
    <div class="overview-grid dashboard-grid">${groups.join('')}</div>
    ${settingsPanel('添加账户', `<form data-form="account" class="form-grid account-form">
      <label>账户名称<input name="name" required maxlength="80" placeholder="如：微信零钱"></label>
      <label>账户类型<select name="kind"><option value="asset">资产</option><option value="liability">负债</option></select></label>
      <div class="wide"><button class="button">添加账户</button></div></form>`)}`;
}

function transactionResults() {
  const { accountId, kind, from, to } = transactionFilters;
  const query = transactionQuery.trim().toLowerCase();
  const matches = sortedTransactions().filter(tx => {
    if (kind && tx.kind !== kind || from && tx.date < from || to && tx.date > to) return false;
    if (accountId && !tx.postings.some(posting => posting.accountId === accountId)) return false;
    return !query || [tx.merchant, tx.note, tx.date, labels[tx.kind], accountName(tx.accountId), accountName(tx.toAccountId),
      ...tx.splits.map(split => categoryPath(split.categoryId))]
      .some(value => String(value ?? '').toLowerCase().includes(query));
  });
  const pageCount = Math.max(1, Math.ceil(matches.length / 50));
  transactionPage = Math.min(transactionPage, pageCount - 1);
  return `<p class="ledger-count muted">${matches.length} 笔${accountId ? ` · ${safe(accountName(accountId))}` : ''}</p>
    ${matches.length ? transactionRows(matches.slice(transactionPage * 50, (transactionPage + 1) * 50))
      : '<p class="empty">当前条件下没有流水。</p>'}
    ${pageCount > 1 ? `<div class="actions">
      <button type="button" class="button" data-action="transaction-page" data-id="-1"${transactionPage ? '' : ' disabled'}>上一页</button>
      <span>${transactionPage + 1} / ${pageCount}</span>
      <button type="button" class="button" data-action="transaction-page" data-id="1"${transactionPage + 1 < pageCount ? '' : ' disabled'}>下一页</button>
    </div>` : ''}`;
}

function resetTransactionView(filters = {}) {
  transactionFilters = filters;
  transactionQuery = '';
  transactionPage = 0;
}

function renderTransactions() {
  const count = Object.values(transactionFilters).filter(Boolean).length;
  main.innerHTML = `${heading('交易流水', importLink)}
    <section class="panel ledger-controls">
      <label class="search-label">搜索商户、备注、分类<input id="search" type="search" value="${safe(transactionQuery)}" placeholder="例如：餐饮"></label>
      <details class="ledger-filters"><summary>筛选${count ? ` · ${count} 项` : ''}</summary>
      <form class="form-grid" data-form="transaction-filter">
        <label>交易类型<select name="kind">${placeholder('', '全部类型')}${options(Object.entries(labels).map(([id, name]) => ({ id, name })), transactionFilters.kind)}</select></label>
        <label>账户<select name="accountId">${placeholder('', '全部账户')}${options(book().accounts, transactionFilters.accountId)}</select></label>
        <label>起始日期<input name="from" type="date" value="${safe(transactionFilters.from)}"></label>
        <label>截止日期<input name="to" type="date" value="${safe(transactionFilters.to)}"></label>
        <div class="actions wide"><button class="primary">应用流水筛选</button>
        <button type="button" class="button" data-action="clear-transaction-filter">清除筛选</button></div>
      </form></details>
    </section>
    <section class="panel ledger-list" aria-label="流水结果" id="transaction-list">${transactionResults()}</section>`;
  document.querySelector('#search').addEventListener('input', event => {
    transactionQuery = event.target.value;
    transactionPage = 0;
    document.querySelector('#transaction-list').innerHTML = transactionResults();
  });
}

const reportPresets = { month: '本月', previous: '上月', all: '全部' };

function setReportPreset(preset) {
  const today = localDay();
  let range = {};
  if (preset === 'month') range = { from: `${today.slice(0, 7)}-01`, to: today };
  if (preset === 'previous') {
    const [year, month] = today.split('-').map(Number);
    const to = new Date(Date.UTC(year, month - 1, 0)).toISOString().slice(0, 10);
    range = { from: `${to.slice(0, 7)}-01`, to };
  }
  reportFilters = { ...range, direction: reportFilters.direction, preset };
}

const magnitude = amount => {
  const value = BigInt(amount);
  return value < 0n ? -value : value;
};

function categoryBreakdown(rows) {
  if (!rows.length) return '<p class="empty">此范围内暂无分类数据。</p>';
  const definitions = new Map(book().categories.map(category => [category.id, category]));
  const ids = new Set(rows.map(row => row.categoryId));
  const groups = new Map();
  for (const row of rows) {
    const parent = definitions.get(row.categoryId)?.parentId;
    const key = ids.has(parent) ? parent : null;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const top = groups.get(null);
  const peak = top.reduce((max, row) => magnitude(row.amountMinor) > max ? magnitude(row.amountMinor) : max, 1n);
  const renderGroup = (items, roots = false) => `<ul class="${roots ? 'list report-categories' : 'category-children'}">${items.map(row => {
    const path = categoryPath(row.categoryId);
    const children = groups.get(row.categoryId);
    return `<li><button class="chart-row" type="button" data-action="category-report" data-id="${safe(row.categoryId)}"
      aria-label="${safe(path)} ${money(row.amountMinor)}">
      <span>${safe(definitions.get(row.categoryId)?.name || path)}</span><strong>${money(row.amountMinor)}</strong>
      ${roots ? `<progress aria-label="${safe(path)} 金额幅度" value="${magnitude(row.amountMinor) * 1000n / peak}" max="1000"></progress>` : ''}
      </button>${children?.length ? renderGroup(children) : ''}</li>`;
  }).join('')}</ul>`;
  return `${renderGroup(top, true)}<p class="muted category-footnote">上级金额包含子分类。点金额查看分摊明细。</p>`;
}

function renderReports() {
  const result = periodReport();
  const direction = reportFilters.direction || 'expense';
  const categories = result.byCategory.filter(category => category.direction === direction);
  const dayPeak = result.timeline.reduce((largest, row) => magnitude(row.netMinor) > largest ? magnitude(row.netMinor) : largest, 1n);
  const range = reportFilters.from && reportFilters.to ? `${reportFilters.from} 至 ${reportFilters.to}`
    : reportFilters.from ? `从 ${reportFilters.from} 起` : reportFilters.to ? `截至 ${reportFilters.to}` : '全部日期';
  main.innerHTML = `${heading('收支统计', '<a class="button" href="#assistant">账本助手</a>')}
    <section class="panel period-summary">
      <div class="period-bar"><div class="period-presets" role="group" aria-label="统计期间">
      ${Object.entries(reportPresets).map(([id, name]) => `<button type="button" class="button" data-action="report-preset" data-id="${id}"
        aria-pressed="${(reportFilters.preset ?? 'all') === id}">${name}</button>`).join('')}</div><small>${safe(range)}</small></div>
      <div class="metrics report-metrics">${metric('收入', result.incomeMinor, 'incomeMinor', 'income')}${metric('净支出', result.expenseMinor, 'expenseMinor')}
      ${metric('净收支', result.netMinor, 'netMinor')}${metric('退款', result.refundMinor, 'refundMinor')}</div>
    </section>
    <details class="panel report-filters"${reportFilters.preset === 'custom' ? ' open' : ''}><summary>日期与分类方向</summary>
    <form class="filters" data-form="report"><label>起始日期<input name="from" type="date" value="${safe(reportFilters.from)}"></label>
      <label>截止日期<input name="to" type="date" value="${safe(reportFilters.to)}"></label>
      <label>分类方向<select name="direction">${options([{id:'expense',name:'支出'},{id:'income',name:'收入'}], direction)}</select></label>
      <button class="button">应用筛选</button></form></details>
    <div class="overview-grid reports"><section class="panel"><div class="section-head"><h2>${labels[direction]}分类</h2></div>
      ${categoryBreakdown(categories)}
    </section><section class="panel"><div class="section-head"><h2>每日净收支</h2></div>
      ${result.timeline.length ? `<ul class="list">${[...result.timeline].reverse().map(row =>
        `<li><button class="chart-row" type="button" data-action="date-report" data-id="${safe(row.date)}"><span>${safe(row.date)}</span>
        <strong>${money(row.netMinor)}</strong><progress aria-label="${safe(row.date)} 净收支幅度"
        value="${magnitude(row.netMinor) * 1000n / dayPeak}" max="1000"></progress></button></li>`).join('')}</ul>` : '<p class="empty">暂无统计数据。</p>'}
    </section></div>
    ${result.byProject?.length ? settingsPanel('事项费用', `<ul class="list">${result.byProject.map(row =>
      `<li><button type="button" class="list-row" data-action="project-report" data-id="${safe(row.projectId)}">
      <span class="row-main"><strong>${safe(book().projects.find(item => item.id === row.projectId)?.name)}</strong>
      <small>净支出 ${money(row.expenseMinor)} · 专项支持 ${money(row.earmarkedFundingMinor)}</small></span>
      <strong>净承担 ${money(row.personalCostMinor)}</strong><span class="chevron">›</span></button></li>`).join('')}</ul>`) : ''}`;
}

function renderImport() {
  main.innerHTML = `${heading('导入账单')}
    <div class="import-workspace${preview ? ' import-workspace-review' : ''}">
    ${preview ? importReview() : ''}
    <div class="import-support">
    <section class="panel import-file-panel" id="import-file-panel" aria-labelledby="import-file-title">
    <h2 id="import-file-title" tabindex="-1">${preview ? '更换账单文件' : '选择账单文件'}</h2>
    <form data-form="preview" class="form-grid"><label>账单来源<select name="provider">
      ${options([{id:'wechat',name:'微信支付'},{id:'alipay',name:'支付宝'}], preview?.provider)}</select></label>
      <label>单一支付方式的入账账户<select name="accountId">
      ${placeholder('', '在预览中映射')}${options(book().accounts, preview?.preferredAccount)}</select></label>
      <label class="wide import-file-field">个人账单文件
        <input type="file" name="file" aria-describedby="import-file-hint" required accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"></label>
      <p class="muted wide" id="import-file-hint">已解压的 CSV 或 XLSX，最大 4 MiB。在当前设备解析。</p>
      <div class="wide"><button class="${preview ? 'button' : 'primary'}">预览账单</button></div>
    </form></section>
    ${importHistory()}</div></div>`;
}

const importDispositions = { ready: '可入账', duplicate: '重复', conflict: '标识冲突', skipped: '已跳过', review: '待复核' };
const importPageSize = 50;
const paymentLabel = value => value || '账单未提供支付方式';
const providerLabel = value => ({ wechat: '微信支付', alipay: '支付宝', 'import-adjustment': '人工对账调整' })[value] ?? value;
const previewRow = line => preview.rows.find(row => row.line === Number(line));
const importRowSelected = row => Boolean(row.accountId) && ['ready', 'review'].includes(row.disposition)
  && (preview.selections[row.line]?.include ?? row.disposition === 'ready');

function updateImportPreview() {
  const sheet = preview.file.sheets[preview.sheetIndex];
  Object.assign(preview, prepareStatement(book(), {
    provider: preview.provider, rows: sheet.rows, errors: sheet.errors, sheet: sheet.name, format: preview.file.format,
    batchId: preview.batchId, accountMap: preview.accountMap, transferDirections: preview.directions,
    refundQueries: preview.refundQueries, memory: record.preferences?.memory,
  }));
}

function viewableImportRows() {
  if (preview.filter === 'selected') return preview.rows.filter(importRowSelected);
  if (preview.filter === 'all') return preview.rows;
  return preview.rows.filter(row => row.disposition === preview.filter);
}

function importModeOptions(row, choice) {
  const existing = row.evidenceCandidates.map(id => {
    const tx = book().transactions.find(item => item.id === id);
    const transfer = row.transferCandidates?.find(candidate => candidate.transactionId === id);
    const description = transfer
      ? `${accountName(tx.accountId)} → ${accountName(tx.toAccountId)}`
      : tx.merchant || tx.note || labels[tx.kind];
    return { id: `attach:${id}`, name: `仅附凭证 · ${tx.date} · ${description} · ${money(tx.amountMinor)}` };
  });
  const pairs = (row.transferCandidates ?? []).filter(candidate => candidate.line !== null && !candidate.feeConflict).map(candidate => ({
    id: `pair:${candidate.line}`,
    name: `${candidate.feeMinor ? `转账含差额 ${money(candidate.feeMinor)}` : '合为一笔转账'}
      · 第 ${candidate.line} 行 ${accountName(candidate.toAccountId)} · ${candidate.reason}`,
  }));
  const external = row.allowExternal ? [
    ...(row.transferDirection !== 'incoming' ? [{ id: 'outside:expense', name: '记为支出 · 转给他人' }] : []),
    ...(row.transferDirection !== 'outgoing' ? [{ id: 'outside:income', name: '记为收入 · 收自他人' }] : []),
  ] : [];
  if (!existing.length && !pairs.length && !external.length) return '';
  return `<label>导入方式<select data-import="mode" data-line="${row.line}">${options([
    { id: '', name: row.kind === 'transfer' ? '建立一笔账户间转账' : '创建新流水' }, ...existing, ...pairs, ...external,
  ], choice.mode ?? '')}</select></label>`;
}

function importRefundFields(row, choice) {
  const results = (row.refundCandidates ?? []).map(candidate => {
    const mode = preview.selections[candidate.line]?.mode;
    if (!mode?.startsWith('attach:')) return candidate;
    const attached = candidate.attachedCapacities?.find(item => item.transactionId === mode.slice(7));
    const availableMinor = attached?.availableMinor ?? '0';
    return { ...candidate, availableMinor, eligible: BigInt(availableMinor) >= BigInt(row.amountMinor),
      reason: '已匹配到账本原消费' };
  });
  const eligible = results.filter(candidate => candidate.eligible).map(candidate => ({
    id: candidate.line ? `line:${candidate.line}` : `tx:${candidate.transactionId}`,
    name: `${candidate.line ? `同文件第 ${candidate.line} 行` : candidate.date} · ${candidate.merchant || '原支出'}
    · ${accountName(candidate.accountId)} · 可退 ${money(candidate.availableMinor)} · ${candidate.reason}`,
  }));
  const insufficient = results.find(candidate => !candidate.eligible && candidate.score > 0);
  const query = preview.refundQueries[row.line];
  return `<label>对应支出<select data-import="refund" data-line="${row.line}">
    ${placeholder('', '选择原消费')}${options(eligible, choice.refund)}</select></label>
    ${insufficient ? `<p class="muted">匹配原单可退 ${money(insufficient.availableMinor)}，不足以确认此笔退款。</p>` : ''}
    ${!eligible.length ? '<p class="muted">当前没有可关联原消费。请检查账户、原单日期和剩余可退额，再补录或导入原消费。</p>' : ''}
    <details class="import-refund-search"${query || !eligible.length ? ' open' : ''}>
      <summary>查找更早的原消费</summary>
      <form class="form-grid" data-form="refund-search"><input type="hidden" name="line" value="${row.line}">
      <label>日期、商户或订单号<input name="query" type="search" maxlength="120" value="${safe(query)}"></label>
      <button class="button">查找</button></form>
    </details>`;
}

function importTransferFields(row, choice) {
  const hasPlatformDirection = Boolean(row.platformTransferDirection);
  return `<div class="form-grid"><label>当前行资金方向<select data-import="direction" data-line="${row.line}"${hasPlatformDirection ? ' disabled' : ''}>
      ${options([{id:'',name:'核对账单后选择'},{id:'outgoing',name:'从此账户转出'},{id:'incoming',name:'转入此账户'}], row.transferDirection ?? '')}
    </select></label>
    <label>对方账户<select data-import="counter" data-line="${row.line}">
      ${placeholder('', '选择对方账户')}${options(book().accounts.filter(account => account.id !== row.accountId), choice.counter)}
    </select></label></div>`;
}

function transferFeeFields(row, choice) {
  const match = row.transferCandidates?.find(candidate => choice.mode === `pair:${candidate.line}`);
  if (!match?.feeMinor) return '';
  const peer = previewRow(match.line);
  const outgoing = row.transferDirection === 'outgoing' ? row : peer;
  const incoming = outgoing === row ? peer : row;
  return `<p class="muted row-reason">转出 ${money(outgoing.amountMinor)}，到账 ${money(incoming.amountMinor)}。
    仅在核实差额 ${money(match.feeMinor)} 为手续费后，为它选择支出分类。</p>
    <label>确认手续费并选择分类<select data-import="fee-category" data-line="${row.line}">
    ${placeholder('', '请选择手续费分类')}${categoryOptions('expense', choice['fee-category'])}</select></label>`;
}

function renderImportRow(row) {
  const selectable = Boolean(row.accountId) && ['ready', 'review'].includes(row.disposition);
  const choice = preview.selections[row.line] ?? {};
  const pairedBy = preview.rows.find(other => importRowSelected(other)
    && preview.selections[other.line]?.mode === `pair:${row.line}`);
  const outsideKind = choice.mode?.startsWith('outside:') ? choice.mode.slice(8) : '';
  const attached = choice.mode?.startsWith('attach:');
  const paired = choice.mode?.startsWith('pair:');
  const tags = [];
  if (row.skipReason) tags.push(row.skipReason);
  if (row.disposition === 'conflict') tags.push(row.conflictReason ?? '同一来源标识的金额、日期或方向不一致，请先核对原账单');
  if (row.duplicateId) {
    const sameFile = row.duplicateId.startsWith('line:');
    tags.push(sameFile ? `与第 ${row.duplicateId.slice(5)} 行使用相同来源标识` : '该凭证已入账');
  }
  if (selectable && row.missingId) tags.push('缺平台单号，请核对后再导入');
  if (row.restoredExcelCents) tags.push('已按 Excel 的两位小数显示恢复金额，请核对');
  if (row.purchaseRefundStatus) tags.push('原单有退款状态，请确认是否有独立退款行');
  if (selectable && !attached && !choice.category && row.category?.reason
    && (row.category.ambiguous || ['merchant', 'fee', 'memory'].includes(row.category.source))) tags.push(row.category.reason);
  if (row.kind === 'transfer' && row.transferDirection && !row.transferCandidates?.length) {
    tags.push('未找到同额对手流水，核对到账金额及手续费后再入账');
  }
  const feeConflict = row.transferCandidates?.find(candidate => candidate.feeConflict);
  if (feeConflict) tags.push(feeConflict.feeConflict);
  if (!row.accountId && ['ready', 'review'].includes(row.disposition)) tags.push('待映射账户');
  if (pairedBy) tags.push(`将作为第 ${pairedBy.line} 行的转账凭证`);
  const candidates = row.candidates.map(id => book().transactions.find(tx => tx.id === id)).filter(Boolean);
  const shownKind = outsideKind || row.kind;
  const incoming = ['income', 'refund'].includes(shownKind) || shownKind === 'transfer' && row.transferDirection === 'incoming';
  const outgoing = shownKind === 'expense' || shownKind === 'transfer' && row.transferDirection === 'outgoing';
  return `<li class="import-row" data-import-row="${row.line}" data-disposition="${row.disposition}">
    <label class="check import-row-head"><input type="checkbox" data-import="include" data-line="${row.line}"${importRowSelected(row) ? ' checked' : ''}${selectable && !pairedBy ? '' : ' disabled'}>
      <span class="import-row-main"><strong>${safe(row.merchant || row.description || labels[row.kind] || '账单记录')}</strong>
      <small>${safe(row.date)} · 第 ${row.line} 行${row.status ? ` · ${safe(row.status)}` : ''}</small>
      <small>${safe(paymentLabel(row.accountLabel))}${row.accountId ? ` → ${safe(accountName(row.accountId))}` : ''}</small></span>
      <span class="import-row-value"><strong class="amount${incoming ? ' income' : ''}">${incoming ? '+' : outgoing ? '−' : ''}${money(row.amountMinor)}</strong>
      <small class="import-row-status">${safe(labels[shownKind] || row.type || '记录')} · ${importDispositions[row.disposition]}</small></span></label>
    ${tags.length ? `<p class="muted row-reason">${safe(tags.join(' · '))}</p>` : ''}
    ${candidates.length ? `<div class="candidate">账本候选 ${candidates.map(tx =>
      `<button class="text-button" type="button" data-action="detail" data-id="${safe(tx.id)}">${safe(tx.date)} ${safe(tx.merchant || labels[tx.kind])} ${money(tx.amountMinor)}</button>`).join(' ')}</div>` : ''}
    ${selectable && !pairedBy ? `<div class="import-row-controls">${importModeOptions(row, choice)}
      ${!attached && (row.category || outsideKind) ? `<label>分类${row.category?.ruleId ? '（规则建议）' : ''}<select data-import="category" data-line="${row.line}">${categoryOptions(
        outsideKind || row.kind, choice.category || row.category?.categoryId || `${outsideKind}-uncategorized`)}</select></label>` : ''}
      ${!attached && row.kind === 'refund' ? importRefundFields(row, choice) : ''}
      ${!attached && !paired && !outsideKind && row.kind === 'transfer' ? importTransferFields(row, choice) : ''}
      ${paired ? transferFeeFields(row, choice) : ''}</div>` : ''}
  </li>`;
}

function importReview() {
  const counts = Object.fromEntries(Object.keys(importDispositions).map(key =>
    [key, preview.rows.filter(row => row.disposition === key).length]));
  const matching = viewableImportRows();
  const lastPage = Math.max(0, Math.ceil(matching.length / importPageSize) - 1);
  preview.page = Math.min(lastPage, preview.page);
  const shown = matching.slice(preview.page * importPageSize, (preview.page + 1) * importPageSize);
  const selected = preview.rows.filter(importRowSelected).length;
  const accountLabels = [...new Set(preview.rows.filter(row => row.disposition !== 'skipped').map(row => row.accountLabel))];
  const mapped = accountLabels.filter(label => preview.accountMap.get(label)).length;
  return `<section class="import-review" aria-labelledby="import-review-title">
    <div class="import-review-heading">
      <div><h2 id="import-review-title" tabindex="-1">导入预览</h2>
      <p class="muted import-source-label">${preview.format}${preview.sheet ? ` · ${safe(preview.sheet)}` : ''} · ${safe(providerLabel(preview.provider))}</p>
      <p class="muted import-filename" title="${safe(preview.filename)}">${safe(preview.filename)}</p></div>
      <button type="button" class="text-button" data-action="focus-import-file">更换文件</button>
    </div>
    <div class="import-review-counts" role="group" aria-label="账单处理状态">
      ${Object.entries(importDispositions).filter(([key]) => counts[key] || ['ready', 'review'].includes(key))
      .map(([key, name]) => `<span data-disposition="${key}">${name} ${counts[key]}</span>`).join('')}
      ${preview.errors.length ? `<span data-disposition="conflict">解析错误 ${preview.errors.length}</span>` : ''}
    </div>
    ${preview.file.sheets.length > 1 ? `<label class="import-sheet">工作表<select data-import="sheet">
      ${options(preview.file.sheets.map((sheet, index) => ({id:String(index),name:sheet.name})), String(preview.sheetIndex))}</select></label>` : ''}
    ${preview.errors.length ? `<details class="import-errors"><summary>查看错误行</summary><ul>${preview.errors.map(error =>
      `<li>第 ${error.line} 行 · ${safe(error.message)}</li>`).join('')}</ul></details>` : ''}
    ${accountLabels.length ? `<fieldset class="import-mappings"><legend>支付方式映射</legend>
      <p class="muted import-mapping-status" aria-live="polite">已映射 ${mapped} / ${accountLabels.length} 个支付方式</p>
      <div class="import-map-fields">
      ${accountLabels.map(label => `<label>${safe(paymentLabel(label))}<select data-import="account" data-label="${safe(label)}">
      ${placeholder('', '选择账本账户')}${options(book().accounts, preview.accountMap.get(label))}</select></label>`).join('')}</div></fieldset>` : ''}
    <div class="import-toolbar">
      <h3 id="import-records-title" tabindex="-1">核对记录 <span class="muted">${matching.length} 条</span></h3>
      <label>筛选记录<select data-import="filter">${options([
        {id:'all',name:'全部'},{id:'selected',name:'已勾选'},
        ...Object.entries(importDispositions).map(([id, name]) => ({id,name})),
      ], preview.filter)}</select></label>
      <details class="import-bulk"><summary>批量操作</summary><div>
        <button type="button" class="text-button" data-action="select-import-ready">勾选所有可入账</button>
        <button type="button" class="text-button" data-action="clear-import-selection">取消勾选</button>
        <button type="button" class="text-button" data-action="close-import">清除预览</button>
      </div></details>
    </div>
    ${shown.length ? `<ul class="import-list list">${shown.map(renderImportRow).join('')}</ul>` : '<p class="empty">当前没有符合筛选的记录。</p>'}
    ${lastPage ? `<nav class="actions import-pagination" aria-label="预览分页"><button type="button" class="button" data-action="import-page" data-id="-1"${preview.page ? '' : ' disabled'}>上一页</button>
      <span>${preview.page + 1} / ${lastPage + 1}</span><button type="button" class="button" data-action="import-page" data-id="1"${preview.page < lastPage ? '' : ' disabled'}>下一页</button></nav>` : ''}
    <div class="import-action-dock">
      <strong id="import-selected" aria-live="polite">已勾选 ${selected} 行</strong>
      <button type="button" class="primary" data-action="review-import"${selected ? '' : ' disabled'}>核对所选记录</button>
    </div></section>`;
}

function importBatches() {
  const batches = new Map();
  for (const tx of [...book().transactions].reverse()) {
    for (const source of transactionSources(tx)) {
      if (!source.batchId) continue;
      if (!batches.has(source.batchId)) batches.set(source.batchId, { id: source.batchId, provider: source.provider, receipts: [] });
      const batch = batches.get(source.batchId);
      if (source.provider !== 'import-adjustment') batch.provider = source.provider;
      batch.receipts.push({ tx, source, added: source === tx.source });
    }
  }
  return batches;
}

function importBatchResults() {
  const batchesById = importBatches();
  const order = new Set([...book().operations].reverse().map(operation => operation.data.source?.batchId).filter(Boolean));
  const key = value => String(value ?? '').normalize('NFKC').trim().toLowerCase();
  const query = key(importHistoryQuery);
  const batches = [...order].map(id => batchesById.get(id)).filter(batch => batch
    && (!query || [batch.id, providerLabel(batch.provider)].some(value => key(value).includes(query))
      || batch.receipts.some(({ tx, source }) => [tx.date, tx.merchant, source.externalId, source.orderId,
        source.evidence?.date, source.evidence?.refundId].some(value => key(value).includes(query)))));
  if (!batches.length) return '<p class="empty">没有找到符合条件的批次。</p>';
  return `<ul class="list">${batches.slice(0, 20).map(batch => `<li>
    <button class="list-row" type="button" data-action="import-batch" data-id="${safe(batch.id)}">
    <span class="row-main"><strong>${safe(providerLabel(batch.provider))} · ${batch.receipts.length} 条记录</strong>
    <small>${safe(batch.receipts[0].source.evidence?.date ?? batch.receipts[0].tx.date)} · ${safe(batch.id)}</small></span>
    <span class="chevron">›</span></button></li>`).join('')}</ul>
    ${batches.length > 20 ? '<p class="muted">显示最近 20 个匹配批次，可按日期或单号缩小范围。</p>' : ''}`;
}

function importHistory() {
  if (!book().transactions.some(tx => transactionSources(tx).some(source => source.batchId))) return '';
  return settingsPanel('最近导入批次', `<label class="search-label">搜索导入批次
    <input id="import-history-search" type="search" maxlength="120" value="${safe(importHistoryQuery)}" placeholder="日期、商户、单号或批次 ID"></label>
    <div id="import-history-results">${importBatchResults()}</div>`);
}

const mappingKey = () => `ledger-import-mapping:${book().id}:${preview.provider}`;

function selectImportSheet(index) {
  const sheet = preview.file.sheets[index];
  const labels = [...new Set(sheet.rows.filter(row => !row.skipped).map(row => row.accountLabel))];
  if (labels.length > 100) throw new Error('此工作表的支付方式超过 100 种，请分批导出。');
  let previous;
  try {
    previous = new Map(JSON.parse(localStorage.getItem(mappingKey())) ?? []);
  } catch {
    previous = new Map();
  }
  const accounts = book().accounts;
  const accountMap = new Map();
  const key = value => value.normalize('NFKC').trim().toLowerCase();
  for (const label of labels) {
    const match = accounts.filter(account => key(account.name) === key(label));
    const cached = previous.get(label);
    if (labels.length === 1 && preview.preferredAccount) accountMap.set(label, preview.preferredAccount);
    else if (label && accounts.some(account => account.id === cached)) accountMap.set(label, cached);
    else if (label && match.length === 1) accountMap.set(label, match[0].id);
  }
  Object.assign(preview, { sheetIndex: index, accountMap, directions: {}, selections: {}, refundQueries: {}, filter: 'all', page: 0 });
  updateImportPreview();
}

function selectedStatementOperations() {
  const selections = {};
  for (const row of preview.rows.filter(importRowSelected)) {
    const choice = preview.selections[row.line] ?? {};
    const [mode, ref] = (choice.mode ?? '').split(/:(.*)/u);
    const [origin, original] = (choice.refund ?? '').split(/:(.*)/u);
    selections[row.line] = {
      include: true, categoryId: choice.category, toAccountId: choice.counter, feeCategoryId: choice['fee-category'],
      ...(mode === 'attach' ? { attachTo: ref } : {}),
      ...(mode === 'pair' ? { pairLine: Number(ref) } : {}),
      ...(mode === 'outside' ? { asKind: ref } : {}),
      ...(origin === 'tx' ? { linkedTransactionId: original } : {}),
      ...(origin === 'line' ? { linkedLine: Number(original) } : {}),
    };
  }
  const operations = planStatement(preview, selections);
  if (!operations.length) throw new Error('请选择可入账或可关联的记录。');
  return operations;
}

function reviewStatementOperations() {
  updateImportPreview();
  const operations = selectedStatementOperations();
  const verified = applyOperations(book(), operations);
  const { journalCount, evidenceCount, amounts } = summarizeStatementOperations(operations);
  const fees = operations.filter(operation => operation.data.source?.provider === 'import-adjustment')
    .reduce((total, operation) => total + BigInt(operation.data.amountMinor), 0n);
  const addedIds = new Set(operations.filter(operation => operation.type === 'transaction.add')
    .map(operation => operation.id));
  const accounts = new Map();
  for (const tx of verified.transactions.filter(tx => addedIds.has(tx.id))) {
    for (const { accountId, amountMinor } of tx.postings) {
      if (accountId.startsWith('@')) continue;
      accounts.set(accountId, (accounts.get(accountId) ?? 0n) + BigInt(amountMinor));
    }
  }
  preview.review = { sequence: record.sequence, operations, journalCount, evidenceCount };
  const balances = new Map(report(book()).balances.map(account => [account.accountId, BigInt(account.amountMinor)]));
  openDialog('确认导入', `<div class="import-confirm">
    <p>新增 ${journalCount} 笔流水，附加 ${evidenceCount} 条凭证。</p>
    <dl class="import-summary"><dt>收入</dt><dd>${money(amounts.income)}</dd>
    <dt>支出</dt><dd>${money(amounts.expense)}</dd><dt>退款</dt><dd>${money(amounts.refund)}</dd>
    <dt>内部转账</dt><dd>${money(amounts.transfer)}</dd>
    ${fees ? `<dt>其中手续费支出</dt><dd>${money(fees.toString())}</dd>` : ''}</dl>
    ${accounts.size ? `<h3>账户余额变动</h3><ul class="list import-confirm-accounts">${[...accounts].map(([id, amount]) => {
      const current = balances.get(id) ?? 0n;
      return `<li class="list-row"><span class="row-main"><strong>${safe(accountName(id))}</strong>
        <small>当前 ${money(current.toString())} → 导入后 ${money((current + amount).toString())}</small></span>
        <strong class="${amount > 0n ? 'income' : ''}">${amount > 0n ? '+' : ''}${money(amount.toString())}</strong></li>`;
    }).join('')}</ul>` : ''}
    <form data-form="commit-import" class="actions import-confirm-actions"><button type="button" class="button" data-action="close">返回核对</button>
    <button class="primary">确认写入账本</button></form></div>`);
}

function showImportBatch(id, pageIndex = 0) {
  const batch = importBatches().get(id);
  if (!batch) throw new Error('找不到该导入批次。');
  const newCount = batch.receipts.filter(receipt => receipt.added).length;
  const reversed = new Set(book().transactions.filter(tx => tx.kind === 'reversal').map(tx => tx.linkedTransactionId));
  const active = batch.receipts.filter(receipt => receipt.added && !reversed.has(receipt.tx.id)).length;
  const pageCount = Math.ceil(batch.receipts.length / importPageSize);
  const shown = batch.receipts.slice(pageIndex * importPageSize, (pageIndex + 1) * importPageSize);
  openDialog('导入批次', `<p>${safe(providerLabel(batch.provider))} · 新增 ${newCount} 笔 · 附加 ${batch.receipts.length - newCount} 条</p>
    <ul class="list">${shown.map(({ tx, source, added }) =>
      `<li><button class="list-row" type="button" data-action="detail" data-id="${safe(tx.id)}">
      <span class="row-main"><strong>${safe(tx.merchant || labels[tx.kind])}</strong>
      <small>${source.provider === 'import-adjustment' ? '人工确认手续费' : added ? '新增' : '附加凭证'}${reversed.has(tx.id) ? ' · 已冲正' : ''} · ${safe(source.evidence?.sheet ?? '')} 第 ${safe(source.evidence?.line ?? '？')} 行</small></span>
      <strong>${money(source.evidence?.amountMinor ?? tx.amountMinor)}</strong><span class="chevron">›</span></button></li>`).join('')}</ul>
    ${pageCount > 1 ? `<div class="actions">
      <button type="button" class="button" data-action="import-batch" data-id="${safe(id)}" data-page="${pageIndex - 1}"${pageIndex ? '' : ' disabled'}>上一页</button>
      <span>${pageIndex + 1} / ${pageCount}</span>
      <button type="button" class="button" data-action="import-batch" data-id="${safe(id)}" data-page="${pageIndex + 1}"${pageIndex + 1 < pageCount ? '' : ' disabled'}>下一页</button>
    </div>` : ''}
    ${active ? `<div class="actions"><button type="button" class="button" data-action="reverse-import" data-id="${safe(batch.id)}">冲正本批新增流水</button></div>` : ''}`);
  dialog.scrollTop = 0;
}

function showImportReversal(id) {
  openDialog('冲正导入批次', `<p>按所选日期写入反向分录。该批次的原流水、来源编号和去重记录均会保留。</p>
    <p class="muted">通过此批次附加凭证的既有流水保留账务金额。存在其他批次的有效关联退款时，先核对并处理退款。</p>
    <form data-form="reverse-import" class="form-grid">
      <input type="hidden" name="id" value="${safe(id)}">
      <label>冲正日期<input type="date" required name="date" value="${localDay()}"></label>
      <button class="primary">确认冲正</button>
    </form>`);
}

function focusImportHeading(id) {
  const heading = document.getElementById(id);
  heading?.focus({ preventScroll: true });
  heading?.scrollIntoView({ block: 'start' });
}

function redrawImport(field) {
  const scrollTop = window.scrollY;
  const controlTop = field?.getBoundingClientRect().top;
  const { import: control, line, label } = field?.dataset ?? {};
  renderImport();
  const refreshed = control && [...main.querySelectorAll('[data-import]')].find(element =>
    element.dataset.import === control && element.dataset.line === line && element.dataset.label === label);
  window.scrollTo(0, scrollTop);
  if (refreshed) {
    window.scrollBy(0, refreshed.getBoundingClientRect().top - controlTop);
    refreshed.focus({ preventScroll: true });
  }
}

function changeImport(field) {
  const { import: control, line, label } = field.dataset;
  preview.review = null;
  if (control === 'sheet') selectImportSheet(Number(field.value));
  else if (control === 'filter') {
    preview.filter = field.value;
    preview.page = 0;
  } else if (control === 'account') {
    preview.accountMap.set(label, field.value);
    // Matches depend on the funding account. Leave rows selected but recheck changed suggestions.
    const rows = new Set(preview.rows.filter(row => row.accountLabel === label).map(row => row.line));
    for (const [key, item] of Object.entries(preview.selections)) {
      if (rows.has(Number(key)) || item.mode?.startsWith('pair:') || item.refund) {
        if (item.mode || item.refund || item.counter) item.include = false;
        delete item.mode;
        delete item.refund;
        delete item.counter;
        delete item['fee-category'];
      }
    }
    updateImportPreview();
  } else {
    const row = previewRow(line);
    if (!row) return;
    const choice = preview.selections[line] ??= {};
    if (control === 'include') choice.include = field.checked;
    if (control === 'category' || control === 'fee-category') {
      choice[control] = field.value;
      return;
    }
    if (control === 'counter') choice.counter = field.value;
    if (control === 'direction') {
      preview.directions[line] = field.value;
      updateImportPreview();
    }
    if (control === 'refund') {
      choice.refund = field.value;
      if (field.value) choice.include = true;
      if (field.value.startsWith('line:')) {
        const linked = field.value.slice(5);
        const parentChoice = preview.selections[linked] ??= {};
        parentChoice.include = true;
      }
    }
    if (control === 'mode') {
      if (choice.mode?.startsWith('outside:') || field.value.startsWith('outside:')) delete choice.category;
      if (choice.mode !== field.value) delete choice['fee-category'];
      choice.mode = field.value;
      if (field.value) choice.include = true;
      if (field.value.startsWith('pair:')) {
        const counterpart = field.value.slice(5);
        const otherChoice = preview.selections[counterpart] ??= {};
        otherChoice.include = false;
        delete otherChoice.mode;
      }
    }
  }
  redrawImport(field);
}

function settingsPanel(title, content) {
  return `<section class="panel"><div class="section-head"><h2>${title}</h2></div>${content}</section>`;
}

function themeSettings() {
  return settingsPanel('外观', `<fieldset class="theme-picker"><legend>配色主题</legend>
    <div class="theme-choices">${Object.entries(themes).map(([key, name]) => `<label class="theme-choice">
      <input type="radio" name="ledger-theme" value="${key}"${theme.palette === key ? ' checked' : ''}>
      <span class="theme-swatches" data-palette="${key}" aria-hidden="true"><i></i><i></i><i></i></span>
      <span>${name}</span></label>`).join('')}</div>
    <div class="custom-accent"><label for="theme-accent">自定义主题色</label>
      <span><input id="theme-accent" type="color" value="${theme.accent}" aria-describedby="theme-hex">
      <code id="theme-hex">${theme.accent.toUpperCase()}</code></span></div>
  </fieldset>`);
}

function renderSettings() {
  const workspace = book();
  const metadata = `<p class="muted">账本 ID <code>${safe(workspace.id)}</code><br>
    ${record.connected ? `服务器版本 ${record.serverVersion} · ${record.pending.length} 条本地待同步操作` : '当前数据保存在此浏览器。'}</p>`;
  const local = settingsPanel('账本与备份', `${metadata}
    <div class="actions"><button class="button" type="button" data-action="new-workspace">新建账本</button>
    <button class="button" type="button" data-action="export">下载 JSON 备份</button></div>
    <form data-form="restore" class="form-grid"><label class="wide">从 JSON 备份创建账本副本<input name="file" type="file" accept=".json,application/json" required></label>
      <div><button class="button">恢复为副本</button></div></form>`);
  const categories = settingsPanel('分类', `<form data-form="category" class="form-grid">
    <label>分类名<input name="name" required maxlength="80"></label><label>方向<select name="direction"><option value="expense">支出</option><option value="income">收入</option></select></label>
    <label class="wide">上级分类<select name="parentId">${placeholder('', '无（一级分类）')}${categoryOptions('expense')}</select></label>
    <div class="wide"><button class="button">添加分类</button></div></form>
    <details><summary>管理 ${workspace.categories.length} 个分类</summary><ul class="list">${workspace.categories.map(item =>
      `<li><button type="button" class="list-row" data-action="edit-category" data-id="${safe(item.id)}">
      <span class="row-main">${safe(categoryPath(item.id))}</span><small>${labels[item.direction]}${item.archived ? ' · 已归档' : ''}</small><span class="chevron">›</span></button></li>`).join('')}</ul></details>`);
  const organization = settingsPanel('标签与事项', `
    <form data-form="tag" class="form-grid"><label>标签名称<input name="name" required maxlength="80"></label><button class="button">添加标签</button></form>
    <p class="muted">${workspace.tags.map(tag => safe(tag.name)).join(' · ') || '暂无标签'}</p>
    <form data-form="project" class="form-grid"><label>事项名称<input name="name" required maxlength="80"></label><button class="button">添加事项</button></form>
    <p class="muted">${workspace.projects.map(project => safe(project.name)).join(' · ') || '暂无事项'}</p>`);
  const rules = settingsPanel('自动分类规则', `<form data-form="rule" class="form-grid">
    <label>方向<select name="direction"><option value="expense">支出</option><option value="income">收入</option></select></label>
    <label>归入分类<select name="categoryId" required>${categoryOptions('expense')}</select></label>
    <label>匹配字段<select name="field"><option value="merchant">商户</option><option value="description">账单描述</option></select></label>
    <label>匹配方式<select name="match"><option value="contains">包含</option><option value="equals">完全匹配</option></select></label>
    <label>关键词<input name="text" required maxlength="120"></label><label>优先级<input name="priority" type="number" value="0" min="0" max="100"></label>
    <div class="wide"><button class="button">添加规则</button></div></form>
    ${workspace.rules.length ? `<ul class="list">${workspace.rules.map(rule =>
      `<li class="list-row"><span class="row-main">${safe(rule.text)}</span><small>${safe(categoryPath(rule.categoryId))}</small></li>`).join('')}</ul>` : ''}`);
  const sync = record.demo ? settingsPanel('演示数据', '<p>合成账本仅供本机试用，请切回个人账本后同步。</p>') : settingsPanel('服务器同步', `<form data-form="join" class="form-grid">
    <label class="wide">服务器账本 ID<input name="id" required value="${safe(workspace.id)}" maxlength="120"></label>
    <label class="wide">同步令牌<input name="token" type="password" required autocomplete="off"></label>
    <p class="muted wide">令牌仅保存在本页面内存。请输入本服务器发放的 Owner、Editor 或 Viewer 令牌。</p>
    <div class="wide actions"><button class="button">连接账本</button>
    <button class="primary" type="button" data-action="sync"${tokens.has(workspace.id) ? '' : ' disabled'}>立即同步</button>
    ${record.pending.length && tokens.has(workspace.id) ? '<button class="button" type="button" data-action="merge">合并服务器改动</button>' : ''}
    ${tokens.has(workspace.id) ? '<button class="button" type="button" data-action="brief-grants">月报授权</button>' : ''}</div>
    </form>`);
  main.innerHTML = `${heading('账本设置')}<div class="settings-grid">${themeSettings()}${local}${organization}${categories}${rules}${sync}</div>`;
}

function render() {
  if (!record) return;
  const company = isCompany();
  selector.disabled = busy;
  workspaceShortcut.disabled = busy;
  workspaceShortcut.textContent = company ? '个人账本' : '公司账本';
  document.querySelector('#personal-nav .nav-book').disabled = false;
  document.querySelector('#personal-nav').hidden = company;
  document.querySelector('#company-nav').hidden = !company;
  const ledgerOptions = companyType => options(workspacesByType(companyType)
    .map(item => ({ id: item.id, name: item.snapshot.name })), record.id);
  selector.innerHTML = `<optgroup label="个人账本">${ledgerOptions(false)}</optgroup>
    <optgroup label="公司账本">${ledgerOptions(true)}${placeholder('@new-company', '＋ 新建公司账本')}</optgroup>`;
  document.querySelector('#connection').textContent = company ? '本机公司账本' : record.demo ? '个人合成演示'
    : record.connected ? '已配置同步' : offlineReady ? '可离线使用' : '本地账本';
  document.querySelector('.brand').href = company ? '#company-overview' : '#overview';
  document.querySelector('.brand').setAttribute('aria-label', company ? '账有据公司工作台' : '账有据总览');
  document.querySelector('.header-settings').href = company ? '#company-settings' : '#settings';
  const current = page();
  if (current !== 'assistant') assistant.reset();
  if (current !== 'watch') watch.reset();
  document.querySelectorAll('.nav a, .header-settings').forEach(link => {
    if (link.hash === `#${current}`) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  if (company) {
    main.innerHTML = companyUi.render(current) + (current === 'company-settings' ? themeSettings() : '');
    lockPeriodInput();
    return;
  }
  ({overview: renderOverview, transactions: renderTransactions, reports: renderReports, accounts: renderAccounts,
    import: renderImport, settings: renderSettings, assistant: assistant.render, watch: watch.render})[current]();
}

function openDialog(title, content) {
  dialog.innerHTML = `<div class="dialog-head"><h2 id="dialog-title">${safe(title)}</h2><button type="button" class="button close" data-action="close" aria-label="关闭">×</button></div>${content}`;
  if (!dialog.open) dialog.showModal();
}

function openCompanyCreation() {
  openDialog('新建公司账本', companyUi.createForm());
}

function transferAccountOptions(start, selected) {
  return placeholder('', '选择转入账户') + options(book().accounts.filter(account => account.id !== start), selected);
}

function bookingFields(kind, stored = {}) {
  const accountId = stored.accountId || book().accounts[0].id;
  const accountOptions = options(book().accounts, accountId);
  const splits = Array.from({ length: splitCount }, (_, index) => {
    const number = index + 1;
    const saved = stored.kind === kind ? stored[`category-${number}`] : null;
    const selected = saved && isActiveCategory(book().categories, saved, kind) ? saved : `${kind}-uncategorized`;
    return `<div class="split form-grid"><label>分类 ${number}<select name="category-${number}">${categoryOptions(kind, selected)}</select></label>
      ${splitCount > 1 ? `<label>分摊金额 ${number}<input name="amount-${number}" inputmode="decimal" required value="${safe(stored[`amount-${number}`])}"></label>` : ''}</div>`;
  }).join('');
  return `<fieldset class="booking-kinds wide"><legend class="visually-hidden">类型</legend>
      ${['expense', 'income', 'transfer'].map(value => `<label><input type="radio" name="kind" value="${value}"${kind === value ? ' checked' : ''}>
      <span>${labels[value]}</span></label>`).join('')}</fieldset>
    <label class="wide booking-amount">金额（元）<input name="amount" inputmode="decimal" required placeholder="0.00" value="${safe(stored.amount)}"></label>
    <label>${kind === 'transfer' ? '转出账户' : '账户'}<select name="accountId">${accountOptions}</select></label>
    ${kind === 'transfer' ? `<label>转入账户<select name="toAccountId" required>${transferAccountOptions(accountId, stored.toAccountId)}</select></label>`
      : `<label>日期<input name="date" type="date" required value="${safe(stored.date || localDay())}"></label>`}
    ${kind === 'transfer' ? `<label>日期<input name="date" type="date" required value="${safe(stored.date || localDay())}"></label>`
      : `<div class="wide booking-splits"><div class="split-head"><button class="text-button" type="button" data-action="split"${splitCount >= 20 ? ' disabled' : ''}>＋ 增加一项</button>
        ${splitCount > 1 ? '<button class="text-button" type="button" data-action="remove-split">移除末项</button>' : ''}</div>${splits}</div>`}
    <label class="${kind === 'transfer' ? '' : 'wide'}">商户<input name="merchant" maxlength="120" value="${safe(stored.merchant)}"></label>
    <button type="button" class="text-button wide" data-action="suggest-category" hidden></button>
    ${kind === 'transfer' && book().accounts.length < 2 ? '<p class="muted wide">转账需要两个账户。可在「账户」中先添加一个。</p>' : ''}
    <details class="wide book-options"${stored.optionsOpen ? ' open' : ''}><summary>事项、标签与备注</summary><div class="form-grid">
      <label class="wide">事项<select name="projectId">${placeholder('', '无')}${options(book().projects, stored.projectId)}</select></label>
      ${kind === 'income' ? `<label class="check wide"><input type="checkbox" name="projectFunding"${stored.projectFunding ? ' checked' : ''}>计为该事项的专项支持</label>` : ''}
      ${book().tags.length ? `<fieldset class="wide"><legend>标签</legend><div class="tags">${book().tags.map(tag =>
        `<label class="check"><input type="checkbox" name="tagIds" value="${safe(tag.id)}"${stored.tagIds?.includes(tag.id) ? ' checked' : ''}>${safe(tag.name)}</label>`).join('')}</div></fieldset>` : ''}
      <label class="wide">备注<input name="note" maxlength="500" value="${safe(stored.note)}"></label>
    </div></details>
    <div class="wide booking-save"><button class="primary">保存交易</button></div>`;
}

function bookingDialog(stored = {}) {
  splitCount = 1;
  activeKind = stored.kind || 'expense';
  openDialog('记一笔', `<form data-form="book" class="form-grid booking-form">${bookingFields(activeKind, stored)}</form>`);
  suggestBooking(dialog.querySelector('form'));
}

function suggestBooking(form) {
  const button = form.querySelector('[data-action="suggest-category"]');
  button.hidden = true;
  if (splitCount !== 1 || activeKind === 'transfer' || !form.elements.merchant.value.trim()) return;
  const pick = createClassificationAdvisor(book(), undefined, record.preferences?.memory)({
    kind: activeKind, merchant: form.elements.merchant.value, description: form.elements.note.value,
  });
  if (!pick || pick.source === 'unresolved' || pick.categoryId === form.elements['category-1'].value) return;
  button.dataset.id = pick.categoryId;
  button.textContent = pick.reason + ' · 改用' + categoryPath(pick.categoryId);
  button.hidden = false;
}

function sourceDetails(source) {
  const evidence = source.evidence ?? {};
  const clock = [evidence.date, evidence.time].filter(Boolean).join(' ');
  const direction = evidence.direction === 'incoming' ? '转入或收入' : evidence.direction === 'outgoing' ? '转出或支出' : '';
  const facts = [clock, direction, evidence.accountLabel, evidence.counterparty,
    evidence.amountMinor ? money(evidence.amountMinor) : '', evidence.status].filter(Boolean);
  const position = [source.batchId ? `批次 ${source.batchId}` : '', evidence.sheet,
    evidence.line ? `第 ${evidence.line} 行` : ''].filter(Boolean);
  return `<dt>导入来源</dt><dd>${safe(providerLabel(source.provider))} · ${safe(source.externalId)}
    ${position.length ? `<br><span>${safe(position.join(' · '))}</span>` : ''}
    ${facts.length ? `<br><span>${safe(facts.join(' · '))}</span>` : ''}
    ${source.orderId ? `<br>商家订单号 ${safe(source.orderId)}` : ''}
    ${evidence.originalOrderId ? `<br>原单编号 ${safe(evidence.originalOrderId)}` : ''}
    ${evidence.refundId ? `<br>退款编号 ${safe(evidence.refundId)}` : ''}</dd>`;
}

function transactionDetail(id) {
  const tx = book().transactions.find(item => item.id === id);
  if (!tx) throw new Error('交易已不可用。');
  openDialog(labels[tx.kind], `<h3 class="detail-amount">${money(tx.amountMinor)}</h3>
    <dl><dt>日期</dt><dd>${safe(tx.date)}</dd><dt>账户</dt><dd>${safe(accountName(tx.accountId))}${tx.toAccountId ? ` → ${safe(accountName(tx.toAccountId))}` : ''}</dd>
      ${tx.merchant ? `<dt>商户</dt><dd>${safe(tx.merchant)}</dd>` : ''}${tx.note ? `<dt>备注</dt><dd>${safe(tx.note)}</dd>` : ''}
      ${tx.projectId ? `<dt>事项</dt><dd>${safe(book().projects.find(item => item.id === tx.projectId)?.name)}${tx.projectFunding ? ' · 专项支持' : ''}</dd>` : ''}
      ${tx.tagIds?.length ? `<dt>标签</dt><dd>${tx.tagIds.map(tagId => safe(book().tags.find(item => item.id === tagId)?.name)).join(' · ')}</dd>` : ''}
      ${transactionSources(tx).map(sourceDetails).join('')}
      ${tx.linkedTransactionId ? `<dt>关联交易</dt><dd><button type="button" class="text-button" data-action="detail" data-id="${safe(tx.linkedTransactionId)}">查看原交易</button></dd>` : ''}
    </dl>
    ${tx.splits.length ? `<h3>分类分摊</h3><ul class="list">${tx.splits.map(split =>
      `<li class="list-row"><span class="row-main">${safe(categoryPath(split.categoryId))}</span><strong>${money(split.amountMinor)}</strong></li>`).join('')}</ul>` : ''}
    ${assistant.classificationHistory(tx)}
    <details><summary>双边分录</summary><ul class="list">${tx.postings.map(posting => `<li class="list-row"><span class="row-main">${safe(accountName(posting.accountId))}</span><strong>${money(posting.amountMinor)}</strong></li>`).join('')}</ul></details>
    <div class="actions">${tx.kind === 'expense' ? `<button type="button" class="button" data-action="correction" data-kind="refund" data-id="${safe(tx.id)}">登记退款</button>` : ''}
      ${tx.kind !== 'reversal' ? `<button type="button" class="button" data-action="correction" data-kind="reversal" data-id="${safe(tx.id)}">登记冲正</button>` : ''}</div>`);
}

function drilldown(title, details) {
  const byId = new Map(book().transactions.map(tx => [tx.id, tx]));
  openDialog(title, details.length ? `<ul class="list">${details.map(item => {
    const tx = byId.get(item.transactionId);
    if (!tx) return '';
    return `<li><button type="button" class="list-row" data-action="detail" data-id="${safe(tx.id)}">
      <span class="row-main">${safe(tx.date)} · ${safe(tx.merchant || labels[tx.kind])}</span><strong>${money(item.amountMinor ?? tx.amountMinor)}</strong>
      <span class="chevron">›</span></button></li>`;
  }).join('')}</ul>` : '<p class="empty">暂无明细。</p>');
}

async function refreshRecords(id) {
  records = await listDeviceWorkspaces(device);
  if (record?.id !== id) {
    assistant.reset();
    watch.reset();
  }
  record = records.find(item => item.id === id) ?? records[0];
  localStorage.setItem(activeWorkspaceKey, record.id);
  sessionStorage.setItem(activeWorkspaceKey, record.id);
}

function lockPeriodInput() {
  const period = document.querySelector('#company-period');
  if (period) period.disabled = busy;
}

function setBusy(value) {
  busy = value;
  selector.disabled = busy || !record;
  workspaceShortcut.disabled = selector.disabled;
  lockPeriodInput();
}

async function switchWorkspace(selectedId) {
  const wasCompany = isCompany();
  setBusy(true);
  try {
    await refreshRecords(selectedId);
    if (wasCompany !== isCompany()) history.replaceState(null, '', isCompany() ? '#company-overview' : '#overview');
    preview = null;
    importHistoryQuery = '';
    reportFilters = {};
    resetTransactionView();
    if (dialog.open) dialog.close();
    render();
  } catch (error) {
    selector.value = record.id;
    status(error.message, true);
  } finally {
    setBusy(false);
  }
}

async function openOtherWorkspaces() {
  const showCompany = !isCompany();
  setBusy(true);
  try {
    records = await listDeviceWorkspaces(device);
    const choices = workspacesByType(showCompany);
    if (choices.length === 1) {
      await switchWorkspace(choices[0].id);
    } else if (choices.length === 0 && showCompany) {
      openCompanyCreation();
    } else {
      const buttons = choices.map(item => `<button type="button" class="button" data-action="workspace-choice"
        data-id="${safe(item.id)}">${safe(item.snapshot.name)}</button>`);
      if (showCompany) buttons.push('<button type="button" class="primary" data-action="workspace-company-create">新建公司账本</button>');
      openDialog(showCompany ? '公司账本' : '个人账本', `<div class="workspace-choices">${buttons.join('')}</div>`);
    }
  } finally {
    setBusy(false);
  }
}

async function saveOps(operations) {
  if (isCompany()) throw new Error('请选择个人账本。');
  if (!operations.length) throw new Error('请选择要入账的记录。');
  const { id, sequence } = record;
  await writeDeviceWorkspace(device, id, sequence, item => applyDeviceOperations(item, operations));
  await refreshRecords(id);
}

async function updateCompanyRecord(change) {
  if (!isCompany()) throw new Error('请选择公司账本。');
  const { id, sequence } = record;
  await writeDeviceWorkspace(device, id, sequence, item => {
    if (item?.snapshot.kind !== 'company') throw new Error('请选择公司账本。');
    return change(item);
  });
  await refreshRecords(id);
}

async function updatePreferences(key, value) {
  if (busy || isCompany() || !['watch', 'memory'].includes(key)) throw new Error('当前无法保存设置，请稍后重试。');
  const { id, sequence } = record;
  setBusy(true);
  try {
    await writeDeviceWorkspace(device, id, sequence, item => ({
      ...item, preferences: devicePreferences(item.snapshot, { ...item.preferences, [key]: value }),
    }));
    await refreshRecords(id);
    if (preview && key === 'memory') updateImportPreview();
  } finally {
    setBusy(false);
  }
}

const companyUi = createCompanyUi({ getRecord: () => record, update: updateCompanyRecord, openDialog, money, safe, localDay,
  restoreBackup: backup => activateCompany(readCompanyBackup(backup, randomId())) });
const batch = createBatchView({ getRecord: () => record, dialog, openDialog, safe, money, categoryOptions,
  localDay, saveOps, isBusy: () => busy });
const assistant = createAssistantView({ root: main, getRecord: () => record, money, safe, localDay, categoryPath,
  categoryOptions, accountName, labels, dialog, openDialog, saveOps, nativeApp, isBusy: () => busy, status,
  updatePreferences, bookingDialog, startBatch: batch.start,
  openWatch: month => { watch.selectPeriod(month); location.hash = '#watch'; } });
const watch = createWatchView({ root: main, getRecord: () => record, money, safe, localDay, categoryPath,
  categoryOptions, dialog, openDialog, isBusy: () => busy, status, updatePreferences });

async function activateCompany(fresh, route = '#company-overview') {
  await writeDeviceWorkspace(device, fresh.snapshot.id, null, () => fresh);
  await refreshRecords(fresh.snapshot.id);
  preview = null;
  history.replaceState(null, '', route);
}

async function requestSync(id, token, data) {
  const response = await fetch(`/v1/workspaces/${encodeURIComponent(id)}/sync`, {
    method: data ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${token}`, ...(data ? { 'Content-Type': 'application/json' } : {}) },
    body: data ? JSON.stringify(data) : undefined,
    cache: 'no-store',
  });
  if (response.status === 409) {
    const details = await response.json();
    if (details.code === 'version_conflict') throw new Error('服务器账本已更新。本地操作已保留，请先合并服务器改动。');
    throw new Error(`同步遇到冲突，本地操作已保留。${details.error ?? ''}`);
  }
  if (!response.ok) throw new Error(`同步失败（HTTP ${response.status}），请检查账本 ID、权限或令牌是否已撤销。`);
  const result = await response.json();
  const snapshot = validateWorkspace(result.snapshot);
  if (snapshot.id !== id || snapshot.revision !== result.version) throw new Error('服务器响应与账本版本不一致。');
  return { snapshot, version: result.version };
}

async function joinWorkspace(id, token) {
  if (records.some(item => item.id === id && item.demo)) throw new Error('演示账本不能连接服务器。');
  if (records.some(item => item.id === id && item.snapshot.kind === 'company')) {
    throw new Error('公司账本使用独立的本机存储。');
  }
  const remote = await requestSync(id, token);
  const existing = records.find(item => item.id === id);
  if (existing?.restored) throw new Error('备份副本用于本地恢复。同步请连接服务器已存在的账本。');
  await writeDeviceWorkspace(device, id, existing?.sequence ?? null, item => {
    if (item) checkDeviceRemoteHistory(item, remote);
    if (item?.pending.length) {
      if (!item.connected && remote.version !== 0) throw new Error('本地账本和服务器都有数据，请先备份本地账本。');
      return { ...item, connected: true };
    }
    return { ...item, snapshot: remote.snapshot, pending: [], serverVersion: remote.version, connected: true };
  });
  tokens.set(id, token);
  await refreshRecords(id);
  preview = null;
  reportFilters = {};
  resetTransactionView();
}

async function mergeWorkspace() {
  const { id, sequence } = record;
  const remote = await requestSync(id, tokens.get(id));
  await writeDeviceWorkspace(device, id, sequence, item => mergeDeviceOperations(item, remote));
  await refreshRecords(id);
}

async function syncWorkspace() {
  const id = record.id;
  const token = tokens.get(id);
  if (!token) throw new Error('请重新输入同步令牌。');
  if (!record.pending.length) {
    const remote = await requestSync(id, token);
    await writeDeviceWorkspace(device, id, record.sequence, item => mergeDeviceOperations(item, remote));
  }
  while (record.pending.length) {
    const response = await requestSync(id, token, planDeviceSyncBatch(record));
    await writeDeviceWorkspace(device, id, record.sequence, item => mergeDeviceOperations(item, response));
    await refreshRecords(id);
  }
  await refreshRecords(id);
}

function exportBackup() {
  const backup = isCompany() ? createCompanyBackup(record) : createBackup(record);
  return exportJson(backup, `${isCompany() ? 'Ledger-Company' : 'Ledger'}-${localDay()}.ledger.json`);
}

const trimData = data => Object.fromEntries([...data].map(([key, value]) => [key,
  typeof value === 'string' ? value.trim() : value]));

async function formAction(form, fields, data) {
  if (form.dataset.form === 'company-create') {
    const { name, creditCode, region, startDate, vatStatus, vatPeriod, accountingStandard } = data;
    await activateCompany(newCompanyDevice({ id: randomId(), name, profile: { creditCode, region, startDate,
      vatStatus, vatPeriod, accountingStandard, confirmed: fields.has('confirmed') } }));
    return '公司账本已创建。';
  }
  if (form.dataset.form.startsWith('company-')) {
    if (!isCompany()) throw new Error('请选择公司账本。');
    return companyUi.submit(form, fields, data);
  }
  switch (form.dataset.form) {
    case 'assistant-confirm': return assistant.confirm(form);
    case 'batch-confirm': return batch.confirm(form);
    case 'book': {
      const amountMinor = parseMinor(data.amount);
      const splits = data.kind !== 'transfer' ? Array.from({ length: splitCount }, (_, index) => ({
        categoryId: data[`category-${index + 1}`],
        amountMinor: splitCount === 1 ? amountMinor : parseMinor(data[`amount-${index + 1}`]),
      })) : undefined;
      const { date, kind, accountId, toAccountId, merchant, note, projectId } = data;
      await saveOps([newOp('transaction.add', {
        date, kind, amountMinor, accountId, merchant, note, splits, toAccountId, projectId: projectId || undefined,
        projectFunding: fields.has('projectFunding') || undefined,
        tagIds: fields.getAll('tagIds'),
      })]);
      break;
    }
    case 'opening':
      await saveOps([newOp('transaction.add', { kind: 'opening', date: data.date, accountId: data.id,
        amountMinor: parseMinor(data.amount), balanceDirection: data.balanceDirection })]);
      break;
    case 'correction': {
      const tx = book().transactions.find(item => item.id === data.id);
      await saveOps([newOp('transaction.add', {
        kind: data.kind, date: data.date, accountId: tx.accountId, linkedTransactionId: tx.id,
        amountMinor: data.kind === 'refund' ? parseMinor(data.amount) : tx.amountMinor, note: data.note,
      })]);
      break;
    }
    case 'report':
      if (data.from && data.to && data.from > data.to) throw new Error('起始日期应早于或等于截止日期。');
      reportFilters = { from: data.from || undefined, to: data.to || undefined, direction: data.direction, preset: 'custom' };
      return '';
    case 'transaction-filter':
      if (data.from && data.to && data.from > data.to) throw new Error('起始日期应早于或等于截止日期。');
      transactionFilters = { from: data.from, to: data.to, accountId: data.accountId, kind: data.kind };
      transactionPage = 0;
      return '';
    case 'preview': {
      if (data.file.size > MAX_IMPORT_BYTES) throw new Error('请选择 4 MiB 以内的 CSV 或 XLSX。');
      const file = await readStatementFile({ provider: data.provider, filename: data.file.name, bytes: await data.file.arrayBuffer() });
      const earlierPreview = preview;
      preview = { provider: data.provider, file, filename: data.file.name, preferredAccount: data.accountId, batchId: randomId(), review: null };
      try {
        selectImportSheet(0);
      } catch (error) {
        preview = earlierPreview;
        throw error;
      }
      return '预览已生成，请核对分类、账户和待复核记录。';
    }
    case 'commit-import': {
      const review = preview?.review;
      if (!review || review.sequence !== record.sequence) throw new Error('账本已更新，请重新核对所选记录。');
      const preferenceKey = mappingKey();
      const mappings = JSON.stringify([...preview.accountMap].filter(([label, account]) => label && account));
      await saveOps(review.operations);
      try {
        localStorage.setItem(preferenceKey, mappings);
      } catch {
        // The ledger is saved independently of optional import preference storage.
      }
      preview = null;
      return review.evidenceCount ? `已新增 ${review.journalCount} 条流水，附加 ${review.evidenceCount} 条凭证。` : `已确认 ${review.journalCount} 条流水。`;
    }
    case 'refund-search': {
      const row = previewRow(data.line);
      if (!row || row.kind !== 'refund') throw new Error('找不到该退款预览行。');
      preview.refundQueries[row.line] = data.query;
      updateImportPreview();
      const picks = previewRow(row.line).refundCandidates ?? [];
      const choice = preview.selections[row.line];
      if (choice?.refund && !picks.some(item => choice.refund === (item.line ? `line:${item.line}` : `tx:${item.transactionId}`))) {
        delete choice.refund;
        choice.include = false;
      }
      return '';
    }
    case 'reverse-import': {
      const operations = planImportedBatchReversal(book(), { batchId: data.id, date: data.date, operationPrefix: randomId() });
      if (!operations.length) throw new Error('该批次没有可冲正的新增流水。');
      await saveOps(operations);
      if (preview) updateImportPreview();
      return `已冲正 ${operations.length} 笔流水。`;
    }
    case 'category':
      await saveOps([newOp('category.add', { name: data.name, direction: data.direction, parentId: data.parentId || null })]);
      break;
    case 'edit-category':
      await saveOps([newOp('category.update', { id: data.id, name: data.name, parentId: data.parentId || null, archived: fields.has('archived') })]);
      break;
    case 'account':
      await saveOps([newOp('account.add', { name: data.name, kind: data.kind })]);
      break;
    case 'tag':
    case 'project':
      await saveOps([newOp(`${form.dataset.form}.add`, { name: data.name })]);
      break;
    case 'rule':
      await saveOps([newOp('rule.add', { ...data, priority: Number(data.priority || 0) })]);
      break;
    case 'new-workspace': {
      const fresh = newDeviceWorkspace(data.name);
      await writeDeviceWorkspace(device, fresh.snapshot.id, null, () => fresh);
      await refreshRecords(fresh.snapshot.id);
      preview = null;
      reportFilters = {};
      resetTransactionView();
      break;
    }
    case 'restore': {
      if (data.file.size > 32 * 1024 * 1024) throw new Error('备份超过 32 MiB。');
      const original = await data.file.text();
      const decoded = JSON.parse(original);
      if (decoded?.format === 'ledger-company') {
        await activateCompany(readCompanyBackup(decoded, randomId()));
        return '公司账本备份已恢复为独立副本。';
      }
      const snapshot = readBackup(original);
      const copy = { ...snapshot, id: randomId() };
      validateWorkspace(copy);
      const switchingFromCompany = isCompany();
      const preferences = devicePreferences(copy, decoded.preferences);
      await writeDeviceWorkspace(device, copy.id, null, () => ({ snapshot: copy, preferences, demo: decoded.demo === true,
        pending: [], serverVersion: 0, connected: false, restored: true }));
      await refreshRecords(copy.id);
      if (switchingFromCompany) history.replaceState(null, '', '#overview');
      preview = null;
      reportFilters = {};
      resetTransactionView();
      return '已恢复为独立账本副本。';
    }
    case 'join':
      await joinWorkspace(data.id, data.token);
      return '服务器账本已连接。';
    default:
      return '';
  }
  return '已保存。';
}

document.addEventListener('submit', async event => {
  const { target: form } = event;
  if (!form.matches('form[data-form]')) return;
  event.preventDefault();
  if (busy) return;
  setBusy(true);
  const submitter = event.submitter;
  if (submitter) submitter.disabled = true;
  try {
    const fields = new FormData(form);
    const message = await formAction(form, fields, trimData(fields));
    if (message?.preserveForm) return;
    if (dialog.open) dialog.close();
    render();
    if (form.dataset.form === 'preview') focusImportHeading('import-review-title');
    if (message) status(message);
  } catch (error) {
    if (dialog.open) {
      let feedback = dialog.querySelector('.form-error');
      if (!feedback) {
        feedback = document.createElement('p');
        feedback.className = 'form-error';
        feedback.setAttribute('role', 'alert');
        dialog.append(feedback);
      }
      feedback.textContent = error.message;
    } else status(error.message, true);
  } finally {
    setBusy(false);
    if (submitter) submitter.disabled = false;
  }
});

function reviseBooking(form, kind) {
  const fields = new FormData(form);
  const optionsOpen = form.querySelector('.book-options').open;
  form.innerHTML = bookingFields(kind, { ...trimData(fields), optionsOpen, tagIds: fields.getAll('tagIds') });
}

document.addEventListener('change', async event => {
  const field = event.target;
  if (field === selector) {
    const selectedId = selector.value;
    if (busy || selectedId === '@new-company') {
      selector.value = record.id;
      if (!busy) openCompanyCreation();
      return;
    }
    await switchWorkspace(selectedId);
    return;
  }
  if (busy) return;
  if (field.name === 'ledger-theme') {
    setTheme({ ...theme, palette: field.value });
    return;
  }
  if (field.id === 'theme-accent') {
    applyAccent(field);
    return;
  }
  const form = field.form;
  if (form?.dataset.form === 'book' && ['merchant', 'note', 'category-1'].includes(field.name)) suggestBooking(form);
  if (form?.dataset.form === 'book' && field.name === 'kind') {
    activeKind = field.value;
    splitCount = 1;
    reviseBooking(form, activeKind);
    form.querySelector('input[name="kind"]:checked').focus({ preventScroll: true });
  }
  if (form?.dataset.form === 'book' && activeKind === 'transfer' && field.name === 'accountId') {
    const destination = form.elements.toAccountId;
    destination.innerHTML = transferAccountOptions(field.value, destination.value);
  }
  if (form?.dataset.form === 'category' && field.name === 'direction') {
    form.elements.parentId.innerHTML = placeholder('', '无（一级分类）') + categoryOptions(field.value);
  }
  if (form?.dataset.form === 'rule' && field.name === 'direction') {
    form.elements.categoryId.innerHTML = categoryOptions(field.value);
  }
  if (field.dataset.import && preview) {
    try {
      changeImport(field);
    } catch (error) {
      status(error.message, true);
    }
    return;
  }
  if (field.id === 'company-period' && isCompany()) {
    companyUi.setPeriod(field.value);
    render();
  }
});

document.addEventListener('input', event => {
  if (event.target.id === 'theme-accent') {
    if (!busy) applyAccent(event.target);
    return;
  }
  if (isCompany() && event.target.matches('[data-company-group-filter]')) {
    companyUi.filterBankGroup(event.target);
    return;
  }
  if (event.target.id !== 'import-history-search') return;
  importHistoryQuery = event.target.value;
  document.querySelector('#import-history-results').innerHTML = importBatchResults();
});

document.addEventListener('click', async event => {
  const reportLink = event.target.closest('a[data-report-link]');
  if (reportLink && !busy) setReportPreset(reportLink.dataset.reportLink);
  const button = event.target.closest('button[data-action]');
  if (!button || busy) return;
  const { action, id, kind } = button.dataset;
  try {
    if (action.startsWith('company-')) {
      setBusy(true);
      if (action === 'company-demo' || action === 'company-bank-demo') {
        const bankDemo = action === 'company-bank-demo';
        const makeDemo = bankDemo ? createCompanyBankDemo : createCompanyDemo;
        await activateCompany(makeDemo(randomId()), bankDemo ? '#company-bank' : '#company-overview');
        if (dialog.open) dialog.close();
        render();
        status('已打开合成演示公司账本。');
      } else if (isCompany()) {
        const result = await companyUi.click(button);
        if (result?.render) render();
        if (result?.message) status(result.message);
      }
      return;
    }
    switch (action) {
      case 'receipt':
        return openReceiptDialog({ openDialog, dialog, getRecord: () => record, safe, localDay, nativeApp,
          onPersonal: bookingDialog, onCompany: result => { companyUi.acceptReceipt(result); render(); } });
      case 'suggest-category':
        button.form.elements['category-1'].value = id;
        button.hidden = true;
        break;
      case 'assistant-demo': {
        setBusy(true);
        const found = records.find(item => item.demo && item.snapshot.kind !== 'company');
        if (found) {
          await switchWorkspace(found.id);
        } else {
          const fresh = createAssistantDemo(localDay());
          await writeDeviceWorkspace(device, fresh.snapshot.id, null, () => fresh);
          await switchWorkspace(fresh.snapshot.id);
        }
        break;
      }
      case 'brief-grants': {
        await openBriefGrants({ workspaceId: record.id, workspaceName: record.snapshot.name, token: tokens.get(record.id),
          openDialog, dialog, safe, localDay });
        break;
      }
      case 'other-workspace': await openOtherWorkspaces(); break;
      case 'workspace-choice': await switchWorkspace(id); break;
      case 'workspace-company-create': openCompanyCreation(); break;
      case 'add': bookingDialog(); break;
      case 'close': dialog.close(); break;
      case 'split':
      case 'remove-split':
        splitCount += action === 'split' ? 1 : -1;
        reviseBooking(button.form, activeKind);
        break;
      case 'detail': transactionDetail(id); break;
      case 'transaction-page':
        transactionPage += Number(id);
        document.querySelector('#transaction-list').innerHTML = transactionResults();
        document.querySelector('#transaction-list').scrollIntoView({ block: 'start' });
        break;
      case 'clear-transaction-filter':
        resetTransactionView();
        renderTransactions();
        break;
      case 'account-activity':
        resetTransactionView({ accountId: id });
        location.hash = 'transactions';
        break;
      case 'report-preset':
        setReportPreset(id);
        renderReports();
        break;
      case 'review-import': reviewStatementOperations(); break;
      case 'focus-import-file': focusImportHeading('import-file-title'); break;
      case 'close-import':
        preview = null;
        renderImport();
        focusImportHeading('import-file-title');
        break;
      case 'import-batch': showImportBatch(id, Number(button.dataset.page || 0)); break;
      case 'reverse-import': showImportReversal(id); break;
      case 'import-page':
        preview.page += Number(id);
        renderImport();
        focusImportHeading('import-records-title');
        break;
      case 'select-import-ready':
        for (const row of preview.rows.filter(item => item.disposition === 'ready')) {
          (preview.selections[row.line] ??= {}).include = true;
        }
        redrawImport();
        focusImportHeading('import-records-title');
        break;
      case 'clear-import-selection':
        for (const row of preview.rows.filter(item => ['ready', 'review'].includes(item.disposition))) {
          (preview.selections[row.line] ??= {}).include = false;
        }
        redrawImport();
        focusImportHeading('import-records-title');
        break;
      case 'balance': {
        const balance = report(book(), { to: localDay() }).balances.find(item => item.accountId === id);
        drilldown(accountName(id), balance.transactions);
        break;
      }
      case 'category-report': {
        const row = periodReport().byCategory.find(item => item.categoryId === id);
        drilldown(categoryPath(id), row.transactions);
        break;
      }
      case 'date-report': {
        const result = periodReport();
        const row = result.timeline.find(item => item.date === id);
        const sources = new Set(row.transactionIds);
        drilldown(id, result.details.filter(item => sources.has(item.transactionId)).map(item =>
          ({ transactionId: item.transactionId, amountMinor: item.netMinor })));
        break;
      }
      case 'metric': {
        const result = page() === 'overview' ? monthReport() : periodReport();
        const metricTitles = { incomeMinor: '收入明细', expenseMinor: '净支出明细', refundMinor: '退款明细', netMinor: '净收支明细' };
        drilldown(metricTitles[id], result.details.filter(item => item[id] !== '0').map(item =>
          ({ transactionId: item.transactionId, amountMinor: item[id] })));
        break;
      }
      case 'project-report': {
        const row = periodReport().byProject.find(item => item.projectId === id);
        drilldown(book().projects.find(item => item.id === id).name,
          row.transactions.map(item => ({ transactionId: item.transactionId, amountMinor: item.personalCostMinor })));
        break;
      }
      case 'edit-category': {
        const category = book().categories.find(item => item.id === id);
        openDialog('编辑分类', `<form class="form-grid" data-form="edit-category"><input type="hidden" name="id" value="${safe(id)}">
          <label class="wide">名称<input name="name" value="${safe(category.name)}" required maxlength="80"></label>
          <label class="wide">上级分类<select name="parentId">${placeholder('', '无（一级分类）')}${categoryOptions(category.direction, category.parentId, id)}</select></label>
          <label class="check wide"><input type="checkbox" name="archived"${category.archived ? ' checked' : ''}>归档分类</label>
          <div class="wide"><button class="primary">保存分类</button></div></form>`);
        break;
      }
      case 'correction': {
        openDialog(kind === 'refund' ? '登记退款' : '登记冲正', `<form class="form-grid" data-form="correction">
          <input type="hidden" name="id" value="${safe(id)}"><input type="hidden" name="kind" value="${safe(kind)}">
          <label>日期<input type="date" name="date" value="${localDay()}" required></label>
          ${kind === 'refund' ? '<label>退款金额（元）<input inputmode="decimal" name="amount" required></label>' : ''}
          <label class="wide">备注<input name="note" maxlength="500"></label>
          <div class="wide"><button class="primary">确认${labels[kind]}</button></div></form>`);
        break;
      }
      case 'new-workspace':
        openDialog('新建本地账本', '<form class="form-grid" data-form="new-workspace"><label class="wide">账本名称<input name="name" required maxlength="80"></label><div class="wide"><button class="primary">创建账本</button></div></form>');
        break;
      case 'opening': {
        const account = book().accounts.find(item => item.id === id);
        openDialog('登记期初余额', `<form class="form-grid" data-form="opening"><input type="hidden" name="id" value="${safe(id)}">
          <label>日期<input type="date" name="date" value="${localDay()}" required></label>
          <label>金额（元）<input name="amount" inputmode="decimal" required></label>
          <label class="wide">方向<select name="balanceDirection">
          ${options([{id:'debit',name:'借方（正余额）'},{id:'credit',name:'贷方（负余额）'}], account.kind === 'asset' ? 'debit' : 'credit')}</select></label>
          <div><button class="primary">保存期初余额</button></div></form>`);
        break;
      }
      case 'export':
        setBusy(true);
        await exportBackup();
        break;
      case 'sync':
      case 'merge':
        setBusy(true);
        button.disabled = true;
        if (action === 'merge') await mergeWorkspace();
        else await syncWorkspace();
        render();
        status(action === 'merge' ? '已合并本地改动。点击立即同步以提交。' : '同步完成。');
        break;
    }
  } catch (error) {
    status(error.message, true);
  } finally {
    if (action.startsWith('company-') || action === 'export' || action === 'assistant-demo') setBusy(false);
    if (['sync', 'merge'].includes(action)) {
      setBusy(false);
      button.disabled = false;
    }
  }
});

window.addEventListener('hashchange', () => {
  if (dialog.open && !busy) dialog.close();
  render();
  window.scrollTo(0, 0);
});

function watchApplicationUpdate(registration) {
  const serviceWorker = navigator.serviceWorker;
  const banner = document.querySelector('#app-update');
  const apply = banner.querySelector('button');
  let controller = serviceWorker.controller;
  let newerController = false;
  let activationRequested = false;
  let timeout;
  const updateBanner = () => { banner.hidden = !registration.waiting && !newerController; };
  const watchInstalling = () => registration.installing?.addEventListener('statechange', updateBanner);

  registration.addEventListener('updatefound', watchInstalling);
  watchInstalling();
  serviceWorker.addEventListener('controllerchange', () => {
    const next = serviceWorker.controller;
    if (activationRequested && next) {
      clearTimeout(timeout);
      location.reload();
      return;
    }
    newerController ||= Boolean(controller && next && next !== controller);
    controller = next;
    updateBanner();
  });
  apply.addEventListener('click', () => {
    if (busy || dialog.open) return;
    if (!registration.waiting) {
      if (newerController) location.reload();
      return;
    }
    activationRequested = true;
    apply.disabled = true;
    setBusy(true);
    registration.waiting.postMessage({ type: 'activate-ledger-update' });
    timeout = setTimeout(() => {
      activationRequested = false;
      apply.disabled = false;
      setBusy(false);
      updateBanner();
      status('版本暂未更新。可以关闭此站点的页面后重新打开。', true);
    }, 8000);
  });
  updateBanner();
}

try {
  if (typeof Object.hasOwn !== 'function' || typeof dialog.showModal !== 'function') {
    throw new Error('当前浏览器缺少记账所需的功能。请用更新的 Safari 或 Chrome 打开。');
  }
  loadTheme();
  device = await openLedgerDevice();
  await ensureDeviceWorkspace(device);
  await refreshRecords(sessionStorage.getItem(activeWorkspaceKey) ?? localStorage.getItem(activeWorkspaceKey));
  render();
  if (!nativeApp && 'serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').then(registration => {
      watchApplicationUpdate(registration);
      return navigator.serviceWorker.ready;
    }).then(() => {
      offlineReady = true;
      if (!record.connected && !isCompany()) document.querySelector('#connection').textContent = '可离线使用';
    }).catch(() => status('页面尚未缓存，关闭页面后可能无法离线打开。', true));
  }
} catch (error) {
  main.innerHTML = `<section class="panel"><h1>本地账本打开失败</h1><p>${safe(error.message)}</p></section>`;
}
