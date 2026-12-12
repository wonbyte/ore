# Threat model: ore

<!-- threat-model-format: 1 -->
<!-- Written from the code and docs during the 2026-12-11 security audit. The worst outcomes
(W1-W8, in order) and the non-goal N5 were inferred and then confirmed by the owner; I31's branch
rule was checked against the live repository settings. -->

## System

ore is a multi-user git forge on Cloudflare Workers: the `ore` Worker (`src/index.ts`: fetch serves
git smart HTTP, LFS, OCI/npm registries, the server-rendered web UI and the JSON API; plus queue,
cron and connect for SSH) and `ore-ci` (`ci/`: Workflows and Sandbox containers, no public route).
Git objects live in Cloudflare Artifacts, everything else in the stratadb catalog over a service
binding, LFS in R2, search in D1. One internet-facing deployment (`git.wonbyte.dev`, SSH on
`ssh.wonbyte.dev` via Spectrum), one operator; invitation-only sign-up, static sites off (`SIGNUP`,
`SITES_DOMAIN` unset). It deploys itself from `wonbyte/ore`'s `main`. `test/`, `scripts/` do not ship.

## Principals

- P1 Anonymous internet caller. Controls: the whole request, or a TCP stream to the SSH port.
  Trusted for: reading public repositories, signing in, joining by invitation.
- P2 Signed-in user: any account, through a PAT (`ore_<id>_<secret>`, scope read/write/admin), a
  session cookie (token, GitHub or passkey sign-in) or an SSH key. Controls: as P1, plus content
  others view (issues, Markdown, file names, gists). Trusted for: their own account, and what their
  role on a repository allows, capped by the token's scope.
- P3 Repository collaborator (role via ownership, organisation, team or grant) or agent user
  (`kind: "agent"`). Controls: pushes, `.ore/ci.json`; admins also rules, CI secrets, hooks, mirrors.
  Trusted for: their role; an agent's approvals count apart from humans'.
- P4 SSH client: holder of a user SSH key or a repository deploy key. Controls: exec command, git
  stream. Trusted for: the key's user at write scope, or one repository for a deploy key.
- P5 CI job code: the commands of `.ore/ci.json` at a commit, chosen by whoever can push the ref (or
  a fork PR's author, in a run a writer starts). Controls: its container and step output. Trusted
  for: a read-only clone; secrets only on admin-only refs or after an environment approval.
- P6 External parties: GitHub (OAuth, import API), import and mirror remotes, webhook receivers,
  and OAuth clients of ore's MCP server (any app that registers or hosts a client metadata
  document, and the hosts those documents are fetched from). Controls: their responses, a client's
  name and redirect URIs. Trusted for: nothing; an OAuth client acts only within a grant a user
  approved.
- P7 Site administrator (`siteAdmin`, admin-scoped token): `/api/admin/*`, invitations, suspend and
  restore. Trusted for: every account and repository.
- P8 Operator (`ADMIN_TOKEN`, Cloudflare account, `wonbyte/ore` CI secrets) and internal services:
  stratadb (ore holds its full-data `API_TOKEN`), Artifacts, `ore-ci` (`CI` binding, `CiCallback`),
  the SshGateway container (`SSH_GATEWAY_SECRET`). Trusted.

## Assets

- A1 Private repository contents: code, LFS, issues, pulls, CI logs and outputs, search and code index.
- A2 Credentials: PATs, sessions, passkeys, TOTP and recovery codes, SSH/deploy keys, invitations,
  OAuth codes, access and refresh tokens.
- A3 CI secrets (sealed with `CI_SECRETS_KEY`), including `wonbyte/ore`'s deploy secrets (Cloudflare API
  token, `STRATADB_TOKEN`, `ADMIN_TOKEN`, `PAT_PEPPER`, `CI_SECRETS_KEY`, the optional R2 keys).
- A4 Protected refs (`main` of `wonbyte/ore` deploys production) and catalog integrity in stratadb.

## Wanted

