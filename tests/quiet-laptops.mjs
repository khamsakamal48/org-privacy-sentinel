/** Checks the weekly quiet-laptops list and its n8n workflow: node tests/quiet-laptops.mjs */
import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'n8n');
const code = fs.readFileSync(path.join(dir, 'quiet-laptops.js'), 'utf-8');
const run = (checkins, teams) => new Function('$', code)((n) => ({ all: () => (n === 'Get Teams' ? teams : checkins).map((json) => ({ json })) }))[0]?.json;
const ago = (d) => new Date(Date.now() - d * 86400000).toISOString();
const pc = (o) => ({ machine: 'PC-1|asha', hostname: 'PC-1', os_user: 'asha', email: 'team@example.com', platform: 'win32', last_seen: ago(1), ...o });
const teams = [{ email: 'Team@example.com ', team: 'Donor Care' }];

assert.equal(run([pc()], teams), undefined, 'all well: no email');
assert.match(run([pc({ last_seen: ago(9) })], teams).html, /Quiet for more than 7 days[\s\S]*asha[\s\S]*PC-1, Donor Care/);
assert.equal(run([pc(), pc({ hostname: 'OLD', last_seen: ago(90) })], teams), undefined, 'retired laptop forgotten');
assert.equal(run([pc(), pc({ hostname: 'vm', platform: 'linux', last_seen: ago(9) })], teams), undefined, 'cloud machine ignored');
assert.match(run([pc(), pc({ email: 'asha@personal.example' })], teams).html, /may be a personal login/);
assert.equal(run([pc()], []), undefined, 'team list unreadable: nobody is called unknown');
assert.match(run([{}], teams).html, /never seen[\s\S]*Donor Care/);
assert.doesNotMatch(run([pc({ last_seen: ago(9), os_user: '<img src=x>' })], teams).html, /<img/);

const wf = JSON.parse(fs.readFileSync(path.join(dir, 'checkin-workflow.json'), 'utf-8'));
assert.equal(wf.nodes.find((n) => n.name === 'Find Quiet Laptops').parameters.jsCode, code, 'checkin-workflow.json is out of step with quiet-laptops.js');
for (const [from, c] of Object.entries(wf.connections)) for (const t of [from, ...c.main.flat().map((x) => x.node)]) assert(wf.nodes.some((n) => n.name === t), t);
console.log('quiet-laptops: all checks passed');
