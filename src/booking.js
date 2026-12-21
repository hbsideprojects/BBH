/**
 * Our own booking system (replaces Booqable).
 *
 * How a booking flows:
 *  1. The booking page asks /api/booking-options for locations and rules.
 *  2. As the customer picks a box type, hire length and date, the page asks
 *     /api/availability which collection points have a free box.
 *  3. On "Continue to payment", /api/checkout reserves one specific box for
 *     35 minutes (status "pending") and sends the customer to Stripe.
 *     Stripe takes the hire fee and saves the card for any damage charge.
 *  4. Stripe tells us it's paid via /api/stripe-webhook. We mark the booking
 *     "confirmed" and email the customer and us.
 */
import { ensureSchema } from './db.js';
import { stripe, verifyWebhook } from './stripe.js';
import { sendEmail, escapeHtml } from './email.js';

export const HIRES = { 7: 9995, 10: 13500 };               // days -> price in pence
export const BOX_TYPES = { 'road-gravel': 'Road & Gravel', 'tt-aero': 'TT & Triathlon' };
const PENDING_MINUTES = 35;                                 // Stripe checkout lasts 30

function rules(env) {
  return {
    pickupDays: String(env.PICKUP_DAYS || '2,4').split(',').map(Number), // 0=Sun … 2=Tue, 4=Thu
    turnaroundDays: Number(env.TURNAROUND_DAYS ?? 1),       // days to check & clean between hires
    minNoticeDays: Number(env.MIN_NOTICE_DAYS ?? 1),        // earliest collection = today + this
    maxAheadDays: 365,
  };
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
function checkRequest(env, { type, days, start }) {
  const r = rules(env);
  if (!BOX_TYPES[type]) return 'Please choose a box type.';
  if (!HIRES[days]) return 'Please choose a 7 or 10-day hire.';
  if (!isDate(start)) return 'Please choose a collection date.';
  const today = todayUK();
  if (start < addDays(today, r.minNoticeDays)) return 'That date is too soon. Please choose a later collection date.';
  if (start > addDays(today, r.maxAheadDays)) return 'Bookings open up to a year ahead.';
  const weekday = new Date(start + 'T00:00:00Z').getUTCDay();
  if (!r.pickupDays.includes(weekday)) return 'Collections are on Tuesdays and Thursdays. Please pick one of those days.';
  return null;
}

/**
 * SQL that is true when box `b` is already taken for the dates ?start..?end.
 * A booking blocks its box from collection day until return day plus the
 * turnaround days. Unpaid checkouts only block for 35 minutes.
 */
const BUSY = `EXISTS (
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
    `SELECT id, name, city, kind, address FROM locations WHERE active = 1 ORDER BY city, name`
  ).all();
  const r = rules(env);
  return json({
    locations: results,
    hires: Object.entries(HIRES).map(([days, pence]) => ({ days: Number(days), pence })),
    boxTypes: Object.entries(BOX_TYPES).map(([id, name]) => ({ id, name })),
    pickupDays: r.pickupDays,
    earliest: addDays(todayUK(), r.minNoticeDays),
    latest: addDays(todayUK(), r.maxAheadDays),
  });
}

export async function availability(request, env) {
  await ensureSchema(env.DB);
  const q = new URL(request.url).searchParams;
  const req = { type: q.get('type'), days: Number(q.get('days')), start: q.get('start') };
  const problem = checkRequest(env, req);
  if (problem) return json({ error: problem }, 400);

  const end = addDays(req.start, req.days);
  const { results } = await env.DB.prepare(
    `SELECT b.location_id, COUNT(*) AS free
       FROM boxes b JOIN locations l ON l.id = b.location_id
      WHERE b.active = 1 AND l.active = 1 AND b.type = ?4 AND NOT ${BUSY}
      GROUP BY b.location_id`
  ).bind(req.start, end, rules(env).turnaroundDays, req.type).all();
  return json({ start: req.start, end, locations: results });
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
  const problem = checkRequest(env, req);
  if (problem) return json({ error: problem }, 400);
  if (!req.locationId) return json({ error: 'Please choose a collection point.' }, 400);
  if (!req.name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(req.email)) return json({ error: 'Please enter your name and a valid email.' }, 400);
  if (body.terms !== true) return json({ error: 'Please agree to the Terms & Conditions.' }, 400);

  const end = addDays(req.start, req.days);
  const price = HIRES[req.days];
  const ref = makeRef();

  // Reserve one free box in a single step, so two people can't get the same box.
  const reserved = await env.DB.prepare(
    `INSERT INTO bookings (ref, status, box_id, location_id, box_type, start_date, end_date, hire_days, price_pence, name, email, phone)
     SELECT ?5, 'pending', b.id, b.location_id, b.type, ?1, ?2, ?6, ?7, ?8, ?9, ?10
       FROM boxes b JOIN locations l ON l.id = b.location_id
      WHERE b.active = 1 AND l.active = 1 AND b.type = ?4 AND b.location_id = ?11 AND NOT ${BUSY}
      LIMIT 1
     RETURNING id`
  ).bind(req.start, end, rules(env).turnaroundDays, req.type, ref, req.days, price,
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
    `SELECT k.ref, k.status, k.box_type, k.start_date, k.end_date, k.hire_days, k.price_pence,
            l.name AS location_name, l.city, l.address
       FROM bookings k JOIN locations l ON l.id = k.location_id
      WHERE k.ref = ? AND k.stripe_session_id = ?`
  ).bind(q.get('ref') || '', q.get('session_id') || '').first();
  if (!row) return json({ error: 'Booking not found' }, 404);
  return json({ ...row, box_name: BOX_TYPES[row.box_type] });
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
              stripe_payment_method_id = ?
        WHERE id = ? AND status != 'confirmed' RETURNING id`
    ).bind(session.customer || null, session.payment_intent || null, paymentMethod, bookingId).first();
    // Only email once, even if Stripe sends the same event twice.
    if (updated) await sendBookingEmails(env, bookingId);
  }

  if (event.type === 'checkout.session.expired' && bookingId) {
    await env.DB.prepare(`UPDATE bookings SET status = 'expired' WHERE id = ? AND status = 'pending'`).bind(bookingId).run();
  }

  return json({ received: true });
}

