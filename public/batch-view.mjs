import { draftBatch, planBatch } from '/src/batch.mjs';

export function createBatchView({ getRecord, dialog, openDialog, safe, money, categoryOptions, localDay, saveOps, isBusy }) {
  let pending;
  function reset() { pending = undefined; }
  dialog.addEventListener('close', () => {
    if (!dialog.open) {
      reset();
      if (dialog.querySelector('#batch-input, #batch-review')) dialog.replaceChildren();
    }
  });

  function start(input = '') {
    reset();
    const record = getRecord();
    openDialog('连续记账', `<form id="batch-input">
      <label>今天的收支，每行一笔<textarea name="lines" rows="6" maxlength="2000" required
        placeholder="午餐 18.50&#10;校内打印 3&#10;收入 兼职 120">${safe(input)}</textarea></label>
      <p>未写方向按支出处理。一次最多 20 笔，也可以用分号分开。</p>
      <button class="primary">整理成草稿</button><p role="alert" class="form-error"></p></form>`);
    const form = dialog.querySelector('#batch-input');
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (isBusy() || record !== getRecord()) return;
      const text = form.elements.lines.value;
      try { review(record, draftBatch(record, text, localDay()), text); }
      catch (error) { form.querySelector('[role="alert"]').textContent = error.message; }
    });
  }

  function review(record, draft, input) {
    const accounts = record.snapshot.accounts.map(item => `<option value="${safe(item.id)}">${safe(item.name)}</option>`).join('');
    const byId = new Map(record.snapshot.transactions.map(tx => [tx.id, tx]));
    const rows = draft.rows.map((row, i) => {
      const { kind, suggestion, previous, existingId } = row;
      const duplicate = existingId || previous !== undefined;
      const linked = byId.get(existingId || suggestion.transactionId);
      const reason = existingId ? '账本已有同日、同商户、同方向、同金额记录' :
        previous !== undefined ? `与第 ${previous + 1} 笔相似` : suggestion.reason;
      return `<li class="batch-line">
        <label class="check"><input type="checkbox" name="include${i}"${duplicate ? '' : ' checked'}>
          ${i + 1}. ${safe(row.merchant)} · ${kind === 'income' ? '收入' : '支出'} ${money(row.amountMinor)}</label>
        <small>${safe(reason)}${linked ? ' · ' + linked.date + ' ' + money(linked.amountMinor) : ''}</small>
        <div class="form-grid"><label>账户 ${i + 1}<select name="account${i}">${accounts}</select></label>
          <label>分类 ${i + 1}<select name="category${i}">${categoryOptions(kind, suggestion.categoryId)}</select></label></div>
        ${duplicate ? `<label class="check"><input type="checkbox" name="repeat${i}">我核对过，这是另一笔</label>` : ''}</li>`;
    }).join('');
    openDialog('核对 ' + draft.rows.length + ' 笔草稿', `<form id="batch-review">
      <p>${safe(draft.date)} · 仅保存勾选的记录</p><ul class="list">${rows}</ul>
      <p role="alert" class="form-error"></p><div class="actions"><button type="button" class="button" data-revise>修改原文</button>
      <button class="primary">核对合计</button></div></form>`);
    dialog.scrollTop = 0;
    const form = dialog.querySelector('#batch-review');
    form.querySelector('[data-revise]').onclick = () => start(input);
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (isBusy()) return;
      try {
        const fields = new FormData(form);
        const selections = draft.rows.map((_, i) => ({
          include: fields.has('include' + i), acceptRepeat: fields.has('repeat' + i),
          accountId: fields.get('account' + i), categoryId: fields.get('category' + i),
        }));
        const plan = planBatch(getRecord(), draft, selections, localDay());
        const amount = `收入 ${money(plan.incomeMinor)} · 支出 ${money(plan.expenseMinor)}`;
        form.hidden = true;
        const confirm = document.createElement('form');
        confirm.dataset.form = 'batch-confirm';
        confirm.innerHTML = `<p>${draft.date} · ${plan.operations.length} 笔</p><h3>${amount}</h3>
          <ul class="list">${plan.operations.map(({ data }) => `<li class="list-row"><span class="row-main">${safe(data.merchant)}
            <small>${safe(record.snapshot.accounts.find(a => a.id === data.accountId).name)} · ${safe(record.snapshot.categories.find(c => c.id === data.splits[0].categoryId).name)}</small></span>
            <strong>${data.kind === 'expense' ? '−' : '+'}${money(data.amountMinor)}</strong></li>`).join('')}</ul>
          <div class="actions"><button class="button" type="button">返回核对</button>
          <button class="primary">确认保存 ${plan.operations.length} 笔</button></div><p class="form-error" role="alert"></p>`;
        pending = { record, date: draft.date, confirm, operations: plan.operations };
        confirm.querySelector('button').onclick = () => { reset(); confirm.remove(); form.hidden = false; };
        form.after(confirm);
        dialog.scrollTop = 0;
      } catch (error) { form.querySelector('[role="alert"]').textContent = error.message; }
    });
  }

  async function confirm(form) {
    if (!pending || pending.confirm !== form || pending.record !== getRecord() || pending.date !== localDay()) {
      throw new Error('账本或日期已变化，请重新生成草稿。');
    }
    const { operations } = pending;
    await saveOps(operations);
    reset();
    return `已保存 ${operations.length} 笔交易。`;
  }
  return { start, confirm, reset };
}
