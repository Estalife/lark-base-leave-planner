// Leave rules: allocations, expiry, balances, day/period conversion and request checks.
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../entitlements.js');

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} ≠ ${b}`);
const sum = (list) => list.reduce((t, x) => t + x.amount, 0);
// A full-year annual leave row: 12 days, allocated monthly on the 1st, 12 months' validity.
const ent = (over = {}) => ({
  leaveType: 'Annual leave', employeeIds: ['me'], workYear: 2027, annual: 12, prorated: 12, denominator: 12,
  start: '2027-01-01', end: '2027-12-31', expiresOn: 'validity', validityMonths: 12, ...over,
});
const days = (...spec) => spec.map((s) => { const [date, part = 'full'] = s.split(' '); return { date, part }; });

test('allocationSchedule: monthly, quarterly, half-yearly and yearly', () => {
  for (const [D, count] of [[12, 12], [6, 6], [4, 4], [3, 3], [1, 1]]) {
    const out = E.allocationSchedule(ent({ denominator: D }));
    assert.equal(out.length, count, `denominator ${D}`);
    assert.equal(out[0].date, '2027-01-01');
    near(sum(out), 12);
  }
  assert.deepEqual(E.allocationSchedule(ent({ denominator: 12 })).map((a) => a.date).slice(0, 3), ['2027-01-01', '2027-02-01', '2027-03-01']);
});

test('allocationSchedule: a mid-year joiner gets a pro-rated first allocation that absorbs rounding', () => {
  // Joined 15 Jul: July is pro-rated, Aug–Dec are whole installments of 1.
  const out = E.allocationSchedule(ent({ start: '2027-07-15', prorated: 5.6 }));
  assert.equal(out[0].date, '2027-07-15');
  assert.deepEqual(out.slice(1).map((a) => a.amount), [1, 1, 1, 1, 1]);
  near(out[0].amount, 0.6);
  near(sum(out), 5.6);
});

test('allocationSchedule: rejects rows it cannot schedule', () => {
  assert.deepEqual(E.allocationSchedule(ent({ denominator: 5 })), []); // 12 isn't divisible by 5
  assert.deepEqual(E.allocationSchedule(ent({ prorated: 0 })), []);
  assert.deepEqual(E.allocationSchedule(ent({ start: '2027-12-31', end: '2027-01-01' })), []);
});

test('expiryOf: the row decides, with no default', () => {
  assert.equal(E.expiryOf(ent(), '2027-03-01'), '2028-03-01');
  assert.equal(E.expiryOf(ent({ validityMonths: 18 }), '2027-03-01'), '2028-09-01');
  // End Date: in effect up to and including it, so the first day out is the day after.
  assert.equal(E.expiryOf(ent({ expiresOn: 'endDate', end: '2027-12-31' }), '2027-03-01'), '2028-01-01');
  // Missing settings: no expiry, never a default.
  assert.equal(E.expiryOf(ent({ validityMonths: null }), '2027-03-01'), null);
  assert.equal(E.expiryOf(ent({ expiresOn: null }), '2027-03-01'), null);
  assert.equal(E.expiryOf(ent({ expiresOn: 'endDate', end: null }), '2027-03-01'), null);
});

test('a row without a usable expiry gives no leave', () => {
  const opts = { today: '2027-06-15', consumingStatuses: ['Approved'], pendingStatuses: [] };
  near(E.leaveTypeBalance([ent()], [], opts).applicable, 6);
  for (const bad of [{ validityMonths: null }, { expiresOn: null }]) {
    const b = E.leaveTypeBalance([ent(bad)], [], opts);
    assert.equal(b.applicable, 0);
    assert.deepEqual(b.breakdown, []);
  }
});

test('requiresAttachment: the row covering the date decides', () => {
  const rows = [ent({ workYear: 2026, start: '2026-01-01', end: '2026-12-31', requiresAttachment: false }),
    ent({ requiresAttachment: true })];
  assert.equal(E.requiresAttachment(rows, '2027-05-01'), true);
  assert.equal(E.requiresAttachment(rows, '2026-05-01'), false);
  assert.equal(E.requiresAttachment([], '2027-05-01'), false);
});

test('leaveDays: counts the chosen days only, half days as 0.5', () => {
  const out = E.leaveDays({ dayList: days('2027-03-29 AM', '2027-03-25') });
  assert.deepEqual(out.map((d) => [d.date, d.portion, d.am, d.pm]), [['2027-03-25', 1, true, true], ['2027-03-29', 0.5, true, false]]);
  // The same date twice (AM and PM) is one whole day.
  assert.deepEqual(E.leaveDays({ dayList: days('2027-03-25 AM', '2027-03-25 PM') }).map((d) => d.portion), [1]);
  // No day list, no days: start/end dates alone are never used.
  assert.deepEqual(E.leaveDays({ start: '2027-03-25', end: '2027-03-29' }), []);
  // Working days only, when asked.
  assert.equal(E.leaveDays({ dayList: days('2027-03-26', '2027-03-27') }, (d) => d !== '2027-03-27').length, 1);
});

test('dayRuns: days become periods of back-to-back leave', () => {
  // Good Friday weekend: Thu and Mon chosen, Fri–Sun not.
  assert.deepEqual(E.dayRuns(days('2027-03-25', '2027-03-29 AM')), [
    { start: '2027-03-25', end: '2027-03-25', startHalf: 'AM', endHalf: 'PM' },
    { start: '2027-03-29', end: '2027-03-29', startHalf: 'AM', endHalf: 'AM' },
  ]);
  // A run starting in the afternoon and ending in the morning stays one period.
  assert.deepEqual(E.dayRuns(days('2027-03-23 PM', '2027-03-24', '2027-03-25 AM')),
    [{ start: '2027-03-23', end: '2027-03-25', startHalf: 'PM', endHalf: 'AM' }]);
  // A half day in the middle breaks the run.
  assert.equal(E.dayRuns(days('2027-03-23', '2027-03-24 AM', '2027-03-25')).length, 2);
  assert.equal(E.dayRuns(days('2027-03-23', '2027-03-24 PM')).length, 2);
});

test('periodDays: a period becomes its days, and back again', () => {
  assert.deepEqual(E.periodDays({ start: '2027-03-23', end: '2027-03-25', startHalf: 'PM', endHalf: 'AM' }),
    days('2027-03-23 PM', '2027-03-24', '2027-03-25 AM'));
  assert.deepEqual(E.periodDays({ start: '2027-03-23', startHalf: 'AM', endHalf: 'PM' }), days('2027-03-23')); // blank end
  assert.deepEqual(E.periodDays({ start: '2027-03-23', end: '2027-03-23', startHalf: 'PM', endHalf: 'AM' }), []); // no time
  assert.deepEqual(E.periodDays({ start: '2027-03-25', end: '2027-03-23' }), []); // end before start
  const list = days('2027-03-23 PM', '2027-03-24', '2027-03-25 AM', '2027-03-26 PM', '2027-03-29', '2027-03-31 AM');
  assert.deepEqual(E.dayRuns(list).flatMap(E.periodDays), list);
});

// One request used in the balance and validation tests below.
const used = { id: 'used', leaveType: 'Annual leave', status: 'Approved', dayList: days('2027-01-10', '2027-02-10', '2027-03-10') };
const ctx = (extra = []) => ({
  today: '2027-03-15', entitlements: [ent()], requests: [used, ...extra], leaveTypes: ['Annual leave', 'Medical leave'],
  reservingStatuses: ['Approved', 'Pending approval', 'Pending cancellation'], validityMonths: 12,
});
const ask = (...spec) => ({ leaveType: 'Annual leave', dayList: days(...spec), start: spec[0].split(' ')[0] });

test('validateRequest: each day uses the allocations in effect on that day', () => {
  // Jan–Mar allocations are used up; 31 Mar has nothing left, 1 Apr has April's.
  const v = E.validateRequest(ask('2027-03-31', '2027-04-01'), ctx());
  assert.deepEqual(v.perDay.map((p) => [p.date, p.ok]), [['2027-03-31', false], ['2027-04-01', true]]);
  assert.equal(v.errors[0].key, 'val.notEnough');
  assert.deepEqual(v.errors[0].vars.dates, ['2027-03-31']);
  assert.ok(E.validateRequest(ask('2027-04-01'), ctx()).ok);
});

test('validateRequest: totals count half days', () => {
  const v = E.validateRequest(ask('2027-04-05', '2027-04-08 AM'), ctx());
  assert.equal(v.total, 1.5);
  assert.equal(v.days.length, 2);
});

test('validateRequest: overlap is checked to the half day', () => {
  const am = { id: 'am', leaveType: 'Medical leave', status: 'Pending approval', dayList: days('2027-04-05 AM') };
  assert.ok(!E.validateRequest(ask('2027-04-05 PM'), ctx([am])).errors.some((e) => e.rule === 'overlap'));
  const v = E.validateRequest(ask('2027-04-05'), ctx([am]));
  const overlap = v.errors.find((e) => e.rule === 'overlap');
  assert.deepEqual(overlap.vars, { status: 'Pending approval', type: 'Medical leave', dates: ['2027-04-05'] });
  // Cancelled leave doesn't block, and the request being edited doesn't clash with itself.
  assert.ok(E.validateRequest(ask('2027-04-05'), ctx([{ ...am, status: 'Cancelled' }])).errors.every((e) => e.rule !== 'overlap'));
  assert.ok(E.validateRequest(ask('2027-04-05'), { ...ctx([am]), excludeId: 'am' }).errors.every((e) => e.rule !== 'overlap'));
});

test('validateRequest: form errors', () => {
  assert.equal(E.validateRequest({ leaveType: '', dayList: days('2027-04-05') }, ctx()).errors[0].key, 'val.chooseType');
  assert.equal(E.validateRequest({ leaveType: 'Maternity', dayList: days('2027-04-05') }, ctx()).errors[0].key, 'val.unknownType');
  assert.equal(E.validateRequest({ leaveType: 'Annual leave', dayList: [] }, ctx()).errors[0].key, 'val.chooseDates');
});

test('validateRequest: types without an entitlement row are not limited', () => {
  const v = E.validateRequest({ leaveType: 'Medical leave', dayList: days('2027-04-05'), start: '2027-04-05' }, ctx());
  assert.ok(v.ok);
  assert.equal(v.checked, false);
});

test('validateRequest: a required attachment, unless the edited request already has one', () => {
  const c = { ...ctx(), entitlements: [ent({ requiresAttachment: true })] };
  const v = E.validateRequest(ask('2027-04-01'), c);
  assert.equal(v.attachmentRequired, true);
  assert.equal(v.errors.at(-1).key, 'val.needsAttachment');
  assert.ok(E.validateRequest({ ...ask('2027-04-01'), hasAttachment: true }, c).ok);
  const withFile = { id: 'mine', leaveType: 'Annual leave', status: 'Returned', dayList: [], attachments: [{ name: 'mc.pdf' }] };
  assert.ok(E.validateRequest(ask('2027-04-01'), { ...c, requests: [used, withFile], excludeId: 'mine' }).ok);
});

test('leaveTypeBalance: applicable, planned and pending', () => {
  const pending = { id: 'p', leaveType: 'Annual leave', status: 'Pending approval', dayList: days('2027-03-20 AM') };
  const planned = { id: 'q', leaveType: 'Annual leave', status: 'Approved', dayList: days('2027-03-25', '2027-03-29 AM') };
  const b = E.leaveTypeBalance([ent()], [used, pending, planned], {
    today: '2027-03-15', validityMonths: 12, consumingStatuses: ['Approved'], pendingStatuses: ['Pending approval'],
  });
  // Allocated by 15 Mar: 3. Taken: 3. Planned 1.5 and pending 0.5 are set aside too.
  assert.equal(b.utilisedThisYear, 3);
  assert.equal(b.planned, 1.5);
  assert.equal(b.pending, 0.5);
  assert.equal(b.outstanding, 9); // Apr–Dec allocations still to come
});

// ---------- carry forward ----------
// Work-year rows with a 10-day cap: 2026 and 2027, 21 days a year allocated monthly (1.75).
const cf = (y, over = {}) => ent({ workYear: y, annual: 21, prorated: 21, start: `${y}-01-01`, end: `${y}-12-31`, expiresOn: 'endDate', carryForwardCap: 10, ...over });
const approved = (id, ...spec) => ({ id, leaveType: 'Annual leave', status: 'Approved', dayList: days(...spec) });
const cfOpts = (today) => ({ today, validityMonths: 12, consumingStatuses: ['Approved'], pendingStatuses: ['Pending approval'] });
const range = (from, n) => Array.from({ length: n }, (_, i) => E.addDays(from, i));

test('carry forward: own allocations last to 31 Dec, the remainder up to the cap carries for a year', () => {
  const b = E.leaveTypeBalance([cf(2026), cf(2027)], [], cfOpts('2027-01-15'));
  // 2026's 21 days expired; 10 carried, plus January 2027's 1.75.
  near(b.applicable, 11.75);
  const carried = b.breakdown.find((x) => x.carried);
  assert.equal(carried.workYear, 2026);
  assert.equal(carried.allocated, '2027-01-01');
  assert.equal(carried.expires, '2028-01-01');
  near(carried.amount, 10);
  // In effect through 31 Dec 2027, gone on 1 Jan 2028 (only 2027's remainder carries then).
  near(E.leaveTypeBalance([cf(2026), cf(2027)], [], cfOpts('2027-12-31')).applicable, 31);
  near(E.leaveTypeBalance([cf(2026), cf(2027)], [], cfOpts('2028-01-01')).applicable, 10);
});

test('carry forward: below the cap, only what is left carries; cap 0 and blank carry nothing', () => {
  const taken = approved('a', ...range('2026-09-01', 14)); // 14 days in Sep 2026: 7 left
  near(E.leaveTypeBalance([cf(2026)], [taken], cfOpts('2027-01-04')).applicable, 7);
  near(E.leaveTypeBalance([cf(2026, { carryForwardCap: 0 })], [taken], cfOpts('2027-01-04')).applicable, 0);
  // Blank cap: Expires on applies as before. End Date: nothing left after 2026; Validity: 12 months each.
  near(E.leaveTypeBalance([cf(2026, { carryForwardCap: null })], [taken], cfOpts('2027-01-04')).applicable, 0);
  const plain = E.leaveTypeBalance([cf(2026, { carryForwardCap: null, expiresOn: 'validity' })], [taken], cfOpts('2027-01-04'));
  assert.ok(!plain.breakdown.some((x) => x.carried));
  assert.ok(plain.applicable > 0);
});

test('carry forward: carried days are used first and cannot carry again', () => {
  // 2027: 5 days taken in March come out of the 10 carried from 2026; the 5 carried days left
  // expire at the end of 2027, and only 2027's own 21 days count toward the next cap.
  const b = E.leaveTypeBalance([cf(2026), cf(2027)], [approved('a', ...range('2027-03-01', 5))], cfOpts('2027-12-31'));
  near(b.applicable, 26);
  near(b.breakdown.find((x) => x.carried).remaining, 5);
  near(E.leaveTypeBalance([cf(2026), cf(2027), cf(2028)], [approved('a', ...range('2027-03-01', 5))], cfOpts('2028-01-01')).applicable, 10 + 1.75);
});

test('carry forward: leave booked next year on carried days keeps this year\'s leave set aside', () => {
  // Today 29 Dec 2026, 21 days of 2026 left. 8 days booked in Jan 2027 use carried days, so
  // only 13 of this year's days can still be applied for (21 left, 8 of them must carry over).
  const booked = approved('b', ...range('2027-01-04', 8));
  const b = E.leaveTypeBalance([cf(2026), cf(2027)], [booked], cfOpts('2026-12-29'));
  near(b.applicable, 13);
  assert.equal(b.unfunded, 0);
  // The request check agrees: 13 days in Dec are fine, a 14th would leave the January leave short.
  const c = (spec) => E.validateRequest({ leaveType: 'Annual leave', dayList: days(...spec), start: spec[0] },
    { today: '2026-12-29', entitlements: [cf(2026), cf(2027)], requests: [booked], leaveTypes: ['Annual leave'],
      reservingStatuses: ['Approved', 'Pending approval'], validityMonths: 12 });
  // Approved leave earlier in the year used none of it, so Dec has 21 left in effect.
  const dec = range('2026-12-01', 13);
  assert.ok(c(dec).ok);
  const v = c([...dec, '2026-12-30']);
  assert.equal(v.ok, false);
  assert.deepEqual(v.errors[0].vars.dates, ['2026-12-30']);
});

test('carry forward: leave taken late in the year lowers what carries', () => {
  // 15 days in Dec 2026 leave 6 to carry; a 7th day in Jan 2027 needs January's own allocation.
  const dec = approved('d', ...range('2026-12-01', 15));
  const b = E.leaveTypeBalance([cf(2026), cf(2027)], [dec], cfOpts('2027-01-02'));
  near(b.breakdown.find((x) => x.carried).amount, 6);
  near(b.applicable, 6 + 1.75);
});

test('carry forward: the cap decides over Expires on = Validity (months)', () => {
  const row = cf(2026, { expiresOn: 'validity' });
  assert.equal(E.carriesForward(row), true);
  const b = E.leaveTypeBalance([row], [], cfOpts('2027-01-15'));
  near(b.breakdown.find((x) => x.carried).amount, 10); // 2026's leave ended 31 Dec; 10 carried
  near(b.applicable, 10);
  assert.equal(E.carriesForward(cf(2026, { end: null })), false); // no End Date: nothing to carry from
});

// ---------- carry forward: setups and edge cases ----------
// A mid-year joiner (15 Jul 2026): 14 days a year, pro-rated to 6.6 for 2026, monthly.
const joiner = (over = {}) => cf(2026, { annual: 14, prorated: 6.6, start: '2026-07-15', ...over });
const year2027 = (over = {}) => cf(2027, { annual: 14, prorated: 14, ...over });
const taken2026 = approved('t', '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-11-02 AM'); // 4.5 days
const pendingReq = (id, ...spec) => ({ id, leaveType: 'Annual leave', status: 'Pending approval', dayList: days(...spec) });
const check = (spec, requests, ents, today = '2026-12-29') => E.validateRequest(
  { leaveType: 'Annual leave', dayList: days(...spec), start: spec[0].split(' ')[0] },
  { today, entitlements: ents, requests, leaveTypes: ['Annual leave'],
    reservingStatuses: ['Approved', 'Pending approval'], validityMonths: 12 });

test('carry forward: a mid-year joiner carries what is left of the pro-rated year', () => {
  // 6.6 allocated in 2026, 4.5 taken: 2.1 carries. 15 Mar 2027: 2.1 + Jan–Mar 2027 (3 × 14/12).
  const b = E.leaveTypeBalance([joiner(), year2027()], [taken2026], cfOpts('2027-03-15'));
  near(b.breakdown.find((x) => x.carried).amount, 2.1);
  near(b.applicable, 2.1 + 3.5);
  near(E.leaveTypeBalance([joiner(), year2027()], [taken2026], cfOpts('2026-12-29')).applicable, 2.1);
});

test('carry forward: switching over, a 2026 row on validity months keeps its monthly allocations', () => {
  // 2026 has no cap: each 2026 allocation lasts 12 months and shows as its own row in 2027;
  // 2027 has a cap. Same 2.1 days left of 2026, but as Nov and Dec 2026 allocations.
  const ents = [joiner({ carryForwardCap: null, expiresOn: 'validity' }), year2027()];
  const b = E.leaveTypeBalance(ents, [taken2026], cfOpts('2027-03-15'));
  assert.ok(!b.breakdown.some((x) => x.carried));
  const from2026 = b.breakdown.filter((x) => x.workYear === 2026 && x.remaining > 1e-9); // used-up ones show with 0 left
  assert.deepEqual(from2026.map((x) => x.allocated), ['2026-11-01', '2026-12-01']);
  near(from2026.reduce((s, x) => s + x.remaining, 0), 2.1);
  near(b.applicable, 2.1 + 3.5);
  // The Nov 2026 allocation ends after 31 Oct 2027, the Dec one after 30 Nov 2027.
  near(E.leaveTypeBalance(ents, [taken2026], cfOpts('2027-11-15')).applicable, 1.1666666667 + 11 * 14 / 12);
});

test('carry forward: pending leave on carried days also holds back this year\'s leave', () => {
  const ents = [cf(2026), cf(2027)];
  const waiting = pendingReq('w', ...range('2027-01-04', 8));
  const b = E.leaveTypeBalance(ents, [waiting], cfOpts('2026-12-29'));
  near(b.applicable, 13);
  near(b.pending, 8);
  assert.ok(check(range('2026-12-01', 13), [waiting], ents).ok);
  assert.equal(check([...range('2026-12-01', 13), '2026-12-30'], [waiting], ents).ok, false);
});

test('carry forward: one request across the year end', () => {
  // 17 days taken in Nov leave 4 of 2026. 30 Dec – 6 Jan: the two December days leave 2 to carry;
  // 1–2 Jan use them, 3 Jan uses January's 1.75, and 4 Jan onwards is short.
  const ents = [cf(2026), cf(2027)];
  const nov = approved('n', ...range('2026-11-02', 17));
  const v = check(range('2026-12-30', 8), [nov], ents);
  assert.equal(v.ok, false);
  assert.deepEqual(v.errors[0].vars.dates, ['2027-01-04', '2027-01-05', '2027-01-06']);
  assert.deepEqual(v.perDay.filter((p) => p.from.some((f) => f.carried)).map((p) => p.date), ['2027-01-01', '2027-01-02']);
});

test('carry forward: cancelling next year\'s leave releases the leave it held back', () => {
  const ents = [cf(2026), cf(2027)];
  const jan = (status) => ({ ...approved('b', ...range('2027-01-04', 8)), status });
  near(E.leaveTypeBalance(ents, [jan('Approved')], cfOpts('2026-12-29')).applicable, 13);
  near(E.leaveTypeBalance(ents, [jan('Cancelled')], cfOpts('2026-12-29')).applicable, 21);
  assert.ok(check(range('2026-12-01', 21), [jan('Cancelled')], ents).ok);
});

test('carry forward: an End Date other than 31 Dec', () => {
  // A leaver whose last day is 31 Aug: 2026 leave ends then, the remainder carries from 1 Jan.
  const leaver = cf(2026, { end: '2026-08-31', prorated: 14 });
  near(E.leaveTypeBalance([leaver], [], cfOpts('2026-10-01')).applicable, 0);
  near(E.leaveTypeBalance([leaver], [], cfOpts('2027-01-02')).applicable, 10);
  // An End Date after the work year: the carried days start the day after it, never alongside.
  const late = cf(2026, { end: '2027-03-31' });
  const carried = E.leaveTypeBalance([late], [], cfOpts('2027-04-01')).breakdown.find((x) => x.carried);
  assert.equal(carried.allocated, '2027-04-01');
  near(E.leaveTypeBalance([late], [], cfOpts('2027-03-31')).applicable, 21);
  near(E.leaveTypeBalance([late], [], cfOpts('2027-04-01')).applicable, 10);
});

test('carry forward: a chain over three years', () => {
  // 2025 carries 10 into 2026. In 2026 those are used first, so 15 days taken leave 16 of 2026's
  // own (capped at 10 into 2027); 25 days taken leave 6.
  const ents = [cf(2025), cf(2026), cf(2027)];
  near(E.leaveTypeBalance(ents, [approved('a', ...range('2026-11-02', 15))], cfOpts('2027-01-02')).applicable, 10 + 1.75);
  const b = E.leaveTypeBalance(ents, [approved('a', ...range('2026-11-02', 25))], cfOpts('2027-01-02'));
  near(b.breakdown.find((x) => x.carried && x.workYear === 2026).amount, 6);
  near(b.applicable, 6 + 1.75);
  assert.equal(b.unfunded, 0);
});

test('carry forward: figures shown add up', () => {
  // Outstanding: this year's allocations still to come, never the carried days.
  near(E.leaveTypeBalance([cf(2026)], [], cfOpts('2026-06-15')).outstanding, 6 * 1.75);
  // A carried row's amount is what carried: taken + booked + pending + left.
  const b = E.leaveTypeBalance([cf(2026), cf(2027)],
    [approved('a', ...range('2027-01-05', 3)), approved('f', '2027-02-10'), pendingReq('p', '2027-02-11 AM')], cfOpts('2027-01-15'));
  const c = b.breakdown.find((x) => x.carried);
  near(c.amount, 10);
  near(c.used + c.booked + c.pending + c.remaining, c.amount);
  assert.deepEqual([c.used, c.booked, c.pending], [3, 1, 0.5]);
  // Fractions: 14 / 12 a month adds up to exactly 14, and the rows add up to the applicable figure.
  const y = E.leaveTypeBalance([year2027()], [], cfOpts('2027-12-31'));
  near(y.applicable, 14);
  near(y.breakdown.reduce((s, x) => s + x.remaining, 0), y.applicable);
});
