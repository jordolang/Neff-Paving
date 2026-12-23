'use strict';

/**
 * Google reviews from a company's Google Business Profile, read live from the Places API (New).
 *
 * Google's Places terms don't allow storing review content, so reviews are fetched on demand
 * and kept only in a short in-memory cache; the database holds just the place ID
 * (app.companies.google_place_id), which Google allows keeping.
 * The Places API returns the listing's rating, total review count and up to 5 reviews.
 * Every review and owner replies need the Business Profile API (owner sign-in + Google approval).
 *
 * Needs GOOGLE_PLACES_API_KEY. Without it, or without a place ID, the apps show only app reviews.
 */

const { q, one } = require('./http');

const BASE = 'https://places.googleapis.com/v1';
const TTL_MS = Number(process.env.GOOGLE_REVIEWS_CACHE_MS || 60 * 60 * 1000);
const MAX_CACHED = 50;
const cache = new Map(); // placeId -> { at, data }
const inflight = new Map(); // placeId -> Promise, so concurrent requests share one Google call

const enabled = () => Boolean(process.env.GOOGLE_PLACES_API_KEY);

async function places(path, { method = 'GET', body, fields }) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': process.env.GOOGLE_PLACES_API_KEY,
      'X-Goog-FieldMask': fields,
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(8000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`Places API ${res.status}: ${(json.error && json.error.message) || 'request failed'}`);
    err.status = res.status;
    throw err;
  }
  return json;
}

// Google sends up to 9 fractional digits; the apps expect plain ISO-8601 milliseconds.
const isoOrNull = (v) => { const d = v ? new Date(v) : null; return d && !Number.isNaN(d.getTime()) ? d.toISOString() : null; };

/** Google's link that opens the "write a review" box for a place. */
const writeReviewUrl = (placeId) => `https://search.google.com/local/writereview?placeid=${encodeURIComponent(placeId)}`;

function toReview(r, i, place) {
  const a = r.authorAttribution || {};
  return {
    // Negative ids keep Google reviews apart from app reviews (positive database ids).
    id: -(i + 1),
    jobId: null,
    customer: null,
    rating: Math.max(1, Math.min(5, Math.round(Number(r.rating) || 0))),
    comment: (r.text && r.text.text) || (r.originalText && r.originalText.text) || '',
    isPublished: true,
    response: null,
    createdAt: isoOrNull(r.publishTime),
    source: 'google',
    authorName: a.displayName || 'Google user',
    authorPhotoUrl: a.photoUri || null,
    authorUrl: a.uri || null,
    reviewUrl: r.googleMapsUri || place.googleMapsUri || null,
    relativeTime: r.relativePublishTimeDescription || null,
  };
}

/** Rating, review count, links and up to 5 reviews for a place, cached for an hour. */
function fetchPlace(placeId, { fresh = false } = {}) {
  const hit = cache.get(placeId);
  if (hit && Date.now() - hit.at >= TTL_MS) cache.delete(placeId);
  else if (!fresh && hit) return Promise.resolve(hit.data);
  if (!fresh && inflight.has(placeId)) return inflight.get(placeId);
  const p = loadPlace(placeId).finally(() => inflight.delete(placeId));
  inflight.set(placeId, p);
  return p;
}

async function loadPlace(placeId) {
  const p = await places(`/places/${encodeURIComponent(placeId)}?languageCode=en`, {
    fields: 'id,displayName,formattedAddress,rating,userRatingCount,googleMapsUri,reviews',
  });
  const data = {
    placeId: p.id || placeId,
    name: (p.displayName && p.displayName.text) || null,
    address: p.formattedAddress || null,
    rating: typeof p.rating === 'number' ? p.rating : null,
    reviewCount: p.userRatingCount || 0,
    mapsUrl: p.googleMapsUri || null,
    writeReviewUrl: writeReviewUrl(p.id || placeId),
    reviews: (p.reviews || []).map((r, i) => toReview(r, i, p)),
  };
  cache.set(placeId, { at: Date.now(), data });
  // Drop the oldest entries so listings that are no longer linked don't linger.
  while (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value);
  return data;
}

const SUFFIXES = /\b(llc|inc|co|corp|company|ltd)\b\.?/g;
const norm = (s) => String(s || '').toLowerCase().replace(SUFFIXES, '').replace(/[^a-z0-9]/g, '');

/**
 * Find a company's listing by name (and city/phone when known). Only a result whose phone
 * matches the company's, or whose name is the company's name (ignoring LLC/Inc), is accepted,
 * so a similarly named business is never picked by mistake.
 */
async function findPlaceId(company) {
  const addr = company.address || {};
  const where = [addr.city, addr.state].filter(Boolean).join(', ');
  const { places: found = [] } = await places('/places:searchText', {
    method: 'POST',
    body: { textQuery: [company.name, where].filter(Boolean).join(' '), languageCode: 'en' },
    fields: 'places.id,places.displayName,places.formattedAddress,places.nationalPhoneNumber',
  });
  const phone = String(company.phone || '').replace(/\D/g, '').slice(-10);
  const phoneOf = (p) => String(p.nationalPhoneNumber || '').replace(/\D/g, '').slice(-10);
  const match = (phone && found.find((p) => phoneOf(p) === phone))
    || found.find((p) => norm(p.displayName && p.displayName.text) === norm(company.name));
  return match ? match.id : null;
}

/** The company's Google listing, or null when Google reviews aren't set up or can't be reached. */
async function forCompany(company, log = console) {
  if (!enabled()) return null;
  try {
    // Read the place ID fresh: the company cache is per instance, so a link or unlink made
    // on another instance would otherwise go unseen there.
    const row = await one('SELECT google_place_id FROM app.companies WHERE id = $1', [company.id]);
    if (!row || row.google_place_id === '') return null; // '' = unlinked by an admin: don't auto-link
    if (row.google_place_id) return await fetchPlace(row.google_place_id);
    return await autoLink(company);
  } catch (err) {
    log.error(`[google-reviews] ${company.key}: ${err.message}`);
    return null;
  }
}

/**
 * Companies with a phone number are linked automatically on first use: their listing is looked
 * up once by name and phone (see findPlaceId). A failed or empty lookup is retried at most
 * once an hour per instance, so Google isn't searched on every request.
 */
const autoTried = new Map(); // company id -> time of the last lookup
async function autoLink(company) {
  if (!company.phone || process.env.GOOGLE_REVIEWS_AUTOLINK === 'false') return null;
  const last = autoTried.get(company.id);
  if (last && Date.now() - last < 60 * 60 * 1000) return null;
  autoTried.set(company.id, Date.now());
  const id = await findPlaceId(company);
  if (!id) return null;
  const data = await fetchPlace(id, { fresh: true });
  await q('UPDATE app.companies SET google_place_id = $1 WHERE id = $2 AND google_place_id IS NULL', [data.placeId, company.id]);
  return data;
}

/** Link a company to a listing (given, or found by name) and return that listing. */
async function connect(company, placeId) {
  const id = placeId || await findPlaceId(company);
  if (!id) return null;
  const data = await fetchPlace(id, { fresh: true });
  await q('UPDATE app.companies SET google_place_id = $1 WHERE id = $2', [data.placeId, company.id]);
  return data;
}

const summary = (g) => (g ? {
  placeId: g.placeId, name: g.name, address: g.address, rating: g.rating,
  reviewCount: g.reviewCount, mapsUrl: g.mapsUrl, writeReviewUrl: g.writeReviewUrl,
} : null);

module.exports = { enabled, forCompany, connect, summary, findPlaceId, _cache: cache, _autoTried: autoTried };
