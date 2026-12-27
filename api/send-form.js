/**
 * POST /api/send-form — emails a website form submission to the office.
 *
 * Replaces FormSubmit, which bound its activation to the form's origin: the
 * neffpaving.co -> neffpaving.com move silently broke every form on the site
 * for two days, and re-activating it depended on a third party's emailed link.
 * This endpoint owns delivery instead, via Resend's REST API.
 *
 * The form pages stay static — they POST JSON here, and only this function
 * holds the API key. Dependency-free CommonJS (Node 18+ global fetch), matching
 * the other function in this directory.
 */

const spam = require('./_lib/spam');

const RESEND_ENDPOINT = 'https://api.resend.com/emails';
const SEND_TIMEOUT_MS = 10000;

/**
 * Sender must be on a domain verified with Resend — not where replies go.
 * Overridable so delivery can start on Resend's shared sender (which only
 * reaches the account owner's own address) before neffpaving.com DNS is
 * verified, without a code change.
 */
const FROM = process.env.FORM_FROM_EMAIL || 'Neff Paving Website <forms@neffpaving.com>';
const TO = process.env.FORM_TO_EMAIL || 'neffpavingzanesville@gmail.com';

// Every form on the site, so an unknown `form` value can't be used to send
// arbitrary mail through this endpoint.
const FORMS = {
  contact: { subject: 'Website contact', label: 'Contact message', required: ['name', 'email'] },
  estimate: { subject: 'New estimate request', label: 'Estimate request', required: ['name', 'phone', 'email'] },
  careers: { subject: 'Employment application', label: 'Job application', required: ['name', 'email'] },
  'delete-my-data': { subject: 'Data deletion request', label: 'Data deletion request', required: ['name', 'email'] },
};

const MAX_FIELD_LEN = 5000;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024; // matches the careers form's own cap

// The estimate form's map: the outlined corners ([[lat, lng], ...] as JSON), where the map was
// looking ("lat,lng"), and a JPEG/PNG data URL screenshot of the outline. They are not plain
// fields: the email gets a map link and the screenshot as an attachment, the app gets all three.
const MAP_FIELDS = ['map_outline', 'map_center', 'map_image'];
const MAX_MAP_IMAGE_BYTES = 1400 * 1024; // the app API's own cap (its JSON body limit is 2 MB)
const MAX_OUTLINE_LEN = 20000;

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
  );

/** Human label for a field name: project_type -> Project type */
const labelFor = (key) =>
  key.replace(/[_-]+/g, ' ').replace(/^./, (c) => c.toUpperCase());

/**
 * Keep only submitted values worth emailing. Drops control fields, empties, and
 * anything absurdly long, and hard-caps the count so a crafted payload can't
 * inflate the message.
 */
function collectFields(body) {
  return Object.entries(body)
    .filter(([k, v]) =>
      k !== 'form' && k !== 'attachment' && !MAP_FIELDS.includes(k) && !spam.CONTROL_FIELDS.includes(k) && !k.startsWith('_') &&
      (typeof v === 'string' || typeof v === 'number') &&
      String(v).trim() !== ''
    )
    .slice(0, 40)
    .map(([k, v]) => [k, String(v).slice(0, MAX_FIELD_LEN)]);
}

function renderText(label, fields) {
  return [
    label.toUpperCase(),
    '='.repeat(label.length),
    '',
    ...fields.map(([k, v]) => `${labelFor(k)}: ${v}`),
  ].join('\n');
}

function renderHtml(label, fields) {
  const rows = fields
    .map(
      ([k, v]) =>
        `<tr><td style="padding:6px 14px 6px 0;color:#666;vertical-align:top;white-space:nowrap">${escapeHtml(
          labelFor(k)
        )}</td><td style="padding:6px 0">${escapeHtml(v).replace(/\n/g, '<br>')}</td></tr>`
    )
    .join('');
  return `<div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;font-size:15px;color:#111">
  <h2 style="margin:0 0 16px;font-size:18px">${escapeHtml(label)}</h2>
  <table style="border-collapse:collapse">${rows}</table>
</div>`;
}

const inRange = (n, max) => Number.isFinite(n) && Math.abs(n) <= max;

