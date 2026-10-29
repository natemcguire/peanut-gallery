// Console mailer for local mode: the code prints in the terminal running `peanut-gallery dev`.
export function consoleMailer(log = (s) => console.log(s)) {
  return {
    name: 'console',
    async send({ to, code }) {
      log(`  code for ${to}: ${code}  (expires in 10 minutes)`);
    },
  };
}
