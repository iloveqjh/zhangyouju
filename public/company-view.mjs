import { createOperation, formatMinor, parseMinor, randomId } from '/src/core.mjs';
import { applyCompanyOperation, COMPANY_BANK_MATCH_MAX_DAYS, COMPANY_BANK_MATCH_MAX_LEGS, companyBankGroupVoucherLines, companyPeriodChecks,
  companyBankMatchDayDistance, companyBankRowCorrectionHistory, companyProfitCarryPreview, companyReconciliation,
  companyVoucherReversalBlocker } from '/src/company.mjs';
import { companyBankGroupPool, suggestCompanyBankGroups } from '/src/company-bank-suggestions.mjs';
import { inspectCompanyBankSheet, mapCompanyBankRows, readCompanyBankFile } from '/src/company-bank-import.mjs';
import { ACCUMULATED_RESULT_ACCOUNT, companyFinancialReports, companyReportAccountDetail } from '/src/company-reports.mjs';
import { companyCashMovement } from '/src/company-cash-movement.mjs';
import { companyPeriodBrief, compileCompanyPeriodReview } from '/src/company-period-review.mjs';
import { exportJson } from '/file-export.mjs';
import { activeVatFacts, appendCompanyOperations, appendVatFact, clearVatFormConfirmation, COMPANY_VAT_NATIONAL_FORM,
  companyTaxCompareFields, companyVatFormIssue, companyVatReviewUsable, createCompanyBackup, eligibleVatVouchers,
  saveVatReview, vatEvidenceIssues, voidVatFact } from '/src/company-device.mjs';
import { prepareSmallScaleVatDraft, smallScaleVatPeriodMonths, SMALL_SCALE_VAT_RULES } from '/src/company-tax.mjs';
import { explainCompanyDifferences, matchCompanyBankRow, previewCompanyAssistantRequest, recognizeCompanyEvidence } from '/src/company-assist.mjs';

export const companyRoutes = ['company-overview', 'company-vouchers', 'company-bank', 'company-close', 'company-reports',
  'company-tax', 'company-settings'];

const voucherStates = { draft: '草稿', approved: '已审核', posted: '已记账', void: '已作废' };
const evidenceTypes = { invoice: '发票', 'bank-receipt': '银行回单', unknown: '待核对类型' };
const taxCycles = { monthly: '按月', quarterly: '按季', unconfirmed: '待核验' };
const accountKinds = { asset: '资产', liability: '负债', equity: '所有者权益', revenue: '收入', expense: '成本及费用' };
const bankColumns = ['date', 'externalId', 'amount', 'description'];
const bankGroupTypes = { 'one-to-one': '一笔对一条', 'one-to-many': '合并付款或收款', 'many-to-one': '拆分到账或付款' };

const op = createOperation;

