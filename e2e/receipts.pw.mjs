import { expect, test } from '@playwright/test';
import { fileURLToPath } from 'node:url';

const synthetic = '合成票据\n商户：合成食堂\n支付日期：2026-12-01\n实付金额：28.50\n订单号：20261201001';

async function open(page) {
  await page.getByRole('button', { name: '识别票据', exact: true }).click();
  return page.getByRole('dialog');
}

async function paste(dialog, text) {
  await dialog.getByLabel('粘贴或修改文字').fill(text);
  await dialog.getByRole('button', { name: '提取字段' }).click();
}

test('个人票据只能带入草稿，金额可更正，原文变动清除旧预览，重复编号需复核', async ({ page }) => {
  await page.goto('/#overview');
  const requests = [];
  page.on('request', request => { if (request.method() === 'POST') requests.push(request.url()); });
  const dialog = await open(page);
  await paste(dialog, synthetic);
  await expect(dialog.getByLabel('金额（元）')).toHaveValue('28.50');
  await expect(dialog).toContainText('第 4 行');
  await dialog.getByText('票据原文', { exact: true }).click();
  await dialog.getByLabel('粘贴或修改文字').fill(synthetic + '\n实付金额：28.51');
  await expect(dialog.getByText('核对票据')).toHaveCount(0);
  await dialog.getByRole('button', { name: '提取字段' }).click();
  await expect(dialog.getByLabel('金额（元）')).toHaveValue('');
  await expect(dialog).toContainText('多个不同金额');
  await dialog.getByLabel('金额（元）').fill('28.51');
  await dialog.getByLabel('收支方向').selectOption('expense');
  await dialog.getByRole('button', { name: '带入记账草稿' }).click();
  await expect(dialog.getByLabel('金额（元）')).toHaveValue('28.51');
  await expect(dialog.getByLabel('备注')).toHaveValue('票据编号 20261201001');
  await expect(page.getByRole('main')).not.toContainText('合成食堂');
  await dialog.getByRole('button', { name: '保存交易' }).click();
  await expect(dialog).toBeHidden();
  await open(page);
  await paste(dialog, synthetic);
  await dialog.getByLabel('收支方向').selectOption('expense');
  await dialog.getByRole('button', { name: '带入记账草稿' }).click();
  await expect(dialog.getByRole('checkbox', { name: /相同票据编号/ })).toBeVisible();
  await dialog.getByRole('button', { name: '关闭' }).click();
  await expect(page.locator('.receipt-view')).toHaveCount(0);
  expect(requests).toEqual([]);
});

test('公司票据先核对原件，显式填制凭证只预填已确认的编号、日期', async ({ page }) => {
  await page.goto('/#overview');
  const main = page.getByRole('main');
  const dialog = page.getByRole('dialog');
  await page.getByRole('button', { name: '公司账本', exact: true }).click();
  await dialog.getByLabel('公司账本名称').fill('合成公司票据');
  await dialog.getByLabel('建账日期').fill('2026-10-14');
  await dialog.getByRole('button', { name: '创建公司账本' }).click();
  await main.getByRole('region', { name: '月结助手' }).getByRole('button', { name: '确认期初余额' }).click();
  await main.getByRole('button', { name: '确认零期初' }).click();
  await dialog.getByRole('button', { name: '保存零期初' }).click();
  await page.getByRole('navigation', { name: '公司导航' }).getByRole('link', { name: '工作台' }).click();
  await open(page);
  await paste(dialog, '电子发票\n开票日期：2026-10-19\n价税合计：123.45\n发票号码：SYNTH-0001');
  await expect(dialog.getByLabel('凭证类型')).toHaveValue('invoice');
  await dialog.getByLabel('来源编号').fill('SYNTH-0002');
  await dialog.getByRole('button', { name: '带入凭证识别结果' }).click();
  await expect(main).toContainText('SYNTH-0002');
  await main.getByRole('button', { name: '填制凭证' }).click();
  await expect(dialog.getByLabel('凭证日期')).toHaveValue('2026-10-19');
  await expect(dialog.getByLabel(/来源凭证编号/)).toHaveValue('SYNTH-0002');
  await expect(dialog.getByLabel('业务摘要')).toHaveValue('');
});

async function png(page, lines) {
  const data = await page.evaluate(lines => {
    const canvas = document.createElement('canvas');
    canvas.width = 1000;
    canvas.height = 600;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#111';
    ctx.font = '48px "Microsoft Yahei",sans-serif';
    lines.forEach((line, index) => ctx.fillText(line, 50, 90 + 92 * index));
    return canvas.toDataURL().split(',')[1];
  }, lines);
  return { name: 'synthetic.png', mimeType: 'image/png', buffer: Buffer.from(data, 'base64') };
}

