// A repository's code: the tree at a path and ref, with the README below
// the root listing.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  CurrentSession,
  GetBlob,
  GetRepo,
  GetStargazers,
  GetSubscription,
  GetTree,
} from "../api";
import type { Repo, Tree, TreeEntry } from "../domain";
import { AppRoute } from "../routes";
import {
  date,
  failed,
  loading,
  markdown,
  repoHeader,
  writeForm,
  writes,
  draftCheckbox,
  topicChips,
} from "../views";

const README = /^readme(\.(md|markdown|txt))?$/i;

// The instructions a repository leaves for coding agents, at the root
// (docs/how-it-works.md, "AGENTS.md"): a link beside the README, only
// when the listed root holds one.
function agentsLink<Msg>(
  h: Html.H<Msg>,
  owner: string,
  name: string,
  ref: string | undefined,
  tree: Tree,
) {
  return tree.path === "" &&
    tree.entries.some(
      (entry) => entry.type === "blob" && entry.name === "AGENTS.md",
    )
    ? h.p.class("muted").children(
        "Instructions for coding agents: ",
        h.a
          .attr(
            "href",
            AppRoute.Blob.href({
              params: { owner, name },
              search: { ref, path: "AGENTS.md" },
            }),
          )
          .children("AGENTS.md"),
      )
    : null;
}

function parent(path: string): string {
  const at = path.lastIndexOf("/");
  return at === -1 ? "" : path.slice(0, at);
}

// A repository still being imported, or whose import failed: what its
// admins (the only ones who see it) can do.
function importState<Msg>(h: Html.H<Msg>, repo: Repo) {
  const source = repo.import;
  const here = AppRoute.Repo.href({
    params: { owner: repo.owner, name: repo.name },
  });
  return repo.state === "importing"
    ? h.div(
        h.p(
          h.span.class("badge").children("importing"),
          repo.forkedFrom === undefined ? " Copying " : " Forking ",
          source === undefined ? "the source" : h.code(source.url),
          source?.branch == null ? "" : ` (${source.branch})`,
          source === undefined ? "" : ` since ${date(source.startedAt)}`,
          ". Its code shows here once the import is done.",
        ),
        // A full load: the repository read in the page may be cached.
        h.p(h.a.attrs({ href: here, rel: "external" }).children("Refresh")),
      )
    : h.div(
        h.p
          .attr("role", "alert")
          .children(
            repo.forkedFrom === undefined ? "The import " : "The fork ",
            source === undefined ? "" : ["from ", h.code(source.url), " "],
            `failed: ${source?.failure ?? "unknown reason"}.`,
          ),
        h.p(
          h.a
            .attr(
              "href",
              AppRoute.RepoDelete.href({
                params: { owner: repo.owner, name: repo.name },
                search: {},
              }),
            )
            .children("Delete it"),
          repo.forkedFrom === undefined
            ? " to free the name, then import again."
            : " to free the name, then fork again.",
        ),
      );
}

// On a fork's branch: propose it to the repository it was forked from,
// for whoever may push to the fork (POST /<source>/pulls with headRepo).
function proposeToSource<Msg>(
  h: Html.H<Msg>,
  owner: string,
  name: string,
  tree: Tree,
  queries: {
    readonly session: AsyncResult.AsyncResult<
      { readonly scope: string; readonly csrf: string } | null,
      unknown
    >;
    readonly repo: AsyncResult.AsyncResult<Repo, unknown>;
  },
) {
  if (
    !tree.branch ||
    tree.commit === null ||
    !AsyncResult.isSuccess(queries.session) ||
    !AsyncResult.isSuccess(queries.repo)
  )
    return null;
  const session = queries.session.value;
  const repo = queries.repo.value;
  if (
    repo.forkedFrom === undefined ||
    session === null ||
    !writes(session, repo.yourRole)
  )
    return null;
  return h.details.class("propose").children(
    h.summary(`Propose ${tree.ref} to ${repo.forkedFrom}`),
    writeForm(
      h,
      `/${repo.forkedFrom}/pulls`,
      session.csrf,
      h.input.attrs({ type: "hidden", name: "head", value: tree.ref }),
      h.input.attrs({
        type: "hidden",
        name: "headRepo",
        value: `${owner}/${name}`,
      }),
      h.label.attr("for", "propose-title").children("Title"),
      h.input.attrs({
        id: "propose-title",
        name: "title",
        required: "",
        maxlength: "200",
        value: tree.ref,
      }),
      h.label
        .attr("for", "propose-base")
        .children("Into branch (its default if empty)"),
      h.input.attrs({ id: "propose-base", name: "base", maxlength: "255" }),
      draftCheckbox(h),
      h.button
        .class("primary")
        .attr("type", "submit")
        .children("Open pull request"),
    ),
  );
}

