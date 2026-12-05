// A pull request's commits and the files it changes, with their patches:
// the "three-dot" diff the API computes (what the head changed since it
// forked from the base). Commits show their author's name, never their
// email address. Signed in with a token that writes, a reader starts a
// review thread on a line of the diff (a form post, src/api/forms.ts);
// threads on the head's lines show beneath them.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  CurrentSession,
  GetPullCommits,
  GetPull,
  GetPullFiles,
  GetRepo,
  PullThreads,
} from "../api";
import type { PullFile, Thread } from "../domain";
import { AppRoute } from "../routes";
import {
  commitList,
  date,
  failed,
  formError,
  loading,
  markdown,
  pullTabs,
  writesLocked,
  repoHeader,
  writeForm,
  lockBanner,
  diffCode,
} from "../views";

const Props = Schema.Struct({
  owner: Schema.String,
  name: Schema.String,
  number: Schema.Number,
});

const FilesProps = Schema.Struct({
  owner: Schema.String,
  name: Schema.String,
  number: Schema.Number,
  // The line a new thread goes on.
  path: Schema.optional(Schema.String),
  line: Schema.optional(Schema.Number),
  side: Schema.optional(Schema.Literals(["new", "old"])),
  error: Schema.optional(Schema.String),
});

// A code owner's page: a team's ("org/team"), or a user's or an
// organisation's.
export function ownerHref(owner: string): string {
  const slash = owner.indexOf("/");
  return slash === -1
    ? AppRoute.Owner.href({ params: { owner } })
    : AppRoute.OrgTeam.href({
        params: { org: owner.slice(0, slash), team: owner.slice(slash + 1) },
        search: {},
      });
}

const OMITTED: Record<string, string> = {
  too_large: "This diff is too large to show.",
  binary: "Binary file.",
  submodule: "A submodule.",
  unavailable: "This file could not be read.",
};

// One line of a patch, numbered as the API places a thread: an added or
// unchanged line by its number in the head's file ("new"), a removed
// line by its number in the base's ("old").
interface DiffLine {
  readonly text: string;
  readonly kind: "hunk" | "add" | "del" | "note" | "context";
  readonly side?: "new" | "old";
  readonly line?: number;
}

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

export function numberLines(patch: string): ReadonlyArray<DiffLine> {
  let older = 0;
  let newer = 0;
  return patch
    .replace(/\n$/, "")
    .split("\n")
    .map((text): DiffLine => {
      const hunk = HUNK.exec(text);
      if (hunk !== null) {
        older = Number(hunk[1]);
        newer = Number(hunk[2]);
        return { text, kind: "hunk" };
      }
      if (text.startsWith("\\")) return { text, kind: "note" };
      if (text.startsWith("+"))
        return { text, kind: "add", side: "new", line: newer++ };
      if (text.startsWith("-"))
        return { text, kind: "del", side: "old", line: older++ };
      older++;
      return { text, kind: "context", side: "new", line: newer++ };
    });
}

interface Place {
  readonly path: string;
  readonly side: "new" | "old";
  readonly line: number;
}

function placeKey(place: Place): string {
  return `${place.side}:${place.line}:${place.path}`;
}

// What the file list needs beyond the files: the threads on the head's
// lines, where a new one is being written, and how to write it.
interface Annotations {
  readonly owner: string;
  readonly name: string;
  readonly number: number;
  readonly threads: ReadonlyMap<string, ReadonlyArray<Thread>>;
  readonly target: Place | undefined;
  readonly csrf: string | null;
  // The head the page shows, which a new thread names.
  readonly head: string;
}

function inlineThread<Msg>(
  h: Html.H<Msg>,
  conversation: string,
  thread: Thread,
  repo: { readonly owner: string; readonly name: string },
) {
  return h.li
    .key(thread.id)
    .attr("id", `thread-${thread.id}`)
    .children(
      h.p
        .class("muted")
        .children(
          thread.resolved
            ? h.span.class("badge state-closed").children("resolved")
            : h.span.class("badge state-open").children("open"),
          ` ${thread.author} · ${date(thread.at)}`,
          thread.severity === undefined ? "" : ` · ${thread.severity}`,
        ),
      markdown(h, thread.body, repo),
      thread.suggestion === undefined
        ? null
        : h.pre.class("suggestion").children(h.code(thread.suggestion)),
      (thread.repliesOmitted ?? 0) === 0
        ? null
        : h.p
            .class("muted")
            .children(
              `${thread.repliesOmitted} earlier repl${thread.repliesOmitted === 1 ? "y is" : "ies are"} not shown.`,
            ),
      thread.replies.map((reply) =>
        h.div
          .key(reply.id)
          .class("reply")
          .children(
            h.p.class("muted").children(`${reply.author} · ${date(reply.at)}`),
            markdown(h, reply.body, repo),
          ),
      ),
      h.p(
        h.a
          .attr("href", `${conversation}#thread-${thread.id}`)
          .children("Reply or resolve in the conversation"),
      ),
    );
}

