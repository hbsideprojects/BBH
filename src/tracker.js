/**
 * Location tracker share links.
 *
 * Each box has a UGREEN Finder Pro tracker on Apple Find My or Google Find
 * Hub (Bluetooth, not GPS). Neither lets a website make share links, so:
 *  1. When a box is collected, Hugo gets an email with a link to the booking.
 *  2. He makes a share link in Find My / Find Hub and pastes it in /admin.
 *  3. It shows on the customer's My hire page and is emailed to them.
 *  4. Share links expire after 7 days, so on longer hires a daily check
 *     (cron) emails Hugo the day before to paste a fresh one.
 *  5. Once the box is checked in, the link is hidden.
 */
import { sendEmail, escapeHtml as e } from './email.js';
import { BOX_TYPES, addDays, todayUK, prettyDate } from './booking.js';
import { hireLink } from './tokens.js';

export const TRACKER_DAYS = 7;
// Hosts that Apple and Google share links use (and their short links)
const HOSTS = ['icloud.com', 'apple.com', 'google.com', 'android.com', 'g.co', 'goo.gl'];

/** The link if it's an https Apple or Google link, otherwise null. */
export function cleanTrackerUrl(text) {
  try {
    const u = new URL(String(text || '').trim());
    if (u.protocol !== 'https:') return null;
    const host = u.hostname.toLowerCase();
    return HOSTS.some((h) => host === h || host.endsWith('.' + h)) ? u.toString() : null;
  } catch { return null; }
}
export const trackerNetwork = (url) => /apple|icloud/.test(new URL(url).hostname) ? 'Apple Find My' : 'Google Find Hub';

/** The day a pasted link stops working (7 days after it was made). */
export const trackerExpires = (k) => k.tracker_set_at ? addDays(k.tracker_set_at.slice(0, 10), TRACKER_DAYS) : null;
/** Link to show the customer now, or null (none yet, expired, or box checked in). */
export function liveTracker(k, today = todayUK()) {
  if (!k.tracker_url || k.returned_at) return null;
  return trackerExpires(k) > today ? k.tracker_url : null;
}
/** What Hugo needs to do about this booking's tracker link, if anything. */
export function trackerTodo(k, today = todayUK()) {
  if (k.status !== 'confirmed' || !k.collected_at || k.returned_at || k.dropped_off_at) return null;
  if (!k.tracker_url) return 'send';
  const exp = trackerExpires(k);
  return exp <= addDays(today, 1) && k.end_date >= exp ? 'renew' : null;
}

const site = (env, origin) => origin || env.PUBLIC_URL || 'https://bikeboxhire.io';
const adminLink = (env, origin, k) => `${site(env, origin)}/admin?tab=bookings&when=all&q=${encodeURIComponent(k.ref)}`;

/** Box collected: ask Hugo for the share link. */
export async function askForTracker(env, k, origin) {
  await sendEmail(env, {
    to: env.NOTIFY_TO,
    subject: `${k.ref} collected: send the tracker link (${k.box_label || BOX_TYPES[k.box_type]})`,
    text: [`${k.name} has collected ${k.box_label || 'their box'} (${BOX_TYPES[k.box_type]}) for ${k.ref}.`, '',
      `1. In Find My (or Find Hub), open the tracker for ${k.box_label || 'this box'} and choose Share Item Location.`,
      `2. Paste the link here: ${adminLink(env, origin, k)}`, '',
      `It appears on their hire page and is emailed to them. Links last ${TRACKER_DAYS} days; we'll remind you if the hire runs longer (return by ${prettyDate(k.end_date)}).`].join('\n'),
  });
}

/** Link saved: email it to the customer. */
export async function sendTrackerToCustomer(env, k, origin, renewed = false) {
  const my = await hireLink(env, k, site(env, origin));
  const net = trackerNetwork(k.tracker_url);
  await sendEmail(env, {
    to: k.email,
    subject: renewed ? `New tracker link for your bike box (${k.ref})` : `Follow your bike box (${k.ref})`,
    text: [`Hi ${k.name},`, '',
      `${renewed ? 'Here is a fresh link' : 'Here is the link'} to follow your bike box's location tracker (${net}):`, k.tracker_url, '',
      `You'll need to sign in with ${net.startsWith('Apple') ? 'an Apple Account' : 'a Google account'} to view it. The link works for ${TRACKER_DAYS} days.`,
      'Your phone may show an alert that an unknown tracker is travelling with you. That is the box\'s tracker, so please leave it in place.', '',
      `It's also on your hire page: ${my}`, '', 'BikeBoxHire.io'].join('\n'),
    html: `<p>Hi ${e(k.name)},</p><p>${renewed ? 'Here is a fresh link' : 'Here is the link'} to follow your bike box's location tracker (${e(net)}):</p>
      <p><a href="${e(k.tracker_url)}" style="display:inline-block;background:#000;color:#fff;padding:12px 20px;text-decoration:none;font-weight:bold">Follow my bike box</a></p>
      <p>You'll need to sign in with ${net.startsWith('Apple') ? 'an Apple Account' : 'a Google account'} to view it. The link works for ${TRACKER_DAYS} days.</p>
      <p>Your phone may show an alert that an unknown tracker is travelling with you. That is the box's tracker, so please leave it in place.</p>
      <p>It's also on <a href="${e(my)}">your hire page</a>.</p><p>BikeBoxHire.io</p>`,
    replyTo: env.NOTIFY_TO,
  });
}

/** Daily check (cron): remind Hugo about links to send or renew, once each. */
export async function trackerReminders(env) {
  const today = todayUK();
  const { results } = await env.DB.prepare(
    `SELECT k.*, b.label AS box_label FROM bookings k JOIN boxes b ON b.id = k.box_id
      WHERE k.status = 'confirmed' AND k.collected_at IS NOT NULL AND k.returned_at IS NULL AND k.dropped_off_at IS NULL`
  ).all();
  const due = results.filter((k) => trackerTodo(k, today) &&
    // once per link (or once a day while none has been sent)
    !(k.tracker_reminded_at && k.tracker_reminded_at > (k.tracker_url ? k.tracker_set_at : addDays(today, -1))));
  if (!due.length) return 0;
  await sendEmail(env, {
    to: env.NOTIFY_TO,
    subject: `Tracker links to ${due.some((k) => trackerTodo(k, today) === 'send') ? 'send' : 'renew'}: ${due.map((k) => k.ref).join(', ')}`,
    text: due.map((k) => trackerTodo(k, today) === 'send'
      ? `${k.ref} (${k.box_label}, ${k.name}): collected, no tracker link yet. ${adminLink(env, null, k)}`
      : `${k.ref} (${k.box_label}, ${k.name}): link expires ${prettyDate(trackerExpires(k))}, hire runs to ${prettyDate(k.end_date)}. Make a fresh share link and paste it: ${adminLink(env, null, k)}`).join('\n\n'),
  });
  await env.DB.batch(due.map((k) => env.DB.prepare(`UPDATE bookings SET tracker_reminded_at = datetime('now') WHERE id = ?`).bind(k.id)));
  return due.length;
}
