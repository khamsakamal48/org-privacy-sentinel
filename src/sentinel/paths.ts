/** Find the files a prompt, command or tool input refers to. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** Files people hand over as content. Source code is left to the Read check and the output check. */
const CODE_EXT = new Set([
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'py', 'pyi', 'ipynb', 'rb', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'php', 'pl', 'lua', 'swift',
  'sh', 'bash', 'zsh', 'fish', 'ps1', 'psm1', 'bat', 'cmd', 'r', 'rmd', 'jl', 'scala', 'css', 'scss', 'less', 'vue', 'svelte', 'exe', 'dll', 'so', 'dylib', 'msi', 'wasm', 'lock', 'toml', 'cfg', 'ini', 'mk',
]);
const SCRIPT_EXT = new Set(['js', 'mjs', 'cjs', 'ts', 'py', 'rb', 'pl', 'php', 'sh', 'bash', 'zsh', 'ps1', 'psm1', 'bat', 'cmd', 'r', 'jl', 'lua', 'sql', 'ipynb', 'vbs']);
const PROJECT_FILES = new Set(['package.json', 'package-lock.json', 'composer.json', 'composer.lock', 'tsconfig.json', 'license', 'license.md', 'makefile', 'dockerfile']);

const ext = (p: string): string => path.extname(p).slice(1).toLowerCase();
const isDir = (p: string): boolean => {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
};
const isFile = (p: string): boolean => {
  try { return fs.statSync(p).isFile(); } catch { return false; }
};

export function isContentFile(p: string): boolean {
  return !CODE_EXT.has(ext(p)) && !PROJECT_FILES.has(path.basename(p).toLowerCase()) && !/[\\/](?:node_modules|\.git)[\\/]/.test(p);
}

