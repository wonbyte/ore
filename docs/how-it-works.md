# How ore works

Every part of ore in depth: how git requests travel, how sign-in and
permissions work, and how each feature behaves. Start with the
[README](../README.md) for what ore is and how to use it.

## Architecture at a glance

```mermaid
flowchart LR
    client(["git client / API client"])
    subgraph ore["ore Worker (git.wonbyte.dev)"]
        proxy["git smart HTTP proxy\nauth, branch rules, streaming"]
        api["control plane API\nusers, tokens, orgs, repos"]
        repoobj["RepoObject DO, one per repository\ntoken cache + push-event outbox"]
        consumer["queue consumer\npush history"]
    end
    artifacts[("Cloudflare Artifacts\nobjects + refs, one repo each")]
    strata[("stratadb\ncatalog: users, tokens,\nrepos, permissions")]
    queue[("Queue\nore-push-events")]
    client -- "HTTPS + personal access token" --> proxy
    client -- "HTTPS + personal access token" --> api
    proxy -- "token, accepted pushes" --> repoobj
    repoobj -- "mint read/write token" --> artifacts
    proxy -- "smart HTTP, streamed" --> artifacts
    proxy -. "catalog reads" .-> strata
    api -- "service binding" --> strata
    api -- "create / delete / read" --> artifacts
    repoobj -- "alarm: batched, retried" --> queue
    queue --> consumer --> strata
    subgraph oreci["ore-ci Worker (no public route)"]
        workflow["OreCI Workflow\none instance per commit"]
        sandbox["Sandbox containers\none per step"]
    end
    r2[("R2\nsnapshots, step logs")]
    consumer -- "service binding: start run" --> workflow
    api -- "service binding: runs, logs" --> workflow
    workflow --> sandbox
    sandbox -- "clone (read token)" --> artifacts
    sandbox --> r2
```

| Component        | Platform primitive                        | Role                                                                                                                                |
| ---------------- | ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| git proxy        | Worker                                    | Authenticates the caller, applies branch rules to the push command list, streams every request to the repository's Artifacts remote |
| control plane    | Worker                                    | JSON API for users, personal access tokens, organisations, repositories, collaborators, branch rules, commits and file contents     |
| catalog          | stratadb over a service binding           | Users, tokens, owners, repositories, permissions and push history, with compare-and-set on every update                             |
| objects and refs | Cloudflare Artifacts                      | One Artifacts repository per ore repository; clone, fetch and push go to it through the proxy                                       |
| RepoObject       | SQLite Durable Object, one per repository | Caches the short-lived Artifacts tokens the proxy presents upstream, and is the durable outbox for push events                      |
| push events      | Queue                                     | One message per accepted ref update; the consumer records the push history and starts CI runs                                       |
| ore-ci           | Worker, Workflow, Sandbox containers, R2  | Runs a repository's `.ore/ci.json` for a commit: one Workflow instance per commit, each step a Workflow step in a Sandbox container |

## A clone or fetch

1. `git` asks `GET /<owner>/<repo>.git/info/refs?service=git-upload-pack`.
   Without credentials on a private repository the answer is 401 with a
   Basic challenge, so git looks up or prompts for credentials and retries.
2. The proxy verifies the personal access token (PAT), resolves the
   caller's role on the repository (owner, organisation membership,
   collaborator, or public), and caps it at the token's scope.
3. It takes an Artifacts read token from the repository's Durable Object
   (minting one per TTL, not per request; concurrent cold requests share
   one mint) and forwards the request to
   `https://<account>.artifacts.cloudflare.net/git/<ns>/<repo>.git/...`.
   The `Git-Protocol` header passes through, so protocol v2 (`ls-refs`,
   `fetch`) works unchanged.
4. The response streams back to the client.

## A push

1. `POST /<owner>/<repo>.git/git-receive-pack` arrives. The body starts
   with the command list (`old-id new-id refname`, one per ref, the first
   carrying the client's capabilities), then a flush, then the packfile.
2. A body of exactly one flush packet (`0000`) is git's probe: when a push
   is larger than `http.postBuffer` (1 MiB by default), git first sends
   this to check authentication, then sends the real body with chunked
   encoding. The proxy answers the probe with an empty 200 once the caller
   is authorised to write.
3. The body is split with `tee()`. One branch is read only as far as the
   end of the command list (through `DecompressionStream` when the client
   gzipped the body) and then cancelled; the other is forwarded whole and
   untouched. The command section is capped at 1 MiB and 10,000 commands,
   which bounds what the tee holds before forwarding starts; Artifacts
   itself accepts at most 1 MiB of ref updates per push. A push whose
   capabilities ask for neither `report-status` nor `report-status-v2`
   is refused with 422: every check below reads Artifacts' per-ref status
   report, which it writes only when asked (git always asks). A ref the
   report still leaves out is treated as possibly applied: it is
   verified, scanned and reverted like an accepted one.
4. The commands are validated (ref names per `git check-ref-format` and
   valid UTF-8, 40 hex ids) and checked against the repository's branch
   rules: writers need write access, protected patterns may demand admin,
   deletes are refused unless a rule allows them, the default branch can
   never be deleted, and only `refs/heads`, `refs/tags` and `refs/notes`
   may be written.
5. A refused ref is answered in the status report, not with an HTTP
   error, so git prints the reason beside it:
   `! [remote rejected] main -> main (protected branch (main) requires admin access)`.
   The other refs of the push still go through: the proxy rewrites the
   command section to hold only the allowed ones and streams the original
   packfile behind it (objects for the refused refs ride along unused). An
   atomic push, or one whose every ref is refused, is refused whole. The
   report is split across as many side-band packets as it needs.
6. An allowed push is forwarded with an Artifacts write token. The status
   report Artifacts returns is streamed to the client and parsed from a
   `tee()` copy: every `ok refs/...` line becomes a push event, handed to
   the repository's Durable Object, which stores it before returning and
   delivers it to the queue from an alarm, in batches the queue accepts,
   retrying until it succeeds.

What the proxy cannot see before forwarding is whether an update is a
fast-forward: the new commits are inside the packfile it has not sent
yet. So force-push protection works after the fact. For an update to a
branch matched by a rule without `allowForcePush`, the proxy takes the
repository's push lock, forwards the push, holds the status report, and
walks the new tip's parents through Artifacts until it meets the old tip
(at most 1,000 commits). If it does not, the ref is pointed back at the
old tip with an empty packfile, and the client's report says
`! [remote rejected] main -> main (force push to protected branch (main) refused)`.
An update whose history cannot be verified, because Artifacts failed
mid-walk or a commit could not be read, is reverted too and the client
told to retry. For an atomic push every ref goes back; otherwise only
the offending ones. Between applying and reverting, a reader can see the rewritten tip
for a few hundred milliseconds; that window is the price of verifying
after the fact. Pushes that add more than 1,000 commits above a protected
tip cannot be verified and are refused; set `allowForcePush` on the rule
for the occasion.

Tag rules (`tagRules`) are checked before forwarding: a protected tag can
be created by the required role, and neither moved nor deleted unless
the rule allows it.

### Secret scanning

A push that adds a credential is refused before anyone can fetch it for
long. Once the push has applied, the proxy scans only what each created
or updated ref adds, as `git rev-list <new> --not --all` would before
the push: a ref created or moved at a commit some ref already reached
adds nothing and is not scanned; otherwise the ref's new commit is diffed
against the nearest commit on its first-parent line that a ref already
reached (when a bounded walk cannot find one, against what the ref
pointed at before, or for a new ref the default branch as it was). It
reads the files that changed and scans only the lines the change adds
(`src/git/secrets.ts`). Each detector matches one kind
of credential by its documented shape: private keys, AWS access keys,
GitHub, GitLab, Slack, Stripe, Google, npm, PyPI, SendGrid, Anthropic and
OpenAI keys, Slack webhook URLs, and ore's own tokens. A match that is
plainly a placeholder (fewer than 8 distinct characters after its prefix,
or the word EXAMPLE) is passed over.

A ref that adds a credential no writer allowed is reverted with the
guarded path's other violations, and git prints why beside it:

```
remote: ore: this push adds a secret, so it was not accepted:
remote:   GitHub token in config/app.env:2 (3f9a1c0be47d2e815a6c)
 ! [remote rejected] main -> main (secret found: GitHub token in config/app.env:2; remove it, or allow it at https://git.wonbyte.dev/o/r/security?allow=3f9a1c0be47d2e815a6c)
```

The fingerprint is the first 20 hex digits of the credential's SHA-256
(for a private key, of its whole block, since keys of one format share
their first lines): it says which secret it is without saying what it
is. ore never prints,
logs or stores the credential itself. A finding that is not a live
secret (a test fixture, a revoked key) can be allowed by a writer on the
repository's Security page, with a reason; the same push then lands.
Admins revoke allowances and can turn scanning off. Allowing, revoking
and turning it off or on are in an organisation's audit log.

Commits ore makes itself (an edit in the browser, an upload, applied
suggestions) are scanned the same way before they are written, and
refused with the same message.

An annotated tag is scanned as the commit it names, and a private key
block with any changed line is scanned whole, so a key swapped in under
an old header is found. Findings already allowed are left out of the
scan. The scan is bounded for the push as a whole (100 refs, 300 files,
16 MiB, no file over 1 MiB, binary files skipped) and only sees the net
change, so a credential added and removed
within one push is not caught; one that lands is. A scan that cannot
read storage lets the push through and logs `git.secret_scan_failed`:
scanning is a safety net, and a push is never refused because the net
could not be checked.

### Dependency alerts

`src/security/dependencies.ts` checks a repository's npm dependencies
against the [OSV](https://osv.dev) advisory database. A scan reads
`package-lock.json` at the head of the default branch (lockfile versions 1
to 3, up to 16 MiB), lists each package and version it pins once (linked
workspace packages, git URLs and tarballs are skipped; a lockfile pinning
over 20,000 is a failed scan, as each thousand is one request), and asks OSV's
batch query which advisories affect them, then each advisory's record for
its summary, severity, first fixed version and aliases (up to 100 records a
scan). Severity is the word GitHub's advisories give (critical, high,
moderate, low); others are `unknown` (shown as "Unrated"). Records are
fetched ten at a time; an alert whose record was not fetched ranks below
high and above moderate, so a missing detail never hides it. Alerts are sorted most severe first
and capped at 150, the rest counted as omitted, so the scan stays one
catalog value.

A scan runs when a push moves the default branch, when a writer presses
"Scan now" (at most once a minute), and daily for every repository with a
lockfile, as advisories are published every day. The queue's settled step
only marks a pushed repository due; the scheduled handler takes the marked
ones and those whose last scan is a day old, the marked ones first on even
minutes and last on odd ones (so a stream of pushes cannot hold the daily
scans back), claiming each before it
scans so a slow or failed scan is not picked again at once. Each minute at
most one scan looks advisories up; a push that left the lockfile's SHA-256
unchanged since a good scan that day costs only a read. The rescan list
holds up to 250 repositories (and one catalog value), at most 25 of one
owner's; past either, a repository is scanned when a writer asks. A scan that fails (OSV unreachable, a lockfile that is
not JSON) is recorded with its error and keeps the previous alerts.

Alerts are shown to writers on the Security page. A writer dismisses one
with a reason (not used, tolerable, no fix, inaccurate) and an optional
comment; the dismissal holds while the same advisory affects the same
version, so an upgrade that still carries it alerts again, and dismissals
of alerts gone from the scan are dropped. Dismissing and reopening are in
an organisation's audit log.

## Authentication and authorisation

- Users are created by an operator (`POST /admin/users` with the
  `ADMIN_TOKEN`). There is no self sign-up in v1. The operator can also
  issue a new token for an existing user, which is the way back in after
  a user loses their last token, and can revoke all of a user's tokens at
  once. Revocation is a cutoff time on the user record: a token is valid
  only if its lineage began after it, and a token minted through the API
  inherits the lineage of the token that minted it, so a leaked token's
  descendants are revoked with it.
- A PAT looks like `ore_<id>_<secret>`. The catalog stores
  `HMAC-SHA256(PAT_PEPPER, secret)`; the pepper is a Worker secret, so a
  copy of the catalog cannot be used to log in. Comparison is constant
  time. git sends the token in the Basic password slot; API clients send it
  as a Bearer token.
- A token has a scope, `read`, `write` or `admin`, which caps the user's
  role. Only an `admin` token can mint or delete tokens, create
  repositories or organisations. A minted token never outlives the token
  that minted it: its expiry is clamped to the parent's.
- A token may also be restricted (fine-grained), for an agent that
  should reach one task and no more; see Fine-grained tokens below.
- Roles on a repository: `none < read < write < admin`. A site admin and
  the owning user are admins; organisation admins are admins and members
  are writers on the organisation's repositories unless an explicit grant
  says otherwise: a collaborator entry, or a role the repository gives a
  team they are in, the strongest grant winning in either direction;
  collaborators have the role they were given; anyone, including
  anonymous callers, can read a public repository. An organisation always
  keeps at least one admin.
- Teams group an organisation's members. Its members see its teams; its
  admins create, rename and delete them and choose their members, who
  must belong to the organisation. A team grant counts only while its
  member is still in the organisation, and leaving the organisation also
  takes them out of its teams (joining again starts in none). Granting
  a team access to a repository takes a repository admin who is also an
  organisation member; an outside repository admin sees only the teams
  it grants, and can remove them. A team's handle (`@org/slug`, from its
  name when created) never changes, so CODEOWNERS files keep naming it.
- An organisation's admins can require two-factor sign-in
  (`src/api/orgtwofactor.ts`). While it is on, a member or outside
  collaborator whose sign-ins take no second factor (two-factor sign-in
  off, or no live passkey or authenticator app) keeps their membership,
  teams and grants, but gets nothing from them: the organisation's
  repositories answer as to anyone else (`catalog.resolveRole`), and its
  members list, teams, audit log and settings refuse with a 403 that says
  why. Turning two-factor on restores the access at once; nothing is
  removed. Turning the rule on takes an admin who has two-factor on;
  lifting it takes any admin, even one it holds back, so an organisation
  whose admins lost their factors (a revoke-all ends them) is never stuck.
  Its members list shows its admins who has it. Site admins are not held
  back, and an agent answers to its owner's two-factor. Notifications and
  mail for a private repository skip those it holds back, and a held-back
  reviewer neither clears a team review request nor decides a deployment. As with two-factor sign-in itself, a token that is already issued
  keeps working for those who have it on; the rule decides access, not
  how the request is signed. People who join through an invitation join
  as usual and are held back until they turn it on.
- An organisation keeps an audit log: who changed its members (added,
  joined through an invitation, role changed, removed), its teams (created, changed, deleted, members
  added or removed) and its repositories (created, imported, forked into
  it, deleted, renamed, transferred in or out, made public or private,
  archived or unarchived, and access granted or removed for a
  collaborator or a team), and when. Only its admins and site admins read
  it (Settings, the organisation, Audit log; or
  `GET /api/orgs/:org/audit`), newest first, filtered by who did it and
  by kind. An entry is written once its change is made, so a change is
  never refused for want of one; a failed write is logged as
  `audit.write_failed`. A user's own repositories have no log.
- Artifacts tokens are internal. Users never see an Artifacts remote or
  token, and the proxy mints the narrowest scope the request needs.
