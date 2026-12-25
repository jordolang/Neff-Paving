'use strict';

/**
 * Cross-cutting services: notifications (+ push fan-out), uploads, field encryption,
 * Google ID-token verification, audit log, and job access rules.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { q, one, badRequest, notFound, forbidden, ApiError } = require('./http');

// ── Notifications ─────────────────────────────────────────────────────────
/**
 * Push delivery. iPhones are sent to directly through Apple Push Notification service when
 * APNS_PRIVATE_KEY (the .p8 file's text) and APNS_KEY_ID are set. APNS_TEAM_ID and
 * APNS_BUNDLE_ID default to the Neff app's. Tokens Apple reports as dead are removed.
 * Other devices (and iPhones, when APNs isn't configured) go to PUSH_WEBHOOK_URL if that is
 * set, e.g. an FCM relay. With neither, notifications are stored in-app only.
 */
const http2 = require('http2');

const APNS_HOSTS = { production: 'https://api.push.apple.com', sandbox: 'https://api.sandbox.push.apple.com' };

function apnsConfigured() {
  return !!(process.env.APNS_PRIVATE_KEY && process.env.APNS_KEY_ID);
}

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

let apnsJwt = null; // { token, at }
/** Provider token: an ES256 JWT, reused for up to 50 minutes (Apple allows 20–60). */
function apnsToken(now = Date.now()) {
  if (apnsJwt && now - apnsJwt.at < 50 * 60 * 1000) return apnsJwt.token;
  // Vercel env values sometimes arrive with literal "\n" instead of line breaks.
  const pem = process.env.APNS_PRIVATE_KEY.replace(/\\n/g, '\n').trim();
  const header = b64url(JSON.stringify({ alg: 'ES256', kid: process.env.APNS_KEY_ID.trim() }));
  const claims = b64url(JSON.stringify({ iss: (process.env.APNS_TEAM_ID || 'RW6WZGVLVL').trim(), iat: Math.floor(now / 1000) }));
  const sig = crypto.sign('sha256', Buffer.from(`${header}.${claims}`), { key: pem, dsaEncoding: 'ieee-p1363' });
  apnsJwt = { token: `${header}.${claims}.${b64url(sig)}`, at: now };
  return apnsJwt.token;
}

/** Default transport: one HTTP/2 POST to Apple. Resolves { status, reason }. */
function apnsRequest(host, deviceToken, headers, body) {
  return new Promise((resolve) => {
    let client;
    try { client = http2.connect(host); } catch (e) { resolve({ status: 0, reason: e.message }); return; }
    let req = null; let settled = false;
    const done = (out, abort = false) => {
      if (settled) return;
      settled = true;
      // A stalled or failed request is cancelled and its session destroyed, not closed gracefully.
      if (abort) { try { req?.close(http2.constants.NGHTTP2_CANCEL); } catch { /* gone */ } client.destroy(); }
      else { try { client.close(); } catch { /* already closed */ } }
      resolve(out);
    };
    client.on('error', (e) => done({ status: 0, reason: e.message }, true));
    client.setTimeout(10000, () => done({ status: 0, reason: 'timeout' }, true));
    req = client.request({ ':method': 'POST', ':path': `/3/device/${deviceToken}`, ...headers });
    let status = 0; let data = '';
    req.on('response', (h) => { status = h[':status']; });
    req.setEncoding('utf8');
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
      let reason = '';
      try { reason = data ? JSON.parse(data).reason || '' : ''; } catch { reason = data.slice(0, 100); }
      done({ status, reason });
    });
    req.on('error', (e) => done({ status: 0, reason: e.message }, true));
    req.end(body);
  });
}
let apnsTransport = apnsRequest;
/** Tests swap the transport; returns the previous one. */
function setApnsTransport(fn) { const prev = apnsTransport; apnsTransport = fn || apnsRequest; return prev; }

