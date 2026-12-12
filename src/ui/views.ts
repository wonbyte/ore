// View functions the pages share: a repository's header and tabs,
// Markdown, and how a failed or loading query reads.

import { highlightLines, highlights, type Token } from "./highlight";
import { linkMentions } from "../mentions";
import {
  ANCHOR_PREFIX,
  headingSlug,
  htmlToMarkdown,
  repoPath,
} from "./markdownhtml";
import { REACTION_EMOJI, REACTIONS } from "../reactions";
import { Effect, Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Mount, type View } from "effect/ui";
import { Markdown, MarkdownParser, type Html } from "effect/ui/html";
import { MAX_SUGGESTIONS_PER_COMMIT } from "../catalog/limits";
import type {
  ApiError,
  Commit,
  Templates,
  TimelineEntry,
  Verification,
} from "./domain";
import { AppRoute } from "./routes";

export type Tab =
  | "code"
  | "pulls"
  | "issues"
  | "discussions"
  | "projects"
  | "ci"
  | "activity"
  | "wiki"
  | "insights"
  | "security"
  | "packages"
  | "settings";

// Hydration adopts the server's textarea, finds its controlled value
// already equal and skips writing it, then drops the text child, which
// empties a textarea whose value was never set. This puts the text back
// once the element is mounted (mounts run only in the browser).
export const RestoreText = Mount.make(
  "RestoreText",
  { args: { text: Schema.String } },
  (node: { value: string }, { text }) =>
    Effect.sync(() => {
      if (node.value !== text) node.value = text;
    }),
);

// What the header reads from a repository query.
type RepoQuery = AsyncResult.AsyncResult<
  {
    readonly yourRole?: string | undefined;
    readonly archivedRole?: string | undefined;
    readonly archived?:
      { readonly at: string; readonly by: string } | undefined;
    readonly template?: boolean | undefined;
    readonly ci?: boolean | undefined;
  },
  unknown
>;

// Whether a repository query says this install has no CI (no ore-ci):
// CI tabs, links and forms hide, and a CI page says so. Unknown until
// the query loads, when CI shows as it always has.
export function ciOff(repo: RepoQuery | null): boolean {
  return (
    repo !== null && AsyncResult.isSuccess(repo) && repo.value.ci === false
  );
}

// What a CI page shows on an install without ore-ci.
export function ciNotSetUp<Msg>(h: Html.H<Msg>): View.Content<Msg> {
  return h.p
    .class("muted", "ci-off")
    .attr("role", "note")
    .children(
      "CI is not set up on this install: it runs without ore-ci, so pushes start no runs.",
    );
}

// Whether a repository query says its viewer administers it (for the
// Settings tab). An archived repository's admin still does: its settings
// are where it is unarchived.
export function administers(repo: RepoQuery): boolean {
  return (
    AsyncResult.isSuccess(repo) &&
    (repo.value.yourRole === "admin" || repo.value.archivedRole === "admin")
  );
}

// Whether a page must not offer writes to a repository: it is archived,
// or its query has not loaded (so whether it is archived is not known).
export function writesLocked(repo: RepoQuery): boolean {
  return !AsyncResult.isSuccess(repo) || repo.value.archived !== undefined;
}

export function repoHeader<Msg>(
  h: Html.H<Msg>,
  owner: string,
  name: string,
  active: Tab,
  // The repository query: the Settings tab shows to its admins, and an
  // archived repository says so under the tabs.
  repo: RepoQuery | null = null,
): View.Content<Msg> {
  const admin = repo !== null && administers(repo);
  // Secret scanning's page is for those who can push.
  const writer =
    admin ||
    (repo !== null &&
      AsyncResult.isSuccess(repo) &&
      repo.value.yourRole === "write");
  const archived =
    repo !== null && AsyncResult.isSuccess(repo)
      ? repo.value.archived
      : undefined;
  const tab = (id: Tab, label: string, href: string, hotkey?: string) =>
    h.a
      .attr("href", href)
      .class("tab", active === id && "active")
      .attr("aria-current", active === id ? "page" : "false")
      .attr("data-hotkey", hotkey)
      .children(label);
  return (
    h.header
      .class("repo-header")
      // Where "/" goes (src/ui/shortcuts.ts) on a page with no search field.
      .attr(
        "data-search-href",
        AppRoute.Search.href({ params: { owner, name }, search: {} }),
      )
      // The repository the command palette (ui/palette.ts) offers.
      .attr("data-repo", `${owner}/${name}`)
      .attr("data-archived", archived === undefined ? undefined : "")
      .children(
        h.h1(
          h.a
            .attr("href", AppRoute.Owner.href({ params: { owner } }))
            .children(owner),
          " / ",
          h.a
            .attr("href", AppRoute.Repo.href({ params: { owner, name } }))
            .children(h.strong(name)),
          repo !== null &&
            AsyncResult.isSuccess(repo) &&
            repo.value.template === true
            ? h.span.class("badge repo-template").children("Template")
            : null,
        ),
        h.nav
          .class("tabs")
          .attr("aria-label", "Repository")
          .children(
            tab(
              "code",
              "Code",
              AppRoute.Repo.href({ params: { owner, name } }),
              "g c",
            ),
            tab(
              "pulls",
              "Pull requests",
              AppRoute.Pulls.href({ params: { owner, name }, search: {} }),
              "g p",
            ),
            tab(
              "issues",
              "Issues",
              AppRoute.Issues.href({ params: { owner, name }, search: {} }),
              "g i",
            ),
            tab(
              "discussions",
              "Discussions",
              AppRoute.Discussions.href({
                params: { owner, name },
                search: {},
              }),
            ),
            tab(
              "projects",
              "Projects",
              AppRoute.Projects.href({ params: { owner, name }, search: {} }),
            ),
            ciOff(repo)
              ? null
              : tab(
                  "ci",
                  "CI",
                  AppRoute.CiRuns.href({ params: { owner, name }, search: {} }),
                  "g a",
                ),
            tab(
              "activity",
              "Activity",
              AppRoute.Activity.href({ params: { owner, name }, search: {} }),
              "g y",
            ),
            tab(
              "wiki",
              "Wiki",
              // The wiki opens on its home page, at /wiki/home, so its
              // relative links name the pages beside it.
              AppRoute.WikiPage.href({
                params: { owner, name, page: "home" },
                search: {},
              }),
            ),
            tab(
              "packages",
              "Packages",
              AppRoute.Packages.href({ params: { owner, name } }),
            ),
            tab(
              "insights",
              "Insights",
              AppRoute.Insights.href({ params: { owner, name }, search: {} }),
            ),
            writer
              ? tab(
                  "security",
                  "Security",
                  AppRoute.Security.href({
                    params: { owner, name },
                    search: {},
                  }),
                )
              : null,
            admin
              ? tab(
                  "settings",
                  "Settings",
                  AppRoute.RepoSettings.href({
                    params: { owner, name },
                    search: {},
                  }),
                )
              : null,
          ),
        archived === undefined
          ? null
          : h.p
              .class("archived-banner")
              .attr("role", "note")
              .children(
                `This repository was archived by ${archived.by} on ${archived.at.slice(0, 10)}. It is read-only.`,
              ),
      )
  );
}

