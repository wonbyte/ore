# ore runbook

How to operate ore: what to look at, what each failure means, and what
could only be verified locally.

## Where things are

| Thing                       | Where                                                                                                                                                                       |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Worker                      | `ore-production`, custom domain `git.wonbyte.dev`                                                                                                                           |
| Objects and refs            | Artifacts namespace `ore`, one repository per ore repository named `<owner>--<name>`                                                                                        |
| Catalog                     | `stratadb-production` (service binding `STRATADB`); keys start with `{ore:` and are documented in `src/catalog/model.ts`                                                    |
| Token cache and push outbox | Durable Object class `RepoObject`, one object per Artifacts repository name                                                                                                 |
| Push events                 | Queue `ore-push-events-production`, dead letters in `ore-push-events-production-dlq`                                                                                        |
| Logs                        | Workers Logs, one JSON object per line; filter on `requestId`, `event`, `owner`, `repo`                                                                                     |
| Rate limits                 | Workers rate limiting bindings `RATE_SIGNIN` (namespace 2001, 20/min), `RATE_TOKEN` (2002, 3,000/min), `RATE_ANON` (2003, 600/min), per client address (`src/ratelimit.ts`) |

## Static sites

Static sites (docs/how-it-works.md, "Static sites") answer at every other
host of `wonbyte.dev`. Three pieces make that, besides the
`SITES_DOMAIN` var:

1. The route `*.wonbyte.dev/*` to `ore-production`, from the `sites`
   setting in `deploy/production.json` (each deploy sets the Worker's
   routes from the configuration generated from it).
2. Routes with no Worker for `www.wonbyte.dev/*`, `db.wonbyte.dev/*`,
   `docs.wonbyte.dev/*` and `git.wonbyte.dev/*`, made once in the zone.
   A route outranks a Custom Domain on the same host, and the more
   specific pattern wins, so these keep each host with its own Worker
   (ore's own host stays on its Custom Domain). **A new subdomain served
   by anything else needs one too**, made before the record or Worker that
   serves it, or ore answers it as a site that does not exist (404).
3. A proxied wildcard DNS record `*` (AAAA `100::`), so hosts without a
   record of their own reach the route. Hosts with their own records
   (`ssh` on Spectrum, the mail records) keep them. The zone's
   `*.wonbyte.dev` certificate covers one level, which is why an owner's
   name must be one DNS label.

**Sites are off in production for now**: `SITES_DOMAIN` is unset and the
wildcard DNS record does not exist, because a site's scripts would share
ore's registrable domain (one could flood `wonbyte.dev` with cookies and
lock visitors out of ore). The route and the routes with no Worker are in
place. Turning sites on means setting `SITES_DOMAIN` (`"serve": true` in
the `sites` setting of `deploy/production.json`) and adding the record,
or better, serving them from a domain of their own.

To turn sites off in an emergency, delete the wildcard DNS record: no
site host resolves, and nothing else changes.

## Reading the logs

Every request logs one `request` line with the route pattern, method,
status and duration. Concrete paths, query strings, bodies and token
secrets are never logged. Events worth alerting on:

