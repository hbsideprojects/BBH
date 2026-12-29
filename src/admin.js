/**
 * Hugo's admin page at bikeboxhire.io/admin
 * Protected by a password (Cloudflare secret ADMIN_PASSWORD).
 * Any username works; the browser asks for it once.
 *
 * Tabs (laid out like the Booqable back office, sized for a small fleet that grows):
 *  - Dashboard: going out / coming back (today or any day), late returns,
 *    where each box is, this month's numbers
 *  - Stock: every box, where it is, status and next booking, totals by
 *    type and place, a moves to-do list with "do by" dates, move history,
 *    and adding new boxes
 *  - Calendar: every box across six weeks, with bookings and blocked dates
 *  - Bookings: search and filter; mark collected / returned; charge a
 *    saved card; cancel; add a booking by hand
 *  - Clients: everyone who has booked, with totals
 *  - Boxes & places: boxes, collection points, takings and shop commission
 *  - Blocked dates: holidays and closures (Booqable's "away mode")
 *  - Settings: the days Hugo can move boxes himself
 *  - Enquiries: form messages and card charges
 */
import { ensureSchema } from './db.js';
import { recordEvent, EVENT_NAMES, sourceName, makeTagCode, setPin } from './nfc.js';
import { stripe } from './stripe.js';
import { escapeHtml as e } from './email.js';
import { sendCustomerEmail, openHours, DEFAULT_HOURS, plannedMoves } from './booking.js';
import { makePickupCode } from './tokens.js';
import { cleanTrackerUrl, trackerExpires, liveTracker, trackerTodo, sendTrackerToCustomer, TRACKER_DAYS } from './tracker.js';
import { VIDEO_SETTING, parseVideos } from './myhire.js';
import { BOX_TYPES, HIRES, BUSY, WEEKDAYS, DEFAULT_OPEN_DAYS, addDays, pounds, todayUK, getRules, returnDate, dayList, openDays, blockedPeriods } from './booking.js';

const TABS = [
  ['dashboard', 'Dashboard'], ['stock', 'Stock'], ['calendar', 'Calendar'], ['bookings', 'Bookings'], ['clients', 'Clients'],
  ['inventory', 'Boxes & places'], ['blocked', 'Blocked dates'], ['settings', 'Settings'], ['enquiries', 'Enquiries'],
];

export async function handleAdmin(request, env) {
  if (!env.ADMIN_PASSWORD) {
    return new Response('Admin is switched off until the ADMIN_PASSWORD secret is set in Cloudflare.', { status: 503 });
  }
  if (!authorised(request, env)) {
    return new Response('Password required', {
      status: 401, headers: { 'WWW-Authenticate': 'Basic realm="BikeBoxHire admin"' },
    });
  }
  await ensureSchema(env.DB);
  const url = new URL(request.url);

  if (request.method === 'POST') {
    // Only accept forms sent from our own admin page
    if (request.headers.get('origin') !== url.origin) return new Response('Bad origin', { status: 403 });
    const form = await request.formData();
    let message;
    try {
      message = await handleAction(url.pathname, form, env, url.origin);
    } catch (err) {
      message = 'Error: ' + err.message;
    }
    const back = String(form.get('back') || 'dashboard').replace(/[^a-z0-9=&_-]/gi, '');
    return Response.redirect(`${url.origin}/admin?tab=${back}&msg=${encodeURIComponent(message)}`, 303);
  }
  return html(await renderPage(env, url.searchParams));
}

function authorised(request, env) {
  const header = request.headers.get('authorization') || '';
  if (!header.startsWith('Basic ')) return false;
  let decoded = '';
  try { decoded = atob(header.slice(6)); } catch { return false; }
  const password = decoded.slice(decoded.indexOf(':') + 1);
  if (password.length !== env.ADMIN_PASSWORD.length) return false;
  let diff = 0;
  for (let i = 0; i < password.length; i++) diff |= password.charCodeAt(i) ^ env.ADMIN_PASSWORD.charCodeAt(i);
  return diff === 0;
}

const isYmd = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s);