- W1 A caller without a role reads a private repository or learns that it exists, by any route
  (API, git, LFS, registries, blobs, search, code index, forks, notifications, events, webhook
  payloads, CI logs, MCP tools). Where: S2, S3, S5, S6, S7, S8, S10.
- W2 A write without the needed role, or past branch and tag rules or merge requirements (push, refs
  API, web edits, suggestions, merge, auto-merge, merge queue, MCP tools). Where: S2, S3, S4, S10.
- W3 Authentication or scope escalation: a cookie-only write, a form without CSRF, a revoked,
  expired or suspended credential that works, a scope cap bypassed, a non-admin on `/admin` or
  `/api/admin`, OAuth, passkey, TOTP or invitation flaws, a forged gateway signature, a deploy key
  outside its repository. Where: S1, S4.
- W4 CI secrets reach a run on a ref that is not admin-only (fork PRs, inputs, matrix, bisect, merge
  queue, previews, schedules), or leak through logs or outputs. Where: S7.
- W5 Script runs on ore's origin from user content (Markdown, blobs, gists, logs). Where: S5, S6.

- W6 Outbound requests steered to internal hosts or ore itself, or shell injection in the mirror
  command. Where: S6, S10.
- W7 Code reaches the production deploy without passing `main`'s rules. Where: S9.
- W8 A user string changes a catalog key (hash tag) to reach another record. Where: S2.

## Not wanted

- N1 Rate limits that are approximate per location and fail open on a limiter error. Reason:
  accepted design. Source: docs/how-it-works.md "Rate limits".
- N2 A rewritten protected tip visible briefly before its revert; duplicate push events;
  unreachable objects from a partly refused push; raw CI output visible to Cloudflare account
  members for 7 days. Reason: documented behaviour. Source: docs/runbook.md "Known behaviour".
- N3 An issued token keeps working when an organisation turns on required two-factor for a holder
  who has it on. Reason: design. Source: docs/how-it-works.md "Authentication and authorisation".
- N4 Static sites sharing ore's registrable domain. Reason: sites are off. Source: runbook "Static sites".
- N5 Anything that needs the Cloudflare account or `ADMIN_TOKEN`. Reason: trusted.
- N6 Repository text in MCP tool results (files, logs, comments) that an agent obeys as
  instructions. Reason: the client's to handle; results are the API's data, and the server's
  instructions say so. Source: docs/how-it-works.md "MCP server".

## Validation

- V1 A finding names the request (method, path, headers that matter), the principal (P1 to P7) with
  its role and token scope, and the path from `src/index.ts` `fetch` (or `connect`, `queue`,
  `scheduled`) to the operation. A privacy finding shows the caller's resolved role is `none`.
- V2 `npm run check` (types, semguard rules, spock, vitest in workerd with fakes in `test/helpers/`);
  `scripts/e2e.sh` (real git against `wrangler dev`); `go test` in `ssh/`. Never against production.

## Surfaces

### S1 Edge, authentication and sessions

- paths: `src/index.ts`, `src/api/router.ts`, `src/api/routes.ts`, `src/auth/**`, `src/ratelimit.ts`,
  `src/http.ts`, `src/api/session.ts`, `src/api/oauth.ts`, `src/api/passkeys.ts`, `src/api/totp.ts`,
  `src/api/invites.ts`, `src/api/admin.ts`, `src/api/email.ts`, `src/api/orgtwofactor.ts`
- reached by: P1, P2, P7, P8
- input: the whole request; `Authorization` (Basic, Bearer, `OreSSH`); session and OAuth cookies;
  login, passkey, TOTP and join forms; OAuth callback parameters
