/**
 * Sending email through Resend (resend.com), as chosen in the Notion stack.
 * Needs the Cloudflare secret RESEND_API_KEY, and bikeboxhire.io verified
 * as a sending domain in Resend. Emails come from MAIL_FROM (wrangler.jsonc).
 * A failed email is logged, never shown to the visitor, because the data is
 * already saved in the database.
 */
export async function sendEmail(env, { to, subject, text, html, replyTo }) {
  if (!env.RESEND_API_KEY) {
    console.error('Email not sent: RESEND_API_KEY secret is missing', to, subject);
    return false;
  }
  try {
    const res = await fetch((env.RESEND_API_BASE || 'https://api.resend.com') + '/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: `BikeBoxHire.io <${env.MAIL_FROM}>`,
        to: [to],
        reply_to: replyTo || undefined,
        subject,
        text,
        html: html || '<p>' + escapeHtml(text).replace(/\n/g, '<br>') + '</p>',
      }),
    });
    if (!res.ok) throw new Error(`Resend ${res.status}: ${await res.text()}`);
    return true;
  } catch (err) {
    console.error('Email send failed', to, err.message);
    return false;
  }
}

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
