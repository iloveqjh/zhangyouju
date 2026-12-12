import { expect, test } from '@playwright/test';
import { applyOperations, createWorkspace } from '../src/core.mjs';
import { createBackup } from '../src/local.mjs';

test.use({ timezoneId: 'Asia/Shanghai', viewport: { width: 375, height: 812 } });

const item = (id, date, amountMinor, merchant, categoryId = 'expense-coffee') => ({
  id, type: 'transaction.add', data: { kind: 'expense', accountId: 'cash', merchant, amountMinor, date,
    splits: [{ categoryId, amountMinor }] },
});
const demo = [
  item('first', '2026-10-01', '1200', '合成月卡'),
  item('second', '2026-11-02', '1200', '合成月卡'),
  item('third', '2026-12-01', '1200', '合成月卡'),
  item('a', '2026-12-03', '5000', '合成书店', 'expense-books'),
  item('b', '2026-12-03', '5000', '合成书店', 'expense-books'),
];
const open = async (page, operations = demo) => {
  await page.clock.setFixedTime(new Date('2026-12-12T10:00:00+08:00'));
  await page.goto('/#settings');
  const snapshot = applyOperations(createWorkspace({ id: 'watch-demo', name: '预算测试 · 合成账本' }), operations);
  await page.getByLabel('从 JSON 备份创建账本副本').setInputFiles({
    name: 'synthetic-watch.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(createBackup({ snapshot }))),
  });
  await page.getByRole('button', { name: '恢复为副本' }).click();
  await expect(page.locator('#notice')).toContainText('已恢复');
  await page.getByRole('link', { name: '总览', exact: true }).click();
  await page.getByRole('link', { name: /预算与提醒/ }).click();
  await expect(page.getByRole('heading', { name: '预算与提醒' })).toBeVisible();
};
const click = (scope, name) => scope.getByRole('button', { name, exact: true }).click();
const close = dialog => click(dialog, '关闭');

test('预算建议、证据、分类预算管理、跨月浏览、清理设置和交易保留', async ({ page }) => {
  await open(page);
  const dialog = page.getByRole('dialog');
  await click(page, '设置总预算');
  await dialog.getByText('查看计算依据').click();
  await dialog.getByText('2026-10 · ¥12.00').click();
  await expect(dialog.getByRole('button', { name: /合成月卡/ })).toContainText('¥12.00');
  await click(dialog, '采用历史月均 ¥12.00');
  await expect(dialog.getByLabel('预算金额（元）')).toHaveValue('12.00');
  await click(dialog, '保存预算');
  await expect(page.locator('.watch-summary')).toContainText('超出 ¥100.00');
  await click(page, '添加分类预算');
  await dialog.getByLabel('支出分类').selectOption('expense-food');
  await dialog.getByLabel('预算金额（元）').fill('0');
  await click(dialog, '保存预算');
  await expect(dialog.getByRole('alert')).toContainText('须大于 0');
  await dialog.getByLabel('预算金额（元）').fill('15');
  await click(dialog, '保存预算');
  await expect(page.locator('.watch-budget')).toContainText('剩余 ¥3.00');
  await click(page, '分摊明细 · 1 笔');
  await dialog.getByRole('button', { name: /合成月卡/ }).click();
  await expect(dialog).toContainText('¥12.00');
  await close(dialog);
  await click(page, '管理');
  await dialog.getByLabel('预算金额（元）').fill('11.99');
  await click(dialog, '更新预算');
  await expect(page.locator('.watch-budget')).toContainText('超出 ¥0.01');
  await page.reload();
  await expect(page.locator('.watch-budget')).toContainText('超出 ¥0.01');
  await page.getByLabel('预算月份').fill('2026-11');
  await expect(page.locator('.watch-summary')).toContainText('本月未设上限');
  await page.locator('.watch-trend').filter({ hasText: '2026-10' }).click();
  await expect(dialog).toContainText('合成月卡');
  await close(dialog);
  await click(page, '回到本月');
  await click(page, '管理');
  await click(dialog, '移除这项预算');
  await click(dialog, '确认移除');
  await expect(page.locator('.watch-budget')).toHaveCount(0);
  await page.getByText('提醒规则与本机设置').click();
  await click(page, '清除所有月份的预算');
  await click(dialog, '确认清除');
  await expect(page.locator('.watch-summary')).toContainText('本月未设上限');
  await expect(page.locator('.watch-summary')).toContainText('¥112.00');
});

