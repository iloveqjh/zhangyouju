import { expect, test } from '@playwright/test';
import { syntheticWechatXlsx } from '../test/fixtures/statement-samples.mjs';
import { makeSyntheticXlsx } from '../test/fixtures/xlsx-fixtures.mjs';

test.use({ timezoneId: 'Asia/Shanghai' });

const testAdmin = { Authorization: 'Bearer synthetic-platform-test-bootstrap-0001' };

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-11-16T10:00:00+08:00'));
});

async function recordExpense(page, merchant, amount = '18.01') {
  await page.getByRole('button', { name: /记一笔/ }).click();
  const editor = page.getByRole('dialog');
  await editor.getByLabel('金额（元）').fill(amount);
  await editor.getByLabel('商户').fill(merchant);
  await editor.getByRole('button', { name: '保存交易' }).click();
  await expect(editor).toBeHidden();
}

async function confirmStatement(page) {
  await page.getByRole('button', { name: '核对所选记录' }).click();
  await page.getByRole('dialog').getByRole('button', { name: '确认写入账本' }).click();
}

async function openImportFromTransactions(page) {
  await page.getByRole('link', { name: '流水', exact: true }).click();
  await page.getByRole('link', { name: '导入账单', exact: true }).click();
}

test('江粤校园默认主题与备选色可切换，自定义主题断网重开仍然保留', async ({ page, context }) => {
  await page.goto('/#settings');
  const root = page.locator('html');
  await expect(root).toHaveAttribute('data-theme', 'campus');
  await expect(page.getByRole('radio', { name: '江粤校园' })).toBeChecked();
  await expect(root).toHaveCSS('background-color', 'rgb(248, 247, 250)');
  for (const [name, value, color] of [
    ['森林绿', 'forest', 'rgb(244, 245, 238)'],
    ['海湾蓝', 'ocean', 'rgb(237, 243, 249)'],
    ['夜幕紫', 'midnight', 'rgb(23, 19, 29)'],
  ]) {
    await page.getByRole('radio', { name, exact: true }).check();
    await expect(root).toHaveAttribute('data-theme', value);
    await expect(root).toHaveCSS('background-color', color);
  }
  await page.locator('#theme-accent').fill('#ff9c31');
  await expect(page.getByRole('radio', { name: '自定义', exact: true })).toBeChecked();
  await expect(root).toHaveAttribute('data-theme', 'custom');
  await expect(root).toHaveCSS('background-color', 'rgb(255, 249, 243)');
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#fff9f3');
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await context.setOffline(true);
  await page.reload();
  await expect(page.getByRole('radio', { name: '自定义', exact: true })).toBeChecked();
  await expect(page.locator('#theme-accent')).toHaveValue('#ff9c31');
  await expect(root).toHaveCSS('background-color', 'rgb(255, 249, 243)');
});

test('手机视口分类、拆分校验、统计下钻、断网重开和本地保存', async ({ page, context }) => {
  await page.goto('/#settings');
  await page.getByLabel('分类名').fill('夜间餐饮');
  await page.getByLabel('上级分类').selectOption('expense-campus-meals');
  await page.getByRole('button', { name: '添加分类' }).click();
  await expect(page.getByRole('status')).toHaveText('已保存。');

  await page.getByRole('link', { name: '总览', exact: true }).click();
  await page.getByRole('button', { name: /记一笔/ }).click();
  const editor = page.getByRole('dialog');
  await editor.getByLabel('金额（元）').fill('200.00');
  await editor.getByLabel('商户').fill('合成超市');
  await editor.getByRole('button', { name: /增加一项/ }).click();
  await editor.getByLabel('分类 1').selectOption({ label: '生活消费 / 餐饮 / 学校食堂 / 夜间餐饮' });
  await editor.getByLabel('分类 2').selectOption('expense-supplies');
  await editor.getByLabel('分摊金额 1').fill('80.01');
  await editor.getByLabel('分摊金额 2').fill('119.98');
  await editor.getByRole('button', { name: '保存交易' }).click();
  await expect(editor.getByRole('alert')).toContainText(/合计|等于/);
  await editor.getByLabel('分摊金额 2').fill('119.99');
  await editor.getByRole('button', { name: '保存交易' }).click();
  await expect(editor).toBeHidden();
  await expect(page.getByRole('button', { name: /合成超市/ })).toContainText('¥200.00');

  await page.getByRole('link', { name: '统计', exact: true }).click();
  await page.getByText('日期与分类方向', { exact: true }).click();
  await page.getByRole('button', { name: '应用筛选' }).click();
  await page.getByRole('button', { name: /夜间餐饮.*80\.01/ }).click();
  await expect(editor.getByRole('button', { name: /合成超市/ })).toContainText('¥80.01');
  await editor.getByRole('button', { name: /合成超市/ }).click();
  await expect(editor.getByRole('heading', { name: '¥200.00' })).toBeVisible();
  await editor.getByRole('button', { name: '关闭' }).click();

  await expect(page.locator('#connection')).toHaveText('可离线使用');
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await context.setOffline(true);
  await page.goto('/#overview');
  await page.reload();
  await expect(page.getByRole('heading', { name: '账本总览' })).toBeVisible();
  await recordExpense(page, '合成离线交易');
  await page.reload();
  await expect(page.getByRole('button', { name: /合成离线交易/ })).toContainText('¥18.01');
  expect(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth)).toBe(true);
});