// Markdown past this size is shown as plain text: parsing it on every
// render would cost more than it shows.
const MAX_MARKDOWN_CHARS = 200_000;

// What a new issue's or pull request's description starts from: the
// repository's template once it has loaded, else nothing.
export function templateOf(
  templates: AsyncResult.AsyncResult<typeof Templates.Type, ApiError>,
  kind: "issue" | "pull",
): string {
  return AsyncResult.isSuccess(templates)
    ? (templates.value[kind]?.body ?? "")
    : "";
}

// A textarea's starting text, set once when it mounts (a textarea's
// value is not an attribute).
const StartText = Mount.make(
  "StartText",
  { args: { text: Schema.String } },
  (node: { value: string }, { text }) =>
    Effect.sync(() => {
      if (node.value === "") node.value = text;
    }),
);

// A new issue's or pull request's description field. It waits for the
// templates query to settle, then mounts once with the template as its
// text, so nothing typed is ever replaced.
export function descriptionField<Msg>(
  h: Html.H<Msg>,
  id: string,
  templates: AsyncResult.AsyncResult<typeof Templates.Type, ApiError>,
  kind: "issue" | "pull",
) {
  return [
    h.label.attr("for", id).children("Description (Markdown)"),
    AsyncResult.isInitial(templates)
      ? h.p.class("muted").children("Loading…")
      : h.textarea
          .attrs({ id, name: "body", rows: "6" })
          .onMount(
            StartText({ text: templateOf(templates, kind) }).pipe(
              Mount.map(() => Component.noop),
            ),
          ),
  ];
}

// Where a repository file's Markdown sits, so its relative links open
// the files they name and its relative images load from the repository.
export interface MarkdownFile {
  readonly owner: string;
  readonly name: string;
  // The ref the file was read at; empty for the default branch.
  readonly ref: string;
  // The file's directory, "" at the root.
  readonly dir: string;
}

// The plain text of inline nodes: a heading's anchor.
function inlineText(nodes: ReadonlyArray<Markdown.Inline>): string {
  return nodes
    .map((node) =>
      node._tag === "Text" || node._tag === "InlineCode"
        ? node.value
        : node._tag === "Image"
          ? node.alt
          : node._tag === "HardBreak"
            ? " "
            : inlineText(node.content),
    )
    .join("");
}

// A relative link or image in a repository file, made absolute: a link
// opens the file or folder it names, an image loads the file's bytes.
// Anything else is returned as it was.
function fileUrl(
  file: MarkdownFile,
  url: string,
  kind: "link" | "image",
): string {
  if (kind === "link" && url.startsWith("#") && url.length > 1)
    return `#${ANCHOR_PREFIX}${url.slice(1)}`;
  const found = repoPath(file.dir, url);
  if (found === null) return url;
  const ref = file.ref === "" ? undefined : file.ref;
  const params = { owner: file.owner, name: file.name };
  if (kind === "image")
    return `/api/repos/${encodeURIComponent(file.owner)}/${encodeURIComponent(file.name)}/contents/${found.path
      .split("/")
      .map(encodeURIComponent)
      .join(
        "/",
      )}${ref === undefined ? "" : `?ref=${encodeURIComponent(ref)}`}${found.hash}`;
  if (found.folder)
    return found.path === ""
      ? AppRoute.Repo.href({ params })
      : AppRoute.Tree.href({
          params,
          search: { ...(ref ? { ref } : {}), path: found.path },
        });
  return `${AppRoute.Blob.href({
    params,
    search: { ...(ref ? { ref } : {}), path: found.path },
  })}${found.hash}`;
}