/** Bundle id per company app (mobile/ios/project.yml); a token only accepts its own app's topic. */
const APNS_TOPICS = { neff: 'com.neffpaving.app', muskingum: 'com.muskingummaterials.app', austin: 'com.austintrucking.app' };
const apnsTopic = (app) => (!app || app === 'neff') && process.env.APNS_BUNDLE_ID
  ? process.env.APNS_BUNDLE_ID
  : (Object.hasOwn(APNS_TOPICS, app || 'neff') ? APNS_TOPICS[app || 'neff'] : APNS_TOPICS.neff);

const APNS_MAX_BYTES = 4096;
/** The alert JSON, with title and body trimmed until it fits Apple's 4 KB payload limit. */
function apnsBody(payload) {
  const build = (title, body) => JSON.stringify({
    aps: { alert: { title, body }, sound: 'default' },
    type: payload.type, ...(payload.data || {}),
  });
  let title = String(payload.title || '').slice(0, 200);
  let body = String(payload.body || '');
  let json = build(title, body);
  while (Buffer.byteLength(json) > APNS_MAX_BYTES && body.length) {
    body = body.slice(0, Math.max(0, Math.floor(body.length * 0.8) - 1)) + (body.length > 1 ? '…' : '');
    if (body === '…') body = '';
    json = build(title, body);
  }
  if (Buffer.byteLength(json) > APNS_MAX_BYTES) json = build(title.slice(0, 60), '');
  return json;
}

async function sendApns(devices, payload) {
  const body = apnsBody(payload);
  const base = {
    authorization: `bearer ${apnsToken()}`,
    'apns-push-type': 'alert', 'apns-priority': '10',
    'content-type': 'application/json',
  };
  const startedAt = new Date();
  const dead = [];
  await Promise.all(devices.map(async (d) => {
    const headers = { ...base, 'apns-topic': apnsTopic(d.app) };
    // TestFlight and App Store builds use production; Xcode installs use the sandbox. A token
    // the production host rejects as a bad token is retried once on the sandbox.
    let out = await apnsTransport(APNS_HOSTS.production, d.token, headers, body);
    if (out.status === 400 && out.reason === 'BadDeviceToken') out = await apnsTransport(APNS_HOSTS.sandbox, d.token, headers, body);
    if (out.status === 200) return;
    if (out.status === 410 || (out.status === 400 && out.reason === 'BadDeviceToken')) dead.push(d.token);
    else console.error('APNs push failed:', out.status, out.reason);
  }));
  // Only rows not re-registered while the push was in flight.
  if (dead.length) await q('DELETE FROM app.devices WHERE token = ANY($1) AND updated_at <= $2', [dead, startedAt]).catch(() => {});
}

