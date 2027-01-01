/** Offline image text recognition (Tesseract, English), run in-process inside the compiled binary. */
// @ts-nocheck: WebAssembly glue without type declarations; bundled by Bun, not tsc.
import Core from 'tesseract.js-core/tesseract-core-simd-lstm.wasm.js';
import langFile from '../node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz' with { type: 'file' };
import { gunzipSync } from 'zlib';
import { readFileSync } from 'fs';
import type { Extracted, ExtractOptions } from '../src/sentinel/extract.js';

let ready;
async function engine() {
  ready ??= (async () => {
    const M = await Core({ print() {}, printErr() {} });
    M.FS.writeFile('eng.traineddata', gunzipSync(readFileSync(langFile)));
    const api = new M.TessBaseAPI();
    if (api.Init('.', 'eng', 1) !== 0) throw new Error('ocr init failed');
    return { M, api };
  })();
  return ready;
}

export async function ocrImage(data: Uint8Array, opts: ExtractOptions = {}): Promise<Extracted> {
  try {
    const { M, api } = await engine();
    M.FS.writeFile('/input', data);
    const seen = [];
    // Sideways and upside-down photos: retry rotated when little text is found upright.
    // 1, 8, 6, 3 are the EXIF codes for upright, left, right and upside down.
    for (const turn of [1, 8, 6, 3]) {
      if (seen.length && opts.deadline && Date.now() > opts.deadline) return { status: 'unscannable', reason: 'there was not enough time to check the image', text: seen.join('\n') };
      if (api.SetImageFile(turn, 0) === 1) return { status: 'unscannable', reason: 'the image could not be opened for checking' };
      api.Recognize(null);
      seen.push(api.GetUTF8Text());
      if (api.MeanTextConf() >= 75 && seen.at(-1).trim().length > 15) break;
    }
    return { status: 'ok', text: seen.join('\n'), view: seen.at(-1) };
  } catch {
    ready = undefined;
    return { status: 'unscannable', reason: 'the image could not be checked' };
  }
}