// User-written Markdown, rendered without raw HTML and with only safe
// URLs (the parser's rules). HTML a README or an imported issue was
// written with is turned into the Markdown it means first
// (src/ui/markdownhtml.ts). In a repository's issues, pull requests and
// releases, @mentions link to profiles and #numbers to the issue or pull
// request (src/mentions.ts). A repository file's Markdown (`file`) also
// gets heading anchors and working relative links and images.
export function markdown<Msg>(
  h: Html.H<Msg>,
  text: string,
  repo?: { readonly owner: string; readonly name: string },
  file?: MarkdownFile,
): View.Content<Msg> {
  if (text.trim() === "") return h.p.class("muted").children("No description.");
  if (text.length > MAX_MARKDOWN_CHARS)
    return h.pre.class("text").children(text);
  const converted = htmlToMarkdown(text);
  const linked = repo === undefined ? converted : linkMentions(converted, repo);
  const parsed = MarkdownParser.parseMarkdownLenient(linked, { islands: {} });
  const slugs = new Map<string, number>();
  return h.div.class("markdown").children(
    Markdown.view(h, parsed.document, {
      views: {
        // A task list item's box gets a name, so a screen reader says
        // "Task, checkbox, checked" before the item's text (WCAG 4.1.2).
        ListItem: (h, { checked }, blocks) =>
          h.li.children(
            Option.isSome(checked)
              ? [
                  h.input
                    .attrs({ type: "checkbox", "aria-label": "Task" })
                    .disabled(true)
                    .checked(checked.value),
                  ...blocks,
                ]
              : blocks,
          ),
        ...(file === undefined
          ? {}
          : {
              Heading: (h, heading, content) =>
                (h[`h${heading.level}`] as typeof h.h1)
                  .attr(
                    "id",
                    `${ANCHOR_PREFIX}${headingSlug(inlineText(heading.content), slugs)}`,
                  )
                  .children(content),
              Link: (h, { title, url }, content) =>
                h.a
                  .attr("href", fileUrl(file, url, "link"))
                  .attr("title", Option.getOrUndefined(title))
                  .children(content),
              Image: (h, { alt, title, url }) =>
                h.img
                  .attr("src", fileUrl(file, url, "image"))
                  .attr("alt", alt)
                  .attr("title", Option.getOrUndefined(title)),
            }),
      },
    }),
  );
}

export function loading<Msg>(h: Html.H<Msg>, what: string): View.Content<Msg> {
  return h.p.class("muted").attr("role", "status").children(`Loading ${what}…`);
}

// A failed query: not found (or hidden from this user), signed out, or
// something that may pass on a retry. `here` is the page's own address,
// where signing in returns to.
export function failed<Msg>(
  h: Html.H<Msg>,
  result: AsyncResult.Failure<unknown, ApiError>,
  what: string,
  here: string,
): View.Content<Msg> {
  const error = Option.getOrUndefined(AsyncResult.error(result));
  if (error?.status === 404)
    return h.p
      .attr("role", "alert")
      .children(`No such ${what}, or it is private.`);
  if (error?.status === 401)
    return h.p
      .attr("role", "alert")
      .children(
        `Sign in to see this ${what}. `,
        h.a
          .attr("href", AppRoute.Login.href({ search: { next: here } }))
          .children("Sign in"),
      );
  // ore's data store is briefly out of reach (503), or the browser lost
  // the connection (0): a reload in a moment fixes either.
  if (error?.status === 503 || error?.status === 0)
    return h.p
      .attr("role", "alert")
      .children(
        `The ${what} can't be loaded right now: ore can't reach its data. `,
        "This usually passes within a minute; reload the page to try again.",
      );
  return h.p
    .attr("role", "alert")
    .children(
      `The ${what} could not be loaded${error ? `: ${error.message}` : ""}.`,
    );
}

// Links between a list's pages: back to the newest, and on to older
// items from the API's `next`.
export function pager<Msg, Cursor extends number | string>(
  h: Html.H<Msg>,
  before: Cursor | undefined,
  next: Cursor | null,
  href: (before: Cursor | undefined) => string,
): View.Content<Msg> | null {
  if (before === undefined && next === null) return null;
  return h.nav
    .class("pager")
    .attr("aria-label", "Pages")
    .children(
      before === undefined
        ? null
        : h.a.attr("href", href(undefined)).children("Newest"),
      next === null ? null : h.a.attr("href", href(next)).children("Older"),
    );
}

