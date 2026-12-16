// Shared by every page: nav bar, API helper, session check, formatting.
// Sign-in itself happens only on "/" (the URL registered as the Lark redirect URL);
// other pages rely on the session cookie and send you to "/" when it's missing.

const $ = (id) => document.getElementById(id);
const n2 = (x) => (Math.round(x * 100) / 100).toFixed(2).replace(/\.00$/, '');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtDate = (s) => s ? new Date(s + 'T00:00:00').toLocaleDateString('en-SG', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }) : '';
const range = (r) => {
  if (r.end === r.start) {
    return fmtDate(r.start) + (r.startHalf === 'PM' ? ' (afternoon)' : r.endHalf === 'AM' ? ' (morning)' : '');
  }
  return fmtDate(r.start) + (r.startHalf === 'PM' ? ' (PM)' : '') + ' – ' + fmtDate(r.end) + (r.endHalf === 'AM' ? ' (AM)' : '');
};

const PAGES = [
  { href: '/balance', label: 'Leave balance' },
  { href: '/apply', label: 'Apply leave' },
  { href: '/approvals', label: 'Leave approvals', approverOnly: true },
];

// session: /api/session's answer ({ name, isApprover }).
function renderNav(session = {}) {
  const name = session.name;
  const nav = document.createElement('nav');
  nav.className = 'top';
  nav.innerHTML = `<span class="brand">Leave</span>` +
    PAGES.filter((p) => !p.approverOnly || session.isApprover).map((p) => `<a href="${p.href}"${location.pathname === p.href ? ' class="active" aria-current="page"' : ''}>${p.label}</a>`).join('') +
    `<span class="who">${name ? esc(name) : ''}</span>`;
  document.body.prepend(nav);
}

function goSignIn() {
  location.replace('/?next=' + encodeURIComponent(location.pathname + location.search));
}

async function api(path, body) {
  const res = await fetch(path, body
    ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    : { cache: 'no-store' });
  const data = await res.json().catch(() => ({ error: 'Bad response from server' }));
  // Session lost (server restart or token expiry): sign in again and come back here.
  if (res.status === 401 && location.pathname !== '/') { goSignIn(); return new Promise(() => {}); }
  return { ok: res.ok, status: res.status, data };
}

// Load leave data for this page; redirects to sign-in if there's no session.
async function loadState() {
  const { ok, data } = await api('/api/leave/state');
  if (!ok) throw new Error(data.error || 'Could not load leave data');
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
