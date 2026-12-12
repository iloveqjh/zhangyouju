// Appended at build time to the precompiled, non-SIMD LSTM core. The host
// transfers both buffers. There is no language download or persistent cache.
self.onmessage = async ({ data: { image, model } }) => {
  try {
    const engine = await TesseractCore();
    engine.FS.writeFile('/chi_sim.traineddata', new Uint8Array(model));
    engine.FS.writeFile('/input', new Uint8Array(image));
    const api = new engine.TessBaseAPI();
    if (api.Init(null, 'chi_sim', 1, null) !== 0) throw new Error('model');
    api.SetVariable('tessedit_pageseg_mode', '6');
    if (api.SetImageFile(1, 0) === 1) throw new Error('image');
    api.Recognize(null);
    const text = api.GetUTF8Text().trim();
    api.End();
    self.postMessage({ text });
  } catch {
    self.postMessage({ failed: true });
  }
};
