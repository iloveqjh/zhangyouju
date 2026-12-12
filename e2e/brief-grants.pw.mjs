import { expect, test } from '@playwright/test';

test.use({ timezoneId: 'Asia/Shanghai', trace: 'off', viewport: { width: 360, height: 740 } });

const bearer = token => ({ Authorization: 'Bearer ' + token });
const grantsButton = page => page.getByRole('button', { name: '月报授权', exact: true });
const closeButton = dialog => dialog.getByRole('button', { name: '关闭', exact: true });

async function provision(request) {
  const response = await request.post('/v1/admin/workspaces', {
    headers: bearer('synthetic-platform-test-bootstrap-0001'), data: { name: '合成月报授权测试' },
  });
  expect(response.status()).toBe(201);
  const { workspaceId, token } = await response.json();
  return { workspaceId, token, base: '/v1/workspaces/' + workspaceId };
}

async function connect(page, workspaceId, token) {
  await page.goto('/#settings');
  await page.getByLabel('服务器账本 ID').fill(workspaceId);
  await expect(grantsButton(page)).toHaveCount(0);
  await page.getByLabel('同步令牌').fill(token);
  await page.getByRole('button', { name: '连接账本' }).click();
  await expect(page.getByRole('status')).toHaveText('服务器账本已连接。');
  await grantsButton(page).click();
  return page.getByRole('dialog', { name: '月报授权' });
}

test('所有者授权一个月的汇总，令牌仅展示一次，撤销后停止读取', async ({ page, request }) => {
  const { workspaceId, token, base } = await provision(request);
  const headers = bearer(token);
  // Exercise the manual-copy path without modifying the system clipboard.
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }));
  const dialog = await connect(page, workspaceId, token);
  await expect(dialog).toContainText('暂无月报授权');
  await expect(dialog).toContainText('7 天');
  const label = '合成助手 <img src=x>';
  await dialog.getByLabel('授权月份').fill('2026-10');
  await dialog.getByLabel('授权用途').fill(label);
  await dialog.getByRole('button', { name: '创建只读令牌' }).click();
  const field = dialog.getByLabel('月报令牌');
  await expect(field).toBeVisible();
  const secret = await field.inputValue();
  const originalField = await field.elementHandle();
  expect(secret).toMatch(/^[\w-]{43}$/);
  expect(await field.getAttribute('value')).toBeNull();
  await dialog.getByRole('button', { name: '复制令牌' }).click();
  await expect(dialog).toContainText('请手动复制');
  expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  const list = await (await request.get(base + '/tokens', { headers })).json();
  const grants = list.tokens.filter(item => item.role === 'ledger:brief');
  expect(grants).toHaveLength(1);
  expect(grants[0]).toMatchObject({ label, period: '2026-10' });
  expect(Date.parse(grants[0].expiresAt) - Date.parse(grants[0].issuedAt)).toBe(7 * 86_400_000);
  expect(JSON.stringify(list).includes(secret)).toBe(false);
  const read = async path => (await request.get(base + path, { headers: bearer(secret) })).status();
  expect(await read('/brief?period=2026-10')).toBe(200);
  expect(await read('/brief?period=2026-11')).toBe(403);
  expect(await read('/transactions')).toBe(403);

  await dialog.getByRole('button', { name: '已保存，返回授权记录' }).click();
  const row = dialog.getByRole('listitem');
  await expect(row).toContainText(label);
  await expect(row.locator('img')).toHaveCount(0);
  await expect(row).toContainText('2026-10 · 只读月报 · 有效');
  await expect(row).toContainText('到期时间');
  await row.getByText('远程 MCP 配置').click();
  await expect(row.getByLabel('月报授权 ID')).toHaveValue(grants[0].id);
  await expect(row.getByLabel('账本 ID')).toHaveValue(base.split('/').at(-1));
  await expect(field).toHaveCount(0);
  expect(await originalField.evaluate(input => input.value === '')).toBe(true);
  expect(await page.evaluate(value => [document.body.innerHTML, JSON.stringify(localStorage), JSON.stringify(sessionStorage)]
    .some(text => text.includes(value)), secret)).toBe(false);
  await closeButton(dialog).click();
  await grantsButton(page).click();
  await expect(row).toContainText(label);
  await expect(field).toHaveCount(0);
  await row.getByRole('button', { name: '撤销', exact: true }).click();
  await row.getByRole('button', { name: '取消' }).click();
  expect(await read('/brief?period=2026-10')).toBe(200);
  await row.getByRole('button', { name: '撤销', exact: true }).click();
  await row.getByRole('button', { name: '确认撤销' }).click();
  await expect(row).toContainText('已撤销');
  await expect(row.getByRole('button')).toHaveCount(0);
  expect(await read('/brief?period=2026-10')).toBe(401);
  await page.reload();
  await expect(page.getByLabel('同步令牌')).toHaveValue('');
  await expect(grantsButton(page)).toHaveCount(0);
});

test('关闭弹窗即清空令牌，设备时钟过期后显示到期状态', async ({ page, request }) => {
  const { workspaceId, token, base } = await provision(request);
  const dialog = await connect(page, workspaceId, token);
  await dialog.getByLabel('授权用途').fill('合成到期测试');
  await dialog.getByRole('button', { name: '创建只读令牌' }).click();
  const field = await dialog.getByLabel('月报令牌').elementHandle();
  await closeButton(dialog).click();
  await expect(page.locator('#dialog [data-secret]')).toHaveCount(0);
  expect(await field.evaluate(input => input.value === '')).toBe(true);
  const { tokens } = await (await request.get(base + '/tokens', { headers: bearer(token) })).json();
  const grant = tokens.find(item => item.role === 'ledger:brief');
  await page.clock.setFixedTime(new Date(grant.expiresAt));
  await grantsButton(page).click();
  await expect(dialog.getByRole('listitem')).toContainText('已到期');
  await expect(dialog.getByRole('button', { name: '撤销' })).toHaveCount(0);
});

test('查看者与失效的连接都无法管理授权', async ({ page, request }) => {
  const { workspaceId, token, base } = await provision(request);
  const headers = bearer(token);
  const viewer = await (await request.post(base + '/tokens', { headers, data: { role: 'viewer', label: '合成查看者' } })).json();
  const dialog = await connect(page, workspaceId, viewer.token);
  await expect(dialog.getByRole('alert')).toContainText('只有账本所有者');
  await expect(dialog.locator('form')).toHaveCount(0);
  await closeButton(dialog).click();
  expect((await request.delete(base + '/tokens/' + viewer.id, { headers })).status()).toBe(204);
  await grantsButton(page).click();
  await expect(dialog.getByRole('alert')).toContainText('同步令牌已失效');
  await expect(dialog.locator('form')).toHaveCount(0);
});
