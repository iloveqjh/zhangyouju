import { networkInterfaces } from 'node:os';
import { createHttpServer, openStore } from '../src/platform.mjs';

const host = process.argv[2];
const localAddresses = Object.values(networkInterfaces()).flat()
  .filter(address => address.family === 'IPv4' && !address.internal)
  .map(address => address.address);
const privateAddress = /^(?:10\.|172\.(?:1[6-9]|2[0-9]|3[01])\.|192\.168\.)/u;
if (!host || !privateAddress.test(host) || !localAddresses.includes(host)) {
  console.error('请指定电脑在手机同一网络上的私有 IPv4 地址。');
  console.error(`本机可用地址 ${localAddresses.filter(address => privateAddress.test(address)).join('、') || '无'}`);
  process.exitCode = 1;
} else {
  const store = openStore(':memory:');
  const server = createHttpServer({ store, hosts: [host] });
  server.once('error', error => {
    console.error(`无法启动手机预览（${error.code}）。`);
    store.close();
    process.exitCode = 1;
  });
  server.once('close', () => store.close());
  server.listen(4173, host, () => console.log(`Ledger 手机预览 http://${host}:4173/`));
  process.once('SIGINT', () => server.close());
  process.once('SIGTERM', () => server.close());
}
