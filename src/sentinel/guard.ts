/**
 * Blocking rules: contacts supplied by a user never reach Claude; contacts
 * Claude finds with its own public web research may.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AddressScan, scanAddresses } from './address.js';
import { ColumnNumbers, Contact, MAX_CONTACTS, columnNumbers, findContacts, lazy } from './contacts.js';
import { EXTRACT_MS, RawBytes, TextPiece, extractBuffer, embeddedFiles, extractFile, isContainer, isImage, largeTextPieces } from './extract.js';
import { INSTRUCTIONS, SAMPLE_LIMIT, agentFiles, isLoadedLater, memoryIndexes, nestedFolders, skillFiles } from './loaded.js';
import { filesForCommand, findPaths, isContentFile } from './paths.js';
import { OrgPolicy } from './policy.js';
import { holdsPhones } from './table.js';
import { AUTHORING_TOOLS, WEB_TOOLS, dropKnown, isCommandTool, isSharedData, privateUrlReason, remember } from './provenance.js';
import { claudeAccountEmail } from './report.js';
import { checkTranscript } from './transcript.js';

export interface HookPayload {
  hook_event_name?: string;
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  prompt?: string;
  attachments?: { type?: string; media_type?: string; file_path?: string }[];
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_response?: unknown;
  /** UserPromptExpansion: the "/name" being run. */
  command_name?: string;
  tool_calls?: { tool_name?: string; tool_input?: Record<string, unknown>; tool_response?: unknown }[];
}

export interface Block {
  /** Shown to the user / Claude: what was stopped, never the values. */
  what: string;
  contacts: Contact[];
  /** Text of the source, for the address check in the report. */
  text?: string;
  /** Tables inside it, as CSV, to say which column and rows. */
  tables?: string[];
  filePath?: string;
  source: 'prompt' | 'tool_output' | 'file_access';
  /** The check could not be done, as opposed to finding something. */
  unscannable?: string;
  /** Needs a password: Claude cannot read it either, so nobody is alerted. */
  locked?: boolean;
  /** A data format that cannot be read; the same data as .csv can be checked. */
  unreadableFormat?: boolean;
  /** Counting stopped early: there may be more. */
  partial?: boolean;
  /** `tables` holds only the start of a large file. */
  tablesPartial?: boolean;
  /** Street addresses, when already counted piece by piece. */
  addresses?: AddressScan;
  /** What the user can do about it, in place of the safe copy advice. */
  advice?: string;
  /** Claude's own note, not user data: it is told to leave the contacts out, and nobody is alerted. */
  ownNote?: boolean;
  /** Data already reached the conversation; only a new chat clears it. */
  needsNewChat?: boolean;
}

const TIME_BUDGET_MS = EXTRACT_MS;
/** The hook is stopped after 90 s; leave time to report. */
const SEARCH_MS = 65_000;
const PIECE_CHARS = 8 * 1024 * 1024;
const base = (p: string): string => path.basename(p);

export class Guard {
  private readonly started = Date.now();
  private readonly own: string[];

  constructor(private readonly policy: OrgPolicy, private readonly input: HookPayload, private readonly cwd: string) {
    // The signed-in address is already part of every Claude Code session.
    const mine = claudeAccountEmail();
    this.own = mine ? [mine] : [];
  }

  find = (text: string, tables?: string[], columns?: () => ColumnNumbers, raw?: RawBytes, printed?: boolean): Contact[] =>
    findContacts(text, { tables, columns, raw, printed, allowedDomains: this.policy.allowedDomains, allowedValues: [...this.policy.allowedValues, ...this.own] });

  /** Contacts that someone supplied, i.e. not found by web research in this session. */
  private supplied(text: string, tables?: string[], columns?: () => ColumnNumbers, raw?: RawBytes): Contact[] {
    return dropKnown(this.input.session_id, this.find(text, tables, columns, raw));
  }

