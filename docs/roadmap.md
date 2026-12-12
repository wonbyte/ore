# Roadmap

ore was built in numbered steps; each row is one shipped piece.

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
| 3e   | Pull mirrors: keep a repository up to date from another remote each hour, as an ore-ci run                        | done  |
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
| 6bs  | Merge queue: pull requests land one at a time, each tested by CI on top of the branch                             | done  |
| 6bt  | Project boards: issues, pull requests and notes in columns                                                        | done  |
| 6bu  | Verified commits: SSH-signed commits checked against users' keys and verified addresses                           | done  |
| 6bv  | Organisation audit log: member, team and repository changes for its admins                                        | done  |
| 6bw  | Browser file upload: many files of any kind into a directory as one commit                                        | done  |
| 6bx  | Rich diffs: changed words marked within lines, images before and after                                            | done  |
| 6by  | Indexed code search: every default branch in a trigram index, searched per repository and across ore              | done  |
| 6bz  | Contribution graph on user profiles                                                                               | done  |
| 6ca  | Template repositories: generate a new repository from a template's files                                          | done  |
| 6cb  | Rate limits per client address: sign-in attempts, token requests and everything else                              | done  |
| 6cc  | SSH capacity: a pool of gateways that start under load and stop when idle                                         | done  |
| 6cd  | Security rules: semguard checks five of ore's security invariants in `npm run check`                              | done  |
| 6ce  | Code index spec: spock checks the sync and the searches; fenced lease, in-place changes clear the commit          | done  |
| 6cf  | Secret scanning: pushes and browser edits that add a credential are refused; writers allow findings with a reason | done  |
| 6cg  | Code navigation: function and type names link to where they are defined and used, from the code index             | done  |
| 6ch  | Stacked pull requests: the stack shown on each, and those on a merged one moved onto its base                     | done  |
| 6ci  | Deploy keys: SSH keys that fetch, or push, one repository and nothing else                                        | done  |
| 6cj  | npm registry: scoped packages linked to a repository, with its access                                             | done  |
| 6cl  | Container registry: OCI images named after their repository, with its access                                      | done  |
| 6cm  | Browser workspace: edit, create, rename and delete several files and commit them together                         | done  |
| 6cn  | Web UI speed: versioned assets cached a year, data prefetched on link hover, a gzipped size budget in the check   | done  |
| 6co  | Status page, daily git snapshots kept 14 days, a daily restore drill, restoring a snapshot as a repository        | done  |
| 6cp  | CI: test halves split by measured time per file, the web UI built once per run, skipped when unchanged            | done  |
| 6cq  | Scheduled CI runs: cron schedules in `.ore/ci.json` run the default branch, without secrets                       | done  |
| 6cr  | CI inputs: values a run started by hand sets, given to every step as `INPUT_<NAME>`                               | done  |
| 6cs  | Deployment environments: refs that may deploy, reviewers who approve, secrets of their own, deployment history    | done  |
| 6ct  | GitHub import of labels, milestones, issues, pull requests and comments, under their GitHub numbers               | done  |
| 6cu  | Dependency alerts: package-lock.json checked against OSV advisories on push and daily, dismissed with a reason    | done  |
| 6cv  | Organisations that require two-factor sign-in: access held back, membership kept, until it is on                  | done  |
| 6cx  | Merge previews: CI on the merge of a pull request into its base as both stand, without merging                    | done  |
| 6cw  | CI test reports: JUnit XML from a step, passed or failed, read into counts and failed cases on the run's page     | done  |
| 6cy  | CI bisect: the commit that broke a branch's pipeline, found by CI runs on halves                                  | done  |
| 6cz  | Releases from tags: a passed tag run's release steps attach their outputs                                         | done  |
| 6ck  | Static sites: a public repository's branch folder served at `<owner>.wonbyte.dev/<repo>/`                         | done  |
| 6da  | Batched merge queue: up to 10 pull requests tested in one CI run, failures found by halving the batch             | done  |
| 6db  | Scheduled steps: a step's own cron schedule runs it with its needs and secrets                                    | done  |

## Next: first class for agents

Planned, in this order: 7a and 7b first, so an agent lands work with a
narrow token and a human approval instead of an admin's.

| Step | Scope                                                                                                        | State |
| ---- | ------------------------------------------------------------------------------------------------------------ | ----- |
| 7a   | Agents queue their own pull requests: a branch rule lets writers queue, and a human approval is the gate     | done  |
| 7b   | Fine-grained tokens: chosen repositories, chosen actions, a short expiry; agents get only those              | done  |
| 7c   | An API for every setting: webhooks, branch rules, release files and mirrors writable as JSON, not only forms | done  |
| 7d   | One machine-readable API description (OpenAPI), JSON errors with stable codes, idempotency keys on POSTs     | done  |
| 7e   | Waiting without polling: a live stream (SSE) or long poll on the event feed                                  | done  |
| 7f   | ore as a remote MCP server: browse and search code, open pull requests, read CI, post review findings        | done  |
| 7g   | CI for agents fixing failures: step logs and failed cases by API, a command to run a failed step locally     | done  |
| 7h   | Provenance and limits per agent: owner and session on its work, its own quotas, a page of what it did        | done  |
| 7i   | Docs for agents: `llms.txt`, and an `AGENTS.md` convention for how to build, check and land a change         | done  |

Client-side tooling such as [git-twig](https://github.com/leostera/git-twig)
(reflink-shared worktrees) works with ore as with any remote; the CI
runner image does not include it.

## Next: bring your own Cloudflare

ore as a forge anyone can install on their own Cloudflare account, so it
bills there and not on git.wonbyte.dev. git.wonbyte.dev stays one instance
with no open sign-ups. A command-line installer comes first, then a site
that drives it.

Each install runs its own stratadb, ore-ci and ore. It needs Workers Paid:
Artifacts and Containers are Paid only, and Free CPU limits are too low
for git. Mail, SSH, GitHub sign-in and static sites stay optional, as they
are in the code today.

In this order:

| Step | Scope                                                                                                               | State   |
| ---- | ------------------------------------------------------------------------------------------------------------------- | ------- |
| 8a   | stratadb deployments described in `deploy/<name>.json`, not in `wrangler.jsonc`                                     | done    |
| 8b   | ore and ore-ci the same way: no zone route, pinned ids, domains or names of this instance in the configuration      | done    |
| 8c   | CI optional: an install without ore-ci has no CI pages or runs, and says so                                         | done    |
| 8d   | ore-ci stores outputs through its R2 binding, so an install needs no R2 S3 key                                      | done    |
| 8e   | Container images for SSH and CI published to Docker Hub, so an install builds nothing                               | planned |
| 8f   | `ore-cli preflight`: the account's plan, R2, Artifacts, Containers and zone checked read-only, each gap explained   | done    |
| 8g   | `ore-cli install` and `upgrade`: resources, then stratadb, ore-ci and ore, with generated tokens and a health check | done    |
| 8h1  | Install site (`install/`): a prefilled token link, then preflight on the pasted token, which it never keeps         | done    |
| 8h2  | The install site runs an install on the visitor's account                                                           | planned |
| 8h3  | Opt-in automatic upgrades from the install site, with rollback                                                      | planned |

Automatic upgrades (8h3) are opt-in. They use a token limited to the
install's account and resources, stored encrypted and revocable at any
time. Every upgrade is checked for health and rolled back on failure, and
rolled out to installs in stages.
