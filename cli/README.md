# ore-cli

Command-line tools for installing ore on your own Cloudflare account. The
first command, `ore-cli preflight`, checks an account **read-only** and
explains every gap before an install: what is missing, why ore needs it,
and how to fix it.

Node.js 22 or newer, no dependencies. From a checkout:

```sh
export CLOUDFLARE_API_TOKEN=...          # never passed as an argument
node cli/bin/ore-cli.mjs preflight --domain git.example.com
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

## Tests

`npm run test:cli` (part of `npm run check`) type-checks the package (JSDoc
types, `tsc -p cli`) and runs `node --test` against a fake Cloudflare API
(`test/fake-cloudflare.mjs`). The tests never reach the network.