| Event                                                                                                      | Meaning                                                                                                                                                                                                     | Action                                                                                                                                                                             |
| ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `request.failed`                                                                                           | A 5xx answer; `detail` holds the upstream status or message the client did not see                                                                                                                          | Read `code` and `detail`                                                                                                                                                           |
| `request.crashed`                                                                                          | An unexpected exception                                                                                                                                                                                     | A bug; the stack is in the line                                                                                                                                                    |
| `ssh gateway: full`                                                                                        | Every SSH gateway in the pool had `SSH_GATEWAY_CONNECTIONS` connections open, so an SSH connection was closed                                                                                               | Raise `ssh.instances` (the container's `max_instances` follows) or `ssh.connections` in `deploy/production.json`                                                                   |
| `ssh gateway: stop failed`                                                                                 | An idle SSH gateway's container could not be stopped; its alarm tries again when it next goes idle                                                                                                          | None unless frequent                                                                                                                                                               |
| `ssh gateway: admit failed`                                                                                | A gateway's Durable Object could not be asked for room; the next gateway was tried                                                                                                                          | None unless frequent                                                                                                                                                               |
| `request.refused` with `code: rate_limited`                                                                | A client address went over a rate limit; `detail` names the tier (`signin`, `token`, `anonymous`). The address is not logged                                                                                | None for a burst; a steady stream of `signin` is someone guessing at sign-in. Raise a limit in `wrangler.jsonc` if real users (one office behind one address) hit `anonymous`      |
| `git.upstream_rejected_token`                                                                              | Artifacts refused the cached token                                                                                                                                                                          | The cache is dropped automatically; if it repeats, a token was revoked out of band or the Artifacts repository was replaced. Compare `artifactsName` in the catalog with Artifacts |
| `artifacts.storage_missing`                                                                                | The catalog knows a repository whose Artifacts storage is gone; the client got 502 "repository storage is missing"                                                                                          | See "An orphaned catalog entry" below                                                                                                                                              |
| `artifacts.failed`                                                                                         | An Artifacts call failed with an unexpected code                                                                                                                                                            | Read `code` and `detail`                                                                                                                                                           |
| `git.push_refused`                                                                                         | Policy refused the refs under `refs` (reasons under `reasons`) before forwarding; with `atomic` the whole push was refused. Named `git.push_rejected`, with single `ref`/`reason` fields, before 2026-12-02 | Expected; the client saw the reasons in its status report. Update saved queries for the old name                                                                                   |
| `refs.update_refused`                                                                                      | A refs API write was refused by Artifacts after policy passed. `failed to update ref` means the ref changed under the caller (client got 409); any other reason was passed on as 422                        | Expected under concurrent writes; repeated 422s with an unusual reason are worth reading                                                                                           |
| `pull.opened`, `pull.edited`, `pull.closed`, `pull.reopened`, `pull.merged`                                | A pull request changed (`by` is empty for a merge ore noticed outside its merge route)                                                                                                                      | None; an audit trail. Each is also a `pull_request` event in the outbox                                                                                                            |
| `pull.reviewed`, `pull.review_dismissed`, `pull.commented`, `pull.thread_resolved`, `pull.thread_reopened` | Review activity on a pull request                                                                                                                                                                           | None; an audit trail and `pull_request` events                                                                                                                                     |
| `check.created`, `check.updated`                                                                           | A check was posted on a commit, or its status or conclusion changed                                                                                                                                         | None; an audit trail and `check` events                                                                                                                                            |
| `check.event_failed`                                                                                       | A check changed but its event could not be queued in the outbox                                                                                                                                             | Check the repository's Durable Object; the check itself is recorded                                                                                                                |
| `events.check`                                                                                             | The queue consumer received a check event; nothing else consumes them yet                                                                                                                                   | None                                                                                                                                                                               |
| `pull.suggestion_resolve_failed`                                                                           | Suggestions were committed to the head branch but a thread could not be marked applied                                                                                                                      | Resolve the thread by hand; the commit is on the branch                                                                                                                            |
| `pull.event_failed`                                                                                        | A pull request changed but its event could not be queued in the outbox                                                                                                                                      | Check the repository's Durable Object; the change itself is recorded                                                                                                               |
| `events.pull_request`                                                                                      | The queue consumer received a pull request event; nothing else consumes them yet                                                                                                                            | None                                                                                                                                                                               |
| `ci.run_started`                                                                                           | ore asked ore-ci to run a commit (`created` false when the commit had run before)                                                                                                                           | None; informational                                                                                                                                                                |
| `ci.start_failed`                                                                                          | ore could not reach ore-ci to start a run; the run is recorded as not started                                                                                                                               | Check ore-ci (see below); the run can be started again with `POST .../ci/runs`                                                                                                     |
| `ci.trigger_failed`                                                                                        | Reading a pipeline file or the repository failed in the queue consumer; nothing was started                                                                                                                 | Transient unless it repeats; the run can be started through the API                                                                                                                |
| `ci.status_unavailable`                                                                                    | The runs list could not read statuses from ore-ci and showed them as `unknown`                                                                                                                              | Check ore-ci                                                                                                                                                                       |
| `ci.mirror_started`, `ci.mirror_failed`, `ci.mirror_set`, `ci.mirror_deleted`                              | A mirror run started or could not start; an admin changed the mirror                                                                                                                                        | A failed start is also in the run history as `not_started`; check ore-ci, then the token secret                                                                                    |
| `ci.secret_set`, `ci.secret_deleted`                                                                       | A repository admin changed a CI secret (the name only, never the value)                                                                                                                                     | None; an audit trail                                                                                                                                                               |
| `ci.record_failed` (ore-ci)                                                                                | ore-ci could not write a step record to R2; the run itself is unaffected                                                                                                                                    | Check the bucket and the R2 keys                                                                                                                                                   |
| `invite.created`, `invite.revoked`, `user.joined`                                                          | An invitation was made or revoked (by whom); someone joined (`via` invite or github, `invited`)                                                                                                             | None                                                                                                                                                                               |
| `invite.org_failed`, `join.github_taken`                                                                   | A new account was made but could not join its invitation's organisation, or its GitHub account was linked elsewhere meanwhile                                                                               | Add the member by hand, or have them link GitHub from settings                                                                                                                     |
| `join.incomplete`                                                                                          | A new account was made but its first token was not; the invitation was released                                                                                                                             | Issue the login a token with `POST /admin/users/:login/tokens` and send it to them, or let them join again with another username                                                   |
| `ci.run_finished`                                                                                          | ore-ci reported a run's end; an `ore/ci` check event went on the repository's outbox                                                                                                                        | None                                                                                                                                                                               |
| `ci.callback_refused`                                                                                      | A report named a run the repository never recorded (`unknown run`) or was malformed                                                                                                                         | Rare: a run started before a repository was deleted and remade. Frequent: compare ore and ore-ci versions                                                                          |
| `ci.report_failed` (ore-ci)                                                                                | ore-ci could not reach ore's `CiCallback` (ore not deployed yet, or an older ore without it)                                                                                                                | None while deploys roll out: auto-merges wait for the sweep. Otherwise check ore-ci's `ORE` binding                                                                                |
| `ci.run_failed` (ore-ci)                                                                                   | A run's pipeline failed; `message` is why (a step's failure, or the Workflow cut short, such as "Durable Object reset because its code was updated"). ore's CI page shows the same reason                   | A step's failure: its log. A reset or a hang outside any step: restart the run; frequent ones mean a step runs too long                                                            |
| `admin.site_admin`, `admin.suspended`, `admin.restored`                                                    | A site administrator made or unmade one (`by`, `login`, `siteAdmin`), suspended an account or restored one                                                                                                  | None; a suspension nobody expected: restore it from `/settings/admin` and find out who (`by`)                                                                                      |
| `email.code_sent`, `email.verified`                                                                        | A user asked for a code to an address; a user confirmed one                                                                                                                                                 | None                                                                                                                                                                               |
| `email.send_failed`, `email.settings_failed`                                                               | An email could not be sent (`kind` is `verification` or `notification`), or a user's settings could not be read; notifications stay in the inbox                                                            | Frequent: check Email Service in the dashboard (the domain's DNS, the daily quota, suppressions)                                                                                   |
| `github.linked`, `github.unlinked`                                                                         | A user linked or unlinked the GitHub account they sign in with                                                                                                                                              | None                                                                                                                                                                               |
| `github.exchange_failed`                                                                                   | Signing in with GitHub failed at GitHub: `kind` is `refused` (a bad, used or expired code; `reason` is GitHub's error code) or `unavailable` (GitHub unreachable or odd)                                    | Frequent `refused` with `incorrect_client_credentials`: rotate `OAUTH_CLIENT_SECRET` (a CI secret of `wonbyte/ore`) and redeploy; frequent `unavailable`: check githubstatus.com   |
| `lfs.batch`, `lfs.uploaded`                                                                                | A Git LFS batch was answered (operation and object count); an object was stored (its size)                                                                                                                  | None                                                                                                                                                                               |
| `lfs.upload_refused`                                                                                       | R2 refused an LFS upload, normally because the body did not match its oid                                                                                                                                   | None unless frequent: a client sending corrupt objects                                                                                                                             |
| `lfs.purged`, `lfs.purge_failed`                                                                           | A deleted repository's LFS objects were removed, or removing them failed                                                                                                                                    | None: leftover objects are unreachable; remove them by prefix if storage matters                                                                                                   |
| `code_index.failed`                                                                                        | A code index sync failed (a storage read or a D1 write); the index is left as it was                                                                                                                        | None unless frequent: the next push or search asks again; check D1 and Artifacts                                                                                                   |
| `code_index.lease_lost`                                                                                    | A code index sync outlived its five-minute lease and another took it, so it stopped; its changes since then did not land                                                                                    | None unless frequent: the other sync carries on. Frequent means syncs run long (very large trees, slow reads)                                                                      |
| `code_index.dropped`                                                                                       | A code index sync stopped because its repository's index was dropped (the repository was deleted or renamed away)                                                                                           | None                                                                                                                                                                               |
| `code_index.request_failed`                                                                                | A push could not ask for a code index sync (the queue refused the message)                                                                                                                                  | None: the next search of the repository asks again                                                                                                                                 |
| `code_index.unavailable`                                                                                   | The code index could not be read, so a repository search read files instead                                                                                                                                 | Check the `SEARCH` D1 database                                                                                                                                                     |
| `contributions.read_failed`                                                                                | An event's contribution could not be counted (a repository or log read failed); it is skipped                                                                                                               | None unless frequent: check Artifacts and the catalog                                                                                                                              |
| `contributions.write_failed`                                                                               | Contributions could not be written to D1; those are lost from profile graphs                                                                                                                                | Check the `SEARCH` D1 database                                                                                                                                                     |
| `contributions.unavailable`                                                                                | A profile's contributions could not be read from D1; the graph is left out                                                                                                                                  | Check the `SEARCH` D1 database                                                                                                                                                     |
| `audit.write_failed`                                                                                       | An organisation's audit log entry could not be written (the change itself was made)                                                                                                                         | Check stratadb; the request log still has the change                                                                                                                               |
| `ci.api_failed` (ore-ci)                                                                                   | An ore-ci route failed; ore answered 502                                                                                                                                                                    | Read `message`                                                                                                                                                                     |
| `git.push_record_failed`                                                                                   | The push succeeded but handing its events to the outbox failed                                                                                                                                              | The history misses that push; nothing is lost upstream                                                                                                                             |
| `outbox.send_failed`                                                                                       | The outbox could not deliver to the queue; it retries with backoff up to five minutes apart                                                                                                                 | Check the queue exists and is healthy; events wait durably in the Durable Object                                                                                                   |
| `events.record_failed`                                                                                     | The consumer could not write push history                                                                                                                                                                   | Messages retry (5 times) then land in the dead-letter queue                                                                                                                        |
| `events.stale`                                                                                             | Events for a deleted or re-created repository were dropped                                                                                                                                                  | Expected after deletes; informational                                                                                                                                              |
| `git.force_push_reverted`                                                                                  | A push rewrote a protected branch; the refs under `reverted` were restored, those under `failed` were not                                                                                                   | If `failed` is non-empty, restore the ref by hand (see below)                                                                                                                      |
| `git.secret_push_blocked`                                                                                  | A push added credentials no writer allowed; the refs under `refs` were reverted. `findings` names each kind, file, line and fingerprint, never the credential                                               | None for ore. The credential is leaked: whoever pushed it should revoke it where it was issued                                                                                     |
| `git.secret_scan_failed`                                                                                   | The scan of a push could not read storage; the push was let through unscanned                                                                                                                               | Transient unless it repeats; check Artifacts errors around the same time                                                                                                           |
| `git.secret_scan_partial`                                                                                  | A push was larger than the scan's bounds (100 refs, 300 files, 16 MiB, 1 MiB per file), or a ref named no commit; the rest was not scanned                                                                  | None                                                                                                                                                                               |
| `secret_scanning.commit_refused` / `secret_scanning.failed`                                                | A browser edit, upload or applied suggestion added a credential and was refused; or its scan failed and it went through                                                                                     | As for `git.secret_push_blocked` / `git.secret_scan_failed`                                                                                                                        |
| `git.revert_failed`                                                                                        | The revert request itself was refused or errored                                                                                                                                                            | Same; the client was told the ref could not be restored                                                                                                                            |
| `git.push_lock_busy`                                                                                       | A push to a protected branch waited 10 s for another and gave up                                                                                                                                            | Expected under concurrent pushes to one repository; the client got a report asking it to retry                                                                                     |
| `git.push_lock_expired`                                                                                    | A push held the lock longer than its upload budget (5 minutes), so another push may have interleaved                                                                                                        | Check `git.force_push_reverted` for a failed revert on the same repository                                                                                                         |
| `git.verify_failed`                                                                                        | Artifacts failed while the proxy was walking a pushed history; the protected updates were reverted and the client told to retry                                                                             | Transient unless it repeats; the push can simply be repeated                                                                                                                       |
| `repo.artifacts_delete_failed`                                                                             | A delete could not remove the Artifacts repository; the client got the error and the repository stays a `deleting` tombstone                                                                                | Repeat the DELETE; it resumes                                                                                                                                                      |
| `repo.storage_not_empty`                                                                                   | A create found an Artifacts repository with data under the name (a delete that never finished) and refused                                                                                                  | See "An orphaned Artifacts repository" below                                                                                                                                       |
| `repo.generate_cleanup_failed`                                                                             | A repository generated from a template could not be pushed, and removing it again failed; it is left marked `deleting`                                                                                      | Delete it (its settings page, or `DELETE /api/repos/:owner/:name`) to finish                                                                                                       |

## Failure modes

**Restore drill failed** (`backup.drill_failed`, backups degraded on
`/status`). Each failure names its snapshot and what went wrong. Run it
again with `POST /api/admin/backups/drill`; a snapshot still being taken
or a busy Artifacts passes the second time. A snapshot whose refs differ
from its copy's, or whose HEAD is unreadable, is damaged: restore the
repository from another snapshot (`GET /api/admin/backups?repo=...`).

**A repository deleted by mistake.** Find its last state with
`GET /api/admin/backups?repo=<owner>/<name>` (the `deleted` snapshot) and
restore it: `POST /api/admin/backups/restore` with `{ snapshot, owner,
name }` (the name it had is free again once deleted). Issues, pull
requests and settings live in the catalog: restore those from stratadb's
backups if they are needed too.

**stratadb down.** Every git and API route reads the catalog, so they all
answer 503 with `Retry-After`; only `/health` keeps working. Nothing in
Artifacts is affected. Pushes already accepted keep their events in the
outbox until the consumer can write. Restore stratadb first.

**stratadb busy (503 or 429).** The catalog client sends the same
request with the same idempotency key up to four times in all (three
retries), after a lost connection or an attempt that took over 10 s too,
waiting at least the `Retry-After` stratadb sends (1 s, plus up to half
again at random) when it is at most 2 s; a write whose
answer was lost is replayed, never applied twice or reported as a
conflict with itself. A longer `Retry-After` (a read-only window) is
passed straight to the client. A 409 from a commit is retried only when
stratadb names it `transaction_conflict` (or names nothing);
`idempotency_conflict` (a key
sent again with another body) is logged as an internal error, since it
is a bug in ore and no retry fixes it.

**Artifacts down.** API routes that only touch the catalog keep working;
git routes and content routes answer 502 or 503. No ore state needs repair
afterwards.

**ore-ci down or misconfigured.** Git and the API keep working. Pushes
are recorded; runs that could not start appear in the run history as
`not_started` with the reason, and can be started again with
`POST /api/repos/:owner/:name/ci/runs` once ore-ci is back. Runs that had
started continue in Workflows. Run lists show `unknown` statuses while
ore-ci cannot answer. A run whose steps all fail at container start, or
fail to snapshot, usually means the R2 keys or the bucket are wrong: check
the `ore-ci-production` Worker's logs.

**A CI step that hangs.** Two hangs have been seen inside the Sandbox
layer, about once per run, in any step. (1) The restore of the previous
step's workspace (about 190 MB for ore's own pipeline) never returns: the
last ore-ci log line is `sandbox.exec success test -c /dev/fuse` and no
`backup.restore` follows. (2) The command runs, but the wait for its exit
is cut off minutes later; the Workers runtime cancels the Workflow
invocation as hung and the step's error is "WritableStream RPC stub was
disposed without calling close()". Each step is retried twice, which has
absorbed every hang so far; a hang costs the step's timeout.

