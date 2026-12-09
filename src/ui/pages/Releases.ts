// Releases: the list (/:owner/:name/releases), one release with its notes
// and files (/:owner/:name/releases/:id), and the form for a new one
// (/:owner/:name/releases/new). Writers see drafts and get the forms.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head, Mount } from "effect/ui";
import { Html } from "effect/ui/html";
import { CurrentSession, GetRelease, GetRepo, RepoReleases } from "../api";
import { AppRoute } from "../routes";
import {
  date,
  failed,
  formError,
  loading,
  markdown,
  repoHeader,
  RestoreText,
  writeForm,
  writes,
} from "../views";

const DONE: Record<string, string> = {
  saved: "Release saved.",
  deleted: "Release deleted. Its tag stays.",
  uploaded: "File uploaded.",
  "asset-deleted": "File deleted.",
};

// MAX_FORM_UPLOAD_BYTES in src/api/forms.ts.
const MAX_UPLOAD_MB = 25;

export function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

function badges<Msg>(
  h: Html.H<Msg>,
  release: { readonly draft: boolean; readonly prerelease: boolean },
) {
  return [
    ...(release.draft ? [" ", h.span.class("badge").children("draft")] : []),
    ...(release.prerelease
      ? [" ", h.span.class("badge").children("prerelease")]
      : []),
  ];
}

function status<Msg>(h: Html.H<Msg>, done: string | undefined) {
  return done !== undefined && Object.hasOwn(DONE, done)
    ? h.p.attr("role", "status").children(DONE[done]!)
    : null;
}

const repoProps = {
  owner: Schema.String,
  name: Schema.String,
  error: Schema.optional(Schema.String),
  done: Schema.optional(Schema.String),
};