- invariants:
  - I1 Every fetch is counted by `checkRateLimit` before routing; a 401 counts as a sign-in attempt.
    Enforced: `src/index.ts` `fetch`, `src/ratelimit.ts` `countRefusedToken`.
  - I2 A malformed, unknown, wrong, expired, revoked (lineage before `tokensValidFrom`) or suspended
    credential is refused, never treated as anonymous. Enforced: `src/auth/principal.ts`
    `authenticate`, `src/auth/pat.ts` `verifyPatSecret`, `isRevokedBy`.
  - I3 A cookie alone authenticates only GET/HEAD under `/api/` (and the number redirect); a pending
    second-factor session lets nothing in. Enforced: `src/auth/principal.ts` `anySessionPrincipal`.
  - I4 Scope caps role; minting tokens and creating repositories or organisations need admin scope;
    a minted token's expiry is clamped to its parent's and inherits its lineage. Enforced:
    `src/auth/principal.ts` `effectiveRole`, `src/api/handlers.ts` `requireAdminScope`, `createToken`.
  - I5 `/admin/*` needs `ADMIN_TOKEN` by Bearer, compared in constant time; `/api/admin/*` needs a
    site admin with admin scope, or the operator. Enforced: `src/api/handlers.ts` `requireOperator`,
    `src/auth/principal.ts` `isAdminRequest`, `src/api/admin.ts` `requireSiteAdmin`.
  - I6 `/login` and forms need ore's own origin; the GitHub flow keeps state and PKCE in a sealed,
    browser-bound cookie. Enforced: `src/api/session.ts` `sameOrigin`, `src/auth/github.ts`
    `sealFlow`, `openFlow`.
  - I32 A token with a repository list reaches no other repository: each answers 404 over the API,
    git, LFS, the registry, the event feed and webhooks. A token with actions acts at most as a
    writer, only on routes `ACTION_ROUTES` names for those actions (a route it does not name is
    refused), never on protected branches or tags, and cannot mint tokens, add SSH keys, change the
    account or sign in to the web UI. Enforced: `src/auth/principal.ts` `effectiveRole`,
    `src/api/handlers.ts` `callerOf`, `src/api/tokenroutes.ts` `tokenRouteProblem`,
    `src/git/policy.ts`.
  - I33 An agent with `tokenMaxHours` gets no token that outlives it. Enforced: `src/api/admin.ts`,
    `src/auth/pat.ts`.

### S2 JSON API, web forms, catalog

