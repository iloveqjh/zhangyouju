import { expect, test } from '@playwright/test';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createHttpServer, openStore } from '../src/platform.mjs';

const picker = page => page.getByRole('combobox', { name: '切换账本' });
const dialog = page => page.getByRole('dialog');
// The rollback test intercepts a page request, which WebKit bypasses under a service worker.
const testWithRoutedRequests = test.extend({ serviceWorkers: 'block' });

test('安卓原生桥接处理返回、主题和备份导出', async ({ page }) => {
  await page.addInitScript(() => {
    window.Capacitor = { getPlatform: () => 'android', Plugins: {
      LedgerExport: { async shareJson(payload) { window.sharedLedger = payload; } },
      LedgerAppearance: { async setSystemBars(payload) { window.systemBars = payload; } },
    } };
  });
  await page.goto('/#transactions');
  await expect(page.locator('#connection')).toHaveText('可离线使用');
  expect(await page.evaluate(() => window.systemBars)).toEqual({ background: '#f8f7fa', dark: false });
  await fillExpense(page, '返回键测试', '3.17');
  expect(await page.evaluate(() => window.ledgerHandleAndroidBack())).toBe(true);
  await expect(dialog(page)).toBeHidden();
  expect(await page.evaluate(() => window.ledgerHandleAndroidBack())).toBe(false);
  await expect(page.getByRole('button', { name: /返回键测试/ })).toHaveCount(0);

  await fillExpense(page, '安卓导出测试', '8.61');
  await saveExpense(page);
  await page.getByRole('link', { name: '设置', exact: true }).click();
  await page.getByRole('radio', { name: '夜幕紫' }).check();
  expect(await page.evaluate(() => window.systemBars)).toEqual({ background: '#17131d', dark: true });
  await page.getByRole('button', { name: '下载 JSON 备份' }).click();
  const exported = await page.evaluate(() => window.sharedLedger);
  expect(exported.filename).toMatch(/\.ledger\.json$/u);
  expect(JSON.parse(exported.json).snapshot.transactions).toEqual([
    expect.objectContaining({ merchant: '安卓导出测试', amountMinor: '861' }),
  ]);
  expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)).toBe(0);
});

test('手机安全区让页头、公司入口和记账表单避开屏幕边缘', async ({ page }) => {
  await page.goto('/#transactions');
  await expect(page.getByRole('heading', { name: '交易流水' })).toBeVisible();
  await page.evaluate(() => {
    const style = document.documentElement.style;
    style.setProperty('--ledger-safe-top', '47px');
    style.setProperty('--ledger-safe-left', '10px');
    style.setProperty('--ledger-safe-right', '12px');
  });

  const companyShortcut = await page.getByRole('button', { name: '公司账本' }).boundingBox();
  expect(companyShortcut.y).toBeGreaterThanOrEqual(47);
  expect(companyShortcut.x + companyShortcut.width).toBeLessThanOrEqual(390 - 12);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);

  await fillExpense(page, '屏幕安全区合成记录', '1.03');
  const editor = await dialog(page).boundingBox();
  expect(editor.x).toBeGreaterThanOrEqual(10);
  expect(editor.x + editor.width).toBeLessThanOrEqual(390 - 12);
  await saveExpense(page);
  await expect(page.getByRole('button', { name: /屏幕安全区合成记录/ })).toBeVisible();
});

test('缺少基础记账功能的旧浏览器会显示升级提示', async ({ page }) => {
  await page.addInitScript(() => { Object.hasOwn = undefined; });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '本地账本打开失败' })).toBeVisible();
  await expect(page.getByText('当前浏览器缺少记账所需的功能。请用更新的 Safari 或 Chrome 打开。')).toBeVisible();
  await expect(picker(page)).toBeDisabled();
});

async function fillExpense(page, summary, amount) {
  await page.getByRole('button', { name: '记一笔' }).click();
  await dialog(page).getByLabel('金额（元）').fill(amount);
  await dialog(page).getByLabel('商户').fill(summary);
}