export function createCompanyUi({ getRecord, update, openDialog, money, safe, localDay, restoreBackup }) {
  const sessions = new Map();
  const book = () => getRecord().snapshot;
  const state = () => {
    if (!sessions.has(book().id)) sessions.set(book().id, {});
    return sessions.get(book().id);
  };
  const period = () => state().period ?? book().closedPeriods.at(-1) ?? book().profile.startDate.slice(0, 7);
  const closed = () => book().closedPeriods.includes(period());
  const accountName = id => book().accounts.find(account => account.id === id)?.name ?? id;
  const vouchers = () => book().vouchers.filter(voucher => voucher.date.startsWith(period()));
  const bankRows = () => book().bankRows.filter(row => row.date.startsWith(period()));
  const send = (type, data) => update(record => appendCompanyOperations(record, [op(type, data)]));
  const button = (text, action, id = '', primary = false) => `<button type="button" class="button${primary ? ' primary' : ''}" data-action="${safe(action)}" data-id="${safe(id)}">${safe(text)}</button>`;
  const submit = text => `<button class="button primary" type="submit">${safe(text)}</button>`;
  const form = (action, contents) => `<form data-form="company-${action}" class="form-grid company-form">${contents}</form>`;
  const hidden = (name, value) => `<input type="hidden" name="${safe(name)}" value="${safe(value)}">`;
  const panel = (title, body) => `<section class="panel company-panel-body"><div class="section-head"><h2>${safe(title)}</h2></div>${body}</section>`;
  const table = (headings, rows) => `<div class="company-table" tabindex="0"><table><thead><tr>${headings.map(title => `<th scope="col">${safe(title)}</th>`).join('')}</tr></thead><tbody>${rows.map(row => `<tr>${row.map(cell => `<td>${cell}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
  const amount = value => value === null || value === undefined ? '—' : safe(money(value));
  const choices = (values, selected) => values.map(([value, label]) => `<option value="${safe(value)}"${value === selected ? ' selected' : ''}>${safe(label)}</option>`).join('');
  const select = (name, values, selected, required = true) => `<select name="${safe(name)}"${required ? ' required' : ''}>${choices(values, selected)}</select>`;
  const input = (name, value = '', extra = '') => `<input name="${safe(name)}" value="${safe(value)}" ${extra}>`;
  const moneyInput = (name, value = '', required = true) => input(name, value, `inputmode="decimal" maxlength="43" ${required ? 'required' : ''}`);
  const accounts = (name, selected, bankOnly = false) => select(name, [['', '选择科目'], ...book().accounts
    .filter(account => !bankOnly || account.bank).map(account => [account.id, `${account.id} ${account.name}`])], selected);
  const actions = (...buttons) => `<div class="company-actions wide">${buttons.join('')}</div>`;
  const note = text => `<p class="muted">${safe(text)}</p>`;

  function profileFields(profile = {}) {
    return `<label>统一社会信用代码${input('creditCode', profile.creditCode, 'maxlength="18" autocomplete="off"')}</label>
      <label>主管地区${select('region', [['', '待核验'], ['guangdong', '广东'], ['other', '其他地区']], profile.region, false)}</label>
      <label>增值税身份${select('vatStatus', [['unconfirmed', '待核验'], ['small-scale', '小规模纳税人']], profile.vatStatus)}</label>
      <label>增值税申报频次${select('vatPeriod', Object.entries(taxCycles).reverse(), profile.vatPeriod)}</label>
      <label>会计制度${select('accountingStandard', [['unconfirmed', '待核验'], ['small-enterprise', '小企业会计准则']], profile.accountingStandard)}</label>`;
  }

  function createForm() {
    return `<div class="company-notice"><p>先用合成数据查看凭证、银行对账、月结和申报底稿。</p>
      <div class="company-actions">${button('打开合成演示', 'company-demo')}${button('打开对账合成演示', 'company-bank-demo')}</div></div>`
      + form('create', `<label>公司账本名称${input('name', '', 'maxlength="100" required')}</label>
      <label>建账日期${input('startDate', `${localDay().slice(0, 7)}-01`, 'type="date" required')}</label>${profileFields()}
      <label class="wide company-check"><input type="checkbox" name="confirmed">已按企业和税务登记资料核验主体、身份与申报频次</label>
      ${actions(submit('创建公司账本'))}<small class="wide muted">可以先建账，再核验税务资料。数据保存在当前设备。</small>`);
  }

  function header(title, description) {
    return `<header class="company-header"><div>${book().profile.demo ? '<span class="company-demo">合成演示 · 非真实账单</span>' : ''}
      <h1>${safe(title)}</h1><p class="muted">${safe(description)}</p></div>
      <label class="company-period">会计期间<input id="company-period" type="month" min="${safe(book().profile.startDate.slice(0, 7))}" value="${safe(period())}" aria-label="会计期间"></label></header>`;
  }

  function overview() {
    const brief = companyPeriodBrief(book(), period());
    const { bank, monthly, vouchers: counts, openingConfirmed } = brief;
    const status = brief.closed ? '已月结' : brief.ready ? '可月结' : '未月结';
    const stages = [['company-settings', '建账与期初', openingConfirmed ? '期初已确认' : '待确认期初'],
      ['company-vouchers', '填制与记账', `共 ${counts.total} 张凭证`],
      ['company-bank', '银行对账', bank.ready && openingConfirmed ? '对账通过' : '待核对'],
      ['company-close', '试算与月结', status],
      ['company-reports', '财务概览', '资产、负债与损益'],
      ['company-tax', '小规模增值税底稿', brief.closed ? '查看申报工作台' : '月结后核对']];
    return header(book().name, '公司账本 · CNY 人民币') +
      `<section class="panel company-brief" aria-label="本期概览">
        <div class="company-brief-head"><h2>本月损益</h2><span>已记账凭证 ${counts.posted} 张</span></div>
        <strong>${amount(monthly.resultMinor)}</strong>
        <dl><div><dt>收入</dt><dd>${amount(monthly.revenueMinor)}</dd></div>
          <div><dt>成本及费用</dt><dd>${amount(monthly.expenseMinor)}</dd></div>
          <div><dt>银行账面余额</dt><dd>${openingConfirmed ? amount(bank.bookClosingMinor) : '期初待确认'}</dd></div></dl>
      </section>
      <section class="panel company-review" aria-label="月结助手">
        <div class="section-head"><h2>月结助手</h2><small>本地检查 · ${status}</small></div>
        <ul class="list">${brief.actions.map(item => `<li><button type="button" class="list-row" data-action="company-review-action" data-id="${safe(item.code)}">
          <span class="row-main">${safe(item.label)}</span><span class="chevron" aria-hidden="true">›</span></button></li>`).join('')}</ul>
      </section>` +
      `<div class="company-grid">${panel('本期工作', `<ol class="company-steps">${stages.map(([route, title, status]) =>
        `<li><a href="#${route}"><span>${safe(title)}</span><small class="muted">${safe(status)}</small></a></li>`).join('')}</ol>`)}
      ${panel('凭证识别', `${note('粘贴发票或银行回单文字，在本机提取日期、金额和编号。')}
        ${button('识别票据', 'receipt')} ${button('粘贴凭证文本', 'company-recognize')}${recognitionResult()}`)}</div>`;
  }

  function lineFields(index, line = {}) {
    return `<div class="company-line" data-company-line="${index}">
      <label>科目 ${index}${accounts(`account-${index}`, line.accountId)}</label>
      <label>方向 ${index}${select(`side-${index}`, [['debit', '借'], ['credit', '贷']], line.side ?? (index === 1 ? 'debit' : 'credit'))}</label>
      <label>金额 ${index}${moneyInput(`amount-${index}`, line.amountMinor ? formatMinor(line.amountMinor) : '')}</label></div>`;
  }

  function lineEditor(lines) {
    return `<div class="wide company-lines">${(lines.length ? lines : [{}, {}]).map((line, index) => lineFields(index + 1, line)).join('')}</div>
      ${actions(button('增加分录', 'company-add-line'), button('移除末行', 'company-remove-line'))}`;
  }

  function readLines(element, fields) {
    return Array.from(element.querySelectorAll('[data-company-line]'), ({ dataset: { companyLine: index } }) => ({
      accountId: fields.get(`account-${index}`), side: fields.get(`side-${index}`), amountMinor: parseMinor(fields.get(`amount-${index}`)),
    }));
  }

  function voucherEditor(voucher, recognition) {
    const start = book().profile.startDate;
    const suggestedDate = recognition?.date ?? (start.startsWith(period()) ? start : `${period()}-01`);
    return form('voucher', `${hidden('voucherId', voucher?.id ?? '')}
      ${recognition ? hidden('recognized', 'yes') + `<p class="wide company-notice">原单金额 ${amount(recognition.amountMinor)}，请核对日期、编号和借贷分录。</p>` : ''}
      <label>凭证日期${input('date', voucher?.date ?? suggestedDate, `type="date" min="${safe(book().profile.startDate)}" required`)}</label>
      <label>业务摘要${input('summary', voucher?.summary, 'maxlength="250" required')}</label>
      <label class="wide">来源凭证编号（每行一个）<textarea name="sourceRefs" maxlength="5000">${safe(voucher?.sourceRefs?.join('\n') ?? recognition?.reference)}</textarea></label>
      ${lineEditor(voucher?.lines ?? [])}${actions(submit('保存凭证草稿'))}`);
  }

  function voucherView() {
    const current = vouchers();
    const pending = current.filter(item => item.status === 'draft' || item.status === 'approved');
    const onlyPending = state().pendingVouchers && pending.length > 0;
    const rows = (onlyPending ? pending : current).map(voucher => [
      `<span class="company-account-label">${safe(voucher.summary)}<small>${safe(voucher.date)}${voucher.number ? ' · ' + safe(voucher.number) : ''}</small></span>`,
      safe(voucherStates[voucher.status]), button('查看', 'company-view-voucher', voucher.id)]);
    const filter = pending.length ? button(onlyPending ? '显示全部凭证' : `只看未记账（${pending.length}）`, 'company-toggle-pending') : '';
    return header('记账凭证', book().name) + panel('凭证清单', `${!closed() ? actions(button('新建凭证', 'company-new-voucher', '', true), filter) : note('本期凭证已随月结锁定。')}
      ${rows.length ? `<div class="company-report-table company-voucher-list">${table(['凭证', '状态', '明细'], rows)}</div>` : note('本期还没有凭证。')}`);
  }

  function voucherDetails(voucher) {
    const original = book().vouchers.find(item => item.id === voucher.reversalOf);
    const reversal = book().vouchers.find(item => item.reversalOf === voucher.id && item.status !== 'void');
    const next = { draft: [...(original || voucher.carryPeriod ? [] : [['编辑', 'edit']]), ['审核', 'approve'], ['作废', 'void']],
      approved: [['记账', 'post'], ['退回草稿', 'reject'], ['作废', 'void']] }[voucher.status] ?? [];
    const blocker = voucher.status === 'posted' && !original && !reversal ? companyVoucherReversalBlocker(book(), voucher.id) : null;
    const bounds = voucher.status === 'posted' && !original && !reversal && !blocker ? reversalDates(voucher) : null;
    const reverseButton = bounds && bounds.min <= bounds.max ? button('新增对冲凭证', 'company-voucher-reverse', voucher.id) : '';
    return `<p>${safe(voucher.date)} · ${safe(voucher.number ?? '未编号')} · ${safe(voucherStates[voucher.status])}</p>
      <p>${safe(voucher.summary)}</p>${table(['科目', '方向', '金额'], voucher.lines.map(line =>
        [safe(accountName(line.accountId)), line.side === 'debit' ? '借' : '贷', reportAccountValue(line.amountMinor)]))}
      <p class="company-evidence">来源 ${safe(voucher.sourceRefs?.join('、') || '未录入')}</p>
      ${voucher.carryPeriod ? note(`${voucher.carryPeriod.slice(0, 4)} 年末损益结转 · 核对基于 ${voucher.carryBasisPostedCount} 张已记账凭证`) : ''}
      ${original ? `<div class="company-notice"><p>更正原因 ${safe(voucher.reversalReason)}</p>${button(`查看原凭证 ${original.number}`, 'company-view-voucher', original.id)}</div>` : ''}
      ${reversal ? `<div class="company-notice"><p>对冲凭证 · ${safe(voucherStates[reversal.status])}</p>${button(`查看对冲凭证 ${reversal.number ?? ''}`.trim(), 'company-view-voucher', reversal.id)}</div>` : ''}
      ${blocker ? note(blocker.message) : bounds && !reverseButton ? note('本年度已无可用的更正期间，请复核以前年度差错的处理。') : ''}
      ${actions(...next.map(([label, operation]) => button(label, `company-voucher-${operation}`, voucher.id, ['approve', 'post'].includes(operation))), reverseButton)}`;
  }

  function reversalDates(voucher) {
    const last = book().closedPeriods.at(-1);
    const [year, month] = last ? last.split('-').map(Number) : [0, 0];
    const nextOpen = last ? month === 12 ? `${String(year + 1).padStart(4, '0')}-01` : `${last.slice(0, 5)}${String(month + 1).padStart(2, '0')}` : '';
    const min = nextOpen && `${nextOpen}-01` > voucher.date ? `${nextOpen}-01` : voucher.date;
    const max = `${voucher.date.slice(0, 4)}-12-31`;
    const today = localDay();
    return { min, max, selected: today >= min && today <= max ? today : min };
  }

  function reversalEditor(voucher) {
    const { min, max, selected } = reversalDates(voucher);
    return `<p>原凭证 ${safe(voucher.number)} · ${safe(voucher.date)} · ${safe(voucher.summary)}</p>
      ${note('生成一张借贷方向相反的草稿，审核记账后才反映到账簿。已月结的月份继续保留原凭证和当期发生额。')}
      ${form('voucher-reverse', `${hidden('voucherId', voucher.id)}
        <label>对冲日期${input('date', selected, `type="date" min="${safe(min)}" max="${safe(max)}" required`)}</label>
        <label class="wide">更正原因${input('reason', '', 'maxlength="250" required')}</label>
        ${actions(submit('生成对冲草稿'))}`)}`;
  }

  function settings() {
    const { profile } = book();
    const setup = profile.confirmed ? `<p>建账日期 ${safe(profile.startDate)} · ${safe(taxCycles[profile.vatPeriod])}申报</p>
      ${note(profile.demo ? '公司登记与税务设置使用合成数据。' : '主体、地区、纳税身份和申报频次已由录入者确认。')}
      ${profile.accountingStandard === 'unconfirmed' ? form('confirm-standard', `<label>会计制度${select('accountingStandard',
        [['', '请选择核验结果'], ['small-enterprise', '小企业会计准则']])}</label>${actions(submit('确认会计制度'))}`)
        : '<p>会计制度 · 小企业会计准则</p>'}` :
      form('profile', `${profileFields(profile)}${actions(submit('核验并确认公司资料'))}`);
    const editable = !book().closedPeriods.length && !book().vouchers.some(voucher => voucher.status === 'posted');
    const opening = book().openingBalances;
    return header('公司设置', book().name) + `<div class="company-grid">${panel('公司资料', setup)}
      ${panel('期初余额', `<p>${book().openingConfirmed ? '期初已确认' : '期初待确认'}</p>${opening.length ? table(['科目', '方向', '金额'], opening.map(line =>
        [safe(accountName(line.accountId)), line.side === 'debit' ? '借' : '贷', amount(line.amountMinor)])) : ''}
        ${editable ? actions(button('录入期初余额', 'company-opening'), button('确认零期初', 'company-zero-opening')) : note('记账后请使用调整凭证纠正余额。')}`)}</div>
      ${panel('会计科目', `<details><summary>查看科目与新增科目</summary>${table(['编号', '名称', '银行对账'], book().accounts.map(account =>
        [safe(account.id), safe(account.name), account.bank ? '是' : '—']))}${form('account', `<label>科目编号${input('accountId', '', 'required maxlength="30"')}</label>
          <label>科目名称${input('name', '', 'required maxlength="100"')}</label>
          <label>科目类型${select('kind', [['asset', '资产'], ['liability', '负债'], ['equity', '所有者权益'], ['revenue', '收入'], ['expense', '成本费用']])}</label>
          <label class="company-check"><input name="bank" type="checkbox">用于银行对账</label>${actions(submit('新增科目'))}`)}</details>`)}
      ${panel('备份和恢复', `${note('下载本公司数据，并妥善保管备份文件。恢复时创建一份独立副本。')}
        ${button('导出公司备份', 'export')}
        <form data-form="restore" class="form-grid company-form"><label>备份文件<input name="file" type="file" accept=".json,application/json" required></label>${actions(submit('恢复为新账本'))}</form>
        ${vaultSettings()}`)}`;
  }

  function vaultSettings() {
    const vault = state().vault;
    return `<details class="company-detail"${vault ? ' open' : ''}><summary>本机加密备份服务</summary>
      ${note('由运营者启用并配置公司专用授权。主动保存时会将整个当前账本传给本机服务加密保存。')}
      ${vault ? `<p>已连接账本 ${safe(vault.companyId)} · ${vault.versions.length} 个近期版本</p>
        ${actions(button('刷新备份版本', 'company-vault-refresh'), button('断开备份服务', 'company-vault-disconnect'),
          ...(vault.companyId === book().id ? [button('保存加密备份', 'company-vault-save')] : []))}
        ${vault.versions.length ? `<ul class="company-group-items">${vault.versions.map(item =>
          `<li><span><strong>版本 ${item.version}</strong><small>${safe(new Date(item.savedAt).toLocaleString('zh-CN'))}</small></span>
          ${button('恢复为新账本', 'company-vault-restore', String(item.version))}</li>`).join('')}</ul>` : note('服务器暂无该账本的历史备份。')}`
        : form('vault-list', `<label>服务端公司账本 ID${input('companyId', book().id, 'required maxlength="128"')}</label>
          <label>公司专用授权令牌${input('token', '', 'type="password" required autocomplete="off" maxlength="86"')}</label>
          ${actions(submit('查看加密备份版本'))}`)}</details>`;
  }

  async function vaultRequest({ companyId, token }, action, body) {
    const response = await fetch(`/v1/company-backups/${encodeURIComponent(companyId)}/${action}`, { method: 'POST', cache: 'no-store',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error?.message ?? '本机加密备份请求未完成。');
    return result;
  }

  function bankImport() {
    return form('bank-preview', `<label>银行科目${accounts('accountId', '1002', true)}</label>
      <label>银行 CSV 或 XLSX<input type="file" name="csvFile" accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"></label>
      <label class="wide">或粘贴 CSV 文本<textarea name="csv" placeholder="date,externalId,amount,description&#10;2026-10-01,BANK-001,50.00,收款"></textarea></label>
      <p class="muted wide">可上传银行导出的原文件并选择对应列。标准 CSV 可直接预览。金额按人民币元处理，流水号请保留原文本格式。</p>
      ${actions(submit('预览流水'))}`);
  }

  function showBankMapping() {
    const source = state().bankSource;
    const sheet = source.file.sheets[source.sheetIndex];
    const { headerLine, headers, currencyRequired, suggestedMapping } = inspectCompanyBankSheet(sheet, source.headerLine);
    const mapping = source.mapping ?? suggestedMapping;
    const physical = sheet.rows.filter(row => row.line >= headerLine).slice(0, 5);
    const visibleColumns = headers.slice(0, 10);
    const column = (name, label) => `<label>${label}${select(name, [['-1', '未选择'], ...headers.map(item =>
      [String(item.index), item.label])], String(mapping[name] ?? -1), false)}</label>`;
    const lineField = (name, value) => input(name, value, 'type="number" min="1" max="1048576" step="1"');
    const sheetSelector = source.file.sheets.length > 1 ? form('bank-sheet', `<label>工作表${select('sheetIndex',
      source.file.sheets.map((item, index) => [String(index), item.name]), String(source.sheetIndex))}</label>
      ${actions(submit('切换工作表'))}`) : '';
    openDialog('映射银行文件列', `<p>${safe(source.filename)}${sheet.name ? ` · ${safe(sheet.name)}` : ''} · ${safe(period())}</p>
      ${sheetSelector}${form('bank-header', `<label>表头行号${lineField('headerLine', headerLine)}</label>${actions(submit('读取该行表头'))}`)}
      <details class="company-detail"><summary>查看原文件预览</summary>${table(['原行', ...visibleColumns.map(item => item.label)],
        physical.map(row => [row.line, ...visibleColumns.map(item => safe(row.cells[item.index] ?? ''))]))}</details>
      ${form('bank-map', `${hidden('headerLine', headerLine)}${column('date', '交易日期列')}${column('externalId', '流水号列')}
        ${column('description', '摘要列（可选）')}${column('currency', currencyRequired ? '所选金额的币种列（必选）' : '所选金额的币种列（可选）')}
        <label class="wide">金额布局${select('mode', [['signed', '一列正负金额'], ['split', '收入和支出各一列'],
          ['direction', '一列金额和一列收付方向']], mapping.mode)}</label>
        ${column('amount', '金额列（单列布局）')}${column('direction', '收付方向列')}${column('income', '收入列')}${column('expense', '支出列')}
        <label class="wide">方向列中的「借／贷」口径${select('debitDirection', [['', '按原文件使用收／支或转入／转出'],
          ['income', '借／D 表示流入，贷／C 表示流出'], ['expense', '借／D 表示流出，贷／C 表示流入']], mapping.debitDirection ?? '', false)}</label>
        <label>数据起始行（可选）${lineField('firstLine', source.firstLine ?? '')}</label>
        <label>数据末行（可选）${lineField('lastLine', source.lastLine ?? '')}</label>
        <p class="wide muted">可用数据范围跳过结尾合计或说明。系统逐行校验日期、金额和编号。</p>${actions(submit('预览映射流水'))}`)}`);
  }

  function statementEditor() {
    return form('statement', `<label>银行科目${accounts('accountId', '1002', true)}</label>
      <label>对账单编号${input('reference', '', 'required maxlength="250"')}</label>
      <label>银行期初余额${moneyInput('opening')}</label><label>银行期末余额${moneyInput('closing')}</label>
      ${actions(submit('保存银行对账单'))}`);
  }

  function bankBalanceSummary(recon) {
    return `<div class="company-bank-balances">${recon.accounts.map(row => {
      const hasTiming = row.timingOpeningMinor !== '0' || row.timingClosingMinor !== '0';
      const status = row.balanced ? (hasTiming ? '调节相符' : '余额一致') : row.statement ? '存在差额' : '缺对账单';
      return `<article class="company-bank-balance"><header><h3>${safe(accountName(row.accountId))}</h3><small>${status}</small></header>
        <dl><div><dt>账面期初</dt><dd>${amount(row.bookOpeningMinor)}</dd></div><div><dt>银行期初</dt><dd>${amount(row.statement?.openingMinor)}</dd></div>
            <div><dt>账面期末</dt><dd>${amount(row.bookClosingMinor)}</dd></div><div><dt>银行期末</dt><dd>${amount(row.statement?.closingMinor)}</dd></div></dl></article>`;
    }).join('')}</div>`;
  }

  function bankDifferences(recon) {
    const rows = recon.accounts.flatMap(account => {
      const statement = account.statement;
      if (!statement) return [];
      const name = accountName(account.accountId);
      const opening = BigInt(account.adjustedOpeningDifferenceMinor);
      const closing = BigInt(account.adjustedClosingDifferenceMinor);
      const movement = BigInt(statement.openingMinor) + BigInt(account.statementMovementMinor) - BigInt(statement.closingMinor);
      return [
        [name, account.timingOpeningMinor === '0' ? '账面期初 − 银行期初' : '扣除时间差后的期初差额', opening, '核对上期期末和建账期初，确认对账单覆盖日期。', statement.reference],
        [name, account.timingClosingMinor === '0' ? '账面期末 − 银行期末' : '扣除时间差后的期末差额', closing, '核对未匹配分录、借贷方向、跨日到账和重复记账。', statement.reference],
        [name, '银行期初 ＋ 导入净流量 − 银行期末', movement, '检查 CSV 是否有漏行，核对导出区间及收支符号。', statement.reference],
        ...(account.statementContinuous === false ? [[name, '银行余额不连续', null, '核对银行本期的期初余额与上期期末。', statement.reference]] : []),
      ].filter(([, , delta]) => delta !== 0n);
    });
    return rows.length ? panel('银行差额与核对线索', `<ul class="company-gap-list">${rows.map(([name, label, delta, hint, reference]) =>
      `<li><strong>${safe(name)} · ${safe(label)}${delta === null ? '' : ` · ${amount(delta.toString())}`}</strong><p>${safe(hint)} 对账单 ${safe(reference)}。</p></li>`).join('')}</ul>`) : '';
  }

  function bankTiming(recon) {
    const cards = recon.accounts.flatMap(account => account.timingGroups.map(group => `<article class="company-variance company-timing-card">
      <h3>${safe(accountName(account.accountId))}</h3><p class="company-evidence">核对依据 ${safe(group.evidenceRef)}</p>
      <dl><div><dt>期初时间差</dt><dd>${amount(group.openingMinor)}</dd></div><div><dt>期末时间差</dt><dd>${amount(group.closingMinor)}</dd></div></dl>
      ${button('查看组合', 'company-bank-group-view', group.id)}</article>`));
    return cards.length ? panel('已解释的跨月差额', `${note('时间差采用账面减银行的方向，只汇总双方证据齐全的组合。账簿与银行对账单各自保留原余额。')}
      <div class="company-variances">${cards.join('')}</div>`) : '';
  }

  function bankView() {
    const recon = companyReconciliation(book(), period());
    const groupByRow = new Map((book().bankMatchGroups ?? []).flatMap(group => group.bankRowIds.map(id => [id, group])));
    const individual = new Map(book().matches.map(match => [match.bankRowId, match]));
    const corrected = new Set(book().operations.filter(operation => operation.type === 'bank.correct').map(operation => operation.data.bankRowId));
    const voucherNumbers = new Map(book().vouchers.map(voucher => [voucher.id, voucher.number]));
    const current = bankRows();
    const pending = state().pendingBank && recon.unmatchedBankCount > 0;
    const visible = pending ? current.filter(row => !groupByRow.has(row.id) && !individual.has(row.id)) : current;
    const rows = visible.map(row => {
      const group = groupByRow.get(row.id);
      const match = individual.get(row.id);
      const action = group ? `${group.feeLine ? '已匹配含手续费' : '已匹配'} · ${button('查看组合', 'company-bank-group-view', group.id)}`
        : match ? `已匹配 · ${button(voucherNumbers.get(match.voucherId), 'company-view-voucher', match.voucherId)}${closed() ? '' : ` ${button('撤销匹配', 'company-unmatch', row.id)}`}`
        : `<div class="company-bank-actions">${button('查看匹配', 'company-match', row.id)}${!closed() ?
          button('组合匹配', 'company-bank-group', row.id) + button('更正流水', 'company-bank-correct', row.id) : ''}</div>`;
      const history = corrected.has(row.id) ? button('查看更正记录', 'company-bank-correction-history', row.id) : '';
      const source = row.source ? `<small>${safe(row.source.filename)}${row.source.sheet ? ` · ${safe(row.source.sheet)}` : ''} · 第 ${row.source.line} 行</small>` : '';
      return [`<span class="company-account-label">${safe(row.externalId)}<small>${safe(row.date)} · ${safe(row.description)}</small>${source}</span>`,
        `<span class="company-report-money">${amount(row.amountMinor)}</span>`, action + history];
    });
    const filter = recon.unmatchedBankCount ? button(pending ? '显示全部流水' : '只看待匹配流水', 'company-toggle-bank') : '';
    const summary = !book().openingConfirmed ? '请先确认期初余额' : recon.ready ? '对账通过' : '待完成对账';
    return header('银行对账', book().name) + panel('账证核对', `<p>${summary} · ${recon.unmatchedBankCount} 笔银行流水待匹配 · ${recon.unmatchedVoucherCount} 条账簿分录待匹配</p>
      ${bankBalanceSummary(recon)}${!closed() ? actions(button('导入银行流水', 'company-import-bank', '', true), button('录入对账单余额', 'company-statement'),
        recon.unmatchedVoucherCount ? button('查看待匹配分录', 'company-unmatched-lines', '0') : '') : ''}`) +
      bankTiming(recon) + bankDifferences(recon) +
      panel('银行流水', rows.length ? `${filter}<div class="company-report-table company-bank-table">${table(['银行流水', '金额', '核对'], rows)}</div>` : note('本期还没有银行流水。'));
  }

  function unmatchedLines(page) {
    const { accounts: banks } = companyReconciliation(book(), period());
    const refs = banks.flatMap(account => account.unmatchedVoucherLines);
    const byId = new Map(vouchers().map(voucher => [voucher.id, voucher]));
    const start = page * 30;
    const rows = refs.slice(start, start + 30).map(({ voucherId, lineIndex }) => {
      const voucher = byId.get(voucherId);
      const line = voucher.lines[lineIndex];
      return [`<span class="company-account-label">${safe(voucher.number)} · 第 ${lineIndex + 1} 行
        <small>${safe(voucher.date)} · ${safe(voucher.summary)}</small></span>`,
        `<span class="company-account-label">${reportAccountValue(line.side === 'debit' ? line.amountMinor : '-' + line.amountMinor)}
          <small>${safe(accountName(line.accountId))}</small></span>`, button('查看凭证', 'company-view-voucher', voucherId)];
    });
    return `<p>${safe(period())} · 共 ${refs.length} 条，流入为正，流出为负。</p>
      <div class="company-report-table">${table(['已记账凭证', '银行分录', '来源'], rows)}</div>
      ${actions(page > 0 ? button('上一页', 'company-unmatched-lines', String(page - 1)) : '',
        start + 30 < refs.length ? button('下一页', 'company-unmatched-lines', String(page + 1)) : '')}`;
  }

  function bankMatchDialog(rowId, page = 0) {
    const result = matchCompanyBankRow(book(), rowId, page);
    const row = bankRows().find(item => item.id === rowId);
    const eligible = result.candidates.flatMap((candidate, index) => candidate.ready ? [[
      JSON.stringify([candidate.voucherId, candidate.lineIndex]),
      `C${index + 1} · ${candidate.number} · 第 ${candidate.lineIndex + 1} 行 · ${candidate.summary}`,
    ]] : []);
    const turn = (title, index) => button(title, 'company-match-page', JSON.stringify([rowId, index]));
    return `<p>${safe(row.externalId)} · ${safe(row.date)} · ${amount(row.amountMinor)}</p>
      ${note(result.ambiguous ? '多条凭证分录符合硬性条件，请按原始资料核对。' : '本地规则核对银行科目、收支方向、日期和金额，需要手动确认。')}
      ${result.candidates.length ? `<ol class="company-candidates">${result.candidates.map((candidate, index) => `<li>
        <div><strong>C${index + 1} · ${safe(candidate.number ?? voucherStates[candidate.status])} · 第 ${candidate.lineIndex + 1} 行</strong>
          ${reportAccountValue(candidate.amountMinor)}</div>
        <small>${safe(candidate.date)}</small><span>${safe(candidate.summary)}</span><small>${safe(candidate.reason)}</small></li>`).join('')}</ol>`
        : note('没有找到候选分录。请核对原始流水及凭证日期、金额。')}
      ${result.pageCount > 1 ? actions(page ? turn('上一页', page - 1) : '', `第 ${page + 1} / ${result.pageCount} 页 · 共 ${result.total} 条`,
        page + 1 < result.pageCount ? turn('下一页', page + 1) : '') : ''}
      ${eligible.length && !closed() ? form('match', `${hidden('bankRowId', rowId)}<label class="wide">确认匹配分录${select('candidate', [['', '请选择'], ...eligible])}</label>${actions(submit('确认匹配'))}`) : ''}
      ${!closed() && !result.matched ? actions(button('组合匹配', 'company-bank-group', rowId)) : ''}${assistantPanel('matching', result)}`;
  }

  function bankCorrectionEditor(rowId) {
    const row = book().bankRows.find(item => item.id === rowId);
    return `<p>${safe(row.externalId)} · ${safe(accountName(row.accountId))} · 当前金额 ${amount(row.amountMinor)}</p>
      ${note('依据银行原始资料更正当前期间的未匹配流水。原导入记录会留档。')}
      ${form('bank-correct', `${hidden('bankRowId', rowId)}<label>入账日期${input('date', row.date, 'type="date" required')}</label>
        <label>金额（元，收正付负）${moneyInput('amount', formatMinor(row.amountMinor))}</label>
        <label class="wide">摘要${input('description', row.description, 'maxlength="300"')}</label>
        <label>更正依据${input('evidenceRef', '', 'required maxlength="250"')}</label>
        <label>更正原因${input('reason', '', 'required maxlength="250"')}</label>
        ${actions(submit('确认更正流水'))}`)}`;
  }

  function bankCorrectionDetails(rowId) {
    const history = companyBankRowCorrectionHistory(book(), rowId);
    return `<ul class="company-group-items">${history.map(item => `<li><div><strong>${safe(item.reason)}</strong>
      <p class="company-evidence">依据 ${safe(item.evidenceRef)}</p><p>更正前 ${safe(item.before.date)} · ${amount(item.before.amountMinor)} · ${safe(item.before.description)}</p>
      <p>更正后 ${safe(item.after.date)} · ${amount(item.after.amountMinor)} · ${safe(item.after.description)}</p></div></li>`).join('')}</ul>`;
  }

  function bankGroupOption(name, value, reference, date, description, minor) {
    return `<label class="company-group-option" data-bank-group-option>
      <input type="checkbox" name="${safe(name)}" value="${safe(value)}"><span>${safe(reference)}
        <small>${safe(date)} · ${safe(description)}</small></span><strong>${amount(minor)}</strong></label>`;
  }

  function bankGroupOptions(title, options) {
    return `<fieldset class="wide company-group-options"><legend>${safe(title)}</legend>
      ${options.length ? `<input type="search" data-company-group-filter aria-label="筛选${safe(title)}" placeholder="按编号、日期或摘要筛选">
        <div class="company-group-option-list">${options.join('')}</div>` : note('当前窗口内无可用记录。')}</fieldset>`;
  }

  function bankFeeOptions(row) {
    const used = new Set([...book().matches, ...(book().bankMatchGroups ?? []).flatMap(companyBankGroupVoucherLines)]
      .map(({ voucherId, lineIndex }) => JSON.stringify([voucherId, lineIndex])));
    const expenses = new Set(book().accounts.filter(account => account.kind === 'expense').map(account => account.id));
    return book().vouchers.flatMap(voucher => {
      if (voucher.status !== 'posted' || voucher.lines.length !== 2 || book().closedPeriods.includes(voucher.date.slice(0, 7))
        || companyBankMatchDayDistance(row.date, voucher.date) > COMPANY_BANK_MATCH_MAX_DAYS) return [];
      const lineIndex = voucher.lines.findIndex(line => line.accountId === row.accountId && line.side === 'credit');
      if (lineIndex < 0 || used.has(JSON.stringify([voucher.id, lineIndex]))) return [];
      const expense = voucher.lines[1 - lineIndex];
      if (expense.side !== 'debit' || !expenses.has(expense.accountId)) return [];
      return voucher.sourceRefs.map(feeEvidenceRef => [JSON.stringify({ feeLine: { voucherId: voucher.id, lineIndex }, feeEvidenceRef }),
        `${voucher.number} · ${voucher.summary} · ${money(voucher.lines[lineIndex].amountMinor)} · ${feeEvidenceRef}`]);
    });
  }

  function bankGroupDialog(rowId) {
    const { row, matched, closed: locked, bankRows: related, voucherEntries } = companyBankGroupPool(book(), rowId);
    if (matched || locked) return note('该流水已匹配或已随月结锁定。');
    const suggestions = suggestCompanyBankGroups(book(), rowId);
    const candidates = suggestions.candidates.map(candidate => `<article class="company-variance">
      <h3>${safe(bankGroupTypes[candidate.type])} · ${amount(candidate.totalMinor)}</h3>
      <p>${candidate.bankRowIds.length} 笔流水 · ${candidate.voucherLines.length} 条分录 · 相隔 ${candidate.daySpan} 天</p>
      <p class="company-evidence">${safe(candidate.bankRows.map(row => row.externalId).join('、'))}<br>${safe(candidate.voucherEntries.map(entry => `${entry.number} 第 ${entry.lineIndex + 1} 行`).join('、'))}</p>
      ${actions(button('选择此组合', 'company-bank-group-select', JSON.stringify([rowId, candidate.id])))}</article>`);
    const manual = form('bank-group-preview', `${hidden('anchor', rowId)}
      ${bankGroupOptions('同方向其他银行流水', related.map(item =>
        bankGroupOption('extraBankRows', item.id, item.externalId, item.date, item.description, item.amountMinor)))}
      ${bankGroupOptions('同方向账簿分录', voucherEntries.map(entry => bankGroupOption('voucherEntries',
        JSON.stringify({ voucherId: entry.voucherId, lineIndex: entry.lineIndex }), `${entry.number} 第 ${entry.lineIndex + 1} 行`,
        entry.date, entry.summary, entry.amountMinor)))}
      <label class="wide">单独记账的手续费及依据（可选）${select('fee', [['', '没有合并扣收的手续费'], ...bankFeeOptions(row)], '', false)}</label>
      <p class="wide muted">净结算含手续费时，先根据收费凭据单独审核记账，再从这里选手续费凭证和它的来源编号。费用分录不用在上方重复选。</p>
      ${actions(submit('预览手动组合'))}`);
    return `<p>${safe(row.externalId)} · ${safe(row.date)} · ${amount(row.amountMinor)}</p>
      ${note(`业务流水和分录须为同一银行科目、同一收付方向。计入已证实的手续费后，两侧合计须相等。日期跨度最多 ${COMPANY_BANK_MATCH_MAX_DAYS} 天，每侧最多 ${COMPANY_BANK_MATCH_MAX_LEGS} 条。`)}
      ${suggestions.ambiguous ? note('有多个可行组合，请按回单或结算清单逐项核对。') : ''}
      ${suggestions.searchLimited ? note('候选搜索已达到上限，可用下方手动选择。') : ''}
      ${candidates.length ? `<div class="company-group-candidates">${candidates.join('')}</div>` : note('暂未找到组合候选。')}
      <details class="company-detail"${candidates.length ? '' : ' open'}><summary>手动选择组合</summary>
      ${note('当前流水已包含在内。可按回单或结算清单确认多笔对多笔。')}${manual}</details>`;
  }

  function filterBankGroup(field) {
    const term = field.value.trim().toLowerCase();
    for (const option of field.closest('fieldset').querySelectorAll('[data-bank-group-option]')) {
      option.hidden = !option.textContent.toLowerCase().includes(term) && !option.querySelector('input').checked;
    }
  }

  function bankGroupParts(group) {
    const rowsById = new Map(book().bankRows.map(row => [row.id, row]));
    const vouchersById = new Map(book().vouchers.map(voucher => [voucher.id, voucher]));
    const entryFor = ({ voucherId, lineIndex }) => {
      const voucher = vouchersById.get(voucherId);
      const line = voucher.lines[lineIndex];
      const signed = line.side === 'debit' ? BigInt(line.amountMinor) : -BigInt(line.amountMinor);
      return { voucherId, lineIndex, date: voucher.date, number: voucher.number, summary: voucher.summary, amountMinor: signed.toString() };
    };
    return {
      rows: group.bankRowIds.map(id => rowsById.get(id)),
      entries: group.voucherLines.map(entryFor), fee: group.feeLine ? entryFor(group.feeLine) : null, feeEvidenceRef: group.feeEvidenceRef,
    };
  }

  function bankGroupItem(reference, date, description, minor, action = '') {
    return `<li><span><strong>${safe(reference)}</strong><small>${safe(date)} · ${safe(description)}</small></span>
      <span class="company-group-amount">${amount(minor)}${action}</span></li>`;
  }

  function bankGroupSummary({ rows, entries, fee, feeEvidenceRef }) {
    const total = rows.reduce((sum, row) => sum + BigInt(row.amountMinor), 0n);
    const gross = entries.reduce((sum, entry) => sum + BigInt(entry.amountMinor), 0n);
    const sum = fee ? `账簿业务 ${amount(gross.toString())}，手续费 ${amount(fee.amountMinor)}，银行净额 ${amount(total.toString())}` : `两侧各 ${amount(total.toString())}`;
    const voucherItem = entry => bankGroupItem(`${entry.number} 第 ${entry.lineIndex + 1} 行`, entry.date, entry.summary, entry.amountMinor,
      button('查看凭证', 'company-view-voucher', entry.voucherId));
    return `<div class="company-notice"><p>${safe(accountName(rows[0].accountId))} · ${sum}</p></div>
      <h3>银行流水 · ${rows.length} 笔</h3><ul class="company-group-items">${rows.map(row =>
        bankGroupItem(row.externalId, row.date, row.description, row.amountMinor)).join('')}</ul>
      <h3>已记账分录 · ${entries.length} 条</h3><ul class="company-group-items">${entries.map(voucherItem).join('')}</ul>
      ${fee ? `<h3>已记账手续费</h3><ul class="company-group-items">${voucherItem(fee)}</ul><p class="company-evidence">收费依据 ${safe(feeEvidenceRef)}</p>` : ''}`;
  }

  function reviewBankGroup(proposal) {
    const preview = op(proposal.feeLine ? 'bank.match-fee' : 'bank.match-group', { ...proposal, evidenceRef: '核对预览' });
    applyCompanyOperation(book(), preview);
    state().bankGroupPreview = proposal;
    openDialog('核对组合', `${bankGroupSummary(bankGroupParts(proposal))}
      ${form('bank-group-confirm', `<label class="wide">核对依据${input('evidenceRef', '', 'required maxlength="250" placeholder="银行回单号、结算清单编号或其他依据"')}</label>
      ${actions(submit('确认组合匹配'))}`)}`);
  }

  function viewBankGroup(groupId) {
    const group = (book().bankMatchGroups ?? []).find(item => item.id === groupId);
    if (!group) throw new Error('未找到该组合。');
    const parts = bankGroupParts(group);
    const locked = [...parts.rows, ...parts.entries, ...(parts.fee ? [parts.fee] : [])]
      .some(item => book().closedPeriods.includes(item.date.slice(0, 7)));
    return `${bankGroupSummary(parts)}<p class="company-evidence">核对依据 ${safe(group.evidenceRef)}</p>
      ${locked ? note('涉及已月结期间，整组已锁定') : actions(button('撤销整组匹配', 'company-bank-group-remove', groupId))}`;
  }

  function closeView() {
    const { trial, checklist } = companyPeriodChecks(book(), period());
    const reopenAllowed = book().closedPeriods.at(-1) === period();
    const reopens = book().operations.filter(operation => operation.type === 'period.reopen' && operation.data.period === period());
    return header('试算与月结', book().name) + panel('月结检查', `<div class="company-notice"><strong>${closed() ? '本期已月结' : '本期未月结'}</strong></div>
      ${closeChecklist(checklist.checks)}
      <div class="company-actions">${!closed() ? button('确认月结', 'company-close-period', '', true) : '<a href="#company-tax">查看小规模增值税底稿</a>'}
      ${reopenAllowed ? button('重新打开本期', 'company-reopen-period') : ''}<a href="#company-reports">打开财务概览</a>
      ${button('月度复核包', 'company-period-review')}</div>
      ${reopens.length ? `<details class="company-detail"><summary>重新打开期间记录 · ${reopens.length} 次</summary><ul>${reopens.map(operation =>
        `<li>${safe(operation.data.reason)}</li>`).join('')}</ul></details>` : ''}`) +
      (!closed() && period().endsWith('-12') ? panel('年末损益结转', `${note('选定经核对的权益科目，预览全年尚未结转的收入与费用。生成后仍需审核和记账。')}
        ${button('预览年末损益结转', 'company-carry-period')}`) : '') +
      panel('科目余额试算', `<p>本期借方发生额 ${amount(trial.totalDebitMinor)} · 贷方发生额 ${amount(trial.totalCreditMinor)}</p>
      ${table(['编号与科目', '期初余额', '本期借方', '本期贷方', '期末余额'], trial.rows.filter(row =>
        [row.openingMinor, row.debitMinor, row.creditMinor, row.closingMinor].some(value => value !== '0')).map(row =>
        [`${safe(row.accountId)} ${safe(row.name)}`, reportAccountValue(row.openingMinor), reportAccountValue(row.debitMinor),
          reportAccountValue(row.creditMinor), reportAccountValue(row.closingMinor)]))}
      ${note('科目期初及期末余额按借方为正、贷方为负展示。')}`);
  }

  function closeChecklist(checks) {
    return `<ul class="company-gap-list">${checks.map(check =>
      `<li>${check.passed ? '通过' : '待处理'} · ${safe(check.passed ? check.label : check.message)}</li>`).join('')}</ul>`;
  }

  function showPeriodReview() {
    const review = compileCompanyPeriodReview(getRecord(), period());
    const crossMonth = review.bank.rows.filter(row => row.date.slice(0, 7) !== review.period).length;
    const taxStatus = review.vat.reviewSaved ? '底稿复核已保存' : review.vat.formConfirmationNeeded ? '待核对申报表' : '待生成或复核';
    openDialog('月度复核包', `<p>${safe(review.company.name)} · ${safe(review.period)} · ${review.status === 'closed' ? '已月结' : '未月结'}</p>
      <div class="company-metrics">
        <div><small>本月凭证</small><strong>${review.vouchers.length} 张</strong></div>
        <div><small>银行流水</small><strong>${review.bank.rows.length} 笔</strong></div>
        <div><small>跨月关联流水</small><strong>${crossMonth} 笔</strong></div></div>
      <h3 class="company-detail">关账核对</h3>${closeChecklist(review.checks)}
      <p class="company-detail">增值税所属期 ${safe(review.vat.filingPeriod ?? '待核验')} · ${taxStatus}</p>
      ${note('包含本月凭证、银行对账和资金明细，以及核对本月所需的跨月凭证来源。金额按整数分导出，供会计内部复核。')}
      ${actions(button('下载月度复核包', 'company-download-period-review', '', true))}`);
  }

  function reportMetric(label, value) {
    return `<div><span class="muted">${safe(label)}</span><strong>${amount(value)}</strong></div>`;
  }

  function reportBreakdownButton(accountId, scope, label = '查看明细', page = 0) {
    return button(label, 'company-report-detail', JSON.stringify([accountId, scope, page]));
  }

  function reportAccountValue(value, opposite = false) {
    return `<span class="company-report-money">${amount(value)}</span>${opposite ? '<small class="company-direction">反向</small>' : ''}`;
  }

  function reportsView() {
    const { balance, income, openingConfirmed, periodClosed, yearToDateFrom, yearToDateClosed } = companyFinancialReports(book(), period());
    const completeness = !openingConfirmed ? '期初尚未确认，金额会随期初录入变动。' : periodClosed ? '所选月份已月结。' : '所选月份尚未月结，金额会随记账变动。';
    const positionRows = balance.rows.filter(row => row.hasActivity).map(row => [
      `<span class="company-account-label">${safe(row.name)}<small>${safe(row.accountId)} · ${accountKinds[row.kind]}</small></span>`,
      reportAccountValue(row.amountMinor, row.abnormal), reportBreakdownButton(row.accountId, 'balance'),
    ]);
    positionRows.push(['<span class="company-account-label">累计账面损益<small>计入权益</small></span>', reportAccountValue(balance.accumulatedResultMinor),
      reportBreakdownButton(ACCUMULATED_RESULT_ACCOUNT, 'balance')]);
    const incomeRows = income.rows.filter(row => row.hasActivity).map(row => [
      `<span class="company-account-label">${safe(row.name)}<small>${safe(row.accountId)} · ${accountKinds[row.kind]}</small></span>`,
      `${reportAccountValue(row.monthlyMinor, row.monthlyAbnormal)}${reportBreakdownButton(row.accountId, 'monthly')}`,
      `${reportAccountValue(row.yearToDateMinor, row.yearToDateAbnormal)}${reportBreakdownButton(row.accountId, 'year-to-date')}`,
    ]);
    return header('财务概览', `${book().name} · 内部管理`) +
      `<div class="company-notice"><p>${safe(completeness)} 各项金额按已记账凭证汇总。</p></div>` +
      panel('资产负债概览', `<div class="company-metrics company-report-summary">
        ${reportMetric('资产合计', balance.assetsMinor)}${reportMetric('负债合计', balance.liabilitiesMinor)}${reportMetric('所有者权益合计', balance.equityMinor)}</div>
        <p class="company-report-check">${balance.balanced ? '资产合计与负债及权益合计相等' : `资产与负债及权益差额 ${amount(balance.differenceMinor)}`}</p>
        ${note('权益合计包含已记账权益科目余额和累计账面损益。')}
        <div class="company-report-table">${table(['会计科目', '期末余额', '来源'], positionRows)}</div>`) +
      panel('损益概览', `<div class="company-report-periods">${[[income.monthly, '本月'], [income.yearToDate, '本年累计']].map(([totals, title]) =>
        `<div class="company-report-period"><h3>${title}</h3><div class="company-metrics">
          ${reportMetric('收入', totals.revenueMinor)}${reportMetric('成本及费用', totals.expenseMinor)}${reportMetric('账面损益', totals.resultMinor)}</div></div>`).join('')}</div>
        ${note(`本年累计自 ${yearToDateFrom} 起，${yearToDateClosed ? '所含月份均已月结' : '包含未月结月份'}。`)}
        ${incomeRows.length ? `<div class="company-report-table">${table(['会计科目', '本月', '本年累计'], incomeRows)}</div>` : note('所选范围内尚无已记账的收入或费用分录。')}`) +
      cashMovementPanel();
  }

  function cashDetailButton(scope, label, page = 0) {
    return button(label, 'company-cash-detail', JSON.stringify([scope, page]));
  }

  function cashMovementPanel() {
    const { accounts: selected, monthly, yearToDate } = companyCashMovement(book(), period());
    return panel('资金变动概览', `${note(`资金范围包括 ${selected.map(account => account.name).join('、')}。按单张已记账凭证的资金净额汇总，供内部核对。`)}
      <div class="company-report-periods">${[[monthly, '本月', 'monthly'], [yearToDate, '本年累计', 'yearToDate']].map(([item, label, scope]) =>
        `<div class="company-report-period"><h3>${label}</h3><div class="company-metrics">
          ${reportMetric('流入', item.inflowMinor)}${reportMetric('流出', item.outflowMinor)}${reportMetric('净变动', item.netMinor)}</div>
          <p class="company-detail">期初 ${amount(item.openingMinor)} · 期末 ${amount(item.endingMinor)}</p>
          ${item.balanced ? '' : note('期初、发生额与期末存在差额，请核对')}${cashDetailButton(scope, `查看${label}资金明细`)}</div>`).join('')}</div>`);
  }

  function cashMovementDetail(scope, pageIndex) {
    const summary = companyCashMovement(book(), period());
    const item = scope === 'yearToDate' ? summary.yearToDate : summary.monthly;
    const start = pageIndex * 30;
    const rows = item.entries.slice(start, start + 30).map(entry => [
      `<span class="company-account-label">${safe(entry.number)}<small>${safe(entry.date)} · ${safe(entry.summary)}</small></span>`,
      `<span class="company-account-label">${reportAccountValue(entry.netMinor)}${entry.legs.map(leg =>
        `<small>${safe(leg.accountName)} ${amount(leg.signedMinor)}</small>`).join('')}</span>`,
      button('查看凭证', 'company-view-voucher', entry.voucherId),
    ]);
    return `<p>${safe(item.from)} 至 ${safe(item.through)} · 净变动 ${amount(item.netMinor)}</p>
      ${rows.length ? `<div class="company-report-table">${table(['凭证', '资金分录', '来源'], rows)}</div>` : note('该范围没有已记账的资金分录。')}
      ${actions(pageIndex > 0 ? cashDetailButton(scope, '上一页', pageIndex - 1) : '',
        start + 30 < item.entries.length ? cashDetailButton(scope, '下一页', pageIndex + 1) : '')}`;
  }

  function reportDetails(accountId, scope, pageIndex) {
    const detail = companyReportAccountDetail(book(), period(), accountId, scope);
    const label = { balance: '期末余额', monthly: '本月净额', 'year-to-date': '本年累计净额' }[scope];
    const pageSize = 30;
    const start = pageIndex * pageSize;
    const showAccount = accountId === ACCUMULATED_RESULT_ACCOUNT;
    const rows = detail.lines.slice(start, start + pageSize).map(line => [
      `<span class="company-account-label">${safe(line.number)}<small>${safe(line.date)} · ${safe(line.summary)}</small>${showAccount ? `<small>${safe(line.accountName)}</small>` : ''}</span>`,
      `<span class="company-account-label">${reportAccountValue(line.amountMinor)}<small>${line.side === 'debit' ? '借方' : '贷方'}</small></span>`,
      button('查看凭证', 'company-view-voucher', line.voucherId),
    ]);
    return `<h3>${safe(detail.name)} · ${safe(label)} ${amount(detail.amountMinor)}</h3>
      ${note(`${detail.from} 至 ${detail.period} 月末`)}
      ${detail.openingLines.length ? `<h3>建账期初</h3><div class="company-report-table company-detail">${table(['借贷方向', '金额'], detail.openingLines.map(line =>
        [line.side === 'debit' ? '借' : '贷', amount(line.amountMinor)]))}</div>` : ''}
      <h3>已记账分录 · ${detail.lines.length} 条</h3>
      ${rows.length ? `<div class="company-report-table">${table(['凭证', '金额', '来源'], rows)}</div>` : note('该范围没有已记账分录。')}
      ${actions(pageIndex > 0 ? reportBreakdownButton(accountId, scope, '上一页', pageIndex - 1) : '',
        start + pageSize < detail.lines.length ? reportBreakdownButton(accountId, scope, '下一页', pageIndex + 1) : '')}`;
  }

  function taxPeriod() {
    return book().profile.vatPeriod === 'quarterly'
      ? `${period().slice(0, 4)}-Q${Math.ceil(Number(period().slice(5)) / 3)}` : period();
  }

  function taxEligibility() {
    const { profile, closedPeriods } = book();
    const months = smallScaleVatPeriodMonths(taxPeriod(), profile.vatPeriod);
    const issues = [];
    if (!profile.confirmed || profile.vatStatus !== 'small-scale' || profile.accountingStandard !== 'small-enterprise') {
      issues.push('请先在公司设置核对主体、会计制度、增值税身份和申报频次。');
    }
    if (profile.region !== 'guangdong') issues.push('当前税务规则覆盖广东范围内符合条件的主管地区。');
    const unclosed = months.filter(month => !closedPeriods.includes(month));
    if (unclosed.length) issues.push(`请先完成 ${unclosed.join('、')} 的月结。`);
    for (const change of vatEvidenceIssues(getRecord(), months)) {
      issues.push(`销售事实 ${change.fact.evidenceId} 所关联的 ${change.number} 已由 ${change.reversal} 对冲，请复核该事实和税务处理。`);
    }
    return { months, issues };
  }

  function taxFacts(months) {
    return activeVatFacts(getRecord()).filter(fact => months.includes(fact.occurredOn.slice(0, 7)));
  }

  function calculateTax(configuration, months) {
    return prepareSmallScaleVatDraft({ period: taxPeriod(), filingCycle: book().profile.vatPeriod,
      status: book().profile.vatStatus, jurisdiction: book().profile.region,
      cityTaxRatePercent: configuration.rate, factsConfirmed: configuration.confirmed, official: configuration.official,
      zeroConfirmed: configuration.zeroConfirmed,
      sales: taxFacts(months) });
  }

  function taxConfiguration() {
    return getRecord().vatReviews?.[taxPeriod()] ?? null;
  }

  function taxFactsEditor() {
    const valid = eligibleVatVouchers(book());
    return form('tax-fact', `<label class="wide">关联已记账凭证${select('voucherId', [['', '请选择'], ...valid.map(voucher =>
      [voucher.id, `${voucher.number} ${voucher.summary}`])])}</label>
      <label>纳税义务发生日${input('occurredOn', `${period()}-01`, `type="date" min="${safe(book().profile.startDate)}" required`)}</label>
      <label>业务来源编号${input('evidenceId', '', 'maxlength="120" required')}</label>
      <label>销售金额（元）${moneyInput('amount')}</label>
      <label>金额口径${select('gross', [['', '请选择'], ['net', '不含税'], ['gross', '含 1% 增值税']])}</label>
      <label>开票状态${select('invoice', [['', '请选择'], ['ordinary', '已开普票'], ['none', '未开票']])}</label>
      <p class="wide muted">仅录入适用 3% 减按 1% 且归入主表服务栏的境内服务。日期与金额由原业务资料确定。</p>
      ${actions(submit('确认销售事实'))}`);
  }

  function taxEditor(config, canZero) {
    return form('tax-build', `${book().profile.demo ? '' : `<label class="wide">本期电子税务局申报表${select('vatForm',
      [['', '核对当期页面后选择'], [COMPANY_VAT_NATIONAL_FORM, '国家税务总局 2026 年第 6 号表'], ['pilot', '试点新版申报表'],
        ['unknown', '尚未确认或使用其他表样']], config?.vatForm)}</label>
      ${config && !companyVatReviewUsable(getRecord(), config) ? '<p class="wide muted">已保留上次输入。确认本期申报表后重新生成底稿。</p>' : ''}`}
      <label>城建税适用税率${select('rate', [['', '按主管税务机关核验'], ['7', '7%'], ['5', '5%'], ['1', '1%']], config?.rate)}</label>
      <label class="wide company-check"><input type="checkbox" name="confirmed" required${config?.confirmed ? ' checked' : ''}>已核对全部申报事实与适用范围，包括未开票收入</label>
      ${canZero ? `<label class="wide company-check"><input type="checkbox" name="zeroConfirmed"${config?.zeroConfirmed ? ' checked' : ''}>已确认整个所属期无销售及其他增值税业务</label>
        <p class="wide muted">无业务确认需涵盖开票、未开票、免税、视同销售、红冲退款、预缴及其他增值税事项。</p>` : ''}
      <p class="wide muted">仅限符合条件的境内设计、咨询等服务。出现专票、红冲退款、差额征税、不动产、放弃减免、预缴、跨境或本期身份变动时，需按实际业务另行核验。</p>
      <details class="wide"${config?.official && Object.keys(config.official).length ? ' open' : ''}><summary>${book().profile.demo ? '合成预填数字' : '手工填入电子税务局预填值'}</summary>
        <p class="muted">金额单位为元，留空表示未提供。${book().profile.demo ? '演示差额由合成预填数字产生。' : '从当期申报界面逐项核对和录入。'}</p>
        <div class="form-grid">${companyTaxCompareFields.map(([key, label]) => `<label>${safe(label)}${moneyInput(key,
          config?.official?.[key] === undefined ? '' : formatMinor(config.official[key]), false)}</label>`).join('')}</div></details>
      ${actions(submit('生成申报底稿'))}`);
  }

  function taxOutput(draft, config) {
    if (draft.state !== 'ready') return panel('底稿待处理', `<ul>${draft.issues.map(issue =>
      `<li>${safe(issue.message)}</li>`).join('')}</ul>`);
    const fields = new Map(draft.fields.map(field => [field.key, field]));
    const difference = explainCompanyDifferences(draft.fields.filter(field => Object.hasOwn(config.official, field.key)), config.official);
    const metrics = [['salesMinor', '不含税销售额'], ['vatMinor', '应补增值税'], ['totalDueMinor', '应补税费合计']].map(([key, label]) => {
      const field = fields.get(key);
      return `<div><span class="muted">${safe(label)}</span><strong>${amount(field.amountMinor)}</strong></div>`;
    });
    return panel(draft.title ?? '小规模申报底稿', `<div class="company-metrics">${metrics.join('')}</div>
      ${draft.zeroActivity ? note('此底稿记录已确认的无业务口径。请到电子税务局核对本期实际申报要求。') : ''}
      <p class="muted">${safe(draft.rules.formColumn)} · 规则 ${safe(draft.ruleVersion)}</p>
      <details class="company-detail"><summary>查看申报栏次、计算依据和明细来源</summary>
        ${draft.fields.map(field => `<details class="company-detail"><summary>${field.formLine ? `第 ${field.formLine} 栏 · ` : ''}${safe(field.label)} ${amount(field.amountMinor)}</summary>
          <p>${safe(field.formula)}</p><p class="company-evidence">业务来源 ${safe(field.evidenceIds.join('、') || '无')}</p>
          <p>${field.policyUrls.map((url, index) => `<a href="${safe(url)}" target="_blank" rel="noreferrer">官方依据 ${index + 1}</a>`).join(' · ')}</p></details>`).join('')}
        ${draft.vatReductionDetail.map(row => `<p>减免税申报明细 · ${safe(row.code)} · 本期实际抵减 ${amount(row.appliedMinor)}</p>`).join('')}
      </details>${actions(button('下载底稿 JSON', 'company-export-tax'))}`) + panel('预填对比与差额', difference.rows.length ?
      `<p class="muted">${book().profile.demo ? '合成预填' : '手工录入预填'} · 差额 = 底稿减预填 · 本地规则解释</p>
       <div class="company-variances">${difference.rows.map((row, index) => `<article class="company-variance"><h3>${safe(row.label)}</h3><small>复核编号 F${index + 1}</small>
         <dl><div><dt>底稿</dt><dd>${amount(row.amountMinor)}</dd></div><div><dt>预填</dt><dd>${amount(row.officialMinor)}</dd></div>
         <div><dt>差额</dt><dd>${amount(row.deltaMinor)}</dd></div></dl><p>${safe(row.guidance)}</p></article>`).join('')}</div>
       ${assistantPanel('difference', difference)}` : note('录入电子税务局预填数字后，可以查看逐栏差额。'));
  }

  function taxView() {
    const { months, issues } = taxEligibility();
    const config = taxConfiguration();
    const draft = !issues.length && companyVatReviewUsable(getRecord(), config) ? calculateTax(config, months) : null;
    const facts = taxFacts(months);
    const rows = facts.map(fact => [safe(fact.occurredOn), safe(fact.evidenceId),
      button(book().vouchers.find(voucher => voucher.id === fact.voucherId).number, 'company-view-voucher', fact.voucherId),
      fact.invoice === 'ordinary' ? '已开普票' : '未开票',
      amount(fact.amountMinor), fact.gross ? '含税' : '不含税', button('更正', 'company-tax-void', fact.id)]);
    const allFacts = new Map(getRecord().vatFacts.map(fact => [fact.id, fact]));
    const recentCorrections = (getRecord().voidedVatFacts ?? []).filter(event => months.includes(allFacts.get(event.factId)?.occurredOn.slice(0, 7)));
    return header('小规模增值税底稿', `${taxPeriod()} · ${taxCycles[book().profile.vatPeriod]}申报`) +
      `<div class="company-notice"><strong>工作底稿 · 供登录电子税务局复核</strong><p>覆盖 ${safe(SMALL_SCALE_VAT_RULES.effectiveFrom.slice(0, 4))}—${safe(SMALL_SCALE_VAT_RULES.effectiveThrough.slice(0, 4))} 年，${safe(SMALL_SCALE_VAT_RULES.scope)}。</p></div>` +
      (draft ? taxOutput(draft, config) : '') + panel('已确认的销售事实', `${rows.length ? table(['纳税义务日', '来源编号', '凭证号', '开票状态', '原始金额', '金额口径', '操作'], rows) : note('本期尚无销售事实。')}
        ${eligibleVatVouchers(book()).length ? actions(button('新增销售事实', 'company-tax-fact')) : note('录入销售事实前需具备有效的已记账业务凭证。')}
        ${recentCorrections.length ? `<details class="company-detail"><summary>查看销售事实更正记录</summary><ul>${recentCorrections.map(event =>
          `<li>${safe(allFacts.get(event.factId).evidenceId)} · ${safe(event.reason)}</li>`).join('')}</ul></details>` : ''}`) +
      panel('底稿输入与预填对照', issues.length ? `<ul>${issues.map(issue => `<li>${safe(issue)}</li>`).join('')}</ul>` : taxEditor(config, facts.length === 0));
  }

  function recognitionResult() {
    const result = state().recognition;
    if (!result) return '';
    const otherPeriod = result.date && !result.date.startsWith(period());
    const beforeStart = result.date && result.date < book().profile.startDate;
    return `<div class="company-detail"><h3>本地识别结果</h3>
      <p>${safe(evidenceTypes[result.kind])} · ${safe(result.date ?? '日期待核对')} · ${amount(result.amountMinor)}</p>
      <p class="company-evidence">编号 ${safe(result.reference ?? '待核对')}</p>
      ${result.issues.length ? `<ul>${result.issues.map(issue => `<li>${safe(issue)}</li>`).join('')}</ul>` : ''}
      ${beforeStart ? note('凭证日期早于建账日，请核对原件。') : otherPeriod ? note('凭证日期与本期不符，请先切换会计期间。') : ''}
      ${actions(!closed() && !otherPeriod && !beforeStart ? button('填制凭证', 'company-recognized-voucher') : '',
        button('清除结果', 'company-clear-recognition'))}${assistantPanel('recognition', result)}</div>`;
  }

  function assistantPanel(task, result) {
    if (location.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)
      || globalThis.Capacitor?.getPlatform?.() === 'android') return '';
    const dto = previewCompanyAssistantRequest(task, result);
    if (task === 'matching' && !dto.candidates.some(item => item.available)) return '';
    return `<details class="company-detail company-assist"><summary>可选 AI 建议</summary>
      <p class="muted">仅在本机服务已配置 OpenAI 时可用。只发送下列标记，原文、日期、金额和原始编号留在本机。</p>
      <pre class="company-output">${safe(JSON.stringify(dto, null, 2))}</pre>
      ${form('ai', `${hidden('dto', JSON.stringify(dto))}<label class="wide company-check"><input type="checkbox" name="consent" required>同意将上面的标记发送给 AI 服务</label>
        ${actions(submit('请求 AI 建议'))}<output class="wide company-ai-output" role="status"></output>`)}</details>`;
  }

  async function bankPreview(fields, data) {
    const file = fields.get('csvFile');
    if (file?.name && data.csv) throw new Error('请选择一个文件或粘贴一种来源。');
    if (file?.size > 4 * 1024 * 1024) throw new Error('银行文件超过 4 MiB，请分批。');
    const filename = file?.name || '粘贴的 CSV';
    const parsed = await readCompanyBankFile(file?.name ? { filename, bytes: new Uint8Array(await file.arrayBuffer()) } : { text: data.csv });
    parsed.sheets = parsed.sheets.filter(sheet => sheet.rows.length > 0);
    state().bankSource = { file: parsed, filename, accountId: data.accountId, sheetIndex: 0 };
    delete state().bankPreview;
    const first = parsed.sheets[0]?.rows[0];
    if (parsed.format === 'CSV' && first?.cells.join(',') === bankColumns.join(',')) {
      state().bankSource.headerLine = first.line;
      state().bankSource.mapping = { mode: 'signed', date: 0, externalId: 1, amount: 2, description: 3 };
      bankMappedPreview();
      return;
    }
    showBankMapping();
  }

  function bankMappedPreview() {
    const source = state().bankSource;
    const sheet = source.file.sheets[source.sheetIndex];
    const result = mapCompanyBankRows(sheet, { headerLine: source.headerLine, mapping: source.mapping,
      firstLine: source.firstLine, lastLine: source.lastLine, accountId: source.accountId, period: period() });
    if (result.errors.length) {
      openDialog('银行文件待核对', `<p>发现 ${result.errors.length} 项问题。请复核原文件或映射后，再预览整个批次。</p>
        <ul class="company-gap-list">${result.errors.slice(0, 20).map(issue => `<li>${issue.line ? `第 ${issue.line} 行 · ` : ''}${safe(issue.message)}</li>`).join('')}</ul>
        ${actions(button('返回字段映射', 'company-bank-mapping'))}`);
      return;
    }
    const originalSheet = source.file.format === 'XLSX' ? sheet.name : '';
    const rows = result.rows.map((row, index) => ({ ...row, source: { filename: source.filename, sheet: originalSheet, line: result.rowLines[index] } }));
    const previewOp = op('bank.import', { rows });
    const preview = appendCompanyOperations(getRecord(), [previewOp]);
    const inserted = preview.snapshot.bankRows.length - book().bankRows.length;
    state().bankPreview = { operation: previewOp, period: period() };
    const excelAdjusted = result.preview.filter(item => item.normalizedExcelCents).length;
    openDialog('确认银行流水导入', `${note(`${source.filename}${originalSheet ? ` · ${originalSheet}` : ''}，读取 ${rows.length} 行，新增 ${inserted} 条，重复 ${rows.length - inserted} 条。`)}
      ${excelAdjusted ? note(`${excelAdjusted} 行含 Excel 数值尾差，已按文件显示的两位小数预览，请核对金额。`) : ''}
      <div class="company-report-table">${table(['银行流水', '金额', '摘要'], rows.slice(0, 25).map(row => [
        `<span class="company-account-label">${safe(row.externalId)}<small>${safe(row.date)} · 第 ${row.source.line} 行</small></span>`,
        reportAccountValue(row.amountMinor), safe(row.description),
      ]))}</div>
      ${rows.length > 25 ? note('表格显示前 25 行，确认时提交整个批次。') : ''}
      ${form('bank-import', actions(submit('确认导入银行流水'), button('返回字段映射', 'company-bank-mapping')))}`);
  }

  function downloadTax() {
    const { months, issues } = taxEligibility();
    const config = taxConfiguration();
    if (issues.length || !companyVatReviewUsable(getRecord(), config)) throw new Error('请先核对本期申报表并生成可复核底稿。');
    const draft = calculateTax(config, months);
    if (draft.state !== 'ready') throw new Error('请先解决底稿待核对事项。');
    const contents = { format: 'ledger-company-vat-draft', version: 1, demo: book().profile.demo,
      exportedAt: new Date().toISOString(), companyName: book().name, ledgerRevision: book().revision,
      attestation: { factScopeConfirmed: config.confirmed, cityTaxRatePercent: config.rate, ...(config.zeroConfirmed ? { zeroConfirmed: true } : {}),
        ...(config.vatForm ? { vatForm: config.vatForm } : {}) }, draft,
      evidence: taxFacts(months).map(fact => ({ ...fact, voucherNumber: book().vouchers.find(voucher => voucher.id === fact.voucherId)?.number })) };
    return exportJson(contents, `Ledger-${book().profile.demo ? 'Demo-' : ''}VAT-Draft-${taxPeriod()}.json`);
  }

  async function requestAssistant(element, fields, data) {
    if (!fields.has('consent')) throw new Error('请确认是否发送预览中列出的标记。');
    element.elements.consent.checked = false;
    element.querySelector('output').textContent = '';
    let response;
    let result;
    try {
      response = await fetch('/v1/company-assist', { method: 'POST', cache: 'no-store', mode: 'same-origin', redirect: 'error',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ consent: true, dto: JSON.parse(data.dto) }) });
      result = await response.json();
    } catch {
      throw new Error('无法连接本机 AI 服务，仍可在本机核对。');
    }
    if (!response.ok) throw new Error(result.error?.code === 'not_found' ? '本机 AI 尚未启用。可以继续使用本地辅助。'
      : (result.error?.message ?? 'AI 建议暂不可用。'));
    const target = result.task === 'recognition' || result.selectedCode === 'none' ? '' : ' · ' + result.selectedCode;
    element.querySelector('output').textContent = `OpenAI 建议${target} · ${result.message}`;
  }

  async function submitForm(element, fields, data) {
    const action = element.dataset.form.slice('company-'.length);
    if (action === 'ai') {
      await requestAssistant(element, fields, data);
      return { preserveForm: true };
    }
    if (action === 'bank-preview') {
      await bankPreview(fields, data);
      return { preserveForm: true };
    }
    if (action === 'bank-sheet' || action === 'bank-header') {
      const source = state().bankSource;
      if (action === 'bank-sheet') source.sheetIndex = Number(data.sheetIndex);
      source.headerLine = data.headerLine ? Number(data.headerLine) : undefined;
      source.mapping = undefined;
      source.firstLine = undefined;
      source.lastLine = undefined;
      delete state().bankPreview;
      showBankMapping();
      return { preserveForm: true };
    }
    if (action === 'bank-map') {
      const source = state().bankSource;
      source.headerLine = Number(data.headerLine);
      source.firstLine = data.firstLine ? Number(data.firstLine) : undefined;
      source.lastLine = data.lastLine ? Number(data.lastLine) : undefined;
      source.mapping = { mode: data.mode };
      if (data.debitDirection) source.mapping.debitDirection = data.debitDirection;
      for (const key of ['date', 'externalId', 'description', 'currency', 'amount', 'direction', 'income', 'expense']) {
        source.mapping[key] = Number(data[key]);
      }
      delete state().bankPreview;
      bankMappedPreview();
      return { preserveForm: true };
    }
    if (action === 'bank-group-preview') {
      reviewBankGroup({ bankRowIds: [data.anchor, ...fields.getAll('extraBankRows')],
        voucherLines: fields.getAll('voucherEntries').map(item => JSON.parse(item)), ...(data.fee ? JSON.parse(data.fee) : {}) });
      return { preserveForm: true };
    }
    if (action === 'carry-preview') {
      const preview = companyProfitCarryPreview(book(), period(), data.equityAccountId);
      openDialog('核对损益结转草稿', `<p>${safe(preview.date)} · 待结转损益 ${amount(preview.resultMinor)}</p>
        ${preview.lines.length ? `<div class="company-report-table">${table(['科目', '方向', '金额'], preview.lines.map(line => [
          safe(accountName(line.accountId)), line.side === 'debit' ? '借' : '贷', amount(line.amountMinor)]))}</div>
        ${form('carry', `${hidden('period', preview.period)}${hidden('equityAccountId', preview.equityAccountId)}${actions(submit('生成结转草稿'))}`)}`
          : note('当前年度各损益科目已无待结转余额。')}`);
      return { preserveForm: true };
    }
    switch (action) {
      case 'profile':
        await send('profile.confirm', data);
        return '公司资料已确认。';
      case 'confirm-standard':
        await send('profile.confirm-standard', data);
        return '会计制度已确认。';
      case 'account':
        await send('account.add', { accountId: data.accountId, name: data.name, kind: data.kind, bank: fields.has('bank') });
        return '会计科目已新增。';
      case 'opening':
        await send('opening.set', { lines: fields.has('zero') ? [] : readLines(element, fields) });
        return '期初余额已确认。';
      case 'voucher': {
        const lines = readLines(element, fields);
        const sourceRefs = data.sourceRefs.split('\n').map(ref => ref.trim()).filter(Boolean);
        await send(data.voucherId ? 'voucher.update' : 'voucher.draft', { date: data.date, summary: data.summary, lines,
          sourceRefs, ...(data.voucherId ? { voucherId: data.voucherId } : {}) });
        if (fields.has('recognized')) delete state().recognition;
        state().period = data.date.slice(0, 7);
        location.hash = 'company-vouchers';
        return '凭证草稿已保存。';
      }
      case 'voucher-reverse':
        await send('voucher.reverse', data);
        state().period = data.date.slice(0, 7);
        location.hash = 'company-vouchers';
        return '对冲草稿已生成，审核记账后生效。';
      case 'carry':
        await send('voucher.carry', { period: data.period, equityAccountId: data.equityAccountId });
        location.hash = 'company-vouchers';
        return '结转草稿已生成，审核记账后生效。';
      case 'voucher-transition':
        if (!['approve', 'post', 'reject', 'void'].includes(data.transition)) throw new Error('凭证操作无效。');
        await send(`voucher.${data.transition}`, { voucherId: data.voucherId });
        if (['post', 'void'].includes(data.transition)) state().pendingVouchers = false;
        return '凭证状态已更新。';
      case 'statement':
        await send('bank.statement', { accountId: data.accountId, period: period(), reference: data.reference,
          openingMinor: parseMinor(data.opening), closingMinor: parseMinor(data.closing) });
        return '银行对账单余额已保存。';
      case 'bank-correct':
        await send('bank.correct', { bankRowId: data.bankRowId, date: data.date, amountMinor: parseMinor(data.amount),
          description: data.description, evidenceRef: data.evidenceRef, reason: data.reason });
        return '已更正银行流水并保留核对记录。';
      case 'bank-import': {
        const preview = state().bankPreview;
        if (!preview || preview.period !== period()) throw new Error('请预览本期的银行流水。');
        await update(record => appendCompanyOperations(record, [preview.operation]));
        delete state().bankPreview;
        delete state().bankSource;
        return '银行流水已导入。';
      }
      case 'match': {
        const [voucherId, lineIndex] = JSON.parse(data.candidate);
        await send('bank.match', { bankRowId: data.bankRowId, voucherId, lineIndex });
        return '银行流水已匹配。';
      }
      case 'unmatch':
        await send('bank.unmatch', { bankRowId: data.bankRowId });
        return '已撤销匹配。';
      case 'bank-group-confirm': {
        const proposal = state().bankGroupPreview;
        if (!proposal) throw new Error('请先核对待匹配的组合。');
        await send(proposal.feeLine ? 'bank.match-fee' : 'bank.match-group', { ...proposal, evidenceRef: data.evidenceRef });
        delete state().bankGroupPreview;
        return '组合匹配已确认。';
      }
      case 'bank-group-remove':
        await send('bank.unmatch-group', { groupId: data.groupId });
        return '整组匹配已撤销。';
      case 'vault-list': {
        const scope = { companyId: data.companyId, token: data.token };
        const versions = await vaultRequest(scope, 'list', { limit: 20 });
        state().vault = { ...scope, versions };
        return '已读取公司备份版本。';
      }
      case 'vault-save': {
        const vault = state().vault;
        if (!vault || vault.companyId !== book().id) throw new Error('请先连接当前公司的备份服务。');
        const saved = await vaultRequest(vault, 'save', { expectedVersion: vault.versions[0]?.version ?? 0, backup: createCompanyBackup(getRecord()) });
        vault.versions = [saved, ...vault.versions].slice(0, 20);
        return `已保存加密备份版本 ${saved.version}。`;
      }
      case 'vault-restore': {
        const vault = state().vault;
        if (!vault) throw new Error('请先连接公司备份服务。');
        const { backup } = await vaultRequest(vault, 'restore', { version: Number(data.version) });
        await restoreBackup(backup);
        return '服务器备份已恢复为独立公司副本。';
      }
      case 'close':
        await send('period.close', { period: period() });
        return '本期已月结。';
      case 'reopen':
        await send('period.reopen', { period: data.period, reason: data.reason });
        state().period = data.period;
        return '已重新打开本期，涉及的申报底稿需要重新复核。';
      case 'tax-fact': {
        const { voucherId, occurredOn, invoice, evidenceId } = data;
        if (!['net', 'gross'].includes(data.gross)) throw new Error('请选择金额口径。');
        if (!taxEligibility().months.includes(occurredOn.slice(0, 7))) throw new Error('纳税义务发生日须属于当前申报所属期。');
        await update(record => appendVatFact(record, { id: randomId(), voucherId, occurredOn, gross: data.gross === 'gross',
          invoice, evidenceId, amountMinor: parseMinor(data.amount) }));
        return '销售事实已记录，请重新核对底稿。';
      }
      case 'tax-void':
        await update(record => voidVatFact(record, data));
        return '原销售事实已留档，请补入正确信息并重新生成底稿。';
      case 'tax-build': {
        const { issues } = taxEligibility();
        if (issues.length) throw new Error(issues[0]);
        const formIssue = !book().profile.demo && companyVatFormIssue(data.vatForm);
        if (formIssue) {
          if (!taxConfiguration()?.vatForm) throw new Error(formIssue);
          await update(record => clearVatFormConfirmation(record, taxPeriod()));
          return formIssue;
        }
        const config = { rate: data.rate, confirmed: fields.has('confirmed'), zeroConfirmed: fields.has('zeroConfirmed'), vatForm: data.vatForm, official: Object.fromEntries(companyTaxCompareFields
          .filter(([key]) => data[key] !== '').map(([key]) => [key, parseMinor(data[key])])) };
        await update(record => saveVatReview(record, taxPeriod(), config));
        return '申报底稿已保存。';
      }
      case 'recognize':
        state().recognition = recognizeCompanyEvidence(data.evidenceText);
        return '本地识别完成，请核对。';
      default:
        throw new Error('无效的公司账本操作。');
    }
  }

  async function click(control) {
    const { action, id } = control.dataset;
    const voucher = book().vouchers.find(item => item.id === id);
    switch (action) {
      case 'company-review-action': {
        const target = companyPeriodBrief(book(), period()).actions.find(item => item.code === id);
        if (!target) throw new Error('待办状态已变化，请重新查看本期工作。');
        state().period = target.period;
        state().pendingVouchers = target.code === 'company_pending_voucher';
        state().pendingBank = target.code === 'company_bank_unmatched';
        location.hash = target.route;
        break;
      }
      case 'company-toggle-pending':
        state().pendingVouchers = !state().pendingVouchers;
        return { render: true };
      case 'company-toggle-bank':
        state().pendingBank = !state().pendingBank;
        return { render: true };
      case 'company-unmatched-lines':
        openDialog('待匹配分录', unmatchedLines(Number(id)));
        break;
      case 'company-clear-recognition':
        delete state().recognition;
        return { render: true };
      case 'company-recognized-voucher':
      case 'company-new-voucher':
        if (closed()) throw new Error('当前会计期间已月结。请切换到尚未结账的期间。');
        openDialog('新建凭证', voucherEditor(undefined, action === 'company-recognized-voucher' ? state().recognition : undefined));
        break;
      case 'company-view-voucher':
        openDialog('凭证明细', voucherDetails(voucher));
        break;
      case 'company-report-detail': {
        const [accountId, scope, pageIndex] = JSON.parse(id);
        openDialog('报表明细', reportDetails(accountId, scope, pageIndex));
        break;
      }
      case 'company-cash-detail': {
        const [scope, pageIndex] = JSON.parse(id);
        openDialog('资金变动明细', cashMovementDetail(scope, pageIndex));
        break;
      }
      case 'company-voucher-reverse':
        openDialog('新增对冲凭证', reversalEditor(voucher));
        break;
      case 'company-voucher-edit':
        openDialog('编辑凭证草稿', voucherEditor(voucher));
        break;
      case 'company-voucher-approve':
      case 'company-voucher-post':
      case 'company-voucher-reject':
      case 'company-voucher-void': {
        const transition = action.split('-').at(-1);
        const title = control.textContent.trim();
        openDialog(`${title}凭证`, `<p>${safe(voucher.summary)} · ${safe(voucher.date)}</p>
          ${note(transition !== 'post' ? '请按实际业务核对凭证摘要与分录。'
            : voucher.reversalOf ? '对冲记账后将反映到账簿。若原凭证关联销售事实，相关申报底稿将退回复核。' : '记账后会生成凭证号，原分录随即锁定。')}
          ${form('voucher-transition', `${hidden('voucherId', id)}${hidden('transition', transition)}${actions(submit(`确认${title}`))}`)}`);
        break;
      }
      case 'company-add-line':
      case 'company-remove-line': {
        const container = control.closest('form').querySelector('.company-lines');
        const count = container.children.length;
        if (action === 'company-add-line' && count < 200) container.insertAdjacentHTML('beforeend', lineFields(count + 1));
        if (action === 'company-remove-line' && count > 2) container.lastElementChild.remove();
        break;
      }
      case 'company-opening':
        openDialog('录入期初余额', form('opening', `${lineEditor(book().openingBalances)}${actions(submit('确认期初余额'))}`));
        break;
      case 'company-zero-opening':
        openDialog('确认零期初', `<p>请核对建账当日，各资产、负债与所有者权益科目余额均为零。</p>
          ${form('opening', `${hidden('zero', 'yes')}${actions(submit('保存零期初'))}`)}`);
        break;
      case 'company-import-bank':
        openDialog('导入银行流水', bankImport());
        break;
      case 'company-bank-mapping':
        showBankMapping();
        break;
      case 'company-statement':
        openDialog('录入对账单余额', statementEditor());
        break;
      case 'company-match':
        openDialog('核对流水匹配', bankMatchDialog(id));
        break;
      case 'company-match-page':
        openDialog('核对流水匹配', bankMatchDialog(...JSON.parse(id)));
        break;
      case 'company-bank-correct':
        openDialog('更正银行流水', bankCorrectionEditor(id));
        break;
      case 'company-bank-correction-history':
        openDialog('银行流水更正记录', bankCorrectionDetails(id));
        break;
      case 'company-bank-group':
        openDialog('组合匹配', bankGroupDialog(id));
        break;
      case 'company-bank-group-select': {
        const [rowId, candidateId] = JSON.parse(id);
        const candidate = suggestCompanyBankGroups(book(), rowId).candidates.find(item => item.id === candidateId);
        if (!candidate) throw new Error('候选组合已变化，请重新查看可匹配记录。');
        reviewBankGroup({ bankRowIds: candidate.bankRowIds, voucherLines: candidate.voucherLines });
        break;
      }
      case 'company-bank-group-view':
        openDialog('组合匹配明细', viewBankGroup(id));
        break;
      case 'company-bank-group-remove':
        openDialog('撤销整组匹配', `${note('该组的所有银行流水与凭证分录将恢复为待匹配。')}
          ${form('bank-group-remove', `${hidden('groupId', id)}${actions(submit('确认撤销整组'))}`)}`);
        break;
      case 'company-unmatch':
        openDialog('撤销流水匹配', form('unmatch', `${hidden('bankRowId', id)}${actions(submit('确认撤销匹配'))}`));
        break;
      case 'company-close-period':
        openDialog('确认月结', `<p>结账后，${safe(period())} 的账务和银行匹配将锁定。</p>
          ${form('close', actions(submit('锁定并月结')))}`);
        break;
      case 'company-period-review':
        showPeriodReview();
        break;
      case 'company-download-period-review': {
        const details = compileCompanyPeriodReview(getRecord(), period());
        await exportJson({ ...details, exportedAt: new Date().toISOString() },
          `Ledger-${details.demo ? 'Demo-' : ''}Company-Review-${details.period}.json`);
        break;
      }
      case 'company-reopen-period':
        openDialog('重新打开会计期间', `<p>${safe(period())} 重新打开后，相关申报底稿将退回待复核，已经记账的原凭证继续留档。</p>
          ${form('reopen', `${hidden('period', period())}<label class="wide">重新打开的原因${input('reason', '', 'required maxlength="250"')}</label>
          ${actions(submit('确认重新打开'))}`)}`);
        break;
      case 'company-carry-period':
        openDialog('预览年末损益结转', form('carry-preview', `<label class="wide">结转权益科目${select('equityAccountId', [['', '选择已核对的权益科目'],
          ...book().accounts.filter(account => account.kind === 'equity' && account.activeFrom <= period()).map(account =>
            [account.id, `${account.id} ${account.name}`])])}</label>${actions(submit('计算待结转分录'))}`));
        break;
      case 'company-tax-fact':
        openDialog('新增销售事实', taxFactsEditor());
        break;
      case 'company-tax-void':
        openDialog('更正销售事实', `${note('原销售事实会留档，本期底稿将退回待核对。之后可按相同来源编号录入正确信息。')}
          ${form('tax-void', `${hidden('factId', id)}<label class="wide">更正原因${input('reason', '', 'maxlength="250" required')}</label>${actions(submit('留档并更正'))}`)}`);
        break;
      case 'company-export-tax':
        await downloadTax();
        break;
      case 'company-vault-refresh': {
        const vault = state().vault;
        vault.versions = await vaultRequest(vault, 'list', { limit: 20 });
        return { render: true, message: '备份版本已刷新。' };
      }
      case 'company-vault-disconnect':
        delete state().vault;
        return { render: true, message: '已断开加密备份服务。' };
      case 'company-vault-save':
        openDialog('保存公司加密备份', `${note('完整公司账本将写入已配置的本机备份库，创建一个新版本。')}
          ${form('vault-save', actions(submit('确认保存加密备份')))}`);
        break;
      case 'company-vault-restore':
        openDialog('恢复公司加密备份', `${note(`将版本 ${id} 恢复为浏览器中的独立公司账本。`)}
          ${form('vault-restore', `${hidden('version', id)}${actions(submit('确认恢复副本'))}`)}`);
        break;
      case 'company-recognize':
        openDialog('识别凭证文本', form('recognize', `<label class="wide">发票或银行回单文本
          <textarea name="evidenceText" maxlength="12000" required></textarea></label>${actions(submit('本地识别'))}`));
        break;
    }
  }

  const pages = { 'company-overview': overview, 'company-vouchers': voucherView, 'company-bank': bankView,
    'company-close': closeView, 'company-reports': reportsView, 'company-tax': taxView, 'company-settings': settings };
  function render(route) {
    if (route !== 'company-vouchers') state().pendingVouchers = false;
    if (route !== 'company-bank') state().pendingBank = false;
    return `<div class="company-page">${pages[route]()}</div>`;
  }
  function setPeriod(value) {
    if (!/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/u.test(value) || value < book().profile.startDate.slice(0, 7)) return;
    state().period = value;
    state().pendingVouchers = false;
    state().pendingBank = false;
  }
  function acceptReceipt(result) { state().recognition = result; }
  return { createForm, render, setPeriod, click, filterBankGroup, submit: submitForm, acceptReceipt };
}