**A step that failed with "internal workflows error".** Workflows lost
the attempt: ore-ci's log shows the Workflow invocation cancelled,
often with "Durable Object reset because its code was updated" though
nothing was deployed, and in-flight attempts of the run fail together.
The container may have finished the command anyway; when it did,
ore-ci recorded the result under `runs/<run id>/attempts/<step>` in the
backup bucket and the retry replays it (`ci.attempt_replayed`, a
warning, and the step's log ends with a line saying so). A replay
reuses a recorded failure too: re-run the run (or restart it, which
ignores earlier records) to run the command again. A snapshot upload R2
refused once is retried in place (`ci.backup_retried`). Keep
`timeoutMinutes` close to what a step needs, and give steps that need
nothing a previous step built `"fresh": true` (no restore). The cause is
in @cloudflare/ci or the Sandbox SDK and is not yet known.

**Steps failing at once with no container.** A step fails within seconds
with "RPC session was shut down by disposing the main stub" or "WebSocket
upgrade failed: 503", and ore-ci logs "There is no container instance
that can be provided to this Durable Object": every instance of the
`ore-ci-production-cisandbox-production` container app is held. The
platform may still start a container for a step that already failed;
that orphan holds an instance with nothing to stop it, so the next steps
fail the same way. Since `SANDBOX_INSTANCE_TIMEOUT_MS` (180 s) gives a
container time to start, an orphan is rare. `ci/src/sandbox.ts` wakes
each sandbox every 5 minutes and, once its step has ended, destroys its
container again, so an orphan lasts at most 5 minutes; every sandbox is
destroyed 75 minutes after its step began (`ci.sandbox_reaped`, a
warning). To see orphans, list the app's instances (`instances-v2` in the
Containers API): each instance's `name` is its sandbox, named after the
step (`install-<uuid>`), and any `running` while no ore-ci run is, is an
orphan. The API cannot stop one instance, and a rollout restarts
orphans rather than removing them: wait for the heartbeat, or raise
`max_instances` for a while. Keep `max_instances` well above
the Workflow's concurrency limit times `MAX_CI_PARALLEL`.

