const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const leave = require('./leave');
const entitlements = require('./entitlements');
const parse = require('./base-parse');
const LEAVE_CFG = require('./leave-config.json');
// English and Chinese text, shared with the pages (see public/i18n.js).
const I18N = require('./public/i18n.js');

// Logs never show a full Lark user ID (open_id ou_…, union_id on_…) or the Base, table or
// app IDs from .env: only the last 4 characters, e.g. ou_…72d9, tbl…sH78K -> …H78K.
// Applied to everything this server logs.
const keep4 = (id, prefix = '') => `${prefix}…${id.slice(-4)}`;
const configuredIds = ['LARK_APP_ID', 'LARK_BASE_APP_TOKEN', 'LARK_BASE_TABLE_ID',
  'LARK_BASE_EMPLOYEES_TABLE_ID', 'LARK_BASE_ENTITLEMENTS_TABLE_ID', 'LARK_BASE_PUBLIC_HOLIDAYS_TABLE_ID',
  'LARK_BASE_LEAVE_PERIODS_TABLE_ID']
  .map((k) => process.env[k]).filter((v) => v && v.length >= 6);
const maskLarkIds = (text) => {
  let out = String(text);
  const secret = process.env.LARK_APP_SECRET;
  if (secret && secret.length >= 6) out = out.split(secret).join('[app secret]'); // never even partly
  for (const id of configuredIds) out = out.split(id).join(keep4(id, id.slice(0, 3)));
  return out
    .replace(/\b(ou|on)_[0-9a-z]{8,}/gi, (id) => keep4(id, id.slice(0, 3)))
    // Any other Base or table ID inside a Lark API path.
    .replace(/\/(apps|tables)\/([^/?\s…]{6,})/g, (m, kind, id) => `/${kind}/${keep4(id)}`);
};
for (const method of ['log', 'error', 'warn', 'info']) {
  const original = console[method].bind(console);
  console[method] = (...args) => original(...args.map((a) =>
    typeof a === 'string' ? maskLarkIds(a) : a instanceof Error ? maskLarkIds(a.stack || a.message) : a));
}

const PORT = process.env.PORT || 3000; // local runs only (npm start); Vercel ignores it
// On Vercel, keeps the function running until background work (cache warming, refreshes)
// finishes. Elsewhere it does nothing and the work simply runs in the long-lived process.
const { waitUntil } = require('@vercel/functions');
const APP_ID = process.env.LARK_APP_ID;
const APP_SECRET = process.env.LARK_APP_SECRET;
const LARK_HOST = process.env.LARK_HOST || 'https://open.larksuite.com';
const BASE_APP_TOKEN = process.env.LARK_BASE_APP_TOKEN;
const BASE_TABLE_ID = process.env.LARK_BASE_TABLE_ID;
const EMPLOYEES_TABLE_ID = process.env.LARK_BASE_EMPLOYEES_TABLE_ID;
const ENTITLEMENTS_TABLE_ID = process.env.LARK_BASE_ENTITLEMENTS_TABLE_ID;
const HOLIDAYS_TABLE_ID = process.env.LARK_BASE_PUBLIC_HOLIDAYS_TABLE_ID;
// Leave periods table (was Leave Days; the old setting name still works).
const PERIODS_TABLE_ID = process.env.LARK_BASE_LEAVE_PERIODS_TABLE_ID;

// Set VERIFY_SCOPED_QUERIES=1 to cross-check every scoped Base query against a full
// table read (logged, never sent to the browser). For testing the filters only.
const VERIFY_SCOPED = process.env.VERIFY_SCOPED_QUERIES === '1';

if (!APP_ID || !APP_SECRET) {
  console.warn('Warning: LARK_APP_ID and LARK_APP_SECRET are not set (see .env.example).');
}

