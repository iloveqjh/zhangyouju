import { expect, test } from '@playwright/test';
import { applyOperations, createWorkspace } from '../src/core.mjs';
import { createBackup } from '../src/local.mjs';

test.use({ timezoneId: 'Asia/Shanghai', viewport: { width: 375, height: 812 } });

const tx = (id, date, merchant, amountMinor, categoryId) => ({
  id, type: 'transaction.add', data: {
    accountId: 'cash', kind: 'expense', date, merchant, amountMinor, splits: [{ categoryId, amountMinor }],
  },
});
const synthetic = applyOperations(createWorkspace({ id: 'synthetic-agent', name: '合成助手回归' }), [
  tx('coffee-prev', '2026-11-01', 'Coffee', '1100', 'expense-coffee'),
  tx('coffee', '2026-12-01', 'Coffee', '1200', 'expense-coffee'),
  tx('books-prev', '2026-11-04', '合成书店', '4000', 'expense-books'),
  tx('books', '2026-12-04', '合成书店', '10000', 'expense-books'),
]);

const click = (scope, name) => scope.getByRole('button', { name, exact: true }).click();
const link = (scope, name) => scope.getByRole('link', { name, exact: true }).click();
const ask = async (page, prompt) => {
  await page.getByLabel('向账本提问').fill(prompt);
  await click(page, '查询');
};

async function openAssistant(page) {
  await page.clock.setFixedTime(new Date('2026-12-12T10:00:00+08:00'));
  await page.goto('/#settings');
  await page.getByLabel('从 JSON 备份创建账本副本').setInputFiles({
    name: 'synthetic.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(createBackup({ snapshot: synthetic, demo: true }))),
  });
  await click(page, '恢复为副本');
  await expect(page.locator('#notice')).toContainText('已恢复');
  await link(page, '总览');
  await page.locator('.assistant-entry').click();
  await expect(page.getByRole('heading', { name: '账本助手' })).toBeVisible();
}

test('商户未匹配后再追问明细，不展示前一商户的流水', async ({ page }) => {
  await openAssistant(page);
  await ask(page, '商户Coffee支出');
  await expect(page.locator('.assistant-highlight')).toContainText('¥12.00');
  await ask(page, '商户不存在支出');
  await expect(page.getByRole('alert')).toContainText('唯一匹配');
  await ask(page, '明细');
  await expect(page.getByRole('alert')).toContainText('请先查询');
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(page.locator('.assistant-result')).toBeHidden();
  await ask(page, '商户合成书店支出');
  await ask(page, '明细');
  await expect(page.getByRole('dialog')).toContainText('合成书店');
  await expect(page.getByRole('dialog')).not.toContainText('Coffee');
});

test('新增交易使原商户名无法唯一匹配，保存成功、清空无效筛选并显示新总额', async ({ page }) => {
  await openAssistant(page);
  await ask(page, '商户Coffee支出');
  await expect(page.locator('.assistant-highlight')).toContainText('¥12.00');
  await ask(page, '记一笔COFFEE 55');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('商户')).toHaveValue('COFFEE');
  await click(dialog, '保存交易');
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('alert')).toContainText('已返回收支概览');
  await expect(page.locator('.assistant-highlight')).toContainText('净收支');
  await expect(page.locator('.assistant-highlight')).toContainText('¥167.00');
  await expect(page.locator('#notice')).not.toContainText('没有找到唯一匹配');
  await page.reload();
  await expect(page.locator('.assistant-highlight')).toContainText('¥167.00');
});

test('手动记住商户优先于历史分类，停用历史后只保留本账本明确偏好，导入预览无外发', async ({ page }) => {
  const sent = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/v1/') || !['127.0.0.1', 'localhost'].includes(url.hostname)) sent.push(url.origin + url.pathname);
  });
  await openAssistant(page);
  await click(page, '商户偏好');
  const coffee = page.locator('.agent-pin').filter({ hasText: 'Coffee' });
  await click(coffee, '记住');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('偏好分类')).toHaveValue('expense-coffee');
  await dialog.getByLabel('偏好分类').selectOption('expense-delivery');
  await click(dialog, '确认记住分类');
  await expect(coffee).toContainText('外卖');
  await expect(page.locator('.agent-pin').filter({ hasText: '合成书店' })).toBeVisible();
  await click(page, '停用历史建议');
  await click(dialog, '确认停用历史建议');
  await expect(page.locator('.assistant-result')).toContainText('已停用历史建议');
  await page.reload();
  await click(page, '商户偏好');
  await expect(coffee).toContainText('外卖');
  await expect(page.locator('.assistant-result')).not.toContainText('合成书店');
  await link(page, '流水');
  await link(page, '导入账单');
  const file = [
    '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注',
    '2026-12-09 08:10:00,商户消费,Coffee,咖啡,支出,15.01,零钱,支付成功,SYNTH-WATCH-A,,',
    '2026-12-10 10:10:00,商户消费,合成书店,书本,支出,35.02,零钱,支付成功,SYNTH-WATCH-B,,',
  ].join('\n');
  await page.getByLabel('单一支付方式的入账账户').selectOption('cash');
  await page.getByLabel('个人账单文件').setInputFiles({
    name: 'synthetic-wechat.csv', mimeType: 'text/csv', buffer: Buffer.from(file),
  });
  await click(page, '预览账单');
  const pinned = page.locator('.import-row').filter({ hasText: 'Coffee' });
  const disabled = page.locator('.import-row').filter({ hasText: '合成书店' });
  await expect(pinned).toContainText('已记住的商户偏好');
  await expect(pinned.locator('[data-import="category"]')).toHaveValue('expense-delivery');
  await expect(disabled.locator('[data-import="category"]')).toHaveValue('expense-uncategorized');
  await expect(disabled).not.toContainText('历史分类');
  expect(sent).toEqual([]);
});
