/** Entry point of the compiled binary: the hook plus the PDF and image readers. */
import { registerReaders } from '../src/sentinel/extract.js';
import { main } from '../src/sentinel/cli.js';

registerReaders({
  // Loaded on demand: most prompts involve no PDF or image.
  pdf: async (b, opts) => (await import('./pdf.js')).readPdf(b, opts),
  image: async (b, opts) => (await import('./ocr.js')).ocrImage(b, opts),
});
void main();
