// The install site's pages: plain HTML, no script. Every value from a
// request or from the Cloudflare API goes through `esc`.

/** @typedef {import("../../cli/src/permissions.mjs").Permission} Permission */
/** @typedef {import("../../cli/src/preflight.mjs").Report} Report */
/** @typedef {import("../../cli/src/preflight.mjs").Check} Check */

/** @param {string} text */
export function esc(text) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Text with its dashboard links made links. Only https://dash.cloudflare.com
 * addresses are linked; everything is escaped.
 *
 * @param {string} text
 */
function linked(text) {
  const link = /https:\/\/dash\.cloudflare\.com\/[^\s<>"']*/g;
  let out = "";
  let at = 0;
  for (const match of text.matchAll(link)) {
    const index = /** @type {number} */ (match.index);
    out += esc(text.slice(at, index));
    out += `<a href="${esc(match[0])}" rel="noopener noreferrer">${esc(match[0])}</a>`;
    at = index + match[0].length;
  }
  return out + esc(text.slice(at));
}

/**
 * @param {string} title
 * @param {string} body
 */
function layout(title, body) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)}</title>
<link rel="stylesheet" href="/install/style.css">
</head>
<body>
<main>
${body}
</main>
</body>
</html>
`;
}

/**
 * @param {string} title
 * @param {string} message
 */
export function problemPage(title, message) {
  return layout(
    title,
    `<h1>${esc(title)}</h1>
<p>${esc(message)}</p>
<p><a href="/install">Back to the install page</a></p>`,
  );
}

/**
 * @typedef {{ domain: boolean, mail: boolean, ssh: boolean }} LinkOptions
 * @typedef {{ accountId: string, domain: string, mail: boolean, ssh: boolean }} Form
 */

/**
 * The install page, and after a check, the same page with its result.
 *
 * @param {{
 *   options: LinkOptions,
 *   link: { permissions: Permission[], url: string },
 *   csrf: string,
 *   form: Form,
 *   problems?: string[],
 *   report?: Report,
 * }} page
 */
export function landingPage({ options, link, csrf, form, problems, report }) {
  const checked = (/** @type {boolean} */ on) => (on ? " checked" : "");
  const prefilled = link.permissions.filter((p) => p.key);
  const byHand = link.permissions.filter((p) => !p.key);
  const permission = (/** @type {Permission} */ p) =>
    `<li><strong>${esc(p.scope === "zone" ? "Zone" : "Account")} &gt; ${esc(p.group)} &gt; ${esc(p.level)}</strong>: ${esc(p.why)}</li>`;

  return layout(
    report ? "Preflight result - ore install" : "Install ore",
    `<h1>Install ore on your own Cloudflare account</h1>
${report ? resultSection(report) : ""}${problems?.length ? problemList(problems) : ""}
<section>
<h2>What gets installed</h2>
<p>ore is a git forge that runs on Cloudflare. An install puts three Workers
on <em>your</em> account, billed to you: stratadb (its database), ore-ci
(CI) and ore itself, with the storage they use: Artifacts for git objects,
R2 buckets, a D1 database, queues, Workers KV, Durable Objects, a Workflow
and containers.</p>
<p>It needs the <strong>Workers Paid</strong> plan: Artifacts and Containers
are Paid only, and the Free plan's CPU limit is too small for git.</p>
<p>This site checks today whether an account is ready, without changing
it. Installing from here comes next; until then, install with ore-cli and
<code>scripts/deploy.sh</code>.</p>
</section>

<section>
<h2>1. Create an API token</h2>
<form method="get" action="/install" class="options">
<fieldset>
<legend>The install will use</legend>
<label><input type="checkbox" name="domain" value="on"${checked(options.domain)}> a custom domain (recommended)</label>
<label><input type="checkbox" name="mail" value="on"${checked(options.mail)}> email notifications</label>
<label><input type="checkbox" name="ssh" value="on"${checked(options.ssh)}> git over SSH (needs the domain)</label>
</fieldset>
<button type="submit" class="secondary">Update the token link</button>
</form>
<p><a class="button" href="${esc(link.url)}" target="_blank" rel="noopener noreferrer">Create the token on Cloudflare</a></p>
<p>The link opens Cloudflare's form for an account-owned token with these
permissions filled in:</p>
<ul>${prefilled.map(permission).join("")}</ul>
${
  byHand.length
    ? `<p>Cloudflare's link cannot fill in these, so add them in the form yourself:</p>
<ul>${byHand.map(permission).join("")}</ul>`
    : ""
}${
      options.domain
        ? `<p>For the zone permissions, pick the zone that holds your domain.</p>`
        : ""
    }
</section>

<section>
<h2>2. Check your account</h2>
<form method="post" action="/install/check" autocomplete="off">
<input type="hidden" name="csrf" value="${esc(csrf)}">
<label for="token">API token</label>
<input id="token" name="token" type="password" required autocomplete="off" spellcheck="false">
<label for="account">Account id <span class="hint">(needed when the token sees several accounts)</span></label>
<input id="account" name="account" value="${esc(form.accountId)}" spellcheck="false" inputmode="text">
<label for="domain">Domain <span class="hint">(such as git.example.com, on a zone in the account)</span></label>
<input id="domain" name="domain" value="${esc(form.domain)}" spellcheck="false">
<label class="inline"><input type="checkbox" name="mail" value="on"${checked(form.mail)}> also check email sending</label>
<label class="inline"><input type="checkbox" name="ssh" value="on"${checked(form.ssh)}> also check SSH (Spectrum)</label>
<button type="submit">Check my account</button>
</form>
</section>