**A run missing after a push.** The consumer records a batch's pushes,
acknowledges the messages, then starts their runs in the same invocation.
If that invocation is cut off in between, the pushes are in the history
but their runs were neither started nor recorded as not started. Start
them with `POST /api/repos/:owner/:name/ci/runs` (a run that did start
for the same commit, ref kind and steps is returned rather than
duplicated).

**Queue backlog or outage.** Pushes keep succeeding. Events wait in each
repository's Durable Object and are retried; history and `lastPushAt` lag.
Messages that the consumer could not process sit in the dead-letter queue
with the full event and can be replayed with a one-off producer.

**A user lost their last token.** Issue a new one with the operator token:

```sh
curl -X POST https://git.wonbyte.dev/admin/users/<login>/tokens -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" -d '{}'
```

The response holds an admin-scoped token with no expiry, shown once. Pass
`scope`, `expiresInDays` or `label` to narrow it. Each use is logged as
`audit.token_issued_by_operator`.

**A leaked PAT.** The user revokes it with `DELETE /api/user/tokens/:id`.
If the user cannot be reached, or should not be trusted to, issue them a
new token and revoke all their others in one call: the same request as
above with `{"revokeExisting":true}`. That writes a cutoff time on the
user's record, and every token whose lineage began before it stops
working at once. A token inherits its lineage from the token that minted
it, so tokens the leaked one minted are revoked too, including any minted
while the call was running. The response's `revokedBefore` is the cutoff.

