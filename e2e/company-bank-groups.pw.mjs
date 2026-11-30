import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';

test.use({ timezoneId: 'Asia/Shanghai' });

const demo = '打开对账合成演示';
const settlement = {
  merged: 'DEMO-MERGED-001', splitFirst: 'DEMO-SPLIT-001',
  splitSecond: 'DEMO-SPLIT-002', carry: 'DEMO-CARRY-001',
};

async function openCompanyDemo(page, label = demo) {
  await page.clock.setFixedTime(new Date('2026-11-16T10:00:00+08:00'));
  await page.goto('/#overview');
  await page.getByRole('combobox', { name: '切换账本' }).selectOption('@new-company');
  await page.getByRole('dialog').getByRole('button', { name: label, exact: true }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
  await page.getByRole('navigation', { name: '公司导航' }).getByRole('link', { name: '对账', exact: true }).click();
  await expect(page.getByRole('heading', { name: '银行对账' })).toBeVisible();
}

function bankRow(page, externalId) {
  return page.getByRole('main').getByRole('row', { name: new RegExp(externalId) });
}

async function selectPeriod(page, period) {
  const input = page.getByLabel('会计期间');
  await input.fill(period);
  await expect(input).toHaveValue(period);
}

async function pickCombination(page, externalId) {
  const dialog = page.getByRole('dialog');
  await bankRow(page, externalId).getByRole('button', { name: '组合匹配', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: '组合匹配', exact: true })).toBeVisible();
  const candidate = dialog.getByRole('button', { name: '选择此组合', exact: true });
  await expect(candidate).toHaveCount(1);
  await candidate.click();
  await expect(dialog.getByRole('heading', { name: '核对组合', exact: true })).toBeVisible();
  return dialog;
}

async function confirmCombination(dialog, evidence) {
  await dialog.getByLabel('核对依据').fill(evidence);
  await dialog.getByRole('button', { name: '确认组合匹配', exact: true }).click();
  await expect(dialog).toBeHidden();
}

async function openCombinationDetails(page, externalId) {
  const dialog = page.getByRole('dialog');
  await bankRow(page, externalId).getByRole('button', { name: '查看组合', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: '组合匹配明细', exact: true })).toBeVisible();
  return dialog;
}

async function confirmClose(page, period, expectedError) {
  await page.goto('/#company-close');
  await selectPeriod(page, period);
  await page.getByRole('main').getByRole('button', { name: '确认月结', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '锁定并月结', exact: true }).click();
  if (expectedError) {
    await expect(dialog.getByRole('alert')).toHaveText(expectedError);
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    return;
  }
  await expect(page.getByRole('main').getByText('本期已月结', { exact: true })).toBeVisible();
}

async function readCompanyBackup(page) {
  await page.getByRole('link', { name: '设置', exact: true }).click();
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出公司备份', exact: true }).click();
  return readFile(await (await downloadPromise).path());
}

