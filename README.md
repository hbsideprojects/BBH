# bikeboxhire.io

The whole Bike Box Hire website, hosted on Cloudflare from this GitHub repo.
Replaces the Canva site, Formspree and (in phase 2) Booqable.

## What's where

| Folder / file | What it is |
|---|---|
| `public/` | Every page of the website. Each page is a folder with an `index.html` inside, e.g. `public/pricing/index.html` is bikeboxhire.io/pricing/ |
| `public/css/site.css` | Shared colours, fonts, header and footer styles. Change a colour here and it changes on every page |
| `public/img/` | Logo, footer and background images |
| `public/js/forms.js` | Sends the contact form to our own backend |
| `src/worker.js` | The front door of the backend: sends each request to the right place, redirects the old faq./book. addresses |
| `src/booking.js` | Our booking system: availability, Stripe checkout, confirmation emails |
| `src/admin.js` | The password-protected admin page at /admin (bookings, boxes, collection points, per-shop commission, damage charges) |
| `src/enquiry.js` | Website forms: saves them and emails hello@bikeboxhire.io |
| `src/stripe.js`, `src/email.js`, `src/db.js` | Helpers for Stripe, email (via Resend) and the database tables |
| `wrangler.jsonc` | Cloudflare settings (database, email, which folder holds the pages) |

The header and footer are copied into each page. If you change a menu link,
change it in every `index.html` (or ask Claude to).

## Until switch-over

The files in the repo root (`index.html`, `request-info-pack.html`, `assets/`)
are still what GitHub Pages serves at faq.bikeboxhire.io. Leave them until
Cloudflare is live, then delete them.

## Running it on a computer (optional)

```
npm install
npx wrangler dev
```
Then open http://localhost:8787. Emails are simulated locally, not sent.

## One-off Cloudflare setup (Hugo)

1. Move bikeboxhire.io's nameservers from GoDaddy to Cloudflare (free plan).
2. Cloudflare dashboard → Workers & Pages → Create → Import a repository →
   `hbsideprojects/BBH`. Production branch: `main` (use `rebuild` for a preview first).
3. Settings → Variables and Secrets → add these as **Secrets**:
   - `ADMIN_PASSWORD`: anything long, for bikeboxhire.io/admin
   - `STRIPE_SECRET_KEY`: from Stripe → Developers → API keys (start with the `sk_test_` key)
   - `STRIPE_WEBHOOK_SECRET`: Stripe → Developers → Webhooks → add endpoint
     `https://bikeboxhire.io/api/stripe-webhook` with events
     `checkout.session.completed` and `checkout.session.expired`, then copy its signing secret
   - `RESEND_API_KEY`: from resend.com → API Keys
4. Email: in Resend, add and verify the domain bikeboxhire.io (it gives you
   DNS records to paste into Cloudflare DNS).
5. Open /admin, add your collection points, then your boxes.

## How the deposit works

No deposit is taken at booking. Stripe saves the customer's card, and you can
charge it for damage or a late return from /admin ("Charge card").
Refunds and cancellations of the hire fee are done in the Stripe dashboard.