/** The outlined corners as [[lat, lng], ...], or [] when missing or malformed. */
function parseOutline(v) {
  if (typeof v !== 'string' || v.length > MAX_OUTLINE_LEN) return [];
  let pts;
  try { pts = JSON.parse(v); } catch { return []; }
  if (!Array.isArray(pts) || pts.length < 3 || pts.length > 200) return [];
  const ok = pts.every((p) => Array.isArray(p) && inRange(Number(p[0]), 90) && inRange(Number(p[1]), 180));
  return ok ? pts.map((p) => [Number(p[0]), Number(p[1])]) : [];
}

/** Center of the outline, else where the map was looking; null when the visitor never used it. */
function mapPoint(body) {
  const outline = parseOutline(body.map_outline);
  if (outline.length) {
    return [outline.reduce((s, p) => s + p[0], 0) / outline.length, outline.reduce((s, p) => s + p[1], 0) / outline.length];
  }
  const c = typeof body.map_center === 'string' ? body.map_center.split(',').map(Number) : [];
  return c.length === 2 && inRange(c[0], 90) && inRange(c[1], 180) ? c : null;
}

const mapsUrl = ([lat, lng]) =>
  `https://www.google.com/maps/search/?api=1&query=${lat.toFixed(6)},${lng.toFixed(6)}`;

/** The map screenshot as a Resend attachment, or null. */
function mapImageAttachment(v) {
  if (typeof v !== 'string' || v.length > MAX_MAP_IMAGE_BYTES * 1.4) return null;
  const m = /^data:image\/(jpeg|png);base64,([A-Za-z0-9+/=]+)$/.exec(v);
  if (!m) return null;
  return { filename: `property-map.${m[1] === 'png' ? 'png' : 'jpg'}`, content: m[2] };
}

/** Resend rejects an unverified or malformed attachment; validate before sending. */
function buildAttachment(attachment) {
  if (!attachment || typeof attachment !== 'object') return null;
  const { filename, content } = attachment;
  if (typeof filename !== 'string' || typeof content !== 'string' || !content) return null;
  // base64 inflates by ~4/3; check the decoded size against the form's cap
  if ((content.length * 3) / 4 > MAX_ATTACHMENT_BYTES) return null;
  return { filename: filename.slice(0, 200), content };
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }

  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey && !appInboxConfigured()) {
    // Never imply success: the page's email fallback depends on an honest failure.
    console.error('[send-form] RESEND_API_KEY is not set');
    return res.status(500).json({ ok: false, error: 'Email is not configured' });
  }

  const body = typeof req.body === 'string' ? safeParse(req.body) : req.body;
  if (!body || typeof body !== 'object') {
    return res.status(400).json({ ok: false, error: 'Invalid request body' });
  }

  const form = FORMS[body.form];
  if (!form) {
    return res.status(400).json({ ok: false, error: 'Unknown form' });
  }

  // One visitor sending over and over is a bot or a stuck page. An honest failure lets a
  // real person still reach the office through the page's email fallback.
  if (spam.rateLimited(spam.clientIp(req))) {
    console.warn('[send-form] rate limited', body.form);
    res.setHeader('Retry-After', '600');
    return res.status(429).json({ ok: false, error: 'Too many messages, please try again later' });
  }

  // Bots (honeypot filled, sent from off-site, sent faster than a person can type, random
  // names) are dropped. Report success so they don't retune.
  const screen = spam.check(req, body);
  if (screen.verdict === 'bot') {
    console.warn('[send-form] dropped bot submission', body.form, screen.reasons.join(' '));
    return res.status(200).json({ ok: true });
  }
  // A likely sales pitch still reaches the office inbox, tagged, so a real customer whose
  // message happens to read like one is never lost; it stays out of the app (no push, no
  // customer account for the sender).
  const suspect = screen.verdict === 'suspect';
  if (suspect) console.warn('[send-form] likely spam', body.form, screen.reasons.join(' '));

  const missing = form.required.filter(
    (k) => typeof body[k] !== 'string' || body[k].trim() === ''
  );
  if (missing.length) {
    return res.status(400).json({ ok: false, error: `Missing: ${missing.join(', ')}` });
  }

  const fields = collectFields(body);
  const point = body.form === 'estimate' ? mapPoint(body) : null;
  if (point) fields.push(['map', mapsUrl(point)]);
  const mapImage = body.form === 'estimate' ? mapImageAttachment(body.map_image) : null;
  if (mapImage) fields.push(['map_screenshot', `Attached (${mapImage.filename})`]);
  const name = String(body.name || '').slice(0, 120);
  const payload = {
    from: FROM,
    to: TO,
    subject: `${suspect ? '[Likely spam] ' : ''}${form.subject} — ${name}`,
    text: renderText(form.label, fields),
    html: renderHtml(form.label, fields),
  };

  // Replying to the notification should reach the customer, not the site.
  if (typeof body.email === 'string' && body.email.includes('@')) {
    payload.reply_to = body.email.slice(0, 200);
  }

  const attachment = buildAttachment(body.attachment);
  const attachments = [attachment, mapImage].filter(Boolean);
  if (attachments.length) payload.attachments = attachments;

  // Email the office first, then copy the form into the app's Messages.
  // Either delivery counts: the visitor only sees a failure when the message reached
  // neither the inbox nor the app, so the page's email fallback stays honest.
  const emailed = apiKey ? await sendEmail(apiKey, payload) : { ok: false };
  const inApp = APP_FORMS.has(body.form) && !suspect ? await forwardToApp(body) : false;

  // A job application's app copy leaves out the resume, date of birth and address, so only
  // the office email holds it whole: it must have been emailed to count as received.
  const delivered = body.form === 'careers' || suspect ? emailed.ok : (emailed.ok || inApp);
  if (delivered) {
    return res.status(200).json({ ok: true, id: emailed.id, app: inApp });
  }
  return res.status(502).json({ ok: false, error: 'Could not send the message' });
};

