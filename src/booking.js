/**
 * Our own booking system (replaces Booqable).
 *
 * How a booking flows:
 *  1. The booking page asks /api/booking-options for locations and rules.
 *  2. As the customer picks a box type, hire length and date, the page asks
 *     /api/calendar which days have a free box at the chosen collection point.
 *  3. On "Continue to payment", /api/checkout reserves one specific box for
 *     35 minutes (status "pending") and sends the customer to Stripe.
 *     Stripe takes the hire fee and saves the card for any damage charge.
 *  4. Stripe tells us it's paid via /api/stripe-webhook. We mark the booking
 *     "confirmed" and email the customer and us.
 */
import { ensureSchema } from './db.js';
import { stripe, verifyWebhook } from './stripe.js';
import { sendEmail, escapeHtml } from './email.js';
import { makePickupCode, hireLink } from './tokens.js';

export const HIRES = { 7: 9900, 10: 13500 };               // days -> price in pence
export const BOX_TYPES = { 'road-gravel': 'Road & Gravel', 'tt-aero': 'TT & Triathlon' };
const PENDING_MINUTES = 35;                                 // Stripe checkout lasts 30

export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// Default open days for a new collection point (0=Sun 1=Mon … 6=Sat).
// Self-storage lockers: Hugo moves those boxes himself and can't do
// Tuesdays or Wednesdays. Bike shops: set each shop's real days in /admin.
export const DEFAULT_OPEN_DAYS = { locker: [1, 4, 5], shop: [1, 2, 3, 4, 5, 6] };
// Placeholder hours until each place's real hours are set in /admin
export const DEFAULT_HOURS = { locker: '08:00-20:00', shop: '10:00-17:00' };

export async function getRules(env) {
  let mine = null;
  try {
    mine = await env.DB.prepare(`SELECT value FROM settings WHERE key = 'my_days'`).first();
  } catch { /* settings table not there yet */ }
  return {
    myDays: parseDays(mine?.value ?? '1,4,5'),              // days Hugo can move boxes
    turnaroundDays: Number(env.TURNAROUND_DAYS ?? 1),       // days to check & clean between hires
    minNoticeDays: Number(env.MIN_NOTICE_DAYS ?? 1),        // earliest collection = today + this
    maxAheadDays: 365,
  };
}

export function parseDays(text) {
  return [...new Set(String(text ?? '').split(',').filter((x) => x !== '').map(Number))]
    .filter((n) => n >= 0 && n <= 6).sort();
}
/** The days a collection point is open for collections and returns. */
export function openDays(loc) {
  const days = parseDays(loc?.open_days);
  return days.length ? days : DEFAULT_OPEN_DAYS[loc?.kind] || DEFAULT_OPEN_DAYS.shop;
}

/** "Mondays, Thursdays and Fridays" (week starting Monday) */
export function dayList(days) {
  const names = [...days].sort((x, y) => ((x + 6) % 7) - ((y + 6) % 7)).map((d) => WEEKDAYS[d] + 's');
  return names.length > 1 ? names.slice(0, -1).join(', ') + ' and ' + names.at(-1) : names[0] || 'no days';
}

/** Opening hours for each open day: { 1: '10:00-17:00', ... } */
export function openHours(loc) {
  let saved = {};
  try { saved = JSON.parse(loc?.open_hours || '{}') || {}; } catch { /* ignore */ }
  const fallback = DEFAULT_HOURS[loc?.kind] || DEFAULT_HOURS.shop;
  return Object.fromEntries(openDays(loc).map((d) => [d, /^\d\d:\d\d-\d\d:\d\d$/.test(saved[d] || '') ? saved[d] : fallback]));
}
/** '17:30' -> '5.30pm' */
export function prettyTime(t) {
  const [h, m] = t.split(':').map(Number);
  return `${h % 12 || 12}${m ? '.' + String(m).padStart(2, '0') : ''}${h < 12 ? 'am' : 'pm'}`;
}
/** '10am to 5pm' on that date, or null if closed */
export function hoursOn(loc, ymd) {
  const h = openHours(loc)[weekday(ymd)];
  return h ? h.split('-').map(prettyTime).join(' to ') : null;
}

export const weekday = (ymd) => new Date(ymd + 'T00:00:00Z').getUTCDay();

/**
 * Return day for a hire. A 7-day hire collected on Monday the 11th is due
 * back on Monday the 18th (7 full days away; Booqable counted the
 * collection day as day 1). If that day is closed or blocked at the
 * collection point, it moves to the next open day at no extra charge,
 * e.g. a 10-day hire from Thursday is due Sunday, so it comes back Monday.
 */
