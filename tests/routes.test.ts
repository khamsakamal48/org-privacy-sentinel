/** The routes data can take to Claude, run in-process (tests/scenarios.mjs runs the same routes against the built program). Every contact here is invented. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { run } from '../src/sentinel/main';
import { collect, withhold } from '../src/sentinel/guard';
import { filesForCommand, findPaths, isContentFile } from '../src/sentinel/paths';
import { privateUrlReason } from '../src/sentinel/provenance';
import { makeSafeCopy } from '../src/sentinel/safecopy';
import { checkTranscript } from '../src/sentinel/transcript';
import { findContacts } from '../src/sentinel/contacts';
import { extractBuffer, largeTextPieces } from '../src/sentinel/extract';
import { extractFilePaths, readDataFile } from '../src/sentinel/files';

const EMAIL = 'asha.k@donormail.in';
const PHONE = '9876501234';
const root = path.resolve(__dirname, '..');
const formats = path.join(root, 'tests', 'fixtures', 'formats');
const KEYS = ['CLAUDE_PLUGIN_ROOT', 'XDG_CACHE_HOME', 'LOCALAPPDATA', 'CLAUDE_CONFIG_DIR', 'SENTINEL_WEBHOOK_URL'];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
let dir: string;
let n = 0;

const w = (name: string, data: string | Buffer): string => {
  const p = path.join(dir, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
  return p;
};
const hook = async (payload: Record<string, unknown>) => {
  const out = await run(JSON.stringify({ session_id: `r${++n}`, cwd: dir, ...payload }));
  return out ? JSON.parse(out) : null;
};
const prompt = (text: string, extra = {}) => hook({ hook_event_name: 'UserPromptSubmit', prompt: text, ...extra });
const before = (tool_name: string, tool_input: unknown, extra = {}) => hook({ hook_event_name: 'PreToolUse', tool_name, tool_input, ...extra });
const after = (tool_name: string, tool_response: unknown, extra = {}) => hook({ hook_event_name: 'PostToolUse', tool_name, tool_input: {}, tool_response, ...extra });

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-routes-'));
  process.env.CLAUDE_PLUGIN_ROOT = root;
  process.env.XDG_CACHE_HOME = process.env.LOCALAPPDATA = path.join(dir, 'cache');
  process.env.CLAUDE_CONFIG_DIR = path.join(dir, 'config');
  delete process.env.SENTINEL_WEBHOOK_URL;
  w('list.csv', `name,email,phone\nAsha,${EMAIL},${PHONE}\n`);
  w('clean.csv', 'city,total\nPune,12\n');
});
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  for (const k of KEYS) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
});

describe('messages', () => {
  test('an attachment with a path is checked, one without a path is stopped', async () => {
    expect((await prompt('see this', { attachments: [{ type: 'document', file_path: path.join(dir, 'list.csv') }] })).reason).toMatch(/attached document/);
    expect((await prompt('see this', { attachments: [{ type: 'image' }] })).reason).toMatch(/could not be checked/);
    expect(await prompt('see this', { attachments: [{ type: 'document', file_path: path.join(dir, 'clean.csv') }] })).toBeNull();
  });
  test('a connector resource mentioned with @ is stopped', async () => {
    expect((await prompt('use @crm:crm://donors/1')).reason).toMatch(/connector resource/);
  });
  test('CLAUDE.md, its imports and rules files are checked', async () => {
    w('mem/CLAUDE.md', 'See @people.csv');
    w('mem/people.csv', `x,${PHONE}`);
    w('rules/.claude/rules/team.md', `mail ${EMAIL}`);
    expect((await prompt('hi', { cwd: path.join(dir, 'mem') })).reason).toMatch(/instructions file/);
    expect((await prompt('hi', { cwd: path.join(dir, 'rules') })).reason).toMatch(/instructions file/);
  });
  test('a contact file is reported ahead of an unreadable one', async () => {
    w('broken.zip', Buffer.from('PK\x03\x04 broken'));
    expect((await prompt('compare broken.zip and list.csv')).reason).toMatch(/list\.csv/);
    expect((await prompt('open broken.zip')).reason).toMatch(/could not be checked/);
  });
  test('a password-protected file is stopped', async () => {
    fs.copyFileSync(path.join(formats, 'donors.zip'), path.join(dir, 'locked.zip'));
    const b = fs.readFileSync(path.join(dir, 'locked.zip'));
    for (let i = 0; i < b.length - 4; i++) if (b.readUInt32LE(i) === 0x02014b50) b[i + 8] |= 1;
    w('locked.zip', b);
    expect((await prompt('open locked.zip')).reason).toMatch(/password/);
  });
});

describe('tools', () => {
  test('Read: contacts denied, missing files and folders left to the tool', async () => {
    expect((await before('Read', { file_path: 'list.csv' })).hookSpecificOutput.permissionDecision).toBe('deny');
    expect(await before('Read', { file_path: 'missing.csv' })).toBeNull();
    expect(await before('Read', { file_path: dir })).toBeNull();
  });
  test('connector given a local file', async () => {
    expect((await before('mcp__files__open', { path: path.join(dir, 'list.csv') })).systemMessage).toMatch(/list\.csv/);
  });
  test('WebFetch of a private link is denied, a public page is not', async () => {
    expect((await before('WebFetch', { url: 'https://docs.google.com/x' })).systemMessage).toMatch(/private data/);
    expect(await before('WebFetch', { url: 'https://www.iitb.ac.in/contact' })).toBeNull();
  });
  test('web research may be reused in the same session only', async () => {
    const s = { session_id: 'web-1' };
    expect(await after('WebSearch', { results: ['pro@iitb-public.in'] }, s)).toBeNull();
    expect(await prompt('write to pro@iitb-public.in', s)).toBeNull();
    expect((await prompt('write to pro@iitb-public.in', { session_id: 'web-2' })).decision).toBe('block');
    expect((await prompt(`write to pro@iitb-public.in and ${EMAIL}`, s)).decision).toBe('block');
  });
  test('a long list on one public page is allowed', async () => {
    expect(await after('WebFetch', Array.from({ length: 25 }, (_, i) => `p${i}x@iitb-public.in`).join(' '))).toBeNull();
  });
  test('last gate stops the chat; Claude\'s own writing does not', async () => {
    const batch = (tool_name: string, tool_response: unknown) => hook({ hook_event_name: 'PostToolBatch', tool_calls: [{ tool_name, tool_response }] });
    expect((await batch('Bash', `Exit code 1\n${PHONE}`)).continue).toBe(false);
    expect(await batch('Write', { content: EMAIL })).toBeNull();
    expect(await batch('Bash', 'ok')).toBeNull();
  });
  test('an answer typed into a question box is withheld', async () => {
    expect((await after('AskUserQuestion', { answers: { Who: EMAIL } })).hookSpecificOutput.updatedToolOutput.answers.Who).toMatch(/Withheld/);
  });
  test('a picture that cannot be read is withheld', async () => {
    const data = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(600, 7)]).toString('base64');
    expect((await after('mcp__browser__shot', [{ type: 'image', source: { data } }])).systemMessage).toMatch(/an image in/);
  });
});

test('collect and withhold cover keys, numbers and nesting', () => {
  const v = { [EMAIL]: 1, phone: 9876501234, type: 'text', list: ['a', { b: 'c' }], none: null };
  expect(collect(v).text).toContain(EMAIL);
  expect(collect(v).text).toContain(PHONE);
  const out = withhold(v, 'MSG') as Record<string, unknown>;
  expect(JSON.stringify(out)).not.toMatch(/donormail|98765/);
  expect(out.type).toBe('text');
});

describe('the record of the chat', () => {
  const row = (o: unknown) => JSON.stringify(o) + '\n';
  const user = (content: unknown, extra = {}) => row({ type: 'user', message: { content }, ...extra });
  const find = (t: string, printed?: boolean) => findContacts(t, { printed });
  const check = (name: string, text: string) => checkTranscript(w(`t/${name}`, text), 'tr', find);

  test.each([
    ['command output', user(`<bash-stdout>${EMAIL}</bash-stdout>`), 1],
    ['failed tool', user([{ type: 'tool_result', tool_use_id: 'x', content: PHONE }]), 1],
    ['queued message', row({ type: 'attachment', attachment: { type: 'queued_command', prompt: EMAIL } }), 1],
    ['environment details', row({ type: 'attachment', attachment: { type: 'session_context', email: EMAIL } }), 0],
    ['one sample address in a skill', user(EMAIL, { isMeta: true }), 0],
    ['a list in a skill', user([1, 2, 3, 4, 5].map((i) => `a${i}x@donormail.in`).join(' '), { isMeta: true }), 5],
    ['damaged and foreign lines', `{"type":"user" broken\nnot json\n${row({ type: 'system', content: EMAIL })}`, 0],
    ['web result', row({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'w', name: 'WebSearch' }] } }) + user([{ type: 'tool_result', tool_use_id: 'w', content: 'pro@iitb-public.in' }]), 0],
    ['printed table', row({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'c', name: 'Bash' }] } }) + user([{ type: 'tool_result', tool_use_id: 'c', content: '61234  98765.50' }]), 0],
  ])('%s', (name, text, expected) => {
    expect(check(`${name}.jsonl`, text)).toHaveLength(expected as number);
  });
  test('only the new part is read, and a found problem is found again', () => {
    const p = w('t/grow.jsonl', user('hi'));
    expect(checkTranscript(p, 'g', find)).toHaveLength(0);
    fs.appendFileSync(p, user(EMAIL));
    expect(checkTranscript(p, 'g', find)).toHaveLength(1);
    expect(checkTranscript(p, 'g', find)).toHaveLength(1);
  });
  test('no record yet', () => {
    expect(checkTranscript(undefined, 'x', find)).toEqual([]);
    expect(checkTranscript(path.join(dir, 'none.jsonl'), 'x', find)).toEqual([]);
  });
});

describe('finding files', () => {
  const names = (text: string) => findPaths(text, dir).map((h) => path.relative(dir, h.path));
  test('the ways a file is written', () => {
    w('Donor List.csv', 'x');
    w('sub/more.csv', 'x');
    const file = path.join(dir, 'list.csv');
    expect(names('open Donor List.csv now')).toContain('Donor List.csv');
    expect(names('open Donor\\ List.csv')).toContain('Donor List.csv');
    expect(names('cd sub && cat more.csv')).toContain(path.join('sub', 'more.csv'));
    expect(names('cat l*.csv')).toContain('list.csv');
    expect(names('cat **/more.csv')).toContain(path.join('sub', 'more.csv'));
    expect(names(`open file://${file.replace(/^([A-Z]:)/, '/$1').replace(/\\/g, '/')}`)).toContain('list.csv');
    expect(names('see list.csv:12')).toContain('list.csv');
    expect(findPaths('look at @list.csv', dir)[0].explicit).toBe(true);
  });
  test('scripts are followed; code and project files are not content', () => {
    w('read.py', "open('list.csv')");
    w('go.sh', 'python3 read.py');
    expect(filesForCommand('sh go.sh', dir)).toContain(path.join(dir, 'list.csv'));
    expect(isContentFile('a/app.js') || isContentFile('package.json') || isContentFile('a/node_modules/x.csv')).toBe(false);
  });
  test('links that are not public research', () => {
    for (const u of ['http://intranet/x', 'http://10.0.0.1/x', 'http://[::1]/x', 'ftp://a.com/x', 'http://x.localtest.me', 'https://a.sharepoint.com/x', 'http://']) expect(privateUrlReason(u)).not.toBeNull();
    expect(privateUrlReason('iitb.ac.in/contact')).toBeNull();
  });
});

