/**
 * Website forms (contact form, partner info pack). Replaces Formspree.
 * Saves each submission in the database, then emails it to us.
 */
import { ensureSchema } from './db.js';
import { sendEmail } from './email.js';
import { json } from './booking.js';

const FORM_TYPES = ['contact', 'partner'];
const FIELDS = ['name', 'email', 'phone', 'company', 'location', 'boxes', 'message'];

export async function handleEnquiry(request, env) {
  let form;
  try { form = await request.formData(); } catch { return json({ error: 'Invalid form' }, 400); }

  // Spam trap: the hidden "website" field is only ever filled in by bots.
  // Pretend it worked so the bot moves on.
  if ((form.get('website') || '').trim()) return json({ ok: true });

  const type = String(form.get('form_type') || '');
  const data = {};
  for (const f of FIELDS) data[f] = String(form.get(f) || '').trim().slice(0, 4000);

  if (!FORM_TYPES.includes(type)) return json({ error: 'Unknown form' }, 400);
  if (!data.name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(data.email)) {
    return json({ error: 'Name and a valid email are required' }, 400);
  }
  if (type === 'contact' && !data.message) return json({ error: 'Message is required' }, 400);

  await ensureSchema(env.DB);
  await env.DB.prepare(
    `INSERT INTO enquiries (form_type, name, email, phone, company, location, boxes, message)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(type, data.name, data.email, data.phone, data.company, data.location, data.boxes, data.message).run();

  await sendEmail(env, {
    to: env.NOTIFY_TO,
    replyTo: data.email,   // hitting Reply goes straight to the sender
    subject: type === 'partner'
      ? `New partner info pack request: ${data.company || data.name}`
      : `New website message from ${data.name}`,
    text: FIELDS.filter((f) => data[f]).map((f) => `${f}: ${data[f]}`).join('\n'),
  });

  return json({ ok: true });
}
