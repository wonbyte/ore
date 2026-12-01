# ore

A git platform on Cloudflare: git hosting with users, tokens,
organisations, repositories and branch protection, built on
[Cloudflare Artifacts](https://developers.cloudflare.com/artifacts/)
for the objects and [stratadb](https://github.com/wonbyte/stratadb) for
the catalog. One Worker, zero runtime dependencies, every test inside the
real Workers runtime.

```sh
git clone https://git.wonbyte.dev/greg/ore.git
```

## Architecture at a glance

```mermaid
flowchart LR
    client(["git client / API client"])
    subgraph ore["ore Worker (git.wonbyte.dev)"]
        proxy["git smart HTTP proxy\nauth, branch rules, streaming"]
        api["control plane API\nusers, tokens, orgs, repos"]
        cache["RepoTokenCache DO\none per repository"]
        consumer["queue consumer\npush history"]
    end
    artifacts[("Cloudflare Artifacts\nobjects + refs, one repo each")]
    strata[("stratadb\ncatalog: users, tokens,\nrepos, permissions")]
    queue[("Queue\nore-push-events")]
    client -- "HTTPS + personal access token" --> proxy
    client -- "HTTPS + personal access token" --> api
    proxy -- "Artifacts token" --> cache
    cache -- "mint read/write token" --> artifacts
    proxy -- "smart HTTP, streamed" --> artifacts
    proxy -. "catalog reads" .-> strata
    api -- "service binding" --> strata
    api -- "create / fork / delete / read" --> artifacts
    proxy -- "accepted pushes" --> queue
    queue --> consumer --> strata
```

| Component        | Platform primitive              | Role                                                                                                                                |
| ---------------- | ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| git proxy        | Worker                          | Authenticates the caller, applies branch rules to the push command list, streams every request to the repository's Artifacts remote |
| control plane    | Worker                          | JSON API for users, personal access tokens, organisations, repositories, collaborators, branch rules, commits and file contents     |
| catalog          | stratadb over a service binding | Users, tokens, owners, repositories, permissions and push history, with compare-and-set on every update                             |
| objects and refs | Cloudflare Artifacts            | One Artifacts repository per ore repository; clone, fetch and push go to it through the proxy                                       |
| token cache      | SQLite Durable Object           | One per repository; holds the short-lived Artifacts tokens the proxy presents upstream                                              |
| push events      | Queue                           | One message per accepted ref update; the consumer records the push history, CI will subscribe later                                 |

## How it works

### A clone or fetch

1. `git` asks `GET /<owner>/<repo>.git/info/refs?service=git-upload-pack`.
   Without credentials on a private repository the answer is 401 with a
   Basic challenge, so git looks up or prompts for credentials and retries.
2. The proxy verifies the personal access token (PAT), resolves the
   caller's role on the repository (owner, organisation membership,
   collaborator, or public), and caps it at the token's scope.
3. It takes an Artifacts read token from the repository's cache Durable
   Object (minting one per TTL, not per request) and forwards the request
   to `https://<account>.artifacts.cloudflare.net/git/<ns>/<repo>.git/...`.
   The `Git-Protocol` header passes through, so protocol v2 (`ls-refs`,
   `fetch`) works unchanged.
4. The response streams back to the client. Nothing is buffered.

### A push

1. `POST /<owner>/<repo>.git/git-receive-pack` arrives. The body starts
   with the command list (`old-id new-id refname`, one per ref, the first
   carrying the client's capabilities), then a flush, then the packfile.
2. The body is split with `tee()`. One branch is read only as far as the
   command list (through `DecompressionStream` when the client gzipped the
   body) and then cancelled; the other is forwarded whole and untouched.
3. The commands are validated (ref names per `git check-ref-format`, 40 hex
   ids) and checked against the repository's branch rules: writers need
   write access, protected patterns may demand admin, deletes are refused
   unless a rule allows them, the default branch can never be deleted, and
   only `refs/heads`, `refs/tags` and `refs/notes` may be written.
4. A refused push is answered with a status report, not an HTTP error, so
   git prints the reason beside the ref:
   `! [remote rejected] main -> main (protected branch (main) requires admin access)`.
5. An allowed push is forwarded with an Artifacts write token. The status
   report Artifacts returns is streamed to the client and parsed from a
   `tee()` copy: every `ok refs/...` line becomes a push event on the queue,
   and the repository's `lastPushAt` is updated.

What the proxy cannot see is whether an update is a fast-forward: the new
commits are inside the packfile it has not forwarded yet. Artifacts
refuses non-fast-forward pushes itself and the refusal is relayed
untouched; a "no force push" rule needs either pack parsing or an
after-the-fact ancestry check, and is not in v1.

### Authentication and authorisation

- Users are created by an operator (`POST /admin/users` with the
  `ADMIN_TOKEN`). There is no self sign-up in v1.
- A PAT looks like `ore_<id>_<secret>`. The catalog stores
  `HMAC-SHA256(PAT_PEPPER, secret)`; the pepper is a Worker secret, so a
  copy of the catalog cannot be used to log in. Comparison is constant
  time. git sends the token in the Basic password slot; API clients send it
  as a Bearer token.
- A token has a scope, `read`, `write` or `admin`, which caps the user's
  role. Only an `admin` token can mint or delete tokens, create
  repositories or organisations.
- Roles on a repository: `none < read < write < admin`. A site admin and
  the owning user are admins; organisation admins are admins and members
  are writers on the organisation's repositories; collaborators have the
  role they were given; anyone, including anonymous callers, can read a
  public repository.
- Artifacts tokens are internal. Users never see an Artifacts remote or
  token, and the proxy mints the narrowest scope the request needs.

### Storage

| What                                                                                 | Where                                                            | Why                                                                             |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Commits, trees, blobs, refs                                                          | Artifacts, one repository per ore repository (`<owner>--<name>`) | A durable, replicated git server with a smart HTTP remote and a Workers binding |
| Users, tokens, owners, orgs, repositories, collaborators, branch rules, push history | stratadb, JSON values under hash-tagged keys                     | Versioned keys with compare-and-set make every update a safe read-modify-write  |
| Cached Artifacts tokens                                                              | one SQLite Durable Object per repository                         | Single-threaded, so a burst of requests mints one token                         |

Key layout and record shapes are documented in `src/catalog/model.ts`.

## API reference

Every error has the shape `{ "error", "reason", "requestId" }` and every
response carries `x-request-id`. Bodies are JSON. `ADMIN` means the
operator token; `PAT` means a personal access token; `(admin)` after a
route means an admin-scoped token is required.

| Request                                                     | Auth         | Purpose                                                                               |
| ----------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------- |
| `GET /health`                                               | none         | liveness                                                                              |
| `POST /admin/users`                                         | ADMIN        | create a user: `{ login, name?, email?, siteAdmin? }`; returns the user's first token |
| `GET /api/user`                                             | PAT          | the caller and the token in use                                                       |
| `GET /api/user/tokens`                                      | PAT          | list the caller's tokens (no secrets)                                                 |
| `POST /api/user/tokens`                                     | PAT (admin)  | `{ label?, scope, expiresInDays? }`; the token is returned once                       |
| `DELETE /api/user/tokens/:id`                               | PAT (admin)  | revoke a token                                                                        |
| `POST /api/orgs`                                            | PAT (admin)  | `{ name }`; the caller becomes its admin                                              |
| `PUT /api/orgs/:org/members/:login`                         | org admin    | `{ role: "member" \| "admin" }`                                                       |
| `DELETE /api/orgs/:org/members/:login`                      | org admin    | remove a member                                                                       |
| `GET /api/owners/:owner/repos`                              | optional     | repositories the caller may see                                                       |
| `POST /api/repos`                                           | PAT (admin)  | `{ owner?, name, description?, visibility?, defaultBranch? }`                         |
| `GET /api/repos/:owner/:name`                               | read         | metadata, clone URL and the caller's role                                             |
| `PATCH /api/repos/:owner/:name`                             | admin        | change description, visibility or default branch                                      |
| `DELETE /api/repos/:owner/:name`                            | admin        | delete the repository and its objects                                                 |
| `GET`/`PUT /api/repos/:owner/:name/branch-rules`            | read / admin | `{ rules: [{ pattern, requiredRole?, allowDelete? }] }`                               |
| `PUT`/`DELETE /api/repos/:owner/:name/collaborators/:login` | admin        | `{ role: "read" \| "write" \| "admin" }`                                              |
| `GET /api/repos/:owner/:name/pushes`                        | read         | the last 50 accepted ref updates                                                      |
| `GET /api/repos/:owner/:name/commits?ref=&limit=`           | read         | first-parent history from Artifacts                                                   |
| `GET /api/repos/:owner/:name/contents/<path>?ref=`          | read         | file bytes with a content type                                                        |
| `GET /<owner>/<name>.git/info/refs?service=`                | git          | ref advertisement (v1 or v2)                                                          |
| `POST /<owner>/<name>.git/git-upload-pack`                  | git          | clone, fetch, pull                                                                    |
| `POST /<owner>/<name>.git/git-receive-pack`                 | git          | push                                                                                  |

A branch rule pattern is a branch name (`main`), a prefix with one
trailing wildcard (`release/*`) or `*`.

## Limits

These come from the platforms underneath and are enforced there:

| Limit                  | Value                                                                                               | Source                                                  |
| ---------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Storage per repository | 1 GB                                                                                                | Artifacts (repositories created on or after 2026-09-29) |
| Storage per account    | 1 TB, raisable                                                                                      | Artifacts                                               |
| Push size              | 64 MiB per push, 50,000 objects                                                                     | Artifacts                                               |
| File size              | 32 MiB                                                                                              | Artifacts                                               |
| Requests               | 2,000 per 10 s per repository                                                                       | Artifacts                                               |
| Catalog value          | 64 KiB; lists are bounded (1,000 repositories per owner, 100 tokens per user, 50 pushes of history) | stratadb                                                |

Not supported: SSH, Git LFS, signed pushes (`push-cert`), partial clone
(`filter`), the dumb HTTP protocol, and push over protocol v2 (git itself
uses v1 for push).

## Develop

Requires Node.js 26 (CI uses the version in `.nvmrc`), git 2.32 or newer
on `PATH` (the Artifacts local simulator runs it), and a checkout of
[stratadb](https://github.com/wonbyte/stratadb) beside this one for local
development.

```sh
npm ci
npm run check                    # types, formatting and the full test suite
cp .dev.vars.example .dev.vars   # local secrets, ignored by git
npx wrangler dev -c wrangler.jsonc -c ../stratadb/wrangler.jsonc
```

`npm run check` is the gate: it must pass before every commit. After
changing `wrangler.jsonc`, run `npm run types` to regenerate
`worker-configuration.d.ts` (never edit that file by hand).

The test suite runs inside `workerd` through `@cloudflare/vitest-plugin`.
The Artifacts binding is the local simulator, the Durable Object and the
queue are real, and the `STRATADB` service binding is replaced by an
in-memory fake of stratadb's HTTP API (`test/helpers/fake-stratadb.ts`)
that enforces the same versions, conditions and single-slot transactions.
Pushes in tests are real packfiles built by `test/helpers/git-objects.ts`.

`scripts/e2e.sh` runs a real `git` client against `wrangler dev` with the
stratadb Worker beside it: clone, push, protocol v2 pull, refused
anonymous and bad-token clones, a branch rule rejection with its reason,
and the push history. CI runs it after the gate.

## Deploying

There is one deployed environment, `production`: the Worker
`ore-production` on `git.wonbyte.dev`, Artifacts namespace `ore`, a
service binding to `stratadb-production`, and the queue
`ore-push-events-production`.

Every push to `main` runs `.github/workflows/deploy.yml`: the gate, then a
deploy that waits for approval, then a read-only smoke test.

### One-time setup

| Where                              | Name                    | Value                                                                                                                                      |
| ---------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Actions secrets                    | `CLOUDFLARE_API_TOKEN`  | token with Workers Scripts, Durable Objects, Queues and Artifacts edit, plus Workers Routes and DNS on `wonbyte.dev` for the custom domain |
| Actions secrets                    | `CLOUDFLARE_ACCOUNT_ID` | the Cloudflare account id                                                                                                                  |
| Actions variables                  | `RUNNER`                | `ember` (omit to use GitHub-hosted runners)                                                                                                |
| Environment `production`, secret   | `STRATADB_TOKEN`        | stratadb production's `API_TOKEN`                                                                                                          |
| Environment `production`, secret   | `ADMIN_TOKEN`           | `openssl rand -hex 32`                                                                                                                     |
| Environment `production`, secret   | `PAT_PEPPER`            | a different `openssl rand -hex 32`; changing it invalidates every token                                                                    |
| Environment `production`, variable | `WORKER_URL`            | `https://git.wonbyte.dev`                                                                                                                  |

Before the first deploy, create the queues once (the consumer
configuration in `wrangler.jsonc` needs them to exist):

```sh
npx wrangler queues create ore-push-events-production
npx wrangler queues create ore-push-events-production-dlq
```

Artifacts requires the Workers Paid plan. The Artifacts namespace is
created implicitly by the first repository.

### Rules

- Always deploy with `wrangler deploy` (the workflow does): `exports`
  declares the Durable Object class, so `wrangler versions upload` and
  gradual rollouts are rejected.
- A rollback cannot cross a deploy that changed the `exports` block.
- Catalog record shapes must stay readable by the previous version, since
  a rollback runs old code against new data: add fields, never repurpose.

## Code layout

| File                                            | Purpose                                                     |
| ----------------------------------------------- | ----------------------------------------------------------- |
| `src/index.ts`                                  | Worker entry: git routes first, then the API; queue handler |
| `src/git/proxy.ts`                              | The smart HTTP proxy: auth, forwarding, push inspection     |
| `src/git/receive.ts`                            | Push command list and status report parsing                 |
| `src/git/policy.ts`                             | Roles and branch rules                                      |
| `src/git/refs.ts`                               | Ref name validation and branch patterns                     |
| `src/pktline.ts`                                | pkt-line encoder, streaming reader, side-band split         |
| `src/auth/pat.ts`                               | Personal access tokens: mint, hash, verify                  |
| `src/auth/credentials.ts`                       | Basic and Bearer parsing                                    |
| `src/auth/principal.ts`                         | Who is calling, and the scope cap                           |
| `src/catalog/stratadb.ts`                       | Typed stratadb HTTP client with conditions and retries      |
| `src/catalog/model.ts`                          | Records and key layout                                      |
| `src/catalog/catalog.ts`                        | Every catalog read and write                                |
| `src/artifacts/token-cache.ts`                  | Durable Object caching Artifacts tokens                     |
| `src/api/handlers.ts`, `routes.ts`, `router.ts` | The control plane                                           |
| `src/events/push.ts`, `consumer.ts`             | Push events and their consumer                              |
| `src/http.ts`, `errors.ts`, `log.ts`            | Responses, errors, structured logs                          |
| `test/helpers/fake-stratadb.ts`                 | In-memory stratadb for the suite                            |
| `test/helpers/git-objects.ts`                   | Git objects and packfiles in TypeScript                     |
| `scripts/e2e.sh`                                | Real git client against `wrangler dev`                      |
| `scripts/deploy.sh`, `scripts/smoke.mjs`        | Deploy with secrets; read-only smoke test                   |
| `docs/runbook.md`                               | Operating instructions                                      |

## Roadmap

| Step | Scope                                                                                                                   | State   |
| ---- | ----------------------------------------------------------------------------------------------------------------------- | ------- |
| 1    | Git hosting over smart HTTP on Artifacts, PATs, users, orgs, repositories, branch rules, push events, CI/CD             | done    |
| 2    | Force-push detection (pack parsing or ancestry check), refs API, repository import from GitHub via Artifacts `import()` | planned |
| 3    | ore-native CI: `@cloudflare/ci` Workflows driven by the push queue, replacing ember's GitHub coupling                   | planned |
| 4    | Pull requests, issues, code review, web UI                                                                              | planned |
| 5    | OAuth login, SSH keys (needs an inbound TCP path such as Spectrum), Git LFS                                             | planned |

Client-side tooling such as [git-twig](https://github.com/leostera/git-twig)
(reflink-shared worktrees) works with ore as with any remote; it will be
recommended in the CI runner image when step 3 lands.
