// Entitlement-based balances: allocation schedule per entitlement row, effective
// periods per allocation, and earliest-expiring-first consumption of utilised leave.
// Pure functions: no I/O.
//
// Dates are 'YYYY-MM-DD' strings. Amounts are days.

const EPS = 1e-9;

const parse = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); };
const fmt = (dt) => dt.toISOString().slice(0, 10);
const addDays = (s, n) => { const d = parse(s); d.setUTCDate(d.getUTCDate() + n); return fmt(d); };
const daysBetween = (a, b) => Math.round((parse(b) - parse(a)) / 86400000); // b - a
function addMonths(s, n) {
  const d = parse(s);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + n);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return fmt(d);
}
const ymd = (y, m, d) => fmt(new Date(Date.UTC(y, m - 1, d)));

// ---------- expiry ----------
// First day an allocation (given on `date`) is no longer in effect.
// expiresOn 'endDate': the day after the entitlement's End Date.
// Otherwise ('validity' or blank): `validityMonths` from the allocation date
// (the row's own, else `defaultMonths`).
function expiryOf(ent, date, defaultMonths) {
  if (ent.expiresOn === 'endDate' && ent.end) return addDays(ent.end, 1);
  return addMonths(date, ent.validityMonths || defaultMonths);
}

// Whether a request of this leave type starting on `date` needs an attachment: decided by
// the row whose Start Date to End Date covers the date, else that work year's row, else the
// latest row. `ents`: this employee's rows for the leave type.
function requiresAttachment(ents, date) {
  const rows = [...ents].sort((a, b) => (b.workYear || 0) - (a.workYear || 0));
  const row = rows.find((e) => e.start && e.end && e.start <= date && date <= e.end)
    || rows.find((e) => String(e.workYear) === String(date).slice(0, 4))
    || rows[0];
  return !!row?.requiresAttachment;
}

// ---------- allocation schedule ----------
// ent: { workYear, start, end, annual, prorated, denominator }
// Periods: 12/denominator months each, starting Jan 1. The first period an employee
// is active in is pro-rated by days. The total must equal `prorated` (the Base's
// pro-rated entitlement, rounded up to 0.1): when the employee joined mid-period,
// the first (pro-rated) allocation absorbs the difference so every later one is a
// whole installment; otherwise the final allocation does (e.g. a leaver's last period).
// Returns [{ date, amount }] in date order.
function allocationSchedule(ent) {
  const { workYear: y, start, end, annual, prorated, denominator: D } = ent;
  if (!start || !end || start > end || !(D > 0) || 12 % D !== 0 || !(prorated > 0)) return [];
  const per = annual / D;
  const len = 12 / D;
  const out = [];
  for (let p = 0; p < D; p++) {
    const pStart = ymd(y, 1 + p * len, 1);
    const pEnd = addDays(ymd(y, 1 + (p + 1) * len, 1), -1);
    if (pEnd < start || pStart > end) continue;
    if (start > pStart) {
      // Joined mid-period: allocate on the start date, pro-rated by days remaining.
      const frac = (daysBetween(start, pEnd) + 1) / (daysBetween(pStart, pEnd) + 1);
      out.push({ date: start, amount: per * frac, partial: true });
    } else {
      out.push({ date: pStart, amount: per });
    }
  }
  if (!out.length) return out;
  // One allocation tops up (or trims) so the total equals the pro-rated entitlement.
  const adjust = out[0].partial ? 0 : out.length - 1;
  const others = out.reduce((t, a, i) => (i === adjust ? t : t + a.amount), 0);
  out[adjust].amount = Math.max(0, prorated - others);
  return out.map(({ date, amount }) => ({ date, amount }));
}

