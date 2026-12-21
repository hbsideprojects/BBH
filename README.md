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
| `src/worker.js` | The small backend: saves form submissions, emails them to hello@bikeboxhire.io, and redirects the old faq./book. addresses |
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