function lineView<Msg>(
  h: Html.H<Msg>,
  file: PullFile,
  notes: Annotations,
  line: DiffLine,
  index: number,
) {
  const { owner, name, number } = notes;
  const place =
    line.side === undefined || line.line === undefined
      ? undefined
      : { path: file.path, side: line.side, line: line.line };
  const key = place === undefined ? undefined : placeKey(place);
  const threads = key === undefined ? [] : (notes.threads.get(key) ?? []);
  const writing =
    key !== undefined &&
    notes.target !== undefined &&
    placeKey(notes.target) === key;
  const conversation = AppRoute.Pull.href({
    params: { owner, name, number },
    search: {},
  });
  const anchor =
    place === undefined
      ? undefined
      : `line-${place.side}-${place.line}-${encodeURIComponent(file.path)}`;
  return [
    h.div
      .key(String(index))
      .class("line", line.kind)
      .attrs(anchor === undefined ? {} : { id: anchor })
      .children(
        place === undefined
          ? h.span.class("ln").children("")
          : h.a
              .class("ln")
              .attrs({
                href: `${AppRoute.PullFiles.href({
                  params: { owner, name, number },
                  search: place,
                })}#${anchor ?? ""}`,
                title: `Comment on ${place.side === "old" ? "removed " : ""}line ${place.line}`,
              })
              .children(String(place.line)),
        diffCode(h, file.path, line.text, line.kind),
      ),
    threads.length === 0
      ? null
      : h.ol
          .key(`threads-${index}`)
          .class("inline-threads comments")
          .children(
            threads.map((t) =>
              inlineThread(h, conversation, t, { owner, name }),
            ),
          ),
    !writing || notes.csrf === null || place === undefined
      ? null
      : h.div
          .key(`new-${index}`)
          .class("inline-form")
          .children(
            writeForm(
              h,
              `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${number}/threads`,
              notes.csrf,
              h.input.attrs({
                type: "hidden",
                name: "path",
                value: place.path,
              }),
              h.input.attrs({
                type: "hidden",
                name: "commit",
                value: notes.head,
              }),
              h.input.attrs({
                type: "hidden",
                name: "side",
                value: place.side,
              }),
              h.input.attrs({
                type: "hidden",
                name: "line",
                value: String(place.line),
              }),
              h.label
                .attr("for", "new-thread")
                .children(
                  `Comment on ${place.side === "old" ? "removed " : ""}line ${place.line} (Markdown)`,
                ),
              h.textarea.attrs({
                id: "new-thread",
                name: "body",
                rows: "4",
                required: "",
                autofocus: "",
              }),
              h.p(
                h.button
                  .class("primary")
                  .attr("type", "submit")
                  .children("Comment"),
                " ",
                h.a
                  .attr(
                    "href",
                    `${AppRoute.PullFiles.href({
                      params: { owner, name, number },
                      search: {},
                    })}#${anchor ?? ""}`,
                  )
                  .children("Cancel"),
              ),
            ),
          ),
  ];
}

// One changed file: its status, path and counts, then its diff, each line
// drawn by `line` (or why there is no diff).
function diffFile<Msg>(
  h: Html.H<Msg>,
  file: PullFile,
  index: number,
  line: (
    line: DiffLine,
    index: number,
  ) => View.Content<Msg> | ReadonlyArray<View.Content<Msg>>,
) {
  const counts =
    file.additions === undefined
      ? ""
      : ` +${file.additions} −${file.deletions ?? 0}`;
  return h.li
    .key(file.path)
    .attr("id", `file-${index}`)
    .children(
      h.p(
        h.span.class("badge", `file-${file.status}`).children(file.status),
        " ",
        h.code(file.path),
        h.span.class("muted").children(counts),
        file.owners === undefined || file.owners.length === 0
          ? null
          : h.span
              .class("owners")
              .attr("title", "Code owners")
              .children(
                "Owned by ",
                ...file.owners.flatMap((owner, i) => [
                  i === 0 ? "" : ", ",
                  h.a.attr("href", ownerHref(owner)).children(`@${owner}`),
                ]),
              ),
      ),
      // An empty patch: only the mode changed, or an empty file came
      // or went.
      file.patch === undefined || file.patch === ""
        ? h.p
            .class("muted")
            .children(
              (file.patchOmitted !== undefined && OMITTED[file.patchOmitted]) ||
                (file.patch === ""
                  ? "No lines changed."
                  : "This diff was not loaded."),
            )
        : h.div
            .class("diff")
            .children(...numberLines(file.patch).flatMap(line)),
    );
}