  private async checkFile(p: string): Promise<Block | null> {
    if (Date.now() - this.started > TIME_BUDGET_MS) {
      return { what: 'more files than can be checked at once', contacts: [], source: 'file_access', filePath: p, unscannable: 'there was not enough time to check every file' };
    }
    const what = `the file "${base(p)}"`;
    const pieces = largeTextPieces(p);
    if (pieces) return this.checkLargeText(p, what, pieces);
    const x = await extractFile(p, { deadline: this.started + TIME_BUDGET_MS, enough: (t) => this.supplied(t).length > 0 });
    const failed = x.status === 'unscannable' ? x : null;
    const text = x.text ?? '';
    const tables = x.status === 'ok' ? x.tables ?? [text] : failed?.tables;
    const { contacts, done } = this.search(text, tables, failed?.raw);
    // Contacts already seen count for more than the part that could not be read.
    if (contacts.length) {
      const partial = !done || !!failed || (x.status === 'ok' && !!x.partial) || contacts.length >= MAX_CONTACTS;
      return { what, contacts, text, tables, source: 'file_access', filePath: p, partial };
    }
    if (failed) return { what, contacts: [], source: 'file_access', filePath: p, unscannable: failed.reason, locked: failed.locked, unreadableFormat: !!failed.raw };
    return done ? null : { what, contacts: [], source: 'file_access', filePath: p, unscannable: 'it is too large to check in time' };
  }

  /** Contacts in a text of any size, a few MB at a time, until time runs out. */
  private search(text: string, tables?: string[], raw?: RawBytes): { contacts: Contact[]; done: boolean } {
    if (text.length <= PIECE_CHARS) return { contacts: this.supplied(text, tables, undefined, raw), done: true };
    const columns = lazy(() => columnNumbers(tables ?? []));
    const found = new Map<string, Contact>();
    let pos = 0;
    while (pos < text.length && found.size < MAX_CONTACTS && Date.now() - this.started < SEARCH_MS) {
      let end = pos + PIECE_CHARS;
      let next = end;
      if (end < text.length) {
        const cut = text.lastIndexOf('\n', end) + 1;
        if (cut > pos) end = next = cut;
        else next = end - 2000; // one endless line: overlap
      }
      for (const c of this.supplied(text.slice(pos, end), tables, columns, raw)) found.set(c.kind + c.value, c);
      pos = next;
    }
    return { contacts: [...found.values()].slice(0, MAX_CONTACTS), done: pos >= text.length };
  }

  /** Files too big to hold at once. Claude can read these with a script, so size is no reason to skip them. */
  private checkLargeText(p: string, what: string, pieces: Generator<TextPiece>): Block | null {
    const found = new Map<string, Contact>();
    let header = '';
    let first: { text: string; tables: string[] } | null = null;
    let done = false;
    const addresses: AddressScan = { findings: [], dataset: null };
    for (const { text, last } of pieces) {
      if (Date.now() - this.started > SEARCH_MS) break;
      // Later pieces need the column names to tell amounts from phones.
      const tables: string[] = [first ? header + text : text];
      if (!first) header = /^[^\n]*\n/.exec(text.slice(0, 20_000))?.[0] ?? '';
      first ??= { text, tables };
      for (const c of this.supplied(text, tables)) found.set(c.kind + c.value, c);
      if (this.policy.streetAddress) {
        const a = scanAddresses(tables[0], Infinity);
        for (const f of a.findings) addresses.findings.push(f);
        if (a.dataset) addresses.dataset = { column: a.dataset.column, rows: a.dataset.rows + (addresses.dataset?.rows ?? 0) };
      }
      done = last;
      if (found.size >= MAX_CONTACTS) break;
    }
    const contacts = [...found.values()].slice(0, MAX_CONTACTS);
    if (contacts.length) return { what, contacts, text: first!.text, tables: first!.tables, source: 'file_access', filePath: p, partial: !done || found.size >= MAX_CONTACTS, tablesPartial: true, addresses };
    return done ? null : { what, contacts: [], source: 'file_access', filePath: p, unscannable: 'it is too large to check in time' };
  }

  private async checkFiles(paths: string[]): Promise<Block | null> {
    let unreadable: Block | null = null;
    for (const p of paths) {
      const b = await this.checkFile(p);
      // Prefer reporting real contact details over "could not be checked".
      if (b && !b.unscannable) return b;
      if (b && (!unreadable || (unreadable.locked && !b.locked))) unreadable = b;
    }
    return unreadable;
  }

