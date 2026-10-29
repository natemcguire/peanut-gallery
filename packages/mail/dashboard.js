// "Codes in dashboard" mailer (deploy --codes-in-dashboard): no email is sent. The code is written to the
// changes feed as a CODE event that only the owner sees in `peanut-gallery watch`, then forwarded by hand.
// The plaintext is cleared from the feed after 10 minutes (see store.purgeCodeEvents).
export function dashboardMailer(store, now = () => Date.now()) {
  return {
    name: 'dashboard',
    async send({ to, code }) {
      const at = now();
      await store.purgeCodeEvents(at - 10 * 60 * 1000);
      await store.change('CODE', null, null, null, at, { email: to, code });
    },
  };
}
