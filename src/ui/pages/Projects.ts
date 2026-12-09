// A repository's project boards. The list shows them, open or closed,
// each with its count of columns and cards; a board shows its columns of
// cards: issues and pull requests (their titles and states as they are
// now) and notes. Writers, with a session that writes, create boards and
// change everything on them with form posts (src/api/forms.ts); in the
// browser, cards also move by dragging (ui/board.ts), which posts the
// same move form.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head, Mount } from "effect/ui";
import { Html } from "effect/ui/html";
import { CurrentSession, GetProject, GetRepo, RepoProjects } from "../api";
import type { Project, ProjectCard, ProjectColumn } from "../domain";
import { AppRoute } from "../routes";
import {
  MAX_PROJECT_COLUMN_NAME,
  MAX_PROJECT_DESCRIPTION,
  MAX_PROJECT_NOTE,
  MAX_PROJECT_TITLE,
} from "../../catalog/limits";
import {
  draftBadge,
  failed,
  formError,
  loading,
  repoHeader,
  RestoreText,
  stateBadge,
  writeForm,
  writes,
} from "../views";

const LIST_DONE: Record<string, string> = {
  deleted: "Project deleted.",
};

const BOARD_DONE: Record<string, string> = {
  created:
    "Project created. Add issues, pull requests and notes to its columns.",
  saved: "Project saved.",
  closed: "Project closed.",
  reopened: "Project reopened.",
};