export const ReleasesPage = Html.component({
  name: "ReleasesPage",
  props: Schema.Struct(repoProps),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    releases: {
      query: RepoReleases,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [
      Head.title(`Releases · ${props.owner}/${props.name}`),
    ],
    view: (h) => {
      const { owner, name } = h.props;
      const here = AppRoute.Releases.href({
        params: { owner, name },
        search: {},
      });
      const session = AsyncResult.isSuccess(h.queries.session)
        ? h.queries.session.value
        : null;
      const role = AsyncResult.isSuccess(h.queries.repo)
        ? h.queries.repo.value.yourRole
        : undefined;
      return h.section(
        repoHeader(h, owner, name, "code", h.queries.repo),
        h.h2("Releases"),
        formError(h, h.props.error),
        status(h, h.props.done),
        writes(session, role)
          ? h.p(
              h.a
                .class("button", "primary")
                .attr(
                  "href",
                  AppRoute.NewRelease.href({
                    params: { owner, name },
                    search: {},
                  }),
                )
                .children("New release"),
            )
          : null,
        AsyncResult.match(h.queries.releases, {
          onInitial: () => loading(h, "releases"),
          onFailure: (result) => failed(h, result, "releases", here),
          onSuccess: ({ value }) =>
            value.releases.length === 0
              ? h.p.class("muted").children("No releases yet.")
              : h.ul.class("list").children(
                  value.releases.map((release) =>
                    h.li.key(release.id).children(
                      h.a
                        .attr(
                          "href",
                          AppRoute.Release.href({
                            params: { owner, name, id: release.id },
                            search: {},
                          }),
                        )
                        .children(h.strong(release.name)),
                      " ",
                      h.span.class("badge").children(release.tag),
                      ...badges(h, release),
                      h.p
                        .class("muted")
                        .children(
                          `${release.author || "ore"} · `,
                          h.time
                            .attr(
                              "datetime",
                              release.publishedAt ?? release.createdAt,
                            )
                            .children(
                              date(release.publishedAt ?? release.createdAt),
                            ),
                        ),
                    ),
                  ),
                ),
        }),
      );
    },
  })
  .pipe(
    Component.provide([
      CurrentSession.layer,
      GetRepo.layer,
      RepoReleases.layer,
    ]),
  );

export const ReleasePage = Html.component({
  name: "ReleasePage",
  props: Schema.Struct({ ...repoProps, id: Schema.String }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    release: {
      query: GetRelease,
      args: ({ props }) => ({
        owner: props.owner,
        name: props.name,
        id: props.id,
      }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [Head.title(`Release · ${props.owner}/${props.name}`)],
    view: (h) => {
      const { owner, name, id } = h.props;
      const here = AppRoute.Release.href({
        params: { owner, name, id },
        search: {},
      });
      const session = AsyncResult.isSuccess(h.queries.session)
        ? h.queries.session.value
        : null;
      const role = AsyncResult.isSuccess(h.queries.repo)
        ? h.queries.repo.value.yourRole
        : undefined;
      const csrf =
        session !== null && writes(session, role) ? session.csrf : null;
      return h.section(
        repoHeader(h, owner, name, "code", h.queries.repo),
        h.p
          .class("crumbs")
          .children(
            h.a
              .attr(
                "href",
                AppRoute.Releases.href({ params: { owner, name }, search: {} }),
              )
              .children("Releases"),
          ),
        formError(h, h.props.error),
        status(h, h.props.done),
        AsyncResult.match(h.queries.release, {
          onInitial: () => loading(h, "release"),
          onFailure: (result) => failed(h, result, "release", here),
          onSuccess: ({ value: release }) => {
            // The release's own id: the page may be /releases/latest.
            const base = `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/releases/${encodeURIComponent(release.id)}`;
            return h.div(
              h.h2(release.name, " ", ...badges(h, release)),
              h.p.class("muted").children(
                h.span.class("badge").children(release.tag),
                ` · ${release.author || "ore"} · `,
                release.publishedAt === null
                  ? "not published"
                  : h.time
                      .attr("datetime", release.publishedAt)
                      .children(date(release.publishedAt)),
                " · ",
                release.target !== null
                  ? h.span
                      .class("muted")
                      .children(`tag made at ${release.target} when published`)
                  : h.a
                      .attr(
                        "href",
                        AppRoute.Tree.href({
                          params: { owner, name },
                          search: { ref: release.tag },
                        }),
                      )
                      .children("Browse files"),
              ),
              h.div
                .class("release-notes")
                .children(markdown(h, release.body, { owner, name })),
              h.h3("Files"),
              release.assets.length === 0
                ? h.p.class("muted").children("No files.")
                : h.ul.class("list").children(
                    release.assets.map((asset) =>
                      h.li.key(asset.name).children(
                        h.a
                          .attrs({
                            href: `/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/releases/${encodeURIComponent(release.id)}/assets/${encodeURIComponent(asset.name)}`,
                            download: asset.name,
                          })
                          .children(asset.name),
                        h.span
                          .class("muted")
                          .children(
                            ` · ${size(asset.size)} · ${asset.run !== undefined ? "built by CI" : asset.uploader || "ore"}`,
                          ),
                        ...(csrf === null
                          ? []
                          : [
                              writeForm(
                                h,
                                `${base}/assets/${encodeURIComponent(asset.name)}/delete`,
                                csrf,
                                h.button
                                  .attr("type", "submit")
                                  .children("Delete"),
                              ),
                            ]),
                      ),
                    ),
                  ),
              ...(csrf === null
                ? []
                : [
                    h.form
                      .attrs({
                        method: "post",
                        action: `${base}/assets`,
                        enctype: "multipart/form-data",
                      })
                      .class("write")
                      .children(
                        h.input.attrs({
                          type: "hidden",
                          name: "csrf",
                          value: csrf,
                        }),
                        h.label
                          .attr("for", "asset-file")
                          .children(
                            `Add a file (up to ${MAX_UPLOAD_MB} MiB here; larger ones through the API)`,
                          ),
                        h.input.attrs({
                          id: "asset-file",
                          name: "file",
                          type: "file",
                          required: "",
                        }),
                        h.button
                          .class("primary")
                          .attr("type", "submit")
                          .children("Upload"),
                      ),
                    h.details
                      .class("release-edit")
                      // A refused save opens it again, where the fix goes.
                      .attrs(h.props.error === undefined ? {} : { open: "" })
                      .children(
                        h.summary("Edit release"),
                        writeForm(
                          h,
                          `${base}/edit`,
                          csrf,
                          h.label.attr("for", "release-name").children("Name"),
                          h.input.attrs({
                            id: "release-name",
                            name: "name",
                            maxlength: "100",
                            value: release.name,
                          }),
                          h.label.attr("for", "release-body").children("Notes"),
                          h.textarea
                            .attrs({
                              id: "release-body",
                              name: "body",
                              rows: "8",
                            })
                            .value(release.body)
                            .onMount(
                              RestoreText({ text: release.body }).pipe(
                                Mount.map(() => Component.noop),
                              ),
                            ),
                          h.label.class("check").children(
                            h.input.attrs({
                              type: "checkbox",
                              name: "draft",
                              ...(release.draft ? { checked: "" } : {}),
                            }),
                            " Draft",
                          ),
                          h.label.class("check").children(
                            h.input.attrs({
                              type: "checkbox",
                              name: "prerelease",
                              ...(release.prerelease ? { checked: "" } : {}),
                            }),
                            " Prerelease",
                          ),
                          h.button
                            .class("primary")
                            .attr("type", "submit")
                            .children("Save"),
                        ),
                      ),
                    // Deleting a release removes its files too: one step
                    // further away than Save.
                    h.details
                      .class("danger-zone")
                      .children(
                        h.summary("Delete release…"),
                        writeForm(
                          h,
                          `${base}/delete`,
                          csrf,
                          h.p
                            .class("muted")
                            .children(
                              "This deletes the release and its files. The tag stays.",
                            ),
                          h.button
                            .attr("type", "submit")
                            .class("danger")
                            .children("Delete release"),
                        ),
                      ),
                  ]),
            );
          },
        }),
      );
    },
  })
  .pipe(
    Component.provide([CurrentSession.layer, GetRepo.layer, GetRelease.layer]),
  );

export const NewReleasePage = Html.component({
  name: "NewReleasePage",
  props: Schema.Struct(repoProps),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [
      Head.title(`New release · ${props.owner}/${props.name}`),
    ],
    view: (h) => {
      const { owner, name } = h.props;
      const here = AppRoute.NewRelease.href({
        params: { owner, name },
        search: {},
      });
      const session = AsyncResult.isSuccess(h.queries.session)
        ? h.queries.session.value
        : null;
      return h.section(
        repoHeader(h, owner, name, "code", h.queries.repo),
        h.h2("New release"),
        formError(h, h.props.error),
        AsyncResult.match(h.queries.repo, {
          onInitial: () => loading(h, "repository"),
          onFailure: (result) => failed(h, result, "repository", here),
          onSuccess: ({ value: repo }) =>
            session === null || !writes(session, repo.yourRole)
              ? h.p
                  .class("muted")
                  .children(
                    "Only a writer of this repository, signed in with a token that may write, can make a release.",
                  )
              : writeForm(
                  h,
                  `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/releases`,
                  session.csrf,
                  h.label.attr("for", "release-tag").children("Tag"),
                  h.input.attrs({
                    id: "release-tag",
                    name: "tag",
                    required: "",
                    placeholder: "v1.0.0",
                    autocomplete: "off",
                  }),
                  h.label
                    .attr("for", "release-target")
                    .children("Target, if the tag is new (a branch or commit)"),
                  h.input.attrs({
                    id: "release-target",
                    name: "target",
                    value: repo.defaultBranch,
                  }),
                  h.label
                    .attr("for", "release-name")
                    .children("Name (the tag if empty)"),
                  h.input.attrs({
                    id: "release-name",
                    name: "name",
                    maxlength: "100",
                  }),
                  h.label.attr("for", "release-body").children("Notes"),
                  h.textarea.attrs({
                    id: "release-body",
                    name: "body",
                    rows: "8",
                  }),
                  h.label
                    .class("check")
                    .children(
                      h.input.attrs({ type: "checkbox", name: "draft" }),
                      " Save as a draft",
                    ),
                  h.label
                    .class("check")
                    .children(
                      h.input.attrs({ type: "checkbox", name: "prerelease" }),
                      " Prerelease",
                    ),
                  h.button
                    .class("primary")
                    .attr("type", "submit")
                    .children("Publish release"),
                ),
        }),
      );
    },
  })
  .pipe(Component.provide([CurrentSession.layer, GetRepo.layer]));