async function sendEmail(apiKey, payload) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
  try {
    const resend = await fetch(RESEND_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    if (!resend.ok) {
      const detail = await resend.text().catch(() => '');
      console.error('[send-form] Resend rejected the send:', resend.status, detail.slice(0, 500));
      return { ok: false };
    }

    const { id } = await resend.json().catch(() => ({}));
    return { ok: true, id };
  } catch (err) {
    console.error('[send-form] send failed:', err && err.message);
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The Neff app's API (Vercel project neff-service-api) turns these forms into Messages
 * threads the office answers from the app. Needs MOBILE_API_URL (…/api/v1) and
 * WEBSITE_FORM_SECRET, the same secret set on the API project.
 */
// Every form is copied to the app. Job applications go without the date of birth, street
// address and resume, which stay in the office email.
const APP_FORMS = new Set(['contact', 'estimate', 'careers', 'delete-my-data']);
const APP_FIELDS = [
  'form', 'name', 'email', 'phone', 'message', 'project_type', 'address', 'notes', 'area_sqft',
  'position', 'city', 'state', 'earliest_start_date', 'years_of_experience', 'experience',
  'equipment_experience', 'cdl', 'valid_drivers_license', 'reliable_transportation',
  'available_full_time_mon_fri', 'authorized_to_work_us', 'previously_employed_here',
  'previous_employment_details', 'friends_or_relatives_here', 'friend_or_relative_name',
  'schedule_conflicts', 'able_to_perform_essential_functions', 'request_type', 'details',
];

function appInboxConfigured() {
  return !!(process.env.MOBILE_API_URL && process.env.WEBSITE_FORM_SECRET);
}

async function forwardToApp(body) {
  if (!appInboxConfigured()) return false;
  const data = {};
  for (const k of APP_FIELDS) {
    if (typeof body[k] === 'string' || typeof body[k] === 'number') data[k] = String(body[k]).slice(0, MAX_FIELD_LEN);
  }
  // The map goes whole or not at all: a cut outline or image is just broken data.
  if (body.form === 'estimate') {
    if (parseOutline(body.map_outline).length) data.map_outline = body.map_outline;
    if (typeof body.map_center === 'string' && body.map_center.length <= 60) data.map_center = body.map_center;
    if (mapImageAttachment(body.map_image)) data.map_image = body.map_image;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
  try {
    const r = await fetch(`${process.env.MOBILE_API_URL.replace(/\/$/, '')}/inbound/website-form`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Company': process.env.MOBILE_API_COMPANY || 'neff',
        'X-Inbound-Secret': process.env.WEBSITE_FORM_SECRET,
      },
      body: JSON.stringify(data),
      signal: controller.signal,
    });
    if (!r.ok) {
      console.error('[send-form] app inbox rejected the form:', r.status, (await r.text().catch(() => '')).slice(0, 300));
      return false;
    }
    return true;
  } catch (err) {
    console.error('[send-form] app inbox unreachable:', err && err.message);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function safeParse(s) {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

// exported for unit tests
module.exports.FORMS = FORMS;
module.exports.renderText = renderText;
module.exports.collectFields = collectFields;
module.exports.mapPoint = mapPoint;
