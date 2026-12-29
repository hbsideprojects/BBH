/**
 * NFC tap tracking.
 *
 * Every box has an NFC sticker that opens bikeboxhire.io/t/<box code>.
 * Every collection point has a sticker on the counter (or in the locker)
 * that opens bikeboxhire.io/p/<place code>. The codes are random, so the
 * links can't be guessed. Write them onto the stickers from /admin.
 *
 * Collecting:   customer taps the box, types their 6-digit pick-up code (from the confirmation email)
 *               -> "collected". Then taps the counter tag -> "collected at <place>".
 * Dropping off: the same two taps -> "dropped off" and "dropped off at <place>".
 * Checking:     shop staff tap the box, enter the shop PIN once (the phone
 *               remembers it) and press "Returned OK" or "Returned damaged".
 *               Self-storage has no staff, so Hugo checks it in /admin.
 *
 * A customer tap is never the end of the hire: an ordinary tag only opens
 * a web link, which someone could save and reopen from home. The return
 * only closes (and the deposit is safe) once the shop or Hugo has checked
 * the box. Every step can also be marked by hand in /admin.
 */
import { ensureSchema } from './db.js';
import { sendEmail, escapeHtml as e } from './email.js';
import { BOX_TYPES, todayUK, addDays, prettyDate } from './booking.js';

export const EVENT_NAMES = {
  booked: 'Booked',
  collected: 'Collected',
  collected_at_place: 'Collection confirmed at the counter tag',
  dropped_off: 'Dropped off',
  dropped_off_at_place: 'Drop-off confirmed at the counter tag',
  checked_ok: 'Checked in: OK',
  checked_damaged: 'Checked in: damaged',
};
const SOURCE_NAMES = { customer: 'customer tap', shop: 'shop staff', admin: 'you, in admin' };
export const sourceName = (s) => SOURCE_NAMES[s] || s;

/** Records a step on a booking and updates its status columns. Used by taps and by /admin. */
export async function recordEvent(env, bookingId, event, source, { locationId = null, note = null } = {}) {
  const db = env.DB;
  await db.prepare(`INSERT INTO booking_events (booking_id, event, source, location_id, note) VALUES (?, ?, ?, ?, ?)`)
    .bind(bookingId, event, source, locationId, note).run();
  if (event === 'collected') {
    await db.prepare(`UPDATE bookings SET collected_at = COALESCE(collected_at, datetime('now')) WHERE id = ?`).bind(bookingId).run();
  }
  if (event === 'dropped_off') {
    await db.prepare(`UPDATE bookings SET dropped_off_at = COALESCE(dropped_off_at, datetime('now')) WHERE id = ?`).bind(bookingId).run();
  }
  if (event === 'checked_ok' || event === 'checked_damaged') {
    await db.prepare(
      `UPDATE bookings SET returned_at = datetime('now'), return_condition = ?,
              collected_at = COALESCE(collected_at, datetime('now')), dropped_off_at = COALESCE(dropped_off_at, datetime('now'))
        WHERE id = ?`
    ).bind(event === 'checked_ok' ? 'ok' : 'damaged', bookingId).run();
    await checkInEmails(env, bookingId, event, note);
  }
}

async function checkInEmails(env, bookingId, event, note) {
  const k = await env.DB.prepare(`SELECT k.*, l.name AS location_name FROM bookings k JOIN locations l ON l.id = k.location_id WHERE k.id = ?`).bind(bookingId).first();
  if (!k) return;
  if (event === 'checked_ok') {
    await sendEmail(env, {
      to: k.email, subject: `Your bike box is checked in (${k.ref})`,
      text: `Hi ${k.name},\n\nYour bike box has been checked in at ${k.location_name} and everything is fine. Nothing will be charged to your saved card.\n\nThanks for hiring with BikeBoxHire.io. We hope the race or trip went well!\n\nBikeBoxHire.io`,
      replyTo: env.NOTIFY_TO,
    });
  } else {
    await sendEmail(env, {
      to: env.NOTIFY_TO, subject: `Damage reported on ${k.ref}`,
      text: `${k.location_name} checked in ${k.ref} (${k.name}, ${k.email}) as damaged.\nNote: ${note || 'none'}\n\nReview it in /admin and charge the saved card if needed.`,
    });
  }
}

