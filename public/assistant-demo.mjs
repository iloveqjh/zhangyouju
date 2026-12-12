import { previousMonth } from '/src/assistant.mjs';
import { applyOperations } from '/src/core.mjs';
import { newDeviceWorkspace } from '/src/local.mjs';

export function createAssistantDemo(today) {
  const workspace = newDeviceWorkspace('个人合成演示');
  const period = today.slice(0, 7);
  const previous = previousMonth(period);
  // Keep both periods within the visible comparison window, even on the first.
  const day = (month, n) => month + '-' + String(Math.min(Number(today.slice(8)), n)).padStart(2, '0');
  const seed = (id, date, merchant, amountMinor, categoryId, kind = 'expense', extra = {}) => ({
    id, type: 'transaction.add', data: { date, merchant, amountMinor, accountId: 'cash', kind,
      ...(categoryId ? { splits: [{ categoryId, amountMinor }] } : {}), ...extra },
  });
  const snapshot = applyOperations(workspace.snapshot, [
    seed('prior', day(previous, 2), '校园咖啡', '1800', 'expense-coffee'),
    seed('lunch', day(previous, 3), '食堂', '15200', 'expense-campus-meals'),
    seed('metro', day(previous, 4), '通勤', '2400', 'expense-transit'),
    seed('salary', day(period, 2), '项目劳务', '320000', 'income-part-time', 'income'),
    seed('book', day(period, 2), '书店', '9850', 'expense-books'),
    seed('returned', day(period, 3), '书店退款', '3000', null, 'refund', { linkedTransactionId: 'book' }),
    seed('cafe', day(period, 3), '校园咖啡', '1600'),
    seed('dinner', day(period, 4), '晚餐', '6120', 'expense-food'),
    seed('shopping', day(period, 5), '换季添衣', '21900', 'expense-clothing'),
    seed('one', day(period, 8), '校内打印', '660'),
  ]);
  return { ...workspace, snapshot, demo: true };
}
