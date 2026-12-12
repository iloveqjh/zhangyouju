import { copyFile, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const mobile = await realpath(new URL('.', import.meta.url));
const web = join(mobile, 'www');
const source = new URL('../src/', import.meta.url);
const publicFiles = new URL('../public/', import.meta.url);
const staticFiles = [
  'watch.css', 'receipt.css',
  'style.css', 'assistant.css', 'import-layout.css', 'company.css', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png',
];
const publicScripts = ['index.html', 'sw.js', 'app.mjs', 'assistant-view.mjs', 'assistant-demo.mjs', 'brief-grants.mjs',
  'watch-view.mjs', 'receipt-view.mjs', 'batch-view.mjs',
  'company-view.mjs', 'company-demo.mjs', 'file-export.mjs'];
const browserModules = [
  'agent.mjs', 'memory.mjs', 'watch.mjs', 'receipts.mjs', 'batch.mjs',
  'assistant.mjs',
  'company-assist.mjs',
  'company-bank-import.mjs',
  'company-bank-suggestions.mjs',
  'company-cash-movement.mjs',
  'company-device.mjs',
  'company-period-review.mjs',
  'company-reports.mjs',
  'company-tax.mjs',
  'company.mjs',
  'core.mjs',
  'imports.mjs',
  'local.mjs',
  'reconciliation.mjs',
  'xlsx.mjs',
];

await rm(web, { recursive: true, force: true });
const destination = join(web, 'src');
await mkdir(destination, { recursive: true });

async function writeScript(sourceDirectory, targetDirectory, file) {
  const original = await readFile(new URL(file, sourceDirectory), 'utf8');
  // Older iOS releases can serve .mjs with a MIME type that WebKit refuses for modules.
  const javascriptPaths = original.replace(/(["'])(\.?\/[^"'\r\n]+)\.mjs\1/gu, '$1$2.js$1');
  await writeFile(join(targetDirectory, file.replace(/\.mjs$/u, '.js')), javascriptPaths);
}

await Promise.all([
  copyFile(new URL('webview-recovery.html', import.meta.url), join(web, 'webview-recovery.html')),
  ...staticFiles.map(file => copyFile(new URL(file, publicFiles), join(web, file))),
  ...publicScripts.map(file => writeScript(publicFiles, web, file)),
  ...browserModules.map(file => writeScript(source, destination, file)),
]);

const { stageReceiptOcr } = await import('../scripts/receipt-stage.mjs');
await stageReceiptOcr(web);
console.log(`Staged the Ledger web app and ${browserModules.length} browser modules in ${web}`);
