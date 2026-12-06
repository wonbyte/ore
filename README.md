# ore

A git platform on Cloudflare: git hosting with users, tokens,
organisations, repositories and branch protection, built on
[Cloudflare Artifacts](https://developers.cloudflare.com/artifacts/)
for the objects and [stratadb](https://github.com/wonbyte/stratadb) for
the catalog, with CI on [`@cloudflare/ci`](https://github.com/cloudflare/ci)
(Workflows and Sandbox). The ore Worker has zero runtime dependencies and
every test runs inside the real Workers runtime; CI is a second Worker,
`ore-ci`, in `ci/`.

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

## How it works

### A clone or fetch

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

### A push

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
   itself accepts at most 1 MiB of ref updates per push.
4. The commands are validated (ref names per `git check-ref-format`, 40 hex
   ids) and checked against the repository's branch rules: writers need
   write access, protected patterns may demand admin, deletes are refused
   unless a rule allows them, the default branch can never be deleted, and
   only `refs/heads`, `refs/tags` and `refs/notes` may be written.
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

### Authentication and authorisation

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
  as signed out. `POST /logout` ends the session; signing in over a live
  session ends that one; a user keeps at most 20 sessions (the oldest
  ends) and expired ones are pruned at each sign-in.
- The web UI can also sign in with GitHub, when the server has a GitHub
  OAuth app (`OAUTH_CLIENT_ID` and `OAUTH_CLIENT_SECRET`). GitHub never
  creates an ore account: a user signed in with an admin-scoped token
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
  uses for its own paths (`login`, `logout`, `api`, `admin`, `assets`,
  `health`, `new`, `settings`, `ui`, `favicon.ico`, `robots.txt`,
  `.well-known`) cannot be taken by new users or organisations.

### Passkeys and two-factor sign-in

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

### Storage

| What                                                                                 | Where                                                             | Why                                                                             |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Commits, trees, blobs, refs                                                          | Artifacts, one repository per ore repository (`<owner>--<name>`)  | A durable, replicated git server with a smart HTTP remote and a Workers binding |
| Users, tokens, owners, orgs, repositories, collaborators, branch rules, push history | stratadb, JSON values under `{ore:...}` hash-tagged keys          | Versioned keys with compare-and-set make every update a safe read-modify-write  |
| Cached Artifacts tokens, undelivered push events                                     | one SQLite Durable Object per repository                          | Durable, and single-threaded per repository                                     |
| Git LFS objects                                                                      | R2 (`ore-lfs-production`), keyed by repository generation and oid | Large files Artifacts' 32 MiB file limit cannot hold                            |

Every repository gets a random generation id at creation, and its rules,
collaborators and push history are keyed under it. A repository deleted
and created again under the same name therefore starts empty, even if a
crash left old records behind or a late event arrives for the old one.

Key layout and record shapes are documented in `src/catalog/model.ts`.

### Git LFS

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
always what its name says. Objects are keyed by the repository's
generation; deleting a repository removes them after the response, and
any left behind are unreachable. File locking is not served: git-lfs
reports that and pushes anyway (`git config lfs.<url>.locksverify false`
silences it).

### Importing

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
copy finishes moves it to `active`. If the copy never completes, for
example because the source exceeds the repository limits, the state
becomes `import_failed` with the reason, and a `DELETE` removes it so the
name can be reused. Two timers guard the transitions: storage that is not
visible yet counts as still importing for the first two minutes, so a
slow registration is not mistaken for a failure, and an import that
Artifacts still reports in progress after six hours is given up as
failed. Admins see importing and failed imports in their repository
listing and can edit their metadata; everyone else sees nothing until
the import is active.

### Forking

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
page; it shares nothing with the source afterwards. The source lists its
forks (up to 250; when the list is full, forks since deleted make room,
else a new fork goes unlisted) at `/:owner/:name/forks` and `GET
/api/repos/:owner/:name/forks`, each as it is named now and only to
callers who can read it.

### Creating, moving and deleting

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

### Explore and topics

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

### Pull requests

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
the fork or its branch is gone, it keeps the last copied commit. A copy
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

### Reviews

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
access, and the author cannot review their own pull request; anyone who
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

### Code owners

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

### Updating a branch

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

### Auto-merge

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
longer write or has revoked all their tokens since, and when a merge
fails for a reason waiting will not fix (a first attempt that ends it
answers with that reason).
Turning it on or off is an `auto_merge_enabled` or `auto_merge_disabled`
event (`by` is empty when ore ended it), shown in the activity feed and
sent to webhooks but not notified. At most 500 pull requests wait
site-wide; each sweep tries 25, oldest first.

### Checks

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
include `ore/ci` beside the posted ones. Creating a check, or changing
its status or conclusion, is a `check` event in the repository's outbox.

### Suggestions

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

### Issues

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

### Review requests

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
requests asking a team they are in; Your work lists only those asked by
name. A team deleted after being asked is no longer shown.

### Mentions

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

### Templates

A new issue's or pull request's description starts from the repository's
template on its default branch: `ISSUE_TEMPLATE.md` or
`PULL_REQUEST_TEMPLATE.md` (or the same name in lower case), looked for
in `.ore/`, `.github/`, the root, then `docs/`, as CODEOWNERS is. A
template larger than the description it would fill (32 KiB), or a
symbolic link, is skipped.

### Reactions

Anyone who can read a repository and is signed in with a token that is
not read-only puts reactions (`+1`, `-1`, `laugh`, `hooray`, `confused`,
`heart`, `rocket`, `eyes`) on an issue, a pull request or an issue
comment: one of each per person, at most 240 reactions on each. The
record's `reactions` names who reacted with each. A reaction is not
activity: it leaves `updatedAt`, notifications and the event feed alone.
Pages show the reactions under each text, with buttons to add or take
yours away.

### Locked conversations

A collaborator with write access locks an issue's or a pull request's
conversation (`PUT …/lock`, or the page's "Lock conversation" button) to
end a heated or settled thread. While it is locked, only writers comment,
review, start, answer, edit or resolve threads, edit the title and text
and react; everyone else still reads it,
and the page says it is locked and hides the forms they could not use.
The record's `locked` says when and by whom; `DELETE …/lock` unlocks it.
Locking and unlocking are `locked` and `unlocked` events in the feed.

### Pinned issues

A writer pins up to three issues (`PUT …/issues/:number/pin`, or the
issue page's "Pin issue" button), and the issues list shows them as
cards above the first page, in the order they were pinned. The order
is the repository's `pinnedIssues`; `GET …/pinned-issues` lists them.
`DELETE …/pin` unpins one. Pins belong to the repository record, so they
follow a rename or a transfer and leave its `updatedAt` alone; a closed
issue stays pinned until it is unpinned. Pull requests are never
pinned. Pinning and unpinning are `pinned` and `unpinned` events, shown
on the issue's timeline.

### Transferring issues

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

### Timelines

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

### Discussions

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

### Wiki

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

### Gists

A gist (`/gists`) is one or more files of text a user shares by address:
a snippet, a config, a note. A public gist is listed on its owner's gists
(`/gists/<login>`); a secret one is listed only to its owner, but anyone
with its address can read it (its id is 80 random bits). Only its owner
changes or deletes it, signed in with a token that writes. Files are
highlighted by name, Markdown files are rendered, and each has a raw link
served as plain text that a browser never runs.

Every save is a new version and names the version it was made from: a
save from an older one is refused (409), and the editor comes back with
the files that were typed (kept in the tab until the gist is shown saved).
The files of the last 10 versions are kept and can be read back from the
gist's revisions. A gist holds at most 10 files and 40 KiB of text (less
when it is mostly quotes, backslashes or control characters), and a user
at most 100 gists. A gist and its owner's list share a hash tag, so each
change is one catalog transaction. `gists` is a reserved owner name.

### Insights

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

### Blame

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

### Code search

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
(`commit` null). Code search covers one repository.

### Search across ore

The header's search box (`s` focuses it) opens `/search`, which finds
repositories, or issues and pull requests (`GET /api/search?q=&type=&before=`).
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
- `owner:` narrows to that owner's repositories (the first 120).
- `offset` pages on (the `next` a page answers), up to 10,000; `before`
  is refused with words, since it is the scan's cursor. `next` is null
  when no more rows match.
- If the index fails, the search is answered by the scan below.
- Records written before the index existed are added by the operator:
  `POST /admin/search/reindex { owner, name, before? }` indexes 50
  numbers per call, newest first; call again with `before` set to the
  answer's `next` until it is null.

Without the index or words (only qualifiers), and for repositories, a
search reads what ore already keeps, within bounds, and the page says
what it covered:

- Repositories match by name, description or topic, name matches first,
  among the caller's own, their stars, the repositories of their
  issues and pull requests, those under a topic named by a word, and
  recently active public ones (signed out, only these last two). At
  most 120 records are read; `complete` is false when there were more.
- Issues and pull requests within one repository match by title and
  text, 100 numbers per page, newest first, with `next` the cursor for
  older ones. Without `repo:`, a search covers the caller's Your work
  list, by title, in at most 40 repositories (`complete` is false when
  there were more). From the header, a query with `repo:` or `is:`
  searches these.

Every result is one the caller can read now, at most 30 a page.

### Web UI

The Worker serves the web UI itself, built with [Effect
UI](https://ui.effect.website). A `GET` for any path that is not git,
`/api/...`, `/admin/...` or `/health` is a page: the route is resolved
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
their lines. Writers start a CI run at a branch's tip and re-run a
finished one. Writers also create and delete branches and tags from the
branches page, and edit a text file (Edit on its page), write a new one
(New file in the tree) or delete a file (on its page) as a commit to a
branch, through its rules. Signed in with an admin-scoped session,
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
run, `run-active` for a re-run of an unfinished run, `ci-secrets` when
the pipeline's secrets are missing or withheld from that ref,
`ci-unavailable`, and `branch-kept` when a merged branch could not be
deleted). Pages are `no-store` and send a Content-Security-Policy that
allows scripts and styles from ore only.

The browser bundle is built by `npm run build:ui` (Vite, `ui/`) into
`public/ui/`, which Workers static assets serve; `check`, `test`, `dev`,
`scripts/deploy.sh` and `scripts/e2e.sh` build it first.

### Event feed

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

### CI

A repository opts in with `.ore/ci.json` at the root of a commit:

```json
{
  "on": { "branches": ["main", "release/*"], "tags": ["stable/*"] },
  "steps": [
    { "name": "install", "run": "npm ci", "cache": ["package-lock.json"] },
    { "name": "test", "run": "npm test", "timeoutMinutes": 20 },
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
are done run at the same time (at most two per run). Without `needs`, a
step waits for the step before it. ore's own pipeline runs `check` and
`e2e` side by side after `install`, then `deploy` after both.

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
   each with at most two steps running together, so they fit the four
   containers; more runs wait in the Workflows queue.
3. `ore-ci` runs the steps in order with `@cloudflare/ci`. Each step is a
   Workflow step whose command runs in a Sandbox container, starting from
   the workspace the previous step left. A step with `cache` inputs reuses
   an earlier snapshot when those files are unchanged and skips its
   command. A step is retried once, since the container layer
   occasionally hangs on its own; a step that fails twice fails the run,
   so steps must be safe to repeat.
4. Containers clone the commit with a one-hour, read-only Artifacts token.
   A step receives only the secrets it names, and only in a run for a ref
   that a branch or tag rule restricts to admins (`requiredRole: "admin"`).
   A pipeline runs whatever code the commit holds, so anyone who can push
   to a ref could make a step reveal its secrets; on an admin-only ref,
   those people are the admins who manage the secrets anyway. A run for
   another ref whose steps name secrets is not started, and says why.
   Secrets are sealed with AES-256-GCM at rest in the catalog and again in
   the run's parameters, and opened by ore-ci only when the steps run; the
   values ore-ci reports in step logs are redacted.
5. `ore-ci` records each step's start, outcome and the tail of its output
   (stdout and stderr together; a step prints at most its last 250 KB) in
   R2, which the API serves. A run that could not start (an invalid
   file, `ore-ci` unreachable) is still recorded, with the reason.

### Mirroring

A repository can copy every push to another git remote, which keeps
GitHub current while ore takes over. Set a repository secret holding a
token that may push there (for GitHub, a fine-grained token with Contents
and Workflows write on that repository), then the mirror:

```sh
curl -X PUT https://git.wonbyte.dev/api/repos/greg/ore/mirror -H "Authorization: Bearer $ORE_TOKEN" -H 'content-type: application/json' -d '{"url":"https://github.com/wonbyte/ore.git","tokenSecret":"GITHUB_MIRROR_TOKEN"}'
```

After each batch of pushes, ore starts a mirror run in ore-ci (listed
with the other runs, trigger `mirror`). Its single step is a command ore
writes, not code from the repository: it clones the repository from
Artifacts with a one-hour read-only token, force-pushes every branch and
tag to the mirror, and deletes there the refs the pushes deleted. Refs
that exist only on the mirror, such as a bot's branches, are left alone.
Because no repository code runs, the mirror token reaches mirror runs for
any branch, unlike CI secrets. Pushing to GitHub's `main` this way also
starts GitHub's own workflows there.

### Releases

A release names a tag, with notes (Markdown) and attached files. Writers
make one from the Releases page (linked from the repository's page) or
the API. If the tag does not exist yet, the release creates it at a
target branch or commit, through the same push rules as any tag, once
the release is recorded; if the tag is refused, so is the release. A
release saved as a draft is shown only to writers until it is published,
and a draft's new tag is created only when it is published (the draft
shows its `target` until then). Files are uploaded through the API (raw
bytes with a Content-Length, up to 100 MB, streamed into the R2 bucket
that holds Git LFS objects) or from the release page (up to 25 MiB).
Uploading a file under a name already used replaces it once the new one
is stored. They download from
`/api/repos/<owner>/<name>/releases/<id>/assets/<file>` for anyone who
can read the repository; only a published release's files in a public
repository may be kept by shared caches, for a minute. Deleting a
release deletes its files but keeps its tag. Deleting the repository
purges every file with its LFS objects.

### Webhooks

A repository's admins can add up to 10 webhooks (on its settings page or
through the API). A webhook names an https URL and the events it wants:
`push`, `issues`, `pull_request` and `check`. Once the queue consumer
has settled an event (for a push, recorded it in the repository's
history), it POSTs JSON to each active webhook that asked for that kind
of event. The JSON holds `event`, `repository`, `by` and `at`, plus the
event's own fields: the ref and commit ids for a push, the action and
the issue or pull request (number, title, state, author, url), or the
check. The headers are `X-Ore-Event`, a unique `X-Ore-Delivery`, and,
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
the endpoint. URLs must name a host by its DNS name: IP addresses,
single-label names, local suffixes and ore's own host are refused. The
check is on the name; reaching private addresses is left to the Workers
runtime, which sends requests to the public internet only.

### ore on ore

ore's own pipeline is `.ore/ci.json` in this repository. Every branch runs
install (cached on both lockfiles), `npm run check` and `scripts/e2e.sh`.
`main` then runs `scripts/deploy.sh production --ore-only` and the smoke
test. The smoke test is read-only; with `ADMIN_TOKEN` it also asks
`GET /admin/reserved-owners` whether an account holds a name the site
has since reserved for its own pages (such as `gists` or `work`), and
warns without failing if one does. The deploy updates the ore Worker alone: a CI step has no Docker to
build ore-ci's image, and must not redeploy the CI Worker it runs on, so
ore-ci keeps deploying from GitHub Actions. The runner image
(`ci/Dockerfile`) adds Node.js 26 to Cloudflare's Sandbox image, which
ships Node.js 22; step commands run with it first on `PATH`, while the
Sandbox's own processes keep the base image's Node.js.

The deploy step holds every production secret of the ore Worker, the
catalog token and `CI_SECRETS_KEY` included, so it can read any
repository's secrets. That is why secrets only reach refs restricted to
admins: on this repository, `main` must allow admins alone.

The quickest way to set it up is the **ore on ore setup** workflow
(Actions, "Run workflow"): in the `production` environment it mints a
one-day token with the operator token, imports this repository, makes
`main` admin-only, copies the eight deploy secrets from GitHub into ore,
pushes the workflow's commit to ore's `main` (which starts a run there),
and revokes the token (`scripts/ore-on-ore.mjs`). Run it again to bring
ore's copy up to GitHub's `main`. A commit has one run, so run by hand
when ore already has the commit, it restarts that run if it failed (for
instance a runner that lost its log stream).
No secret leaves GitHub Actions. By hand, with `ORE_TOKEN` holding an
admin-scoped personal access token:

1. Import the repository (it lands under the token's owner, here `greg`):

   ```sh
   curl -X POST https://git.wonbyte.dev/api/repos/import -H "Authorization: Bearer $ORE_TOKEN" -H 'content-type: application/json' -d '{"name":"ore","source":{"url":"https://github.com/wonbyte/ore.git"}}'
   ```

2. Restrict `main` to admins, which also lets its runs receive secrets:

   ```sh
   curl -X PUT https://git.wonbyte.dev/api/repos/greg/ore/branch-rules -H "Authorization: Bearer $ORE_TOKEN" -H 'content-type: application/json' -d '{"rules":[{"pattern":"main","requiredRole":"admin"}]}'
   ```

3. Set the deploy step's eight secrets, the same values as the GitHub
   `production` environment and repository secrets: `CLOUDFLARE_API_TOKEN`,
   `CLOUDFLARE_ACCOUNT_ID`, `STRATADB_TOKEN`, `ADMIN_TOKEN`, `PAT_PEPPER`,
   `CI_SECRETS_KEY`, `OAUTH_CLIENT_ID` and `OAUTH_CLIENT_SECRET`. The OAuth
   pair is optional for `scripts/deploy.sh`, but ore's own deploy step
   names it, so ore on ore needs it; to turn GitHub sign-in off there,
   remove both names from `.ore/ci.json` and `scripts/ore-on-ore.mjs`
   together. For each, put the value in the environment
   variable `VALUE` without echoing it (`read -s VALUE` in bash,
   `read -s -x VALUE` in fish), then send it as JSON so it never appears in
   a command line:

   ```sh
   node -e 'process.stdout.write(JSON.stringify({ value: process.env.VALUE }))' | curl -X PUT https://git.wonbyte.dev/api/repos/greg/ore/ci/secrets/CLOUDFLARE_API_TOKEN -H "Authorization: Bearer $ORE_TOKEN" -H 'content-type: application/json' --data-binary @-
   ```

4. Push to ore as well as GitHub:

   ```sh
   git remote add ore https://git.wonbyte.dev/greg/ore.git
   ```

   ```sh
   git push ore main
   ```

While both remotes deploy, a commit reaching both deploys twice; both
deploys are of the same commit, so the second changes nothing.

## API reference

Every error has the shape `{ "error", "reason", "requestId" }` and every
response carries `x-request-id`. Bodies are JSON. `ADMIN` means the
operator token; `PAT` means a personal access token; `(admin)` after a
route means an admin-scoped token is required.

| Request                                                                 | Auth                 | Purpose                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health`                                                           | none                 | liveness                                                                                                                                                                                                                                                                                                                    |
| `POST /admin/users`                                                     | ADMIN                | create a user: `{ login, name?, email?, siteAdmin?, kind?: "human" \| "agent", owner? }` (an agent needs a human `owner`); returns the user's first token                                                                                                                                                                   |
| `POST /admin/users/:login/tokens`                                       | ADMIN                | issue a new token for an existing user: `{ label?, scope?, expiresInDays?, revokeExisting? }`; admin scope and no expiry by default                                                                                                                                                                                         |
| `POST /admin/search/reindex`                                            | ADMIN                | `{ owner, name, before? }`: index 50 numbers of a repository's issues and pull requests; `{ indexed, next }`; 409 without the index                                                                                                                                                                                         |
| `GET /admin/reserved-owners`                                            | ADMIN                | `{ checked, taken }`: the reserved owner names and the `{ name, kind }` of each one an account or organisation holds, whose pages the site's own route would hide                                                                                                                                                           |
| `POST /login`                                                           | none                 | form `token`, `next`: start a browser session (same-origin only); 303 to `next`                                                                                                                                                                                                                                             |
| `POST /<owner>/<name>.git/info/lfs/objects/batch`                       | token (as git)       | Git LFS batch API; actions carry 30-minute transfer tokens                                                                                                                                                                                                                                                                  |
| `POST /logout`                                                          | session              | end the browser session; 303 to `/`                                                                                                                                                                                                                                                                                         |
| `GET /login/oauth/github`                                               | none                 | `?next=`: sign in with a linked GitHub account; 302 to GitHub, which returns to `GET /login/oauth/callback`                                                                                                                                                                                                                 |
| `POST /login/oauth/github/link`                                         | session              | link a GitHub account to the signed-in user (same-origin only); 303 to GitHub, back to `/settings`                                                                                                                                                                                                                          |
| `POST /login/oauth/github/unlink`                                       | session              | unlink it (same-origin only); 303 to `/settings`                                                                                                                                                                                                                                                                            |
| `GET /api/session`                                                      | session              | `{ login, scope, owner?, csrf }`: the signed-in browser's CSRF token for forms (`owner`: an agent's human)                                                                                                                                                                                                                  |
| `POST /new`                                                             | session + CSRF       | form `csrf`, `name`, `description?`, `visibility?`, `owner?`: create a repository; 303 to it                                                                                                                                                                                                                                |
| `POST /settings/tokens`                                                 | session + CSRF       | form `csrf`, `label?`, `scope`, `expiresInDays?`: create a token; 303 to `/settings/new-token`, which shows it once                                                                                                                                                                                                         |
| `POST /settings/tokens/:id/revoke`                                      | session + CSRF       | form `csrf`: revoke a token; 303 to `/settings`                                                                                                                                                                                                                                                                             |
| `POST /:owner/:name/issues`                                             | session + CSRF       | form `csrf`, `title`, `body`: open an issue; 303 to it                                                                                                                                                                                                                                                                      |
| `POST /:owner/:name/issues/:number/comments`                            | session + CSRF       | form `csrf`, `body`: comment; 303 to the comment                                                                                                                                                                                                                                                                            |
| `POST /:owner/:name/issues/:number/state`                               | session + CSRF       | form `csrf`, `state`, `reason?`: close or reopen; 303 to the issue                                                                                                                                                                                                                                                          |
| `POST /:owner/:name/issues/:number/labels`                              | session + CSRF       | form `csrf`, `label`/`shownLabel` (repeated), `assignees`/`shownAssignees` (logins split on commas or spaces), `milestone`/`shownMilestone` (a title, empty for none): applies what changed from what the page showed to the issue as it is now                                                                             |
| `POST /:owner/:name/labels`                                             | session + CSRF       | form `csrf`, `name`, `color` (`#rrggbb`), `description?`: create a label; 303 to the issues                                                                                                                                                                                                                                 |
| `POST /:owner/:name/labels/edit`                                        | session + CSRF       | form `csrf`, `name`, `color`, `description`, `shownColor`, `shownDescription`: change a label (writers), sending only fields that differ from what the page showed; 303 to `/labels?done=saved`                                                                                                                             |
| `POST /:owner/:name/labels/delete`                                      | session + CSRF       | form `csrf`, `name`: delete a label (writers); 303 to `/labels?done=deleted`, also when it was already gone                                                                                                                                                                                                                 |
| `POST /:owner/:name/settings`                                           | session + CSRF       | form `csrf`, `description?`, `visibility?`, `defaultBranch?`: update the repository (admins); 303 to its settings                                                                                                                                                                                                           |
| `POST /:owner/:name/collaborators`                                      | session + CSRF       | form `csrf`, `login`, `role`: add a collaborator or change their role (admins)                                                                                                                                                                                                                                              |
| `POST /:owner/:name/collaborators/:login/remove`                        | session + CSRF       | form `csrf`: remove a collaborator (admins)                                                                                                                                                                                                                                                                                 |
| `POST /:owner/:name/teams`                                              | session + CSRF       | form `csrf`, `team`, `role`: grant a team a role or change it (admins)                                                                                                                                                                                                                                                      |
| `POST /:owner/:name/teams/:team/remove`                                 | session + CSRF       | form `csrf`: remove a team's access (admins)                                                                                                                                                                                                                                                                                |
| `POST /:owner/:name/files`                                              | session + CSRF       | form `csrf`, `branch`, `path`, `sha?`, `content`, `message?`, `crlf?`: commit a file (the contents API); 303 to its page                                                                                                                                                                                                    |
| `POST /:owner/:name/files/delete`                                       | session + CSRF       | form `csrf`, `branch`, `path`, `sha`, `message?`: delete a file (the contents API); 303 to its directory                                                                                                                                                                                                                    |
| `POST /:owner/:name/fork`                                               | session + CSRF       | form `csrf`, `owner?`, `name?`, `description`, `visibility`, `defaultBranchOnly?`: fork it; 303 to the fork                                                                                                                                                                                                                 |
| `POST /:owner/:name/star`, `/unstar`                                    | session + CSRF       | form `csrf`: star or unstar it; 303 to it                                                                                                                                                                                                                                                                                   |
| `POST /:owner/:name/watch`, `/unwatch`                                  | session + CSRF       | form `csrf`: watch it or stop; 303 to it                                                                                                                                                                                                                                                                                    |
| `POST /settings/notifications/read`                                     | session + CSRF       | form `csrf`, `id?`: mark that thread read, or all; 303 to `/settings/notifications`                                                                                                                                                                                                                                         |
| `POST /:owner/:name/milestones`                                         | session + CSRF       | form `csrf`, `title`, `dueOn`, `description`: create a milestone; 303 to the milestones                                                                                                                                                                                                                                     |
| `POST /:owner/:name/milestones/edit`                                    | session + CSRF       | form `csrf`, `id`, `title`/`shownTitle`, `dueOn`/`shownDueOn`, `description`/`shownDescription`: change what differs from what the page showed                                                                                                                                                                              |
| `POST /:owner/:name/milestones/state`                                   | session + CSRF       | form `csrf`, `id`, `state`: close or reopen it                                                                                                                                                                                                                                                                              |
| `POST /:owner/:name/milestones/delete`                                  | session + CSRF       | form `csrf`, `id`: delete it (already gone counts as done)                                                                                                                                                                                                                                                                  |
| `POST /:owner/:name/wiki`                                               | session + CSRF       | form `csrf`, `title`, `body`, `message`: create a page; 303 to it                                                                                                                                                                                                                                                           |
| `POST /:owner/:name/wiki/:page`                                         | session + CSRF       | form `csrf`, `title`, `body`, `message`, `version`: save the page; a stale save comes back with `error=wiki-stale`                                                                                                                                                                                                          |
| `POST /:owner/:name/wiki/:page/delete`                                  | session + CSRF       | form `csrf`, `version`: delete the page; 303 to the wiki                                                                                                                                                                                                                                                                    |
| `POST /:owner/:name/discussions`                                        | session + CSRF       | form `csrf`, `title`, `body`, `category`: start a discussion; 303 to it                                                                                                                                                                                                                                                     |
| `POST /:owner/:name/discussions/:number/edit`                           | session + CSRF       | form `csrf`, `title`, `body`, `category`: edit it                                                                                                                                                                                                                                                                           |
| `POST /:owner/:name/discussions/:number/state`                          | session + CSRF       | form `csrf`, `state` (`open` or `closed`)                                                                                                                                                                                                                                                                                   |
| `POST /:owner/:name/discussions/:number/lock`                           | session + CSRF       | form `csrf`, `locked` (`1` or `0`): writers                                                                                                                                                                                                                                                                                 |
| `POST /:owner/:name/discussions/:number/comments`                       | session + CSRF       | form `csrf`, `body`, `replyTo`: a comment or reply; 303 to it                                                                                                                                                                                                                                                               |
| `POST /:owner/:name/discussions/:number/comments/:id`                   | session + CSRF       | form `csrf`, `body`: edit a comment                                                                                                                                                                                                                                                                                         |
| `POST /:owner/:name/discussions/:number/comments/:id/delete`            | session + CSRF       | form `csrf`: delete a comment (`error=answer-delete` while it is the answer)                                                                                                                                                                                                                                                |
| `POST /:owner/:name/discussions/:number/answer`                         | session + CSRF       | form `csrf`, `comment` (empty unmarks): choose the answer                                                                                                                                                                                                                                                                   |
| `POST /:owner/:name/discussions/:number/upvote`                         | session + CSRF       | form `csrf`, `on` (`1` or `0`)                                                                                                                                                                                                                                                                                              |
| `POST /gists`                                                           | session + CSRF       | form `csrf`, `description`, `visibility` (`public` or `secret`), `name` and `content` per file: make a gist; 303 to it                                                                                                                                                                                                      |
| `POST /gists/:login/:id`                                                | session + CSRF       | form as above plus `version`: save it (`error=gist-stale` from an older version)                                                                                                                                                                                                                                            |
| `POST /gists/:login/:id/delete`                                         | session + CSRF       | form `csrf`: delete it and its revisions                                                                                                                                                                                                                                                                                    |
| `POST /:owner/:name/branch-rules`                                       | session + CSRF       | form `csrf`, `rules` (the `PUT .../branch-rules` JSON): replace the branch and tag rules (admins)                                                                                                                                                                                                                           |
| `POST /:owner/:name/branch-rules/rule`                                  | session + CSRF       | form `csrf`, `shown` (the rules' digest), `pattern`, `requiredRole`, `allowForcePush`, `allowDelete`, `humans`, `agents`, `requiredChecks`, `requireResolvedThreads`, `requireCodeOwnerReview`, `requireUpToDate`, `keepStaleApprovals`: add the branch rule, or replace the one with that pattern (admins)                 |
| `POST /:owner/:name/branch-rules/remove`                                | session + CSRF       | form `csrf`, `shown`, `pattern`: remove the branch rule with that pattern (admins)                                                                                                                                                                                                                                          |
| `POST /:owner/:name/secrets`                                            | session + CSRF       | form `csrf`, `name`, `value`: set or replace a CI secret (admins); the value is never shown again                                                                                                                                                                                                                           |
| `POST /:owner/:name/hooks`                                              | session + CSRF       | form `csrf`, `url`, `secret?`, `events` (repeated): add a webhook (admins); 303 to settings                                                                                                                                                                                                                                 |
| `POST /:owner/:name/hooks/:hook/ping`, `/enable`, `/disable`, `/delete` | session + CSRF       | form `csrf`: ping, turn on or off, or delete a webhook (admins); 303 to settings                                                                                                                                                                                                                                            |
| `POST /:owner/:name/releases`                                           | session + CSRF       | form `csrf`, `tag`, `target?`, `name`, `body`, `draft?`, `prerelease?`: make a release; 303 to it                                                                                                                                                                                                                           |
| `POST /:owner/:name/releases/:release/edit`, `/delete`                  | session + CSRF       | form `csrf` (and `name`, `body`, `draft?`, `prerelease?` to edit): change or delete a release; 303                                                                                                                                                                                                                          |
| `POST /:owner/:name/releases/:release/assets`                           | session + CSRF       | multipart form `csrf`, `file` (up to 25 MiB): attach a file; 303 to the release                                                                                                                                                                                                                                             |
| `POST /:owner/:name/releases/:release/assets/:asset/delete`             | session + CSRF       | form `csrf`: delete a file; 303 to the release                                                                                                                                                                                                                                                                              |
| `POST /:owner/:name/secrets/:secret/delete`                             | session + CSRF       | form `csrf`: delete a CI secret (admins); `?error=secret-in-use` while the mirror pushes with it                                                                                                                                                                                                                            |
| `POST /:owner/:name/mirror`                                             | session + CSRF       | form `csrf`, `url`, `tokenSecret`: set the push mirror (admins)                                                                                                                                                                                                                                                             |
| `POST /:owner/:name/mirror/remove`                                      | session + CSRF       | form `csrf`: remove the push mirror (admins)                                                                                                                                                                                                                                                                                |
| `POST /:owner/:name/branches`                                           | session + CSRF       | form `csrf`, `name`, `target`: create a branch at a branch, tag or commit (writers); `?error=branch-exists`                                                                                                                                                                                                                 |
| `POST /:owner/:name/branches/delete`                                    | session + CSRF       | form `csrf`, `name`: delete a branch (writers; not the default branch); `?error=ref-refused` when a rule refuses                                                                                                                                                                                                            |
| `POST /:owner/:name/tags`                                               | session + CSRF       | form `csrf`, `name`, `target`: create a lightweight tag (writers); `?done=tag-created`, or `?error=tag-exists`                                                                                                                                                                                                              |
| `POST /:owner/:name/tags/delete`                                        | session + CSRF       | form `csrf`, `name`: delete a tag (writers); `?done=tag-deleted` (also when already gone), `?error=ref-refused` for a tag rule, `?error=invalid` for a name no tag could have                                                                                                                                               |
| `POST /:owner/:name/delete`                                             | session + CSRF       | form `csrf`, `confirm` (the full name `owner/name`): delete the repository (admins), from its page `GET /:owner/:name/delete`, which also finishes a deletion that failed; 303 to `/?done=repo-deleted`, or `?error=not-confirmed` / `delete-failed`                                                                        |
| `POST /:owner/:name/settings/archive`                                   | session + CSRF       | form `csrf`: archive it (admins); 303 to settings with `?done=archived`                                                                                                                                                                                                                                                     |
| `POST /:owner/:name/settings/unarchive`                                 | session + CSRF       | form `csrf`: unarchive it (admins); 303 to settings with `?done=unarchived`                                                                                                                                                                                                                                                 |
| `POST /:owner/:name/rename`                                             | session + CSRF       | form `csrf`, `name`: rename it (admins); 303 to its new settings page with `?done=moved`, or `?error=name-taken` / `same-name`                                                                                                                                                                                              |
| `POST /:owner/:name/transfer`                                           | session + CSRF       | form `csrf`, `owner`, `name` (optional): transfer it (admins), answered like a rename                                                                                                                                                                                                                                       |
| `POST /new/import`                                                      | session + CSRF       | form `csrf`, `url`, `branch?`, `owner?`, `name`, `description`, `visibility`: import a public https repository (admin-scoped sessions); 303 to it (also when the import failed, where its page says why), or `?error=import-refused` / `import-branch`                                                                      |
| `POST /settings/orgs`                                                   | session + CSRF       | form `csrf`, `name`: create an organisation (admin-scoped sessions); 303 to its members page, or `?error=org-exists`                                                                                                                                                                                                        |
| `POST /settings/orgs/:org/members`                                      | session + CSRF       | form `csrf`, `login`, `role` (`member`, `admin`): add a member or change their role (organisation admins); `add=1` refuses someone who already belongs (`member-exists`); `?error=last-admin` keeps the last admin                                                                                                          |
| `POST /settings/orgs/:org/members/:login/remove`                        | session + CSRF       | form `csrf`: remove a member (organisation admins); leaving it yourself lands on `/`                                                                                                                                                                                                                                        |
| `POST /settings/orgs/:org/teams`                                        | session + CSRF       | form `csrf`, `name`, `description`: create a team (organisation admins); 303 to its page, or `?error=team-exists`                                                                                                                                                                                                           |
| `POST /settings/orgs/:org/teams/:team`                                  | session + CSRF       | form `csrf`, `name`, `description`: rename it or change its description                                                                                                                                                                                                                                                     |
| `POST /settings/orgs/:org/teams/:team/delete`                           | session + CSRF       | form `csrf`: delete the team                                                                                                                                                                                                                                                                                                |
| `POST /settings/orgs/:org/teams/:team/members`                          | session + CSRF       | form `csrf`, `login`: add an organisation member (`?error=not-org-member` otherwise)                                                                                                                                                                                                                                        |
| `POST /settings/orgs/:org/teams/:team/members/:login/remove`            | session + CSRF       | form `csrf`: remove a member                                                                                                                                                                                                                                                                                                |
| `POST /:owner/:name/pulls`                                              | session + CSRF       | form `csrf`, `head`, `headRepo?`, `base?`, `title`, `body`: open a pull request; 303 to it                                                                                                                                                                                                                                  |
| `POST /:owner/:name/issues/:number/edit`                                | session + CSRF       | form `csrf`, `title`, `body`, `shown?`: change an issue (its author or a writer); 303 to it; 409 `conflict` if the text changed since `shown`                                                                                                                                                                               |
| `POST /:owner/:name/issues/:number/comments/:id/edit`                   | session + CSRF       | form `csrf`, `body`, `shown?`: change a comment (its author); 303 to it; as above                                                                                                                                                                                                                                           |
| `POST /:owner/:name/pulls/:number/edit`                                 | session + CSRF       | form `csrf`, `title`, `body`, `shown?`: change a pull request (its author or a writer); 303 to it; as above                                                                                                                                                                                                                 |
| `POST /:owner/:name/ci`                                                 | session + CSRF       | form `csrf`, `ref`: run CI at a branch's tip (writers); 303 to the run, or `?error=no-pipeline`                                                                                                                                                                                                                             |
| `POST /:owner/:name/ci/:run/rerun`                                      | session + CSRF       | form `csrf`: re-run a finished run (writers); `?error=run-active` while it runs                                                                                                                                                                                                                                             |
| `POST /:owner/:name/pulls/:number/reviews`                              | session + CSRF       | form `csrf`, `verdict` (`comment`, `approve`, `request_changes`), `commit?`, `body`: review; a moved head comes back as `conflict`                                                                                                                                                                                          |
| `POST /:owner/:name/pulls/:number/threads`                              | session + CSRF       | form `csrf`, `path`, `line`, `side` (`new`, `old`), `commit`, `body`: a review thread on a line of the diff; a moved head comes back as `conflict`                                                                                                                                                                          |
| `POST /:owner/:name/pulls/:number/suggestions`                          | session + CSRF       | form `csrf`, `threads` (repeated), `message?`: commit the checked suggestions to the head branch (writers); a refusal comes back as its own `?error=` code                                                                                                                                                                  |
| `POST /:owner/:name/pulls/:number/reviews/:review/dismiss`              | session + CSRF       | form `csrf`, `reason`: dismiss an approval or a request for changes (admins); 303 to the review                                                                                                                                                                                                                             |
| `POST /:owner/:name/pulls/:number/merge`                                | session + CSRF       | form `csrf`, `method`, `sha`, `deleteHeadBranch?` (`on`): merge; a blocked merge or a moved head comes back as `cannot-merge`                                                                                                                                                                                               |
| `POST /:owner/:name/pulls/:number/update-branch`                        | session + CSRF       | form `csrf`, `sha?`: merge the base into the head; a conflict or a moved head comes back as `update-conflict`                                                                                                                                                                                                               |
| `POST /:owner/:name/pulls/:number/reviewers`                            | session + CSRF       | form `csrf`, `reviewers` (logins separated by spaces or commas; empty asks no one)                                                                                                                                                                                                                                          |
| `POST /:owner/:name/pulls/:number/auto-merge`                           | session + CSRF       | form `csrf`, `method`, `sha`, `deleteHeadBranch?` (`on`): merge on its own once nothing blocks it ("Merge when ready")                                                                                                                                                                                                      |
| `POST /:owner/:name/pulls/:number/auto-merge/disable`                   | session + CSRF       | form `csrf`: turn auto-merge off                                                                                                                                                                                                                                                                                            |
| `POST /:owner/:name/pulls/:number/state`                                | session + CSRF       | form `csrf`, `state`: close or reopen; 303 to the pull request                                                                                                                                                                                                                                                              |
| `POST /:owner/:name/pulls/:number/threads/:id/comments`                 | session + CSRF       | form `csrf`, `body`: reply; 303 to the thread                                                                                                                                                                                                                                                                               |
| `POST /:owner/:name/pulls/:number/threads/:id/resolve`                  | session + CSRF       | form `csrf`, `resolved` (`true`, `false`); 303 to the thread                                                                                                                                                                                                                                                                |
| `POST /:owner/:name/pulls/:number/threads/:id/edit`                     | session + CSRF       | form `csrf`, `body`, `shown`: change a review thread's opening comment (its author); 303 to the thread                                                                                                                                                                                                                      |
| `POST /:owner/:name/pulls/:number/threads/:id/comments/:id/edit`        | session + CSRF       | form `csrf`, `body`, `shown`: change a reply in a review thread (its author); 303 to the thread                                                                                                                                                                                                                             |
| `GET /api/auth/passkey-options`                                         | none / pending       | `?purpose=signin` (sets the nonce cookie) or `verify` (needs the pending session): options for `navigator.credentials.get`                                                                                                                                                                                                  |
| `POST /login/passkey`                                                   | none                 | form `credential`, `next`: sign in with a passkey (same-origin only); 303                                                                                                                                                                                                                                                   |
| `POST /login/verify`                                                    | pending session      | form `credential` (a passkey) or `code` (an authenticator code or recovery code), `next`: the second factor of a two-factor sign-in; 303                                                                                                                                                                                    |
| `GET /api/auth/second-factor`                                           | pending session      | `{ passkey, code }`: which second factors the pending sign-in can answer with                                                                                                                                                                                                                                               |
| `GET /api/auth/providers`                                               | none                 | `{ github }`: whether signing in with GitHub is on                                                                                                                                                                                                                                                                          |
| `GET /api/user/github`                                                  | PAT                  | `{ available, account: { id, login, linkedAt } \| null }`: the caller's linked GitHub account                                                                                                                                                                                                                               |
| `DELETE /api/user/github`                                               | PAT (admin)          | unlink it; ends sessions it started                                                                                                                                                                                                                                                                                         |
| `GET /api/user`                                                         | PAT                  | the caller and the token in use                                                                                                                                                                                                                                                                                             |
| `GET /api/user/starred?before=`                                         | PAT                  | the caller's starred repositories they can still read, newest first, 20 a page; `next` pages back                                                                                                                                                                                                                           |
| `GET /api/user/notifications`                                           | PAT                  | `{ unread, notifications }`: the latest activity on each issue and pull request the caller watches or takes part in, newest first (up to 50), from repositories they can read now                                                                                                                                           |
| `PUT /api/user/notifications`                                           | PAT(write)           | `{ ids? }`: mark those threads read, or all; 204                                                                                                                                                                                                                                                                            |
| `GET /api/search?q=&type=&before=`                                      | none (PAT widens it) | `{ type, scope, repositories, complete }` for `type=repositories` (the default), or `{ type, scope, items, next }` for `type=issues`: see Search across ore; at most 30 results, all readable by the caller                                                                                                                 |
| `GET /api/search?type=issues&q=&offset=`                                | none (PAT widens it) | with the index: `scope` `index` or `repository-index`, items best match first with `snippet` (plain and matched text alternating), `next` the next offset                                                                                                                                                                   |
| `GET /api/user/work?kind=&role=&state=&before=`                         | PAT                  | `{ counts, items, next }`: issues and pull requests the caller opened, is assigned to or is asked to review, newest activity first, 25 a page, from repositories they can read now                                                                                                                                          |
| `GET /api/user/tokens`                                                  | PAT                  | list the caller's tokens (no secrets; `current: true` on the one in use)                                                                                                                                                                                                                                                    |
| `POST /api/user/tokens`                                                 | PAT (admin)          | `{ label?, scope, expiresInDays? }`; the token is returned once                                                                                                                                                                                                                                                             |
| `DELETE /api/user/tokens/:id`                                           | PAT (admin)          | revoke a token                                                                                                                                                                                                                                                                                                              |
| `GET /api/user/replies`                                                 | PAT                  | `{ replies }`: the caller's saved replies, in the order saved                                                                                                                                                                                                                                                               |
| `POST /api/user/replies`                                                | PAT(write)           | `{ title, body }`: save a reply (409 past 30, or when they would not fit one value); 201 the reply                                                                                                                                                                                                                          |
| `PATCH /api/user/replies/:id`                                           | PAT(write)           | `{ title?, body? }`: change one; the reply                                                                                                                                                                                                                                                                                  |
| `DELETE /api/user/replies/:id`                                          | PAT(write)           | delete one; 204                                                                                                                                                                                                                                                                                                             |
| `GET /api/user/passkeys`                                                | PAT                  | `{ passkeys, required }`: the caller's passkeys (`id`, `name`, `createdAt`, `lastUsedAt?`) and whether two-factor is on                                                                                                                                                                                                     |
| `GET /api/user/passkeys/options`                                        | PAT (admin)          | options for `navigator.credentials.create`, the challenge bound to the token                                                                                                                                                                                                                                                |
| `POST /api/user/passkeys`                                               | PAT (admin)          | `{ name?, credential }`: add a passkey; 409 if it is in use or past 10; 201 the passkey                                                                                                                                                                                                                                     |
| `DELETE /api/user/passkeys/:id`                                         | PAT (admin)          | delete one; 409 for the last while two-factor is on                                                                                                                                                                                                                                                                         |
| `PUT /api/user/two-factor`                                              | PAT (admin)          | `{ required }`: two-factor sign-in on or off; 409 turning it on with no passkey or authenticator app                                                                                                                                                                                                                        |
| `GET /api/user/two-factor`                                              | PAT                  | `{ required, passkeys, totp, recoveryCodes }`: the caller's second factors (`totp` is `{ createdAt }` or null; counts for the rest)                                                                                                                                                                                         |
| `GET /api/user/totp/setup`                                              | PAT (admin)          | `{ secret, uri, setup }`: a new authenticator secret, its `otpauth://` URI, and `setup` (sealed to the token, 10 minutes); 409 if an app is set up                                                                                                                                                                          |
| `POST /api/user/totp`                                                   | PAT (admin)          | `{ setup, code }`: store the app once its code matches; 422 if not; 201 `{ recoveryCodes }` (null when live codes exist)                                                                                                                                                                                                    |
| `DELETE /api/user/totp`                                                 | PAT (admin)          | remove the app; 409 if two-factor would have nothing left; 404 if none                                                                                                                                                                                                                                                      |
| `POST /api/user/recovery-codes`                                         | PAT (admin)          | `{ recoveryCodes }`: 10 new codes, ending the old; 409 with no passkey or app                                                                                                                                                                                                                                               |
| `GET /api/user/keys`                                                    | PAT                  | list the caller's SSH keys (`id`, `title`, `type`, `fingerprint`, `key`, `createdAt`)                                                                                                                                                                                                                                       |
| `POST /api/user/keys`                                                   | PAT (admin)          | `{ key, title? }`: add a public key (one `.pub` line; the title defaults to its comment); 409 if the key is in use                                                                                                                                                                                                          |
| `DELETE /api/user/keys/:id`                                             | PAT (admin)          | delete an SSH key                                                                                                                                                                                                                                                                                                           |
| `POST /api/orgs`                                                        | PAT (admin)          | `{ name }`; the caller becomes its admin                                                                                                                                                                                                                                                                                    |
| `GET /api/orgs/:org`                                                    | public               | `{ name, createdAt, yourRole, mayManage }`: whether an owner is an organisation, your membership (`null` for none), and whether you may manage its members                                                                                                                                                                  |
| `GET /api/orgs/:org/members`                                            | member               | the organisation's members and roles                                                                                                                                                                                                                                                                                        |
| `PUT /api/orgs/:org/members/:login`                                     | org admin            | `{ role: "member" \| "admin" }`                                                                                                                                                                                                                                                                                             |
| `DELETE /api/orgs/:org/members/:login`                                  | org admin            | remove a member                                                                                                                                                                                                                                                                                                             |
| `GET /api/orgs/:org/teams`                                              | member               | the organisation's teams: `slug`, `name`, `description`, `members` (a count), `createdAt`, `createdBy`                                                                                                                                                                                                                      |
| `POST /api/orgs/:org/teams`                                             | org admin            | `{ name, description? }`; its slug comes from the name, 409 if taken                                                                                                                                                                                                                                                        |
| `GET /api/orgs/:org/teams/:team`                                        | member               | the team, its `memberLogins` and whether you may manage it (`mayManage`)                                                                                                                                                                                                                                                    |
| `PATCH /api/orgs/:org/teams/:team`                                      | org admin            | `{ name?, description? }`; the slug stays                                                                                                                                                                                                                                                                                   |
| `DELETE /api/orgs/:org/teams/:team`                                     | org admin            | delete the team and the access it granted                                                                                                                                                                                                                                                                                   |
| `PUT`/`DELETE /api/orgs/:org/teams/:team/members/:login`                | org admin            | add (an organisation member only; 422 otherwise) or remove a member                                                                                                                                                                                                                                                         |
| `GET /api/owners/:owner/repos`                                          | optional             | repositories the caller may see; 404 for an owner that does not exist                                                                                                                                                                                                                                                       |
| `POST /api/repos`                                                       | PAT (admin)          | `{ owner?, name, description?, visibility?, defaultBranch? }`                                                                                                                                                                                                                                                               |
| `POST /api/repos/import`                                                | PAT (admin)          | copy a public https git remote: `{ owner?, name, source: { url, branch?, depth? }, description?, visibility? }`; 202 while the copy runs                                                                                                                                                                                    |
| `GET /api/repos/:owner/:name`                                           | read                 | metadata, clone URL and the caller's role                                                                                                                                                                                                                                                                                   |
| `GET /api/explore?topic=&page=`                                         | none                 | `{ topic, repos, next }`: public repositories, 25 a page (up to 10 pages)                                                                                                                                                                                                                                                   |
| `PATCH /api/repos/:owner/:name`                                         | admin                | change description, visibility, default branch or topics                                                                                                                                                                                                                                                                    |
| `DELETE /api/repos/:owner/:name`                                        | admin                | delete the repository and its objects                                                                                                                                                                                                                                                                                       |
| `PUT /api/repos/:owner/:name/archive`                                   | admin                | archive it: read-only until unarchived; answers the repository with `archived` `{ at, by }`                                                                                                                                                                                                                                 |
| `DELETE /api/repos/:owner/:name/archive`                                | admin                | unarchive it                                                                                                                                                                                                                                                                                                                |
| `POST /api/repos/:owner/:name/rename`                                   | admin                | `{ name }`, with an admin-scoped token: rename it; earlier names keep answering until another repository takes them                                                                                                                                                                                                         |
| `POST /api/repos/:owner/:name/transfer`                                 | admin                | `{ owner, name? }`, by its owner (or an admin of the owning organisation) with an admin-scoped token: move it to the caller or an organisation they administer                                                                                                                                                              |
| `POST /api/repos/:owner/:name/forks`                                    | read, PAT(admin)     | fork it: `{ owner?, name?, description?, visibility?, defaultBranchOnly? }`; 202 while the copy runs                                                                                                                                                                                                                        |
| `PUT`/`DELETE /api/repos/:owner/:name/star`                             | read, PAT(write)     | star or unstar it for the caller (unstar also after losing access); 204                                                                                                                                                                                                                                                     |
| `GET /api/repos/:owner/:name/stargazers?before=`                        | read                 | `{ count, starred, stargazers, next }`: logins newest first, 100 a page, and whether the caller starred it                                                                                                                                                                                                                  |
| `GET /api/repos/:owner/:name/contributors?ref=`                         | read                 | `{ ref, commits, contributorCount, contributors, weeks, complete }`: authors of the branch's newest 1,000 first-parent commits (100 listed) and 52 weeks of commit counts                                                                                                                                                   |
| `GET /api/repos/:owner/:name/forks?before=`                             | read                 | `{ forks, next }`: its forks the caller can read, newest first, 30 list entries a page, as named now (pruning may shift a page)                                                                                                                                                                                             |
| `GET /api/repos/:owner/:name/subscription`                              | read                 | `{ watching, watchers }`                                                                                                                                                                                                                                                                                                    |
| `PUT`/`DELETE /api/repos/:owner/:name/subscription`                     | read, PAT(write)     | watch it or stop for the caller (stop also after losing access, or before an import finishes; at most 250 watchers); 204                                                                                                                                                                                                    |
| `GET`/`PUT /api/repos/:owner/:name/branch-rules`                        | read / admin         | `{ rules: [{ pattern, requiredRole?, allowDelete?, allowForcePush?, requireCiPass?, requiredChecks?, requiredApprovals?: { humans?, agents? }, requireResolvedThreads?, requireCodeOwnerReview?, dismissStaleApprovals? }], tagRules?: [{ pattern, requiredRole?, allowUpdate?, allowDelete? }] }`; `shown?`: 409 if edited |
| `GET /api/repos/:owner/:name/collaborators`                             | admin                | the collaborators and their roles                                                                                                                                                                                                                                                                                           |
| `PUT`/`DELETE /api/repos/:owner/:name/collaborators/:login`             | admin                | `{ role: "read" \| "write" \| "admin" }`                                                                                                                                                                                                                                                                                    |
| `GET /api/repos/:owner/:name/teams`                                     | admin                | `{ org, teams, available }`: the teams granted a role, and all of the owning organisation's teams                                                                                                                                                                                                                           |
| `PUT`/`DELETE /api/repos/:owner/:name/teams/:team`                      | admin                | `{ role: "read" \| "write" \| "admin" }`, on an organisation's repository only                                                                                                                                                                                                                                              |
| `GET /api/repos/:owner/:name/branches`                                  | read                 | `{ defaultBranch, branches: [{ name, oid, default, ci? }] }`, sorted by name; `ci` is the tip's run (`id`, `status`)                                                                                                                                                                                                        |
| `GET /api/repos/:owner/:name/branches/<branch>`                         | read                 | one branch with its commit                                                                                                                                                                                                                                                                                                  |
| `PUT /api/repos/:owner/:name/branches/<branch>`                         | write                | `{ target }`: create the branch at a commit id or at the commit a branch or tag names; 409 if it exists                                                                                                                                                                                                                     |
| `DELETE /api/repos/:owner/:name/branches/<branch>`                      | write                | delete the branch (never the default branch)                                                                                                                                                                                                                                                                                |
| `GET /api/repos/:owner/:name/tags`                                      | read                 | `{ tags: [{ name, oid, target, annotated }] }`; `target` is the commit an annotated tag points at                                                                                                                                                                                                                           |
| `GET /api/repos/:owner/:name/tags/<tag>`                                | read                 | one tag with its commit                                                                                                                                                                                                                                                                                                     |
| `PUT`/`DELETE /api/repos/:owner/:name/tags/<tag>`                       | write                | `{ target }`: create a lightweight tag at a commit; delete a tag                                                                                                                                                                                                                                                            |
| `GET /api/repos/:owner/:name/pulls?state=&author=&base=&before=&limit=` | read                 | pull requests, newest first: `state` is `open` (default), `closed`, `merged` or `all`; `author`, `base` (a branch) and `reviewer` (asked to review) filter; `next` is the `before` cursor of the following page                                                                                                             |
| `POST /api/repos/:owner/:name/pulls`                                    | write                | `{ title, body?, head, base?, headRepo?, draft? }` (base defaults to the default branch; `headRepo`: a fork whose branch `head` is, then write on the fork suffices); 409 if an open pull request already proposes that head into that base                                                                                 |
| `GET /api/repos/:owner/:name/pulls/:number`                             | read                 | one pull request with `baseSha`, `headSha`, `mergeBase`, `commits`, `behindBy`, `mergeable`, `reviewers`, the head's `ci` and, while open, `reviewDecision` and `blockers`                                                                                                                                                  |
| `PATCH /api/repos/:owner/:name/pulls/:number`                           | author/write         | `{ title?, body?, base?, state?: "open" \| "closed", draft?, reviewers?, teamReviewers? }` (`draft` only while not merged; `reviewers` and `teamReviewers` replace who is asked to review)                                                                                                                                  |
| `GET /api/repos/:owner/:name/pulls/:number/commits`                     | read                 | the head's commits, oldest first (up to 250)                                                                                                                                                                                                                                                                                |
| `GET /api/repos/:owner/:name/pulls/:number/files?patch=`                | read                 | changed files with unified diffs (`patch=false` for the list alone) and each file's code `owners`; up to 300 files and 1 MiB of patches                                                                                                                                                                                     |
| `PUT /api/repos/:owner/:name/pulls/:number/merge`                       | write                | `{ method?: "merge" \| "squash" \| "fast-forward", sha?, title?, message?, deleteHeadBranch? }`; 409 with `conflicts` when files clash, `blockers` when rules are unmet                                                                                                                                                     |
| `POST /api/repos/:owner/:name/pulls/:number/update-branch`              | write                | `{ sha? }`: merge the base into a head that is behind; `{ head, base }`; 409 with `conflicts` when files clash                                                                                                                                                                                                              |
| `PUT /api/repos/:owner/:name/pulls/:number/auto-merge`                  | write                | `{ method?, sha?, deleteHeadBranch? }`: merge on its own once nothing blocks it, as the caller; merges at once if it can (`merged: true`)                                                                                                                                                                                   |
| `DELETE /api/repos/:owner/:name/pulls/:number/auto-merge`               | write                | turn auto-merge off                                                                                                                                                                                                                                                                                                         |
| `GET`/`POST /api/repos/:owner/:name/pulls/:number/reviews`              | read / read          | list reviews; post `{ verdict?: "approve" \| "request_changes" \| "comment", body?, commit?, findings?: [{ path?, line?, side?, severity?, category?, suggestion?, body }] }` (verdicts need write and not the author)                                                                                                      |
| `PUT /api/repos/:owner/:name/pulls/:number/reviews/:id/dismiss`         | admin                | `{ reason }`                                                                                                                                                                                                                                                                                                                |
| `POST /api/repos/:owner/:name/pulls/:number/suggestions`                | write                | `{ threads: [ids], message? }`: apply suggestions as one commit on the head branch                                                                                                                                                                                                                                          |
| `GET /api/repos/:owner/:name/events?after=&limit=&wait=&types=`         | read                 | the repository's events after a cursor (up to 100, held up to 25 s with `wait`)                                                                                                                                                                                                                                             |
| `GET`/`POST /api/repos/:owner/:name/issues`                             | read / signed in     | list (`state`, `labels`, `assignee`, `author`, `milestone` (a title), `before`, `limit`); open `{ title, body?, labels?, assignees?, milestone? }` (labels, assignees and milestone need write)                                                                                                                             |
| `GET /<owner>/<name>/number/:number`                                    | read                 | 302 to the pull request with that number, else to the issue (`/<owner>/<name>/issues/:number`)                                                                                                                                                                                                                              |
| `GET`/`PATCH /api/repos/:owner/:name/issues/:number`                    | read / author        | one issue; change `{ title?, body?, state?, reason?: "completed" \| "not_planned", labels?, assignees?, milestone? }` (a title, or null to clear; labels, assignees and milestone need write)                                                                                                                               |
| `GET`/`POST /api/repos/:owner/:name/issues/:number/comments`            | read / signed in     | list (`after`, `limit`); comment `{ body }`                                                                                                                                                                                                                                                                                 |
| `GET /api/repos/:owner/:name/issues/:number/comments/:id`               | read                 | one comment                                                                                                                                                                                                                                                                                                                 |
| `PATCH /api/repos/:owner/:name/issues/:number/comments/:id`             | author               | `{ body }`                                                                                                                                                                                                                                                                                                                  |
| `GET /api/repos/:owner/:name/templates`                                 | read                 | `{ issue, pull }`: each `{ path, body }` or null, from the default branch                                                                                                                                                                                                                                                   |
| `PUT`/`DELETE /api/repos/:o/:n/issues/:number/reactions/:r`             | PAT(write)           | add or take away your reaction `:r` on an issue; `{ reactions }`                                                                                                                                                                                                                                                            |
| `PUT`/`DELETE …/issues/:number/comments/:comment/reactions/:r`          | PAT(write)           | the same on an issue comment                                                                                                                                                                                                                                                                                                |
| `PUT`/`DELETE /api/repos/:o/:n/pulls/:number/reactions/:r`              | PAT(write)           | the same on a pull request                                                                                                                                                                                                                                                                                                  |
| `PUT`/`DELETE /api/repos/:o/:n/issues/:number/lock`                     | PAT(write)           | writers lock or unlock an issue's conversation; `{ locked }`                                                                                                                                                                                                                                                                |
| `PUT`/`DELETE /api/repos/:o/:n/pulls/:number/lock`                      | PAT(write)           | the same on a pull request                                                                                                                                                                                                                                                                                                  |
| `PUT`/`DELETE /api/repos/:o/:n/issues/:number/pin`                      | PAT(write)           | writers pin an issue above the issues list (at most 3) or unpin it; `{ pinnedIssues }`                                                                                                                                                                                                                                      |
| `GET /api/repos/:o/:n/pinned-issues`                                    | read                 | `{ issues }`: the pinned issues, in the order pinned                                                                                                                                                                                                                                                                        |
| `POST /api/repos/:o/:n/issues/:number/transfer`                         | PAT(write)           | writers of both move an issue to another repository of the same owner; `{ name }` → 201 `{ owner, name, number }`                                                                                                                                                                                                           |
| `GET /api/repos/:o/:n/issues/:number/timeline`                          | read                 | `{ events: [{ action, by, at, labels?, assignees?, milestone?, title?, pull? }] }`, oldest first                                                                                                                                                                                                                            |
| `GET /api/repos/:o/:n/pulls/:number/timeline`                           | read                 | the same for a pull request                                                                                                                                                                                                                                                                                                 |
| `GET`/`POST /api/repos/:owner/:name/labels`                             | read / write         | list the labels; create `{ name, color, description? }`                                                                                                                                                                                                                                                                     |
| `PATCH`/`DELETE /api/repos/:owner/:name/labels/:name`                   | write                | change `{ color?, description? }`; delete                                                                                                                                                                                                                                                                                   |
| `GET`/`POST /api/repos/:owner/:name/milestones`                         | read / write         | list (`state`: open (default), closed or all; by due date) with `open` and `closed` issue counts; create `{ title, description?, dueOn? }` (YYYY-MM-DD)                                                                                                                                                                     |
| `PATCH`/`DELETE /api/repos/:owner/:name/milestones/:id`                 | write                | change `{ title?, description?, dueOn? (null clears), state? }`; delete it (its issues keep none)                                                                                                                                                                                                                           |
| `GET`/`POST /api/repos/:owner/:name/wiki`                               | read / write         | list `{ pages }` by title; create `{ title, body?, message? }` (201; its slug comes from the title, 409 when taken)                                                                                                                                                                                                         |
| `GET /api/repos/:owner/:name/wiki/:page?version=`                       | read                 | a page `{ slug, title, body, version, updatedAt, updatedBy }`, or a kept version of it (with `current`)                                                                                                                                                                                                                     |
| `GET /api/repos/:owner/:name/wiki/:page/history`                        | read                 | `{ slug, title, version, deleted, history }`: its last 30 changes, newest first (also for a deleted page)                                                                                                                                                                                                                   |
| `PUT /api/repos/:owner/:name/wiki/:page`                                | write                | save `{ title, body, message?, version }` made from `version`; 409 when the page has changed since                                                                                                                                                                                                                          |
| `DELETE /api/repos/:owner/:name/wiki/:page?version=`                    | write                | delete a page (from `version` when given: else any); its history stays                                                                                                                                                                                                                                                      |
| `GET`/`POST /api/repos/:o/:n/discussions`                               | read / signed in     | list `{ discussions, next }` newest first (`category`, `state` open or closed, `answered`, `before`); start `{ title, body?, category }` (201; announcements by writers only)                                                                                                                                               |
| `GET`/`PATCH /api/repos/:o/:n/discussions/:number`                      | read / author, write | a discussion with `upvoted`; change `{ title?, body?, category?, state?, locked? }` (locking: writers)                                                                                                                                                                                                                      |
| `GET`/`POST /api/repos/:o/:n/discussions/:number/comments`              | read / signed in     | 30 top-level comments a page with their `replies` (`after`); add `{ body, replyTo? }`                                                                                                                                                                                                                                       |
| `PATCH`/`DELETE …/discussions/:number/comments/:id`                     | author, write        | edit `{ body }`; delete keeps its replies (409 while it is the answer)                                                                                                                                                                                                                                                      |
| `PUT`/`DELETE /api/repos/:o/:n/discussions/:number/answer`              | asker, write         | mark `{ comment }` (top-level) as a Q&A discussion's answer, or unmark it                                                                                                                                                                                                                                                   |
| `PUT`/`DELETE /api/repos/:o/:n/discussions/:number/upvote`              | PAT(write)           | upvote, or take it back: `{ upvotes, upvoted }`                                                                                                                                                                                                                                                                             |
| `GET /api/users/:login/gists`                                           | none                 | a user's public gists `{ gists }`, newest saved first (all of them for the user)                                                                                                                                                                                                                                            |
| `GET /api/user/gists`                                                   | signed in            | the caller's gists, public and secret                                                                                                                                                                                                                                                                                       |
| `POST /api/gists`                                                       | PAT(write)           | make a gist `{ description?, public?, files: [{ name, content }] }` (201; secret unless `public`)                                                                                                                                                                                                                           |
| `GET`/`PATCH`/`DELETE /api/gists/:login/:id`                            | none / owner         | a gist (`?version=` reads a kept version); change `{ description?, public?, files?, version? }` (409 from an older version); delete                                                                                                                                                                                         |
| `GET /api/gists/:login/:id/raw/:file`                                   | none                 | one file's text as `text/plain` (`?version=`)                                                                                                                                                                                                                                                                               |
| `GET /api/repos/:owner/:name/commits/:sha/checks`                       | read                 | `ore/ci` and the posted checks on a commit                                                                                                                                                                                                                                                                                  |
| `PUT /api/repos/:owner/:name/commits/:sha/checks/:name`                 | write                | post or update `<login>/<name>`: `{ status?, conclusion?, title?, summary?, detailsUrl?, annotations?: [{ path, line, endLine?, level?, message, title? }] }`                                                                                                                                                               |
| `GET /api/repos/:owner/:name/commits/:sha/checks/:login/:name`          | read                 | one check with its annotations                                                                                                                                                                                                                                                                                              |
| `GET`/`POST /api/repos/:owner/:name/pulls/:number/threads`              | read / read          | list threads (`?resolved=true\|false`; `?replies=true` puts reply records in `replies` instead of ids, each thread's latest while 200 per call last, with `repliesOmitted` counting the rest); open one `{ path?, line?, side?, severity?, category?, suggestion?, commit?, body }` (`commit`, when sent, must be the head) |
| `GET`/`PATCH /api/repos/:owner/:name/pulls/:number/threads/:id`         | read / signed in     | a thread with its replies; `{ resolved?, body? }` (resolve: the pull request's author, the thread's author or a writer; body: its author)                                                                                                                                                                                   |
| `POST /api/repos/:owner/:name/pulls/:number/threads/:id/comments`       | read                 | reply `{ body }`                                                                                                                                                                                                                                                                                                            |
| `GET /api/repos/:owner/:name/pulls/:number/threads/:id/comments/:cid`   | read                 | one reply                                                                                                                                                                                                                                                                                                                   |
| `PATCH /api/repos/:owner/:name/pulls/:number/threads/:id/comments/:cid` | author               | `{ body }`                                                                                                                                                                                                                                                                                                                  |
| `GET /api/repos/:owner/:name/pushes`                                    | read                 | the most recent accepted ref updates (up to 50)                                                                                                                                                                                                                                                                             |
| `GET /api/repos/:owner/:name/ci/runs`                                   | read                 | the most recent CI runs (up to 50), each with `status`: `queued`, `running`, `passed`, `failed`, `cancelled`, `not_started` or `unknown`                                                                                                                                                                                    |
| `POST /api/repos/:owner/:name/ci/runs`                                  | write                | `{ ref }`: run the pipeline at the tip of a branch, tag or fork pull request's `refs/pull/<n>/head`, whatever its `on` says; 202, or 200 with the existing run if the commit already ran                                                                                                                                    |
| `GET /api/repos/:owner/:name/ci/runs/:id`                               | read                 | one run with its steps (`status`, `durationMs`, `cacheHit`, `error`)                                                                                                                                                                                                                                                        |
| `GET /api/repos/:owner/:name/ci/runs/:id/steps/:step/log`               | read                 | the tail of a step's output, as a download                                                                                                                                                                                                                                                                                  |
| `POST /api/repos/:owner/:name/ci/runs/:id/rerun`                        | write                | run the same commit again from the first step; 409 while the run is queued or running                                                                                                                                                                                                                                       |
| `GET /api/repos/:owner/:name/ci/secrets`                                | admin                | the repository's secret names, who set each and when; never a value                                                                                                                                                                                                                                                         |
| `PUT`/`DELETE /api/repos/:owner/:name/ci/secrets/:name`                 | admin                | `{ value }` (up to 16 KiB): set or replace a secret; delete it; 409 deleting the secret the mirror pushes with                                                                                                                                                                                                              |
| `GET`/`POST /api/repos/:owner/:name/hooks`                              | admin                | list webhooks (each with `lastDelivery`; never a secret); add one: `{ url, events?, secret?, active? }` (events default to all of `push`, `issues`, `pull_request`, `check`); 201                                                                                                                                           |
| `PATCH`/`DELETE /api/repos/:owner/:name/hooks/:hook`                    | admin                | change any of `{ url, events, secret, active }` (a null secret removes it); delete it                                                                                                                                                                                                                                       |
| `GET /api/repos/:owner/:name/hooks/:hook/deliveries`                    | admin                | its latest 20 deliveries, newest first: `{ event, action?, at, status, ok, error?, ms }`                                                                                                                                                                                                                                    |
| `POST /api/repos/:owner/:name/hooks/:hook/pings`                        | admin                | deliver a `ping` now and answer the delivery                                                                                                                                                                                                                                                                                |
| `GET`/`POST /api/repos/:owner/:name/releases`                           | read / write         | list releases newest first (drafts only to writers); make one: `{ tag, target?, name?, body?, draft?, prerelease? }` (a new tag is created at `target` through the push rules; one release per tag); 201                                                                                                                    |
| `GET /api/repos/:owner/:name/releases/latest`                           | read                 | the newest published release that is not a prerelease                                                                                                                                                                                                                                                                       |
| `GET`/`PATCH`/`DELETE /api/repos/:owner/:name/releases/:id`             | read / write         | one release with `body` and `assets`; change any of `{ name, body, draft, prerelease }`; delete it and its files (the tag stays)                                                                                                                                                                                            |
| `GET`/`PUT`/`DELETE /api/repos/:owner/:name/releases/:id/assets/:file`  | read / write         | download a file; upload one (raw body with Content-Length, up to 100 MB; replaces one of the same name); delete it                                                                                                                                                                                                          |
| `GET`/`PUT`/`DELETE /api/repos/:owner/:name/mirror`                     | admin                | `{ url, tokenSecret }`: copy every push to an https git remote, with the token in the named repository secret                                                                                                                                                                                                               |
| `GET /api/repos/:owner/:name/commits?ref=&limit=&path=`                 | read                 | first-parent history from Artifacts; with `path` (up to 32 levels deep), only the commits that changed that file or directory, at most 100 a page, scanning 200 commits at a time; `next` continues                                                                                                                         |
| `GET /api/repos/:owner/:name/commits/:sha?patch=`                       | read                 | one commit and its changes to its first parent (unified diffs unless `patch=false`)                                                                                                                                                                                                                                         |
| `GET /api/repos/:owner/:name/compare?base=&head=&patch=`                | read                 | what `head` adds since it forked from `base` (branch, tag or commit id): `aheadBy`, `behindBy`, commits oldest first, three-dot `files`                                                                                                                                                                                     |
| `GET /api/repos/:owner/:name/tree?ref=&path=`                           | read                 | a directory's entries (`tree`, `blob`, `symlink`, `submodule`), directories first, at a branch, tag or commit id; the root of a repository with no default branch yet is empty, with `commit: null`                                                                                                                         |
| `GET /api/repos/:owner/:name/blob?ref=&path=`                           | read                 | a file's `size`, `binary` and, for text up to 1 MiB, its `text`                                                                                                                                                                                                                                                             |
| `GET /api/repos/:owner/:name/blame?ref=&path=`                          | read                 | who last changed each line of a text file (first-parent; see Blame)                                                                                                                                                                                                                                                         |
| `GET /api/repos/:owner/:name/search?q=&ref=&path=&case=`                | read                 | a literal text in the paths and lines of the files at a ref (see Code search)                                                                                                                                                                                                                                               |
| `GET /api/repos/:owner/:name/contents/<path>?ref=`                      | read                 | file bytes, always as a download (see below)                                                                                                                                                                                                                                                                                |
| `PUT /api/repos/:owner/:name/contents/<path>`                           | write                | `{ content, message?, branch?, sha? }`: commit one text file (up to 1 MiB) to a branch through its rules; `sha` is the blob changed (absent for a new file), else 409                                                                                                                                                       |
| `DELETE /api/repos/:owner/:name/contents/<path>`                        | write                | `{ sha, message?, branch? }`: delete the file at version `sha` (a directory left empty goes too) as a commit through the branch's rules (409 if it changed); answers `dir`, the nearest directory left                                                                                                                      |
| `GET /<owner>/<name>.git/info/refs?service=`                            | git                  | ref advertisement (v1 or v2)                                                                                                                                                                                                                                                                                                |
| `POST /<owner>/<name>.git/git-upload-pack`                              | git                  | clone, fetch, pull                                                                                                                                                                                                                                                                                                          |
| `POST /<owner>/<name>.git/git-receive-pack`                             | git                  | push                                                                                                                                                                                                                                                                                                                        |

A rule pattern is a name (`main`, `v1.0`), a prefix with one trailing
wildcard (`release/*`) or `*`. A branch rule refuses deletes and force
pushes unless `allowDelete` or `allowForcePush` says otherwise; a tag rule
refuses moves and deletes unless `allowUpdate` or `allowDelete` does.
Each pattern has at most one rule of each kind.

Branches and tags are read from Artifacts with protocol v2 `ls-refs` (the
binding has no ref listing) and written as one `receive-pack` command with
an empty packfile, since the target commit already exists. A write goes
through the same policy as a push: branch rules, tag rules and the
caller's role, answered with 403 and the reason a push would print. A
write to a ref that a branch rule covers waits for the repository's push
lock, as a protected push does. Each
write becomes a push event, so the history and the queue see it as a push
by the caller. Creating a ref at a new commit, or moving one, is a job for
`git push`.

Repository files are attacker-controlled, so the contents route never
serves anything a browser would run on ore's domain: it sends
`Content-Disposition: attachment` and a sandboxing
`Content-Security-Policy`, text of any kind as `text/plain`, raster images
with their own type, and everything else (SVG included) as
`application/octet-stream`.

## Limits

| Limit                                              | Value                                                                      | Source                                                                   |
| -------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Storage per repository                             | 1 GB                                                                       | Artifacts (repositories created on or after 2026-09-29)                  |
| Storage per account                                | 1 TB, raisable                                                             | Artifacts                                                                |
| Push size                                          | 64 MiB per push, 50,000 objects                                            | Artifacts                                                                |
| File size                                          | 32 MiB                                                                     | Artifacts                                                                |
| Requests                                           | 2,000 per 10 s per repository                                              | Artifacts                                                                |
| Push command section                               | 1 MiB, 10,000 ref updates, 100 push options                                | ore                                                                      |
| Repositories per owner                             | 900                                                                        | ore, to keep the owner's list under stratadb's 64 KiB value cap          |
| Organisation members, collaborators per repository | 750 each                                                                   | ore, same reason                                                         |
| Teams per organisation, teams per repository       | 50 and 25                                                                  | ore                                                                      |
| Tokens per user                                    | 100                                                                        | ore                                                                      |
| Push history                                       | 50 entries and 60,000 bytes                                                | ore                                                                      |
| CI run history                                     | 50 runs and 60,000 bytes                                                   | ore                                                                      |
| CI pipeline                                        | 64 KiB, 20 steps, 8,192-character commands                                 | ore                                                                      |
| CI step timeout                                    | 1 to 60 minutes (default 15)                                               | ore                                                                      |
| CI runs executing at once                          | 2 (more queue), each with up to 2 steps at once on `standard-3` containers | ore-ci: Workflow `concurrency.limit`, `MAX_CI_PARALLEL`, `max_instances` |
| CI step log kept                                   | last ~28 KB of stdout and of stderr                                        | `@cloudflare/ci`                                                         |
| CI secrets                                         | 50 per repository, 16 KiB each, 20 per step                                | ore                                                                      |
| Open pull requests                                 | 1,000 per repository; titles 256 characters, bodies 32 KiB                 | ore                                                                      |
| Pull request comparison                            | 2,000 commits walked; 300 files and 1,000 tree reads per diff              | ore                                                                      |
| Pull request patches                               | 512 KiB per file, 2,000 edits per file, 1 MiB per answer                   | ore                                                                      |
| Reviews                                            | 200 per pull request, 100 findings each, bodies 32 KiB                     | ore                                                                      |
| Threads                                            | 500 per pull request, 100 replies each, comments 8 KiB                     | ore                                                                      |
| Checks                                             | 50 per commit, 100 annotations each, 56 KiB per check                      | ore                                                                      |
| Suggestions applied at once                        | 50, in text files up to 512 KiB                                            | ore                                                                      |
| Event feed                                         | newest 10,000 events per repository; 100 per read; 25 s wait               | ore                                                                      |
| Issues                                             | titles 256 characters, bodies 32 KiB, 1,000 comments of 8 KiB              | ore                                                                      |
| Labels and assignees                               | 100 labels per repository, 20 per issue; 10 assignees per issue            | ore                                                                      |
| Issues closed by one merge                         | 20                                                                         | ore                                                                      |
| Watching and notifications                         | 250 watchers per repository; 50 threads per inbox                          | ore                                                                      |
| Your work                                          | 200 issues and pull requests per user                                      | ore                                                                      |
| Webhooks                                           | 10 per repository, 20 deliveries kept each, 10 s per delivery              | ore                                                                      |
| Releases                                           | 100 per repository; 20 files each, 100 MB per file; notes 32 KiB           | ore                                                                      |
| Git LFS object                                     | 100 MB (uploads stream through the Worker); 100 objects per batch          | Workers request body limit on ore's plan; ore                            |

Not supported: Git LFS file locking, signed pushes (`push-cert`), partial
clone (`filter`), the dumb HTTP protocol, and push over protocol v2 (git
itself uses v1 for push). Git over SSH runs at `ssh.wonbyte.dev`
(below); HTTPS with a token (and a credential helper) covers every git
operation, Git LFS included.

### SSH keys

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

### SSH gateway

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

`ore-ssh` is a small Go SSH server (golang.org/x/crypto/ssh). When a
client offers a key it asks ore whose it is (`GET /api/ssh-gateway/whoami`),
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
5 minutes idle.

It stays shut unless all of these are in place (production has them);
until then the Worker's connect handler closes every connection and
refuses every `OreSSH` credential:

1. The var `SSH_GATEWAY` set to `on` (and `SSH_HOST`, the host that
   clone addresses name), and the secrets
   `SSH_GATEWAY_SECRET` (32 or more random characters) and `SSH_HOST_KEY`
   (`ssh-keygen -t ed25519 -N '' -f host_key`, the private key file's
   contents). In production both secrets are set on the Worker itself,
   not in the GitHub environment; deploys keep secrets they do not name.
2. The container and its Durable Object in the environment's
   configuration. Production names a prebuilt image,
   `registry.cloudflare.com/ore-ssh:<tag>`, so a deploy needs no Docker:
   GitHub's Deploy workflow builds and pushes it before deploying, and
   handles every commit that changes ssh/. The tag is
   `node scripts/ssh-image-tag.mjs` (a digest of the image's sources), and
   `ci/test/ssh-image.test.ts` fails while wrangler.jsonc names another
   tag, so a change to ssh/ (Dependabot's too) must also paste the new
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

Clone with `git clone ssh://git@<host>:<port>/<owner>/<name>.git`.
`scripts/e2e.sh` runs `ore-ssh` beside `wrangler dev` and clones, pushes
and deletes over real SSH whenever Go and OpenSSH are installed;
`ssh/gateway_test.go` covers the server on its own.

## Develop

Requires Node.js 26 (CI uses the version in `.nvmrc`), git 2.32 or newer
on `PATH` (the Artifacts local simulator runs it), and a checkout of
[stratadb](https://github.com/wonbyte/stratadb) beside this one for local
development.

```sh
npm ci
npm run check                    # types, formatting and the full test suite
cp .dev.vars.example .dev.vars   # local secrets, ignored by git
npm run build:ui                 # the web UI's browser bundle
npx wrangler dev -c wrangler.jsonc -c ../stratadb/wrangler.jsonc
```

`npm run check` is the gate: it must pass before every commit. After
changing `wrangler.jsonc`, run `npm run types` to regenerate
`worker-configuration.d.ts` (never edit that file by hand).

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

## Deploying

There is one deployed environment, `production`: the Worker
`ore-production` on `git.wonbyte.dev`, Artifacts namespace `ore`, a
service binding to `stratadb-production`, the queue
`ore-push-events-production`, and the CI Worker `ore-ci-production` with
its container image, Workflow and R2 bucket `ore-ci-production`. The
deploy builds the container image with Docker, so the runner needs it
(GitHub-hosted runners have it).

ore deploys itself. Every push to `main` on GitHub runs the **ore on ore
setup** workflow, which pushes the commit to `greg/ore` on ore; ore's own
pipeline there tests it and deploys the ore Worker
(`scripts/deploy.sh production --ore-only`), and ore's mirror copies
pushes made on ore back to GitHub. A pull request merged on GitHub is
therefore deployed by ore a few minutes later.

GitHub still deploys `ore-ci`, whose container image needs Docker:
`.github/workflows/deploy.yml` runs on a push to `main` that changes
`ci/`, `src/ci/contract.ts` or `src/ci/sealed.ts` (the gate, then a
deploy that waits for approval, then a read-only smoke test), and by hand
from the Actions tab to deploy both Workers. By hand from a machine,
`npm run deploy` runs the same `scripts/deploy.sh production`, which
needs the environment variables it lists.

### One-time setup

| Where                              | Name                    | Value                                                                                                                                      |
| ---------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Actions secrets                    | `CLOUDFLARE_API_TOKEN`  | token with Workers Scripts, Durable Objects, Queues and Artifacts edit, plus Workers Routes and DNS on `wonbyte.dev` for the custom domain |
| Actions secrets                    | `CLOUDFLARE_ACCOUNT_ID` | the Cloudflare account id                                                                                                                  |
| Actions variables                  | `RUNNER`                | `ember` (omit to use GitHub-hosted runners)                                                                                                |
| Environment `production`, secret   | `STRATADB_TOKEN`        | stratadb production's `API_TOKEN`                                                                                                          |
| Environment `production`, secret   | `ADMIN_TOKEN`           | `openssl rand -hex 32`                                                                                                                     |
| Environment `production`, secret   | `PAT_PEPPER`            | a different `openssl rand -hex 32`; changing it invalidates every token                                                                    |
| Environment `production`, secret   | `CI_SECRETS_KEY`        | another `openssl rand -hex 32`; changing it makes every stored CI secret unreadable                                                        |
| Environment `production`, secret   | `R2_ACCESS_KEY_ID`      | an R2 API token's access key id, Object Read & Write on the bucket `ore-ci-production` only                                                |
| Environment `production`, secret   | `R2_SECRET_ACCESS_KEY`  | the same token's secret access key                                                                                                         |
| Environment `production`, secret   | `OAUTH_CLIENT_ID`       | optional: a GitHub OAuth app's client id (callback URL `https://git.wonbyte.dev/login/oauth/callback`); turns on signing in with GitHub    |
| Environment `production`, secret   | `OAUTH_CLIENT_SECRET`   | optional: that app's client secret; set both or neither                                                                                    |
| Environment `production`, variable | `WORKER_URL`            | `https://git.wonbyte.dev`                                                                                                                  |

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

### Rules

- Always deploy with `wrangler deploy` (the script does): `exports`
  declares the Durable Object class, so `wrangler versions upload` and
  gradual rollouts are rejected.
- A rollback cannot cross a deploy that changed the `exports` block.
- Catalog record shapes must stay readable by the previous version, since
  a rollback runs old code against new data: add fields, never repurpose.

## Code layout

| File                                                                   | Purpose                                                        |
| ---------------------------------------------------------------------- | -------------------------------------------------------------- |
| `src/index.ts`                                                         | Worker entry: git, then UI pages, then the API; queue handler  |
| `src/ci/config.ts`                                                     | The `.ore/ci.json` format and its validation                   |
| `src/ci/trigger.ts`, `client.ts`, `contract.ts`                        | Starting runs, the ore-ci client and the shared contract       |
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
| `src/ui/api.ts`, `domain.ts`, `views.ts`                               | The UI's API queries and their schemas; shared views           |
| `src/ui/render.ts`                                                     | Server rendering of a page request                             |
| `ui/client.ts`, `ui/vite.config.ts`                                    | The browser entry (hydration) and its build                    |
| `public/ui/style.css`                                                  | The UI's stylesheet, served as a static asset                  |
| `src/catalog/stratadb.ts`                                              | Typed stratadb HTTP client with conditions and retries         |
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
| `scripts/deploy.sh`, `scripts/smoke.mjs`                               | Deploy with secrets; read-only smoke test                      |
| `docs/runbook.md`                                                      | Operating instructions                                         |

## Roadmap

| Step | Scope                                                                                                             | State |
| ---- | ----------------------------------------------------------------------------------------------------------------- | ----- |
| 1    | Git hosting over smart HTTP on Artifacts, PATs, users, orgs, repositories, branch rules, push events, CI/CD       | done  |
| 2    | Repository import from public HTTPS remotes via Artifacts `import()`                                              | done  |
| 2b   | Force-push protection (verify after apply, revert on violation) and tag rules                                     | done  |
| 2c   | Per-ref rejection for pushes refused before forwarding                                                            | done  |
| 2d   | Refs API: branches and tags listed, created and deleted through the control plane                                 | done  |
| 3    | ore-native CI: `.ore/ci.json` pipelines run by `@cloudflare/ci` (Workflows, Sandbox), started from the push queue | done  |
| 3b   | CI secrets for admin-only refs, step filters, a Node.js 26 runner image, ore's own pipeline deploying ore         | done  |
| 3c   | Mirror pushes to another remote (GitHub) through ore-ci; GitHub deploys only ore-ci                               | done  |
| 3d   | Parallel CI steps (`needs`), CI status on branches and tags in the refs API                                       | done  |
| 4a   | Pull requests: open, compare (commits, diffs), merge, squash or fast-forward, `requireCiPass`                     | done  |
| 4b-1 | Agent users, reviews with structured findings, threads, required approvals/checks/threads, merge blockers         | done  |
| 4b-2 | Checks API (`<login>/<name>` with annotations), applying suggestions as a commit                                  | done  |
| 4b-3 | Event feed: pull request and push events readable by agents                                                       | done  |
| 4c   | Issues, numbered with pull requests; labels; comments; closing issues from a merge                                | done  |
| 4d-1 | Browsing API: directory listings and file text at a branch, tag or commit                                         | done  |
| 4d-2 | Browser sessions: sign in with a token into a read-only session cookie                                            | done  |
| 4d-3 | Web UI rendered by the Worker with Effect UI: repositories, files, pull requests, issues; hydrated in the browser | done  |
| 5a   | Git LFS: batch API and basic transfers, objects in R2                                                             | done  |
| 5b   | Sign in with GitHub: OAuth with PKCE for linked accounts; a settings page to link and unlink                      | done  |
| 5c   | SSH keys: users add, list and delete public keys (settings page and API)                                          | done  |
| 5d   | SSH gateway: git over SSH through Spectrum, a Worker connect() handler and a Container                            | done  |
| 6a   | Writes from the web UI: CSRF-checked forms; open, comment on, close and reopen issues                             | done  |
| 6b   | Pull requests from the web UI: review, approve, merge, close and reopen; reply to and resolve threads             | done  |
| 6c   | Accounts from the web UI: create repositories; list, create and revoke tokens                                     | done  |
| 6d   | Open a pull request from the web UI, choosing its branches                                                        | done  |
| 6e   | Labels and assignees from the web UI: create labels, set an issue's labels and assignees                          | done  |
| 6f   | Repository settings from the web UI: description, visibility, default branch, collaborators, branch rules         | done  |
| 6g   | A pull request's commits and changed files (unified diffs) in the web UI                                          | done  |
| 6h   | A repository's history, branches and tags in the web UI                                                           | done  |
| 6i   | CI in the web UI: runs, a run's steps and logs; start a run and re-run one                                        | done  |
| 6j   | CI secrets and the push mirror in repository settings                                                             | done  |
| 6k   | Edit issues, pull requests and issue comments from the web UI                                                     | done  |
| 6l   | Create and delete branches from the web UI                                                                        | done  |
| 6m   | Review threads on lines of a pull request's Files changed tab in the web UI                                       | done  |
| 6n   | Create and delete tags from the web UI                                                                            | done  |
| 6o   | Delete a repository from its settings page                                                                        | done  |
| 6p   | Organizations in the web UI: create one, see and manage its members                                               | done  |
| 6q   | Import a repository from the web UI, and show an import's state                                                   | done  |
| 6r   | Dismiss a review from the web UI, and show who dismissed it and why                                               | done  |
| 6s   | A labels page: change a label's colour and description, or delete it                                              | done  |
| 6t   | Apply review suggestions from the web UI as one commit                                                            | done  |
| 6u   | Repository activity page from the event feed                                                                      | done  |
| 6v   | Checks on the pull request page and a page per posted check                                                       | done  |
| 6w   | Edit review thread comments and replies from the web UI                                                           | done  |
| 6x   | Filter the issue list by label, assignee and author                                                               | done  |
| 6y   | Commit page with message, parents, checks and diff                                                                | done  |
| 6z   | Filter the pull request list by author and base branch                                                            | done  |
| 6aa  | Branch rules listed in words and edited one at a time in fields                                                   | done  |
| 6ab  | Compare two refs, and open a pull request from the comparison                                                     | done  |
| 6ac  | Edit and create text files from the web UI as commits to a branch                                                 | done  |
| 6ad  | Delete files from the API and the web UI as commits to a branch                                                   | done  |
| 6ae  | Fork a repository from the API and the web UI                                                                     | done  |
| 6af  | Star repositories, list stargazers and your own stars                                                             | done  |
| 6ag  | Milestones: plan issues towards a date, with progress                                                             | done  |
| 6ah  | Per-file history: the commits that changed a file or directory                                                    | done  |
| 6ai  | Watch repositories; notifications of issue and pull request activity                                              | done  |
| 6aj  | Outgoing webhooks: signed JSON deliveries of a repository's events                                                | done  |
| 6ak  | Releases: tags with notes and downloadable files                                                                  | done  |
| 6al  | Rename and transfer repositories; earlier names keep answering                                                    | done  |
| 6am  | Forks list per repository                                                                                         | done  |
| 6an  | Pull requests from forks                                                                                          | done  |
| 6ao  | Blame                                                                                                             | done  |
| 6ap  | Code search within a repository                                                                                   | done  |
| 6aq  | Draft pull requests                                                                                               | done  |
| 6ar  | Archive a repository: read-only until unarchived                                                                  | done  |
| 6as  | CODEOWNERS: owners on a pull request's files, and a branch rule requiring their approval                          | done  |
| 6at  | Auto-merge: merge a pull request on its own once nothing blocks it                                                | done  |
| 6au  | Mentions: notify `@login`, and link `@login` and `#N` in Markdown                                                 | done  |
| 6av  | Issue and pull request templates                                                                                  | done  |
| 6aw  | Reactions on issues, pull requests and comments                                                                   | done  |
| 6ax  | Explore public repositories; topics                                                                               | done  |
| 6ay  | Lock conversations                                                                                                | done  |
| 6az  | Update a pull request's branch; require up-to-date heads                                                          | done  |
| 6ba  | Issue and pull request timelines                                                                                  | done  |
| 6bb  | Review requests                                                                                                   | done  |
| 6bc  | Pinned issues                                                                                                     | done  |
| 6bd  | Transferring issues                                                                                               | done  |
| 6be  | Your work: issues and pull requests across repositories                                                           | done  |
| 6bf  | Syntax highlighting in files, diffs, blame and search                                                             | done  |
| 6bg  | Keyboard shortcuts                                                                                                | done  |
| 6bh  | Teams: groups of an organisation's members, repository access for a team, `@org/team` in CODEOWNERS               | done  |
| 6bi  | Team review requests and `@org/team` mentions                                                                     | done  |
| 6bj  | Search across repositories                                                                                        | done  |
| 6bk  | Saved replies and a command palette                                                                               | done  |
| 6bl  | Passkeys and two-factor sign-in                                                                                   | done  |
| 6bm  | Authenticator app codes and recovery codes                                                                        | done  |
| 6bn  | Full-text search index of issues and pull requests                                                                | done  |
| 6bo  | Repository insights: contributors and commits by week                                                             | done  |
| 6bp  | Repository wiki with page history                                                                                 | done  |
| 6bq  | Repository discussions with answers and upvotes                                                                   | done  |
| 6br  | Gists: shareable snippets with revisions                                                                          | done  |

Client-side tooling such as [git-twig](https://github.com/leostera/git-twig)
(reflink-shared worktrees) works with ore as with any remote; it will be
recommended in the CI runner image when step 3 lands.
