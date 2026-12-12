import test from 'node:test';
import assert from 'node:assert/strict';
import { openChannel } from '../integrations/wechat/src/subledger/channel.mjs';

function setup() {
  const data = new Map();
  let owner, current = '2026-12-12';
  const storage = {
    getStorageSync: key => data.get(key),
    setStorageSync: (key, value) => data.set(key, value),
  };
  const connect = () => openChannel({ identity: () => owner, storage, day: () => current });
  return { data, storage, connect, setDay: day => { current = day; }, login(book, generation) { owner = { book, generation }; return connect(); } };
}

test('小粤试用仅在本页处理，按账本分区，查询不持久化，按分计价', () => {
  const f = setup();
  assert.throws(f.connect, /选择演示/);
  const a = f.login('sample-a', 1);
  assert.equal(a.ask('本月支出').amount, '76.30');
  assert.equal(a.ask('最近三个月餐饮支出').amount, '45.40');
  assert.equal(a.ask('和上月比').amount, '14.20');
  const draft = a.ask('记一笔 午餐 18.70').draft;
  assert.equal(draft.categories[draft.index], '学校食堂');
  a.cancel();
  assert.throws(() => a.confirm(draft.index), /草稿/);
  assert.equal(f.data.size, 0);
  a.ask('记一笔 午餐 18.70');
  a.confirm(draft.index);
  assert.throws(() => a.confirm(draft.index), /草稿/);
  assert.equal(a.ask('本月支出').amount, '95.00');
  assert.equal(a.ask('本月餐饮支出').amount, '48.50');
  assert.ok(![...f.data.values()][0].includes('最近三个月'));
  const b = f.login('sample-b', 2);
  assert.equal(b.ask('本月支出').entries.length, 0);
  assert.throws(() => a.ask('本月支出'), /结束/);
  const income = b.ask('记一笔收入 兼职 9007199254740993.19').draft;
  b.confirm(income.index);
  assert.equal(b.ask('本月收入').amount, '9007199254740993.19');
  assert.equal(f.login('sample-a', 3).ask('本月支出').amount, '95.00');
  assert.equal(f.data.size, 2);
});

test('会话失效、返回、存储故障、写入冲突和跨日均无法误用旧草稿', () => {
  const f = setup();
  const stale = f.login('sample-b', 1);
  stale.ask('记一笔 午餐 18');
  const b = f.login('sample-b', 2);
  assert.throws(() => stale.confirm(0), /会话/);
  const other = f.connect();
  other.ask('记一笔 早餐 1');
  b.ask('记一笔 早餐 2');
  const write = f.storage.setStorageSync;
  f.storage.setStorageSync = () => { throw new Error('full'); };
  assert.throws(() => b.confirm(0), /存储空间/);
  f.storage.setStorageSync = write;
  b.confirm(0);
  assert.throws(() => other.confirm(0), /已变化/);
  b.ask('记一笔 早餐 22');
  f.setDay('2026-12-13');
  assert.throws(() => b.confirm(0), /已变化/);
  assert.equal(b.ask('本月支出').amount, '2.00');
  b.close();
  assert.throws(() => b.ask('本月支出'), /结束/);
  f.data.set([...f.data.keys()][0], 'bad data');
  assert.throws(() => f.connect().ask('记一笔 早餐 1'), /停止写入/);
});

test('同一商户同日同向同额需明确确认是另一笔，取消、重试和切账不继承勾选', () => {
  const f = setup();
  const a = f.login('sample-a', 1);
  const input = '记一笔 CofFee 18.70';
  const first = a.ask(input).draft;
  assert.equal(first.duplicate, false);
  a.confirm(first.index);
  const second = a.ask('记一笔 Ｃｏｆｆｅｅ 18.7').draft;
  assert.equal(second.duplicate, true);
  assert.throws(() => a.confirm(second.index), /重复/);
  assert.throws(() => a.confirm(second.index, 'true'), /重复/);
  a.cancel();
  assert.equal(a.ask('本月支出').amount, '95.00');
  a.ask(input);
  a.confirm(second.index, true);
  assert.throws(() => a.confirm(second.index, true), /草稿/);
  assert.equal(a.ask('本月支出').amount, '113.70');
  a.ask(input);
  assert.throws(() => a.confirm(second.index), /重复/);
  assert.equal(a.ask('记一笔收入 Coffee 18.70').draft.duplicate, false);
  assert.equal(a.ask('记一笔 Coffee 18.71').draft.duplicate, false);
  assert.equal(a.ask('记一笔 CoffeeB 18.70').draft.duplicate, false);
  f.setDay('2026-12-13');
  assert.equal(a.ask(input).draft.duplicate, false);
  f.setDay('2026-12-12');
  const b = f.login('sample-b', 2);
  assert.equal(b.ask(input).draft.duplicate, false);
});
