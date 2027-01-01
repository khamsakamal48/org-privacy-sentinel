/**
 * Files Claude Code puts into a chat by itself, without a tool call: memory,
 * skills, agents, and the instructions of a folder Claude works in.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Skills and agents often cite a sample address or two: of 5,500 installed ones
 * about 2% do, and none cites three. From here on it is a list.
 */
export const SAMPLE_LIMIT = 3;

const configDir = (): string => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const isFile = (p: string): boolean => {
  try { return fs.statSync(p).isFile(); } catch { return false; }
};
const read = (p: string): string => {
  try { return fs.readFileSync(p, 'utf-8'); } catch { return ''; }
};
const unique = (l: string[]): string[] => [...new Set(l)];

function parents(from: string): string[] {
  const out = [from];
  for (let d = from; path.dirname(d) !== d; ) out.push((d = path.dirname(d)));
  return out;
}

/** The repository that `cwd` belongs to; for a git worktree, the main one. */
function projectRoot(cwd: string): string {
  for (const d of parents(cwd)) {
    const git = path.join(d, '.git');
    if (isFile(git)) {
      const m = /^gitdir:\s*(.+?)[\\/]\.git[\\/]worktrees[\\/]/m.exec(read(git));
      return m ? path.resolve(d, m[1]) : d;
    }
    if (fs.existsSync(git)) return d;
  }
  return cwd;
}

/** Folders that may hold this project's auto memory. */
export function memoryDirs(cwd: string, transcript?: string): string[] {
  const projects = path.join(configDir(), 'projects');
  const slug = (p: string): string => path.join(projects, p.replace(/[^A-Za-z0-9]/g, '-'), 'memory');
  const out = [slug(projectRoot(cwd)), slug(cwd)];
  if (transcript) out.push(path.join(path.dirname(transcript), 'memory'));
  if (process.env.CLAUDE_CODE_PROJECT_DIR_NAME) out.push(path.join(projects, process.env.CLAUDE_CODE_PROJECT_DIR_NAME, 'memory'));
  for (const s of [configDir(), ...parents(cwd).map((d) => path.join(d, '.claude'))].flatMap((d) => [path.join(d, 'settings.json'), path.join(d, 'settings.local.json')])) {
    const m = /"autoMemoryDirectory"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(read(s));
    if (!m) continue;
    try { out.push(path.resolve((JSON.parse(m[1]) as string).replace(/^~(?=[\\/]|$)/, os.homedir()))); } catch { /* damaged settings */ }
  }
  return unique(out);
}

/** Loaded at the start of every chat. The other notes are read with the Read tool, which is checked. */
export const memoryIndexes = (cwd: string, transcript?: string): string[] => memoryDirs(cwd, transcript).map((d) => path.join(d, 'MEMORY.md')).filter(isFile);

const claudeDirs = (cwd: string): string[] => unique([configDir(), ...parents(cwd).map((d) => path.join(d, '.claude'))]);
const nameOf = (file: string): string => /^---\r?\n[\s\S]*?^name:\s*["']?([^"'\r\n]+?)["']?\s*$/m.exec(read(file).slice(0, 4000))?.[1] ?? '';

/** The files behind "/name" or the Skill tool. Plugin skills are left to the check of the chat itself. */
export function skillFiles(name: string, cwd: string): string[] {
  const parts = name.replace(/^\//, '').split(':');
  const last = parts.pop() ?? '';
  if (!/^[\w. -]+$/.test(last) || /^\.+$/.test(last)) return [];
  const dirs = claudeDirs(cwd);
  // "/apps/web:deploy" is the skill of a subfolder; "/frontend:component" a command in one.
  if (parts.length) dirs.push(path.join(path.resolve(cwd, parts.join('/')), '.claude'));
  const out: string[] = [];
  for (const d of dirs) {
    out.push(path.join(d, 'skills', last, 'SKILL.md'), path.join(d, 'commands', ...parts, `${last}.md`));
    try {
      for (const n of fs.readdirSync(path.join(d, 'skills'))) {
        const f = path.join(d, 'skills', n, 'SKILL.md');
        if (nameOf(f) === last) out.push(f);
      }
    } catch { /* no skills here */ }
  }
  return unique(out).filter(isFile);
}

/** The definition of a subagent, and the memory it keeps. */
export function agentFiles(name: string, cwd: string): { definition: string[]; memory: string[] } {
  if (!/^[\w. -]+$/.test(name) || /^\.+$/.test(name)) return { definition: [], memory: [] };
  const definition: string[] = [];
  const memory: string[] = [];
  for (const d of claudeDirs(cwd)) {
    for (const m of ['agent-memory', 'agent-memory-local']) memory.push(path.join(d, m, name, 'MEMORY.md'));
    try {
      for (const n of fs.readdirSync(path.join(d, 'agents'), { recursive: true }) as string[]) {
        const f = path.join(d, 'agents', n);
        if (n.endsWith('.md') && (path.basename(n, '.md') === name || nameOf(f) === name)) definition.push(f);
      }
    } catch { /* no agents here */ }
  }
  return { definition: definition.filter(isFile), memory: memory.filter(isFile) };
}

export const INSTRUCTIONS = ['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', path.join('.claude', 'CLAUDE.md')];

/** Instructions of the subfolders between `cwd` and a file: loaded once Claude opens that file. */
export function nestedFolders(file: string, cwd: string): string[] {
  const inside = path.relative(cwd, path.dirname(file));
  if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) return [];
  return parents(path.dirname(file)).slice(0, inside.split(path.sep).length);
}

/** Will what is written to this file come back into later chats by itself? */
export function isLoadedLater(file: string, cwd: string, transcript?: string): boolean {
  const name = path.basename(file).toLowerCase();
  if (['claude.md', 'claude.local.md', 'agents.md'].includes(name)) return true;
  if (/[\\/]\.claude[\\/](?:rules|agent-memory(?:-local)?)[\\/].*\.md$/i.test(file)) return true;
  return name.endsWith('.md') && memoryDirs(cwd, transcript).some((d) => !path.relative(d, file).startsWith('..') && !path.isAbsolute(path.relative(d, file)));
}
