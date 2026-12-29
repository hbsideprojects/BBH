/**
 * "My hire": the customer's own page, built to feel like a phone app.
 *
 * Opens from the link in the confirmation email (/my/?k=<signed link>),
 * from the "You're booked" page, or by typing the pick-up code at /my/.
 * After that the phone remembers it (a cookie) until the hire is closed.
 * Nothing personal shows without the code or the signed link.
 *
 * Shows: status, collection and return dates with opening hours, the
 * address with a map link, the pick-up code, what to do next, a race
 * packing checklist (ticks are saved on the phone), how-to-pack videos
 * (links set in /admin → Settings) and airport tips.
 */
import { ensureSchema } from './db.js';
import { escapeHtml as e } from './email.js';
import { liveTracker, trackerExpires, trackerNetwork } from './tracker.js';
import { BOX_TYPES, prettyDate, hoursOn, openHours, WEEKDAYS, todayUK } from './booking.js';
import {
  readToken, cookie, setCookie, HIRE_COOKIE, hireToken, hireSeconds, cleanCode,
  tooManyGuesses, noteWrongGuess, deviceId, newDeviceId, DEVICE_COOKIE,
} from './tokens.js';

export const VIDEO_SETTING = 'hire_videos';
/** "Title | https://..." per line */
export function parseVideos(text) {
  return String(text || '').split('\n').map((l) => l.split('|').map((x) => x.trim()))
    .filter(([t, u]) => t && /^https:\/\/\S+$/.test(u || '')).map(([title, url]) => ({ title, url }));
}

const BOOKING_SQL = `SELECT k.*, l.name AS location_name, l.kind AS location_kind, l.address, l.city,
  l.open_days, l.open_hours, l.id AS loc_id FROM bookings k JOIN locations l ON l.id = k.location_id`;
export const loadBooking = (env, id) => env.DB.prepare(`${BOOKING_SQL} WHERE k.id = ?`).bind(Number(id)).first();
/** The open booking with this pick-up code (codes are unique among open bookings). */
export const bookingByCode = (env, code) => env.DB.prepare(
  `${BOOKING_SQL} WHERE k.pickup_code = ? AND k.status = 'confirmed' AND k.returned_at IS NULL ORDER BY k.start_date LIMIT 1`
).bind(code).first();

/** The booking this phone already has open, if any. */
export async function rememberedBooking(request, env) {
  const parts = await readToken(env, cookie(request, HIRE_COOKIE));
  if (!parts || parts[0] !== 'h') return null;
  const k = await loadBooking(env, parts[1]);
  return k && k.status === 'confirmed' ? k : null;
}
export async function hireCookie(env, k) {
  return setCookie(HIRE_COOKIE, await hireToken(env, k), hireSeconds(k));
}

export const redirect = (to, cookies = []) => {
  const h = new Headers({ location: to, 'cache-control': 'no-store' });
  cookies.forEach((c) => h.append('set-cookie', c));
  return new Response(null, { status: 303, headers: h });
};

