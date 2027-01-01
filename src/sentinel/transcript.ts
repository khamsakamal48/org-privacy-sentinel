/**
 * Safety net: check what actually reached the conversation.
 *
 * Some routes have no hook of their own ("!" shell commands, resumed chats from
 * before the plugin, editor selections). They all end up in the session
 * transcript, so each new prompt first checks the part added since last time.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { getCacheDir } from '../hook/setup.js';
import { Contact } from './contacts.js';
import { SAMPLE_LIMIT } from './loaded.js';
import { WEB_TOOLS, isCommandTool, isSharedData, remember } from './provenance.js';

/** Transcript attachments that carry user content (others describe the environment). */
const CONTENT_ATTACHMENT = /file|pdf|image|memory|selected|edit|resource|queued|output|paste|notebook|diagnostic/i;

interface State { offset: number; web: string[]; /** Calls of command tools. */ commands?: string[]; tainted: boolean }

function strings(v: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 10 || v === null || v === undefined) return out;
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out, depth + 1));
  else if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (o.type === 'base64' && typeof o.data === 'string') return out;
    Object.values(o).forEach((x) => strings(x, out, depth + 1));
  }
  return out;
}

export function checkTranscript(p: string | undefined, session: string | undefined, find: (text: string, printed?: boolean) => Contact[]): Contact[] {
  if (!p) return [];
  let size: number;
  try {
    size = fs.statSync(p).size;
  } catch {
    return []; // first prompt of a new session: nothing written yet
  }
  const stateFile = path.join(getCacheDir(), `sentinel-seen-${crypto.createHash('sha256').update(p).digest('hex').slice(0, 24)}.json`);
  let st: State = { offset: 0, web: [], tainted: false };
  try {
    st = JSON.parse(fs.readFileSync(stateFile, 'utf-8')) as State;
    // A remembered problem is looked up again from the start, so the report is accurate.
    if (st.tainted || st.offset > size) st = { offset: 0, web: [], tainted: false };
  } catch {
    // no state yet
  }
  const buf = Buffer.alloc(size - st.offset);
  const fd = fs.openSync(p, 'r');
  try {
    fs.readSync(fd, buf, 0, buf.length, st.offset);
  } finally {
    fs.closeSync(fd);
  }
  const end = buf.lastIndexOf(10) + 1;
  const web = new Set(st.web);
  const commands = new Set(st.commands);
  const found: Contact[] = [];
  for (const line of buf.subarray(0, end).toString('utf-8').split('\n')) {
    if (!line.startsWith('{')) continue;
    if (!/"type":\s*"(?:user|attachment|assistant)"/.test(line)) continue;
    let row: { type?: string; isMeta?: boolean; message?: { content?: unknown }; attachment?: { type?: string } };
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row.type === 'assistant') {
      const content = row.message?.content;
      if (Array.isArray(content)) for (const b of content) {
        if (b?.type !== 'tool_use') continue;
        if (WEB_TOOLS.has(b.name)) {
          if (!(b.input?.url && isSharedData(String(b.input.url)))) web.add(b.id);
        }
        else if (isCommandTool(String(b.name))) commands.add(b.id);
      }
    } else if (row.type === 'attachment') {
      if (CONTENT_ATTACHMENT.test(row.attachment?.type ?? '')) found.push(...find(strings(row.attachment).join('\n')));
    } else if (row.type === 'user') {
      const content = row.message?.content;
      const blocks = Array.isArray(content) ? content : [content];
      for (const b of blocks) {
        const hits = find(strings(b?.type === 'tool_result' ? b.content : b).join('\n'), b?.type === 'tool_result' && commands.has(b.tool_use_id));
        if (b?.type === 'tool_result' && web.has(b.tool_use_id)) remember(session, hits);
        else if (!row.isMeta || hits.length >= SAMPLE_LIMIT) found.push(...hits);
      }
    }
  }
  fs.mkdirSync(getCacheDir(), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify({ offset: st.offset + end, web: [...web].slice(-5000), commands: [...commands].slice(-5000), tainted: found.length > 0 }));
  return found;
}