test('图片必须主动提交，损坏图片保留手工文字', async ({ page }) => {
  await page.goto('/#overview');
  const dialog = await open(page);
  const requests = [];
  page.on('request', request => { if (request.method() === 'POST') requests.push(request.url()); });
  await dialog.getByLabel('粘贴或修改文字').fill(synthetic);
  await dialog.getByText('从图片识别', { exact: true }).click();
  await dialog.getByLabel('选择图片').setInputFiles({ name: 'broken.png', mimeType: 'image/png', buffer: Buffer.from('broken') });
  await expect(dialog).toContainText('无法打开图片');
  await expect(dialog.getByLabel('粘贴或修改文字')).toHaveValue(synthetic);
  await expect(dialog.getByRole('button', { name: '在本机识别图片' })).toBeDisabled();
  expect(requests).toEqual([]);
});

test('真实本机简中 OCR 读取合成发票，空白图片给出重试提示', async ({ page }) => {
  test.skip(process.env.LEDGER_TEST_RECEIPT_OCR !== '1', '需安装可选 OCR 组件和简体中文字体');
  await page.goto('/#overview');
  const dialog = await open(page);
  await dialog.getByText('从图片识别', { exact: true }).click();
  const uploads = [];
  page.on('request', request => { if (request.method() === 'POST') uploads.push(new URL(request.url()).pathname); });
  const input = dialog.getByLabel('选择图片');
  const button = dialog.getByRole('button', { name: '在本机识别图片' });
  await input.setInputFiles(await png(page, []));
  await expect(button).toBeEnabled();
  expect(uploads).toEqual([]);
  await button.click();
  await expect(dialog).toContainText('未识别到文字', { timeout: 25_000 });
  await input.setInputFiles(await png(page, ['电子发票', '商户：校园书店', '开票日期：2026-12-12', '价税合计：123.45', '发票号码：123456789']));
  await button.click();
  await expect(dialog.getByLabel('金额（元）')).toHaveValue('123.45', { timeout: 25_000 });
  await expect(dialog.getByLabel('日期')).toHaveValue('2026-12-12');
  await expect(dialog.getByLabel('来源编号')).toHaveValue('123456789');
  await expect(dialog.getByLabel('商户')).toHaveValue('校园书店');
  await expect(dialog.locator('img')).toBeVisible();
  expect(uploads).toEqual(['/v1/receipts/ocr', '/v1/receipts/ocr']);
  expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await dialog.getByText('票据原文', { exact: true }).click();
  await input.setInputFiles(await png(page, ['合成新票据']));
  await expect(button).toBeEnabled();
  await dialog.getByRole('button', { name: '提取字段' }).click();
  await expect(dialog.locator('img')).toBeHidden();
  await expect(dialog.getByLabel('金额（元）')).toHaveValue('123.45');
  expect(uploads).toHaveLength(2);
});

test('移动静态包按需加载内置 OCR，图片不经 HTTP，加载失败仍可粘贴', async ({ page, context }) => {
  test.skip(process.env.LEDGER_TEST_MOBILE_RECEIPT !== '1', '先构建包含 OCR 的 mobile/www');
  const forbidden = [];
  const assets = [];
  let fail = false;
  // Serve the actual staged JS locally. Only the native platform flag is simulated.
  await page.addInitScript(() => { globalThis.Capacitor = { getPlatform: () => 'android' }; });
  await context.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.protocol === 'blob:') return route.continue();
    if (request.method() !== 'GET' || url.origin !== 'https://receipt.invalid') {
      forbidden.push(request.url());
      return route.abort();
    }
    const path = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    if (/^receipt-(worker\.js|model\.bin)$/.test(path)) {
      assets.push(path);
      if (fail) return route.abort();
    }
    return route.fulfill({ path: fileURLToPath(new URL('../mobile/www/' + path, import.meta.url)) });
  });
  await page.goto('https://receipt.invalid/#overview');
  const dialog = await open(page);
  await dialog.getByText('从图片识别', { exact: true }).click();
  await expect(dialog).toContainText('使用手机离线识别');
  const file = await png(page, ['电子发票', '商户：校园书店', '开票日期：2026-12-12', '价税合计：123.45', '发票号码：123456789']);
  await dialog.getByLabel('选择图片').setInputFiles(file);
  expect(assets).toEqual([]);
  await dialog.getByRole('button', { name: '在本机识别图片' }).click();
  await expect(dialog.getByLabel('金额（元）')).toHaveValue('123.45', { timeout: 20000 });
  await expect(dialog.getByLabel('日期')).toHaveValue('2026-12-12');
  await expect(dialog.getByLabel('来源编号')).toHaveValue('123456789');
  expect(assets.sort()).toEqual(['receipt-model.bin', 'receipt-worker.js']);
  await dialog.getByRole('button', { name: '关闭' }).click();
  fail = true;
  await open(page);
  await dialog.getByText('从图片识别', { exact: true }).click();
  await dialog.getByLabel('选择图片').setInputFiles(file);
  await dialog.getByRole('button', { name: '在本机识别图片' }).click();
  await expect(dialog).toContainText('本机离线识别失败');
  await paste(dialog, synthetic);
  await expect(dialog.getByLabel('金额（元）')).toHaveValue('28.50');
  expect(forbidden).toEqual([]);
});
