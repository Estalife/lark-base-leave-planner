// The approval flow and who may do what: the server's checks are the only way to change a
// leave request (people have read-only access to the Base; the app makes every write).
// Lark is replaced by a pretend Base built from the rows below: reads are answered from them,
// writes are recorded instead of sent.
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.LARK_APP_ID = 'cli_testapp000001';
process.env.LARK_APP_SECRET = 'test-secret';
process.env.SESSION_SECRET = 'x'.repeat(40);
process.env.LARK_BASE_APP_TOKEN = 'basTESTTOKEN0001';
process.env.LARK_BASE_TABLE_ID = 'tblREQUESTS00001';
process.env.LARK_BASE_LEAVE_PERIODS_TABLE_ID = 'tblPERIODS000001';
process.env.LARK_BASE_EMPLOYEES_TABLE_ID = 'tblEMPLOYEES0001';
const { _internal: S } = require('../server.js');
const CFG = require('../leave-config.json');
const { F, PF, EF } = S;
const T = { requests: 'tblREQUESTS00001', periods: 'tblPERIODS000001', employees: 'tblEMPLOYEES0001' };

// People. Luo approves Mei. Kim is listed as their own approver (and Luo's). Tan approves nobody.
const MEI = 'ou_mei00000000000000000000000001', LUO = 'ou_luo00000000000000000000000001';
const KIM = 'ou_kim00000000000000000000000001', TAN = 'ou_tan00000000000000000000000001';
const NAMES = { [MEI]: 'Mei', [LUO]: 'Luo', [KIM]: 'Kim', [TAN]: 'Tan' };
const person = (id) => [{ id, name: NAMES[id] }];
const session = (id) => ({ token: `u-${NAMES[id]}`, openId: id, name: NAMES[id] });

// Status options as spelled in the Base (the config's spelling differs in capitals).
const BASE_STATUSES = ['Pending Approval', 'Approved', 'Rejected', 'Cancelled', 'Pending Cancellation', 'Withdrawn'];
const ms = (d) => Date.parse(`${d}T00:00:00+08:00`);

// A pretend Base: { statuses, requests: [{ id, applicant, status, remarks... }] }.
function world({ statuses = BASE_STATUSES, requests }) {
  const field = (name, type = 1, options) => ({ field_name: name, type, ...(options ? { property: { options: options.map((n) => ({ name: n })) } } : {}) });
  const fields = {
    [T.requests]: Object.entries(CFG.fields).map(([k, name]) => (k === 'status' ? field(name, 3, statuses)
      : k === 'leaveType' ? field(name, 3, ['Annual leave']) : field(name))),
    [T.periods]: Object.values(CFG.leavePeriodFields).map((n) => field(n)),
    [T.employees]: Object.values(CFG.employeeFields).map((n) => field(n)),
  };
  const rows = {
    [T.employees]: [
      { record_id: 'recE1', fields: { [EF.user]: person(MEI), [EF.approvers]: person(LUO) } },
      { record_id: 'recE2', fields: { [EF.user]: person(LUO), [EF.approvers]: person(KIM) } },
      { record_id: 'recE3', fields: { [EF.user]: person(KIM), [EF.approvers]: [...person(KIM), ...person(LUO)] } },
      { record_id: 'recE4', fields: { [EF.user]: person(TAN), [EF.approvers]: person(LUO) } },
    ],
    [T.requests]: requests.map((r) => ({ record_id: r.id, fields: {
      [F.applicant]: person(r.applicant), [F.leaveType]: 'Annual leave', [F.status]: r.status,
      [F.periods]: { link_record_ids: [`${r.id}-P`] }, [F.reason]: 'Family trip',
      [F.remarks]: r.remarks || '', [F.cancelReason]: r.cancelReason || '', [F.cancelDecision]: '',
    } })),
    [T.periods]: requests.map((r) => ({ record_id: `${r.id}-P`, fields: {
      [PF.request]: { link_record_ids: [r.id] }, [PF.start]: ms('2027-03-25'), [PF.end]: ms('2027-03-26'),
      [PF.startHalf]: 'AM', [PF.endHalf]: 'PM', [PF.applicant]: { type: 11, value: person(r.applicant) },
      [PF.status]: { type: 3, value: [r.status] }, [PF.leaveType]: { type: 3, value: ['Annual leave'] },
    } })),
  };
  return { fields, rows };
}