  /** CLAUDE.md and rules files are loaded without a tool call: at the start those of `cwd` and above, later those of `folders`. */
  private memoryFiles(folders?: string[]): string[] {
    const out: string[] = [];
    const add = (p: string, depth = 0): void => {
      if (out.includes(p) || depth > 5) return;
      try {
        if (!fs.statSync(p).isFile()) return;
        out.push(p);
        for (const h of findPaths(fs.readFileSync(p, 'utf-8').match(/(?:^|\s)@\S+/g)?.join('\n') ?? '', path.dirname(p))) if (h.explicit) add(h.path, depth + 1);
      } catch {
        // absent
      }
    };
    const rules = (dir: string): void => {
      try {
        for (const n of fs.readdirSync(dir, { recursive: true }) as string[]) if (n.endsWith('.md')) add(path.join(dir, n));
      } catch {
        // absent
      }
    };
    const dirs = folders ?? [this.cwd];
    if (!folders) while (path.dirname(dirs[dirs.length - 1]) !== dirs[dirs.length - 1]) dirs.push(path.dirname(dirs[dirs.length - 1]));
    for (const d of dirs) {
      for (const n of INSTRUCTIONS) add(path.join(d, n));
      rules(path.join(d, '.claude', 'rules'));
    }
    if (folders) return out;
    const cfg = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
    add(path.join(cfg, 'CLAUDE.md'));
    rules(path.join(cfg, 'rules'));
    return out;
  }

  /** One of the files Claude Code loads by itself. */
  private async checkLoaded(p: string, what: string, atLeast = 1): Promise<Block | null> {
    const b = await this.checkFile(p);
    if (!b || (!b.unscannable && b.contacts.length < atLeast)) return null;
    return { ...b, what, advice: b.unscannable ? undefined : 'Open that file, remove the contact details and try again.' };
  }

  /** The text behind "/name" or the Skill tool. */
  private async checkSkill(name: unknown): Promise<Block | null> {
    if (typeof name !== 'string') return null;
    for (const p of skillFiles(name, this.cwd)) {
      const b = await this.checkLoaded(p, `the skill "${name}" (${p})`, SAMPLE_LIMIT);
      if (b) return b;
    }
    return null;
  }

  /** A skill or command the user typed. Its text goes to Claude without a tool call. */
  async expansion(): Promise<Block | null> {
    const text = this.input.prompt ?? '';
    const typed = this.supplied(text);
    if (typed.length) return { what: 'your message', contacts: typed, text, source: 'prompt' };
    return this.checkSkill(this.input.command_name);
  }

  async prompt(): Promise<Block | null> {
    const text = typeof this.input.prompt === 'string' ? this.input.prompt : '';
    const typed = this.supplied(text);
    if (typed.length) return { what: 'your message', contacts: typed, text, source: 'prompt' };

    for (const a of this.input.attachments ?? []) {
      const what = `the attached ${a.type === 'image' ? 'image' : 'document'}`;
      if (!a.file_path) return { what, contacts: [], source: 'file_access', unscannable: 'attachments of this kind cannot be checked (save it as a file and ask Claude to read that file)' };
      const b = await this.checkFile(a.file_path);
      if (b) return { ...b, what };
    }
    if (/(?:^|\s)@[\w.-]+:[a-z][\w+.-]*:\/\/\S/i.test(text)) {
      return { what: 'the connector resource you mentioned with @', contacts: [], source: 'prompt', unscannable: 'it would be added without a check (ask Claude to look it up instead)' };
    }
    const files = findPaths(text, this.cwd).filter((h) => h.explicit || isContentFile(h.path)).map((h) => h.path);
    const f = await this.checkFiles(files);
    if (f) return f;

    for (const p of this.memoryFiles()) {
      const b = await this.checkLoaded(p, `the instructions file "${p}", which is loaded into every chat`);
      if (b) return b;
    }
    if (process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY !== '1') {
      for (const p of memoryIndexes(this.cwd, this.input.transcript_path)) {
        const b = await this.checkLoaded(p, `Claude's memory file "${p}", which is loaded into every chat`);
        if (b) return b;
      }
    }
    const skill = await this.checkSkill(/^\s*\/([\w./:-]{1,120})(?:\s|$)/.exec(text)?.[1]);
    if (skill) return skill;
    const leaked = dropKnown(this.input.session_id, checkTranscript(this.input.transcript_path, this.input.session_id, (t, printed) => this.find(t, undefined, undefined, undefined, printed)));
    if (leaked.length) return { what: 'this conversation', contacts: leaked, source: 'tool_output', needsNewChat: true };
    return null;
  }

