/**
 * NFC tap tracking.
 *
 * Every box has an NFC sticker that opens bikeboxhire.io/t/<box code>.
 * Every collection point has a sticker on the counter (or in the locker)
 * that opens bikeboxhire.io/p/<place code>. The codes are random, so the
 * links can't be guessed. Write them onto the stickers from /admin.
 *
 * Collecting:   customer taps the box tag and types their 6-digit pick-up
 *               code -> "collected", and their "My hire" page opens.
 * Dropping off: customer taps the tag at the shop counter (or inside the
 *               locker) and types the same code -> "dropped off". The box
 *               isn't tapped. One counter tag serves every customer, so
 *               the code finds the booking (codes are unique among open
 *               bookings). A phone that already has the hire open just
 *               presses "Confirm drop-off".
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
import { askForTracker } from './tracker.js';
import { makeToken, readToken, cookie, setCookie, cleanCode, tooManyGuesses, noteWrongGuess } from './tokens.js';
import { appPage, codeForm, helpLine, tooManyText, bookingByCode, rememberedBooking, hireCookie, redirect } from './myhire.js';

export const EVENT_NAMES = {
  booked: 'Booked',
  collected: 'Collected',
  collected_at_place: 'Collection confirmed at the counter tag',
  dropped_off: 'Dropped off',
  dropped_off_at_place: 'Drop-off confirmed at the counter tag',  // older two-tap flow
  checked_ok: 'Checked in: OK',
  checked_damaged: 'Checked in: damaged',
};
const SOURCE_NAMES = { customer: 'customer tap', shop: 'shop staff', admin: 'you, in admin' };
export const sourceName = (s) => SOURCE_NAMES[s] || s;

/** Records a step on a booking and updates its status columns. Used by taps and by /admin. */
export async function recordEvent(env, bookingId, event, source, { locationId = null, note = null, origin = null } = {}) {
  const db = env.DB;
  const before = await db.prepare(`SELECT collected_at FROM bookings WHERE id = ?`).bind(bookingId).first();
  await db.prepare(`INSERT INTO booking_events (booking_id, event, source, location_id, note) VALUES (?, ?, ?, ?, ?)`)
    .bind(bookingId, event, source, locationId, note).run();
  if (event === 'collected') {
    await db.prepare(`UPDATE bookings SET collected_at = COALESCE(collected_at, datetime('now')) WHERE id = ?`).bind(bookingId).run();
    if (before && !before.collected_at) {
      // First collection: ask Hugo for the tracker share link
      const k = await db.prepare(`SELECT k.*, b.label AS box_label FROM bookings k JOIN boxes b ON b.id = k.box_id WHERE k.id = ?`).bind(bookingId).first();
      await askForTracker(env, k, origin);
    }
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
    // The box now lives where it was returned (shared pool)
    const k = await db.prepare(`SELECT k.box_id, k.location_id, b.location_id AS was FROM bookings k JOIN boxes b ON b.id = k.box_id WHERE k.id = ?`).bind(bookingId).first();
    if (k && k.was !== k.location_id) {
      await db.batch([
        db.prepare(`UPDATE boxes SET location_id = ? WHERE id = ?`).bind(k.location_id, k.box_id),
        db.prepare(`INSERT INTO box_moves (box_id, from_location_id, to_location_id, note) VALUES (?, ?, ?, 'Returned here by a customer')`).bind(k.box_id, k.was, k.location_id),
      ]);
    }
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
    if (await tooManyGuesses(env, request)) return page('Too many tries', tooManyText, 429);
    const key = cleanCode((await request.formData()).get('code'));
    // The code only works for the booking this box is on right now
    if (!booking || !booking.pickup_code || key !== booking.pickup_code) {
      await noteWrongGuess(env, request);
      return page('Code not recognised', `<p>That code doesn't match a collection for this box today.</p>
        <p>Check the 6-digit pick-up code in your confirmation email and try again.</p>${codeForm('/t/' + code)}${lostLine}${helpLine}`, 404);
    }
    if (!booking.collected_at) await recordEvent(env, booking.id, 'collected', 'customer', { locationId: booking.location_id, origin: new URL(request.url).origin });
    return redirect('/my/?done=collected', [await hireCookie(env, booking)]);
  }

  // First visit after a tap
  const staffLink = `<p class="small"><a href="/t/${code}/staff">Shop staff: check this box in or out</a></p>`;
  if (booking && booking.collected_at) {
    return page('Dropping off?', `<p class="lead">Tap your phone on ${booking.location_kind === 'locker' ? 'the tag inside the locker' : 'the BikeBoxHire.io tag on the shop counter'} instead, and type your pick-up code.</p>
      <p><a class="btn" href="/my/">Open my hire</a></p>${staffLink}${helpLine}`, 200, null, request);
  }
  if (!booking) {
    return page(`${BOX_TYPES[box.type]} box`, `<p>There's no collection due for this box today. Your booking may be for another box or day.</p>
      <p><a class="btn" href="/my/">Open my hire</a></p>${staffLink}${helpLine}`, 200, null, request);
  }
  return page('Collect your box', `<p class="lead">Enter the pick-up code from your confirmation email.</p>${codeForm('/t/' + code)}${lostLine}${staffLink}${helpLine}`, 200, null, request);
}

