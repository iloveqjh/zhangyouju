import { access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

// A fixed local model directory prevents the default CDN lookup.
async function recognize() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  let createWorker, PSM, langPath;
  try {
    ({ createWorker, PSM } = (await import('tesseract.js')).default);
    const folder = new URL('./4.0.0_best_int/', import.meta.resolve('@tesseract.js-data/chi_sim'));
    await access(new URL('chi_sim.traineddata.gz', folder));
    langPath = fileURLToPath(folder);
  } catch {
    process.exitCode = 2;
    return;
  }
  const worker = await createWorker('chi_sim', 1, { langPath, cacheMethod: 'none' });
  try {
    await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_BLOCK });
    const { data } = await worker.recognize(Buffer.concat(chunks));
    process.stdout.write(JSON.stringify({ text: data.text.trim() }));
  } finally {
    await worker.terminate();
  }
}

await recognize().catch(() => { process.exitCode = 1; });