// Run fn against the pretend Base; returns the writes it would have made.
async function run(w, fn) {
  S.resetCaches();
  const writes = [];
  const real = global.fetch;
  global.fetch = async (url, init = {}) => {
    const u = String(url);
    const reply = (data) => ({ json: async () => ({ code: 0, ...data }) });
    if (u.includes('tenant_access_token')) return reply({ tenant_access_token: 't-app', expire: 7200 });
    const table = (u.match(/tables\/([^/]+)/) || [])[1];
    const path = u.split('?')[0];
    if (path.endsWith('/fields')) return reply({ data: { items: w.fields[table] || [], has_more: false } });
    if (path.endsWith('/records/search')) return reply({ data: { items: w.rows[table] || [], has_more: false } });
    if (path.endsWith('/records/batch_get')) {
      const ids = JSON.parse(init.body).record_ids;
      return reply({ data: { records: (w.rows[table] || []).filter((r) => ids.includes(r.record_id)) } });
    }
    writes.push({ method: init.method, table, record: path.split('/').pop(), auth: init.headers?.Authorization,
      fields: JSON.parse(init.body || '{}').fields });
    return reply({ data: { record: {} } });
  };
  let result;
  try { result = await fn(); } finally { global.fetch = real; }
  return { result, writes };
}
const act = (w, who, recordId, action, remarks) => run(w, () => S.leaveAction(session(who), { recordId, action, remarks }));
// Refused: not allowed (403), or not even found among what this person may act on (404:
// approvers only look up their reports' requests that are waiting for a decision). Never a write.
function assertRefused({ result, writes }, label) {
  assert.ok([403, 404].includes(result.status), `${label}: got ${result.status}`);
  assert.deepEqual(writes, [], label);
}

// Mei's requests, one in each status, and one of Kim's.
const MEI_REQUESTS = [
  { id: 'recPEND', applicant: MEI, status: 'Pending Approval' },
  { id: 'recAPPR', applicant: MEI, status: 'Approved' },
  { id: 'recCANC', applicant: MEI, status: 'Pending Cancellation', cancelReason: 'Plans changed' },
  { id: 'recREJ', applicant: MEI, status: 'Rejected' },
  { id: 'recDONE', applicant: MEI, status: 'Cancelled' },
  { id: 'recKIM', applicant: KIM, status: 'Pending Approval' },
];
const base = (more = {}) => world({ requests: MEI_REQUESTS, ...more });

// ---------- which actions each status allows ----------
test('applicant actions by status', () => {
  const keys = { pending: 'Pending approval', approved: 'Approved', rejected: 'Rejected', cancelled: 'Cancelled', cancellationPending: 'Pending cancellation' };
  const d = { statusKeys: keys };
  const acts = (status) => S.myActions({ status }, d, '2027-01-01');
  assert.deepEqual(acts('Pending approval'), ['withdraw']);
  assert.deepEqual(acts('Approved'), ['request_cancel']);
  for (const st of ['Rejected', 'Cancelled', 'Pending cancellation']) assert.deepEqual(acts(st), [], st);
});

test('approver actions by status', () => {
  const keys = { pending: 'Pending approval', approved: 'Approved', rejected: 'Rejected', cancelled: 'Cancelled', cancellationPending: 'Pending cancellation' };
  const acts = (status, more = {}) => S.managerActions({ status }, { statusKeys: { ...keys, ...more } });
  assert.deepEqual(acts('Pending approval'), ['approve', 'reject']);
  assert.deepEqual(acts('Pending approval', { returned: 'Returned' }), ['approve', 'reject', 'return']);
  assert.deepEqual(acts('Pending cancellation'), ['approve_cancel', 'reject_cancel']);
  for (const st of ['Approved', 'Rejected', 'Cancelled']) assert.deepEqual(acts(st), [], st);
});

// ---------- approver decisions ----------
test('approving: status, Approved at, remarks and Actioned By, written as the app', async () => {
  const before = Date.now();
  const { result, writes } = await act(base(), LUO, 'recPEND', 'approve', 'Enjoy');
  assert.equal(result.status, 200);
  assert.equal(writes.length, 1);
  const [w] = writes;
  assert.deepEqual([w.method, w.table, w.record, w.auth], ['PUT', T.requests, 'recPEND', 'Bearer t-app']);
  assert.equal(w.fields[F.status], 'Approved');
  assert.ok(w.fields[F.approvedAt] >= before);
  assert.match(w.fields[F.remarks], /Approved by Luo: Enjoy$/);
  assert.deepEqual(w.fields[F.actionedBy], [{ id: LUO }]);
});