async function restoreCompanyBackup(page, buffer) {
  const switcher = page.getByRole('combobox', { name: '切换账本' });
  const previousId = await switcher.inputValue();
  await page.getByLabel('备份文件').setInputFiles({ name: 'synthetic-company.json', mimeType: 'application/json', buffer });
  await page.getByRole('button', { name: '恢复为新账本', exact: true }).click();
  await expect(page).toHaveURL(/#company-overview$/);
  await expect(switcher).not.toHaveValue(previousId);
  await page.getByRole('navigation', { name: '公司导航' }).getByRole('link', { name: '对账', exact: true }).click();
}

test('多笔凭证合并付款与一笔凭证拆分流水，逐组确认并能整组撤销', async ({ page }) => {
  await openCompanyDemo(page);
  const merged = await pickCombination(page, settlement.merged);
  await expect(merged).toContainText('¥300.00');
  await expect(merged).toContainText('¥200.00');
  await expect(merged).toContainText('¥500.00');
  await expect(merged.getByLabel('核对依据')).toHaveValue('');
  await merged.getByLabel('核对依据').fill('   ');
  await merged.getByRole('button', { name: '确认组合匹配', exact: true }).click();
  await expect(merged.getByRole('alert')).toContainText('依据');
  await confirmCombination(merged, 'SYNTH-PAYMENT-BATCH-500');

  const split = await pickCombination(page, settlement.splitFirst);
  await expect(split).toContainText(settlement.splitFirst);
  await expect(split).toContainText(settlement.splitSecond);
  await expect(split).toContainText('¥800.00');
  await confirmCombination(split, 'SYNTH-SPLIT-RECEIPT-800');

  const secondLeg = bankRow(page, settlement.splitSecond);
  await expect(secondLeg.getByRole('button', { name: '组合匹配', exact: true })).toHaveCount(0);
  await expect(secondLeg.getByRole('button', { name: '查看组合', exact: true })).toBeVisible();
  const details = await openCombinationDetails(page, settlement.splitSecond);
  await expect(details).toContainText('SYNTH-SPLIT-RECEIPT-800');
  await details.getByRole('button', { name: '撤销整组匹配', exact: true }).click();
  await details.getByRole('button', { name: '确认撤销整组', exact: true }).click();
  await expect(details).toBeHidden();
  for (const externalId of [settlement.splitFirst, settlement.splitSecond]) {
    await expect(bankRow(page, externalId).getByRole('button', { name: '组合匹配', exact: true })).toBeVisible();
  }
  await expect(bankRow(page, settlement.merged).getByRole('button', { name: '查看组合', exact: true })).toBeVisible();
  await secondLeg.getByRole('button', { name: '组合匹配', exact: true }).click();
  await details.getByText('手动选择组合', { exact: true }).click();
  await details.getByRole('checkbox', { name: /客户分批回款/ }).check();
  await details.getByRole('button', { name: '预览手动组合', exact: true }).click();
  await expect(details.getByRole('alert')).toContainText(/合计必须相等/);
  await details.getByRole('checkbox', { name: /DEMO-SPLIT-001/ }).check();
  await details.getByRole('button', { name: '预览手动组合', exact: true }).click();
  await expect(details.getByRole('heading', { name: '核对组合', exact: true })).toBeVisible();
  await confirmCombination(details, 'SYNTH-SPLIT-RECHECK-800');
  await expect(bankRow(page, settlement.splitFirst).getByRole('button', { name: '查看组合', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth)).toBe(true);

  const { snapshot } = JSON.parse((await readCompanyBackup(page)).toString('utf8'));
  const revoked = snapshot.operations.find(operation => operation.type === 'bank.unmatch-group');
  const original = snapshot.operations.find(operation => operation.id === revoked?.data.groupId);
  expect(original?.data.evidenceRef).toBe('SYNTH-SPLIT-RECEIPT-800');
  expect(snapshot.bankMatchGroups.map(group => group.evidenceRef)).toEqual(['SYNTH-PAYMENT-BATCH-500', 'SYNTH-SPLIT-RECHECK-800']);
});

test('跨月到账解释两期时间差，月结锁定整组，备份恢复保留核对依据', async ({ page }) => {
  await openCompanyDemo(page);
  await confirmCombination(await pickCombination(page, settlement.merged), 'SYNTH-PAYMENT-BATCH-500');
  await confirmCombination(await pickCombination(page, settlement.splitFirst), 'SYNTH-SPLIT-RECEIPT-800');
  await confirmClose(page, '2026-10', /仍有未匹配|还有未匹配/);

  await page.goto('/#company-bank');
  await selectPeriod(page, '2026-11');
  const carry = await pickCombination(page, settlement.carry);
  await expect(carry).toContainText('2026-10-31');
  await expect(carry).toContainText('2026-11-02');
  await expect(carry).toContainText('¥1,200.00');
  await confirmCombination(carry, 'SYNTH-CROSS-MONTH-1200');

  await selectPeriod(page, '2026-10');
  const timing = page.getByRole('main').getByRole('heading', { name: '已解释的跨月差额', exact: true });
  await expect(timing).toBeVisible();
  await expect(timing.locator('xpath=../..')).toContainText('¥1,200.00');
  await expect(page.getByRole('main').getByText('¥5,300.00', { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('main').getByText('¥6,500.00', { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('main').getByText(/对账通过/)).toBeVisible();
  await confirmClose(page, '2026-10');

  await page.goto('/#company-bank');
  await selectPeriod(page, '2026-11');
  const locked = await openCombinationDetails(page, settlement.carry);
  await expect(locked).toContainText('涉及已月结期间，整组已锁定');
  await expect(locked).toContainText('SYNTH-CROSS-MONTH-1200');
  await expect(locked.getByRole('button', { name: '撤销整组匹配', exact: true })).toHaveCount(0);
  await locked.getByRole('button', { name: '关闭', exact: true }).click();
  await confirmClose(page, '2026-11');

  const backup = await readCompanyBackup(page);
  const { snapshot } = JSON.parse(backup.toString('utf8'));
  expect(snapshot.closedPeriods).toEqual(['2026-10', '2026-11']);
  expect(snapshot.bankMatchGroups.map(group => group.evidenceRef)).toContain('SYNTH-CROSS-MONTH-1200');
  await restoreCompanyBackup(page, backup);
  await selectPeriod(page, '2026-11');
  const restored = await openCombinationDetails(page, settlement.carry);
  await expect(restored).toContainText('SYNTH-CROSS-MONTH-1200');
  await expect(restored).toContainText('涉及已月结期间，整组已锁定');
});

test('只有旧版逐笔匹配的公司备份可恢复为独立账本', async ({ page }) => {
  await openCompanyDemo(page, '打开合成演示');
  const backup = await readCompanyBackup(page);
  const { snapshot } = JSON.parse(backup.toString('utf8'));
  expect(snapshot.bankMatchGroups).toBeUndefined();
  expect(snapshot.matches).toHaveLength(3);
  await restoreCompanyBackup(page, backup);
  await expect(page.getByRole('main').getByText(/对账通过/)).toBeVisible();
  await expect(bankRow(page, 'DEMO-BANK-001')).toContainText('已匹配');
});
