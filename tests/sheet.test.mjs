// node --test tests/
// Checks the Sheet data layer (src/api/compat.js) against a stand-in for the
// web app in sheet/Code.gs, plus Code.gs's own cell encoding.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createSheetCompat, matches, sorter } from '../src/api/compat.js';

// ---------------------------------------------------------------- Code.gs cells
const gs = vm.createContext({ JSON, Date, String, Number, Object, Array });
vm.runInContext(fs.readFileSync(new URL('../sheet/Code.gs', import.meta.url), 'utf8'), gs);

test('cells: every kind of value comes back as it went in', () => {
  const values = ['plain text', '', ' padded ', '3', 'true', 'null', '"quoted"', '=SUM(A1)', '+1', '-dash', '@me', "'apos",
    '{not json', '[1, 2]', '1/2', '2026-12-18T10:00:00.000Z', 'line\nbreak', 0, 3.5, -2, true, false, null,
    [1, 'a', { b: 2 }], { nested: { deep: [true] } }, 'Ünïcode ✓'];
  for (const v of values) {
    const cell = gs.enc_(v);
    assert.ok(!/^[=+@]/.test(cell), `a cell must never start a formula: ${cell}`);
    assert.deepEqual(gs.dec_(cell), v, `round trip of ${JSON.stringify(v)} via ${cell}`);
  }
  assert.equal(gs.enc_(undefined), '');
  assert.equal(gs.dec_(''), undefined);
  assert.throws(() => gs.enc_('x'.repeat(60000)), /too long/);
});

// ---------------------------------------------------------------- stand-in Sheet
function fakeSheet(initial = {}) {
  const s = { entities: structuredClone(initial), seq: 1, log: [], down: false, calls: [], hold: null };
  const t = () => new Date().toISOString();
  const reply = (o) => ({ json: async () => structuredClone(o) });
  s.handEdit = (entity, id, patch) => {
    const r = s.entities[entity].find((x) => x.id === id);
    Object.assign(r, patch, { updated_date: t() });
    s.log.push({ seq: ++s.seq, entity, id, op: 'update' });
  };
  s.fetch = async (url, opts = {}) => {
    if (s.down) throw new TypeError('Failed to fetch');
    if (s.hold) await s.hold;
    if (!opts.method) {
      const q = new URL(url).searchParams;
      s.calls.push(q.has('since') ? 'since' : 'all');
      if (q.get('key') !== 'K') return reply({ ok: false, error: 'That key is wrong.' });
      if (!q.has('since')) return reply({ ok: true, seq: s.seq, entities: s.entities });
      const since = Number(q.get('since'));
      const changes = s.log.filter((c) => c.seq > since).map((c) => {
        const r = (s.entities[c.entity] || []).find((x) => x.id === c.id);
        return r ? { ...c, data: r } : { ...c, op: 'delete' };
      });
      return reply({ ok: true, seq: s.seq, changes });
    }
    const body = JSON.parse(opts.body);
    s.calls.push(body.ops.map((o) => o.op).join(','));
    const results = body.ops.map((o) => {
      const list = (s.entities[o.entity] ||= []);
      const i = list.findIndex((x) => x.id === o.id);
      if (o.op === 'delete') { if (i >= 0) list.splice(i, 1); s.log.push({ seq: ++s.seq, entity: o.entity, id: o.id, op: 'delete' }); return { ok: true, id: o.id }; }
      if (o.op === 'patch' && i < 0) return { ok: false, error: 'That record no longer exists.' };
      const rec = { ...(i >= 0 ? list[i] : {}), ...(o.data || o.patch), id: o.id, updated_date: t() };
      if (i >= 0) list[i] = rec; else list.push(rec);
      s.log.push({ seq: ++s.seq, entity: o.entity, id: o.id, op: i >= 0 ? 'update' : 'create' });
      return { ok: true, id: o.id, data: rec };
    });
    return reply({ ok: true, seq: s.seq, results });
  };
  return s;
}

function memoryStorage(init = {}) {
  const m = new Map(Object.entries(init));
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m };
}

// Timers the test steps by hand.
function clock() {
  let jobs = [];
  return {
    setTimeout: (f, ms) => { jobs.push({ f, ms }); return jobs.length; },
    async run(maxMs = Infinity) {
      const due = jobs.filter((j) => j.ms <= maxMs);
      jobs = jobs.filter((j) => j.ms > maxMs);
      for (const j of due) await j.f();
      await new Promise((r) => setImmediate(r));
    },
    pending: () => jobs.length,
  };
}
const settle = () => new Promise((r) => setImmediate(r));

const ENTRIES = {
  CardEntry: [
    { id: 'a', name: 'Ash', folder_id: 'f1', cost: 2, tags: ['fire'], created_date: '2026-01-01T00:00:00.000Z' },
    { id: 'b', name: 'birch', folder_id: 'f1', cost: 5, tags: ['wood', 'fire'], created_date: '2026-01-02T00:00:00.000Z' },
    { id: 'c', name: 'Cedar', folder_id: 'f2', created_date: '2026-01-03T00:00:00.000Z' },
  ],
  User: [{ id: 'u1', full_name: 'Reigan', role: 'admin' }],
};