// ---------- leave days ----------
// The days a request covers, as { date, portion, am, pm }, in date order: its own day list
// (r.dayList: [{ date, part: 'full' | 'AM' | 'PM' }], one Leave Days row each), optionally
// working days only when isWorkingDay is given.
function leaveDays(r, isWorkingDay) {
  const byDate = new Map();
  for (const x of Array.isArray(r.dayList) ? r.dayList : []) {
    if (!x || !x.date || (isWorkingDay && !isWorkingDay(x.date))) continue;
    const am = x.part !== 'PM', pm = x.part !== 'AM';
    const had = byDate.get(x.date);
    byDate.set(x.date, had ? { am: had.am || am, pm: had.pm || pm } : { am, pm });
  }
  return [...byDate.entries()].sort((a, b) => a[0].localeCompare(b[0]))
    .map(([date, { am, pm }]) => ({ date, portion: (am ? 0.5 : 0) + (pm ? 0.5 : 0), am, pm }));
}
// ---------- leave periods ----------
// A request is stored as periods: runs of back-to-back days { start, end, startHalf, endHalf },
// where startHalf 'PM' = the first day is afternoon only and endHalf 'AM' = the last day is
// morning only. The app works with days ([{ date, part }]) and converts both ways.

// Days -> periods. Two days join when the first runs to the end of the day and the next
// starts in the morning; anything else starts a new period.
function dayRuns(dayList) {
  const runs = [];
  for (const d of [...dayList].sort((a, b) => a.date.localeCompare(b.date))) {
    const last = runs[runs.length - 1];
    if (last && addDays(last.end, 1) === d.date && last.endHalf !== 'AM' && d.part !== 'PM') {
      last.end = d.date;
      last.endHalf = d.part === 'AM' ? 'AM' : 'PM';
    } else {
      runs.push({ start: d.date, end: d.date, startHalf: d.part === 'PM' ? 'PM' : 'AM', endHalf: d.part === 'AM' ? 'AM' : 'PM' });
    }
  }
  return runs;
}
// Period -> its days. A blank end means one day; a one-day period that is afternoon-only at
// the start and morning-only at the end covers no time and gives no days.
function periodDays(p) {
  const out = [];
  const end = p.end || p.start;
  if (!p.start || end < p.start) return out;
  for (let d = p.start; d <= end; d = addDays(d, 1)) {
    const am = !(d === p.start && p.startHalf === 'PM');
    const pm = !(d === end && p.endHalf === 'AM');
    if (am || pm) out.push({ date: d, part: am && pm ? 'full' : am ? 'AM' : 'PM' });
  }
  return out;
}

