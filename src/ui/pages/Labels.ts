// A repository's labels. Readers see them; writers, with a session that
// writes, change a label's colour and description or delete it (form
// posts, src/api/forms.ts). A label is never renamed: the API keeps names
// as issues name them.

import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head } from "effect/ui";
import { Html } from "effect/ui/html";
import { CurrentSession, GetRepo, RepoLabels } from "../api";
import { AppRoute } from "../routes";
import { MAX_LABEL_DESCRIPTION } from "../../catalog/limits";
import {
  failed,
  formError,
  loading,
  repoHeader,
  writeForm,
  writes,
} from "../views";

const DONE: Record<string, string> = {
  saved: "Label saved.",
  deleted: "Label deleted.",
};

function colour(value: string): string {
  return /^[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : "888888";
}

export const LabelsPage = Html.component({
  name: "LabelsPage",
  props: Schema.Struct({
    owner: Schema.String,
    name: Schema.String,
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
    labels: {
      query: RepoLabels,
      args: ({ props }) => ({ owner: props.owner, name: props.name }),
    },
  },
})
  .make({
    init: () => null,
    update: () => null,
    head: ({ props }) => [Head.title(`Labels · ${props.owner}/${props.name}`)],
    view: (h) => {
      const { owner, name } = h.props;
      const here = AppRoute.Labels.href({
        params: { owner, name },
        search: {},
      });
      const base = `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
      const session = AsyncResult.isSuccess(h.queries.session)
        ? h.queries.session.value
        : null;
      const role = AsyncResult.isSuccess(h.queries.repo)
        ? h.queries.repo.value.yourRole
        : undefined;
      const csrf =
        session !== null && writes(session, role) ? session.csrf : null;
      const done =
        h.props.done !== undefined && Object.hasOwn(DONE, h.props.done)
          ? DONE[h.props.done]
          : undefined;
      return h.section(
        repoHeader(h, owner, name, "issues", h.queries.repo),
        h.h2("Labels"),
        formError(h, h.props.error),
        done === undefined ? null : h.p.attr("role", "status").children(done),
        AsyncResult.match(h.queries.labels, {
          onInitial: () => loading(h, "labels"),
          onFailure: (result) => failed(h, result, "labels", here),
          onSuccess: ({ value }) =>
            value.labels.length === 0
              ? h.p
                  .class("muted")
                  .children(
                    "No labels yet. Writers create them from the issues list.",
                  )
              : h.ul.class("list").children(
                  ...value.labels.map((label, i) =>
                    h.li
                      .key(label.name)
                      .class("label-row")
                      .children(
                        h.span
                          .class("label")
                          .attr("style", `--label: #${colour(label.color)}`)
                          .children(label.name),
                        label.description === ""
                          ? null
                          : h.p.class("muted").children(label.description),
                        csrf === null
                          ? null
                          : h.details.class("label-edit").children(
                              h.summary
                                .attr("aria-label", `Edit ${label.name}`)
                                .children("Edit"),
                              writeForm(
                                h,
                                `${base}/labels/edit`,
                                csrf,
                                h.input.attrs({
                                  type: "hidden",
                                  name: "name",
                                  value: label.name,
                                }),
                                // What the page showed: only changes go.
                                h.input.attrs({
                                  type: "hidden",
                                  name: "shownColor",
                                  value: `#${colour(label.color)}`,
                                }),
                                h.input.attrs({
                                  type: "hidden",
                                  name: "shownDescription",
                                  value: label.description,
                                }),
                                h.label
                                  .attr("for", `label-description-${i}`)
                                  .children("Description"),
                                h.input.attrs({
                                  id: `label-description-${i}`,
                                  name: "description",
                                  value: label.description,
                                  maxlength: String(MAX_LABEL_DESCRIPTION),
                                }),
                                h.input.attrs({
                                  type: "color",
                                  name: "color",
                                  value: `#${colour(label.color)}`,
                                  "aria-label": `Colour of ${label.name}`,
                                }),
                                h.button
                                  .class("primary")
                                  .attrs({
                                    type: "submit",
                                    "aria-label": `Save ${label.name}`,
                                  })
                                  .children("Save"),
                              ),
                              // Deleting takes it off every issue for good:
                              // one step further away than Save.
                              h.details.children(
                                h.summary(`Delete ${label.name}…`),
                                h.p
                                  .class("muted")
                                  .children(
                                    "This takes the label off every issue that has it. Making it again does not put it back.",
                                  ),
                                writeForm(
                                  h,
                                  `${base}/labels/delete`,
                                  csrf,
                                  h.input.attrs({
                                    type: "hidden",
                                    name: "name",
                                    value: label.name,
                                  }),
                                  h.button
                                    .attrs({
                                      type: "submit",
                                      "aria-label": `Delete ${label.name}`,
                                    })
                                    .children("Delete"),
                                ),
                              ),
                            ),
                      ),
                  ),
                ),
        }),
        h.p(
          h.a
            .attr(
              "href",
              AppRoute.Issues.href({ params: { owner, name }, search: {} }),
            )
            .children("Back to issues"),
        ),
      );
    },
  })
  .pipe(
    Component.provide([CurrentSession.layer, GetRepo.layer, RepoLabels.layer]),
  );
