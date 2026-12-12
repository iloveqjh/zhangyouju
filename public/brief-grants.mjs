import { PERIOD_PATTERN } from '/src/assistant.mjs';

const clock = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});

export async function openBriefGrants({ workspaceId, workspaceName, token, openDialog, dialog, safe, localDay }) {
  openDialog('月报授权', '<div data-brief-grants><p role="status">正在读取授权…</p></div>');
  const root = dialog.querySelector('[data-brief-grants]');
  const endpoint = '/v1/workspaces/' + encodeURIComponent(workspaceId) + '/tokens';
  const session = new AbortController();
  const { signal } = session;
  const active = () => dialog.open && root.isConnected && !signal.aborted;

  function clearSecret() {
    const field = root.querySelector('[data-secret]');
    if (field) field.value = '';
  }

  function dispose() {
    session.abort();
    clearSecret();
    root.replaceChildren();
  }
  dialog.addEventListener('close', dispose, { once: true, signal });
  window.addEventListener('pagehide', () => {
    if (active()) dialog.close();
    dispose();
  }, { once: true, signal });

  async function request(method = 'GET', { id, data } = {}) {
    if (!active() || root.hasAttribute('aria-busy')) return;
    root.setAttribute('aria-busy', 'true');
    root.querySelectorAll('input,button').forEach(control => { control.disabled = true; });
    let status;
    try {
      const response = await fetch(id ? endpoint + '/' + encodeURIComponent(id) : endpoint, {
        method, signal, cache: 'no-store', redirect: 'error', mode: 'same-origin',
        headers: { Authorization: 'Bearer ' + token, ...(data ? { 'Content-Type': 'application/json' } : {}) },
        body: data ? JSON.stringify(data) : undefined,
      });
      status = response.status;
      if (!response.ok) throw new Error();
      const result = status === 204 ? null : await response.json();
      if (!active()) return;
      if (method === 'POST') {
        if (result?.role !== 'ledger:brief' || result.period !== data.period || !result.token) {
          throw new Error('月报授权响应无效');
        }
        showSecret(result);
      }
      if (method === 'GET') showList(result.tokens.filter(item => item.role === 'ledger:brief').reverse());
    } catch {
      if (!active()) return;
      const message = status === 403 ? '只有账本所有者可以管理月报授权。'
        : status === 401 ? '同步令牌已失效，请重新连接服务器账本。'
          : method === 'GET' ? '无法读取月报授权，请检查网络后重试。'
            : '未能确认操作结果，请刷新授权记录后核对。';
      root.innerHTML = `<p role="alert">${message}</p>`;
      if (status !== 401 && status !== 403) {
        root.insertAdjacentHTML('beforeend', '<button class="button">刷新授权记录</button>');
        root.querySelector('button').onclick = () => request();
      }
      return;
    } finally {
      root.removeAttribute('aria-busy');
    }
    if (method === 'DELETE') await request();
  }

  function showSecret(grant) {
    root.innerHTML = `<p role="status">${safe(grant.period)} 只读月报授权已创建，${clock.format(new Date(grant.expiresAt))} 到期。</p>
      <label>月报令牌<input data-secret readonly autocomplete="off" spellcheck="false"></label>
      <p class="muted">令牌只显示一次，请仅交给受信任的工具。关闭后授权仍有效，令牌无法找回。</p>
      <div class="actions"><button class="primary" data-copy>复制令牌</button>
        <button class="button" data-clear>已保存，返回授权记录</button></div>
      <small role="status" data-copy-status></small>`;
    // Keep the secret out of HTML, form submission, grant history and browser storage.
    const field = root.querySelector('[data-secret]');
    field.value = grant.token;
    root.querySelector('[data-copy]').onclick = async () => {
      const status = root.querySelector('[data-copy-status]');
      try {
        await navigator.clipboard.writeText(field.value);
        status.textContent = '已复制到剪贴板。';
      } catch {
        field.focus();
        field.select();
        status.textContent = '请手动复制已选中的令牌。';
      }
    };
    root.querySelector('[data-clear]').onclick = () => {
      clearSecret();
      root.innerHTML = '<p role="status">正在刷新授权记录…</p>';
      request();
    };
    dialog.scrollTop = 0;
    root.querySelector('[data-copy]').focus();
  }

  function showList(grants) {
    root.innerHTML = `<p>授权账本 <strong><code>${safe(workspaceName || workspaceId)}</code></strong></p>
      <p class="muted">7 天内仅可查看所选月份已同步的收支、退款汇总和笔数。无法查看流水或改账。</p>
      <form class="form-grid" autocomplete="off">
        <label class="wide">授权月份<input type="month" name="period" required placeholder="YYYY-MM" value="${safe(localDay().slice(0, 7))}"></label>
        <label class="wide">授权用途<input name="label" required maxlength="80" placeholder="如本机助手"></label>
        <button class="primary wide">创建只读令牌</button>
      </form>
      <div class="section-head"><strong>授权记录</strong><button class="text-button" data-refresh>刷新</button></div>
      ${grants.length ? '<ul class="list"></ul>' : '<p class="muted">暂无月报授权</p>'}`;
    const form = root.querySelector('form');
    form.onsubmit = event => {
      event.preventDefault();
      const { period, label } = form.elements;
      period.setCustomValidity(PERIOD_PATTERN.test(period.value) ? '' : '请输入有效月份 YYYY-MM');
      label.setCustomValidity(label.value.trim() ? '' : '请填写授权用途');
      if (form.reportValidity()) request('POST', { data: {
        role: 'ledger:brief', period: period.value, label: label.value.trim(),
      } });
    };
    form.oninput = event => event.target.setCustomValidity('');
    root.querySelector('[data-refresh]').onclick = () => request();
    const list = root.querySelector('ul');
    for (const grant of grants) {
      const state = grant.revokedAt ? '已撤销' : Date.parse(grant.expiresAt) <= Date.now() ? '已到期' : '有效';
      const item = document.createElement('li');
      item.innerHTML = `<div class="list-row"><div class="row-main"><strong>${safe(grant.label)}</strong>
        <small>${safe(grant.period)} · 只读月报 · ${state}</small>
        <small>到期时间 ${clock.format(new Date(grant.expiresAt))}</small></div>
        ${state === '有效' ? '<button class="button">撤销</button>' : ''}</div>
        ${state === '有效' ? `<details><summary>远程 MCP 配置</summary>
          <label>账本 ID<input readonly value="${safe(workspaceId)}"></label>
          <label>月报授权 ID<input readonly value="${safe(grant.id)}"></label>
          <small>用于绑定自托管服务。请勿把同步令牌或月报令牌交给模型。</small></details>` : ''}`;
      list.append(item);
      const revoke = item.querySelector('button');
      if (!revoke) continue;
      revoke.onclick = () => {
        revoke.remove();
        const confirmation = document.createElement('div');
        confirmation.innerHTML = `<small>撤销后停止新查询，对方已保存的月报仍会保留。</small>
          <div class="actions"><button class="button" data-cancel>取消</button>
          <button class="primary" data-confirm>确认撤销</button></div>`;
        item.append(confirmation);
        confirmation.querySelector('[data-cancel]').onclick = () => {
          confirmation.remove();
          item.querySelector('.list-row').append(revoke);
          revoke.focus();
        };
        confirmation.querySelector('[data-confirm]').onclick = () => request('DELETE', { id: grant.id });
        confirmation.querySelector('[data-cancel]').focus();
      };
    }
  }

  await request();
}