// ---------- balances ----------
// entitlements: this employee's rows for ONE leave type.
// requests: this employee's requests for that leave type (normalized: start, end, halves, status).
// opts: { today, validityMonths, consumingStatuses: [names], isWorkingDay }
function leaveTypeBalance(entitlements, requests, opts) {
  const { today, validityMonths, consumingStatuses } = opts;

  // Allocations ("tranches") across all work years.
  const tranches = [];
  for (const ent of entitlements) {
    for (const a of allocationSchedule(ent)) {
      tranches.push({
        workYear: ent.workYear, date: a.date, amount: a.amount,
        expires: expiryOf(ent, a.date, validityMonths), // first day it's no longer in effect
        used: 0,     // taken: approved leave dated on or before today
        booked: 0,   // approved leave dated after today
        pending: 0,  // leave awaiting approval, any date

      });
    }
  }
  tranches.sort((a, b) => a.date.localeCompare(b.date));

  // Approved leave consumes entitlement whatever its date: taken (on or before today)
  // or booked (after today). Pending leave is set aside too, so the applicable balance is
  // what's left to apply for (the same rule the request check uses).
  const approvedDays = [];
  const heldDays = []; // approved and pending, for deducting from allocations
  let planned = 0;
  let pending = 0;
  for (const r of requests) {
    const days = leaveDays(r, opts.isWorkingDay);
    if (consumingStatuses.includes(r.status)) {
      for (const d of days) {
        approvedDays.push({ ...d });
        heldDays.push({ ...d });
        if (d.date > today) planned += d.portion;
      }
    } else if (opts.pendingStatuses?.includes(r.status)) {
      for (const d of days) {
        heldDays.push({ ...d, pending: true });
        if (d.date > today) pending += d.portion;
      }
    }
  }
  approvedDays.sort((a, b) => a.date.localeCompare(b.date));
  heldDays.sort((a, b) => a.date.localeCompare(b.date));
  const utilisedDays = approvedDays.filter((d) => d.date <= today);

  // In date order, each leave day uses the earliest-expiring allocation in effect on that day.
  const left = (t) => t.amount - t.used - t.booked - t.pending;
  let unfunded = 0;
  const unfundedDays = [];
  for (const d of heldDays) {
    let need = d.portion;
    const usable = tranches
      .filter((t) => t.date <= d.date && d.date < t.expires && left(t) > EPS)
      .sort((a, b) => a.expires.localeCompare(b.expires) || a.date.localeCompare(b.date));
    for (const t of usable) {
      const take = Math.min(need, left(t));
      if (d.pending) t.pending += take; else if (d.date <= today) t.used += take; else t.booked += take;
      need -= take;
      if (need <= EPS) break;
    }
    if (need > EPS && !d.pending) {
      unfunded += need;
      unfundedDays.push({ date: d.date, amount: need });
    }
  }

  const year = today.slice(0, 4);
  const inEffect = tranches.filter((t) => t.date <= today && today < t.expires);
  const applicable = inEffect.reduce((s, t) => s + left(t), 0);
  const utilisedThisYear = utilisedDays.filter((d) => d.date.slice(0, 4) === year).reduce((s, d) => s + d.portion, 0);
  const outstanding = tranches
    .filter((t) => String(t.workYear) === year && t.date > today)
    .reduce((s, t) => s + t.amount, 0);

  return {
    applicable,
    utilisedThisYear,
    outstanding,
    planned,
    pending,
    unfunded,
    unfundedDays,
    breakdown: inEffect.map((t) => ({
      workYear: t.workYear, allocated: t.date, amount: t.amount, used: t.used, booked: t.booked, pending: t.pending,
      remaining: left(t), expires: t.expires,
    })),
    tranches,
  };
}

