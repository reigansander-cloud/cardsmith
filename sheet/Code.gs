/**
 * CARDSMITH: the link between the CardSmith website and this sheet.
 *
 * Setup (once): in the sheet, Extensions > Apps Script. Replace Code.gs with
 * this file, and in Project Settings tick "Show appsscript.json" and replace
 * that with sheet/appsscript.json. Save, reload the sheet. Then Deploy > New
 * deployment > Web app > Execute as: Me, Who has access: Anyone.
 * The CardSmith menu shows the link and key.
 * After changing this file: Deploy > Manage deployments > Edit > New version.
 *
 * Every page (tab) holds one kind of record. Row 1 is the field names; each
 * row below is one record. Text is plain; numbers, true/false and lists or
 * objects are written as JSON, and text that would read as one of those is
 * written in "quotes". An empty cell means the field isn't set.
 * You can edit cells by hand: the website picks the change up within seconds.
 *
 * GET  ?key=K                    everything: {seq, entities: {Entity: [record]}}
 * GET  ?key=K&since=N            what changed after change number N
 * POST {key, ops:[{op:'create'|'patch'|'delete', entity, id, data|patch}]}
 * POST {key, upload:{name, type, base64}}   saves a picture in the CardSmith uploads Drive folder
 */

var BUILTIN = ['id', 'created_date', 'updated_date', 'created_by', 'created_by_id'];
var CHANGES = '_Changes';
var KEEP_CHANGES = 4000;
var CELL_MAX = 49000;
var COLORS = ['#b45309', '#1d4ed8', '#047857', '#7c3aed', '#be123c', '#0e7490', '#4d7c0f', '#a21caf', '#c2410c', '#334155'];

function props_() { return PropertiesService.getScriptProperties(); }
function key_() { var p = props_(), k = p.getProperty('KEY'); if (!k) { k = Utilities.getUuid().replace(/-/g, '').slice(0, 16); p.setProperty('KEY', k); } return k; }
function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
function seq_() { var c = CacheService.getScriptCache().get('seq'); if (c != null) return Number(c); var s = Number(props_().getProperty('SEQ') || 0); CacheService.getScriptCache().put('seq', String(s), 21600); return s; }
function setSeq_(s) { props_().setProperty('SEQ', String(s)); CacheService.getScriptCache().put('seq', String(s), 21600); }
function now_() { return new Date().toISOString(); }

