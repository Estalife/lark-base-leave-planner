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

test('expiryOf: validity months from the allocation date, or the row End Date', () => {
  assert.equal(E.expiryOf(ent(), '2027-03-01', 12), '2028-03-01');
  assert.equal(E.expiryOf(ent({ validityMonths: 18 }), '2027-03-01', 12), '2028-09-01');
  assert.equal(E.expiryOf(ent({ validityMonths: null }), '2027-03-01', 6), '2027-09-01'); // default
  // End Date: in effect up to and including it, so the first day out is the day after.
  assert.equal(E.expiryOf(ent({ expiresOn: 'endDate', end: '2027-12-31' }), '2027-03-01', 12), '2028-01-01');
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