async function sendPush(userIds, payload) {
  if (!userIds.length) return;
  const url = process.env.PUSH_WEBHOOK_URL;
  const apns = apnsConfigured();
  if (!url && !apns) return;
  const devices = await q('SELECT user_id, token, platform, app FROM app.devices WHERE user_id = ANY($1)', [userIds]);
  if (!devices.length) return;
  const ios = apns ? devices.filter((d) => d.platform === 'ios') : [];
  let rest = apns ? devices.filter((d) => d.platform !== 'ios') : devices;
  if (ios.length) {
    try { await sendApns(ios, payload); } catch (e) {
      // E.g. a malformed APNS_PRIVATE_KEY: fall back to the relay rather than drop the push.
      console.error('APNs push failed:', e.message);
      rest = devices;
    }
  }
  if (url && rest.length) {
    try {
      await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.PUSH_WEBHOOK_SECRET || ''}` },
        body: JSON.stringify({ devices: rest, notification: payload }),
      });
    } catch (e) {
      console.error('push relay failed:', e.message);
    }
  }
}

async function notify(companyId, userIds, { type, title, body = '', data = {} }) {
  const ids = [...new Set(userIds.filter(Boolean))];
  if (!ids.length) return;
  await q(
    `INSERT INTO app.notifications (company_id, user_id, type, title, body, data)
     SELECT $1, uid, $3, $4, $5, $6 FROM unnest($2::int[]) AS uid`,
    [companyId, ids, type, title, body, data],
  );
  await sendPush(ids, { type, title, body, data });
}

/** User ids holding any of the given roles in a company. */
async function usersWithRoles(companyId, roleKeys) {
  const rows = await q(
    `SELECT m.user_id FROM app.memberships m JOIN app.users u ON u.id = m.user_id
     WHERE m.company_id = $1 AND m.role = ANY($2) AND u.is_active AND m.closed_at IS NULL`,
    [companyId, roleKeys],
  );
  return rows.map((r) => r.user_id);
}

const adminIds = (companyId) => usersWithRoles(companyId, ['super_admin', 'admin']);

async function audit(req, action, target, targetId, detail = {}) {
  await q(
    'INSERT INTO app.audit_log (company_id, actor_id, action, target, target_id, detail) VALUES ($1,$2,$3,$4,$5,$6)',
    [req.company?.id || null, req.auth?.user.id || null, action, target, targetId, detail],
  );
}

// ── Uploads ────────────────────────────────────────────────────────────────
// On Vercel the deployment filesystem is read-only (only /tmp is writable), and multer's
// diskStorage mkdirs its destination as soon as it is constructed, so a path under the
// deployment crashed every request at import time. Default to /tmp there.
const UPLOAD_DIR = path.resolve(process.env.UPLOAD_DIR
  || (process.env.VERCEL ? path.join(require('os').tmpdir(), 'uploads') : path.join(__dirname, '..', 'uploads')));
// Serverless filesystems are read-only; there uploads go to Supabase Storage instead.
try { fs.mkdirSync(UPLOAD_DIR, { recursive: true }); } catch (e) { if (!process.env.VERCEL) throw e; }

const MEDIA_TYPES = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/heic': '.heic', 'image/heif': '.heif',
  'image/webp': '.webp', 'image/gif': '.gif',
  'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/3gpp': '.3gp', 'video/webm': '.webm',
};

/** Headers for serving uploads: never sniff, never run as a document. */
function uploadHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
}

const fileFilter = (req, file, cb) => {
  if (Object.prototype.hasOwnProperty.call(MEDIA_TYPES, file.mimetype)) return cb(null, true);
  cb(badRequest('Only photos and videos can be uploaded'));
};
// The stored name comes from an allow-list keyed by MIME type, never from the client's
// filename, so an upload can't be served back as HTML/SVG/JS.
const storedName = (file) => `${Date.now()}-${crypto.randomBytes(8).toString('hex')}${MEDIA_TYPES[file.mimetype]}`;

/**
 * Object storage. With SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY set (hosted / serverless),
 * uploads go to the public Supabase Storage bucket MEDIA_BUCKET; otherwise to UPLOAD_DIR on disk.
 */
const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const BUCKET = process.env.MEDIA_BUCKET || 'media';
const useSupabase = !!(SUPABASE_URL && SUPABASE_KEY);

let bucketReady = null;
function ensureBucket() {
  bucketReady ??= fetch(`${SUPABASE_URL}/storage/v1/bucket`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${SUPABASE_KEY}`, apikey: SUPABASE_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: BUCKET, name: BUCKET, public: true, allowed_mime_types: Object.keys(MEDIA_TYPES) }),
  }).then(async (r) => {
    // 409 / "already exists" is fine.
    if (!r.ok && r.status !== 409 && !/exist/i.test(await r.text())) throw new Error(`bucket setup failed (${r.status})`);
  }).catch((e) => { bucketReady = null; throw e; });
  return bucketReady;
}