function doneOf(
  table: Record<string, string>,
  done: string | undefined,
): string | undefined {
  return done !== undefined && Object.hasOwn(table, done)
    ? table[done]
    : undefined;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function projectsBase(owner: string, name: string): string {
  return `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/projects`;
}

export const ProjectsPage = Html.component({
  name: "ProjectsPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    state: Schema.Literals(["open", "closed"]),
    error: Schema.optional(Schema.String),
    done: Schema.optional(Schema.String),
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    projects: {
      query: RepoProjects,
      args: ({ props }) => ({
        owner: props.owner,
        name: props.name,
        state: props.state,
      }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [
      Head.title(`Projects · ${props.owner}/${props.name}`),
    ],
    view: (h) => {
      const { owner, name, state } = h.props;
      const here = (s: "open" | "closed") =>
        AppRoute.Projects.href({
          params: { owner, name },
          search: { state: s === "open" ? undefined : s },
        });
      const session = AsyncResult.isSuccess(h.queries.session)
        ? h.queries.session.value
        : null;
      const role = AsyncResult.isSuccess(h.queries.repo)
        ? h.queries.repo.value.yourRole
        : undefined;
      const csrf =
        session !== null && writes(session, role) ? session.csrf : null;
      const done = doneOf(LIST_DONE, h.props.done);
      return h.section(
        repoHeader(h, owner, name, "projects", h.queries.repo),
        h.h2("Projects"),
        formError(h, h.props.error),
        done === undefined ? null : h.p.attr("role", "status").children(done),
        h.nav
          .class("filters")
          .attr("aria-label", "Project state")
          .children(
            (["open", "closed"] as const).map((s) =>
              h.a
                .key(s)
                .attr("href", here(s))
                .class("filter", s === state && "active")
                .attr("aria-current", s === state ? "page" : "false")
                .children(s === "open" ? "Open" : "Closed"),
            ),
          ),
        csrf === null
          ? null
          : h.details.class("new").children(
              h.summary("New project"),
              writeForm(
                h,
                projectsBase(owner, name),
                csrf,
                h.label.attr("for", "new-project-title").children("Title"),
                h.input.attrs({
                  id: "new-project-title",
                  name: "title",
                  required: "",
                  maxlength: String(MAX_PROJECT_TITLE),
                }),
                h.label
                  .attr("for", "new-project-description")
                  .children("Description (optional)"),
                h.input.attrs({
                  id: "new-project-description",
                  name: "description",
                  maxlength: String(MAX_PROJECT_DESCRIPTION),
                }),
                h.p
                  .class("muted")
                  .children(
                    "It starts with three columns: To do, In progress and Done.",
                  ),
                h.button
                  .class("primary")
                  .attr("type", "submit")
                  .children("Create project"),
              ),
            ),
        AsyncResult.match(h.queries.projects, {
          onInitial: () => loading(h, "projects"),
          onFailure: (result) => failed(h, result, "projects", here(state)),
          onSuccess: ({ value }) =>
            value.projects.length === 0
              ? h.div
                  .class("empty")
                  .children(
                    h.p(
                      state === "open"
                        ? "No open projects."
                        : "No closed projects.",
                    ),
                    state === "open"
                      ? h.p
                          .class("muted")
                          .children(
                            "A project lays out issues, pull requests and notes in columns, to plan and track work.",
                          )
                      : null,
                  )
              : h.ul.class("list").children(
                  ...value.projects.map((project) =>
                    h.li.key(project.id).children(
                      h.a
                        .attr(
                          "href",
                          AppRoute.Project.href({
                            params: { owner, name, id: project.id },
                            search: {},
                          }),
                        )
                        .children(project.title),
                      project.description === ""
                        ? null
                        : h.p.children(project.description),
                      h.p(
                        `${plural(project.columns, "column", "columns")} · ${plural(project.cards, "card", "cards")} · created by ${project.createdBy} on ${project.createdAt.slice(0, 10)}`,
                        project.closedAt === undefined
                          ? ""
                          : ` · closed ${project.closedAt.slice(0, 10)}`,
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
      RepoProjects.layer,
    ]),
  );

// What a card says of what it names: "#12", its title as a link, and its
// state; a note's text; or that the issue or pull request is gone.
function cardBody<Msg>(
  h: Html.H<Msg>,
  owner: string,
  name: string,
  card: ProjectCard,
) {
  if (card.kind === "note")
    return [h.p.class("card-note").children(card.note ?? "")];
  const number = card.number ?? 0;
  const what = card.kind === "issue" ? "Issue" : "Pull request";
  if (card.missing === true)
    return [
      h.p
        .class("card-title", "muted")
        .children(`${what} #${number} is no longer in this repository.`),
    ];
  const href =
    card.kind === "issue"
      ? AppRoute.Issue.href({
          params: { owner, name, number },
          search: {},
        })
      : AppRoute.Pull.href({
          params: { owner, name, number },
          search: {},
        });
  return [
    h.p
      .class("card-title")
      .children(
        h.a.attr("href", href).children(card.title ?? `${what} #${number}`),
      ),
    h.p
      .class("card-meta")
      .children(
        h.span.class("muted").children(`${what} #${number}`),
        " ",
        stateBadge(h, card.state ?? "open"),
        " ",
        draftBadge(h, { state: card.state ?? "", draft: card.draft }),
      ),
  ];
}

function cardLabel(card: ProjectCard): string {
  if (card.kind === "note") {
    const text = (card.note ?? "").split("\n")[0] ?? "";
    return `note “${text.length > 40 ? `${text.slice(0, 40)}…` : text}”`;
  }
  return `${card.kind === "issue" ? "issue" : "pull request"} #${card.number ?? 0}`;
}

export const ProjectPage = Html.component({
  name: "ProjectPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
    id: Schema.String,
    error: Schema.optional(Schema.String),
    done: Schema.optional(Schema.String),
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    session: { query: CurrentSession, args: () => ({}) },
    repo: {
      query: GetRepo,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
    project: {
      query: GetProject,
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
    head: ({ props, queries }) => [
      Head.title(
        `${AsyncResult.isSuccess(queries.project) ? queries.project.value.title : "Project"} · ${props.owner}/${props.name}`,
      ),
    ],
    view: (h) => {
      const { owner, name, id } = h.props;
      const self = AppRoute.Project.href({
        params: { owner, name, id },
        search: {},
      });
      const base = `${projectsBase(owner, name)}/${encodeURIComponent(id)}`;
      const session = AsyncResult.isSuccess(h.queries.session)
        ? h.queries.session.value
        : null;
      const role = AsyncResult.isSuccess(h.queries.repo)
        ? h.queries.repo.value.yourRole
        : undefined;
      const csrf =
        session !== null && writes(session, role) ? session.csrf : null;
      const done = doneOf(BOARD_DONE, h.props.done);
      const hidden = (field: string, value: string) =>
        h.input.attrs({ type: "hidden", name: field, value });
      // A one-button form: a move, a close, a delete.
      const action = (
        path: string,
        label: string,
        text: string,
        fields: readonly [string, string][],
        className?: string,
      ) =>
        writeForm(
          h,
          `${base}/${path}`,
          csrf ?? "",
          ...fields.map(([field, value]) => hidden(field, value)),
          h.button
            .class(className ?? "quiet")
            .attrs({ type: "submit", "aria-label": label, title: label })
            .children(text),
        );

      const cardControls = (
        project: Project,
        column: ProjectColumn,
        c: number,
        card: ProjectCard,
        i: number,
      ) => {
        if (csrf === null) return null;
        const what = cardLabel(card);
        const left = project.columns[c - 1];
        const right = project.columns[c + 1];
        const move = (
          label: string,
          text: string,
          to: ProjectColumn,
          at: number,
        ) =>
          action("cards/move", label, text, [
            ["card", card.id],
            ["column", to.id],
            ["position", String(at)],
          ]);
        return h.div.class("card-actions").children(
          i > 0 ? move(`Move ${what} up`, "↑", column, i - 1) : null,
          i < column.cards.length - 1
            ? move(`Move ${what} down`, "↓", column, i + 1)
            : null,
          left === undefined
            ? null
            : move(`Move ${what} to ${left.name}`, "←", left, i),
          right === undefined
            ? null
            : move(`Move ${what} to ${right.name}`, "→", right, i),
          h.details.class("card-more").children(
            h.summary
              .attrs({ "aria-label": `More for ${what}`, title: "More" })
              .children("…"),
            card.kind === "note"
              ? writeForm(
                  h,
                  `${base}/cards/edit`,
                  csrf,
                  hidden("card", card.id),
                  h.label.attr("for", `note-${card.id}`).children("Note"),
                  h.textarea
                    .attrs({
                      id: `note-${card.id}`,
                      name: "note",
                      required: "",
                      rows: "3",
                      maxlength: String(MAX_PROJECT_NOTE),
                    })
                    .value(card.note ?? "")
                    .onMount(
                      RestoreText({ text: card.note ?? "" }).pipe(
                        Mount.map(() => Component.noop),
                      ),
                    ),
                  h.button
                    .class("primary")
                    .attr("type", "submit")
                    .children("Save note"),
                )
              : null,
            action(
              "cards/delete",
              `Remove ${what} from the board`,
              "Remove from board",
              [["card", card.id]],
              "danger",
            ),
            card.kind === "note"
              ? null
              : h.p
                  .class("muted")
                  .children(
                    `The ${card.kind === "issue" ? "issue" : "pull request"} itself stays as it is.`,
                  ),
          ),
        );
      };

      const columnView = (project: Project, column: ProjectColumn, c: number) =>
        h.section
          .key(column.id)
          .class("board-column")
          .attr("aria-labelledby", `column-${column.id}`)
          .attr("data-column", column.id)
          .children(
            h.header.class("board-column-head").children(
              h.h3.attr("id", `column-${column.id}`).children(
                column.name,
                " ",
                h.span
                  .class("count")
                  .attr(
                    "aria-label",
                    plural(column.cards.length, "card", "cards"),
                  )
                  .children(String(column.cards.length)),
              ),
              csrf === null
                ? null
                : h.details.class("column-menu").children(
                    h.summary
                      .attrs({
                        "aria-label": `Column ${column.name} settings`,
                        title: "Column settings",
                      })
                      .children("…"),
                    writeForm(
                      h,
                      `${base}/columns/edit`,
                      csrf,
                      hidden("column", column.id),
                      h.label
                        .attr("for", `column-name-${column.id}`)
                        .children("Name"),
                      h.input.attrs({
                        id: `column-name-${column.id}`,
                        name: "name",
                        required: "",
                        maxlength: String(MAX_PROJECT_COLUMN_NAME),
                        value: column.name,
                      }),
                      h.button
                        .class("primary")
                        .attr("type", "submit")
                        .children("Rename"),
                    ),
                    h.div.class("board-row").children(
                      c === 0
                        ? null
                        : action(
                            "columns/edit",
                            `Move column ${column.name} left`,
                            "← Move left",
                            [
                              ["column", column.id],
                              ["position", String(c - 1)],
                            ],
                          ),
                      c === project.columns.length - 1
                        ? null
                        : action(
                            "columns/edit",
                            `Move column ${column.name} right`,
                            "Move right →",
                            [
                              ["column", column.id],
                              ["position", String(c + 1)],
                            ],
                          ),
                    ),
                    project.columns.length === 1
                      ? null
                      : h.details.children(
                          // In the column's own menu its name goes
                          // without saying, except to a screen reader.
                          h.summary
                            .attr("aria-label", `Delete column ${column.name}…`)
                            .children("Delete column…"),
                          h.p
                            .class("muted")
                            .children(
                              column.cards.length === 0
                                ? "The column is empty."
                                : `Its ${plural(column.cards.length, "card goes", "cards go")} with it; the issues and pull requests stay.`,
                            ),
                          action(
                            "columns/delete",
                            `Delete column ${column.name}`,
                            "Delete column",
                            [["column", column.id]],
                            "danger",
                          ),
                        ),
                  ),
            ),
            column.cards.length === 0
              ? h.p.class("muted", "board-empty").children("No cards yet.")
              : null,
            h.ol
              .class("cards")
              .attr("aria-label", `${column.name} cards`)
              .children(
                ...column.cards.map((card, i) =>
                  h.li
                    .key(card.id)
                    .class("card", `card-${card.kind}`)
                    .attr("data-card", card.id)
                    .attr("draggable", csrf === null ? undefined : "true")
                    .children(
                      ...cardBody(h, owner, name, card),
                      cardControls(project, column, c, card, i),
                    ),
                ),
              ),
            csrf === null
              ? null
              : h.details.class("add-card").children(
                  h.summary(`Add to ${column.name}`),
                  writeForm(
                    h,
                    `${base}/cards`,
                    csrf,
                    hidden("column", column.id),
                    h.label
                      .attr("for", `kind-${column.id}`)
                      .children("Issue or pull request"),
                    h.div.class("board-row").children(
                      h.select
                        .attrs({
                          id: `kind-${column.id}`,
                          name: "kind",
                          "aria-label": "Kind",
                        })
                        .children(
                          h.option.attr("value", "issue").children("Issue"),
                          h.option
                            .attr("value", "pull")
                            .children("Pull request"),
                        ),
                      h.input.attrs({
                        name: "number",
                        required: "",
                        inputmode: "numeric",
                        pattern: "#?[1-9][0-9]{0,8}",
                        placeholder: "#",
                        size: "6",
                        "aria-label": "Number",
                      }),
                      h.button.attr("type", "submit").children("Add"),
                    ),
                  ),
                  writeForm(
                    h,
                    `${base}/cards`,
                    csrf,
                    hidden("column", column.id),
                    hidden("kind", "note"),
                    h.label
                      .attr("for", `new-note-${column.id}`)
                      .children("Or a note"),
                    h.textarea.attrs({
                      id: `new-note-${column.id}`,
                      name: "note",
                      required: "",
                      rows: "2",
                      maxlength: String(MAX_PROJECT_NOTE),
                    }),
                    h.button.attr("type", "submit").children("Add note"),
                  ),
                ),
          );

      return h.section(
        repoHeader(h, owner, name, "projects", h.queries.repo),
        formError(h, h.props.error),
        done === undefined ? null : h.p.attr("role", "status").children(done),
        AsyncResult.match(h.queries.project, {
          onInitial: () => loading(h, "the project"),
          onFailure: (result) => failed(h, result, "the project", self),
          onSuccess: ({ value: project }) =>
            h.div.children(
              h.div
                .class("board-head")
                .children(
                  h.h2(
                    project.title,
                    " ",
                    project.state === "closed" ? stateBadge(h, "closed") : null,
                  ),
                  project.description === ""
                    ? null
                    : h.p.class("muted").children(project.description),
                ),
              h.div
                .class("board")
                .attr("data-board", "")
                .children(
                  ...project.columns.map((column, c) =>
                    columnView(project, column, c),
                  ),
                  csrf === null
                    ? null
                    : h.section
                        .class("board-column", "board-new-column")
                        .children(
                          writeForm(
                            h,
                            `${base}/columns`,
                            csrf,
                            h.label
                              .attr("for", "new-column")
                              .children("New column"),
                            h.input.attrs({
                              id: "new-column",
                              name: "name",
                              required: "",
                              maxlength: String(MAX_PROJECT_COLUMN_NAME),
                            }),
                            h.button
                              .attr("type", "submit")
                              .children("Add column"),
                          ),
                        ),
                ),
              // The form a dropped card posts (ui/board.ts).
              csrf === null
                ? null
                : h.form
                    .attrs({
                      method: "post",
                      action: `${base}/cards/move`,
                      hidden: "",
                      "data-board-move": "",
                    })
                    .children(
                      hidden("csrf", csrf),
                      hidden("card", ""),
                      hidden("column", ""),
                      hidden("position", ""),
                    ),
              csrf === null
                ? null
                : h.details.class("board-settings").children(
                    h.summary("Project settings"),
                    writeForm(
                      h,
                      `${base}/edit`,
                      csrf,
                      hidden("shownTitle", project.title),
                      hidden("shownDescription", project.description),
                      h.label.attr("for", "project-title").children("Title"),
                      h.input.attrs({
                        id: "project-title",
                        name: "title",
                        required: "",
                        maxlength: String(MAX_PROJECT_TITLE),
                        value: project.title,
                      }),
                      h.label
                        .attr("for", "project-description")
                        .children("Description (optional)"),
                      h.input.attrs({
                        id: "project-description",
                        name: "description",
                        maxlength: String(MAX_PROJECT_DESCRIPTION),
                        value: project.description,
                      }),
                      h.button
                        .class("primary")
                        .attr("type", "submit")
                        .children("Save"),
                    ),
                    action(
                      "state",
                      project.state === "open"
                        ? "Close the project"
                        : "Reopen the project",
                      project.state === "open"
                        ? "Close project"
                        : "Reopen project",
                      [["state", project.state === "open" ? "closed" : "open"]],
                    ),
                    h.details.children(
                      h.summary("Delete project…"),
                      h.p
                        .class("muted")
                        .children(
                          "The board and its cards are deleted; the issues and pull requests stay as they are.",
                        ),
                      action(
                        "delete",
                        "Delete the project",
                        "Delete project",
                        [],
                        "danger",
                      ),
                    ),
                  ),
            ),
        }),
        h.p(
          h.a
            .attr(
              "href",
              AppRoute.Projects.href({ params: { owner, name }, search: {} }),
            )
            .children("All projects"),
        ),
      );
    },
  })
  .pipe(
    Component.provide([CurrentSession.layer, GetRepo.layer, GetProject.layer]),
  );
