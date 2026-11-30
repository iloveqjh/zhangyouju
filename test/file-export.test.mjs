import assert from 'node:assert/strict';
import test from 'node:test';
import { exportJson } from '../public/file-export.mjs';

test('iOS and Android JSON exports keep cents and await the native share result', async context => {
  const target = { filename: 'Ledger-Company-2026-11-22.ledger.json', json: '{\n  "余额": "10001"\n}' };
  const shareJson = context.mock.fn(async payload => assert.deepEqual(payload, target));
  const priorLocation = globalThis.location;
  const priorCapacitor = globalThis.Capacitor;
  context.after(() => {
    globalThis.location = priorLocation;
    globalThis.Capacitor = priorCapacitor;
  });
  globalThis.location = { protocol: 'capacitor:' };
  globalThis.Capacitor = { Plugins: { LedgerExport: { shareJson } } };
  await exportJson({ 余额: '10001' }, target.filename);
  assert.equal(shareJson.mock.callCount(), 1);

  globalThis.location = { protocol: 'https:', hostname: 'localhost' };
  globalThis.Capacitor.getPlatform = () => 'android';
  await exportJson({ 余额: '10001' }, target.filename);
  assert.equal(shareJson.mock.callCount(), 2);

  globalThis.Capacitor.Plugins.LedgerExport.shareJson = async () => { throw new Error('share failed'); };
  await assert.rejects(exportJson({ 余额: '10001' }, target.filename), /share failed/);
  globalThis.Capacitor.Plugins.LedgerExport = undefined;
  await assert.rejects(exportJson({ 余额: '10001' }, target.filename), /缺少文件导出组件/);
});
