# ore runbook

How to operate ore: what to look at, what each failure means, and what
could only be verified locally.

## Where things are

| Thing            | Where                                                                                   |
| ---------------- | --------------------------------------------------------------------------------------- |
| Worker           | `ore-production`, custom domain `git.wonbyte.dev`                                       |
| Objects and refs | Artifacts namespace `ore`, one repository per ore repository named `<owner>--<name>`    |
| Catalog          | `stratadb-production` (service binding `STRATADB`); keys per `src/catalog/model.ts`     |
| Token cache      | Durable Object class `RepoTokenCache`, one object per Artifacts repository name         |
| Push events      | Queue `ore-push-events-production`, dead letters in `ore-push-events-production-dlq`    |
| Logs             | Workers Logs, one JSON object per line; filter on `requestId`, `event`, `owner`, `repo` |

## Reading the logs

Every request logs one `request` line with `route`, `method`, `status` and
`durationMs`. Paths are never logged (they name repositories). Events worth
alerting on:

| Event                                    | Meaning                                                        | Action                                                                                                                                                                             |
| ---------------------------------------- | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `git.upstream_unreachable`               | Artifacts could not be reached                                 | Check Cloudflare status; the client got 502 and will retry                                                                                                                         |
| `git.upstream_rejected_token`            | Artifacts refused the cached token                             | The cache is dropped automatically; if it repeats, a token was revoked out of band or the Artifacts repository was replaced. Compare `artifactsName` in the catalog with Artifacts |
| `git.push_upstream_failed`               | Artifacts answered a push with a non-200                       | Usually a limit (64 MiB push, 1 GB repository, 32 MiB file); the client saw 502                                                                                                    |
| `git.push_record_failed`                 | The push succeeded but the catalog or queue update failed      | The repository's `lastPushAt` and history lag; nothing is lost upstream. Check stratadb health                                                                                     |
| `repo.artifacts_delete_failed`           | The catalog entry is gone but the Artifacts repository remains | Delete it by hand: `npx wrangler artifacts repo delete` (or the REST API) with the logged `artifactsName`                                                                          |
| `events.record_failed`                   | The consumer could not write push history                      | Messages retry (5 times) then land in the dead-letter queue                                                                                                                        |
| `request.crashed`                        | An unexpected exception                                        | A bug; the stack is in the line                                                                                                                                                    |
| `artifacts.failed` / `artifacts.crashed` | An Artifacts binding call failed outside the mapped codes      | Read the code and message in the line                                                                                                                                              |

## Failure modes

**stratadb down.** Every request except `/health` and public-repository
`info/refs` needs the catalog, so most requests answer 503 with
`Retry-After`. Nothing in Artifacts is affected. Restore stratadb first.

**Artifacts down.** API routes that only touch the catalog keep working;
git routes and content routes answer 502. No ore state needs repair
afterwards.

**Queue backlog.** Pushes keep succeeding; only `/pushes` history lags.
Drain by fixing whatever `events.record_failed` reports. Messages in the
dead-letter queue carry the full event and can be replayed with a one-off
producer.

**A leaked PAT.** Revoke it: `DELETE /api/user/tokens/:id` as the user, or
delete the `{pat:<id>}` key in stratadb. The token stops working on the
next request. There is no session to invalidate.

**A leaked PAT_PEPPER.** Rotate it (change the GitHub environment secret
and re-run Deploy). Every existing token stops working, because stored
hashes no longer verify; users need new tokens from an operator.

**An orphaned Artifacts repository** (catalog says no, Artifacts says
yes). `POST /api/repos` with the same owner and name adopts it: the handler
treats `ALREADY_EXISTS` as "reuse". If the objects must go, delete the
Artifacts repository first.

**An orphaned catalog entry** (catalog says yes, Artifacts says no). Git
routes answer 502 with `git.upstream_unreachable` or a 404 from Artifacts.
`DELETE /api/repos/:owner/:name` removes the entry and tolerates the
missing Artifacts repository.

## Known behaviour

- `git push` with `push.negotiate=true` prints
  `fatal: expected 'acknowledgments', received 'packfile'` followed by
  `warning: push negotiation failed; proceeding anyway with push`. The
  Artifacts protocol v2 `fetch` does not implement `wait-for-done`, so the
  negotiation probe gets a packfile instead of an acknowledgments section.
  The push itself is unaffected. Seen with git 2.43 against the local
  simulator; verify against production Artifacts.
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
(a real git 2.43 client against `wrangler dev` with the stratadb Worker and
the Artifacts local simulator):

- clone, fetch, push, protocol v1 and v2, side-band status reports,
  gzip-encoded push bodies, branch rules, scope caps, anonymous access to
  public repositories, refusals for private ones, token lifecycle,
  organisations and collaborators, push history through the queue.

Can NOT be reproduced locally and must be confirmed on the first
production deploy:

- the deploy workflow itself, including the custom domain and the service
  binding to `stratadb-production`;
- the production Artifacts service: whether its smart HTTP endpoint
  behaves exactly like the simulator for push (status reports in
  side-band, the `wait-for-done` behaviour above), its latency, and the
  `remote` URL shape embedded in catalog records;
- queue delivery timing and the dead-letter queue;
- whether the request body limit of the `wonbyte.dev` zone plan (100 MB on
  Free and Pro) is ever hit; Artifacts' own 64 MiB push cap should make
  it moot;
- Workers Logs retention and the dashboard queries;
- behaviour during a Worker deploy while a push is in flight.