test('合成微信与支付宝账单导入、匹配凭证、去重和备份恢复', async ({ page }) => {
  await page.goto('/#import');
  const example = '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注\n'
    + '2026-11-10 12:00:00,商户消费,合成咖啡,咖啡,支出,15.01,零钱,支付成功,SYNTH-COFFEE-1,,';
  const file = { name: 'synthetic-wechat.csv', mimeType: 'text/csv', buffer: Buffer.from(example) };
  await page.getByLabel('单一支付方式的入账账户').selectOption('cash');
  await page.getByLabel('个人账单文件').setInputFiles(file);
  await page.getByRole('button', { name: '预览账单' }).click();
  await expect(page.getByRole('heading', { name: '导入预览' })).toBeVisible();
  await page.locator('[data-import="category"]').selectOption('expense-coffee');
  await confirmStatement(page);
  await expect(page.getByRole('status')).toHaveText('已确认 1 条流水。');
  await page.getByLabel('个人账单文件').setInputFiles(file);
  await page.getByRole('button', { name: '预览账单' }).click();
  await expect(page.getByRole('button', { name: '核对所选记录' })).toBeDisabled();
  await expect(page.getByText(/重复 1/)).toBeVisible();

  const otherSource = '交易时间,交易分类,交易对方,对方账号,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号,商家订单号,备注\n'
    + '2026-11-10 12:00:00,餐饮,合成咖啡,,咖啡,支出,15.01,余额,交易成功,SYNTH-ALIPAY-1,,';
  await page.getByLabel('账单来源').selectOption('alipay');
  await page.getByLabel('单一支付方式的入账账户').selectOption('cash');
  await page.getByLabel('个人账单文件').setInputFiles({
    name: 'synthetic-alipay.csv', mimeType: 'text/csv', buffer: Buffer.from(otherSource),
  });
  await page.getByRole('button', { name: '预览账单' }).click();
  await page.locator('.import-row input[type="checkbox"]').check();
  await page.getByLabel('导入方式').selectOption({ index: 1 });
  await confirmStatement(page);
  await expect(page.getByRole('status')).toHaveText('已新增 0 条流水，附加 1 条凭证。');

  await page.getByRole('link', { name: '设置', exact: true }).click();
  const downloadEvent = page.waitForEvent('download');
  await page.getByRole('button', { name: '下载 JSON 备份' }).click();
  const download = await downloadEvent;
  await page.getByLabel('从 JSON 备份创建账本副本').setInputFiles(await download.path());
  await page.getByRole('button', { name: '恢复为副本' }).click();
  await expect(page.getByRole('status')).toHaveText('已恢复为独立账本副本。');
  await expect(page.getByRole('combobox', { name: '切换账本' }).locator('optgroup[label="个人账本"] option')).toHaveCount(2);
  await page.getByRole('link', { name: '流水', exact: true }).click();
  const item = page.getByRole('button', { name: /合成咖啡/ });
  await expect(item).toHaveCount(1);
  await item.click();
  await expect(page.getByRole('dialog').getByText(/SYNTH-COFFEE-1/)).toBeVisible();
  await expect(page.getByRole('dialog').getByText(/SYNTH-ALIPAY-1/)).toBeVisible();
});

