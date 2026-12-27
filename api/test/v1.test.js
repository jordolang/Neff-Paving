'use strict';

/**
 * End-to-end tests for the mobile API (/api/v1) against a real PostgreSQL database.
 * Needs a disposable database: TEST_DB_NAME (default neff_test) on DB_HOST/DB_USER/DB_PASSWORD.
 * The `app` schema in that database is dropped and recreated.
 */

const os = require('os');
const path = require('path');
const fs = require('fs');

// These tests DROP the `app` schema. Never let them reach a real database: ignore any
// DATABASE_URL (e.g. from .env), and only run against a database named like a test one.
require('dotenv').config();
delete process.env.DATABASE_URL;
delete process.env.DB_SSL;
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!/test/i.test(process.env.TEST_DB_NAME || 'neff_test')) {
  throw new Error('TEST_DB_NAME must name a disposable test database (it must contain "test")');
}
process.env.DB_HOST = process.env.TEST_DB_HOST || process.env.DB_HOST || 'localhost';
process.env.DB_PORT = process.env.DB_PORT || '5432';
process.env.DB_USER = process.env.DB_USER || 'postgres';
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'postgres';
process.env.DB_NAME = process.env.TEST_DB_NAME || 'neff_test';
process.env.JWT_SECRET = 'test-secret';
process.env.DATA_ENCRYPTION_KEY = 'a'.repeat(64);
process.env.SUPER_ADMIN_EMAIL = 'owner@example.test';
process.env.UPLOAD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'neff-uploads-'));
process.env.MOBILE_RATE_LIMIT = '100000';
process.env.AUTH_RATE_LIMIT = '100000';
delete process.env.STRIPE_SECRET_KEY;
delete process.env.PUSH_WEBHOOK_URL;

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const pool = require('../config/database');
const svc = require('../v1/services');
const { init } = require('../v1');
const app = require('../server');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

const api = (company = 'neff') => {
  const wrap = (method) => (url, token) => {
    const r = request(app)[method](`/api/v1${url}`).set('X-Company', company);
    return token ? r.set('Authorization', `Bearer ${token}`) : r;
  };
  return { get: wrap('get'), post: wrap('post'), put: wrap('put'), del: wrap('delete') };
};
const neff = api('neff');

const S = {}; // shared state across ordered tests

async function signup(email, firstName = 'Test') {
  const res = await neff.post('/auth/signup').send({ email, password: 'password123', firstName, lastName: 'User', phone: '740-555-0100' });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.data;
}

before(async () => {
  await pool.query('DROP SCHEMA IF EXISTS app CASCADE');
  await init();
  await pool.query('UPDATE app.users SET password_hash = $1, first_name = $2, last_name = $3 WHERE email = $4',
    [await bcrypt.hash('ownerpass1', 4), 'Owner', 'Neff', 'owner@example.test']);
});

after(async () => { await pool.end(); });

test('requires a known X-Company header', async () => {
  const res = await request(app).get('/api/v1/company');
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, 'bad_request');
  const ok = await neff.get('/company');
  assert.equal(ok.body.data.name, 'Neff Paving');
});

test('sign up creates a customer and returns tokens', async () => {
  const d = await signup('jo@example.test', 'Jo');
  assert.ok(d.accessToken && d.refreshToken);
  assert.equal(d.user.role, 'customer');
  assert.equal(d.user.isInternal, false);
  assert.ok(d.user.permissions.includes('portal.use'));
  assert.ok(!d.user.permissions.includes('time.clock'));
  S.customer = d;
  const dup = await neff.post('/auth/signup').send({ email: 'JO@example.test', password: 'password123', firstName: 'x', lastName: 'y' });
  assert.equal(dup.status, 409);
});

test('login, /me and refresh rotation', async () => {
  const bad = await neff.post('/auth/login').send({ email: 'jo@example.test', password: 'nope' });
  assert.equal(bad.status, 401);
  const res = await neff.post('/auth/login').send({ email: 'jo@example.test', password: 'password123' });
  assert.equal(res.status, 200);
  const me = await neff.get('/me', res.body.data.accessToken);
  assert.equal(me.body.data.email, 'jo@example.test');
  const r1 = await neff.post('/auth/refresh').send({ refreshToken: res.body.data.refreshToken });
  assert.equal(r1.status, 200);
  const reuse = await neff.post('/auth/refresh').send({ refreshToken: res.body.data.refreshToken });
  assert.equal(reuse.status, 401, 'a rotated refresh token cannot be reused');
  const noAuth = await neff.get('/me');
  assert.equal(noAuth.status, 401);
});

