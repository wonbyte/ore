![ore logo: a faceted copper crystal around a commit node](https://git.wonbyte.dev/ui/logo.svg)

# ore

**A complete git forge that runs entirely on Cloudflare.** Repositories,
pull requests, code review, issues, CI and more, with no servers to run.

[git.wonbyte.dev](https://git.wonbyte.dev) · [Quick start](#quick-start) ·
[Features](#features) · [Documentation](#documentation)

## What is ore?

ore is a place to host your git repositories and work on them together,
the way you would on GitHub or GitLab. You push code over HTTPS or SSH,
review it in pull requests, track work in issues, and let CI test and
deploy every commit.

The difference is underneath. ore is a set of Cloudflare Workers: there
is no virtual machine, no database server and nothing to patch. Git
objects live in [Cloudflare Artifacts](https://developers.cloudflare.com/artifacts/),
everything else (users, repositories, issues, reviews) in the
[stratadb](https://github.com/wonbyte/stratadb) catalog, and CI runs in
Cloudflare containers. It scales to zero when nobody is using it and
serves every request from the edge close to you.

ore hosts itself: its own code lives at
[git.wonbyte.dev/wonbyte/ore](https://git.wonbyte.dev/wonbyte/ore), and its own
pipeline tests and deploys every change.

## Features

|                   |                                                                                                                                                                                                                                                               |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Code**          | Browse files with syntax highlighting, history, blame and indexed code search, per repository or across ore. Edit, create, upload and delete files in the browser. Branches, tags, compare views, Git LFS, imports, forks, template repositories and mirrors. |
| **Pull requests** | Line-by-line review threads on diffs that mark changed words and show images before and after, suggested changes you apply in one click, drafts, merge, squash or fast-forward, update branch and auto-merge when checks pass.                                |
| **Guard rails**   | Branch rules (required reviews, passing CI, up-to-date branches, no force pushes), CODEOWNERS, review requests to people and teams, Verified badges for SSH-signed commits, and repositories you can archive read-only.                                       |
| **Issues**        | Labels, milestones, project boards, assignees, templates, pinned issues, @mentions, reactions, locked conversations, issue transfer and a full timeline.                                                                                                      |
| **Community**     | Discussions, a wiki per repository, gists, stars, watching with an inbox of notifications, Explore with topics, a contribution graph on each profile, and releases with downloadable assets.                                                                  |
| **Automation**    | CI pipelines from a file in your repository, checks on every commit, encrypted CI secrets, webhooks, and a JSON API for everything the web UI does.                                                                                                           |
| **Teams**         | Organizations with members and teams, per-repository access for people and teams, an audit log for their admins, and a "Your work" page of everything waiting on you.                                                                                         |
| **Sign-in**       | Personal access tokens with scopes, passkeys, authenticator-app two-factor codes with recovery codes, and sign-in with GitHub.                                                                                                                                |
| **Fast to use**   | Keyboard shortcuts on every page (press `?`), a command palette (`Ctrl+K`, or `Cmd+K` on a Mac), saved replies, and search across every repository you can read.                                                                                              |

## Quick start

ore has no public sign-up yet: an operator creates each account and hands
you its first token. With that token:

**1. Sign in.** Open [git.wonbyte.dev](https://git.wonbyte.dev), choose
_Sign in_ and paste your token. On your settings page you can then add a
passkey, link your GitHub account, or turn on two-factor sign-in, so you
never need to paste a token again.

**2. Make a token for git.** On _Settings → Tokens_, create a token with
`write` scope. git uses it as a password; your operating system's
credential helper remembers it after the first push.

**3. Create a repository and push.** Choose the green **+** on your home
page to create the repository, then push your project to it:

```sh
git remote add origin https://git.wonbyte.dev/<you>/<project>.git
git push -u origin main
```

Prefer SSH? Add your public key on _Settings → SSH keys_, then use the
SSH address shown on each repository's page:

```sh
git clone ssh://git@ssh.wonbyte.dev/<you>/<project>.git
```

The first time, check that ssh shows the host key fingerprint
`SHA256:CR4pVr8T5xzfM7UFvlKMiJkcMu+rLdmqcx3v1X12/Zc`.

**4. Open a pull request.** Push a branch, then open the repository's
_Compare_ view, pick the two branches and choose _Open pull request_. Reviewers comment on lines, suggest changes and approve; the
merge button lists anything still blocking it.

**5. Turn on CI.** Commit a `.ore/ci.json` at the root of your repository:

```json
{
  "steps": [
    { "name": "install", "run": "npm ci", "cache": ["package-lock.json"] },
    { "name": "test", "run": "npm test" }
  ]
}
```

Every push now runs these steps in a fresh container, and the results
appear as checks on the commit and its pull request. See
[CI](docs/how-it-works.md#ci) for branch filters, parallel steps and
secrets.

## Using the API

Everything the web UI does goes through a JSON API that takes the same
tokens:

```sh
curl -H "Authorization: Bearer $ORE_TOKEN" https://git.wonbyte.dev/api/user
```

```sh
curl -H "Authorization: Bearer $ORE_TOKEN" \
  https://git.wonbyte.dev/api/repos/<owner>/<name>/pulls
```

A token's scope caps what it can do: `read` only reads, `write` also
pushes and comments, and `admin` can also create repositories and
organizations and manage tokens. Give scripts and CI the smallest scope
they need. The [API reference](docs/api.md) lists every endpoint.

### Use ore from Claude Code

ore is also a remote MCP server at `/mcp`, with tools to browse and
search code, open and review pull requests, file issues and read CI. Add
it to Claude Code with a token (a fine-grained one, limited to the
repositories and actions the agent needs, is best):

```sh
claude mcp add --transport http ore https://git.wonbyte.dev/mcp \
  --header "Authorization: Bearer <your ore token>"
```

Any MCP client that speaks Streamable HTTP and can send a header works
the same way. The [API reference](docs/api.md#mcp) lists the tools.

## How it's built

```mermaid
flowchart LR
    you(["git, browser or API client"])
    subgraph ore["ore Worker · git.wonbyte.dev"]
        web["web UI and JSON API"]
        git["git over HTTPS and SSH"]
    end
    artifacts[("Cloudflare Artifacts<br/>git objects and refs")]
    strata[("stratadb<br/>users, repositories,<br/>issues, reviews")]
    ci["ore-ci Worker<br/>Workflows and containers"]
    you --> web
    you --> git
    git --> artifacts
    web --> strata
    git --> strata
    web --> ci
    ci --> artifacts
```

- **One Worker serves everything** a person touches: the web UI (rendered
  on the server, then interactive in the browser), the JSON API and git.
  Every git request is checked against your permissions and the branch
  rules, then streamed straight to Artifacts.
- **A second Worker runs CI.** Each commit's pipeline is a Cloudflare
  Workflow, and each step runs in its own container.
- **One runtime dependency.** Besides its own code the ore Worker ships
  only [Effect](https://effect.website), whose Effect UI renders the
  pages, and every test runs inside the real Workers runtime.

The full design, from a single `git push` to how reviews decide what may
merge, is in [How it works](docs/how-it-works.md).

## Run your own ore

ore deploys to any Cloudflare account on the Workers Paid plan. You need
Node.js 26, a checkout of [stratadb](https://github.com/wonbyte/stratadb)
beside this repository, and a few secrets. To try it on your machine:

```sh
npm ci
cp .dev.vars.example .dev.vars
npm run build:ui
npx wrangler dev -c wrangler.jsonc -c ../stratadb/wrangler.jsonc
```

[Development and deployment](docs/development.md) covers the test suite,
the one-time production setup and how ore deploys itself.

## Documentation

| Guide                                             | What's in it                                                                                   |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| [How it works](docs/how-it-works.md)              | Every feature in depth: git, sign-in, pull requests, reviews, issues, CI, webhooks, the web UI |
| [API reference](docs/api.md)                      | Every endpoint, who may call it, and ore's limits                                              |
| [Development and deployment](docs/development.md) | Running ore locally, the tests, deploying to Cloudflare, ore on ore, and where the code lives  |
| [Operations runbook](docs/runbook.md)             | Operating ore: where things are, reading the logs, and what each failure means                 |
| [Roadmap](docs/roadmap.md)                        | What has shipped, step by step                                                                 |
