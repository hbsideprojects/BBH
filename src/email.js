/**
 * Sending email through Cloudflare Email Service.
 * Emails come from MAIL_FROM (set in wrangler.jsonc). A failed email is
 * logged, never shown to the visitor, because the data is already saved.
 */
export async function sendEmail(env, { to, subject, text, html, replyTo }) {
  try {
    await env.EMAIL.send({
      from: { email: env.MAIL_FROM, name: 'BikeBoxHire.io' },
      to,
      replyTo,
      subject,
      text,
      html: html || '<p>' + escapeHtml(text).replace(/\n/g, '<br>') + '</p>',
    });
    return true;
  } catch (err) {
    console.error('Email send failed', to, err.code, err.message);
    return false;
  }
}

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
