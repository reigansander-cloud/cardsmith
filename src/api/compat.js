// The app's data layer, backed by a Google Sheet (see sheet/Code.gs).
//
// The app was written against the Base44 SDK (`base44.entities.X.list/filter/
// get/create/update/delete/subscribe`, `base44.auth.*`, `integrations.Core.
// UploadFile`, `functions.invoke`). This object offers the same calls with the
// same shapes, so the screens didn't need to change.
//
// How it stays fast: every record is loaded once (and kept in localStorage for
// the next visit), queries run here in the browser, and a change shows up on
// screen at once. Writes are queued, sent to the Sheet in the background in
// batches, retried until they land, and kept in localStorage until then, so a
// reload or a dropped connection loses nothing. Every few seconds the page asks
// the Sheet what changed (other people, or edits made in the Sheet by hand).
//
// No `import.meta` or React in here, so tests can load it under plain Node.

import { serverFunctions } from './serverFunctions.js';

const BUILTIN = ['id', 'created_date', 'updated_date', 'created_by', 'created_by_id'];
const CACHE_KEY = 'cardsmith.cache.v1';
const QUEUE_KEY = 'cardsmith.pending.v1';
const ME_KEY = 'cardsmith.me';
const BATCH = 150;

// ---------------------------------------------------------------------- errors
function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  e.response = { status, data: { message } };
  e.data = { message };
  return e;
}

// --------------------------------------------------------------------- helpers
const isPlainObject = (v) => v && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const isPageOptions = (v) => isPlainObject(v) && ('cursor' in v || 'limit' in v || 'sort' in v || 'fields' in v || 'distinct' in v);

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => deepEqual(a[k], b[k]));
}

