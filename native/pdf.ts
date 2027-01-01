/** PDF text, form fields, comments, links, attachments, and OCR of scanned pages. */
// @ts-nocheck: bundled by Bun, not tsc.
import { getDocumentProxy, extractImages, getResolvedPDFJS } from 'unpdf';
import { MANY, Progress, extractBuffer, locked, type Extracted, type ExtractOptions } from '../src/sentinel/extract.js';
import { ocrImage } from './ocr.js';


function toPnm(i): Uint8Array {
  const { width, height, channels, data } = i;
  const gray = new Uint8Array(width * height);
  for (let k = 0; k < gray.length; k++) {
    const o = k * channels;
    gray[k] = channels >= 3 ? (data[o] * 77 + data[o + 1] * 150 + data[o + 2] * 29) >> 8 : data[o];
  }
  const head = new TextEncoder().encode(`P5\n${width} ${height}\n255\n`);
  const out = new Uint8Array(head.length + gray.length);
  out.set(head);
  out.set(gray, head.length);
  return out;
}

export async function readPdf(data: Buffer, opts: ExtractOptions = {}): Promise<Extracted> {
  const progress = new Progress(opts);
  const parts: string[] = [];
  const view: string[] = [];
  let failure = '';
  const add = (...t: string[]) => t.forEach((x) => { parts.push(x); progress.add(x); });
  // Whatever was read before a problem is still checked.
  const bad = (reason: string): Extracted => ({ status: 'unscannable', reason, text: parts.join('\n') });
  const enough = (): Extracted => ({ status: 'ok', text: parts.join('\n'), partial: true });
  let doc;
  try {
    doc = await getDocumentProxy(new Uint8Array(data));
  } catch (e) {
    return /password/i.test(String(e?.name) + String(e?.message)) ? locked() : bad('the PDF is damaged or could not be read');
  }
  try {
    const { OPS } = await getResolvedPDFJS();
    const meta = await doc.getMetadata().catch(() => null);
    if (meta) add(JSON.stringify(meta.info ?? {}));
    for (const a of Object.values((await doc.getAttachments().catch(() => null)) ?? {})) {
      const inner = await extractBuffer(Buffer.from(a.content), String(a.filename ?? '').split('.').pop() ?? '', 1, opts);
      if (inner.text) add(inner.text);
      if (inner.status === 'unscannable') failure ||= `an attachment inside it: ${inner.reason}`;
    }
    // The text of every page first; pictures of text are slow, so they come last.
    const pictures = [];
    for (let n = 1; n <= doc.numPages; n++) {
      if (progress.canStop()) return enough();
      if (progress.outOfTime()) return bad('it has too many pages to check in time');
      const page = await doc.getPage(n);
      const items = (await page.getTextContent()).items;
      // Two views: runs joined as laid out, and joined with no gaps, since a
      // PDF may place every letter of an address separately.
      const spaced = items.map((i) => (i.str ?? '') + (i.hasEOL ? '\n' : ' ')).join('');
      const tight = items.map((i) => (i.str ?? '') + (i.hasEOL ? '\n' : '')).join('');
      add(spaced, tight);
      view[n] = spaced.trim();
      for (const a of await page.getAnnotations()) add([a.fieldValue, a.url, a.unsafeUrl, a.contentsObj?.str, a.titleObj?.str].filter((v) => typeof v === 'string').join('\n'));
      const ops = (await page.getOperatorList()).fnArray;
      const paths = ops.filter((f) => f === OPS.constructPath).length;
      const masks = ops.some((f) => f === OPS.paintImageMaskXObject);
      const drawn = !tight.trim() && (paths > 40 || masks);
      if (ops.some((f) => f === OPS.paintImageXObject || f === OPS.paintInlineImageXObject || f === OPS.paintImageMaskXObject)) pictures.push({ n, drawn });
      else if (drawn) failure ||= `page ${n} shows text as drawings, which cannot be checked`;
      page.cleanup();
    }
    for (const { n, drawn } of pictures) {
      let looked = 0;
      if (progress.canStop(pictures.length > MANY)) return enough();
      if (progress.outOfTime()) return bad('it has too many scanned pages to check in time');
      for (const img of await extractImages(doc, n)) {
        if (img.width < 60 || img.height < 12) continue;
        looked++;
        if (progress.canStop()) return enough();
        if (progress.outOfTime()) return bad('it has too many scanned pages to check in time');
        const r = await ocrImage(toPnm(img), opts);
        if (r.text) add(r.text);
        if (r.status === 'unscannable') {
          failure ||= 'a scanned page could not be read';
          continue;
        }
        view[n] += '\n' + (r.view ?? r.text);
      }
      if (!looked && drawn) failure ||= `page ${n} shows text as drawings, which cannot be checked`;
    }
    if (failure) return bad(failure);
    return { status: 'ok', text: parts.join('\n'), view: view.filter(Boolean).join('\n\n') };
  } catch {
    return bad('the PDF could not be read completely');
  }
}