After revoking, the call deletes the old token records, which frees the
user's 100-token limit, then issues the new token. A record the cleanup
could not delete is listed in `cleanupFailedTokenIds`; it is already
invalid, and repeating the call removes it. If the call fails after the
cutoff was written, the user holds no valid token until you repeat it,
which is safe to do. Each use is logged as `audit.token_issued_by_operator`
with the cutoff and the token ids removed.

**A lost or leaked ADMIN_TOKEN.** Generate a new value, set it as the
`ADMIN_TOKEN` CI secret of `wonbyte/ore` (docs/development.md, "ore on ore"),
and let ore's next deploy upload it, or deploy from a machine: a deploy
uploads secrets together with the code, so the new value takes effect
only then. Nothing else depends on it.

**Changing stratadb's API_TOKEN.** ore's `STRATADB_TOKEN` must always equal
stratadb production's `API_TOKEN`. stratadb, like ore, uploads its secrets
only when it deploys, so after changing it deploy stratadb, then set the
same value as ore's `STRATADB_TOKEN` CI secret and redeploy ore. Until
both run with the same value, every catalog call fails and the log shows
`request.failed` with detail `catalog rejected the Worker's credentials (401)`.

**A leaked PAT_PEPPER.** Rotate it (set the CI secret of `wonbyte/ore` again
and redeploy). Every existing token stops working, because stored
hashes no longer verify; users need new tokens from an operator.