test('浏览器缺少 XLSX 解压接口时提示改用 CSV，仍可继续导入和记账', async ({ page }) => {
  await page.addInitScript(() => { globalThis.DecompressionStream = undefined; });
  await page.goto('/#import');
  const fileInput = page.getByLabel('个人账单文件');
  const previewButton = page.getByRole('button', { name: '预览账单' });
  await fileInput.setInputFiles({ name: 'synthetic-wechat.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: syntheticWechatXlsx() });
  await previewButton.click();
  await expect(page.getByRole('status')).toContainText('当前浏览器无法解压 XLSX');

  const csv = '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号\n'
    + '2026-11-10 12:00:00,商户消费,合成商店,商品,支出,2.31,零钱,支付成功,LEGACY-SYNTH-1';
  await page.getByLabel('单一支付方式的入账账户').selectOption('cash');
  await fileInput.setInputFiles({ name: 'synthetic-wechat.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await previewButton.click();
  await confirmStatement(page);
  await expect(page.getByRole('status')).toHaveText('已确认 1 条流水。');
});

test('微信同笔退款跨格式复导时无法再次入账，外币行显示错误', async ({ page }) => {
  await page.goto('/#import');
  const header = ['交易时间', '交易类型', '交易对方', '商品', '收/支', '金额(元)', '支付方式', '当前状态', '交易单号', '原交易单号', '交易币种'];
  const purchase = ['2026-11-10 10:00:00', '商户消费', '合成店', '商品', '支出', '10.01', '零钱', '支付成功', 'REL-PURCHASE-1', '', 'CNY'];
  const refund = ['2026-11-10 11:00:00', '商户退款', '合成店', '退款', '收入', '2.00', '零钱', '退款成功', 'REL-REFUND-1', 'REL-PURCHASE-1', 'CNY'];
  const fileInput = page.getByLabel('个人账单文件');
  const previewButton = page.getByRole('button', { name: '预览账单' });
  await page.getByLabel('单一支付方式的入账账户').selectOption('cash');
  await fileInput.setInputFiles({ name: 'synthetic-refund.csv', mimeType: 'text/csv',
    buffer: Buffer.from([header, purchase, refund].map(row => row.join(',')).join('\n')) });
  await previewButton.click();
  await page.locator('[data-import="refund"][data-line="3"]').selectOption('line:2');
  await confirmStatement(page);
  await expect(page.getByRole('status')).toContainText('2 条流水');

  const foreign = ['2026-11-10 12:00:00', '商户消费', '合成店', '商品', '支出', '20.00', '零钱', '支付成功', 'REL-USD-1', '', 'USD'];
  await fileInput.setInputFiles({ name: 'synthetic-duplicate.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: makeSyntheticXlsx([{ name: '账单', rows: [header, ['2026-11-10', ...refund.slice(1)], foreign] }]) });
  await previewButton.click();
  await expect(page.getByText(/标识冲突 1|重复 1/)).toBeVisible();
  await expect(page.getByText('解析错误 1')).toBeVisible();
  await expect(page.getByRole('button', { name: '核对所选记录' })).toBeDisabled();
  await page.getByRole('link', { name: '统计', exact: true }).click();
  await expect(page.getByRole('button', { name: /净支出.*8\.01/ })).toBeVisible();
});

test('离线 XLSX 导入在同一批次关联部分退款、配对跨日转账并集成复核', async ({ page, context }) => {
  await page.goto('/#accounts');
  await page.getByLabel('账户名称').fill('合成银行卡');
  await page.getByRole('button', { name: '添加账户' }).click();
  await expect(page.getByRole('status')).toHaveText('已保存。');
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await context.setOffline(true);
  await openImportFromTransactions(page);

  const sample = { name: 'synthetic-wechat.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: syntheticWechatXlsx() };
  const load = async () => {
    await page.getByLabel('个人账单文件').setInputFiles(sample);
    await page.getByRole('button', { name: '预览账单' }).click();
    await expect(page.getByText(/XLSX · 账单明细/)).toBeVisible();
  };
  await load();
  await page.locator('[data-import="account"][data-label="零钱"]').selectOption('cash');
  await page.locator('[data-import="refund"][data-line="3"]').selectOption('line:6');
  await page.locator('[data-import="mode"][data-line="4"]').selectOption('pair:5');
  await page.getByRole('button', { name: '核对所选记录' }).click();
  const editor = page.getByRole('dialog');
  await expect(editor.getByText('新增 3 笔流水，附加 1 条凭证。')).toBeVisible();
  await expect(editor.getByText('−¥0.01', { exact: true })).toBeVisible();
  await expect(editor.getByText('−¥100.00', { exact: true })).toBeVisible();
  await expect(editor.getByText('当前 ¥0.00 → 导入后 −¥100.00', { exact: true })).toBeVisible();
  await editor.getByRole('button', { name: '确认写入账本' }).click();
  await expect(page.getByRole('status')).toHaveText('已新增 3 条流水，附加 1 条凭证。');

  await page.reload();
  await page.getByRole('searchbox', { name: '搜索导入批次' }).fill('SYNTH-XFER-1');
  await page.getByRole('button', { name: /微信支付 · 4 条记录/ }).click();
  await expect(editor.getByText(/新增 3 笔 · 附加 1 条/)).toBeVisible();
  await editor.getByRole('button', { name: /合成转账转出.*第 4 行/ }).click();
  await expect(editor.getByText(/2026-11-11 23:59:00 · 转出或支出/)).toBeVisible();
  await expect(editor.getByText(/2026-11-12 00:03:00 · 转入或收入/)).toBeVisible();
  await editor.getByRole('button', { name: '关闭' }).click();

  await load();
  await expect(page.getByText(/重复 4/)).toBeVisible();
  await expect(page.getByRole('button', { name: '核对所选记录' })).toBeDisabled();
  await page.getByRole('link', { name: '统计', exact: true }).click();
  await expect(page.getByRole('button', { name: /净支出.*100\.01/ })).toBeVisible();
  await openImportFromTransactions(page);
  await page.getByRole('button', { name: /微信支付 · 4 条记录/ }).click();
  await editor.getByRole('button', { name: '冲正本批新增流水' }).click();
  await editor.getByLabel('冲正日期').fill('2026-11-13');
  await editor.getByRole('button', { name: '确认冲正' }).click();
  await expect(page.getByRole('status')).toHaveText('已冲正 3 笔流水。');
  await page.getByRole('link', { name: '统计', exact: true }).click();
  await expect(page.getByRole('button', { name: /净支出.*0\.00/ })).toBeVisible();
});

test('同单号的实扣及到账差额，选定手续费分类后才会入账', async ({ page }) => {
  await page.goto('/#accounts');
  await page.getByLabel('账户名称').fill('合成银行卡');
  await page.getByRole('button', { name: '添加账户' }).click();
  await expect(page.getByRole('status')).toHaveText('已保存。');
  await openImportFromTransactions(page);
  const sample = [
    '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号',
    '2026-11-11 12:11:00,零钱提现,合成钱包,提现至卡,支出,100.00,零钱,提现已到账,SYNTH-FEE-SAME,SYNTH-FEE-ORDER',
    '2026-11-11 12:12:00,银行卡转入,合成银行,提现到账,收入,99.50,合成银行卡,交易成功,SYNTH-FEE-SAME,SYNTH-FEE-ORDER',
  ].join('\n');
  await page.getByLabel('个人账单文件').setInputFiles({
    name: 'synthetic-transfer-fee.csv', mimeType: 'text/csv', buffer: Buffer.from(sample),
  });
  await page.getByRole('button', { name: '预览账单' }).click();
  await page.locator('[data-import="account"][data-label="零钱"]').selectOption('cash');
  await page.locator('[data-import="mode"][data-line="2"]').selectOption('pair:3');
  await page.getByRole('button', { name: '核对所选记录' }).click();
  await expect(page.getByRole('status')).toContainText('手续费');
  await expect(page.getByRole('dialog')).toBeHidden();
  await page.getByLabel('确认手续费并选择分类').selectOption('expense-fees');
  await page.getByRole('button', { name: '核对所选记录' }).click();
  const editor = page.getByRole('dialog');
  await expect(editor.getByText('其中手续费支出')).toBeVisible();
  await expect(editor.getByText('−¥100.00', { exact: true })).toBeVisible();
  const bank = editor.getByRole('listitem').filter({ hasText: '合成银行卡' });
  await expect(bank.getByText('当前 ¥0.00 → 导入后 ¥99.50', { exact: true })).toBeVisible();
  await expect(bank.getByText('+¥99.50', { exact: true })).toBeVisible();
  await editor.getByRole('button', { name: '确认写入账本' }).click();
  await expect(page.getByRole('status')).toHaveText('已新增 2 条流水，附加 1 条凭证。');
});

test('期初余额、专项支持与退款按同一账务口径展示', async ({ page }) => {
  await page.goto('/#accounts');
  await page.getByRole('button', { name: /现金.*登记期初余额/ }).click();
  const editor = page.getByRole('dialog');
  await editor.getByLabel('金额（元）').fill('100.00');
  await editor.getByRole('button', { name: '保存期初余额' }).click();
  await expect(editor).toBeHidden();
  await page.getByRole('link', { name: '设置', exact: true }).click();
  await page.getByLabel('事项名称').fill('合成设备购置');
  await page.getByRole('button', { name: '添加事项' }).click();
  await expect(page.getByRole('status')).toHaveText('已保存。');

  await page.getByRole('link', { name: '总览', exact: true }).click();
  await page.getByRole('button', { name: /记一笔/ }).click();
  await editor.getByLabel('金额（元）').fill('45.00');
  await editor.getByLabel('商户').fill('合成设备商店');
  await editor.getByText('事项、标签与备注', { exact: true }).click();
  await editor.getByRole('combobox', { name: '事项', exact: true }).selectOption({ label: '合成设备购置' });
  await editor.getByRole('button', { name: '保存交易' }).click();
  await expect(editor).toBeHidden();

  await page.getByRole('button', { name: /记一笔/ }).click();
  await editor.getByRole('radio', { name: '收入', exact: true }).check();
  await editor.getByLabel('金额（元）').fill('25.00');
  await editor.getByText('事项、标签与备注', { exact: true }).click();
  await editor.getByRole('combobox', { name: '事项', exact: true }).selectOption({ label: '合成设备购置' });
  await editor.getByLabel('计为该事项的专项支持').check();
  await editor.getByRole('button', { name: '保存交易' }).click();
  await expect(editor).toBeHidden();

  await page.getByRole('button', { name: /合成设备商店/ }).click();
  await editor.getByRole('button', { name: '登记退款' }).click();
  await editor.getByLabel('退款金额（元）').fill('5.00');
  await editor.getByRole('button', { name: '确认退款' }).click();
  await expect(editor).toBeHidden();
  await expect(page.getByRole('button', { name: /现金.*85\.00/ })).toBeVisible();
  await page.getByRole('link', { name: '统计', exact: true }).click();
  await expect(page.getByRole('button', { name: /合成设备购置.*净承担.*15\.00/ })).toBeVisible();
});

test('手机从统计页发起转账，能从两个账户筛到同一笔流水', async ({ page }) => {
  await page.goto('/#overview');
  await page.getByRole('link', { name: '账户', exact: true }).click();
  await page.getByLabel('账户名称').fill('测试银行卡');
  await page.getByRole('button', { name: '添加账户' }).click();
  await expect(page.getByRole('status')).toHaveText('已保存。');
  await recordExpense(page, '测试日常支出', '4.30');

  await page.getByRole('link', { name: '统计', exact: true }).click();
  await expect(page.getByRole('heading', { name: '收支统计' })).toBeVisible();
  const quickAdd = page.getByRole('button', { name: /记一笔/ });
  await expect(quickAdd).toBeInViewport();
  await quickAdd.click();
  const editor = page.getByRole('dialog');
  await expect.poll(() => editor.evaluate(element => Math.round(element.getBoundingClientRect().width))).toBe(390);
  await editor.getByRole('radio', { name: '转账', exact: true }).check();
  await editor.getByLabel('金额（元）').fill('42.30');
  await editor.getByLabel('转出账户').selectOption({ label: '现金' });
  await editor.getByLabel('转入账户').selectOption({ label: '测试银行卡' });
  await editor.getByLabel('商户').fill('测试账户调拨');
  await editor.getByRole('button', { name: '保存交易' }).click();
  await expect(editor).toBeHidden();
  await expect(page.getByRole('heading', { name: '收支统计' })).toBeVisible();
  await expect(page.getByRole('button', { name: /净支出.*4\.30/ })).toBeVisible();
  await page.getByRole('button', { name: '上月', exact: true }).click();
  await expect(page.getByRole('button', { name: /净支出.*0\.00/ })).toBeVisible();
  await page.getByRole('button', { name: '本月', exact: true }).click();
  await expect(page.getByRole('button', { name: /净支出.*4\.30/ })).toBeVisible();

  await page.getByRole('link', { name: '总览', exact: true }).click();
  await expect(page.getByRole('heading', { name: '账户余额', exact: true })).toBeInViewport();
  await expect(page.getByRole('button', { name: /^测试银行卡.*42\.30/ })).toBeInViewport();
  await page.getByRole('link', { name: '账户', exact: true }).click();
  await page.getByRole('button', { name: '查看 测试银行卡 的流水' }).click();
  const transfer = page.getByRole('button', { name: /测试账户调拨/ });
  await expect(transfer).toHaveCount(1);
  await expect(transfer).toContainText(/现金.*测试银行卡/);
  await expect(transfer).toContainText('¥42.30');
  await expect(page.getByRole('button', { name: /测试日常支出/ })).toHaveCount(0);

  await page.getByText(/^筛选(?: · \d+ 项)?$/).click();
  await page.getByRole('combobox', { name: '账户', exact: true }).selectOption({ label: '现金' });
  await page.getByRole('combobox', { name: '交易类型' }).selectOption('transfer');
  await page.getByRole('button', { name: '应用流水筛选' }).click();
  await expect(transfer).toHaveCount(1);
  await expect(page.getByRole('button', { name: /测试日常支出/ })).toHaveCount(0);
});

test('两个浏览器通过真实本地服务器同步，冲突保留本地待同步操作', async ({ page, browser, request, baseURL }) => {
  const provision = await request.post('/v1/admin/workspaces', { headers: testAdmin, data: { name: '合成共享账本' } });
  expect(provision.ok()).toBe(true);
  const { workspaceId, token } = await provision.json();
  const sharedPage = await browser.newPage({ baseURL });
  const connect = async tab => {
    await tab.goto('/#settings');
    await tab.getByLabel('服务器账本 ID').fill(workspaceId);
    await tab.getByLabel('同步令牌').fill(token);
    await tab.getByRole('button', { name: '连接账本' }).click();
    await expect(tab.getByRole('status')).toHaveText('服务器账本已连接。');
  };
  try {
    await connect(page);
    await connect(sharedPage);
    await page.getByRole('link', { name: '总览', exact: true }).click();
    await sharedPage.getByRole('link', { name: '总览', exact: true }).click();
    await recordExpense(page, '合成设备甲', '1.01');
    await recordExpense(sharedPage, '合成设备乙', '2.02');
    await page.getByRole('link', { name: '设置', exact: true }).click();
    await sharedPage.getByRole('link', { name: '设置', exact: true }).click();
    await page.getByRole('button', { name: '立即同步' }).click();
    await expect(page.getByRole('status')).toHaveText('同步完成。');
    await sharedPage.getByRole('button', { name: '立即同步' }).click();
    await expect(sharedPage.getByRole('status')).toContainText('本地操作已保留');
    await sharedPage.getByRole('button', { name: '合并服务器改动' }).click();
    await expect(sharedPage.getByRole('status')).toContainText('已合并');
    await sharedPage.getByRole('button', { name: '立即同步' }).click();
    await expect(sharedPage.getByRole('status')).toHaveText('同步完成。');
    await page.getByRole('button', { name: '立即同步' }).click();
    await expect(page.getByRole('status')).toHaveText('同步完成。');
    await page.getByRole('link', { name: '流水', exact: true }).click();
    await expect(page.getByRole('button', { name: /合成设备甲/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /合成设备乙/ })).toBeVisible();
  } finally {
    await sharedPage.close();
  }
});