export function newId() {
  const bytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function strip(data) {
  const out = {};
  for (const [k, v] of Object.entries(data || {})) if (!BUILTIN.includes(k) && v !== undefined) out[k] = v;
  return out;
}

// ------------------------------------------------- filters (same rules as the old database)
const isNull = (v) => v === undefined || v === null;
function jsonEq(fv, v) {
  if (isNull(v)) return isNull(fv);
  if (isNull(fv)) return false;
  if (deepEqual(fv, v)) return true;
  if (Array.isArray(fv) && !Array.isArray(v)) return fv.some((x) => deepEqual(x, v));
  return false;
}
function jsonCmp(fv, op, v) {
  if (isNull(fv) || isNull(v)) return false;
  let a = fv, b = v;
  if (!(typeof a === 'number' && typeof b === 'number')) {
    a = typeof a === 'string' ? a : JSON.stringify(a);
    b = typeof b === 'string' ? b : JSON.stringify(b);
  }
  if (op === '$gt') return a > b;
  if (op === '$gte') return a >= b;
  if (op === '$lt') return a < b;
  return a <= b;
}
export function matches(rec, f) {
  if (!f || !isPlainObject(f)) return true;
  for (const [k, v] of Object.entries(f)) {
    if (k === '$or') { if (!(v || []).some((e) => matches(rec, e))) return false; continue; }
    if (k === '$and') { if (!(v || []).every((e) => matches(rec, e))) return false; continue; }
    if (k === '$nor') { if ((v || []).some((e) => matches(rec, e))) return false; continue; }
    const fv = rec[k];
    if (isPlainObject(v) && Object.keys(v).some((o) => o.startsWith('$'))) {
      const ci = /i/.test(v.$options || '');
      for (const [op, arg] of Object.entries(v)) {
        let hit;
        if (op === '$options') continue;
        else if (op === '$eq') hit = jsonEq(fv, arg);
        else if (op === '$ne') hit = !jsonEq(fv, arg);
        else if (op === '$in') hit = (arg || []).some((a) => jsonEq(fv, a));
        else if (op === '$nin') hit = !(arg || []).some((a) => jsonEq(fv, a));
        else if (op === '$gt' || op === '$gte' || op === '$lt' || op === '$lte') hit = jsonCmp(fv, op, arg);
        else if (op === '$exists') hit = !isNull(fv) === !!arg;
        else if (op === '$regex') hit = typeof fv === 'string' && new RegExp(arg, ci ? 'i' : '').test(fv);
        else throw httpError(400, `Unsupported filter operator: ${op}`);
        if (!hit) return false;
      }
    } else if (!jsonEq(fv, v)) return false;
  }
  return true;
}

const TYPE_ORDER = { string: 1, number: 2, boolean: 3, object: 4 };
function cmpValues(a, b) {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a !== typeof b) return (TYPE_ORDER[typeof a] || 9) - (TYPE_ORDER[typeof b] || 9);
  const sa = JSON.stringify(a), sb = JSON.stringify(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}
const byNewest = (a, b) => cmpValues(b.created_date || '', a.created_date || '') || cmpValues(a.id, b.id);
export function sorter(sort) {
  if (!sort) return byNewest;
  const desc = sort.startsWith('-');
  const fld = sort.replace(/^[-+]/, '');
  return (a, b) => {
    const x = a[fld], y = b[fld];
    let c;
    if (isNull(x) && isNull(y)) c = 0;
    else if (isNull(x)) c = desc ? 1 : -1; // nulls first when ascending, last when descending
    else if (isNull(y)) c = desc ? -1 : 1;
    else c = desc ? cmpValues(y, x) : cmpValues(x, y);
    return c || byNewest(a, b);
  };
}

// ----------------------------------------------------------------------- client
export function createSheetCompat(opts = {}) {
  const url = opts.url;
  const key = opts.key;
  const doFetch = opts.fetch || ((...a) => fetch(...a));
  const storage = opts.storage || (typeof localStorage !== 'undefined' ? localStorage : null);
  const appUrl = opts.appUrl || ((p) => p);
  const pollMs = opts.pollMs ?? 3000;
  const onSaveError = opts.onSaveError || ((msg) => console.error('[CardSmith]', msg));
  const onSaveRecovered = opts.onSaveRecovered || (() => {});
  const setTimer = opts.setTimeout || ((f, ms) => setTimeout(f, ms));
  const now = opts.now || (() => new Date().toISOString());

  const store = new Map(); // entity -> Map(id -> record)
  const listeners = new Map(); // entity -> Set(cb)
  let seq = 0;
  let queue = []; // ops not yet confirmed by the Sheet, oldest first
  let inFlight = []; // ops in the request being sent now
  let flushTimer = null;
  let failures = 0;
  let saveErrorShown = false;
  let stopped = false;

  const save = (k, v) => { try { storage?.setItem(k, JSON.stringify(v)); } catch { /* full or blocked: still in memory */ } };
  const load = (k) => { try { const s = storage?.getItem(k); return s ? JSON.parse(s) : null; } catch { return null; } };
  const table = (entity) => { let t = store.get(entity); if (!t) { t = new Map(); store.set(entity, t); } return t; };

  function emit(entity, type, id, data) {
    const set = listeners.get(entity);
    if (!set) return;
    const event = { type, id, data: clone(data), timestamp: now() };
    for (const cb of Array.from(set)) {
      try { cb(event); } catch (err) { console.error(`[${entity}.subscribe] listener error`, err); }
    }
  }

  // ------------------------------------------------------------ talking to the Sheet
  async function call(body) {
    let res;
    try {
      res = body
        ? await doFetch(url, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ ...body, key }) })
        : null;
    } catch {
      throw httpError(0, 'Can’t reach the Google Sheet. Check the internet connection.');
    }
    return readReply(res);
  }
  async function get(params) {
    const q = new URLSearchParams({ key, ...params, t: String(Date.now()) });
    let res;
    try { res = await doFetch(`${url}?${q}`, { cache: 'no-store' }); }
    catch { throw httpError(0, 'Can’t reach the Google Sheet. Check the internet connection.'); }
    return readReply(res);
  }
  async function readReply(res) {
    let j;
    try { j = await res.json(); } catch { throw httpError(res?.status || 502, 'The Google Sheet sent back something unreadable.'); }
    if (!j || !j.ok) throw httpError(400, (j && j.error) || 'The Google Sheet refused the request.');
    return j;
  }

  // ------------------------------------------------------------ pending changes
  // What this page has changed but the Sheet hasn't confirmed, per record.
  function pendingFor(entity, id) {
    let deleted = false, created = false, patch = null;
    for (const op of [...inFlight, ...queue]) {
      if (op.entity !== entity || op.id !== id) continue;
      if (op.op === 'delete') { deleted = true; patch = null; }
      else if (op.op === 'create') { created = true; deleted = false; patch = { ...(patch || {}), ...op.data }; }
      else patch = { ...(patch || {}), ...op.patch };
    }
    return { deleted, created, patch };
  }

  // A record arrived from the Sheet: keep our unconfirmed changes on top.
  function receive(entity, id, data, { silent = false } = {}) {
    const t = table(entity);
    const p = pendingFor(entity, id);
    if (p.deleted) return;
    const before = t.get(id);
    if (!data) {
      if (p.created) return;
      if (before) { t.delete(id); if (!silent) emit(entity, 'delete', id, before); }
      return;
    }
    const next = p.patch ? { ...data, ...p.patch, id } : { ...data, id };
    if (before && deepEqual(before, next)) return;
    t.set(id, next);
    if (!silent) emit(entity, before ? 'update' : 'create', id, next);
  }

  function enqueue(op) {
    // Fold a change into an earlier one for the same record that hasn't been sent.
    if (op.op === 'patch') {
      const prev = [...queue].reverse().find((o) => o.entity === op.entity && o.id === op.id);
      if (prev && prev.op === 'patch') { prev.patch = { ...prev.patch, ...op.patch }; persist(); scheduleFlush(); return; }
      if (prev && prev.op === 'create') { prev.data = { ...prev.data, ...op.patch }; persist(); scheduleFlush(); return; }
    }
    if (op.op === 'delete') {
      const unsentCreate = queue.some((o) => o.entity === op.entity && o.id === op.id && o.op === 'create');
      queue = queue.filter((o) => !(o.entity === op.entity && o.id === op.id));
      if (unsentCreate && !inFlight.some((o) => o.entity === op.entity && o.id === op.id)) { persist(); return; }
    }
    queue.push(op);
    persist();
    scheduleFlush();
  }
  const persist = () => save(QUEUE_KEY, [...inFlight, ...queue]);

  function scheduleFlush(delay = 150) {
    if (flushTimer || stopped) return;
    flushTimer = setTimer(() => { flushTimer = null; flush(); }, delay);
  }

  async function flush() {
    if (inFlight.length || !queue.length || stopped) return;
    inFlight = queue.slice(0, BATCH);
    queue = queue.slice(BATCH);
    let reply;
    try {
      reply = await call({ ops: inFlight });
    } catch (err) {
      queue = [...inFlight, ...queue];
      inFlight = [];
      persist();
      failures++;
      if (!saveErrorShown && failures >= 2) {
        saveErrorShown = true;
        onSaveError(`Not saved yet: ${err.message} Your changes are kept and will be sent again.`);
      }
      scheduleFlush(Math.min(30000, 1000 * 2 ** Math.min(failures, 5)));
      return;
    }
    const sent = inFlight;
    inFlight = [];
    if (saveErrorShown) onSaveRecovered('Saved.');
    failures = 0;
    saveErrorShown = false;
    (reply.results || []).forEach((r, i) => {
      const op = sent[i];
      if (!op) return;
      if (r && r.ok) { if (r.data) receive(op.entity, op.id, r.data); }
      else {
        onSaveError(`A change to ${op.entity} couldn’t be saved: ${(r && r.error) || 'unknown error'}`);
        pollNow().catch(() => {}); // put the Sheet's version back on screen
      }
    });
    persist();
    if (queue.length) scheduleFlush(0);
  }

  // ------------------------------------------------------------ loading and polling
  function applyAll(entities, { silent }) {
    const seen = new Set();
    for (const [entity, rows] of Object.entries(entities || {})) {
      seen.add(entity);
      const ids = new Set();
      for (const r of rows) { ids.add(String(r.id)); receive(entity, String(r.id), r, { silent }); }
      for (const id of Array.from(table(entity).keys())) if (!ids.has(id)) receive(entity, id, null, { silent });
    }
    for (const entity of Array.from(store.keys())) {
      if (seen.has(entity)) continue;
      for (const id of Array.from(table(entity).keys())) receive(entity, id, null, { silent });
    }
  }
  function snapshot() {
    const entities = {};
    for (const [entity, t] of store) {
      entities[entity] = Array.from(t.values()).filter((r) => !pendingFor(entity, r.id).created);
    }
    return entities;
  }
  let cacheTimer = null;
  function saveCacheSoon() {
    if (cacheTimer) return;
    cacheTimer = setTimer(() => { cacheTimer = null; save(CACHE_KEY, { seq, entities: snapshot() }); }, 2000);
  }

  async function loadFresh({ silent }) {
    const j = await get({});
    applyAll(j.entities, { silent });
    seq = j.seq || 0;
    saveCacheSoon();
  }

  async function pollNow() {
    const j = await get({ since: String(seq) });
    if (j.reload) { await loadFresh({ silent: false }); return; }
    for (const c of j.changes || []) receive(c.entity, String(c.id), c.op === 'delete' ? null : c.data);
    if (j.changes?.length) saveCacheSoon();
    seq = j.seq ?? seq;
  }

  function startPolling() {
    if (!pollMs) return;
    const tick = async () => {
      if (stopped) return;
      const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
      try { await pollNow(); } catch { /* try again next time */ }
      setTimer(tick, hidden ? pollMs * 5 : pollMs);
    };
    setTimer(tick, pollMs);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') pollNow().catch(() => {}); });
    }
  }

  // Start: pending changes from last visit, then the cached copy (instant), then the Sheet.
  queue = load(QUEUE_KEY) || [];
  const cached = load(CACHE_KEY);
  const ready = (async () => {
    if (!url || !key) throw httpError(500, 'CardSmith: the Google Sheet link and key are not set in src/config.js.');
    if (cached?.entities) {
      applyAll(cached.entities, { silent: true });
      seq = cached.seq || 0;
      for (const op of queue) applyLocal(op);
      loadFresh({ silent: false }).catch(() => {}).finally(startPolling);
    } else {
      for (const op of queue) applyLocal(op);
      await loadFresh({ silent: true });
      startPolling();
    }
    if (queue.length) scheduleFlush(0);
  })();
  ready.catch((e) => console.error(e));

  function applyLocal(op) {
    const t = table(op.entity);
    if (op.op === 'delete') t.delete(op.id);
    else if (op.op === 'create') t.set(op.id, { ...op.data, id: op.id });
    else if (t.has(op.id)) t.set(op.id, { ...t.get(op.id), ...op.patch });
  }

  // ------------------------------------------------------------ entities
  function me() {
    const id = load(ME_KEY);
    return id ? table('User').get(id) || null : null;
  }

  function query(entity, filterObj, sort, limit, skip) {
    const rows = Array.from(table(entity).values()).filter((r) => matches(r, filterObj));
    rows.sort(sorter(sort));
    const from = skip || 0;
    return clone(rows.slice(from, limit != null ? from + Math.min(limit, 10000) : from + 10000));
  }

  function readPage(entity, filterObj, options) {
    const limit = options.limit || 50;
    const skip = options.cursor ? parseInt(options.cursor, 10) || 0 : 0;
    const rows = query(entity, filterObj, options.sort, limit + 1, skip);
    let items = rows.slice(0, limit);
    const more = rows.length > limit;
    if (options.fields) {
      const fields = Array.isArray(options.fields) ? options.fields : String(options.fields).split(',');
      items = items.map((r) => Object.fromEntries([['id', r.id], ...fields.map((f) => [f, r[f]])]));
    }
    if ('distinct' in options) {
      const k = options.distinct;
      return { items: Array.from(new Set(items.map((r) => r[k]))), has_more: more, next_cursor: more ? String(skip + limit) : null };
    }
    return { items, has_more: more, next_cursor: more ? String(skip + limit) : null };
  }

  function createNow(entity, data) {
    const who = me();
    const t = now();
    const rec = {
      ...strip(data),
      id: newId(),
      created_date: t,
      updated_date: t,
      created_by: who?.full_name || null,
      created_by_id: who?.id || null,
    };
    table(entity).set(rec.id, rec);
    emit(entity, 'create', rec.id, rec);
    enqueue({ op: 'create', entity, id: rec.id, data: rec });
    return clone(rec);
  }
  function updateNow(entity, id, patch) {
    id = String(id);
    const t = table(entity);
    const cur = t.get(id);
    if (!cur) throw httpError(404, `Entity ${entity} ${id} not found`);
    const p = strip(patch);
    const rec = { ...cur, ...p, updated_date: now() };
    t.set(id, rec);
    emit(entity, 'update', id, rec);
    enqueue({ op: 'patch', entity, id, patch: p });
    return clone(rec);
  }
  function deleteNow(entity, id) {
    id = String(id);
    const t = table(entity);
    const before = t.get(id);
    const had = t.delete(id);
    if (had) emit(entity, 'delete', id, before);
    enqueue({ op: 'delete', entity, id });
    return { success: true, deleted: had ? 1 : 0 };
  }

  function entityHandler(entity) {
    return {
      async list(sort, limit, skip) {
        await ready;
        if (isPageOptions(sort)) return readPage(entity, {}, sort);
        return query(entity, {}, sort, limit, skip);
      },
      async filter(filterObj, sort, limit, skip) {
        await ready;
        if (isPageOptions(sort)) return readPage(entity, filterObj, sort);
        return query(entity, filterObj, sort, limit, skip);
      },
      async get(id) {
        await ready;
        const r = id ? table(entity).get(String(id)) : null;
        if (!r) throw httpError(404, `Entity ${entity} ${id} not found`);
        return clone(r);
      },
      async create(data) { await ready; return createNow(entity, data); },
      async bulkCreate(items) { await ready; return (items || []).map((d) => createNow(entity, d)); },
      async update(id, patch) { await ready; return updateNow(entity, id, patch); },
      async bulkUpdate(items) {
        await ready;
        return (items || []).filter((i) => table(entity).has(String(i.id))).map((i) => updateNow(entity, i.id, i));
      },
      async updateMany(filterObj, update) {
        await ready;
        let set = update || {}, unset = [];
        if ('$set' in set || '$unset' in set) { unset = Object.keys(set.$unset || {}); set = set.$set || {}; }
        const ids = query(entity, filterObj, null, 10000, 0).map((r) => r.id);
        for (const id of ids) updateNow(entity, id, { ...set, ...Object.fromEntries(unset.map((k) => [k, null])) });
        return { success: true, updated: ids.length, has_more: false };
      },
      async delete(id) { await ready; return deleteNow(entity, id); },
      async deleteMany(filterObj) {
        await ready;
        const ids = query(entity, filterObj, null, 10000, 0).map((r) => r.id);
        ids.forEach((id) => deleteNow(entity, id));
        return { success: true, deleted: ids.length, has_more: false };
      },
      // Not in Base44: add an item to a list field.
      async append(id, k, item, { uniqueBy = null } = {}) {
        await ready;
        const cur = table(entity).get(String(id));
        if (!cur) throw httpError(404, `Entity ${entity} ${id} not found`);
        const list = Array.isArray(cur[k]) ? cur[k] : [];
        if (uniqueBy && list.some((e) => e?.[uniqueBy] === item?.[uniqueBy])) return clone(cur);
        return updateNow(entity, id, { [k]: [...list, item] });
      },
      subscribe(cb) {
        let set = listeners.get(entity);
        if (!set) { set = new Set(); listeners.set(entity, set); }
        set.add(cb);
        return () => set.delete(cb);
      },
    };
  }

  const handlers = new Map();
  const entities = new Proxy({}, {
    get(_, name) {
      if (typeof name !== 'string' || name === 'then') return undefined;
      if (!handlers.has(name)) handlers.set(name, entityHandler(name));
      return handlers.get(name);
    },
  });

  // ---------------------------------------------------------------------- people
  // No passwords: each browser remembers which name it is (a User record).
  const announce = () => { try { window.dispatchEvent(new Event('cardsmith-me')); } catch { /* not in a browser */ } };
  const asUser = (u) => ({ ...clone(u), email: u.full_name, role: 'admin' });
  const auth = {
    async me() {
      await ready;
      const u = me();
      if (!u) throw httpError(401, 'Not signed in');
      return asUser(u);
    },
    async isAuthenticated() { await ready; return !!me(); },
    async people() {
      await ready;
      return query('User', {}, 'full_name').filter((u) => u.full_name);
    },
    async chooseMe(id) {
      await ready;
      if (!table('User').has(String(id))) throw httpError(404, 'No such name');
      save(ME_KEY, String(id));
      announce();
      return asUser(me());
    },
    async addMe(fullName) {
      await ready;
      const name = String(fullName || '').trim();
      if (!name) throw httpError(400, 'Type a name.');
      const taken = query('User', {}).find((u) => (u.full_name || '').toLowerCase() === name.toLowerCase());
      const u = taken || createNow('User', { full_name: name, role: 'user' });
      return auth.chooseMe(u.id);
    },
    async updateMe(patch) {
      await ready;
      const u = me();
      if (!u) throw httpError(401, 'Not signed in');
      const { role: _r, email: _e, ...rest } = patch || {};
      return asUser(updateNow('User', u.id, rest));
    },
    async logout(redirectUrl) {
      try { storage?.removeItem(ME_KEY); } catch { /* ignore */ }
      announce();
      if (redirectUrl) window.location.href = appUrl('/login');
    },
    redirectToLogin(fromUrl) {
      let back = '/';
      try {
        const u = new URL(fromUrl || window.location.href, window.location.origin);
        const base = appUrl('/').replace(/\/$/, '');
        back = (base && u.pathname.startsWith(base) ? u.pathname.slice(base.length) || '/' : u.pathname) + u.search;
      } catch { /* go home */ }
      const q = back && back !== '/' ? `?returnTo=${encodeURIComponent(back)}` : '';
      window.location.href = appUrl('/login') + q;
    },
    setToken() { /* nothing to keep */ },
  };

  // ---------------------------------------------------------------- pictures
  const toBase64 = (file) => new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] || '');
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
  const integrations = {
    Core: {
      async UploadFile({ file }) {
        const base64 = await toBase64(file);
        const j = await call({ upload: { name: file?.name || 'file', type: file?.type || '', base64 } });
        return { file_url: j.file_url };
      },
    },
  };

  const base44 = {
    entities,
    auth,
    integrations,
    ready,
    // Sends anything waiting right away (e.g. before closing the page).
    flush: () => flush(),
    pendingCount: () => queue.length + inFlight.length,
    // Unsaved content, leaving out the short-lived "who is editing" markers.
    unsavedCount: () => [...inFlight, ...queue].filter((o) => o.entity !== 'EditLock').length,
    stop: () => { stopped = true; },
  };

  // The four Base44 server functions existed to batch reads past Base44's
  // rate limits; here they run against the in-browser copy.
  base44.functions = {
    async invoke(name, payload) {
      const fn = serverFunctions[name];
      if (!fn) throw httpError(404, `Unknown function ${name}`);
      return { data: await fn(base44, payload || {}), status: 200 };
    },
  };

  return base44;
}
