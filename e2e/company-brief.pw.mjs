import { expect, test } from '@playwright/test';

test.use({ timezoneId: 'Asia/Shanghai', viewport: { width: 320, height: 640 } });

test('公司月结助手可离线追查未匹配分录，跨月提示跳转到最先待结月份', async ({ page, context }) => {
  await page.goto('/#overview');
  const main = page.getByRole('main');
  const dialog = page.getByRole('dialog');
  const workbench = page.getByRole('navigation', { name: '公司导航' }).getByRole('link', { name: '工作台' });
  await page.getByRole('button', { name: '公司账本', exact: true }).click();
  await dialog.getByRole('button', { name: '打开对账合成演示' }).click();
  await expect(page).toHaveURL(/#company-bank$/);
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await context.setOffline(true);
  await workbench.click();
  const brief = main.getByRole('region', { name: '月结助手' });
  await expect(brief).toContainText('本地检查 · 未月结');
  await expect(main.getByRole('region', { name: '本期概览' })).toContainText('¥6,500.00');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await brief.getByRole('button', { name: '3 笔流水、4 条分录待匹配' }).click();
  await expect(page).toHaveURL(/#company-bank$/);
  await expect(main.getByRole('button', { name: '显示全部流水' })).toBeVisible();
  await main.getByRole('button', { name: '查看待匹配分录' }).click();
  const row = dialog.getByRole('row', { name: /供应商甲货款/ });
  await expect(row).toContainText('−¥300.00');
  await row.getByRole('button', { name: '查看凭证' }).click();
  await expect(dialog).toContainText('DEMO-MERGED-001');
  await dialog.getByRole('button', { name: '关闭' }).click();
  await workbench.click();
  await main.getByLabel('会计期间').fill('2026-11');
  await brief.getByRole('button', { name: '先核对 2026-10 的月结' }).click();
  await expect(page).toHaveURL(/#company-close$/);
  await expect(main.getByLabel('会计期间')).toHaveValue('2026-10');
  await expect(main).toContainText('本期还有未匹配的银行流水或凭证分录');
});

test('月中建账使用有效起始日，凭证识别仅显式带入，月结待办跟随凭证状态', async ({ page }) => {
  await page.goto('/#overview');
  const main = page.getByRole('main');
  const dialog = page.getByRole('dialog');
  const nav = page.getByRole('navigation', { name: '公司导航' });
  const workbench = nav.getByRole('link', { name: '工作台' });
  const brief = main.getByRole('region', { name: '月结助手' });
  await page.getByRole('button', { name: '公司账本', exact: true }).click();
  await dialog.getByLabel('公司账本名称').fill('合成检查');
  await dialog.getByLabel('建账日期').fill('2026-10-14');
  await dialog.getByRole('button', { name: '创建公司账本' }).click();
  await brief.getByRole('button', { name: '确认期初余额' }).click();
  await main.getByRole('button', { name: '确认零期初' }).click();
  await dialog.getByRole('button', { name: '保存零期初' }).click();
  await workbench.click();
  await main.getByRole('button', { name: '粘贴凭证文本' }).click();
  await dialog.getByLabel('发票或银行回单文本').fill('增值税普通发票\n开票日期 2026-10-19\n价税合计 12.00\n发票号码 SYNTH-0001');
  await dialog.getByRole('button', { name: '本地识别' }).click();
  await nav.getByRole('button', { name: '录凭证' }).click();
  await expect(dialog.getByLabel('凭证日期')).toHaveValue('2026-10-14');
  await expect(dialog.getByLabel(/来源凭证编号/)).toHaveValue('');
  await dialog.getByRole('button', { name: '关闭' }).click();
  await main.getByRole('button', { name: '填制凭证' }).click();
  await expect(dialog.getByLabel('凭证日期')).toHaveValue('2026-10-19');
  await expect(dialog.getByLabel(/来源凭证编号/)).toHaveValue('SYNTH-0001');
  await dialog.getByLabel('业务摘要').fill('合成收款');
  await dialog.getByLabel('科目 1').selectOption('1001');
  await dialog.getByLabel('科目 2').selectOption('5001');
  await dialog.getByLabel('金额 1').fill('12');
  await dialog.getByLabel('金额 2').fill('12');
  await dialog.getByRole('button', { name: '保存凭证草稿' }).click();
  await expect(page).toHaveURL(/#company-vouchers$/);
  await workbench.click();
  await expect(main.getByRole('heading', { name: '本地识别结果' })).toHaveCount(0);
  await brief.getByRole('button', { name: '1 张待审核' }).click();
  await expect(main.getByRole('button', { name: '显示全部凭证' })).toBeVisible();
  await main.getByRole('row', { name: /合成收款/ }).getByRole('button', { name: '查看' }).click();
  await dialog.getByRole('button', { name: '审核', exact: true }).click();
  await dialog.getByRole('button', { name: '确认审核' }).click();
  await expect(dialog).toBeHidden();
  await workbench.click();
  await expect(brief).toContainText('1 张待记账');
  await expect(main.getByRole('region', { name: '本期概览' })).not.toContainText('¥12.00');
});

test.describe('可选模型请求', () => {
  test.use({ serviceWorkers: 'block' });

  test('公司识别仅按次发送匿名信号，服务不可用时清除授权并保留本地结果', async ({ page }) => {
    const requests = [];
    await page.route('**/v1/company-assist', async route => {
      requests.push(route.request().postDataJSON());
      await route.fulfill({ status: 404, json: { error: { code: 'not_found' } } });
    });
    await page.goto('/#overview');
    const main = page.getByRole('main');
    const dialog = page.getByRole('dialog');
    await page.getByRole('button', { name: '公司账本', exact: true }).click();
    await dialog.getByRole('button', { name: '打开合成演示', exact: true }).click();
    await main.getByRole('button', { name: '粘贴凭证文本' }).click();
    await dialog.getByLabel('发票或银行回单文本').fill('增值税普通发票\n开票日期 2026-10-19\n价税合计 12.00\n发票号码 SYNTH-0001');
    await dialog.getByRole('button', { name: '本地识别' }).click();
    await main.getByText('可选 AI 建议', { exact: true }).click();
    const consent = main.getByRole('checkbox', { name: /同意将上面的标记/ });
    await expect(consent).not.toBeChecked();
    expect(requests).toEqual([]);
    await consent.check();
    await main.getByRole('button', { name: '请求 AI 建议' }).click();
    await expect(page.locator('#notice')).toContainText('本机 AI 尚未启用');
    await expect(consent).not.toBeChecked();
    await expect(main.getByText('编号 SYNTH-0001')).toBeVisible();
    expect(requests).toEqual([{ consent: true, dto: {
      task: 'recognition', flags: ['invoice-marker', 'date-found', 'amount-found', 'reference-found'],
    } }]);
  });
});