function clean(raw: string): string {
  let t = raw.trim().replace(/^@/, '').replace(/::\$DATA$/i, '');
  if (/^file:/i.test(t)) {
    t = t.replace(/^file:\/\/(?:localhost)?/i, '').replace(/^\/([A-Za-z]:)/, '$1');
    try { t = decodeURIComponent(t); } catch { /* keep as written */ }
  }
  const home = os.homedir();
  t = t
    .replace(/^~(?=[\\/]|$)/, home)
    .replace(/^(?:\$HOME|\$\{HOME\}|%USERPROFILE%|\$env:USERPROFILE|\$env:HOME)(?=[\\/]|$)/i, home);
  if (process.platform !== 'win32' && /^\.{0,2}\\/.test(t)) t = t.replace(/\\/g, '/');
  if (process.platform === 'win32') t = t.replace(/^\/(?:mnt\/)?([a-zA-Z])\//, '$1:\\');
  return t;
}

/** Expand * ? and ** against the disk, bounded. */
function expandGlob(pattern: string, base: string, max: number): string[] {
  const abs = path.isAbsolute(pattern) || /^[A-Za-z]:[\\/]/.test(pattern) ? pattern : path.join(base, pattern);
  const segs = abs.split(/[\\/]+/);
  const first = segs.findIndex((s) => /[*?[]/.test(s));
  if (first < 0) return [];
  let level = [segs.slice(0, first).join(path.sep) || path.sep];
  const toRe = (s: string) => new RegExp('^' + s.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
  const list = (d: string): string[] => {
    try { return fs.readdirSync(d).slice(0, 5000); } catch { return []; }
  };
  for (let i = first; i < segs.length && level.length; i++) {
    const next: string[] = [];
    for (const d of level) {
      if (next.length > max) break;
      if (segs[i] === '**') {
        next.push(d);
        for (const n of list(d)) if (n !== 'node_modules' && n !== '.git' && isDir(path.join(d, n))) level.push(path.join(d, n));
        continue;
      }
      let re: RegExp;
      try { re = toRe(segs[i]); } catch { continue; }
      for (const n of list(d)) if (re.test(n)) next.push(path.join(d, n));
    }
    level = next;
  }
  return level.filter(isFile).slice(0, max);
}

export interface PathHit { path: string; explicit: boolean }

export function findPaths(text: string, cwd: string, max = 400): PathHit[] {
  const out = new Map<string, PathHit>();
  let stats = 0;
  const bases = [cwd];
  const variants = [text];
  if (/\\[\s'"()&]/.test(text)) variants.push(text.replace(/\\([\s'"()&])/g, '$1'));

  const tokens = new Set<string>();
  const explicit = new Set<string>();
  for (const v of variants) {
    for (const m of v.matchAll(/"([^"\r\n]{1,500})"|'([^'\r\n]{1,500})'|`([^`\r\n]{1,500})`/g)) tokens.add(m[1] ?? m[2] ?? m[3]);
    for (const m of v.matchAll(/(?:^|\s)@(?:"([^"\r\n]{1,500})"|(\S{1,500}))/g)) {
      const t = (m[1] ?? m[2]).replace(/#L?\d.*$/, '');
      tokens.add(t);
      explicit.add(t);
    }
    for (const t of v.split(/[\s,;()<>|&=[\]{}"'`]+/)) if (t.length > 1 && t.length < 500) tokens.add(t.replace(/[.:!?]+$/, ''));
    for (const t of v.split(/[\s;<>|&"'`]+/)) if (t.length > 1 && t.length < 500) tokens.add(t.replace(/[.:!?,]+$/, ''));
    // Unquoted names with spaces: walk left from each extension, longest first.
    for (const line of v.split(/[\r\n]+/)) {
      for (const m of line.slice(0, 20_000).matchAll(/\.[A-Za-z0-9]{1,8}(?=$|[\s"'`,;:)!?.])/g)) {
        const end = (m.index as number) + m[0].length;
        const from = Math.max(0, end - 300);
        const seg = line.slice(from, end);
        if (!/\s/.test(seg)) continue;
        const cuts = [0, ...[...seg.matchAll(/[\s"'`(=@]+/g)].map((w) => (w.index as number) + w[0].length)].slice(-12);
        for (const c of cuts) tokens.add(seg.slice(c));
      }
    }
  }
  const all = [...tokens].slice(0, 6000);
  for (const t of all) {
    const c = clean(t);
    if (!/[\\/~]|^\.\.?$/.test(c) && bases.length > 12) continue;
    const abs = path.resolve(cwd, c);
    if (stats++ < 4000 && abs !== path.resolve(cwd) && isDir(abs) && bases.length < 12) bases.push(abs);
  }
  for (const t of all) {
    const c = clean(t).replace(/:\d+(?::\d+)?$/, '');
    if (!c || /^https?:/i.test(c)) continue;
    for (const b of bases) {
      if (out.size >= max) return [...out.values()];
      if (/[*?]/.test(c)) {
        // A bare "*" only means files when it stands alone in a command.
        for (const f of expandGlob(c, b, max - out.size)) out.set(f, { path: f, explicit: true });
        continue;
      }
      if (stats++ > 12_000) return [...out.values()];
      const abs = path.resolve(b, c);
      if (isFile(abs)) out.set(abs, { path: abs, explicit: explicit.has(t) || (out.get(abs)?.explicit ?? false) });
      if (path.isAbsolute(c)) break;
    }
  }
  return [...out.values()];
}

/** Content files a command can open, following the scripts it runs. */
export function filesForCommand(command: string, cwd: string): string[] {
  const found = new Set<string>();
  const visited = new Set<string>();
  const visit = (text: string, dir: string, depth: number): void => {
    for (const h of findPaths(text, dir)) {
      if (isContentFile(h.path)) found.add(h.path);
      if (depth < 2 && SCRIPT_EXT.has(ext(h.path)) && !visited.has(h.path)) {
        visited.add(h.path);
        try {
          if (fs.statSync(h.path).size < 1024 * 1024) {
            const body = fs.readFileSync(h.path, 'utf-8');
            visit(body, cwd, depth + 1);
            if (path.dirname(h.path) !== cwd) visit(body, path.dirname(h.path), depth + 1);
          }
        } catch {
          // unreadable script: its output is still checked
        }
      }
    }
  };
  visit(command, cwd, 0);
  return [...found];
}