**An orphaned Artifacts repository** (catalog says no, Artifacts says
yes). If it is empty, the next `POST /api/repos` for that owner and name
adopts it. If it holds data, the create is refused with 409 and
`repo.storage_not_empty`; decide whether the data must go, then:

```sh
npx wrangler artifacts repos delete <owner>--<name>
```

**An orphaned catalog entry** (catalog says yes, Artifacts says no). Git
and content routes answer 502 "repository storage is missing" and log
`artifacts.storage_missing`. `DELETE /api/repos/:owner/:name` removes the
entry; it tolerates the missing Artifacts repository.

**An import that never finishes.** A repository stays `importing` while
Artifacts answers `IMPORT_IN_PROGRESS` for its storage, for at most six
hours (`IMPORT_MAX_AGE_MS` in `src/catalog/imports.ts`); storage that is
not found at all counts as importing for the first two minutes
(`IMPORT_NOT_FOUND_GRACE_MS`), because Artifacts may register it a moment
after the import call returns. Past those, or when Artifacts drops the
import (for example a source over 1 GB or a file over 32 MiB), the next
read moves the record to `import_failed`, logs `repo.import_failed` with
the Artifacts code and the age, and the API shows the failure to its
admins, in GET and in their repository listing. The owner deletes it with
`DELETE /api/repos/:owner/:name`, which frees the name. If the storage is
still there after a given-up import, delete it by hand
(`npx wrangler artifacts repos delete <owner>--<name>`) before the name
is imported again; create and import both refuse to adopt storage that
has a source.

