import { parseArgs } from 'node:util';
import { suggestCategory } from '../src/providers.mjs';

async function run() {
  const { values } = parseArgs({
    options: {
      provider: { type: 'string', default: 'local' },
      consent: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log('Usage: node scripts/suggest.mjs [--provider local|openai|anthropic] [--consent]');
    console.log('Read one UTF-8 JSON object from stdin with merchantLabel, direction and categories (id, name).');
    console.log('--consent sends the cleaned alias, direction, and candidate labels to the explicit remote provider.');
    return;
  }

  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 64_000) throw new Error('输入须小于 64 KB。');
    chunks.push(chunk);
  }
  let input;
  try {
    input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes)));
  } catch {
    throw new Error('标准输入须为 UTF-8 JSON。');
  }
  const suggested = await suggestCategory(input, { provider: values.provider, consent: values.consent });
  console.log(JSON.stringify(suggested));
}

run().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