// ---------- Signed cookies (so the second tap knows about the first) ----------
async function sign(env, text) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('bbh-nfc:' + (env.ADMIN_PASSWORD || 'unset')),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/[+/=]/g, (c) => ({ '+': '-', '/': '_', '=': '' }[c]));
}
async function makeToken(env, parts, seconds) {
  const body = [...parts, Math.floor(Date.now() / 1000) + seconds].join('.');
  return body + '.' + await sign(env, body);
}
async function readToken(env, token) {
  if (!token) return null;
  const i = token.lastIndexOf('.');
  const body = token.slice(0, i), sig = token.slice(i + 1);
  if (!body || sig !== await sign(env, body)) return null;
  const parts = body.split('.');
  if (Number(parts.at(-1)) < Date.now() / 1000) return null;
  return parts.slice(0, -1);
}
function cookie(request, name) {
  const m = (request.headers.get('cookie') || '').match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
  return m ? decodeURIComponent(m[1]) : null;
}
const setCookie = (name, value, seconds) =>
  `${name}=${encodeURIComponent(value)}; Max-Age=${seconds}; Path=/; HttpOnly; Secure; SameSite=Lax`;

async function hashPin(locationId, pin) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`bbh-pin:${locationId}:${pin}`));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
export async function setPin(env, locationId, pin) {
  await env.DB.prepare(`UPDATE locations SET pin_hash = ? WHERE id = ?`).bind(await hashPin(locationId, pin), locationId).run();
}

/** Random code for a tag link, e.g. k7p3x9qm2a */
export function makeTagCode() {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  return [...crypto.getRandomValues(new Uint8Array(10))].map((b) => chars[b % chars.length]).join('');
}

// ---------- Which booking does a tap on this box belong to? ----------
/** The open booking for this box: out on hire first, otherwise one collecting around today. */
async function currentBooking(env, boxId) {
  const today = todayUK();
  return env.DB.prepare(
    `SELECT k.*, l.name AS location_name, l.kind AS location_kind FROM bookings k JOIN locations l ON l.id = k.location_id
      WHERE k.box_id = ? AND k.status = 'confirmed' AND k.returned_at IS NULL
        AND (k.collected_at IS NOT NULL OR k.start_date BETWEEN ? AND ?)
      ORDER BY (k.collected_at IS NULL), k.start_date LIMIT 1`
  ).bind(boxId, addDays(today, -3), addDays(today, 1)).first();
}