// ---------- /my/ ----------
export async function handleMyHire(request, env) {
  await ensureSchema(env.DB);
  const url = new URL(request.url);

  if (request.method === 'POST') {
    if (request.headers.get('origin') !== url.origin) return appPage('Sorry', '<p>Please try again.</p>', { status: 403 });
    if (await tooManyGuesses(env, request)) return appPage('Too many tries', tooManyText, { status: 429 });
    const k = await bookingByCode(env, cleanCode((await request.formData()).get('code')));
    if (!k) {
      await noteWrongGuess(env, request);
      return appPage('Code not recognised', `<p>That code doesn't match an open hire. Check the 6-digit code in your confirmation email.</p>${codeForm('/my/')}${helpLine}`, { status: 404 });
    }
    return redirect('/my/', [await hireCookie(env, k)]);
  }

  // Link from the email: remember it on this phone, then tidy the address bar
  const linkParts = await readToken(env, url.searchParams.get('k'));
  if (linkParts && linkParts[0] === 'h') {
    const k = await loadBooking(env, linkParts[1]);
    if (k && k.status === 'confirmed') return redirect('/my/' + (url.searchParams.get('done') ? `?done=${url.searchParams.get('done')}` : ''), [await hireCookie(env, k)]);
  }

  const k = await rememberedBooking(request, env);
  if (!k) {
    return appPage('My hire', `<p class="lead">Enter the 6-digit pick-up code from your confirmation email to see your hire.</p>${codeForm('/my/')}${helpLine}`, { request });
  }
  if (k.returned_at) {
    // Hire closed: show a last thank-you, then forget it on this phone
    return appPage('Hire complete', completeView(k), { cookies: [setCookie(HIRE_COOKIE, '', 0)] });
  }
  const videos = parseVideos((await env.DB.prepare(`SELECT value FROM settings WHERE key = ?`).bind(VIDEO_SETTING).first())?.value);
  return appPage('My hire', hireView(k, videos, url.searchParams.get('done')), { wide: true });
}

// ---------- The hire page ----------
const STEPS = [['booked', 'Booked'], ['collected', 'Collected'], ['dropped', 'Dropped off'], ['checked', 'Checked in']];
function stage(k) {
  if (k.returned_at) return 3;
  if (k.dropped_off_at) return 2;
  if (k.collected_at) return 1;
  return 0;
}
const mapLink = (k) => 'https://www.google.com/maps/search/?api=1&query=' +
  encodeURIComponent([k.location_name, k.address, k.city].filter(Boolean).join(', '));