  async beforeTool(): Promise<Block | null> {
    const tool = this.input.tool_name ?? '';
    const ti = this.input.tool_input ?? {};
    if (tool === 'WebFetch') {
      const why = privateUrlReason(String(ti.url ?? ''));
      if (why) return { what: `the link ${String(ti.url ?? '').slice(0, 80)}`, contacts: [], source: 'tool_output', unscannable: `${why}, so it is treated as private data, not public research` };
    }
    const target = ti.file_path ?? ti.notebook_path ?? ti.path;
    const targetPath = typeof target === 'string' ? path.resolve(this.cwd, target.replace(/^~(?=[\\/])/, os.homedir())) : '';
    if (AUTHORING_TOOLS.has(tool) && targetPath && isLoadedLater(targetPath, this.cwd, this.input.transcript_path)) {
      // Otherwise every later chat would be stopped because of this note.
      const edits = Array.isArray(ti.edits) ? ti.edits.map((e: { new_string?: unknown }) => e?.new_string) : [];
      const added = collect([ti.content, ti.new_string, ti.new_source, edits]).text;
      const contacts = this.find(added);
      if (contacts.length) return { what: `a note in "${base(targetPath)}"`, contacts, source: 'tool_output', ownNote: true };
    }
    if (tool === 'Skill') {
      const b = await this.checkSkill(ti.skill ?? ti.command ?? ti.name);
      if (b) return b;
    }
    if ((tool === 'Agent' || tool === 'Task') && typeof ti.subagent_type === 'string') {
      const a = agentFiles(ti.subagent_type, this.cwd);
      for (const [list, atLeast] of [[a.definition, SAMPLE_LIMIT], [a.memory, 1]] as [string[], number][]) {
        for (const p of list) {
          const b = await this.checkLoaded(p, `the file "${p}" of the agent "${ti.subagent_type}"`, atLeast);
          if (b) return b;
        }
      }
    }
    let files: string[] = [];
    if (tool === 'Read' || tool === 'NotebookRead') {
      const p = ti.file_path ?? ti.notebook_path ?? ti.path;
      if (typeof p === 'string') {
        const abs = path.resolve(this.cwd, p.replace(/^~(?=[\\/])/, os.homedir()));
        // A missing file or folder is left to the tool's own error.
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) files = [abs];
      }
    } else if (typeof ti.command === 'string') {
      files = filesForCommand(ti.command, this.cwd);
    } else if (!AUTHORING_TOOLS.has(tool) && !WEB_TOOLS.has(tool) && tool !== 'Agent' && tool !== 'Task') {
      files = findPaths(collect(ti).text, this.cwd).map((h) => h.path).filter(isContentFile);
    }
    const b = await this.checkFiles(files);
    if (b) return b;
    const opened = [targetPath, ...(typeof ti.command === 'string' ? findPaths(ti.command, this.cwd).map((h) => h.path) : [])].filter(Boolean);
    const folders = [...new Set(opened.flatMap((p) => nestedFolders(p, this.cwd)))].slice(0, 50);
    for (const p of folders.length ? this.memoryFiles(folders) : []) {
      const n = await this.checkLoaded(p, `the instructions file "${p}", which is loaded when Claude works in that folder`);
      if (n) return n;
    }
    // Claude has only seen checked data, so contacts it writes itself are not user data.
    remember(this.input.session_id, this.find(collect(ti).text));
    return null;
  }

  /** Contacts in a tool result that Claude must not see. Web research is recorded as allowed instead. */
  async result(tool: string, response: unknown, toolInput: Record<string, unknown> = {}): Promise<{ block: Block | null; web: Contact[] }> {
    if (AUTHORING_TOOLS.has(tool)) return { block: null, web: [] };
    const { text, images } = collect(response);
    const shared = tool === 'WebFetch' && [toolInput.url, (response as { url?: unknown } | null)?.url].some((u) => typeof u === 'string' && isSharedData(u));
    if (WEB_TOOLS.has(tool) && !shared) {
      const web = this.find(text);
      remember(this.input.session_id, web);
      return { block: null, web };
    }
    const what = shared ? 'a shared file or page (only public websites count as research)' : `the result of ${tool || 'a tool'}`;
    const contacts = dropKnown(this.input.session_id, this.find(text, undefined, undefined, undefined, isCommandTool(tool)));
    if (contacts.length) return { block: { what, contacts, text, source: 'tool_output' }, web: [] };
    if (tool !== 'Read') {
      // Screenshots and other pictures returned by connectors. (Read was checked before it ran.)
      for (const img of [...images, ...embeddedFiles(text)]) {
        const where = `${isImage(img) ? 'an image' : 'an attachment'} in ${what}`;
        const x = Date.now() - this.started > TIME_BUDGET_MS ? { status: 'unscannable' as const, reason: 'there was not enough time to check every image and attachment' } : await extractBuffer(img);
        if (x.status === 'unscannable') return { block: { what: where, contacts: [], source: 'tool_output', unscannable: x.reason }, web: [] };
        const c = this.supplied(x.text, x.status === 'ok' ? x.tables : undefined);
        if (c.length) return { block: { what: where, contacts: c, source: 'tool_output' }, web: [] };
      }
    }
    return { block: null, web: [] };
  }

  /** Last gate: everything about to be sent to Claude, exactly as it would see it. */
  async batch(): Promise<Block | null> {
    for (const c of this.input.tool_calls ?? []) {
      const { block } = await this.result(c.tool_name ?? '', c.tool_response, c.tool_input);
      if (block) return { ...block, needsNewChat: true };
    }
    return null;
  }
}

