// Resend mailer: one POST to https://api.resend.com/emails. Fetch API only, so it runs on Workers.
export function resendMailer({ apiKey, from, fetch: f = globalThis.fetch }) {
  if (!apiKey) throw new Error('resendMailer needs apiKey (RESEND_API_KEY)');
  if (!from) throw new Error('resendMailer needs a from address (mail.from in peanut.config.json)');
  return {
    name: 'resend',
    async send({ to, subject, text }) {
      const r = await f('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from, to: [to], subject, text }),
      });
      if (!r.ok) throw new Error(`Resend ${r.status}: ${(await r.text()).slice(0, 200)}`);
    },
  };
}