function client(sheet, extra = {}) {
  const c = clock();
  const errors = [];
  const api = createSheetCompat({
    url: 'https://script.example/exec', key: 'K', fetch: sheet.fetch, storage: extra.storage || memoryStorage(),
    setTimeout: c.setTimeout, pollMs: 3000, onSaveError: (m) => errors.push(m), ...extra,
  });
  return { api, clock: c, errors };
}

// ---------------------------------------------------------------- tests
test('reads and filters like the old database', async () => {
  const { api } = client(fakeSheet(ENTRIES));
  const E = api.entities.CardEntry;
  assert.deepEqual((await E.list()).map((r) => r.id), ['c', 'b', 'a'], 'newest first by default');
  assert.deepEqual((await E.filter({ folder_id: 'f1' }, 'cost')).map((r) => r.id), ['a', 'b']);
  assert.deepEqual((await E.filter({ id: { $in: ['a', 'c'] } })).map((r) => r.id), ['c', 'a']);
  assert.deepEqual((await E.filter({ tags: 'fire' }, 'name')).map((r) => r.id), ['a', 'b'], 'a value matches inside a list');
  assert.deepEqual((await E.filter({ name: { $regex: '^b', $options: 'i' } })).map((r) => r.id), ['b']);
  assert.deepEqual((await E.filter({ cost: { $exists: false } })).map((r) => r.id), ['c']);
  assert.deepEqual((await E.filter({ $or: [{ cost: { $gte: 5 } }, { folder_id: 'f2' }] }, '-cost')).map((r) => r.id), ['b', 'c'],
    'nulls last when descending');
  assert.equal((await E.get('a')).name, 'Ash');
  await assert.rejects(E.get('zzz'), (e) => e.status === 404);
  const page = await E.list({ limit: 2 });
  assert.equal(page.items.length, 2); assert.equal(page.has_more, true); assert.equal(page.next_cursor, '2');
});

test('matches and sorter edge cases', () => {
  assert.equal(matches({ x: null }, { x: null }), true);
  assert.equal(matches({}, { x: null }), true);
  assert.equal(matches({ x: 1 }, { x: { $ne: null } }), true);
  assert.equal(matches({ x: 'a' }, { x: { $nin: ['b'] } }), true);
  assert.throws(() => matches({ x: 1 }, { x: { $where: 1 } }), /Unsupported/);
  const rows = [{ id: '1', n: 'b' }, { id: '2' }, { id: '3', n: 'a' }];
  assert.deepEqual([...rows].sort(sorter('n')).map((r) => r.id), ['2', '3', '1'], 'nulls first ascending');
});

test('a change shows at once and is sent in the background, batched', async () => {
  const sheet = fakeSheet(ENTRIES);
  const { api, clock: c } = client(sheet);
  await api.ready;
  const events = [];
  api.entities.CardEntry.subscribe((e) => events.push(`${e.type}:${e.id}`));
  sheet.calls.length = 0;
  const updated = await api.entities.CardEntry.update('a', { name: 'Ashen' });
  await api.entities.CardEntry.update('a', { cost: 3 });
  const made = await api.entities.CardEntry.create({ name: 'Elm', folder_id: 'f1' });
  assert.equal(updated.name, 'Ashen');
  assert.equal(made.created_by, null, 'nobody picked a name yet');
  assert.deepEqual(events, ['update:a', 'update:a', `create:${made.id}`], 'listeners hear about it right away');
  assert.equal((await api.entities.CardEntry.get('a')).cost, 3);
  assert.deepEqual(sheet.calls, [], 'nothing sent yet: the screen didn’t wait');
  await c.run(150);
  assert.deepEqual(sheet.calls, ['patch,create'], 'the two edits to "a" went as one patch, in one request');
  const a = sheet.entities.CardEntry.find((r) => r.id === 'a');
  assert.equal(a.name, 'Ashen'); assert.equal(a.cost, 3);
  assert.ok(sheet.entities.CardEntry.find((r) => r.id === made.id));
  assert.equal(api.pendingCount(), 0);
});

test('when the Sheet can’t be reached, changes wait, survive a reload and are sent later', async () => {
  const sheet = fakeSheet(ENTRIES);
  const storage = memoryStorage();
  const first = client(sheet, { storage });
  await first.api.ready;
  sheet.down = true;
  await first.api.entities.CardEntry.update('b', { name: 'Birch' });
  await first.clock.run(150); // fails
  await first.clock.run(150000); // fails again: now the person is told
  assert.equal(first.errors.length, 1, 'one message, not one per retry');
  assert.match(first.errors[0], /kept and will be sent again/);
  assert.equal(sheet.entities.CardEntry.find((r) => r.id === 'b').name, 'birch');
  first.api.stop();

  // The page is reloaded while still offline, then the connection comes back.
  const second = client(sheet, { storage });
  await second.api.ready;
  assert.equal((await second.api.entities.CardEntry.get('b')).name, 'Birch', 'the unsent edit is still on screen');
  sheet.down = false;
  await second.clock.run(150000);
  assert.equal(sheet.entities.CardEntry.find((r) => r.id === 'b').name, 'Birch');
  assert.equal(second.api.pendingCount(), 0);
});