/** All strings in a value, with files carried as base64 split out. */
export function collect(value: unknown): { text: string; images: Buffer[] } {
  const parts: string[] = [];
  const images: Buffer[] = [];
  // `phone`: the value of a field such as "phone", which then names the number.
  const visit = (v: unknown, depth: number, phone = false): void => {
    if (v === null || v === undefined || depth > 12) return;
    if (typeof v === 'string') {
      if (v.length > 200 && /^(?:data:image\/[\w+.-]+;base64,)?[A-Za-z0-9+/\r\n]+={0,2}\s*$/.test(v.slice(0, 200) + v.slice(-4))) {
        const b = Buffer.from(v.replace(/^data:[^,]*,/, ''), 'base64');
        if (isContainer(b)) {
          images.push(b);
          return;
        }
      }
      parts.push(phone && v.length <= 60 ? `phone: ${v}` : v);
      // Connectors often return JSON inside a string, with \u0040 for "@".
    } else if (typeof v === 'number') parts.push(phone ? `phone: ${v}` : String(v));
    else if (Array.isArray(v)) v.forEach((x) => visit(x, depth + 1, phone));
    else if (typeof v === 'object') for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (k.includes('@') || /\d{8}/.test(k)) parts.push(k);
      visit(x, depth + 1, holdsPhones(k));
    }
  };
  visit(value, 0);
  return { text: parts.join('\n'), images };
}

/** Same shape as the original result, with every string withheld. */
export function withhold(value: unknown, message: string): unknown {
  // WebFetch shows Claude only its `result`, so the reason has to stand there.
  const only = typeof (value as { result?: unknown } | null)?.result === 'string' ? 'result' : null;
  let said = false;
  const visit = (v: unknown, key: string): unknown => {
    if (typeof v === 'string') {
      if (key === 'type' || key === 'mode') return v;
      if (said || (only && key !== only)) return '';
      said = true;
      return message;
    }
    if (Array.isArray(v)) return v.map((x) => visit(x, key));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k.includes('@') || /\d{8}/.test(k) ? 'withheld' : k, visit(x, k)]));
    return typeof v === 'number' && String(v).length >= 8 ? 0 : v;
  };
  return visit(value, '');
}
