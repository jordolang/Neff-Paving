'use strict';

/**
 * /inbound — server-to-server hooks from the company website.
 *
 * POST /inbound/website-form copies every neffpaving.com form into the app's Messages, so
 * the office sees it there as well as in its email inbox:
 *   - contact and estimate forms become a conversation with the visitor (estimates also
 *     file an estimate request), which the office can answer from the app;
 *   - job applications and data deletion requests become staff-only threads: the applicant
 *     or requester gets no account and is answered by email. The website's /api/send-form calls it after emailing
 * the office. It is authenticated by a shared secret (WEBSITE_FORM_SECRET, sent as
 * X-Inbound-Secret) and answers 404 when that secret is not configured.
 */

const crypto = require('crypto');
const express = require('express');
const H = require('../http');
const S = require('../serialize');
const C = require('../context');
const svc = require('../services');

const { wrap, ok, q, one, badRequest, ApiError } = H;
const r = express.Router();

const MAX_LEN = 5000;
const clean = (v, max = MAX_LEN) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim().slice(0, max) : '');

/** Linear-time email shape check (no backtracking regex on outside input). */
function isEmail(v) {
  if (typeof v !== 'string' || v.length > 254 || /\s/.test(v)) return false;
  const parts = v.split('@');
  if (parts.length !== 2 || !parts[0]) return false;
  const dot = parts[1].lastIndexOf('.');
  return dot > 0 && dot < parts[1].length - 1;
}

function checkSecret(req) {
  const secret = process.env.WEBSITE_FORM_SECRET || '';
  if (!secret) throw new ApiError(404, 'not_found', 'Not found');
  const given = String(req.get('X-Inbound-Secret') || '');
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(secret).digest();
  if (!given || !crypto.timingSafeEqual(a, b)) throw new ApiError(401, 'unauthorized', 'Invalid secret');
}

function splitName(name) {
  const parts = name.split(/\s+/).filter(Boolean);
  if (!parts.length) return ['', ''];
  return [parts[0].slice(0, 100), parts.slice(1).join(' ').slice(0, 100)];
}

/** Find the customer by email, or create a passwordless account they can claim later. */
async function customerFor(company, { email, name, phone }, client) {
  let user = await one('SELECT * FROM app.users WHERE lower(email) = lower($1)', [email], client);
  if (!user) {
    const [first, last] = splitName(name);
    user = await one(
      `INSERT INTO app.users (email, first_name, last_name, phone) VALUES ($1, $2, $3, $4)
       ON CONFLICT ((lower(email))) DO UPDATE SET email = app.users.email RETURNING *`,
      [email.toLowerCase(), first, last, phone || null], client,
    );
  }
  // An existing account's profile is never changed: the website can't prove the visitor owns
  // that email. The phone they typed is still in the message body.
  await q(
    `INSERT INTO app.memberships (user_id, company_id, role) VALUES ($1, $2, 'customer')
     ON CONFLICT (user_id, company_id) DO NOTHING`, [user.id, company.id], client,
  );
  return user;
}

const FORM_KINDS = {
  contact: { subject: 'Website contact form', staffRoles: ['super_admin', 'admin', 'office_staff'] },
  estimate: { subject: 'Website estimate request', staffRoles: ['super_admin', 'admin', 'office_staff', 'estimator'] },
  careers: { subject: 'Job application', staffRoles: ['super_admin', 'admin', 'office_staff'], internal: true },
  'delete-my-data': { subject: 'Data deletion request', staffRoles: ['super_admin', 'admin'], internal: true },
};

const yesNo = (v) => clean(v, 40);

// ── The estimate form's map ──────────────────────────────────────────────
const MAX_OUTLINE_POINTS = 200;
// The API's JSON body limit is 2 MB; base64 inflates by 4/3.
const MAX_MAP_IMAGE_BYTES = 1400 * 1024;

