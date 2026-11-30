import { expect, test } from '@playwright/test';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createCompanyBackupAccess } from '../src/company-backup-access.mjs';
import { openCompanyBackupStore } from '../src/company-cloud-backup.mjs';
import { createHttpServer, openStore } from '../src/platform.mjs';
import { makeSyntheticXlsx } from '../test/fixtures/xlsx-fixtures.mjs';

async function beginCompany(page, name = '', { date = '2026-10-01', taxpayer = false } = {}) {
  await page.goto('/');
  await page.getByRole('combobox', { name: '切换账本' }).selectOption('@new-company');
  const dialog = page.getByRole('dialog');
  if (name) {
    await dialog.getByLabel('公司账本名称').fill(name);
    await dialog.getByLabel('建账日期').fill(date);
    if (taxpayer) {
      await dialog.getByLabel('统一社会信用代码').fill('SYNTHETIC000000000');
      await dialog.getByLabel('主管地区').selectOption('guangdong');
      await dialog.getByLabel('增值税身份').selectOption('small-scale');
      await dialog.getByLabel('增值税申报频次').selectOption('monthly');
      await dialog.getByLabel('会计制度').selectOption('small-enterprise');
      await dialog.getByRole('checkbox', { name: /已按企业和税务登记资料核验/ }).check();
    }
    await dialog.getByRole('button', { name: '创建公司账本' }).click();
  } else await dialog.getByRole('button', { name: '打开合成演示', exact: true }).click();
  await expect(dialog).toBeHidden();
  return { main: page.getByRole('main'), dialog, company: page.getByRole('navigation', { name: '公司导航' }) };
}

async function postVoucher(main, dialog, { summary, accountIds, reference, amount, date = '2026-10-11' }) {
  await main.getByRole('button', { name: '新建凭证' }).click();
  await dialog.getByLabel('凭证日期').fill(date);
  await dialog.getByLabel('业务摘要').fill(summary);
  await dialog.getByLabel('来源凭证编号（每行一个）').fill(reference);
  for (const [index, accountId] of accountIds.entries()) {
    await dialog.getByLabel('科目 ' + (index + 1)).selectOption(accountId);
    await dialog.getByLabel('金额 ' + (index + 1)).fill(amount);
  }
  await dialog.getByRole('button', { name: '保存凭证草稿' }).click();
  const row = main.getByRole('row', { name: new RegExp(summary) });
  for (const action of ['审核', '记账']) {
    await row.getByRole('button', { name: '查看', exact: true }).click();
    await dialog.getByRole('button', { name: action, exact: true }).click();
    await dialog.getByRole('button', { name: '确认' + action }).click();
    await expect(dialog).toBeHidden();
  }
  await expect(row).toContainText('已记账');
}