**A repository stuck in `deleting`.** The Artifacts delete failed. Repeat
the DELETE as the owner or a site admin; it resumes from the Artifacts
step. The name cannot be reused until it completes.

**A protected branch left rewritten.** `git.force_push_reverted` with a
non-empty `failed` list, or `git.revert_failed`, means a force push was
applied and could not be undone (for example Artifacts refused the
revert). The log line carries the ref; no push event was recorded, and
the client was told. To restore: as an admin, set `allowForcePush` on
the rule, push the old commit id to the ref, and unset the flag. The old
commits are still in Artifacts; a revert garbage-collects nothing.

**Every push to a protected branch answers "another push is in
progress".** The push lock in the repository's Durable Object expires on
its own: five minutes for the upload, renewed to one minute for the
verification once the upload is done. A Worker that died mid-push holds
it for at most that long, then it clears by itself.

## Known behaviour

- A refs API write (branch or tag created or deleted) is one receive-pack
  command sent to Artifacts with an empty packfile and the ref's current id
  as the old value. It appears in the push history and on the queue as a
  push by the caller. A write to a ref that a branch rule covers takes the
  repository's push lock (30 s), so it cannot land between a protected
  push and its revert; while a push holds the lock, the write waits up to
  10 s and then answers 409 with a retry hint. A target must be a commit:
  a blob, a tree, or a tag naming one is refused with 422.
- Listing branches or tags reads at most 4 MiB of `ls-refs` output; a
  repository with more refs than that is answered 422 by the list routes
  (git itself is unaffected).
- `git push` with `push.negotiate=true` prints
  `fatal: expected 'acknowledgments', received 'packfile'` followed by
  `warning: push negotiation failed; proceeding anyway with push`. The
  Artifacts protocol v2 `fetch` does not implement `wait-for-done`, so the
  negotiation probe gets a packfile instead of an acknowledgments section.
  The push itself is unaffected. Seen with git 2.43 against the local
  simulator; verify against production Artifacts.
- ore-ci keeps step records and logs in R2 under `runs/<id>/`. A restart
  hides the earlier attempt's records rather than deleting them; the
  bucket's lifecycle rule removes everything under `runs/` after 14 days,
  a week after Workflows forgets the run (the API then shows it as
  `expired`).
- CI outputs live beside the records, under `runs/<id>/outputs/`, and
  expire with them. A step that ends with "ore: the step's outputs could
  not be uploaded" packed them, but the sandbox's three writes through
  the bucket binding failed: the reason is in ore-ci's log as
  `ci.upload_failed` (R2 trouble, or a container that went away while
  its archive streamed out). The step is retried like any failure.
- Workspace snapshots: with ore-ci's optional `R2_ACCESS_KEY_ID` and
  `R2_SECRET_ACCESS_KEY` set they go over R2's S3 API, and a snapshot or
  restore that fails with an access error means that token lost Object
  Read & Write on the bucket, or `CLOUDFLARE_ACCOUNT_ID` was not passed at
  deploy (the endpoint is `<account>.r2.cloudflarestorage.com`). Deleting
  both secrets switches snapshots to the bucket binding; snapshots made
  before still restore.