test('重复、周期线索逐笔核对，忽略、刷新恢复，本机无模型请求', async ({ page }) => {
  const sent = [];
  page.on('request', request => { if (request.url().includes('/v1/')) sent.push(request.url()); });
  await open(page);
  const reminder = page.getByRole('region', { name: '核对提醒' });
  await expect(reminder).toContainText('待核对 · 2');
  await click(page, '核对 2 项 ↓');
  await expect(reminder).toBeFocused();
  const row = reminder.locator('.watch-alert').filter({ hasText: '疑似重复扣款' });
  await click(row, '查看依据');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('button', { name: /合成书店/ })).toHaveCount(2);
  await close(dialog);
  await click(row, '忽略这条');
  await expect(reminder).toContainText('已忽略 · 1');
  await page.reload();
  await expect(reminder).toContainText('待核对 · 1');
  await reminder.getByText('已忽略 · 1').click();
  await click(row, '恢复提醒');
  await expect(reminder).toContainText('待核对 · 2');
  await click(reminder.locator('.watch-alert').filter({ hasText: '可能有按月订阅' }), '查看依据');
  await expect(dialog.getByRole('button', { name: /合成月卡/ })).toHaveCount(3);
  await close(dialog);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(sent).toEqual([]);
});

test('大额提醒支持核对全部 41 笔样本，商户按文字显示', async ({ page }) => {
  const history = Array.from({ length: 41 }, (_, index) =>
    item('h' + index, index < 20 ? '2026-10-01' : '2026-11-01', '1000', '样本' + index));
  await open(page, [...history, item('large', '2026-12-10', '55000', '<b>合成商户</b>')]);
  const alert = page.locator('.watch-alert');
  await expect(alert).toContainText('<b>合成商户</b>');
  await expect(alert.locator('b')).toHaveCount(0);
  await click(alert, '查看依据');
  const dialog = page.getByRole('dialog');
  await dialog.getByText('历史样本 · 41 笔').click();
  await click(dialog, '继续查看 · 剩余 1 笔');
  await expect(dialog.getByRole('button', { name: /样本/ })).toHaveCount(41);
});

test('从助手跳转指定月份，备份副本保留预算，修改副本与原本互不影响', async ({ page }) => {
  await open(page);
  const selector = page.getByLabel('切换账本');
  const original = await selector.inputValue();
  await page.getByRole('link', { name: '账本助手' }).click();
  await page.getByLabel('向账本提问').fill('2026年10月预算');
  await click(page, '查询');
  await page.getByRole('button', { name: /查看预算与全部提醒/ }).click();
  await expect(page.getByLabel('预算月份')).toHaveValue('2026-10');
  await click(page, '设置总预算');
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('预算金额（元）').fill('10');
  await click(dialog, '保存预算');
  await expect(page.locator('.watch-summary')).toContainText('超出 ¥2.00');
  await page.getByRole('link', { name: '设置', exact: true }).click();
  const pending = page.waitForEvent('download');
  await click(page, '下载 JSON 备份');
  await page.getByLabel('从 JSON 备份创建账本副本').setInputFiles(await (await pending).path());
  await click(page, '恢复为副本');
  await expect(selector).not.toHaveValue(original);
  await page.getByRole('link', { name: '总览', exact: true }).click();
  await page.getByRole('link', { name: /预算与提醒/ }).click();
  await page.getByLabel('预算月份').fill('2026-10');
  await expect(page.locator('.watch-summary')).toContainText('超出 ¥2.00');
  await click(page, '调整总预算');
  await dialog.getByLabel('预算金额（元）').fill('20');
  await click(dialog, '更新预算');
  await expect(page.locator('.watch-summary')).toContainText('剩余 ¥8.00');
  await selector.selectOption(original);
  await expect(page.getByLabel('预算月份')).toHaveValue('2026-12');
  await page.getByLabel('预算月份').fill('2026-10');
  await expect(page.locator('.watch-summary')).toContainText('超出 ¥2.00');
});