const lat = (v) => { const n = Number(v); return Number.isFinite(n) && n >= -90 && n <= 90 ? n : null; };
const lng = (v) => { const n = Number(v); return Number.isFinite(n) && n >= -180 && n <= 180 ? n : null; };
const round6 = (n) => Math.round(n * 1e6) / 1e6;

/** Arrays and objects may arrive as JSON text (form fields) or as JSON values. */
function jsonish(v) {
  if (typeof v !== 'string') return v;
  if (v.length > 20000) return null;
  try { return JSON.parse(v); } catch { return null; }
}

/** The outlined area's corners as [[lat, lng], ...], or [] when none or malformed. */
function parseOutline(v) {
  const pts = jsonish(v);
  if (!Array.isArray(pts) || pts.length < 3 || pts.length > MAX_OUTLINE_POINTS) return [];
  const out = [];
  for (const p of pts) {
    const a = Array.isArray(p) ? lat(p[0]) : p && typeof p === 'object' ? lat(p.lat) : null;
    const b = Array.isArray(p) ? lng(p[1]) : p && typeof p === 'object' ? lng(p.lng ?? p.lon) : null;
    if (a === null || b === null) return [];
    out.push([round6(a), round6(b)]);
  }
  return out;
}

/** Where the map was looking ({lat, lng}), from an object or "lat,lng". */
function parseCenter(v) {
  let c = jsonish(v);
  if (typeof v === 'string' && c === null) c = v.split(',');
  const a = Array.isArray(c) ? lat(c[0]) : c && typeof c === 'object' ? lat(c.lat) : null;
  const b = Array.isArray(c) ? lng(c[1]) : c && typeof c === 'object' ? lng(c.lng ?? c.lon) : null;
  return a === null || b === null ? null : { lat: round6(a), lng: round6(b) };
}

function parseSiteMap(b) {
  const outline = parseOutline(b.map_outline);
  const center = parseCenter(b.map_center);
  if (!outline.length && !center) return null;
  return { ...(center ? { center } : {}), outline };
}

/** The map screenshot: a JPEG or PNG data URL, checked by its leading bytes, not its label. */
function parseMapImage(v) {
  if (typeof v !== 'string') return null;
  const m = /^data:image\/(jpeg|png);base64,([A-Za-z0-9+/=]+)$/.exec(v.length <= MAX_MAP_IMAGE_BYTES * 1.4 ? v : '');
  if (!m) return null;
  const buffer = Buffer.from(m[2], 'base64');
  if (!buffer.length || buffer.length > MAX_MAP_IMAGE_BYTES) return null;
  const isJpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const isPng = buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (isJpeg) return { buffer, mimetype: 'image/jpeg' };
  if (isPng) return { buffer, mimetype: 'image/png' };
  return null;
}

/**
 * What the app copy shows, per form. Job applications leave out the date of birth and the
 * street address: those stay in the office email (with the resume), not on every staff phone.
 */
const FACTS = {
  contact: (b) => [['Phone', clean(b.phone, 32)], ['Email', clean(b.email, 254)]],
  estimate: (b) => [
    ['Phone', clean(b.phone, 32)],
    ['Email', clean(b.email, 254)],
    ['Project type', clean(b.project_type, 100)],
    ['Address', clean(b.address, 300)],
    ['Measured area', clean(b.area_sqft, 20) && `${clean(b.area_sqft, 20)} sq ft`],
    ['Map', (S.siteMap(parseSiteMap(b)) || {}).mapsUrl],
    ['Map screenshot', parseMapImage(b.map_image) ? 'on the estimate request' : ''],
  ],
  careers: (b) => [
    ['Position', clean(b.position, 100)],
    ['Phone', clean(b.phone, 32)],
    ['Email', clean(b.email, 254)],
    ['City', [clean(b.city, 80), clean(b.state, 2)].filter(Boolean).join(', ')],
    ['Earliest start', clean(b.earliest_start_date, 20)],
    ['Years of experience', clean(b.years_of_experience, 40)],
    ['Equipment', clean(b.equipment_experience, 300)],
    ['CDL', yesNo(b.cdl)],
    ['Valid driver\'s license', yesNo(b.valid_drivers_license)],
    ['Reliable transportation', yesNo(b.reliable_transportation)],
    ['Full time Mon–Fri', yesNo(b.available_full_time_mon_fri)],
    ['Authorized to work in the US', yesNo(b.authorized_to_work_us)],
    ['Can perform the essential functions', yesNo(b.able_to_perform_essential_functions)],
    ['Worked here before', [yesNo(b.previously_employed_here), clean(b.previous_employment_details, 300)].filter(Boolean).join(': ')],
    ['Friends or relatives here', [yesNo(b.friends_or_relatives_here), clean(b.friend_or_relative_name, 120)].filter(Boolean).join(': ')],
    ['Schedule conflicts', clean(b.schedule_conflicts, 500)],
  ],
  'delete-my-data': (b) => [
    ['Request', clean(b.request_type, 100)],
    ['Phone', clean(b.phone, 32)],
    ['Email', clean(b.email, 254)],
  ],
};

