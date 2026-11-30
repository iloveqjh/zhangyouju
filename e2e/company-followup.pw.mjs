import { expect, test } from '@playwright/test';

test.use({ timezoneId: 'Asia/Shanghai' });

async function openCompanyChooser(page) {
  await page.clock.setFixedTime(new Date('2026-11-16T10:00:00+08:00'));
  await page.goto('/#overview');
  await page.getByRole('combobox', { name: '切换账本' }).selectOption('@new-company');
  return page.getByRole('dialog');
}

async function auditAndPost(row, dialog) {
  await row.getByRole('button', { name: '查看', exact: true }).click();
  await dialog.getByRole('button', { name: '审核', exact: true }).click();
  await dialog.getByRole('button', { name: '确认审核', exact: true }).click();
  await expect(row).toContainText('已审核');
  await row.getByRole('button', { name: '查看', exact: true }).click();
  await dialog.getByRole('button', { name: '记账', exact: true }).click();
  await dialog.getByRole('button', { name: '确认记账', exact: true }).click();
  await expect(row).toContainText('已记账');
}

test('公司合成财务概览可从期末余额与损益下钻到已记账凭证', async ({ page }) => {
  const dialog = await openCompanyChooser(page);
  const main = page.getByRole('main');
  await dialog.getByRole('button', { name: '打开合成演示' }).click();
  await main.getByRole('link', { name: /财务概览/ }).click();
  await expect(page).toHaveURL(/#company-reports$/);
  await expect(main.getByRole('heading', { name: '财务概览', exact: true })).toBeVisible();

  const balance = main.locator('section').filter({ has: page.getByRole('heading', { name: '资产负债概览', exact: true }) });
  const income = main.locator('section').filter({ has: page.getByRole('heading', { name: '损益概览', exact: true }) });
  for (const total of ['¥125,200.00', '¥1,200.00', '¥124,000.00']) {
    await expect(balance.getByText(total, { exact: true }).first()).toBeVisible();
  }
  for (const total of ['¥120,000.00', '¥119,000.00']) {
    await expect(income.getByText(total, { exact: true }).first()).toBeVisible();
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth)).toBe(true);

  await balance.getByRole('row', { name: /银行存款/ }).getByRole('button', { name: '查看明细' }).click();
  await expect(dialog.getByRole('heading', { name: '建账期初' })).toBeVisible();
  await expect(dialog.getByRole('row', { name: /借.*5,000\.00/ })).toBeVisible();
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();

  await income.getByRole('row', { name: /主营业务收入/ }).getByRole('button', { name: /查看明细/ }).first().click();
  await expect(dialog.getByRole('heading', { name: /报表明细/ })).toBeVisible();
  const source = dialog.getByRole('row', { name: /设计项目服务费/ });
  await expect(source).toContainText('¥110,000.00');
  expect(await source.locator('xpath=ancestor::div[contains(@class, "company-table")]').evaluate(table => table.scrollWidth <= table.clientWidth)).toBe(true);
  await source.getByRole('button', { name: /查看凭证/ }).click();
  await expect(dialog.getByRole('heading', { name: '凭证明细' })).toBeVisible();
  await expect(dialog.getByText(/DEMO-INV-001/)).toBeVisible();
  await expect(dialog.getByRole('button', { name: '新增对冲凭证' })).toHaveCount(0);
});