// What a refused form's error code (src/api/forms.ts) says. Unknown codes
// show nothing: a link cannot put its own text on a page.
const FORM_ERRORS: Record<string, string> = {
  expired: "Your session or the form expired. Reload the page and try again.",
  invalid: "That was not accepted: check the fields and try again.",
  forbidden: "You are not allowed to do that here.",
  archived: "This repository is archived, so it is read-only.",
  locked:
    "This conversation is locked: only collaborators with write access can comment.",
  missing: "That no longer exists.",
  conflict: "Someone changed this meanwhile. Reload the page and try again.",
  "too-large": "That is too long or too big.",
  "cannot-merge":
    "This cannot merge now: see what blocks it, or reload the page if the branch moved.",
  "bisect-running": "A bisect is already running here: stop it first.",
  "release-refused":
    "No release was made: the run must be a passed tag run whose release steps kept outputs, and the release must have room for its files.",
  "bisect-branch":
    "No such branch, or the bad commit is not on its first-parent line.",
  "bisect-range":
    "The good commit must be a full commit id on the bad one's first-parent line, before it, with at most 500 commits between them.",
  "update-conflict":
    "The base branch cannot be merged in: files changed on both branches, or the branch moved. Merge them locally.",
  "files-changed":
    "A file you changed was changed on the branch meanwhile, or a new one already exists there. Your changes are kept: copy what you need, revert those files, and apply your edits again.",
  "branch-kept": "Merged, but the branch could not be deleted.",
  "pull-exists": "An open pull request already proposes these branches.",
  "key-invalid":
    "That is not a public key ore accepts: paste one line of a .pub file (Ed25519, ECDSA, a security key, or RSA of 2048 bits or more), never the private key.",
  "key-taken": "That key is already in use, by you or by someone else.",
  "too-many-keys": "You have as many SSH keys as you may: delete one first.",
  "deploy-key-taken":
    "That key is already in use, as someone's SSH key or another deploy key. Make a key for this repository alone.",
  "site-unavailable":
    "Sites are not available for this owner: its name must be one DNS label (letters, digits and -) that the domain does not keep for itself.",
  "too-many-deploy-keys":
    "This repository has as many deploy keys as it may: delete one first.",
  "passkey-invalid":
    "That passkey was not accepted: the request expired or the device answered something ore does not take. Try again.",
  "passkey-taken": "That passkey is already added.",
  "too-many-passkeys":
    "You have as many passkeys as you may: delete one first.",
  "passkey-required":
    "Two-factor sign-in needs a passkey or an authenticator app: turn it off before removing the last one.",
  "no-passkey": "Add a passkey or an authenticator app first.",
  "totp-invalid":
    "That code did not match, or the setup expired. Scan the code again and type the newest six digits.",
  "totp-exists": "An authenticator app is already set up: remove it first.",
  "too-many-replies":
    "You have as many saved replies as you may, or they are too long together: delete or shorten one first.",
  "label-exists": "A label with that name already exists.",
  "no-pipeline":
    "Nothing to run there: it has no .ore/ci.json, the file is not valid, or no step runs on that ref.",
  "ci-unavailable": "CI is not answering right now. Try again shortly.",
  "run-active": "That run has not finished yet: re-run it once it has.",
  "run-finished": "That run has already finished.",
  "branch-exists": "A branch with that name already exists.",
  "tag-exists": "A tag with that name already exists.",
  "delete-failed":
    "Deleting did not finish. The repository stays hidden until it does: confirm again to finish.",
  "org-exists": "That name is taken by a user or an organization.",
  "last-admin": "An organization must keep at least one admin.",
  "import-refused":
    "That could not be imported: it must be a public https git remote that ore can reach, within the repository limits.",
  "import-branch": "That is not a valid branch name.",
  "github-source":
    "That is not a GitHub repository: give owner/name or its https://github.com URL. Issues and pull requests come only with a whole repository, without a branch.",
  "github-not-found":
    "GitHub did not find that repository. For a private one, give a token that can read it.",
  "github-token":
    "GitHub refused the token, or that is not a token. Give one that can read the repository's issues and pull requests.",
  "github-rate":
    "GitHub's rate limit ran out. Give a token, or try again later.",
  "github-has-issues":
    "This repository already has issues or pull requests, whose numbers would collide: import into a new repository.",
  "github-running": "A GitHub import is already running here.",
  "github-update":
    "Only a finished import can be updated, from the GitHub repository it came from.",
  "github-busy":
    "Too many GitHub imports are running on this site. Try again later.",
  "github-not-started":
    "The repository was imported, but its issues and pull requests could not be started. Start them again here.",
  "repo-exists": "A repository with that name already exists there.",
  "name-taken": "That name is taken by another repository.",
  "same-name": "The repository already has that name.",
  "fork-private": "A fork of a private repository must be private.",
  "template-private":
    "A repository generated from a private template must be private.",
  "template-empty": "The template has no files yet.",
  "template-too-large":
    "The template is too large to generate from: at most 1,000 files, 500 directories and 20 MB.",
  "milestone-exists": "A milestone with that title already exists.",
  "on-board": "That is already on this board.",
  "no-card-target":
    "There is no issue or pull request with that number in this repository.",
  "last-column": "A board keeps at least one column.",
  "wiki-exists":
    "A page with that title (or one that names it the same way) already exists.",
  "wiki-stale":
    "Someone saved this page after you opened it. Your text is kept below, but the page now has their change: check it before you save again.",
  "answer-delete":
    "That comment is the discussion's answer: unmark it before deleting it.",
  "gist-stale":
    "This gist was saved after you opened it. Your files are kept below, but the gist now has that change: check it before you save again.",
  "wiki-stale-delete":
    "Someone saved this page after you opened it, so it was not deleted. Read their change, then delete it again if you still mean to.",
  "release-exists": "That tag already has a release.",
  "fork-busy":
    "That repository is being forked by someone else right now. Try again shortly.",
  "none-checked": "Check at least one suggestion to apply.",
  "suggestion-outdated":
    "Nothing was committed: a checked suggestion is outdated, because its file changed since the commit it was written against (shown beside it). Uncheck it and apply the rest.",
  "too-many-suggestions": `Check at most ${MAX_SUGGESTIONS_PER_COMMIT} suggestions per commit.`,
  "head-gone":
    "The head branch no longer exists, so suggestions cannot be committed to it.",
  "suggestion-unchanged":
    "Nothing was committed: the checked suggestions change nothing, as the lines already read that way.",
  "suggestion-local":
    "Nothing was committed: a checked suggestion's file is binary, too large or not a regular file. Apply it locally.",
  "member-exists":
    "They already belong: change their role in the list instead.",
  "too-many-members": "This organization has as many members as it may.",
  "team-exists":
    "A team with that name already exists: names that differ only in case or punctuation are the same team.",
  "too-many-teams": "As many teams or members as may be: remove one first.",
  "not-org-member":
    "Only members of the organization can join its teams: add them to the organization first.",
  "transfer-refused":
    "The issue cannot move there: name another repository of the same owner (a private repository's issues cannot move to a public one).",
  "too-many-pins": "As many issues are pinned as may be: unpin one first.",
  "email-invalid": "That is not an email address.",
  "email-code":
    "That code is not right. Check the latest email from ore, or send a new code.",
  "email-wait":
    "Not now: a code was just sent (wait a minute), too many wrong codes were tried (send a new one), or today's codes are used up (try tomorrow).",
  "email-failed": "The email could not be sent. Try again in a few minutes.",
  "email-off": "Email is not set up on this server.",
  "email-none": "No code is waiting, or it ended: send a new code.",
  "upload-unchanged":
    "Nothing to commit: the branch already has these files, byte for byte.",
  "upload-blocked":
    "Something on the branch is in the way: a directory or link where a file would go, or a file where a directory would.",
  "upload-twice":
    "Two of the files would land on the same path, or one inside the other: rename one, or upload them separately.",
  "upload-path":
    "A file name or the directory is not a path ore can write: no empty parts, '.', '..', or .git.",
  "upload-too-many":
    "That is more than one upload takes (100 files, 10 MB in all). Push larger changes with git.",
  "not-confirmed":
    "Type the repository's full name, owner/name, to confirm deleting it.",
  "ref-refused":
    "A branch or tag rule keeps you from that, or it is the default branch.",
  "secret-found":
    "That adds what looks like a secret (a token or a private key), so it was not saved. Remove it; if it is not a secret, a writer can allow it on the repository's Security page.",
  "too-many-allowed":
    "Too many findings are allowed already: an admin can revoke some first.",
  "two-factor-yourself":
    "Turn on two-factor sign-in for your own account (Settings, Two-factor sign-in) before requiring it of everyone.",
  "too-many-dismissed":
    "Too many alerts are dismissed already: reopen some, or upgrade the packages they name.",
  "alert-gone":
    "That alert is no longer in the last scan: the package may have been upgraded.",
  "secret-in-use":
    "The mirror pushes with that secret: change or remove the mirror first.",
  "ci-inputs":
    "An input was not one the pipeline takes: check its name and allowed values.",
  "ci-secrets":
    "The pipeline's secrets are not set, cannot be read, or are not given to runs on that ref.",
};