async function handleAction(path, f, env, origin) {
  const db = env.DB;
  const get = (k) => String(f.get(k) || '').trim();

  if (path === '/admin/location') {
    if (!get('name') || !get('city')) throw new Error('Name and city are required');
    const kind = get('kind') === 'locker' ? 'locker' : 'shop';
    const days = f.getAll('open_day').map(Number).filter((n) => n >= 0 && n <= 6);
    await db.prepare(`INSERT INTO locations (name, city, kind, address, open_days) VALUES (?, ?, ?, ?, ?)`)
      .bind(get('name'), get('city'), kind, get('address'), (days.length ? days : DEFAULT_OPEN_DAYS[kind]).join(',')).run();
    return `Added collection point ${get('name')}`;
  }

  if (path === '/admin/location/days') {
    const days = f.getAll('open_day').map(Number).filter((n) => n >= 0 && n <= 6);
    if (!days.length) throw new Error('Tick at least one open day (or hide the collection point instead)');
    const hours = {};
    for (const d of days) {
      const from = get('from_' + d), to = get('to_' + d);
      if (!/^\d\d:\d\d$/.test(from) || !/^\d\d:\d\d$/.test(to) || from >= to) throw new Error(`Check the hours for ${WEEKDAYS[d]}`);
      hours[d] = `${from}-${to}`;
    }
    await db.prepare(`UPDATE locations SET open_days = ?, open_hours = ? WHERE id = ?`).bind(days.join(','), JSON.stringify(hours), Number(get('id'))).run();
    return `Open days and hours saved: ${dayList(days)}. Existing bookings keep their dates.`;
  }

  if (path === '/admin/location/toggle') {
    await db.prepare(`UPDATE locations SET active = 1 - active WHERE id = ?`).bind(Number(get('id'))).run();
    return 'Collection point updated';
  }

  if (path === '/admin/box') {
    if (!get('label') || !BOX_TYPES[get('type')] || !Number(get('location_id'))) throw new Error('Label, type and location are required');
    const loc = await db.prepare(`SELECT * FROM locations WHERE id = ?`).bind(Number(get('location_id'))).first();
    if (!loc) throw new Error('Pick where the box starts');
    const box = await db.prepare(`INSERT INTO boxes (label, type, location_id, tag_code) VALUES (?, ?, ?, ?) RETURNING id`)
      .bind(get('label'), get('type'), loc.id, makeTagCode()).first();
    await db.prepare(`INSERT INTO box_moves (box_id, to_location_id, note) VALUES (?, ?, 'Added')`).bind(box.id, loc.id).run();
    return `Added box ${get('label')} at ${loc.name}. Its NFC tag link is under Boxes & places. Customers can book it straight away.`;
  }

  if (path === '/admin/box/toggle') {
    await db.prepare(`UPDATE boxes SET active = 1 - active WHERE id = ?`).bind(Number(get('id'))).run();
    return 'Box updated';
  }

  if (path === '/admin/box/move') {
    const box = await db.prepare(`SELECT b.*, l.name AS location_name FROM boxes b JOIN locations l ON l.id = b.location_id WHERE b.id = ?`).bind(Number(get('id'))).first();
    const to = await db.prepare(`SELECT * FROM locations WHERE id = ?`).bind(Number(get('location_id'))).first();
    if (!box || !to) throw new Error('Box or place not found');
    if (box.location_id === to.id) return `${box.label} is already at ${to.name}`;
    await db.batch([
      db.prepare(`UPDATE boxes SET location_id = ? WHERE id = ?`).bind(to.id, box.id),
      db.prepare(`INSERT INTO box_moves (box_id, from_location_id, to_location_id, note) VALUES (?, ?, ?, ?)`)
        .bind(box.id, box.location_id, to.id, get('note') || null),
    ]);
    // Bookings keep their own collection point, so warn if this leaves one stranded
    const stranded = await db.prepare(
      `SELECT ref, start_date FROM bookings WHERE box_id = ? AND status = 'confirmed' AND start_date >= ? AND location_id != ? ORDER BY start_date LIMIT 1`
    ).bind(box.id, todayUK(), to.id).first();
    return `Moved ${box.label}: ${box.location_name} → ${to.name}.` +
      (stranded ? ` Note: ${stranded.ref} (${stranded.start_date}) collects from its old place, so it's now on the moves to-do list.` : '');
  }

  if (path === '/admin/booking') {
    // Manual booking, e.g. copied over from Booqable. No payment is taken here.
    // The price always follows the hire length, so the two can't disagree.
    const box = await db.prepare(`SELECT * FROM boxes WHERE id = ?`).bind(Number(get('box_id'))).first();
    const days = Number(get('days'));
    const start = get('start');
    if (!box || !isYmd(start) || !HIRES[days] || !get('name') || !get('email')) {
      throw new Error('Box, collection date, 7 or 10 days, name and email are required');
    }
    const loc = await db.prepare(`SELECT * FROM locations WHERE id = ?`).bind(box.location_id).first();
    const end = returnDate(start, days, loc, await blockedPeriods(env, start, addDays(start, days + 14)));
    const r = await getRules(env);
    // BUSY looks at box "b", so wrap it in a query on the chosen box
    const clash = await db.prepare(`SELECT 1 FROM boxes b WHERE b.id = ?4 AND ${BUSY}`)
      .bind(start, end, r.turnaroundDays, box.id).first();
    if (clash) throw new Error('That box is already booked (or being cleaned) for those dates');
    const paid = get('paid') === 'no' ? 0 : HIRES[days];
    const ref = get('ref') || 'BBH-M' + Date.now().toString(36).toUpperCase().slice(-5);
    await db.prepare(
      `INSERT INTO bookings (ref, status, box_id, location_id, box_type, start_date, end_date, hire_days, price_pence, name, email, phone, notes, pickup_code)
       VALUES (?, 'confirmed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(ref, box.id, box.location_id, box.type, start, end, days, paid,
           get('name'), get('email'), get('phone'), ['Added by hand', get('notes')].filter(Boolean).join(': '), await makePickupCode(db)).run();
    return `Added booking ${ref}: collect ${start}, return ${end}. Pick-up code shown in Bookings; press "Resend confirmation" to email it.`;
  }

  if (path === '/admin/booking/tracker') {
    const k = await db.prepare(`SELECT * FROM bookings WHERE id = ? AND status = 'confirmed'`).bind(Number(get('id'))).first();
    if (!k) throw new Error('Booking not found');
    if (k.returned_at) throw new Error('That box is already checked in, so the link is no longer shown');
    const url = cleanTrackerUrl(get('tracker_url'));
    if (!url) throw new Error('Paste the share link from Find My (Apple) or Find Hub (Google). It should start with https://');
    const renewed = !!k.tracker_url;
    await db.prepare(`UPDATE bookings SET tracker_url = ?, tracker_set_at = datetime('now') WHERE id = ?`).bind(url, k.id).run();
    await sendTrackerToCustomer(env, { ...k, tracker_url: url }, origin, renewed);
    return `${k.ref}: tracker link saved, emailed to ${k.email} and shown on their hire page. It expires in ${TRACKER_DAYS} days.`;
  }

  if (path === '/admin/booking/resend') {
    const k = await db.prepare(`SELECT * FROM bookings WHERE id = ? AND status = 'confirmed'`).bind(Number(get('id'))).first();
    if (!k) throw new Error('Booking not found');
    if (!k.pickup_code) await db.prepare(`UPDATE bookings SET pickup_code = ? WHERE id = ?`).bind(await makePickupCode(db), k.id).run();
    await sendCustomerEmail(env, k.id, origin);
    return `${k.ref}: confirmation with pick-up code sent to ${k.email}`;
  }

  if (path === '/admin/booking/event') {
    // Mark a step by hand, e.g. when a tap was missed, or check in a self-storage return
    const event = get('event');
    if (!['collected', 'dropped_off', 'checked_ok', 'checked_damaged'].includes(event)) throw new Error('Unknown step');
    if (event === 'checked_damaged' && !get('note')) throw new Error('Please say what is damaged');
    const k = await db.prepare(`SELECT * FROM bookings WHERE id = ?`).bind(Number(get('id'))).first();
    if (!k) throw new Error('Booking not found');
    await recordEvent(env, k.id, event, 'admin', { locationId: k.location_id, note: get('note') || null, origin });
    return `${k.ref}: ${EVENT_NAMES[event]}`;
  }

  if (path === '/admin/booking/reopen') {
    await db.prepare(`UPDATE bookings SET returned_at = NULL, return_condition = NULL WHERE id = ?`).bind(Number(get('id'))).run();
    await db.prepare(`INSERT INTO booking_events (booking_id, event, source, note) VALUES (?, 'reopened', 'admin', 'Check-in undone')`).bind(Number(get('id'))).run();
    return 'Check-in undone: the booking is open again';
  }

  if (path === '/admin/location/pin') {
    const pin = get('pin');
    if (!/^\d{6,8}$/.test(pin)) throw new Error('The PIN must be 6 to 8 digits');
    await setPin(env, Number(get('id')), pin);
    return 'Staff PIN saved. Give it to the shop; their phones remember it after the first use.';
  }

  if (path === '/admin/booking/cancel') {
    await db.prepare(`UPDATE bookings SET status = 'cancelled' WHERE id = ?`).bind(Number(get('id'))).run();
    return 'Booking cancelled and box freed up. Refund the hire fee in the Stripe dashboard if due.';
  }

  if (path === '/admin/booking/charge') {
    const k = await db.prepare(`SELECT * FROM bookings WHERE id = ?`).bind(Number(get('id'))).first();
    const amount = Math.round(Number(get('amount')) * 100);
    if (!k || !k.stripe_customer_id || !k.stripe_payment_method_id) throw new Error('This booking has no saved card');
    if (!(amount >= 100 && amount <= 50000)) throw new Error('Amount must be between £1 and £500');
    if (!get('reason')) throw new Error('Please give a reason (it appears on the customer\'s receipt)');
    let pi, status;
    try {
      pi = await stripe(env, 'POST', 'payment_intents', {
        amount, currency: 'gbp',
        customer: k.stripe_customer_id,
        payment_method: k.stripe_payment_method_id,
        off_session: true, confirm: true,
        description: `${k.ref}: ${get('reason')}`,
        receipt_email: k.email,
        metadata: { booking_ref: k.ref, reason: get('reason') },
      });
      status = pi.status;
    } catch (err) {
      status = 'failed: ' + err.message;
    }
    await db.prepare(
      `INSERT INTO charges (booking_id, amount_pence, reason, stripe_payment_intent_id, status) VALUES (?, ?, ?, ?, ?)`
    ).bind(k.id, amount, get('reason'), pi?.id || null, status).run();
    return status === 'succeeded'
      ? `Charged ${pounds(amount)} to ${k.name}'s card`
      : `Charge of ${pounds(amount)} did not go through (${status}). Contact the customer.`;
  }

  if (path === '/admin/blocked') {
    const from = get('start_date'), to = get('end_date') || get('start_date');
    if (!isYmd(from) || !isYmd(to) || to < from) throw new Error('Choose a first and last day (last day on or after the first)');
    await db.prepare(`INSERT INTO blocked_periods (start_date, end_date, location_id, reason) VALUES (?, ?, ?, ?)`)
      .bind(from, to, Number(get('location_id')) || null, get('reason')).run();
    return `Blocked ${from} to ${to}`;
  }

  if (path === '/admin/blocked/delete') {
    await db.prepare(`DELETE FROM blocked_periods WHERE id = ?`).bind(Number(get('id'))).run();
    return 'Blocked dates removed';
  }

  if (path === '/admin/videos') {
    const text = get('videos');
    const bad = text.split('\n').filter((l) => l.trim() && !parseVideos(l).length);
    if (bad.length) throw new Error(`Each line needs a title, a | and a https:// link. Check: ${bad[0]}`);
    await db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(VIDEO_SETTING, text).run();
    return `Saved ${parseVideos(text).length} video link(s). They show on every customer's hire page.`;
  }

  if (path === '/admin/settings') {
    const days = f.getAll('my_day').map(Number).filter((n) => n >= 0 && n <= 6);
    if (!days.length) throw new Error('Pick at least one day');
    const notice = Number(get('move_notice_days'));
    if (!Number.isInteger(notice) || notice < 1 || notice > 30) throw new Error('Notice must be 1 to 30 days');
    await db.batch(['my_days', 'move_notice_days'].map((key, i) => db.prepare(
      `INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(key, i ? String(notice) : days.join(','))));
    return `Saved: you move boxes on ${dayList(days)}, with ${notice} days' notice for bookings that need a move`;
  }

  throw new Error('Unknown action');
}

// ---------- Page ----------

async function renderPage(env, params) {
  const tab = TABS.some(([id]) => id === params.get('tab')) ? params.get('tab') : 'dashboard';
  const views = { dashboard, stock, calendar, bookings, clients, inventory, blocked, settings, enquiries };
  const body = await views[tab](env, params);
  const msg = params.get('msg');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>Admin | BikeBoxHire.io</title>
<style>
 *{box-sizing:border-box} body{font-family:system-ui,sans-serif;margin:0;background:#f3f1ee;color:#2b2b23;font-size:14px}
 .top{display:flex;align-items:center;gap:6px;flex-wrap:wrap;background:#000;color:#fff;padding:10px 18px}
 .top strong{margin-right:18px;letter-spacing:.05em} .top a{color:#fff;text-decoration:none;padding:6px 10px;border-radius:3px}
 .top a.on,.top a:hover{background:#f2ee9e;color:#000} main{padding:20px 18px;max-width:1400px;margin:0 auto}
 h1{margin:0 0 14px;font-size:22px} h2{margin:26px 0 8px;font-size:16px}
 .cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin-bottom:8px}
 .card{background:#fff;border:1px solid #e2ddd8;padding:14px} .card b{display:block;font-size:22px;margin-top:4px}
 .grid2{display:grid;grid-template-columns:1fr 1fr;gap:16px} @media(max-width:900px){.grid2{grid-template-columns:1fr}}
 .panel{background:#fff;border:1px solid #e2ddd8} .panel h2{margin:0;padding:12px 14px;border-bottom:1px solid #e2ddd8;display:flex;justify-content:space-between;align-items:center}
 table{border-collapse:collapse;width:100%;background:#fff} td,th{border-bottom:1px solid #eee;padding:8px 10px;text-align:left;vertical-align:top}
 th{font-weight:600;background:#faf8f6} .panel table td,.panel table th{border-bottom:1px solid #f0ece8}
 tr.past{opacity:.55} tr.out{background:#fdf8d3} tr.late{background:#fde4e0}
 .msg{background:#2b2b23;color:#fff;padding:10px 14px;margin:0 0 14px} form.inline{display:inline-flex;gap:4px;margin:2px 0;flex-wrap:wrap}
 .add,.filters{display:flex;flex-wrap:wrap;gap:6px;margin:10px 0;align-items:center} input,select,button{font:inherit;padding:6px}
 button{cursor:pointer;background:#fff;border:1px solid #bbb;border-radius:3px} button.dark{background:#000;color:#fff;border-color:#000}
 small,.muted{color:#777} .pill{display:inline-block;padding:2px 8px;border-radius:10px;font-size:12px;background:#eee}
 .pill.confirmed{background:#cfe3d3} .pill.pending{background:#f2ee9e} .pill.cancelled,.pill.expired{background:#ddd;color:#666} .pill.late{background:#f3b9ae}
 .empty{padding:18px;text-align:center;color:#777}
 .tl{overflow-x:auto;background:#fff;border:1px solid #e2ddd8} .tl table{width:auto;min-width:100%} .tl td,.tl th{padding:0;border:1px solid #f0ece8;text-align:center;min-width:30px;height:34px;font-size:11px}
 .tl th.box{min-width:150px;text-align:left;padding:4px 8px;font-size:13px;position:sticky;left:0;background:#fff;z-index:1}
 .tl .wk{background:#faf8f6} .tl .today{outline:2px solid #000;outline-offset:-2px} .tl .bk{background:#2b2b23;color:#fff} .tl .clean{background:#c9c4bf}
 .tl .blk{background:repeating-linear-gradient(45deg,#f3b9ae,#f3b9ae 4px,#fff 4px,#fff 8px)} .tl .pend{background:#f2ee9e}
 .tline span{white-space:nowrap} .tline .bad{color:#a1281b;font-weight:600} .tline .todo{color:#a1281b} .tracker{margin:6px 0} .hours{white-space:nowrap;font-size:13px} .hours input[type=time]{padding:2px;font-size:13px} .hours label{display:inline-block;width:52px}
 code{background:#f3f1ee;padding:2px 5px;font-size:12px;user-select:all}
 .legend{display:flex;gap:16px;flex-wrap:wrap;margin:8px 0;font-size:13px} .legend i{display:inline-block;width:14px;height:14px;vertical-align:-2px;margin-right:5px}
</style></head><body>
<nav class="top"><strong>BIKEBOXHIRE.IO</strong>${TABS.map(([id, name]) =>
    `<a href="/admin?tab=${id}"${id === tab ? ' class="on"' : ''}>${name}</a>`).join('')}</nav>
<main>${msg ? `<div class="msg">${e(msg)}</div>` : ''}${body}</main>
</body></html>`;
}

// Small helpers for building the page
const btn = (action, id, label, back, confirmText, cls = '') =>
  `<form method="post" action="${action}" class="inline"${confirmText ? ` onsubmit="return confirm('${e(confirmText)}')"` : ''}>` +
  `<input type="hidden" name="id" value="${id}"><input type="hidden" name="back" value="${back}"><button class="${cls}">${label}</button></form>`;
const short = (ymd) => new Date(ymd + 'T00:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const statusPill = (k, today) => {
  if (k.status === 'confirmed' && k.return_condition === 'damaged') return '<span class="pill late">Returned damaged</span>';
  if (k.status === 'confirmed' && k.returned_at) return '<span class="pill">Returned OK</span>';
  if (k.status === 'confirmed' && k.dropped_off_at) return '<span class="pill pending">Dropped off: check it</span>';
  if (k.status === 'confirmed' && k.end_date < today) return '<span class="pill late">Late</span>';
  if (k.status === 'confirmed' && k.collected_at) return '<span class="pill confirmed">Out</span>';
  const names = { confirmed: 'Booked', pending: 'At checkout', cancelled: 'Cancelled', expired: 'Not paid' };
  return `<span class="pill ${k.status}">${names[k.status] || e(k.status)}</span>`;
};
const BOOKING_SQL = `SELECT k.*, l.name AS location_name, l.kind AS location_kind, b.label AS box_label FROM bookings k
  JOIN locations l ON l.id = k.location_id JOIN boxes b ON b.id = k.box_id`;

function bookingTable(rows, today, back, { actions = true } = {}) {
  if (!rows.length) return '<div class="empty">No bookings.</div>';
  return `<table><tr><th>Ref</th><th>Status</th><th>Collect → return</th><th>Box</th><th>Client</th><th>Price</th>${actions ? '<th>Actions</th>' : ''}</tr>` +
    rows.map((k) => {
      const late = k.status === 'confirmed' && k.end_date < today && !k.returned_at && !k.dropped_off_at;
      const cls = late ? 'late' : k.returned_at || k.end_date < today ? 'past' : k.start_date <= today && k.status === 'confirmed' ? 'out' : '';
      const charge = k.stripe_payment_method_id
        ? `<form method="post" action="/admin/booking/charge" class="inline" onsubmit="return confirm('Charge this customer\\'s saved card?')">
             <input type="hidden" name="id" value="${k.id}"><input type="hidden" name="back" value="${back}"><input name="amount" placeholder="£" size="4" required>
             <input name="reason" placeholder="Reason, e.g. cracked shell" required><button>Charge card</button></form>`
        : '<small>no saved card</small>';
      const act = k.status !== 'confirmed' ? '' :
        stepButtons(k, back) + trackerCell(k, back) + '<br>' + charge + ' ' +
        btn('/admin/booking/resend', k.id, 'Resend confirmation', back, `Email ${k.email} their confirmation and pick-up code again?`) + ' ' +
        btn('/admin/booking/cancel', k.id, 'Cancel', back, `Cancel ${k.ref}? This frees the box. Refund in Stripe separately.`);
      return `<tr class="${cls}"><td><strong>${e(k.ref)}</strong>${k.notes ? `<br><small>${e(k.notes)}</small>` : ''}</td><td>${statusPill(k, today)}</td>
        <td>${short(k.start_date)} → ${short(k.end_date)}<br><small>${k.hire_days} days</small></td>
        <td>${e(BOX_TYPES[k.box_type])}<br><small>${e(k.box_label)} @ ${e(k.location_name)}</small></td>
        <td>${e(k.name)}<br><small>${e(k.email)} ${e(k.phone || '')}</small>${k.status === 'confirmed' ? `<br><small>Pick-up code: <strong>${e(k.pickup_code || 'none yet')}</strong></small>` : ''}</td><td>${pounds(k.price_pence)}</td>${actions ? `<td>${act}</td>` : ''}</tr>
        ${k.status === 'confirmed' ? `<tr class="${cls}"><td></td><td colspan="${actions ? 6 : 5}">${timeline(k)}</td></tr>` : ''}`;
    }).join('') + '</table>';
}

/** Next steps you can mark by hand (for a missed tap, or checking in self-storage returns). */
function stepButtons(k, back) {
  if (k.returned_at) return btn('/admin/booking/reopen', k.id, 'Undo check-in', back, 'Reopen this booking?');
  const step = (event, label) => `<form method="post" action="/admin/booking/event" class="inline"><input type="hidden" name="id" value="${k.id}">
    <input type="hidden" name="back" value="${back}"><input type="hidden" name="event" value="${event}"><button>${label}</button></form>`;
  let out = '';
  if (!k.collected_at) out += step('collected', 'Mark collected');
  else if (!k.dropped_off_at) out += step('dropped_off', 'Mark dropped off');
  out += step('checked_ok', 'Checked: OK');
  out += `<form method="post" action="/admin/booking/event" class="inline"><input type="hidden" name="id" value="${k.id}"><input type="hidden" name="back" value="${back}">
    <input type="hidden" name="event" value="checked_damaged"><input name="note" placeholder="What's damaged?" required><button>Checked: damaged</button></form>`;
  return out;
}

/** Tracker share link: paste box while the box is out, with its expiry. */
function trackerCell(k, back) {
  if (k.status !== 'confirmed' || !k.collected_at || k.returned_at) return '';
  const todo = trackerTodo(k);
  const live = liveTracker(k);
  const state = !k.tracker_url ? '<strong style="color:#a1281b">No tracker link yet</strong>'
    : live ? `Tracker link sent, expires ${short(trackerExpires(k))}${todo === 'renew' ? ' <strong style="color:#a1281b">renew it</strong>' : ''}`
    : '<strong style="color:#a1281b">Tracker link expired</strong>';
  return `<div class="tracker"><small>${state}</small>
    <form method="post" action="/admin/booking/tracker" class="inline"><input type="hidden" name="id" value="${k.id}"><input type="hidden" name="back" value="${back}">
    <input name="tracker_url" type="url" placeholder="Paste Find My / Find Hub share link" size="34" required><button>${k.tracker_url ? 'Send new link' : 'Send link'}</button></form></div>`;
}

/** Booked → collected → dropped off → checked, with who recorded each step. */
function timeline(k) {
  const fmt = (t) => new Date(t.replace(' ', 'T') + 'Z').toLocaleString('en-GB', { timeZone: 'Europe/London', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const items = [{ event: 'booked', at: k.created_at, source: k.notes?.startsWith('Added by hand') ? 'admin' : 'customer' }, ...(k.events || [])];
  return '<small class="tline">' + items.map((x) =>
    `<span${x.event === 'checked_damaged' || (x.note || '').startsWith('Wrong place') ? ' class="bad"' : ''}>${EVENT_NAMES[x.event] || e(x.event)} · ${fmt(x.at)} · ${sourceName(x.source)}${x.note ? ` · ${e(x.note)}` : ''}</span>`
  ).join(' → ') + (k.returned_at ? '' : ` → <span class="todo">${k.dropped_off_at ? 'waiting for check' : k.collected_at ? 'waiting for drop-off' : 'waiting for collection'}</span>`) + '</small>';
}

/** Adds each booking's timeline events (k.events). */
async function withEvents(env, rows) {
  if (!rows.length) return rows;
  const { results } = await env.DB.prepare(
    `SELECT * FROM booking_events WHERE booking_id IN (${rows.map(() => '?').join(',')}) ORDER BY at, id`
  ).bind(...rows.map((k) => k.id)).all();
  for (const k of rows) k.events = results.filter((x) => x.booking_id === k.id);
  return rows;
}

// ---------- Dashboard ----------
async function dashboard(env, params) {
  const db = env.DB, today = todayUK();
  const day = isYmd(params.get('day') || '') ? params.get('day') : today;
  const [out, back, late, month, upcoming] = await Promise.all([
    db.prepare(`${BOOKING_SQL} WHERE k.status = 'confirmed' AND k.start_date = ? ORDER BY k.ref`).bind(day).all(),
    db.prepare(`${BOOKING_SQL} WHERE k.status = 'confirmed' AND k.end_date = ? ORDER BY k.ref`).bind(day).all(),
    db.prepare(`${BOOKING_SQL} WHERE k.status = 'confirmed' AND k.returned_at IS NULL
                 AND ((k.end_date < ? AND k.dropped_off_at IS NULL) OR k.dropped_off_at IS NOT NULL) ORDER BY k.end_date`).bind(today).all(),
    db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(k.price_pence),0) AS pence,
                  COALESCE(SUM(CASE WHEN l.kind = 'shop' THEN k.price_pence ELSE 0 END),0) AS shop_pence
                  FROM bookings k JOIN locations l ON l.id = k.location_id
                 WHERE k.status = 'confirmed' AND k.start_date >= date(?, 'start of month') AND k.start_date < date(?, 'start of month', '+1 month')`).bind(today, today).first(),
    db.prepare(`SELECT COUNT(*) AS n FROM bookings WHERE status = 'confirmed' AND start_date > ?`).bind(today).first(),
  ]);
  const commission = Number(env.SHOP_COMMISSION ?? 0.25);
  await withEvents(env, late.results);
  const lateRows = late.results.filter((k) => !k.dropped_off_at);
  const checkRows = late.results.filter((k) => k.dropped_off_at);
  const { results: outNow } = await db.prepare(`${BOOKING_SQL} WHERE k.status = 'confirmed' AND k.collected_at IS NOT NULL AND k.returned_at IS NULL ORDER BY k.end_date`).all();
  const trackerRows = outNow.filter((k) => trackerTodo(k));
  const mini = (rows, what) => rows.length
    ? `<table>${rows.map((k) => `<tr><td><strong>${e(k.ref)}</strong><br><small>${e(k.name)} ${e(k.phone || '')}</small></td>
        <td>${e(BOX_TYPES[k.box_type])}<br><small>${e(k.box_label)} @ ${e(k.location_name)}</small></td>
        <td>${statusPill(k, todayUK())}<br>${stepButtons(k, 'dashboard')}</td></tr>`).join('')}</table>`
    : '<div class="empty">No results</div>';
  const dayLabel = day === today ? 'Today' : short(day);
  const nav = `<form class="filters" method="get" action="/admin"><input type="hidden" name="tab" value="dashboard">
    <a href="/admin?tab=dashboard&day=${addDays(day, -1)}">←</a><input type="date" name="day" value="${day}" onchange="this.form.submit()">
    <a href="/admin?tab=dashboard&day=${addDays(day, 1)}">→</a> ${day !== today ? '<a href="/admin?tab=dashboard">Today</a>' : ''}</form>`;

  return `<h1>Dashboard</h1>
  <div class="cards">
    <div class="card">Hires this month<b>${month.n}</b></div>
    <div class="card">Takings this month<b>${pounds(month.pence)}</b></div>
    <div class="card">Shop commission owed<b>${pounds(Math.round(month.shop_pence * commission))}</b></div>
    <div class="card">Upcoming bookings<b>${upcoming.n}</b></div>
    <div class="card">To check in<b>${checkRows.length}</b></div>
    <div class="card">Late returns<b style="${lateRows.length ? 'color:#a1281b' : ''}">${lateRows.length}</b></div>
  </div>
  ${nav}
  <div class="grid2">
    <div class="panel"><h2>Going out: ${dayLabel}</h2>${mini(out.results, 'out')}</div>
    <div class="panel"><h2>Coming back: ${dayLabel}</h2>${mini(back.results, 'back')}</div>
  </div>
  ${trackerRows.length ? `<h2>Tracker links to send or renew</h2>
    <small>Make a share link in Find My (Apple) or Find Hub (Google) for the box's tracker and paste it. It's emailed to the customer and shown on their hire page. Links last ${TRACKER_DAYS} days.</small>
    <table>${trackerRows.map((k) => `<tr><td><strong>${e(k.ref)}</strong><br><small>${e(k.name)}</small></td><td>${e(k.box_label)}<br><small>back ${short(k.end_date)}</small></td><td>${trackerCell(k, 'dashboard')}</td></tr>`).join('')}</table>` : ''}
  ${checkRows.length ? `<h2>To check in: dropped off, waiting for the shop or you to check the box</h2>
    <small>The hire only closes (and the customer's card is safe) once the box is checked. Self-storage returns are yours to check.</small>
    ${bookingTable(checkRows, today, 'dashboard')}` : ''}
  ${lateRows.length ? `<h2 style="color:#a1281b">Late: past return day and not dropped off</h2>${bookingTable(lateRows, today, 'dashboard')}` : ''}
  <h2>Where are the boxes?</h2>
  <small>Based on bookings. "Needs moving" means the next customer collects from a different place than where the box is kept. See <a href="/admin?tab=stock">Stock</a> for the moves to-do list.</small>
  ${await whereTable(env, today)}`;
}

/**
 * Where every box is and what happens to it next. Used by the Dashboard
 * and the Stock tab. Moves come from plannedMoves (booking.js): a move is
 * needed whenever a box's next booking is somewhere other than where it
 * will be; "do by" is the latest of Hugo's days that works.
 */
async function boxStates(env, today) {
  const db = env.DB;
  const [{ results: boxes }, { results: locs }, moves] = await Promise.all([
    db.prepare(`SELECT b.*, l.name AS location_name, l.kind AS location_kind FROM boxes b JOIN locations l ON l.id = b.location_id ORDER BY b.active DESC, b.type, b.label`).all(),
    db.prepare(`SELECT * FROM locations`).all(),
    plannedMoves(env),
  ]);
  const states = [];
  for (const b of boxes) {
    const [out, next] = await Promise.all([
      db.prepare(`SELECT k.ref, k.end_date, k.collected_at, k.dropped_off_at, l.name AS loc FROM bookings k JOIN locations l ON l.id = k.location_id
          WHERE k.box_id = ? AND k.status = 'confirmed' AND k.returned_at IS NULL
            AND (k.collected_at IS NOT NULL OR k.start_date <= ?) ORDER BY k.start_date DESC LIMIT 1`).bind(b.id, today).first(),
      db.prepare(`SELECT k.ref, k.start_date, k.end_date, k.location_id, l.name AS loc FROM bookings k JOIN locations l ON l.id = k.location_id
          WHERE k.box_id = ? AND k.status = 'confirmed' AND k.start_date > ? ORDER BY k.start_date LIMIT 1`).bind(b.id, today).first(),
    ]);
    const status = !b.active ? 'off' : !out ? 'in' : out.dropped_off_at ? 'check' : 'hire';
    const move = moves.find((m) => m.box.id === b.id) || null;
    states.push({ b, out, next, status, move });
  }
  return { states, locs, moves };
}

const STOCK_STATUS = {
  in: ['Ready', 'confirmed'], hire: ['Out on hire', 'pending'], check: ['Dropped off: check it', 'pending'], off: ['Switched off', 'cancelled'],
};
function nowText(s, today) {
  const { b, out, status } = s;
  if (status === 'off') return `Switched off (kept at ${e(b.location_name)})`;
  if (status === 'check') return `Dropped off at ${e(out.loc)} (${e(out.ref)}), waiting for a check`;
  if (status === 'hire') return `With a customer (${e(out.ref)}), back ${short(out.end_date)} to ${e(out.loc)}${out.end_date < today ? ' <strong style="color:#a1281b">late</strong>' : ''}`;
  return `At ${e(b.location_name)}`;
}
function moveText(m) {
  return `<strong style="color:#a1281b">⚠ needs moving to ${e(m.to.name)}</strong>` +
    (m.by ? `<br><small>Move it by ${short(m.by)} (one of your days)</small>`
          : `<br><small style="color:#a1281b">None of your days fit between ${short(m.freeFrom)} and ${short(m.collect)}: arrange it by hand</small>`);
}

async function whereTable(env, today) {
  const { states } = await boxStates(env, today);
  const rows = states.filter((s) => s.b.active).map((s) => `<tr${s.out ? ' class="out"' : ''}><td>${e(s.b.label)}<br><small>${e(BOX_TYPES[s.b.type])}</small></td>
    <td>${nowText(s, today)}</td><td>${s.next ? `${e(s.next.ref)} collects ${short(s.next.start_date)} at ${e(s.next.loc)}` : 'No upcoming booking'}${s.move ? ' ' + moveText(s.move) : ''}</td></tr>`);
  return `<table><tr><th>Box</th><th>Right now</th><th>Next</th></tr>${rows.join('') || '<tr><td colspan="3" class="empty">No boxes yet. Add them under Stock.</td></tr>'}</table>`;
}

// ---------- Stock: every box, totals, moves to do, move history ----------
async function stock(env) {
  const db = env.DB, today = todayUK();
  const { states, locs, moves } = await boxStates(env, today);
  const r = await getRules(env);
  const { results: history } = await db.prepare(
    `SELECT m.*, b.label, f.name AS from_name, t.name AS to_name FROM box_moves m JOIN boxes b ON b.id = m.box_id
       LEFT JOIN locations f ON f.id = m.from_location_id JOIN locations t ON t.id = m.to_location_id ORDER BY m.at DESC, m.id DESC LIMIT 40`).all();
  const types = Object.keys(BOX_TYPES);
  const active = states.filter((s) => s.b.active);
  const locOptions = (current) => locs.filter((l) => l.active).map((l) =>
    `<option value="${l.id}"${l.id === current ? ' selected' : ''}>${e(l.name)}</option>`).join('');
  const moveForm = (s, label = 'Move') => `<form method="post" action="/admin/box/move" class="inline"><input type="hidden" name="id" value="${s.b.id}">
    <input type="hidden" name="back" value="stock"><select name="location_id">${locOptions(s.move ? s.move.to.id : s.b.location_id)}</select><button>${label}</button></form>`;

  // Totals: where boxes are kept (home), by type, plus how many are out right now
  const count = (fn) => active.filter(fn).length;
  const totalRows = locs.filter((l) => l.active || active.some((s) => s.b.location_id === l.id)).map((l) =>
    `<tr><td>${e(l.name)} <small>(${l.kind === 'locker' ? 'self-storage' : 'shop'})</small></td>
      ${types.map((t) => `<td>${count((s) => s.b.location_id === l.id && s.b.type === t) || '–'}</td>`).join('')}
      <td><strong>${count((s) => s.b.location_id === l.id)}</strong></td>
      <td>${count((s) => s.b.location_id === l.id && s.status === 'in')}</td></tr>`).join('');

  const todo = moves.map((m) => ({ ...states.find((s) => s.b.id === m.box.id), move: m }));
  const recent = (id) => history.filter((h) => h.box_id === id).slice(0, 3)
    .map((h) => `<small>${short(h.at.slice(0, 10))}: ${h.from_name ? `${e(h.from_name)} → ` : ''}${e(h.to_name)}${h.note ? ` (${e(h.note)})` : ''}</small>`).join('<br>');

  return `<h1>Stock</h1>
  <div class="cards">
    <div class="card">Boxes in use<b>${active.length}</b></div>
    ${types.map((t) => `<div class="card">${e(BOX_TYPES[t])}<b>${count((s) => s.b.type === t)}</b></div>`).join('')}
    <div class="card">Ready now<b>${count((s) => s.status === 'in')}</b></div>
    <div class="card">With customers<b>${count((s) => s.status === 'hire' || s.status === 'check')}</b></div>
    <div class="card">Moves to do<b style="${todo.length ? 'color:#a1281b' : ''}">${todo.length}</b></div>
  </div>

  <h2>Moves to do</h2>
  <small>All boxes are one shared pool, so a booking can be at a place where its box isn't. Do each move by the date shown (one of your days, with both places open), then press "Done: moved".</small>
  ${todo.length ? `<table><tr><th>Do by</th><th>Box</th><th>From → to</th><th>Why</th><th></th></tr>${todo.map((s) => `<tr>
      <td><strong>${s.move.by ? short(s.move.by) : '<span style="color:#a1281b">No day fits</span>'}</strong></td>
      <td>${e(s.b.label)}<br><small>${e(BOX_TYPES[s.b.type])}</small></td>
      <td>${e(s.move.from.name)} → <strong>${e(s.move.to.name)}</strong>${s.status === 'in' && s.move.from.id === s.b.location_id ? '' : `<br><small>${s.move.freeFrom > today ? `Free from ${short(s.move.freeFrom)}` : nowText(s, today)}</small>`}</td>
      <td>${e(s.move.ref)} collects ${short(s.move.collect)}${s.move.by ? '' : `<br><small>None of your days fit between ${short(s.move.freeFrom)} and ${short(s.move.collect)}</small>`}</td>
      <td>${s.status === 'in' && s.move.from.id === s.b.location_id ? `<form method="post" action="/admin/box/move" class="inline"><input type="hidden" name="id" value="${s.b.id}"><input type="hidden" name="back" value="stock">
        <input type="hidden" name="location_id" value="${s.move.to.id}"><input type="hidden" name="note" value="For ${e(s.move.ref)}"><button class="dark">Done: moved</button></form>` : '<small>After it comes back</small>'}</td></tr>`).join('')}</table>`
    : '<div class="empty">Nothing to move.</div>'}

  <h2>Totals by place</h2>
  <small>Where each box is now (boxes with customers count at the place they were collected from, where they come back to). Customers can book any open place: straight away if a box is there, or with ${r.moveNoticeDays} days' notice if you'd need to move one.</small>
  <table><tr><th>Place</th>${types.map((t) => `<th>${e(BOX_TYPES[t])}</th>`).join('')}<th>Total</th><th>Ready now</th></tr>${totalRows}
    <tr><td><strong>All places</strong></td>${types.map((t) => `<td><strong>${count((s) => s.b.type === t)}</strong></td>`).join('')}<td><strong>${active.length}</strong></td><td><strong>${count((s) => s.status === 'in')}</strong></td></tr></table>

  <h2>Every box</h2>
  <table><tr><th>Box</th><th>Status</th><th>Where it is now</th><th>Next booking</th><th>Move to</th><th>Recent moves</th></tr>
  ${states.map((s) => `<tr${s.b.active ? '' : ' class="past"'}><td><strong>${e(s.b.label)}</strong><br><small>${e(BOX_TYPES[s.b.type])}</small></td>
    <td><span class="pill ${STOCK_STATUS[s.status][1]}">${STOCK_STATUS[s.status][0]}</span></td>
    <td>${nowText(s, today)}</td>
    <td>${s.next ? `${e(s.next.ref)}<br><small>${short(s.next.start_date)} → ${short(s.next.end_date)} at ${e(s.next.loc)}</small>${s.move ? '<br>' + moveText(s.move) : ''}` : '<small>None</small>'}</td>
    <td>${moveForm(s)}</td><td>${recent(s.b.id) || '<small>–</small>'}</td></tr>`).join('') || '<tr><td colspan="6" class="empty">No boxes yet.</td></tr>'}
  </table>

  <h2>Add a box</h2>
  <small>For new boxes you buy. Each gets its own NFC tag link (under Boxes &amp; places) and can be booked at its starting place straight away.</small>
  <form method="post" action="/admin/box" class="add"><input type="hidden" name="back" value="stock"><input name="label" placeholder="Name, e.g. Box 6 (AirTag 6)" required>
   <select name="type">${types.map((t) => `<option value="${t}">${e(BOX_TYPES[t])}</option>`).join('')}</select>
   <select name="location_id" required>${locOptions(null)}</select><button class="dark">Add box</button></form>

  <h2>Move history</h2>
  ${history.length ? `<table><tr><th>When</th><th>Box</th><th>From</th><th>To</th><th>Note</th></tr>${history.map((h) =>
    `<tr><td>${short(h.at.slice(0, 10))} <small>${h.at.slice(11, 16)}</small></td><td>${e(h.label)}</td><td>${e(h.from_name || '–')}</td><td>${e(h.to_name)}</td><td><small>${e(h.note || '')}</small></td></tr>`).join('')}</table>`
    : '<div class="empty">No moves yet.</div>'}`;
}

// ---------- Calendar (six weeks, one row per box) ----------
async function calendar(env, params) {
  const db = env.DB, today = todayUK();
  let from = isYmd(params.get('from') || '') ? params.get('from') : today;
  from = addDays(from, -((new Date(from + 'T00:00:00Z').getUTCDay() + 6) % 7));   // back to Monday
  const days = [...Array(42)].map((_, i) => addDays(from, i));
  const to = days.at(-1);
  const r = await getRules(env);
  const [boxes, bookings, blocks] = await Promise.all([
    db.prepare(`SELECT b.*, l.name AS location_name FROM boxes b JOIN locations l ON l.id = b.location_id ORDER BY b.active DESC, b.type, b.label`).all(),
    db.prepare(`SELECT * FROM bookings WHERE (status = 'confirmed' OR (status = 'pending' AND created_at > datetime('now', '-35 minutes')))
                AND start_date <= ? AND date(end_date, '+' || ? || ' days') >= ?`).bind(to, r.turnaroundDays, from).all(),
    db.prepare(`SELECT * FROM blocked_periods WHERE start_date <= ? AND end_date >= ?`).bind(to, from).all(),
  ]);
  const head = days.map((d) => {
    const wd = new Date(d + 'T00:00:00Z').getUTCDay();
    return `<th class="${wd === 0 || wd === 6 ? 'wk' : ''}${d === today ? ' today' : ''}" title="${short(d)}">${WEEKDAYS[wd][0]}<br>${Number(d.slice(8))}</th>`;
  }).join('');
  const rows = boxes.results.map((b) => {
    const cells = days.map((d) => {
      const k = bookings.results.find((x) => x.box_id === b.id && d >= x.start_date && d <= x.end_date);
      const clean = !k && bookings.results.find((x) => x.box_id === b.id && d > x.end_date && d <= addDays(x.end_date, r.turnaroundDays));
      const blocked = blocks.results.some((p) => d >= p.start_date && d <= p.end_date && (p.location_id == null || p.location_id === b.location_id));
      const cls = [k ? (k.status === 'pending' ? 'pend' : 'bk') : clean ? 'clean' : blocked ? 'blk' : '', d === today ? 'today' : ''].join(' ');
      const title = k ? `${k.ref} ${k.name} (${short(k.start_date)} → ${short(k.end_date)})` : clean ? 'Cleaning / check' : blocked ? 'Blocked' : '';
      const label = k && (d === k.start_date || d === from) ? e(k.ref.replace('BBH-', '')) : '';
      return `<td class="${cls}"${title ? ` title="${e(title)}"` : ''}>${label}</td>`;
    }).join('');
    return `<tr><th class="box">${e(b.label)}${b.active ? '' : ' (off)'}<br><small>${e(BOX_TYPES[b.type])} @ ${e(b.location_name)}</small></th>${cells}</tr>`;
  }).join('');
  const month = new Date(from + 'T00:00:00Z').toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  return `<h1>Calendar</h1>
  <div class="filters"><a href="/admin?tab=calendar&from=${addDays(from, -42)}">← Earlier</a>
    <strong>${short(from)} to ${short(to)}</strong> <small>(${month})</small>
    <a href="/admin?tab=calendar&from=${addDays(from, 42)}">Later →</a> <a href="/admin?tab=calendar">This week</a></div>
  <div class="legend"><span><i style="background:#2b2b23"></i>Booked (hover for details)</span><span><i style="background:#f2ee9e"></i>At checkout</span>
    <span><i style="background:#c9c4bf"></i>Cleaning day</span><span><i class="blk" style="background:repeating-linear-gradient(45deg,#f3b9ae,#f3b9ae 4px,#fff 4px,#fff 8px)"></i>Blocked date</span>
    <span>Open days are set per collection point under Boxes &amp; places</span></div>
  <div class="tl"><table><tr><th class="box">Box</th>${head}</tr>${rows || `<tr><td class="empty" colspan="43">No boxes yet.</td></tr>`}</table></div>`;
}

// ---------- Bookings (search + filters) ----------
async function bookings(env, params) {
  const db = env.DB, today = todayUK();
  const when = params.get('when') || 'upcoming';
  const q = (params.get('q') || '').trim();
  const where = [], binds = [];
  const filters = {
    upcoming: [`k.status = 'confirmed' AND k.end_date >= ? AND k.returned_at IS NULL`, [today]],
    late: [`k.status = 'confirmed' AND k.end_date < ? AND k.returned_at IS NULL AND k.dropped_off_at IS NULL`, [today]],
    check: [`k.status = 'confirmed' AND k.dropped_off_at IS NOT NULL AND k.returned_at IS NULL`, []],
    past: [`k.status = 'confirmed' AND (k.end_date < ? OR k.returned_at IS NOT NULL)`, [today]],
    unpaid: [`k.status IN ('pending', 'expired')`, []],
    cancelled: [`k.status = 'cancelled'`, []],
    all: [`1 = 1`, []],
  };
  const [sql, b] = filters[when] || filters.upcoming;
  where.push(sql); binds.push(...b);
  if (q) {
    where.push(`(k.ref LIKE ? OR k.name LIKE ? OR k.email LIKE ? OR k.phone LIKE ?)`);
    binds.push(...Array(4).fill(`%${q}%`));
  }
  const order = when === 'upcoming' ? 'k.start_date' : 'k.start_date DESC';
  const { results } = await db.prepare(`${BOOKING_SQL} WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT 300`).bind(...binds).all();
  await withEvents(env, results);
  const paid = results.filter((k) => k.status === 'confirmed');
  const back = `bookings&when=${when}`;
  const boxes = await db.prepare(
    `SELECT b.*, l.name AS location_name FROM boxes b JOIN locations l ON l.id = b.location_id WHERE b.active = 1 ORDER BY b.type, b.label`).all();
  const boxOptions = boxes.results.map((x) => `<option value="${x.id}">${e(x.label)} – ${e(BOX_TYPES[x.type])} @ ${e(x.location_name)}</option>`).join('');
  const tabs = [['upcoming', 'Upcoming'], ['check', 'To check'], ['late', 'Late'], ['past', 'Past'], ['unpaid', 'Unpaid checkouts'], ['cancelled', 'Cancelled'], ['all', 'All']];
  return `<h1>Bookings</h1>
  <form class="filters" method="get" action="/admin"><input type="hidden" name="tab" value="bookings">
    ${tabs.map(([id, n]) => `<a href="/admin?tab=bookings&when=${id}${q ? '&q=' + encodeURIComponent(q) : ''}"${id === when ? ' style="font-weight:700;color:#000"' : ''}>${n}</a>`).join(' · ')}
    <input type="hidden" name="when" value="${e(when)}"><input name="q" value="${e(q)}" placeholder="Search name, email, ref, phone" size="30"><button>Search</button></form>
  <div class="cards"><div class="card">Bookings<b>${results.length}</b></div><div class="card">Paid hires<b>${paid.length}</b></div>
    <div class="card">Takings<b>${pounds(paid.reduce((s, k) => s + k.price_pence, 0))}</b></div></div>
  ${bookingTable(results, today, back)}
  <h2>Add a booking by hand</h2>
  <small>For bookings taken outside the website (for example moved over from Booqable). The price follows the hire length: 7 days £99, 10 days £135.</small>
  <form method="post" action="/admin/booking" class="add"><input type="hidden" name="back" value="${back}">
    <select name="box_id" required>${boxOptions || '<option value="">Add a box first</option>'}</select>
    <label>Collect <input type="date" name="start" required></label>
    <select name="days">${Object.entries(HIRES).map(([d, p]) => `<option value="${d}">${d} days (${pounds(p)})</option>`).join('')}</select>
    <select name="paid"><option value="yes">Paid</option><option value="no">Free / not paid (£0)</option></select>
    <input name="name" placeholder="Name" required><input name="email" type="email" placeholder="Email" required><input name="phone" placeholder="Phone">
    <input name="ref" placeholder="Ref (optional)"><input name="notes" placeholder="Note (optional)"><button class="dark">Add booking</button></form>`;
}

// ---------- Clients ----------
async function clients(env, params) {
  const q = (params.get('q') || '').trim();
  const { results } = await env.DB.prepare(
    `SELECT lower(email) AS email, MAX(name) AS name, MAX(phone) AS phone, COUNT(*) AS hires,
            SUM(price_pence) AS pence, MIN(created_at) AS first_seen, MAX(start_date) AS latest
       FROM bookings WHERE status = 'confirmed' ${q ? 'AND (name LIKE ?1 OR email LIKE ?1 OR phone LIKE ?1)' : ''}
      GROUP BY lower(email) ORDER BY latest DESC LIMIT 500`
  ).bind(...(q ? [`%${q}%`] : [])).all();
  return `<h1>Clients</h1>
  <form class="filters" method="get" action="/admin"><input type="hidden" name="tab" value="clients">
    <input name="q" value="${e(q)}" placeholder="Search name, email, phone" size="30"><button>Search</button>
    <small>Everyone with a paid booking. ${results.length} shown.</small></form>
  ${results.length ? `<table><tr><th>Name</th><th>Email</th><th>Phone</th><th>Hires</th><th>Spent</th><th>Latest collection</th><th>First booked</th></tr>
  ${results.map((c) => `<tr><td><a href="/admin?tab=bookings&when=all&q=${encodeURIComponent(c.email)}">${e(c.name)}</a></td><td>${e(c.email)}</td><td>${e(c.phone || '')}</td>
    <td>${c.hires}</td><td>${pounds(c.pence)}</td><td>${short(c.latest)}</td><td>${e(String(c.first_seen).slice(0, 10))}</td></tr>`).join('')}</table>`
    : '<div class="empty">No clients yet.</div>'}`;
}

// ---------- Boxes, collection points, takings per place ----------
async function inventory(env) {
  const db = env.DB, today = todayUK();
  // Give every box and collection point a random NFC tag code, once
  for (const t of ['boxes', 'locations']) {
    const { results } = await db.prepare(`SELECT id FROM ${t} WHERE tag_code IS NULL`).all();
    for (const r of results) await db.prepare(`UPDATE ${t} SET tag_code = ? WHERE id = ?`).bind(makeTagCode(), r.id).run();
  }
  const SITE = 'https://bikeboxhire.io';
  const [locations, boxes] = await Promise.all([
    db.prepare(`SELECT * FROM locations ORDER BY active DESC, city, name`).all(),
    db.prepare(`SELECT b.*, l.name AS location_name FROM boxes b JOIN locations l ON l.id = b.location_id ORDER BY b.active DESC, b.type, b.label`).all(),
  ]);
  const commission = Number(env.SHOP_COMMISSION ?? 0.25);
  const perLocation = await db.prepare(
    `SELECT l.id, l.name, l.city, l.kind,
            SUM(k.start_date >= date(?, 'start of month')) AS month_count,
            SUM(CASE WHEN k.start_date >= date(?, 'start of month') THEN k.price_pence ELSE 0 END) AS month_pence,
            COUNT(k.id) AS all_count, COALESCE(SUM(k.price_pence), 0) AS all_pence
       FROM locations l LEFT JOIN bookings k ON k.location_id = l.id AND k.status = 'confirmed'
      GROUP BY l.id ORDER BY all_pence DESC`
  ).bind(today, today).all();
  const kindName = { shop: 'Bike shop', locker: 'Self-storage locker' };
  const locOptions = locations.results.filter((l) => l.active)
    .map((l) => `<option value="${l.id}">${e(l.name)} (${e(l.city)})</option>`).join('');
  const typeOptions = Object.entries(BOX_TYPES).map(([id, n]) => `<option value="${id}">${e(n)}</option>`).join('');

  return `<h1>Boxes &amp; places</h1>
  <h2>Boxes</h2>
  <table><tr><th>Box</th><th>Type</th><th>NFC tag link (write onto the box sticker)</th><th>Kept at</th><th>Status</th><th></th></tr>
  ${boxes.results.map((b) => `<tr><td>${e(b.label)}</td><td>${e(BOX_TYPES[b.type])}</td><td><code>${SITE}/t/${e(b.tag_code)}</code></td><td>${e(b.location_name)}
    <form method="post" action="/admin/box/move" class="inline"><input type="hidden" name="id" value="${b.id}"><input type="hidden" name="back" value="inventory"><select name="location_id">${locOptions}</select><button>Move</button></form></td>
    <td>${b.active ? 'Available' : 'Off (repair/retired)'}</td><td>${btn('/admin/box/toggle', b.id, b.active ? 'Switch off' : 'Switch on', 'inventory')}</td></tr>`).join('') || '<tr><td colspan="6" class="empty">No boxes yet. Add a collection point first, then your boxes.</td></tr>'}
  </table>
  <form method="post" action="/admin/box" class="add"><input type="hidden" name="back" value="inventory"><input name="label" placeholder="Label, e.g. Box 1 (tracker 1)" required>
   <select name="type">${typeOptions}</select><select name="location_id" required>${locOptions}</select><button class="dark">Add box</button></form>

  <h2>Collection points</h2>
  <small>Customers choose from these on the booking page, grouped into bike shops and self-storage lockers. Each needs at least one box kept there to show free days.</small>
  <table><tr><th>Name</th><th>City</th><th>Type</th><th>Address</th><th>Open for collection and return</th><th>Boxes kept here</th><th>NFC counter tag and staff PIN</th><th></th></tr>
  ${locations.results.map((l) => `<tr${l.active ? '' : ' class="past"'}><td>${e(l.name)}</td><td>${e(l.city)}</td><td>${kindName[l.kind] || e(l.kind)}</td><td>${e(l.address || '')}</td>
    <td><form method="post" action="/admin/location/days" class="inline"><input type="hidden" name="id" value="${l.id}"><input type="hidden" name="back" value="inventory">
      ${hoursForm(l)} <button>Save days and hours</button></form></td>
    <td>${boxes.results.filter((b) => b.location_id === l.id && b.active).length}</td>
    <td><code>${SITE}/p/${e(l.tag_code)}</code><br>
      ${l.kind === 'locker' ? '<small>No staff: you check these returns in Bookings.</small>' : `<small>PIN ${l.pin_hash ? 'set' : '<strong style="color:#a1281b">not set</strong>'}</small>
      <form method="post" action="/admin/location/pin" class="inline"><input type="hidden" name="id" value="${l.id}"><input type="hidden" name="back" value="inventory">
      <input name="pin" inputmode="numeric" placeholder="New 6-digit PIN" size="12" required><button>${l.pin_hash ? 'Change' : 'Set'} PIN</button></form>`}</td>
    <td>${btn('/admin/location/toggle', l.id, l.active ? 'Hide from booking' : 'Show on booking', 'inventory')}</td></tr>`).join('') || '<tr><td colspan="8" class="empty">None yet.</td></tr>'}
  </table>
  <small>NFC: write each link onto an NTAG215 sticker with the free NXP TagWriter app (choose "Link"), then lock it. Box stickers go on the box; the counter sticker goes by the till (or inside the locker).</small><br>
  <small>Ask each partner shop which days they open before you list them. Self-storage lockers default to ${dayList(DEFAULT_OPEN_DAYS.locker)}, the days you can collect boxes yourself.</small>
  <form method="post" action="/admin/location" class="add"><input type="hidden" name="back" value="inventory"><input name="name" placeholder="Name, e.g. Leith Cycle Co." required>
   <input name="city" placeholder="City" required><select name="kind"><option value="shop">Bike shop</option><option value="locker">Self-storage locker</option></select>
   <input name="address" placeholder="Address (shown on booking page and email)" size="40">
   <span>Open: ${dayBoxes('open_day', [])}</span> <small>(leave blank for the default)</small><button class="dark">Add collection point</button></form>

  <h2>Takings and commission by collection point</h2>
  <small>"This month" counts hires collected this calendar month. Commission is what you owe the shop (${Math.round(commission * 100)}%; lockers earn none).</small>
  <table><tr><th>Collection point</th><th>Hires this month</th><th>Takings</th><th>Commission owed</th><th>Hires all time</th><th>Takings</th><th>Commission</th></tr>
  ${perLocation.results.map((r) => {
    const rate = r.kind === 'shop' ? commission : 0;
    return `<tr><td>${e(r.name)} <small>(${e(r.city)}, ${kindName[r.kind] || e(r.kind)})</small></td>
      <td>${r.month_count || 0}</td><td>${pounds(r.month_pence || 0)}</td><td>${pounds(Math.round((r.month_pence || 0) * rate))}</td>
      <td>${r.all_count}</td><td>${pounds(r.all_pence)}</td><td>${pounds(Math.round(r.all_pence * rate))}</td></tr>`;
  }).join('') || '<tr><td colspan="7" class="empty">None yet.</td></tr>'}</table>`;
}

// ---------- Blocked dates ("away mode") ----------
async function blocked(env) {
  const db = env.DB, today = todayUK();
  const [periods, locations] = await Promise.all([
    db.prepare(`SELECT p.*, l.name AS location_name FROM blocked_periods p LEFT JOIN locations l ON l.id = p.location_id ORDER BY p.start_date`).all(),
    db.prepare(`SELECT * FROM locations WHERE active = 1 ORDER BY city, name`).all(),
  ]);
  return `<h1>Blocked dates</h1>
  <p class="muted">No one can collect or return on these days, for example while you're away or a shop is closed. Existing bookings aren't changed, so check the Calendar for any that fall on them.</p>
  <table><tr><th>From</th><th>Until (inclusive)</th><th>Where</th><th>Reason</th><th></th></tr>
  ${periods.results.map((p) => `<tr${p.end_date < today ? ' class="past"' : ''}><td>${short(p.start_date)}</td><td>${short(p.end_date)}</td>
    <td>${p.location_name ? e(p.location_name) : 'Everywhere'}</td><td>${e(p.reason || '')}</td>
    <td>${btn('/admin/blocked/delete', p.id, 'Remove', 'blocked', 'Remove these blocked dates?')}</td></tr>`).join('') || '<tr><td colspan="5" class="empty">No blocked dates.</td></tr>'}
  </table>
  <form method="post" action="/admin/blocked" class="add"><input type="hidden" name="back" value="blocked">
    <label>From <input type="date" name="start_date" required></label><label>Until <input type="date" name="end_date" required></label>
    <select name="location_id"><option value="">Everywhere</option>${locations.results.map((l) => `<option value="${l.id}">${e(l.name)}</option>`).join('')}</select>
    <input name="reason" placeholder="Reason, e.g. Affordable Art Fair"><button class="dark">Block these dates</button></form>`;
}

// ---------- Settings ----------
// One row per weekday: tick if open, with opening and closing times
function hoursForm(l) {
  const hours = openHours(l);
  const fallback = (DEFAULT_HOURS[l.kind] || DEFAULT_HOURS.shop).split('-');
  return '<div class="hours">' + [1, 2, 3, 4, 5, 6, 0].map((d) => {
    const [from, to] = (hours[d] || '').split('-');
    return `<label><input type="checkbox" name="open_day" value="${d}"${hours[d] ? ' checked' : ''}> ${WEEKDAYS[d].slice(0, 3)}</label>
      <input type="time" name="from_${d}" value="${from || fallback[0]}"> to <input type="time" name="to_${d}" value="${to || fallback[1]}"><br>`;
  }).join('') + '</div>';
}

const dayBoxes = (name, chosen) => [1, 2, 3, 4, 5, 6, 0].map((d) =>
  `<label><input type="checkbox" name="${name}" value="${d}"${chosen.includes(d) ? ' checked' : ''}> ${WEEKDAYS[d].slice(0, 3)}</label>`).join(' ');

async function settings(env) {
  const r = await getRules(env);
  const videos = (await env.DB.prepare(`SELECT value FROM settings WHERE key = ?`).bind(VIDEO_SETTING).first())?.value || '';
  return `<h1>Settings</h1>
  <h2>How-to videos on the customer's hire page</h2>
  <p class="muted">One per line: a title, a | and a link (YouTube, Vimeo or any https:// link). Leave empty to show "videos coming soon".</p>
  <form method="post" action="/admin/videos"><input type="hidden" name="back" value="settings">
    <textarea name="videos" rows="4" cols="80" placeholder="How to pack a road bike | https://youtu.be/...">${e(videos)}</textarea><br><button class="dark">Save videos</button></form>
  <h2>Days you can move boxes yourself</h2>
  <p class="muted">Used for "needs moving" suggestions on the Dashboard, so you're never asked to move a box on a day you can't do.
   Collection and return days are set for each collection point under <a href="/admin?tab=inventory">Boxes &amp; places</a>.</p>
  <form method="post" action="/admin/settings" class="add"><input type="hidden" name="back" value="settings">
    ${dayBoxes('my_day', r.myDays)}<br>
    <label>Notice for bookings that need a box moving: <input type="number" name="move_notice_days" min="1" max="30" value="${r.moveNoticeDays}" style="width:70px"> days</label>
    <small>All boxes are one shared pool. A customer can book any open place: straight away if a box of that type is there, or with this much notice if you'd need to move one (on one of the days above).</small><br>
    <button class="dark">Save</button></form>
  <h2>Fixed rules</h2>
  <table><tr><td>Prices</td><td>${Object.entries(HIRES).map(([d, p]) => `${d} days: ${pounds(p)}`).join(' · ')}</td></tr>
   <tr><td>Return day</td><td>Same weekday for a 7-day hire (Monday → next Monday), three weekdays later for a 10-day hire (Monday → Thursday).
     If the return falls on a day the collection point is closed or blocked, it moves to the next open day at no extra charge.</td></tr>
   <tr><td>New self-storage lockers</td><td>Open ${dayList(DEFAULT_OPEN_DAYS.locker)} unless you change them</td></tr>
   <tr><td>Cleaning gap between hires</td><td>${r.turnaroundDays} day(s)</td></tr>
   <tr><td>Earliest booking</td><td>${r.minNoticeDays} day(s) ahead</td></tr>
   <tr><td>Shop commission</td><td>${Math.round(Number(env.SHOP_COMMISSION ?? 0.25) * 100)}%</td></tr></table>
  <small>These are set in the code (wrangler.jsonc and src/booking.js). Ask Claude to change them.</small>`;
}

// ---------- Enquiries and card charges ----------
async function enquiries(env) {
  const db = env.DB;
  const [enq, charges] = await Promise.all([
    db.prepare(`SELECT * FROM enquiries ORDER BY id DESC LIMIT 50`).all(),
    db.prepare(`SELECT c.*, k.ref FROM charges c JOIN bookings k ON k.id = c.booking_id ORDER BY c.id DESC LIMIT 50`).all(),
  ]);
  return `<h1>Enquiries</h1>
  <table><tr><th>When</th><th>Form</th><th>From</th><th>Details</th></tr>
  ${enq.results.map((q) => `<tr><td>${e(q.created_at)}</td><td>${e(q.form_type)}</td><td>${e(q.name)}<br><small>${e(q.email)} ${e(q.phone || '')}</small></td>
    <td>${e([q.company, q.location, q.boxes && q.boxes + ' boxes', q.message].filter(Boolean).join(' · '))}</td></tr>`).join('') || '<tr><td colspan="4" class="empty">None.</td></tr>'}
  </table>
  <h2>Card charges (damage, late returns)</h2>
  <table><tr><th>When</th><th>Booking</th><th>Amount</th><th>Reason</th><th>Result</th></tr>
  ${charges.results.map((c) => `<tr><td>${e(c.created_at)}</td><td>${e(c.ref)}</td><td>${pounds(c.amount_pence)}</td><td>${e(c.reason)}</td><td>${e(c.status)}</td></tr>`).join('') || '<tr><td colspan="5" class="empty">None.</td></tr>'}
  </table>`;
}

function html(body) {
  return new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}