// ---------- Routes ----------
export async function handleTag(request, env) {
  await ensureSchema(env.DB);
  const url = new URL(request.url);
  const [, kind, code, action] = url.pathname.split('/');     // /t/<code>[/staff|/check]
  if (request.method === 'POST' && request.headers.get('origin') !== url.origin) return page('Sorry', '<p>Please tap the tag again.</p>', 403);

  if (kind === 'p') return placeTag(request, env, code);

  const box = code && await env.DB.prepare(`SELECT * FROM boxes WHERE tag_code = ?`).bind(code).first();
  if (!box) return page('Tag not recognised', '<p>This tag isn\'t linked to a box. Please email <a href="mailto:hello@bikeboxhire.io">hello@bikeboxhire.io</a>.</p>', 404);
  const booking = await currentBooking(env, box.id);

  if (action === 'staff') return staffPage(request, env, box, booking, url);
  if (action === 'check' && request.method === 'POST') return staffAction(request, env, box, booking, url);

  if (request.method === 'POST') {
    const form = await request.formData();
    const key = String(form.get('code') || '').replace(/\D/g, '');
    // Stop anyone guessing codes: 10 wrong tries an hour per box
    const recent = await env.DB.prepare(`SELECT COUNT(*) AS n FROM code_attempts WHERE box_id = ? AND at > datetime('now', '-1 hour')`).bind(box.id).first();
    if (recent.n >= 10) {
      return page('Too many tries', `<p>Too many wrong codes for this box. Please try again in an hour, or ask the shop staff to check it out for you.</p>${helpLine}`, 429);
    }
    // The code only works for the booking this box is on right now
    const matches = booking && booking.pickup_code && key === booking.pickup_code;
    if (!matches) {
      await env.DB.prepare(`INSERT INTO code_attempts (box_id) VALUES (?)`).bind(box.id).run();
      return page('Code not recognised', `<p>That code doesn't match a booking for this box today.</p>
        <p>Check the 6-digit pick-up code in your confirmation email and try again.</p>${customerForm(code)}${lostLine}${helpLine}`, 404);
    }
    const event = booking.collected_at ? 'dropped_off' : 'collected';
    // A second tap soon after collecting is someone re-checking, not a drop-off
    if (event === 'dropped_off' && Date.now() - new Date(booking.collected_at.replace(' ', 'T') + 'Z') < 12 * 3600 * 1000) {
      return page('Already collected', `<p>This box is already collected. Return it by <strong>${e(prettyDate(booking.end_date))}</strong> to ${e(booking.location_name)}, then tap again.</p>`);
    }
    if (event === 'dropped_off' && booking.dropped_off_at) {
      return page('Already dropped off', `<p>We already have this box as dropped off. ${booking.location_kind === 'locker' ? 'We\'ll' : 'The shop will'} check it and email you.</p>`);
    }
    await recordEvent(env, booking.id, event, 'customer', { locationId: booking.location_id });
    const token = await makeToken(env, [booking.id, event], 30 * 60);
    const where = e(booking.location_name);
    const body = event === 'collected'
      ? `<p class="big">✓ Collected</p><p>Enjoy the trip! Return it by <strong>${e(prettyDate(booking.end_date))}</strong> to ${where}.</p>
         <p><strong>Last step:</strong> tap the BikeBoxHire.io tag ${booking.location_kind === 'locker' ? 'inside the locker' : 'on the counter'} at ${where}.</p>`
      : `<p class="big">✓ Dropped off</p><p><strong>Last step:</strong> tap the BikeBoxHire.io tag ${booking.location_kind === 'locker' ? 'inside the locker' : 'on the counter'} at ${where}.</p>
         <p>${booking.location_kind === 'locker' ? 'We\'ll' : 'The shop will'} check the box and email you. Your saved card isn't charged unless there's damage.</p>`;
    return page(event === 'collected' ? 'Collected' : 'Dropped off', body, 200, setCookie('bbh_tap', token, 30 * 60));
  }

  // First visit after a tap
  const intro = booking && !booking.collected_at
    ? '<p>Collecting your box? Enter the pick-up code from your confirmation email.</p>'
    : booking ? '<p>Dropping off? Enter the same pick-up code you used to collect.</p>'
    : '<p>Enter the pick-up code from your confirmation email.</p>';
  return page(`${BOX_TYPES[box.type]} bike box`, intro + customerForm(code) + lostLine +
    `<p class="small"><a href="/t/${code}/staff">Shop staff: check this box in or out</a></p>${helpLine}`);
}

const helpLine = '<p class="small">Need help? Email <a href="mailto:hello@bikeboxhire.io">hello@bikeboxhire.io</a>.</p>';
const lostLine = '<p class="small">Lost your code? It\'s in your confirmation email and on the booking page you saw after paying. Otherwise the shop staff can check you in.</p>';
const customerForm = (code) => `<form method="post" action="/t/${code}"><label for="code">Pick-up code</label>
  <input id="code" name="code" class="code" required inputmode="numeric" pattern="[0-9 ]{6,7}" maxlength="7" autocomplete="one-time-code" placeholder="000000" autofocus>
  <button>Confirm</button></form>`;