describe('safe copy', () => {
  test.each([['donors.csv', 'csv'], ['donors.xlsx', 'csv'], ['donors.docx', 'txt']])('%s', async (name, ext) => {
    const src = path.join(dir, 'copy', name.replace('.', '-'), name);
    fs.mkdirSync(path.dirname(src), { recursive: true });
    fs.copyFileSync(path.join(formats, name), src);
    const r = await makeSafeCopy(src);
    const again = await makeSafeCopy(src);
    expect(r.replaced).toBeGreaterThan(0);
    expect(r.outputs[0].endsWith(`.safe.${ext}`)).toBe(true);
    expect(again.outputs[0]).not.toBe(r.outputs[0]);
    for (const o of r.outputs) expect(findContacts(fs.readFileSync(o, 'utf-8'))).toEqual([]);
    expect(fs.readFileSync(r.key as string, 'utf-8')).toMatch(/^code,original\n(?:EMAIL|PHONE)_0001,/);
  });
  test('disguised contacts are removed, unreadable files refused', async () => {
    const hidden = Buffer.from(`${EMAIL} ${PHONE}`).toString('base64');
    const csv = await makeSafeCopy(w('copy/hidden.csv', `name,note\nAsha,${hidden}\n`));
    expect(fs.readFileSync(csv.outputs[0], 'utf-8')).toBe('name,note\nAsha,[REMOVED]\n');
    const txt = await makeSafeCopy(w('copy/hidden.txt', `a\n${hidden}\n`));
    expect(fs.readFileSync(txt.outputs[0], 'utf-8')).toContain('[LINE REMOVED]');
    await expect(makeSafeCopy(w('copy/bad.zip', Buffer.from('PK\x03\x04 broken')))).rejects.toThrow(/damaged/);
  });
  test('typed in the chat', async () => {
    w('copy/typed.csv', `a\n${EMAIL}\n`);
    expect((await prompt('safe copy "copy/typed.csv"')).reason).toMatch(/Safe copy made/);
    expect((await prompt('safe copy nothing.csv')).reason).toMatch(/no file found/);
  });
});

