import { readReceipt, reviewReceipt, receiptDuplicate } from '/src/receipts.mjs';

function receiptFields(preview, company, safe) {
  const { values, sources, issues } = preview;
  const field = (label, key, attributes, source = key) => `<label>
    <span>${label} ${sources[source] ? `<small>第 ${sources[source]} 行</small>` : ''}</span>
    <input name="${key}" value="${safe(values[key])}" ${attributes}></label>`;
  const kinds = company ? [['invoice', '发票'], ['bank-receipt', '银行回单']] : [['expense', '支出'], ['income', '收入']];
  return `<h3 tabindex="-1">核对票据</h3>
    ${issues.length ? `<ul class="receipt-issues">${issues.map(issue => `<li>${safe(issue)}</li>`).join('')}</ul>` : ''}
    <div class="form-grid">
      <label><span>${company ? '凭证类型' : '收支方向'}</span>
        <select name="kind" required><option value="">请选择</option>
        ${kinds.map(([value, name]) => `<option value="${value}"${values.kind === value ? ' selected' : ''}>${name}</option>`).join('')}</select></label>
      ${field('金额（元）', 'amount', 'required inputmode="decimal" placeholder="核对金额"', 'amountMinor')}
      ${field('日期', 'date', 'required type="date"')}
      ${company ? '' : field('商户', 'merchant', 'maxlength="120" placeholder="选填"')}
      ${field('来源编号', 'reference', 'maxlength="80" placeholder="选填"')}
    </div>
    <label class="check receipt-duplicate" hidden><input name="duplicate" type="checkbox"><span></span></label>
    <p class="muted">${company ? '下一步可按原件填制凭证，借贷分录需要自己填写。' : '编号会带入备注，请在下一步核对账户和分类。'}</p>
    <button class="primary">${company ? '带入凭证识别结果' : '带入记账草稿'}</button>`;
}

async function prepareImage(file, maxEdge) {
  if (!['image/jpeg', 'image/png'].includes(file.type) || file.size > 10 * 1024 * 1024) {
    throw new Error('请选择 10 MB 以内的 JPG 或 PNG 图片');
  }
  const bitmap = await createImageBitmap(file).catch(() => null);
  if (!bitmap) throw new Error('无法打开图片，请换一张 JPG 或 PNG 图片');
  // Re-encode without EXIF, filename or transparent background.
  const canvas = document.createElement('canvas');
  try {
    const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    context.fillStyle = 'white';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    if (!blob || blob.size > 6 * 1024 * 1024) throw new Error('转为 PNG 后图片过大，请裁剪后重试');
    return blob;
  } finally {
    bitmap.close();
    canvas.width = 0;
  }
}

async function scanOnDevice(blob, signal) {
  const load = async path => {
    const response = await fetch(path, { signal, credentials: 'omit', redirect: 'error' });
    if (!response.ok) throw new Error('Missing OCR asset');
    return response.arrayBuffer();
  };
  const [source, model, image] = await Promise.all([
    load('/receipt-worker.js'), load('/receipt-model.bin'), blob.arrayBuffer(),
  ]);
  if (signal.aborted) throw new Error('OCR cancelled');
  // A blob worker also runs under WebViews that cannot start a worker from
  // their app-specific resource scheme. Termination releases the WASM heap.
  const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
  let worker;
  let timer;
  let abort;
  try {
    worker = new Worker(url);
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('OCR timeout')), 35000);
      abort = () => reject(new Error('OCR cancelled'));
      signal.addEventListener('abort', abort, { once: true });
      worker.onerror = reject;
      worker.onmessage = ({ data }) => {
        if (data.failed) return reject(new Error('OCR failed'));
        if (!data.text) return resolve({ error: { message: '未识别到文字，请裁剪或换一张清晰的图片' } });
        if (data.text.length > 12000) return resolve({ error: { message: '识别内容超过 12,000 字，请裁剪票据后重试' } });
        resolve(data);
      };
      worker.postMessage({ image, model }, [image, model]);
    });
  } finally {
    clearTimeout(timer);
    if (abort) signal.removeEventListener('abort', abort);
    worker?.terminate();
    URL.revokeObjectURL(url);
  }
}

async function scanOnComputer(blob, signal) {
  const response = await fetch('/v1/receipts/ocr', {
    method: 'POST', body: blob, signal, credentials: 'omit', cache: 'no-store', redirect: 'error',
  });
  const data = await response.json();
  if (!response.ok && !data?.error) throw new Error('OCR failed');
  return data;
}

