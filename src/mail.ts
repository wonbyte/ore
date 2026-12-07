// Sending email (docs/how-it-works.md, "Email"): through Cloudflare Email
// Service's send_email binding EMAIL, from the address MAIL_FROM. Without
// either, ore sends no email and settings says so.
//
// Two kinds: the code that proves an address is someone's, and
// notifications (src/events/notify.ts), one email per thread event, with
// threading headers so a mail client groups a thread's emails.

import type { NotificationEntry } from "./catalog/model";

export interface Mail {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
  readonly headers?: Record<string, string>;
}

export type Mailer = (mail: Mail) => Promise<void>;

interface MailEnv {
  readonly EMAIL?: SendEmail;
  readonly MAIL_FROM?: string;
}

// The address mail comes from, if sending is set up.
export function mailFrom(env: Env): string | null {
  const { EMAIL, MAIL_FROM } = env as unknown as MailEnv;
  return EMAIL === undefined ||
    typeof MAIL_FROM !== "string" ||
    MAIL_FROM.trim() === ""
    ? null
    : MAIL_FROM.trim();
}

export function mailerFor(env: Env): Mailer | null {
  const from = mailFrom(env);
  const binding = (env as unknown as MailEnv).EMAIL;
  if (from === null || binding === undefined) return null;
  return async (mail) => {
    await binding.send({
      from: { name: "ore", email: from },
      to: mail.to,
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
      ...(mail.headers === undefined ? {} : { headers: mail.headers }),
    });
  };
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// A plain layout: the text, as paragraphs, and a muted footer.
function layout(paragraphs: readonly string[], footer: readonly string[]) {
  const p = (text: string, style = "") =>
    `<p style="margin:0 0 12px;${style}">${escapeHtml(text).replace(/\n/g, "<br>")}</p>`;
  return `<!doctype html><html><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;line-height:1.5;color:#1f2328;max-width:640px">
${paragraphs.map((text) => p(text)).join("\n")}
<hr style="border:0;border-top:1px solid #d1d9e0;margin:20px 0">
${footer.map((text) => p(text, "color:#59636e;font-size:12px")).join("\n")}
</body></html>`;
}

export function verificationMail(to: string, code: string, base: string): Mail {
  const lines = [
    `Your ore verification code is ${code}.`,
    "Enter it in settings to send ore's notifications to this address. It works for 30 minutes.",
  ];
  const footer = [
    `If you did not ask for this, ignore this email: nothing changes until the code is entered. ${base}`,
  ];
  return {
    to,
    subject: `ore verification code: ${code}`,
    text: [...lines, "", "-- ", ...footer].join("\n"),
    html: layout(lines, footer),
  };
}

const REASONS: Record<NotificationEntry["reason"], string> = {
  mention: "you were mentioned",
  review_requested: "your review was requested",
  participating: "you are taking part in this thread",
  watching: "you are watching this repository",
};

const VERBS: Record<string, string> = {
  opened: "opened",
  closed: "closed",
  reopened: "reopened",
  merged: "merged",
  dequeued: "took out of the merge queue",
  assigned: "assigned",
  commented: "commented on",
  reviewed: "reviewed",
  review_dismissed: "dismissed a review on",
  ready_for_review: "marked ready for review",
  review_requested: "requested a review on",
};

// The longest excerpt of a comment's text an email quotes.
const EXCERPT = 4_000;

export function notificationMail(
  to: string,
  entry: NotificationEntry,
  base: string,
  host: string,
  body: string | null,
): Mail {
  const kind = entry.kind === "issue" ? "issue" : "pull request";
  const path = `/${entry.owner}/${entry.name}/${entry.kind === "issue" ? "issues" : "pulls"}/${entry.number}`;
  const who = entry.by === "" ? "ore" : entry.by;
  const verb = VERBS[entry.action] ?? entry.action.replace(/_/g, " ");
  const lines = [
    `${who} ${verb} ${kind} #${entry.number} in ${entry.owner}/${entry.name}: ${entry.title}`,
    ...(body === null || body.trim() === ""
      ? []
      : [
          [...body.trim()].length > EXCERPT
            ? `${[...body.trim()].slice(0, EXCERPT).join("")}…`
            : body.trim(),
        ]),
    `View it on ore: ${base}${path}`,
  ];
  const footer = [
    `You are receiving this because ${REASONS[entry.reason]}. Change email notifications: ${base}/settings`,
  ];
  // One id per thread: replies to it thread under it in mail clients.
  const thread = `<${entry.owner}/${entry.name}/${entry.kind}/${entry.number}@${host}>`;
  return {
    to,
    subject: `[${entry.owner}/${entry.name}] ${entry.title} (${entry.kind === "issue" ? "" : "PR "}#${entry.number})`,
    text: [...lines, "-- ", ...footer].join("\n\n"),
    html: layout(lines, footer),
    headers: {
      "In-Reply-To": thread,
      References: thread,
      "X-Ore-Reason": entry.reason,
    },
  };
}
