/** Long base64 runs, found without one huge pattern: those overflow on attachments of several MB. */

const TABLE = new Uint8Array(128);
for (const c of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/') TABLE[c.charCodeAt(0)] = 1;
TABLE[45] = TABLE[95] = 2; // "-" and "_", used in links
const kind = (t: string, i: number): number => TABLE[t.charCodeAt(i)] ?? 0;

/** End of the unbroken run that starts at `i`. */
function runEnd(t: string, i: number, url: boolean): number {
  while (i < t.length && (kind(t, i) === 1 || (url && kind(t, i) === 2))) i++;
  return i;
}

/** After the line break at `i`, real or written as "\n" inside JSON; `i` itself when there is none. */
function afterBreak(t: string, i: number): number {
  for (const b of ['\r\n', '\n', '\\r\\n', '\\n']) if (t.startsWith(b, i)) return i + b.length;
  return i;
}

/** Base64 from `start`, across line breaks when it is folded. */
export function foldedRun(t: string, start: number): { data: string; end: number } {
  const lines: string[] = [];
  let at = start;
  for (;;) {
    const end = runEnd(t, at, false);
    lines.push(t.slice(at, end));
    const next = afterBreak(t, end);
    // Every line but the last is full.
    if (next === end || end - at < 20 || kind(t, next) !== 1) return { data: lines.join(''), end };
    at = next;
  }
}

/** Unbroken runs of 12 characters or more, and text folded at 60 to 76 characters. */
export function* base64Runs(t: string): Generator<string> {
  const START = /[A-Za-z0-9+/_-]{12}/g;
  for (let m = START.exec(t); m; m = START.exec(t)) {
    const end = runEnd(t, m.index, true);
    yield t.slice(m.index, end);
    START.lastIndex = end;
  }
  const LINE = /(?:^|\n)(?=[A-Za-z0-9+/]{60,76}\r?\n[A-Za-z0-9+/])/g;
  for (let m = LINE.exec(t); m; m = LINE.exec(t)) {
    const run = foldedRun(t, m.index + m[0].length);
    yield run.data;
    LINE.lastIndex = Math.max(run.end, m.index + 1);
  }
}