// Whether the viewer writes to the repository with a session that writes:
// what labels, assignees and refs take (the repository's yourRole is
// already capped by the token's scope).
export function writes(
  session: { readonly scope: string } | null,
  role: string | undefined,
): boolean {
  return (
    session !== null &&
    session.scope !== "read" &&
    (role === "write" || role === "admin")
  );
}

export function formError<Msg>(
  h: Html.H<Msg>,
  code: string | undefined,
): View.Content<Msg> | null {
  // A refused commit that adds a credential names its fingerprint.
  const secret =
    code === undefined ? null : /^secret-found-([0-9a-f]{20})$/.exec(code);
  if (secret !== null)
    return h.p
      .attr("role", "alert")
      .class("error")
      .children(
        `${FORM_ERRORS["secret-found"] as string} Its fingerprint is ${secret[1]}.`,
      );
  if (code === undefined || !Object.hasOwn(FORM_ERRORS, code)) return null;
  return h.p
    .attr("role", "alert")
    .class("error")
    .children(FORM_ERRORS[code] as string);
}

// A form that writes: posted to `action` with the session's CSRF token.
export function writeForm<Msg, R = never>(
  h: Html.H<Msg>,
  action: string,
  csrf: string,
  ...fields: View.Content<Msg, R>[]
): View.Content<Msg, R> {
  return h.form
    .attr("method", "post")
    .attr("action", action)
    .class("write")
    .children(
      h.input.attrs({ type: "hidden", name: "csrf", value: csrf }),
      ...fields,
    );
}

// Says that a conversation is locked, and by whom.
export function lockBanner<Msg>(
  h: Html.H<Msg>,
  record: {
    readonly locked?: { readonly at: string; readonly by: string } | undefined;
  },
): View.Content<Msg> | null {
  return record.locked === undefined
    ? null
    : h.p
        .class("locked-banner")
        .attr("role", "status")
        .children(
          `Locked by ${record.locked.by} on ${date(record.locked.at)}: only collaborators with write access can comment.`,
        );
}

// A writer's button to lock or unlock a conversation.
export function lockForm<Msg>(
  h: Html.H<Msg>,
  action: string,
  csrf: string,
  writer: boolean,
  record: {
    readonly locked?: { readonly at: string; readonly by: string } | undefined;
  } | null,
): View.Content<Msg> | null {
  if (!writer || record === null) return null;
  const locked = record.locked !== undefined;
  return writeForm(
    h,
    action,
    csrf,
    h.input.attrs({
      type: "hidden",
      name: "locked",
      value: locked ? "0" : "1",
    }),
    h.button
      .attr("type", "submit")
      .children(locked ? "Unlock conversation" : "Lock conversation"),
  );
}

// A timeline entry in words, after who did it. `by` is empty for what
// ore found done outside it (a merge pushed from elsewhere).
export function describeTimeline(entry: TimelineEntry): string {
  const list = (items: readonly string[]) => items.join(", ");
  switch (entry.action) {
    case "closed":
      return entry.pull === undefined ? "closed this" : "closed this with";
    case "reopened":
      return "reopened this";
    case "merged":
      return entry.by === "" ? "merged outside ore" : "merged this";
    // An entry from before these fields existed says only what changed.
    case "labeled":
      return entry.labels === undefined
        ? "changed the labels"
        : entry.labels.length === 0
          ? "removed every label"
          : `set the labels to ${list(entry.labels)}`;
    case "assigned":
      return entry.assignees === undefined
        ? "changed the assignees"
        : entry.assignees.length === 0
          ? "removed every assignee"
          : `assigned ${list(entry.assignees)}`;
    case "milestoned":
      return entry.milestone === undefined
        ? "changed the milestone"
        : entry.milestone === null
          ? "removed the milestone"
          : `added this to ${entry.milestone}`;
    case "edited":
      return entry.title === undefined
        ? "edited this"
        : `renamed this from “${entry.title.from}” to “${entry.title.to}”`;
    case "locked":
      return "locked the conversation";
    case "unlocked":
      return "unlocked the conversation";
    case "pinned":
      return "pinned this issue";
    case "unpinned":
      return "unpinned this issue";
    case "transferred":
      return "transferred this issue";
    case "ready_for_review":
      return "marked this ready for review";
    case "converted_to_draft":
      return "turned this into a draft";
    case "review_dismissed":
      return "dismissed a review";
    case "review_requested":
      return `asked ${
        [
          ...(entry.reviewers ?? []),
          ...(entry.teams ?? []).map((slug) => `the ${slug} team`),
        ].join(", ") || "someone"
      } to review`;
    case "auto_merge_enabled":
      return "turned on auto-merge";
    case "auto_merge_disabled":
      return "turned off auto-merge";
    case "dequeued":
      return `took this out of the merge queue: ${entry.reason ?? "it could not merge"}`;
    default:
      return entry.action.replaceAll("_", " ");
  }
}

