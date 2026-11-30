import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';

test.use({ timezoneId: 'Asia/Shanghai' });

test('窄屏流水页可直接进入公司演示，多个公司可明确选择', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto('/#transactions');
  const companyEntry = page.getByRole('button', { name: '公司账本', exact: true });
  const personalEntry = page.getByRole('button', { name: '个人账本', exact: true });
  const dialog = page.getByRole('dialog');
  const switcher = page.getByRole('combobox', { name: '切换账本' });

  await expect(page.getByRole('heading', { name: '交易流水' })).toBeVisible();
  await expect(companyEntry).toBeInViewport({ ratio: 1 });
  await companyEntry.click();
  const demo = dialog.getByRole('button', { name: '打开合成演示', exact: true });
  await expect(demo).toBeInViewport({ ratio: 1 });
  await demo.click();
  await expect(page).toHaveURL(/#company-overview$/);
  await expect(personalEntry).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth)).toBe(true);
  const firstCompany = await switcher.inputValue();

  await personalEntry.click();
  await expect(page).toHaveURL(/#overview$/);
  await companyEntry.click();
  await expect(switcher).toHaveValue(firstCompany);
  await expect(page).toHaveURL(/#company-overview$/);

  await switcher.selectOption('@new-company');
  await dialog.getByRole('button', { name: '打开对账合成演示', exact: true }).click();
  await expect(page).toHaveURL(/#company-bank$/);
  await personalEntry.click();
  await expect(page).toHaveURL(/#overview$/);

  await page.setViewportSize({ width: 1440, height: 900 });
  await companyEntry.click();
  await expect(dialog.getByRole('heading', { name: '公司账本', exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: '示例 · 岭南设计工作室', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(switcher).toHaveValue(firstCompany);
  await expect(page).toHaveURL(/#company-overview$/);
});

test('切换合成公司账本核对凭证、对账、月结和底稿，再离线回到个人流水', async ({ page, context, baseURL }) => {
  await page.clock.setFixedTime(new Date('2026-11-16T10:00:00+08:00'));
  await page.goto('/#overview');

  const personal = page.getByRole('navigation', { name: '主导航' });
  const company = page.getByRole('navigation', { name: '公司导航' });
  const switcher = page.getByRole('combobox', { name: '切换账本' });
  const main = page.getByRole('main');
  const dialog = page.getByRole('dialog');

  await personal.getByRole('button', { name: /记一笔/ }).click();
  await dialog.getByLabel('金额（元）').fill('18.73');
  await dialog.getByLabel('商户').fill('个人测试餐费');
  await dialog.getByRole('button', { name: '保存交易' }).click();
  await expect(dialog).toBeHidden();
  const personalId = await switcher.inputValue();

  const externalRequests = [];
  const localOrigin = new URL(baseURL).origin;
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (/^https?:$/.test(url.protocol) && (url.origin !== localOrigin || url.pathname.startsWith('/v1/'))) {
      externalRequests.push(`${request.method()} ${request.url()}`);
    }
  });

  await switcher.selectOption('@new-company');
  await expect(dialog.getByRole('heading', { name: '新建公司账本' })).toBeVisible();
  await dialog.getByRole('button', { name: '打开合成演示' }).click();
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL(/#company-overview$/);
  await expect(company).toBeVisible();
  await expect(personal).toBeHidden();
  await expect(switcher.locator('option:checked')).toContainText('岭南设计工作室');
  await expect(page.locator('#connection')).toHaveText('本机公司账本');

  await company.getByRole('link', { name: '凭证', exact: true }).click();
  await expect(page).toHaveURL(/#company-vouchers$/);
  await expect(main.getByText(/设计项目服务费/).first()).toBeVisible();
  await expect(main.getByText(/顾问服务费/).first()).toBeVisible();
  await expect(main.getByText('已记账', { exact: true }).first()).toBeVisible();

  await company.getByRole('link', { name: '对账', exact: true }).click();
  await expect(page).toHaveURL(/#company-bank$/);
  await expect(main.getByText(/DEMO-BANK-001/).first()).toBeVisible();
  await expect(main.getByText(/已匹配|已对账|已核对/).first()).toBeVisible();

  await page.goto('/#company-close');
  await expect(main.getByText(/已结账|已月结|已关账|已锁定/).first()).toBeVisible();

  await company.getByRole('link', { name: '申报', exact: true }).click();
  await expect(page).toHaveURL(/#company-tax$/);
  await expect(main.getByText(/¥\s*120,000\.00/).first()).toBeVisible();
  await expect(main.getByText(/¥\s*1,272\.00/).first()).toBeVisible();
  await expect(main.getByText('合成演示 · 非真实账单', { exact: true })).toBeVisible();
  await expect(main.getByText('工作底稿 · 供登录电子税务局复核', { exact: true })).toBeVisible();
  await expect(main.getByRole('heading', { name: '预填对比与差额' })).toBeVisible();
  const salesComparison = main.getByRole('article').filter({ has: page.getByRole('heading', { name: '合计不含税销售额' }) });
  await expect(salesComparison.locator('dd')).toHaveText(['¥120,000.00', '¥110,000.00', '¥10,000.00']);
  const download = page.waitForEvent('download');
  await main.getByRole('button', { name: '下载底稿 JSON' }).click();
  const exported = JSON.parse(await readFile(await (await download).path(), 'utf8'));
  expect(exported).toMatchObject({ format: 'ledger-company-vat-draft', demo: true, draft: { period: '2026-10' } });
  expect(exported.draft.fields).toContainEqual(expect.objectContaining({ key: 'totalDueMinor', amountMinor: '127200' }));
  await expect(main.getByText('个人测试餐费', { exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth)).toBe(true);
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await context.setOffline(true);
  await page.reload();
  await expect(main.getByRole('heading', { name: '小规模增值税底稿' })).toBeVisible();
  await expect(main.getByText('¥1,272.00', { exact: true }).first()).toBeVisible();
  expect(externalRequests).toEqual([]);

  await switcher.selectOption(personalId);
  await expect(page).toHaveURL(/#overview$/);
  await expect(company).toBeHidden();
  await personal.getByRole('link', { name: '流水', exact: true }).click();
  await expect(main.getByRole('button', { name: /个人测试餐费/ })).toContainText('¥18.73');
  await expect(main.getByText(/设计项目服务费/)).toHaveCount(0);
});

test('用合成资料新建公司，审核记账并通过银行对账和月结', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-11-16T10:00:00+08:00'));
  await page.goto('/#overview');
  const main = page.getByRole('main');
  const dialog = page.getByRole('dialog');
  const company = page.getByRole('navigation', { name: '公司导航' });

  await page.getByRole('combobox', { name: '切换账本' }).selectOption('@new-company');
  await dialog.getByLabel('公司账本名称').fill('合成测试咨询公司');
  await dialog.getByLabel('建账日期').fill('2026-10-01');
  await dialog.getByLabel('统一社会信用代码').fill('SYNTHETIC000000000');
  await dialog.getByLabel('主管地区').selectOption('guangdong');
  await dialog.getByLabel('增值税身份').selectOption('small-scale');
  await dialog.getByLabel('增值税申报频次').selectOption('monthly');
  await dialog.getByLabel('会计制度').selectOption('small-enterprise');
  await dialog.getByRole('checkbox', { name: /已按企业和税务登记资料核验/ }).check();
  await dialog.getByRole('button', { name: '创建公司账本' }).click();
  await expect(main.getByRole('heading', { name: '合成测试咨询公司' })).toBeVisible();
  await main.getByRole('button', { name: '粘贴凭证文本' }).click();
  await dialog.getByLabel('发票或银行回单文本').fill('增值税普通发票\n开票日期：2026-10-05\n价税合计：121200.00\n发票号码：SYNTH-INVOICE-001');
  await dialog.getByRole('button', { name: '本地识别' }).click();
  await expect(main.getByRole('heading', { name: '本地识别结果' })).toBeVisible();
  await expect(main.getByText('编号 SYNTH-INVOICE-001')).toBeVisible();

  await page.getByRole('link', { name: '设置', exact: true }).click();
  await main.getByRole('button', { name: '确认零期初' }).click();
  await dialog.getByRole('button', { name: '保存零期初' }).click();
  await expect(main.getByText('期初已确认', { exact: true })).toBeVisible();

  await company.getByRole('link', { name: '凭证', exact: true }).click();
  await main.getByRole('button', { name: '新建凭证' }).click();
  await dialog.getByLabel('凭证日期').fill('2026-10-05');
  await dialog.getByLabel('业务摘要').fill('合成咨询费');
  await dialog.getByLabel('来源凭证编号（每行一个）').fill('SYNTH-INVOICE-001');
  await dialog.getByLabel('科目 1').selectOption('1002');
  await dialog.getByLabel('金额 1').fill('121200.00');
  await dialog.getByLabel('科目 2').selectOption('5001');
  await dialog.getByLabel('金额 2').fill('120000.00');
  await dialog.getByRole('button', { name: '增加分录' }).click();
  await dialog.getByLabel('科目 3').selectOption('2221');
  await dialog.getByLabel('金额 3').fill('1200.00');
  await dialog.getByRole('button', { name: '保存凭证草稿' }).click();
  const voucher = main.getByRole('row', { name: /合成咨询费/ });
  await expect(voucher).toContainText('草稿');
  await voucher.getByRole('button', { name: '查看' }).click();
  await dialog.getByRole('button', { name: '审核', exact: true }).click();
  await dialog.getByRole('button', { name: '确认审核', exact: true }).click();
  await expect(voucher).toContainText('已审核');
  await voucher.getByRole('button', { name: '查看' }).click();
  await dialog.getByRole('button', { name: '记账', exact: true }).click();
  await dialog.getByRole('button', { name: '确认记账', exact: true }).click();
  await expect(voucher).toContainText('已记账');

  await company.getByRole('link', { name: '对账', exact: true }).click();
  await expect(main.getByText(/待完成对账/)).toBeVisible();
  await main.getByRole('button', { name: '导入银行流水' }).click();
  await dialog.getByLabel('或粘贴 CSV 文本').fill('date,externalId,amount,description\n2026-10-05,SYNTH-BANK-001,121200.00,合成咨询费');
  await dialog.getByRole('button', { name: '预览流水' }).click();
  await dialog.getByRole('button', { name: /确认导入/ }).click();
  await expect(main.getByRole('row', { name: /SYNTH-BANK-001/ })).toBeVisible();
  await main.getByRole('button', { name: '录入对账单余额' }).click();
  await dialog.getByLabel('对账单编号').fill('SYNTH-STATEMENT-001');
  await dialog.getByLabel('银行期初余额').fill('0.00');
  await dialog.getByLabel('银行期末余额').fill('121199.99');
  await dialog.getByRole('button', { name: '保存银行对账单' }).click();
  await expect(main.getByRole('heading', { name: '银行差额与核对线索' })).toBeVisible();
  await expect(main.getByText(/账面期末.*¥0\.01/)).toBeVisible();
  await main.getByRole('button', { name: '录入对账单余额' }).click();
  await dialog.getByLabel('对账单编号').fill('SYNTH-STATEMENT-001');
  await dialog.getByLabel('银行期初余额').fill('0.00');
  await dialog.getByLabel('银行期末余额').fill('121200.00');
  await dialog.getByRole('button', { name: '保存银行对账单' }).click();
  await main.getByRole('button', { name: '查看匹配' }).click();
  await expect(dialog.getByText('合成咨询费', { exact: true })).toBeVisible();
  await dialog.getByLabel('确认匹配分录').selectOption({ index: 1 });
  await dialog.getByRole('button', { name: '确认匹配', exact: true }).click();
  await expect(main.getByText(/对账通过/)).toBeVisible();

  await page.goto('/#company-close');
  await main.getByRole('button', { name: '确认月结', exact: true }).click();
  await dialog.getByRole('button', { name: '锁定并月结', exact: true }).click();
  await expect(main.getByText('本期已月结', { exact: true })).toBeVisible();
  await main.getByRole('link', { name: '查看小规模增值税底稿' }).click();
  await expect(page).toHaveURL(/#company-tax$/);
  await expect(main.getByText('本期尚无销售事实。', { exact: true })).toBeVisible();
  await main.getByLabel('城建税适用税率').selectOption('7');
  await main.getByRole('checkbox', { name: /已核对全部申报事实/ }).check();
  await main.getByLabel('本期电子税务局申报表').selectOption('pilot');
  await main.getByRole('button', { name: '生成申报底稿' }).click();
  await expect(page.getByRole('status')).toContainText('本底稿尚不支持试点新版');
  await expect(main.getByRole('button', { name: '下载底稿 JSON' })).toHaveCount(0);
  await main.getByLabel('本期电子税务局申报表').selectOption('national-2026-6');
  await main.getByRole('button', { name: '生成申报底稿' }).click();
  await expect(page.getByRole('status')).toContainText('请录入并核验所属期的销售明细');

  await main.getByRole('button', { name: '新增销售事实' }).click();
  await dialog.getByLabel('关联已记账凭证').selectOption({ index: 1 });
  await dialog.getByLabel('纳税义务发生日').fill('2026-10-05');
  await dialog.getByLabel('业务来源编号').fill('SYNTH-INVOICE-001');
  await dialog.getByLabel('销售金额（元）').fill('121200.00');
  await dialog.getByLabel('金额口径').selectOption('gross');
  await dialog.getByLabel('开票状态').selectOption('ordinary');
  await dialog.getByRole('button', { name: '确认销售事实' }).click();
  await expect(dialog).toBeHidden();
  await expect(main.getByRole('row', { name: /SYNTH-INVOICE-001/ })).toBeVisible();
  await main.getByLabel('城建税适用税率').selectOption('7');
  await main.getByRole('checkbox', { name: /已核对全部申报事实/ }).check();
  await main.getByLabel('本期电子税务局申报表').selectOption('national-2026-6');
  await main.getByRole('button', { name: '生成申报底稿' }).click();
  await expect(main.getByText('¥1,272.00', { exact: true }).first()).toBeVisible();
  await page.reload();
  await expect(main.getByText('¥1,272.00', { exact: true }).first()).toBeVisible();
  await main.getByRole('button', { name: '更正', exact: true }).click();
  await dialog.getByLabel('更正原因').fill('合成单据录入测试');
  await dialog.getByRole('button', { name: '留档并更正' }).click();
  await expect(main.getByText('¥1,272.00', { exact: true })).toHaveCount(0);
  await expect(main.getByText('查看销售事实更正记录')).toBeVisible();
});
