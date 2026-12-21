/**
 * Talking to Stripe (card payments) without any extra libraries.
 * The secret key lives in Cloudflare as a secret called STRIPE_SECRET_KEY,
 * never in GitHub.
 */

// Turns { a: { b: 1 } } into "a[b]=1", the format Stripe's API expects.
function encode(obj, prefix = '', out = new URLSearchParams()) {
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined || value === null) continue;
    const name = prefix ? `${prefix}[${key}]` : key;
    if (typeof value === 'object') encode(value, name, out);
    else out.append(name, String(value));
  }
  return out;
}

export async function stripe(env, method, path, params) {
  const base = env.STRIPE_API_BASE || 'https://api.stripe.com';
  const res = await fetch(`${base}/v1/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: params ? encode(params) : undefined,
  });
  const body = await res.json();
  if (!res.ok) {
    const err = new Error(body.error?.message || `Stripe error ${res.status}`);
    err.stripe = body.error;
    throw err;
  }
  return body;
}

/**
 * Checks that a webhook really came from Stripe, using the signing secret
 * (Cloudflare secret STRIPE_WEBHOOK_SECRET). Returns the parsed event or null.
 */
export async function verifyWebhook(request, env) {
  const payload = await request.text();
  const header = request.headers.get('stripe-signature') || '';
  const parts = Object.fromEntries(
    header.split(',').map((p) => p.split('=')).filter((p) => p.length === 2)
  );
  const timestamp = parts.t;
  const signatures = header.split(',').filter((p) => p.startsWith('v1=')).map((p) => p.slice(3));
  if (!timestamp || signatures.length === 0) return null;

  // Reject anything older than 5 minutes (stops replayed requests)
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return null;

  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(env.STRIPE_WEBHOOK_SECRET),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${timestamp}.${payload}`));
  const expected = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
  if (!signatures.some((s) => timingSafeEqual(s, expected))) return null;

  return JSON.parse(payload);
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