const lostLine = '<p class="small">Lost your code? It\'s in your confirmation email and on the page you saw after paying. Otherwise the shop staff can check you in.</p>';

// ---------- Counter tag: drop-off ----------
async function placeTag(request, env, code) {
  const place = code && await env.DB.prepare(`SELECT * FROM locations WHERE tag_code = ?`).bind(code).first();
  if (!place) return page('Tag not recognised', '<p>This tag isn\'t linked to a collection point.</p>', 404);
  const remembered = await rememberedBooking(request, env);
  const open = (k) => k && !k.returned_at && !k.dropped_off_at;

  if (request.method === 'POST') {
    const form = await request.formData();
    let k;
    if (form.get('use') === 'remembered') {
      k = remembered;
    } else {
      if (await tooManyGuesses(env, request)) return page('Too many tries', tooManyText, 429);
      k = await bookingByCode(env, cleanCode(form.get('code')));
      if (!k) {
        await noteWrongGuess(env, request);
        return page('Code not recognised', `<p>That code doesn't match an open hire. Check the 6-digit code in your confirmation email.</p>${codeForm('/p/' + code)}${helpLine}`, 404);
      }
    }
    if (!k) return page('Sorry', `<p>Please type your pick-up code.</p>${codeForm('/p/' + code)}`, 400);
    if (k.dropped_off_at || k.returned_at) return redirect('/my/', [await hireCookie(env, k)]);
    if (k.start_date > todayUK()) {
      return page('Not started yet', `<p>Your hire starts on <strong>${e(prettyDate(k.start_date))}</strong>. To collect, tap the tag <strong>on the box</strong>.</p>`);
    }
    const wrong = k.location_id !== place.id;
    await recordEvent(env, k.id, 'dropped_off', 'customer', {
      locationId: place.id, note: wrong ? `Wrong place: left at ${place.name}, booked at ${k.location_name}` : null,
    });
    if (wrong) {
      return page('Dropped off, but…', `<p>We've recorded your drop-off at <strong>${e(place.name)}</strong>, but your box was booked to come back to <strong>${e(k.location_name)}</strong>. We'll be in touch. Please don't leave without telling the staff.</p>${helpLine}`,
        200, await hireCookie(env, k));
    }
    return redirect('/my/?done=dropped', [await hireCookie(env, k)]);
  }

  if (open(remembered) && remembered.start_date <= todayUK()) {
    return page('Drop off your box', `<p class="lead">${e(BOX_TYPES[remembered.box_type])} box, booking ${e(remembered.ref)}.</p>
      <form method="post" action="/p/${code}"><input type="hidden" name="use" value="remembered"><button>Confirm drop-off at ${e(place.name)}</button></form>
      <details><summary>Not your box?</summary>${codeForm('/p/' + code)}</details>${helpLine}`, 200, null, request);
  }
  return page(`Drop off at ${place.name}`, `<p class="lead">Returning a box? Enter your pick-up code.</p>${codeForm('/p/' + code)}
    <p class="small">Collecting? Tap the tag on the box instead.</p>${helpLine}`, 200, null, request);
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
  await recordEvent(env, booking.id, action, 'shop', { locationId: booking.location_id, note, origin: url.origin });
  const done = { collected: 'Handed over. Thanks!', checked_ok: 'Checked in as OK. Thanks!', checked_damaged: 'Checked in as damaged. Hugo has been told. Thanks!' };
  return page('Saved', `<p class="big">✓</p><p>${done[action]}</p>`);
}

// ---------- Page shell (same look as "My hire") ----------
function page(title, body, status = 200, cookieHeader = null, request = null) {
  return appPage(title, body, { status, cookies: cookieHeader ? [cookieHeader] : [], request });
}