// The star count, linked to the stargazers, and a form to star or unstar
// for a session that may write.
function stars<Msg>(
  h: Html.H<Msg>,
  owner: string,
  name: string,
  session: AsyncResult.AsyncResult<
    { readonly scope: string; readonly csrf: string } | null,
    unknown
  >,
  gazers: AsyncResult.AsyncResult<
    { readonly count: number; readonly starred: boolean },
    unknown
  >,
) {
  if (!AsyncResult.isSuccess(gazers)) return null;
  const { count, starred } = gazers.value;
  const label = count === 1 ? "1 star" : `${count} stars`;
  const counted = h.a
    .class("counter")
    .attrs({
      href: AppRoute.Stargazers.href({ params: { owner, name } }),
      title: label,
      "aria-label": label,
    })
    .children(String(count));
  const signedIn =
    AsyncResult.isSuccess(session) &&
    session.value !== null &&
    session.value.scope !== "read"
      ? session.value
      : null;
  return h.div.class("stars").children(
    signedIn === null
      ? // Signed out: no button to press, the count links its list.
        h.a
          .class("button quiet icon-star")
          .attr("href", AppRoute.Stargazers.href({ params: { owner, name } }))
          .children(label)
      : writeForm(
          h,
          `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/${starred ? "unstar" : "star"}`,
          signedIn.csrf,
          h.div.class("button-group").children(
            h.button
              .class("icon-star")
              .attr("type", "submit")
              .attr("aria-pressed", starred ? "true" : "false")
              .children(starred ? "Starred" : "Star"),
            counted,
          ),
        ),
  );
}

// The clone address. With SSH on, two radio buttons switch between the
// HTTPS and SSH addresses in CSS alone (.clone-choice:has(...)), so the choice
// needs no state and the address stays selectable with one click.
function cloneBox<Msg>(h: Html.H<Msg>, https: string, ssh: string | undefined) {
  if (ssh === undefined)
    return h.div
      .class("clone")
      .children(h.span.class("clone-label").children("Clone"), h.code(https));
  return h.div
    .class("clone", "clone-choice")
    .attr("role", "group")
    .attr("aria-label", "Clone address")
    .children(
      h.input.attrs({
        type: "radio",
        name: "clone-protocol",
        id: "clone-https",
        checked: "",
      }),
      h.label.class("clone-label").attr("for", "clone-https").children("HTTPS"),
      h.input.attrs({ type: "radio", name: "clone-protocol", id: "clone-ssh" }),
      h.label.class("clone-label").attr("for", "clone-ssh").children("SSH"),
      h.code.class("clone-https").children(https),
      h.code.class("clone-ssh").children(ssh),
    );
}

