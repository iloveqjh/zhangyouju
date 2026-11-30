import { makeSyntheticXlsx } from './xlsx-fixtures.mjs';

// Fabricated rows for verifying the import flow. No payment-provider or personal data.
export const syntheticWechatSheet = [
  ['微信支付个人账单（合成）'],
  ['交易时间', '交易类型', '交易对方', '商品', '收/支', '金额（元）', '支付方式', '当前状态', '交易单号', '商户单号', '原交易单号', '退款单号'],
  ['2026-11-11 12:00:00', '商户退款', '合成书店', '部分退款', '收入', '20.10', '零钱', '退款成功', 'SYNTH-BOOK-1',
    'SYNTH-ORDER-1', 'SYNTH-BOOK-1', 'SYNTH-REFUND-1'],
  ['2026-11-12 00:03:00', '零钱充值', '合成转账到账', '来自银行卡', '收入', '100.00', '零钱', '充值完成',
    'SYNTH-XFER-1', 'SYNTH-XFER-ORDER-1'],
  ['2026-11-11 23:59:00', '银行卡转出', '合成转账转出', '转到零钱', '支出', '100.00', '合成银行卡', '支付成功',
    'SYNTH-XFER-1', 'SYNTH-XFER-ORDER-1'],
  ['2026-11-10 09:10:00', '商户消费', '合成书店', '教材', '支出', '120.11', '零钱', '已部分退款', 'SYNTH-BOOK-1', 'SYNTH-ORDER-1'],
];

export function syntheticWechatXlsx() {
  return makeSyntheticXlsx([
    { name: '说明', rows: [['合成示例说明'], ['这张工作表没有账单数据']] },
    { name: '账单明细', rows: syntheticWechatSheet },
  ]);
}