// Per-request Lark call counter, for the timing log line.
const { AsyncLocalStorage } = require('node:async_hooks');
const { Readable } = require('node:stream');
const callStats = new AsyncLocalStorage();
// Messages for the person asking, in their language (from the browser's Accept-Language,
// which inside Lark follows Lark's language setting).
const reqLang = () => callStats.getStore()?.lang || 'en';
const tr = (key, vars) => I18N.translate(reqLang(), key, vars);
// "Leave periods: records/search" for the timing log: which table and endpoint, no IDs.
function callLabel(urlPath) {
  const tables = { [BASE_TABLE_ID]: 'Leave requests', [PERIODS_TABLE_ID]: 'Leave periods', [EMPLOYEES_TABLE_ID]: 'Employees',
    [ENTITLEMENTS_TABLE_ID]: 'Leave entitlements', [HOLIDAYS_TABLE_ID]: 'Public Holidays' };
  const m = urlPath.split('?')[0].match(/\/tables\/([^/]+)\/(.*)$/);
  return m ? `${tables[decodeURIComponent(m[1])] || 'table'}: ${m[2].replace(/records\/rec\w+/, 'records/…')}` : urlPath.split('?')[0].replace(/^\/open-apis\//, '');
}
async function larkFetch(urlPath, { method = 'GET', token, body } = {}) {
  const stats = callStats.getStore();
  if (stats) stats.calls++;
  const t0 = Date.now();
  const res = await fetch(LARK_HOST + urlPath, {
    method,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  if (stats && Date.now() - t0 >= (stats.slowest || 0)) { stats.slowest = Date.now() - t0; stats.slowestCall = callLabel(urlPath); }
  if (json.code === 1254045) { // FieldNameNotFound: say which configured names the table lacks
    const known = [...missingFields.entries()].filter(([, m]) => m.length).map(([t, m]) => `${t}: ${m.join(', ')}`);
    throw new Error(`A field name in leave-config.json isn't in the Base${known.length ? ` (${known.join('; ')})` : ''}. Check the field names in leave-config.json.`);
  }
  if (json.code !== 0) {
    // Most endpoints use `msg`; some (e.g. authen) use `message`.
    // The full path (with the Base and table IDs) goes to the server log only; error messages
    // can reach the browser, so they name the endpoint without IDs or query strings.
    console.error(`Lark call failed: ${urlPath} code=${json.code} msg=${json.msg ?? json.message}`);
    const endpoint = urlPath.split('?')[0].replace(/\/(apps|tables|records|medias)\/[^/]+/g, '/$1/…');
    const err = new Error(`Lark request ${endpoint} failed: code=${json.code} msg=${json.msg ?? json.message}`);
    err.larkCode = json.code;
    throw err;
  }
  return json;
}

// Steps 8-9: get the app_access_token with App ID + App Secret.
async function getAppAccessToken() {
  const json = await larkFetch('/open-apis/auth/v3/app_access_token/internal', {
    method: 'POST',
    body: { app_id: APP_ID, app_secret: APP_SECRET },
  });
  return json.app_access_token;
}

// The app's own token (tenant_access_token) for every write to the Base. People sign in with
// read-only scopes and have read-only roles on Leave requests and Leave periods; the app adds and
// edits rows only after the server has checked who is acting and that the action is allowed.
// Cached until five minutes before it expires.
let appToken = null; // { token, until }
async function getAppToken() {
  if (appToken && Date.now() < appToken.until) return appToken.token;
  const json = await larkFetch('/open-apis/auth/v3/tenant_access_token/internal', {
    method: 'POST',
    body: { app_id: APP_ID, app_secret: APP_SECRET },
  });
  appToken = { token: json.tenant_access_token, until: Date.now() + Math.max(60, (json.expire || 7200) - 300) * 1000 };
  return appToken.token;
}
const resetAppToken = () => { appToken = null; };
// Actioned By: the signed-in person behind a write (from their session, never the browser).
const actedBy = (session) => ({ [F.actionedBy]: [{ id: session.openId }] });

function baseTablePath(suffix, tableId = BASE_TABLE_ID) {
  return `/open-apis/bitable/v1/apps/${encodeURIComponent(BASE_APP_TOKEN)}` +
    `/tables/${encodeURIComponent(tableId)}/${suffix}`;
}

// All records of a table. Only used for non-personal tables (public holidays) and,
// when VERIFY_SCOPED_QUERIES=1, to cross-check scoped queries.
async function listTableRecords(token, tableId) {
  const items = [];
  let pageToken;
  do {
    const params = new URLSearchParams({ page_size: '500', user_id_type: 'open_id' });
    if (pageToken) params.set('page_token', pageToken);
    const json = await larkFetch(baseTablePath(`records?${params}`, tableId), { token });
    items.push(...(json.data.items || []));
    pageToken = json.data.has_more ? json.data.page_token : undefined;
  } while (pageToken);
  return items;
}

// ---- Scoped queries (Lark record search with a filter) ----
// Filter helpers. Each condition matches a user/option field against one value.
const is = (field, value) => ({ field_name: field, operator: 'is', value: [value] });
// 'contains' for multi-person fields (Approvers): 'is' would need the whole list to match.
const contains = (field, value) => ({ field_name: field, operator: 'contains', value: [value] });
const anyOf = (conditions) => ({ conjunction: 'or', conditions });
const allOf = (...groups) => ({ conjunction: 'and', conditions: [], children: groups });

// Search a table with a filter; returns only matching records.
// `expect` is the same rule in JS, used only by VERIFY_SCOPED_QUERIES.
// Per-user cache of search answers: the requests behind one page (and quick page switches)
// share one Lark call instead of repeating it. In-flight searches are shared too. Cleared for
// a user when they write (submit, cancel, approve); others' changes show within QUERY_TTL_MS.
// Options per query:
//   ttl:   an answer younger than this is used as is.
//   stale: an answer younger than this (but past ttl) is used at once and refreshed in the
//          background (team and team leave: fast page switches; changes show on the next visit).
const QUERY_TTL_MS = 30 * 1000;
const STALE_MS = 10 * 60 * 1000;
const queryCache = new Map(); // token|table|filter -> { at, value, inflight }
function clearQueryCache(token) {
  for (const k of queryCache.keys()) if (k.startsWith(token + '|')) queryCache.delete(k);
}
function searchRecords(token, tableId, filter, label, expect, opts) {
  return cachedQuery(`${token}|${tableId}|${JSON.stringify(filter)}`, () => runSearch(token, tableId, filter, label, expect), opts);
}
// Records by ID (Lark returns up to 100 per call), cached like searches.
function getRecords(token, tableId, ids, opts) {
  const unique = [...new Set(ids)].sort();
  if (!unique.length) return Promise.resolve([]);
  return cachedQuery(`${token}|${tableId}|ids:${unique.join(',')}`, async () => {
    const chunks = [];
    for (let i = 0; i < unique.length; i += 100) chunks.push(unique.slice(i, i + 100));
    const answers = await Promise.all(chunks.map((record_ids) => larkFetch(baseTablePath('records/batch_get', tableId), {
      method: 'POST', token, body: { record_ids, user_id_type: 'open_id', automatic_fields: false },
    })));
    return answers.flatMap((json) => json.data.records || json.data.items || []);
  }, opts);
}
function cachedQuery(key, run, { ttl = QUERY_TTL_MS, stale = 0 } = {}) {
  let entry = queryCache.get(key);
  const age = entry && entry.value ? Date.now() - entry.at : Infinity;
  if (age < ttl) return Promise.resolve(entry.value);
  if (!entry) {
    if (queryCache.size > 2000) for (const [k, v] of queryCache) if (!v.inflight && Date.now() - v.at > STALE_MS) queryCache.delete(k);
    entry = {};
    queryCache.set(key, entry);
  }
  if (!entry.inflight) {
    entry.inflight = run().then(
      (value) => { entry.value = value; entry.at = Date.now(); entry.inflight = null; return value; },
      (err) => { entry.inflight = null; if (!entry.value) queryCache.delete(key); throw err; });
  }
  if (age < stale) {
    // Old answer now, fresh one in the background; the response says so (see leaveCalendar).
    waitUntil(entry.inflight.catch(() => {}));
    const stats = callStats.getStore();
    if (stats) stats.servedStale = true;
    return Promise.resolve(entry.value);
  }
  return entry.inflight;
}
async function runSearch(token, tableId, filter, label, expect) {
  const items = [];
  let pageToken;
  do {
    const params = new URLSearchParams({ page_size: '500', user_id_type: 'open_id' });
    if (pageToken) params.set('page_token', pageToken);
    const json = await larkFetch(baseTablePath(`records/search?${params}`, tableId), {
      method: 'POST', token, body: { filter, automatic_fields: false },
    });
    items.push(...(json.data.items || []));
    pageToken = json.data.has_more ? json.data.page_token : undefined;
  } while (pageToken);
  if (VERIFY_SCOPED && expect) {
    const all = await listTableRecords(token, tableId);
    const want = new Set(all.filter(expect).map((r) => r.record_id));
    const got = new Set(items.map((r) => r.record_id));
    const missing = [...want].filter((id) => !got.has(id));
    const extra = [...got].filter((id) => !want.has(id));
    console.log(`[verify] ${label}: ${got.size} of ${all.length} rows` +
      (missing.length || extra.length ? ` MISMATCH missing=${missing.join(',') || '-'} extra=${extra.join(',') || '-'}` : ' OK'));
  }
  return items;
}
const userIn = (v, ids) => usersOf(v).some((u) => ids.includes(u.id)); // for verify predicates

// Field definitions of the leave requests table (status options, leave types). Metadata only.
// The leave table's field list (layout and select options, no personal data): cached briefly.
const SHORT_CACHE_MS = 5 * 60 * 1000;
let fieldsCache = { promise: null, at: 0 };
async function listLeaveFields(token) {
  if (fieldsCache.promise && Date.now() - fieldsCache.at < SHORT_CACHE_MS) return fieldsCache.promise;
  const promise = fetchLeaveFields(token).then((items) => { resolveFieldNames(items); return items; });
  fieldsCache = { promise, at: Date.now() };
  promise.catch(() => { fieldsCache = { promise: null, at: 0 }; });
  return promise;
}
async function fetchLeaveFields(token, tableId = BASE_TABLE_ID) {
  const items = [];
  let pageToken;
  do {
    const params = new URLSearchParams({ page_size: '100' });
    if (pageToken) params.set('page_token', pageToken);
    const json = await larkFetch(baseTablePath(`fields?${params}`, tableId), { token });
    items.push(...(json.data.items || []));
    pageToken = json.data.has_more ? json.data.page_token : undefined;
  } while (pageToken);
  return items;
}

// Create one Leave requests record, as the app, naming `session`'s person in Actioned By.
// User fields are identified by open_id.
async function createRecord(session, fields) {
  const params = new URLSearchParams({ user_id_type: 'open_id', client_token: crypto.randomUUID() });
  const out = await larkFetch(baseTablePath(`records?${params}`), { method: 'POST', token: await getAppToken(), body: { fields: { ...fields, ...actedBy(session) } } });
  clearQueryCache(session.token);
  return out;
}

// Upload one file into the Base (as the app) for an attachment field; returns its file_token.
// Lark's single-request upload takes up to 20 MB.
// Vercel refuses requests over 4.5 MB; a 3 MB file is about 4 MB once base64-encoded.
const MAX_ATTACHMENT_BYTES = 3 * 1024 * 1024;
async function uploadAttachment({ name, type, bytes }) {
  const token = await getAppToken();
  const stats = callStats.getStore();
  if (stats) stats.calls++;
  const form = new FormData();
  form.append('file_name', name);
  form.append('parent_type', 'bitable_file');
  form.append('parent_node', BASE_APP_TOKEN);
  form.append('size', String(bytes.length));
  form.append('file', new Blob([bytes], { type: type || 'application/octet-stream' }), name);
  const res = await fetch(LARK_HOST + '/open-apis/drive/v1/medias/upload_all', {
    method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form,
  });
  const json = await res.json().catch(() => ({ code: -1, msg: `HTTP ${res.status}` }));
  if (json.code !== 0) throw new Error(`Uploading the attachment failed: code=${json.code} msg=${json.msg ?? json.message}`);
  return json.data.file_token;
}

// The attachment sent with a submit: { name, type, data (base64) } -> checked file, or an error.
function cleanAttachment(a) {
  if (!a) return { file: null };
  const name = String(a.name || '').replace(/[\\/\x00-\x1f]/g, '_').trim().slice(0, 200);
  if (!name || typeof a.data !== 'string') return { error: tr('srv.attachUnreadable') };
  const bytes = Buffer.from(a.data, 'base64');
  if (!bytes.length) return { error: tr('srv.attachEmpty') };
  if (bytes.length > MAX_ATTACHMENT_BYTES) return { error: tr('srv.attachTooBig') };
  return { file: { name, type: String(a.type || '').slice(0, 100), bytes } };
}

// Create or update several records of a table in one call, as the app
// (op: batch_create { records: [{ fields }] }, batch_update { records: [{ record_id, fields }] }).
// `session`: whose cached reads to clear afterwards.
// The app never deletes records: cancelled and withdrawn leave keeps its rows as history.
async function batchWrite(session, tableId, op, body) {
  const params = new URLSearchParams({ user_id_type: 'open_id' });
  if (op === 'batch_create') params.set('client_token', crypto.randomUUID());
  const out = await larkFetch(baseTablePath(`records/${op}?${params}`, tableId), { method: 'POST', token: await getAppToken(), body });
  clearQueryCache(session.token);
  return out;
}

// Update one Leave requests record's fields, as the app, naming `session`'s person in Actioned By.
async function updateRecord(session, recordId, fields) {
  const params = new URLSearchParams({ user_id_type: 'open_id' });
  const out = await larkFetch(baseTablePath(`records/${encodeURIComponent(recordId)}?${params}`), { method: 'PUT', token: await getAppToken(), body: { fields: { ...fields, ...actedBy(session) } } });
  clearQueryCache(session.token);
  return out;
}

// ---------- Leave management ----------
// Leave request field names. Updated in place to the Base's own spelling once the field list
// is loaded (matched ignoring capitalisation and spacing), so reads, filters and writes all match.
const F = { ...LEAVE_CFG.fields };
const fieldKey = (name) => String(name || '').toLowerCase().replace(/\s+/g, ' ').replace(/\s*\/\s*/g, '/').trim();
// Also records which configured names the table doesn't have (missingFields), and logs them
// once with the table's actual field names (names only), so renamed columns are easy to fix.
const OPTIONAL_FIELDS = new Set(['chineseName']); // fine to leave out of the Base: not logged as missing
const missingFields = new Map(); // table label -> [configured names not found]
function resolveFieldNames(fields, target = F, config = LEAVE_CFG.fields, table = 'Leave requests') {
  const byKey = new Map(fields.map((f) => [fieldKey(f.field_name), f.field_name]));
  const missing = [];
  for (const [k, name] of Object.entries(config)) {
    target[k] = byKey.get(fieldKey(name)) || name;
    if (!byKey.has(fieldKey(name)) && !OPTIONAL_FIELDS.has(k)) missing.push(name);
  }
  const before = JSON.stringify(missingFields.get(table) || []);
  missingFields.set(table, missing);
  if (missing.length && before !== JSON.stringify(missing)) {
    console.error(`[fields] ${table}: not found: ${missing.join(', ')}. The table has: ${fields.map((f) => f.field_name).join(', ')}`);
  }
}
const TZ = LEAVE_CFG.timezone;

const { textOf, usersOf } = parse;
const dateOf = (v) => parse.dateOf(v, TZ);

// ---- Leave periods: one row per run of back-to-back leave days, linked to its request ----
// Stored as periods (start, end, AM/PM at each end); the app works with the days they cover
// (entitlements.periodDays / dayRuns convert both ways).
const PF = { ...LEAVE_CFG.leavePeriodFields };
const HALVES = LEAVE_CFG.halves; // 'AM' | 'PM' -> the Base's Start/End AM/PM option
async function resolvePeriodFields(token) {
  if (!PERIODS_TABLE_ID) throw new Error('Set LARK_BASE_LEAVE_PERIODS_TABLE_ID in .env and restart.');
  return resolveTableFields(token, PERIODS_TABLE_ID, PF, LEAVE_CFG.leavePeriodFields, 'Leave periods');
}
const halfOf = (v, fallback) => {
  const t = textOf(v).trim().toLowerCase();
  return t === HALVES.AM.toLowerCase() ? 'AM' : t === HALVES.PM.toLowerCase() ? 'PM' : fallback;
};
// Record IDs from a link field ({ link_record_ids }, or a list of them).
function linkIdsOf(v) {
  if (!v) return [];
  if (typeof v === 'string') return [v];
  if (Array.isArray(v)) return v.flatMap(linkIdsOf);
  if (typeof v === 'object') return [...(v.link_record_ids || []), ...(v.record_ids || [])];
  return [];
}
// A blank Start AM/PM means the first day is whole; a blank End AM/PM, the last day is whole.
function normalizePeriod(row) {
  const f = row.fields || {};
  const start = dateOf(f[PF.start]);
  return {
    id: row.record_id,
    requestIds: linkIdsOf(f[PF.request]),
    start,
    end: dateOf(f[PF.end]) || start,
    startHalf: halfOf(f[PF.startHalf], 'AM'),
    endHalf: halfOf(f[PF.endHalf], 'PM'),
    applicants: usersOf(f[PF.applicant]),
    applicantIds: usersOf(f[PF.applicant]).map((u) => u.id),
    status: canonicalStatus(textOf(f[PF.status])),
    leaveType: textOf(f[PF.leaveType]),
    startMs: parse.numberOf(f[PF.start]), // as stored, to spot rows whose times are out of date
    endMs: parse.numberOf(f[PF.end]),
  };
}
// Leave Period Start/End carry times for calendar automations: a period starts at dayStart
// (halfDay if it starts in the afternoon) and ends at dayEnd (halfDay if it ends in the morning).
const PT = LEAVE_CFG.periodTimes || { dayStart: '00:00', halfDay: '12:00', dayEnd: '23:59' };
const minutesOf = (hhmm) => { const [h, m] = String(hhmm).split(':').map(Number); return (h * 60 + (m || 0)) * 60000; };
const periodStartMs = (p) => leave.dateToMs(p.start, TZ) + minutesOf(p.startHalf === 'PM' ? PT.halfDay : PT.dayStart);
const periodEndMs = (p) => leave.dateToMs(p.end, TZ) + minutesOf(p.endHalf === 'AM' ? PT.halfDay : PT.dayEnd);
const periodView = ({ id, start, end, startHalf, endHalf }) => ({ id, start, end, startHalf, endHalf });
const daysOfPeriods = (periods) => periods.flatMap(entitlements.periodDays).sort((a, b) => a.date.localeCompare(b.date));
// Requests built from Leave periods rows alone (no Leave requests call), through the rows'
// Applicant, Status and Leave Type lookups: enough for calendars and "also away".
function requestsFromPeriods(periodRows) {
  const byRequest = new Map();
  for (const row of periodRows) {
    const p = normalizePeriod(row);
    const id = p.requestIds[0];
    if (!id || !p.start) continue;
    if (!byRequest.has(id)) {
      byRequest.set(id, { id, applicants: p.applicants, applicantIds: p.applicantIds, approverIds: [],
        leaveType: p.leaveType, status: p.status, periods: [] });
    }
    byRequest.get(id).periods.push(periodView(p));
  }
  return [...byRequest.values()].map((r) => {
    const dayList = daysOfPeriods(r.periods);
    return { ...r, dayList, start: dayList[0]?.date || '', end: dayList.at(-1)?.date || '' };
  }).filter((r) => r.dayList.length);
}
// A request's days for the browser (no record IDs).
const dayView = (r) => r.dayList.map(({ date, part }) => ({ date, part }));

// periodById: Leave periods rows already read (normalizePeriod), by record ID.
function normalizeRecord(r, periodById = new Map()) {
  const f = r.fields || {};
  const applicants = usersOf(f[F.applicant]);
  // A request's dates are its Leave periods rows only.
  // Matched both ways: the request's Leave Periods link, and each period's own Leave Request
  // link, so a differently named (or missing) link field on Leave requests doesn't lose days.
  const ids = new Set(linkIdsOf(f[F.periods]));
  for (const [id, p] of periodById) if (p.requestIds.includes(r.record_id)) ids.add(id);
  const periods = [...ids].map((id) => periodById.get(id)).filter((p) => p && p.start).map(periodView)
    .sort((a, b) => a.start.localeCompare(b.start));
  const dayList = daysOfPeriods(periods);
  return {
    id: r.record_id,
    applicants,
    applicantIds: applicants.map((u) => u.id),
    approverIds: [], // filled from the Employees table where needed
    leaveType: textOf(f[F.leaveType]),
    periods, // [{ id (Leave periods row), start, end, startHalf, endHalf }]
    dayList, // the days they cover: [{ date, part }]
    start: dayList[0]?.date || '',
    end: dayList.at(-1)?.date || '',
    status: canonicalStatus(textOf(f[F.status])),
    reason: textOf(f[F.reason]),
    remarks: textOf(f[F.remarks]),
    cancelReason: textOf(f[F.cancelReason]),
    cancelDecision: textOf(f[F.cancelDecision]),
    approvedAt: f[F.approvedAt] ? new Date(Number(f[F.approvedAt])).toISOString() : '',
    // Kept on the server: the browser only gets names and sizes, and downloads through
    // /api/leave/attachment, which checks the user may see the request.
    attachments: (Array.isArray(f[F.attachment]) ? f[F.attachment] : [])
      .filter((a) => a && a.file_token)
      .map((a) => ({ name: String(a.name || 'attachment'), size: Number(a.size) || 0, type: String(a.type || ''), token: a.file_token, url: a.url || '' })),
  };
}

// Download one attachment of a leave request, as the user, if they may see the request:
// their own, or one from someone who lists them as an approver.
const INLINE_TYPES = /^(application\/pdf|image\/(png|jpeg|gif|webp)|text\/plain)$/;
async function leaveAttachment(session, recordId, index, res) {
  const { token, openId: me } = session;
  const [mine, reports, info] = await Promise.all([loadMyRequests(token, me), loadMyReports(token, me), loadStatusInfo(token)]);
  let r = mine.find((x) => x.id === recordId);
  if (!r && reports.length) {
    const statuses = [...new Set([info.statusKeys.pending, info.statusKeys.cancellationPending, ...LEAVE_CFG.consumingStatuses])]
      .filter((st) => st && statusOptionNames.has(st));
    const theirs = await loadRequestsOf(token, reports.map((e) => e.userId), statuses, 'requests: reports (attachment)');
    r = theirs.find((x) => x.id === recordId);
  }
  const a = r?.attachments?.[index];
  if (!a) return sendJson(res, 404, { error: tr('srv.attachNotFound') });
  const src = a.url || `${LARK_HOST}/open-apis/drive/v1/medias/${encodeURIComponent(a.token)}/download`;
  if (!src.startsWith(LARK_HOST + '/')) return sendJson(res, 502, { error: tr('srv.attachBadAddress') });
  const up = await fetch(src, { headers: { Authorization: `Bearer ${token}` } });
  if (!up.ok || !up.body) return sendJson(res, 502, { error: tr('srv.attachRefused', { status: up.status }) });
  const type = a.type || up.headers.get('content-type') || 'application/octet-stream';
  const inline = INLINE_TYPES.test(type);
  res.writeHead(200, {
    'Content-Type': inline ? type : 'application/octet-stream',
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(a.name)}`,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': 'sandbox',
    'Cache-Control': 'private, no-store',
    ...(up.headers.get('content-length') ? { 'Content-Length': up.headers.get('content-length') } : {}),
  });
  Readable.fromWeb(up.body).pipe(res);
}

// Employees field names, resolved to the Base's spelling like F (field list cached briefly).
const EF = { ...LEAVE_CFG.employeeFields };
let employeeFields = { promise: null, at: 0 };
function resolveEmployeeFields(token) {
  if (employeeFields.promise && Date.now() - employeeFields.at < SHORT_CACHE_MS) return employeeFields.promise;
  const promise = fetchLeaveFields(token, EMPLOYEES_TABLE_ID).then((items) => resolveFieldNames(items, EF, LEAVE_CFG.employeeFields, 'Employees'));
  employeeFields = { promise, at: Date.now() };
  promise.catch(() => { employeeFields = { promise: null, at: 0 }; });
  return promise;
}
const NF = { ...LEAVE_CFG.entitlementFields };

// Field names of the other tables, resolved like F (cached briefly, in-flight shared).
const tableFieldCache = new Map(); // tableId -> { promise, at }
function resolveTableFields(token, tableId, target, config, label) {
  const c = tableFieldCache.get(tableId);
  if (c && Date.now() - c.at < SHORT_CACHE_MS) return c.promise;
  const promise = fetchLeaveFields(token, tableId).then((items) => resolveFieldNames(items, target, config, label));
  tableFieldCache.set(tableId, { promise, at: Date.now() });
  promise.catch(() => tableFieldCache.delete(tableId));
  return promise;
}
const resolveEntitlementFields = (token) => resolveTableFields(token, ENTITLEMENTS_TABLE_ID, NF, LEAVE_CFG.entitlementFields, 'Leave entitlements');

function normalizeEmployee(r) {
  const f = r.fields || {};
  const user = usersOf(f[EF.user])[0];
  return user && {
    userId: user.id,
    name: user.name,
    joined: dateOf(f[EF.joinedDate]),
    approverIds: usersOf(f[EF.approvers]).map((u) => u.id), // any one of them can decide
  };
}

// Employees: my row, then my team (my approvers, everyone sharing an approver with me,
// and everyone I approve). Nobody else's row is fetched.

// People from the Employees table, in at most two queries that also answer "am I an approver?".
// Step 1: my own row and everyone who lists me in Approvers (my reports). Reused for only a few
//         seconds (ttl), so the Approvals tab follows changes in the Base almost at once.
// Step 2 (only if I have approvers): my approvers' rows and everyone who shares one of them.
// opts: cache options (see searchRecords). The Approvals tab check asks for a fresh answer.
async function loadMeAndReports(token, me, opts = { ttl: QUERY_TTL_MS, stale: STALE_MS }) {
  if (!EMPLOYEES_TABLE_ID) throw new Error('Set LARK_BASE_EMPLOYEES_TABLE_ID in .env and restart.');
  await resolveEmployeeFields(token);
  const rows = await searchRecords(token, EMPLOYEES_TABLE_ID, anyOf([is(EF.user, me), contains(EF.approvers, me)]),
    'employees: me and my reports', (r) => userIn(r.fields?.[EF.user], [me]) || userIn(r.fields?.[EF.approvers], [me]), opts);
  const people = rows.map(normalizeEmployee).filter(Boolean);
  return {
    mine: people.find((e) => e.userId === me),
    reports: people.filter((e) => e.userId !== me && e.approverIds.includes(me)),
  };
}

async function loadMyReports(token, me, opts) {
  return (await loadMeAndReports(token, me, opts)).reports;
}
// The tab check: at most 5 seconds old, so approver changes in the Base show almost at once.
async function isApproverNow(token, me) {
  return (await loadMyReports(token, me, { ttl: 5000 })).length > 0;
}

// Team: me, my reports, my approvers, and people who share one of my approvers.
async function teamEmployees(session) {
  const { token, openId: me } = session;
  const { mine, reports } = await loadMeAndReports(token, me);
  const approvers = mine ? mine.approverIds.filter((id) => id !== me) : [];
  let others = [];
  if (approvers.length) {
    const rows = await searchRecords(token, EMPLOYEES_TABLE_ID, anyOf([
      ...approvers.map((id) => is(EF.user, id)),
      ...approvers.map((id) => contains(EF.approvers, id)),
    ]), 'employees: my approvers and teammates', (r) => userIn(r.fields?.[EF.user], approvers) || userIn(r.fields?.[EF.approvers], approvers),
    { stale: STALE_MS });
    others = rows.map(normalizeEmployee).filter(Boolean)
      .filter((e) => approvers.includes(e.userId) || e.approverIds.some((a) => approvers.includes(a)));
  }
  const byId = new Map();
  for (const e of [mine, ...reports, ...others].filter(Boolean)) byId.set(e.userId, e);
  return [...byId.values()];
}

// Leave entitlements: mine only.
async function loadMyEntitlements(token, me) {
  if (!ENTITLEMENTS_TABLE_ID) throw new Error('Set LARK_BASE_ENTITLEMENTS_TABLE_ID in .env and restart.');
  await resolveEntitlementFields(token);
  const rows = await searchRecords(token, ENTITLEMENTS_TABLE_ID, anyOf([is(NF.employee, me)]), 'entitlements: mine',
    (r) => userIn(r.fields?.[NF.employee], [me]));
  return rows.map(entitlementFromRow).filter((e) => e.employeeIds.includes(me));
}
// Single-choice options named in leave-config.json (entitlementOptions) -> their key, or null.
const EO = LEAVE_CFG.entitlementOptions;
const optionKey = (options, v) => {
  const t = fieldKey(textOf(v));
  return Object.keys(options).find((k) => fieldKey(options[k]) === t) || null;
};
// One Leave entitlements row -> the entitlement the rules work with.
function entitlementFromRow(r) {
    const f = r.fields || {};
    return {
      id: r.record_id,
      employeeIds: usersOf(f[NF.employee]).map((u) => u.id),
      leaveType: textOf(f[NF.leaveType]),
      workYear: parse.numberOf(f[NF.workYear]),
      annual: parse.numberOf(f[NF.annualEntitlement]),
      prorated: parse.numberOf(f[NF.proratedEntitlement]),
      denominator: parse.numberOf(f[NF.accrualDenominator]),
      // Blank or invalid: none (no default; with Expires on = Validity (months) the row gives no leave).
      validityMonths: (() => {
        const n = parse.numberOf(f[NF.validityMonths]);
        return Number.isInteger(n) && n > 0 ? n : null;
      })(),
      // 'endDate': allocations stay in effect until End Date. Otherwise (Validity (months) or
      // blank): for Validity (months) from each allocation date.
      expiresOn: optionKey(EO.expiresOn, f[NF.expiresOn]), // 'validity' | 'endDate' | null (blank)
      requiresAttachment: optionKey(EO.requiresAttachment, f[NF.requiresAttachment]) === 'yes',
      // A number (0 or more): work-year allocations whose remainder carries into the next year,
      // up to this many days. Blank: no carry forward.
      carryForwardCap: (() => {
        const v = f[NF.carryForwardCap];
        if (v == null || textOf(v).trim() === '') return null;
        const n = parse.numberOf(v);
        return Number.isFinite(n) && n >= 0 ? n : null;
      })(),
      nameZh: textOf(f[NF.chineseName]).trim(),
      start: dateOf(f[NF.startDate]),
      end: dateOf(f[NF.endDate]),
    };
}

// Leave requests: mine (any status).
// My requests that can still matter: those ending on or after a cut-off date. Leave only uses
// allocations in effect on its own dates, and allocations last at most `validity` months, so
// leave older than two validity periods before 1 Jan of this year can't affect any balance
// shown (the second period covers older leave that used up allocations later leave would
// otherwise take). Older requests are left out of the app, including its history list.
// The validity used is the longest on the user's own entitlement rows (default if none); a row
// that expires on its End Date counts the months from 1 Jan of its work year to that date.
function requestsCutoff(validityMonths) {
  const jan1 = leave.todayIn(TZ).slice(0, 4) + '-01-01';
  return entitlements.addMonths(jan1, -2 * validityMonths);
}
function validityMonthsOf(e) {
  // Carry forward: own allocations last to the end of the work year, carried ones to the end of
  // the next: 24 months from 1 Jan of the work year.
  if (entitlements.carriesForward(e)) return 24;
  if (e.expiresOn === 'endDate' && e.end && e.workYear) {
    const [y, m] = e.end.split('-').map(Number);
    return Math.max(0, (y - e.workYear) * 12 + m);
  }
  return e.expiresOn === 'validity' ? e.validityMonths || 0 : 0;
}
const longestValidityOf = (ents) =>
  Math.max(0, ...ents.map(validityMonthsOf));
// Each user's longest validity, remembered from their last entitlement read on this server.
// Only a guess for the first query: answers that need it exact use loadMine(), which checks it.
const knownValidity = new Map();
const guessCutoff = (me) => requestsCutoff(knownValidity.get(me) || 0);

// Request rows -> requests with their days. Leave periods rows already read (from a search)
// are reused; any other periods of those requests are read by ID in one call.
async function withPeriods(token, requestRows, periodRows = [], cacheOpts) {
  await resolvePeriodFields(token);
  const byId = new Map(periodRows.map((row) => [row.record_id, normalizePeriod(row)]));
  const missing = requestRows.flatMap((r) => linkIdsOf(r.fields?.[F.periods])).filter((id) => !byId.has(id));
  for (const row of await getRecords(token, PERIODS_TABLE_ID, missing, cacheOpts)) byId.set(row.record_id, normalizePeriod(row));
  return requestRows.map((r) => normalizeRecord(r, byId));
}

// Leave periods rows of these people overlapping [from, to] (either end optional; a period
// overlaps when it starts on or before `to` and ends on or after `from`), found through the
// Applicant lookup and the dates, so only their own leave is read.
async function searchPeriods(token, applicantIds, { from, to, statuses }, label, cacheOpts) {
  await Promise.all([resolvePeriodFields(token), statuses && listLeaveFields(token)]);
  const day = (d) => ['ExactDate', String(leave.dateToMs(d, TZ))];
  const conditions = [];
  if (from) conditions.push({ field_name: PF.end, operator: 'isGreater', value: day(entitlements.addDays(from, -1)) });
  if (to) conditions.push({ field_name: PF.start, operator: 'isLess', value: day(entitlements.addDays(to, 1)) });
  const groups = [anyOf(applicantIds.map((id) => is(PF.applicant, id)))];
  if (conditions.length) groups.push({ conjunction: 'and', conditions });
  // Status through the lookup. If Lark refuses that filter, search without it (once logged)
  // and keep the statuses here instead.
  if (statuses && !statusFilterRefused) groups.push(anyOf(statuses.map((st) => is(PF.status, baseStatus(st)))));
  const keep = (row) => {
    const p = normalizePeriod(row);
    return p.applicantIds.some((id) => applicantIds.includes(id)) && (!from || p.end >= from) && (!to || p.start <= to)
      && (!statuses || statuses.includes(p.status));
  };
  let rows;
  try {
    rows = await searchRecords(token, PERIODS_TABLE_ID, allOf(...groups), label, keep, cacheOpts);
  } catch (err) {
    if (!statuses || statusFilterRefused || !/code=1254018/.test(err.message)) throw err;
    statusFilterRefused = true;
    console.error('[periods] Lark refused the Status filter on Leave periods; filtering statuses in the app instead.');
    return searchPeriods(token, applicantIds, { from, to, statuses }, label, cacheOpts);
  }
  return rows.filter(keep);
}
let statusFilterRefused = false;

// My requests with leave on or after `from` (default: the remembered cut-off), found through
// my Leave periods rows. opts.before: only leave before this date (used to fetch a missing gap).
// Requests ending before the cut-off are left out (see requestsCutoff).
async function loadMyRequests(token, me, opts = {}) {
  await Promise.all([listLeaveFields(token), resolvePeriodFields(token)]); // the Base's own spellings, before the filter
  const from = opts.from || guessCutoff(me);
  const before = opts.before;
  const periodRows = await searchPeriods(token, [me], { from, to: before && entitlements.addDays(before, -1) },
    before ? 'periods: mine (older gap)' : 'periods: mine (recent)');
  const ids = periodRows.flatMap((row) => normalizePeriod(row).requestIds);
  const rows = await getRecords(token, BASE_TABLE_ID, ids);
  const keep = (r) => (before ? !!r.end && r.end >= from && r.end < before : !r.end || r.end >= from);
  return (await withPeriods(token, rows, periodRows)).filter((r) => r.applicantIds.includes(me) && keep(r));
}

// My entitlements and my requests, for balances and checks. Both are read at the same time,
// using the remembered cut-off for the requests. Once the entitlement rows are in, the exact
// cut-off comes from their Validity (months); if it reaches further back than the guess
// (a longer validity, first time on this server), only the missing older stretch is read.
async function loadMine(token, me) {
  const guess = guessCutoff(me);
  const [ents, records] = await Promise.all([loadMyEntitlements(token, me), loadMyRequests(token, me, { from: guess })]);
  const validity = longestValidityOf(ents);
  knownValidity.set(me, validity);
  const exact = requestsCutoff(validity);
  if (exact < guess) {
    const older = await loadMyRequests(token, me, { from: exact, before: guess });
    const seen = new Set(records.map((r) => r.id));
    records.push(...older.filter((r) => !seen.has(r.id)));
  }
  // A shorter validity than guessed: drop what's older than the exact cut-off.
  return { ents, records: records.filter((r) => !(r.end || r.start) || (r.end || r.start) >= exact) };
}

// Leave requests of other people, restricted to the given applicants and statuses.
// Status names: the config's spelling is used inside the app; the Base's own option spelling
// (matched ignoring capitalisation) is used when filtering and writing.
const CONFIG_STATUSES = Object.values(LEAVE_CFG.statuses);
const canonicalStatus = (name) => CONFIG_STATUSES.find((c) => c.toLowerCase() === String(name || '').trim().toLowerCase()) || name;
let statusOptionNames = new Map(); // canonical -> Base option name, refreshed with the field list
const baseStatus = (canonical) => statusOptionNames.get(canonical) || canonical;

// With a range ({ from, to }): leave overlapping it, built from Leave periods rows alone (one
// call; no remarks or attachments): for calendars.
// Without a range: whole requests, found by applicant and status in the Leave requests table;
// their periods are searched at the same time (Leave periods by applicant and status).
// Requests without Leave periods rows have no dates, so the app leaves them out.
async function loadRequestsOf(token, applicantIds, statuses, label, range, cacheOpts) {
  if (!applicantIds.length || !statuses.length) return [];
  await Promise.all([listLeaveFields(token), resolvePeriodFields(token)]); // spellings, before the filters
  if (range) {
    const periodRows = await searchPeriods(token, applicantIds, { ...range, statuses }, label + ' (periods)', cacheOpts);
    return requestsFromPeriods(periodRows).filter((r) => r.applicantIds.some((id) => applicantIds.includes(id)) && statuses.includes(r.status));
  }
  const [rows, periodRows] = await Promise.all([
    searchRecords(token, BASE_TABLE_ID, allOf(
      anyOf(applicantIds.map((id) => is(F.applicant, id))),
      anyOf(statuses.map((st) => is(F.status, baseStatus(st)))),
    ), label, (r) => userIn(r.fields?.[F.applicant], applicantIds) && statuses.includes(canonicalStatus(textOf(r.fields?.[F.status]))),
    cacheOpts),
    // Usually all their periods; any missing (e.g. a status just changed) are read by ID after.
    searchPeriods(token, applicantIds, { statuses }, label + ' (periods)', cacheOpts).catch(() => []),
  ]);
  return (await withPeriods(token, rows, periodRows, cacheOpts))
    .filter((r) => r.dayList.length && r.applicantIds.some((id) => applicantIds.includes(id)) && statuses.includes(r.status));
}

// Just my own requests, with status info: enough to check or submit a request.
// With entitlements too, since every caller needs both.
// leaveTypes here = the types I can apply for: those on my own Leave entitlements rows, in the
// order of the Leave requests table's Leave type options (types not among them last, A–Z).
async function loadMyLeaveData(session) {
  const [info, { ents, records }] = await Promise.all([loadStatusInfo(session.token), loadMine(session.token, session.openId)]);
  return { ...info, leaveTypes: entitledTypes(ents, info.leaveTypes), records, ents };
}
// Leave type -> its Chinese name, from my Leave entitlements rows (optional column).
function typeLabelsOf(ents) {
  const out = {};
  for (const e of ents) if (e.leaveType && e.nameZh && !out[e.leaveType]) out[e.leaveType] = e.nameZh;
  return out;
}
function entitledTypes(ents, fieldOrder = []) {
  const mine = [...new Set(ents.map((e) => e.leaveType).filter(Boolean))];
  return [...fieldOrder.filter((t) => mine.includes(t)), ...mine.filter((t) => !fieldOrder.includes(t)).sort()];
}

// Status options and leave types from the leave table's field list (cached).
async function loadStatusInfo(token) {
  const fields = await listLeaveFields(token);
  const options = (name) => (fields.find((f) => f.field_name === name)?.property?.options || []).map((o) => o.name);
  statusOptionNames = new Map(options(F.status).map((o) => [canonicalStatus(o), o]));
  const statusKeys = {};
  for (const [k, name] of Object.entries(LEAVE_CFG.statuses)) if (statusOptionNames.has(canonicalStatus(name))) statusKeys[k] = name;
  // The Status options are a fixed set: a missing required one is an error, never a fallback.
  const optional = new Set(LEAVE_CFG.optionalStatuses || []);
  const missing = Object.entries(LEAVE_CFG.statuses).filter(([k]) => !optional.has(k) && !statusKeys[k]).map(([, name]) => name);
  if (missing.length) {
    console.error(`[statuses] Leave requests > ${F.status} is missing required option(s): ${missing.join(', ')}`);
    throw new Error(tr('srv.statusOptionsMissing', { field: F.status, options: missing.join(', ') }));
  }
  return { statusKeys, leaveTypes: options(F.leaveType) };
}


// Public Holidays table: rows of title + date range -> { 'YYYY-MM-DD': [titles] } for every
// day in each range (several holidays can fall on one day). Cached briefly: holidays rarely change and several endpoints need them.
const HF = { ...LEAVE_CFG.holidayFields };
// Holidays rarely change, and reading them is slow, so:
// - only holidays starting from 1 Jan last year to 31 Dec next year are read, and only the four
//   fields the app shows (not the table's other columns);
// - an answer up to HOLIDAY_FRESH_MS old is used as is; up to HOLIDAY_KEEP_MS old it is used at
//   once and refreshed in the background, so pages don't wait for it.
const HOLIDAY_FRESH_MS = 30 * 60 * 1000;
const HOLIDAY_KEEP_MS = 24 * 60 * 60 * 1000;
let holidayCache = { map: null, at: 0, refreshing: null };
async function loadHolidays(token) {
  if (!HOLIDAYS_TABLE_ID) throw new Error('Set LARK_BASE_PUBLIC_HOLIDAYS_TABLE_ID in .env and restart.');
  const age = holidayCache.map ? Date.now() - holidayCache.at : Infinity;
  if (age < HOLIDAY_FRESH_MS) return holidayCache.map;
  if (!holidayCache.refreshing) {
    holidayCache.refreshing = readHolidays(token)
      .then((map) => { holidayCache = { map, at: Date.now(), refreshing: null }; return map; },
        (err) => { holidayCache.refreshing = null; throw err; });
  }
  if (age < HOLIDAY_KEEP_MS) {
    waitUntil(holidayCache.refreshing.catch((e) => console.error('Refreshing public holidays failed:', e.message)));
    return holidayCache.map;
  }
  return holidayCache.refreshing;
}
async function readHolidays(token) {
  await resolveTableFields(token, HOLIDAYS_TABLE_ID, HF, LEAVE_CFG.holidayFields, 'Public Holidays');
  const year = Number(leave.todayIn(TZ).slice(0, 4));
  const day = (d) => ['ExactDate', String(leave.dateToMs(d, TZ))];
  const filter = { conjunction: 'and', conditions: [
    { field_name: HF.startDate, operator: 'isGreater', value: day(`${year - 2}-12-31`) },
    { field_name: HF.startDate, operator: 'isLess', value: day(`${year + 2}-01-01`) },
  ] };
  // Only columns the table has (a missing optional one, e.g. Title, would fail the whole read).
  const absent = missingFields.get('Public Holidays') || [];
  const fieldNames = [HF.label, HF.title, HF.startDate, HF.endDate].filter((n) => !absent.includes(n));
  const rows = [];
  let pageToken;
  do {
    const params = new URLSearchParams({ page_size: '500' });
    if (pageToken) params.set('page_token', pageToken);
    const json = await larkFetch(baseTablePath(`records/search?${params}`, HOLIDAYS_TABLE_ID), {
      method: 'POST', token, body: { filter, field_names: fieldNames, automatic_fields: false },
    });
    rows.push(...(json.data.items || []));
    pageToken = json.data.has_more ? json.data.page_token : undefined;
  } while (pageToken);
  const map = {};
  for (const r of rows) {
    const f = r.fields || {};
    const title = (textOf(f[HF.label]).trim() || textOf(f[HF.title]).trim()); // PH_ID shows the country too
    const start = dateOf(f[HF.startDate]);
    const end = dateOf(f[HF.endDate]) || start;
    if (!start || end < start) continue;
    for (let d = start; d <= end; d = entitlements.addDays(d, 1)) (map[d] ||= []).push(title || 'Public holiday');
  }
  return map;
}

// Balance page: per leave type, from entitlements + requests.
// Planned leave: days after today on approved or pending requests, by status.
function plannedLeaves(requests, today) {
  const statuses = [...LEAVE_CFG.consumingStatuses, ...LEAVE_CFG.pendingStatuses];
  const list = [];
  const byStatus = new Map();
  for (const r of requests) {
    if (!statuses.includes(r.status)) continue;
    const days = entitlements.leaveDays(r).filter((d) => d.date > today).reduce((s, d) => s + d.portion, 0);
    if (!days) continue;
    byStatus.set(r.status, (byStatus.get(r.status) || 0) + days);
    list.push({ start: r.start, end: r.end, dayList: dayView(r), status: r.status, days });
  }
  return {
    total: [...byStatus.values()].reduce((s, x) => s + x, 0),
    // Statuses in config order.
    byStatus: statuses.filter((st) => byStatus.has(st)).map((st) => ({ status: st, days: byStatus.get(st) })),
    requests: list.sort((a, b) => a.start.localeCompare(b.start)),
  };
}

async function leaveBalance(session) {
  const me = session.openId;
  const { ents: myEnts, records: myReqs } = await loadMine(session.token, me);
  const today = leave.todayIn(TZ);
  const types = [...new Set([...myEnts.map((e) => e.leaveType), ...myReqs.map((r) => r.leaveType)])].filter(Boolean);
  return {
    today,
    typeLabels: typeLabelsOf(myEnts),
    types: types.map((t) => {
      const typeEnts = myEnts.filter((e) => e.leaveType === t).sort((a, b) => a.workYear - b.workYear);
      const b = entitlements.leaveTypeBalance(typeEnts, myReqs.filter((r) => r.leaveType === t), {
        today,
        consumingStatuses: LEAVE_CFG.consumingStatuses,
        pendingStatuses: LEAVE_CFG.pendingStatuses,
      });
      delete b.tranches;
      return {
        leaveType: t,
        hasEntitlement: typeEnts.length > 0,
        plannedLeaves: plannedLeaves(myReqs.filter((r) => r.leaveType === t), today),
        entitlements: typeEnts.map(({ workYear, annual, prorated, denominator, start, end }) => ({ workYear, annual, prorated, denominator, start, end })),
        ...b,
      };
    }),
  };
}

const RESERVING = [...LEAVE_CFG.consumingStatuses, ...LEAVE_CFG.pendingStatuses];
const balanceOpts = (today) => ({
  today,
  consumingStatuses: LEAVE_CFG.consumingStatuses,
  pendingStatuses: LEAVE_CFG.pendingStatuses,
});

// Applicable balance + pending days per leave type with an entitlement.
function balancesFor(userId, ents, records, today) {
  const myEnts = ents.filter((e) => e.employeeIds.includes(userId));
  const myReqs = records.filter((r) => r.applicantIds.includes(userId));
  return [...new Set(myEnts.map((e) => e.leaveType))].map((t) => {
    const b = entitlements.leaveTypeBalance(myEnts.filter((e) => e.leaveType === t), myReqs.filter((r) => r.leaveType === t), balanceOpts(today));
    return { leaveType: t, applicable: b.applicable, pending: b.pending, booked: b.planned,
      requiresAttachment: entitlements.requiresAttachment(myEnts.filter((e) => e.leaveType === t), today) };
  });
}

// Projected balance on a future date: allocations in effect on that date (including ones
// not yet allocated today) minus approved and pending leave, same order of use as everywhere else.
function projectedBalances(userId, ents, records, date) {
  const myEnts = ents.filter((e) => e.employeeIds.includes(userId));
  const myReqs = records.filter((r) => r.applicantIds.includes(userId));
  return [...new Set(myEnts.map((e) => e.leaveType))].map((t) => {
    const b = entitlements.leaveTypeBalance(myEnts.filter((e) => e.leaveType === t), myReqs.filter((r) => r.leaveType === t),
      { ...balanceOpts(date), consumingStatuses: RESERVING, pendingStatuses: [] });
    return { leaveType: t, projected: b.applicable, breakdown: b.breakdown };
  });
}

async function leaveProjection(session, date) {
  if (!entitlements.isDate(date)) return { status: 400, body: { error: tr('srv.dateFormat') } };
  const { ents, records } = await loadMine(session.token, session.openId);
  return { status: 200, body: { date, today: leave.todayIn(TZ), balances: projectedBalances(session.openId, ents, records, date) } };
}

function validationContext(session, d, ents, today, excludeId) {
  return {
    today,
    entitlements: ents.filter((e) => e.employeeIds.includes(session.openId)),
    requests: d.records.filter((r) => r.applicantIds.includes(session.openId)),
    excludeId,
    leaveTypes: d.leaveTypes,
    reservingStatuses: RESERVING,
  };
}


// Apply page: team calendar, my balances, holidays and rules.
// Apply page: my requests (all of them: balances and checks need them), my balances and
// holidays. Team leave for the calendar comes month by month from /api/leave/calendar.
async function leaveApplyData(session) {
  const [d, holidays] = await Promise.all([loadMyLeaveData(session), loadHolidays(session.token)]);
  const ents = d.ents;
  const today = leave.todayIn(TZ);
  const me = session.openId;
  const myEvents = d.records
    .filter((r) => r.start && RESERVING.includes(r.status))
    .map((r) => ({
      who: me, name: 'You', mine: true,
      id: r.id, leaveType: r.leaveType, status: r.status, reason: r.reason,
      start: r.start, end: r.end, dayList: dayView(r),
      pending: LEAVE_CFG.pendingStatuses.includes(r.status),
      days: entitlements.leaveDays(r).reduce((t, x) => t + x.portion, 0),
      actions: myActions(r, d, today).filter((a) => a === 'withdraw' || a === 'request_cancel'),
    }));
  return {
    today,
    me: { name: session.name },
    leaveTypes: d.leaveTypes,
    typeLabels: typeLabelsOf(ents),
    rules: {},
    holidays,
    balances: balancesFor(me, ents, d.records, today),
    myEvents,
    // For /apply?edit=<id>
    editable: d.records.filter((r) => myActions(r, d, today).includes('resubmit'))
      .map((r) => ({ id: r.id, leaveType: r.leaveType, start: r.start, dayList: dayView(r), reason: r.reason })),
  };
}

// Calendar paging: approved leave overlapping [from, to] for my team, me included. The same
// answer serves Apply leave and Approvals (the browser shares it between them). Leave types
// are given for my own leave and the people I approve. Served from cache while refreshing.
async function leaveCalendar(session, q) {
  const { token, openId: me } = session;
  const from = String(q.get('from') || ''), to = String(q.get('to') || '');
  if (!entitlements.isDate(from) || !entitlements.isDate(to) || to < from || entitlements.addMonths(from, 4) < to) {
    return { status: 400, body: { error: tr('srv.rangeFormat') } };
  }
  // fresh=1: wait for current data (the page asks this when the first answer was an old copy).
  const fresh = q.get('fresh') === '1';
  const [team] = await Promise.all([teamEmployees(session), loadStatusInfo(token)]);
  const approved = LEAVE_CFG.consumingStatuses.filter((st) => statusOptionNames.has(st));
  const ids = team.map((e) => e.userId);
  if (!ids.includes(me)) ids.push(me);
  const rows = await loadRequestsOf(token, ids, approved, 'requests: team approved in range', { from, to },
    fresh ? { ttl: 0 } : { ttl: 10 * 1000, stale: STALE_MS }); // older than 10s: shown, then refreshed
  const person = (id) => team.find((e) => e.userId === id);
  const events = rows.map((r) => {
    const mine = r.applicantIds.includes(me);
    const who = mine ? me : r.applicantIds.find((id) => ids.includes(id));
    const p = person(who);
    const showType = mine || (!!p && p.approverIds.includes(me));
    return {
      id: r.id, who, mine, name: mine ? 'You' : p?.name || r.applicants[0]?.name || '',
      start: r.start, end: r.end, dayList: dayView(r), status: r.status,
      ...(showType ? { leaveType: r.leaveType } : {}),
    };
  });
  return { status: 200, body: { from, to, events, stale: !!callStats.getStore()?.servedStale } };
}

const sgNow = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, dateStyle: 'short', timeStyle: 'short', hour12: false }).format(new Date());
const appendLog = (existing, line) => (existing ? existing + '\n' : '') + `[${sgNow()}] ${line}`;

// The chosen days: [{ date: 'YYYY-MM-DD', part: 'full' | 'AM' | 'PM' }], one per date, in order.
const MAX_REQUEST_DAYS = 366;
function cleanRequest(b) {
  const parts = new Map();
  for (const x of (Array.isArray(b.days) ? b.days : []).slice(0, MAX_REQUEST_DAYS + 1)) {
    const date = String(x?.date || '');
    if (entitlements.isDate(date)) parts.set(date, x.part === 'AM' || x.part === 'PM' ? x.part : 'full');
  }
  const dayList = [...parts].sort((a, b) => a[0].localeCompare(b[0])).map(([date, part]) => ({ date, part }));
  return {
    leaveType: String(b.leaveType || ''),
    dayList,
    start: dayList[0]?.date || '',
    end: dayList.at(-1)?.date || '',
    tooMany: dayList.length > MAX_REQUEST_DAYS,
    reason: String(b.reason || '').slice(0, 2000),
    hasAttachment: !!b.hasAttachment, // check: a file is chosen (submit sets it from the upload)
  };
}

// The status the UI shows: the Base's own.
function displayStatus(r) {
  return r.status || '(none)';
}

// One of my requests for the browser: no file tokens or day row IDs.
function requestView(r, d, today) {
  const { dayList, periods, attachments, approverIds, ...rest } = r;
  return {
    ...rest, dayList: dayView(r),
    attachments: attachments.map((a, i) => ({ name: a.name, size: a.size, href: `/api/leave/attachment?id=${encodeURIComponent(r.id)}&i=${i}` })),
    days: entitlements.leaveDays(r).reduce((t, x) => t + x.portion, 0), displayStatus: displayStatus(r),
  };
}

function myActions(r, d, today) {
  const k = leave.keyOf(r.status, d.statusKeys);
  const acts = [];
  if (k === 'pending' || k === 'returned') acts.push('withdraw');
  if (k === 'returned') acts.push('resubmit');
  if (k === 'approved') acts.push('request_cancel');
  return acts;
}
function managerActions(r, d) {
  const k = leave.keyOf(r.status, d.statusKeys);
  if (k === 'pending') return ['approve', 'reject', ...(d.statusKeys.returned ? ['return'] : [])];
  if (k === 'cancellationPending') return ['approve_cancel', 'reject_cancel'];
  return [];
}

// Leave balance page's request list: my own requests only (no team data needed).
async function leaveState(session) {
  const me = session.openId;
  const [info, mine] = await Promise.all([loadStatusInfo(session.token), loadMyRequests(session.token, me)]);
  const d = { ...info, records: mine };
  const today = leave.todayIn(TZ);

  return {
    me: { openId: me, name: session.name },
    today,
    leaveTypes: d.leaveTypes,
    statusKeys: d.statusKeys,
    myRequests: mine
      .sort((a, b) => (b.start || '').localeCompare(a.start || ''))
      .map((r) => ({ ...requestView(r, d, today), actions: myActions(r, d, today) })),
  };
}

// Approvals page (approvers only): approved leave of the people I approve, for the calendar,
// and requests waiting for my decision (applications and cancellations) with their remarks.

async function leaveApprovals(session) {
  const { token, openId: me } = session;
  // Round 1: who lists me as an approver (also answers "am I an approver?"), statuses, holidays.
  const [reports, info, holidays] = await Promise.all([loadMyReports(token, me), loadStatusInfo(token), loadHolidays(token)]);
  if (!reports.length) return { status: 403, body: { error: tr('srv.approversOnly') } };
  const today = leave.todayIn(TZ);
  // Round 2: requests waiting for a decision (all of them), and the team for "also away".
  const awaiting = [info.statusKeys.pending, info.statusKeys.cancellationPending].filter(Boolean);
  const [rows, team] = await Promise.all([
    loadRequestsOf(token, reports.map((e) => e.userId), awaiting, 'requests: waiting for me'),
    teamEmployees(session),
  ]);
  const records = rows.map((r) => ({ ...r, approverIds: reports.find((e) => r.applicantIds.includes(e.userId))?.approverIds || [] }));
  const d = { ...info, records };
  const pending = records
    .filter((r) => r.approverIds.includes(me) && !r.applicantIds.includes(me) && managerActions(r, d).length)
    .sort((a, b) => (a.start || '').localeCompare(b.start || ''));

  // Round 3 (only if something is waiting): the team's approved leave over those dates.
  const approvedStatuses = LEAVE_CFG.consumingStatuses.filter((st) => statusOptionNames.has(st));
  let away = [];
  if (pending.length) {
    const range = { from: pending.map((r) => r.start).sort()[0], to: pending.map((r) => r.end || r.start).sort().at(-1) };
    const people = [...new Set([...team.map((e) => e.userId), me])];
    away = await loadRequestsOf(token, people, approvedStatuses, 'requests: team approved in range', range, { stale: STALE_MS });
  }
  const nameOf = (r) => (r.applicantIds.includes(me) ? 'You'
    : team.find((e) => r.applicantIds.includes(e.userId))?.name || r.applicants.map((u) => u.name).join(', '));
  // Away at the same time: a day in common, to the half day.
  const overlaps = (a, b) => {
    const mine = new Map(entitlements.leaveDays(b).map((x) => [x.date, x]));
    return entitlements.leaveDays(a).some((x) => { const m = mine.get(x.date); return m && ((m.am && x.am) || (m.pm && x.pm)); });
  };

  const queue = pending.map((r) => ({
    id: r.id,
    name: nameOf(r),
    leaveType: r.leaveType,
    start: r.start, end: r.end, dayList: dayView(r),
    days: entitlements.leaveDays(r).reduce((t, x) => t + x.portion, 0),
    status: r.status,
    kind: r.status === d.statusKeys.cancellationPending ? 'cancellation' : 'application',
    reason: r.reason,
    cancelReason: r.cancelReason,
    applicationNotes: r.remarks,
    cancellationNotes: r.cancelDecision,
    attachments: r.attachments.map((a, i) => ({ name: a.name, size: a.size, href: `/api/leave/attachment?id=${encodeURIComponent(r.id)}&i=${i}` })),
    actions: managerActions(r, d),
    alsoAway: away
      .filter((x) => x.id !== r.id && x.start && overlaps(x, r) && !x.applicantIds.some((id) => r.applicantIds.includes(id)))
      .map((x) => ({ name: nameOf(x), start: x.start, end: x.end, dayList: dayView(x) })),
  }));
  return { status: 200, body: { today, holidays, queue } };
}

async function leaveCheck(session, body) {
  const d = await loadMyLeaveData(session);
  const ents = d.ents;
  const today = leave.todayIn(TZ);
  const v = entitlements.validateRequest(cleanRequest(body), validationContext(session, d, ents, today, body.recordId || undefined));
  return localizeValidation(v, ents);
}

// Rule errors come as { rule, key, vars } (entitlements.js): add msg, in the user's language.
function localizeValidation(v, ents) {
  const lang = reqLang();
  const labels = typeLabelsOf(ents);
  const dates = (list) => list.map((x) => I18N.date(lang, x, 'short')).join(lang === 'zh' ? '、' : ', ');
  for (const e of v.errors) {
    const vars = { ...e.vars };
    if (vars.type !== undefined) vars.type = vars.type ? I18N.typeLabel(lang, vars.type, labels) : tr('val.leaveFallback');
    if (vars.status) vars.status = I18N.statusInline(lang, vars.status);
    if (vars.dates) vars.dates = dates(vars.dates);
    e.msg = tr(e.key, vars);
  }
  return v;
}

async function leaveSubmit(session, body) {
  const d = await loadMyLeaveData(session);
  const ents = d.ents;
  const today = leave.todayIn(TZ);
  const att = cleanAttachment(body.attachment);
  if (att.error) return { status: 400, body: { error: att.error } };
  const req = { ...cleanRequest(body), hasAttachment: !!att.file };
  if (req.tooMany) return { status: 400, body: { error: tr('srv.tooManyDays', { n: MAX_REQUEST_DAYS }) } };
  const mine = d.records.filter((r) => r.applicantIds.includes(session.openId));
  let existing;
  if (body.recordId) {
    existing = mine.find((r) => r.id === body.recordId);
    if (!existing || !myActions(existing, d, today).includes('resubmit')) {
      return { status: 400, body: { error: tr('srv.noLongerEditable') } };
    }
  }
  const v = entitlements.validateRequest(req, validationContext(session, d, ents, today, existing?.id));
  localizeValidation(v, ents);
  if (!v.ok) return { status: 422, body: { error: tr('srv.notValid'), validation: v } };

  await resolvePeriodFields(session.token);
  const fields = {
    [F.leaveType]: req.leaveType,
    [F.reason]: req.reason,
    [F.status]: baseStatus(d.statusKeys.pending),
  };
  // Upload only once the request is valid, so refused requests leave no files behind.
  // One file per request: a new upload replaces any earlier attachment.
  if (att.file) fields[F.attachment] = [{ file_token: await uploadAttachment(att.file) }];
  let recordId;
  if (existing) {
    // Days first: the request only goes back to Pending approval once its days are right.
    await syncPeriods(session, existing.id, existing.periods, req.dayList);
    fields[F.remarks] = appendLog(existing.remarks, `Resubmitted by ${session.name}`);
    await updateRecord(session, existing.id, fields);
    recordId = existing.id;
  } else {
    fields[F.applicant] = [{ id: session.openId }];
    recordId = (await createRecord(session, fields))?.data?.record?.record_id;
    try {
      await syncPeriods(session, recordId, [], req.dayList);
    } catch (err) {
      // Its days couldn't be saved: close the request (kept as history, never deleted), then report it.
      await updateRecord(session, recordId, {
        [F.status]: baseStatus(d.statusKeys.cancelled),
        [F.cancelReason]: appendLog('', 'Not submitted: saving its days failed'),
      }).catch((e) => console.error('Closing the request after its days failed:', e.message));
      throw err;
    }
  }
  // Only the record ID goes back: Lark's response includes people's emails.
  return { status: 200, body: { ok: true, validation: v, recordId } };
}

// Make a request's Leave periods rows cover exactly the days in `wantDays` ([{ date, part }]):
// periods already right are kept, others are rewritten in place, extra ones are added, and
// ones no longer needed are unlinked from the request (never deleted).
async function syncPeriods(session, requestId, have, wantDays) {
  const key = (p) => `${p.start}|${p.end}|${p.startHalf}|${p.endHalf}`;
  const want = entitlements.dayRuns(wantDays);
  // A stored period only counts as unchanged if its times are right too.
  const timesOk = (p) => p.startMs == null || (p.startMs === periodStartMs(p) && p.endMs === periodEndMs(p));
  const haveKeys = new Set(have.filter(timesOk).map(key));
  const wantKeys = new Set(want.map(key));
  const spare = have.filter((p) => p.id && !(wantKeys.has(key(p)) && timesOk(p)));
  const missing = want.filter((p) => !haveKeys.has(key(p)));
  const fields = (p) => ({
    [PF.start]: periodStartMs(p), [PF.end]: periodEndMs(p),
    [PF.startHalf]: HALVES[p.startHalf], [PF.endHalf]: HALVES[p.endHalf],
  });
  const change = missing.slice(0, spare.length).map((p, i) => ({ record_id: spare[i].id, fields: fields(p) }));
  const add = missing.slice(spare.length).map((p) => ({ fields: { [PF.request]: [requestId], ...fields(p) } }));
  const unlink = spare.slice(missing.length).map((p) => ({ record_id: p.id, fields: { [PF.request]: [] } }));
  if (add.length) await batchWrite(session, PERIODS_TABLE_ID, 'batch_create', { records: add });
  if (change.length || unlink.length) await batchWrite(session, PERIODS_TABLE_ID, 'batch_update', { records: [...change, ...unlink] });
}

async function leaveAction(session, body) {
  // Decide on current data: no cached answers, and approvers read fresh.
  const { token, openId: me } = session;
  clearQueryCache(token);
  const [info, mine, reports] = await Promise.all([loadStatusInfo(token), loadMyRequests(token, me), loadMyReports(token, me, { ttl: 0 })]);
  let records = mine;
  if (!mine.some((x) => x.id === body.recordId) && reports.length) {
    const awaiting = [info.statusKeys.pending, info.statusKeys.cancellationPending].filter(Boolean);
    const theirs = await loadRequestsOf(token, reports.map((e) => e.userId), awaiting, 'requests: reports awaiting me');
    records = theirs.map((r) => ({ ...r, approverIds: reports.find((e) => r.applicantIds.includes(e.userId))?.approverIds || [] }));
  }
  const d = { ...info, records };
  const today = leave.todayIn(TZ);
  const r = d.records.find((x) => x.id === body.recordId);
  if (!r) return { status: 404, body: { error: tr('srv.requestNotFound') } };
  const action = String(body.action || '');
  const remarks = String(body.remarks || '').trim().slice(0, 1000);
  const S = d.statusKeys;
  const who = session.name;
  const isMine = r.applicantIds.includes(session.openId);
  const isApprover = r.approverIds.includes(session.openId) && !isMine;
  const allowed = [...(isMine ? myActions(r, d, today) : []), ...(isApprover ? managerActions(r, d) : [])];
  if (!allowed.includes(action) || action === 'resubmit') {
    return { status: 403, body: { error: tr('srv.actionNotAllowed', {
      raw: action.replace('_', ' '), label: tr('action.' + action), status: I18N.statusLabel(reqLang(), r.status) }) } };
  }
  if ((action === 'withdraw' || action === 'request_cancel') && !remarks) {
    return { status: 400, body: { error: tr('srv.cancelReasonRequired') } };
  }
  if ((action === 'reject' || action === 'return') && !remarks) {
    return { status: 400, body: { error: tr('srv.reasonRequired') } };
  }
  const note = remarks ? `: ${remarks}` : '';
  const fields = {};
  switch (action) {
    case 'withdraw':
      fields[F.status] = S.withdrawn;
      fields[F.cancelReason] = appendLog(r.cancelReason, `Withdrawn by ${who} before approval${note}`);
      break;
    case 'request_cancel':
      fields[F.status] = S.cancellationPending;
      fields[F.cancelReason] = appendLog(r.cancelReason, `Cancellation requested by ${who}${note}`);
      break;
    case 'approve':
      fields[F.status] = S.approved;
      fields[F.approvedAt] = Date.now();
      fields[F.remarks] = appendLog(r.remarks, `Approved by ${who}${note}`);
      break;
    case 'reject':
      fields[F.status] = S.rejected;
      fields[F.remarks] = appendLog(r.remarks, `Rejected by ${who}${note}`);
      break;
    case 'return':
      fields[F.status] = S.returned;
      fields[F.remarks] = appendLog(r.remarks, `Returned for changes by ${who}${note}`);
      break;
    case 'approve_cancel':
      fields[F.status] = S.cancelled;
      fields[F.cancelDecision] = appendLog(r.cancelDecision, `Cancellation approved by ${who}${note}`);
      break;
    case 'reject_cancel':
      fields[F.status] = S.approved;
      fields[F.cancelDecision] = appendLog(r.cancelDecision, `Cancellation rejected by ${who}${note}`);
      break;
  }
  if (fields[F.status]) fields[F.status] = baseStatus(fields[F.status]);
  await updateRecord(session, r.id, fields);
  return { status: 200, body: { ok: true, recordId: r.id } };
}

function readJsonBody(req, limit = 1024 * 1024) {
  // On Vercel the body may already have been read for us (req.body).
  if (Object.getOwnPropertyDescriptor(req, 'body')) {
    let b;
    try { b = req.body; } catch { return Promise.reject(new Error('Invalid JSON body')); }
    if (Buffer.isBuffer(b) || typeof b === 'string') {
      if (b.length > limit) return Promise.reject(new Error('Request body too large'));
      try { return Promise.resolve(JSON.parse(b.toString('utf8') || '{}')); } catch { return Promise.reject(new Error('Invalid JSON body')); }
    }
    if (b && typeof b === 'object') return Promise.resolve(b);
  }
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size <= limit) chunks.push(c); // past the limit: keep reading, but discard
    });
    req.on('end', () => {
      if (size > limit) return reject(new Error('Request body too large'));
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { reject(new Error('Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

// Steps 10-11: exchange the pre-authorization code for the user's token and identity.
async function getUserFromCode(code) {
  const appToken = await getAppAccessToken();
  const tokenRes = await larkFetch('/open-apis/authen/v1/oidc/access_token', {
    method: 'POST',
    token: appToken,
    body: { grant_type: 'authorization_code', code },
  });
  const userToken = tokenRes.data.access_token;
  const userInfo = await larkFetch('/open-apis/authen/v1/user_info', { token: userToken });
  return {
    user: userInfo.data,
    token: userToken,
    expiresAt: Date.now() + (tokenRes.data.expires_in - 60) * 1000,
    scope: tokenRes.data.scope,
  };
}

// Sessions live in the cookie itself: the user's Lark token, ID, name and expiry, encrypted
// and signed with AES-256-GCM using SESSION_SECRET. The browser can't read or change it
// (and page scripts can't see it: HttpOnly), and no server memory is needed, so sessions
// survive restarts and work when requests go to different server instances (e.g. Vercel).
// Changing SESSION_SECRET signs everyone out.
const SESSION_COOKIE = 'session';
let sessionKey;
if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 32) {
  sessionKey = crypto.createHash('sha256').update(process.env.SESSION_SECRET).digest();
} else {
  // Without a secret, use a random one: works, but everyone is signed out on every restart.
  console.error('SESSION_SECRET is missing or shorter than 32 characters: using a temporary one. Set it in .env.');
  sessionKey = crypto.randomBytes(32);
}
function sealSession(data) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', sessionKey, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}
function openSession(value) {
  try {
    const raw = Buffer.from(value, 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', sessionKey, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8'));
  } catch {
    return null; // tampered, from another secret, or malformed
  }
}
// Lark errors that mean the user's token can't be used as it is (missing permission,
// invalid or expired): the session is dropped and the page signs in again.
const REAUTH_CODES = new Set([99991679, 99991668, 99991677, 99991663, 99991664]);
const clearSessionCookie = (req) => {
  const secure = req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted ? '; Secure' : '';
  return `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`;
};
// Raised when sign-in asks for different scopes, so older sessions sign in again (v2: read-only
// scopes; writes are made by the app).
const SESSION_VERSION = 2;
function getSession(req) {
  const match = new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([^;]+)`).exec(req.headers.cookie || '');
  const s = match && openSession(match[1]);
  if (!s || !(Date.now() < s.e) || s.v !== SESSION_VERSION) return null;
  return { token: s.t, expiresAt: s.e, openId: s.o, name: s.n };
}
function sessionCookie(req, session) {
  const secure = req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted ? '; Secure' : '';
  const maxAge = Math.max(0, Math.floor((session.expiresAt - Date.now()) / 1000));
  const value = sealSession({ v: SESSION_VERSION, t: session.token, e: session.expiresAt, o: session.openId, n: session.name });
  return `${SESSION_COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`;
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

// The request handler: Vercel calls it through api/index.js; npm start serves it locally.
// Timing log for data requests: total time and number of Lark calls.
function handler(req, res) {
  // Vercel sends every /api/… address to api/index.js with the original path in __path
  // (see vercel.json). Put the address back as it was asked for.
  if (req.url.includes('__path=')) {
    const u = new URL(req.url, 'http://x');
    const p = u.searchParams.get('__path');
    u.searchParams.delete('__path');
    if (u.pathname === '/api/index' || u.pathname === '/api') u.pathname = '/api/' + p.replace(/^\/+/, '');
    req.url = u.pathname + u.search;
  }
  const stats = { calls: 0, slowest: 0, start: Date.now(), lang: I18N.langOf(req.headers['accept-language']) };
  if (req.url.startsWith('/api/leave/')) {
    res.on('finish', () => console.log(`${req.method} ${req.url.split('?')[0]} ${res.statusCode} ${Date.now() - stats.start}ms, ${stats.calls} Lark calls` +
      (stats.calls ? ` (slowest ${stats.slowest}ms${stats.slowestCall ? `: ${stats.slowestCall}` : ''})` : '')));
  }
  return callStats.run(stats, () => handle(req, res));
}
module.exports = handler;
// For unit tests only (test/): helpers with no Lark access of their own.
module.exports._internal = { periodStartMs, periodEndMs,
  cleanRequest, linkIdsOf, normalizePeriod, normalizeRecord, requestsFromPeriods, syncPeriods,
  maskLarkIds, callLabel, PF, F,
  createRecord, updateRecord, uploadAttachment, resetAppToken,
  leaveAction, myActions, managerActions, isApproverNow, sealSession, getSession, sessionCookie, EF,
  // Tests only: forget cached Lark answers (field lists, searches, status options).
  resetCaches: () => {
    queryCache.clear(); tableFieldCache.clear();
    fieldsCache = { promise: null, at: 0 }; employeeFields = { promise: null, at: 0 };
    statusOptionNames = new Map(); appToken = null;
  },
  entitlementFromRow, NF, requestsCutoff, validityMonthsOf, longestValidityOf, projectedBalances, balancesFor,
};

async function handle(req, res) {
  const url = new URL(req.url, 'http://local');

  if (url.pathname === '/api/session') {
    const session = getSession(req);
    if (!session) return sendJson(res, 401, { error: tr('srv.notSignedIn') });
    // isApprover decides whether the Approvals tab is shown (the page itself also checks).
    let isApprover = false;
    try { isApprover = await isApproverNow(session.token, session.openId); } catch (e) { console.error(e.message); }
    return sendJson(res, 200, { name: session.name, openId: session.openId, isApprover });
  }

  if (url.pathname === '/api/config') {
    return sendJson(res, 200, { appId: APP_ID || null });
  }

  if (url.pathname === '/api/user') {
    const code = url.searchParams.get('code');
    if (!code) return sendJson(res, 400, { error: tr('srv.missingCode') });
    try {
      const { user, token, expiresAt, scope } = await getUserFromCode(code);
      console.log(`Signed in: ${user.open_id} (scopes: ${scope})`);
      const s0 = { token, expiresAt, openId: user.open_id, name: user.name || user.en_name || user.open_id };
      // Warm the field-name caches now, so the first page after sign-in doesn't wait for them.
      waitUntil(Promise.all([listLeaveFields(token), resolveEmployeeFields(token), resolveEntitlementFields(token),
        resolveTableFields(token, HOLIDAYS_TABLE_ID, HF, LEAVE_CFG.holidayFields, 'Public Holidays')])
        // Warm the team (both calendars need it) and my entitlements (their validity sets how
        // far back my requests are read).
        .then(() => Promise.all([teamEmployees(s0), loadMyEntitlements(token, user.open_id)
          .then((ents) => knownValidity.set(user.open_id, longestValidityOf(ents)))]))
        .catch((e) => console.error('Prefetch:', e.message)));
      res.setHeader('Set-Cookie', sessionCookie(req, s0));
      // The token only travels inside the encrypted cookie; the page gets just the name.
      return sendJson(res, 200, { name: user.name || user.en_name || '' });
    } catch (err) {
      console.error(err);
      return sendJson(res, 500, { error: err.message });
    }
  }

  if (url.pathname.startsWith('/api/leave/')) {
    if (!BASE_APP_TOKEN || !BASE_TABLE_ID) {
      return sendJson(res, 500, { error: 'Set LARK_BASE_APP_TOKEN and LARK_BASE_TABLE_ID in .env and restart.' });
    }
    const session = getSession(req);
    if (!session) return sendJson(res, 401, { error: tr('srv.sessionExpired') });
    try {
      if (url.pathname === '/api/leave/projection' && req.method === 'GET') {
        const out = await leaveProjection(session, url.searchParams.get('date') || '');
        return sendJson(res, out.status, out.body);
      }
      if (url.pathname === '/api/leave/apply' && req.method === 'GET') {
        return sendJson(res, 200, await leaveApplyData(session));
      }
      if (url.pathname === '/api/leave/calendar' && req.method === 'GET') {
        const out = await leaveCalendar(session, url.searchParams);
        return sendJson(res, out.status, out.body);
      }
      if (url.pathname === '/api/leave/approvals' && req.method === 'GET') {
        const out = await leaveApprovals(session);
        return sendJson(res, out.status, out.body);
      }
      if (url.pathname === '/api/leave/attachment' && req.method === 'GET') {
        return await leaveAttachment(session, url.searchParams.get('id') || '', Number(url.searchParams.get('i')) || 0, res);
      }
      if (url.pathname === '/api/leave/balance' && req.method === 'GET') {
        return sendJson(res, 200, await leaveBalance(session));
      }
      if (url.pathname === '/api/leave/state' && req.method === 'GET') {
        return sendJson(res, 200, await leaveState(session));
      }
      if (req.method !== 'POST') return sendJson(res, 405, { error: tr('srv.methodNotAllowed') });
      // Submit can carry one attachment (3 MB, base64-encoded in the JSON).
      const body = await readJsonBody(req, url.pathname === '/api/leave/submit' ? 4.5 * 1000 * 1000 : undefined);
      if (url.pathname === '/api/leave/check') return sendJson(res, 200, await leaveCheck(session, body));
      const handler = { '/api/leave/submit': leaveSubmit, '/api/leave/action': leaveAction }[url.pathname];
      if (!handler) return sendJson(res, 404, { error: tr('srv.notFound') });
      const out = await handler(session, body);
      return sendJson(res, out.status, out.body);
    } catch (err) {
      if (err.message === 'Request body too large') {
        return sendJson(res, 413, { error: tr('srv.tooLarge') });
      }
      if (REAUTH_CODES.has(err.larkCode)) {
        console.error(`[session] Lark refused the user's token (code ${err.larkCode}); asking the page to sign in again.`);
        res.setHeader('Set-Cookie', clearSessionCookie(req));
        return sendJson(res, 401, { error: tr('srv.reauth'), reauth: true });
      }
      console.error(err);
      return sendJson(res, 500, { error: err.message });
    }
  }

  // Fixed list of served files (no filesystem paths from the URL).
  const files = {
    '/': ['index.html', 'text/html; charset=utf-8'],
    '/index.html': ['index.html', 'text/html; charset=utf-8'],
    '/balance': ['balance.html', 'text/html; charset=utf-8'],
    '/apply': ['apply.html', 'text/html; charset=utf-8'],
    '/approvals': ['approvals.html', 'text/html; charset=utf-8'],
    '/calendar.js': ['calendar.js', 'text/javascript; charset=utf-8'],
    '/calendar.css': ['calendar.css', 'text/css; charset=utf-8'],
    '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
    '/i18n.js': ['i18n.js', 'text/javascript; charset=utf-8'],
    '/app.css': ['app.css', 'text/css; charset=utf-8'],
  };
  if (files[url.pathname]) {
    const [file, type] = files[url.pathname];
    // no-cache: the Lark webview must pick up new versions after a restart.
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    return fs.createReadStream(path.join(__dirname, 'public', file)).pipe(res);
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
}

// Local run (npm start): serve the pages and the API on a port.
if (require.main === module) {
  http.createServer(handler).listen(PORT, () => console.log(`Listening on port ${PORT}`));
}
