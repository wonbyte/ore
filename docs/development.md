# Development and deployment

Running ore on your machine, the test suite, deploying to Cloudflare, how
ore deploys itself, and where the code lives.

## Develop

Requires Node.js 26 (CI uses the version in `.nvmrc`), git 2.32 or newer
on `PATH` (the Artifacts local simulator runs it), and a checkout of
[stratadb](https://github.com/wonbyte/stratadb) beside this one for local
development.

```sh
npm ci
npm run check                    # types, formatting, tests and security rules
cp .dev.vars.example .dev.vars   # local secrets, ignored by git
npm run build:ui:cached          # the web UI's browser bundle, when changed
npx wrangler dev -c wrangler.jsonc -c ../stratadb/wrangler.jsonc
```

`npm run check` is the gate: it must pass before every commit. It is
`npm run check:static` (types, formatting, ore-ci's checks, the security
rules and the specs) followed by `npm test` (the web UI build and the
test suite). After
changing `wrangler.jsonc`, run `npm run types` to regenerate
`worker-configuration.d.ts` (never edit that file by hand).

stratadb's own client, `@wonbyte/stratadb-client`, comes from npm like
any other dependency; to take a new version, `npm install
@wonbyte/stratadb-client@latest`.

The test suite runs inside `workerd` through `@cloudflare/vitest-plugin`.
The Artifacts binding is the local simulator, the Durable Object and the
queue are real, and the `STRATADB` service binding is replaced by an
in-memory fake of stratadb's HTTP API (`test/helpers/fake-stratadb.ts`)
that follows stratadb's real contract: numeric versions, conditions,
single-slot transactions and per-transaction limits. Pushes in tests are
real packfiles built by `test/helpers/git-objects.ts`.

`scripts/e2e.sh` runs a real `git` client against `wrangler dev` with the
stratadb Worker beside it, at a pinned stratadb commit (`STRATADB_REF`).
It covers clone, push, protocol v2 pull, refused anonymous and bad-token
clones, a branch rule rejection with its reason, a 3 MiB push with git's
default 1 MiB `http.postBuffer` (probe plus chunked body), 150 tags in one
push reaching the history, a rejection of 900 refs, and delete then
re-create leaving nothing of the old repository, a Git LFS push and clone
with the real git-lfs client (skipped where it is not installed), and a sign-in through
the web UI's form followed by a server-rendered repository page. CI runs
it after the gate.

Where Chromium is installed for the `playwright` devDependency, e2e ends
with `scripts/ui-audit.mjs`, the web UI's layout in a real browser. It
seeds its own users, organisation and repository through the API, then
loads about 70 pages at desktop and phone widths and in dark mode, each
once as it loads and once with every disclosure open, and fails on:

- a page that scrolls sideways, or anything past its right edge;
- a short control (button, tab, badge, table heading) whose label wraps;
- buttons and fields side by side at different heights or off centre;
- table cells not laid out as cells, or a row whose cells end unevenly;
- a script or console error, or a stylesheet, script, image or font that
  is missing;
- an axe-core (WCAG 2.1 AA) violation, light and dark;
- a button, link or field that shows no focus ring when tabbed to;
- a first Tab stop that is not the skip link, or a skip link that leaves
  focus behind; focus left on the page body after the client moves to
  another page; and a command palette or shortcuts dialog that lets Tab
  out while open or does not give focus back when closed.

It also checks that a `#L120-L130` link lands below the sticky header and
that clicking or shift-clicking a line number never moves the page.

ore-ci's runner image carries the Chromium build of the pinned playwright
version (`PLAYWRIGHT_VERSION` in `ci/Dockerfile`), so ore's own pipeline
runs the check on every push and fails e2e when it cannot start a browser
there. Elsewhere, without a browser, e2e skips it (`npx playwright install
chromium` adds one). The weekly dependency update leaves playwright alone: bump the
devDependency and `PLAYWRIGHT_VERSION` together. Run it alone against any
local ore:

```sh
UI_AUDIT_URL=http://127.0.0.1:8797 UI_AUDIT_ADMIN_TOKEN=<ADMIN_TOKEN> node scripts/ui-audit.mjs
node scripts/ui-audit.mjs --only=issue,pull --shots=/tmp/shots  # some pages, with screenshots
```

To see what a change does to the UI's look, `npm run ui:compare`
(`scripts/ui-compare.sh`) screenshots every page the audit visits, at all
three views, here and at `origin/main` (or a commit given after `--`),
and compares them pixel by pixel (`scripts/ui-compare.mjs`, in Chromium).
It runs e2e twice, the base in a temporary worktree, both with this
tree's audit, which seeds the same data under fixed names, waits for
ore's event queue to settle, and draws times, hashes and latencies as
fixed text (`UI_AUDIT_STABLE`), so only the code differs.
The pages that differ by more than `UI_COMPARE_THRESHOLD` percent of
their pixels (default 0.1) are listed and shown in
`ui-compare/index.html` (base, head, and the changed pixels in red), and
it exits 1 if there are any. `UI_AUDIT_ONLY=issue,pull` limits it to
some pages. It is not part of `npm run check`: a change to the look is
often the point, and the report is for a person to read.

```sh
npm run ui:compare                       # against origin/main
npm run ui:compare -- HEAD~3             # against any commit
node scripts/ui-compare.mjs <base dir> <head dir> --out=report  # two screenshot sets
```

### Security rules

THREAT-MODEL.md lists who can attack ore, what they want, and the
invariants that stop them, with the code that enforces each.

The last step of `npm run check` is `npm run semguard`
(`scripts/semguard.sh check`): [semguard](https://semguard.leostera.dev)
checks the code against rules over its syntax and call graph, and a rule
that denies fails the check. ore's own rules, one per security invariant,
are in `.semguard/rules`:

| Rule                           | Holds that                                                                                                                                     |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `sandboxed-user-content`       | A Response whose body is stored content (a blob, an R2 object, a gist file, a log) sets `content-security-policy: default-src 'none'; sandbox` |
| `no-logged-secrets`            | No `logger.*` or `console.*` call names a token, secret, password, pepper, cookie, CSRF value, authorization header or client address          |
| `repo-access-checked`          | A function that looks a repository up with `catalog.getRepo` decides the caller's access too (or goes through `loadRepo`)                      |
| `multipart-form-checks`        | A handler that calls `request.formData()` checks the origin, the session, the CSRF field (with `safeEqual`) and the declared length first      |
| `constant-time-secret-compare` | CSRF values, signatures, MACs and computed secrets are compared with `safeEqual` (`src/auth/compare.ts`), never `===`                          |

Each rule's comment says what it accepts. A justified exception is
written where it is made, with its reason:
`// semguard: -repo-access-checked -- <reason>` on the line before
(`semguard-file:` for a whole file). `.semguard/fixture` holds a caught
and an allowed example of each rule, and `scripts/semguard-fixture.mjs`
(run by the same step) fails if what the rules find there changes; after
changing a rule on purpose, `SEMGUARD=<binary> node
scripts/semguard-fixture.mjs --update` rewrites `expected.txt`.

The `typescript` and `structure` packs run too. Their errors deny (module
cycles only warn: `src/api` modules import each other today), and their
warnings are reported. `.semguard/baseline.json` accepts the warnings the
code had when semguard came in, so a check shows only new ones; one
fixed drops out with `scripts/semguard.sh baseline`.

`scripts/semguard.sh` takes semguard from `scripts/tool.sh`, which
downloads a tool's release binary for the platform (pinned to a version
and to each archive's SHA-256) into `node_modules/.cache`, or uses one
on `PATH` at that version. Other arguments go to semguard: `scripts/semguard.sh query
'<datalog>'` tries a query, `scripts/semguard.sh facts --file <path>`
shows what rules see.

### Specs

`npm run spock` (`scripts/spock.sh`, the step after `npm run semguard`)
checks the specs in `specs/` with [spock](https://github.com/leostera/spock):
each model of a spec is checked in every state it can reach, against what
it expects. `specs/codeindex.spock` models the code index sync and the
searches that read it (docs/how-it-works.md, "The code index"); its
`fixed` model is the design as built and must hold, and each of its other
models is the design without one of its safeguards and must fail on the
invariant that safeguard keeps. A change to the sync or to how searches
read the index changes the spec with it. `specs/ciqueue.spock` models
each user's share of CI and their CI queue (docs/how-it-works.md, "CI
queue") the same way: `fixed` and `drains` must hold, the cap and no
lost wakeup, and every queued run starting though callbacks are lost;
its other models drop one safeguard each and must fail. `scripts/spock.sh
check specs/codeindex.spock --model fixed` prints a shortest run to any
violation.

## Deploying

There is one deployment, `production`: the Worker
`ore-production` on `git.wonbyte.dev`, Artifacts namespace `ore`, a
service binding to `stratadb-production`, the queue
`ore-push-events-production`, and the CI Worker `ore-ci-production` with
its container image, Workflow and R2 bucket `ore-ci-production`. Those
names live in `deploy/production.json`, not in the Wrangler configs:
`scripts/deploy.sh production` generates the configurations it deploys
from that file (see "Install on your own account").

ore deploys itself, and `main` lives on ore: `wonbyte/ore` on
`git.wonbyte.dev` is the source of truth. A change lands as a pull request
there, through `main`'s merge queue; ore's own pipeline then tests the
new `main`, builds the container images and deploys, and ore's mirror
copies every branch and tag to GitHub. GitHub's `main` only follows the
mirror (see "Landing a change").

### Landing a change

Push a topic branch to ore, open a pull request into `main` and turn on
auto-merge; the merge queue tests it (with up to four others) and lands
it. `scripts/ore-pull.mjs` does all three for the checked-out branch:

```sh
node scripts/ore-pull.mjs --title "What it does" --body-file pr.md --wait
```

It reads `ORE_TOKEN`, a personal access token with write on `wonbyte/ore`,
and sends it only to ore in a header. In a Claude Code cloud session the
environment's network secret for `git.wonbyte.dev` supplies the token, so
`ORE_TOKEN` stays unset and git and the API go through the proxy without
one. Sessions still clone from GitHub, which holds the same commits; they
push to ore, never to GitHub's `main`. A pull request opened on GitHub is
not merged there: push its branch to ore instead. GitHub runs nothing:
the repository has no workflows, and it is only a copy for the tools that
read from it.

The two container images (ore-ssh, the SSH gateway, and ore-ci, the image
CI steps run in) are named in `deploy/production.json` by a tag that is a
digest of their sources (`node scripts/image-tag.mjs ssh|ci`;
`ci/test/images.test.ts` fails while it names another). On `main`,
the pipeline's `images` step (`scripts/build-images.sh`) builds and
pushes each tag the registry lacks, with Docker inside the CI step
(`ore-docker` starts it; see "ore on ore"). The `deploy` step then runs
`scripts/deploy.sh production --ci-if-changed`, which only references the
images, so it needs no Docker: it deploys ore, then ore-ci when what
ore-ci would upload differs from what is deployed (`scripts/ci-source.mjs`
compares a digest of its bundle and config with the deployed Worker's
`CI_SOURCE` var). ore goes first so it is live whatever happens to
ore-ci's deploy. A deploy of ore-ci rolls its containers to the new
version, but leaves alone any container whose step began less than
`rollout_active_grace_period` ago (75 minutes, longer than any step), so
running steps, this deploy step among them, finish on the old version. (Where ore-ci
does not exist yet, ore-ci goes first: ore's CI service binding needs it.)

When ore cannot deploy itself (ore down, a broken ore-ci, or a pipeline
file the deployed ore cannot read yet: a new `.ore/ci.json` field must be
live in ore before a commit uses it, so land the parser first, the use
after), deploy from a machine. `npm run deploy` runs the same
`scripts/deploy.sh production`, with the secrets below in its environment
and Docker for `scripts/build-images.sh`:

```sh
scripts/build-images.sh && npm run deploy
```

Operator tasks on production run from a checkout with the operator
token. `scripts/reindex-search.mjs` backfills the full-text search
index; it is safe to run again:

```sh
ORE_URL=https://git.wonbyte.dev ADMIN_TOKEN=... OWNERS=wonbyte node scripts/reindex-search.mjs
```

### One-time setup

The deploy step's secrets are CI secrets of `wonbyte/ore` on ore (see "ore
on ore" for setting one); a deploy from a machine reads the same names
from its environment.

| Where                      | Name                    | Value                                                                                                                                      |
| -------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| CI secret on `wonbyte/ore` | `CLOUDFLARE_API_TOKEN`  | token with Workers Scripts, Durable Objects, Queues and Artifacts edit, plus Workers Routes and DNS on `wonbyte.dev` for the custom domain |
| CI secret on `wonbyte/ore` | `CLOUDFLARE_ACCOUNT_ID` | the Cloudflare account id                                                                                                                  |
| CI secret on `wonbyte/ore` | `STRATADB_TOKEN`        | stratadb production's `API_TOKEN`                                                                                                          |
| CI secret on `wonbyte/ore` | `ADMIN_TOKEN`           | `openssl rand -hex 32`                                                                                                                     |
| CI secret on `wonbyte/ore` | `PAT_PEPPER`            | a different `openssl rand -hex 32`; changing it invalidates every token                                                                    |
| CI secret on `wonbyte/ore` | `CI_SECRETS_KEY`        | another `openssl rand -hex 32`; changing it makes every stored CI secret unreadable                                                        |
| CI secret on `wonbyte/ore` | `R2_ACCESS_KEY_ID`      | optional: an R2 API token's access key id, Object Read & Write on the bucket `ore-ci-production` only (see below)                          |
| CI secret on `wonbyte/ore` | `R2_SECRET_ACCESS_KEY`  | optional: the same token's secret access key; set both or neither                                                                          |
| CI secret on `wonbyte/ore` | `OAUTH_CLIENT_ID`       | optional: a GitHub OAuth app's client id (callback URL `https://git.wonbyte.dev/login/oauth/callback`); turns on signing in with GitHub    |
| CI secret on `wonbyte/ore` | `OAUTH_CLIENT_SECRET`   | optional: that app's client secret; set both or neither                                                                                    |

ore-ci needs no R2 API token. With the R2 pair set, the Sandbox SDK moves
workspace snapshots between steps over R2's S3 API (the container uploads
and downloads them directly, in parallel parts, and mounts them with
FUSE); without it, they stream through the sandbox's Durable Object and
the bucket binding, and a restore unpacks the whole archive. Step outputs,
test reports and live logs always go through the binding
(`ci/src/uploads.ts`). Production sets the pair. To drop it: remove both
names from the deploy step in `.ore/ci.json`, deploy, then
`npx wrangler secret delete R2_ACCESS_KEY_ID --name <ci.worker>` (and the
same for `R2_SECRET_ACCESS_KEY`; a deploy without them keeps secrets
already on the Worker) and revoke the token. Snapshots made with the pair
restore without it.

Before the first deploy, create the queues once (the consumer
configuration in `wrangler.jsonc` needs them to exist):

```sh
npx wrangler queues create ore-push-events-production
```

```sh
npx wrangler queues create ore-push-events-production-dlq
```

and ore-ci's bucket, with a rule that removes step records and logs
after Workflows has forgotten their runs (it keeps finished instances for
7 days):

```sh
npx wrangler r2 bucket create ore-ci-production
```

```sh
npx wrangler r2 bucket lifecycle add ore-ci-production expire-runs runs/ --expire-days 14
```

and ore's Git LFS bucket (no lifecycle rule: objects live as long as
their repository):

```sh
npx wrangler r2 bucket create ore-lfs-production
```

Artifacts and Containers require the Workers Paid plan. The Artifacts
namespace is created implicitly by the first repository. The
`CLOUDFLARE_API_TOKEN` also needs Containers and Workflows edit and R2
read for the ore-ci deploy.

### Install on your own account

ore deploys to any Cloudflare account (Workers Paid plan) without editing
`wrangler.jsonc` or `ci/wrangler.jsonc`, which only describe local
development. A deployment is a settings file, `deploy/<name>.json`;
`scripts/deploy-config.mjs <name>` writes `.wrangler.<name>.jsonc` and
`ci/.wrangler.<name>.jsonc` from it (ignored by git), each with one
environment `<name>`, and `scripts/deploy.sh <name>` deploys them.
`deploy/example.json` is a starting point; `deploy/production.json` is
wonbyte's. Deploy stratadb first (its `docs/deploying.md`, "Deploy to
your own account"): ore needs its Worker name and `API_TOKEN`.

Before anything else, check the account: `ore-cli preflight` (in `cli/`,
see [cli/README.md](../cli/README.md)) reads it, without changing
anything, and reports each product, plan, permission and domain gap with
how to fix it, plus the token an install needs and a link that creates it:

```sh
CLOUDFLARE_API_TOKEN=... node cli/bin/ore-cli.mjs preflight --domain git.example.com
```

`ore-cli install` does most of this section for you: it writes the
settings of both repositories from one install settings file, creates
the queues, buckets and D1 database, makes the secrets, deploys stratadb,
ore-ci and ore from a release, and checks their health; `ore-cli upgrade`
moves an install to a new release and rolls a Worker back when its health
check fails. See [cli/README.md](../cli/README.md), "install". The steps
below are what it automates, for a deployment run by hand.
The same check runs in a browser on the install site, a separate Worker
(`install/`, ore-install) served at `<domain>/install`: it links to
Cloudflare's create-token form with the permissions filled in, takes the
token in a form and runs preflight with it once, never storing, logging
or showing it. [install/README.md](../install/README.md) says what it does
and never does, and how to deploy it (by hand; `scripts/deploy.sh` does
not).

| Field                              | What it is                                                                                                          |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `worker`                           | ore's Worker name                                                                                                   |
| `domain`                           | ore's custom domain, on a zone in the account; `PUBLIC_URL` is `https://<domain>`                                   |
| `publicUrl`                        | only without `domain`: the Worker's `workers.dev` address, which it is then served on                               |
| `stratadbWorker`                   | the stratadb Worker ore binds as its catalog                                                                        |
| `artifactsNamespace`               | the Artifacts namespace, shared by ore and ore-ci                                                                   |
| `lfsBucket`                        | the R2 bucket for Git LFS objects                                                                                   |
| `searchDatabase`                   | `{ "name", "id" }` of the D1 search database; leave `id` out and the first deploy creates it                        |
| `pushQueue`, `pushDeadLetterQueue` | the push-event queue and its dead-letter queue                                                                      |
| `rateLimitNamespaceIds`            | a positive integer for each of `RATE_SIGNIN`, `RATE_TOKEN`, `RATE_ANON`, unique in the account                      |
| `ci`                               | `{ "worker", "workflow", "bucket", "image" }`: ore-ci's Worker, Workflow and R2 bucket; `image` is optional         |
| `featuredRepos` (optional)         | up to six `owner/name` the front page offers visitors                                                               |
| `mail` (optional)                  | `{ "from" }`: an address on a domain onboarded to Email Service; adds the `EMAIL` binding and `MAIL_FROM`           |
| `ssh` (optional)                   | `{ "host", "image", "instances", "connections" }`: the SSH gateway's host and pool (default 4 gateways of 40)       |
| `sites` (optional)                 | `{ "zone", "serve" }`: the route `*.<zone>/*` for static sites; `serve: true` also sets `SITES_DOMAIN` to the zone  |
| `install` (optional)               | `{ "worker", "zone" }`: the install site's Worker and the zone of `domain`; writes `install/.wrangler.<name>.jsonc` |

Without `image`, ore-ci and the SSH gateway use
`registry.cloudflare.com/ore-ci|ore-ssh:<tag of the current sources>`, so
run `scripts/build-images.sh` (Docker) against the account before the
first deploy and after a change to `ci/Dockerfile` or `ssh/`.

The first deploy creates the Workers, the custom domain and route, the
Workflow, the rate limit namespaces, the D1 database when `id` is left
out, and the Durable Object classes. Create by hand, once, before it:

- the queues: `npx wrangler queues create <pushQueue>` and the same for
  `<pushDeadLetterQueue>`;
- the R2 buckets `<lfsBucket>` and `<ci.bucket>`, with
  `npx wrangler r2 bucket create` and the `runs/` lifecycle rule on the
  CI bucket as above;
- optionally, an R2 API token with Object Read & Write on `<ci.bucket>`
  only, for `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` (workspace
  snapshots over the S3 API, see above; everything works without it);
- for `mail`, the sending domain onboarded to Email Service; for `ssh`, a
  Spectrum application on `<host>` port 22 with the Worker as its origin
  and the `SSH_GATEWAY_SECRET` and `SSH_HOST_KEY` secrets on the Worker
  (docs/how-it-works.md, "SSH gateway"); for `sites`, the proxied
  wildcard DNS record and the routes with no Worker (docs/runbook.md,
  "Static sites").

Then, with `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` and the
secrets in the table above in the environment (secrets are only ever
Wrangler secrets, uploaded by the deploy; never put one in a settings
file):

```sh
scripts/deploy.sh <name>
```

`npm run test:deploy` (part of `npm run check`) checks that the
example renders, and that `deploy/production.json` deploys exactly what the
`env.production` blocks it replaced did (kept in `scripts/fixtures/`).
A deliberate change to production is made in `deploy/production.json`
and recorded in the fixture in the same commit.

### Rules

- Always deploy with `wrangler deploy` (the script does): `exports`
  declares the Durable Object class, so `wrangler versions upload` and
  gradual rollouts are rejected.
- A rollback cannot cross a deploy that changed the `exports` block.
- Catalog record shapes must stay readable by the previous version, since
  a rollback runs old code against new data: add fields, never repurpose.

## ore on ore

ore's own pipeline is `.ore/ci.json` in this repository. Every branch runs
install (cached on both lockfiles), then `npm run check:static` beside
`scripts/e2e.sh`, then the test suite in three shards side by side (a
matrix over `--shard=1/3` to `--shard=3/3`; a run holds at most three
steps at once), each near ten minutes. Splitting the suite keeps each
step short: the whole suite as one step ran over twenty minutes, and
so did a half of it in two shards once the suite grew (one reached its
20-minute timeout on 2026-12-11). Short steps also lose less when
Workflows resets an attempt; a retry then replays a command an attempt
ran to the end rather than running it again (ci/src/attempts.ts).
`main` then builds the container images (`images`), deploys
(`scripts/deploy.sh production --ci-if-changed`) and runs the smoke
test. The smoke test is read-only; with `ADMIN_TOKEN` it also asks
`GET /admin/reserved-owners` whether an account holds a name the site
has since reserved for its own pages (such as `gists` or `work`), and
warns without failing if one does. The deploy redeploys ore-ci, the CI
Worker the run is on, only when ore-ci changed. The runner image
(`ci/Dockerfile`) adds Node.js 26 and the layout check's Chromium to
Cloudflare's Sandbox image, which ships Node.js 22; step commands run with it first on `PATH`, while the
Sandbox's own processes keep the base image's Node.js. It also carries
Docker (engine, CLI, containerd and the buildx plugin Wrangler's image
builds use), not started: a step runs `ore-docker` first, which starts the
daemon as Cloudflare documents Docker-in-Docker for Containers (no
iptables, so builds use the host's network:
`WRANGLER_CI_OVERRIDE_NETWORK_MODE_HOST=1` for Wrangler, `docker build
--network=host` otherwise).

Every Monday at 06:29 UTC the `deps` step, which has a schedule of its
own, runs `scripts/deps-update.mjs`, ore's stand-in for Dependabot's
version updates. It clones `main`, moves every npm dependency pinned to a
version (exact, `^` or `~`) to npm's latest stable release in the folders
`.ore/deps.json` lists (here the root and `ci/`), refreshes the lockfiles
and force-pushes the branch `deps/update`, then opens a pull request from
it or updates the open one. Packages that `.ore/deps.json` ignores
(playwright, which must match `PLAYWRIGHT_VERSION`) and anything under
`overrides` are left alone, as are Go modules (`ssh/`), base images and
Node.js itself: those move by hand. It pushes with the repository's CI
secret `DEPS_TOKEN`, a personal access token with write on the
repository; until that is set, the weekly run does not start. `node
scripts/deps-update.mjs wonbyte/ore --dry-run` prints what it would
change and pushes nothing. Dependency alerts (OSV advisories against
package-lock.json) are ore's own and need no step.

The shards are split by time, not by file count (`test/sequencer.ts`,
used for `--shard` runs only): `test/durations.json` records how long
each test file takes, setup included, and each file goes, longest first,
to the shard with less time so far. A new test file counts as the median
until the record is refreshed with `npm run test:durations`, which runs
the whole suite and rewrites it when the suite passes; do that when a
shard runs noticeably longer than the others.

The web UI bundle is built once per run. `npm run build:ui:cached`
(`scripts/build-ui.mjs`) skips Vite when `public/ui/client.js` was built
from the same inputs (`ui/`, `src/`, the manifests, `tsconfig.json`, the
script itself and the Node version; their hash is kept in
`node_modules/.cache/`). `e2e` builds it, and the test halves start from
`e2e`'s workspace and find it up to date. `npm test`, `npm run dev` and
`scripts/e2e.sh` use the cached build; `npm run build:ui` and
`scripts/deploy.sh` always build.

The deploy step holds every production secret of the ore Worker, the
catalog token and `CI_SECRETS_KEY` included, so it can read any
repository's secrets. That is why secrets only reach refs restricted to
admins: on this repository, `main` must allow admins alone.

It is set up once; production already is. With `ORE_TOKEN` holding an
admin-scoped personal access token:

1. Import the repository (it lands under the token's owner, here `wonbyte`):

   ```sh
   curl -X POST https://git.wonbyte.dev/api/repos/import -H "Authorization: Bearer $ORE_TOKEN" -H 'content-type: application/json' -d '{"name":"ore","source":{"url":"https://github.com/wonbyte/ore.git"},"visibility":"public"}'
   ```

2. Restrict `main` to admins, which also lets its runs receive secrets:

   ```sh
   curl -X PUT https://git.wonbyte.dev/api/repos/wonbyte/ore/branch-rules -H "Authorization: Bearer $ORE_TOKEN" -H 'content-type: application/json' -d '{"rules":[{"pattern":"main","requiredRole":"admin"}]}'
   ```

3. Set the deploy step's ten secrets ("One-time setup"): `CLOUDFLARE_API_TOKEN`,
   `CLOUDFLARE_ACCOUNT_ID`, `STRATADB_TOKEN`, `ADMIN_TOKEN`, `PAT_PEPPER`,
   `CI_SECRETS_KEY`, `OAUTH_CLIENT_ID`, `OAUTH_CLIENT_SECRET`,
   `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` (the images step needs
   only the Cloudflare pair). The OAuth and R2 pairs are optional for
   `scripts/deploy.sh`, but ore's own deploy step names them, so ore on
   ore needs them; to go without one there, remove both of its names from
   `.ore/ci.json`. For each, put the value in the
   environment
   variable `VALUE` without echoing it (`read -s VALUE` in bash,
   `read -s -x VALUE` in fish), then send it as JSON so it never appears in
   a command line:

   ```sh
   node -e 'process.stdout.write(JSON.stringify({ value: process.env.VALUE }))' | curl -X PUT https://git.wonbyte.dev/api/repos/wonbyte/ore/ci/secrets/CLOUDFLARE_API_TOKEN -H "Authorization: Bearer $ORE_TOKEN" -H 'content-type: application/json' --data-binary @-
   ```

4. Add ore as a remote and push `main` to it once:

   ```sh
   git remote add ore https://git.wonbyte.dev/wonbyte/ore.git
   ```

   ```sh
   git push ore main
   ```

From then on changes land on ore ("Landing a change"). To rotate a
deploy secret, set it again the same way; the next deploy uploads it.

To keep GitHub as a copy, set the push mirror (docs/how-it-works.md,
"Mirroring") with a token that may push there, and protect GitHub's
`main` with a ruleset so only that token's account updates it. The mirror
never forces: a commit made on GitHub's `main` stops `main` from being
copied (the mirror run fails, naming it) until it reaches ore as a pull
request, so land changes on ore, never on GitHub. Do not also set a pull
mirror from GitHub on `wonbyte/ore`: two-way copying lets the two `main`s
drift apart.

### The demo repositories

ember and stratadb are public on ore beside ore itself
(`git.wonbyte.dev/wonbyte/ember`, `/wonbyte/stratadb`), so anyone can browse
them there without an account. GitHub stays where their commits land,
and each follows it with a pull mirror (docs/how-it-works.md, "Pull
mirrors"): each hour ore pulls GitHub's branches and tags into it, never
forced, and brings its issues and pull requests up to date. To add a
repository, import it (`POST /api/repos/import`, public), import its
issues and pull requests (`POST /api/repos/:owner/:name/import/github`),
then set its pull mirror with `issues`:

```sh
curl -X PUT https://git.wonbyte.dev/api/repos/wonbyte/ember/pull-mirror -H "Authorization: Bearer $ORE_TOKEN" -H 'content-type: application/json' -d '{"url":"https://github.com/wonbyte/ember.git","issues":true}'
```

To sync now, `POST /api/repos/wonbyte/ember/pull-mirror/sync`.

The front page offers all three to visitors under "Look around": the
`featuredRepos` setting in `deploy/production.json` names them, and
`GET /api/featured` lists those that are public. A README written for
GitHub, with an HTML header, `<picture>` wordmarks and badges, reads as
it does there: ore turns the HTML into the Markdown it means before
parsing (`src/ui/markdownhtml.ts`) and resolves its relative links and
images against the repository.

## Code layout

| File                                                                   | Purpose                                                        |
| ---------------------------------------------------------------------- | -------------------------------------------------------------- |
| `src/index.ts`                                                         | Worker entry: git, then UI pages, then the API; queue handler  |
| `src/ci/config.ts`                                                     | The `.ore/ci.json` format and its validation                   |
| `src/ci/trigger.ts`, `client.ts`, `contract.ts`                        | Starting runs, the ore-ci client and the shared contract       |
| `src/ci/active.ts`, `queue.ts`                                         | Each user's share of CI, and the queue of runs waiting for it  |
| `src/ci/secrets.ts`, `sealed.ts`                                       | Which runs get secrets; AES-GCM sealing shared with ore-ci     |
| `src/api/ci.ts`                                                        | The CI runs API                                                |
| `ci/src/pipeline.ts`                                                   | ore-ci's Workflow: the steps, in order, in Sandbox containers  |
| `ci/src/api.ts`, `records.ts`                                          | ore-ci's internal routes and step records in R2                |
| `src/git/proxy.ts`                                                     | The smart HTTP proxy: auth, forwarding, push inspection, probe |
| `src/git/lfs.ts`                                                       | Git LFS: batch API, transfer tokens, objects in R2             |
| `src/git/receive.ts`                                                   | Push command list and status report parsing, with size caps    |
| `src/git/policy.ts`                                                    | Roles and branch rules                                         |
| `src/git/refs.ts`                                                      | Ref name validation and branch patterns                        |
| `src/pktline.ts`                                                       | pkt-line encoder, streaming reader, side-band framing          |
| `src/auth/pat.ts`                                                      | Personal access tokens: mint, hash, verify                     |
| `src/auth/credentials.ts`                                              | Basic and Bearer parsing                                       |
| `src/auth/principal.ts`                                                | Who is calling, and the scope cap                              |
| `src/ssh/gateway.ts`, `container.ts`                                   | SSH gateway: signed requests, connect handler, container       |
| `ssh/*.go`, `ssh/Dockerfile`                                           | ore-ssh, the gateway's SSH server, and its image               |
| `src/auth/session.ts`, `src/api/session.ts`                            | Browser sessions; signing in and out                           |
| `src/api/forms.ts`                                                     | Web UI forms: CSRF-checked writes through the API's handlers   |
| `src/auth/webauthn.ts`, `src/auth/challenge.ts`, `src/api/passkeys.ts` | Passkeys and two-factor sign-in                                |
| `src/auth/totp.ts`, `src/api/totp.ts`, `src/ui/qr.ts`                  | Authenticator apps, recovery codes and the QR code             |
| `src/search/fts.ts`, `src/events/search.ts`, `src/api/searchindex.ts`  | The full-text index of issues and pull requests                |
| `src/auth/github.ts`, `src/api/oauth.ts`                               | Signing in with a linked GitHub account (OAuth with PKCE)      |
| `src/ui/App.ts`, `routes.ts`, `pages/*.ts`                             | The web UI: root component, routes and pages (Effect UI)       |
| `src/ui/api.ts`, `domain.ts`, `views.ts`                               | API queries, schemas (`*/base.ts` in bundle); shared views     |
| `src/ui/render.ts`                                                     | Server rendering of a page request                             |
| `ui/client.ts`, `ui/vite.config.ts`                                    | The browser entry (hydration) and its build                    |
| `ui/style.css`                                                         | The UI's stylesheet, minified into `public/ui/` by the build   |
| `src/catalog/stratadb.ts`                                              | The catalog's stratadb client, over `@wonbyte/stratadb-client` |
| `src/catalog/model.ts`                                                 | Records and key layout                                         |
| `src/catalog/catalog.ts`                                               | Every catalog read and write                                   |
| `src/artifacts/repo-object.ts`                                         | Durable Object: token cache, event outbox and feed, push lock  |
| `src/artifacts/errors.ts`                                              | Artifacts error codes to HTTP errors                           |
| `src/api/handlers.ts`, `routes.ts`, `router.ts`                        | The control plane                                              |
| `src/api/refs.ts`                                                      | The refs API (branches and tags)                               |
| `src/api/pulls.ts`                                                     | Pull requests: open, compare, merge                            |
| `src/api/reviews.ts`, `blockers.ts`, `blocker.ts`                      | Reviews, threads, comments; what stands between a PR and merge |
| `src/api/checks.ts`, `suggestions.ts`                                  | Posted checks; applying suggestions as a commit                |
| `src/api/issues.ts`                                                    | Issues, comments, labels; closing issues from a merge          |
| `src/api/events.ts`                                                    | The event feed                                                 |
| `src/api/browse.ts`                                                    | Directory listings and file text for browsing                  |
| `src/git/edit.ts`                                                      | Looking up and replacing files and lines in a tree             |
| `src/git/graph.ts`, `diff.ts`, `merge.ts`                              | Merge base, tree and line diffs, file-level three-way merge    |
| `src/git/objects.ts`                                                   | Writing trees, commits and packfiles                           |
| `src/git/upstream.ts`                                                  | Artifacts over smart HTTP: tokens, ls-refs, single-ref updates |
| `src/events/*.ts`                                                      | Push, pull request, check and issue events                     |
| `src/events/consumer.ts`                                               | The queue consumer                                             |
| `src/http.ts`, `errors.ts`, `log.ts`                                   | Responses, errors, structured logs                             |
| `test/helpers/fake-stratadb.ts`                                        | In-memory stratadb for the suite                               |
| `test/helpers/git-objects.ts`                                          | Git objects and packfiles in TypeScript                        |
| `scripts/e2e.sh`                                                       | Real git client against `wrangler dev`                         |
| `scripts/ui-audit.mjs`                                                 | The web UI's layout in a browser, run by e2e                   |
| `scripts/ui-compare.sh`, `ui-compare.mjs`                              | Screenshots of every page, compared with main's                |
| `scripts/deploy.sh`, `scripts/smoke.mjs`                               | Deploy with secrets; read-only smoke test                      |
| `cli/`                                                                 | ore-cli: a read-only check of an account before install        |
| `install/`                                                             | The install site: preflight in a browser, a Worker of its own  |
| `docs/runbook.md`                                                      | Operating instructions                                         |
