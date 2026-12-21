/**
 * BikeBoxHire.io — the small backend that sits in front of the website.
 *
 * What it does, in plain English:
 *  1. Old addresses keep working: faq.bikeboxhire.io and book.bikeboxhire.io
 *     are redirected to the matching page on bikeboxhire.io.
 *  2. Forms: POST /api/enquiry saves the message in our own database (D1)
 *     and emails it to us. This replaces Formspree.
 *  3. Everything else: serve the page from the /public folder.
 */

const SITE = 'https://bikeboxhire.io';

// Old subdomain paths -> new paths on bikeboxhire.io
const OLD_PATHS = {
  'faq.bikeboxhire.io': { '/': '/faq/', '/request-info-pack.html': '/bike-shop-partner/request-info-pack/', '/partner-info-pack.pdf': '/partner-info-pack.pdf' },
  'book.bikeboxhire.io': { '/': '/book/', '/terms/': '/terms/', '/terms': '/terms/' },
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // 1. Redirect old subdomains and www to the main site
    if (url.hostname === 'www.bikeboxhire.io') {
      return Response.redirect(SITE + url.pathname + url.search, 301);
    }
    if (OLD_PATHS[url.hostname]) {
      if (url.pathname.startsWith('/assets/')) {
        // Footer images that old copies of pages still point at
        return Response.redirect(SITE + url.pathname.replace('/assets/', '/img/'), 301);
      }
      const target = OLD_PATHS[url.hostname][url.pathname] || OLD_PATHS[url.hostname]['/'];
      return Response.redirect(SITE + target + url.search, 301);
    }

    // 2. Form submissions
    if (url.pathname === '/api/enquiry') {
      if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
      return handleEnquiry(request, env);
    }

    // 3. Normal pages and images
    return env.ASSETS.fetch(request);
  },
};

const FORM_TYPES = ['contact', 'partner'];
const FIELDS = ['name', 'email', 'phone', 'company', 'location', 'boxes', 'message'];

async function handleEnquiry(request, env) {
  let form;
  try {
    form = await request.formData();
  } catch {
    return json({ error: 'Invalid form' }, 400);
  }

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

  // Save it first, so nothing is lost even if the email fails.
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS enquiries (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       created_at TEXT NOT NULL DEFAULT (datetime('now')),
       form_type TEXT NOT NULL, name TEXT, email TEXT, phone TEXT,
       company TEXT, location TEXT, boxes TEXT, message TEXT)`
  ).run();
  await env.DB.prepare(
    `INSERT INTO enquiries (form_type, name, email, phone, company, location, boxes, message)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(type, data.name, data.email, data.phone, data.company, data.location, data.boxes, data.message).run();

  // Then email it to us. Replying to the email goes straight to the sender.
  const subject = type === 'partner'
    ? `New partner info pack request: ${data.company || data.name}`
    : `New website message from ${data.name}`;
  const lines = FIELDS.filter((f) => data[f]).map((f) => `${f}: ${data[f]}`);
  try {
    await env.EMAIL.send({
      from: { email: env.MAIL_FROM, name: 'BikeBoxHire.io website' },
      to: env.NOTIFY_TO,
      replyTo: data.email,
      subject,
      text: lines.join('\n'),
      html: '<p>' + lines.map(escapeHtml).join('<br>') + '</p>',
    });
  } catch (err) {
    // Saved in the database already, so don't show the visitor an error.
    console.error('Email send failed', err.code, err.message);
  }

  return json({ ok: true });
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
