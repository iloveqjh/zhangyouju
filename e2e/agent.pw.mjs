import { expect, test } from '@playwright/test';

test.use({ timezoneId: 'Asia/Shanghai', viewport: { width: 375, height: 812 } });
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-12T10:00:00+08:00'));
  await page.goto('/#assistant');
  await page.getByText('试用个人合成账本').click();
  await expect(page.locator('.assistant-result')).toContainText('¥2,828.70');
});
const ask = async (page, input) => {
  await page.getByLabel('向账本提问').fill(input);
  await page.getByRole('button', { name: '查询', exact: true }).click();
};

test('同一账本复盘、按分类跨月追问、明细核对及切账清理', async ({ page }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const result = page.locator('.assistant-result');
  await ask(page, '帮我复盘这个月');
  await expect(result).toContainText('¥177.30');
  await result.getByText('整理 2 笔未分类').click();
  await expect(result).toContainText('2 笔可调整');
  await ask(page, '最近三个月餐饮花了多少');
  await expect(result).toContainText('¥231.20');
  await ask(page, '和上月比呢？');
  await expect(result).toContainText('−¥108.80');
  await ask(page, '明细呢');
  const modal = page.getByRole('dialog');
  await expect(modal).toContainText('本期 ¥61.20 − 上期 ¥170.00');
  await expect(modal).toContainText('食堂');
  await modal.getByLabel('关闭').click();
  await ask(page, '那上个月呢？');
  await expect(result).toContainText('¥170.00');
  await expect(result).toContainText('2026-11-01');
  await page.locator('.agent-thread summary').click();
  await page.locator('[data-turn="2"]').click();
  await expect(result).toContainText('¥231.20');
  await page.getByText('新对话').click();
  await expect(page.locator('.agent-thread')).toHaveCount(0);
  await ask(page, '整理商户校园咖啡的未分类流水');
  await expect(result).toContainText('1 笔可调整');
  await expect(result).not.toContainText('校内打印');
  await page.getByLabel('切换账本').selectOption({ label: '个人账本' });
  await expect(page.locator('.agent-thread')).toHaveCount(0);
  await expect(result).not.toContainText('校园咖啡');
  expect(errors).toEqual([]);
});

test('合成自然语言记账需确认，历史建议可溯源、记住、修改、忘记', async ({ page }) => {
  const dialog = page.getByRole('dialog');
  const result = page.locator('.assistant-result');
  await ask(page, '记一笔 校园咖啡 13.99');
  await expect(dialog.getByLabel('金额（元）')).toHaveValue('13.99');
  await dialog.getByLabel('关闭').click();
  await expect(result).toContainText('¥2,828.70');
  await ask(page, '记一笔 校园咖啡 13.99');
  await dialog.getByRole('button', { name: /改用.*咖啡饮品/ }).click();
  await dialog.getByText('保存交易').click();
  await expect(result).toContainText('¥2,814.71');
  await page.getByRole('button', { name: '商户偏好', exact: true }).click();
  await result.getByRole('button', { name: /校园咖啡/ }).click();
  await expect(dialog).toContainText('¥13.99');
  await dialog.getByLabel('关闭').click();
  await result.getByText('记住', { exact: true }).click();
  await dialog.getByText('确认记住分类').click();
  await expect(result).toContainText('已记住 1 条');
  await page.reload();
  await page.getByRole('button', { name: '商户偏好', exact: true }).click();
  await result.getByText('修改', { exact: true }).click();
  await dialog.getByLabel('偏好分类').selectOption('expense-books');
  await dialog.getByText('确认修改偏好').click();
  await expect(result).toContainText('教材资料');
  await result.getByText('忘记', { exact: true }).click();
  await dialog.getByText('确认忘记偏好').click();
  await expect(result).toContainText('已记住 0 条');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