- paths: `src/api/**`, `src/catalog/**`, `src/mentions.ts`, `src/reactions.ts`, `src/errors.ts`
- reached by: P1, P2, P3, P7
- input: route parameters (owner, name, number, path), JSON bodies, form fields, query strings
- invariants:
  - I7 A route reaches a repository through `loadRepo` or decides the role itself: no role reads as
    not found; an archived repository refuses writes. Enforced: `src/api/handlers.ts` `loadRepo`,
    `src/catalog/catalog.ts` `resolveRole`, `.semguard/rules/repo-access-checked.dl`.
  - I8 A form writes only with a same-origin post, a live session and a matching CSRF field, then
    runs the API handler as the session's principal; multipart handlers make the same checks and
    check `content-length` first (the API's multipart route takes a token instead: I40). Enforced:
    `src/api/forms.ts` `formRoute`, `.semguard/rules/multipart-form-checks.dl`.
  - I9 An invalid login cannot name a user (it would change a catalog key's hash tag). Enforced:
    `src/api/handlers.ts` `loginParam`, `src/catalog/model.ts` `isValidLogin`, `isValidName`.
  - I10 A fork of, or repository generated from, a private source stays private. Enforced:
    `src/api/handlers.ts` `forkRepo`, `updateRepo`.
  - I34 A merge that lands only because a rule's `queueRole` lets a writer queue it needs a current
    approval of its head from a human outside both the author's party and the queuer's party,
    checked again just before the branch moves; a rule with `queueRole` and no human approval, no
    merge queue or kept stale approvals is refused. Enforced: `src/api/handlers.ts` (branch rules),
    `src/api/automerge.ts`, `src/git/policy.ts`.
  - I38 The event feed's streams and the cross-repository feed (`/api/events`) show only
    repositories the caller can read now: each is checked with `resolveRole` and `effectiveRole`
    (the token's repository list) when named or listed, and again, with the credentials read
    again, before a stream writes its events; one named but unreadable answers 404 as a missing
    one. A user holds at most 10 streams. Enforced: `src/api/eventstream.ts` `readableRepo`,
    `Follower.next`, `openStream`.
  - I39 An `Idempotency-Key` replays an answer only to the account and token that made the request,
    for the same method, path, query and body, within a day; one commit claims a key, so racing
    duplicates make one thing; the record keeps the key's digest, never the key, the body or a
    secret (token creation takes no key). Enforced: `src/api/idempotency.ts` `idempotent`,
    `src/catalog/catalog.ts` `claimIdempotencyKey`, `specs/idempotency.spock`.
  - I40 `POST .../releases/:id/assets` reads a multipart body without a session or CSRF check: API
    writes never accept a session cookie, and it checks `content-length` (25 MiB) before reading.
    Enforced: `src/api/releases.ts` `postAsset`, `src/auth/principal.ts` `anySessionPrincipal`.
  - I42 An agent's session reference (`X-Ore-Session`) is a label, never a credential: it is
    checked for length and alphabet and a malformed one is refused, and no access decision reads
    it; provenance names the owner from the agent's own record, never from the request. Enforced:
    `src/catalog/agents.ts` `isValidSession`, `provenanceOfUser`, `src/api/handlers.ts` `callerOf`,
    `src/git/proxy.ts` `receivePack`.
  - I43 Only an agent's owner, a site administrator (admin-scoped token or session) or the operator
    sets its quotas; the agent itself and any restricted token cannot, so an agent cannot raise
    its own limits. Quotas are charged with a versioned write before the work, in one bounded
    value per agent. Enforced: `src/api/agents.ts` `setQuotas`, `chargeQuota`,
    `src/api/tokenroutes.ts`, `src/catalog/catalog.ts` `chargeAgentQuota`, `admitCiRun`,
    `specs/agentquota.spock`.
  - I44 An agent's activity is shown only to its owner, a site administrator or the agent, and
    only for repositories the viewer may read now, found by identity (a deleted or since-private
    repository is left out); the log is bounded per hour and in age. Enforced:
    `src/api/agents.ts` `listActivity`, `src/catalog/catalog.ts` `appendAgentActivity`.
- sinks: catalog writes in stratadb, Artifacts writes, notifications and email.

### S3 Git smart HTTP, LFS and push policy

- paths: `src/git/**`, `src/pktline.ts`, `src/artifacts/**`, `src/api/refs.ts`, `src/api/contents.ts`
- reached by: P1, P2, P3, P4 (through the gateway)
- input: `/<owner>/<name>[.git]/info/refs|git-upload-pack|git-receive-pack`, LFS batch and objects,
  pkt-line commands, packfile, gzip bodies
- invariants:
  - I11 Every git and LFS request passes `authorizeRepo` (read for upload-pack, write for
    receive-pack); a deploy key sees only its repository. Enforced: `src/git/proxy.ts`
    `authorizeRepo`, `handleGit`, `src/git/lfs.ts` `handleLfs`.
  - I12 Only `refs/heads/`, `refs/tags/`, `refs/notes/` are writable; the default branch cannot be
    deleted; branch and tag rules apply to pushes, refs API writes and web edits. Enforced:
    `src/git/policy.ts` `refusedCommands`, `src/api/refs.ts` `applyAsPush`.
  - I13 Force pushes to protected branches are verified after the update and reverted, under the
    repository's push lock. Enforced: `src/git/proxy.ts` `verifyProtectedUpdates`.
  - I14 Client cookies and `Authorization` never go upstream; the inspected command section is
    bounded. Enforced: `src/git/proxy.ts` `upstreamHeaders`, `src/git/receive.ts` `parseReceivePackBody`.
- sinks: Artifacts refs and objects, R2 LFS objects, the push outbox.

### S4 SSH gateway

- paths: `ssh/**`, `src/ssh/**`
- reached by: P1, P4
- input: raw TCP from Spectrum; public key; exec command; git stream
- invariants:
  - I15 Only `git-upload-pack`/`git-receive-pack` on an `owner/name` path run. Enforced:
    `ssh/git.go` `parseCommand`.
  - I16 Gateway requests carry an HMAC under `SSH_GATEWAY_SECRET` (32+ chars) over key digest, time,
    method and path, valid 60 s; with the gateway off the scheme is refused. Enforced:
    `src/ssh/gateway.ts` `verifyGatewayRequest`, `sshGatewayConfig`.
  - I17 A user key acts at write scope at most, a deploy key on its repository only; both die with a
    revoke-all. Enforced: `src/ssh/gateway.ts` `gatewayPrincipal`.
- sinks: ore's git endpoints as the key's user.

### S5 Web UI and served user content

- paths: `src/ui/**`, `ui/**`, `src/sites/**`, `public/**`
- reached by: P1, P2 (content written by P2, P3, P6)
- input: Markdown, file names and contents, issue and review text, gist files, CI logs
- invariants:
  - I18 Pages carry `PAGE_CSP` (no inline script, `frame-ancestors 'none'`, `form-action 'self'`).
    Enforced: `src/ui/render.ts` `pageHeaders`.
  - I19 HTML in Markdown becomes escaped Markdown; link and image URLs pass `allowedUrl`. Enforced:
    `src/ui/markdownhtml.ts` `htmlToMarkdown`.
  - I20 Stored bytes go out with `default-src 'none'; sandbox`, `nosniff`, a safe type, as
    attachments. Enforced: `src/api/handlers.ts` `safeContentType`, `getContents` (and `getAgentsMd`, through it),
    `.semguard/rules/sandboxed-user-content.dl`.
  - I21 A site host serves only site files and reads no cookies or credentials. Enforced:
    `src/index.ts` `fetch`, `src/sites/host.ts` `siteOwner`, `src/sites/serve.ts` `serveSite`.
- sinks: the browser on ore's origin.

### S6 Registries, releases, outbound requests

- paths: `src/oci/**`, `src/api/npm.ts`, `src/api/releases.ts`, `src/events/hooks.ts`,
  `src/api/hooks.ts`, `src/imports/**`, `src/api/githubimport.ts`, `src/ci/mirror.ts`,
  `src/ci/mirror-command.ts`, `src/ci/pullmirror.ts`, `src/api/pullmirror.ts`
- reached by: P1, P2, P3 (admins configure hooks and mirrors), P6 (responses)
- input: OCI and npm uploads, release assets; webhook, import and mirror URLs; GitHub responses
- invariants:
  - I22 Registry access goes through `authorizeRepo` or `loadRepo`. Enforced: `src/oci/registry.ts`
    `handleOci`, `src/api/npm.ts`.
  - I23 A webhook URL is HTTPS, a public DNS name (no IP literal or local suffix), not ore's host,
    without credentials. Enforced: `src/events/hooks.ts` `hookUrlProblem`.
  - I24 Mirror URLs pass a strict character allowlist and every value in the mirror command is
    shell-quoted. Enforced: `src/ci/mirror-command.ts` `mirrorUrlProblem`, `shellQuote`.
  - I25 Import sources are HTTPS without credentials. Enforced: `src/api/handlers.ts` `importRepo`.
- sinks: `fetch` from the Worker; a shell command in a CI container; R2 and Artifacts storage.

### S7 CI: triggering, secrets, ore-ci

- paths: `src/ci/**`, `ci/**`, `src/api/ci.ts`, `src/api/environments.ts`, `src/api/bisect.ts`
- reached by: P3, P5, P8
- input: `.ore/ci.json` at a commit, run inputs, environment approvals, step output, callbacks
- invariants:
  - I26 A step gets the secrets it names only for a ref a rule restricts to admins, or from an
    environment after a reviewer approves; otherwise the run does not start. Enforced:
    `src/ci/secrets.ts` `planRunSecrets`, `secretsAllowedFor`.
  - I27 Only an admin sets inputs that reach steps with secrets; fork PR runs get none. Enforced:
    `src/ci/trigger.ts` `startRun`.
  - I28 Secrets are sealed with AES-GCM bound to their context. Enforced: `src/ci/sealed.ts` `seal`.
  - I29 `ore-ci` has no route; ore accepts a callback only for a run the repository recorded.
    Enforced: `ci/wrangler.jsonc` `workers_dev`, `src/ci/callback.ts` `reportRunFinished`.
  - I41 API logs are masked like the page: what ore serves of a run that received secrets (step
    logs and their pages, failure messages, test reports, failed cases) has every current secret of
    the repository and its environments masked, before paging; `reproduce` names secrets, never
    values. Enforced: `src/ci/mask.ts` `runMask`, `src/api/ci.ts` `getStepLog`, `getRun`,
    `getRunFailures`, `src/ci/reproduce.ts` `reproduceSteps`.
    Not covered: a step's output archives are served as stored, so a file written by an earlier
    step that had secrets, packed as a later step's outputs, is not masked; nor is a secret rotated
    since the run.
  - I45 A CI container holds no storage credential or upload URL of ore-ci's: the sandbox's Durable
    Object writes a step's outputs, test reports and live tail through the R2 binding, only the kinds
    the Worker named for that step, each archive within its limit. ore-ci needs no R2 API token; the
    optional one (`R2_ACCESS_KEY_ID`) is read only by Sandbox for workspace snapshots, which then
    hands the container presigned URLs for snapshot objects, never the token. Enforced:
    `ci/src/uploads.ts` `finishUploads`, `ci/src/steps.ts` `runnerOptions`, `ci/src/sandbox.ts`.
- sinks: Sandbox command execution, R2 logs and outputs, check events.

### S8 Background work: queue and cron

- paths: `src/events/**`, `src/backup/**`, `src/search/**`, `src/security/**`, `src/stats/**`, `src/*.ts`
- reached by: P2, P3 (through pushes and content)
- input: push events; pushed files (code index, dependency and secret scans); thread text
- invariants:
  - I30 Notifications and mail for a private repository reach only users who can read it. Enforced:
    `src/events/notify.ts` `readerOf`.
- sinks: catalog, D1 search index, email, webhook deliveries, auto-merges.

### S9 Release pipeline

- paths: `.ore/ci.json`, `scripts/**`, `wrangler.jsonc`, `ci/wrangler.jsonc`, `ci/Dockerfile`,
  `ssh/Dockerfile`, `package.json`, `package-lock.json`, `semguard.toml`, `.semguard/**`
- reached by: P3 (pushers to `wonbyte/ore`), P8
- input: commits on any branch of `wonbyte/ore`
- invariants:
  - I31 `images`, `deploy` and `smoke` run with secrets on `main` only, and `main` of `wonbyte/ore` has
    a rule with `requiredRole: "admin"` and a merge queue (a repository setting, not in the tree;
    checked 2026-12-11). Enforced:
    `.ore/ci.json` `on`, `src/ci/secrets.ts` `secretsAllowedFor`.
- sinks: Cloudflare deploys of ore and ore-ci, container images.

### S10 MCP server

- paths: `src/mcp/**`, `src/index.ts` (`mcpApi`), `src/api/oauthserver.ts`, `src/auth/oauth.ts`,
  `src/auth/oauthclients.ts`
- reached by: P1, P2, P3, P7
- input: `/mcp` requests: `Authorization`, `Origin`, one JSON-RPC message (tool names and arguments:
  owners, names, paths, refs, bodies, review findings); OAuth requests: registrations, authorization
  parameters (client id, redirect URI, PKCE, resource, state), the consent form, token and
  revocation forms; client metadata documents
- invariants:
  - I35 `/mcp` takes only a Bearer PAT or OAuth access token, checked by `authenticate` before any
    MCP is read; anything else is a 401 with a Bearer challenge naming the resource metadata, and the
    request counts against the token tier like any other (I1). Enforced: `src/mcp/endpoint.ts` `requireToken`, `test/mcp.test.ts`.
  - I36 A tool reads and writes only through an in-process API request carrying the MCP request's
    own `Authorization` and no principal, so `callerOf`, `tokenRouteProblem`, `loadRepo` and
    `effectiveRole` decide it as for that route: a tool reaches nothing its token could not reach
    over the API. No tool reads the catalog or storage. Enforced: `src/mcp/api.ts` `Api.fetch`,
    `src/mcp/tools.ts`, `test/mcp.test.ts`.
  - I37 A path segment built from a tool's arguments is never empty, `.` or `..`, and the built path
    is the path dispatched, so arguments cannot reach another route. Enforced: `src/mcp/api.ts`
    `segment`, `Api.fetch`.
  - I46 An OAuth access token is good only at `/mcp`: `authenticate` takes one only on a request the
    MCP endpoint marked (the `/mcp` request and its tools' in-process API requests, a `WeakSet` no
    client can join), as a Bearer token, for a grant whose resource is this origin's `/mcp`; it
    always counts as restricted. Enforced: `src/auth/principal.ts` `authenticate`,
    `src/auth/oauth.ts` `markForMcp`, `oauthPrincipal`, `src/auth/pat.ts` `isRestricted`,
    `test/mcp-oauth.test.ts`.
  - I47 Consent phishing by an unverified client: the consent page says the app is unverified,
    shows where approving sends the user (and a metadata document's host), is never framed, posts
    only from ore's origin with the session's CSRF token, and every connection asks again. A grant
    is capped by the token behind the approving session (scope, never admin, expiry, lineage) and
    ends with it; users see and disconnect grants in settings. Enforced: `src/api/oauthserver.ts`
    `consentPage`, `authorizeForm`, `parentToken`, `src/auth/oauth.ts` `grantProblem`.
  - I48 No open redirect: `/oauth/authorize` redirects only to a redirect URI the client registered
    or its metadata document lists, matched exactly; until both check out, a refusal is a page on
    ore. A redirect URI is https, loopback http or an app scheme, never script, file or data, and
    has no fragment. Enforced: `src/api/oauthserver.ts` `checkAuthorization`,
    `src/auth/oauthclients.ts` `redirectUriProblem`.
  - I49 Client metadata document fetches cannot reach internal hosts: https only, a public DNS name
    (no IP literal, local or internal suffix, nor ore's own host), the default port, no redirects
    followed, 5 s and 16 KiB at most, cached 5 minutes; registration (RFC 7591) is rate limited in
    the sign-in tier and unapproved registrations expire. Enforced: `src/auth/oauthclients.ts`
    `clientIdUrlProblem`, `findClient`, `src/ratelimit.ts` `rateTier`.
  - I50 Codes and refresh tokens are single use and bound: a code needs its client, exact redirect
    URI and PKCE S256 verifier and lives 60 s; a second redemption revokes the grant. A refresh token
    is bound to its client and resource, and a replaced one presented again revokes the grant and
    every token of it (refresh-token theft). Only HMACs of codes and tokens are stored. Enforced:
    `src/api/oauthserver.ts` `redeemCode`, `useRefreshToken`, `src/catalog/catalog.ts`
    `redeemOAuthCode`, `replaceOAuthGrant`.
- sinks: the JSON API's handlers (S2) as the token's user; `fetch` of client metadata documents.

## Global invariants

- G1 The access log carries the route pattern, never the path; no log names a token, secret, cookie,
  CSRF value or client address. Enforced: `src/index.ts` `fetch`, `.semguard/rules/no-logged-secrets.dl`.
- G2 Secrets, CSRF values, signatures and codes are compared in constant time. Enforced:
  `src/auth/compare.ts` `safeEqual`, `.semguard/rules/constant-time-secret-compare.dl`.
- G3 Session cookies are `__Host-`, HttpOnly, SameSite=Lax; only HMACs of session and token secrets
  are stored. Enforced: `src/auth/session.ts` `sessionCookie`, `src/auth/pat.ts` `hashPatSecret`.
- G4 No CORS headers are sent, but `access-control-allow-origin: *` on the public OAuth metadata
  (`/.well-known/oauth-*`), which carries no credential. Enforced: `src/api/oauthserver.ts`
  `PUBLIC_JSON`, otherwise absence in `src/`.