export function timelineItem<Msg>(
  h: Html.H<Msg>,
  entry: TimelineEntry,
  repo: { readonly owner: string; readonly name: string },
  key: string,
): View.Content<Msg> {
  const who =
    entry.by === "" ? (entry.action === "merged" ? "It was" : "ore") : entry.by;
  return h.li
    .key(key)
    .class("timeline-event")
    .children(
      h.p.children(
        h.strong(who),
        ` ${describeTimeline(entry)}`,
        entry.pull === undefined
          ? null
          : [
              " ",
              h.a
                .attr(
                  "href",
                  AppRoute.Pull.href({
                    params: { ...repo, number: entry.pull },
                  }),
                )
                .children(`#${entry.pull}`),
            ],
        h.span.class("muted").children(" · ", when(h, entry.at)),
      ),
    );
}

// Comments and timeline entries in time order, a comment first on a tie.
// With only the first comments shown, entries after the last are left out.
export function interleave<
  C extends { readonly createdAt: string; readonly id: string },
>(
  comments: readonly C[],
  events: readonly TimelineEntry[],
  truncated: boolean,
): (
  | { readonly kind: "comment"; readonly comment: C }
  | {
      readonly kind: "event";
      readonly entry: TimelineEntry;
      readonly key: string;
    }
)[] {
  const last = comments.at(-1)?.createdAt;
  const shown =
    truncated && last !== undefined
      ? events.filter((entry) => entry.at <= last)
      : events;
  const out: ReturnType<typeof interleave<C>> = [];
  let e = 0;
  for (const comment of comments) {
    while (
      e < shown.length &&
      (shown[e] as TimelineEntry).at < comment.createdAt
    ) {
      out.push({
        kind: "event",
        entry: shown[e] as TimelineEntry,
        key: `event-${e}`,
      });
      e++;
    }
    out.push({ kind: "comment", comment });
  }
  for (; e < shown.length; e++)
    out.push({
      kind: "event",
      entry: shown[e] as TimelineEntry,
      key: `event-${e}`,
    });
  return out;
}

// A repository's topics, each linking to the explore page's list of it.
export function topicChips<Msg>(
  h: Html.H<Msg>,
  topics: readonly string[],
): View.Content<Msg> | null {
  return topics.length === 0
    ? null
    : h.p.class("topics").children(
        topics.map((topic) =>
          h.a
            .key(topic)
            .class("topic")
            .attr("href", AppRoute.Explore.href({ search: { topic } }))
            .children(topic),
        ),
      );
}

// The reactions on an issue, pull request or comment: each with its
// count, named in its title. With a session that may react they are
// buttons that add or take away the viewer's reaction, and a picker adds
// the others (one form, src/api/forms.ts, posted to `action`).
export function reactionBar<Msg>(
  h: Html.H<Msg>,
  reactions: { readonly [reaction: string]: readonly string[] } | undefined,
  viewer: { readonly login: string; readonly csrf: string } | null,
  action: string,
  comment?: string,
): View.Content<Msg> | null {
  const present = REACTIONS.filter(
    (reaction) => (reactions?.[reaction]?.length ?? 0) > 0,
  );
  if (viewer === null && present.length === 0) return null;
  const pill = (reaction: (typeof REACTIONS)[number]) => {
    const people = reactions?.[reaction] ?? [];
    const mine = viewer !== null && people.includes(viewer.login);
    const label = `${REACTION_EMOJI[reaction]} ${people.length}`;
    const title =
      people.slice(0, 10).join(", ") + (people.length > 10 ? ", …" : "");
    return viewer === null
      ? h.span
          .key(reaction)
          .class("reaction")
          .attr("title", title)
          .children(label)
      : h.button
          .key(reaction)
          .class(mine ? "reaction mine" : "reaction")
          .attrs({
            type: "submit",
            name: "toggle",
            value: `${reaction}:${mine ? "0" : "1"}`,
            title,
            "aria-pressed": mine ? "true" : "false",
          })
          .children(label);
  };
  if (viewer === null)
    return h.div.class("reactions").children(...present.map(pill));
  const others = REACTIONS.filter((reaction) => !present.includes(reaction));
  return h.form
    .attr("method", "post")
    .attr("action", action)
    .class("reactions")
    .children(
      h.input.attrs({ type: "hidden", name: "csrf", value: viewer.csrf }),
      ...(comment === undefined
        ? []
        : [h.input.attrs({ type: "hidden", name: "comment", value: comment })]),
      ...present.map(pill),
      others.length === 0
        ? null
        : h.details.class("react").children(
            h.summary.attr("title", "Add a reaction").children("+"),
            ...others.map((reaction) =>
              h.button
                .key(reaction)
                .attrs({
                  type: "submit",
                  name: "toggle",
                  value: `${reaction}:1`,
                  title: reaction,
                })
                .children(REACTION_EMOJI[reaction]),
            ),
          ),
    );
}

