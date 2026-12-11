// Gists (src/api/gists.ts): the viewer's gists, a user's public ones, one
// gist with its files highlighted, the editor and the revisions a gist
// keeps. Saves are form posts (src/api/forms.ts) naming the version they
// were made from; a refused one comes back to the editor with what was
// typed (kept in the tab's session storage, as the wiki's editor keeps it).

import { Effect, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head, Mount, UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { CurrentSession, GetGist, ListMyGists, ListUserGists } from "../api";
import { MAX_GIST_DESCRIPTION, MAX_GIST_FILES } from "../../catalog/limits";
import type { Gist, GistEntry } from "../domain";
import { highlight } from "../highlight";
import { AppRoute } from "../routes";
import {
  avatar,
  codeTokens,
  failed,
  formError,
  loading,
  markdown,
  plural,
  when,
  writeForm,
} from "../views";
import { draftStore } from "./FileEdit";

// Files longer than this are shown as one block, without line links.
const MAX_NUMBERED_LINES = 5000;

const DONE: Record<string, string> = { deleted: "The gist was deleted." };

type Session = {
  readonly login: string;
  readonly csrf: string;
  readonly scope: string;
};

function sessionOf(
  session: AsyncResult.AsyncResult<Session | null, unknown>,
): Session | null {
  return AsyncResult.isSuccess(session) ? session.value : null;
}

function gistHref(login: string, id: string, version?: number) {
  return AppRoute.Gist.href({ params: { login, id }, search: { version } });
}

function rawHref(login: string, id: string, file: string, version?: number) {
  return `/api/gists/${encodeURIComponent(login)}/${encodeURIComponent(id)}/raw/${encodeURIComponent(file)}${version === undefined ? "" : `?version=${version}`}`;
}

// What a gist is called: its description, or its first file's name.
function gistTitle(gist: {
  readonly description: string;
  readonly file: string;
}) {
  return gist.description === "" ? gist.file : gist.description;
}

function secretBadge<Msg>(h: Html.H<Msg>, visible: boolean) {
  return visible
    ? null
    : h.span
        .class("badge", "gist-secret")
        .attr("title", "Not listed: anyone with the link can see it")
        .children("Secret");
}

// The key under which the editor keeps what was typed: the signed-in
// account's own, so that another account signed in later in the same tab
// is not offered it (signing out also clears the tab's storage).
export function draftKey(login: string, id: string | null): string {
  return `ore-gist-draft:${login}:${id ?? "new"}`;
}

const ClearGistDrafts = Mount.make(
  "ClearGistDrafts",
  { args: { keys: Schema.Array(Schema.String) } },
  (_node: unknown, { keys }) =>
    Effect.sync(() => {
      try {
        for (const key of keys) draftStore()?.removeItem(key);
      } catch {
        // Storage may be unavailable: nothing was kept.
      }
    }),
);

// ---- lists --------------------------------------------------------------------

function gistRow<Msg>(h: Html.H<Msg>, gist: GistEntry) {
  return h.li
    .key(gist.id)
    .class("gist-row")
    .children(
      h.div.class("gist-row-main").children(
        h.p.class("gist-row-title").children(
          h.a
            .class("gist-owner")
            .attr(
              "href",
              AppRoute.UserGists.href({
                params: { login: gist.owner },
                search: {},
              }),
            )
            .children(gist.owner),
          " / ",
          h.a
            .class("gist-file-link")
            .attr("href", gistHref(gist.owner, gist.id))
            .children(gist.file),
          secretBadge(h, gist.public),
        ),
        gist.description === ""
          ? null
          : h.p
              .class("muted", "gist-row-description")
              .children(gist.description),
      ),
      h.p
        .class("muted", "gist-row-meta")
        .children(
          plural(gist.files, "file"),
          " · updated ",
          when(h, gist.updatedAt),
        ),
    );
}

function gistList<Msg>(
  h: Html.H<Msg>,
  gists: readonly GistEntry[],
  empty: View.Content<Msg>,
) {
  return gists.length === 0
    ? empty
    : h.ul
        .class("list", "gist-list")
        .children(gists.map((gist) => gistRow(h, gist)));
}

function newGistButton<Msg>(h: Html.H<Msg>) {
  return h.a
    .class("button", "primary")
    .attr("href", AppRoute.GistNew.href({ search: {} }))
    .children("New gist");
}

function doneNote<Msg>(h: Html.H<Msg>, done: string | undefined) {
  const text = done === undefined ? undefined : DONE[done];
  return text === undefined ? null : h.p.attr("role", "status").children(text);
}

// /gists: the viewer's gists, or what gists are to a visitor.
export const GistsPage = Html.component({
  name: "GistsPage",
  props: Schema.Struct({ done: Schema.optional(Schema.String) }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    gists: {
      query: ListMyGists,
      args: ({ queries }) =>
        AsyncResult.isSuccess(queries.session) && queries.session.value !== null
          ? {}
          : undefined,
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: () => [Head.title("Gists")],
    view: (h) => {
      const session = sessionOf(h.queries.session);
      const here = AppRoute.Gists.href({ search: {} });
      return h.section(
        h.div
          .class("page-head")
          .children(h.h1("Gists"), session === null ? null : newGistButton(h)),
        doneNote(h, h.props.done),
        AsyncResult.isInitial(h.queries.session)
          ? loading(h, "gists")
          : session === null
            ? h.div.class("blank-slate").children(
                h.h2("Share snippets of code and notes"),
                h.p
                  .class("muted")
                  .children(
                    "A gist is one or more files with their history: public for everyone, or secret, unlisted and seen only by those you give the link.",
                  ),
                h.a
                  .class("button", "primary")
                  .attr("href", AppRoute.Login.href({ search: { next: here } }))
                  .children("Sign in to make one"),
              )
            : AsyncResult.match(h.queries.gists, {
                onInitial: () => loading(h, "gists"),
                onFailure: (result) => failed(h, result, "gists", here),
                onSuccess: ({ value }) =>
                  gistList(
                    h,
                    value.gists,
                    h.div
                      .class("blank-slate")
                      .children(
                        h.h2("You have no gists yet"),
                        h.p
                          .class("muted")
                          .children(
                            "Keep a snippet, a config or a note here, and share its link.",
                          ),
                        newGistButton(h),
                      ),
                  ),
              }),
      );
    },
  })
  .pipe(Component.provide([CurrentSession.layer, ListMyGists.layer]));

// /gists/:login: a user's public gists (all of them, for the user).
export const UserGistsPage = Html.component({
  name: "UserGistsPage",
  props: Schema.Struct({
    login: Schema.String,
    done: Schema.optional(Schema.String),
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    gists: {
      query: ListUserGists,
      args: ({ props }) => ({ login: props.login }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [Head.title(`${props.login}'s gists`)],
    view: (h) => {
      const login = h.props.login;
      const session = sessionOf(h.queries.session);
      const own = session?.login === login;
      const here = AppRoute.UserGists.href({ params: { login }, search: {} });
      return h.section(
        h.div
          .class("page-head")
          .children(
            h.h1
              .class("gist-user")
              .children(
                avatar(h, login, "large"),
                h.a
                  .attr("href", `/${encodeURIComponent(login)}`)
                  .children(login),
                h.span.class("muted").children(" / gists"),
              ),
            own ? newGistButton(h) : null,
          ),
        doneNote(h, h.props.done),
        AsyncResult.match(h.queries.gists, {
          onInitial: () => loading(h, "gists"),
          onFailure: (result) => failed(h, result, "user", here),
          onSuccess: ({ value }) =>
            gistList(
              h,
              value.gists,
              h.div
                .class("blank-slate")
                .children(
                  h.h2(
                    own
                      ? "You have no gists yet"
                      : `${login} has no public gists`,
                  ),
                  own ? newGistButton(h) : null,
                ),
            ),
        }),
      );
    },
  })
  .pipe(Component.provide([CurrentSession.layer, ListUserGists.layer]));

// ---- one gist -----------------------------------------------------------------

// An id for a file's part of the page: its place in the gist (which makes
// it unique), then its name made safe for a URL fragment.
export function fileAnchor(name: string, index: number): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return `file-${index + 1}${slug === "" ? "" : `-${slug}`}`;
}

function fileBody<Msg>(
  h: Html.H<Msg>,
  name: string,
  text: string,
  anchor: string,
) {
  if (/\.(md|markdown)$/i.test(name))
    return h.div.class("gist-markdown").children(markdown(h, text));
  let count = text.endsWith("\n") ? 0 : 1;
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1))
    count += 1;
  if (count > MAX_NUMBERED_LINES)
    return h.pre.class("text").children(h.code(text));
  return h.div.class("diff", "file").children(
    highlight(name, text).map((tokens, index) =>
      h.div
        .key(String(index))
        .class("line")
        .attr("id", `${anchor}-L${index + 1}`)
        .children(
          h.a
            .class("ln")
            .attr("href", `#${anchor}-L${index + 1}`)
            .children(String(index + 1)),
          h.span.class("code").children(...codeTokens(h, tokens)),
        ),
    ),
  );
}

function gistHeader<Msg>(
  h: Html.H<Msg>,
  gist: Gist,
  tab: "code" | "revisions",
  tools: View.Content<Msg> | null,
) {
  const title =
    gist.description === ""
      ? (gist.files[0]?.name ?? gist.id)
      : gist.description;
  return h.header.class("gist-header").children(
    h.div.class("gist-heading").children(
      avatar(h, gist.owner, "large"),
      h.div.children(
        h.h1.class("gist-title").children(
          h.a
            .attr(
              "href",
              AppRoute.UserGists.href({
                params: { login: gist.owner },
                search: {},
              }),
            )
            .children(gist.owner),
          h.span.class("muted").children(" / "),
          h.a
            .attr("href", gistHref(gist.owner, gist.id))
            .children(gist.files[0]?.name ?? gist.id),
          secretBadge(h, gist.public),
        ),
        h.p
          .class("muted", "gist-subtitle")
          .children(
            gist.description === "" ? null : `${title} · `,
            "created ",
            when(h, gist.createdAt),
            gist.latest > 1 ? [" · updated ", when(h, gist.updatedAt)] : null,
          ),
      ),
      tools,
    ),
    h.nav
      .class("tabs", "gist-tabs")
      .attr("aria-label", "Gist")
      .children(
        h.a
          .class("tab", tab === "code" && "active")
          .attr("href", gistHref(gist.owner, gist.id))
          .attr("aria-current", tab === "code" ? "page" : undefined)
          .children("Code"),
        h.a
          .class("tab", tab === "revisions" && "active")
          .attr(
            "href",
            AppRoute.GistRevisions.href({
              params: { login: gist.owner, id: gist.id },
            }),
          )
          .attr("aria-current", tab === "revisions" ? "page" : undefined)
          .children(
            "Revisions ",
            h.span.class("counter").children(String(gist.latest)),
          ),
      ),
  );
}

export const GistPage = Html.component({
  name: "GistPage",
  props: Schema.Struct({
    login: Schema.String,
    id: Schema.String,
    version: Schema.optional(Schema.Number),
    error: Schema.optional(Schema.String),
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    gist: {
      query: GetGist,
      args: ({ props }) => ({
        login: props.login,
        id: props.id,
        version: props.version,
      }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ queries, props }) => [
      Head.title(
        AsyncResult.isSuccess(queries.gist)
          ? `${gistTitle({ description: queries.gist.value.description, file: queries.gist.value.files[0]?.name ?? "" })} · ${props.login}'s gist`
          : `${props.login}'s gist`,
      ),
    ],
    view: (h) => {
      const { login, id } = h.props;
      const here = gistHref(login, id, h.props.version);
      const session = sessionOf(h.queries.session);
      return h.section(
        formError(h, h.props.error),
        AsyncResult.match(h.queries.gist, {
          onInitial: () => loading(h, "gist"),
          onFailure: (result) => failed(h, result, "gist", here),
          onSuccess: ({ value: gist }) => {
            const own =
              session !== null &&
              session.login === gist.owner &&
              session.scope !== "read";
            const old = gist.version < gist.latest;
            const shown = old ? gist.version : undefined;
            return h.div(
              // A save lands here: what the editor kept is done with.
              own
                ? h.span
                    .attr("hidden", "")
                    .children()
                    .onMount(
                      ClearGistDrafts({
                        keys: [
                          draftKey(session.login, null),
                          draftKey(session.login, gist.id),
                        ],
                      }).pipe(Mount.map(() => Component.noop)),
                    )
                : null,
              gistHeader(
                h,
                gist,
                "code",
                own && !old
                  ? h.div.class("gist-tools").children(
                      h.a
                        .class("button")
                        .attr(
                          "href",
                          AppRoute.GistEdit.href({
                            params: { login: gist.owner, id: gist.id },
                            search: {},
                          }),
                        )
                        .children("Edit"),
                      h.details
                        .class("danger-zone", "gist-delete")
                        .children(
                          h.summary("Delete"),
                          writeForm(
                            h,
                            `/gists/${encodeURIComponent(gist.owner)}/${encodeURIComponent(gist.id)}/delete`,
                            session.csrf,
                            h.p
                              .class("muted")
                              .children(
                                "This deletes the gist and every revision it keeps. It cannot be undone.",
                              ),
                            h.button
                              .class("danger")
                              .attr("type", "submit")
                              .children("Delete this gist"),
                          ),
                        ),
                    )
                  : null,
              ),
              old
                ? h.p
                    .class("gist-old")
                    .attr("role", "note")
                    .children(
                      `You are looking at revision ${gist.version} of ${gist.latest}. `,
                      h.a
                        .attr("href", gistHref(gist.owner, gist.id))
                        .children("See the latest"),
                    )
                : null,
              h.div.class("gist-files").children(
                gist.files.map((file, index) => {
                  const anchor = fileAnchor(file.name, index);
                  return h.div
                    .key(file.name)
                    .class("gist-file")
                    .attr("id", anchor)
                    .children(
                      h.div.class("gist-file-head").children(
                        h.a
                          .class("gist-file-name")
                          .attr("href", `#${anchor}`)
                          .children(file.name),
                        h.span
                          .class("muted")
                          .children(
                            file.size < 1024
                              ? `${file.size} B`
                              : `${(file.size / 1024).toFixed(1)} KiB`,
                          ),
                        h.a
                          .class("button", "quiet")
                          .attr(
                            "href",
                            rawHref(gist.owner, gist.id, file.name, shown),
                          )
                          .children("Raw"),
                      ),
                      fileBody(h, file.name, file.content, anchor),
                    );
                }),
              ),
            );
          },
        }),
      );
    },
  })
  .pipe(Component.provide([CurrentSession.layer, GetGist.layer]));

// /gists/:login/:id/revisions: the versions a gist keeps, newest first.
export const GistRevisionsPage = Html.component({
  name: "GistRevisionsPage",
  props: Schema.Struct({ login: Schema.String, id: Schema.String }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    gist: {
      query: GetGist,
      args: ({ props }) => ({ login: props.login, id: props.id }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [Head.title(`Revisions · ${props.login}'s gist`)],
    view: (h) => {
      const { login, id } = h.props;
      const here = AppRoute.GistRevisions.href({ params: { login, id } });
      return h.section(
        AsyncResult.match(h.queries.gist, {
          onInitial: () => loading(h, "revisions"),
          onFailure: (result) => failed(h, result, "gist", here),
          onSuccess: ({ value: gist }) => {
            const oldest = gist.history.at(-1)?.version ?? gist.latest;
            return h.div(
              gistHeader(h, gist, "revisions", null),
              h.ol.class("list", "gist-revisions").children(
                gist.history.map((change) =>
                  h.li.key(String(change.version)).children(
                    h.div.children(
                      h.a
                        .class("gist-revision-link")
                        .attr(
                          "href",
                          gistHref(
                            gist.owner,
                            gist.id,
                            change.version === gist.latest
                              ? undefined
                              : change.version,
                          ),
                        )
                        .children(`Revision ${change.version}`),
                      change.version === gist.latest
                        ? h.span.class("badge").children("Latest")
                        : null,
                    ),
                    h.p
                      .class("muted")
                      .children(
                        change.version === 1
                          ? `${plural(change.added, "file")} created`
                          : [
                              change.added > 0 ? `${change.added} added` : null,
                              change.changed > 0
                                ? `${change.changed} changed`
                                : null,
                              change.removed > 0
                                ? `${change.removed} removed`
                                : null,
                            ]
                              .filter((part) => part !== null)
                              .join(", ") ||
                              "Description or visibility changed",
                        " · ",
                        when(h, change.at),
                      ),
                  ),
                ),
              ),
              oldest > 1
                ? h.p
                    .class("muted", "hint")
                    .children(`Revisions before ${oldest} are no longer kept.`)
                : null,
            );
          },
        }),
      );
    },
  })
  .pipe(Component.provide([GetGist.layer]));

// ---- the editor -----------------------------------------------------------------

const Slot = Schema.Struct({ name: Schema.String, content: Schema.String });
type Slot = typeof Slot.Type;

// What is being written: the files, and the version they were begun
// from (0 for a new gist), which the save names so that a save made while
// someone else saved is refused rather than overwriting their change.
const Draft = Schema.Struct({ slots: Schema.Array(Slot), from: Schema.Number });

const GistEditMessage = UiSchema.TaggedEnum({
  Set: { draft: Draft },
});

// What the editor kept in the tab, if it is the shape it writes.
function slotsFrom(text: string): Slot[] | null {
  try {
    const value: unknown = JSON.parse(text);
    if (
      Array.isArray(value) &&
      value.length >= 1 &&
      value.length <= MAX_GIST_FILES &&
      value.every(
        (slot) =>
          typeof slot === "object" &&
          slot !== null &&
          typeof (slot as Slot).name === "string" &&
          typeof (slot as Slot).content === "string",
      )
    )
      return (value as Slot[]).map(({ name, content }) => ({ name, content }));
  } catch {
    // Not what the editor wrote.
  }
  return null;
}

type FormNode = {
  querySelectorAll(
    selector: string,
  ): ArrayLike<{ value: string; checked?: boolean }>;
  querySelector(selector: string): { value: string; checked: boolean } | null;
  addEventListener(
    type: "input" | "submit" | "change",
    listener: () => void,
  ): void;
};

// Keeps what is typed in the editor in the tab's session storage (on
// every change and as the form is sent), and after a refused save puts it
// back: the description and visibility into their fields, the files
// through this hidden field's input event, which the editor's model takes.
const GistDraft = Mount.make(
  "GistDraft",
  { args: { key: Schema.String, restore: Schema.Boolean } },
  (
    node: {
      value: string;
      form: FormNode | null;
      dispatchEvent(event: Event): boolean;
    },
    { key, restore },
  ) =>
    Effect.sync(() => {
      const form = node.form;
      if (form === null) return;
      const save = () => {
        const names = Array.from(form.querySelectorAll('input[name="name"]'));
        const contents = Array.from(
          form.querySelectorAll('textarea[name="content"]'),
        );
        const draft = {
          description:
            form.querySelector('input[name="description"]')?.value ?? "",
          public:
            form.querySelector('input[name="visibility"][value="public"]')
              ?.checked ?? false,
          files: names.map((name, index) => ({
            name: name.value,
            content: contents[index]?.value ?? "",
          })),
        };
        try {
          draftStore()?.setItem(key, JSON.stringify(draft));
        } catch {
          // Nothing kept: a refused save then shows the saved gist.
        }
      };
      for (const type of ["input", "change", "submit"] as const)
        form.addEventListener(type, save);
      if (!restore) return;
      let saved: string | null = null;
      try {
        saved = draftStore()?.getItem(key) ?? null;
      } catch {
        return;
      }
      if (saved === null) return;
      let draft: { description?: unknown; public?: unknown; files?: unknown };
      try {
        draft = JSON.parse(saved) as typeof draft;
      } catch {
        return;
      }
      const description = form.querySelector('input[name="description"]');
      if (description !== null && typeof draft.description === "string")
        description.value = draft.description;
      const choice = form.querySelector(
        `input[name="visibility"][value="${draft.public === true ? "public" : "secret"}"]`,
      );
      if (choice !== null) choice.checked = true;
      const files = slotsFrom(JSON.stringify(draft.files));
      if (files !== null) {
        node.value = JSON.stringify(files);
        node.dispatchEvent(new Event("input"));
      }
    }),
);

export const GistEditPage = Html.component({
  name: "GistEditPage",
  props: Schema.Struct({
    // The gist edited; absent for a new one.
    login: Schema.optional(Schema.String),
    id: Schema.optional(Schema.String),
    error: Schema.optional(Schema.String),
  }),
  // Null until something is changed: until then the gist as it is now
  // shows, and the save names its latest version.
  model: Schema.NullOr(Draft),
  message: GistEditMessage,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    gist: {
      query: GetGist,
      args: ({ props }) =>
        props.login === undefined || props.id === undefined
          ? undefined
          : { login: props.login, id: props.id },
    },
  },
})
  .make({
    init: () => null,
    update: {
      Set: (_$, { draft }) => draft,
    },
    head: ({ props }) => [
      Head.title(props.id === undefined ? "New gist" : "Edit gist"),
    ],
    view: (h, draft) => {
      const { login, id } = h.props;
      const editing = login !== undefined && id !== undefined;
      const here = editing
        ? AppRoute.GistEdit.href({ params: { login, id }, search: {} })
        : AppRoute.GistNew.href({ search: {} });
      const session = sessionOf(h.queries.session);
      const restore = h.props.error !== undefined;
      const form = (gist: Gist | null) => {
        if (session === null) return null;
        const slots: readonly Slot[] =
          draft?.slots ??
          (gist === null
            ? [{ name: "", content: "" }]
            : gist.files.map(({ name, content }) => ({ name, content })));
        // Fixed at the first change: a later refresh of the gist (another
        // tab saved it) must not move it.
        const from = draft?.from ?? gist?.latest ?? 0;
        const set = (next: readonly Slot[]) =>
          GistEditMessage.Set({ draft: { slots: next, from } });
        const change = (index: number, part: Partial<Slot>) =>
          set(
            slots.map((slot, at) =>
              at === index ? { ...slot, ...part } : slot,
            ),
          );
        const cancel =
          gist === null
            ? AppRoute.Gists.href({ search: {} })
            : gistHref(gist.owner, gist.id);
        return writeForm(
          h,
          gist === null
            ? "/gists"
            : `/gists/${encodeURIComponent(gist.owner)}/${encodeURIComponent(gist.id)}`,
          session.csrf,
          ...(gist === null
            ? []
            : [
                h.input.attrs({
                  type: "hidden",
                  name: "version",
                  value: String(from),
                }),
              ]),
          h.input
            .attrs({ type: "hidden", "aria-hidden": "true" })
            .onMount(
              GistDraft({
                key: draftKey(session.login, gist?.id ?? null),
                restore,
              }).pipe(Mount.map(() => Component.noop)),
            )
            .on("input", ({ value }) => {
              const restored = slotsFrom(value);
              return restored === null ? set(slots) : set(restored);
            }),
          h.label
            .attr("for", "gist-description")
            .children("Description (optional)"),
          h.input
            .attrs({
              id: "gist-description",
              name: "description",
              maxlength: String(MAX_GIST_DESCRIPTION),
              placeholder: "What this gist is for",
              value: gist?.description ?? "",
            })
            .on("input", () => set(slots)),
          h.div.class("gist-editor-files").children(
            slots.map((slot, index) =>
              h.div
                .key(`slot-${index}`)
                .class("gist-file", "gist-file-editor")
                .children(
                  h.div.class("gist-file-head").children(
                    h.label
                      .attr("for", `gist-name-${index}`)
                      .class("visually-hidden")
                      .children(`File ${index + 1} name`),
                    h.input
                      .attrs({
                        id: `gist-name-${index}`,
                        name: "name",
                        class: "gist-name-input",
                        placeholder: "File name, with its extension",
                        maxlength: "100",
                        autocomplete: "off",
                        spellcheck: "false",
                      })
                      .value(slot.name)
                      .on("input", ({ value }) =>
                        change(index, { name: value }),
                      ),
                    slots.length > 1
                      ? h.button
                          .class("link-button", "danger-link")
                          .attr("type", "button")
                          .attr(
                            "aria-label",
                            `Remove ${slot.name === "" ? `file ${index + 1}` : slot.name}`,
                          )
                          .on(
                            "click",
                            set(slots.filter((_, at) => at !== index)),
                          )
                          .children("Remove")
                      : null,
                  ),
                  h.label
                    .attr("for", `gist-content-${index}`)
                    .class("visually-hidden")
                    .children(`File ${index + 1} text`),
                  h.textarea
                    .attrs({
                      id: `gist-content-${index}`,
                      name: "content",
                      class: "gist-content-input",
                      rows: "14",
                      spellcheck: "false",
                      autocapitalize: "off",
                    })
                    .value(slot.content)
                    .on("input", ({ value }) =>
                      change(index, { content: value }),
                    ),
                ),
            ),
          ),
          h.div.class("gist-editor-actions").children(
            slots.length < MAX_GIST_FILES
              ? h.button
                  .attr("type", "button")
                  .on("click", set([...slots, { name: "", content: "" }]))
                  .children("Add file")
              : h.span
                  .class("muted")
                  .children(`A gist holds at most ${MAX_GIST_FILES} files.`),
            h.span.class("form-actions-end").children(
              h.fieldset.class("gist-visibility").children(
                h.legend.class("visually-hidden").children("Visibility"),
                h.label.class("radio").children(
                  h.input
                    .attrs({
                      type: "radio",
                      name: "visibility",
                      value: "secret",
                      checked: gist === null || !gist.public ? "" : undefined,
                    })
                    .on("change", () => set(slots)),
                  " Secret",
                ),
                h.label.class("radio").children(
                  h.input
                    .attrs({
                      type: "radio",
                      name: "visibility",
                      value: "public",
                      checked: gist !== null && gist.public ? "" : undefined,
                    })
                    .on("change", () => set(slots)),
                  " Public",
                ),
              ),
              h.a.class("button").attr("href", cancel).children("Cancel"),
              h.button
                .class("primary")
                .attr("type", "submit")
                .children(gist === null ? "Create gist" : "Save gist"),
            ),
          ),
          h.p
            .class("muted", "hint")
            .children(
              "Public gists are listed on your gists. Secret ones are not, but anyone with the link can see them.",
            ),
        );
      };
      const gate = (body: () => ReturnType<typeof form>) =>
        AsyncResult.isInitial(h.queries.session)
          ? loading(h, "editor")
          : session === null
            ? h.p(
                h.a
                  .attr("href", AppRoute.Login.href({ search: { next: here } }))
                  .children("Sign in"),
                " to write a gist.",
              )
            : session.scope === "read"
              ? h.p
                  .class("muted")
                  .children("Sign in with a token that writes to write a gist.")
              : body();
      return h.section(
        h.h1(editing ? "Edit gist" : "New gist"),
        formError(h, h.props.error),
        editing
          ? AsyncResult.match(h.queries.gist, {
              onInitial: () => loading(h, "gist"),
              onFailure: (result) => failed(h, result, "gist", here),
              onSuccess: ({ value }) =>
                session !== null && session.login !== value.owner
                  ? h.p
                      .class("muted")
                      .children("Only the gist's owner can edit it.")
                  : gate(() => form(value)),
            })
          : gate(() => form(null)),
      );
    },
  })
  .pipe(Component.provide([CurrentSession.layer, GetGist.layer]));