const tagWhere = (k) => k.location_kind === 'locker' ? 'the BikeBoxHire.io tag inside the locker' : 'the BikeBoxHire.io tag on the shop counter';
const shortDate = (ymd) => new Date(ymd + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const firstName = (n) => String(n || '').trim().split(/\s+/)[0];

function hireView(k, videos, done) {
  const s = stage(k);
  const loc = { kind: k.location_kind, open_days: k.open_days, open_hours: k.open_hours };
  const today = todayUK();
  const late = !k.dropped_off_at && k.end_date < today;
  const flash = done === 'collected' ? '<div class="toast">✓ Collected. Enjoy the trip!</div>'
    : done === 'dropped' ? '<div class="toast">✓ Dropped off. Thanks!</div>' : '';

  const next = s === 0
    ? `<h2>Next: collect your box</h2><p>On <strong>${e(prettyDate(k.start_date))}</strong>${hoursOn(loc, k.start_date) ? `, ${e(hoursOn(loc, k.start_date))}` : ''}, go to ${e(k.location_name)}.
       Tap your phone on the <strong>tag on the box</strong> and type your pick-up code.</p>`
    : s === 1
      ? `<h2>${late ? 'Your box is due back' : 'Next: drop off your box'}</h2><p>By <strong>${e(prettyDate(k.end_date))}</strong>${hoursOn(loc, k.end_date) ? `, ${e(hoursOn(loc, k.end_date))}` : ''}, bring it back to ${e(k.location_name)}.
       Tap your phone on ${tagWhere(k)} and type your pick-up code.</p>${late ? '<p><strong>This is past your return date.</strong> Please drop it off as soon as you can, or reply to your confirmation email.</p>' : ''}`
      : `<h2>Thanks, it's back</h2><p>${k.location_kind === 'locker' ? 'We\'ll' : 'The shop will'} check the box and email you. Your saved card isn't charged unless there's damage.</p>`;

  const hours = openHours(loc);
  const hoursList = [1, 2, 3, 4, 5, 6, 0].map((d) => `<li><span>${WEEKDAYS[d].slice(0, 3)}</span><span>${hours[d] ? e(hours[d].split('-').join(' – ')) : 'Closed'}</span></li>`).join('');

  return `${flash}
  <p class="hello">Hi ${e(firstName(k.name))},</p>
  <h1 class="apptitle">Your hire</h1>
  <ol class="steps">${STEPS.map(([, name], i) => `<li class="${i < s ? 'done' : i === s ? 'now' : ''}"><span class="dot"></span>${name}</li>`).join('')}</ol>

  <section class="card next">${next}</section>

  ${trackerCard(k, s)}

  <section class="card code"><p class="label">Pick-up code</p><p class="codenum">${e(k.pickup_code || '')}</p>
    <p class="small">Type this after tapping the box (to collect) and the ${k.location_kind === 'locker' ? 'locker' : 'counter'} tag (to drop off). Keep it to yourself.</p></section>

  <section class="card"><div class="dates">
    <div><p class="label">Collect</p><p class="date">${e(shortDate(k.start_date))}</p><p class="small">${e(hoursOn(loc, k.start_date) || '')}</p></div>
    <div><p class="label">Return by</p><p class="date">${e(shortDate(k.end_date))}</p><p class="small">${e(hoursOn(loc, k.end_date) || '')}</p></div>
  </div><p class="small">${e(BOX_TYPES[k.box_type])} box · ${k.hire_days} days · Booking ${e(k.ref)}</p></section>

  <section class="card"><p class="label">${k.location_kind === 'locker' ? 'Self-storage locker' : 'Bike shop'}</p>
    <p class="place">${e(k.location_name)}</p><p>${e([k.address, k.city].filter(Boolean).join(', '))}</p>
    <a class="btn" href="${e(mapLink(k))}" target="_blank" rel="noopener">Open in Maps</a>
    <details><summary>Opening hours</summary><ul class="hourlist">${hoursList}</ul></details></section>

  <section class="card"><h2>Race packing checklist</h2><p class="small"><span id="packed">0</span> of <span id="total">0</span> ticked. Ticks are saved on this phone.</p>
    ${checklist(k, videos).map(([group, items], gi) => `<details${gi === 0 ? ' open' : ''}><summary>${e(group)}</summary><ul class="check">
      ${items.map((t, i) => `<li><label><input type="checkbox" data-k="${gi}-${i}"><span>${e(t)}</span></label></li>`).join('')}</ul></details>`).join('')}
  </section>

  ${videos.length ? `<section class="card"><h2>Packing videos</h2>
    <ul class="videos">${videos.map((v) => `<li><a href="${e(v.url)}" target="_blank" rel="noopener"><span class="play">▶</span>${e(v.title)}</a></li>`).join('')}</ul></section>` : ''}

  <section class="card"><h2>At the airport</h2><ul class="tips">
    <li>Arrive 2 to 3 hours early. Bike boxes go through the oversize baggage desk, not normal check-in.</li>
    <li>Edinburgh Airport: oversize and sports baggage is at Desk 67.</li>
    <li>Check your airline's bike rules (weight, fees) before you fly.</li>
    <li>Damaged by the airline? Get a Property Irregularity Report (PIR) at the airport and send it to us within 24 hours of getting back.</li>
  </ul></section>

  <section class="card muted"><p><strong>Damage deposit:</strong> nothing was taken. Your card is saved with Stripe and only charged (up to £200) if the box is damaged or late, as in our <a href="/terms/">Terms</a>.</p>
    <p>Need more time? Message us before your return date to extend for £15 per day.</p>
    ${helpLine}</section>

  <script>
  (function () {
    var key = 'bbh-check-${e(k.ref)}', saved = {};
    try { saved = JSON.parse(localStorage.getItem(key) || '{}'); } catch (x) {}
    var boxes = document.querySelectorAll('.check input');
    function count() { var n = 0; boxes.forEach(function (b) { if (b.checked) n++; });
      document.getElementById('packed').textContent = n; document.getElementById('total').textContent = boxes.length; }
    boxes.forEach(function (b) {
      b.checked = !!saved[b.dataset.k];
      b.addEventListener('change', function () { saved[b.dataset.k] = b.checked; try { localStorage.setItem(key, JSON.stringify(saved)); } catch (x) {} count(); });
    });
    count();
  })();
  </script>`;
}

function trackerCard(k, s) {
  const live = liveTracker(k);
  const note = '<p class="small">Your phone may alert you that an unknown tracker is travelling with you. That\'s the box\'s tracker, so please leave it in place.</p>';
  if (s === 1 && live) {
    const net = trackerNetwork(live);
    return `<section class="card"><h2>Follow your box</h2><p>Your box has a location tracker on ${e(net)}.</p>
      <a class="btn" href="${e(live)}" target="_blank" rel="noopener">Open tracker</a>
      <p class="small">Sign in with ${net.startsWith('Apple') ? 'an Apple Account' : 'a Google account'} to view it. This link works until ${e(shortDate(trackerExpires(k)))}; we'll send a fresh one if your hire runs longer.</p>${note}</section>`;
  }
  if (s === 1) {
    return `<section class="card"><h2>Follow your box</h2><p>Your box has a location tracker. ${k.tracker_url ? 'Your last link has expired, so we\'re sending a fresh one' : 'We\'ll email you a link to follow it shortly'}, and it will show here too.</p>${note}</section>`;
  }
  if (s === 0) {
    return `<section class="card muted"><p class="small"><strong>Location tracker:</strong> your box has one built in. After collection we'll email you a link to follow it. Your phone may alert you that an unknown tracker is travelling with you: that's the box's, so please leave it in place.</p></section>`;
  }
  return '';
}

function completeView(k) {
  return `<p class="hello">Thanks ${e(firstName(k.name))},</p><h1 class="apptitle">Hire complete</h1>
  <ol class="steps">${STEPS.map(([, name]) => `<li class="done"><span class="dot"></span>${name}</li>`).join('')}</ol>
  <section class="card next"><p>${k.return_condition === 'damaged'
    ? 'Your box has been checked in. We\'ve noted some damage and will email you about it.'
    : 'Your box has been checked in and everything is fine. Nothing will be charged to your saved card.'}</p>
  <p>We hope the race or trip went well. <a href="/book/">Book again</a></p></section>${helpLine}`;
}

// Drafted from the Pick-up & Packing Manual in Notion
const CHECKLIST = [
  ['Packing your bike', [
    'Clear a flat, open space: more room than you think',
    'Open all latches and lay the box flat, lid fully open',
    'Remove pedals (right unscrews anticlockwise, left clockwise)',
    'Turn the handlebars parallel to the frame, or remove them',
    'Mark your seat post height with tape, then drop or remove it',
    'Remove both wheels and let a little air out of the tyres',
    'Fit the disc brake pads over both rotors',
    'Pad the frame where it touches the box or wheels, and the derailleur hanger',
    'Frame into the central foam cut-out, wheels alongside',
    'Fill gaps with soft kit (shoes, helmet, clothes)',
    'Close the lid and do a shake test: no rattles',
    'Close with 6 cable ties, keep the other 6 for the way home, snip the tails',
  ]],
  ['Swim', ['Wetsuit', 'Goggles, plus a spare pair', 'Vaseline', 'Swim cap', 'Timing chip strap']],
  ['Bike', ['Bike', 'Water bottles x2', 'Sun cream', 'Spare tubes and CO2 canisters', 'Helmet', 'Pedals (packed separately)']],
  ['Run', ['Socks', 'Compression sleeves', 'Running shoes', 'Race number belt']],
  ['Everything else', ['Small scissors for the cable ties', 'Gels and bars', 'Tri suit', 'Spare tri suit or swim shorts', 'Massage ball or roller']],
];

// Box-specific tips from the manual, and the video step only once videos exist
function checklist(k, videos) {
  const [first, ...rest] = CHECKLIST;
  const steps = [...first[1]];
  if (videos.length) steps.unshift('Watch the packing video (below) before you start');
  steps.push(k.box_type === 'tt-aero'
    ? 'TT box: take extra care with aero bars and a disc wheel, and never rest the disc wheel against the frame'
    : 'Road & Gravel box: both wheels sit alongside the frame in the main space');
  return [[first[0], steps], ...rest];
}

// ---------- Shared pieces ----------
export const helpLine = '<p class="small">Need help? Email <a href="mailto:hello@bikeboxhire.io">hello@bikeboxhire.io</a>.</p>';
export const tooManyText = `<p>Too many wrong codes from this phone. Please try again in an hour, or ask the shop staff to help.</p>${helpLine}`;
export const codeForm = (action, label = 'Pick-up code') => `<form method="post" action="${action}" class="codeform"><label for="code">${label}</label>
  <input id="code" name="code" class="code" required inputmode="numeric" pattern="[0-9 ]{6,7}" maxlength="7" autocomplete="one-time-code" placeholder="000000" autofocus>
  <button>Confirm</button></form>`;

/**
 * App-style page in the site's fonts and colours. Gives the phone a
 * random id (for counting wrong guesses) if it hasn't got one.
 */
export function appPage(title, body, { status = 200, cookies = [], request = null, wide = false } = {}) {
  const headers = new Headers({ 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' });
  cookies.forEach((c) => headers.append('set-cookie', c));
  if (request && !deviceId(request)) headers.append('set-cookie', setCookie(DEVICE_COOKIE, newDeviceId(), 365 * 86400));
  return new Response(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta name="theme-color" content="#000000">
<meta name="robots" content="noindex"><title>${e(title)} | BikeBoxHire.io</title><link rel="icon" href="/img/logo.png">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Anton&family=Work+Sans:wght@400;500;600&family=Beth+Ellen&display=swap" rel="stylesheet">
<style>${APP_CSS}</style></head>
<body><header class="bar"><a href="/" class="mark">BIKEBOXHIRE.IO</a><span>${e(title === 'My hire' ? 'My hire' : '')}</span></header>
<main class="${wide ? 'app' : 'app narrow'}">${wide ? '' : `<h1 class="apptitle">${e(title)}</h1>`}${body}</main></body></html>`, { status, headers });
}

const APP_CSS = `
:root{--title:'Zing Rust Base','Anton',sans-serif;--script:'Beth Ellen',cursive;--sans:'Work Sans',system-ui,sans-serif;--blush:#fff4ef;--yellow:#f2ee9e;--ink:#000;--red:#a1281b}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--blush);color:var(--ink);font-family:var(--sans);font-size:16px;line-height:1.45}
.bar{position:sticky;top:0;z-index:5;display:flex;justify-content:space-between;align-items:center;background:#000;color:#fff;padding:14px 20px;padding-top:max(14px,env(safe-area-inset-top))}
.bar .mark{font-family:var(--title);font-style:italic;letter-spacing:.04em;font-size:20px;color:#fff;text-decoration:none;transform:skewX(-6deg)}
.bar span{font-size:13px;opacity:.75}
.app{max-width:520px;margin:0 auto;padding:18px 16px 40px}
.hello{font-family:var(--script);font-size:25px;margin:6px 0 0}
.apptitle{font-family:var(--title);font-weight:400;text-transform:uppercase;font-size:44px;line-height:1;margin:2px 0 16px;letter-spacing:.01em}
.narrow .apptitle{font-size:34px;margin-top:6px}
h2{font-size:18px;font-weight:600;margin:0 0 8px}p{margin:0 0 10px}a{color:#000}
.lead{font-size:17px}.small{font-size:13px;color:#555}.label{font-size:12px;text-transform:uppercase;letter-spacing:.08em;color:#555;margin:0 0 4px}
.card{background:#fff;border-radius:14px;padding:16px;margin:0 0 12px;box-shadow:0 1px 0 rgba(0,0,0,.06)}
.card.next{background:var(--yellow)}.card.muted{background:transparent;box-shadow:none;padding:4px 2px}
.card.code{text-align:center}.codenum{font-family:var(--title);font-size:52px;letter-spacing:.16em;margin:0 0 6px;line-height:1.1}
.dates{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:8px}.date{font-weight:600;font-size:17px;margin:0}
.place{font-size:20px;font-weight:600;margin:0 0 2px}
.btn{display:block;text-align:center;background:#000;color:#fff;text-decoration:none;padding:13px;border-radius:10px;font-weight:600;margin:12px 0 6px}
details{border-top:1px solid #eee;padding:10px 0 2px}details:first-of-type{margin-top:6px}summary{font-weight:600;cursor:pointer;list-style:none;display:flex;justify-content:space-between}
summary::after{content:'+';font-weight:400;font-size:20px;line-height:1}details[open] summary::after{content:'–'}summary::-webkit-details-marker{display:none}
.hourlist{list-style:none;padding:0;margin:8px 0}.hourlist li{display:flex;justify-content:space-between;padding:3px 0;font-size:14px}
.check{list-style:none;padding:0;margin:6px 0 8px}.check li{border-bottom:1px solid #f1ede9}.check label{display:flex;gap:12px;align-items:flex-start;padding:10px 0;margin:0;cursor:pointer;font-weight:400}
.check input{appearance:none;-webkit-appearance:none;flex:none;width:24px;height:24px;border:2px solid #000;border-radius:7px;margin:0;display:grid;place-content:center;background:#fff}
.check input:checked{background:#000}.check input:checked::after{content:'✓';color:var(--yellow);font-size:15px;font-weight:700}
.check input:checked+span{text-decoration:line-through;color:#888}
.steps{list-style:none;display:flex;padding:0;margin:0 0 16px;counter-reset:s}
.steps li{flex:1;font-size:12px;text-align:center;position:relative;color:#888}
.steps .dot{display:block;width:16px;height:16px;border-radius:50%;margin:0 auto 6px;background:#fff;border:2px solid #bbb;position:relative;z-index:1}
.steps li:not(:last-child)::after{content:'';position:absolute;top:7px;left:50%;width:100%;height:2px;background:#ddd}
.steps li.done{color:#000}.steps li.done .dot{background:#000;border-color:#000}.steps li.done::after{background:#000}
.steps li.now{color:#000;font-weight:600}.steps li.now .dot{border-color:#000;background:var(--yellow)}
.videos{list-style:none;padding:0;margin:0}.videos a{display:flex;align-items:center;gap:12px;padding:10px 0;text-decoration:none;font-weight:500}
.play{flex:none;display:grid;place-content:center;width:40px;height:40px;border-radius:50%;background:#000;color:var(--yellow);font-size:14px}
.soon{display:flex;gap:12px;align-items:center;background:var(--blush);border-radius:10px;padding:12px}.soon p{margin:0;font-size:14px}
.tips{padding-left:18px;margin:0}.tips li{margin-bottom:6px}
.toast{background:#000;color:#fff;border-radius:10px;padding:12px 14px;margin:0 0 12px;font-weight:600}
label{display:block;font-weight:600;margin:14px 0 8px}
input{display:block;width:100%;font:inherit;padding:13px;border:2px solid #000;border-radius:10px;background:#fff}
input.code{font-family:var(--title);font-size:40px;letter-spacing:.3em;text-align:center;padding:12px 8px}
button{display:block;width:100%;font:inherit;font-weight:600;padding:15px;margin:12px 0;background:#000;color:#fff;border:0;border-radius:10px}
button.warn{background:var(--red)}button.ghost{background:transparent;color:#000;border:2px solid #000}
.big{font-size:44px;margin:0}
@media (min-width:700px){.app{padding-top:28px}}
`;