// A commit's time, from Unix seconds.
export function isoTime(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

// What a commit's signature shows, in words.
export function verificationText(verification: Verification): string {
  const key =
    verification.fingerprint === undefined
      ? "an SSH key"
      : `an SSH key (${verification.fingerprint})`;
  switch (verification.reason) {
    case "valid":
      return `Signed by ${verification.signer ?? "its committer"} with ${key}; the committer email is their verified address.`;
    case "email_mismatch":
      return `Signed with ${key} on ore, but the committer email is not the verified address of the key's owner.`;
    case "inactive_key":
      return `Signed with ${key} that is no longer active on ore.`;
    case "unknown_key":
      return `Signed with ${key} that no one on ore has added.`;
    case "unsupported":
      return `Signed with ${verification.format === "x509" ? "X.509" : "OpenPGP"}, which ore does not check.`;
    default:
      return "The signature does not match this commit.";
  }
}

// "Verified" or "Unverified", with what it means as its title.
export function verificationBadge<Msg>(
  h: Html.H<Msg>,
  verification: Verification | undefined,
): View.Content<Msg> | null {
  if (verification === undefined) return null;
  const text = verificationText(verification);
  return h.span
    .class("badge", verification.verified ? "verified" : "unverified")
    .attrs({
      title: text,
      "aria-label": `${verification.verified ? "Verified" : "Unverified"}: ${text}`,
    })
    .children(verification.verified ? "Verified" : "Unverified");
}

// Commits as a list: each message's first line links to the tree at
// that commit. Authors show by name, never by email address.
export function commitList<Msg>(
  h: Html.H<Msg>,
  owner: string,
  name: string,
  commits: ReadonlyArray<Commit>,
): View.Content<Msg> {
  return h.ol.class("list").children(
    ...commits.map((commit) =>
      h.li.key(commit.hash).children(
        h.a
          .attr(
            "href",
            AppRoute.Commit.href({
              params: { owner, name, sha: commit.hash },
            }),
          )
          .children(commit.message.split("\n")[0]?.trim() || "(no message)"),
        commit.verification === undefined ? null : " ",
        verificationBadge(h, commit.verification),
        h.p
          .class("muted")
          .children(
            h.code(commit.hash.slice(0, 7)),
            ` · ${commit.author.name} · `,
            h.time
              .attr("datetime", isoTime(commit.authoredAt))
              .children(`${isoTime(commit.authoredAt).slice(0, 10)} UTC`),
          ),
      ),
    ),
  );
}

// The tabs of one pull request: its conversation, commits and files.
export function pullTabs<Msg>(
  h: Html.H<Msg>,
  owner: string,
  name: string,
  number: number,
  active: "conversation" | "commits" | "files",
): View.Content<Msg> {
  const params = { owner, name, number };
  const tab = (id: typeof active, label: string, href: string) =>
    h.a
      .attr("href", href)
      .class("filter", active === id && "active")
      .attr("aria-current", active === id ? "page" : "false")
      .children(label);
  return h.nav
    .class("filters")
    .attr("aria-label", "Pull request")
    .children(
      tab(
        "conversation",
        "Conversation",
        AppRoute.Pull.href({ params, search: {} }),
      ),
      tab("commits", "Commits", AppRoute.PullCommits.href({ params })),
      tab("files", "Files changed", AppRoute.PullFiles.href({ params })),
    );
}

export function stateBadge<Msg>(
  h: Html.H<Msg>,
  state: string,
): View.Content<Msg> {
  return h.span.class("badge", `state-${state}`).children(state);
}

// "draft" beside an open pull request's state, when it is one.
export function draftBadge<Msg>(
  h: Html.H<Msg>,
  pull: { readonly state: string; readonly draft?: boolean | undefined },
): View.Content<Msg> | null {
  return pull.draft === true && pull.state === "open"
    ? h.span.class("badge", "state-draft").children("draft")
    : null;
}

// "Open as a draft" on the forms that open a pull request.
export function draftCheckbox<Msg>(h: Html.H<Msg>): View.Content<Msg> {
  return h.label
    .class("check")
    .children(
      h.input.attrs({ type: "checkbox", name: "draft" }),
      " Open as a draft",
    );
}

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

// A day as people read it ("Dec 5, 2026"), in UTC like the API's times.
export function date(iso: string): string {
  const day = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (day === null) return iso;
  const month = MONTHS[Number(day[2]) - 1];
  return month === undefined
    ? iso.slice(0, 10)
    : `${month} ${Number(day[3])}, ${day[1]}`;
}

// How long ago, for what happened lately ("5 minutes ago", "yesterday");
// the day itself past a month, or for a time in the future.
export function ago(iso: string, now = Date.now()): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return iso;
  const seconds = Math.round((now - then) / 1000);
  // Any time ahead of this clock (one behind the server's) reads as a
  // moment ago, not a date.
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${plural(minutes, "minute")} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${plural(hours, "hour")} ago`;
  // Calendar days (UTC), so two days back never reads "yesterday".
  const days = Math.floor(now / 86_400_000) - Math.floor(then / 86_400_000);
  if (days <= 1) return "yesterday";
  if (days < 30) return `${days} days ago`;
  return `on ${date(iso)}`;
}

// A time element saying how long ago, with the moment on hover.
export function when<Msg>(h: Html.H<Msg>, iso: string): View.Content<Msg> {
  return h.time
    .attr("datetime", iso)
    .attr("title", `${date(iso)} ${iso.slice(11, 16)} UTC`)
    .children(ago(iso));
}

// "1 comment", "2 comments".
export function plural(count: number, word: string, many = `${word}s`) {
  return `${count} ${count === 1 ? word : many}`;
}

// A person's mark: the first letter of their login on a coloured disc
// whose hue comes from the login, so people tell each other apart.
export function avatar<Msg>(
  h: Html.H<Msg>,
  login: string,
  size: "small" | "large" | "huge" = "small",
): View.Content<Msg> {
  let hash = 0;
  for (const char of login) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return h.span
    .class(size === "small" ? "avatar" : `avatar ${size}`)
    .attr("aria-hidden", "true")
    .attr("style", `--hue: ${hash % 360}`)
    .children((login.slice(0, 1) || "?").toUpperCase());
}

// Who wrote a text brought over from GitHub, linked to it there, and who
// imported it (ore's author of record).
export function importedNote<Msg>(
  h: Html.H<Msg>,
  imported: { readonly url: string; readonly author: string },
  by: string,
): View.Content<Msg> {
  const url = githubUrl(imported.url);
  return h.span
    .class("imported-note")
    .children(
      "imported from ",
      url === ""
        ? "GitHub"
        : h.a
            .attrs({ href: url, rel: "noopener noreferrer nofollow" })
            .children("GitHub"),
      ` by ${by}`,
    );
}

// Whom an agent's work was done for, beside the agent's name: "for
// <owner>", and the session it named.
export function provenanceNote<Msg>(
  h: Html.H<Msg>,
  provenance:
    | { readonly owner: string; readonly session?: string | undefined }
    | undefined,
): View.Content<Msg> | null {
  if (provenance === undefined) return null;
  return h.span
    .class("provenance muted")
    .children(
      " for ",
      h.a
        .attr("href", `/${encodeURIComponent(provenance.owner)}`)
        .children(provenance.owner),
      provenance.session === undefined
        ? null
        : h.span
            .class("provenance-session")
            .attr("title", "the session the agent named")
            .children(" · session ", h.code(provenance.session)),
      " ",
    );
}

// Only a GitHub page's own address is linked.
function githubUrl(url: string): string {
  return url.startsWith("https://github.com/") ? url : "";
}

// One text in a conversation: who wrote it and when above, the text
// below. `tools` sit at the right of the header (an Edit link). A text
// imported from GitHub shows its GitHub author, not linked to an ore
// profile, and who imported it.
export function commentCard<Msg>(
  h: Html.H<Msg>,
  card: {
    readonly author: string;
    readonly at: string;
    readonly verb?: string;
    readonly tools?: readonly View.Content<Msg>[];
    readonly badge?: View.Content<Msg> | null;
    readonly imported?: { readonly url: string; readonly author: string };
    readonly provenance?: {
      readonly owner: string;
      readonly session?: string | undefined;
    };
  },
  ...body: (View.Content<Msg> | null)[]
): View.Content<Msg> {
  const imported = card.imported;
  return h.div.class("comment-card").children(
    h.div.class("comment-head").children(
      avatar(h, imported?.author ?? card.author),
      imported === undefined
        ? h.a
            .class("comment-author")
            .attr("href", `/${encodeURIComponent(card.author)}`)
            .children(card.author)
        : h.span.class("comment-author").children(imported.author),
      provenanceNote(h, card.provenance),
      h.span
        .class("muted")
        .children(`${card.verb ?? "commented"} `, when(h, card.at)),
      imported === undefined ? null : importedNote(h, imported, card.author),
      card.badge ?? null,
      (card.tools ?? []).length === 0
        ? null
        : h.span.class("comment-tools").children(...(card.tools ?? [])),
    ),
    h.div.class("comment-body").children(...body),
  );
}

// A titled part of a page's sidebar.
export function sidebarSection<Msg>(
  h: Html.H<Msg>,
  title: string,
  ...content: (View.Content<Msg> | null)[]
): View.Content<Msg> {
  return h.section
    .class("sidebar-section")
    .children(
      h.h3(title),
      ...content.filter((part): part is View.Content<Msg> => part !== null),
    );
}

// The row above a list: links to its neighbours at the left, the forms
// that add to it at the right (the primary one last). Each form opens as
// a panel under its button; with nothing to show the row is left out.
export function listToolbar<Msg>(
  h: Html.H<Msg>,
  links: readonly { readonly href: string; readonly text: string }[],
  ...actions: (View.Content<Msg> | null)[]
): View.Content<Msg> | null {
  const shown = actions.filter(
    (action): action is View.Content<Msg> => action !== null,
  );
  if (links.length === 0 && shown.length === 0) return null;
  return h.div.class("list-toolbar").children(
    links.length === 0
      ? null
      : h.nav
          .class("toolbar-links")
          .attr("aria-label", "Related")
          .children(
            links.map((link) =>
              h.a
                .key(link.href)
                .class("button quiet")
                .attr("href", link.href)
                .children(link.text),
            ),
          ),
    h.div.class("toolbar-actions").children(...shown),
  );
}

// Highlighted code (src/ui/highlight.ts): plain text as text, the rest
// as spans the stylesheet colours.
export function codeTokens<Msg>(
  h: Html.H<Msg>,
  tokens: readonly Token[],
): (View.Content<Msg> | string)[] {
  return tokens.map((token) =>
    token.kind === "plain"
      ? token.text
      : h.span.class(`tok-${token.kind}`).children(token.text),
  );
}

// Tokens with the characters from start to end (of their joined text)
// marked: each token cut where the range begins and ends, and each run of
// marked pieces drawn in one <mark>.
export function markedTokens<Msg>(
  h: Html.H<Msg>,
  tokens: readonly Token[],
  [start, end]: readonly [number, number],
): (View.Content<Msg> | string)[] {
  const before: Token[] = [];
  const inside: Token[] = [];
  const after: Token[] = [];
  let at = 0;
  for (const token of tokens) {
    const from = at;
    const to = at + token.text.length;
    at = to;
    const cut = (a: number, b: number): Token | null => {
      const lo = Math.max(a, from);
      const hi = Math.min(b, to);
      return lo < hi
        ? { ...token, text: token.text.slice(lo - from, hi - from) }
        : null;
    };
    const pieces: [Token[], Token | null][] = [
      [before, cut(0, start)],
      [inside, cut(start, end)],
      [after, cut(end, Infinity)],
    ];
    for (const [list, piece] of pieces) if (piece !== null) list.push(piece);
  }
  return [
    ...codeTokens(h, before),
    ...(inside.length === 0
      ? []
      : [h.mark.class("ix").children(...codeTokens(h, inside))]),
    ...codeTokens(h, after),
  ];
}

// One line of a patch, its +/- marker kept plain and the rest
// highlighted for the file's language; `changed` marks the part of the
// rest that a paired line changed.
export function diffCode<Msg>(
  h: Html.H<Msg>,
  path: string,
  text: string,
  kind: string,
  changed?: readonly [number, number],
): View.Content<Msg> {
  const code = kind === "add" || kind === "del" || kind === "context";
  if (!code || (!highlights(path) && changed === undefined))
    return h.span.class("code").children(text);
  const rest = text.slice(1);
  const tokens: Token[] = highlights(path)
    ? (highlightLines(path, [rest])[0] ?? [])
    : [{ text: rest, kind: "plain" }];
  return h.span
    .class("code")
    .children(
      text.slice(0, 1),
      ...(changed === undefined
        ? codeTokens(h, tokens)
        : markedTokens(h, tokens, changed)),
    );
}

// A CI run's or step's status, coloured by its class.
export function ciBadge<Msg>(h: Html.H<Msg>, status: string) {
  return h.span.class("badge", `ci-${status}`).children(status);
}
