/**
 * Spam screening for /api/send-form.
 *
 * The site's forms were getting two kinds of junk (seen in the app's Messages, Dec 2026):
 *   1. Bots that fill every form on the site within a minute, with random mixed-case
 *      "names" (CQndHAfkoCljWPXtIljyE) and dotted Gmail addresses (is.aa.ch.zjlrc@gmail.com).
 *   2. Sales pitches typed into the contact and estimate forms: ad agencies, web designers,
 *      business brokers, "federal contract" partners, phishing "see my document" links.
 *
 * check() sorts a submission into:
 *   - 'bot'     dropped without sending anything; the bot is still told it worked so it
 *               doesn't retune itself. Only for what a real browser never does (honeypot
 *               filled, posted from another site, page script skipped) or two softer signs
 *               together;
 *   - 'suspect' a likely sales pitch: still emailed to the office (tagged "[Likely spam]" so
 *               a real customer is never lost) but kept out of the app's Messages, which means
 *               no push notification and no customer account for the sender;
 *   - 'ok'      everything else.
 *
 * Underscore-prefixed directory, so Vercel doesn't deploy this file as its own function.
 */

/** The page script (js/form-guard.js) fills these in; the visible form never shows them. */
const HONEYPOT_FIELDS = ['website', '_gotcha'];
const ELAPSED_FIELD = '_t';
const CONTROL_FIELDS = [...HONEYPOT_FIELDS, ELAPSED_FIELD];

/** Nobody types a real name, email and phone number in under this. */
const MIN_FILL_MS = 3000;

/** Hosts the forms are served from. A browser always sends Origin on a fetch POST. */
const ALLOWED_HOSTS = new Set(['neffpaving.com', 'www.neffpaving.com', 'neffpaving.co', 'www.neffpaving.co', 'localhost', '127.0.0.1']);
const isAllowedHost = (host) =>
  ALLOWED_HOSTS.has(host) ||
  // Vercel preview deployments of this project
  (host.endsWith('.vercel.app') && host.includes('neff'));

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