test('rejecting needs a reason and writes it', async () => {
  const none = await act(base(), LUO, 'recPEND', 'reject', '');
  assert.equal(none.result.status, 400);
  assert.deepEqual(none.writes, []);
  const { result, writes } = await act(base(), LUO, 'recPEND', 'reject', 'Busy period');
  assert.equal(result.status, 200);
  assert.equal(writes[0].fields[F.status], 'Rejected');
  assert.match(writes[0].fields[F.remarks], /Rejected by Luo: Busy period$/);
  assert.deepEqual(writes[0].fields[F.actionedBy], [{ id: LUO }]);
});

test('cancellation decisions: approved -> Cancelled, rejected -> back to Approved', async () => {
  const yes = await act(base(), LUO, 'recCANC', 'approve_cancel', '');
  assert.equal(yes.writes[0].fields[F.status], 'Cancelled');
  assert.match(yes.writes[0].fields[F.cancelDecision], /Cancellation approved by Luo$/);
  const no = await act(base(), LUO, 'recCANC', 'reject_cancel', 'Please keep it');
  assert.equal(no.writes[0].fields[F.status], 'Approved');
  assert.match(no.writes[0].fields[F.cancelDecision], /Cancellation rejected by Luo: Please keep it$/);
  assert.deepEqual(no.writes[0].fields[F.actionedBy], [{ id: LUO }]);
  assert.equal(F.approvedAt in no.writes[0].fields, false); // Approved at is the original approval
});

// ---------- applicant actions ----------
test('withdrawing a pending request needs a reason and sets Withdrawn', async () => {
  assert.equal((await act(base(), MEI, 'recPEND', 'withdraw', '')).result.status, 400);
  const { writes } = await act(base(), MEI, 'recPEND', 'withdraw', 'Not needed');
  assert.equal(writes[0].fields[F.status], 'Withdrawn');
  assert.match(writes[0].fields[F.cancelReason], /Withdrawn by Mei before approval: Not needed$/);
  assert.deepEqual(writes[0].fields[F.actionedBy], [{ id: MEI }]);
});

// The Status options are a fixed set. If the Base lacks a required one, the app stops with an
// error naming it instead of falling back to another status. Returned is the only optional one.
test('a missing required Status option is an error that names it, and nothing is written', async () => {
  for (const gone of ['Withdrawn', 'Pending Cancellation', 'Rejected']) {
    const w = base({ statuses: BASE_STATUSES.filter((s) => s !== gone) });
    const writes = [];
    await assert.rejects(
      run(w, () => S.leaveAction(session(MEI), { recordId: 'recPEND', action: 'withdraw', remarks: 'x' })).then((x) => writes.push(...x.writes)),
      (e) => e.message.includes(gone.toLowerCase() === 'pending cancellation' ? 'Pending cancellation' : gone));
    assert.deepEqual(writes, [], gone);
  }
  // Returned missing is fine: approvers just don't get the Return option.
  const ok = await act(base(), MEI, 'recPEND', 'withdraw', 'x');
  assert.equal(ok.result.status, 200);
});

test('requesting cancellation of approved leave needs a reason and keeps it pending', async () => {
  assert.equal((await act(base(), MEI, 'recAPPR', 'request_cancel', '')).result.status, 400);
  const { writes } = await act(base(), MEI, 'recAPPR', 'request_cancel', 'Plans changed');
  assert.equal(writes[0].fields[F.status], 'Pending Cancellation');
  assert.match(writes[0].fields[F.cancelReason], /Cancellation requested by Mei: Plans changed$/);
  assert.deepEqual(writes[0].fields[F.actionedBy], [{ id: MEI }]);
});

// ---------- who may act ----------
test('nobody approves their own leave, even when listed as their own approver', async () => {
  for (const action of ['approve', 'reject']) {
    const { result, writes } = await act(base(), KIM, 'recKIM', action, 'ok');
    assert.equal(result.status, 403, action);
    assert.deepEqual(writes, []);
  }
  // Luo, Kim's other approver, can.
  assert.equal((await act(base(), LUO, 'recKIM', 'approve', '')).result.status, 200);
});