test('changes from others and hand edits in the Sheet arrive by polling, without losing unsent edits', async () => {
  const sheet = fakeSheet(ENTRIES);
  const { api, clock: c } = client(sheet);
  await api.ready;
  const events = [];
  api.entities.CardEntry.subscribe((e) => events.push(e));
  sheet.handEdit('CardEntry', 'c', { name: 'Cedar (edited in the sheet)' });
  sheet.handEdit('CardEntry', 'a', { cost: 9 });
  await api.entities.CardEntry.update('a', { name: 'Mine' }); // not sent yet
  events.length = 0;
  sheet.down = true; // keep "Mine" unsent while the poll runs
  sheet.down = false;
  await c.run(3000); // poll (and the flush)
  const a = await api.entities.CardEntry.get('a');
  assert.equal((await api.entities.CardEntry.get('c')).name, 'Cedar (edited in the sheet)');
  assert.equal(a.cost, 9, 'their change arrived');
  assert.equal(a.name, 'Mine', 'our change was kept');
  assert.ok(events.some((e) => e.id === 'c' && e.type === 'update'));
  // Someone deletes a record.
  sheet.entities.CardEntry = sheet.entities.CardEntry.filter((r) => r.id !== 'b');
  sheet.log.push({ seq: ++sheet.seq, entity: 'CardEntry', id: 'b', op: 'delete' });
  await c.run(3000);
  await assert.rejects(api.entities.CardEntry.get('b'));
  const gone = events.find((e) => e.type === 'delete' && e.id === 'b');
  assert.equal(gone?.data.folder_id, 'f1', 'a delete notice says which folder it was in, so folder views can drop it');
});

test('deleting something never sent sends nothing; deleting saved things removes them', async () => {
  const sheet = fakeSheet(ENTRIES);
  const { api, clock: c } = client(sheet);
  await api.ready;
  sheet.calls.length = 0;
  const tmp = await api.entities.CardEntry.create({ name: 'oops' });
  await api.entities.CardEntry.delete(tmp.id);
  await api.entities.CardEntry.deleteMany({ folder_id: 'f2' });
  await c.run(150);
  assert.deepEqual(sheet.calls, ['delete']);
  assert.deepEqual(sheet.entities.CardEntry.map((r) => r.id).sort(), ['a', 'b']);
});

test('updateMany with $set, and a patch to a record someone else deleted is reported', async () => {
  const sheet = fakeSheet(ENTRIES);
  const { api, clock: c, errors } = client(sheet);
  await api.ready;
  const res = await api.entities.CardEntry.updateMany({ folder_id: 'f1' }, { $set: { supertype: 'token' } });
  assert.deepEqual(res, { success: true, updated: 2, has_more: false });
  await c.run(150);
  assert.ok(sheet.entities.CardEntry.filter((r) => r.folder_id === 'f1').every((r) => r.supertype === 'token'));
  sheet.entities.CardEntry = sheet.entities.CardEntry.filter((r) => r.id !== 'c');
  await api.entities.CardEntry.update('c', { name: 'gone' });
  await c.run(150);
  assert.equal(errors.length, 1);
  await c.run(3000);
});

test('names instead of logins', async () => {
  const sheet = fakeSheet(ENTRIES);
  const storage = memoryStorage();
  const { api, clock: c } = client(sheet, { storage });
  await assert.rejects(api.auth.me(), (e) => e.status === 401);
  assert.deepEqual((await api.auth.people()).map((p) => p.full_name), ['Reigan']);
  const me = await api.auth.chooseMe('u1');
  assert.equal(me.full_name, 'Reigan'); assert.equal(me.email, 'Reigan', 'old code that shows user.email shows the name');
  const made = await api.entities.EntryComment.create({ text: 'hi' });
  assert.equal(made.created_by, 'Reigan'); assert.equal(made.created_by_id, 'u1');
  const other = await api.auth.addMe('  Sam ');
  assert.equal(other.full_name, 'Sam');
  assert.equal((await api.auth.addMe('sam')).id, other.id, 'no duplicate names');
  await c.run(150);
  assert.ok(sheet.entities.User.some((u) => u.full_name === 'Sam'));
});

test('a wrong key says so', async () => {
  const sheet = fakeSheet(ENTRIES);
  const api = createSheetCompat({ url: 'https://script.example/exec', key: 'nope', fetch: sheet.fetch, storage: memoryStorage(), setTimeout: () => 0 });
  await assert.rejects(api.entities.CardEntry.list(), /key is wrong/);
  await settle();
});