async function saveExpense(page) {
  await dialog(page).getByRole('button', { name: '保存交易' }).click();
  await expect(dialog(page)).toBeHidden();
}

test('首次双标签只创建一个个人账本，切换检查最新内容，刷新保留本标签账本', async ({ page, context }) => {
  const other = await context.newPage();
  try {
    await Promise.all([page.goto('/'), other.goto('/')]);
    await expect(picker(page)).toBeEnabled();
    await expect(picker(other)).toBeEnabled();
    const personalId = await picker(page).inputValue();
    await expect(picker(other)).toHaveValue(personalId);
    for (const tab of [page, other]) {
      await expect(picker(tab).locator('optgroup[label="个人账本"] option')).toHaveCount(1);
    }
    await fillExpense(page, '双标签合成流水', '5.03');
    await saveExpense(page);
    await picker(other).selectOption('@new-company');
    await dialog(other).getByRole('button', { name: '打开合成演示', exact: true }).click();
    await expect(other.getByRole('navigation', { name: '公司导航' })).toBeVisible();
    await page.reload();
    await expect(picker(page)).toHaveValue(personalId);
    await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
    await picker(other).selectOption(personalId);
    await other.getByRole('link', { name: '流水', exact: true }).click();
    await expect(other.getByRole('button', { name: /双标签合成流水/ })).toBeVisible();
  } finally {
    await other.close();
  }
});

testWithRoutedRequests('模拟服务器恢复旧账本时，常规同步和重新连接都不会覆盖本机', async ({ page, request }) => {
  const admin = { Authorization: 'Bearer synthetic-platform-test-bootstrap-0001' };
  const provision = await request.post('/v1/admin/workspaces', { headers: admin, data: { name: '合成回滚核对' } });
  expect(provision.ok()).toBe(true);
  const { workspaceId, token, snapshot } = await provision.json();
  await page.goto('/#settings');
  const connect = async () => {
    await page.getByLabel('服务器账本 ID').fill(workspaceId);
    await page.getByLabel('同步令牌').fill(token);
    await page.getByRole('button', { name: '连接账本' }).click();
  };
  await connect();
  await expect(page.locator('#notice')).toHaveText('服务器账本已连接。');
  await fillExpense(page, '已同步合成记录', '7.23');
  await saveExpense(page);
  await page.getByRole('link', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '立即同步' }).click();
  await expect(page.locator('#notice')).toHaveText('同步完成。');
  await page.route('**/v1/workspaces/' + workspaceId + '/sync', route => {
    if (route.request().method() !== 'GET') return route.continue();
    return route.fulfill({ json: { snapshot, version: 0 } });
  });
  await page.getByRole('button', { name: '立即同步' }).click();
  await expect(page.locator('#notice')).toContainText('服务器版本早于');
  await page.getByRole('link', { name: '流水', exact: true }).click();
  await expect(page.getByRole('button', { name: /已同步合成记录/ })).toBeVisible();

  await page.getByRole('link', { name: '设置', exact: true }).click();
  await connect();
  await expect(page.locator('#notice')).toContainText('服务器版本早于');
  await page.getByRole('link', { name: '流水', exact: true }).click();
  await expect(page.getByRole('button', { name: /已同步合成记录/ })).toBeVisible();
});