const MAIN_TEXT = { contact: 'message', estimate: 'notes', careers: 'experience', 'delete-my-data': 'details' };
const FOOTER = {
  contact: 'Sent from the contact form on the website.',
  estimate: 'Sent from the estimate form on the website.',
  careers: 'Sent from the careers page on the website. The full application, with any resume, is in the office email. Reply to the applicant by email.',
  'delete-my-data': 'Sent from the data deletion page on the website. Reply to the requester by email.',
};

function messageBody(kind, b) {
  const lines = [];
  const main = clean(b[MAIN_TEXT[kind]]);
  if (main) lines.push(main, '');
  const factsFor = Object.hasOwn(FACTS, kind) ? FACTS[kind] : null;
  if (typeof factsFor !== 'function') throw badRequest('Unknown form');
  const facts = factsFor(b).filter(([, v]) => v);
  lines.push(...facts.map(([k, v]) => `${k}: ${v}`));
  lines.push('', FOOTER[kind]);
  return lines.join('\n').trim();
}

r.post('/website-form', wrap(async (req, res) => {
  checkSecret(req);
  // The secret belongs to one company's website; it can't be replayed against another tenant.
  if (req.company.key !== (process.env.WEBSITE_FORM_COMPANY || 'neff')) throw new ApiError(403, 'forbidden', 'Not allowed for this company');
  const b = req.body || {};
  // Own keys only, so names like "constructor" or "__proto__" are refused.
  const kind = typeof b.form === 'string' && Object.hasOwn(FORM_KINDS, b.form) ? b.form : null;
  if (!kind) throw badRequest(`form must be one of: ${Object.keys(FORM_KINDS).join(', ')}`);
  const email = clean(b.email, 254).toLowerCase();
  const name = clean(b.name, 120);
  if (!isEmail(email)) throw badRequest('A valid email is required');
  if (!name) throw badRequest('A name is required');
  const phone = clean(b.phone, 32);
  const company = req.company;
  const staff = await svc.usersWithRoles(company.id, FORM_KINDS[kind].staffRoles);

  const { internal } = FORM_KINDS[kind];
  const siteMap = kind === 'estimate' ? parseSiteMap(b) : null;
  const mapImage = kind === 'estimate' ? parseMapImage(b.map_image) : null;

  const out = await H.tx(async (c) => {
    // Applicants and deletion requesters get no account: their thread is staff-only.
    const user = internal ? null : await customerFor(company, { email, name, phone }, c);
    const userId = user ? user.id : null;
    const body = messageBody(kind, b);
    // Serialize identical submissions so two racing copies can't both pass the duplicate check.
    await q('SELECT pg_advisory_xact_lock(hashtext($1))', [`website-form:${company.id}:${email}:${body}`], c);
    // A resent or double-submitted form (same visitor, same text, within 10 minutes) returns the
    // first thread instead of filing a duplicate inquiry.
    const dup = await one(
      `SELECT t.id FROM app.threads t JOIN app.messages m ON m.thread_id = t.id
       WHERE t.company_id = $1 AND t.source = 'website' AND t.created_by IS NOT DISTINCT FROM $2 AND m.body = $3
         AND t.updated_at > now() - interval '10 minutes' LIMIT 1`, [company.id, userId, body], c,
    );
    if (dup) return { userId, threadId: dup.id, estimateId: null, subject: null, duplicate: true };
    let estimateId = null;
    if (kind === 'estimate') {
      const sq = Number(clean(b.area_sqft, 20));
      const est = await one(
        `INSERT INTO app.estimates (company_id, customer_id, service_type, description, service_address, square_feet, notes, site_map)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [company.id, userId, clean(b.project_type, 100) || 'Estimate request', clean(b.notes),
          S.address({ line1: clean(b.address, 200) }), Number.isFinite(sq) && sq > 0 && sq < 1e9 ? sq.toFixed(2) : null,
          'Requested on the website estimate form', siteMap], c,
      );
      estimateId = est.id;
    }
    const position = kind === 'careers' ? clean(b.position, 100) : '';
    const subject = `${FORM_KINDS[kind].subject}${position ? ` (${position})` : ''}: ${name}`.slice(0, 200);
    const t = await one(
      `INSERT INTO app.threads (company_id, subject, created_by, source) VALUES ($1, $2, $3, 'website') RETURNING id`,
      [company.id, subject, userId], c,
    );
    await q(
      `INSERT INTO app.thread_participants (thread_id, user_id, last_read_at)
       SELECT $1, uid, CASE WHEN uid = $3 THEN now() END FROM unnest($2::int[]) uid ON CONFLICT DO NOTHING`,
      [t.id, [...new Set([userId, ...staff].filter(Boolean))], userId], c,
    );
    await q('INSERT INTO app.messages (thread_id, sender_id, body) VALUES ($1, $2, $3)', [t.id, userId, body], c);
    return { userId, threadId: t.id, estimateId, subject };
  });

  if (out.duplicate) return ok(res, { threadId: out.threadId, estimateId: null, customerId: out.userId, duplicate: true });
  // The screenshot of the outlined area goes on the estimate request with the visitor's photos.
  // Storage is outside the transaction: a storage outage must not lose the inquiry itself.
  if (out.estimateId && mapImage) {
    try {
      const url = await svc.storeImage(mapImage.buffer, mapImage.mimetype);
      const at = S.siteMap(siteMap);
      await q(
        `INSERT INTO app.media (company_id, estimate_id, kind, url, caption, uploaded_by, latitude, longitude)
         VALUES ($1, $2, 'photo', $3, $4, $5, $6, $7)`,
        [company.id, out.estimateId, url, 'Area outlined on the website map', out.userId, at ? at.latitude : null, at ? at.longitude : null],
      );
    } catch (e) {
      console.error('[inbound] map screenshot not stored:', e.message);
    }
  }
  // The inquiry is saved; a failed notification or audit write must not report it as lost.
  try {
    const recipients = staff.filter((id) => id !== out.userId);
    await svc.notify(company.id, recipients, {
      type: 'message', title: internal ? `Website: ${FORM_KINDS[kind].subject}` : `Website: ${name}`, body: out.subject, data: { threadId: out.threadId },
    });
    if (out.estimateId) {
      await svc.notify(company.id, recipients, {
        type: 'estimate', title: 'New estimate request', body: `${name} (website)`, data: { estimateId: out.estimateId },
      });
    }
    await svc.audit(req, 'inbound.website_form', 'thread', out.threadId, { form: kind, estimateId: out.estimateId });
  } catch (e) {
    console.error('[inbound] post-save notify/audit failed:', e.message);
  }
  ok(res, { threadId: out.threadId, estimateId: out.estimateId, customerId: out.userId }, 201);
}));

module.exports = { router: r, messageBody, parseSiteMap, parseMapImage };
