import { expect, test } from '@playwright/test';
import { applyOperations, createWorkspace } from '../src/core.mjs';
import { createBackup } from '../src/local.mjs';

test.use({ timezoneId: 'Asia/Shanghai', viewport: { width: 393, height: 852 } });

const seed = (id, date, merchant, amountMinor, categoryId, kind = 'expense', extra = {}) => ({
  id, type: 'transaction.add', data: { date, merchant, amountMinor, accountId: 'cash', kind,
    ...(categoryId ? { splits: [{ categoryId, amountMinor }] } : {}), ...extra },
});
const demo = [
  seed('prior', '2026-11-02', '校园咖啡', '1800', 'expense-coffee'),
  seed('lunch', '2026-11-03', '食堂', '15200', 'expense-campus-meals'),
  seed('metro', '2026-11-04', '通勤', '2400', 'expense-transit'),
  seed('salary', '2026-12-02', '项目劳务', '320000', 'income-part-time', 'income'),
  seed('book', '2026-12-02', '书店', '9850', 'expense-books'),
  seed('returned', '2026-12-03', '书店退款', '3000', null, 'refund', { linkedTransactionId: 'book' }),
  seed('cafe', '2026-12-03', '校园咖啡', '1600'),
  seed('dinner', '2026-12-04', '晚餐', '6120', 'expense-food'),
  seed('shopping', '2026-12-05', '换季添衣', '21900', 'expense-clothing'),
  seed('one', '2026-12-08', '校内打印', '660'),
];

async function restore(page, operations = demo) {
  await page.clock.setFixedTime(new Date('2026-12-12T10:00:00+08:00'));
  await page.goto('/#settings');
  const snapshot = applyOperations(createWorkspace({ id: 'sample', name: '个人账本 · 合成演示' }), operations);
  await page.getByLabel('从 JSON 备份创建账本副本').setInputFiles({
    name: 'synthetic.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(createBackup({ snapshot }))),
  });
  await page.getByRole('button', { name: '恢复为副本' }).click();
  await expect(page.locator('#notice')).toContainText('已恢复');
  await page.getByRole('link', { name: '总览', exact: true }).click();
  await page.locator('.assistant-entry').click();
  await expect(page.getByRole('heading', { name: '账本助手' })).toBeVisible();
}

const result = page => page.getByRole('region', { name: '查询结果' });
const ask = async (page, value) => {
  await page.getByLabel('向账本提问').fill(value);
  await page.getByRole('button', { name: '查询', exact: true }).click();
};
const noOverflow = async page => expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

test('本地分类问答、追溯、环比、未知筛选与断网重开', async ({ page, context }) => {
  const requests = [];
  page.on('request', request => { if (request.url().includes('/v1/')) requests.push(request.url()); });
  await restore(page);
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await context.setOffline(true);
  await ask(page, '上月餐饮花了多少钱？');
  await expect(result(page)).toContainText('¥170.00');
  await result(page).getByRole('button', { name: /分类分摊明细/ }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: /校园咖啡/ }).click();
  await expect(dialog).toContainText('¥18.00');
  await dialog.getByRole('button', { name: '关闭' }).click();
  await ask(page, '这周购物支出');
  await expect(page.getByRole('alert')).toContainText('没有识别');
  await expect(result(page)).toBeHidden();
  await ask(page, '比上月多花了多少');
  await expect(result(page)).toContainText('多花 ¥177.30');
  await result(page).getByRole('button', { name: /净支出变化/ }).click();
  await expect(dialog).toContainText('本期 ¥371.30 − 上期 ¥194.00 = ¥177.30');
  await dialog.getByRole('button', { name: '关闭' }).click();
  await page.getByRole('button', { name: '大额支出', exact: true }).click();
  await expect(result(page)).toContainText('¥68.50');
  await page.getByRole('button', { name: '退款明细' }).click();
  await result(page).getByRole('button', { name: /退款前支出/ }).click();
  await expect(dialog).toContainText('书店');
  await expect(dialog).not.toContainText('书店退款');
  await expect(dialog).not.toContainText('项目劳务');
  await dialog.getByRole('button', { name: '关闭' }).click();
  await ask(page, '商户书店支出');
  await expect(result(page)).toContainText('¥68.50');
  await ask(page, '商户无匹配支出');
  await expect(result(page)).toBeHidden();
  await expect(page.getByRole('alert')).toContainText('唯一匹配');
  await page.reload();
  await expect(result(page)).toContainText('¥2,828.70');
  await page.getByLabel('查询月份').fill('2026-11');
  await expect(result(page)).toContainText('−¥194.00');
  expect(requests).toEqual([]);
});

test('待整理流水须经预览和确认才调整，保留历史，再次调整不改金额', async ({ page }) => {
  await restore(page);
  const dialog = page.getByRole('dialog');
  await expect(result(page)).toContainText('2 笔可调整');
  await page.getByRole('button', { name: '填入本页建议' }).click();
  await expect(page.getByLabel('校园咖啡 的新分类')).toHaveValue('expense-coffee');
  await page.getByLabel('校内打印 的新分类').selectOption('expense-books');
  const preview = page.getByRole('button', { name: '预览 2 笔调整' });
  await preview.click();
  await expect(dialog).toContainText('未分类支出 → 生活消费 / 餐饮 / 咖啡饮品');
  await dialog.getByRole('button', { name: '关闭' }).click();
  await expect(result(page)).toContainText('2 笔可调整');
  await preview.click();
  await dialog.getByRole('button', { name: '确认调整分类' }).click();
  await expect(result(page)).toContainText('没有待分类流水');
  await page.reload();
  await ask(page, '餐饮花了多少');
  await expect(result(page)).toContainText('¥77.20');
  await result(page).getByRole('button', { name: /分类分摊/ }).click();
  await dialog.getByRole('button', { name: /校园咖啡/ }).click();
  await expect(dialog).toContainText('分类调整记录 · 1');
  await dialog.getByText('调整分类', { exact: true }).click();
  await dialog.getByLabel('新分类').selectOption('expense-food');
  await dialog.getByRole('button', { name: '预览分类调整' }).click();
  await dialog.getByRole('button', { name: '确认调整分类' }).click();
  await expect(dialog).toBeHidden();
  await page.getByRole('button', { name: '收支概览' }).click();
  await expect(result(page)).toContainText('¥2,828.70');
});