- The web UI signs in with a token once: a form posts it to `/login`
  (refused unless it comes from ore's own origin) and ore answers with a
  session cookie (`__Host-ore_session` over HTTPS; HttpOnly, SameSite=Lax,
  7 days). The token itself is never stored in the cookie; the catalog
  keeps an HMAC of the session secret and the token the session started
  with, so revoking or expiring that token ends the session and its scope
  caps the session. The cookie alone authenticates only `GET` and `HEAD`
  requests to `/api/...`, never git and never a write. A write from the
  browser is a form post from ore's own origin carrying the session's
  CSRF token (an HMAC of the session id under `PAT_PEPPER`, served by
  `GET /api/session` and in ore's pages, never readable by another
  origin), checked against a live session whose token is unexpired and
  unrevoked; it then runs the API's own handler as that session's user,
  under the token's scope. So another site cannot make a signed-in
  browser change anything. A stale cookie reads
  as signed out. `POST /logout` ends the session and, with
  `Clear-Site-Data: "storage"`, has the browser forget the editors'
  unsaved drafts kept in its session storage; signing in over a live
  session ends that one; a user keeps at most 20 sessions (the oldest
  ends) and expired ones are pruned at each sign-in.
- The web UI can also sign in with GitHub, when the server has a GitHub
  OAuth app (`OAUTH_CLIENT_ID` and `OAUTH_CLIENT_SECRET`). Signing in
  never creates an ore account (joining does: see [Joining](#joining)): a user signed in with an admin-scoped token
  links a GitHub account on `/settings` (a link is a way in, as a token
  is), and from then on that account signs in as them. The flow
  is the authorization code flow with PKCE and a state value; both, with
  where to return, travel in a signed 10-minute cookie (`__Host-ore_oauth`)
  bound to the browser that started it. ore asks for no scope, reads the
  account's numeric id (which never changes, unlike its login) and
  discards GitHub's token. A GitHub session acts with write scope
  while the admin-scoped token that made the link lives (deleted,
  expired or revoked, it reads); like any session it writes only through
  CSRF-checked forms. Unlinking the account (on `/settings` or with
  `DELETE /api/user/github`) ends its sessions, and linking it again
  does not bring them back. Revoking all of the user's tokens (an
  operator's `revokeExisting` included) also revokes every link made
  before, so an account an intruder linked does not outlive the
  recovery; the user links again. One GitHub account links to one user.
- The web UI can sign in with a passkey (WebAuthn), and two-factor
  sign-in can ask for one after a token or GitHub sign-in: see
  [Passkeys and two-factor sign-in](#passkeys-and-two-factor-sign-in). Owner names the UI
  uses for its own paths (`login`, `logout`, `join`, `api`, `admin`,
  `assets`, `health`, `new`, `settings`, `ui`, `favicon.ico`,
  `robots.txt`, `llms.txt`, `.well-known`) cannot be taken by new users or
  organisations.

### Rate limits

Before a request is handled, the Worker counts it against its client
with Workers rate limiting bindings, over a minute. The client is its
address (`cf-connecting-ip`), or for IPv6 its /64, which one client
usually holds whole. Sign-in and joining (a token typed into `/login`,
passkeys, invitations, the GitHub callback) and registering an OAuth
client (`/oauth/register`) may happen 20 times; requests carrying a
well-formed personal access token (git, LFS and the API with a token)
or OAuth access token (`/mcp`) 3,000 times; everything else (pages, browser sessions,
anonymous reads and clones, and any other `Authorization` header) 600
times. The SSH gateway's container replays git over HTTPS with signed
requests on behalf of an SSH key; one whose signature checks out counts
in the token tier against that key, not against the container's
address, which every SSH user shares. A token request refused with 401 also counts as a sign-in
attempt, and once those go over 20 the Worker instance that saw it
refuses that client's token requests for a minute, so guessing tokens is
held to the sign-in rate.

Over the limit the answer is 429 with `Retry-After: 60`: JSON for the
API and git, a short page for a browser (a page, a form post, or a
request asking for HTML). The counters are Cloudflare's, kept per
location, so a limit is approximate rather than exact. Pages rendered by
the Worker read the API in process, which does not count again. A
request with no client address (local development and the tests) is not
limited, and a limiter that fails lets the request through.

### Fine-grained tokens

A token's scope caps the role its user has on every repository they can
reach. A restricted token narrows that further, with two optional lists
given when it is created (`POST /api/user/tokens`, the operator's
`POST /admin/users/:login/tokens`, or the form on `/settings`):

- `repositories`: the only repositories it reaches, named `owner/name`
  and each one its user can read at the time. They are kept by the
  repository's identity, so a rename or transfer keeps it and a new
  repository that later takes an old name does not. Any other repository
  answers 404, as if it did not exist, public ones included.
- `actions`: the only kinds of write it makes: `contents:write` (push and
  write branches no branch rule protects; no tags, notes or protected
  branches, whatever the user's role), `pulls:write` (open, edit, review,
  comment, update a pull request's branch, turn auto-merge on or off; not
  the merge route), `issues:write` (issues, their comments and
  reactions, labels, milestones), `ci:write` (start, re-run, cancel and
  bisect runs, post checks) and `ci:read` (read CI runs and logs, which
  `ci:write` includes). Other reads are as the scope allows. A token with
  actions acts at most as a writer, so it takes scope `write`, or `read`
  with `ci:read` alone.

How they combine, for a request on a repository: the user's role there
(collaborator, team, owner, public) is capped by the token's scope; it is
`none` if the repository is not in the token's list; and it is capped at
`write` if the token has actions. Every role a request acts with is
worked out in that one place (`effectiveRole`), so git over HTTP, LFS,
the container registry, the API, the event feed and webhooks all honour
the list. Then, for a token with actions, one table of the API's routes
(`src/api/tokenroutes.ts`), checked as the caller is resolved, names the
action each write needs; a write route it does not list is refused
(403), so a new route is closed to such tokens until it is listed. git
pushes and LFS uploads need `contents:write`.

Whatever its lists, a restricted token changes nothing outside its
repositories: no tokens (so it cannot mint an unrestricted one), SSH keys
(SSH takes keys, never tokens, so a key added by a restricted token
would be access everywhere), passkeys, email, organisations, gists, npm
packages, new repositories or forks. It reads its user, their
notifications, work and stars, and the site's public lists, which the
role computation narrows to what it may read; other account reads are
refused. It cannot sign in to the web UI (`/login` answers with
`error=restricted`). Tokens from before restrictions existed, and tokens
created without them, are unrestricted, as before.

Expiry can be given in hours (`expiresInHours`, 1 to 8760) as well as
days. An administrator can give an agent a longest token lifetime
(`tokenMaxHours`, on `POST /admin/users` or `PATCH
/api/admin/users/:login`): every token issued to it afterwards, however
asked for, expires within that many hours. Tokens it already holds keep
their expiry.

### MCP server

ore is also a remote [MCP](https://modelcontextprotocol.io) server, at
`/mcp` in the same Worker, so an MCP client (Claude Code, the Claude
apps, other agents) can use it directly. It speaks the Streamable HTTP
transport through the official TypeScript SDK
(`@modelcontextprotocol/server`), both the 2025 revisions (`initialize`,
then `tools/list` and `tools/call`) and the 2026-07-28 one (a
per-request envelope, `server/discover`).

It keeps no state. Each POST carries one JSON-RPC message and is
answered by a server made for that request alone, with one JSON body:
there is no `Mcp-Session-Id`, no Durable Object and no stream held open,
and GET and DELETE (a stream of server messages, ending a session) are
answered 405, as the transport allows. Nothing the tools do needs a
session: each is a request and its answer, and a client that follows
changes reads the event feed (`list_events`). A JSON-RPC batch is
refused (400), so one request is at most one tool call.

The token is a Bearer token: a personal access token, fine-grained ones
included, or an OAuth access token (below). A request without one, or
with a bad one, a cookie or git's Basic form, is answered 401 before any
MCP is read, with `WWW-Authenticate: Bearer realm="ore",
resource_metadata="..."` pointing at the protected resource metadata,
from which a client that speaks OAuth finds ore's authorization server.

Each tool is a client of the JSON API: it builds the request a person
would send to the route that does the same thing (`read_file` is
`GET .../blob`, `create_pull_request` is `POST .../pulls`,
`queue_pull_request` is `PUT .../pulls/:number/auto-merge`, and so on),
with the MCP request's own `Authorization` header and nothing else, and
runs it through the Worker's router and handlers in process
(`src/mcp/api.ts`). So every check of the API applies as it is: the
caller is authenticated and a restricted token held to its routes
(`callerOf` and the table in `src/api/tokenroutes.ts`), the role comes
from `effectiveRole` (the token's repository list included, so another
repository answers 404, not found), and branch rules, `queueRole`,
review rules and archived repositories decide writes as they do over
HTTP. A tool reaches nothing its token could not reach over the API, and
reports the API's refusal as a tool error with ore's message, such as
`ore refused this (403 forbidden): this token's actions do not include
pulls:write`. A path segment a tool builds from its arguments is
refused if it is `.` or `..`, so a name cannot move the request to
another route.

The rate limit is the API's: an MCP request carries a token, so it counts
in the token tier, once, and a refused token counts as a sign-in attempt
as for any 401; the API requests a tool makes in process do not count
again, like a page's. A request whose `Origin` is not ore's is refused
(403). The access line logs the route `mcp`, and each tool call one line
with the tool's name and outcome, never its arguments, which name
repositories, paths and branches.

Results are bounded. A file or a CI step's log comes a page of lines at
a time (400 by default, at most 2,000, and under about 58,000
characters): the first text block says which lines are shown, how many
there are and where the next page starts; the second is the text. A log
pages from its end unless asked for a line, as failures are there. Any
other answer is cut at 60,000 characters with a note saying so, and a
test report's failure messages are cut too. File contents, logs and
comments are the repository's text, which the server's instructions ask
a client to read as data, not instructions.
The JSON routes for what were only settings forms (one branch rule at a
time, release files posted as the upload form posts them) are left out
of that table on purpose, with every other repository setting
(collaborators, teams, branch rules, webhooks, mirrors, CI and
environment secrets, deploy keys, the static site) and releases: a token
limited to actions changes none of them. A token limited only to
repositories reaches them with its user's role.

### OAuth for MCP clients

A client that follows the MCP authorization spec (claude.ai's custom
connectors, Claude Code, others) connects with OAuth 2.1 instead of a
pasted token (`src/api/oauthserver.ts`, `src/auth/oauth.ts`,
`src/auth/oauthclients.ts`). ore is both the protected resource and its
authorization server, and names itself by the origin the client
reached: the resource metadata (RFC 9728) at
`/.well-known/oauth-protected-resource` and `.../mcp` names
`<origin>/mcp` as the resource and `<origin>` as the issuer, whose
metadata (RFC 8414) is at `/.well-known/oauth-authorization-server`.
There is no OpenID Connect discovery: ore issues no ID tokens.

Clients are public (no secret; PKCE in its place) and of two kinds. A
Client ID Metadata Document is a client whose `client_id` is an https
URL: ore fetches the JSON there and takes it only if it names that URL
as its `client_id`, lists the redirect URI in use and asks for no client
authentication. The fetch is careful because anyone can make ore send it:
https only, a public host name (no IP literal, no local or internal
name, not ore itself), the default port, no redirects followed, 5
seconds and 16 KiB at most; an answer is kept 5 minutes in the Worker
instance. A client that cannot host a document registers at
`/oauth/register` (RFC 7591), which anyone may call: it counts in the
sign-in rate tier, stores only a name and up to 10 redirect URIs, and a
registration nobody approves expires in a week. A redirect URI is https,
http to a loopback address, or an app's own scheme; never `javascript:`,
`data:`, `file:` or a fragment, and it must match the request exactly.

`/oauth/authorize` checks the client and redirect URI first; until both
are good, every refusal is a page on ore, so it is never an open
redirect. After that a refusal goes back to the client with `error` and
its `state`: PKCE with S256 is required (`plain` or no challenge is
refused) and `resource`, when sent, must be `<origin>/mcp` (RFC 8707;
left out, the code is bound to it anyway). A signed-out browser goes
through sign-in and comes back. The consent page names the client, says
in so many words that ore has not verified it, shows the host (or app
scheme) approving sends the user to and, for a metadata document, the
host it came from; the user chooses read or write, and optionally
repositories and actions, as on the token form. It is never framed
(`frame-ancestors 'none'`), its form carries the session's CSRF token
and must come from ore's origin, and its `form-action` adds only the
client's redirect target. Approving stores a code for 60 seconds, by its
HMAC.

The access the user chose is capped by the session that approved it: a
grant acts through the token behind the session (its own token, or the
admin-scoped one that added its passkey or linked its GitHub account),
at most that token's scope and never admin, never past its expiry,
inheriting its lineage. So a grant is never more than the token it came
from could do, and it ends with it: deleting or expiring that token
stops the grant's access tokens at once, and a revoke-all or a
suspension ends them through the lineage. A session with no live token
behind it cannot approve apps. Unlike minting a token, approving does
not need an admin-scoped session, because what it makes is narrower than
the session's token in every way.

`/oauth/token` redeems a code once, for the client it was issued to,
with the exact redirect URI and the PKCE verifier; a second redemption
revokes the grant the first made (someone else has the code). It
answers an access token (`oreat_<grant>_<secret>`, an hour) and a
refresh token (`orert_<grant>_<secret>`, 30 days from its last use).
The grant (`OAuthGrantRecord`) keeps the user's choice, the client and
resource it is bound to, and only HMACs of its tokens under `PAT_PEPPER`
with their own domain prefixes. A refresh token is single use: redeeming
it returns a new pair and remembers the old one's HMAC, and presenting a
refresh token that was already replaced deletes the grant and so every
token of it, since either the client or a thief holds a copy. The
previous access token stays good until its hour ends, for requests in
flight while the client refreshed. `/oauth/revoke` (RFC 7009) deletes
the grant of the token it is given.

An access token is good for `/mcp` only. `authenticate` takes one only
on a request the MCP endpoint marked as its own, the `/mcp` request and
the API requests its tools build in process (a `WeakSet` of those
`Request` objects, which nothing a client sends can join), and only if
the grant's resource is this origin's `/mcp`; the API, git, LFS, the
registry and sign-in refuse it. Within `/mcp` it is a fine-grained token
with the grant's restrictions, and always counts as restricted, so it
changes nothing outside a repository (no tokens, keys or account
settings) even when it lists no repositories or actions. An auto-merge
it asks for lasts as long as its grant.

Users see their connected apps in settings, with the name the client
gave, where it sends them, its access and when it last refreshed, and
disconnect them there or with `DELETE /api/user/oauth-grants/:id`; a
connected app's own token cannot. A user holds at most 50 grants.

### Idempotency keys

The POSTs that create something take an `Idempotency-Key`
(`src/api/idempotency.ts`; the list is `IDEMPOTENT_ROUTES`, and the route
table refuses to start if one names no route). A client that lost an
answer sends the request again under the same key and gets the first
answer back.

Each key has a record in stratadb, in its caller's slot:
`{ore:user:<login>}:idempotency:<digest>`, the digest being the first
128 bits of the key's SHA-256 (the key itself is not stored or logged),
and an index of the caller's keys, `{ore:user:<login>}:idempotency`,
each entry the digest and its expiry. The record holds a fingerprint
(SHA-256 of the token's id, the method, path, query and body; the body
is not stored), a claim id, and once the request answered 2xx, its
status, content type, `Location` and body (up to 24 KiB, else a
reference: the id, number, name and the like of what was made).

- The first request claims the key in one commit that reads the index
  and the record (absent, expired, or a stale claim) and writes both,
  so of two racing requests one claims it and the other finds the
  claim. That one polls the record for up to 5 s, then answers 409
  `idempotency_key_in_progress`.
- The handler runs. A 2xx answer is written to the record (only by the
  request that holds the claim) with a TTL to its expiry; anything else
  deletes the record and its index entry, since nothing was made, and
  the retry runs again.
- Bounds: a key lives 24 hours from its claim (`IDEMPOTENCY_TTL_MS`);
  a caller holds at most 500 live keys (`MAX_IDEMPOTENCY_KEYS`; 429 past
  it); stratadb drops a finished record at its TTL, and each claim
  deletes up to 12 expired records the index still names (a claim whose
  request died), so a caller keeps at most 500 live records and the
  index stays within one value.
- A claim whose request died stands `IDEMPOTENCY_STALE_MS` (10 minutes,
  longer than any request runs), then a retry with the same fingerprint
  takes it over. A request that dies after making the thing and before
  its answer is written leaves that window: its retry, ten minutes on,
  makes a second. `specs/idempotency.spock` checks that one key makes at
  most one thing under retries and races (`fixed`), and shows the
  window (`dies_after_make`), a check-then-act claim
  (`check_then_act`) and a stale time shorter than a request
  (`short_stale`) each making two.

### Agents' work and limits

An agent's work says whose it is. Every handler that records work for an
agent (a push over git or a ref write through the API, an issue, a
comment, a pull request, a review, a thread or reply, a CI run, a merge)
stores its provenance beside it: the agent's human `owner`, and the
session its client named in `X-Ore-Session`, if any
(`src/catalog/agents.ts`). The session is checked for shape (64
characters at most, a small alphabet) as the caller is resolved and a
malformed one is refused, but it is only a label: no decision reads it.
Events carry the same provenance, so the feed, webhooks and the pages
show "by agent for owner" (`provenanceNote` in `src/ui/views.ts`).

Quotas are the agent's own, set by its owner or a site administrator
(`PATCH /api/users/:login/quotas`, or the form on the agent's page,
`/settings/agents/:login`); never by the agent, and never by a restricted
token, which reaches no account write. All are off until set:
`pullsPerDay`, `pushesPerHour`, `commentsPerHour`, `ciRunsPerDay` and
`concurrentCiRuns`. The windowed ones count in fixed UTC hours or days in
one small catalog value per agent (`{ore:user:<login>}:agent-usage`,
one count per quota and the window it belongs to), charged with a
versioned write before the work is done, so two Workers cannot both take
the last place; a quota counts only from when it is set, and a count
from an earlier window reads as zero. A refusal is a 429 with the
quota's name and when its window ends. A git push over its quota gets a
report that rejects every ref, since git shows a report's reasons and
not a status code. A CI start over `ciRunsPerDay` is recorded as a run
that did not start, with the reason, as a full queue is.
`concurrentCiRuns` lowers the agent's places in its charged user's CI
pool (runs in ore-ci and waiting, at most `MAX_ACTIVE_CI_RUNS_PER_OWNER`)
and is checked in the same versioned write as the pool
(`admitCiRun`); a start refused there gives back its daily count. These
are on top of every user's own limits, never instead of them.

What an agent did is kept in a log of its own: the event consumer
(`src/events/consumer.ts`) writes an entry for each settled event that
carries provenance (`src/events/activity.ts`), and CI runs started
through the API add theirs. Entries go in one value per hour
(`{ore:user:<login>}:activity:<order>`), at most 60 an hour (more are
counted as dropped) and kept 14 days; writing a new hour removes the old
ones. The log is best-effort: a failed write is logged and the work
stands. `GET /api/users/:login/activity` and the agent's page read it
newest first for the owner, a site administrator or the agent itself,
showing only entries of repositories the viewer may read now, found by
their identity so a renamed repository shows under its new name and a
deleted one not at all.

## Joining

ore is invitation only by default. A site administrator (or the
operator, with `ADMIN_TOKEN`) makes an invitation in Settings or with
`POST /api/invites`: a link `/join#inv_<id>_<secret>` that makes one
account, for 7 days unless it says otherwise (1 to 30), optionally into
an organisation as a member or admin. The secret sits after `#`, which
browsers never send, so it reaches no request log; the join page's
script moves it into the form and out of the address bar, and asks
`POST /api/join/check` who sent it. ore keeps only an HMAC of the
secret under `PAT_PEPPER`, and shows the link once.

On `/join` the person picks a username (and optionally a name) and
either creates the account there or finishes with GitHub, which also
links that GitHub account to the new one. The invitation is claimed with
a conditional write before the user is created, so two people racing
with one link make one account; if creating the user then fails (the
name was taken meanwhile), the claim is released. A new account starts
signed in, with an admin-scoped first token shown once on
`/settings/new-token?welcome=1`; from there the person can add a passkey
or an SSH key. Used and expired invitations are pruned 30 days on. At
most 200 may be pending, counted when one is made (two made at the same
moment can pass it by one). If the first token cannot be made after the
user is, the invitation is released for another username and
`join.incomplete` names the login, which the operator can issue a token
to.

With the variable `SIGNUP` set to `github` (and GitHub sign-in set up),
anyone with a GitHub account may join without an invitation, through
GitHub only, and each GitHub account joins this way once: ore remembers
GitHub accounts that have joined even after they are unlinked. An
invitation's organisation is the one that existed when it was made: if
it is deleted and its name taken again, the new account joins neither.
Open sign-up is off unless set.

## Email

ore sends email through Cloudflare Email Service: a `send_email` binding
`EMAIL` and the variable `MAIL_FROM`, the address mail comes from
(production sends from `notifications@wonbyte.dev`, a domain onboarded
for sending). Without both, ore sends nothing and settings says so.

A user adds an address in settings (or `PUT /api/user/email`, with an
admin-scoped token). ore emails it a 6-digit code, good for 30 minutes,
one a minute and five a day at most (removing the address does not
reset these); the address is used only once the code is
entered, so a typo or someone else's address gets one email and nothing
more. Five wrong codes end that code. Only an HMAC of the code is kept.

Notifications (each user's inbox at `/settings/notifications`) are
emailed as the user chooses: `participating` (the default: mentions, review
requests and threads they take part in), `all` (also everything in
repositories they watch) or `off`. The queue consumer emails an entry
once its inbox write has taken it as new, so a retried message, whose
entries are already there, sends nothing again; a failed send is logged
(`email.send_failed`) and not retried, since the inbox holds it anyway.
Mentions and review requests from one user are emailed to another at most
20 times an hour (anyone can mention anyone in a public repository); past
that they reach the inbox only.
An issue comment's text is quoted, up to 4,000 characters; each email
carries `In-Reply-To` and `References` for its thread, so mail clients
group a thread's emails. Email Service allows the account 200 emails a
day at first.

## Administration

Site administrators (and the operator's `ADMIN_TOKEN`) have a page at
`/settings/admin`, linked from settings. It shows how the server is set
up (email, GitHub sign-in, open sign-up, SSH, how many users and pending
invitations) and lists every user, 50 a page, in login order. The list
is a directory in the catalog that each new account joins; accounts
from before it join on their next request, with a token, a session or
SSH.

From there an administrator makes or unmakes other site administrators
(never themself, and never an agent), suspends an account and restores
one. Suspending sets the account's `tokensValidFrom` to now, which ends
every token, session, passkey sign-in, SSH key and GitHub link at once,
deletes the dead tokens and keys, clears the email address (it may be
one an intruder set; the user verifies one again once restored), and
marks it suspended. While marked,
nothing signs in as the account, even a credential made since (the
operator's token route refuses it too). Restoring makes a new
admin-scoped token, good for seven days, then clears the mark, and shows
the token once for the administrator to hand over; nothing from before
the suspension works again.

### Renaming users

An account's login is its id: every record that names a user (authors,
reviews, members, collaborators, tokens, keys, its own `{ore:user:...}`
keys) names it by the login it was created with, which no rename
touches. An administrator renames an account with
`POST /api/admin/users/:login/rename`, and from then on the account goes
by the new name, its handle (`UserRecord.handle`):

1. The new name is reserved in the owner namespace, pointing at the
   account (`OwnerRecord.user`), so no user, organisation or later
   rename can take it. Every name the account went by stays reserved
   the same way, and keeps finding it.
2. The account's profile gets the handle, and the small map of renamed
   accounts (`{ore:handles}`, login to handle) gets an entry.
3. Each of its repositories moves under the new name, as a transfer
   would, leaving an alias at its old name, so clones, links and API
   calls by the old names keep working. A move that fails is reported,
   and repeating the call retries it.

The API speaks names and the catalog speaks ids. Names in requests (a
route's `:login`, collaborators, members, assignees, reviewers, agent
owners, `@mentions`) are resolved to the account's login
(`Catalog.findUser`). Answers show the handle: `json()` maps every value
of a user field (`login`, `author`, `by`, `owner`, `assignees` and the
like) that is a renamed account's login to its handle, from a copy of
the map each isolate reads again at most every 30 seconds
(src/catalog/handles.ts). With no one renamed the map is empty and
answers are written as they were. Permissions compare logins, never
names, so a rename changes no one's access.

## Passkeys and two-factor sign-in

A user signed in with an admin-scoped token adds passkeys on
`/settings` (or with `POST /api/user/passkeys`): the browser makes a
key pair on the device, unlocked with its fingerprint, face or PIN, and
ore keeps the public key. "Sign in with a passkey" on the sign-in page
then signs in with no token; a passkey is both factors at once (held,
and unlocked by the person: user verification is required). ore checks
the ceremonies itself (`src/auth/webauthn.ts`, no dependencies): ES256,
EdDSA and RS256 keys, attestation `none`, the origin, the relying party
(ore's host name), the signature and the signature counter.

- A challenge is stored nowhere: it carries its expiry (5 minutes) and a
  nonce under an HMAC with `PAT_PEPPER`, bound to what it serves: the
  token adding a passkey, a sign-in's nonce cookie (`ore_webauthn`,
  HttpOnly, SameSite=Strict, only for `/login`), or the pending session
  a second factor completes. Each passkey keeps the last few challenges
  it signed, so a captured sign-in cannot be sent again.
- A passkey session writes (through CSRF-checked forms, as any session)
  while the token that added the passkey lives, else reads; it is never
  admin-scoped, so it cannot add passkeys or mint tokens. Deleting the
  passkey ends its sessions; an operator's revoke-all ends every passkey
  added before it, with its sessions.
- Two-factor sign-in (on `/settings`, or `PUT /api/user/two-factor`)
  makes a token or GitHub sign-in to the web UI wait for a second
  factor: the browser gets a pending session (10 minutes) that lets
  nothing in, and `/login/verify` exchanges it for a full one once a
  passkey, an authenticator code or a recovery code of the same user
  answers. Turning it on takes a live passkey or authenticator app, and
  the last one cannot be removed while it is on. It covers the web UI only: a token
  used directly with the API or git is a credential on its own, as
  before, so keep tokens as safe as ever.
- Up to 10 passkeys per user; adding, deleting and the switch take an
  admin-scoped token.

An authenticator app (1Password, Google Authenticator and the like) also
answers two-factor sign-in, with six-digit codes (TOTP, RFC 6238):

- `/settings` shows a new secret as a QR code drawn by the server
  (`src/ui/qr.ts`, no script needed) and as text. Setting up is
  stateless: `GET /api/user/totp/setup` seals the secret to the token
  for 10 minutes, and `POST /api/user/totp` stores it, sealed under
  `CI_SECRETS_KEY`, only once a code from the app matches.
- A code is accepted within one step (30 seconds) either side, and
  each only once: a code that set up the app or signed in never passes
  again.
- Setting up an authenticator app gives 10 recovery codes
  (`abcde-23456`) when none are live; anyone with a passkey or app makes
  them from `/settings` ("Make recovery codes") or
  `POST /api/user/recovery-codes`. They are shown once and kept only as
  HMACs; each signs in once in place of a passkey or code. New codes end
  the old.
- Ten wrong codes in 15 minutes pause code sign-ins for the rest of that
  time; a passkey still works.
- The app and the codes end with the token lineage that set them up, as
  passkeys do, and the last factor cannot be removed while two-factor is
  on. Recovery codes alone do not count as a factor.

## Storage

| What                                                                                 | Where                                                             | Why                                                                             |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Commits, trees, blobs, refs                                                          | Artifacts, one repository per ore repository (`<owner>--<name>`)  | A durable, replicated git server with a smart HTTP remote and a Workers binding |
| Users, tokens, owners, orgs, repositories, collaborators, branch rules, push history | stratadb, JSON values under `{ore:...}` hash-tagged keys          | Versioned keys with compare-and-set make every update a safe read-modify-write  |
| Idempotency keys (a day, 500 per account)                                            | stratadb, in the account's slot (`{ore:user:<login>}`)            | One commit claims a key, so racing retries make one thing                       |
| Cached Artifacts tokens, undelivered push events                                     | one SQLite Durable Object per repository                          | Durable, and single-threaded per repository                                     |
| Git LFS objects                                                                      | R2 (`ore-lfs-production`), keyed by repository generation and oid | Large files Artifacts' 32 MiB file limit cannot hold                            |

Every repository gets a random generation id at creation, and its rules,
collaborators and push history are keyed under it. A repository deleted
and created again under the same name therefore starts empty, even if a
crash left old records behind or a late event arrives for the old one.

Key layout and record shapes are documented in `src/catalog/model.ts`.

## Git LFS

Git LFS works with no configuration: git-lfs derives
`<clone URL>/info/lfs` from the remote, and ore serves the
[batch API](https://github.com/git-lfs/git-lfs/blob/main/docs/api/batch.md)
there with the basic transfer. The batch request is authenticated as git
is (the same token, the same roles): downloading needs read, uploading
needs write. Each action carries a transfer token valid for 30 minutes,
bound to the repository's generation, the object and the operation, so
a token cannot read or write anything else; a transfer may instead carry
the repository's own credentials (git-lfs sends `http.extraHeader`
there). Uploads stream through the Worker into R2, which checks the body
against its SHA-256 oid and the token's size, so a stored object is
always what its name says. A repository keeps at most 50 GB of LFS
objects (`MAX_LFS_REPO_BYTES`), counted in its Durable Object as uploads
land (objects stored before the count began are not in it); a batch or
upload past that is answered 507, as the batch API specifies for a full
server. Objects are kept until the repository is deleted, also once no
commit points to them, so the room they take is not given back.
Objects are keyed by the repository's generation; deleting a repository
removes them after the response, and any left behind are unreachable. File locking is not served: git-lfs
reports that and pushes anyway (`git config lfs.<url>.locksverify false`
silences it).

## Importing

`POST /api/repos/import` creates a repository by copying a public HTTPS
git remote through Artifacts' import. Only public remotes work: Artifacts
fetches the source itself and has no credentials for it, so a private
repository, or a URL that does not exist, is refused with 422. `branch`
imports one branch, which becomes the default; `depth` makes a shallow
copy.

Artifacts may still be copying when the call returns. The repository is
then in state `importing`: only its admins can see it (the API shows the
state and the source), and git answers 503 with `Retry-After` until it is
ready, so a clone started early simply retries. The next read after the
copy finishes, by a caller with a role on the repository, moves it to
`active` (others are answered as for a missing repository without
asking storage, so the time taken does not tell them it exists). If the copy never completes, for
example because the source exceeds the repository limits, the state
becomes `import_failed` with the reason, and a `DELETE` removes it so the
name can be reused. Two timers guard the transitions: storage that is not
visible yet counts as still importing for the first two minutes, so a
slow registration is not mistaken for a failure, and an import that
Artifacts still reports in progress after six hours is given up as
failed. Admins see importing and failed imports in their repository
listing and can edit their metadata; everyone else sees nothing until
the import is active.

### Issues and pull requests from GitHub

A repository's admins can also bring a GitHub repository's labels,
milestones, issues, pull requests and conversation comments into it
(`POST /api/repos/:owner/:name/import/github` with `{ source, token? }`,
or the import page under the repository's settings), and an import from
a github.com URL can ask for it with `github: { token? }`. The token is
optional: it reads a private repository and raises GitHub's rate limit,
which without one is shared by everyone on the same Cloudflare address.
It is sealed with `CI_SECRETS_KEY` (purpose `catalog`, bound to the
repository incarnation and the import's id) and dropped when the import
ends; the API only ever says whether one was given.

Before anything is written ore asks GitHub for the repository and its
newest issue and pull request, and refuses a source it cannot read.
Only a repository with no issues or pull requests can be imported into:
every record keeps its GitHub number, so `#12` in a text still means the
same thing. Starting the import moves the repository's next number past
GitHub's highest (the newest issue or pull request, or the most
recently changed issue, for one moved in from another repository), so
an issue opened on ore meanwhile is numbered after them, and items
numbered higher on GitHub are left out.

The import is a job record on the repository, listed site-wide (at most
20 running at once). Each minute the scheduled handler works on up to two
of them, within a budget of about 500 subrequests for the minute (25
records a page), in phases: labels (added by name where missing),
milestones (by title), issues and pull requests (one list, each pull
request's own record fetched with it), comments, and last the search
index of the issues that got comments. Issues, pull requests and
comments are read in the order GitHub last changed them, from the time
the phase reached, so a record deleted meanwhile shifts nothing and one
changed meanwhile simply comes again. With GitHub's issues turned off,
pull requests are listed on their own and their comments fetched one
pull request at a time. Every write is idempotent, so a page that fails
part way is fetched and written again whole: an issue or pull request
is written only where its number is free (one an earlier attempt wrote
gets its milestone and search entry again), and a comment's id is
derived from its GitHub id. A rate limit, including GitHub's secondary
limits, sets the time to try again; GitHub refusing the token or access,
or no longer finding the repository, ends the import as failed; any
other failure is tried again the next minute, ten times in a row at
most. The git import runs first: issues wait while the repository is
`importing`, and the handler moves it on as a read would. A milestone
takes at most 1,500 issues, as it does through the API.

GitHub accounts are not ore users, so the import's starter is each
record's author and `importedFrom` keeps the GitHub author and page;
pages show the GitHub author with an "imported from GitHub" note.
Long texts are cut to ore's limits with a note that the full text is
on GitHub. Pull requests come closed, or merged (an external merge, its
merge commit as GitHub reports it), as their branches stayed on GitHub;
one still open there says so, and an imported pull request cannot be
reopened. Comments on an issue become comments; on a pull request,
threads on the pull request as a whole. Review comments on diff lines,
assignees, reactions and timeline events are not imported. Records go
into the search index as they are written, and nothing an import writes
notifies anyone or calls a webhook.

An import that finished can be brought up to date: the same request with
`update: true` and the same source starts an update. It runs the same
phases, reading issues, pull requests and comments from the time the
last finished import started (an update that failed or was stopped
keeps the time it read from, so the next one covers its gap). What is
new on GitHub is added under its number, the next number moving past
GitHub's highest again; an issue or pull request imported before that
changed there gets GitHub's title, text, state and labels again, while
what ore keeps (its comments, reactions, lock, milestone and assignees)
stays; anything else at that number now is left alone. A comment's later
edits on GitHub are not brought over. An update reindexes what it
touches as it goes and skips the last phase, and is logged, not
audited: a pull mirror with `issues` takes one an hour.

## Forking

`POST /api/repos/:owner/:name/forks` copies a repository the caller can
read into a new one under the caller, or an organization they
administer, through Artifacts' fork. The body takes `owner`, `name` (the
source's by default), `description` (the source's by default),
`visibility` (the source's by default; a private repository's fork must
be private) and `defaultBranchOnly` (copy only the default branch; false
by default). Like an import, the copy may still be running when the call
returns: the fork is `importing` with the source as its import source
and answers 202, then moves to `active` or `import_failed` the same way.
A fork records its source as `forkedFrom` (`owner/name`), shown on its
page; it shares nothing with the source afterwards. The source lists
every one of its forks at `/:owner/:name/forks` and `GET
/api/repos/:owner/:name/forks`, newest first, each as it is named now
and only to callers who can read it. Each fork is one key under the
source, ordered newest first, and a page reads stratadb prefix listings
until it holds 30 forks the caller can read and knows whether another
follows, so there is no cap. Forks the caller cannot read do not count
toward the page or set its cursor (`next` is the place of the last fork
shown), so paging tells nothing of them; a page reads at most 300 keys,
and past them ends short. (Forks used to share one list value, capped at 250; such a list is
moved to per-fork keys the first time it is read.)

## Creating, moving and deleting

A create reserves the name on the owner's list (checking the owner's
limit before anything exists), creates the Artifacts repository, then
writes the catalog record create-only. A crash at any step leaves state
the next create of the same name repairs. An Artifacts repository left
over from an unfinished delete is adopted only if it holds no data;
otherwise the create is refused until an operator removes it.

A delete marks the record `deleting` (the repository disappears and its
name stays taken), deletes the Artifacts repository, then removes the
catalog records. If the Artifacts delete fails, the client gets the error
and repeating the delete resumes.

Admins rename a repository; its owner (the user, or an admin of the
owning organisation) can also transfer it to themselves or an
organisation they administer. Both happen from its settings page or the
API (with an admin-scoped token). Its records do not move: they stay
under the name it was created under (its home), the new name holds an
alias to it, and each earlier name keeps answering for it, so clones,
pushes, links and API calls by an old name keep working, and the web
pages redirect to the new name. Another repository may take an earlier
name, which ends that redirect, but not the home, which holds the
records until the repository is deleted. Stars, notifications and queued
events made under an earlier name find the repository by its generation.

An admin can archive a repository (settings page, or
`PUT /api/repos/:owner/:name/archive`). It stays readable, cloneable,
forkable, starrable and watchable, with a banner on its pages, and
refuses every write until an admin unarchives it (`DELETE` on the same
path): pushes and LFS uploads, issues, pull requests, comments, reviews,
labels, releases, refs, file edits, CI runs and settings. Deleting it is
still allowed. Its fork pull requests stay on the head last copied, and
pushes accepted just before it was archived start no CI runs. New issues
and pull requests, CI secrets and the mirror are re-checked where they
commit; a comment, push or other write already past its check when the
archive lands may still finish.

### Template repositories

An admin can mark a repository a template (a checkbox in its settings,
or `template: true` in `PATCH /api/repos/:owner/:name`). Its page then
shows a Template badge and, to anyone signed in who can read it, a "Use
this template" button: a form for an owner, name, description and
visibility that calls `POST /api/repos/:owner/:name/generate`. The new
repository gets the files of the template's default branch as they are
now, in one commit ("Initial commit") by the person who generated it,
on a branch of the same name; the template's history, other branches,
issues and settings are not copied, and neither are Git LFS objects
(pointer files arrive as they are). Its page says which template it was
generated from, to those who can still read that template.

Only the objects of that tree are read from the template's storage and
packed into the new repository's first push (not a storage fork), so
nothing else the template holds reaches the copy. The tree is read and
checked first (at most 1,000 files, 500 directories and 20 MB, else 422), then the
repository is created and pushed; if the push fails, the new repository
is removed again. A repository generated from a private template must
stay private, as a fork of one does. An archived template still
generates.

## Explore and topics

`/explore` lists public repositories, most recently active first (a
push moves one to the front, at most hourly; a repository from before
the lists existed joins at its next push, or when its topics, name or
visibility change), and
`/explore?topic=<t>` those under a topic. A repository's admins give it
up to 10 topics (lower-case letters, digits and hyphens, at most 35
characters each) in its settings or with `PATCH` `{ topics }`; its page
shows them as links to their lists. The lists hold the 250 latest
entries each and are checked as they are read: a repository gone,
private or renamed since is dropped or followed.

## Pull requests

A pull request asks to bring a head branch's commits into a base branch
of the same repository, or of one of its forks (below). The record (number, title,
body, state, author) lives in the catalog; the branches are read live
from Artifacts, so pushing to the head branch updates the pull request.
Numbers count up per repository and will be shared with issues.

A pull request can be opened as a draft (`draft: true`, or "Open as a
draft" on the forms): it shows a draft badge and cannot merge, a blocker
like the others, until its author or a writer marks it ready for review
(`PATCH` with `draft: false`, or the button on its page). An open pull
request can be turned back into a draft the same way. Each change is a
`ready_for_review` or `converted_to_draft` event, and webhooks' pull
request payload carries `draft`.

Reading one pull request compares the branches: the merge base, the
commits only the head has, how many the base gained meanwhile, whether it
merges cleanly and the head commit's CI run. The comparison walks both
histories through the Artifacts binding, newest commit first, up to 2,000
commits; in a repository imported with a depth, it stops at the import's
boundary. The file list is the head's changes since the merge base (a
"three-dot" diff), each with a unified diff computed in the Worker;
files are listed without one, and say why in `patchOmitted`: `binary`,
`too_large` (a side over 512 KiB, a diff past 2,000 edits, or the answer's
1 MiB of patches used up), `submodule` or `unavailable` (a read failed).
Each file names its blobs (`oldOid`, `newOid`). On the pages, a removed
line followed by its replacement marks the words that changed (when the
two lines share at least half their length; otherwise the whole line is
the change), and a changed PNG, JPEG, GIF, WebP or AVIF image shows
before and after side by side, read by blob id from
`GET /api/repos/:owner/:name/blobs/:oid?path=`, which serves it like a
file's contents: an image type only for those extensions, always as a
download, sandboxed.

Merging is a write to the base branch, so it goes through what a push
does: the base's branch rules and the caller's role, the push lock, and a
push event by the merger (which starts the base branch's CI). Three
methods:

- `merge` (the default): a merge commit whose parents are the base and
  the head.
- `squash`: one commit on top of the base with the head's changes,
  authored by the pull request's author.
- `fast-forward`: the base moves to the head commit; refused when the
  base has commits the head lacks.

The merged tree comes from a three-way merge at the level of whole files:
a file one side left alone takes the other side's version, and a file
both sides changed differently is a conflict. ore does not merge lines
inside a file; a conflict answers 409 with the paths, and the user merges
locally and pushes. ore writes the new trees and commit itself and pushes
them to Artifacts in a small packfile, so merging needs no container and
is not exposed to the CI runner's problems.

An open pull request whose head commit (as it was when the pull request
was opened, reopened or retargeted) is now in its base, because it was
merged locally and pushed, is marked merged, with method `external`, the
next time it is read. A head branch reset to a commit the base already
had stays open with no commits. Opening, editing, closing, reopening and
merging are recorded as `pull_request` events in the repository's
outbox, next to push events; nothing consumes them yet beyond a log
line. A read-only token changes no pull request and takes no part in a
review, as for issues, even its author's.

A pull request can also come from a fork: the body's `headRepo`
(`owner/name`) names a fork of the base repository, `head` a branch in
it. Opening one takes write access to the fork, not to the base, and
read access to the base. ore copies the fork's commits into the base
over git (a protocol v2 fetch of only the objects the base lacks, at
most 50 MiB, then a push of `refs/pull/<number>/head` with the base's
own write token), so comparing, reviewing and merging work as for a
branch of the base. While the pull request is open, each read copies the
fork branch's tip again, so pushes to the fork show up, as long as the
pull request's author can still push to the fork and the fork is not
private while the base is public (a private fork's later commits are
not copied into a public repository). Once it is closed or merged, or
the fork or its branch is gone, it keeps the last copied commit. The
pull request names the fork as it is called now (after a rename or a
move) only to a caller who can read the fork; others see the name it
was opened under. A copy
that fails (too large, storage trouble) leaves the last one in place and
is not retried for that tip for 10 minutes. CI does not start on its
own for the fork's code: a writer starts it with `POST
/api/repos/:owner/:name/ci/runs` and `ref` `refs/pull/<number>/head`,
and such a run gets no secrets. Merging cannot delete the head branch
(it is in the fork), and suggestions cannot be applied to it. Events and
webhook deliveries for a fork's pull request carry `headRepo`, and
webhooks give every pull request's `headRef` (the ref its head is read
from here). A fork's page shows, to its writers, a form to propose its
branch to the source.

## Reviews

ore is built for pull requests that agents write and agents review, with
people deciding what needs a person. An operator creates an agent user
(`POST /admin/users` with `kind: "agent"` and an `owner`, the human who
answers for it); it holds tokens and roles like any user, and every
review and comment it writes is marked `authorKind: "agent"`.

A review is a verdict on the head commit as it stands: `approve`,
`request_changes` or `comment`, with a body and structured findings. Each
finding opens a thread on a line of a file (the head's side, or `old` for
the merge base's) or on the pull request as a whole, with a `severity`
(`info`, `warning`, `error`), a `category` slug and, optionally, a
`suggestion` replacing the line. A finding must name a file and a line
that exist on its side. Approving or requesting changes needs write
access, and the author cannot review their own pull request. Nor can
anyone who pushed commits to its head branch while it was open (with
git, the refs API or an edit in the browser; updating the branch with
its base does not count), or their agent or owner: the code is then
theirs too. Their approval is refused, and one they gave before their
push stops counting. Anyone who
can read the repository may comment, open threads and reply. Threads are
resolved by the pull request's author, the thread's author or a writer.
Comments are edited by their author and never deleted. An admin may
dismiss a review, with a reason that is kept.

Reviews count as on GitHub: each reviewer's latest approval or request
for changes stands. Branch rules decide what a merge needs, the strictest
of every rule matching the base:

- `requiredApprovals: { humans, agents }`: approvals counted apart, so no
  number of agents stands in for a person, nor the reverse.
- `requiredChecks`: checks that must have concluded `success`, `neutral`
  or `skipped` on the head commit. `ore/ci` is ore's own pipeline; others
  are posted as `<login>/<name>` (see Checks). `requireCiPass` is
  shorthand for `["ore/ci"]`.
- `requireResolvedThreads`: every thread resolved.
- `requireCodeOwnerReview`: every changed file with code owners needs an
  approval from one of them (see Code owners).
- `requireUpToDate`: the head must have every commit of the base (the
  `behind` blocker says how many it lacks; see Updating a branch).
- `dismissStaleApprovals` (default true): an approval stops counting once
  the head moves past the commit it approved. A request for changes stands
  until its author reviews again or it is dismissed.
- `mergeQueue`: pull requests merge through the branch's merge queue (see
  Merge queue); the merge route refuses them.
- `mergeQueueBatch` (1 to 10, default 1): with `mergeQueue`, how many pull
  requests the queue may test together (see Batches).
- `queueRole: "write"`: with `mergeQueue`, writers may queue pull
  requests into a branch whose `requiredRole` is `admin`, and the queue
  lands them (see Writers who queue).

Reading an open pull request returns `reviewDecision` (`approved`,
`changes_requested`, `review_required` or `none`), the `approvals`
counted, `staleApprovals`, the `requirements` and `blockers`: everything
still standing between it and a merge (`conflict`, `changes_requested`,
`approvals_missing`, `check_failed`, `check_pending`, `check_missing`,
`threads_unresolved`, `code_owners_missing`, `code_owners_unchecked`), each with what an agent needs to act on it, and
the head commit's `checks` (a required one whose poster can no longer
write is marked `counted: false`; a closed pull request returns its
head's checks too). A merge with blockers answers 409 with the same
list. Pushes to the base branch are not checked by these rules; give the
rule `requiredRole: admin` to make merging the way in. Reviews,
dismissals, comments and resolving or reopening a thread are
`pull_request` events too (`reviewed`, `review_dismissed`, `commented`,
`thread_resolved`, `thread_reopened`).

## Code owners

A `CODEOWNERS` file names who owns which files, as on GitHub. ore reads
it from the pull request's base branch, at the first of
`.ore/CODEOWNERS`, `.github/CODEOWNERS`, `CODEOWNERS` and
`docs/CODEOWNERS` that exists (up to 128 KiB and 1000 rules):

```
# pattern      owners
*.ts           @alice
/docs/         @docs-org @bob
src/**/db/     @carol
/vendor/
```

Patterns follow gitignore: without a slash they match at any depth, a
leading or middle slash anchors them at the root, a trailing slash
matches a directory's contents, `*` stays within a path segment, `**`
crosses segments, `?` is one character and a backslash makes the next
character literal (`\ ` for a space). A pattern also matches what is
under a directory it names, unless its last segment has a wildcard:
`docs/*` matches `docs/a.md`, not `docs/a/b.md`. The last matching line wins,
and a line with no owners leaves its files unowned. Owners are `@login`
of a user, `@name` of an organisation, any of whose members may approve
for it, or `@org/team` of a team, any of whose members still in the
organisation may. E-mail owners, `!` negation and `[...]` ranges are not
supported: such lines are skipped and listed as problems.

The pull request's files list gives each file's `owners` and the file it
read (`codeOwners: { path, errors }`), and the Files changed tab shows
both. Under a branch rule with `requireCodeOwnerReview`, a merge waits
until each owned changed file has an approval that counts (current, by
someone who can still write) from one of its owners: the
`code_owners_missing` blocker names the first 20 files still waiting.
When ore cannot tell (more than 300 files changed, a CODEOWNERS file
over the limit, or more than 100 owners to look up) the merge is held
with `code_owners_unchecked`; either way `reviewDecision` stays
`review_required`. As on GitHub, the author's own ownership
does not count: an author cannot approve their pull request, so a file
only they own needs another owner named.

## Updating a branch

An open pull request reports `behindBy`, the base commits its head
lacks. A writer brings the head up to date with
`POST …/pulls/:number/update-branch` (or the "Update branch" button in
the merge box): ore merges the base into the head as a merge commit
`Merge branch '<base>' into <head>` (the head first among its parents),
or simply moves a head with no commits of its own to the base, and
pushes it under the head branch's rules. Files changed on both sides
are refused with `409` and the `conflicts` to merge locally. A pull
request from a fork is refused: its head is updated in the fork. Approvals
of the head before the update still count for the merge commit (only the
base came in), and an auto-merge agreed to that head carries over.

### Stacked pull requests

A pull request may propose into another one's head branch, so a large
change lands as a stack of small ones, each reviewed on its own diff:
`step-2` into `step-1`, `step-1` into `main`. The pull request page shows
the stack while it is open (src/api/stack.ts): those stacked on it above,
those it is stacked on below, down to the bottom, which merges first. Only
this repository's branches stack; a head branch in a fork is no base here,
and nor is the default branch (a pull request from `main` into a release
branch is not one those into `main` are stacked on). The API gives it as `stack: { below, above }`, ten each way at most.

When a pull request merges and its head branch is deleted with it, the
open pull requests proposing into that branch move onto the branch it
merged into (at most 100), as an edit by whoever merged: the stack
carries on instead of losing its base. The merge answers with the
numbers it moved, as `retargeted`. Each is checked as a change of base
by hand is: one whose head has no commits the new base lacks, or that
the catalog refuses (the same head already proposed into the new base),
stays where it was and is logged; the merge goes on. Moving a pull
request ends its auto-merge, as any change of base does. A branch that
stays, kept or its deletion refused, moves nothing.

After a merge commit or a fast-forward, the next pull request up shows
only its own commits. After a squash, its branch still holds the
squashed commits under their old ids: "Update branch" merges the new base
in, or a rebase onto it drops them.

## Auto-merge

A writer can ask for an open pull request to merge on its own once
nothing blocks it: `PUT …/pulls/:number/auto-merge` with a `method` and
`deleteHeadBranch`, or "Merge when ready" beside the merge button. If
nothing blocks it already, it merges at once (the answer says `merged`).
Otherwise the pull request shows `autoMerge: { by, at, method }` and ore
tries again after each review, dismissal, resolved thread, edit or
"ready for review", and on a sweep every minute (the Worker's scheduled
trigger), which is what notices a CI run or a posted check finishing.
The merge is ore's own merge route, run as the writer who asked (with
the scope of the token they asked with, so an admin's request can merge
into a branch only admins may push to), so it is refused for the same
reasons and its commit names them. It merges only the head commit seen
when it was asked (`sha`, which "Merge when ready" sends from the page):
blockers and conflicting files wait, as on GitHub.

Auto-merge ends when the pull request closes or merges (reopening does
not bring it back), when its base changes, when new commits reach its
head (whoever pushed them; ask again for the new head), when a writer
turns it off (`DELETE`, or "Turn off"), when the writer who asked can no
longer write or has revoked all their tokens since, when the token that
asked is deleted or expires (for a passkey or GitHub session: when the
session ends, or loses its write scope because the passkey is removed,
GitHub is unlinked or the token behind it is gone), and when a merge
fails for a reason waiting will not fix (a first attempt that ends it
answers with that reason).
Turning it on or off is an `auto_merge_enabled` or `auto_merge_disabled`
event (`by` is empty when ore ended it), shown in the activity feed and
sent to webhooks but not notified. At most 500 pull requests wait
site-wide; each sweep tries 25, oldest first.

## Merge queue

On a branch whose rule sets `mergeQueue`, a pull request that passes on
its own can still break the branch once another lands first. The queue
stops that: pull requests land one at a time, and each is tested by CI
as it will land, on top of the branch as it is.

The way in is auto-merge ("Add to merge queue" in place of the merge
button; the merge route answers 422). A pull request joins the line once
nothing blocks it (reviews, required checks on its head, threads, code
owners), and leaves it, back to waiting, if something does again. For
the first in line ore:

1. makes the merge commit its method makes on the branch's tip, as the
   writer who asked, and keeps it on a hidden ref,
   `refs/ore/queue/<number>` (written by ore itself; pushes to `refs/ore`
   are refused);
2. starts a CI run of that commit for the branch, recorded with the
   trigger `queue`. The run leaves out the steps that name secrets or hold
   source-control credentials: nothing a commit not yet on the branch
   runs may deploy, publish or push. Those steps run when the branch's
   own push does. A pipeline that runs nothing for it lands it at once;
3. when the run passes (ore-ci's callback says so within seconds; the
   sweep catches a lost report), moves the branch to exactly that commit,
   provided the branch has not moved since. If it has (a direct push), the
   commit is made again on the new tip and tested again.

One attempt makes a test at a time (a two-minute lease on the pull
request), and a test is reused only while both the branch and the head
are where it was made. A failed or cancelled run, files changed on both
branches, a fast-forward the branch has moved past, a run that never
reports (six hours) and ten attempts in a row that could not start a test
(CI unreachable) take the pull request out of the queue, and so do the
reasons that end any auto-merge (new commits, lost access, closing).
Asking for auto-merge again keeps its place; "Remove from the queue"
turns it off. Its auto-merge ends with
it, in a `dequeued` event with the reason: on its timeline, in the
activity feed, to webhooks, and notified (with email) like a merge. The
next in line then starts at once.

A pull request's page shows its place in line; the open pull request list
filtered by that base (`?base=main`; the default branch unfiltered) shows
the queue in order, as does `GET /api/repos/:owner/:name/merge-queue`.
One test runs at a time, which keeps within CI's three parallel steps.

### Writers who queue

A branch only admins push to keeps agents and other writers from landing
anything, which is the point, but it also means a person must queue
every pull request by hand. A rule's `queueRole: "write"` lets writers,
an agent with a write-scoped token among them, turn on auto-merge for a
pull request into the branch, and the queue lands it for them once the
rule's other conditions hold. The person's part moves from queueing to
approving:

- A rule with `queueRole` must set `mergeQueue`, ask for at least one
  human approval (`requiredApprovals.humans` of 1 or more) and keep
  `dismissStaleApprovals` on; anything else is refused (422). So
  writer queueing never opens a branch to unreviewed merges, and an
  approval covers exactly the commits that land: new commits end the
  auto-merge, and the approval of an earlier head no longer counts.
- The approval must come from a person who is neither the author nor
  of the author's party (the usual review rules: an agent and its owner,
  or two agents of one owner, never approve each other's work, nor does
  anyone who pushed to the head), and, for a pull request that lands
  only by `queueRole`, nor of the party of the writer who queued it. So
  an agent's owner cannot be the approval that lets the agent's
  queueing land anything.
- The queue checks all of this as the writer who queued, each time it
  decides: when the pull request joins the line and again just before
  the branch moves. An approval that went stale or was dismissed in
  between holds it back.
- Pushing to the branch and the merge route still need `requiredRole`;
  only the queue's own landing counts `queueRole`, and only for updates
  (a writer still cannot delete or force-push the branch).

The merge records who queued it (`merge.by`, the event's `by`) and the
approvals that counted when it landed: `merge.queued: { approvedBy,
byQueueRole? }` on the pull request, and the same `queued` on its
`merged` event (in the feed and to webhooks). `byQueueRole` says the
rule's `queueRole`, not the writer's own role, let it land.

### Batches

One pull request per CI run caps the queue at one merge per pipeline
length. A rule's `mergeQueueBatch` lets one run test several. The first
in line makes its merge commit as above, then the next in line, up to
the batch size, each merged on top of the one before it (as its own
writer, held by its own hidden ref). The batch ends before a pull
request that may not merge into the branch as it is, that its writer
can no longer merge for (their token revoked or expired), that uses
fast-forward (which cannot go on top of another merge), that adds
nothing on top of the batch, or that does not merge cleanly onto it.
The line keeps its order: no pull request is skipped.

CI tests only the last commit of the batch. When it passes, each pull
request is checked again as its own writer, and the branch moves once,
past every merge commit of the batch. A run for the branch then starts
for that tested commit alone. Each pull request is recorded as merged
with its own merge commit, as if they had landed one after another.

When it fails, ore halves what the test held and tests the last merge
commit of the first half, which is already made: from a batch of four,
the first two. A half that passes lands, and the rest are made again on
the new tip as the next batch. A half that fails is halved again.
The first in line failing alone leaves the line with the reason, as
without batches. A batch of n finds a failing pull request in about
log2(n) more runs, landing the ones before it on the way. A pipeline
that cannot run counts as a failure, so a pull request that breaks
`.ore/ci.json` is found the same way.

A pull request of the batch that changes or leaves the line (new commits,
auto-merge off, a draft) makes the test stale: the next attempt makes it
again without that pull request, and the old run's result lands nothing.
The queue API lists the pull requests under test as `testing`, each with
its own merge `commit` and the `tested` commit of the batch.

## Merge previews

A pull request's own CI tests its head, not what merging it makes: a
base that moved on can break the merge while both branches pass. A merge
preview tests the merge itself, without merging. On the pull request, a
writer chooses "Test the merge" (`POST
/api/repos/:owner/:name/pulls/:number/preview`), and ore:

1. makes the merge commit of the head into the base as both stand, with
   the "merge" method, whatever blocks the merge itself (reviews, checks),
   and keeps it on a hidden ref, `refs/ore/preview/<number>`;
2. starts a CI run of it as the base branch, recorded with the trigger
   `preview`, less the steps that name secrets, hold source-control
   credentials or deploy to an environment, as a merge queue's run: a
   commit no branch holds deploys, publishes and pushes nothing.

The pull request's page shows the preview to readers: the run's status,
linked to the run, who asked, and "stale" once either branch moves, when
a writer can test again. Asking again with the same tips answers with
the same preview and starts nothing. Files changed on both branches are
a preview too: it names them and nothing runs. A fork's head merges the
same way; a writer asking is the approval to run its code, and the run
gets no secrets. The hidden ref goes when the pull request closes or
merges.

## Checks

A check is a result posted on a commit by a user or an agent with write
access: a linter, a test suite, a scanner, a reviewing agent's own
verdict. `PUT .../commits/:sha/checks/:name` creates or updates the
check `<login>/<name>`, so a check is always its poster's and nobody
posts as another; `ore/ci` is computed from ore's own CI run and can
never be posted. A check has a `status` (`queued`, `in_progress`,
`completed`), a `conclusion` once completed (`success`, `failure`,
`neutral`, `cancelled`, `skipped`, `timed_out`), an optional title,
summary and https details link, and up to 100 annotations on file lines
(`notice`, `warning`, `failure`), which replace the earlier ones when
sent. Listing a commit's checks, and reading an open pull request,
include `ore/ci` beside the posted ones. A commit holds at most 50
checks, from all posters together, and 20 more for checks a branch rule
requires, so a poster who fills a commit cannot keep a required check
off it. Creating a check, or changing
its status or conclusion, is a `check` event in the repository's outbox.

## Suggestions

A review finding or thread may carry a `suggestion`: the text to put in
place of its line (an empty suggestion deletes the line).
`POST .../pulls/:number/suggestions` with `{ threads: [ids], message? }`
turns up to 50 of them into one commit on the head branch, written by
ore with the caller as author and the suggestions' authors as
`Co-authored-by` trailers, and pushed through the head branch's rules.
The threads are resolved and record the commit as `applied`. A
suggestion applies only while its file is as it was at the commit its
thread was opened on; if a later push changed that file, it is refused
as outdated. Only regular text files up to 512 KiB are edited.

## Issues

Issues share one number sequence with pull requests, so `#12` names one
thing in a repository. Anyone who can read a repository and is signed in
with a token that is not read-only can open an issue and comment; the
author edits, closes (`reason`: `completed` or `not_planned`) and reopens
their own issue and edits their own comments; writers do all of that on
any issue, set labels and assignees and manage the repository's labels.
Assignees must be able to read the repository. Labels are a set per
repository (name, color, description; names unique ignoring case); a
label deleted from the set is no longer shown on the issues that carried
it, and one made again under the same name is a new label. The list
filters by `state`, `labels` (all of them), `assignee` and `author`, and
pages with `before`, reading at most 200 numbers per page.

A pull request whose title or body says `closes #N`, `fixes #N` or
`resolves #N` (and their other tenses) closes those open issues when it
is merged into the default branch, by ore or outside it, recording
`closedByPull`. Issue activity is in the event feed as `issue` events.

## Review requests

The author of an open pull request or a writer asks people to review it
with `PATCH …/pulls/:number { reviewers }` (or the page's "Request
reviewers" form), which replaces the list: users who can read the
repository, never the author, at most 15. Those newly asked are told
(reason `review_requested`, ranked above a mention while unread), follow
the pull request from then on, and see it in
`GET …/pulls?reviewer=<login>`; the request is a `review_requested`
event in the feed and on the timeline. Reviewing takes a reviewer off
the list.

On an organisation's repository, `{ teamReviewers }` asks up to 5 of its
teams by slug (the form takes `org/team` among the logins). Their members
who are still in the organisation and can read the repository are told
the same way, and a review by any of them takes the team off. A locked
conversation is asked writers by name, not teams. A team needs a
member besides the author who can read the repository, the author is
never asked through one, and `?reviewer=<login>` includes the pull
requests asking a team they are in (when the caller is that user, or
may see the organisation's teams: a member or a site admin); Your work
lists only those asked by name. Asking a team that is not already asked
takes write access or membership of the organisation (403 otherwise),
and a writer from outside it gets one answer for a team that does not
exist and one none of whose members can read the repository, since
teams are visible only to members. A team deleted after being asked is
no longer shown.

## Mentions

`@login` in an issue, pull request, comment, review or review thread
notifies that user (reason `mention`, ranked above `participating` and
`watching` while unread) if they can read the repository, and makes them
follow the thread from then on; a draft pull request, which notifies
nobody else when opened, still tells the people it mentions. Mentions
count only in prose (not in code blocks, indented or fenced, code spans,
links or autolinks, and never right after a word character, code or a
link, so e-mail addresses are left alone), at most 20 per text, and an
edit, of a comment or review thread too, notifies only the people it adds
(a comment's edit as `comment_edited`). `@org/team` names a team of the
repository's organisation: its members still in the organisation who can
read the repository are told (at most 100 per event); another
organisation's team tells no one. Rendered Markdown links `@login` to the
user's page, `@org/team` to the team's and `#N` to
`/<owner>/<name>/number/N`, which redirects to the pull request with that
number or else to the issue.

## Templates

A new issue's or pull request's description starts from the repository's
template on its default branch: `ISSUE_TEMPLATE.md` or
`PULL_REQUEST_TEMPLATE.md` (or the same name in lower case), looked for
in `.ore/`, `.github/`, the root, then `docs/`, as CODEOWNERS is. A
template larger than the description it would fill (32 KiB), or a
symbolic link, is skipped.

## Reactions

Anyone who can read a repository and is signed in with a token that is
not read-only puts reactions (`+1`, `-1`, `laugh`, `hooray`, `confused`,
`heart`, `rocket`, `eyes`) on an issue, a pull request or an issue
comment: one of each per person, at most 240 reactions on each. The
record's `reactions` names who reacted with each. A reaction is not
activity: it leaves `updatedAt`, notifications and the event feed alone.
Pages show the reactions under each text, with buttons to add or take
yours away.

## Locked conversations

A collaborator with write access locks an issue's or a pull request's
conversation (`PUT …/lock`, or the page's "Lock conversation" button) to
end a heated or settled thread. While it is locked, only writers comment,
review, start, answer, edit or resolve threads, edit the title and text
and react; everyone else still reads it,
and the page says it is locked and hides the forms they could not use.
The record's `locked` says when and by whom; `DELETE …/lock` unlocks it.
Locking and unlocking are `locked` and `unlocked` events in the feed.

## Pinned issues

A writer pins up to three issues (`PUT …/issues/:number/pin`, or the
issue page's "Pin issue" button), and the issues list shows them as
cards above the first page, in the order they were pinned. The order
is the repository's `pinnedIssues`; `GET …/pinned-issues` lists them.
`DELETE …/pin` unpins one. Pins belong to the repository record, so they
follow a rename or a transfer and leave its `updatedAt` alone; a closed
issue stays pinned until it is unpinned. Pull requests are never
pinned. Pinning and unpinning are `pinned` and `unpinned` events, shown
on the issue's timeline.

## Transferring issues

A collaborator with write access to two repositories of one owner moves
an issue from one to the other (`POST …/issues/:number/transfer` with
`{ name }`, or the issue page's "Transfer issue" form). The copy takes
the next number there and keeps the title, text, state, reactions, lock,
comments (with their authors and times) and timeline; labels go by name
(those the new repository lacks are dropped), assignees who cannot read
it are dropped, and the milestone stays behind. An issue of a private
repository never moves to a public one. The original keeps its number:
it leaves the issues list, its pin and its milestone, takes no more
writes (409), and `GET` on it answers `transferred: true` and
`transferredTo: { owner, name, number }`; the copy answers
`transferredFrom`. Each is told only to callers who can read the other
repository. Both repositories get a `transferred` event, and the
original's subscribers who can read the copy follow it. An issue with
more than 250 comments is not transferred (one request copies them all).

The two repositories' records cannot change in one transaction, so a
transfer first freezes the original (`transferring`; writes are refused
until it ends), makes the copy hidden (`pendingTransfer`), copies the
comments, records the move on the original (in one transaction with
its milestone and pin), then shows the copy. A
transfer that stopped after recording it is completed by the next read
of the copy; one that stopped before leaves a hidden copy and a freeze
that ends after ten minutes.

## Timelines

`GET …/issues/:number/timeline` and `GET …/pulls/:number/timeline`
list what happened to an issue or a pull request besides its comments
and reviews, oldest first: closed, reopened, merged, renamed (`title:
{ from, to }`), labels set (`labels`, the names after the change),
assignees set, milestone set or cleared, locked, unlocked, draft and
ready for review, a review dismissed, auto-merge turned on or off. The
entries are written from the event feed once each event settles, so
they appear a moment after the change; the newest 200 are kept. Issue
events in the feed now carry those `labels`, `assignees`, `milestone`
and `title` fields too. The issue page shows the entries among the
comments, and the pull request page lists them under History.

## Project boards

Each repository has project boards (the Projects tab,
`/<owner>/<name>/projects`): issues, pull requests and notes laid out in
columns to plan and track work. A board starts with three columns, To do,
In progress and Done; writers add, rename, move and delete columns (a
board keeps at least one, and a column's cards go with it), add issues
and pull requests to a column by number (each at most once a board) or a
note of up to 280 characters, move cards up, down and across with the
arrow buttons or by dragging them, edit notes, and remove cards. Cards
show the title and state of what they name as it is now, read when the
board is; an issue moved to another repository shows as gone. Removing a
card or deleting a board leaves its issues and pull requests as they are.
Boards are closed and reopened like milestones, and readers see them as
they see the repository. A repository has at most 50 boards, each of at
most 10 columns and 200 cards. A board's columns and cards are one catalog
value, changed under its version, so two writers moving cards at once
each keep the other's move; the repository's index of boards is another.

## Discussions

Each repository has discussions (the Discussions tab,
`/<owner>/<name>/discussions`): conversations that are not work to track,
in four categories: General, Q&A, Ideas and Announcements (only writers
start announcements). Its readers take part when signed in with a token
that writes, while the repository is not archived. Comments are top-level
or a reply to one top-level comment, served 30 top-level comments a page
with up to five replies each; a thread with more shows them all on its own
page (`?thread=`), and a link to any comment lands on the page that holds
it. In Q&A, the asker or a writer marks one top-level
comment as the answer, highlighted on the page and found with the list's
Answered filter; the answer cannot be deleted until it is unmarked.
Anyone taking part upvotes a discussion once. Its author or a writer
edits, closes and reopens it, and edits or deletes comments (deleting
keeps the replies); only writers lock it, after which only writers take
part. A discussion holds at most 1,000 comments of 8 KiB and an opening
post of 32 KiB; every change is one catalog transaction. Discussions are
numbered on their own, apart from issues and pull requests, and send no
notifications yet.

## Wiki

Each repository has a wiki (the Wiki tab, `/<owner>/<name>/wiki/home`): pages
of Markdown that its readers read and its writers edit, signed in with a
token that writes (an archived repository's wiki only reads). A page is
named by a slug made from its first title (`Getting started` ->
`/wiki/getting-started`; accents dropped from Latin letters, other scripts
kept (`Руководство` -> `/wiki/руководство`), `C++` and `C#` spelled
`c-plus-plus` and `c-sharp`, at most 60 characters; `new` is taken by the
page that makes pages, so a page titled "New" is `new-page`), and keeps it
when its title changes, so links to it never break. The page named `home`
is the one the wiki opens on, so a relative link in it (`[Setup](setup)`)
names a page beside it; until it exists, home says how to begin, or lists
the pages. `/<owner>/<name>/wiki` lists every page.

Every save is a new version, and names the version it was made from: a
save made from an older one is refused (409), and the editor comes back
with the text that was typed, so two writers never overwrite each other
unawares (the editor keeps the title, text and note typed in the tab
until the page is shown saved). The text of the last 30 versions is kept and can be read back
from a page's history. Deleting a page keeps its history, and a page made
again under the same slug numbers on from it. A page holds at most 32 KiB
of text (less when it is mostly quotes, backslashes or control characters,
which take more room stored), and a wiki at most 250 pages; each change is one catalog
transaction (the page, its revision and the wiki's index).

## Gists

A gist (`/gists`) is one or more files of text a user shares by address:
a snippet, a config, a note. A public gist is listed on its owner's gists
(`/gists/<login>`); a secret one is listed only to its owner, but anyone
with its address can read it (its id is 80 random bits). Only its owner
changes or deletes it, signed in with a token that writes. Files are
highlighted by name, Markdown files are rendered, and each has a raw link
served as plain text that a browser never runs.

Every save is a new version and names the version it was made from: a
save from an older one is refused (409), and the editor comes back with
the files that were typed (kept in the tab, for the account that typed
them, until the gist is shown saved or the account signs out).
The files of the last 10 versions are kept and can be read back from the
gist's revisions. A gist holds at most 10 files and 40 KiB of text (less
when it is mostly quotes, backslashes or control characters), and a user
at most 100 gists. A gist and its owner's list share a hash tag, so each
change is one catalog transaction. `gists` is a reserved owner name.

## Insights

`/<owner>/<name>/insights` (the Insights tab) shows a branch's commits by
week over the last 52 weeks and who wrote them, most commits first. It
reads the branch's first-parent line, as `git log --first-parent` lists
it, at most 1,000 commits in one storage call: past that the page says it
counted only the newest ones, and weeks older than the oldest commit read
are marked as not counted rather than shown empty. Authors are told apart
by email address (ignoring case), or by name when a commit has none, and
show under the name on their newest commit along the line (an author with
no name shows as "unknown"); email addresses are never part of the
answer. Commit dates are the commits' own: a date ahead of now counts in
no week. A `ref` that names no branch, tag or commit is a 404.

## Contributions

A user's profile shows a contribution graph: a square per day over the
last year (53 weeks, Sunday at the top of each column), shaded in four
steps by how much they did that day relative to their busiest day, with
totals by kind and the repositories they were most active in. A
contribution is a commit pushed to a repository's default branch (counted
from the push, at most 100 per push and no merge commits, and credited to
the person who pushed it or, for a pull request merged in ore, to its
author), an issue
or pull request opened, or a review submitted. The queue's settled step
counts them into the `contributions` table in D1 (the `SEARCH` binding),
one row per person, UTC day and repository. Each commit hash, issue,
pull request and review counts once per repository: a key for each is
kept beside the rows, and a row grows only by the keys that were new, in
one transaction, so an event delivered twice, commits pushed again after
a branch was rewound, or a merged branch's commits already counted add
nothing. Rows and keys older than 400 days are pruned. Only activity from
the day this shipped is counted: earlier history is not backfilled.

`GET /api/users/:login/contributions` reads them. Each repository's rows
count only if the viewer may read that repository now (the 50 busiest
are checked; activity past them does not show), so private work
shows to those who can see it and to no one else, and a repository that
was deleted (or recreated under its name) no longer counts. Repositories
show under their current names.

## Blame

`GET /api/repos/:owner/:name/blame?ref=&path=` says which commit last
changed each line of a text file (up to 512 KiB): it walks the
first-parent line from the ref, as `git blame --first-parent` does, and
at each commit that changed the file, diffs the version before with the
one after (the same Myers diff as pull request files); lines the commit
added keep it, and the others are followed further back. Renames and
copies are not followed, and a merge commit owns what its other parents
brought in. One answer reads at most 1,000 commits, 60 versions of the
file and 400 trees; lines not traced back within those, or past a diff
over 2,000 edits, go to the oldest commit reached, and `complete` is
false. The answer holds the file's `lines`, `ranges` of consecutive
lines from one commit (`start` counts from 1) and those `commits`
(author, date, first line of the message).

## Code search

`GET /api/repos/:owner/:name/search?q=&ref=&path=&case=` finds a literal
text (2 to 200 characters; no regular expressions) in the file paths
and in the lines of the text files under `path` (the whole tree by
default) at `ref` (the default branch by default), ignoring case unless
`case=sensitive`. ore keeps no search index: each search walks the tree
and reads the files from Artifacts, so one answer reads at most 200
trees and 500 files (16 MiB in all, each at most 256 KiB; a file not
read, for its size or once 16 MiB are spent, is matched by its path only
and counted in `skipped`) and lists at most 100 matching files, in tree
order, with up to 5 matching lines each (`count` says how many there
were, `lineCount` how long the file is). A path matches by its part below `path`. When a bound stops it
before the end of the tree, or more files matched than are listed,
`truncated` is true. A repository with nothing pushed answers no results
(`commit` null).

### The code index

The default branch of each repository is also kept in a code index, in
D1 (the `SEARCH` binding) under SQLite FTS5's trigram tokenizer
(`src/search/code.ts`), so any literal of three characters or more is
found as a substring, punctuation and all, case ignored. A search of the
default branch with such a text answers from the index (`indexed:
true`) once the index has the branch's head: every indexed file, not
only what a scan reaches, in path order. Other refs, shorter texts, and
an index that is behind or out of reach are searched by reading files as
above.

- A push to the default branch asks for a sync on the PUSH_EVENTS queue
  (a `code-index` message; `src/events/codeindex.ts`). A sync takes the
  repository's lease (one writer at a time; a lost one runs out after
  five minutes), reads the branch's head and plans toward it: from the
  commit it last wrote toward, the changed files (a tree diff of at most
  300 files and 1,000 trees), else every file of the head, as a new
  build that serves only once complete. It then reads and writes at most
  300 files (16 MiB) and, while files remain, sends itself another
  message; finding the lease taken, it asks again a minute later.
- Every change a sync makes is fenced by its lease: it lands only while
  that sync's claim is still the repository's (each D1 batch opens with a
  statement that fails otherwise), so a sync that outlives its lease
  changes nothing once another has taken it, and stops
  (`code_index.lease_lost`, or `code_index.dropped` when the repository's
  index was dropped under it). A diff applied in place to the served build
  clears the commit it serves until the build is complete again, so a
  sync cut short midway leaves no build claiming a commit it does not
  hold. Searches read only a build that serves a commit and is not being
  changed, checked in the statement that reads the rows; a search across
  ore that meets a repository mid-change says its answer is incomplete.
- `specs/codeindex.spock` models the sync and the searches, and `spock`
  checks every way they can interleave (two syncs, pushes, a lease that
  runs out at any moment): only the lease's holder changes the index, a
  served commit's build holds that commit, and a search never reads a
  build in the middle of a change. Its models of the design without each
  of those three fixes fail, as they must.
- A repository's index takes at most 20,000 files and 3,000 trees
  (`truncated` past that); a binary file, or one over 256 KiB, is
  indexed by its path alone. Symbolic links and submodules are not.
- A search that finds the index missing, or behind for a minute with no
  writer at work, asks for a sync, so a repository from before the index
  catches up on its own; the operator's `POST /admin/search/reindex`
  asks for one too.
- A repository that is gone, or has no default branch, loses its index at
  its next sync, and its rows are dropped when a search meets them.

`GET /api/search?type=code&q=` searches the index across ore: the words
of `q` (qualifiers aside) as one text, best match first (a path match
weighs five times one in a file), 20 files a page (`offset` pages on),
each with its first five matching lines, each repository checked against
what the caller may read now (40 a page). `repo:<owner>/<name>` and
`owner:<name>` narrow it. The `/search` page's Code tab shows it, the
match marked in each line.

## Code navigation

In a file's view, each function and type name the highlighter marks is a
link: it opens a panel above the file listing where that name is
defined and where else it is used, each a link to its line.

`GET /api/repos/:owner/:name/symbols?name=&ref=` answers it from the
code index (`src/search/symbols.ts`), so it covers the commit the index
holds: the default branch's latest, or any ref naming that same commit.
It asks the index for the files holding the name (at most 500, in path
order), then reads each line where the name stands as a whole word,
case kept. A line is a definition when its shape in the file's language
says so: `function name(`, `class name`, `const name =`, a method's
`name(...) {` for TypeScript and JavaScript; `def name(`, `class name`
and a top-level `name =` for Python; `func name(`, `func (r T) name(`,
`type name` and `var`/`const` for Go; `fn`, `struct`, `enum`, `trait`,
`type`, `mod`, `const`, `static` and `macro_rules!` for Rust; and a
generic `function|def|class|struct|... name` elsewhere. Every other line
is a use. At most 50 definitions and 200 uses are listed (20 per file),
and `truncated` says when more were found.

This is navigation by name, not by type: two things with one name show
as each other's definitions, and a use shaped like a definition shows as
one. A ref whose commit the index does not hold (another branch, an
older commit, or the default branch while the index catches up) answers
`indexed: false` with nothing found, and the panel offers a code search
for the name instead. Names of one or two characters are not navigated:
the index finds only texts of three or more.

## Search across ore

The header's search box (`s` focuses it) opens `/search`, which finds
repositories, issues and pull requests, or code (above)
(`GET /api/search?q=&type=&before=`).
All the words of `q` must match, ignoring case; qualifiers narrow it:
`owner:<name>` (or `user:`, `org:`) searches all of one owner's
repositories, `repo:<owner>/<name>` one repository's issues and pull
requests, and `is:issue`, `is:pr`, `is:open`, `is:closed` (merged too)
and `is:merged` their kind and state. A query is at most 256 characters
and 10 words.

Issues and pull requests are searched in a full-text index when the
`SEARCH` binding (D1) is set and the query has words with letters or
digits (punctuation alone, such as `->`, is left to the scan):

- One document per record: its title, body and, for issues, its first
  100 comments (65,536 characters at most), in SQLite FTS5
  (`src/search/fts.ts`). The schema is made on first use.
- The queue's settled step writes a record's document after each of its
  events (`src/events/search.ts`); a comment edit, which sends no event,
  reindexes in the request, and so does completing a transfer that
  stopped part-way. A transferred issue is found as its copy. Each write
  carries when its record was read, and a write from an earlier read
  never replaces a later one.
- Each word matches as a prefix, all must match, and a title match
  weighs five times one in the text; each hit shows its passage with the
  words marked. Every hit is checked against what the caller may read
  now (40 repositories a page), so a private repository's issues show
  only to its readers; a deleted repository's documents are removed when
  a search meets them.
- `owner:` narrows to that owner's repositories the caller may read
  (the first 120 of them).
- `offset` pages on (the `next` a page answers, an opaque cursor sealed
  to the query and the caller, since the rows it counts include ones the
  caller may not read), up to 10,000 rows; `before` is refused with
  words, since it is the scan's cursor. `next` is null when no more rows
  the caller may read match.
- If the index fails, the search is answered by the scan below.
- Records written before the index existed are added by the operator:
  `POST /admin/search/reindex { owner, name, before? }` indexes 50
  numbers per call, newest first; call again with `before` set to the
  answer's `next` until it is null. `scripts/reindex-search.mjs`
  does this for every repository of the owners it is
  given and of every owner on Explore (an owner in neither must be
  named), using
  `GET /admin/owners/:owner/repos`; it is safe to run again.

Without the index or words (only qualifiers), and for repositories, a
search reads what ore already keeps, within bounds, and the page says
what it covered:

- Repositories match by name, description or topic, name matches first,
  among the caller's own, their stars, the repositories of their
  issues and pull requests, those under a topic named by a word, and
  recently active public ones (signed out, only these last two). At
  most 120 records are read; `complete` is false when there were more.
  With `owner:`, only the owner's repositories the caller may read
  count toward the 120 (the rest are passed over).
- Issues and pull requests within one repository match by title and
  text, 100 numbers per page, newest first, with `next` the cursor for
  older ones. Without `repo:`, a search covers the caller's Your work
  list, by title, in at most 40 repositories (`complete` is false when
  there were more). From the header, a query with `repo:` or `is:`
  searches these.

Every result is one the caller can read now, at most 30 a page.

## Web UI

The Worker serves the web UI itself, built with [Effect
UI](https://ui.effect.website). A `GET` for any path that is not git,
`/api/...`, `/admin/...`, `/health` or `/llms.txt` is a page: the route is resolved
(an unknown path answers 404, a bad search value a redirect to the clean
URL), the `App` component renders on the server, and its queries read
the JSON API in the same Worker with the request's session cookie, so a
page shows exactly what the viewer's browser could read and makes no
network round trip. The HTML carries the settled query results;
`/ui/client.js` hydrates them without fetching again and handles later
navigation in the page. Pages: home (your repositories), sign-in, an
owner's repositories, a repository's tree and README (Markdown, without
raw HTML), its history (first-parent, from any ref, or of one file or
directory; each commit has a page with its message, parents, checks and
diff), a file's text with a link to each line (`#L<n>`, for files of
up to 5,000 lines; search results and blame link to them), its blame
(`/<owner>/<name>/blame?ref=&path=`), a search
of its files (`/<owner>/<name>/search`) and its branches and tags, a comparison of two refs
(`/<owner>/<name>/compare?base=&head=`: the head's commits and three-dot
diff, with a form to open a pull request between two branches), its CI
runs (each with its steps and their logs as downloads), its activity
(the event feed, newest first, narrowed by type), a file, pull requests
(with their merge blockers, the head commit's checks (each posted check
has a page with its summary and annotations), commits and changed files
as unified diffs; commits show author names, not email addresses; the
list filters by author and base branch) and issues (with comments; the
list filters by label, assignee and author), and settings. Code is highlighted in the browser's
page as it is rendered, with no script and no extra request: files and
blame are read whole (so comments and strings that span lines keep their
colors), diff and search lines one by one, for about twenty languages
chosen by extension or file name (`Dockerfile`, `Makefile`, …); other
files stay plain. Keyboard shortcuts (`?` lists them): `g` then `h`, `e`
or `w` for home, Explore and your work; in a repository `g` then `c`,
`p`, `i`, `a` or `y` for its tabs and `/` to search its files; `j` and
`k` move through a list, `c` opens the page's create form and Escape
closes it. Each acts on the link or form the page shows, so a shortcut
only works where its target does. Ctrl+K (Cmd+K on a Mac), or the
button beside the search box, opens a command palette from anywhere, a
text field included: typing filters the site's pages and, on a
repository's pages, its tabs, search and create forms (letters in
order, word starts first), adds searches across ore and, after a pause,
the repositories `GET /api/search` finds; arrow keys move and Enter
goes. Saved replies (`/settings/replies`, up to 30 per user, each a
one-line title and at most 2,000 characters, all of them within one
64 KiB value) are text a user keeps for comment boxes: the Saved
replies menu beside an issue's comment box and a pull request's review
box puts one where the cursor is. A read-only token lists them but
cannot change them. Signed in,
issues and pull requests can be edited (title and description: the
author or a writer; a comment, on an issue or in a review thread: its
author), the issue pages have forms to open an issue, comment, and close
(as completed or not planned) or reopen one; writers also create labels
(and change or delete them on the labels page, `/<owner>/<name>/labels`)
and set an issue's labels, assignees and milestone; writers also plan
milestones (`/<owner>/<name>/milestones`: each with its due date and
progress, created, changed, closed, reopened or deleted there; the issue
list filters by milestone); the pull request list has a form to open one
from two of the repository's branches (writers); the pull request page
has forms to comment on it, approve it or request changes (writers other
than its author), merge it at the head commit the page showed (writers),
close or reopen it (its author or a writer), reply to or resolve its
threads, commit the suggestions checked in them to the head branch
(writers), and dismiss an approval or a request for changes with a
reason (admins). Its Files changed tab numbers each line; selecting a
number opens a form to start a review thread on that line (a removed
line on the old side), and threads written against the head show beneath
their lines. Writers start a CI run at a branch's tip, re-run a finished
one and cancel one that has not finished. A run that received secrets
starts again as a new run with the current secrets; for a branch or tag
a rule restricts to admins, only an admin re-runs a commit that is no
longer its tip. Mirror and pull-mirror runs are not re-run: the next
push, hour or sync starts a new one. Writers also create and delete branches and tags from the
branches page, and edit a text file (Edit on its page), write a new one
(New file in the tree) or delete a file (on its page) as a commit to a
branch, through its rules. Upload files in the tree
(`/<owner>/<name>/upload`) commits up to 100 files of any kind, 10 MB in
all, into a directory of a branch as one commit through its rules: a
file that is there already is replaced (keeping its mode); a directory,
link or submodule in the way refuses the upload, and so does one that
changes nothing. The workspace (`/<owner>/<name>/workspace`, Workspace
in the tree, Open in workspace on a file) changes several files at once:
browse a branch's directories, edit text files, write new ones, rename
and delete, and commit them together as one commit through the branch's
rules (src/ui/pages/Workspace.ts, POST `/api/repos/:owner/:name/commits`).
Each change names the version of its file it was made to, so the commit
lands only if none of them changed meanwhile; then nothing commits and
the changes stay. They are kept in the tab's session storage as they are
made, so moving between files, a reload or a refused commit loses none,
and are forgotten once the commit lands. Up to 100 files and 2 MB of
text a commit. Signed in with an admin-scoped session,
anyone who can read a repository forks it (Fork on its page,
`/<owner>/<name>/fork`); a fork's page names its source. A repository's
page shows its stars, linked to its stargazers
(`/<owner>/<name>/stargazers`), with a Star or Unstar button for a
session that may write; your own stars are at `/settings/stars`, linked
from the home page. A Watch button on a repository's page (on by default
for its creator) brings every issue and pull request in it to
`/settings/notifications`, which also lists the threads you opened, are
assigned to, commented on or reviewed, one entry each with its latest
activity, and marks them read. `/work` (Your work, in the header) lists
the issues and pull requests you opened, are assigned to or are asked to
review, across every repository you can read, newest activity first,
by role (created, assigned, review requests), kind and state; each is
checked against its record when shown, so one you were taken off, or
whose repository you can no longer read, drops out. A repository's
admins get a settings page
(`/<owner>/<name>/settings`) with forms for its description, visibility
and default branch, its collaborators, the teams with access (for an
organisation's repository), its branch rules (listed in
words, each added, changed or removed in fields) and tag rules (both
also editable as the API's JSON), its CI secrets (names only once set; a
value is never shown again), its push mirror, its webhooks (each with
its latest delivery, a Ping, and forms to turn it off or delete it), and
deleting it (once its full name is typed). The home page has forms to
create a repository (for yourself or an organization) and to import one
from a public https remote (its page shows the import while it runs, and
a failed one with a link to delete it), settings have one to create an
organization, whose page (`/settings/orgs/<org>`, linked from its owner
page for its members) lists its members, with forms for its admins to
add, re-role and remove them; and settings list your tokens with forms
to create and revoke them (admin-scoped sessions only, as in the API). A
new token's secret is shown once at `/settings/new-token`: the form's
answer carries it there in a five-minute cookie sealed to the session
and sent only to that path, which the first view clears, so it never
goes in a URL and reloading cannot mint another. Every form, sign-in and
sign-out included, is a plain form post that answers with a redirect, so
it works before the script loads; a form the API refuses comes back to
its page with a fixed error code (`expired`, `invalid`, `forbidden`,
`missing`, `conflict`, `too-large`, `cannot-merge` when a merge is
blocked or the branch moved, `no-pipeline` when a ref has nothing to
run, `run-active` for a re-run of an unfinished run, `run-finished` for
cancelling a finished one, `ci-secrets` when
the pipeline's secrets are missing or withheld from that ref,
`ci-unavailable`, and `branch-kept` when a merged branch could not be
deleted). Pages are `no-store` and send a Content-Security-Policy that
allows scripts and styles from ore only.

The browser bundle is built by `npm run build:ui` (Vite, `ui/`) into
`public/ui/`, with the stylesheet (`ui/style.css`) minified beside it
by lightningcss, which Workers static assets serve; `check`, `test`, `dev`,
`scripts/deploy.sh` and `scripts/e2e.sh` build it first (all but the
deploy skip the build when its inputs are unchanged, `scripts/build-ui.mjs`).

Speed is held four ways (src/ui/assets.ts, src/ui/App.ts, `ui/budget.json`):

- **A page's code with the page.** Every page is a `Component.lazy`
  whose module Vite puts in a chunk of its own (`public/ui/chunks/`,
  named after a hash of its contents), so the bundle every visit loads
  holds the app's frame and router, and a page's code comes
  when the page is first shown. Of the API's queries and schemas the
  bundle holds only those the App itself prefetches (`src/ui/api/base.ts`,
  `src/ui/domain/base.ts`); the rest are a chunk the pages share
  (`src/ui/api.ts` and `domain.ts` re-export both), and the command
  palette's workings (`ui/palette-run.ts`) load when the browser is first
  idle or the palette first opens. With the CPU slowed four times, the main
  thread is blocked a quarter to almost half less while most pages start
  (a repository: 144 to 79 ms), and its longest task is about a third
  shorter. The server renders
  a page whole, and the browser adopts its nodes once the chunk has
  arrived. A tab opened before a deploy asks for chunks that are no
  longer served; the failed load reloads the page from the server, at
  most once a minute.

- **Assets cached until they change.** `scripts/deploy.sh` stamps a hash
  of the bundle and stylesheet into the Worker (`wrangler deploy
--define ASSET_VERSION`), and pages name them as
  `/ui/v/<hash>/client.js` and `/ui/v/<hash>/style.css` (and the
  bundle finds its chunks beside it, `/ui/v/<hash>/chunks/`), which the
  Worker answers from its static assets (the `ASSETS` binding) with a
  year's `immutable` caching: a returning browser loads a page with no
  asset requests at all, and the bundle is preloaded, with the chunks of
  the page shown (the build lists each page's chunks in
  `public/ui/pages.json`, from Vite's manifest, and the Worker reads it
  once per isolate), so a first visit fetches them alongside the bundle
  instead of after it. Only the deployed
  hash is served: a page from another deploy (from before it, or from a
  newer version while a deploy spreads) gets not found and stays a plain
  server-rendered page, never running a bundle built for other server
  state. The route is logged and rate limited like any other, and
  answers only on ore's own host, not a static site's. Without the stamp (dev and tests) pages name the plain files, which
  browsers check on each load.
- **Data loaded before the click.** Hovering, focusing or touching a
  link to a repository's tree, a file, the issue and pull request lists,
  an issue, a pull request or a commit fetches that page's queries
  (`Router.prefetch` in src/ui/App.ts, at most once per page per 30
  seconds, after a 50 ms hover), so following it shows the page from
  data already in hand. An issue costs about four API requests, a file
  one.
- **A size budget.** `npm test` checks the built bundle, the stylesheet
  and the most any one page loads (the bundle, the page's chunk and the
  chunks it imports), gzipped, against `ui/budget.json` (`npm run
budget`) and fails over any of them; a limit is raised only on purpose,
  in its own commit.

## AGENTS.md

A repository can leave instructions for coding agents in an `AGENTS.md`
at its root, as many projects already do: how to build it, the check to
run before a pull request, and the rules a change must keep. An agent
should read it before changing the repository.

ore surfaces it and does nothing else with it. `GET
/api/repos/:owner/:name/agents-md` serves the file from the root of the
default branch (or `ref`), through the contents route
(`src/api/handlers.ts` `getAgentsMd`, which is `getContents` with the
path fixed): the same read access, the same download headers, and 404
when the caller may not read the repository or it holds no such file.
The repository's page, at its root, links to the file beside the README
when the listing holds one. ore does not parse it, and nothing in it
changes what ore lets an agent do: its tokens, roles and branch rules do
that.

## llms.txt

`GET /llms.txt` is a map of ore for language models and agents, in the
[llms.txt](https://llmstxt.org) convention: a title, a one-line summary,
and sections of links with short notes on the docs, the API reference,
tokens, the event feed, and cloning and pushing. It is public, plain
text and cacheable for an hour. `src/api/llms.ts` holds its sections
and renders it once per Worker instance; the documentation links point
at the raw Markdown in ore's own repository (`wonbyte/ore` on
git.wonbyte.dev, through the contents route), since ore serves no docs
site, and the API links at this instance's `PUBLIC_URL`. There is no
`llms-full.txt`: the API reference alone is over 200 KB.
`test/llms.test.ts` checks that every link names a file in the
repository or a route ore has.

## Event feed

Everything that happens in a repository is also an event in its feed:
pushes, pull request activity (opened, edited, reviewed, commented,
thread resolved, merged and so on), checks and issue activity. `GET .../events` returns
them oldest first, each with a sequence number `seq`, plus `next`, the
number to pass as `after` on the next call. Without `after` it returns the
newest events. With `wait=<seconds>` (up to 25) and an `after` cursor, the
call is held until an event arrives (one that `types` keeps), so an agent can follow a repository
with a loop of reads instead of polling every route. `types` narrows the
list to `push`, `pull_request`, `check` or `issue`.

The repository's Durable Object numbers each event as it takes it into
the outbox, in the same storage write, and keeps the newest 10,000. A
reader whose cursor fell behind what was kept gets `gap: true` and should
re-read the state it follows. Each answer also carries `earliest`, the
first of this repository's events still kept (null for none), so a
reader paging back knows where to stop. Deleting a repository clears its feed; a
repository made again under the same name shows only its own events, and
its numbers carry on from the old feed's, so an old cursor never skips
new events.

Agents wait on CI and reviews, so both are in the feed with what they
need: a CI run that starts is a `check` event for `ore/ci` (`created`,
`in_progress`), and one that finishes another (`updated`, `completed`,
with its conclusion), each naming the `run`; a review is a
`pull_request` event `reviewed` whose `review` is its verdict
(`approve`, `request_changes` or `comment`), and a dismissal is
`review_dismissed`. Webhooks carry the same fields.

### Waiting without polling

`GET .../events/stream` sends the same events as Server-Sent Events,
each with its cursor as the message `id`, so a client that reconnects
with `Last-Event-ID` (as `EventSource` does on its own) resumes exactly
after the last event it saw. It wakes as the long poll does: the stream
asks the repository's Durable Object to hold a read until an event is
appended (at most 25 seconds, the object's own limit), and the object
wakes every held read in the same call that stores an event. No storage
is polled. When a heartbeat is due before the read returns, the Worker
writes `: heartbeat` and goes on waiting on the same read rather than
making a new one.

`GET /api/events` (and `/api/events/stream`) is one feed across
repositories. It follows a bounded list, at most 20: the repositories
`repos=` names, else a fine-grained token's own list, else the
caller's own repositories (a caller with more names those it wants). A
per-user index of every event would cost a write per event per reader;
holding one read per followed repository costs nothing until something
happens, and 20 held reads is still a small Worker. Its cursor is each
repository's position, by generation, so a rename or transfer keeps it
and a repository made again under the name starts afresh.

Access is decided as for the JSON API: the caller is resolved once
(`callerOf`, with the token's route table, which lets a restricted token
read the cross-repository feed because its list already narrows it),
and each repository is checked with `resolveRole` and `effectiveRole`,
which hold the token's repository list. A stream checks again before it
writes anything: it reads the caller's credentials again and resolves
the repository's role again, so a deleted or revoked token, an ended
session or a collaborator removed stops the events at once. A
repository's own stream then ends with `event: close` (reason
`access`); a cross-repository stream drops that repository and goes on
with the rest. A repository named in `repos=` that the caller cannot
read is refused as missing, so the feed tells nobody it exists.

The bounds: a stream closes after 5 minutes with `event: close` (reason
`lifetime`) and the client reconnects; a heartbeat goes out after 15
seconds without a write, which also notices a client that went away
(the write fails and the stream ends); a user holds at most 10 streams
at once, across all their tokens and sessions. The cap is a lease per
stream in the catalog, given back when the stream ends and expiring on
its own a minute after the stream's lifetime if a Worker dies holding
it; past the cap the answer is 429 with `Retry-After`. Streams need a
signed-in caller, whose user the cap counts; anonymous readers of a
public repository use the long poll. Requests stay under the rate
limits as any other: a stream is one request however long it lasts.

## CI

A repository opts in with `.ore/ci.json` at the root of a commit:

```json
{
  "on": { "branches": ["main", "release/*"], "tags": ["stable/*"] },
  "steps": [
    { "name": "install", "run": "npm ci", "cache": ["package-lock.json"] },
    { "name": "test", "run": "npm test", "timeoutMinutes": 20 },
    { "name": "build", "run": "npm run build", "outputs": ["dist"] },
    {
      "name": "deploy",
      "run": "npx wrangler deploy",
      "on": { "branches": ["main"] },
      "secrets": ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"]
    }
  ]
}
```

A step's own `on` narrows where it runs (the deploy above runs on `main`
only; elsewhere the run skips it). `secrets` names repository secrets the
step receives as environment variables. `"fresh": true` starts a step from
a clean checkout instead of the previous step's workspace, for steps that
need nothing an earlier step built. `needs` lists earlier steps a step
waits for, and it starts from the first one's workspace; steps whose needs
are done run at the same time (at most three per run). Without `needs`, a
step waits for the step before it. ore's own pipeline runs `check` and
`e2e` side by side after `install`, then the test suite in three shards,
then `deploy` (docs/development.md, "ore on ore"). `outputs`
names files a step keeps once it passes (see "CI outputs" below),
`reports` JUnit XML files it keeps whatever its outcome ("CI test
reports"), and
`matrix` runs a step once per combination of values ("CI matrix").

1. The push queue's consumer records a push, then reads `.ore/ci.json` at
   each commit a branch or tag now points at. The file at that commit
   decides, so a branch carries its own pipeline. `on` uses the
   branch-rule pattern syntax (a name, `prefix/*` or `*`); without it every
   branch runs and no tag does. Deletes start nothing.
2. ore validates the file (unknown fields are errors) and asks `ore-ci`,
   over a service binding, to start a run. The run id comes from the
   repository, the commit, the ref kind (branch or tag) and the steps the
   run executes. The same commit pushed to a second branch that runs the
   same steps, or a redelivered queue message, finds the first run.
   Tagging a commit that ran on a branch starts the tag's own run, and so
   does `main` when its steps differ: a commit tested on a topic branch
   still runs its main-only deploy step once `main` points at it.
   At most two runs execute at once (the Workflow's concurrency limit),
   each with at most three steps running together, so they hold at most
   six containers; more runs wait in the Workflows queue. A push that moves a
   branch other than the default branch cancels that branch's runs still
   queued or running for the commits it replaced, unless another branch
   still points at the commit, so a rebased pull request's old runs do
   not hold those two places. The default branch's runs (they deploy) and
   mirror runs are never cancelled this way.
3. `ore-ci` runs the steps in order with `@cloudflare/ci`. Each step is a
   Workflow step whose command runs in a Sandbox container, starting from
   the workspace the previous step left. A step with `cache` inputs reuses
   an earlier snapshot when those files are unchanged and skips its
   command. Snapshots go to ore-ci's R2 bucket over R2's S3 API when the
   optional R2 API token is set (the container transfers them directly,
   in parallel parts), and through the bucket binding otherwise
   (`ci/src/sandbox.ts`). A step is retried twice, since the container layer
   occasionally hangs on its own and Workflows sometimes loses an
   attempt (its connection to the Worker resets). A retry repeats only
   what was lost: ore-ci records how each attempt's command ended (exit
   code, output tail and, for a pass, its workspace snapshot), and a
   later attempt of the same step replays that record in seconds instead
   of running the command again, so a command runs once whether it
   passes or fails. Steps with outputs, test reports, secrets or
   source-control credentials keep no records and may run up to three
   times, so steps must be safe to repeat.
4. Containers clone the commit with a one-hour, read-only Artifacts token.
   A step receives only the secrets it names, and only in a run for a ref
   that a branch or tag rule restricts to admins (`requiredRole: "admin"`).
   A pipeline runs whatever code the commit holds, so anyone who can push
   to a ref could make a step reveal its secrets; on an admin-only ref,
   those people are the admins who manage the secrets anyway. A commit
   already on a branch or tag when a rule first restricts it to admins
   may be any writer's, so it is held back: its runs at that ref get no
   secrets until an admin puts another commit there (not when the last
   recorded push of it was by someone who is an admin when the rule is
   saved). At most 2,000 commits are held; rules that would hold more are
   refused until some of those refs are deleted or pushed by an admin. A
   run for another ref whose steps name secrets is not started, and says
   why.
   Secrets are sealed with AES-256-GCM at rest in the catalog and again in
   the run's parameters, and opened by ore-ci only when the steps run; the
   values ore-ci reports in step logs are redacted.
5. `ore-ci` records each step's start, outcome and the tail of its output
   (stdout and stderr together; a step prints at most its last 250 KB) in
   R2, which the API serves. While a step runs, its sandbox copies the last
   64 KB of its output every 10 seconds (read out of the container and
   written through the bucket binding, as outputs are), and the run's page
   links it as "Output so far". A step that names secrets, or holds
   source-control credentials, has none: @cloudflare/ci redacts secrets
   only from what it reports when a step ends. Any presigned signature
   that reaches a step's output (one the command printed itself) is cut
   when the log is served. A run that could not
   start (an invalid file, `ore-ci` unreachable) is still recorded, with
   the reason.
6. When a run ends, `ore-ci` tells ore at once through ore's `CiCallback`
   entrypoint, a service binding that is not a route. Just before, it
   records the result with the run, so ore-ci answers it as the run's
   status while the Workflow is still finishing. ore checks the run is
   one the repository recorded, then puts an `ore/ci` check event on
   the repository's outbox: webhooks hear of it, and the queue consumer
   retries the waiting auto-merges whose head the check was on (as it
   does for any finished check) instead of leaving them to the next
   minute's sweep, which still catches a report that was lost.

### Without ore-ci

ore-ci is optional: an install on someone's own Cloudflare account may
run ore without it, with no `CI` service binding. Every reader of the
binding goes through `ciBinding`/`ciEnabled` (`src/ci/client.ts`), and
with none:

- a push records no CI run (not a failed one), cancels none, records no
  schedules and mirrors nowhere; the cron starts no schedules, queued
  runs or pull mirrors;
- the CI routes (runs, bisects, CI secrets, environments, deployments,
  merge previews) and setting a push or pull mirror or syncing one answer
  409 `ci_disabled`; reading or removing a mirror still works;
- the repository's JSON says `ci: false`, so the web UI hides the CI tab,
  merge previews, CI secrets and the mirror form, and a CI page opened
  by its address says "CI is not set up on this install";
- the status page leaves out its CI part;
- a branch rule cannot require `ore/ci` (409 `ci_disabled`), and the
  merge queue lands each merge commit it makes once nothing else blocks
  it, untested, as it does for a pipeline with nothing to run. A rule
  kept from when ore-ci was bound still requires `ore/ci`: required checks
  are never skipped, so its pull requests stay blocked, with a blocker
  that says an admin removes the requirement.

ore-ci being bound but unreachable is not this: runs are then recorded
as not started, as above.

### CI queue

ore-ci runs every tenant's runs in one small pool, so each user has a
share of it: two runs in ore-ci at once (`MAX_ACTIVE_CI_RUNS_PER_OWNER`),
queued there or running. Every run ore starts counts, a pipeline's, a
mirror's, a pull mirror's or a re-run's. A run that finds its user's
places taken is not refused: it waits in the user's CI queue, shown in the
run history as `queued` with a `queued` id and no run id yet, and starts
on its own when a place comes free, oldest first. At most 20 wait
(`MAX_QUEUED_CI_RUNS_PER_USER`); one more is recorded as not started,
saying so. A writer cancels a queued run like any run (its `queued` id in
place of the run id, or Cancel on the CI page); a push that supersedes
it takes it out too. Either way it shows as `cancelled` and never reaches
ore-ci. The same start twice (a redelivered push, a pull
mirror's next hour while the last still waits) waits once.

The share is a user's, not a repository owner's: a user's own
repositories and every organisation they created share one pool (an
agent's runs are its owner's). An organisation with several admins is
charged to its creator (`createdBy`), for good: making organisations
gains no places, handing one over does not move its runs to another
user, and no admin can charge someone else for it by making them admin
and leaving. A creator who has left an organisation is still charged for
it.

When its turn comes a queued run is started again from what was asked
for, as if asked for then: the pipeline at its commit, the environments'
rules, the secrets and the mirror's settings are read afresh, so a run
whose environment has since gained a reviewer waits for approval, and a
mirror removed meanwhile copies nothing. Its record takes the queued
one's place.

The user's share and queue are one catalog value, changed under its
version: two starts at once cannot both take the last place, and two
drains cannot start the same queued run. What frees a place drains the
queue at once: the run's end (ore-ci's callback), a cancel, or a start
that ended without a run. Nothing is lost when one of those is: every
start first marks its user, and each minute the scheduled handler drains
every marked user's queue, asking ore-ci which of their runs have
finished, so a run whose callback was lost, or that died, gives its place
up within a minute, and one ore-ci never answers for after two days. The
sweep removes a mark only once the user's queue is empty and the mark is
older than any start takes, under the version it read. A start that
stops half way holds its place for five minutes; its queued run is then
started again, and ore-ci answers a second start of the same run with
the first. `specs/ciqueue.spock` checks that the cap holds and that a
queued run always starts, even when callbacks are lost.

### CI matrix

```json
{ "name": "test", "run": "npm test", "matrix": { "node": ["20", "22"] } }
```

A step with `matrix` (up to three keys, eight combinations) becomes one
step per combination when ore reads the file, so ore-ci runs ordinary
steps. Each is named for its values (`test-20`, `test-22`; a character a
step name cannot hold becomes `_`, so `3.12` names `test-3_12`) and gets
each value as `MATRIX_<KEY>` in its environment (`MATRIX_NODE=20`).
Variants start from the same workspace (the step's `needs`, the step
before it, or a clean checkout when there is neither) and run three at a
time, the run's limit: from the fourth on, each also waits for the
variant three before it. So a matrix of three or more takes all of a
run's parallel steps, and a step that would run beside it is refused,
saying so. The matrix is
expanded for each run after the ref's `on` filters chose its steps. The
values are exported at the start of the command rather than set as the
runner's environment, whose values are redacted from logs.
A step that `needs` the matrix step, or comes right after it without
`needs`, waits for every variant and starts from the first one's
workspace. Variants keep the step's `on`, `secrets`, `outputs` and
timeout, and the expanded pipeline still has at most 20 steps.

### CI inputs

```json
{
  "inputs": {
    "target": {
      "description": "Where to",
      "options": ["staging", "production"]
    },
    "note": { "default": "none" }
  }
}
```

`inputs` declares up to five values a run started by hand may set: from
the CI page's form (a choice for an input with options, text otherwise,
each starting at its default; only fields you change are sent, so an
untouched form runs with the picked ref's own defaults) or `POST /api/repos/:owner/:name/ci/runs`
with `{ ref, inputs: { target: "production" } }`. Every step gets each
input as `INPUT_<NAME>` (`INPUT_TARGET=production`), beside a matrix
step's `MATRIX_*`. Runs not started by hand (pushes, schedules, merge
queues) get the defaults: an input's `default`, else its first option,
else empty. A value is at most 100 letters, digits or `._/:@+=,-` (it is
exported in single quotes, so nothing in it reaches the shell), and must
be one of the input's options when it has them. An input the ref's
pipeline does not declare, or a value it does not take, is refused (422)
and nothing is recorded. A run whose values differ from the defaults is
its own run, even for a commit that ran (the run's identity includes a
hash of them), and its record lists them. Starting a run needs write
access, as before; the form reads the default branch's inputs
(`GET /api/repos/:owner/:name/ci/inputs?ref=`). Only an admin may set
values that differ from the defaults when a step of the run uses
secrets: those runs are on refs only admins may push to, and an input
must not let a writer steer a step that holds them.

### Deployment environments

```json
{
  "name": "deploy",
  "run": "npx wrangler deploy",
  "environment": "production",
  "secrets": ["CLOUDFLARE_API_TOKEN"]
}
```

A step's `environment` names where it deploys. Admins set an
environment up on the repository's Environments page (or
`PUT /api/repos/:owner/:name/environments/:environment`), with up to
ten per repository:

- **refs**: which refs may deploy there: branch patterns (`main`,
  `release/*`) and tag patterns written `tags/<pattern>` (`tags/*`). A
  run on any other ref is not started, and its record says why. Empty:
  any ref.
- **reviewers**: up to six people who approve a run before it deploys.
  A run with a step for such an environment is held (`waiting` in the run
  list, nothing sent to ore-ci) until one reviewer of each such
  environment approves it; it then starts as the person who started it,
  with the same inputs, in the waiting entry's place. One rejection
  rejects the whole run. With **preventSelfReview**, whoever started the
  run may not approve it. A reviewer approves only while the repository
  grants them a role (reader at least; reading a public repository is
  not enough), and an approval counts only while its reviewer keeps that
  role, is not suspended or held back by two-factor, and has revoked no
  tokens since. The run starts only while whoever started it still can
  write (and has not been suspended or revoked their tokens since), and
  with an admin's say over its inputs only while they are still an
  admin; otherwise it is not started, and its entries say why.
- **secrets**: values its steps receive in place of repository secrets of
  the same name (up to 20, sealed like repository secrets, under a key
  bound to the environment). A repository secret goes only to runs for
  refs a rule restricts to admins; an environment's secret goes there
  too, and also to any run its reviewers approved, on any ref the
  environment takes: the reviewer decides, for that commit, that its code
  may have them. Without reviewers, an environment's secrets follow the
  repository's rule.

ore sends ore-ci each secret under `<environment>/<NAME>` for a step
with an environment, so two steps deploying to staging and production
each get their own `DEPLOY_TOKEN` from one run.

Every attempt to deploy is in the deployment history (`GET …/deployments`),
one entry per environment: `waiting`, `approved`, `rejected`, `started`,
then `success` or `failure` from ore-ci's callback (or the run's status,
when the callback has not come), or `error` when the run did not start
(a ref the environment does not take, secrets the ref may not have, or
CI unreachable). A run its secrets would refuse is refused before it asks
anyone. At most ten runs wait for approval at once; waiting entries are
never trimmed from the history, so a run's group stays whole. A reviewer
may approve a run whose start failed again, which starts it again, and an
admin may reject any waiting run (one whose environment or reviewers
went). Read-only tokens can't approve or reject. Approvals and
environment changes go to the audit log.

Only branches and tags deploy: a fork pull request's copied head
(`refs/pull/<n>/head`) never runs a step with an environment, whoever
starts it. A run that deployed is not re-run (ore-ci would replay its
sealed secrets without asking anyone): a new run deploys again, with the
environment's rules and reviewers. A step may name an environment nobody
set up: it has no rules and no secrets, and its deployments are still
recorded. Merge queue and scheduled runs leave environment steps out, as
they leave out steps with secrets.

### Scheduled CI runs

```json
{ "on": { "branches": ["main"], "schedule": ["17 3 * * *", "0 9 * * 1"] } }
```

`on.schedule` lists up to five cron schedules (minute, hour, day of the
month, month, day of the week; in UTC; `*`, numbers, ranges, steps and
lists, Sunday as 0 or 7, no names; the day fields combine as in Vixie
cron). A schedule may fire at most every five minutes, and the same
schedule spelled two ways is refused. When one fires, the default
branch's head runs with trigger `schedule`, whether or not that commit
ran before, so a nightly build of an unchanged branch still runs (the
run's identity includes a hash of the schedule and the minute). Like a
merge queue's run it leaves out the steps that name secrets or hold
source-control credentials: a pipeline's schedule tests, and never
deploys or publishes on its own. Nor does it change the commit's `ore/ci`
check or the status a branch shows: those stay the push's. Its result is
in the repository's run history.

A step may have a schedule of its own instead, for work that needs
credentials but no push, such as an hourly health check or a monthly
restore drill:

```json
{
  "name": "latency",
  "run": "node scripts/latency-check.mjs",
  "on": { "schedule": ["41 * * * *"] },
  "secrets": ["ANALYTICS_API_TOKEN"],
  "needs": ["install"]
}
```

Such a step never runs for a push. When its schedule fires, the run holds
that step and every step it needs, directly or through others, and those
keep their secrets: the run is of the default branch's head, which a push
to that branch runs with secrets too, and the usual rule still decides
whether the branch's runs receive them (secrets go only to refs a rule
restricts to admins). A step's schedule may not also name branches or
tags, and a release step has none. The pipeline's schedules and its
steps' together are at most five; one written in both places runs both
sets of steps in one run. Every schedule due in a minute starts its own
run, and the run records its schedule, so a re-run runs the same steps.

The schedules that count are those of the pipeline on the default
branch, recorded when that branch is pushed (src/ci/schedule.ts): a
site-wide list names each repository with schedules (at most 200, the
most its one catalog value holds), and the Worker's minute cron starts
what is due, up to 25 runs a minute. When the list is full, the push's
run history says the schedules were not recorded. The pipeline is read
again from the commit when a schedule fires, so one removed since runs
nothing. A run's `by` is whoever last pushed the default branch.
Changing the default branch takes effect with the next push to it; until
then the old branch's schedules run the new branch's head, if its
pipeline lists them. Archived repositories keep their schedules but run
nothing until unarchived; deleting a repository takes it off the list.
A minute the cron misses (a failed invocation) is not caught up.

### CI outputs

A step's `outputs` lists up to ten paths in the workspace (`dist`,
`coverage/*.json`: relative, of letters, digits, `.`, `_`, `-`, `/`,
and `*`, which globs). Once the step's command passes, the Sandbox packs
them into one `.tar.gz` in a spool directory of the container's own.
When the command's process has exited, the sandbox's Durable Object
streams the archive out of the container (the Sandbox SDK's file stream)
and into `ore-ci`'s R2 bucket through its binding, checking the size
before and after (`ci/src/uploads.ts`). The container gets no R2
credential and no upload URL, so it can write nothing to the bucket, and
ore-ci needs no R2 API token for it. When the step's pass is recorded,
ore-ci pins the object it uploaded by its etag, so anything written to
the key later (by an attempt Workflows lost whose sandbox was still
finishing) is never served. When the step ends ore-ci also deletes the
step's live tail, and any output or report object over its limit.
Packing and uploading get ten minutes of their own beyond
`timeoutMinutes`. A path that matches nothing, an archive over 250 MB
packed or an upload that fails three times fails the step, saying why at
the end of its log.

The run's page offers each step's outputs as a download
(`<name>-<step>-<commit>.tar.gz`), with the same access as the code.
They are kept with the run's other records, 14 days, under
`runs/<run id>/outputs/`. Only the current attempt's count: an output
from before a restart shows again only once that step passes again.
A step with `outputs` cannot have `cache`, since a cache hit runs
nothing and would keep nothing, nor `secrets`: anyone who can read the
repository downloads its outputs, and nothing in them is redacted. A
path segment that starts with `.` cannot glob (`.*` would match `..`).

### CI test reports

A step's `reports` lists up to ten paths of JUnit XML files, in the same
form as `outputs` (`junit.xml`, `test-results/*.xml`):

```json
{
  "name": "test",
  "run": "npx vitest run --reporter=junit --outputFile=junit.xml",
  "reports": ["junit.xml"]
}
```

After the step's command ends, passed or failed, the Sandbox packs the
files that exist into one `.tar.gz`, and the sandbox uploads it through
the bucket binding, like outputs. The command itself stops at
`timeoutMinutes` (its whole process group), and packing and uploading
get two minutes after that, so a hung test run still keeps the reports
it wrote. None of this changes the step's outcome: no
report written, an archive over 2 MB packed or a failed upload is a line
at the end of its log. ore-ci pins the upload by its etag when the step
finishes, and only an upload no larger than 2 MB, so only what that
step wrote is read. A step's command runs as a script in a new shell,
which inherits the exported matrix and input values but not the spool's
path.

The run's page links the step's test results: ore unpacks the archive
(at most 16 MB unpacked, 200 files), reads each file's `<testcase>`
elements and shows how many passed, failed, errored and were skipped,
then each case that failed or errored (the first 50) with its message
(the first 500 characters) and output (the first 4,000). Any JUnit producer works:
vitest, jest-junit, pytest `--junitxml`, `go-junit-report`, Gradle and
Maven. A file that is not XML is named and skipped. The summary has the
code's access, and like outputs a step with `reports` cannot have
`secrets`.

### CI for agents

A run's API answers what an agent (or a person) fixing a failure needs,
with the same read access as the code (docs/api.md, the CI rows):

- **Logs a page at a time.** A step's log takes `?lines=` and `?start=`:
  lines from the start, or back from the end with a negative `start`
  (the default is the last 200), each line cut to 2,000 characters and a
  page to 64 KiB, with the log's line count in `x-ore-log-lines`. A
  running step's output so far pages the same way. The log is the tail
  ore-ci keeps (about 28 KB of stdout and of stderr once a step ends,
  64 KB while it runs), not the whole output.
- **Masked as the page is.** Logs come from the one route the run's page
  links, redacted the same way: @cloudflare/ci replaces the values of a
  step's own secrets with `[REDACTED]` before ore-ci stores its output,
  and ore-ci cuts any presigned signature. That misses a value one step
  leaves in the workspace for a later step to print. So for a run that
  received secrets, ore also masks every secret the repository and its
  environments hold now, in the log (before it is paged, so a page
  boundary never splits a value out of the mask), the run's and steps'
  failure messages, its test reports and its failed cases. A value
  changed since the run is no longer known to ore; ore-ci's masking at
  the time covers a step's own.
- **Failed cases.** `GET .../ci/runs/:id/failures` reads every step's
  `reports` and lists the cases that failed or errored across them (at
  most 50), each with its step, name, file (the report's `file`, or its
  class when that is plainly a path to a source file), message and the
  first 15 lines of its stack.
- **A command to run a step locally.** Each step of a run has
  `reproduce`: the commit, the runner image and Node.js version, the
  step's environment (matrix values and inputs), the names of the secrets
  it and the steps before it receive (never a value), the earlier steps
  its workspace comes from, and `script`, a POSIX shell script that checks
  out the commit, exports `CI=true` and that environment, stops unless
  each secret is set locally, runs the earlier steps' commands in order
  and then the step's own, from the repository's root. It is worked out
  from `.ore/ci.json` at the run's commit as the run chose its steps (a
  mirror's run has none). A failed step whose command is plainly vitest
  (`vitest` or `npx vitest`, with `run` or not, and only flags such as
  `--reporter`, `--outputFile` and `--shard`) and whose reports name
  failed cases also gets `narrow`: `npx vitest run <file> -t <name>` for
  up to five of them, the name as a literal pattern. `npm test`, or a
  command with a config, project or file filter, gets none. The limits:
  a local shell is not the step's container (other tools and versions,
  not root, no `/workspace`), a cache that hit in CI runs its command
  locally, and the secrets are the caller's to supply.
- **A failure summary.** A run with a failed step has `failure`: the
  run's failure message, the first failed step, its exit code, the first
  line of its log that looks like an error (an exception or `Error:`
  line, `FAIL`, `error TS…`, `npm ERR!`, `fatal:`, `panic:`, a Python
  traceback) with up to three lines after it, its first ten failed cases
  and its `reproduce`, so one call answers what broke and how to run it.
- **Re-running only the failed steps.** `POST .../rerun?failed=true`
  restarts the run as a re-run does, but first marks the recorded passes
  of the current attempt (ore-ci keeps, for a step without outputs,
  reports, secrets or source-control credentials, how its command ended
  and its workspace snapshot; see step 3 above) as belonging to the new
  attempt. The new attempt replays those passes, printing their output
  with a line saying so and handing on their snapshots, instead of
  running their commands, so only the failed steps and the steps after
  them run. Passes over six days old are not carried (snapshots are kept
  seven days), and the answer's `carried` names the steps that were. A
  run that received secrets starts a new run of every step instead, as a
  re-run of it always does (`carried: []`).

### Releases from tags

A step with `"release": true` hands its `outputs` to the tag's release
when a tag's run passes:

```json
{
  "on": { "branches": ["main"], "tags": ["*"] },
  "steps": [
    { "name": "test", "run": "npm test" },
    {
      "name": "build",
      "run": "npm run build",
      "outputs": ["dist"],
      "release": true,
      "on": { "tags": ["*"] }
    }
  ]
}
```

When ore-ci reports the run passed, ore makes the tag's release if it has
none: published, named for the tag, a prerelease when the tag has a `-`
(`v1.2.0-rc.1`), and its notes list the commits back to the nearest one
an earlier release's tag names (at most 50, their subjects as text).
Each release step's outputs become one file,
`<repository>-<step>-<tag>.tar.gz` (a `/` in the tag, or any character a
file name may not hold, becomes `-`), marked as built by CI and stored
like any release file; outputs over 100 MB are refused, and a release
made for files none of which could be attached is removed again.
A release a person made for the tag first keeps its name and notes and
gets the files. A later run of the same tag replaces files a run built,
never one a person uploaded under that name, and a file already attached
from this run is left alone, so a repeated report does nothing twice. A
release step needs `outputs`, cannot have a `matrix`, and needs tag
patterns on the pipeline (and on the step, if the step has its own
`on`). Every tag that still names the run's commit gets its release, so
tagging a commit that already passed (promoting `v1.2.0-rc.1` to
`v1.2.0`) releases the new tag at once from the run it reuses, and a tag
moved to another commit gets nothing from the old run. If attaching fails, a writer can ask
again from the run's page ("Attach outputs to the release") or with
`POST /api/repos/:owner/:name/ci/runs/:id/release`. An archived
repository gets no release.

### CI bisect

When a branch's pipeline passed at one commit and fails at a later one,
a bisect finds the commit that broke it. On the CI page, "Bisect a
failure" takes the branch, the last good commit and the first bad one
(any writer, through the form or
`POST /api/repos/:owner/:name/ci/bisects` with `{ branch, good, bad }`).
The good commit must be an ancestor of the bad one; ore lists the
first-parent line from just after good up to bad (at most 500 commits),
so a merged branch counts as the one merge commit that brought it in.

ore runs the pipeline at the bad commit first (trigger `bisect`, run as
the branch, without secrets, source control or environment steps, like a
merge queue run): if that passes, the failure needs the steps a bisect
leaves out (or was a flake), and the bisect stops saying so. The good
commit is taken as given. Then it runs the middle commit of what is
left: a run that passes moves the good end up to it, one that fails
moves the bad end down, and the next middle commit runs, so 500 commits
take at most ten runs. When one
commit is left it is the culprit, shown with the runs that were tried. A
run that is cancelled or cannot start stops the bisect with the reason,
as does the writer who started it being removed, suspended, no longer
able to write, or having revoked their tokens since (its runs start in
their name), and a writer can stop it at any time. Each run's result advances the
bisect as it finishes, and opening the bisect page advances it too, so a
lost callback only waits until the next look (an archived repository's
bisect does not move). One bisect runs per repository at a time, and the
last ten are kept. A bisect run reports no commit status and is not a
branch's latest run, until a push or another trigger reuses the same run:
then it is that run.

## Mirroring

A repository can copy every push to another git remote, such as a
GitHub copy of a repository that lives on ore. Set a repository secret holding a
token that may push there (for GitHub, a fine-grained token with Contents
and Workflows write on that repository), then the mirror:

```sh
curl -X PUT https://git.wonbyte.dev/api/repos/wonbyte/ore/mirror -H "Authorization: Bearer $ORE_TOKEN" -H 'content-type: application/json' -d '{"url":"https://github.com/wonbyte/ore.git","tokenSecret":"GITHUB_MIRROR_TOKEN"}'
```

After each batch of pushes, ore starts a mirror run in ore-ci (listed
with the other runs, trigger `mirror`). Its single step is a command ore
writes, not code from the repository: it clones the repository from
Artifacts with a one-hour read-only token, pushes every branch and tag
to the mirror, and deletes there the refs the pushes deleted. Nothing is
forced: a branch moves on the mirror only by a fast-forward, a tag is
only created, and a deleted ref is deleted there only while it still
points where it did on ore. A branch or tag that differs on the mirror,
because commits were made there (as when the same remote is also this
repository's pull mirror), is left as it is: the other refs are still
copied, the push's rejections are in the run's log, and the run fails
saying refs were left, until the two are brought together. Refs that
exist only on the mirror, such as a bot's branches, are left alone.
Because no repository code runs, the mirror token reaches mirror runs for
any branch, unlike CI secrets. Pushing to GitHub's `main` this way also
starts GitHub's own workflows there.

The mirror copies with the authority of the admin who set it, so it runs
only while they could set it again: they still exist, are not suspended,
are still an admin of the repository, and have not revoked their tokens
(a revoke-all, or a suspension) since they set it. Otherwise each push
records a mirror run that did not start, saying why, until a current
admin sets the mirror again (the same `PUT`), which makes it theirs.

Mirror and pull-mirror runs take a place in their user's share of CI,
like any other run, and wait in the user's CI queue when it has none
free (see "CI queue" above).

## Pull mirrors

The other way round: a repository can follow another git remote, for a
project whose commits still land elsewhere. An admin sets the remote's
HTTPS URL, with a repository secret holding a token for a private one;
`issues` also brings a github.com remote's issues and pull requests up
to date, once a first GitHub import into the repository has finished:

```sh
curl -X PUT https://git.wonbyte.dev/api/repos/wonbyte/ember/pull-mirror -H "Authorization: Bearer $ORE_TOKEN" -H 'content-type: application/json' -d '{"url":"https://github.com/wonbyte/ember.git","issues":true}'
```

Each hour, at a minute of the repository's own, ore starts a run in
ore-ci (trigger `pull-mirror`; `POST .../pull-mirror/sync` starts one
now). Its single step is a command ore writes: it clones the remote and
pushes its branches and tags to the repository through ore's own git
endpoint, never forced. The push is checked and recorded like any other,
so it starts the repository's pipeline, its push mirror and its
webhooks. A branch that was moved on ore is refused, and the run fails
naming it, rather than ore's commits being overwritten; refs that exist
only on ore are left alone. The run pushes with a token minted for it:
the token of the admin who set the pull mirror, at most admin scope,
for one hour (listed in their tokens as "pull mirror (CI run)", and
removed once expired when the next run mints its own). The runs go on
only while that admin could set the pull mirror again: they still exist,
are not suspended, are still an admin of the repository, and have not
revoked their tokens since they set it. Otherwise each hour records a run
that did not start, saying why, and nothing is fetched, until a current
admin sets the pull mirror again. The run's token is of the lineage of
the token that set the mirror, so a revoke-all ends it at once too. A
sync by hand runs as the admin who asks, with a token minted in their
own account.

## Releases

A release names a tag, with notes (Markdown) and attached files. Writers
make one from the Releases page (linked from the repository's page) or
the API. If the tag does not exist yet, the release creates it at a
target branch or commit, through the same push rules as any tag, once
the release is recorded; if the tag is refused, so is the release. A
release saved as a draft is shown only to writers until it is published,
and a draft's new tag is created only when it is published (the draft
shows its `target` until then). A pipeline can make a tag's release and
attach what it built (see "Releases from tags"). Files are uploaded through the API (raw
bytes with a Content-Length, up to 100 MB, streamed into the R2 bucket
that holds Git LFS objects) or from the release page (up to 25 MiB).
Uploading a file under a name already used replaces it once the new one
is stored. They download from
`/api/repos/<owner>/<name>/releases/<id>/assets/<file>` for anyone who
can read the repository; only a published release's files in a public
repository may be kept by shared caches, for a minute. Deleting a
release deletes its files but keeps its tag. Deleting the repository
purges every file with its LFS objects.

## Packages

ore is an npm registry at `/api/npm/` (src/api/npm.ts) for packages named
`@<owner>/<name>`: an owner's scope is theirs alone, and unscoped names
are not served. Each package is linked to one of the owner's
repositories and takes its access: anyone who can read the repository
installs (a public repository's packages install without a token), and
its writers publish. The first publish links it, to the repository its
package.json `repository` names (an address on this ore, or
`owner/name`), else to the owner's repository named like the package;
it must be the scope owner's, and the publisher must be able to write
to it. If that repository is deleted, its packages stop answering and
the name is free for another.

A project points npm at ore for the scope in its `.npmrc`:

```
@alice:registry=https://git.wonbyte.dev/api/npm/
//git.wonbyte.dev/api/npm/:_authToken=${ORE_TOKEN}
```

then `npm install @alice/tools` and `npm publish` work as usual, as do
`npm dist-tag` and `npm whoami`. A publish carries one version and its
tarball (up to 20 MB); the version must be semver and new, since a
published version is never replaced, and its tarball must match the
integrity its manifest states. ore records the tarball's SHA-1 and
SHA-512, keeps it in the LFS bucket under the repository, and serves it
as a download. Up to 200 versions per package and 50 packages per
repository; manifests are kept without their readme (up to 64 KiB each),
and the latest version's readme is shown with the package. The
repository's Packages tab lists its packages, their versions and tags,
and how to install them.

## Container images

ore is a container registry (src/oci/registry.ts): the OCI Distribution
API at `/v2/`, which `docker`, `podman`, `buildx`, `crane` and `oras`
speak. An image is named after the repository it belongs to,
`git.wonbyte.dev/<owner>/<repo>`, or a path below it,
`git.wonbyte.dev/<owner>/<repo>/<image>` (up to 20 images per repository),
and takes that repository's access as git does: anyone who can read it
pulls (a public repository's images pull without signing in), its writers
push and delete. Deploy keys are SSH keys, so they do not reach images.
`docker login git.wonbyte.dev` takes a token as the password; `/v2/`
answers only for working credentials. Registry names are lowercase, so a
repository whose name has capitals has no images.

Blobs (layers and configs) are kept in the LFS bucket under the
repository, by digest, shared by its images; a blob the repository has
is mounted rather than uploaded again. An upload comes in one request or
in chunks, each where the last ended: ore cuts the bytes into 8 MiB parts
of an R2 multipart upload, keeps the remainder aside until more come, and
at the end writes the whole blob to its digest's key, which R2 refuses
unless its SHA-256 is that digest. An unfinished upload is forgotten
after a day: a repository has at most 100 unfinished, and each new one
sweeps the expired away. Chunks go one at a time: a request sending to an
upload another is still sending to is refused with 409. A request carries at most what the zone's plan lets a Worker
take (100 MB on Pro), so a larger layer needs a client that uploads it in
chunks. Manifests (image manifests and indexes, OCI or Docker, up to
4 MiB) are kept per image: everything one names must have been pushed
first. Up to 500 manifests and 500 tags per image; deleting a tag keeps
its manifest, and deleting a manifest by digest takes its tags. Blobs
and manifests' bytes stay until the repository is deleted. A repository
keeps at most 100 GiB of them (`MAX_OCI_REPO_BYTES`), counted in its
Durable Object as they are written (bytes stored before the count began
are not in it); past that, an upload is refused with `DENIED` (403), as
soon as its bytes would not fit. Names are at
most 255 characters, the path below the repository at most 128; a blob
is at most 5 GiB less 1 MiB, what R2 writes in one put. The repository's Packages tab
lists its images, their tags and the pull command.

## Static sites

A public repository can serve a folder of one branch as a website
(src/sites/serve.ts), at `https://<owner>.wonbyte.dev/<repo>/`; a
repository named `<owner>.wonbyte.dev` is served at that host's root. Its
admins choose the branch and the folder (the root or `docs/`) in the
repository's settings, or with `PUT /api/repos/:owner/:name/site`. There
is no build step: the files are served as the branch holds them now, so
a push shows within a minute (pages are cached for 60 seconds, and
revalidated by the file's blob id). A directory serves its `index.html`,
reached with a trailing `/` (ore redirects to it, so relative links
resolve inside the directory); a missing page serves the folder's
`404.html`, with status 404. Content types come from the file's
extension; symlinks and submodules are not followed. A private
repository's site is not served until it is public again, and a renamed
repository's old address redirects to the new one. A repository's own
site wins over a root site's folder of the same name.

A site host is answered before anything else: none of ore's routes (the
API, git, the web UI) answer there, and a request's cookies and
credentials are never read. Sites share ore's registrable domain, so ore
keeps nothing a page there could reach: its cookies are `__Host-` (no
other host can set or widen them), a session authorizes only reads of
the API, every write needs a CSRF token or ore's own origin, and ore
sends no CORS headers. An owner whose name is not one DNS label (it
holds `.` or `_`), or is one the domain keeps for its other services
(`www`, `git`, `db`, `docs`, `ssh`, `mail`, `api`, `status`), has no
site host; such a host, like any other of the domain, answers 404 and
never ore's own routes. Site requests have their own per-address rate
counter, apart from ore's. Sites are off unless `SITES_DOMAIN` is set; production serves
them behind a proxied wildcard DNS record and the `*.wonbyte.dev/*`
route (docs/runbook.md, "Static sites").

## Webhooks

A repository's admins can add up to 10 webhooks (on its settings page or
through the API). A webhook names an https URL and the events it wants:
`push`, `issues`, `pull_request` and `check`. Once the queue consumer
has settled an event (for a push, recorded it in the repository's
history), it POSTs JSON to each active webhook that asked for that kind
of event. The JSON holds `event`, `repository`, `by` and `at`, plus the
event's own fields: the ref and commit ids for a push, the action and
the issue or pull request (number, title, state, author, url, and for a
review its verdict, `review`), or the check (and for `ore/ci` its
`run`). The headers are `X-Ore-Event`, a unique `X-Ore-Delivery`, and,
for a webhook with a secret, `X-Ore-Signature-256`: `sha256=` and the
hex HMAC-SHA-256 of the body under the secret. The secret is sealed at
rest like a CI secret and never shown again.

Delivery is at most once. A request that gets no answer in 10 seconds,
or answers outside 2xx, is recorded as failed and not retried; so is a
signed one whose secret no longer opens (set it again after changing
`CI_SECRETS_KEY`). Redirects are not followed. A queue batch spends at
most about 30 seconds on deliveries, and records the ones it had no time
to start as not sent, so a slow endpoint cannot hold up pushes, CI and
notifications. An issue's or pull request's title, state and author are
read at delivery, so they are the current ones. Each webhook keeps its
latest 20 deliveries, and a Ping delivers a `ping` event at once to test
the endpoint. A webhook delivers for the admin who last saved it (created
or changed it): once they are no longer an admin of the repository, are
suspended, or have revoked their tokens since, its deliveries are
recorded as not sent, saying why, until a current admin saves it again
(a `PATCH` with no changes will do). URLs must name a host by its DNS name: IP addresses,
single-label names, local suffixes and ore's own host are refused. The
check is on the name; reaching private addresses is left to the Workers
runtime, which sends requests to the public internet only.

## SSH keys

A user adds the public keys they will use over SSH on their settings
page or with `POST /api/user/keys`: one line of a `.pub` file. ore accepts
Ed25519, ECDSA (P-256, P-384, P-521), security keys (`sk-ssh-ed25519`,
`sk-ecdsa-sha2-nistp256`) and RSA of 2048 bits or more; DSA and private
keys are refused. Each key shows its fingerprint as `ssh-keygen -lf`
prints it (`SHA256:...`). A key belongs to one user at a time; up to 50
per user. Adding or deleting a key takes an admin-scoped token, as
minting a token does. An operator's revoke-all
(`POST /admin/users/:login/tokens` with `revokeExisting`) deletes the
user's keys along with their tokens.

### Deploy keys

A deploy key is an SSH key for one repository: a server that deploys it,
or a CI box that mirrors it, fetches with it, and pushes too if the key
allows writes, without anyone's own key (src/api/deploykeys.ts). A
repository's admins add them in Settings or with
`POST /api/repos/:owner/:name/keys` (`{ key, title?, write? }`), with an
admin-scoped token as for their own keys; up to 50 per repository. A
key is held once: a user's key cannot be a deploy key, nor one
repository's deploy key another's, since the gateway must know from the
key alone what it opens. Adding and deleting one is in an
organisation's audit log.

Over the SSH gateway, a deploy key acts for the admin who added it, but
only on its repository: any other, even a public one, answers as if it
did not exist, and the gateway's credential still opens no API. Its
access is read, or write for a key that pushes, and never more than the
admin still has there, so it never acts as an admin (it cannot bypass
branch rules). Pushes it makes are recorded as that admin's. It stops
when the admin's account is deleted or suspended, or their tokens are
revoked, or they lose access to the repository; the list then shows it
as inactive, and since it still holds its key, it is deleted before
that key is added again. A rename keeps it; after a
transfer it works while its admin still has access there. Deleting the
repository frees it. A deploy key verifies no commits:
only a user's own keys do.

## Verified commits

A user's SSH keys also verify the commits they sign with them (git's SSH
signatures: `git config gpg.format ssh`, `git config user.signingkey
~/.ssh/id_ed25519.pub`, then `git commit -S` or `commit.gpgsign true`).
A commit is **Verified** when its signature checks out with a key a user
has on ore, a key that still counts (not ended by a revoke-all), and its
committer email is that user's verified address (Settings, Email). Any
other signed commit is **Unverified**, and says why: the signature does
not match the commit, no one on ore has the key, the key is no longer
active (its owner was suspended or revoked their keys), the committer
email is not the key owner's verified address, or it is an OpenPGP or
X.509 signature, which ore does not check. Unsigned commits show
neither. Since adding a public key proves nothing about holding its
private half, only a Verified commit names the key's owner.

ore checks the signature itself (OpenSSH's SSHSIG format, with WebCrypto)
for every key type it accepts for SSH, security keys included (which
must have seen the user present). The Artifacts binding decodes commits
without their signatures, so ore asks storage for the commit object over
git's protocol with its parents as "have", scans the answer's objects
(up to 1 MiB of it) for the one whose SHA-1 is the commit's, and trusts
nothing else. What a commit's
signature says is kept once read (a commit never changes); whose key it
is and whether the address is theirs are looked up each time it is
shown, so a deleted key verifies nothing more. A commit whose object
cannot be read that way is kept as such, and shows neither. A commit's
page reads the signature alongside its changes and waits for it at most
2.5 seconds (a slower read finishes after the answer, for the next
view); the lists of commits show what was read before and read up to 20
more after answering, for the next time.
Commits ore makes itself (web edits, merges, suggestions) are not
signed.

## Status and backups

**Status.** `/status` (and `GET /api/status`, public) shows each part ore
depends on, checked live: the Worker itself, the catalog (stratadb), git
storage (Artifacts), CI (the ore-ci Worker), search (D1) and large files
and packages (R2). Each check is one cheap call with a 5 s limit; a part
is degraded above 2 s and down when the call fails or times out. The
answer is kept 30 s per isolate, so the page costs the parts almost
nothing however often it is loaded, and it says only up, slow or down and
how long each call took: what failed is in the log (`status.check_failed`,
`status.check_timed_out`). Every page's footer links to it (src/status.ts,
src/ui/pages/Status.ts).

**Git snapshots.** Artifacts keeps objects durably, but no earlier state:
a repository deleted by mistake, or history rewritten, would be final. So
ore keeps read-only forks of every ref (src/backup/git.ts):

- `bk--<key>--<YYYYMMDD>` after a repository's first push of a UTC day
  (from the push queue's consumer; a day's later pushes reach the next
  day's snapshot);
- `bk--<key>--del-<YYYYMMDDHHMMSS>` just before its storage is deleted.
  The delete waits up to 20 s for it and is refused (502, try again) while
  it cannot be taken; an error that would only come back (such as
  `MEMORY_LIMIT`) is logged and the delete goes on without one, and a site
  administrator may delete without one with `?snapshot=skip`. The
  snapshot's name stays in the tombstone, so a retried delete waits for
  the same one.

`<key>` is 16 hex digits of a hash of the repository's storage name and
generation, so a repository made again under a deleted one's name has
snapshots of its own, names stay short, and no name says whose snapshot
it is: the description does, as JSON (`{ repo, storage, generation }`).
No repository's storage can have such a name: a repository's is
`<owner>--<name>`, with one run of hyphens. Snapshots are kept 14 days,
deleted repositories' too. Artifacts forks one repository at a time, so
forks ore starts (a user's fork, a restore, the drill's) wait up to 15 s
for a snapshot that holds their source. A site administrator restores a
snapshot as a new, private repository (`POST /api/admin/backups/restore`).

**Restore drill.** A backup no one has restored is a hope. Every day at
03:17 UTC (and at minute 17 of any later hour while the last report is
over a day old, so a missed run is caught up) the minute cron deletes
snapshots past their keep and restores
three (the newest and two at random) into scratch copies, as a real
restore does, checking each against its snapshot: the same refs at the
same commits, HEAD's commit and root tree readable. The copies are
deleted after, and copies a killed drill left are deleted by the next
run once an hour old.
The report is kept in the catalog (`{ore:status}:drill`) for the status
page, which shows backups degraded when the last drill failed or is over
36 hours old; a failure is logged as `backup.drill_failed`.
`POST /api/admin/backups/drill` runs it now, and `?repo=` drills one
repository's snapshots (src/backup/drill.ts). The status page's answer
is checked once per 30 s per isolate, and while one request checks,
others in that isolate get the answer before it.

The catalog has its own backups and drill: stratadb ships every change to
R2 and restores any shard to any point of the last 30 days (stratadb's
runbook, "Backup and restore"). The search index is rebuilt from the
catalog and git (`scripts/reindex-search.mjs`), and LFS objects, packages
and images live in R2.

## SSH gateway

Git over SSH is on in production, at `ssh.wonbyte.dev` on port 22:

```
git clone ssh://git@ssh.wonbyte.dev/<owner>/<name>.git
```

Its host key is `ssh-ed25519
AAAAC3NzaC1lZDI1NTE5AAAAIM7TepswCOSQWvqjpjeD4wTZz7RpcZLbAtN1nF19PePr`
(fingerprint `SHA256:CR4pVr8T5xzfM7UFvlKMiJkcMu+rLdmqcx3v1X12/Zc`): check
it the first time ssh asks. A repository's page offers the SSH address
beside the HTTPS one. A connection travels:

```
git ──ssh──► Spectrum ──TCP──► Worker connect() ──► SshGateway Durable Object
                                                     └─► container: ore-ssh (ssh/)
                                                           └─HTTPS─► ore's smart HTTP, as the key's owner
```

`ore-ssh` is a small Go SSH server (golang.org/x/crypto/ssh). Once a
client has proved it holds a key (its signature verified; a key merely
offered is not looked up, since ore counts the lookup against the key
owner's rate limit) it asks ore whose it is (`GET /api/ssh-gateway/whoami`),
then replays git over ore's own smart HTTP endpoints, so every rule
(roles, branch rules, the push inspection) applies exactly as over
HTTPS. A key acts with write scope, never admin. The gateway holds no
token: each request it makes carries `Authorization: OreSSH
<key digest>.<time>.<HMAC>`, signed with a secret it shares with the
Worker, for one method, path and query, valid five minutes. Fetches use
git protocol version 2, current git's default (`git config --global
protocol.version 2` on older clients); a shell gets a greeting naming the
user and exits. Git LFS does not run over SSH: an LFS repository keeps
an HTTPS remote (or `lfs.url`) with a token for its objects. A silent
connection is dropped after 10 seconds before authenticating, and after
5 minutes idle. A connection may have at most 4 sessions open at once
(git uses one), since each can buffer up to 16 MiB of a request.

It stays shut unless all of these are in place (production has them);
until then the Worker's connect handler closes every connection and
refuses every `OreSSH` credential:

1. The var `SSH_GATEWAY` set to `on` (and `SSH_HOST`, the host that
   clone addresses name), and the secrets
   `SSH_GATEWAY_SECRET` (32 or more random characters) and `SSH_HOST_KEY`
   (`ssh-keygen -t ed25519 -N '' -f host_key`, the private key file's
   contents). In production both secrets are set on the Worker itself,
   not among the deploy step's CI secrets; deploys keep secrets they do
   not name.
2. The container and its Durable Object in the environment's
   configuration. Production names a prebuilt image,
   `registry.cloudflare.com/ore-ssh:<tag>`, so a deploy needs no Docker:
   ore's pipeline builds and pushes it before deploying (the `images`
   step, `scripts/build-images.sh`). The tag is
   `node scripts/image-tag.mjs ssh` (a digest of the image's sources), and
   `ci/test/images.test.ts` fails while `deploy/production.json` names
   another tag, so a change to ssh/ must also paste the new
   tag there. Locally the image can be built from the Dockerfile:

   ```jsonc
   "containers": [
     { "class_name": "SshGateway", "image": "./ssh/Dockerfile", "max_instances": 1 },
   ],
   "durable_objects": {
     "bindings": [
       { "name": "REPO_OBJECT", "class_name": "RepoObject" },
       { "name": "SSH_GATEWAY_CONTAINER", "class_name": "SshGateway" },
     ],
   },
   "exports": {
     "RepoObject": { "type": "durable-object", "storage": "sqlite" },
     "SshGateway": { "type": "durable-object", "storage": "sqlite" },
   },
   ```

3. A Spectrum application on the zone with the Worker as its origin
   (public beta on Pro and Business zones, a paid add-on), on the port
   clients will use. Production's is `ssh.wonbyte.dev`, `tcp/22`, origin
   `ore-production`.

After each deploy the smoke test (`SMOKE_SSH_HOST`) asks the host for its
key, compares it with `SMOKE_SSH_HOST_KEY`, and checks that a key
belonging to no one is refused, which only happens once a connection
has crossed Spectrum, the Worker, the container and ore's key lookup.
Setting `SSH_GATEWAY` to anything but `on` turns SSH off at the next
deploy.

The container receives the secret and host key when it starts; after
either is rotated, the next connection restarts it with the new values,
ending connections still open.

Right after a deploy creates or rolls out the container application,
starting the container fails with "There is no container instance that
can be provided to this Durable Object, try again later" until
Cloudflare places an instance, which can take a few minutes. A
connection is held for up to a minute while the gateway retries, so a
client sees a slow first connection rather than a closed one; past that
it is closed, and `ssh gateway: no container` in the Worker's logs gives
the last error.

Capacity comes from a pool of gateways, each its own Durable Object and
container: `SSH_GATEWAY_INSTANCES` of them (production 4, at most 8; the
container's `max_instances` must be at least as many), each taking at
most `SSH_GATEWAY_CONNECTIONS` connections at once (production 40). A
connection goes to the first gateway with room, the first (`ssh`) before
the rest, so the others start only under load and stop their containers
after ten minutes with nothing open (an alarm stored with the Durable
Object, so a gateway restarted by a deploy mid-connection still stops);
a later connection to one waits for it to start, or for a stop under way
to finish, as after a deploy. Room is taken before the connection
is passed on, and room taken by a connection that never arrives comes
back after 30 seconds. One client address holds at most a tenth of a
gateway's connections (at least 2), counted before it authenticates; an
IPv6 address counts as its /48, so a network with many /64s gets one
share. With every gateway full the connection is closed and
`ssh gateway: full` is logged. Each connection logs
`ssh gateway: connection` with a tag for its source, never the address:
`none` when the runtime gave none, else `v4:` or `v6:` and 12 hex digits
of an HMAC under `PAT_PEPPER` of the day and the source (`sourceTag`).
Different clients give different tags; if every connection shows the
same few, the gateway is not seeing clients' real addresses (Spectrum
without Proxy Protocol), and the per-address limit counts everyone as
one client.

Clone with `git clone ssh://git@<host>:<port>/<owner>/<name>.git`.
`scripts/e2e.sh` runs `ore-ssh` beside `wrangler dev` and clones, pushes
and deletes over real SSH whenever Go and OpenSSH are installed;
`ssh/gateway_test.go` covers the server on its own.