const header = (req, name) => {
  const h = (req && req.headers) || {};
  const v = h[name] ?? h[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
};

/** Random-letter "names": one long word with capitals scattered through it. */
function looksRandom(name) {
  const s = String(name || '').trim();
  if (!/^[A-Za-z]{10,}$/.test(s)) return false;
  const innerCaps = (s.slice(1).match(/[A-Z]/g) || []).length;
  return innerCaps >= 3 && /[a-z]/.test(s);
}

/** Gmail ignores dots, so bots sprinkle them to make one inbox look like thousands. */
function dottedGmail(email) {
  const m = /^([^@]+)@(gmail|googlemail)\.com$/i.exec(String(email || '').trim());
  return !!m && (m[1].match(/\./g) || []).length >= 4;
}

/**
 * Phrases from sales pitches, not customers. Each match scores 1; a submission needs two
 * signals (phrases or links) before it is called a pitch, so one stray phrase in a real
 * customer's message doesn't flag it.
 */
const PITCH_PATTERNS = [
  /\bseo\b/, /\bsearch engine/, /\bback ?links?\b/, /\b(first|top|1st) page of google\b/,
  /\brank(ing)? (higher|#?1|on google|in google)/, /\bgoogle (ads|adwords|business profile|maps ranking)\b/,
  /\b(facebook|instagram|meta|social media|tiktok|youtube) ads?\b/, /\bsocial media (management|marketing|posts?)\b/,
  /\bdigital marketing\b/, /\bmarketing (agency|services|campaigns?|company|team)\b/, /\blead gen(eration)?\b/,
  /\b(qualified|exclusive|more|new|\d+) leads\b/, /\bweb ?(site)? ?(design|redesign|development|developer)\b/,
  /\bwebsite (examples?|demo|mock-?up|audit)\b/, /\bvideo ads?\b/, /\b(sell|selling) your (business|company)\b/,
  /\bbusiness broker\b/, /\b(business|working capital|merchant|equipment) (loans?|funding|cash advance|financing)\b/,
  /\b(credit card|payment) processing\b/, /\b(federal|government) contracts?\b/, /\bprime contractor\b/,
  /\bvirtual assistants?\b/, /\bappointment setting\b/, /\boutsourc(e|ing)\b/,
  /\bai (receptionist|assistant|agent|chat ?bot|phone)\b/, /\bchat ?bot\b/, /\bguest post/, /\b(crypto|bitcoin|forex)\b/,
  /\bunsubscribe\b/, /\bopt[- ]out\b/, /\bnot looking for a quote\b/,
  /\b(room|capacity|space) for more (jobs|work|clients|customers|projects)\b/,
  /\bmore (jobs|customers|clients|calls|bookings|projects)\b/, /\bholiday special\b/, /\b\d{1,2}% off\b/,
  /\bclick (here|the link|below)\b/, /\b(sent|attached|shared|uploaded) (you )?(a |the |our )?(document|file|proposal|requirements|rfq)\b/,
  /\b(review|see|view|open) (the |my |our )?(attached |shared )?(document|file|proposal)\b/,
  /\bcase study\b/, /\bfree (audit|trial|demo|mock-?up|website|video)\b/, /\b(book|schedule|hop on) a (quick )?(call|demo|meeting|zoom)\b/,
  /\bcan i send (it|them|this) over\b/, /\binterested in (selling|growing|scaling)\b/, /\bgrow your (business|company|revenue)\b/,
  /\bpartner(ship)? (with you|opportunit)/, /\bwe (help|work with) (contractors|trades|businesses|companies) like\b/,
];

const LINK = /\bhttps?:\/\/|\bwww\.[a-z0-9-]+\.[a-z]{2,}/gi;
// Cyrillic, CJK, Arabic, Hebrew, Thai: not how a Zanesville customer writes.
const FOREIGN_SCRIPT = /[\u0400-\u04FF\u0590-\u06FF\u0E00-\u0E7F\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/;

/** The free-text a person typed, joined. Short structured fields (phone, dates) are left out. */
function textOf(body) {
  return ['name', 'message', 'notes', 'details', 'experience', 'address', 'previous_employment_details', 'schedule_conflicts']
    .map((k) => (typeof body[k] === 'string' ? body[k] : ''))
    .join('\n')
    .slice(0, 20000);
}

function pitchSignals(body) {
  const text = textOf(body);
  const lower = text.toLowerCase();
  const reasons = [];
  for (const re of PITCH_PATTERNS) {
    const m = re.exec(lower);
    if (m) reasons.push(`phrase:${m[0]}`);
  }
  const links = (text.match(LINK) || []).length;
  for (let i = 0; i < Math.min(links, 2); i++) reasons.push('link');
  if (FOREIGN_SCRIPT.test(text)) reasons.push('script', 'script');
  return reasons;
}

/**
 * Sort a submission. req supplies the Origin/Referer headers; body is the parsed form.
 * Returns { verdict: 'bot' | 'suspect' | 'ok', reasons: string[] } — reasons are safe to log
 * (no names, emails or message text beyond the matched sales phrase).
 */
function check(req, body) {
  const bot = [];

  for (const k of HONEYPOT_FIELDS) {
    if (typeof body[k] === 'string' && body[k].trim() !== '') bot.push(`honeypot:${k}`);
  }

  const origin = header(req, 'origin');
  const referer = header(req, 'referer');
  const host = hostOf(origin) || hostOf(referer);
  if (!host) bot.push('no-origin');
  else if (!isAllowedHost(host)) bot.push(`origin:${host}`);

  // How long the visitor had the page open before pressing Send (measured in the browser,
  // so a wrong clock on their computer doesn't matter). Missing = the page script never ran;
  // the forms only send through that same script, so a real visitor always has it.
  const elapsed = Number(body[ELAPSED_FIELD]);
  if (!Number.isFinite(elapsed)) bot.push('no-timer');

  if (bot.length) return { verdict: 'bot', reasons: bot };

  // Softer signs a real person could trip on their own (a browser autofill and a quick click,
  // an oddly typed name, a dotted address). One alone only tags the message for the office;
  // the bots seen in Dec 2026 trip two or more at once, and those are dropped.
  const soft = [];
  if (elapsed < MIN_FILL_MS) soft.push(`too-fast:${Math.max(0, Math.round(elapsed))}ms`);
  if (looksRandom(body.name)) soft.push('random-name');
  if (dottedGmail(body.email)) soft.push('dotted-gmail');
  if (soft.length >= 2) return { verdict: 'bot', reasons: soft };

  const pitch = pitchSignals(body);
  const reasons = [...soft, ...pitch];
  if (soft.length || pitch.length >= 2) return { verdict: 'suspect', reasons };
  return { verdict: 'ok', reasons };
}

/**
 * Per-IP send limit. Kept in the function instance's memory, so it only counts requests
 * that land on the same warm instance: a backstop for a single flooding bot, not a
 * guarantee. The Vercel Firewall rate-limit rule is the real limit.
 */
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT = 5;
const hits = new Map();

function clientIp(req) {
  const fwd = header(req, 'x-forwarded-for');
  const ip = (typeof fwd === 'string' && fwd.split(',')[0].trim()) || header(req, 'x-real-ip') || '';
  return String(ip).slice(0, 64);
}

function rateLimited(ip, now = Date.now()) {
  if (!ip) return false;
  const recent = (hits.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) {
    // Drop the oldest entries so a botnet can't grow this map without bound.
    for (const k of hits.keys()) {
      hits.delete(k);
      if (hits.size <= 4000) break;
    }
  }
  return recent.length > RATE_LIMIT;
}

module.exports = {
  check,
  clientIp,
  rateLimited,
  looksRandom,
  dottedGmail,
  pitchSignals,
  CONTROL_FIELDS,
  MIN_FILL_MS,
  _resetRateLimit: () => hits.clear(),
};