// A changed file with numbered lines and nothing more (a commit's or a
// comparison's, where no thread can be written).
export function plainDiffFile<Msg>(
  h: Html.H<Msg>,
  file: PullFile,
  index: number,
) {
  return diffFile(h, file, index, (line, i) =>
    h.div
      .key(String(i))
      .class("line", line.kind)
      .children(
        h.span
          .class("ln")
          .children(line.line === undefined ? "" : String(line.line)),
        diffCode(h, file.path, line.text, line.kind),
      ),
  );
}

function fileView<Msg>(
  h: Html.H<Msg>,
  file: PullFile,
  index: number,
  notes: Annotations,
) {
  return diffFile(h, file, index, (line, i) =>
    lineView(h, file, notes, line, i).filter((part) => part !== null),
  );
}

export const PullFilesPage = Html.component({
  name: "PullFilesPage",
  props: FilesProps,
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    files: {
      query: GetPullFiles,
      args: ({ props }) => ({
        owner: props.owner,
        name: props.name,
        number: props.number,
      }),
    },
    // Whether it is open: only an open pull request takes new threads.
    pull: {
      query: GetPull,
      args: ({ props }) => ({
        owner: props.owner,
        name: props.name,
        number: props.number,
      }),
    },
    threads: {
      query: PullThreads,
      args: ({ props }) => ({
        owner: props.owner,
        name: props.name,
        number: props.number,
      }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [
      Head.title(`Files · #${props.number} · ${props.owner}/${props.name}`),
    ],
    view: (h) => {
      const { owner, name, number } = h.props;
      const session = AsyncResult.isSuccess(h.queries.session)
        ? h.queries.session.value
        : null;
      // As the API: anyone signed in who reads the repository may start
      // a thread, with a token that writes.
      const open =
        AsyncResult.isSuccess(h.queries.pull) &&
        h.queries.pull.value.state === "open";
      // A locked conversation takes new threads only from writers.
      const role = AsyncResult.isSuccess(h.queries.repo)
        ? h.queries.repo.value.yourRole
        : undefined;
      const lockedOut =
        AsyncResult.isSuccess(h.queries.pull) &&
        h.queries.pull.value.locked !== undefined &&
        role !== "write" &&
        role !== "admin";
      const csrf =
        session === null ||
        session.scope === "read" ||
        !open ||
        lockedOut ||
        writesLocked(h.queries.repo)
          ? null
          : session.csrf;
      const target =
        h.props.path !== undefined && h.props.line !== undefined
          ? {
              path: h.props.path,
              side: h.props.side ?? "new",
              line: h.props.line,
            }
          : undefined;
      return h.section(
        repoHeader(h, owner, name, "pulls", h.queries.repo),
        pullTabs(h, owner, name, number, "files"),
        formError(h, h.props.error),
        AsyncResult.isSuccess(h.queries.pull)
          ? lockBanner(h, h.queries.pull.value)
          : null,
        AsyncResult.match(h.queries.files, {
          onInitial: () => loading(h, "changes"),
          onFailure: (result) =>
            failed(
              h,
              result,
              "pull request",
              AppRoute.PullFiles.href({
                params: { owner, name, number },
                search: {},
              }),
            ),
          onSuccess: ({ value }) => {
            // Threads written against the head shown here, by line;
            // the rest are on lines that may since have moved.
            const all = AsyncResult.isSuccess(h.queries.threads)
              ? h.queries.threads.value.threads
              : [];
            // The lines this page shows, so a thread on any other line
            // (outside the hunks, or in a file without a diff here) is
            // counted rather than lost.
            const shown = new Set<string>();
            for (const file of value.files)
              if (file.patch !== undefined)
                for (const line of numberLines(file.patch))
                  if (line.side !== undefined && line.line !== undefined)
                    shown.add(
                      placeKey({
                        path: file.path,
                        side: line.side,
                        line: line.line,
                      }),
                    );
            const threads = new Map<string, Array<Thread>>();
            let elsewhere = 0;
            for (const thread of all) {
              if (thread.path === undefined) continue;
              const key =
                thread.line === undefined || thread.commit !== value.headSha
                  ? undefined
                  : placeKey({
                      path: thread.path,
                      side: thread.side === "old" ? "old" : "new",
                      line: thread.line,
                    });
              if (key === undefined || !shown.has(key)) {
                elsewhere++;
                continue;
              }
              threads.set(key, [...(threads.get(key) ?? []), thread]);
            }
            const notes: Annotations = {
              owner,
              name,
              number,
              threads,
              target,
              csrf,
              head: value.headSha,
            };
            const uncounted = value.files.some(
              (file) => file.additions === undefined,
            );
            const added = value.files.reduce(
              (sum, file) => sum + (file.additions ?? 0),
              0,
            );
            const deleted = value.files.reduce(
              (sum, file) => sum + (file.deletions ?? 0),
              0,
            );
            return [
              h.p
                .class("muted")
                .children(
                  `${value.files.length} file(s) changed, +${added} −${deleted}`,
                  uncounted ? " (not counting files without a diff)" : "",
                  value.truncated
                    ? "; more files changed than are listed."
                    : "",
                  value.codeOwners?.path != null
                    ? ` Owners from ${value.codeOwners.path}.`
                    : "",
                ),
              value.codeOwners === undefined ||
              value.codeOwners.errors.length === 0
                ? null
                : h.details
                    .class("codeowners-errors")
                    .children(
                      h.summary(
                        `${value.codeOwners.errors.length} problem(s) in ${value.codeOwners.path ?? "CODEOWNERS"}`,
                      ),
                      h.ul(
                        ...value.codeOwners.errors.map((error) =>
                          h.li(
                            error.line > 0 ? `Line ${error.line}: ` : "",
                            error.message,
                          ),
                        ),
                      ),
                    ),
              csrf === null || value.files.length === 0
                ? null
                : h.p
                    .class("muted")
                    .children("Select a line number to comment on it."),
              AsyncResult.isFailure(h.queries.threads)
                ? h.p.class("muted").children(
                    "Review threads could not be loaded. ",
                    h.a
                      .attr(
                        "href",
                        AppRoute.Pull.href({
                          params: { owner, name, number },
                          search: {},
                        }),
                      )
                      .children("See the conversation"),
                    ".",
                  )
                : null,
              elsewhere === 0
                ? null
                : h.p.class("muted").children(
                    `${elsewhere} thread(s) on files are not shown here: they are on an earlier commit, a whole file or lines outside these diffs. `,
                    h.a
                      .attr(
                        "href",
                        AppRoute.Pull.href({
                          params: { owner, name, number },
                          search: {},
                        }),
                      )
                      .children("See the conversation"),
                    ".",
                  ),
              value.files.length === 0
                ? null
                : h.ol
                    .class("files diffs")
                    .children(
                      ...value.files.map((file, i) =>
                        fileView(h, file, i, notes),
                      ),
                    ),
            ];
          },
        }),
      );
    },
  })
  .pipe(
    Component.provide([
      CurrentSession.layer,
      GetRepo.layer,
      GetPull.layer,
      GetPullFiles.layer,
      PullThreads.layer,
    ]),
  );

export const PullCommitsPage = Html.component({
  name: "PullCommitsPage",
  props: Props,
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    commits: {
      query: GetPullCommits,
      args: ({ props }) => ({
        owner: props.owner,
        name: props.name,
        number: props.number,
      }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [
      Head.title(`Commits · #${props.number} · ${props.owner}/${props.name}`),
    ],
    view: (h) => {
      const { owner, name, number } = h.props;
      return h.section(
        repoHeader(h, owner, name, "pulls", h.queries.repo),
        pullTabs(h, owner, name, number, "commits"),
        AsyncResult.match(h.queries.commits, {
          onInitial: () => loading(h, "commits"),
          onFailure: (result) =>
            failed(
              h,
              result,
              "pull request",
              AppRoute.PullCommits.href({ params: { owner, name, number } }),
            ),
          onSuccess: ({ value }) => [
            value.commits.length === 0
              ? h.p.class("muted").children("No commits.")
              : commitList(h, owner, name, value.commits),
            value.truncated
              ? h.p
                  .class("muted")
                  .children(
                    `Only the first ${value.commits.length} commits are shown.`,
                  )
              : null,
          ],
        }),
      );
    },
  })
  .pipe(Component.provide([GetRepo.layer, GetPullCommits.layer]));
