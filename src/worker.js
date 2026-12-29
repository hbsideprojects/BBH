/**
 * BikeBoxHire.io — the small backend that sits in front of the website.
 *
 * What it does, in plain English:
 *  1. Old addresses keep working: faq.bikeboxhire.io and book.bikeboxhire.io
 *     are redirected to the matching page on bikeboxhire.io.
 *  2. Forms: POST /api/enquiry saves the message in our own database (D1)
 *     and emails it to us. This replaces Formspree.
 *  3. Bookings: /api/... routes run our own booking system (replaces
 *     Booqable). See src/booking.js.
 *  4. /admin: Hugo's password-protected admin page. See src/admin.js.
 *  5. Everything else: serve the page from the /public folder.
 */
import { handleEnquiry } from './enquiry.js';
import { handleTag } from './nfc.js';
import { handleMyHire } from './myhire.js';
import { trackerReminders } from './tracker.js';
import { ensureSchema } from './db.js';
import { bookingOptions, calendar, checkout, bookingStatus, stripeWebhook, json } from './booking.js';
import { handleAdmin } from './admin.js';

const SITE = 'https://bikeboxhire.io';

// Old subdomain paths -> new paths on bikeboxhire.io
const OLD_PATHS = {
  'faq.bikeboxhire.io': { '/': '/faq/', '/request-info-pack.html': '/bike-shop-partner/request-info-pack/', '/partner-info-pack.pdf': '/partner-info-pack.pdf' },
  'book.bikeboxhire.io': { '/': '/book/', '/terms/': '/terms/', '/terms': '/terms/' },
};

export default {
  // Daily check: remind Hugo about tracker share links to send or renew
  async scheduled(event, env, ctx) {
    await ensureSchema(env.DB);
    ctx.waitUntil(trackerReminders(env));
  },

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

    // 2-4. Our backend routes
    const route = `${request.method} ${url.pathname}`;
    try {
      switch (route) {
        case 'POST /api/enquiry': return await handleEnquiry(request, env);
        case 'GET /api/booking-options': return await bookingOptions(env);
        case 'GET /api/calendar': return await calendar(request, env);
        case 'POST /api/checkout': return await checkout(request, env);
        case 'GET /api/booking': return await bookingStatus(request, env);
        case 'POST /api/stripe-webhook': return await stripeWebhook(request, env);
      }
      if (url.pathname.startsWith('/api/')) return json({ error: 'Not found' }, 404);
      if (url.pathname === '/my' || url.pathname === '/my/') return await handleMyHire(request, env);
      if (/^\/(t|p)\/[a-z0-9]+(\/(staff|check))?$/.test(url.pathname)) return await handleTag(request, env);
      if (url.pathname === '/admin' || url.pathname.startsWith('/admin/')) return await handleAdmin(request, env);
    } catch (err) {
      console.error('Unhandled error', route, err.stack || err);
      return json({ error: 'Something went wrong. Please email hello@bikeboxhire.io.' }, 500);
    }

    // 5. Normal pages and images
    return env.ASSETS.fetch(request);
  },
};