test('super admin is bootstrapped and controls role elevation', async () => {
  const owner = await neff.post('/auth/login').send({ email: 'owner@example.test', password: 'ownerpass1' });
  assert.equal(owner.body.data.user.role, 'super_admin');
  S.owner = owner.body.data.accessToken;

  S.clint = await signup('clint@example.test', 'Clint');
  S.lead = await signup('lead@example.test', 'Lena');
  S.worker = await signup('worker@example.test', 'Wes');
  S.estimator = await signup('est@example.test', 'Erin');

  const up = await neff.put(`/admin/users/${S.clint.user.id}/role`, S.owner).send({ role: 'admin' });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  const clint = await neff.post('/auth/login').send({ email: 'clint@example.test', password: 'password123' });
  S.admin = clint.body.data.accessToken;
  assert.ok(clint.body.data.user.permissions.includes('tracking.view_live'));

  // Admin may elevate customers to staff roles…
  for (const [u, role] of [[S.lead, 'crew_lead'], [S.worker, 'employee'], [S.estimator, 'estimator']]) {
    const r = await neff.put(`/admin/users/${u.user.id}/role`, S.admin).send({ role, payRate: '20.00' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  // …but not grant admin, touch the super admin, or change their own role.
  assert.equal((await neff.put(`/admin/users/${S.worker.user.id}/role`, S.admin).send({ role: 'admin' })).status, 403);
  const owner2 = await neff.get('/me', S.owner);
  assert.equal((await neff.put(`/admin/users/${owner2.body.data.id}/role`, S.admin).send({ role: 'employee' })).status, 403);
  assert.equal((await neff.put(`/admin/users/${S.clint.user.id}/role`, S.admin).send({ role: 'employee' })).status, 403);
  // Customers can't use admin endpoints at all.
  assert.equal((await neff.get('/admin/users', S.customer.accessToken)).status, 403);
  // Super admin role permissions are immutable.
  assert.equal((await neff.put('/admin/roles/super_admin', S.owner).send({ permissions: [] })).status, 403);

  for (const k of ['lead', 'worker', 'estimator']) {
    const email = { lead: 'lead@example.test', worker: 'worker@example.test', estimator: 'est@example.test' }[k];
    S[`${k}Token`] = (await neff.post('/auth/login').send({ email, password: 'password123' })).body.data.accessToken;
  }
});

test('crews, jobs and dispatch', async () => {
  const crew = await neff.post('/admin/crews', S.admin).send({ name: 'Crew A', leadId: S.lead.user.id, memberIds: [S.worker.user.id] });
  assert.equal(crew.status, 201, JSON.stringify(crew.body));
  assert.equal(crew.body.data.members.length, 1);
  S.crewId = crew.body.data.id;

  const job = await neff.post('/jobs', S.admin).send({
    title: 'Driveway reseal', description: 'Seal + crack fill', customerId: S.customer.user.id,
    serviceAddress: { line1: '1 Main St', city: 'Zanesville', state: 'OH', zip: '43701' }, latitude: 39.94, longitude: -82.01,
  });
  assert.equal(job.status, 201, JSON.stringify(job.body));
  assert.equal(job.body.data.customer.name, 'Jo User');
  S.jobId = job.body.data.id;

  // Crew lead can't see it until dispatched.
  assert.equal((await neff.get(`/jobs/${S.jobId}`, S.leadToken)).status, 404);
  const start = new Date(Date.now() + 864e5).toISOString();
  const end = new Date(Date.now() + 864e5 + 8 * 36e5).toISOString();
  const d = await neff.post('/admin/dispatch', S.admin).send({ jobId: S.jobId, crewId: S.crewId, start, end });
  assert.equal(d.status, 201, JSON.stringify(d.body));
  assert.equal(d.body.data.length, 2); // lead + member
  const seen = await neff.get('/jobs?mine=1', S.leadToken);
  assert.deepEqual(seen.body.data.map((j) => j.id), [S.jobId]);
  assert.equal(seen.body.data[0].status, 'scheduled');
  const sched = await neff.get('/schedule', S.workerToken);
  assert.equal(sched.body.data[0].jobId, S.jobId);

  // Crew lead manages members of their own crew.
  const m = await request(app).put(`/api/v1/crews/${S.crewId}/members`).set('X-Company', 'neff').set('Authorization', `Bearer ${S.leadToken}`).send({ memberIds: [S.worker.user.id] });
  assert.equal(m.status, 200, JSON.stringify(m.body));
});

test('tenant isolation: another company cannot see the job', async () => {
  const austin = api('austin');
  const r = await austin.get(`/jobs/${S.jobId}`, S.admin);
  // Clint is only an admin at Neff (customer elsewhere), so this is forbidden or not found.
  assert.ok([403, 404].includes(r.status));
  const owner = await austin.get(`/jobs/${S.jobId}`, S.owner);
  assert.equal(owner.status, 404);
});

test('clock in requires consent; locations only accepted while clocked in', async () => {
  const noConsent = await neff.post('/time/clock-in', S.workerToken).send({ latitude: 39.9, longitude: -82 });
  assert.equal(noConsent.status, 400);
  const ci = await neff.post('/time/clock-in', S.workerToken).send({ latitude: 39.9, longitude: -82, jobId: S.jobId, trackingConsent: true });
  assert.equal(ci.status, 201, JSON.stringify(ci.body));
  assert.equal((await neff.post('/time/clock-in', S.workerToken).send({ trackingConsent: true })).status, 409);

  const status = await neff.get('/time/status', S.workerToken);
  assert.equal(status.body.data.clockedIn, true);
  assert.equal(status.body.data.trackingRequired, true);
  assert.equal(status.body.data.trackingMode, 'on_clock');
  const viewers = status.body.data.trackingViewers;
  assert.ok(Array.isArray(viewers) && viewers.length >= 1, 'employee is told who can see their location');
  assert.ok(viewers.every((v) => ['Super Admin', 'Admin'].includes(v.role)), JSON.stringify(viewers));
  assert.ok(viewers.every((v) => !('email' in v)), 'viewer emails are not exposed');

  const now = Date.now();
  const pts = await neff.post('/time/locations', S.workerToken).send({ points: [
    { latitude: 39.95, longitude: -82.02, accuracy: 5, speed: 1, heading: 90, batteryLevel: 0.8, recordedAt: new Date(now).toISOString() },
    { latitude: 999, longitude: 0, recordedAt: new Date(now).toISOString() },
    { latitude: 39.9, longitude: -82, recordedAt: new Date(now - 864e5).toISOString() }, // before the shift
  ] });
  assert.deepEqual(pts.body.data, { accepted: 1, rejected: 2 });

  const live = await neff.get('/admin/tracking/live', S.admin);
  assert.equal(live.status, 200);
  const me = live.body.data.find((x) => x.userId === S.worker.user.id);
  assert.equal(me.latitude, 39.95);
  assert.equal(me.currentJob.id, S.jobId);
  assert.equal((await neff.get('/admin/tracking/live', S.leadToken)).status, 403, 'crew leads cannot see live locations');
  const trail = await neff.get(`/admin/tracking/${S.worker.user.id}/trail`, S.admin);
  assert.ok(trail.body.data.length >= 1);

  const co = await neff.post('/time/clock-out', S.workerToken).send({ latitude: 39.9, longitude: -82 });
  assert.equal(co.status, 200);
  assert.ok(co.body.data.clockOut);
  S.timeEntryId = co.body.data.id;
  const after = await neff.post('/time/locations', S.workerToken).send({ points: [{ latitude: 1, longitude: 1 }] });
  assert.equal(after.status, 409);
  assert.equal(after.body.error.code, 'not_clocked_in');
  const live2 = await neff.get('/admin/tracking/live', S.admin);
  assert.equal(live2.body.data.length, 0);
});

test('field updates, media, logs and job completion notifications', async () => {
  const up = await neff.post(`/jobs/${S.jobId}/status`, S.leadToken).send({ status: 'in_progress', message: 'Crack fill done', visibleToCustomer: true });
  assert.equal(up.status, 201, JSON.stringify(up.body));
  const media = await neff.post(`/jobs/${S.jobId}/media`, S.workerToken).field('caption', 'Before').field('latitude', '39.9').field('longitude', '-82').attach('file', PNG, { filename: 'a.png', contentType: 'image/png' });
  assert.equal(media.status, 201, JSON.stringify(media.body));
  assert.match(media.body.data.url, /^http:\/\/127\.0\.0\.1:\d+\/uploads\//);
  const fetched = await request(app).get(new URL(media.body.data.url).pathname);
  assert.equal(fetched.status, 200);

  assert.equal((await neff.post(`/jobs/${S.jobId}/logs`, S.workerToken).send({ notes: 'x' })).status, 403, 'employees read logs only');
  const log = await neff.post(`/jobs/${S.jobId}/logs`, S.leadToken).send({ notes: 'Applied sealer', hours: 6, materials: '30 gal', weather: 'Sunny' });
  assert.equal(log.status, 201);
  assert.equal((await neff.get(`/jobs/${S.jobId}/logs`, S.workerToken)).body.data.length, 1);

  const internal = await neff.post(`/jobs/${S.jobId}/status`, S.leadToken).send({ message: 'Internal note', visibleToCustomer: false });
  assert.equal(internal.status, 201);
  const done = await neff.post(`/jobs/${S.jobId}/status`, S.leadToken).send({ status: 'completed', message: 'All done!' });
  assert.equal(done.status, 201);

  const custNotes = await neff.get('/notifications', S.customer.accessToken);
  assert.ok(custNotes.body.data.some((n) => n.type === 'job_completed' && n.data.jobId === S.jobId));
  const adminNotes = await neff.get('/notifications', S.admin);
  assert.ok(adminNotes.body.data.some((n) => n.type === 'job_completed'));
  const ownerNotes = await neff.get('/notifications', S.owner);
  assert.ok(ownerNotes.body.data.some((n) => n.type === 'job_completed'));
});

test('customer portal: jobs, timeline, photos, sharing, reviews, gallery', async () => {
  const t = S.customer.accessToken;
  const jobs = await neff.get('/portal/jobs', t);
  assert.equal(jobs.body.data.length, 1);
  assert.equal(jobs.body.data[0].status, 'completed');
  const tl = await neff.get(`/portal/jobs/${S.jobId}/timeline`, t);
  assert.ok(!tl.body.data.some((u) => u.message === 'Internal note'), 'internal updates are hidden from customers');
  assert.ok(tl.body.data.some((u) => u.status === 'completed'));
  assert.equal((await neff.get(`/portal/jobs/${S.jobId}/media`, t)).body.data.length, 1);

  const share = await neff.post(`/portal/jobs/${S.jobId}/share`, t).send({ share: true });
  assert.equal(share.body.data.sharedPublicly, true);
  const rv = await neff.post(`/portal/jobs/${S.jobId}/review`, t).send({ rating: 5, comment: 'Great crew' });
  assert.equal(rv.status, 201);
  assert.equal(rv.body.data.customer.name, 'Jo U.');
  const gallery = await neff.get('/gallery', S.workerToken);
  assert.equal(gallery.body.data.length, 1);
  assert.equal(gallery.body.data[0].review.rating, 5);
  assert.equal((await neff.get('/reviews', t)).body.data.length, 1);

  // Someone else's job is invisible.
  const other = await signup('other@example.test', 'Ollie');
  assert.equal((await neff.get(`/portal/jobs/${S.jobId}`, other.accessToken)).status, 404);
  assert.equal((await neff.get(`/jobs/${S.jobId}`, other.accessToken)).status, 403);
});

test('estimates: request → price → send → accept', async () => {
  const t = S.customer.accessToken;
  const req1 = await neff.post('/portal/estimates', t).send({ serviceType: 'Sealcoating', description: 'Parking lot', squareFeet: 5000, serviceAddress: { line1: '9 Elm', city: 'Zanesville', state: 'OH', zip: '43701' } });
  assert.equal(req1.status, 201, JSON.stringify(req1.body));
  S.estimateId = req1.body.data.id;
  const photo = await neff.post(`/portal/estimates/${S.estimateId}/photos`, t).attach('file', PNG, { filename: 'lot.png', contentType: 'image/png' });
  assert.equal(photo.status, 201);
  assert.equal((await neff.post(`/portal/estimates/${S.estimateId}/accept`, t)).status, 409, 'cannot accept before it is sent');

  const list = await neff.get('/estimates?status=requested', S.estimatorToken);
  assert.ok(list.body.data.some((e) => e.id === S.estimateId));
  const priced = await neff.put(`/estimates/${S.estimateId}`, S.estimatorToken).send({ lineItems: [{ description: 'Sealcoat', quantity: 5000, unitPrice: '0.25' }, { description: 'Striping', quantity: 1, unitPrice: '150' }] });
  assert.equal(priced.status, 200, JSON.stringify(priced.body));
  assert.equal(priced.body.data.total, '1400.00');
  assert.equal((await neff.post(`/estimates/${S.estimateId}/send`, S.estimatorToken)).status, 200);
  const acc = await neff.post(`/portal/estimates/${S.estimateId}/accept`, t);
  assert.equal(acc.status, 200);
  assert.equal(acc.body.data.status, 'accepted');
  assert.equal(acc.body.data.media.length, 1);
});

test('invoices and payments', async () => {
  const inv = await neff.post('/admin/invoices', S.admin).send({ customerId: S.customer.user.id, jobId: S.jobId, lineItems: [{ description: 'Reseal', quantity: 1, unitPrice: '1000' }], tax: '72.50' });
  assert.equal(inv.status, 201, JSON.stringify(inv.body));
  assert.match(inv.body.data.number, /^NP-\d{4}-\d{4}$/);
  assert.equal(inv.body.data.total, '1072.50');
  const t = S.customer.accessToken;
  assert.equal((await neff.get('/portal/invoices', t)).body.data.length, 0, 'drafts are hidden');
  await neff.post(`/admin/invoices/${inv.body.data.id}/send`, S.admin);
  assert.equal((await neff.get('/portal/invoices', t)).body.data[0].balance, '1072.50');

  const pay = await neff.post(`/portal/invoices/${inv.body.data.id}/pay`, t).send({ amount: '500' });
  assert.equal(pay.status, 201);
  assert.equal(pay.body.data.checkoutUrl, null); // no Stripe key in tests
  assert.equal(pay.body.data.payment.status, 'pending');

  const rec = await neff.post('/admin/payments', S.admin).send({ invoiceId: inv.body.data.id, amount: '1072.50', method: 'check' });
  assert.equal(rec.status, 201);
  const after = await neff.get('/portal/invoices', t);
  assert.equal(after.body.data[0].status, 'paid');
  assert.equal(after.body.data[0].balance, '0.00');
});

test('employee self-service: tax prefs, time off, raises, approvals, payroll', async () => {
  const w = S.workerToken;
  const bad = await neff.put('/tax-prefs', w).send({ payMethod: 'direct_deposit' });
  assert.equal(bad.status, 400);
  const tp = await neff.put('/tax-prefs', w).send({ filingStatus: 'married', allowances: 2, payMethod: 'direct_deposit', bankName: 'Park National', accountNumber: '123456789', routingNumber: '044000037' });
  assert.equal(tp.status, 200, JSON.stringify(tp.body));
  assert.equal(tp.body.data.accountLast4, '6789');
  assert.ok(!JSON.stringify(tp.body).includes('123456789'));
  const raw = await pool.query('SELECT account_enc FROM app.tax_prefs');
  assert.ok(raw.rows[0].account_enc.startsWith('v1:') && !raw.rows[0].account_enc.includes('123456789'));
  assert.equal(svc.decrypt(raw.rows[0].account_enc), '123456789');

  const to = await neff.post('/timeoff', w).send({ startDate: '2026-12-24', endDate: '2026-12-26', type: 'vacation', reason: 'Holidays' });
  assert.equal(to.status, 201);
  assert.equal((await neff.post(`/admin/timeoff/${to.body.data.id}/approve`, S.admin)).body.data.status, 'approved');

  const rr = await neff.post('/raise-requests', w).send({ kind: 'position_change', requestedPosition: 'crew_lead', justification: '2 years' });
  assert.equal(rr.status, 201);
  assert.equal((await neff.post('/raise-requests', w).send({ kind: 'position_change', requestedPosition: 'admin', justification: 'x' })).status, 400);

  assert.equal((await neff.post(`/time/entries/${S.timeEntryId}/submit`, w)).status, 200);
  assert.equal((await neff.post(`/admin/time/${S.timeEntryId}/approve`, S.admin)).status, 200);
  const today = new Date().toISOString().slice(0, 10);
  const run = await neff.post('/admin/payroll/runs', S.admin).send({ periodStart: '2026-01-01', periodEnd: today > '2026-01-01' ? today : '2026-12-31' });
  assert.equal(run.status, 201, JSON.stringify(run.body));
  assert.equal(run.body.data.stubCount, 1);
  const stubs = await neff.get('/paystubs', w);
  assert.equal(stubs.body.data.length, 1);
  assert.equal((await neff.post(`/admin/time/${S.timeEntryId}/reject`, S.admin)).status, 409, 'paid shifts are locked');
});

test('messaging: customer → office, employee → owners', async () => {
  const th = await neff.post('/threads', S.customer.accessToken).send({ subject: 'Question', body: 'When do you start?', jobId: S.jobId });
  assert.equal(th.status, 201, JSON.stringify(th.body));
  const adminThreads = await neff.get('/threads', S.admin);
  assert.equal(adminThreads.body.data[0].unreadCount, 1);
  const reply = await neff.post(`/threads/${th.body.data.id}/messages`, S.admin).send({ body: 'Monday!' });
  assert.equal(reply.status, 201);
  const msgs = await neff.get(`/threads/${th.body.data.id}/messages`, S.customer.accessToken);
  assert.deepEqual(msgs.body.data.map((m) => m.body), ['When do you start?', 'Monday!']);
  assert.equal((await neff.get(`/threads/${th.body.data.id}/messages`, S.workerToken)).status, 404);
  const emp = await neff.post('/threads', S.workerToken).send({ subject: 'Truck', body: 'Brakes squeal', toRole: 'admin' });
  assert.equal(emp.status, 201);
});

test('team directory lists signed-up staff; team members message each other', async () => {
  // An imported employee with a placeholder address who never signed up stays out of the directory.
  const ghost = await pool.query("INSERT INTO app.users (email, first_name, last_name) VALUES ('gus.ghost@staff.neffpaving.invalid', 'Gus', 'Ghost') RETURNING id");
  await pool.query("INSERT INTO app.memberships (user_id, company_id, role) SELECT $1, id, 'employee' FROM app.companies WHERE key = 'neff'", [ghost.rows[0].id]);

  const dir = await neff.get('/directory', S.workerToken);
  assert.equal(dir.status, 200, JSON.stringify(dir.body));
  const dirIds = dir.body.data.map((p) => p.id);
  assert.ok(dirIds.includes(S.lead.user.id), 'signed-up crew lead is listed');
  assert.ok(dirIds.includes(S.clint.user.id), 'admin is listed');
  assert.ok(!dirIds.includes(S.worker.user.id), 'you are not listed to yourself');
  assert.ok(!dirIds.includes(ghost.rows[0].id), 'never-signed-up imports are left out');
  assert.ok(!dirIds.includes(S.customer.user.id), 'customers are not in the team directory');
  assert.equal(dir.body.data.find((p) => p.id === S.lead.user.id).roleName, 'Crew Lead');
  assert.equal((await neff.get('/directory', S.customer.accessToken)).status, 403, 'customers cannot browse staff');

  // Direct message: no subject needed, and messaging the same person again reuses the thread.
  const dm = await neff.post('/threads', S.workerToken).send({ toUserIds: [S.lead.user.id], body: 'Running 10 min late' });
  assert.equal(dm.status, 201, JSON.stringify(dm.body));
  assert.equal(dm.body.data.isDirect, true);
  const again = await neff.post('/threads', S.leadToken).send({ toUserId: S.worker.user.id, body: 'No problem' });
  assert.equal(again.status, 200);
  assert.equal(again.body.data.id, dm.body.data.id, 'reply from the other side lands in the same conversation');
  const leadThreads = (await neff.get('/threads', S.leadToken)).body.data;
  const t = leadThreads.find((x) => x.id === dm.body.data.id);
  assert.equal(t.category, 'team');
  assert.equal(t.isDirect, true);
  assert.equal(t.unreadCount, 0, 'replying marks the conversation read');
  const workerSide = (await neff.get('/threads', S.workerToken)).body.data.find((x) => x.id === dm.body.data.id);
  assert.equal(workerSide.unreadCount, 1);
  const msgs = await neff.get(`/threads/${dm.body.data.id}/messages`, S.workerToken);
  assert.deepEqual(msgs.body.data.map((m) => m.body), ['Running 10 min late', 'No problem']);
  assert.equal((await neff.get(`/threads/${dm.body.data.id}/messages`, S.estimatorToken)).status, 404, 'outsiders cannot read a DM');

  // Group conversation with a subject.
  const grp = await neff.post('/threads', S.workerToken).send({ toUserIds: [S.lead.user.id, S.estimator.user.id], subject: 'Main St job', body: 'Who has the roller?' });
  assert.equal(grp.status, 201);
  assert.equal(grp.body.data.isDirect, false);
  const estThreads = (await neff.get('/threads', S.estimatorToken)).body.data;
  assert.equal(estThreads.find((x) => x.id === grp.body.data.id).participants.length, 3);

  // Customers still can't message a customer, and staff threads with customers are filed under customers.
  assert.equal((await neff.post('/threads', S.customer.accessToken).send({ toUserIds: [S.customer.user.id + 999], body: 'hi' })).status, 404);
  const adminThreads = (await neff.get('/threads', S.admin)).body.data;
  assert.ok(adminThreads.filter((x) => x.subject === 'Question').every((x) => x.category === 'customers'));
  assert.equal((await neff.post('/threads', S.workerToken).send({ toUserIds: [ghost.rows[0].id + 10000], body: 'x' })).status, 404);
});

test('website forms land in Messages; staff replies are emailed to the visitor', async () => {
  const form = { form: 'contact', name: 'Wendy Web', email: 'Wendy@Example.test', phone: '740-555-0199', message: 'Can you reseal my lot?' };
  delete process.env.WEBSITE_FORM_SECRET;
  assert.equal((await neff.post('/inbound/website-form').send(form)).status, 404);
  process.env.WEBSITE_FORM_SECRET = 'shh';
  assert.equal((await neff.post('/inbound/website-form').set('X-Inbound-Secret', 'nope').send(form)).status, 401);
  const r = await neff.post('/inbound/website-form').set('X-Inbound-Secret', 'shh').send(form);
  assert.equal(r.status, 201, JSON.stringify(r.body));

  const threads = (await neff.get('/threads', S.admin)).body.data;
  const th = threads.find((x) => x.id === r.body.data.threadId);
  assert.ok(th, 'admin sees the website thread');
  assert.equal(th.source, 'website');
  assert.equal(th.unreadCount, 1);
  assert.match(th.lastMessage.body, /reseal my lot/);
  assert.match(th.lastMessage.body, /740-555-0199/);

  // Same email again reuses the customer; an estimate also creates an estimate request.
  const est = await neff.post('/inbound/website-form').set('X-Inbound-Secret', 'shh').send({
    form: 'estimate', name: 'Wendy Web', email: 'wendy@example.test', phone: '740-555-0199',
    project_type: 'Sealcoating', address: '1 Main St, Zanesville, OH', area_sqft: '2400', notes: 'Back lot too',
  });
  assert.equal(est.status, 201, JSON.stringify(est.body));
  assert.equal(est.body.data.customerId, r.body.data.customerId);
  assert.ok(est.body.data.estimateId);
  const e = await pool.query('SELECT service_type, square_feet FROM app.estimates WHERE id = $1', [est.body.data.estimateId]);
  assert.equal(e.rows[0].service_type, 'Sealcoating');
  assert.equal(e.rows[0].square_feet, '2400.00');

  // Retries of the same submission don't file a second inquiry, and another tenant is refused.
  const again = await neff.post('/inbound/website-form').set('X-Inbound-Secret', 'shh').send(form);
  assert.equal(again.body.data.threadId, r.body.data.threadId);
  assert.equal(again.body.data.duplicate, true);
  assert.equal((await api('muskingum').post('/inbound/website-form').set('X-Inbound-Secret', 'shh').send(form)).status, 403);

  const sent = [];
  const originalSender = svc.setEmailSender(async (p) => { sent.push(p); return true; });
  process.env.RESEND_API_KEY = 're_test';
  process.env.FORM_FROM_EMAIL = 'forms@example.test';
  try {
    const reply = await neff.post(`/threads/${th.id}/messages`, S.admin).send({ body: 'Yes, next week works.' });
    assert.equal(reply.status, 201);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, 'wendy@example.test');
    assert.match(sent[0].text, /next week works/);
    // Ordinary app threads are not emailed.
    const app = await neff.post('/threads', S.customer.accessToken).send({ subject: 'Hi', body: 'hello' });
    await neff.post(`/threads/${app.body.data.id}/messages`, S.admin).send({ body: 'hi back' });
    assert.equal(sent.length, 1);
  } finally {
    delete process.env.RESEND_API_KEY;
    delete process.env.FORM_FROM_EMAIL;
    delete process.env.WEBSITE_FORM_SECRET;
    svc.setEmailSender(originalSender);
  }
  assert.equal((await neff.post('/inbound/website-form').set('X-Inbound-Secret', 'shh').send({ ...form, email: 'bad' })).status, 404);
});

test('website estimates keep the map outline and screenshot, and staff see them on the estimate', async () => {
  process.env.WEBSITE_FORM_SECRET = 'shh';
  try {
    // A real 1x1 PNG, and a fake "PNG" that is really HTML.
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const outline = [[39.94, -82.013], [39.9401, -82.013], [39.9401, -82.0128], [39.94, -82.0128]];
    const r = await neff.post('/inbound/website-form').set('X-Inbound-Secret', 'shh').send({
      form: 'estimate', name: 'Mona Map', email: 'mona@example.test', phone: '740-555-0101',
      project_type: 'Driveway', address: '9 Elm St, Zanesville, OH', area_sqft: '1800',
      map_outline: JSON.stringify(outline), map_center: '39.94005,-82.0129',
      map_image: `data:image/png;base64,${png}`,
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const list = (await neff.get('/estimates', S.admin)).body.data;
    const e = list.find((x) => x.id === r.body.data.estimateId);
    assert.ok(e, 'staff see the estimate');
    assert.equal(e.squareFeet, '1800');
    assert.equal(e.serviceAddress.line1, '9 Elm St, Zanesville, OH');
    assert.equal(e.siteMap.outline.length, 4);
    assert.deepEqual(e.siteMap.outline[0], { latitude: 39.94, longitude: -82.013 });
    assert.equal(e.siteMap.latitude, 39.94005);
    assert.match(e.siteMap.mapsUrl, /query=39\.940050,-82\.012900$/);
    assert.equal(e.media.length, 1);
    assert.equal(e.media[0].kind, 'photo');
    assert.equal(e.media[0].caption, 'Area outlined on the website map');
    const file = path.join(process.env.UPLOAD_DIR, path.basename(e.media[0].url));
    assert.ok(fs.readFileSync(file).subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])));

    // The message links the spot on a map and says where the screenshot is.
    const th = (await neff.get('/threads', S.admin)).body.data.find((x) => x.id === r.body.data.threadId);
    assert.match(th.lastMessage.body, /Map: https:\/\/www\.google\.com\/maps\/search\/\?api=1&query=39\.940050,-82\.012900/);
    assert.match(th.lastMessage.body, /Map screenshot: on the estimate request/);

    // Bad map data is dropped, never stored: the inquiry itself still lands.
    const bad = await neff.post('/inbound/website-form').set('X-Inbound-Secret', 'shh').send({
      form: 'estimate', name: 'Bad Map', email: 'badmap@example.test', phone: '740-555-0102',
      map_outline: '[[999, 1], [1, 2], [3, 4]]', map_center: 'north',
      map_image: `data:image/png;base64,${Buffer.from('<html><script>x</script></html>').toString('base64')}`,
    });
    assert.equal(bad.status, 201, JSON.stringify(bad.body));
    const b = (await neff.get('/estimates', S.admin)).body.data.find((x) => x.id === bad.body.data.estimateId);
    assert.equal(b.siteMap, null);
    assert.equal(b.media.length, 0);
  } finally {
    delete process.env.WEBSITE_FORM_SECRET;
  }
});

test('job applications and deletion requests reach staff only, with an iPhone push', async () => {
  process.env.WEBSITE_FORM_SECRET = 'shh';
  const { privateKey, publicKey } = require('crypto').generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  process.env.APNS_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' }).replace(/\n/g, '\\n');
  process.env.APNS_KEY_ID = 'KEY1234567';
  const pushes = [];
  const originalTransport = svc.setApnsTransport(async (host, token, headers, body) => {
    pushes.push({ host, token, headers, body: JSON.parse(body) });
    if (token === 'dead-token') return { status: 410, reason: 'Unregistered' };
    return { status: 200, reason: '' };
  });
  try {
    assert.equal((await neff.post('/auth/device', S.admin).send({ token: 'admin-phone', platform: 'ios' })).status < 300, true);
    assert.equal((await neff.post('/auth/device', S.admin).send({ token: 'dead-token', platform: 'ios' })).status < 300, true);
    const app = await neff.post('/inbound/website-form').set('X-Inbound-Secret', 'shh').send({
      form: 'careers', name: 'Andy Applicant', email: 'andy@example.test', phone: '740-555-0111',
      position: 'CDL Driver', cdl: 'Yes', experience: 'Ten years driving tri-axles.', date_of_birth: '1990-01-01',
    });
    assert.equal(app.status, 201, JSON.stringify(app.body));
    assert.equal(app.body.data.customerId, null);
    assert.equal((await pool.query("SELECT 1 FROM app.users WHERE email = 'andy@example.test'")).rowCount, 0);
    const th = (await neff.get('/threads', S.admin)).body.data.find((x) => x.id === app.body.data.threadId);
    assert.match(th.subject, /Job application \(CDL Driver\): Andy Applicant/);
    assert.match(th.lastMessage.body, /tri-axles/);
    assert.doesNotMatch(th.lastMessage.body, /1990/);
    assert.equal((await neff.get(`/threads/${th.id}/messages`, S.customer.accessToken)).status, 404);

    const push = pushes.find((p) => p.token === 'admin-phone');
    assert.ok(push, 'admin iPhone got a push');
    assert.equal(push.host, 'https://api.push.apple.com');
    assert.equal(push.headers['apns-topic'], 'com.neffpaving.app');
    const [h, c, sig] = push.headers.authorization.replace(/^bearer /, '').split('.');
    const fromB64 = (x) => Buffer.from(x.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    assert.ok(require('crypto').verify('sha256', Buffer.from(`${h}.${c}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, fromB64(sig)), 'JWT signature verifies');
    assert.deepEqual(JSON.parse(fromB64(h)), { alg: 'ES256', kid: 'KEY1234567' });
    assert.equal(JSON.parse(fromB64(c)).iss, 'RW6WZGVLVL');
    assert.equal(push.body.aps.alert.title, 'Website: Job application');
    assert.equal(push.body.threadId, th.id);
    assert.equal((await pool.query("SELECT 1 FROM app.devices WHERE token = 'dead-token'")).rowCount, 0);
    assert.equal((await pool.query("SELECT app FROM app.devices WHERE token = 'admin-phone'")).rows[0].app, 'neff');

    // A long alert is trimmed to Apple's 4 KB limit, keeping its routing data.
    const big = svc.apnsBody({ type: 'review', title: 'Review reply', body: 'é'.repeat(6000), data: { jobId: 7 } });
    assert.ok(Buffer.byteLength(big) <= 4096);
    assert.equal(JSON.parse(big).jobId, 7);

    for (const form of ['constructor', '__proto__', 'toString']) {
      assert.equal((await neff.post('/inbound/website-form').set('X-Inbound-Secret', 'shh').send({ form, name: 'X', email: 'x@example.test' })).status, 400);
    }
    const del = await neff.post('/inbound/website-form').set('X-Inbound-Secret', 'shh').send({
      form: 'delete-my-data', name: 'Dee Lete', email: 'dee@example.test', request_type: 'Delete my data', details: 'Remove me',
    });
    assert.equal(del.status, 201, JSON.stringify(del.body));
    const dth = (await neff.get('/threads', S.admin)).body.data.find((x) => x.id === del.body.data.threadId);
    assert.match(dth.lastMessage.body, /Remove me/);
  } finally {
    svc.setApnsTransport(originalTransport);
    delete process.env.APNS_PRIVATE_KEY;
    delete process.env.APNS_KEY_ID;
    delete process.env.WEBSITE_FORM_SECRET;
  }
});

test('Google sign-in creates or links an account', async () => {
  svc.setGoogleVerifier(async (tok) => {
    if (tok !== 'good') throw new Error('bad');
    return { sub: 'g-123', email: 'gina@example.test', email_verified: true, given_name: 'Gina', family_name: 'Gee' };
  });
  assert.equal((await neff.post('/auth/google').send({ idToken: 'bad' })).status, 401);
  const g = await neff.post('/auth/google').send({ idToken: 'good' });
  assert.equal(g.status, 200, JSON.stringify(g.body));
  assert.equal(g.body.data.user.firstName, 'Gina');
  assert.equal(g.body.data.user.role, 'customer');
  const again = await neff.post('/auth/google').send({ idToken: 'good' });
  assert.equal(again.body.data.user.id, g.body.data.user.id);
});

test('closing a customer account blocks access', async () => {
  const c = await signup('closeme@example.test', 'Cal');
  const r = await neff.post(`/admin/accounts/${c.user.id}/close`, S.admin).send({ reason: 'moved' });
  assert.equal(r.status, 200);
  assert.equal((await neff.get('/me', c.accessToken)).status, 403);
});

test('admin dashboard and back office', async () => {
  const d = await neff.get('/admin/dashboard', S.admin);
  assert.equal(d.status, 200);
  assert.equal(d.body.data.revenueMtd, '1072.50');
  const s = await neff.post('/admin/suppliers', S.admin).send({ name: 'Shelly Materials', materials: 'Asphalt' });
  assert.equal(s.status, 201);
  const e = await neff.post('/admin/equipment', S.admin).send({ name: 'Paver 1', kind: 'Paver' });
  const m = await neff.post(`/admin/equipment/${e.body.data.id}/maintenance`, S.admin).send({ description: 'Oil change', cost: '120', nextDueAt: '2027-03-01' });
  assert.equal(m.status, 201);
  assert.equal((await neff.get('/admin/equipment', S.admin)).body.data[0].nextDueAt, '2027-03-01');
  const jp = await neff.post('/admin/job-postings', S.admin).send({ title: 'CDL Driver', payRange: '$25-30/hr' });
  assert.equal(jp.body.data.isOpen, true);
  const roles = await neff.get('/admin/roles', S.admin);
  assert.equal(roles.body.data[0].key, 'super_admin');
  const edit = await neff.put('/admin/roles/employee', S.admin).send({ permissions: ['time.clock', 'schedule.view'] });
  assert.equal(edit.status, 200);
  assert.equal((await neff.put('/admin/roles/admin', S.admin).send({ permissions: [] })).status, 403);
});

test('review hardening: search_path, upload types, withholding, internal photos', async () => {
  // (The previous test trimmed the employee role, so this uses the crew lead.)
  // Migration must not leave `app` on any pooled connection's search_path.
  for (let i = 0; i < 5; i += 1) {
    const { rows } = await pool.query('SHOW search_path');
    assert.ok(!rows[0].search_path.includes('app'), rows[0].search_path);
  }
  // HTML disguised as an image is rejected; real uploads are served inert.
  const html = await neff.post(`/jobs/${S.jobId}/media`, S.leadToken).attach('file', Buffer.from('<script>alert(1)</script>'), { filename: 'x.html', contentType: 'text/html' });
  assert.equal(html.status, 400);
  const svg = await neff.post(`/jobs/${S.jobId}/media`, S.leadToken).attach('file', Buffer.from('<svg/>'), { filename: 'x.svg', contentType: 'image/svg+xml' });
  assert.equal(svg.status, 400);
  const png = await neff.post(`/jobs/${S.jobId}/media`, S.leadToken).attach('file', PNG, { filename: 'evil.html', contentType: 'image/png' });
  assert.equal(png.status, 201);
  assert.match(png.body.data.url, /\.png$/);
  const served = await request(app).get(new URL(png.body.data.url).pathname);
  assert.equal(served.headers['x-content-type-options'], 'nosniff');
  assert.match(served.headers['content-security-policy'], /sandbox/);

  assert.equal((await neff.put('/tax-prefs', S.leadToken).send({ extraWithholding: '-500' })).status, 400);

  // A photo on an internal-only update never becomes public or the cover.
  const su = await neff.post(`/jobs/${S.jobId}/status`, S.leadToken).send({ message: 'Damage to fix, internal', visibleToCustomer: false });
  const hidden = await neff.post(`/jobs/${S.jobId}/media`, S.leadToken).field('statusUpdateId', String(su.body.data.id)).attach('file', PNG, { filename: 'h.png', contentType: 'image/png' });
  assert.equal(hidden.status, 201);
  assert.equal(hidden.body.data.isPublic, false);
  await neff.post(`/portal/jobs/${S.jobId}/share`, S.customer.accessToken).send({ share: true });
  const gallery = await neff.get('/gallery', S.customer.accessToken);
  assert.ok(!gallery.body.data[0].media.some((m) => m.id === hidden.body.data.id));
  const job = await neff.get(`/portal/jobs/${S.jobId}`, S.customer.accessToken);
  assert.notEqual(job.body.data.coverPhotoUrl, hidden.body.data.url);
  assert.ok(!(await neff.get(`/portal/jobs/${S.jobId}/media`, S.customer.accessToken)).body.data.some((m) => m.id === hidden.body.data.id));
});

test('concurrent payroll runs never pay the same shift twice', async () => {
  const ci = await neff.post('/time/clock-in', S.leadToken).send({ trackingConsent: true });
  assert.equal(ci.status, 201);
  const co = await neff.post('/time/clock-out', S.leadToken).send({});
  await neff.post(`/admin/time/${co.body.data.id}/approve`, S.admin);
  const body = { periodStart: '2026-01-01', periodEnd: '2026-12-31' };
  const [a, b] = await Promise.all([neff.post('/admin/payroll/runs', S.admin).send(body), neff.post('/admin/payroll/runs', S.admin).send(body)]);
  assert.equal(a.status, 201); assert.equal(b.status, 201);
  assert.equal(a.body.data.stubCount + b.body.data.stubCount, 1);
});

test('shifts are per company; internal completion notes stay internal', async () => {
  // The crew lead also works for Austin Trucking (first visit creates the membership).
  const austinOwner = api('austin');
  await austinOwner.get('/me', S.leadToken);
  const role = await austinOwner.put(`/admin/users/${S.lead.user.id}/role`, S.owner).send({ role: 'crew_lead' });
  assert.equal(role.status, 200, JSON.stringify(role.body));
  const ci = await neff.post('/time/clock-in', S.leadToken).send({ trackingConsent: true });
  assert.equal(ci.status, 201);
  const st = await austinOwner.get('/time/status', S.leadToken);
  assert.equal(st.body.data.clockedIn, false, 'Austin app must not see the Neff shift');
  const co = await austinOwner.post('/time/clock-out', S.leadToken).send({});
  assert.equal(co.status, 409);
  const loc = await austinOwner.post('/time/locations', S.leadToken).send({ points: [{ latitude: 39, longitude: -82 }] });
  assert.equal(loc.status, 409);
  const dup = await austinOwner.post('/time/clock-in', S.leadToken).send({ trackingConsent: true });
  assert.equal(dup.status, 409);
  assert.match(dup.body.error.message, /Neff Paving/);
  assert.equal((await neff.post('/time/clock-out', S.leadToken).send({})).status, 200);

  const c = await signup('quiet@example.test', 'Quinn');
  const job = await neff.post('/jobs', S.admin).send({ title: 'Patch', customerId: c.user.id, crewId: S.crewId });
  await neff.post(`/jobs/${job.body.data.id}/status`, S.leadToken).send({ status: 'completed', message: 'Customer was rude, bill extra', visibleToCustomer: false });
  const n = await neff.get('/notifications', c.accessToken);
  const done = n.body.data.find((x) => x.type === 'job_completed');
  assert.ok(done);
  assert.ok(!done.body.includes('rude'));
});

test('bootstrap survives instances racing to create the super admin', async () => {
  const { ensureRole } = require('../v1/bootstrap');
  const ids = await Promise.all([1, 2, 3, 4].map(() => ensureRole('race@example.test', 'super_admin')));
  assert.equal(new Set(ids).size, 1);
  await Promise.all([init(), init()]); // concurrent cold starts: migration + bootstrap together
});

test('reviews tab shows Google Business Profile reviews next to app reviews', async () => {
  const realFetch = global.fetch;
  const calls = [];
  const PLACE = 'ChIJneffPavingTest01';
  const googleMock = async (url, init = {}) => {
    const u = String(url);
    if (!u.startsWith('https://places.googleapis.com/')) return realFetch(url, init);
    calls.push({ url: u, init });
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (u.endsWith('/places:searchText')) {
      return json(200, { places: [
        { id: 'ChIJsomeoneElse0001', displayName: { text: 'Other Asphalt Co' }, nationalPhoneNumber: '(740) 555-0000' },
        { id: 'ChIJsimilarName0001', displayName: { text: 'Neff Paving Supply' }, nationalPhoneNumber: '(614) 555-0101' },
        { id: PLACE, displayName: { text: 'Neff Paving LLC' }, nationalPhoneNumber: '(740) 453-3063' },
      ] });
    }
    if (u.includes('/places/ChIJbogus')) return json(404, { error: { message: 'Not found' } });
    if (u.includes(`/places/${PLACE}`)) {
      return json(200, {
        id: PLACE, displayName: { text: 'Neff Paving LLC' }, formattedAddress: 'Zanesville, OH',
        rating: 4.8, userRatingCount: 57, googleMapsUri: 'https://maps.google.com/?cid=1',
        reviews: [
          { rating: 5, text: { text: 'Driveway looks brand new' }, publishTime: '2030-01-02T00:00:00Z',
            relativePublishTimeDescription: 'a week ago', googleMapsUri: 'https://maps.google.com/review/1',
            authorAttribution: { displayName: 'Pat Smith', uri: 'https://maps.google.com/contrib/1', photoUri: 'https://lh3.googleusercontent.com/a' } },
          { rating: 4, text: { text: 'On time and tidy' }, publishTime: '2020-01-01T00:00:00Z', authorAttribution: { displayName: 'Lee' } },
        ],
      });
    }
    return json(500, {});
  };
  global.fetch = googleMock;
  const t = S.customer.accessToken;
  try {
    // Without an API key nothing changes and Google is never called.
    delete process.env.GOOGLE_PLACES_API_KEY;
    const before = await neff.get('/reviews', t);
    assert.equal(before.status, 200);
    assert.equal(before.body.data.length, 1, 'the app review is still listed');
    assert.ok(before.body.data.every((r) => r.source === 'app'));
    assert.equal((await neff.put('/admin/reviews/google', S.admin).send({})).status, 503);
    assert.equal(calls.length, 0);

    process.env.GOOGLE_PLACES_API_KEY = 'test-key';
    assert.equal((await neff.put('/admin/reviews/google', t).send({})).status, 403, 'customers cannot link a listing');
    assert.equal((await neff.put('/admin/reviews/google', S.admin).send({ placeId: 'bad id!' })).status, 400);
    assert.equal((await neff.put('/admin/reviews/google', S.admin).send({ placeId: 'ChIJbogusPlace0001' })).status, 400);

    // Found by name: the other business in the results is skipped.
    const link = await neff.put('/admin/reviews/google', S.admin).send({});
    assert.equal(link.status, 200, JSON.stringify(link.body));
    assert.equal(link.body.data.placeId, PLACE);
    assert.equal(link.body.data.listing.reviewCount, 57);
    const sent = calls.find((c) => c.url.endsWith('/places:searchText'));
    assert.equal(sent.init.headers['X-Goog-Api-Key'], 'test-key');

    const list = await neff.get('/reviews', t);
    const google = list.body.data.filter((r) => r.source === 'google');
    assert.equal(google.length, 2);
    assert.equal(list.body.data[0].authorName, 'Pat Smith', 'newest first across both sources');
    assert.ok(google.every((r) => r.id < 0 && r.customer === null));
    assert.ok(list.body.data.some((r) => r.source === 'app'));

    const sum = await neff.get('/reviews/summary', t);
    assert.equal(sum.body.data.google.rating, 4.8);
    assert.equal(sum.body.data.google.writeReviewUrl, `https://search.google.com/local/writereview?placeid=${PLACE}`);
    assert.equal(sum.body.data.app.reviewCount, 1);

    // Cached: a second read doesn't call Google again.
    const n = calls.length;
    const again = await neff.get('/reviews', t);
    assert.equal(again.status, 200);
    assert.equal(again.body.data.filter((r) => r.source === 'google').length, 2);
    assert.equal(calls.length, n);

    // Concurrent cold reads share one Google call.
    require('../v1/google-reviews')._cache.clear();
    const m0 = calls.length;
    await Promise.all([neff.get('/reviews', t), neff.get('/reviews/summary', t)]);
    assert.equal(calls.length, m0 + 1);

    // Other companies don't see Neff's Google reviews.
    const m = await api('muskingum').get('/reviews', t);
    assert.ok(m.body.data.every((r) => r.source === 'app'));

    // Google being down never breaks the tab.
    require('../v1/google-reviews')._cache.clear();
    global.fetch = async (url, init) => (String(url).startsWith('https://places.googleapis.com/') ? new Response('{}', { status: 500 }) : realFetch(url, init));
    const down = await neff.get('/reviews', t);
    assert.equal(down.status, 200);
    assert.ok(down.body.data.every((r) => r.source === 'app'));

    const unlink = await neff.put('/admin/reviews/google', S.admin).send({ clear: true });
    assert.equal(unlink.body.data.placeId, null);

    // Unlinked on purpose: never re-linked automatically.
    global.fetch = googleMock;
    const gr = require('../v1/google-reviews');
    gr._cache.clear(); gr._autoTried.clear();
    const off = await neff.get('/reviews', t);
    assert.ok(off.body.data.every((r) => r.source === 'app'));

    // Never linked: the listing is found by phone and linked on first use.
    await pool.query("UPDATE app.companies SET google_place_id = NULL WHERE key = 'neff'");
    const auto = await neff.get('/reviews', t);
    assert.equal(auto.body.data.filter((r) => r.source === 'google').length, 2);
    const saved = await pool.query("SELECT google_place_id FROM app.companies WHERE key = 'neff'");
    assert.equal(saved.rows[0].google_place_id, PLACE);
  } finally {
    global.fetch = realFetch;
    delete process.env.GOOGLE_PLACES_API_KEY;
  }
});