// ------------------------------------------------------------------ cells
function enc_(v) {
  if (v === undefined) return '';
  if (v === null) return 'null';
  var s;
  if (typeof v === 'string') {
    s = v;
    var quote = s === '' || /^[=+\-@'\s]/.test(s) || /\s$/.test(s);
    if (!quote) { try { JSON.parse(s); quote = true; } catch (x) { } }
    if (quote) s = JSON.stringify(s);
  } else s = JSON.stringify(v);
  if (s.length > CELL_MAX) throw new Error('A value is too long for one sheet cell (' + s.length + ' characters, the limit is ' + CELL_MAX + ').');
  return s;
}
function dec_(c) {
  if (c instanceof Date) return c.toISOString();
  if (c === '' || c == null) return undefined;
  var s = String(c);
  try { return JSON.parse(s); } catch (x) { return s; }
}

// ------------------------------------------------------------------ pages
function isEntity_(name) { return /^[A-Za-z][A-Za-z0-9]*$/.test(name || ''); }
function page_(ss, entity, make) {
  var sh = ss.getSheetByName(entity);
  if (sh || !make) return sh;
  sh = ss.insertSheet(entity);
  sh.getRange('A:Z').setNumberFormat('@');
  sh.getRange(1, 1, 1, BUILTIN.length).setValues([BUILTIN]);
  dress_(sh);
  return sh;
}
function dress_(sh) {
  var n = 0; sh.getParent().getSheets().forEach(function (s, i) { if (s.getName() === sh.getName()) n = i; });
  var color = COLORS[n % COLORS.length];
  sh.setTabColor(color); sh.setFrozenRows(1); sh.setFrozenColumns(1);
  sh.getRange(1, 1, 1, sh.getMaxColumns()).setBackground(color).setFontColor('#ffffff').setFontWeight('bold');
  sh.getRange(2, 1, Math.max(1, sh.getMaxRows() - 1), sh.getMaxColumns()).setVerticalAlignment('top').setWrap(false);
}
function headers_(sh) { var n = sh.getLastColumn(); return n ? sh.getRange(1, 1, 1, n).getValues()[0].map(String) : []; }
function ensureCols_(sh, head, keys) {
  var add = keys.filter(function (k) { return k && head.indexOf(k) < 0; });
  if (!add.length) return head;
  var at = head.length + 1, need = at + add.length - 1;
  if (sh.getMaxColumns() < need) sh.insertColumnsAfter(sh.getMaxColumns(), need - sh.getMaxColumns());
  sh.getRange(1, at, sh.getMaxRows(), add.length).setNumberFormat('@');
  sh.getRange(1, at, 1, add.length).setValues([add]).setBackground(sh.getRange(1, 1).getBackground()).setFontColor('#ffffff').setFontWeight('bold');
  return head.concat(add);
}
function rowToRecord_(head, cells) {
  var r = {};
  for (var i = 0; i < head.length; i++) { if (!head[i]) continue; var v = dec_(cells[i]); if (v !== undefined) r[head[i]] = v; }
  if (r.id != null) r.id = String(r.id);
  return r;
}
function readAll_(sh) {
  var v = sh.getDataRange().getValues(), head = v[0].map(String), out = [];
  for (var i = 1; i < v.length; i++) { var r = rowToRecord_(head, v[i]); if (r.id) out.push(r); }
  return out;
}
function idRows_(sh) {
  var map = {}, n = sh.getLastRow();
  if (n < 2) return map;
  sh.getRange(2, 1, n - 1, 1).getValues().forEach(function (c, i) { if (c[0] !== '') map[String(c[0])] = i + 2; });
  return map;
}

// ------------------------------------------------------------------ changes log
function changes_(ss) {
  var sh = ss.getSheetByName(CHANGES);
  if (!sh) { sh = ss.insertSheet(CHANGES); sh.getRange('A:E').setNumberFormat('@'); sh.getRange(1, 1, 1, 5).setValues([['seq', 'time', 'entity', 'id', 'op']]); sh.hideSheet(); }
  return sh;
}
function log_(ss, list) {
  if (!list.length) return seq_();
  var sh = changes_(ss), s = Number(props_().getProperty('SEQ') || 0), t = now_();
  var rows = list.map(function (c) { s++; return [String(s), t, c.entity, c.id, c.op]; });
  sh.getRange(sh.getLastRow() + 1, 1, rows.length, 5).setValues(rows);
  var extra = sh.getLastRow() - 1 - KEEP_CHANGES;
  if (extra > 500) sh.deleteRows(2, extra);
  setSeq_(s);
  return s;
}

// ------------------------------------------------------------------ menu, hand edits
function onOpen() {
  SpreadsheetApp.getUi().createMenu('CardSmith').addItem('Website link and key', 'showLink').addItem('Change the key', 'newKey').addToUi();
}
function showLink() {
  var url = ''; try { url = ScriptApp.getService().getUrl() || ''; } catch (x) { }
  SpreadsheetApp.getUi().showModalDialog(HtmlService.createHtmlOutput('<div style="font:14px Arial;line-height:1.6"><b>Link</b> (empty until you deploy the web app)<br><input style="width:100%" readonly onclick="this.select()" value="' + url + '"><br><b>Key</b><br><input style="width:100%" readonly onclick="this.select()" value="' + key_() + '"><p>Both go in src/config.js of the CardSmith site.</p></div>').setWidth(460).setHeight(240), 'CardSmith link');
}
function newKey() { props_().deleteProperty('KEY'); showLink(); }
/** A change made by hand in the sheet: stamp the row and tell the website. */
function onEdit(e) {
  var sh = e.range.getSheet(), name = sh.getName();
  if (!isEntity_(name) || e.range.getRow() < 2) return;
  var head = headers_(sh), upd = head.indexOf('updated_date') + 1, list = [], t = now_();
  var ids = sh.getRange(e.range.getRow(), 1, e.range.getNumRows(), 1).getValues();
  ids.forEach(function (c, i) {
    if (c[0] === '') return;
    if (upd) sh.getRange(e.range.getRow() + i, upd).setValue(t);
    list.push({ entity: name, id: String(c[0]), op: 'update' });
  });
  log_(sh.getParent(), list);
}

// ------------------------------------------------------------------ web app
function doGet(e) {
  var p = (e && e.parameter) || {};
  if (String(p.key || '') !== key_()) return out_({ ok: false, error: 'That key is wrong.' });
  if (p.since != null && p.since !== '') {
    var since = Number(p.since), cur = seq_();
    if (since === cur) return out_({ ok: true, seq: cur, changes: [] });
    return out_(since_(SpreadsheetApp.getActiveSpreadsheet(), since));
  }
  var ss = SpreadsheetApp.getActiveSpreadsheet(), entities = {}, s = seq_();
  ss.getSheets().forEach(function (sh) { if (isEntity_(sh.getName())) entities[sh.getName()] = readAll_(sh); });
  return out_({ ok: true, seq: s, entities: entities });
}
function since_(ss, since) {
  var sh = changes_(ss), n = sh.getLastRow();
  var rows = n > 1 ? sh.getRange(2, 1, n - 1, 5).getValues() : [];
  var cur = Number(props_().getProperty('SEQ') || 0);
  if (rows.length && Number(rows[0][0]) > since + 1) return { ok: true, seq: cur, reload: true };
  var latest = {};
  rows.forEach(function (r) { if (Number(r[0]) > since) latest[r[2] + '\u0000' + r[3]] = { entity: String(r[2]), id: String(r[3]), op: String(r[4]) }; });
  var byEntity = {};
  Object.keys(latest).forEach(function (k) { var c = latest[k]; (byEntity[c.entity] = byEntity[c.entity] || []).push(c); });
  var changes = [];
  Object.keys(byEntity).forEach(function (entity) {
    var page = ss.getSheetByName(entity), head = page ? headers_(page) : [], where = page ? idRows_(page) : {};
    byEntity[entity].forEach(function (c) {
      var row = where[c.id];
      if (!row) { changes.push({ entity: entity, id: c.id, op: 'delete' }); return; }
      changes.push({ entity: entity, id: c.id, op: c.op === 'create' ? 'create' : 'update', data: rowToRecord_(head, page.getRange(row, 1, 1, head.length).getValues()[0]) });
    });
  });
  return { ok: true, seq: cur, changes: changes };
}
function doPost(e) {
  var body; try { body = JSON.parse(e.postData.contents); } catch (x) { return out_({ ok: false, error: 'Could not read what the website sent.' }); }
  if (String(body.key || '') !== key_()) return out_({ ok: false, error: 'That key is wrong.' });
  if (body.upload) { try { return out_(upload_(body.upload)); } catch (x) { return out_({ ok: false, error: String(x.message || x) }); } }
  var lock = LockService.getScriptLock(); lock.waitLock(25000);
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet(), results = [], log = [], pages = {};
    (body.ops || []).forEach(function (o) {
      try { results.push(apply_(ss, o, pages, log)); } catch (x) { results.push({ ok: false, error: String(x.message || x) }); }
    });
    SpreadsheetApp.flush();
    return out_({ ok: true, seq: log_(ss, log), results: results });
  } finally { lock.releaseLock(); }
}
function apply_(ss, o, pages, log) {
  if (!isEntity_(o.entity)) throw new Error('Not a record type: ' + o.entity);
  var id = String(o.id || ''); if (!id) throw new Error('No id');
  var pg = pages[o.entity];
  if (!pg) {
    var sh = page_(ss, o.entity, o.op !== 'delete');
    if (!sh) return { ok: true, id: id, gone: true };
    pg = pages[o.entity] = { sh: sh, head: headers_(sh), rows: idRows_(sh) };
  }
  var row = pg.rows[id], t = now_();
  if (o.op === 'delete') {
    if (!row) return { ok: true, id: id, gone: true };
    pg.sh.deleteRow(row);
    Object.keys(pg.rows).forEach(function (k) { if (pg.rows[k] > row) pg.rows[k]--; }); delete pg.rows[id];
    log.push({ entity: o.entity, id: id, op: 'delete' });
    return { ok: true, id: id };
  }
  var fresh = !row, cur = {};
  if (row) cur = rowToRecord_(pg.head, pg.sh.getRange(row, 1, 1, pg.head.length).getValues()[0]);
  else if (o.op === 'patch') throw new Error('That record no longer exists.');
  var patch = o.op === 'create' ? (o.data || {}) : (o.patch || {});
  var rec = {}; Object.keys(cur).forEach(function (k) { rec[k] = cur[k]; });
  Object.keys(patch).forEach(function (k) { if (k !== 'id') rec[k] = patch[k]; });
  rec.id = id;
  if (fresh) rec.created_date = rec.created_date || t;
  rec.updated_date = o.op === 'create' && patch.updated_date ? patch.updated_date : t;
  pg.head = ensureCols_(pg.sh, pg.head, Object.keys(rec));
  var cells = pg.head.map(function (h) { return h ? enc_(rec[h]) : ''; });
  if (fresh) { row = pg.sh.getLastRow() + 1; pg.rows[id] = row; }
  pg.sh.getRange(row, 1, 1, cells.length).setValues([cells]);
  log.push({ entity: o.entity, id: id, op: fresh ? 'create' : 'update' });
  return { ok: true, id: id, data: rec };
}