test('applicants cannot decide their own requests', async () => {
  for (const [id, action] of [['recPEND', 'approve'], ['recPEND', 'reject'], ['recCANC', 'approve_cancel'], ['recCANC', 'reject_cancel']]) {
    const { result, writes } = await act(base(), MEI, id, action, 'x');
    assert.equal(result.status, 403, `${id} ${action}`);
    assert.deepEqual(writes, []);
  }
});

test('approvers cannot act for the applicant, and other people cannot see the request', async () => {
  // Luo approves Mei but can't withdraw or cancel on her behalf.
  for (const [id, action] of [['recPEND', 'withdraw'], ['recAPPR', 'request_cancel']]) {
    assertRefused(await act(base(), LUO, id, action, 'x'), action);
  }
  // Tan neither applied nor approves Mei: the request isn't theirs to find.
  for (const action of ['approve', 'reject', 'withdraw']) {
    const { result, writes } = await act(base(), TAN, 'recPEND', action, 'x');
    assert.equal(result.status, 404, action);
    assert.deepEqual(writes, []);
  }
});

test('an action that does not fit the request\'s status is refused and writes nothing', async () => {
  const cases = [
    [LUO, 'recAPPR', 'approve'], [LUO, 'recREJ', 'approve'], [LUO, 'recPEND', 'approve_cancel'],
    [MEI, 'recREJ', 'withdraw'], [MEI, 'recDONE', 'request_cancel'], [MEI, 'recCANC', 'request_cancel'],
    [MEI, 'recPEND', 'resubmit'], [MEI, 'recPEND', 'no_such_action'],
  ];
  for (const [who, id, action] of cases) {
    assertRefused(await act(base(), who, id, action, 'x'), `${NAMES[who]} ${action} on ${id}`);
  }
});

test('decisions use the Base as it is now, not what the page showed', async () => {
  // The page showed recPEND as pending, but it was withdrawn in the meantime.
  const changed = world({ requests: MEI_REQUESTS.map((r) => (r.id === 'recPEND' ? { ...r, status: 'Cancelled' } : r)) });
  assertRefused(await act(changed, LUO, 'recPEND', 'approve', ''), 'approve after withdrawal');
});

test('the Leave approvals tab follows the Approvers column', async () => {
  assert.equal((await run(base(), () => S.isApproverNow('u-Luo', LUO))).result, true);
  assert.equal((await run(base(), () => S.isApproverNow('u-Mei', MEI))).result, false);
  // Kim approves only themselves (and Luo): Luo counts, Kim's own row doesn't.
  assert.equal((await run(base(), () => S.isApproverNow('u-Kim', KIM))).result, true);
  const noKim = base();
  noKim.rows[T.employees] = noKim.rows[T.employees].map((r) => (r.record_id === 'recE2' ? { ...r, fields: { ...r.fields, [EF.approvers]: [] } } : r));
  noKim.rows[T.employees] = noKim.rows[T.employees].filter((r) => r.record_id !== 'recE3');
  assert.equal((await run(noKim, () => S.isApproverNow('u-Kim', KIM))).result, false);
});

// ---------- sign-in: read-only scopes, older sessions sign in again ----------
test('sign-in asks for read-only scopes only', () => {
  const html = require('node:fs').readFileSync(require('node:path').join(__dirname, '../public/index.html'), 'utf8');
  const scopes = JSON.parse(html.match(/scopeList:\s*(\[[^\]]*\])/)[1].replace(/'/g, '"'));
  assert.deepEqual([...scopes].sort(), ['base:field:read', 'base:record:read', 'base:record:retrieve', 'bitable:app:readonly']);
});

test('sessions from before the read-only change are turned away', () => {
  const req = (cookie) => ({ headers: { cookie }, socket: {} });
  const later = Date.now() + 3600e3;
  const current = S.sessionCookie(req(''), { token: 'u-Mei', expiresAt: later, openId: MEI, name: 'Mei' }).split(';')[0];
  assert.equal(S.getSession(req(current)).openId, MEI);
  const name = current.split('=')[0];
  const old = `${name}=${S.sealSession({ t: 'u-Mei', e: later, o: MEI, n: 'Mei' })}`; // no version
  assert.equal(S.getSession(req(old)), null);
});