async function placeTag(request, env, code) {
  const place = code && await env.DB.prepare(`SELECT * FROM locations WHERE tag_code = ?`).bind(code).first();
  if (!place) return page('Tag not recognised', '<p>This tag isn\'t linked to a collection point.</p>', 404);
  const parts = await readToken(env, cookie(request, 'bbh_tap'));
  if (!parts) {
    return page(place.name, `<p>Tap the tag on the <strong>bike box</strong> first, then tap this one.</p>${helpLine}`);
  }
  const [bookingId, event] = parts;
  const k = await env.DB.prepare(`SELECT k.*, l.name AS location_name FROM bookings k JOIN locations l ON l.id = k.location_id WHERE k.id = ?`).bind(Number(bookingId)).first();
  if (!k) return page('Sorry', '<p>Please tap the box tag again.</p>');
  if (k.location_id !== place.id) {
    await recordEvent(env, k.id, `${event}_at_place`, 'customer', { locationId: place.id, note: `Wrong place: tapped ${place.name}, booking is at ${k.location_name}` });
    return page('Wrong place', `<p>This tag is at <strong>${e(place.name)}</strong>, but your booking is at <strong>${e(k.location_name)}</strong>. Please email <a href="mailto:hello@bikeboxhire.io">hello@bikeboxhire.io</a>.</p>`,
      200, setCookie('bbh_tap', '', 0));
  }
  await recordEvent(env, k.id, `${event}_at_place`, 'customer', { locationId: place.id });
  return page('All done', `<p class="big">✓ Thanks</p><p>${event === 'collected' ? 'Collection' : 'Drop-off'} confirmed at ${e(place.name)}.</p>`,
    200, setCookie('bbh_tap', '', 0));
}

// ---------- Shop staff ----------
async function staffLocation(request, env, url, locationId) {
  const parts = await readToken(env, cookie(request, `bbh_staff_${locationId}`));
  return parts && Number(parts[0]) === locationId;
}

async function staffPage(request, env, box, booking, url) {
  const locationId = booking ? booking.location_id : box.location_id;
  const loc = await env.DB.prepare(`SELECT * FROM locations WHERE id = ?`).bind(locationId).first();
  const code = box.tag_code;

  if (request.method === 'POST') {          // PIN entered
    const recent = await env.DB.prepare(`SELECT COUNT(*) AS n FROM pin_attempts WHERE location_id = ? AND at > datetime('now', '-1 hour')`).bind(loc.id).first();
    if (recent.n >= 10) return page('Too many tries', '<p>Too many wrong PINs. Please wait an hour, or ask Hugo.</p>', 429);
    const pin = String((await request.formData()).get('pin') || '').trim();
    if (!loc.pin_hash || await hashPin(loc.id, pin) !== loc.pin_hash) {
      await env.DB.prepare(`INSERT INTO pin_attempts (location_id) VALUES (?)`).bind(loc.id).run();
      return page('Wrong PIN', `<p>That PIN isn't right for ${e(loc.name)}.</p>${pinForm(code, loc)}`, 403);
    }
    const token = await makeToken(env, [loc.id], 180 * 24 * 3600);
    return new Response(null, { status: 303, headers: { location: `/t/${code}/staff`, 'set-cookie': setCookie(`bbh_staff_${loc.id}`, token, 180 * 24 * 3600) } });
  }

  if (!await staffLocation(request, env, url, loc.id)) {
    return page(`${loc.name}: staff`, loc.pin_hash ? pinForm(code, loc) : '<p>No staff PIN has been set for this shop yet. Ask Hugo.</p>');
  }
  if (!booking) {
    return page(`${box.label}`, `<p>No booking is due for this box right now. It belongs at ${e(loc.name)}.</p>`);
  }
  const who = `<p><strong>${e(booking.ref)}</strong>, ${e(booking.name)}<br>${e(BOX_TYPES[booking.box_type])} (${e(box.label)})<br>
    Collect ${e(prettyDate(booking.start_date))}, return by ${e(prettyDate(booking.end_date))}</p>`;
  const buttons = !booking.collected_at
    ? `<form method="post" action="/t/${code}/check"><input type="hidden" name="action" value="collected"><button>Handed over to the customer</button></form>`
    : `<form method="post" action="/t/${code}/check"><input type="hidden" name="action" value="checked_ok"><button>Returned: OK</button></form>
       <form method="post" action="/t/${code}/check"><input type="hidden" name="action" value="checked_damaged">
         <label>What's damaged?<input name="note" required placeholder="e.g. cracked shell, missing foam"></label>
         <button class="warn">Returned: damaged</button></form>
       <p class="small">Please take a photo of any damage and email it to hello@bikeboxhire.io with the reference.</p>`;
  return page(`${loc.name}: staff`, who + buttons);
}