<section>
<h2>What happens to the token</h2>
<p>It is used for this one check and then dropped. Every request it makes
is a read (GET) to api.cloudflare.com; the site refuses to send any other.
It is never stored, logged, put in a link or a cookie, or shown back to
you. When you are done, you can delete it in Cloudflare's dashboard.</p>
</section>`,
  );
}

/** @param {string[]} problems */
function problemList(problems) {
  return `<section class="problems" role="alert">
<h2>Check the form</h2>
<ul>${problems.map((p) => `<li>${esc(p)}</li>`).join("")}</ul>
</section>
`;
}

/** @param {Report} report */
function resultSection(report) {
  const counts = { pass: 0, fail: 0, warn: 0, unknown: 0 };
  for (const check of report.checks) counts[check.status]++;
  const verdict = counts.fail
    ? "Fix the failures before installing."
    : "Nothing blocks an install." +
      (counts.warn || counts.unknown
        ? " Read the warnings and unknowns first."
        : "");
  const where = report.account
    ? `Account ${report.account.name ? `${report.account.name} ` : ""}(${report.account.id})`
    : "No account chosen";
  const accounts =
    !report.account && report.accounts.length > 1
      ? `<p>Accounts the token sees:</p>
<ul>${report.accounts.map((a) => `<li><code>${esc(a.id)}</code> ${esc(a.name)}</li>`).join("")}</ul>`
      : "";
  return `<section class="result" aria-labelledby="result">
<h2 id="result">Preflight result</h2>
<p>${esc(where)}: ${counts.fail} failed, ${counts.warn} warning${counts.warn === 1 ? "" : "s"}, ${counts.unknown} unknown. ${esc(verdict)}</p>
<ul class="checks">${report.checks.map(checkItem).join("")}</ul>
${accounts}</section>
`;
}

/** @param {Check} check */
function checkItem(check) {
  return `<li class="check ${esc(check.status)}">
<span class="status">${esc(check.status.toUpperCase())}</span>
<strong>${esc(check.label)}</strong>: ${esc(check.detail)}${
    check.fix ? `<br><span class="fix">Fix: ${linked(check.fix)}</span>` : ""
  }${
    check.raw && check.status !== "pass"
      ? `<br><span class="raw">Cloudflare said: ${esc(check.raw)}</span>`
      : ""
  }
</li>`;
}

export const STYLE = `:root {
  color-scheme: light dark;
  --bg: #ffffff;
  --fg: #1f2328;
  --muted: #59636e;
  --line: #d1d9e0;
  --accent: #0b5cad;
  --pass: #1a7f37;
  --fail: #cf222e;
  --warn: #9a6700;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0d1117;
    --fg: #e6edf3;
    --muted: #9198a1;
    --line: #3d444d;
    --accent: #4493f8;
    --pass: #3fb950;
    --fail: #f85149;
    --warn: #d29922;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--fg);
  font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
}
main { max-width: 46rem; margin: 0 auto; padding: 2rem 1rem 4rem; }
h1 { font-size: 1.75rem; line-height: 1.25; }
h2 { font-size: 1.25rem; margin-top: 2rem; }
a { color: var(--accent); }
code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.9em; }
section { border-top: 1px solid var(--line); }
fieldset { border: 1px solid var(--line); border-radius: 6px; margin: 0 0 1rem; }
label { display: block; margin-top: 0.75rem; font-weight: 600; }
fieldset label, label.inline { font-weight: normal; }
.hint { color: var(--muted); font-weight: normal; }
input:not([type="checkbox"]) {
  display: block;
  width: 100%;
  margin-top: 0.25rem;
  padding: 0.5rem;
  font: inherit;
  color: inherit;
  background: transparent;
  border: 1px solid var(--line);
  border-radius: 6px;
}
button, a.button {
  display: inline-block;
  margin-top: 1rem;
  padding: 0.5rem 1rem;
  font: inherit;
  font-weight: 600;
  color: #ffffff;
  background: var(--accent);
  border: 0;
  border-radius: 6px;
  text-decoration: none;
  cursor: pointer;
}
button.secondary { color: var(--fg); background: transparent; border: 1px solid var(--line); margin-top: 0; }
.checks { list-style: none; padding: 0; }
.check { padding: 0.5rem 0; border-bottom: 1px solid var(--line); overflow-wrap: anywhere; }
.status { display: inline-block; min-width: 5.5rem; font-weight: 700; font-size: 0.85em; }
.pass .status { color: var(--pass); }
.fail .status { color: var(--fail); }
.warn .status, .unknown .status { color: var(--warn); }
.fix { display: inline-block; margin-top: 0.25rem; }
.raw { color: var(--muted); font-size: 0.9em; }
.problems { color: var(--fail); }
`;