export function openReceiptDialog({ openDialog, dialog, getRecord, safe, nativeApp, onPersonal, onCompany }) {
  const record = getRecord();
  const company = record.snapshot.kind === 'company';
  const onDevice = nativeApp && document.documentElement.dataset.receiptLocal === 'true'
    && typeof Worker === 'function' && typeof WebAssembly === 'object';
  const loopback = !nativeApp && location.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  const canScan = (onDevice || loopback) && typeof createImageBitmap === 'function';
  openDialog('识别票据', `<div class="receipt-view">
    <details class="receipt-source" open>
      <summary>票据原文</summary>
      <label>粘贴或修改文字
        <textarea maxlength="12000" rows="5" spellcheck="false" autocomplete="off"
          placeholder="${company ? '发票或银行回单上的日期、金额、编号' : '小票上的商户、日期、实付金额、订单号'}"></textarea>
      </label>
      <button type="button" class="button" data-extract disabled>提取字段</button>
      ${canScan ? `<details class="receipt-photo"><summary>从图片识别</summary>
        <label>选择图片（JPG 或 PNG）<input type="file" accept="image/jpeg,image/png"></label>
        <p class="muted">${onDevice ? '使用手机离线识别，图片不上传。' : '点击识别后，图片将发送到这台电脑的账有据服务，仅在本机处理。'}识别成功会替换上方文字。</p>
        <button type="button" class="button" data-scan disabled>在本机识别图片</button>
      </details>` : '<p class="muted">此环境不支持图片识别，可在系统相册中拷贝文字后粘贴。</p>'}
    </details>
    <img class="receipt-image" hidden alt="所选票据">
    <form class="receipt-review" autocomplete="off" hidden></form>
    <div role="status"></div>
  </div>`);
  const root = dialog.querySelector('.receipt-view');
  const source = root.querySelector('.receipt-source');
  const text = root.querySelector('textarea');
  const extract = root.querySelector('[data-extract]');
  const scan = root.querySelector('[data-scan]');
  const file = root.querySelector('input[type=file]');
  const image = root.querySelector('img');
  const form = root.querySelector('form');
  const status = root.querySelector('[role=status]');
  const controller = new AbortController();
  let preview;
  let imageUrl;
  let prepared;
  let recognizedImage = false;
  let pending = false;

  function active() {
    return dialog.open && root.isConnected && !controller.signal.aborted;
  }

  function clearImage() {
    if (imageUrl) URL.revokeObjectURL(imageUrl);
    image.hidden = true;
    image.removeAttribute('src');
    recognizedImage = false;
    prepared = imageUrl = undefined;
  }
  function dispose() {
    controller.abort();
    clearImage();
    text.value = '';
    if (file) file.value = '';
    root.remove();
  }
  dialog.addEventListener('close', dispose, { once: true });

  function updateControls() {
    extract.disabled = pending || !text.value.trim();
    text.disabled = pending;
    if (scan) scan.disabled = pending || !prepared;
    if (file) file.disabled = pending;
  }
  function invalidate() {
    form.hidden = true;
    form.replaceChildren();
    preview = undefined;
    status.textContent = '';
    updateControls();
  }
  function showPreview() {
    try {
      preview = readReceipt(text.value, company);
      source.open = false;
      form.innerHTML = receiptFields(preview, company, safe);
      form.hidden = false;
      status.textContent = '';
      form.querySelector('h3').focus();
    } catch (error) {
      status.textContent = error.message;
    }
  }
  text.addEventListener('input', invalidate);
  extract.addEventListener('click', () => {
    // Previously pasted text can still be valid when a new scan fails. Never
    // present that text as if it came from the newly selected picture.
    if (prepared && !recognizedImage) {
      clearImage();
      file.value = '';
    }
    showPreview();
  });
  file?.addEventListener('change', async () => {
    clearImage();
    invalidate();
    const selected = file.files[0];
    if (!selected) return;
    pending = true;
    updateControls();
    try {
      const blob = await prepareImage(selected, onDevice ? 1800 : 2400);
      if (!active()) return;
      prepared = blob;
      imageUrl = URL.createObjectURL(blob);
      image.src = imageUrl;
      image.hidden = false;
    } catch (error) {
      status.textContent = error.message;
    } finally {
      pending = false;
      updateControls();
    }
  });
  scan?.addEventListener('click', async () => {
    pending = true;
    invalidate();
    status.textContent = '正在本机识别…';
    try {
      const scanImage = onDevice ? scanOnDevice : scanOnComputer;
      const data = await scanImage(prepared, controller.signal);
      if (!active()) return;
      if (data.error) {
        status.textContent = data.error?.message || '识别失败，请粘贴文字';
        return;
      }
      text.value = data.text;
      recognizedImage = true;
      showPreview();
    } catch {
      if (active()) status.textContent = onDevice ? '本机离线识别失败，可换图重试或粘贴文字' : '无法连接本机识别服务，请粘贴文字';
    } finally {
      pending = false;
      updateControls();
    }
  });
  form.addEventListener('input', event => {
    status.textContent = '';
    if (event.target.name === 'duplicate') return;
    form.elements.duplicate.checked = false;
    form.querySelector('.receipt-duplicate').hidden = true;
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!preview || !active() || pending) return;
    if (getRecord().id !== record.id || getRecord().sequence !== record.sequence) {
      status.textContent = '账本已变更，请重新识别';
      return;
    }
    try {
      const result = reviewReceipt(record.snapshot, preview, Object.fromEntries(new FormData(form)), getRecord().preferences?.memory);
      const duplicate = receiptDuplicate(record.snapshot, result);
      if (duplicate && !form.elements.duplicate.checked) {
        const alert = form.querySelector('.receipt-duplicate');
        alert.querySelector('span').textContent = duplicate + '，已核对仍需继续';
        alert.hidden = false;
        form.elements.duplicate.focus();
        return;
      }
      dialog.close();
      dispose();
      if (company) onCompany(result);
      else onPersonal(result);
    } catch (error) {
      status.textContent = error.message;
    }
  });
}