export function returnDate(start, days, loc, periods = []) {
  const open = openDays(loc);
  let d = addDays(start, days);
  for (let i = 0; i < 14 && (!open.includes(weekday(d)) || blockedOn(periods, loc?.id, d)); i++) d = addDays(d, 1);
  return d;
}

// ---------- Dates (all in UK time, as YYYY-MM-DD text) ----------
export function todayUK() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date());
}
export function addDays(ymd, n) {
  const d = new Date(ymd + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function isDate(s) {
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(new Date(s + 'T00:00:00Z')) &&
    new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
}
export function prettyDate(ymd) {
  return new Date(ymd + 'T00:00:00Z').toLocaleDateString('en-GB', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
  });
}
export const pounds = (p) => '£' + (p / 100).toFixed(2);

/** Checks a requested hire. Returns an error message, or null if it's fine. */
function checkRequest(r, { type, days, start }, loc) {
  if (!BOX_TYPES[type]) return 'Please choose a box type.';
  if (!HIRES[days]) return 'Please choose a 7 or 10-day hire.';
  if (!loc) return 'Please choose a collection point.';
  if (!isDate(start)) return 'Please choose a collection date.';
  const today = todayUK();
  if (start < addDays(today, r.minNoticeDays)) return 'That date is too soon. Please choose a later collection date.';
  if (start > addDays(today, r.maxAheadDays)) return 'Bookings open up to a year ahead.';
  if (!openDays(loc).includes(weekday(start))) return `${loc.name} is open for collections on ${dayList(openDays(loc))}. Please pick one of those days.`;
  return null;
}

async function getLocation(env, id) {
  return id ? env.DB.prepare(`SELECT * FROM locations WHERE id = ? AND active = 1`).bind(id).first() : null;
}

/** Blocked periods (holidays, closures) that cover any day from..to. */
export async function blockedPeriods(env, from, to) {
  const { results } = await env.DB.prepare(
    `SELECT start_date, end_date, location_id FROM blocked_periods WHERE end_date >= ? AND start_date <= ?`
  ).bind(from, to).all();
  return results;
}
/** True if this day is blocked at this location (or everywhere). */
function blockedOn(periods, locationId, d) {
  return periods.some((p) => (p.location_id == null || p.location_id === locationId) && d >= p.start_date && d <= p.end_date);
}

/**
 * SQL that is true when box `b` is already taken for the dates ?start..?end.
 * A booking blocks its box from collection day until return day plus the
 * turnaround days. Unpaid checkouts only block for 35 minutes.
 */
export const BUSY = `EXISTS (
  SELECT 1 FROM bookings k
  WHERE k.box_id = b.id
    AND (k.status = 'confirmed'
         OR (k.status = 'pending' AND k.created_at > datetime('now', '-${PENDING_MINUTES} minutes')))
    AND k.start_date < date(?2, '+' || ?3 || ' days')
    AND date(k.end_date, '+' || ?3 || ' days') > ?1
)`;

// ---------- Public API ----------

export async function bookingOptions(env) {
  await ensureSchema(env.DB);
  const { results } = await env.DB.prepare(
    `SELECT id, name, city, kind, address, open_days FROM locations WHERE active = 1 ORDER BY city, name`
  ).all();
  const r = await getRules(env);
  return json({
    locations: results.map(({ open_days, ...l }) => ({ ...l, openDays: openDays({ ...l, open_days }), openDayNames: dayList(openDays({ ...l, open_days })) })),
    hires: Object.entries(HIRES).map(([days, pence]) => ({ days: Number(days), pence })),
    boxTypes: Object.entries(BOX_TYPES).map(([id, name]) => ({ id, name })),
    earliest: addDays(todayUK(), r.minNoticeDays),
    latest: addDays(todayUK(), r.maxAheadDays),
  });
}

/**
 * Availability calendar for one box type, hire length and collection point.
 * Returns how many boxes are free on each possible collection day from
 * `from` for about two months, so the booking page can colour the days.
 */
export async function calendar(request, env) {
  await ensureSchema(env.DB);
  const q = new URL(request.url).searchParams;
  const type = q.get('type'), days = Number(q.get('days')), locationId = Number(q.get('location_id'));
  if (!BOX_TYPES[type] || !HIRES[days] || !locationId) return json({ error: 'Choose a box, hire length and collection point.' }, 400);
  const loc = await getLocation(env, locationId);
  if (!loc) return json({ error: 'That collection point isn\'t available.' }, 400);
  const r = await getRules(env);
  const open = openDays(loc);
  const today = todayUK();
  const earliest = addDays(today, r.minNoticeDays), latest = addDays(today, r.maxAheadDays);
  let from = isDate(q.get('from') || '') ? q.get('from') : earliest;
  if (from < today) from = today;
  const to = addDays(from, 70);

  const { results: boxes } = await env.DB.prepare(
    `SELECT b.id FROM boxes b JOIN locations l ON l.id = b.location_id
      WHERE b.active = 1 AND l.active = 1 AND b.type = ? AND b.location_id = ?`
  ).bind(type, locationId).all();
  const { results: taken } = boxes.length ? await env.DB.prepare(
    `SELECT box_id, start_date, end_date FROM bookings
      WHERE box_id IN (${boxes.map(() => '?').join(',')})
        AND (status = 'confirmed' OR (status = 'pending' AND created_at > datetime('now', '-${PENDING_MINUTES} minutes')))
        AND end_date >= date(?, '-30 days') AND start_date <= date(?, '+30 days')`
  ).bind(...boxes.map((b) => b.id), from, to).all() : { results: [] };
  const periods = await blockedPeriods(env, from, addDays(to, days + 14));

  const dates = {}, returns = {};
  for (let d = from; d <= to; d = addDays(d, 1)) {
    if (d < earliest || d > latest || !open.includes(weekday(d))) continue;
    if (blockedOn(periods, locationId, d)) { dates[d] = 0; continue; }
    const end = returnDate(d, days, loc, periods);
    returns[d] = end;
    // Same rule as BUSY below: a hire blocks its box until return day + turnaround
    const t = r.turnaroundDays;
    dates[d] = boxes.filter((b) => !taken.some((k) => k.box_id === b.id &&
      k.start_date < addDays(end, t) && addDays(k.end_date, t) > d)).length;
  }
  return json({ from, to, earliest, latest, days, dates, returns, openDayNames: dayList(open) });
}

export async function checkout(request, env) {
  await ensureSchema(env.DB);
  let body;
  try { body = await request.json(); } catch { return json({ error: 'Invalid request' }, 400); }

  const req = {
    type: String(body.type || ''), days: Number(body.days), start: String(body.start || ''),
    locationId: Number(body.location_id),
    name: String(body.name || '').trim().slice(0, 200),
    email: String(body.email || '').trim().slice(0, 200),
    phone: String(body.phone || '').trim().slice(0, 50),
  };
  const r = await getRules(env);
  const loc = await getLocation(env, req.locationId);
  const problem = checkRequest(r, req, loc);
  if (problem) return json({ error: problem }, 400);
  if (!req.name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(req.email)) return json({ error: 'Please enter your name and a valid email.' }, 400);
  if (body.terms !== true) return json({ error: 'Please agree to the Terms & Conditions.' }, 400);

  const periods = await blockedPeriods(env, req.start, addDays(req.start, req.days + 14));
  const end = returnDate(req.start, req.days, loc, periods);
  if (blockedOn(periods, loc.id, req.start)) {
    return json({ error: 'Sorry, collections or returns aren\'t possible on those dates. Please choose another date.' }, 409);
  }
  const price = HIRES[req.days];   // price always comes from the hire length, never from the browser
  const ref = makeRef();

  // Reserve one free box in a single step, so two people can't get the same box.
  const reserved = await env.DB.prepare(
    `INSERT INTO bookings (ref, status, box_id, location_id, box_type, start_date, end_date, hire_days, price_pence, name, email, phone)
     SELECT ?5, 'pending', b.id, b.location_id, b.type, ?1, ?2, ?6, ?7, ?8, ?9, ?10
       FROM boxes b JOIN locations l ON l.id = b.location_id
      WHERE b.active = 1 AND l.active = 1 AND b.type = ?4 AND b.location_id = ?11 AND NOT ${BUSY}
      LIMIT 1
     RETURNING id`
  ).bind(req.start, end, r.turnaroundDays, req.type, ref, req.days, price,
         req.name, req.email, req.phone, req.locationId).first();

  if (!reserved) {
    return json({ error: 'Sorry, that box has just been booked for those dates. Please try another date or collection point.' }, 409);
  }

  const origin = new URL(request.url).origin;
  let session;
  try {
    session = await stripe(env, 'POST', 'checkout/sessions', {
      mode: 'payment',
      client_reference_id: ref,
      customer_email: req.email,
      customer_creation: 'always',
      line_items: { 0: {
        quantity: 1,
        price_data: {
          currency: 'gbp',
          unit_amount: price,
          product_data: {
            name: `Bike box hire: ${BOX_TYPES[req.type]}, ${req.days} days`,
            description: `Collect ${prettyDate(req.start)}, return ${prettyDate(end)}. Booking ${ref}.`,
          },
        },
      } },
      // Saves the card so we can charge for damage later (the deposit).
      payment_intent_data: {
        setup_future_usage: 'off_session',
        description: `Bike box hire ${ref}`,
        metadata: { booking_ref: ref },
      },
      custom_text: { submit: { message:
        'No deposit is taken today. Your card is saved securely by Stripe so we can charge up to £200 if the box is damaged or returned late, as set out in our Terms.' } },
      metadata: { booking_id: reserved.id, booking_ref: ref },
      expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
      success_url: `${origin}/book/confirmed/?ref=${ref}&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/book/?cancelled=1`,
    });
  } catch (err) {
    console.error('Stripe checkout failed', err.message);
    await env.DB.prepare(`UPDATE bookings SET status = 'cancelled', notes = 'Stripe checkout failed' WHERE id = ?`).bind(reserved.id).run();
    return json({ error: 'We couldn\'t start the payment. Please try again, or email hello@bikeboxhire.io.' }, 502);
  }

  await env.DB.prepare(`UPDATE bookings SET stripe_session_id = ? WHERE id = ?`).bind(session.id, reserved.id).run();
  return json({ url: session.url });
}

/** The confirmation page asks for its booking. The Stripe session id proves it's theirs. */
export async function bookingStatus(request, env) {
  await ensureSchema(env.DB);
  const q = new URL(request.url).searchParams;
  const row = await env.DB.prepare(
    `SELECT k.id, k.ref, k.status, k.box_type, k.start_date, k.end_date, k.hire_days, k.price_pence, k.pickup_code,
            l.name AS location_name, l.city, l.address
       FROM bookings k JOIN locations l ON l.id = k.location_id
      WHERE k.ref = ? AND k.stripe_session_id = ?`
  ).bind(q.get('ref') || '', q.get('session_id') || '').first();
  if (!row) return json({ error: 'Booking not found' }, 404);
  if (row.status !== 'confirmed') row.pickup_code = null;
  const hire_link = row.status === 'confirmed' ? await hireLink(env, row, new URL(request.url).origin) : null;
  delete row.id;
  return json({ ...row, hire_link, box_name: BOX_TYPES[row.box_type] });
}

export async function stripeWebhook(request, env) {
  await ensureSchema(env.DB);
  const event = await verifyWebhook(request, env);
  if (!event) return json({ error: 'Bad signature' }, 400);
  const session = event.data?.object || {};
  const bookingId = Number(session.metadata?.booking_id);

  if (event.type === 'checkout.session.completed' && session.payment_status === 'paid' && bookingId) {
    // Find which saved card to charge later, if there's ever damage.
    let paymentMethod = null;
    if (session.payment_intent) {
      const pi = await stripe(env, 'GET', `payment_intents/${session.payment_intent}`);
      paymentMethod = pi.payment_method;
    }
    const updated = await env.DB.prepare(
      `UPDATE bookings SET status = 'confirmed', stripe_customer_id = ?, stripe_payment_intent_id = ?,
              stripe_payment_method_id = ?, pickup_code = COALESCE(pickup_code, ?)
        WHERE id = ? AND status != 'confirmed' RETURNING id`
    ).bind(session.customer || null, session.payment_intent || null, paymentMethod, await makePickupCode(env.DB), bookingId).first();
    // Only email once, even if Stripe sends the same event twice.
    if (updated) await sendBookingEmails(env, bookingId, new URL(request.url).origin);
  }

  if (event.type === 'checkout.session.expired' && bookingId) {
    await env.DB.prepare(`UPDATE bookings SET status = 'expired' WHERE id = ? AND status = 'pending'`).bind(bookingId).run();
  }

  return json({ received: true });
}

async function sendBookingEmails(env, bookingId, origin) {
  const k = await sendCustomerEmail(env, bookingId, origin);
  if (!k) return;
  await sendEmail(env, {
    to: env.NOTIFY_TO,
    subject: `New booking ${k.ref}: ${BOX_TYPES[k.box_type]}, ${prettyDate(k.start_date)}`,
    text: [...k.lines, `Physical box: ${k.box_label}`, `Customer: ${k.name}, ${k.email}, ${k.phone || 'no phone'}`].join('\n'),
    replyTo: k.email,
  });
}

// The customer's confirmation, with their pick-up code. Also used by
// "Resend confirmation" in /admin.
export async function sendCustomerEmail(env, bookingId, origin = 'https://bikeboxhire.io') {
  const k = await env.DB.prepare(
    `SELECT k.*, l.name AS location_name, l.city, l.address, l.kind AS location_kind, l.open_days, l.open_hours, b.label AS box_label
       FROM bookings k JOIN locations l ON l.id = k.location_id JOIN boxes b ON b.id = k.box_id
      WHERE k.id = ?`
  ).bind(bookingId).first();
  if (!k) return;
  const where = [k.location_name, k.address, k.city].filter(Boolean).join(', ');
  const loc = { kind: k.location_kind, open_days: k.open_days, open_hours: k.open_hours };
  const at = (d) => prettyDate(d) + (hoursOn(loc, d) ? `, ${hoursOn(loc, d)}` : '');
  const myHire = await hireLink(env, k, origin);
  const tag = k.location_kind === 'locker' ? 'the tag inside the locker' : 'the tag on the shop counter';
  const lines = [
    `Pick-up code: ${k.pickup_code}`,
    `Booking reference: ${k.ref}`,
    `Box: ${BOX_TYPES[k.box_type]}`,
    `Collect: ${at(k.start_date)}`,
    `Return by: ${at(k.end_date)}`,
    `Collection point: ${where}`,
    `Paid: ${pounds(k.price_pence)}`,
  ];

  await sendEmail(env, {
    to: k.email,
    subject: `Your bike box is booked (${k.ref})`,
    text: [`Hi ${k.name},`, '', 'Thanks for booking with BikeBoxHire.io. Here are your details:', '', ...lines, '',
      `Your hire page (dates, address, map and a race packing checklist): ${myHire}`, '',
      `Collecting: tap your phone on the BikeBoxHire.io tag on the box and type your pick-up code, ${k.pickup_code}.`,
      `Dropping off: tap ${tag} and type the same code. Keep it to yourself: it's what proves the box is yours.`,
      'We\'ll send your GPS tracking link shortly after collection.',
      'Damage deposit: no money was taken. Your card is saved securely with Stripe and is only charged (up to £200) if the box is damaged or returned late, as set out in our Terms: https://bikeboxhire.io/terms/',
      'Need more time? Message us before your return date to extend for £15 per day.', '',
      'Questions? Just reply to this email.', '', 'BikeBoxHire.io'].join('\n'),
    html: `<p>Hi ${escapeHtml(k.name)},</p><p>Thanks for booking with BikeBoxHire.io. Here are your details:</p>
      <p>${lines.map(escapeHtml).join('<br>')}</p>
      <p style="font-size:15px">Your pick-up code</p><p style="font-size:32px;font-weight:bold;letter-spacing:6px;margin:0 0 12px">${escapeHtml(k.pickup_code)}</p>
      <p><a href="${escapeHtml(myHire)}" style="display:inline-block;background:#000;color:#fff;padding:12px 20px;text-decoration:none;font-weight:bold">Open your hire page</a><br><small>Dates, address and map, packing steps and a race checklist.</small></p>
      <p><strong>Collecting:</strong> tap your phone on the BikeBoxHire.io tag on the box and type this code.<br>
      <strong>Dropping off:</strong> tap ${escapeHtml(tag)} and type the same code. Keep it to yourself: it's what proves the box is yours.</p>
      <p>We'll send your GPS tracking link shortly after collection.</p>
      <p><strong>Damage deposit:</strong> no money was taken. Your card is saved securely with Stripe and is only charged (up to £200) if the box is damaged or returned late, as set out in our <a href="https://bikeboxhire.io/terms/">Terms</a>.</p>
      <p>Need more time? Message us before your return date to extend for £15 per day.</p>
      <p>Questions? Just reply to this email.</p><p>BikeBoxHire.io</p>`,
    replyTo: env.NOTIFY_TO,
  });
  return { ...k, lines };
}


// Booking references like BBH-7K3P9Q (no 0/O/1/I to avoid confusion)
function makeRef() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return 'BBH-' + [...bytes].map((b) => chars[b % chars.length]).join('');
}

export function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}
