// The server's handling of Leave periods rows: reading them into requests, the submitted day
// list, and what saving a request writes to Lark (calls are intercepted, nothing is sent).
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.LARK_APP_ID = 'cli_testapp000001';
process.env.LARK_APP_SECRET = 'test-secret';
process.env.SESSION_SECRET = 'x'.repeat(40);
process.env.LARK_BASE_APP_TOKEN = 'basTESTTOKEN0001';
process.env.LARK_BASE_TABLE_ID = 'tblREQUESTS00001';
process.env.LARK_BASE_LEAVE_PERIODS_TABLE_ID = 'tblPERIODS000001';
const { _internal: S } = require('../server.js');
const { PF, F } = S;

// Lark stores dates as milliseconds at midnight Singapore time.
const ms = (d, time = '00:00') => Date.parse(`${d}T${time}:00+08:00`);
const periodRow = (id, requestId, start, end, startHalf = 'AM', endHalf = 'PM', more = {}) => ({
  record_id: id,
  fields: {
    [PF.request]: { link_record_ids: [requestId] },
    [PF.start]: ms(start), [PF.end]: ms(end), [PF.startHalf]: startHalf, [PF.endHalf]: endHalf,
    [PF.applicant]: { type: 11, value: [{ id: 'ou_applicant0001', name: 'Mei' }] },
    [PF.status]: { type: 3, value: ['Approved'] },
    [PF.leaveType]: { type: 3, value: ['Annual leave'] },
    ...more,
  },
});

test('linkIdsOf: link values in the shapes Lark returns', () => {
  assert.deepEqual(S.linkIdsOf({ link_record_ids: ['recA', 'recB'] }), ['recA', 'recB']);
  assert.deepEqual(S.linkIdsOf([{ record_ids: ['recA'], text: 'LV-0001' }]), ['recA']);
  assert.deepEqual(S.linkIdsOf(['recA']), ['recA']);
  assert.deepEqual(S.linkIdsOf(null), []);
});

test('normalizePeriod: dates, halves and lookups', () => {
  const p = S.normalizePeriod(periodRow('recP1', 'recR1', '2027-03-23', '2027-03-25', 'PM', 'AM'));
  assert.deepEqual([p.start, p.end, p.startHalf, p.endHalf], ['2027-03-23', '2027-03-25', 'PM', 'AM']);
  assert.deepEqual(p.requestIds, ['recR1']);
  assert.deepEqual(p.applicantIds, ['ou_applicant0001']);
  assert.equal(p.status, 'Approved');
  assert.equal(p.leaveType, 'Annual leave');
  // Blank end and halves: one whole day.
  const one = S.normalizePeriod({ record_id: 'recP2', fields: { [PF.start]: ms('2027-04-01') } });
  assert.deepEqual([one.start, one.end, one.startHalf, one.endHalf], ['2027-04-01', '2027-04-01', 'AM', 'PM']);
});

test('requestsFromPeriods: groups periods by request into days', () => {
  const out = S.requestsFromPeriods([
    periodRow('recP1', 'recR1', '2027-03-25', '2027-03-25'),
    periodRow('recP2', 'recR1', '2027-03-29', '2027-03-29', 'AM', 'AM'),
    periodRow('recP3', 'recR2', '2027-04-01', '2027-04-02'),
    { record_id: 'recP4', fields: { [PF.start]: ms('2027-04-05'), [PF.end]: ms('2027-04-05') } }, // unlinked: ignored
  ]);
  assert.equal(out.length, 2);
  const r1 = out.find((r) => r.id === 'recR1');
  assert.deepEqual(r1.dayList, [{ date: '2027-03-25', part: 'full' }, { date: '2027-03-29', part: 'AM' }]);
  assert.deepEqual([r1.start, r1.end, r1.status, r1.leaveType], ['2027-03-25', '2027-03-29', 'Approved', 'Annual leave']);
  assert.deepEqual(r1.applicantIds, ['ou_applicant0001']);
});