test('应用更新等用户确认，并可从直接入口离线重开', async ({ page, context }) => {
  const store = openStore();
  const server = createHttpServer({ store });
  const handleApp = server.listeners('request')[0];
  const workerSource = await readFile(new URL('../public/sw.js', import.meta.url), 'utf8');
  let version = 1;
  server.removeListener('request', handleApp);
  server.on('request', (request, response) => {
    if (request.url !== '/sw.js') return handleApp(request, response);
    response.setHeader('content-type', 'text/javascript; charset=utf-8');
    response.setHeader('cache-control', 'no-store');
    return response.end(workerSource.replace(/ledger-shell-v\d+/u, 'ledger-shell-audit-' + version));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await page.goto('http://127.0.0.1:' + server.address().port + '/');
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
    await fillExpense(page, '升级前完成的合成记录', '8.57');
    version = 2;
    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      await registration.update();
    });
    await expect(page.locator('#app-update')).toBeVisible();
    await expect(dialog(page).getByLabel('金额（元）')).toHaveValue('8.57');
    await saveExpense(page);
    await Promise.all([
      page.waitForEvent('domcontentloaded'),
      page.getByRole('button', { name: '更新并重新打开' }).click(),
    ]);
    await expect(page.locator('#app-update')).toBeHidden();
    await expect.poll(() => page.evaluate(() => caches.keys())).toEqual(['ledger-shell-audit-2']);
    await page.getByRole('link', { name: '流水', exact: true }).click();
    await expect(page.getByRole('button', { name: /升级前完成的合成记录/ })).toBeVisible();
    await context.setOffline(true);
    await page.goto('http://127.0.0.1:' + server.address().port + '/index.html#transactions');
    await expect(page.getByRole('button', { name: /升级前完成的合成记录/ })).toBeVisible();
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
  }
});

test('对公借贷方向需明确选择后才可按对应收付导入', async ({ page }) => {
  await page.goto('/');
  await picker(page).selectOption('@new-company');
  await dialog(page).getByLabel('公司账本名称').fill('合成借贷口径');
  await dialog(page).getByLabel('建账日期').fill('2026-10-01');
  await dialog(page).getByRole('button', { name: '创建公司账本' }).click();
  await page.getByRole('link', { name: '对账', exact: true }).click();
  await page.getByRole('button', { name: '导入银行流水' }).click();
  await dialog(page).getByLabel('或粘贴 CSV 文本').fill(
    '日期,流水号,交易金额,借贷方向\n2026-10-12,0001,10.00,借\n2026-10-13,0002,91.09,C');
  await dialog(page).getByRole('button', { name: '预览流水' }).click();
  await expect(dialog(page).getByLabel('金额布局')).toHaveValue('direction');
  await dialog(page).getByRole('button', { name: '预览映射流水' }).click();
  await expect(dialog(page).getByRole('heading', { name: '银行文件待核对' })).toBeVisible();
  await dialog(page).getByRole('button', { name: '返回字段映射' }).click();
  await dialog(page).getByLabel('方向列中的「借／贷」口径').selectOption('expense');
  await dialog(page).getByRole('button', { name: '预览映射流水' }).click();
  await dialog(page).getByRole('button', { name: '确认导入银行流水' }).click();
  await expect(page.getByRole('row', { name: /0001/ })).toContainText('−¥10.00');
  await expect(page.getByRole('row', { name: /0002/ })).toContainText('¥91.09');
});

test('公司月度复核包可下载，清楚标出关账与税务底稿状态', async ({ page }) => {
  await page.goto('/');
  await picker(page).selectOption('@new-company');
  await dialog(page).getByRole('button', { name: '打开合成演示', exact: true }).click();
  await expect(dialog(page)).toBeHidden();
  await page.goto('/#company-close');
  await page.getByRole('button', { name: '月度复核包', exact: true }).click();
  await expect(dialog(page).getByText(/2026-10.*已月结/)).toBeVisible();
  await expect(dialog(page).getByText(/底稿复核已保存/)).toBeVisible();
  const download = page.waitForEvent('download');
  await dialog(page).getByRole('button', { name: '下载月度复核包' }).click();
  const artifact = await download;
  expect(artifact.suggestedFilename()).toBe('Ledger-Demo-Company-Review-2026-10.json');
  const parsed = JSON.parse(await readFile(await artifact.path(), 'utf8'));
  expect(parsed).toMatchObject({ format: 'ledger-company-period-review', period: '2026-10', status: 'closed',
    financialReports: { income: { monthly: { resultMinor: '11900000' } } }, vat: { reviewSaved: true } });
  expect(parsed.vouchers).toHaveLength(3);
  expect(parsed.bank.singles).toHaveLength(3);
});