test.describe('模拟意图识别', () => {
  test.use({ serviceWorkers: 'block' });
  test('云端逐次预览，只发送问题，合成意图返回后在本机计算，跨账本清空', async ({ page }) => {
    const calls = [];
    await page.route('**/v1/assistant/providers', route => route.fulfill({ json: { providers: ['openai'] } }));
    await page.route('**/v1/assistant/route', async route => {
      calls.push(route.request().postDataJSON());
      await route.fulfill({ json: { intent: 'refunds', period: 'current' } });
    });
    await restore(page);
    await page.getByLabel('向账本提问').fill('上月餐饮花了多少');
    await page.getByRole('button', { name: '用 AI 理解问题' }).click();
    await expect(result(page)).toContainText('¥170.00');
    expect(calls).toHaveLength(0);
    const question = '卖家退回了多少款？';
    await page.getByLabel('向账本提问').fill(question);
    const cloud = page.getByRole('button', { name: '用 AI 理解问题' });
    await cloud.click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText(question);
    await dialog.getByRole('button', { name: '关闭' }).click();
    expect(calls).toHaveLength(0);
    await cloud.click();
    await dialog.getByRole('button', { name: '同意并发送一次' }).click();
    await expect(result(page)).toContainText('¥30.00');
    expect(calls).toEqual([{ consent: true, question, provider: 'openai' }]);
    await page.getByLabel('切换账本').selectOption({ label: '个人账本' });
    await expect(page.getByLabel('向账本提问')).toHaveValue('');
    await expect(result(page)).toContainText('¥0.00');
    await expect(result(page)).not.toContainText('¥30.00');
  });
});

test('跨页分类不丢选择，金额超出安全整数和长文本不会撑破手机布局', async ({ page }) => {
  const many = Array.from({ length: 46 }, (_, i) => seed('extra' + i, '2026-12-05', '<合成记录>' + i, '99999999999999999999999999999999999999'));
  await restore(page, many);
  await page.setViewportSize({ width: 320, height: 650 });
  await noOverflow(page);
  await page.locator('[data-classify]').first().selectOption('expense-food');
  await page.getByRole('button', { name: '下一页' }).click();
  await page.locator('[data-classify]').first().selectOption('expense-food');
  await page.getByRole('button', { name: '预览 2 笔调整' }).click();
  await page.getByRole('button', { name: '确认调整分类' }).click();
  await expect(result(page)).toContainText('44 笔可调整');
  await page.getByRole('button', { name: '收支概览' }).click();
  await noOverflow(page);
  await result(page).getByRole('button', { name: /^净支出/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: '下一页' }).click();
  await expect(page.getByRole('dialog')).toContainText('2 / 2');
});
test('整理过程中登记退款，清除已锁定流水的草稿，其他选择仍可确认', async ({ page }) => {
  await restore(page);
  await page.getByRole('button', { name: '填入本页建议' }).click();
  await page.getByLabel('校内打印 的新分类').selectOption('expense-books');
  await result(page).getByRole('button', { name: /校园咖啡/ }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '登记退款' }).click();
  await dialog.getByLabel('退款金额').fill('1.00');
  await dialog.getByRole('button', { name: '确认退款' }).click();
  await expect(result(page)).toContainText('1 笔可调整');
  await page.getByRole('button', { name: '预览 1 笔调整' }).click();
  await expect(dialog).not.toContainText('校园咖啡');
  await dialog.getByRole('button', { name: '确认调整分类' }).click();
  await expect(result(page)).toContainText('0 笔可调整');
});
test('空账本可试用独立合成案例，离线可用，月底切换仍保留个人账本', async ({ page, context }) => {
  await page.clock.setFixedTime(new Date('2026-01-01T10:00:00+08:00'));
  await page.goto('/#assistant');
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await context.setOffline(true);
  await page.getByRole('button', { name: '试用个人合成账本' }).click();
  await expect(result(page)).toContainText('¥2,828.70');
  await page.getByRole('button', { name: '月度对比' }).click();
  await expect(result(page)).toContainText('2025-12-01');
  await expect(result(page)).toContainText('多花 ¥177.30');
  await page.reload();
  await page.getByRole('link', { name: '设置', exact: true }).click();
  await expect(page.getByLabel('同步令牌')).toHaveCount(0);
  await page.getByLabel('切换账本').selectOption({ label: '个人账本' });
  await page.getByRole('link', { name: '总览', exact: true }).click();
  await expect(page.getByText('暂无交易。', { exact: false })).toBeVisible();
});
test('默认服务只检查配置，不把未识别的问题发给外部模型', async ({ page }) => {
  const api = [];
  page.on('request', req => {
    if (req.url().includes('/v1/assistant/')) api.push([new URL(req.url()).pathname, req.postData()]);
  });
  await page.goto('/#assistant');
  await page.getByLabel('向账本提问').fill('随便看看');
  await page.getByRole('button', { name: '用 AI 理解问题' }).click();
  await expect(page.getByRole('dialog')).toContainText('本机服务尚未配置 AI');
  expect(api.map(([name]) => name)).toEqual(['/v1/assistant/providers']);
  expect(api[0][1] || '').toBe('');
});