describe('reading files', () => {
  test('nested archives, gzip, and damaged data', async () => {
    const status = async (b: Buffer, ext = '') => (await extractBuffer(b, ext)).status;
    let nested: Buffer = Buffer.from('x');
    for (let i = 0; i < 6; i++) nested = zlib.gzipSync(nested);
    expect(await status(nested)).toBe('unscannable');
    expect(await status(Buffer.from([0x1f, 0x8b, 1, 2, 3]))).toBe('unscannable');
    expect(await status(Buffer.from('PAR1\0\0\0'), 'parquet')).toBe('unscannable');
    expect(await status(Buffer.alloc(0))).toBe('ok');
  });
  test.each(['utf-8', 'utf16le'] as const)('large %s text in pieces loses nothing', (enc) => {
    const p = w(`big-${enc}.txt`, Buffer.from('plain words here\n'.repeat(3000) + EMAIL, enc));
    const pieces = [...(largeTextPieces(p, 100, 4096) ?? [])];
    expect(pieces.length).toBeGreaterThan(5);
    expect(pieces[pieces.length - 1]).toMatchObject({ last: true });
    expect(pieces.map((x) => x.text).join('')).toContain(EMAIL);
  });
  test('an endless line is overlapped; binary and small files are not split', () => {
    const line = [...(largeTextPieces(w('line.txt', 'x'.repeat(4090) + EMAIL + 'x '.repeat(4000)), 100, 4096) ?? [])];
    expect(line.some((x) => x.text.includes(EMAIL))).toBe(true);
    expect(largeTextPieces(w('bin.dat', Buffer.alloc(9000, 0)), 100)).toBeNull();
    expect(largeTextPieces(path.join(dir, 'clean.csv'))).toBeNull();
  });
  test('Excel rows for the address notice', () => {
    const p = path.join(formats, 'donors.xlsx');
    expect(extractFilePaths(`open "${p}"`, dir)).toEqual([p]);
    expect(readDataFile(p, 100_000)?.text).toMatch(/,/);
  });
});