// ------------------------------------------------------------------ pictures
// Through the Drive web API rather than DriveApp: DriveApp demands access to
// all of Drive, this only needs the files this script makes itself (drive.file).
function drive_(method, path, payload, contentType) {
  var res = UrlFetchApp.fetch('https://www.googleapis.com' + path, {
    method: method, contentType: contentType || 'application/json', payload: payload, muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
  });
  var code = res.getResponseCode(), text = res.getContentText();
  if (code >= 300) throw new Error('Google Drive said ' + code + ': ' + text.slice(0, 300));
  return JSON.parse(text || '{}');
}
function folder_() {
  var p = props_(), id = p.getProperty('FOLDER');
  if (id) return id;
  var f = drive_('post', '/drive/v3/files', JSON.stringify({ name: 'CardSmith uploads', mimeType: 'application/vnd.google-apps.folder' }));
  p.setProperty('FOLDER', f.id);
  return f.id;
}
function upload_(u) {
  var name = String(u.name || 'file').replace(/[^\w.\- ]+/g, '_').slice(-100), type = u.type || 'application/octet-stream';
  var b = 'cardsmith' + Utilities.getUuid().replace(/-/g, '');
  var meta = JSON.stringify({ name: name, parents: [folder_()] });
  var body = Utilities.newBlob('--' + b + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + meta + '\r\n--' + b + '\r\nContent-Type: ' + type + '\r\n\r\n').getBytes()
    .concat(Utilities.base64Decode(u.base64)).concat(Utilities.newBlob('\r\n--' + b + '--').getBytes());
  var f = drive_('post', '/upload/drive/v3/files?uploadType=multipart&fields=id', body, 'multipart/related; boundary=' + b);
  drive_('post', '/drive/v3/files/' + f.id + '/permissions', JSON.stringify({ role: 'reader', type: 'anyone' }));
  return { ok: true, id: f.id, file_url: 'https://lh3.googleusercontent.com/d/' + f.id };
}
/** Run once from the editor to ask for Drive access before the website needs it. */
function authorizeDrive() { Logger.log('https://drive.google.com/drive/folders/' + folder_()); }
