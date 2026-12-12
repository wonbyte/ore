# ore-cli

Command-line tools for installing ore on your own Cloudflare account:

- `ore-cli preflight` checks an account **read-only** and explains every
  gap before an install: what is missing, why ore needs it, and how to
  fix it;
- `ore-cli init` writes an install settings file;
- `ore-cli install` creates what ore needs and deploys stratadb, ore-ci
  and ore from a release;
- `ore-cli upgrade` moves an install to another release, rolling a Worker
  back when its health check fails.

Node.js 22 or newer, no dependencies. From a checkout:

```sh
export CLOUDFLARE_API_TOKEN=...          # never passed as an argument
node cli/bin/ore-cli.mjs preflight --domain git.example.com
node cli/bin/ore-cli.mjs init --account <id> --prefix mygit --domain git.example.com --release <tag>
node cli/bin/ore-cli.mjs install --dry-run
node cli/bin/ore-cli.mjs install
```

(`npm install -g ./cli` puts `ore-cli` on the path.)

## preflight

```
ore-cli preflight [--account <id>] [--domain <host>] [--mail] [--ssh] [--json]
```

| Option            | What it does                                                                         |
| ----------------- | ------------------------------------------------------------------------------------ |
| `--account <id>`  | the account to check; or `CLOUDFLARE_ACCOUNT_ID`. Needed when the token sees several |
| `--domain <host>` | ore's custom domain: checks that a zone in the account holds it and is active        |
| `--mail`          | also check Email sending (`mail` in the settings file)                               |
| `--ssh`           | also check Spectrum, for git over SSH (`ssh`); needs `--domain`                      |
| `--json`          | print JSON instead of a table                                                        |

The token is read from `CLOUDFLARE_API_TOKEN` only, and never printed. The
exit code is 0 when no check failed, 1 when one did, 2 on a usage error.
A warning or an unknown does not fail the run, but read it.

Every request is a `GET` to `api.cloudflare.com`; the HTTP layer
(`src/http.mjs`) refuses any other method before it is sent, and a test
holds it to that.

### What it checks

| Check           | Request                                                                         | Permission it needs                 |
| --------------- | ------------------------------------------------------------------------------- | ----------------------------------- |
| API token       | `/user/tokens/verify`, else `/accounts/{id}/tokens/verify`                      | none                                |
| Account         | `/accounts`                                                                     | none                                |
| Workers Paid    | `/accounts/{id}/subscriptions`                                                  | Account > Billing > Read (optional) |
| R2              | `/accounts/{id}/r2/buckets`                                                     | Account > Workers R2 Storage > Read |
| Artifacts       | `/accounts/{id}/artifacts/namespaces`                                           | Account > Artifacts > Read          |
| Containers      | `/accounts/{id}/containers/applications`                                        | Account > Workers Containers > Read |
| Workflows       | `/accounts/{id}/workflows`                                                      | Account > Workers Scripts > Read    |
| Durable Objects | `/accounts/{id}/workers/durable_objects/namespaces`                             | Account > Workers Scripts > Read    |
| Queues          | `/accounts/{id}/queues`                                                         | Account > Queues > Read             |
| D1              | `/accounts/{id}/d1/database`                                                    | Account > D1 > Read                 |
| Workers KV      | `/accounts/{id}/storage/kv/namespaces`                                          | Account > Workers KV Storage > Read |
| Domain          | `/zones?name=<suffix>&account.id={id}`                                          | Zone > Zone > Read                  |
| Email sending   | `/accounts/{id}/email/sending/limits`, `/zones/{zone}/email/sending/subdomains` | Account > Email Sending > Read      |
| Spectrum (SSH)  | `/zones/{zone}/spectrum/apps`                                                   | Zone > Zone Settings > Read         |

Each check is `pass`, `fail`, `warn` or `unknown`, with one line of detail,
a fix (with a dashboard link where there is one) and, unless it passed,
what Cloudflare said. A failed request is read as, in this order:

1. **not enabled**: a known code (R2's 10042) or a message telling you to
   enable the product (in the dashboard);
2. **needs a paid plan**: a message that says so;
3. **missing permission**: HTTP 401 or 403, or code 10000 or 9109: the
   detail names the permission group to add;
4. **unknown**: anything else, with the raw error. Preflight does not guess.

Workers Paid comes from the account's subscriptions when the token has
Billing Read. Without it, preflight infers it: a product that answers
"needs a paid plan" fails it; Artifacts and Containers both answering (they
exist only on Workers Paid) make it a warning that says it was inferred;
otherwise it is unknown. Without `--domain` the domain check warns: ore
would be on `workers.dev`, and stratadb's read cache only works behind a
custom domain. With `--ssh`, a zone on the Free plan fails (Spectrum to a
Worker needs Pro or Business and the Spectrum add-on, which preflight
cannot read).

When the token sees several accounts and none was chosen, preflight lists
them and stops: run it again with `--account <id>`.

### The install token

Preflight ends with the permissions of an account-owned install token
(Workers Scripts, Workers KV Storage, Workers R2 Storage, D1, Queues,
Artifacts and Workers Containers Edit, Billing Read; on the zone, Zone
Read, Workers Routes and DNS Edit; Email Sending Edit with `--mail`, Zone
Settings Edit with `--ssh`) and a link to Cloudflare's create-token form
with them filled in. Edit includes Read, so the same token runs preflight;
a token with only the Read groups is enough for preflight alone.

The link uses the account token template
(`https://dash.cloudflare.com/?to=/:account/api-tokens&permissionGroupKeys=...`).
Cloudflare documents keys only for some groups, so Artifacts, Workers
Containers, Email Sending, Zone and Zone Settings are added by hand, and
the zone is picked in the form.

### Error codes

Cloudflare documents few of these codes; these are unconfirmed and worth
checking against a real Free account:

- 10042 for R2 not enabled (from stratadb's experience, not the docs);
- the messages for "needs a paid plan" from Artifacts, Containers and
  Email sending, which preflight matches by wording;
- how Workers Paid and Workers Free appear in `/subscriptions`
  (`rate_plan.public_name` and `id`; an unrecognised name is unknown);
- the permission group name "Workers Containers".

## init

```
ore-cli init --account <id> --prefix <name> --release <tag> [--domain <host>]
             [--ci=<bool> --ci-image <ref>] [--ssh=<bool> --ssh-image <ref>]
             [--mail=<bool> --mail-from <address>] [--sites=<bool>]
             [--ore-source <url|dir> --stratadb-source <url|dir>]
             [--config <file>] [--force]
```

Writes the install settings file, `ore-install.json` in the current
directory unless `--config` names another. In a terminal it asks for the
account, prefix, domain and release when they are not given. The file
holds **no secret**, so it can be kept in version control:

| Field                   | What it is                                                                                                                                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `accountId`             | the Cloudflare account                                                                                                                                                                                             |
| `prefix`                | names every resource (below); 2-32 lowercase letters, digits, hyphens                                                                                                                                              |
| `domain` (optional)     | ore's host, on a zone in the account. stratadb gets `db.<parent>` (`dbDomain` overrides it), SSH `ssh.<parent>`. Without it, both Workers are on the account's `workers.dev` subdomain                             |
| `features`              | `ci`, `mail`, `ssh`, `sites`: all off unless asked for                                                                                                                                                             |
| `mail.from`             | with `mail`: the address ore sends from                                                                                                                                                                            |
| `images`                | `ci` and `ssh` container image references, needed by those features                                                                                                                                                |
| `rateLimitNamespaceIds` | five random ids between 1,000,000,000 and 2,147,483,647, for stratadb's two rate limits and ore's three: an account has one namespace per id and no API lists them, so they are drawn far from hand-picked numbers |
| `release`               | `version`, the tag of ore and stratadb to install, and `source`, where to fetch them (below)                                                                                                                       |

**CI and SSH are off by default.** Both run in containers whose images
ore does not publish yet (roadmap 8e), and a fresh account's registry has
neither. With `--ci=true --ci-image <ref>` or `--ssh=true --ssh-image
<ref>` they are installed with the image named; until then, leave them
off. While CI is off, ore-ci's Worker is a small placeholder that answers
every call with 503, because ore's `CI` service binding needs a Worker of
that name; ore then shows CI as unavailable.

## install

```
ore-cli install [--config <file>] [--dry-run] [--wait <seconds>]
```

Reads `CLOUDFLARE_API_TOKEN` (the install token preflight describes) and
the settings file, then:

1. **preflight**, the same checks as `ore-cli preflight` with the
   settings' account, domain, `mail` and `ssh`. A failed check stops the
   install before anything changes.
2. **resources**, each looked up first and created only when missing:
   the push queue and its dead-letter queue, the R2 buckets (stratadb's
   backups, ore's LFS bucket, and ore-ci's with a lifecycle rule that
   deletes `runs/` after 14 days), and the D1 search database. Their ids
   go to the state file as they are made. stratadb's two KV namespaces
   are created by Wrangler on its first deploy (and found again through
   its bindings after that); the Analytics Engine dataset, rate limit
   namespaces, Workflow, Durable Object classes and custom domains come
   with the deploys.
3. **secrets**, made on this machine with `node:crypto`: stratadb's
   `API_TOKEN` and `ADMIN_TOKEN`; ore's `ADMIN_TOKEN`, `PAT_PEPPER` and
   `CI_SECRETS_KEY` (64 hex characters each); with `ssh`, the gateway's
   `SSH_GATEWAY_SECRET` and an Ed25519 `SSH_HOST_KEY`. ore's
   `STRATADB_TOKEN` is stratadb's `API_TOKEN`, and ore-ci gets ore's
   `CI_SECRETS_KEY`. With `ci`, ore-ci's `R2_ACCESS_KEY_ID` and
   `R2_SECRET_ACCESS_KEY` (an R2 API token with Object Read & Write on
   the CI bucket only, which only you can make) are read from the
   environment on the first run; `OAUTH_CLIENT_ID` and
   `OAUTH_CLIENT_SECRET` likewise turn on signing in with GitHub (a
   GitHub OAuth app with the callback `<url>/login/oauth/callback`).
   All of them go to the secrets file, never to the output.
4. **source**: the release's tag of each repository, fetched into
   `.ore-install/releases/<tag>/` next to the settings file.
5. **deploys**, in order: stratadb, then ore-ci (or the placeholder),
   then ore. For each repository it runs `npm ci`, writes
   `deploy/<prefix>.json` from the settings, runs the repository's own
   generator (`node scripts/deploy-config.mjs <prefix>`) and then `npx
wrangler deploy -c .wrangler.<prefix>.jsonc --env <prefix>
--secrets-file <file>`, with the Worker's secrets in a temporary file
   readable only by you, removed after the deploy. ore's web UI is built
   first and its asset version passed as `scripts/deploy.sh` does.
   Wrangler gets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` from
   the environment.
6. **health**, after each deploy: stratadb's `GET /health`, then ore's
   `GET /health` and `GET /api/status` (a part that is `down` fails; a
   new install's backups read as degraded until the first daily drill).
   Each check retries for `--wait` seconds (120 by default), since a new
   custom domain needs its certificate first.

It ends with ore's URL and how to make the first account: ore is
invitation-only and starts with no accounts. With the operator token
(`ore.ADMIN_TOKEN` in the secrets file), `POST /api/invites` makes an
invitation link; open it, pick a username, and the account is created
signed in with a first token; `PATCH /api/admin/users/<login>` with
`{"siteAdmin": true}` then makes it a site administrator. The install
prints both commands with your URL filled in.

### Running it again

Install is safe to run again, and that is how it resumes. Each resource
is looked up before it is created and recorded once it exists; secrets
are made only when missing; a release already fetched is reused; and the
state file records a fingerprint of what each Worker was last deployed
with (the release, its generated settings, its secret names), so a
Worker whose fingerprint has not changed is not deployed again. After a
failure, fix the cause and run the same command: it skips what is done
and carries on. After a success, a second run checks health and changes
nothing.

### The files

Next to the settings file (`ore-install.json`):

| File                       | Holds                                                                                          |
| -------------------------- | ---------------------------------------------------------------------------------------------- |
| `ore-install.state.json`   | what the install made: queue and D1 ids, buckets, deployed fingerprints, the installed release |
| `ore-install.secrets.json` | every secret, mode 0600 (made private again, with a warning, if it is not)                     |
| `.ore-install/`            | fetched releases and the CI placeholder; safe to delete                                        |

**Back up `ore-install.secrets.json`.** Upgrades redeploy the same
secrets from it; without it every secret has to be rotated by hand, and
a new `PAT_PEPPER` or `CI_SECRETS_KEY` invalidates every personal access
token or stored CI secret.

### Dry run

`--dry-run` prints every step, every API request it would send (`would
send POST /accounts/.../queues {...}`), every command with its directory,
every file it would write (the generated `deploy/<prefix>.json` files in
full) and every health check, and changes nothing: no API writes, no
commands, no files. With a token it still reads (preflight, the lookups),
so the plan shows what exists already; without one it reads nothing and
plans as if the account were empty.

### The release source

`release.source` is `{ "type": "git", "ore": <url>, "stratadb": <url> }`,
by default `https://git.wonbyte.dev/wonbyte/ore.git` and
`.../stratadb.git`: ore serves git over HTTPS but no tarball of a tag, so
the tag is fetched with `git clone --depth 1 --branch <tag>`. A mirror or
a `file://` URL works the same way. `{ "type": "dir", ... }` with two
absolute paths copies local checkouts instead (without `node_modules`,
`.git` and `.wrangler`), whatever the version says: that is for trying
unreleased code. The copy is made once per version, so deploy a change
with a new label (`upgrade --to dev-2`). A release must have `deploy/<name>.json` support in both
repositories (ore's `scripts/deploy-config.mjs`, stratadb's likewise),
and building ore needs the Node.js version its `package.json` asks for.

## upgrade

```
ore-cli upgrade [--to <tag>] [--config <file>] [--dry-run] [--wait <seconds>]
```

Runs preflight, fetches the release (`--to`, or `release.version` in the
settings), makes any resource or secret a newly enabled feature needs
(**secrets are never rotated**: existing values are deployed again), and
regenerates both repositories' settings from the saved settings and
state. Then it deploys stratadb, ore-ci and ore in that order, each
followed by its health check. Before each deploy it reads the Worker's
live version (`GET /accounts/{id}/workers/scripts/{name}/deployments`).
When a health check fails, it rolls that Worker back to that version
(`wrangler rollback <version> --message ... --yes`), checks it again, and
stops: the Workers after it stay on the old release, and the ones before
it on the new one, which every release must allow (a newer stratadb
serves an older ore). The settings file moves to the new release only
when every Worker passed. Run the same upgrade again after fixing the
cause: Workers already on the new release are skipped. The placeholder
ore-ci is never redeployed by an upgrade.

A rollback cannot cross a deploy that changed a Worker's `exports` (a new
Durable Object class): turning SSH on or off, or a release that adds a
class, is one-way. Roll such a deploy forward instead.

## What an install creates, and what it costs

With the prefix `mygit`:

| Resource                 | Name                                                                                                                 |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| Workers                  | `mygit-stratadb`, `mygit-ore-ci`, `mygit-ore`                                                                        |
| Custom domains           | `<domain>` (ore), `db.<parent>` (stratadb)                                                                           |
| Queues                   | `mygit-ore-push-events`, `mygit-ore-push-events-dlq`                                                                 |
| R2 buckets               | `mygit-stratadb-backups`, `mygit-ore-lfs`, `mygit-ore-ci` (with CI)                                                  |
| D1 database              | `mygit-ore-search`                                                                                                   |
| KV namespaces            | two, for stratadb (made by Wrangler)                                                                                 |
| Artifacts namespace      | `mygit-ore`                                                                                                          |
| Analytics Engine dataset | `mygit_stratadb_requests`                                                                                            |
| Workflow (with CI)       | `mygit-ore-ci`                                                                                                       |
| Durable Objects          | ore's `RepoObject` (and `SshGateway` with SSH), stratadb's `Shard`, `Directory`, `Coordinator`, ore-ci's `CiSandbox` |

ore needs the **Workers Paid** plan (5 USD a month at the time of
writing): Artifacts, Containers and outbound email are Paid-only, and
Free Workers' CPU and subrequest limits are too small for git. Usage
beyond the plan's allowance is billed: Artifacts storage and
operations, R2, D1, Queues, Durable Objects, and with CI, Containers
time (ore-ci runs up to 20 `standard-3` instances). SSH needs a Pro or
Business zone and the Spectrum add-on. Check Cloudflare's pricing pages
before turning on CI or SSH.

## What still needs a person

- **R2** must be enabled once in the dashboard (it asks for a payment
  method); preflight fails until it is.
- **A workers.dev subdomain**, when there is no domain: open Workers &
  Pages in the dashboard once.
- **Email**: with `mail`, onboard the sending domain to Email Service.
- **SSH**: with `ssh`, create the Spectrum application (`ssh.<parent>`,
  TCP 22, the ore Worker as origin).
- **Static sites**: with `sites`, the proxied wildcard DNS record and the
  routes with no Worker (docs/runbook.md, "Static sites").
- **Container images**, for CI and SSH, until ore publishes them.
- **The first account** (above), and optionally a GitHub OAuth app.

## Uninstall

There is no `ore-cli uninstall`: deleting repositories' data is for a
person to decide. To remove an install by hand, in the dashboard or with
Wrangler (each `wrangler` command with `CLOUDFLARE_ACCOUNT_ID` set):

1. delete the Workers, ore first: `npx wrangler delete --name mygit-ore`,
   then `mygit-ore-ci` and `mygit-stratadb` (this removes their custom
   domains, Durable Objects and their data, and the Workflow);
2. empty and delete the R2 buckets: `npx wrangler r2 bucket delete <name>`
   (a bucket must be empty first: delete its objects in the dashboard);
3. `npx wrangler queues delete mygit-ore-push-events` and the `-dlq`;
4. `npx wrangler d1 delete mygit-ore-search`;
5. delete stratadb's two KV namespaces (`npx wrangler kv namespace list`
   shows them) and the Artifacts namespace `mygit-ore` in the dashboard
   (this deletes every repository's git data);
6. remove the Spectrum app and the email sending domain if you made them;
7. delete `ore-install.state.json`, `ore-install.secrets.json` and
   `.ore-install/`, and revoke the install token.

## Tests

`npm run test:cli` (part of `npm run check`) type-checks the package (JSDoc
types, `tsc -p cli`) and runs `node --test` against a fake Cloudflare API
(`test/fake-cloudflare.mjs` for preflight; `test/fake-install.mjs` for
install and upgrade, a stateful account with the Workers' health routes
and a fake command runner in place of git, npm and Wrangler). The tests
never reach the network and never spawn a process. They cover a fresh
install's order, resuming after a failed create and a failed deploy, a
second run that changes nothing, an upgrade that rolls back on a failed
health check and then finishes, dry runs that write nothing, and secrets
that are never printed and stored 0600.

### How writes are kept apart

Preflight receives only the read client (`src/http.mjs`), which refuses
any method but GET before sending. Install and upgrade also get the write
client (`src/write-api.mjs`): four named operations (create a queue,
create a bucket, set a bucket's lifecycle, create a D1 database), with
no general request function; a dry run swaps it for one that prints the
requests instead. Everything else that changes the account goes through
`wrangler deploy` and `wrangler rollback`, run by an injected command
runner (`src/runner.mjs`).