- CI secrets: a run's secrets are sealed into it when it starts, so a
  rerun uses the values from then; after changing a secret, push a new
  commit or start a run for a ref whose tip has not run. Changing
  `CI_SECRETS_KEY` makes every stored secret unreadable (runs that need
  them are recorded as not started until they are set again). A step that
  prints a secret has it redacted in ore's log view, but @cloudflare/ci
  keeps raw step output in the Workflow instance, which Cloudflare account
  members can read for the instance's 7-day retention.
- Push events are delivered at least once. A consumer of the queue must
  tolerate duplicates; ore's own history consumer may record a push twice
  after a retry.
- A non-atomic push with some refs refused by policy still applies the
  others: the proxy forwards a rewritten command section with the original
  packfile. The packfile may carry objects only the refused refs needed;
  Artifacts keeps them as unreachable objects, as git does. The rewritten
  body goes upstream decoded and without a content-length (chunked), unlike
  an untouched push, which is forwarded byte for byte; a 411 or 413 that
  only partial pushes hit points here. An atomic push, or one whose every
  ref is refused, is refused whole. A force push caught after forwarding
  reverts only the offending refs, unless the push was atomic.
- Force-push protection verifies after Artifacts has applied the update,
  so a reader can see the rewritten tip for a few hundred milliseconds
  before the revert. Pushes to protected branches of one repository are
  serialised through its Durable Object lock; a push adding more than
  1,000 commits above a protected tip cannot be verified and is refused.
- Changing a repository's default branch in ore (`PATCH`) changes the
  branch that branch rules and the API default to. It does not move
  `HEAD` in Artifacts, because the binding offers no call for that, so a
  fresh clone still checks out the branch Artifacts was created with.
- Artifacts tokens are minted with a 1 hour TTL (`ARTIFACTS_TOKEN_TTL_SECONDS`)
  and renewed when less than a fifth remains. A transfer longer than
  twelve minutes could in principle outlive its token; Artifacts' 64 MiB
  push cap makes that unlikely.

## What has and has not been verified

Verified locally, in `npm run check` (inside workerd) and `scripts/e2e.sh`
(a real git 2.43 client against `wrangler dev` with the stratadb Worker at
the pinned commit and the Artifacts local simulator):

- clone, fetch, push, protocol v1 and v2, side-band status reports,
  gzip-encoded push bodies, git's postBuffer probe and chunked push bodies
  (a 3 MiB push with the default 1 MiB buffer), 150 refs in one push
  reaching the history through the outbox, a 900-ref rejection split
  across side-band packets, branch rules, scope caps and token lifetime
  clamping, anonymous access to public repositories, refusals for private
  ones, organisations and collaborators, delete then re-create starting
  empty, and missing storage mapped to 502.

Verified in production on 2026-12-01, from Workers Logs:

- the deploy workflow, the custom domain `git.wonbyte.dev` with its
  certificate, the service binding to `stratadb-production`, and the
  queue consumer with its dead-letter queue;
- creating a user and a repository, cloning, and pushing through real
  Artifacts, including a 3 MiB push with git's default buffer: the probe
  answered in 184 ms and the chunked body was forwarded and accepted in
  693 ms;
- push events reaching the history through the Durable Object outbox, the
  queue and the consumer, 6 to 7 seconds after each push (the queue's
  5-second batch wait is most of it).

Still not confirmed in production:

- CI end to end. The tests cover ore's side against a fake ore-ci and
  ore-ci's routes and records against fakes; nothing here has run a
  Workflow instance or a Sandbox container, because the development
  machine had no Docker daemon. The first push with `.ore/ci.json` after
  the first deploy is the first real run: check that it reaches `passed`,
  that a second step restores the first step's workspace, that a cache hit
  skips its command, and that a failing command fails the run with its
  log.

- side-band status reports and the `wait-for-done` behaviour above with
  other git clients, and the content types `readFile` returns;
- the dead-letter queue receiving a message, and the outbox's retry path;
- an import from production Artifacts of a repository large enough to
  still be `importing` when the request returns, and its time to ready;
- whether the request body limit of the `wonbyte.dev` zone plan (100 MB on
  Free and Pro) is ever hit; Artifacts' own 64 MiB push cap should make
  it moot;
- Workers Logs retention and the dashboard queries;
- behaviour during a Worker deploy while a push is in flight.