test('公司 XLSX 断网映射工作表和分列金额，失败整批不写入并保留物理来源', async ({ page, context }) => {
  const { main, dialog, company } = await beginCompany(page, '合成银行导入验收');
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await context.setOffline(true);
  await company.getByRole('link', { name: '对账', exact: true }).click();
  await main.getByRole('button', { name: '导入银行流水' }).click();
  const buffer = makeSyntheticXlsx([
    { name: '银行说明', rows: [['本文件为合成验收资料']] },
    { name: '对公明细', rows: [['某银行对公流水'], ['期间：2026年10月'], [''],
      ['账户别名', '入账日期', '收入金额', '支出金额', '流水号', '币种', '交易摘要'],
      ['示例账户', '2026/10/05', '1,000.11', '', '00000123', '人民币', '合成到账'],
      ['示例账户', '2026/10/06', '', '100.01', '00000124', 'CNY', '合成付款'],
      ['合计', '', '', '', '', '', ''],
    ] },
  ]);
  await dialog.getByLabel('银行 CSV 或 XLSX').setInputFiles({ name: '合成对公流水.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer });
  await dialog.getByRole('button', { name: '预览流水' }).click();
  await expect(dialog.getByRole('heading', { name: '映射银行文件列' })).toBeVisible();
  await dialog.getByLabel('工作表').selectOption('1');
  await dialog.getByRole('button', { name: '切换工作表' }).click();
  await expect(dialog.getByLabel('表头行号')).toHaveValue('4');
  await expect(dialog.getByLabel('金额布局')).toHaveValue('split');
  await dialog.getByRole('button', { name: '预览映射流水' }).click();
  await expect(dialog.getByRole('heading', { name: '银行文件待核对' })).toBeVisible();
  await expect(dialog.getByText(/第 7 行/)).toBeVisible();
  await expect(main.getByText('本期还没有银行流水。')).toBeVisible();
  await dialog.getByRole('button', { name: '返回字段映射' }).click();
  await dialog.getByLabel('数据末行（可选）').fill('6');
  await dialog.getByRole('button', { name: '预览映射流水' }).click();
  await expect(dialog.getByText(/读取 2 行，新增 2 条，重复 0 条/)).toBeVisible();
  await dialog.getByRole('button', { name: '确认导入银行流水' }).click();
  const received = main.getByRole('row', { name: /00000123/ });
  await expect(received).toContainText('¥1,000.11');
  await expect(received).toContainText(/合成对公流水\.xlsx.*对公明细.*第 5 行/);
  const paid = main.getByRole('row', { name: /00000124/ });
  await expect(paid).toContainText('−¥100.01');
  await paid.getByRole('button', { name: '更正流水', exact: true }).click();
  await dialog.getByLabel('金额（元，收正付负）').fill('-100.02');
  await dialog.getByLabel('更正依据').fill('SYNTH-CORRECT-00000124');
  await dialog.getByLabel('更正原因').fill('合成原始金额更正');
  await dialog.getByRole('button', { name: '确认更正流水' }).click();
  await expect(paid).toContainText('−¥100.02');
  await paid.getByRole('button', { name: '查看更正记录' }).click();
  await expect(dialog.getByText(/更正前.*¥100\.01/)).toBeVisible();
  await expect(dialog.getByText(/更正后.*¥100\.02/)).toBeVisible();
});

test('公司手续费须关联单独记账的费用凭证，核对实际净到账', async ({ page }) => {
  const { main, dialog, company } = await beginCompany(page, '合成手续费验收');
  await page.getByRole('link', { name: '设置', exact: true }).click();
  await main.getByRole('button', { name: '确认零期初' }).click();
  await dialog.getByRole('button', { name: '保存零期初' }).click();
  await company.getByRole('link', { name: '凭证', exact: true }).click();
  await postVoucher(main, dialog, { summary: '合成收款原额', accountIds: ['1002', '5001'], reference: 'SYNTH-SALE-100', amount: '100.00' });
  await postVoucher(main, dialog, { summary: '合成结算手续费', accountIds: ['5603', '1002'], reference: 'SYNTH-FEE-050', amount: '0.50' });
  await company.getByRole('link', { name: '对账', exact: true }).click();
  await main.getByRole('button', { name: '录入对账单余额' }).click();
  await dialog.getByLabel('对账单编号').fill('SYNTH-STATEMENT-9950');
  await dialog.getByLabel('银行期初余额').fill('0');
  await dialog.getByLabel('银行期末余额').fill('99.50');
  await dialog.getByRole('button', { name: '保存银行对账单' }).click();
  await main.getByRole('button', { name: '导入银行流水' }).click();
  await dialog.getByLabel('或粘贴 CSV 文本').fill('date,externalId,amount,description\n2026-10-11,NET-9950,99.50,合成净额');
  await dialog.getByRole('button', { name: '预览流水' }).click();
  await dialog.getByRole('button', { name: '确认导入银行流水' }).click();
  const row = main.getByRole('row', { name: /NET-9950/ });
  await row.getByRole('button', { name: '组合匹配', exact: true }).click();
  await dialog.getByRole('checkbox', { name: /合成收款原额/ }).check();
  await dialog.getByRole('button', { name: '预览手动组合' }).click();
  await expect(dialog.getByRole('alert')).toContainText(/合计/);
  await dialog.getByLabel('单独记账的手续费及依据（可选）').selectOption({ index: 1 });
  await dialog.getByRole('button', { name: '预览手动组合' }).click();
  await expect(dialog.getByText(/账簿业务.*¥100\.00.*手续费.*¥0\.50.*银行净额.*¥99\.50/)).toBeVisible();
  await dialog.getByLabel('核对依据').fill('SYNTH-NET-SETTLEMENT');
  await dialog.getByRole('button', { name: '确认组合匹配' }).click();
  await expect(main.getByText(/对账通过/)).toBeVisible();
  await row.getByRole('button', { name: '查看组合' }).click();
  await expect(dialog.getByText('收费依据 SYNTH-FEE-050')).toBeVisible();
});

test('最近一期反结账留痕，重新月结后旧申报底稿仍需要复核', async ({ page }) => {
  const { main, dialog, company } = await beginCompany(page);
  await company.getByRole('link', { name: '申报', exact: true }).click();
  await expect(main.getByRole('button', { name: '下载底稿 JSON' })).toBeVisible();
  await page.goto('/#company-close');
  await main.getByRole('button', { name: '重新打开本期' }).click();
  await dialog.getByLabel('重新打开的原因').fill('合成复核：重新核对月末回单');
  await dialog.getByRole('button', { name: '确认重新打开' }).click();
  await expect(main.getByText('本期未月结', { exact: true })).toBeVisible();
  await main.getByText(/重新打开期间记录/).click();
  await expect(main.getByText('合成复核：重新核对月末回单', { exact: true })).toBeVisible();
  await main.getByRole('button', { name: '确认月结' }).click();
  await dialog.getByRole('button', { name: '锁定并月结' }).click();
  await expect(main.getByText('本期已月结', { exact: true })).toBeVisible();
  await company.getByRole('link', { name: '申报', exact: true }).click();
  await expect(main.getByRole('button', { name: '下载底稿 JSON' })).toHaveCount(0);
  await expect(main.getByRole('button', { name: '生成申报底稿' })).toBeVisible();
});

test('无销售事实须明确核对无业务才生成零值底稿', async ({ page }) => {
  const { main, dialog, company } = await beginCompany(page, '合成无业务验收', { taxpayer: true });
  await page.getByRole('link', { name: '设置', exact: true }).click();
  await main.getByRole('button', { name: '确认零期初' }).click();
  await dialog.getByRole('button', { name: '保存零期初' }).click();
  await company.getByRole('link', { name: '对账', exact: true }).click();
  await main.getByRole('button', { name: '录入对账单余额' }).click();
  await dialog.getByLabel('对账单编号').fill('SYNTH-ZERO-NO-ACTIVITY');
  await dialog.getByLabel('银行期初余额').fill('0');
  await dialog.getByLabel('银行期末余额').fill('0');
  await dialog.getByRole('button', { name: '保存银行对账单' }).click();
  await page.goto('/#company-close');
  await main.getByRole('button', { name: '确认月结' }).click();
  await dialog.getByRole('button', { name: '锁定并月结' }).click();
  await expect(main.getByText('本期已月结', { exact: true })).toBeVisible();
  await company.getByRole('link', { name: '申报', exact: true }).click();
  await main.getByLabel('城建税适用税率').selectOption('7');
  await main.getByRole('checkbox', { name: /已核对全部申报事实/ }).check();
  await main.getByLabel('本期电子税务局申报表').selectOption('national-2026-6');
  await main.getByRole('button', { name: '生成申报底稿' }).click();
  await expect(main.getByRole('heading', { name: '无业务复核底稿' })).toHaveCount(0);
  await main.getByRole('checkbox', { name: /已确认整个所属期无销售/ }).check();
  await main.getByRole('button', { name: '生成申报底稿' }).click();
  await expect(main.getByRole('heading', { name: '无业务复核底稿' })).toBeVisible();
  await expect(main.getByRole('button', { name: '下载底稿 JSON' })).toBeVisible();
});

test('年末结转生成待审核凭证，记账后经营损益及资金明细仍可查', async ({ page }) => {
  const { main, dialog, company } = await beginCompany(page, '合成年末结转', { date: '2026-12-01' });
  await page.getByRole('link', { name: '设置', exact: true }).click();
  await main.getByRole('button', { name: '确认零期初' }).click();
  await dialog.getByRole('button', { name: '保存零期初' }).click();
  await company.getByRole('link', { name: '凭证', exact: true }).click();
  await postVoucher(main, dialog, { summary: '合成现金经营收入', accountIds: ['1001', '5001'],
    date: '2026-12-11', reference: 'SYNTH-CARRY-REVENUE', amount: '321.44' });
  await page.goto('/#company-close');
  await main.getByRole('button', { name: '预览年末损益结转' }).click();
  await dialog.getByLabel('结转权益科目').selectOption('4104');
  await dialog.getByRole('button', { name: '计算待结转分录' }).click();
  await expect(dialog.getByText(/待结转损益 ¥321\.44/)).toBeVisible();
  await dialog.getByRole('button', { name: '生成结转草稿' }).click();
  const carry = main.getByRole('row', { name: /2026 年末损益结转/ });
  await expect(carry).toContainText('草稿');
  for (const action of ['审核', '记账']) {
    await carry.getByRole('button', { name: '查看', exact: true }).click();
    await dialog.getByRole('button', { name: action, exact: true }).click();
    await dialog.getByRole('button', { name: '确认' + action }).click();
  }
  await expect(carry).toContainText('已记账');
  await page.goto('/#company-reports');
  await expect(main.getByRole('row', { name: /主营业务收入/ })).toContainText('¥321.44');
  await expect(main.getByRole('row', { name: /累计账面损益/ })).toContainText('¥0.00');
  await expect(main.getByRole('heading', { name: '资金变动概览' })).toBeVisible();
  await main.getByRole('button', { name: '查看本月资金明细' }).click();
  await expect(dialog.getByRole('row', { name: /合成现金经营收入.*¥321\.44/ })).toBeVisible();
  await expect(dialog.getByRole('row', { name: /年末损益结转/ })).toHaveCount(0);
});

test('浏览器用真实本机服务加密保存、读取版本并恢复为独立账本', async ({ page }) => {
  const store = openStore();
  const vault = openCompanyBackupStore(':memory:', { key: randomBytes(32) });
  let access = createCompanyBackupAccess(vault);
  const http = createHttpServer({ store, companyBackupAccess: {
    get enabled() { return access.enabled; },
    authorize: request => access.authorize(request),
    run: request => access.run(request),
  } });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  try {
    await page.goto('http://127.0.0.1:' + http.address().port + '/');
    const main = page.getByRole('main');
    const dialog = page.getByRole('dialog');
    const selector = page.getByRole('combobox', { name: '切换账本' });
    await selector.selectOption('@new-company');
    await dialog.getByRole('button', { name: '打开合成演示', exact: true }).click();
    await expect(dialog).toBeHidden();
    const companyId = await selector.inputValue();
    const token = randomBytes(32).toString('base64url');
    access = createCompanyBackupAccess(vault, [{ companyId, tenantId: 'synthetic-user', role: 'writer',
      tokenHash: createHash('sha256').update(token).digest('hex') }]);

    await page.getByRole('link', { name: '设置', exact: true }).click();
    await main.getByText('本机加密备份服务', { exact: true }).click();
    await main.getByLabel('公司专用授权令牌').fill(token);
    await main.getByRole('button', { name: '查看加密备份版本' }).click();
    await expect(main.getByText('服务器暂无该账本的历史备份。')).toBeVisible();
    await main.getByRole('button', { name: '保存加密备份' }).click();
    await dialog.getByRole('button', { name: '确认保存加密备份' }).click();
    await expect(main.getByText('版本 1', { exact: true })).toBeVisible();
    await main.getByRole('listitem').filter({ hasText: '版本 1' }).getByRole('button', { name: '恢复为新账本' }).click();
    await dialog.getByRole('button', { name: '确认恢复副本' }).click();
    await expect(selector).not.toHaveValue(companyId);
    await page.getByRole('navigation', { name: '公司导航' }).getByRole('link', { name: '申报', exact: true }).click();
    await expect(main.getByText('¥1,272.00', { exact: true }).first()).toBeVisible();
  } finally {
    http.closeAllConnections();
    await new Promise(resolve => http.close(resolve));
    vault.close();
    store.close();
  }
});
