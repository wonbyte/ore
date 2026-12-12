# AGENTS.md

For a coding agent changing ore itself. Read it before you start; follow
the links for detail rather than guessing.

## What ore is

ore is a git forge that runs on Cloudflare: one Worker (`src/`) serves git
over HTTPS and SSH, the web UI and the JSON API; a second Worker (`ci/`,
ore-ci) runs CI in Workflows and containers. Git objects live in
Cloudflare Artifacts, everything else in the stratadb catalog. The design
is in [docs/how-it-works.md](docs/how-it-works.md).

## Layout

| Path                     | What                                                                           |
| ------------------------ | ------------------------------------------------------------------------------ |
| `src/index.ts`           | Worker entry: git, then UI pages, then the API; queue, cron and SSH handlers   |
| `src/api/`               | The JSON API (`routes.ts` is the route table) and the web UI's forms           |
| `src/git/`               | Smart HTTP proxy, push policy and branch rules, LFS, diffs and merges          |
| `src/auth/`              | Tokens, sessions, passkeys, two-factor, GitHub sign-in                         |
| `src/catalog/`           | Every catalog read and write (`catalog.ts`), records and keys (`model.ts`)     |
| `src/artifacts/`         | The `RepoObject` Durable Object: token cache, event outbox and feed, push lock |
| `src/events/`            | Push, pull request, check and issue events and the queue consumer              |
| `src/ci/`                | `.ore/ci.json`, starting runs, CI secrets, schedules, mirrors                  |
| `src/ui/`                | The web UI (Effect UI): routes, pages, server rendering                        |
| `src/search/`, `ssh/`... | Search indexes; `src/ssh/` and `ssh/*.go` are the SSH gateway                  |
| `ci/`                    | ore-ci, its own package with its own tests                                     |
| `cli/`                   | ore-cli: `preflight`, a read-only check of a Cloudflare account                |
| `install/`               | ore-install, the install site's Worker: preflight in a browser (no storage)    |
| `ui/`                    | The browser entry and `style.css`                                              |
| `test/`                  | The suite, run inside `workerd`; helpers in `test/helpers/`                    |
| `specs/`                 | spock models; `.semguard/rules` holds the security rules                       |

The full table is "Code layout" in
[docs/development.md](docs/development.md#code-layout).

## Build and check

Node.js 26 (`.nvmrc`) and git 2.32 or newer.

```sh
npm ci && npm ci --prefix ci
npm run check
```

`npm run check` must pass before every commit and pull request. It runs
`npm run check:static` then `npm test`:

- types: `wrangler types --check`, then `tsc` for `src/`, `test/` and `ui/`;
- formatting: `prettier --check .`;
- the deploy settings, ore-cli's and the install site's tests:
  `npm run test:deploy`, `npm run test:cli`, `npm run test:install`;
- ore-ci's own checks: `npm --prefix ci run check`;
- security rules: `npm run semguard`;
- specs: `npm run spock`;
- tests: the UI build (cached), its size budget, then `vitest run`.

One at a time:

```sh
npm test -- test/fts.test.ts                # one test file
npm test -- test/fts.test.ts -t "by offset" # one test in it
npm run spock -- check specs/codeindex.spock --model fixed
npm run semguard                            # rules and their fixtures
npm run format                              # fix formatting
```

After changing `wrangler.jsonc`, run `npm run types`; never edit
`worker-configuration.d.ts` by hand. Local dev with `wrangler dev` needs
a stratadb checkout beside this one: see "Develop" in
[docs/development.md](docs/development.md#develop).

## Rules agents trip on

- **semguard** ([rules](docs/development.md#security-rules)) fails the
  check when a `logger.*` or `console.*` call names a token, secret,
  password, pepper, cookie, CSRF value, authorization header or client
  address; when a function that calls `catalog.getRepo` does not decide
  the caller's access (use `loadRepo`); when stored content goes out
  without the sandbox CSP; when a multipart handler skips its origin,
  session, CSRF and length checks; or when a secret is compared with
  `===` instead of `safeEqual`. A justified exception is written in place:
  `// semguard: -<rule> -- <reason>`.
- **No secrets in the repository.** Local secrets go in `.dev.vars`
  (ignored, from `.dev.vars.example`); deploy secrets are CI secrets of
  `wonbyte/ore` on ore.
- **Prettier** formats everything, Markdown tables included: run
  `npm run format` before committing.
- **Tests come with the change**, and a test for a fix must fail without
  the fix. A repository nobody may read answers 404, not 403: test that.
- **Docs move with the code** in the same commit: a route in
  [docs/api.md](docs/api.md), behaviour in
  [docs/how-it-works.md](docs/how-it-works.md), a security invariant or
  its enforcing code in [THREAT-MODEL.md](THREAT-MODEL.md), a roadmap
  step's state in [docs/roadmap.md](docs/roadmap.md). A change to the
  code index sync changes `specs/codeindex.spock` with it.
- **Catalog records** must stay readable by the previous version (a
  rollback runs old code on new data): add fields, never repurpose one.
- **Commits**: a short imperative subject in sentence case without a
  trailing period ("Keep search pages from counting rows the caller may
  not read"), a blank line, then a body that says why. See `git log`.

## How work lands

`main` lives on ore: `wonbyte/ore` on git.wonbyte.dev is the source of
truth, and GitHub is a mirror. Never push to GitHub's `main`.

1. Work on a topic branch and push it to ore
   (`https://git.wonbyte.dev/wonbyte/ore.git`).
2. Open a pull request into `main` and turn on auto-merge;
   `node scripts/ore-pull.mjs --title ... --body-file pr.md --wait` does
   both for the checked-out branch (it reads `ORE_TOKEN`).
3. The merge queue tests the pull request and lands it. `main` is
   protected with `requiredRole: admin`, so only admins update it, and
   only its runs receive secrets.
4. ore's pipeline (`.ore/ci.json`) runs on every branch: install, then
   `npm run check:static` beside `scripts/e2e.sh`, then the tests in three
   shards. On `main` it then builds images, deploys and smoke-tests.

Details: "Landing a change" and "ore on ore" in
[docs/development.md](docs/development.md#landing-a-change).

## Flakes and timeouts

- No test is known to be flaky. The last one, `test/fts.test.ts`
  "pages by offset, best match first", lost its chance assertion in #20.
- Tests run in `workerd` with a 60-second timeout; on a loaded machine a
  push-heavy test can still time out. Rerun that file alone
  (`npm test -- test/<file>.test.ts`) before treating it as a failure.
- A new test file counts as the median in CI's shard split until
  `npm run test:durations` refreshes `test/durations.json`.