test('normalizeRecord: a request takes its dates from its linked periods only', () => {
  const periods = new Map([
    ['recP1', S.normalizePeriod(periodRow('recP1', 'recR1', '2027-03-29', '2027-03-29', 'AM', 'AM'))],
    ['recP2', S.normalizePeriod(periodRow('recP2', 'recR1', '2027-03-25', '2027-03-26'))],
  ]);
  const row = { record_id: 'recR1', fields: {
    [F.applicant]: [{ id: 'ou_applicant0001', name: 'Mei' }], [F.leaveType]: 'Annual leave', [F.status]: 'pending approval',
    [F.periods]: { link_record_ids: ['recP1', 'recP2'] },
    'Start date': ms('2020-01-01'), 'End date': ms('2020-01-05'), // old fields: never read
  } };
  const r = S.normalizeRecord(row, periods);
  assert.deepEqual(r.dayList.map((d) => d.date), ['2027-03-25', '2027-03-26', '2027-03-29']);
  assert.deepEqual([r.start, r.end], ['2027-03-25', '2027-03-29']);
  assert.equal(r.status, 'Pending approval'); // the config's spelling
  assert.equal(r.periods.length, 2);
  // Without period rows a request has no dates.
  assert.deepEqual(S.normalizeRecord({ ...row, fields: { ...row.fields, [F.periods]: null } }).dayList, []);
});

test('cleanRequest: the submitted day list is checked, de-duplicated and sorted', () => {
  const r = S.cleanRequest({ leaveType: 'Annual leave', reason: 'Trip', days: [
    { date: '2027-03-29', part: 'AM' }, { date: '2027-03-25', part: 'weird' }, { date: '2027-02-30' }, { date: 'x' },
    { date: '2027-03-29', part: 'PM' }, null,
  ] });
  assert.deepEqual(r.dayList, [{ date: '2027-03-25', part: 'full' }, { date: '2027-03-29', part: 'PM' }]);
  assert.deepEqual([r.start, r.end, r.tooMany], ['2027-03-25', '2027-03-29', false]);
  assert.equal(S.cleanRequest({}).dayList.length, 0);
  const many = Array.from({ length: 400 }, (_, i) => ({ date: new Date(Date.UTC(2027, 0, 1 + i)).toISOString().slice(0, 10) }));
  assert.equal(S.cleanRequest({ days: many }).tooMany, true);
});

// Saving: capture the batch calls syncPeriods makes instead of sending them.
async function capture(fn) {
  const calls = [];
  const real = global.fetch;
  global.fetch = async (url, init) => {
    calls.push({ op: String(url).split('?')[0].split('/').pop(), table: String(url).match(/tables\/([^/]+)/)[1], body: JSON.parse(init.body) });
    return { json: async () => ({ code: 0, data: {} }) };
  };
  try { await fn(); } finally { global.fetch = real; }
  return calls;
}
const have = (id, start, end, startHalf = 'AM', endHalf = 'PM') => ({ id, start, end, startHalf, endHalf });
const days = (...spec) => spec.map((s) => { const [date, part = 'full'] = s.split(' '); return { date, part }; });

test('syncPeriods: a new request writes one row per run of days', async () => {
  const calls = await capture(() => S.syncPeriods('u-token', 'recNEW', [], days('2027-03-25', '2027-03-26', '2027-03-29 AM')));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].op, 'batch_create');
  assert.equal(calls[0].table, 'tblPERIODS000001');
  assert.deepEqual(calls[0].body.records.map((r) => r.fields), [
    { [PF.request]: ['recNEW'], [PF.start]: ms('2027-03-25'), [PF.end]: ms('2027-03-26', '23:59'), [PF.startHalf]: 'AM', [PF.endHalf]: 'PM' },
    { [PF.request]: ['recNEW'], [PF.start]: ms('2027-03-29'), [PF.end]: ms('2027-03-29', '12:00'), [PF.startHalf]: 'AM', [PF.endHalf]: 'AM' },
  ]);
});

test('syncPeriods: unchanged periods are left alone', async () => {
  const calls = await capture(() => S.syncPeriods('u-token', 'recR1', [have('recP1', '2027-03-25', '2027-03-26')], days('2027-03-25', '2027-03-26')));
  assert.deepEqual(calls, []);
});

