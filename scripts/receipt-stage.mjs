import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

const credits = `Receipt OCR - bundled third-party software and data

tesseract.js-core (non-SIMD LSTM, embedded WebAssembly)
https://github.com/naptha/tesseract.js-core
Apache License 2.0. The build appends the application's worker handler
to the distributed JavaScript. The WebAssembly is unmodified.

Simplified Chinese OCR trained data (chi_sim, 4.0.0_best_int)
https://github.com/naptha/tessdata
https://github.com/tesseract-ocr/tessdata_best
Integerized Tessdata Best, Apache License 2.0. Extracted from the
@tesseract.js-data/chi_sim distribution. Only the decompressed model
is used. No package wrapper or network loader is included.

`;

export async function stageReceiptOcr(web) {
  let core, model;
  try {
    core = import.meta.resolve('tesseract.js-core');
    model = import.meta.resolve('@tesseract.js-data/chi_sim');
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    console.warn('Optional OCR dependencies missing. Mobile receipts will use pasted text.');
    return;
  }
  const [engine, handler, compressed, license] = await Promise.all([
    readFile(new URL('tesseract-core-lstm.wasm.js', core)),
    readFile(new URL('receipt-worker.js', import.meta.url)),
    readFile(new URL('4.0.0_best_int/chi_sim.traineddata.gz', model)),
    readFile(new URL('LICENSE', core), 'utf8'),
  ]);
  const worker = Buffer.concat([engine, Buffer.from('\n;\n'), handler]);
  const data = gunzipSync(compressed);
  const html = join(web, 'index.html');
  const index = await readFile(html, 'utf8');
  await Promise.all([
    writeFile(join(web, 'receipt-worker.js'), worker),
    writeFile(join(web, 'receipt-model.bin'), data),
    writeFile(join(web, 'receipt-NOTICES.txt'), credits + license),
    writeFile(html, index.replace('<html ', '<html data-receipt-local="true" ')),
  ]);
  console.log(`Staged on-device OCR: ${worker.length} worker bytes + ${data.length} model bytes.`);
}