test('已月结的原凭证保留，从后续开放月份对冲并影响当月损益', async ({ page }) => {
  const dialog = await openCompanyChooser(page);
  const main = page.getByRole('main');
  const company = page.getByRole('navigation', { name: '公司导航' });
  await dialog.getByLabel('公司账本名称').fill('合成公司更正验收');
  await dialog.getByLabel('建账日期').fill('2026-10-01');
  await dialog.getByLabel('统一社会信用代码').fill('SYNTHETIC000000000');
  await dialog.getByLabel('主管地区').selectOption('guangdong');
  await dialog.getByLabel('增值税身份').selectOption('small-scale');
  await dialog.getByLabel('增值税申报频次').selectOption('monthly');
  await dialog.getByLabel('会计制度').selectOption('small-enterprise');
  await dialog.getByRole('checkbox', { name: /已按企业和税务登记资料核验/ }).check();
  await dialog.getByRole('button', { name: '创建公司账本' }).click();

  await page.getByRole('link', { name: '设置', exact: true }).click();
  await main.getByRole('button', { name: '确认零期初' }).click();
  await dialog.getByRole('button', { name: '保存零期初' }).click();
  await expect(main.getByText('期初已确认', { exact: true })).toBeVisible();

  await company.getByRole('link', { name: '凭证', exact: true }).click();
  await main.getByRole('button', { name: '新建凭证' }).click();
  await dialog.getByLabel('凭证日期').fill('2026-10-05');
  await dialog.getByLabel('业务摘要').fill('合成应收服务');
  await dialog.getByLabel('来源凭证编号（每行一个）').fill('SYNTH-AR-REV-001');
  await dialog.getByLabel('科目 1').selectOption('1122');
  await dialog.getByLabel('金额 1').fill('321.44');
  await dialog.getByLabel('科目 2').selectOption('5001');
  await dialog.getByLabel('金额 2').fill('321.44');
  await dialog.getByRole('button', { name: '保存凭证草稿' }).click();
  const original = main.getByRole('row', { name: /合成应收服务/ });
  await expect(original).toContainText('草稿');
  await page.goto('/#company-reports');
  await expect(main.getByRole('heading', { name: '损益概览', exact: true })).toBeVisible();
  await expect(main.getByText('¥321.44', { exact: true })).toHaveCount(0);
  await company.getByRole('link', { name: '凭证', exact: true }).click();
  await auditAndPost(original, dialog);
  await expect(original).toContainText('2026-10-0001');

  await company.getByRole('link', { name: '对账', exact: true }).click();
  await main.getByRole('button', { name: '录入对账单余额' }).click();
  await dialog.getByLabel('对账单编号').fill('SYNTH-ZERO-STMT-001');
  await dialog.getByLabel('银行期初余额').fill('0.00');
  await dialog.getByLabel('银行期末余额').fill('0.00');
  await dialog.getByRole('button', { name: '保存银行对账单' }).click();
  await expect(main.getByText(/对账通过/)).toBeVisible();
  await page.goto('/#company-close');
  await main.getByRole('button', { name: '确认月结', exact: true }).click();
  await dialog.getByRole('button', { name: '锁定并月结', exact: true }).click();
  await expect(main.getByText('本期已月结', { exact: true })).toBeVisible();

  await company.getByRole('link', { name: '申报', exact: true }).click();
  await main.getByRole('button', { name: '新增销售事实' }).click();
  await dialog.getByLabel('关联已记账凭证').selectOption({ index: 1 });
  await dialog.getByLabel('纳税义务发生日').fill('2026-10-05');
  await dialog.getByLabel('业务来源编号').fill('SYNTH-AR-REV-001');
  await dialog.getByLabel('销售金额（元）').fill('321.44');
  await dialog.getByLabel('金额口径').selectOption('net');
  await dialog.getByLabel('开票状态').selectOption('ordinary');
  await dialog.getByRole('button', { name: '确认销售事实' }).click();
  await expect(dialog).toBeHidden();
  await main.getByLabel('城建税适用税率').selectOption('7');
  await main.getByRole('checkbox', { name: /已核对全部申报事实/ }).check();
  await main.getByLabel('本期电子税务局申报表').selectOption('national-2026-6');
  await main.getByRole('button', { name: '生成申报底稿' }).click();
  await expect(main.getByRole('button', { name: '下载底稿 JSON' })).toBeVisible();

  await company.getByRole('link', { name: '凭证', exact: true }).click();
  await original.getByRole('button', { name: '查看', exact: true }).click();
  await expect(dialog.getByRole('button', { name: '编辑', exact: true })).toHaveCount(0);
  await dialog.getByRole('button', { name: '新增对冲凭证' }).click();
  await dialog.getByLabel('对冲日期').fill('2026-11-02');
  await dialog.getByLabel('更正原因').fill('合成测试：应收服务重复入账');
  await dialog.getByRole('button', { name: '生成对冲草稿' }).click();
  await expect(dialog).toBeHidden();
  await expect(main.getByLabel('会计期间')).toHaveValue('2026-11');
  const contra = main.getByRole('row', { name: /对冲.*2026-10-0001/ });
  await expect(contra).toContainText('草稿');
  await auditAndPost(contra, dialog);
  await expect(contra).toContainText('2026-11-0001');
  await contra.getByRole('button', { name: '查看', exact: true }).click();
  await expect(dialog.getByText(/应收服务重复入账/)).toBeVisible();
  await expect(dialog.getByRole('row', { name: /应收账款.*贷.*321\.44/ })).toBeVisible();
  await expect(dialog.getByRole('row', { name: /主营业务收入.*借.*321\.44/ })).toBeVisible();
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();

  await page.goto('/#company-reports');
  await expect(main.getByText('−¥321.44', { exact: true }).first()).toBeVisible();
  const revenue = main.getByRole('row', { name: /主营业务收入/ });
  await expect(revenue.getByRole('cell').nth(2)).toContainText('¥0.00');
  await revenue.getByRole('button', { name: '查看明细' }).nth(1).click();
  await expect(dialog.getByRole('row', { name: /^2026-10-0001/ }).getByRole('cell').nth(1)).toContainText(/321\.44\s*贷方/);
  await expect(dialog.getByRole('row', { name: /^2026-11-0001/ }).getByRole('cell').nth(1)).toContainText(/321\.44\s*借方/);
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  await main.getByLabel('会计期间').fill('2026-10');
  await expect(main.getByText('¥321.44', { exact: true }).first()).toBeVisible();
  await company.getByRole('link', { name: '申报', exact: true }).click();
  await expect(main.getByRole('button', { name: '下载底稿 JSON' })).toHaveCount(0);
  await expect(main.getByRole('row', { name: /SYNTH-AR-REV-001/ })).toBeVisible();
  await expect(main.getByText(/SYNTH-AR-REV-001.*2026-10-0001.*2026-11-0001.*对冲.*复核/)).toBeVisible();
  await company.getByRole('link', { name: '凭证', exact: true }).click();
  await expect(original).toContainText('2026-10-0001');
  await expect(original).toContainText('已记账');
  await original.getByRole('button', { name: '查看', exact: true }).click();
  await expect(dialog.getByRole('row', { name: /应收账款.*借.*321\.44/ })).toBeVisible();
  await expect(dialog.getByRole('button', { name: '新增对冲凭证' })).toHaveCount(0);
});
