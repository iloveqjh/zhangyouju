import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const maxBytes = 6 * 1024 * 1024;
const worker = fileURLToPath(new URL('../scripts/receipt-ocr.mjs', import.meta.url));
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
let busy = false;

function reply(response, status, value) {
  if (response.destroyed) return;
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(value));
}

function validPng(bytes) {
  if (bytes.length < 45 || !bytes.subarray(0, 8).equals(signature)
    || bytes.readUInt32BE(8) !== 13 || bytes.toString('latin1', 12, 16) !== 'IHDR'
    || bytes.subarray(-8, -4).toString('latin1') !== 'IEND') return false;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  return width > 0 && width <= 2400 && height > 0 && height <= 2400;
}

// One short-lived process per image keeps OCR crashes, worker state and timeouts
// separate from the ledger. Only the normalized image is passed on stdin.
function recognize(bytes, signal) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [worker], {
      signal, timeout: 25_000, windowsHide: true, maxBuffer: 128 * 1024,
    }, (error, result) => {
      if (error) return reject(error);
      try { resolve(JSON.parse(result)); } catch (failure) { reject(failure); }
    });
    // A cancelled request can close the pipe while bytes are still pending.
    child.stdin.on('error', reject);
    child.stdin.end(bytes);
  });
}

export async function handleReceiptOcr(request, response, { sameOrigin, hasQuery }) {
  const fail = (status, code, message) => reply(response, status, { error: { code, message } });
  if (!sameOrigin) return fail(403, 'forbidden_origin', '图片识别仅接受本机同源请求');
  if (request.method !== 'POST') {
    response.setHeader('allow', 'POST');
    return fail(405, 'method_not_allowed', '请使用 POST');
  }
  if (hasQuery) return fail(400, 'invalid_url', '图片识别不接受查询参数');
  if (process.env.LEDGER_RECEIPT_OCR === '0') return fail(503, 'disabled', '本机已关闭图片识别，可改为粘贴文字');
  if (request.headers['content-type'] !== 'image/png' || request.headers['content-encoding']) {
    return fail(415, 'invalid_type', '仅接受 PNG 图片');
  }
  const length = Number(request.headers['content-length']);
  if (!Number.isSafeInteger(length)) return fail(411, 'missing_size', '请提供图片大小');
  if (length > maxBytes) return fail(413, 'too_large', '图片过大，请裁剪后重试');
  if (busy) return fail(429, 'busy', '正在识别其他图片，请稍后再试');
  busy = true;
  const controller = new AbortController();
  response.once('close', () => controller.abort());
  const timer = setTimeout(() => request.destroy(), 15_000);
  try {
    const parts = [];
    for await (const part of request) parts.push(part);
    clearTimeout(timer);
    const bytes = Buffer.concat(parts);
    if (bytes.length !== length || !validPng(bytes)) {
      return fail(400, 'invalid_image', '请使用长边不超过 2400 像素的有效 PNG 图片');
    }
    const { text } = await recognize(bytes, controller.signal);
    if (!text?.trim()) return fail(422, 'empty', '未识别到文字，请裁剪或换一张清晰的图片');
    if (text.length > 12_000) return fail(422, 'too_long', '识别内容超过 12,000 字，请裁剪票据后重试');
    return reply(response, 200, { text, engine: 'tesseract-chi_sim' });
  } catch (error) {
    if (error.code === 2) return fail(503, 'not_installed', '本机缺少图片识别组件，可改为粘贴文字');
    return fail(422, 'ocr_failed', '本次图片识别失败，请换一张图片，或改为粘贴文字');
  } finally {
    busy = false;
    clearTimeout(timer);
  }
}
