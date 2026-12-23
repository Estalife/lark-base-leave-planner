// Shared by every page: nav bar, API helper, session check, formatting.
// Sign-in itself happens only on "/" (the URL registered as the Lark redirect URL);
// other pages rely on the session cookie and send you to "/" when it's missing.

const $ = (id) => document.getElementById(id);

// Language: Chinese when the browser's language (inside Lark, Lark's own setting) is Chinese,
// otherwise English. Text comes from i18n.js, loaded before this file.
const LANG = I18N.langOf(navigator.language);
const T = (key, vars) => I18N.translate(LANG, key, vars);
document.documentElement.lang = LANG === 'zh' ? 'zh-CN' : 'en';
const statusLabel = (s) => I18N.statusLabel(LANG, s);
// " (pending approval)" after a name or type; nothing for Approved.
const statusSuffix = (s) => T('status.suffix', { status: LANG === 'en' ? String(s).toLowerCase() : statusLabel(s) });
// Chinese names of leave types (from Leave entitlements), kept for pages that don't load them.
let TYPE_LABELS = (() => { try { return JSON.parse(sessionStorage.getItem('typeLabels')) || {}; } catch { return {}; } })();
function setTypeLabels(labels) {
  if (!labels) return;
  TYPE_LABELS = { ...TYPE_LABELS, ...labels };
  try { sessionStorage.setItem('typeLabels', JSON.stringify(TYPE_LABELS)); } catch {}
}
const typeLabel = (t) => I18N.typeLabel(LANG, t, TYPE_LABELS);
// Fixed text in the HTML: data-i18n="key" sets the text, data-i18n-title the page title,
// data-i18n-placeholder / data-i18n-aria-label those attributes.
function translatePage(root = document) {
  root.querySelectorAll('[data-i18n]').forEach((el) => { el.textContent = T(el.dataset.i18n); });
  root.querySelectorAll('[data-i18n-placeholder]').forEach((el) => { el.placeholder = T(el.dataset.i18nPlaceholder); });
  root.querySelectorAll('[data-i18n-aria-label]').forEach((el) => { el.setAttribute('aria-label', T(el.dataset.i18nAriaLabel)); });
  const title = document.querySelector('title[data-i18n-title]');
  if (title) document.title = T(title.dataset.i18nTitle);
}
document.addEventListener('DOMContentLoaded', () => translatePage());
const n2 = (x) => (Math.round(x * 100) / 100).toFixed(2).replace(/\.00$/, '');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtDate = (s, style = 'full') => I18N.date(LANG, s, style);
// A request's days ([{ date, part: 'full' | 'AM' | 'PM' }]) as runs of back-to-back leave:
// [{ start, end, startHalf, endHalf }]. Two days join when the first runs to the end of the
// day and the next starts in the morning; anything else starts a new run.
const nextDay = (s) => { const d = new Date(s + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); };
function dayRuns(list) {
  const runs = [];
  for (const d of [...list].sort((a, b) => a.date.localeCompare(b.date))) {
    const last = runs.at(-1);
    if (last && nextDay(last.end) === d.date && last.endHalf !== 'AM' && d.part !== 'PM') {
      last.end = d.date;
      last.endHalf = d.part === 'AM' ? 'AM' : 'PM';
    } else {
      runs.push({ start: d.date, end: d.date, startHalf: d.part === 'PM' ? 'PM' : 'AM', endHalf: d.part === 'AM' ? 'AM' : 'PM' });
    }
  }
  return runs;
}
const rangeOf = (r) => {
  if (r.end === r.start) {
    return fmtDate(r.start) + (r.startHalf === 'PM' ? T('range.afternoon') : r.endHalf === 'AM' ? T('range.morning') : '');
  }
  return fmtDate(r.start) + (r.startHalf === 'PM' ? T('range.fromPm') : '') + ' – ' + fmtDate(r.end) + (r.endHalf === 'AM' ? T('range.untilAm') : '');
};
// "24 Dec 2026 – 26 Dec 2026, 29 Dec 2026 (morning)": a request's days, grouped.
const range = (r) => dayRuns(r.dayList || []).map(rangeOf).join(T('range.join'));

const PAGES = [
  { href: '/balance', label: 'nav.balance' },
  { href: '/apply', label: 'nav.apply' },
  { href: '/approvals', label: 'nav.approvals', approverOnly: true },
];

// session: /api/session's answer ({ name, isApprover }).
function renderNav(session = {}) {
  const name = session.name;
  const nav = document.createElement('nav');
  nav.className = 'top';
  nav.innerHTML = `<span class="brand">${esc(T('app.brand'))}</span>` +
    PAGES.filter((p) => !p.approverOnly || session.isApprover).map((p) => `<a href="${p.href}"${location.pathname === p.href ? ' class="active" aria-current="page"' : ''}>${esc(T(p.label))}</a>`).join('') +
    `<span class="who">${name ? esc(name) : ''}</span>`;
  document.body.prepend(nav);
}

// Sign in again and come back. If that already happened in the last minute and the session
// was refused again (e.g. the Lark app lacks a permission), stop instead of looping.
function goSignIn() {
  const last = Number(sessionStorage.getItem('signInAt') || 0);
  if (Date.now() - last < 60 * 1000) return false;
  sessionStorage.setItem('signInAt', String(Date.now()));
  location.replace('/?next=' + encodeURIComponent(location.pathname + location.search));
  return true;
}

async function api(path, body) {
  const res = await fetch(path, body
    ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    : { cache: 'no-store' });
  const data = await res.json().catch(() => ({ error: T('common.badResponse') }));
  // Session lost (server restart or token expiry): sign in again and come back here.
  if (res.status === 401 && location.pathname !== '/' && goSignIn()) return new Promise(() => {});
  return { ok: res.ok, status: res.status, data };
}

// Load leave data for this page; redirects to sign-in if there's no session.
async function loadState() {
  const { ok, data } = await api('/api/leave/state');
  if (!ok) throw new Error(data.error || T('common.loadLeaveFailed'));
  return data;
}

function pageError(msg) {
  const el = $('status');
  el.textContent = msg;
  el.className = 'error';
  el.hidden = false;
}

// Pages restored from the back/forward cache show stale data: reload them.
window.addEventListener('pageshow', (e) => { if (e.persisted && location.pathname !== '/') location.reload(); });
