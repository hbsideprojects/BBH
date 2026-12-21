/**
 * Hugo's admin page at bikeboxhire.io/admin
 * Protected by a password (Cloudflare secret ADMIN_PASSWORD).
 * Any username works; the browser asks for it once.
 *
 * From here you can:
 *  - see upcoming and recent bookings, and enquiries
 *  - add collection points and boxes, switch boxes off for repair
 *  - add a booking by hand (e.g. moving bookings over from Booqable)
 *  - cancel a booking (refund the hire fee in the Stripe dashboard)
 *  - charge a saved card for damage or a late return
 */
import { ensureSchema } from './db.js';
import { stripe } from './stripe.js';
import { escapeHtml as e } from './email.js';
import { BOX_TYPES, addDays, pounds, todayUK } from './booking.js';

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
    let message;
    try {
      message = await handleAction(url.pathname, await request.formData(), env);
    } catch (err) {
      message = 'Error: ' + err.message;
    }
    return Response.redirect(`${url.origin}/admin?msg=${encodeURIComponent(message)}`, 303);
  }
  return html(await renderPage(env, url.searchParams.get('msg')));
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

async function handleAction(path, f, env) {
  const db = env.DB;
  const get = (k) => String(f.get(k) || '').trim();

  if (path === '/admin/location') {
    if (!get('name') || !get('city')) throw new Error('Name and city are required');
    await db.prepare(`INSERT INTO locations (name, city, kind, address) VALUES (?, ?, ?, ?)`)
      .bind(get('name'), get('city'), get('kind') === 'locker' ? 'locker' : 'shop', get('address')).run();
    return `Added collection point ${get('name')}`;
  }

  if (path === '/admin/location/toggle') {
    await db.prepare(`UPDATE locations SET active = 1 - active WHERE id = ?`).bind(Number(get('id'))).run();
    return 'Collection point updated';
  }

  if (path === '/admin/box') {
    if (!get('label') || !BOX_TYPES[get('type')] || !Number(get('location_id'))) throw new Error('Label, type and location are required');
    await db.prepare(`INSERT INTO boxes (label, type, location_id) VALUES (?, ?, ?)`)
      .bind(get('label'), get('type'), Number(get('location_id'))).run();
    return `Added box ${get('label')}`;
  }

  if (path === '/admin/box/toggle') {
    await db.prepare(`UPDATE boxes SET active = 1 - active WHERE id = ?`).bind(Number(get('id'))).run();
    return 'Box updated';
  }

  if (path === '/admin/box/move') {
    await db.prepare(`UPDATE boxes SET location_id = ? WHERE id = ?`).bind(Number(get('location_id')), Number(get('id'))).run();
    return 'Box moved';
  }

  if (path === '/admin/booking') {
    // Manual booking, e.g. copied over from Booqable. No payment is taken here.
    const box = await db.prepare(`SELECT * FROM boxes WHERE id = ?`).bind(Number(get('box_id'))).first();
    const days = Number(get('days'));
    const start = get('start');
    if (!box || !/^\d{4}-\d{2}-\d{2}$/.test(start) || !(days > 0) || !get('name') || !get('email')) {
      throw new Error('Box, start date, days, name and email are required');
    }
    const end = addDays(start, days);
    const clash = await db.prepare(
      `SELECT ref FROM bookings WHERE box_id = ? AND status = 'confirmed' AND start_date < ? AND end_date > ?`
    ).bind(box.id, end, start).first();
    if (clash) throw new Error(`That box is already booked by ${clash.ref} for those dates`);
    const ref = get('ref') || 'BBH-M' + Date.now().toString(36).toUpperCase().slice(-5);
    await db.prepare(
      `INSERT INTO bookings (ref, status, box_id, location_id, box_type, start_date, end_date, hire_days, price_pence, name, email, phone, notes)
       VALUES (?, 'confirmed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Added by hand')`
    ).bind(ref, box.id, box.location_id, box.type, start, end, days,
           Math.round(Number(get('price') || 0) * 100), get('name'), get('email'), get('phone')).run();
    return `Added booking ${ref}`;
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

  throw new Error('Unknown action');
}

async function renderPage(env, msg) {
  const db = env.DB;
  const today = todayUK();
  const [locations, boxes, bookings, enquiries, charges] = await Promise.all([
    db.prepare(`SELECT * FROM locations ORDER BY active DESC, city, name`).all(),
    db.prepare(`SELECT b.*, l.name AS location_name FROM boxes b JOIN locations l ON l.id = b.location_id ORDER BY b.active DESC, b.type, b.label`).all(),
    db.prepare(
      `SELECT k.*, l.name AS location_name, b.label AS box_label FROM bookings k
         JOIN locations l ON l.id = k.location_id JOIN boxes b ON b.id = k.box_id
        WHERE k.status = 'confirmed' AND k.end_date >= date(?, '-60 days')
        ORDER BY k.start_date`
    ).bind(today).all(),
    db.prepare(`SELECT * FROM enquiries ORDER BY id DESC LIMIT 20`).all(),
    db.prepare(`SELECT c.*, k.ref FROM charges c JOIN bookings k ON k.id = c.booking_id ORDER BY c.id DESC LIMIT 20`).all(),
  ]);

  // Bookings, takings and commission per collection point (25% for bike shops)
  const commission = Number(env.SHOP_COMMISSION ?? 0.25);
  const perLocation = await db.prepare(
    `SELECT l.id, l.name, l.city, l.kind,
            SUM(k.start_date >= date(?, 'start of month')) AS month_count,
            SUM(CASE WHEN k.start_date >= date(?, 'start of month') THEN k.price_pence ELSE 0 END) AS month_pence,
            COUNT(k.id) AS all_count, COALESCE(SUM(k.price_pence), 0) AS all_pence
       FROM locations l LEFT JOIN bookings k ON k.location_id = l.id AND k.status = 'confirmed'
      GROUP BY l.id ORDER BY all_pence DESC`
  ).bind(today, today).all();
  const shopRows = perLocation.results.map((r) => {
    const rate = r.kind === 'shop' ? commission : 0;
    return `<tr><td>${e(r.name)} <small>(${e(r.city)}, ${e(r.kind)})</small></td>
      <td>${r.month_count || 0}</td><td>${pounds(r.month_pence || 0)}</td><td>${pounds(Math.round((r.month_pence || 0) * rate))}</td>
      <td>${r.all_count}</td><td>${pounds(r.all_pence)}</td><td>${pounds(Math.round(r.all_pence * rate))}</td></tr>`;
  }).join('') || '<tr><td colspan="7">None yet.</td></tr>';

  // Where is each box right now, and where does it need to be next?
  const whereRows = [];
  for (const b of boxes.results.filter((x) => x.active)) {
    const out = await db.prepare(
      `SELECT k.ref, k.end_date, l.name AS loc FROM bookings k JOIN locations l ON l.id = k.location_id
        WHERE k.box_id = ? AND k.status = 'confirmed' AND k.start_date <= ? AND k.end_date >= ? LIMIT 1`
    ).bind(b.id, today, today).first();
    const next = await db.prepare(
      `SELECT k.ref, k.start_date, k.location_id, l.name AS loc FROM bookings k JOIN locations l ON l.id = k.location_id
        WHERE k.box_id = ? AND k.status = 'confirmed' AND k.start_date > ? ORDER BY k.start_date LIMIT 1`
    ).bind(b.id, today).first();
    const now = out
      ? `<strong>Out on hire</strong> (${e(out.ref)}), back ${e(out.end_date)} to ${e(out.loc)}`
      : `At ${e(b.location_name)}`;
    let nextText = 'No upcoming booking';
    if (next) {
      nextText = `${e(next.ref)} collects ${e(next.start_date)} at ${e(next.loc)}`;
      if (next.location_id !== b.location_id) nextText += ` <strong style="color:#a1281b">⚠ needs moving to ${e(next.loc)}</strong>`;
    }
    whereRows.push(`<tr${out ? ' class="out"' : ''}><td>${e(b.label)}<br><small>${e(BOX_TYPES[b.type])}</small></td><td>${now}</td><td>${nextText}</td></tr>`);
  }

  const locOptions = locations.results.filter((l) => l.active)
    .map((l) => `<option value="${l.id}">${e(l.name)} (${e(l.city)})</option>`).join('');
  const typeOptions = Object.entries(BOX_TYPES).map(([id, n]) => `<option value="${id}">${e(n)}</option>`).join('');
  const boxOptions = boxes.results.map((b) => `<option value="${b.id}">${e(b.label)} – ${e(BOX_TYPES[b.type])} @ ${e(b.location_name)}</option>`).join('');
  const btn = (action, id, label, confirmText) =>
    `<form method="post" action="${action}" class="inline"${confirmText ? ` onsubmit="return confirm('${e(confirmText)}')"` : ''}><input type="hidden" name="id" value="${id}"><button>${label}</button></form>`;

  const bookingRows = bookings.results.map((k) => {
    const phase = k.end_date < today ? 'past' : k.start_date <= today ? 'out' : 'upcoming';
    const charge = k.stripe_payment_method_id
      ? `<form method="post" action="/admin/booking/charge" class="inline" onsubmit="return confirm('Charge this customer\\'s saved card?')">
           <input type="hidden" name="id" value="${k.id}"><input name="amount" placeholder="£" size="4" required>
           <input name="reason" placeholder="Reason, e.g. cracked shell" required><button>Charge card</button></form>`
      : '<em>no saved card</em>';
    return `<tr class="${phase}"><td><strong>${e(k.ref)}</strong></td><td>${e(k.start_date)} → ${e(k.end_date)}</td>
      <td>${e(BOX_TYPES[k.box_type])}<br><small>${e(k.box_label)} @ ${e(k.location_name)}</small></td>
      <td>${e(k.name)}<br><small>${e(k.email)} ${e(k.phone || '')}</small></td><td>${pounds(k.price_pence)}</td>
      <td>${charge} ${btn('/admin/booking/cancel', k.id, 'Cancel', `Cancel ${k.ref}? This frees the box. Refund in Stripe separately.`)}</td></tr>`;
  }).join('') || '<tr><td colspan="6">No bookings yet.</td></tr>';

  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>Admin | BikeBoxHire.io</title>
<style>
 body{font-family:system-ui,sans-serif;margin:0;padding:24px;background:#fff4ef;color:#2b2b23;font-size:14px}
 h1{margin:0 0 8px} h2{margin:32px 0 8px} table{border-collapse:collapse;width:100%;background:#fff}
 td,th{border:1px solid #ddd;padding:8px;text-align:left;vertical-align:top} tr.past{opacity:.55} tr.out{background:#fdf8d3}
 .msg{background:#2b2b23;color:#fff;padding:10px 14px;margin:12px 0} form.inline{display:inline-flex;gap:4px;margin:2px 0}
 .add{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px} input,select,button{font:inherit;padding:6px} button{cursor:pointer}
 small{color:#666}
</style></head><body>
<h1>BikeBoxHire.io admin</h1>
<small>Yellow rows: box is out now. Faded rows: returned. Refunds are done in the Stripe dashboard.</small>
${msg ? `<div class="msg">${e(msg)}</div>` : ''}

<h2>Where are the boxes?</h2>
<small>Based on bookings. "Needs moving" means the next customer collects from a different place than where the box is kept: move it, then use "Move" under Boxes.</small>
<table><tr><th>Box</th><th>Right now</th><th>Next</th></tr>${whereRows.join('') || '<tr><td colspan="3">No boxes yet.</td></tr>'}</table>

<h2>Bookings</h2>
<table><tr><th>Ref</th><th>Dates</th><th>Box</th><th>Customer</th><th>Paid</th><th>Actions</th></tr>${bookingRows}</table>
<details><summary>Add a booking by hand (e.g. from Booqable)</summary>
<form method="post" action="/admin/booking" class="add">
 <select name="box_id" required>${boxOptions}</select><input type="date" name="start" required>
 <input name="days" type="number" value="7" min="1" required title="days"><input name="name" placeholder="Name" required>
 <input name="email" type="email" placeholder="Email" required><input name="phone" placeholder="Phone">
 <input name="price" placeholder="Price paid £"><input name="ref" placeholder="Ref (optional)"><button>Add booking</button>
</form></details>

<h2>By collection point</h2>
<small>"This month" counts hires collected this calendar month. Commission is what you owe the shop (lockers earn none).</small>
<table><tr><th>Collection point</th><th>Hires this month</th><th>Takings</th><th>Commission owed</th><th>Hires all time</th><th>Takings</th><th>Commission</th></tr>${shopRows}</table>

<h2>Boxes</h2>
<table><tr><th>Box</th><th>Type</th><th>Kept at</th><th>Status</th><th></th></tr>
${boxes.results.map((b) => `<tr><td>${e(b.label)}</td><td>${e(BOX_TYPES[b.type])}</td><td>${e(b.location_name)}
  <form method="post" action="/admin/box/move" class="inline"><input type="hidden" name="id" value="${b.id}"><select name="location_id">${locOptions}</select><button>Move</button></form></td>
  <td>${b.active ? 'Available' : 'Off (repair/retired)'}</td><td>${btn('/admin/box/toggle', b.id, b.active ? 'Switch off' : 'Switch on')}</td></tr>`).join('') || '<tr><td colspan="5">No boxes yet. Add a collection point first, then your boxes.</td></tr>'}
</table>
<form method="post" action="/admin/box" class="add"><input name="label" placeholder="Label, e.g. Box 1 (GPS #1)" required>
 <select name="type">${typeOptions}</select><select name="location_id" required>${locOptions}</select><button>Add box</button></form>

<h2>Collection points</h2>
<table><tr><th>Name</th><th>City</th><th>Type</th><th>Address</th><th></th></tr>
${locations.results.map((l) => `<tr><td>${e(l.name)}</td><td>${e(l.city)}</td><td>${e(l.kind)}</td><td>${e(l.address || '')}</td>
  <td>${btn('/admin/location/toggle', l.id, l.active ? 'Hide from booking' : 'Show on booking')}</td></tr>`).join('') || '<tr><td colspan="5">None yet.</td></tr>'}
</table>
<form method="post" action="/admin/location" class="add"><input name="name" placeholder="Name, e.g. Leith Cycle Co." required>
 <input name="city" placeholder="City" required><select name="kind"><option value="shop">Bike shop</option><option value="locker">Locker</option></select>
 <input name="address" placeholder="Address (shown in confirmation email)" size="40"><button>Add collection point</button></form>

<h2>Card charges</h2>
<table><tr><th>When</th><th>Booking</th><th>Amount</th><th>Reason</th><th>Result</th></tr>
${charges.results.map((c) => `<tr><td>${e(c.created_at)}</td><td>${e(c.ref)}</td><td>${pounds(c.amount_pence)}</td><td>${e(c.reason)}</td><td>${e(c.status)}</td></tr>`).join('') || '<tr><td colspan="5">None.</td></tr>'}
</table>

<h2>Latest enquiries</h2>
<table><tr><th>When</th><th>Form</th><th>From</th><th>Details</th></tr>
${enquiries.results.map((q) => `<tr><td>${e(q.created_at)}</td><td>${e(q.form_type)}</td><td>${e(q.name)}<br><small>${e(q.email)} ${e(q.phone || '')}</small></td>
  <td>${e([q.company, q.location, q.boxes && q.boxes + ' boxes', q.message].filter(Boolean).join(' · '))}</td></tr>`).join('') || '<tr><td colspan="4">None.</td></tr>'}
</table>
</body></html>`;
}

function html(body) {
  return new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}