async function sendBookingEmails(env, bookingId) {
  const k = await env.DB.prepare(
    `SELECT k.*, l.name AS location_name, l.city, l.address, b.label AS box_label
       FROM bookings k JOIN locations l ON l.id = k.location_id JOIN boxes b ON b.id = k.box_id
      WHERE k.id = ?`
  ).bind(bookingId).first();
  if (!k) return;
  const where = [k.location_name, k.address, k.city].filter(Boolean).join(', ');
  const lines = [
    `Booking reference: ${k.ref}`,
    `Box: ${BOX_TYPES[k.box_type]}`,
    `Collect: ${prettyDate(k.start_date)}`,
    `Return by: ${prettyDate(k.end_date)}`,
    `Collection point: ${where}`,
    `Paid: ${pounds(k.price_pence)}`,
  ];

  await sendEmail(env, {
    to: k.email,
    subject: `Your bike box is booked (${k.ref})`,
    text: [`Hi ${k.name},`, '', 'Thanks for booking with BikeBoxHire.io. Here are your details:', '', ...lines, '',
      'Show your booking reference when you collect. We\'ll send your GPS tracking link shortly after collection.',
      'Damage deposit: no money was taken. Your card is saved securely with Stripe and is only charged (up to £200) if the box is damaged or returned late, as set out in our Terms: https://bikeboxhire.io/terms/',
      'Need more time? Message us before your return date to extend for £15 per day.', '',
      'Questions? Just reply to this email.', '', 'BikeBoxHire.io'].join('\n'),
    html: `<p>Hi ${escapeHtml(k.name)},</p><p>Thanks for booking with BikeBoxHire.io. Here are your details:</p>
      <p>${lines.map(escapeHtml).join('<br>')}</p>
      <p>Show your booking reference when you collect. We'll send your GPS tracking link shortly after collection.</p>
      <p><strong>Damage deposit:</strong> no money was taken. Your card is saved securely with Stripe and is only charged (up to £200) if the box is damaged or returned late, as set out in our <a href="https://bikeboxhire.io/terms/">Terms</a>.</p>
      <p>Need more time? Message us before your return date to extend for £15 per day.</p>
      <p>Questions? Just reply to this email.</p><p>BikeBoxHire.io</p>`,
    replyTo: env.NOTIFY_TO,
  });

  await sendEmail(env, {
    to: env.NOTIFY_TO,
    subject: `New booking ${k.ref}: ${BOX_TYPES[k.box_type]}, ${prettyDate(k.start_date)}`,
    text: [...lines, `Physical box: ${k.box_label}`, `Customer: ${k.name}, ${k.email}, ${k.phone || 'no phone'}`].join('\n'),
    replyTo: k.email,
  });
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
