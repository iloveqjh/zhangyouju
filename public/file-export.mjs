export async function exportJson(contents, filename) {
  const json = JSON.stringify(contents, null, 2);
  if (location.protocol === 'capacitor:' || globalThis.Capacitor?.getPlatform?.() === 'android') {
    const plugin = globalThis.Capacitor?.Plugins?.LedgerExport;
    if (!plugin) throw new Error('此应用版本缺少文件导出组件。');
    await plugin.shareJson({ filename, json });
    return;
  }

  const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