// ---------- request validation ----------
function buildTranches(entitlements, validityMonths) {
  const out = [];
  for (const ent of entitlements) {
    for (const a of allocationSchedule(ent)) {
      out.push({ workYear: ent.workYear, date: a.date, amount: a.amount, expires: expiryOf(ent, a.date, validityMonths), spent: 0 });
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

// Run `existing` days through the allocations first (date order), then `added` days.
// Each added day reports what was available on that day after existing leave and the
// earlier added days. Used for display; it matches the balance page's figures.
function availability(tranches, existing, added) {
  const ts = tranches.map((t) => ({ ...t, spent: 0 }));
  const left = (t) => t.amount - t.spent;
  const take = (d) => {
    const inEffect = ts.filter((t) => t.date <= d.date && d.date < t.expires);
    const available = inEffect.reduce((s, t) => s + left(t), 0);
    let need = d.portion;
    const from = [];
    for (const t of inEffect.filter((t) => left(t) > EPS).sort((a, b) => a.expires.localeCompare(b.expires) || a.date.localeCompare(b.date))) {
      const x = Math.min(need, left(t));
      t.spent += x;
      need -= x;
      from.push({ allocated: t.date, amount: x, expires: t.expires });
      if (need <= EPS) break;
    }
    return { available, covered: d.portion - Math.max(0, need), from };
  };
  [...existing].sort((a, b) => a.date.localeCompare(b.date)).forEach(take);
  return [...added].sort((a, b) => a.date.localeCompare(b.date)).map((d) => {
    const r = take(d);
    return { date: d.date, portion: d.portion, half: d.am && d.pm ? '' : d.am ? 'AM' : 'PM',
      available: r.available, after: r.available - d.portion, ok: r.covered >= d.portion - EPS, from: r.from };
  });
}

// req: { leaveType, dayList: [{ date, part }], start (first day) }
// ctx: { today, entitlements (this employee, all types), requests (this employee, normalized),
//        excludeId, leaveTypes, reservingStatuses, validityMonths }
// A leave type is checked against entitlements when the employee has at least one
// Leave entitlements row for it; types without rows (e.g. unpaid) aren't limited.
// No notice or booking-window limits: leave can be booked ahead or after the fact.
// Errors carry a message key and its values ({ rule, key, vars }); the server turns them into
// text in the user's language (public/i18n.js). vars.dates are 'YYYY-MM-DD' lists.
function validateRequest(req, ctx) {
  const errors = [];
  const add = (rule, key, vars = {}) => errors.push({ rule, key, vars });
  const empty = { ok: false, errors, days: [], total: 0, perDay: [] };

  if (!req.leaveType) add('form', 'val.chooseType');
  else if (ctx.leaveTypes && !ctx.leaveTypes.includes(req.leaveType)) add('form', 'val.unknownType', { type: req.leaveType });
  if (!Array.isArray(req.dayList) || !req.dayList.length) { add('form', 'val.chooseDates'); return empty; }

  const days = leaveDays(req);
  const total = days.reduce((t, d) => t + d.portion, 0);
  if (total === 0) add('form', 'val.noTime');

  // Own overlap (any leave type), exact to the half day.
  const active = ctx.requests.filter((r) => r.id !== ctx.excludeId && ctx.reservingStatuses.includes(r.status));
  const mine = new Map(days.map((d) => [d.date, d]));
  for (const r of active) {
    const clash = leaveDays(r).filter((d) => { const m = mine.get(d.date); return m && ((m.am && d.am) || (m.pm && d.pm)); });
    if (clash.length) add('overlap', 'val.overlap', { status: r.status, type: r.leaveType || '', dates: clash.map((d) => d.date) });
  }

  // Entitlement: existing approved and pending leave keeps the allocations it was given
  // (same as the balance page); each new day must be covered by what's left in effect
  // on that day. To use leave set aside for booked leave, cancel that leave first.
  let perDay = [];
  const checked = ctx.entitlements.some((e) => e.leaveType === req.leaveType);
  if (checked && days.length) {
    const tranches = buildTranches(ctx.entitlements.filter((e) => e.leaveType === req.leaveType), ctx.validityMonths);
    const existing = active.filter((r) => r.leaveType === req.leaveType).flatMap((r) => leaveDays(r));
    perDay = availability(tranches, existing, days);
    const short = perDay.filter((p) => !p.ok);
    if (!tranches.length) add('balance', 'val.noEntitlement', { type: req.leaveType });
    else if (short.length) add('balance', 'val.notEnough', { type: req.leaveType, dates: short.map((p) => p.date) });
  }

  const result = { ok: errors.length === 0, errors, days, total, checked, perDay };

  // Attachment: required by the leave type's entitlement row. A request being edited
  // keeps the file it already has unless a new one replaces it.
  if (req.leaveType && days.length) {
    result.attachmentRequired = requiresAttachment(ctx.entitlements.filter((e) => e.leaveType === req.leaveType), days[0].date);
    const kept = ctx.excludeId && ctx.requests.find((r) => r.id === ctx.excludeId)?.attachments?.length > 0;
    if (result.attachmentRequired && !req.hasAttachment && !kept) {
      add('attachment', 'val.needsAttachment', { type: req.leaveType });
      result.ok = false;
    }
  }
  return result;
}

const isDate = (x) => typeof x === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x) && fmt(parse(x)) === x;

module.exports = { allocationSchedule, leaveDays, dayRuns, periodDays, leaveTypeBalance, validateRequest, addMonths, addDays, isDate, expiryOf, requiresAttachment };