const pinForm = (code, loc) => `<form method="post" action="/t/${code}/staff"><label>Shop PIN for ${e(loc.name)}
  <input name="pin" inputmode="numeric" autocomplete="off" required></label><button>Continue</button></form>
  <p class="small">This phone remembers the PIN for 6 months.</p>`;

async function staffAction(request, env, box, booking, url) {
  if (!booking || !await staffLocation(request, env, url, booking.location_id)) {
    return page('Sorry', `<p>Please tap the box and sign in again.</p><p><a href="/t/${box.tag_code}/staff">Shop staff sign-in</a></p>`, 403);
  }
  const form = await request.formData();
  const action = String(form.get('action') || '');
  const note = String(form.get('note') || '').trim().slice(0, 500) || null;
  if (!['collected', 'checked_ok', 'checked_damaged'].includes(action)) return page('Sorry', '<p>Unknown action.</p>', 400);
  if (action === 'checked_damaged' && !note) return page('Sorry', '<p>Please say what\'s damaged.</p>', 400);
  await recordEvent(env, booking.id, action, 'shop', { locationId: booking.location_id, note });
  const done = { collected: 'Handed over. Thanks!', checked_ok: 'Checked in as OK. Thanks!', checked_damaged: 'Checked in as damaged. Hugo has been told. Thanks!' };
  return page('Saved', `<p class="big">✓</p><p>${done[action]}</p>`);
}

// ---------- Simple phone-friendly page ----------
function page(title, body, status = 200, cookieHeader) {
  const headers = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' };
  if (cookieHeader) headers['set-cookie'] = cookieHeader;
  return new Response(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${e(title)} | BikeBoxHire.io</title>
<style>body{font-family:system-ui,sans-serif;margin:0;background:#fff4ef;color:#000;font-size:17px;line-height:1.5}
header{background:#000;color:#fff;padding:14px 20px;font-weight:700;letter-spacing:.06em}main{padding:22px 20px;max-width:520px;margin:0 auto}
h1{font-size:22px;margin:0 0 12px}label{display:block;margin:14px 0 8px;font-weight:600}input{display:block;width:100%;box-sizing:border-box;font:inherit;padding:12px;border:1px solid #000;margin-top:6px;background:#fff}
button{display:block;width:100%;font:inherit;padding:14px;margin:12px 0;background:#000;color:#fff;border:0;border-radius:3px}button.warn{background:#a1281b}
.big{font-size:40px;margin:0}input.code{font-size:36px;letter-spacing:10px;text-align:center;padding:14px 8px;font-variant-numeric:tabular-nums}.small{font-size:14px;color:#555}a{color:#000}</style></head>
<body><header>BIKEBOXHIRE.IO</header><main><h1>${e(title)}</h1>${body}</main></body></html>`, { status, headers });
}
