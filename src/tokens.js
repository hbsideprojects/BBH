/**
 * Small helpers shared by the tap pages, "My hire" and the booking code:
 * signed tokens and cookies, pick-up codes, and limits on wrong guesses.
 */

// ---------- Signed tokens: "<parts>.<expiry>.<signature>" ----------
async function sign(env, text) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('bbh-nfc:' + (env.ADMIN_PASSWORD || 'unset')),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/[+/=]/g, (c) => ({ '+': '-', '/': '_', '=': '' }[c]));
}
export async function makeToken(env, parts, seconds) {
  const body = [...parts, Math.floor(Date.now() / 1000) + seconds].join('.');
  return body + '.' + await sign(env, body);
}
export async function readToken(env, token) {
  if (!token) return null;
  const i = token.lastIndexOf('.');
  const body = token.slice(0, i), sig = token.slice(i + 1);
  if (!body || sig !== await sign(env, body)) return null;
  const parts = body.split('.');
  if (Number(parts.at(-1)) < Date.now() / 1000) return null;
  return parts.slice(0, -1);
}
export function cookie(request, name) {
  const m = (request.headers.get('cookie') || '').match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
  return m ? decodeURIComponent(m[1]) : null;
}
export const setCookie = (name, value, seconds) =>
  `${name}=${encodeURIComponent(value)}; Max-Age=${seconds}; Path=/; HttpOnly; Secure; SameSite=Lax`;

// ---------- "My hire" link: works until 30 days after the return date ----------
export const HIRE_COOKIE = 'bbh_hire';
export function hireSeconds(booking) {
  const end = new Date(booking.end_date + 'T23:59:59Z').getTime() + 30 * 86400 * 1000;
  return Math.max(3600, Math.floor((end - Date.now()) / 1000));
}
export async function hireToken(env, booking) {
  return makeToken(env, ['h', booking.id], hireSeconds(booking));
}
export async function hireLink(env, booking, origin = 'https://bikeboxhire.io') {
  return `${origin}/my/?k=${encodeURIComponent(await hireToken(env, booking))}`;
}

// ---------- Pick-up codes ----------
/** 6 digits, different from every booking still open, so the shop tag can find it. */
export async function makePickupCode(db) {
  for (let i = 0; i < 20; i++) {
    const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0');
    const taken = await db.prepare(
      `SELECT 1 FROM bookings WHERE pickup_code = ? AND returned_at IS NULL AND status IN ('confirmed', 'pending')`
    ).bind(code).first();
    if (!taken) return code;
  }
  throw new Error('Could not make a pick-up code');
}
/** Customer typed something like "636 943": keep the digits. */
export const cleanCode = (s) => String(s || '').replace(/\D/g, '').slice(0, 6);

// ---------- Wrong guesses ----------
// Counted per phone (a random cookie) and per internet address, so one
// person's mistakes never lock out other customers at the same shop.
// Per phone: 10 an hour. Per address: 30 an hour (shop wifi or mobile
// networks can put several people on one address).
export const DEVICE_COOKIE = 'bbh_dev';
export function deviceId(request) {
  const id = cookie(request, DEVICE_COOKIE);
  return /^[a-z0-9]{16}$/.test(id || '') ? id : null;
}
export function newDeviceId() {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  return [...crypto.getRandomValues(new Uint8Array(16))].map((b) => chars[b % chars.length]).join('');
}
const ipOf = (request) => request.headers.get('cf-connecting-ip') || 'local';

export async function tooManyGuesses(env, request) {
  const dev = deviceId(request);
  const row = await env.DB.prepare(
    `SELECT SUM(who = ?) AS dev, SUM(who = ?) AS ip FROM tap_attempts WHERE at > datetime('now', '-1 hour')`
  ).bind('d:' + dev, 'i:' + ipOf(request)).first();
  return (dev && row.dev >= 10) || row.ip >= 30;
}
export async function noteWrongGuess(env, request) {
  const dev = deviceId(request);
  const rows = [env.DB.prepare(`INSERT INTO tap_attempts (who) VALUES (?)`).bind('i:' + ipOf(request))];
  if (dev) rows.push(env.DB.prepare(`INSERT INTO tap_attempts (who) VALUES (?)`).bind('d:' + dev));
  await env.DB.batch(rows);
}
