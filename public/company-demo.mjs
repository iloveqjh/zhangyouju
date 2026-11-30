import { appendCompanyOperations, appendVatFact, newCompanyDevice, saveVatReview } from '/src/company-device.mjs';

const line = (accountId, side, amountMinor) => ({ accountId, side, amountMinor });

function demoOperations() {
  const operations = [];
  const add = (type, data) => {
    const operation = { id: `demo-${operations.length + 1}`, type, data };
    operations.push(operation);
    return operation.id;
  };
  const post = data => {
    const voucherId = add('voucher.draft', data);
    add('voucher.approve', { voucherId });
    add('voucher.post', { voucherId });
    return voucherId;
  };
  return { operations, add, post };
}

export function createCompanyDemo(id) {
  const record = newCompanyDevice({ id, name: '示例 · 岭南设计工作室', profile: {
    region: 'guangdong', startDate: '2026-10-01', vatStatus: 'small-scale', vatPeriod: 'monthly',
    accountingStandard: 'small-enterprise', confirmed: true, demo: true,
  } });
  const { operations, add, post } = demoOperations();
  add('opening.set', { lines: [line('1002', 'debit', '500000'), line('4001', 'credit', '500000')] });
  const activity = [
    ['2026-10-12', '设计项目服务费（已开普票）', 'DEMO-BANK-001', 'DEMO-INV-001', '11110000', '11000000', '110000'],
    ['2026-10-23', '顾问服务费（未开票）', 'DEMO-BANK-002', 'DEMO-SALE-002', '1010000', '1000000', '10000'],
    ['2026-10-26', '工作室办公支出', 'DEMO-BANK-003', 'DEMO-COST-003', '-100000'],
  ];
  const rows = [];
  const matches = [];
  const facts = [];
  for (const [date, summary, externalId, evidenceId, gross, net, tax] of activity) {
    const sales = Boolean(net);
    const lines = sales ? [line('1002', 'debit', gross), line('5001', 'credit', net), line('2221', 'credit', tax)]
      : [line('5602', 'debit', '100000'), line('1002', 'credit', '100000')];
    const voucherId = post({ date, summary, lines, sourceRefs: [externalId, evidenceId] });
    rows.push({ accountId: '1002', date, externalId, amountMinor: gross, description: summary });
    matches.push({ bankRowId: JSON.stringify(['1002', externalId]), voucherId, lineIndex: sales ? 0 : 1 });
    if (sales) facts.push({ id: evidenceId, voucherId, occurredOn: date, amountMinor: net, gross: false,
      invoice: externalId.endsWith('001') ? 'ordinary' : 'none', evidenceId });
  }
  add('bank.import', { rows });
  add('bank.statement', { accountId: '1002', period: '2026-10', openingMinor: '500000', closingMinor: '12520000',
    reference: 'DEMO-STATEMENT-202610' });
  for (const match of matches) add('bank.match', match);
  add('period.close', { period: '2026-10' });
  const withFacts = facts.reduce(appendVatFact, appendCompanyOperations(record, operations));
  return saveVatReview(withFacts, '2026-10', { rate: '7', confirmed: true,
    official: { salesMinor: '11000000', vatTotalMinor: '110000' } });
}

export function createCompanyBankDemo(id) {
  const record = newCompanyDevice({ id, name: '对账演示 · 岭南商贸', profile: {
    region: 'guangdong', startDate: '2026-10-01', accountingStandard: 'small-enterprise', demo: true,
  } });
  const { operations, add, post } = demoOperations();
  add('opening.set', { lines: [line('1002', 'debit', '500000'), line('1122', 'debit', '200000'),
    line('2202', 'credit', '50000'), line('4001', 'credit', '650000')] });
  for (const [date, summary, signedMinor, source] of [
    ['2026-10-10', '供应商甲货款', '-30000', 'DEMO-MERGED-001'],
    ['2026-10-10', '供应商乙货款', '-20000', 'DEMO-MERGED-001'],
    ['2026-10-20', '客户分批回款', '80000', 'DEMO-SPLIT-001'],
    ['2026-10-31', '月底发起的客户结算', '120000', 'DEMO-CARRY-001'],
  ]) {
    const outgoing = signedMinor.startsWith('-');
    const minor = outgoing ? signedMinor.slice(1) : signedMinor;
    const lines = outgoing ? [line('2202', 'debit', minor), line('1002', 'credit', minor)]
      : [line('1002', 'debit', minor), line('1122', 'credit', minor)];
    post({ date, summary, lines, sourceRefs: [source] });
  }
  add('bank.import', { rows: [
    ['2026-10-11', 'DEMO-MERGED-001', '-50000', '两笔供应商货款一起结算'],
    ['2026-10-21', 'DEMO-SPLIT-001', '50000', '客户回款第一笔'],
    ['2026-10-22', 'DEMO-SPLIT-002', '30000', '客户回款第二笔'],
    ['2026-11-02', 'DEMO-CARRY-001', '120000', '10 月底结算跨月到账'],
  ].map(([date, externalId, amountMinor, description]) => ({ accountId: '1002', date, externalId, amountMinor, description })) });
  add('bank.statement', { accountId: '1002', period: '2026-10', openingMinor: '500000', closingMinor: '530000', reference: 'DEMO-BANK-OCT' });
  add('bank.statement', { accountId: '1002', period: '2026-11', openingMinor: '530000', closingMinor: '650000', reference: 'DEMO-BANK-NOV' });
  return appendCompanyOperations(record, operations);
}
