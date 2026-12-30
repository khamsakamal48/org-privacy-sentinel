/** PDF text, form fields, comments, links, attachments, and OCR of scanned pages. */
// @ts-nocheck: bundled by Bun, not tsc.
import { getDocumentProxy, extractImages, getResolvedPDFJS } from 'unpdf';
import { extractBuffer, type Extracted } from '../src/sentinel/extract.js';
import { ocrImage } from './ocr.js';

const BUDGET_MS = 40_000;
const MAX_PAGES = 1500;
const bad = (reason: string): Extracted => ({ status: 'unscannable', reason });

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

export async function readPdf(data: Buffer): Promise<Extracted> {
  const t0 = Date.now();
  let doc;
  try {
    doc = await getDocumentProxy(new Uint8Array(data));
  } catch (e) {
    return bad(/password/i.test(String(e?.name) + String(e?.message)) ? 'it is password-protected' : 'the PDF is damaged or could not be read');
  }
  try {
    if (doc.numPages > MAX_PAGES) return bad('it has too many pages to check');
    const { OPS } = await getResolvedPDFJS();
    const parts: string[] = [];
    const view: string[] = [];
    const meta = await doc.getMetadata().catch(() => null);
    if (meta) parts.push(JSON.stringify(meta.info ?? {}));
    for (const a of Object.values((await doc.getAttachments().catch(() => null)) ?? {})) {
      const inner = await extractBuffer(Buffer.from(a.content), String(a.filename ?? '').split('.').pop() ?? '', 1);
      if (inner.status === 'unscannable') return bad(`an attachment inside it: ${inner.reason}`);
      parts.push(inner.text);
    }
    for (let n = 1; n <= doc.numPages; n++) {
      if (Date.now() - t0 > BUDGET_MS) return bad('it has too many scanned pages to check in time');
      const page = await doc.getPage(n);
      const items = (await page.getTextContent()).items;
      // Two views: runs joined as laid out, and joined with no gaps, since a
      // PDF may place every letter of an address separately.
      const spaced = items.map((i) => (i.str ?? '') + (i.hasEOL ? '\n' : ' ')).join('');
      const tight = items.map((i) => (i.str ?? '') + (i.hasEOL ? '\n' : '')).join('');
      parts.push(spaced, tight);
      view.push(spaced.trim());
      for (const a of await page.getAnnotations()) parts.push([a.fieldValue, a.url, a.unsafeUrl, a.contentsObj?.str, a.titleObj?.str].filter((v) => typeof v === 'string').join('\n'));
      const ops = (await page.getOperatorList()).fnArray;
      let looked = 0;
      if (ops.some((f) => f === OPS.paintImageXObject || f === OPS.paintInlineImageXObject || f === OPS.paintImageMaskXObject)) {
        for (const img of await extractImages(doc, n)) {
          if (img.width < 60 || img.height < 12) continue;
          looked++;
          if (Date.now() - t0 > BUDGET_MS) return bad('it has too many scanned pages to check in time');
          const r = await ocrImage(toPnm(img));
          if (r.status === 'unscannable') return bad('a scanned page could not be read');
          parts.push(r.text);
          view.push(r.view ?? r.text);
        }
      }
      const paths = ops.filter((f) => f === OPS.constructPath).length;
      const masks = ops.some((f) => f === OPS.paintImageMaskXObject);
      if (!tight.trim() && !looked && (paths > 40 || masks)) return bad(`page ${n} shows text as drawings, which cannot be checked`);
    }
    return { status: 'ok', text: parts.join('\n'), view: view.filter(Boolean).join('\n\n') };
  } catch {
    return bad('the PDF could not be read completely');
  }
}