test('syncPeriods: changed periods are rewritten in place, extra ones added', async () => {
  const calls = await capture(() => S.syncPeriods('u-token', 'recR1',
    [have('recP1', '2027-03-25', '2027-03-26')], days('2027-03-25', '2027-03-29', '2027-03-31 PM')));
  const create = calls.find((c) => c.op === 'batch_create');
  const update = calls.find((c) => c.op === 'batch_update');
  assert.deepEqual(update.body.records, [{ record_id: 'recP1', fields: {
    [PF.start]: ms('2027-03-25'), [PF.end]: ms('2027-03-25', '23:59'), [PF.startHalf]: 'AM', [PF.endHalf]: 'PM' } }]);
  assert.equal(create.body.records.length, 2);
});

test('syncPeriods: periods no longer needed are unlinked, never deleted', async () => {
  const calls = await capture(() => S.syncPeriods('u-token', 'recR1',
    [have('recP1', '2027-03-25', '2027-03-25'), have('recP2', '2027-03-29', '2027-03-29'), have('recP3', '2027-03-31', '2027-03-31')],
    days('2027-03-25')));
  assert.ok(calls.every((c) => c.op !== 'batch_delete'));
  assert.deepEqual(calls.map((c) => c.op), ['batch_update']);
  assert.deepEqual(calls[0].body.records, [
    { record_id: 'recP2', fields: { [PF.request]: [] } },
    { record_id: 'recP3', fields: { [PF.request]: [] } },
  ]);
});

test('period times: whole days 00:00-23:59, halves split at 12:00 (Singapore time)', () => {
  const p = (start, end, startHalf, endHalf) => ({ start, end, startHalf, endHalf });
  const at = (x) => [S.periodStartMs(x), S.periodEndMs(x)];
  assert.deepEqual(at(p('2027-03-25', '2027-03-25', 'AM', 'PM')), [ms('2027-03-25'), ms('2027-03-25', '23:59')]); // full day
  assert.deepEqual(at(p('2027-03-25', '2027-03-25', 'AM', 'AM')), [ms('2027-03-25'), ms('2027-03-25', '12:00')]); // morning
  assert.deepEqual(at(p('2027-03-25', '2027-03-25', 'PM', 'PM')), [ms('2027-03-25', '12:00'), ms('2027-03-25', '23:59')]); // afternoon
  assert.deepEqual(at(p('2027-03-23', '2027-03-25', 'PM', 'AM')), [ms('2027-03-23', '12:00'), ms('2027-03-25', '12:00')]);
  // Reading a period back still gives the dates, whatever the times.
  const back = S.normalizePeriod({ record_id: 'r', fields: { [PF.start]: ms('2027-03-25', '12:00'), [PF.end]: ms('2027-03-25', '23:59') } });
  assert.deepEqual([back.start, back.end], ['2027-03-25', '2027-03-25']);
});

test('syncPeriods: a period stored without times is rewritten with them', async () => {
  const old = { ...have('recP1', '2027-03-25', '2027-03-25'), startMs: ms('2027-03-25'), endMs: ms('2027-03-25') };
  const calls = await capture(() => S.syncPeriods('u-token', 'recR1', [old], days('2027-03-25')));
  assert.deepEqual(calls.map((c) => c.op), ['batch_update']);
  assert.equal(calls[0].body.records[0].record_id, 'recP1');
  assert.equal(calls[0].body.records[0].fields[PF.end], ms('2027-03-25', '23:59'));
  const right = { ...old, endMs: ms('2027-03-25', '23:59') };
  assert.deepEqual(await capture(() => S.syncPeriods('u-token', 'recR1', [right], days('2027-03-25'))), []);
});

test('maskLarkIds and callLabel: logs never show full IDs', () => {
  const line = S.maskLarkIds('GET /apps/basTESTTOKEN0001/tables/tblPERIODS000001/records ou_0123456789abcdef0123456789');
  assert.ok(!line.includes('basTESTTOKEN0001') && !line.includes('tblPERIODS000001') && !line.includes('ou_0123456789abcdef0123456789'));
  assert.match(line, /0001/);
  assert.equal(S.callLabel('/open-apis/bitable/v1/apps/basTESTTOKEN0001/tables/tblPERIODS000001/records/search?page_size=500'),
    'Leave periods: records/search');
});