// A form to watch or stop watching, for a session that may write.
function watch<Msg>(
  h: Html.H<Msg>,
  owner: string,
  name: string,
  session: AsyncResult.AsyncResult<
    { readonly scope: string; readonly csrf: string } | null,
    unknown
  >,
  subscription: AsyncResult.AsyncResult<
    { readonly watching: boolean; readonly watchers: number },
    unknown
  >,
) {
  if (
    !AsyncResult.isSuccess(subscription) ||
    !AsyncResult.isSuccess(session) ||
    session.value === null ||
    session.value.scope === "read"
  )
    return null;
  const { watching, watchers } = subscription.value;
  return h.div.class("stars").children(
    writeForm(
      h,
      `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/${watching ? "unwatch" : "watch"}`,
      session.value.csrf,
      h.div.class("button-group").children(
        h.button
          .class("icon-eye")
          .attr("type", "submit")
          .attr("aria-pressed", watching ? "true" : "false")
          .children(watching ? "Unwatch" : "Watch"),
        h.span
          .class("counter")
          .attr("title", watchers === 1 ? "1 watcher" : `${watchers} watchers`)
          .children(
            h.span.attr("aria-hidden", "true").children(String(watchers)),
            h.span
              .class("visually-hidden")
              .children(watchers === 1 ? "1 watcher" : `${watchers} watchers`),
          ),
      ),
    ),
  );
}