async function putObject(file) {
  await ensureBucket();
  const name = storedName(file);
  const r = await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET}/${name}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${SUPABASE_KEY}`, apikey: SUPABASE_KEY,
      'Content-Type': file.mimetype, 'cache-control': '604800', 'x-upsert': 'false',
    },
    body: file.buffer,
  });
  if (!r.ok) throw new Error(`storage upload failed (${r.status})`);
  file.filename = name;
  file.storedUrl = `${SUPABASE_URL}/storage/v1/object/public/${BUCKET}/${name}`;
  file.buffer = null;
}

let diskUploader = null;
const diskUpload = () => diskUploader ??= multer({
  storage: multer.diskStorage({ destination: UPLOAD_DIR, filename: (req, file, cb) => cb(null, storedName(file)) }),
  limits: { fileSize: 200 * 1024 * 1024 },
  fileFilter,
});
const memoryUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 200 * 1024 * 1024 }, fileFilter });

/** Drop-in for multer: `upload.single('file')` returns the middleware(s) for the active backend. */
const upload = {
  single(field) {
    if (!useSupabase) {
      // A serverless instance's temp dir is not durable: refuse rather than lose the file.
      if (process.env.VERCEL) {
        return (req, res, next) => next(new ApiError(503, 'server_error',
          'Photo and video storage is not set up yet. Please try again later.'));
      }
      // Built on first upload, so a folder problem can't stop the server from starting.
      return (req, res, next) => {
        let mw;
        try { mw = diskUpload().single(field); } catch (e) { return next(e); }
        return mw(req, res, next);
      };
    }
    return [memoryUpload.single(field), (req, res, next) => {
      if (!req.file) return next();
      putObject(req.file).then(() => next(), next);
    }];
  },
};

const uploadedPath = (file) => file.storedUrl || `/uploads/${file.filename}`;

/**
 * Store an image that arrived as bytes rather than a multipart upload (the website estimate
 * form's map screenshot) where uploads go, and return its stored path.
 */
async function storeImage(buffer, mimetype) {
  if (!['image/jpeg', 'image/png'].includes(mimetype)) throw badRequest('Only JPEG or PNG images can be stored');
  const file = { buffer, mimetype };
  if (useSupabase) {
    await putObject(file);
  } else {
    if (process.env.VERCEL) throw new ApiError(503, 'server_error', 'Photo storage is not set up yet.');
    file.filename = storedName(file);
    // New file only (wx), readable by this server alone: never overwrite or expose another upload.
    await fs.promises.writeFile(path.join(UPLOAD_DIR, file.filename), buffer, { flag: 'wx', mode: 0o600 });
  }
  return uploadedPath(file);
}
const mediaKind = (file) => (file.mimetype.startsWith('video/') ? 'video' : 'photo');

// ── Field encryption (bank numbers) ────────────────────────────────────────
function encKey() {
  const k = process.env.DATA_ENCRYPTION_KEY;
  if (!k) throw new Error('DATA_ENCRYPTION_KEY not configured (32-byte hex or base64)');
  const buf = /^[0-9a-f]{64}$/i.test(k) ? Buffer.from(k, 'hex') : Buffer.from(k, 'base64');
  if (buf.length !== 32) throw new Error('DATA_ENCRYPTION_KEY must decode to 32 bytes');
  return buf;
}
function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
  const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return `v1:${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${ct.toString('base64')}`;
}
function decrypt(blob) {
  const [, iv, tag, ct] = blob.split(':');
  const d = crypto.createDecipheriv('aes-256-gcm', encKey(), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8');
}

// ── Google sign-in ─────────────────────────────────────────────────────────
let googleVerifier = async (idToken) => {
  const { OAuth2Client } = require('google-auth-library');
  const audience = (process.env.GOOGLE_CLIENT_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!audience.length) throw new Error('GOOGLE_CLIENT_IDS not configured');
  const ticket = await new OAuth2Client().verifyIdToken({ idToken, audience });
  return ticket.getPayload();
};
const verifyGoogle = (t) => googleVerifier(t);
/** Test hook. */
const setGoogleVerifier = (fn) => { googleVerifier = fn; };

// ── Job access ─────────────────────────────────────────────────────────────
/** Predicate (alias m): media not attached to an internal-only status update. */
const CUSTOMER_VISIBLE_MEDIA = `NOT EXISTS (SELECT 1 FROM app.status_updates su
  WHERE su.id = m.status_update_id AND NOT su.visible_to_customer)`;

const JOB_SELECT = `
  SELECT j.*, TRIM(cu.first_name || ' ' || cu.last_name) AS customer_name,
         cu.phone AS customer_phone, cu.email AS customer_email, cr.name AS crew_name,
         (SELECT url FROM app.media m WHERE m.job_id = j.id AND m.kind = 'photo' AND ${CUSTOMER_VISIBLE_MEDIA}
          ORDER BY m.created_at DESC LIMIT 1) AS cover_photo_url
  FROM app.jobs j
  LEFT JOIN app.users cu ON cu.id = j.customer_id
  LEFT JOIN app.crews cr ON cr.id = j.crew_id`;

/** SQL predicate (on alias j) limiting jobs to those assigned to user $N. */
const assignedPredicate = (n) => `(
  j.crew_id IN (SELECT crew_id FROM app.crew_members WHERE user_id = $${n}
                UNION SELECT id FROM app.crews WHERE lead_id = $${n})
  OR j.id IN (SELECT job_id FROM app.schedule_entries WHERE user_id = $${n} AND job_id IS NOT NULL))`;

/**
 * Load a job the caller may see through the internal (non-portal) API. Customers must
 * use /portal/jobs. Throws 404 rather than 403 so ids don't leak across tenants.
 */
async function loadInternalJob(req, id) {
  const { auth, company } = req;
  if (auth.can('jobs.view_all')) {
    const j = await one(`${JOB_SELECT} WHERE j.id = $1 AND j.company_id = $2`, [id, company.id]);
    if (!j) throw notFound('Job not found');
    return j;
  }
  if (auth.can('jobs.view_assigned')) {
    const j = await one(
      `${JOB_SELECT} WHERE j.id = $1 AND j.company_id = $2 AND ${assignedPredicate(3)}`,
      [id, company.id, auth.user.id],
    );
    if (!j) throw notFound('Job not found');
    return j;
  }
  throw forbidden();
}

async function loadCustomerJob(req, id) {
  const j = await one(
    `${JOB_SELECT} WHERE j.id = $1 AND j.company_id = $2 AND j.customer_id = $3`,
    [id, req.company.id, req.auth.user.id],
  );
  if (!j) throw notFound('Job not found');
  return j;
}

// ── Email (Resend) ─────────────────────────────────────────────────────────
/**
 * Sends one email through Resend, the relay the website forms use. Needs RESEND_API_KEY and
 * FORM_FROM_EMAIL (an address on a domain verified in that Resend account). Returns false,
 * without throwing, when email is not configured or the send fails.
 */
let emailSender = async (payload) => {
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10000),
  });
  if (!r.ok) throw new Error(`resend ${r.status}: ${(await r.text().catch(() => '')).slice(0, 200)}`);
  return true;
};
const emailConfigured = () => !!(process.env.RESEND_API_KEY && process.env.FORM_FROM_EMAIL);
async function sendEmail({ to, subject, text, replyTo }) {
  if (!emailConfigured()) return false;
  try {
    return await emailSender({ from: process.env.FORM_FROM_EMAIL, to, subject, text, ...(replyTo ? { reply_to: replyTo } : {}) });
  } catch (e) {
    console.error('email send failed:', e.message);
    return false;
  }
}
/** Test hook: swaps the sender and returns the previous one so it can be restored. */
const setEmailSender = (fn) => { const prev = emailSender; emailSender = fn; return prev; };

module.exports = {
  notify, usersWithRoles, adminIds, audit, upload, uploadedPath, storeImage, mediaKind, UPLOAD_DIR, uploadHeaders, MEDIA_TYPES,
  encrypt, decrypt, verifyGoogle, setGoogleVerifier, JOB_SELECT, assignedPredicate,
  loadInternalJob, loadCustomerJob, CUSTOMER_VISIBLE_MEDIA, sendEmail, emailConfigured, setEmailSender,
  sendPush, setApnsTransport, apnsBody,
};
