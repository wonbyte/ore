# ore-install

The install site: a Worker, apart from ore, served at `<ore's domain>/install`
(for example `git.wonbyte.dev/install`). It helps someone put ore on
**their own** Cloudflare account. It does not open sign-ups on the instance
it is served from.

Today it checks an account, read-only. Running an install and opt-in
automatic upgrades come later (roadmap 8h2 and 8h3).

## What it does

1. `/install` explains what an install puts on the account (stratadb,
   ore-ci and ore, with their storage) and that it needs Workers Paid.
2. Its "Create the token on Cloudflare" button opens Cloudflare's form for
   an account-owned token with the install's permissions filled in. The
   link and the list of permissions come from ore-cli
   (`cli/src/permissions.mjs`), the one place they are defined; the
   permissions Cloudflare's link cannot fill in are listed to add by hand.
   The checkboxes above it (domain, mail, SSH) change the list.
3. The visitor pastes the token (and optionally the account id, domain,
   mail and SSH choices) into a form. `POST /install/check` runs ore-cli's
   preflight (`cli/src/preflight.mjs`, over the GET-only client in
   `cli/src/http.mjs`) and shows each check with its fix.

## What it never does

- Store the token, log it, put it in a URL or a cookie, or show it back.
  It travels in the POST body, is used for that one preflight and dropped;
  any page is scrubbed of it in case Cloudflare's answer repeated it.
- Send Cloudflare anything but a GET: the client refuses other methods
  before they are sent.
- Run a script in the browser: the pages are plain HTML with a strict CSP
  (`default-src 'none'`, one stylesheet of its own, no framing).
- Accept the form from another origin: `POST /install/check` needs the
  site's own `Origin`, a same-origin `Sec-Fetch-Site` when sent, and the
  CSRF value from its `__Host-` cookie. Other methods are refused.

It has no bindings, so there is nowhere for it to keep anything.

## Develop and test

No dependencies of its own. The tests call the handler with a fake
Cloudflare API (`cli/test/fake-cloudflare.mjs`); `npm run check` runs them
as `npm run test:install`:

```sh
npm run test:install
```

## Deploy

Not part of `scripts/deploy.sh`. An optional block in `deploy/<name>.json`
describes it:

```json
"install": { "worker": "ore-install-mygit", "zone": "example.com" }
```

`worker` is its Worker name; `zone` is the zone that holds ore's `domain`
(which it needs). `node scripts/deploy-config.mjs <name>` then also writes
`install/.wrangler.<name>.jsonc`, with the routes `<domain>/install` and
`<domain>/install/*`. Deploying it is a separate, deliberate step:

```sh
cd install && npx wrangler deploy -c .wrangler.<name>.jsonc --env <name>
```

`deploy/production.json` has no install block yet.
