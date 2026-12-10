import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// The only file that talks to Resend. With a fakeDir, each email is written to
// a file there instead of being sent, so the email screens can be tried
// without a key.
export function createMailer({ resendKey, from, fakeDir }) {
  if (fakeDir) {
    mkdirSync(fakeDir, { recursive: true });
    let count = 0;
    return {
      async send({ to, subject, text }) {
        count += 1;
        const file = join(fakeDir, `${Date.now()}-${count}.txt`);
        writeFileSync(file, `To: ${to}\nSubject: ${subject}\n\n${text}\n`);
      },
    };
  }

  if (!resendKey) {
    return {
      async send() {
        throw new Error("Email is not set up: set RESEND_API_KEY, or FAKE_MAIL=1 for local use.");
      },
    };
  }

  return {
    async send({ to, subject, text }) {
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { authorization: `Bearer ${resendKey}`, "content-type": "application/json" },
        body: JSON.stringify({ from, to, subject, text }),
      });
      if (!response.ok) throw new Error(`Resend answered ${response.status}`);
    },
  };
}