export const TreePage = Html.component({
  name: "TreePage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    ref: Schema.optional(Schema.String),
    path: Schema.String,
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    // Only once there is code: an import still running, or one that
    // failed, has none to list.
    tree: {
      query: GetTree,
      args: ({ props, queries }) =>
        AsyncResult.isSuccess(queries.repo) &&
        (queries.repo.value.state ?? "active") === "active"
          ? {
              owner: props.owner,
              name: props.name,
              ref: props.ref,
              path: props.path,
            }
          : undefined,
    },
    // Watching, for a signed-in viewer, once the repository is ready.
    subscription: {
      query: GetSubscription,
      args: ({ props, queries }) =>
        AsyncResult.isSuccess(queries.repo) &&
        (queries.repo.value.state ?? "active") === "active" &&
        AsyncResult.isSuccess(queries.session) &&
        queries.session.value !== null
          ? { owner: props.owner, name: props.name }
          : undefined,
    },
    // Stars, once the repository is ready.
    gazers: {
      query: GetStargazers,
      args: ({ props, queries }) =>
        AsyncResult.isSuccess(queries.repo) &&
        (queries.repo.value.state ?? "active") === "active"
          ? { owner: props.owner, name: props.name }
          : undefined,
    },
    // The README of the listed directory, once the tree names one.
    readme: {
      query: GetBlob,
      args: ({ props, queries }) => {
        if (!AsyncResult.isSuccess(queries.tree)) return undefined;
        const entry = queries.tree.value.entries.find(
          (e) => e.type === "blob" && README.test(e.name),
        );
        return entry === undefined
          ? undefined
          : {
              owner: props.owner,
              name: props.name,
              ref: props.ref,
              path: entry.path,
            };
      },
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [
      Head.title(
        props.path === ""
          ? `${props.owner}/${props.name}`
          : `${props.path} · ${props.owner}/${props.name}`,
      ),
    ],
    view: (h) => {
      const { owner, name, ref, path } = h.props;
      const here =
        path === ""
          ? AppRoute.Repo.href({ params: { owner, name } })
          : AppRoute.Tree.href({
              params: { owner, name },
              search: { ref, path },
            });
      const link = (entry: TreeEntry) =>
        entry.type === "tree"
          ? AppRoute.Tree.href({
              params: { owner, name },
              search: { ref, path: entry.path },
            })
          : AppRoute.Blob.href({
              params: { owner, name },
              search: { ref, path: entry.path },
            });
      return h.section(
        repoHeader(h, owner, name, "code", h.queries.repo),
        AsyncResult.match(h.queries.repo, {
          onInitial: () => null,
          onFailure: () => null,
          onSuccess: ({ value }) =>
            h.div.class("repo-meta").children(
              value.description === ""
                ? null
                : h.p.class("description").children(value.description),
              topicChips(h, value.topics ?? []),
              value.forkedFrom === undefined
                ? null
                : h.p
                    .class("muted")
                    .children(
                      "Forked from ",
                      h.a
                        .attr("href", `/${value.forkedFrom}`)
                        .children(value.forkedFrom),
                    ),
              value.generatedFrom === undefined
                ? null
                : h.p
                    .class("muted")
                    .children(
                      "Generated from ",
                      h.a
                        .attr("href", `/${value.generatedFrom}`)
                        .children(value.generatedFrom),
                    ),
              h.div.class("repo-bar").children(
                h.div.class("repo-actions").children(
                  value.template === true &&
                    (value.state ?? "active") === "active" &&
                    AsyncResult.isSuccess(h.queries.session) &&
                    h.queries.session.value !== null
                    ? h.a
                        .class("button primary")
                        .attr(
                          "href",
                          AppRoute.RepoGenerate.href({
                            params: { owner, name },
                            search: {},
                          }),
                        )
                        .children("Use this template")
                    : null,
                  stars(h, owner, name, h.queries.session, h.queries.gazers),
                  watch(
                    h,
                    owner,
                    name,
                    h.queries.session,
                    h.queries.subscription,
                  ),
                  (value.state ?? "active") === "active" &&
                    AsyncResult.isSuccess(h.queries.session) &&
                    h.queries.session.value !== null
                    ? h.a
                        .class("button icon-fork")
                        .attr(
                          "href",
                          AppRoute.RepoFork.href({
                            params: { owner, name },
                            search: {},
                          }),
                        )
                        .children("Fork")
                    : null,
                  h.a
                    .class("button quiet")
                    .attr(
                      "href",
                      AppRoute.Forks.href({
                        params: { owner, name },
                        search: {},
                      }),
                    )
                    .children("Forks"),
                ),
                h.div.class("repo-tools").children(
                  h.a
                    .class("button", "quiet")
                    .attr(
                      "href",
                      AppRoute.Search.href({
                        params: { owner, name },
                        search: {},
                      }),
                    )
                    .children("Search"),
                  cloneBox(h, value.cloneUrl, value.sshUrl),
                ),
              ),
            ),
        }),
        // The tree waits for the repository, so a repository the viewer
        // cannot see answers for both.
        AsyncResult.isFailure(h.queries.repo)
          ? failed(h, h.queries.repo, "path", here)
          : AsyncResult.isSuccess(h.queries.repo) &&
              (h.queries.repo.value.state ?? "active") !== "active"
            ? importState(h, h.queries.repo.value)
            : AsyncResult.match(h.queries.tree, {
                onInitial: () => loading(h, "files"),
                onFailure: (result) =>
                  failed(
                    h,
                    result,
                    "path",
                    path === ""
                      ? AppRoute.Repo.href({ params: { owner, name } })
                      : AppRoute.Tree.href({
                          params: { owner, name },
                          search: { ref, path },
                        }),
                  ),
                onSuccess: ({ value: tree }) =>
                  h.div(
                    h.p.class("crumbs").children(
                      h.span.class("badge").children(tree.ref),
                      tree.commit === null
                        ? null
                        : [
                            " ",
                            h.code
                              .attr("title", tree.commit)
                              .children(tree.commit.slice(0, 7)),
                          ],
                      tree.path === "" ? null : ` / ${tree.path}`,
                      tree.commit === null
                        ? null
                        : [
                            " · ",
                            h.a
                              .attr(
                                "href",
                                AppRoute.Commits.href({
                                  params: { owner, name },
                                  search: {
                                    ref: tree.ref,
                                    path: tree.path || undefined,
                                  },
                                }),
                              )
                              .children("History"),
                            " · ",
                            h.a
                              .attr(
                                "href",
                                AppRoute.Branches.href({
                                  params: { owner, name },
                                }),
                              )
                              .children("Branches"),
                            " · ",
                            h.a
                              .attr(
                                "href",
                                AppRoute.Releases.href({
                                  params: { owner, name },
                                  search: {},
                                }),
                              )
                              .children("Releases"),
                            ...(tree.branch &&
                            AsyncResult.isSuccess(h.queries.session) &&
                            AsyncResult.isSuccess(h.queries.repo) &&
                            writes(
                              h.queries.session.value,
                              h.queries.repo.value.yourRole,
                            )
                              ? [
                                  " · ",
                                  h.a
                                    .attr(
                                      "href",
                                      AppRoute.FileNew.href({
                                        params: { owner, name },
                                        search: {
                                          ref,
                                          dir: tree.path || undefined,
                                        },
                                      }),
                                    )
                                    .children("New file"),
                                  " · ",
                                  h.a
                                    .attr(
                                      "href",
                                      AppRoute.Workspace.href({
                                        params: { owner, name },
                                        search: {
                                          ref,
                                          dir: tree.path || undefined,
                                        },
                                      }),
                                    )
                                    .children("Workspace"),
                                  " · ",
                                  h.a
                                    .attr(
                                      "href",
                                      AppRoute.FileUpload.href({
                                        params: { owner, name },
                                        search: {
                                          ref,
                                          dir: tree.path || undefined,
                                        },
                                      }),
                                    )
                                    .children("Upload files"),
                                ]
                              : []),
                          ],
                    ),
                    proposeToSource(h, owner, name, tree, {
                      session: h.queries.session,
                      repo: h.queries.repo,
                    }),
                    tree.commit === null
                      ? h.div(
                          h.p(
                            "This repository is empty. Push a branch to start:",
                          ),
                          AsyncResult.isSuccess(h.queries.repo)
                            ? h.pre
                                .class("text")
                                .children(
                                  h.code(
                                    `git remote add origin ${h.queries.repo.value.cloneUrl}\ngit push -u origin ${tree.ref}`,
                                  ),
                                )
                            : null,
                        )
                      : h.ul.class("files").children(
                          tree.path === ""
                            ? null
                            : h.li.key("..").children(
                                h.a
                                  .attr(
                                    "href",
                                    AppRoute.Tree.href({
                                      params: { owner, name },
                                      search: {
                                        ref,
                                        path: parent(tree.path) || undefined,
                                      },
                                    }),
                                  )
                                  .children(".."),
                              ),
                          ...tree.entries.map((entry) =>
                            h.li
                              .key(entry.path)
                              .class(`entry-${entry.type}`)
                              .children(
                                entry.type === "submodule"
                                  ? h.span(`${entry.name} (submodule)`)
                                  : h.a
                                      .attr("href", link(entry))
                                      .children(
                                        entry.type === "tree"
                                          ? `${entry.name}/`
                                          : entry.name,
                                      ),
                              ),
                          ),
                        ),
                    agentsLink(h, owner, name, ref, tree),
                  ),
              }),
        AsyncResult.match(h.queries.readme, {
          onInitial: () => null,
          onFailure: () => null,
          onSuccess: ({ value }) =>
            value.text === undefined
              ? null
              : h.article.class("readme").children(
                  h.h2(value.path.split("/").pop() ?? value.path),
                  /\.(md|markdown)$/i.test(value.path)
                    ? markdown(h, value.text, undefined, {
                        owner,
                        name,
                        ref: ref ?? "",
                        dir: value.path.includes("/")
                          ? value.path.slice(0, value.path.lastIndexOf("/"))
                          : "",
                      })
                    : h.pre.class("text").children(value.text),
                ),
        }),
      );
    },
  })
  .pipe(
    Component.provide([
      CurrentSession.layer,
      GetRepo.layer,
      GetTree.layer,
      GetBlob.layer,
      GetStargazers.layer,
      GetSubscription.layer,
    ]),
  );
