// Writes from the web UI. Each is a plain HTML form that posts to a path
// beside the page it sits on (POST /<owner>/<name>/issues opens an issue)
// and answers with a redirect, so it works before and without the script.
//
// A form writes only when all of these hold:
//   - it comes from ore's own origin (Origin, else Referer);
//   - the browser has a live session (sessionAndOwner: the session's
//     token still exists, is unexpired and unrevoked);
//   - it carries the session's CSRF token (csrfToken), which only ore's
//     own pages and API can show.
// Then it calls the same API handler a token would, as the session's
// principal, so every rule (roles, the token's scope, limits) is the
// API's. A refusal goes back to the page with a fixed error code; nothing
// the API said is put in the URL.

import { safeEqual } from "../auth/compare";
import { sessionAndOwner } from "../auth/principal";
import {
  CI_QUEUED_ID,
  ownsName,
  RESERVED_OWNER_NAMES,
  TEAM_SLUG,
} from "../catalog/model";
import { csrfToken, readCookie } from "../auth/session";
import { ARCHIVED_REASON, HttpError, isHttpError } from "../errors";
import { json } from "../http";
import { editedDigest, rulesDigest } from "../ui/digest";
import { pageHeaders } from "../ui/render";
import { assetPath } from "../ui/assets";
import { CI_ENVIRONMENT_NAME, CI_RUN_ID, CI_SECRET_NAME } from "../ci/contract";
import { CI_CONFIG_PATH } from "../ci/config";
import { isValidBranchName, isValidTagName } from "../git/refs";
import * as ci from "./ci";
import * as environments from "./environments";
import * as githubImport from "./githubimport";
import { MAX_BLOB_TEXT_BYTES } from "./browse";
import * as contents from "./contents";
import * as generate from "./generate";
import * as handlers from "./handlers";
import type { ApiContext, ApiHandler } from "./handlers";
import * as locks from "./locks";
import * as pins from "./pins";
import * as teams from "./teams";
import * as transfer from "./transfer";
import { LOCKED_REASON } from "./locks";
import * as reactions from "./reactions";
import * as issues from "./issues";
import * as automerge from "./automerge";
import * as bisect from "./bisect";
import * as preview from "./preview";
import * as pulls from "./pulls";
import * as refs from "./refs";
import * as reviews from "./reviews";
import * as milestones from "./milestones";
import * as projects from "./projects";
import * as wiki from "./wiki";
import * as gists from "./gists";
import { MAX_GIST_BYTES } from "../catalog/limits";
import * as discussions from "./discussions";
import * as stars from "./stars";
import * as notifications from "./notifications";
import * as hooks from "./hooks";
import * as releases from "./releases";
import * as suggestions from "./suggestions";
import type { RouteParams } from "./router";
import * as replies from "./replies";
import * as dependencyAlerts from "./dependencyalerts";
import * as orgTwoFactor from "./orgtwofactor";
import * as secretScanning from "./secretscanning";
import * as sshkeys from "./sshkeys";
import * as passkeys from "./passkeys";
import * as totp from "./totp";
import * as invites from "./invites";
import * as email from "./email";
import * as admin from "./admin";
import * as agents from "./agents";
import { AGENT_QUOTAS } from "../catalog/agents";
import * as deployKeys from "./deploykeys";
import * as sites from "./sites";
import { readForm, redirect, sameOrigin } from "./session";

// Room for an issue body (32 KiB) URL-encoded, with the other fields.
const MAX_FORM_BYTES = 128 * 1024;

// The codes a page knows how to show (src/ui/views.ts formError).
export type FormError =
  | "expired"
  | "archived"
  | "locked"
  | "invalid"
  | "forbidden"
  | "missing"
  | "conflict"
  | "too-large"
  | "cannot-merge"
  | "update-conflict"
  | "bisect-running"
  | "bisect-branch"
  | "bisect-range"
  | "release-refused"
  | "files-changed"
  | "branch-kept"
  | "pull-exists"
  | "key-invalid"
  | "key-taken"
  | "too-many-keys"
  | "deploy-key-taken"
  | "too-many-deploy-keys"
  | "site-unavailable"
  | "label-exists"
  | "no-pipeline"
  | "ci-unavailable"
  | "run-active"
  | "run-finished"
  | "ci-secrets"
  | "ci-inputs"
  | "secret-in-use"
  | "branch-exists"
  | "tag-exists"
  | "not-confirmed"
  | "delete-failed"
  | "org-exists"
  | "last-admin"
  | "member-exists"
  | "import-refused"
  | "import-branch"
  | "github-source"
  | "github-not-found"
  | "github-token"
  | "github-rate"
  | "github-has-issues"
  | "github-running"
  | "github-update"
  | "github-busy"
  | "github-not-started"
  | "none-checked"
  | "suggestion-outdated"
  | "too-many-suggestions"
  | "head-gone"
  | "suggestion-unchanged"
  | "suggestion-local"
  | "too-many-members"
  | "team-exists"
  | "too-many-teams"
  | "not-org-member"
  | "ref-refused"
  | "repo-exists"
  | "fork-private"
  | "template-private"
  | "template-empty"
  | "template-too-large"
  | "fork-busy"
  | "milestone-exists"
  | "on-board"
  | "no-card-target"
  | "last-column"
  | "wiki-exists"
  | "wiki-stale"
  | "wiki-stale-delete"
  | "gist-stale"
  | "answer-delete"
  | "release-exists"
  | "name-taken"
  | "same-name"
  | "too-many-pins"
  | "too-many-replies"
  | "passkey-invalid"
  | "passkey-taken"
  | "too-many-passkeys"
  | "passkey-required"
  | "no-passkey"
  | "totp-invalid"
  | "totp-exists"
  | "transfer-refused"
  | "email-invalid"
  | "email-code"
  | "email-wait"
  | "email-failed"
  | "email-off"
  | "email-none"
  | "upload-unchanged"
  | "upload-blocked"
  | "upload-too-many"
  | "upload-twice"
  | "upload-path"
  | "secret-found"
  // With the finding's fingerprint, for the Security page's allow form.
  | `secret-found-${string}`
  | "too-many-allowed"
  | "too-many-dismissed"
  | "two-factor-yourself"
  | "alert-gone";

// A commit ore would make that adds a credential (refuseSecrets in
// src/api/secretscanning.ts): its first finding's fingerprint goes back
// to the page, so the writer can allow it.
function secretRefusal(status: number, message: string): FormError | null {
  if (status !== 422 || !message.startsWith("secret found: ")) return null;
  const fingerprint = /[?&]allow=([0-9a-f]{20})/.exec(message)?.[1];
  return fingerprint === undefined
    ? "secret-found"
    : `secret-found-${fingerprint}`;
}

function errorCode(status: number): FormError | null {
  switch (status) {
    case 400:
    case 422:
      return "invalid";
    case 401:
      return "expired";
    case 403:
      return "forbidden";
    case 404:
      return "missing";
    case 409:
      return "conflict";
    case 413:
      return "too-large";
    default:
      return null;
  }
}

function withError(path: string, code: FormError): string {
  return `${path}${path.includes("?") ? "&" : "?"}error=${code}`;
}

interface FormSpec {
  readonly handler: ApiHandler;
  // The JSON body for the API, from the form's fields.
  readonly body: (
    form: URLSearchParams,
    params: RouteParams,
  ) => Record<string, unknown>;
  // The page the form is on; once the form is read, from its fields too
  // (to reopen what was being written).
  readonly back: (params: RouteParams, form?: URLSearchParams) => string;
  // Where to go once the API accepted it, from its JSON answer (and the
  // form's fields).
  readonly done: (
    params: RouteParams,
    answer: unknown,
    form?: URLSearchParams,
  ) => string;
  // An answer of the form's own instead of the redirect to `done`, for an
  // answer that must not go in a URL (a new token's secret).
  readonly respond?: (
    answer: unknown,
    context: ApiContext,
    sessionId: string,
  ) => Promise<Response>;
  // A code of the form's own for a refusal, before the general ones (a
  // merge's 409 means it cannot merge, not that it raced); "done" when
  // the refusal means what was asked happened anyway.
  readonly refusal?: (
    status: number,
    message: string,
  ) => FormError | "done" | undefined;
  // The largest form read, when larger than MAX_FORM_BYTES (a file's
  // content).
  readonly maxBytes?: number;
}

function formRoute(spec: FormSpec): ApiHandler {
  return async (context) => {
    // "/api/..." and the like are never an owner's, a number is digits
    // and a thread id is hex: anything else is no such route (and never
    // reaches a redirect's Location).
    const number = context.params["number"];
    const thread = context.params["thread"];
    const token = context.params["token"];
    const login = context.params["login"];
    const run = context.params["run"];
    const secret = context.params["secret"];
    const comment = context.params["comment"];
    const org = context.params["org"];
    const review = context.params["review"];
    const hook = context.params["hook"];
    const release = context.params["release"];
    const team = context.params["team"];
    const passkey = context.params["passkey"];
    const page = context.params["page"];
    const gist = context.params["gist"];
    const project = context.params["project"];
    const environment = context.params["environment"];
    const deployment = context.params["deployment"];
    if (
      (environment !== undefined && !CI_ENVIRONMENT_NAME.test(environment)) ||
      (deployment !== undefined &&
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
          deployment,
        )) ||
      (page !== undefined && !wiki.isWikiSlug(page)) ||
      (gist !== undefined && !gists.GIST_ID.test(gist)) ||
      (project !== undefined && !projects.PROJECT_ID.test(project)) ||
      (passkey !== undefined && !passkeys.CREDENTIAL_ID.test(passkey)) ||
      (team !== undefined && !TEAM_SLUG.test(team)) ||
      RESERVED_OWNER_NAMES.has(context.params["owner"] ?? "") ||
      (org !== undefined && !/^[a-z0-9][a-z0-9._-]{0,62}$/.test(org)) ||
      (review !== undefined && !/^[0-9a-f]{12}$/.test(review)) ||
      (hook !== undefined && !/^[0-9a-f]{12}$/.test(hook)) ||
      (release !== undefined && !/^[0-9a-f]{12}$/.test(release)) ||
      (number !== undefined && !/^[1-9][0-9]{0,8}$/.test(number)) ||
      (thread !== undefined && !/^[0-9a-f]{12}$/.test(thread)) ||
      (token !== undefined && !/^[a-z0-9]{16}$/.test(token)) ||
      (login !== undefined && !/^[a-z0-9][a-z0-9._-]{0,62}$/.test(login)) ||
      (run !== undefined && !CI_RUN_ID.test(run)) ||
      (secret !== undefined && !CI_SECRET_NAME.test(secret)) ||
      // An issue comment's id, or a review thread reply's (hex, as a
      // thread's).
      (comment !== undefined &&
        !(
          thread === undefined ? /^[0-9a-z]{9}[0-9a-f]{8}$/ : /^[0-9a-f]{12}$/
        ).test(comment))
    )
      throw new HttpError("not_found", "no such route");
    if (!sameOrigin(context))
      throw new HttpError("forbidden", "send the form from ore's own page");
    const back = spec.back(context.params);
    const found = await sessionAndOwner(
      context.request,
      context.catalog,
      context.env.PAT_PEPPER,
    );
    if (found === null)
      return redirect(`/login?next=${encodeURIComponent(back)}`);
    let form: URLSearchParams;
    try {
      form = await readForm(context.request, spec.maxBytes ?? MAX_FORM_BYTES);
    } catch (error) {
      const code = isHttpError(error) ? errorCode(error.status) : null;
      if (code === null) throw error;
      return redirect(withError(back, code));
    }
    const backHere = spec.back(context.params, form);
    const expected = await csrfToken(context.env.PAT_PEPPER, found.sessionId);
    if (!safeEqual(form.get("csrf") ?? "", expected))
      return redirect(withError(backHere, "expired"));

    const apiContext: ApiContext = {
      ...context,
      principal: found.principal,
      request: new Request(context.url.toString(), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(spec.body(form, context.params)),
      }),
    };
    // An archived repository refuses every form the same way.
    const refused = (status: number, message: string) =>
      status === 403 && message === ARCHIVED_REASON
        ? "archived"
        : status === 403 && message === LOCKED_REASON
          ? "locked"
          : (spec.refusal?.(status, message) ??
            secretRefusal(status, message) ??
            errorCode(status));
    const after = (code: FormError | "done") =>
      redirect(
        code === "done"
          ? spec.done(context.params, null, form)
          : withError(backHere, code),
      );
    let response: Response;
    try {
      response = await spec.handler(apiContext);
    } catch (error) {
      const code = isHttpError(error)
        ? refused(error.status, error.message)
        : null;
      if (code === null) throw error;
      return after(code);
    }
    // Some handlers answer a refusal rather than throw it (a merge's
    // blockers).
    if (!response.ok) {
      const code = refused(response.status, "");
      if (code === null) return response;
      await response.body?.cancel();
      return after(code);
    }
    const answer: unknown =
      response.status === 204 ? null : await response.json();
    if (spec.respond !== undefined)
      return spec.respond(answer, context, found.sessionId);
    return redirect(spec.done(context.params, answer, form));
  };
}

function field(form: URLSearchParams, name: string): string {
  // Browsers send textarea line breaks as CRLF.
  return (form.get(name) ?? "").replace(/\r\n/g, "\n");
}

function repoPath(params: RouteParams): string {
  return `/${encodeURIComponent(params["owner"] ?? "")}/${encodeURIComponent(params["name"] ?? "")}`;
}

function issuePath(params: RouteParams, number?: unknown): string {
  return `${repoPath(params)}/issues/${String(number ?? params["number"] ?? "")}`;
}

// POST /<owner>/<name>/issues: open an issue.
export const createIssue = formRoute({
  handler: issues.createIssue,
  body: (form) => ({ title: field(form, "title"), body: field(form, "body") }),
  back: (params) => `${repoPath(params)}/issues`,
  done: (params, answer) =>
    issuePath(params, (answer as { number?: unknown } | null)?.number),
});

// POST /<owner>/<name>/issues/<number>/comments: comment on it.
export const addIssueComment = formRoute({
  handler: issues.addComment,
  body: (form) => ({ body: field(form, "body") }),
  back: (params) => issuePath(params),
  done: (params, answer) => {
    const id = (answer as { id?: unknown } | null)?.id;
    return `${issuePath(params)}${typeof id === "string" ? `#comment-${encodeURIComponent(id)}` : ""}`;
  },
});

// POST /<owner>/<name>/issues/<number>/lock: lock (`locked=1`) or unlock
// it (writers).
export const lockIssue = formRoute({
  handler: locks.toggleIssueLock,
  body: (form) => ({ locked: form.get("locked") === "1" }),
  back: (params) => issuePath(params),
  done: (params) => issuePath(params),
});

// POST /<owner>/<name>/issues/<number>/pin: pin it (`pinned=1`) above
// the issues list, or unpin it.
export const pinIssue = formRoute({
  handler: pins.togglePin,
  body: (form) => ({ pinned: form.get("pinned") === "1" }),
  back: (params) => issuePath(params),
  done: (params) => issuePath(params),
  refusal: (status, message) =>
    status === 422 && message.startsWith("at most")
      ? "too-many-pins"
      : undefined,
});

// POST /<owner>/<name>/issues/<number>/transfer: move it to another of
// the owner's repositories (`repo`), then show it there.
export const transferIssue = formRoute({
  handler: transfer.transferIssue,
  body: (form) => ({ name: (form.get("repo") ?? "").trim() }),
  back: (params) => issuePath(params),
  done: (_params, answer) => {
    const { owner, name, number } = answer as {
      owner: string;
      name: string;
      number: number;
    };
    return `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/${number}`;
  },
  refusal: (status) => (status === 422 ? "transfer-refused" : undefined),
});

// POST /<owner>/<name>/pulls/<number>/lock: the same on a pull request.
export const lockPull = formRoute({
  handler: locks.togglePullLock,
  body: (form) => ({ locked: form.get("locked") === "1" }),
  back: (params) => `${repoPath(params)}/pulls/${params["number"] ?? ""}`,
  done: (params) => `${repoPath(params)}/pulls/${params["number"] ?? ""}`,
});

// POST /<owner>/<name>/issues/<number>/reactions: add or take away a
// reaction on it or one of its comments.
export const reactToIssue = formRoute({
  handler: reactions.toggleIssueReaction,
  body: reactionBody,
  back: (params, form) => issuePath(params) + commentAnchor(form),
  done: (params, answer) =>
    issuePath(params) +
    commentAnchor(
      new URLSearchParams({
        comment: (answer as { comment?: string } | null)?.comment ?? "",
      }),
    ),
});

// Back to the comment reacted to, if any.
function commentAnchor(form: URLSearchParams | undefined): string {
  const id = form?.get("comment") ?? "";
  return /^[0-9a-z]{9}[0-9a-f]{8}$/.test(id) ? `#comment-${id}` : "";
}

// POST /<owner>/<name>/pulls/<number>/reactions: the same on a pull request.
export const reactToPull = formRoute({
  handler: reactions.togglePullReaction,
  body: reactionBody,
  back: (params) => `${repoPath(params)}/pulls/${params["number"] ?? ""}`,
  done: (params) => `${repoPath(params)}/pulls/${params["number"] ?? ""}`,
});

// The pressed button's `toggle`: "<reaction>:1" adds it, ":0" takes it
// away.
function reactionBody(form: URLSearchParams) {
  const [reaction = "", on = ""] = (form.get("toggle") ?? "").split(":");
  return { reaction, on: on === "1", comment: form.get("comment") ?? "" };
}

// POST /<owner>/<name>/issues/<number>/state: close or reopen it.
// The comment box's close and reopen buttons submit its text here too
// (`body`): posted as a comment first, so closing beside it never drops
// what was typed. A close button sends only its `reason`.
export const setIssueState = formRoute({
  handler: async (context) => {
    const { body, ...change } = (await context.request.json()) as {
      body?: string;
    } & Record<string, unknown>;
    const json = (value: unknown) =>
      new Request(context.url.toString(), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(value),
      });
    if (body !== undefined && body.trim() !== "") {
      const posted = await issues.addComment({
        ...context,
        request: json({ body }),
      });
      if (!posted.ok) return posted;
      await posted.body?.cancel();
    }
    return issues.updateIssue({ ...context, request: json(change) });
  },
  body: (form) => {
    const reason = form.get("reason");
    const state =
      form.get("state") ?? (reason !== null && reason !== "" ? "closed" : null);
    return {
      state,
      ...(state === "closed" && reason !== null && reason !== ""
        ? { reason }
        : {}),
      ...(form.has("body") ? { body: field(form, "body") } : {}),
    };
  },
  back: (params) => issuePath(params),
  done: (params) => issuePath(params),
});

// An edit that refuses to overwrite text changed since its page showed
// it: `shown` is the digest of what the form was filled with, checked
// against the record as it is now (other activity leaves it alone).
function unlessChanged(
  read: ApiHandler,
  write: ApiHandler,
  titled: boolean,
): ApiHandler {
  return async (context) => {
    const { shown, ...change } = (await context.request.json()) as {
      shown?: unknown;
    } & Record<string, unknown>;
    const current = (await (await read(context)).json()) as {
      title?: string;
      body: string;
    };
    if (
      typeof shown === "string" &&
      shown !==
        editedDigest(titled ? (current.title ?? "") : null, current.body)
    )
      throw new HttpError("conflict", "it was changed meanwhile");
    return write({
      ...context,
      request: new Request(context.url.toString(), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(change),
      }),
    });
  };
}

function edited(form: URLSearchParams, titled: boolean) {
  const shown = form.get("shown");
  return {
    ...(titled ? { title: field(form, "title") } : {}),
    body: field(form, "body"),
    ...(shown !== null ? { shown } : {}),
  };
}

function branchesPath(params: RouteParams): string {
  return `${repoPath(params)}/branches`;
}

// The branch or tag a form names, as the API's path parameter (a ref
// name may hold slashes, so it travels in the form, not the form's path).
function withRef(
  handler: ApiHandler,
  method: string,
  param: "branch" | "tag",
): ApiHandler {
  return (context) =>
    context.request.json().then((body) => {
      const { name, ...rest } = body as { name: string } & Record<
        string,
        unknown
      >;
      return handler({
        ...context,
        params: { ...context.params, [param]: name },
        request: new Request(context.url.toString(), {
          method,
          headers: { "content-type": "application/json" },
          body: JSON.stringify(rest),
        }),
      });
    });
}

function withBranch(handler: ApiHandler, method: string): ApiHandler {
  return withRef(handler, method, "branch");
}

// A branch or tag rule, or the default branch, refuses (the push policy's 403,
// src/git/policy.ts); any other 403 is the general "forbidden".
function refRefusal(status: number, message: string): FormError | undefined {
  return status === 403 && /^(protected |the default branch )/.test(message)
    ? "ref-refused"
    : undefined;
}

// POST /<owner>/<name>/branches: create a branch at a branch, tag or
// commit (writers).
export const createBranch = formRoute({
  handler: withBranch(refs.createBranch, "PUT"),
  body: (form) => ({
    name: (form.get("name") ?? "").trim(),
    target: (form.get("target") ?? "").trim(),
  }),
  back: branchesPath,
  done: (params) => `${branchesPath(params)}?done=created`,
  refusal: (status, message) =>
    status === 409 && / already exists$/.test(message)
      ? "branch-exists"
      : refRefusal(status, message),
});

// POST /<owner>/<name>/branches/delete: delete the branch the form names
// (writers; never the default branch).
export const deleteBranch = formRoute({
  // A name no branch could have is refused here: the API answers it
  // with the same 404 as a branch already gone.
  handler: (context) =>
    context.request
      .clone()
      .json()
      .then((body) => {
        if (!isValidBranchName((body as { name: string }).name))
          throw new HttpError("unprocessable", "invalid branch name");
        return withBranch(refs.deleteBranch, "DELETE")(context);
      }),
  body: (form) => ({ name: form.get("name") ?? "" }),
  back: branchesPath,
  done: (params) => `${branchesPath(params)}?done=deleted`,
  // Already gone is what was asked.
  refusal: (status, message) =>
    status === 404 && message === "branch not found"
      ? "done"
      : refRefusal(status, message),
});

// POST /<owner>/<name>/tags: create a lightweight tag at a branch, tag
// or commit (writers; tag rules may ask more).
export const createTag = formRoute({
  handler: withRef(refs.createTag, "PUT", "tag"),
  body: (form) => ({
    name: (form.get("name") ?? "").trim(),
    target: (form.get("target") ?? "").trim(),
  }),
  back: branchesPath,
  done: (params) => `${branchesPath(params)}?done=tag-created`,
  refusal: (status, message) =>
    status === 409 && / already exists$/.test(message)
      ? "tag-exists"
      : refRefusal(status, message),
});

// POST /<owner>/<name>/tags/delete: delete the tag the form names
// (writers; tag rules may keep it).
export const deleteTag = formRoute({
  // As for branches: a name no tag could have is refused here, not
  // taken for a tag already gone.
  handler: (context) =>
    context.request
      .clone()
      .json()
      .then((body) => {
        if (!isValidTagName((body as { name: string }).name))
          throw new HttpError("unprocessable", "invalid tag name");
        return withRef(refs.deleteTag, "DELETE", "tag")(context);
      }),
  body: (form) => ({ name: form.get("name") ?? "" }),
  back: branchesPath,
  done: (params) => `${branchesPath(params)}?done=tag-deleted`,
  refusal: (status, message) =>
    status === 404 && message === "tag not found"
      ? "done"
      : refRefusal(status, message),
});

// POST /<owner>/<name>/issues/<n>/edit: change an issue's title and
// description (its author or a writer).
export const editIssue = formRoute({
  handler: unlessChanged(issues.getIssue, issues.updateIssue, true),
  body: (form) => edited(form, true),
  back: (params) => `${issuePath(params)}/edit`,
  done: (params) => issuePath(params),
});

// POST /<owner>/<name>/issues/<n>/comments/<id>/edit: change a comment
// (its author).
export const editIssueComment = formRoute({
  handler: unlessChanged(issues.getComment, issues.updateComment, false),
  body: (form) => edited(form, false),
  back: (params) =>
    `${issuePath(params)}/comments/${params["comment"] ?? ""}/edit`,
  done: (params) => `${issuePath(params)}#comment-${params["comment"] ?? ""}`,
});

// POST /<owner>/<name>/pulls/<n>/edit: change a pull request's title and
// description (its author or a writer).
export const editPull = formRoute({
  // The stored record: getPull's merge blockers are not needed here.
  handler: unlessChanged(
    async (context) => {
      const { repo } = await handlers.loadRepo(context, "read");
      return Response.json(await pulls.loadPull(context, repo));
    },
    pulls.updatePull,
    true,
  ),
  body: (form) => edited(form, true),
  back: (params) => `${repoPath(params)}/pulls/${params["number"] ?? ""}/edit`,
  done: (params) => `${repoPath(params)}/pulls/${params["number"] ?? ""}`,
});

function threadPath(params: RouteParams): string {
  return `${pullPath(params)}/threads/${params["thread"] ?? ""}`;
}

// POST /<owner>/<name>/pulls/<n>/threads/<id>/edit: change a review
// thread's opening comment (its author).
export const editThread = formRoute({
  handler: unlessChanged(reviews.getThread, reviews.updateThread, false),
  body: (form) => edited(form, false),
  back: (params) => `${threadPath(params)}/edit`,
  done: (params) => `${pullPath(params)}#thread-${params["thread"] ?? ""}`,
});

// POST /<owner>/<name>/pulls/<n>/threads/<id>/comments/<id>/edit: change
// a reply in a review thread (its author).
export const editThreadReply = formRoute({
  handler: unlessChanged(reviews.getComment, reviews.updateComment, false),
  body: (form) => edited(form, false),
  back: (params) =>
    `${threadPath(params)}/comments/${params["comment"] ?? ""}/edit`,
  done: (params) => `${pullPath(params)}#thread-${params["thread"] ?? ""}`,
});

function ciPath(params: RouteParams, run?: unknown): string {
  return `${repoPath(params)}/ci${typeof run === "string" ? `/${encodeURIComponent(run)}` : ""}`;
}

// CI is a service of its own: when ore-ci cannot answer, say so.
function ciRefusal(status: number): FormError | undefined {
  return status === 502 || status === 503 ? "ci-unavailable" : undefined;
}

// The API's refusals of the inputs a run was started with (src/api/ci.ts
// inputsParam, src/ci/inputs.ts resolveInputs, src/ci/trigger.ts).
const CI_INPUTS_REFUSAL = /^(inputs |input "|the pipeline has no input )/;

// POST /<owner>/<name>/ci/bisects: find the commit that broke a branch's
// pipeline between a good commit and the tip (or a bad commit).
export const startBisect = formRoute({
  handler: bisect.startBisect,
  body: (form) => ({
    good: (form.get("good") ?? "").trim(),
    ...(form.get("bad")?.trim() ? { bad: form.get("bad")!.trim() } : {}),
    ...(form.get("branch")?.trim()
      ? { branch: form.get("branch")!.trim() }
      : {}),
  }),
  back: (params) => `${ciPath(params)}/bisect`,
  done: (params) => `${ciPath(params)}/bisect`,
  refusal: (status, message) =>
    status === 409 && /already running/.test(message)
      ? "bisect-running"
      : status !== 422
        ? undefined
        : /branch|bad commit is not on|^bad /.test(message)
          ? "bisect-branch"
          : "bisect-range",
});

// POST /<owner>/<name>/ci/bisects/<id>/stop.
export const stopBisect = formRoute({
  handler: bisect.stopBisect,
  body: () => ({}),
  back: (params) => `${ciPath(params)}/bisect`,
  done: (params) => `${ciPath(params)}/bisect`,
});

// POST /<owner>/<name>/ci: run the pipeline at a branch's or tag's tip
// (or find the run its commit already has).
export const startRun = formRoute({
  handler: ci.startRunForRef,
  // Inputs come as input.<name> fields, each beside default.<name>, the
  // value the field started from (the default branch's default). Only a
  // field the user changed is sent: an untouched one leaves the input to
  // the picked ref's own default. Without default.<name>, an empty field
  // is the default.
  body: (form) => {
    const inputs: Record<string, string> = {};
    for (const [field, value] of form.entries()) {
      if (!field.startsWith("input.")) continue;
      const name = field.slice("input.".length);
      const started = form.get(`default.${name}`);
      if (started === null ? value !== "" : value !== started)
        inputs[name] = value;
    }
    return {
      ref: form.get("ref") ?? "",
      ...(Object.keys(inputs).length > 0 ? { inputs } : {}),
    };
  },
  back: (params) => ciPath(params),
  done: (params, answer) =>
    ciPath(params, (answer as { id?: unknown } | null)?.id ?? undefined),
  // Past a bad ref, a 422 is about the pipeline (none, invalid, or no
  // step for that ref), the inputs given, or the secrets its steps use.
  refusal: (status, message) =>
    status !== 422 || /^ref /.test(message)
      ? ciRefusal(status)
      : message.startsWith(CI_CONFIG_PATH)
        ? "no-pipeline"
        : CI_INPUTS_REFUSAL.test(message)
          ? "ci-inputs"
          : /\bsecrets\b/.test(message)
            ? "ci-secrets"
            : "no-pipeline",
});

// POST /<owner>/<name>/ci/<run>/rerun: run the same commit again.
export const rerunRun = formRoute({
  handler: ci.rerun,
  body: () => ({}),
  back: (params) => ciPath(params, params["run"]),
  done: (params) => ciPath(params, params["run"]),
  refusal: (status) => (status === 409 ? "run-active" : ciRefusal(status)),
});

// POST /<owner>/<name>/ci/<run>/cancel: stop a run that has not finished.
// A run waiting in its user's CI queue has no page: back to the list.
const cancelledPath = (params: RouteParams) =>
  CI_QUEUED_ID.test(String(params["run"]))
    ? ciPath(params)
    : ciPath(params, params["run"]);
export const cancelRun = formRoute({
  handler: ci.cancelRun,
  body: () => ({}),
  back: cancelledPath,
  done: cancelledPath,
  refusal: (status) => (status === 409 ? "run-finished" : ciRefusal(status)),
});

// POST /<owner>/<name>/ci/<run>/release: attach a passed tag run's
// release outputs to the tag's release.
export const releaseRun = formRoute({
  handler: ci.releaseRun,
  body: () => ({}),
  back: (params) => ciPath(params, params["run"]),
  done: (params) => ciPath(params, params["run"]),
  refusal: (status) => (status === 422 ? "release-refused" : ciRefusal(status)),
});

// POST /<owner>/<name>/pulls/<n>/threads: start a thread on a line of
// the diff (anyone who may take part in a review).
export const createThread = formRoute({
  handler: reviews.createThread,
  body: (form) => {
    const line = form.get("line");
    const commit = form.get("commit");
    return {
      path: form.get("path") ?? "",
      // Anything but a line number is the API's to refuse, not a thread
      // on the whole file.
      ...(line === null || line === "" ? {} : { line: Number(line) }),
      side: form.get("side") ?? "new",
      ...(commit === null ? {} : { commit }),
      body: field(form, "body"),
    };
  },
  // Back to the line, so its form is open again.
  back: (params, form) => {
    const files = `${repoPath(params)}/pulls/${params["number"] ?? ""}/files`;
    const path = form?.get("path");
    const line = form?.get("line");
    if (!path || !line || !/^[1-9][0-9]{0,7}$/.test(line)) return files;
    const side = form?.get("side") === "old" ? "old" : "new";
    return `${files}?${new URLSearchParams({ path, line, side }).toString()}`;
  },
  done: (params, answer) =>
    `${repoPath(params)}/pulls/${params["number"] ?? ""}/files#thread-${String((answer as { id?: unknown } | null)?.id ?? "")}`,
});

// POST /<owner>/<name>/pulls/<n>/reviews/<id>/dismiss: dismiss an
// approval or a request for changes, with a reason (admins).
export const dismissReview = formRoute({
  handler: reviews.dismissReview,
  body: (form) => ({ reason: field(form, "reason") }),
  back: (params) => `${repoPath(params)}/pulls/${params["number"] ?? ""}`,
  done: (params) =>
    `${repoPath(params)}/pulls/${params["number"] ?? ""}#review-${params["review"] ?? ""}`,
  // Another admin got there first: what was asked is done.
  refusal: (status) => (status === 409 ? "done" : undefined),
});

// POST /<owner>/<name>/pulls/<n>/suggestions: commit the checked
// suggestions to the head branch and resolve their threads (writers).
export const applySuggestions = formRoute({
  handler: async (context) => {
    const { threads } = (await context.request.clone().json()) as {
      threads: string[];
    };
    if (threads.length === 0)
      throw new HttpError("unprocessable", "none checked");
    return suggestions.applySuggestions(context);
  },
  body: (form) => {
    const message = field(form, "message").trim();
    return {
      threads: form.getAll("threads"),
      ...(message !== "" ? { message } : {}),
    };
  },
  back: (params) => pullPath(params),
  done: (params) => `${pullPath(params)}#threads`,
  refusal: (status, message) => {
    if (status === 409 && message.includes(" is outdated"))
      return "suggestion-outdated";
    if (status !== 422) return undefined;
    if (message === "none checked") return "none-checked";
    if (message.startsWith("threads must list ")) return "too-many-suggestions";
    if (message.startsWith("head branch ")) return "head-gone";
    if (message.startsWith("the suggestions change nothing"))
      return "suggestion-unchanged";
    if (
      / is a binary file$| apply this suggestion locally$| is not a regular file on /.test(
        message,
      )
    )
      return "suggestion-local";
    return undefined;
  },
});

// POST /<owner>/<name>/pulls: open a pull request.
export const createPull = formRoute({
  handler: pulls.createPull,
  body: (form) => {
    const base = form.get("base") ?? "";
    const headRepo = (form.get("headRepo") ?? "").trim();
    return {
      title: field(form, "title"),
      body: field(form, "body"),
      head: form.get("head") ?? "",
      ...(base !== "" ? { base } : {}),
      // "Open as a draft" ticked.
      ...(form.get("draft") !== null ? { draft: true } : {}),
      // A branch of a fork, proposed from the fork's page.
      ...(headRepo !== "" ? { headRepo } : {}),
    };
  },
  // Back to the comparison it was opened from, or the list.
  back: (params, form) =>
    form?.get("from") === "compare"
      ? `${repoPath(params)}/compare?${new URLSearchParams({
          base: form.get("base") ?? "",
          head: form.get("head") ?? "",
        }).toString()}`
      : `${repoPath(params)}/pulls`,
  done: (params, answer) =>
    `${repoPath(params)}/pulls/${String((answer as { number?: unknown } | null)?.number ?? "")}`,
  // The catalog's duplicate refusal: another open pull request already
  // proposes these branches, which no retry changes.
  refusal: (status, message) =>
    status === 409 && / already proposes /.test(message)
      ? "pull-exists"
      : undefined,
});

function logins(text: string): string[] {
  return text
    .split(/[\s,]+/)
    .map((login) => login.replace(/^@/, "").toLowerCase())
    .filter((login) => login !== "");
}

function changes(shown: readonly string[], wanted: readonly string[]) {
  return {
    add: wanted.filter((each) => !shown.includes(each)),
    remove: shown.filter((each) => !wanted.includes(each)),
  };
}

interface Triage {
  readonly labels: { add: string[]; remove: string[] };
  readonly assignees: { add: string[]; remove: string[] };
  // The title chosen ("" for none), when it differs from what was shown.
  readonly milestone?: string;
}

// Applies what the form changed to the issue as it is now, not as the
// page showed it, so a save does not undo another writer's change made
// since. Only the parts that changed are sent.
const applyTriage: ApiHandler = async (context) => {
  const triage = (await context.request.json()) as Triage;
  const current = (await (
    await issues.getIssue({
      ...context,
      request: new Request(context.url.toString()),
    })
  ).json()) as { labels: { name: string }[]; assignees: string[] };
  const merge = (now: string[], change: { add: string[]; remove: string[] }) =>
    [
      ...now.filter((each) => !change.remove.includes(each)),
      ...change.add,
    ].filter((each, i, all) => all.indexOf(each) === i);
  const body: Record<string, unknown> = {};
  if (triage.labels.add.length + triage.labels.remove.length > 0)
    body["labels"] = merge(
      current.labels.map((label) => label.name),
      triage.labels,
    );
  if (triage.assignees.add.length + triage.assignees.remove.length > 0)
    body["assignees"] = merge(current.assignees, triage.assignees);
  if (triage.milestone !== undefined)
    body["milestone"] = triage.milestone === "" ? null : triage.milestone;
  if (Object.keys(body).length === 0)
    return new Response(null, { status: 204 });
  return issues.updateIssue({
    ...context,
    request: new Request(context.url.toString(), {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  });
};

// POST /<owner>/<name>/issues/<number>/labels: change its labels (the
// boxes ticked against the `shownLabel`s the page had) and assignees
// (logins split on commas or spaces, against `shownAssignees`). Without
// label boxes, the labels are left as they are.
export const setIssueLabels = formRoute({
  handler: applyTriage,
  body: (form): Record<string, unknown> => ({
    labels: changes(form.getAll("shownLabel"), form.getAll("label")),
    assignees: changes(
      logins(form.get("shownAssignees") ?? ""),
      logins(form.get("assignees") ?? ""),
    ),
    // Without the select (no milestones loaded), left as it is.
    ...(form.get("milestone") !== null &&
    form.get("milestone") !== (form.get("shownMilestone") ?? "")
      ? { milestone: form.get("milestone") ?? "" }
      : {}),
  }),
  back: (params) => issuePath(params),
  done: (params) => issuePath(params),
});

// POST /<owner>/<name>/labels: create a label.
export const createLabel = formRoute({
  handler: issues.createLabel,
  body: (form) => ({
    name: (form.get("name") ?? "").trim(),
    color: form.get("color") ?? "",
    description: field(form, "description"),
  }),
  back: (params) => `${repoPath(params)}/issues`,
  done: (params) => `${repoPath(params)}/issues`,
  // Names are compared without case: no retry makes room for this one.
  refusal: (status) => (status === 409 ? "label-exists" : undefined),
});

function labelsPath(params: RouteParams): string {
  return `${repoPath(params)}/labels`;
}

// The label a form names, as the API's path parameter: a name may hold
// any character but a comma, so it travels in the form.
function withLabel(handler: ApiHandler, method: string): ApiHandler {
  return (context) =>
    context.request.json().then((body) => {
      const { name, ...rest } = body as { name: string } & Record<
        string,
        unknown
      >;
      // No label has no name: not one already gone.
      if (name === "")
        throw new HttpError("unprocessable", "a label name is required");
      return handler({
        ...context,
        params: { ...context.params, label: name },
        request: new Request(context.url.toString(), {
          method,
          headers: { "content-type": "application/json" },
          body: JSON.stringify(rest),
        }),
      });
    });
}

// POST /<owner>/<name>/labels/edit: change a label's colour and
// description (writers).
export const updateLabel = formRoute({
  handler: withLabel(issues.updateLabel, "PATCH"),
  // Only what was changed from what the page showed, so a save does not
  // put back what another writer changed meanwhile.
  body: (form) => {
    const color = form.get("color") ?? "";
    const description = field(form, "description");
    return {
      name: form.get("name") ?? "",
      ...(color.toLowerCase() !== (form.get("shownColor") ?? "").toLowerCase()
        ? { color }
        : {}),
      ...(description !== (form.get("shownDescription") ?? "")
        ? { description }
        : {}),
    };
  },
  back: labelsPath,
  done: (params) => `${labelsPath(params)}?done=saved`,
});

// POST /<owner>/<name>/labels/delete: delete a label (writers); one
// already gone is what was asked.
export const deleteLabel = formRoute({
  handler: withLabel(issues.deleteLabel, "DELETE"),
  body: (form) => ({ name: form.get("name") ?? "" }),
  back: labelsPath,
  done: (params) => `${labelsPath(params)}?done=deleted`,
  refusal: (status, message) =>
    status === 404 && message === issues.LABEL_NOT_FOUND ? "done" : undefined,
});

function securityPath(params: RouteParams): string {
  return `${repoPath(params)}/security`;
}

// POST /<owner>/<name>/security/allow: allow a finding (writers).
export const allowSecret = formRoute({
  handler: secretScanning.allowSecret,
  body: (form) => ({
    fingerprint: form.get("fingerprint") ?? "",
    reason: field(form, "reason"),
    kind: form.get("kind") ?? "",
    path: form.get("path") ?? "",
  }),
  back: (params, form) => {
    const fingerprint = form?.get("fingerprint") ?? "";
    return /^[0-9a-f]{20}$/.test(fingerprint)
      ? `${securityPath(params)}?allow=${fingerprint}`
      : securityPath(params);
  },
  done: (params) => `${securityPath(params)}?done=allowed`,
  refusal: (status, message) =>
    status === 422 && message.startsWith("at most")
      ? "too-many-allowed"
      : undefined,
});

// POST /<owner>/<name>/security/revoke: revoke an allowed finding
// (admins); one already gone is what was asked.
export const revokeSecret = formRoute({
  handler: (context) =>
    context.request.json().then((body) => {
      const { fingerprint } = body as { fingerprint: string };
      return secretScanning.revokeSecret({
        ...context,
        params: { ...context.params, fingerprint },
        request: new Request(context.url.toString(), { method: "DELETE" }),
      });
    }),
  body: (form) => ({ fingerprint: form.get("fingerprint") ?? "" }),
  back: securityPath,
  done: (params) => `${securityPath(params)}?done=revoked`,
  refusal: (status) => (status === 404 ? "done" : undefined),
});

// POST /<owner>/<name>/security/scanning: turn scanning on or off
// (admins).
export const setSecretScanning = formRoute({
  handler: secretScanning.setSecretScanning,
  body: (form) => ({ enabled: form.get("enabled") === "true" }),
  back: securityPath,
  done: (params, _answer, form) =>
    `${securityPath(params)}?done=${form?.get("enabled") === "true" ? "on" : "off"}`,
});

// POST /<owner>/<name>/security/dependencies/scan: scan the lockfile
// now (writers).
export const scanDependencies = formRoute({
  handler: dependencyAlerts.scanDependencyAlerts,
  body: () => ({}),
  back: securityPath,
  done: (params) => `${securityPath(params)}?done=scanned#dependencies`,
});

// POST /<owner>/<name>/security/dependencies/dismiss: dismiss an alert,
// saying why (writers).
export const dismissDependencyAlert = formRoute({
  handler: dependencyAlerts.dismissDependencyAlert,
  body: (form) => ({
    alert: form.get("alert") ?? "",
    reason: form.get("reason") ?? "",
    comment: field(form, "comment"),
  }),
  back: securityPath,
  done: (params) => `${securityPath(params)}?done=dismissed#dependencies`,
  refusal: (status, message) =>
    status === 404
      ? "alert-gone"
      : status === 422 && message.startsWith("at most")
        ? "too-many-dismissed"
        : undefined,
});

// POST /<owner>/<name>/security/dependencies/reopen: reopen a dismissed
// alert (writers).
export const reopenDependencyAlert = formRoute({
  handler: dependencyAlerts.reopenDependencyAlert,
  body: (form) => ({ alert: form.get("alert") ?? "" }),
  back: securityPath,
  done: (params) => `${securityPath(params)}?done=reopened#dependencies`,
});

function milestonesPath(params: RouteParams): string {
  return `${repoPath(params)}/milestones`;
}

// The milestone a form names, as the API's path parameter.
function withMilestone(handler: ApiHandler, method: string): ApiHandler {
  return (context) =>
    context.request.json().then((body) => {
      const { id, ...rest } = body as { id: string } & Record<string, unknown>;
      if (!/^[0-9a-f]{12}$/.test(id))
        throw new HttpError("not_found", milestones.MILESTONE_NOT_FOUND);
      return handler({
        ...context,
        params: { ...context.params, id },
        request: new Request(context.url.toString(), {
          method,
          headers: { "content-type": "application/json" },
          body: JSON.stringify(rest),
        }),
      });
    });
}

function wikiPath(params: RouteParams, slug?: unknown): string {
  const page = slug ?? params["page"];
  return `${repoPath(params)}/wiki${typeof page === "string" ? `/${encodeURIComponent(page)}` : ""}`;
}

// The largest wiki form: a page's text, URL-encoded (up to 9 bytes for
// each UTF-8 byte), with its other fields.
const MAX_WIKI_FORM = 9 * 32 * 1024 + 8192;

// POST /<owner>/<name>/wiki: a new page (writers).
export const createWikiPage = formRoute({
  handler: wiki.createWikiPage,
  body: (form) => ({
    title: (form.get("title") ?? "").trim(),
    body: field(form, "body"),
    message: (form.get("message") ?? "").trim(),
  }),
  // Refused: back to the editor with the title typed (the text is kept
  // in the tab, src/ui/pages/Wiki.ts).
  back: (params, form) => {
    const title = (form?.get("title") ?? "").trim().slice(0, 100);
    return `${wikiPath(params)}/new${title === "" ? "" : `?title=${encodeURIComponent(title)}`}`;
  },
  done: (params, answer) =>
    wikiPath(params, (answer as { slug?: unknown } | null)?.slug),
  refusal: (status) => (status === 409 ? "wiki-exists" : undefined),
  maxBytes: MAX_WIKI_FORM,
});

// POST /<owner>/<name>/wiki/<page>: saves a change made from `version`
// (writers); one made from an older version comes back to the editor.
export const saveWikiPage = formRoute({
  handler: wiki.updateWikiPage,
  body: (form) => ({
    title: (form.get("title") ?? "").trim(),
    body: field(form, "body"),
    message: (form.get("message") ?? "").trim(),
    version: Number(form.get("version") ?? ""),
  }),
  back: (params) => `${wikiPath(params)}/edit`,
  done: (params) => wikiPath(params),
  refusal: (status) => (status === 409 ? "wiki-stale" : undefined),
  maxBytes: MAX_WIKI_FORM,
});

// POST /<owner>/<name>/wiki/<page>/delete: deletes it (writers), from the
// version the page showed.
export const deleteWikiPage = formRoute({
  handler: wiki.deleteWikiPage,
  body: (form) => ({ version: Number(form.get("version") ?? "") }),
  back: (params) => wikiPath(params),
  // Back to the wiki itself: the page is gone.
  done: (params) => `${repoPath(params)}/wiki?done=deleted`,
  refusal: (status) => (status === 409 ? "wiki-stale-delete" : undefined),
});

// ---- gists -------------------------------------------------------------------

function gistPath(login: unknown, id: unknown): string {
  return `/gists/${encodeURIComponent(String(login ?? ""))}/${encodeURIComponent(String(id ?? ""))}`;
}

// The gist's API handler under the form route's parameter names.
function gistParams(handler: ApiHandler): ApiHandler {
  return (context) =>
    handler({
      ...context,
      params: {
        login: context.params["login"] ?? "",
        id: context.params["gist"] ?? "",
      },
    });
}

// The editor's files: a name field and a content field per file, in
// order; a slot left with both blank is no file.
function gistFiles(form: URLSearchParams) {
  const names = form.getAll("name");
  const contents = form.getAll("content");
  const files: { name: string; content: string }[] = [];
  for (
    let index = 0;
    index < Math.max(names.length, contents.length);
    index++
  ) {
    const name = (names[index] ?? "").trim();
    const content = (contents[index] ?? "").replace(/\r\n/g, "\n");
    if (name === "" && content.trim() === "") continue;
    files.push({ name, content });
  }
  return files;
}

function gistBody(form: URLSearchParams) {
  return {
    description: (form.get("description") ?? "").trim(),
    public: form.get("visibility") === "public",
    files: gistFiles(form),
  };
}

// Every file's text, URL-encoded (a byte can take 9 characters as a
// percent-encoded part of a wide character, counted generously).
const MAX_GIST_FORM = 9 * MAX_GIST_BYTES + 16384;

// POST /gists: makes a gist. A refused one comes back to the editor,
// whose fields the tab keeps (src/ui/pages/Gists.ts).
export const createGist = formRoute({
  handler: gists.createGist,
  body: gistBody,
  back: () => "/gists/new",
  done: (_params, answer) => {
    const gist = answer as { owner?: unknown; id?: unknown } | null;
    return gistPath(gist?.owner, gist?.id);
  },
  maxBytes: MAX_GIST_FORM,
});

// POST /gists/<login>/<gist>: saves a change made from `version` (its
// owner); one made from an older version comes back to the editor.
export const saveGist = formRoute({
  handler: gistParams(gists.updateGist),
  // A form without its version is refused as invalid, not as stale.
  body: (form) => {
    const version = (form.get("version") ?? "").trim();
    return {
      ...gistBody(form),
      version: version === "" ? "missing" : Number(version),
    };
  },
  back: (params) => `${gistPath(params["login"], params["gist"])}/edit`,
  done: (params) => gistPath(params["login"], params["gist"]),
  refusal: (status) => (status === 409 ? "gist-stale" : undefined),
  maxBytes: MAX_GIST_FORM,
});

// POST /gists/<login>/<gist>/delete: deletes it (its owner).
export const deleteGist = formRoute({
  handler: gistParams(gists.deleteGist),
  body: () => ({}),
  back: (params) => gistPath(params["login"], params["gist"]),
  done: (params) =>
    `/gists/${encodeURIComponent(params["login"] ?? "")}?done=deleted`,
});

// ---- discussions -------------------------------------------------------------

function discussionPath(params: RouteParams): string {
  return `${repoPath(params)}/discussions/${params["number"] ?? ""}`;
}

// The discussion at the page of comments a form was sent from (its
// `after` and `thread` fields, comment ids), and at `anchor` there.
const COMMENT_ID = /^[0-9a-z]{9}[0-9a-f]{8}$/;
function discussionPage(
  params: RouteParams,
  place: { after?: unknown; thread?: unknown } | undefined,
  anchor?: unknown,
): string {
  const search = new URLSearchParams();
  for (const key of ["after", "thread"] as const) {
    const value = place?.[key];
    if (typeof value === "string" && COMMENT_ID.test(value))
      search.set(key, value);
  }
  const query = search.toString();
  return `${discussionPath(params)}${query === "" ? "" : `?${query}`}${
    typeof anchor === "string" && COMMENT_ID.test(anchor)
      ? `#comment-${anchor}`
      : ""
  }`;
}
function formPlace(form: URLSearchParams | undefined) {
  return {
    after: form?.get("after") ?? undefined,
    thread: form?.get("thread") ?? undefined,
  };
}

// The longest discussion form: an opening post, URL-encoded.
const MAX_DISCUSSION_FORM = 9 * 32 * 1024 + 8192;

// POST /<owner>/<name>/discussions: starts a discussion.
export const createDiscussion = formRoute({
  handler: discussions.createDiscussion,
  body: (form) => ({
    title: (form.get("title") ?? "").trim(),
    body: field(form, "body"),
    category: form.get("category") ?? "",
  }),
  // Refused: back to the form with its category and title (the text is
  // kept in the tab, src/ui/pages/Discussions.ts).
  back: (params, form) => {
    const search = new URLSearchParams();
    const category = form?.get("category") ?? "";
    if (discussions.isCategory(category)) search.set("category", category);
    const title = (form?.get("title") ?? "").trim().slice(0, 256);
    if (title !== "") search.set("title", title);
    const query = search.toString().replace(/\+/g, "%20");
    return `${repoPath(params)}/discussions/new${query === "" ? "" : `?${query}`}`;
  },
  done: (params, answer) =>
    `${repoPath(params)}/discussions/${(answer as { number?: unknown } | null)?.number ?? ""}`,
  maxBytes: MAX_DISCUSSION_FORM,
});

// POST /<owner>/<name>/discussions/<n>/edit: its title, text, category.
export const editDiscussion = formRoute({
  handler: discussions.updateDiscussion,
  body: (form) => ({
    title: (form.get("title") ?? "").trim(),
    body: field(form, "body"),
    category: form.get("category") ?? "",
  }),
  back: (params) => `${discussionPath(params)}/edit`,
  done: (params) => discussionPath(params),
  maxBytes: MAX_DISCUSSION_FORM,
});

// POST /<owner>/<name>/discussions/<n>/state: closes or reopens it.
export const discussionState = formRoute({
  handler: discussions.updateDiscussion,
  body: (form) => ({ state: form.get("state") ?? "" }),
  back: (params) => discussionPath(params),
  done: (params) => discussionPath(params),
});

// POST /<owner>/<name>/discussions/<n>/lock: locks or unlocks it.
export const lockDiscussion = formRoute({
  handler: discussions.updateDiscussion,
  body: (form) => ({ locked: form.get("locked") === "1" }),
  back: (params) => discussionPath(params),
  done: (params) => discussionPath(params),
});

// POST /<owner>/<name>/discussions/<n>/comments: a comment, or a reply
// to `replyTo`.
export const addDiscussionComment = formRoute({
  handler: discussions.addDiscussionComment,
  body: (form) => {
    const replyTo = form.get("replyTo") ?? "";
    return {
      body: field(form, "body"),
      ...(replyTo === "" ? {} : { replyTo }),
    };
  },
  back: (params, form) => discussionPage(params, formPlace(form)),
  // To the page that shows it.
  done: (params, answer) => {
    const made = answer as { id?: unknown; at?: { after?: unknown } } | null;
    return discussionPage(params, made?.at, made?.id);
  },
});

// POST /<owner>/<name>/discussions/<n>/comments/<id>: edits a comment.
export const editDiscussionComment = formRoute({
  handler: discussions.editDiscussionComment,
  body: (form) => ({ body: field(form, "body") }),
  back: (params, form) => discussionPage(params, formPlace(form)),
  done: (params, _answer, form) =>
    discussionPage(params, formPlace(form), params["comment"]),
});

// POST /<owner>/<name>/discussions/<n>/comments/<id>/delete.
export const deleteDiscussionComment = formRoute({
  handler: discussions.deleteDiscussionComment,
  body: () => ({}),
  back: (params, form) => discussionPage(params, formPlace(form)),
  done: (params, _answer, form) =>
    discussionPage(params, formPlace(form), params["comment"]),
  refusal: (status) => (status === 409 ? "answer-delete" : undefined),
});

// POST /<owner>/<name>/discussions/<n>/answer: marks `comment` as the
// answer, or unmarks it when `comment` is empty.
export const discussionAnswer = formRoute({
  handler: async (context) => {
    const { comment } = (await context.request.clone().json()) as {
      comment: string | null;
    };
    return comment === null
      ? discussions.unmarkAnswer(context)
      : discussions.markAnswer(context);
  },
  body: (form) => {
    const comment = form.get("comment") ?? "";
    return { comment: comment === "" ? null : comment };
  },
  back: (params, form) => discussionPage(params, formPlace(form)),
  done: (params, _answer, form) =>
    discussionPage(
      params,
      formPlace(form),
      form?.get("comment") || form?.get("was"),
    ),
});

// POST /<owner>/<name>/discussions/<n>/upvote: on=1 upvotes, on=0 takes
// it back.
export const discussionUpvote = formRoute({
  handler: async (context) => {
    const { on } = (await context.request.clone().json()) as { on: boolean };
    return on
      ? discussions.addUpvote(context)
      : discussions.removeUpvote(context);
  },
  body: (form) => ({ on: form.get("on") === "1" }),
  back: (params) => discussionPath(params),
  done: (params) => discussionPath(params),
});

const milestoneExists = (status: number) =>
  status === 409 ? ("milestone-exists" as const) : undefined;

// POST /<owner>/<name>/milestones: create a milestone (writers).
export const createMilestone = formRoute({
  handler: milestones.createMilestone,
  body: (form) => ({
    title: (form.get("title") ?? "").trim(),
    description: field(form, "description"),
    dueOn: form.get("dueOn") ?? "",
  }),
  back: milestonesPath,
  done: (params) => `${milestonesPath(params)}?done=created`,
  refusal: milestoneExists,
});

// POST /<owner>/<name>/milestones/edit: change its title, due date and
// description: only what was changed from what the page showed, so a save
// does not put back what another writer changed meanwhile.
export const updateMilestone = formRoute({
  handler: withMilestone(milestones.updateMilestone, "PATCH"),
  body: (form) => {
    const title = (form.get("title") ?? "").trim();
    const dueOn = form.get("dueOn") ?? "";
    const description = field(form, "description");
    return {
      id: form.get("id") ?? "",
      ...(title !== (form.get("shownTitle") ?? "") ? { title } : {}),
      ...(dueOn !== (form.get("shownDueOn") ?? "")
        ? { dueOn: dueOn === "" ? null : dueOn }
        : {}),
      ...(description !== (form.get("shownDescription") ?? "")
        ? { description }
        : {}),
    };
  },
  back: milestonesPath,
  done: (params) => `${milestonesPath(params)}?done=saved`,
  refusal: milestoneExists,
});

// POST /<owner>/<name>/milestones/state: close or reopen it; back to the
// list it was on.
export const setMilestoneState = formRoute({
  handler: withMilestone(milestones.updateMilestone, "PATCH"),
  body: (form) => ({
    id: form.get("id") ?? "",
    state: form.get("state") === "open" ? "open" : "closed",
  }),
  back: milestonesPath,
  done: (params, answer) =>
    (answer as { state?: unknown } | null)?.state === "open"
      ? `${milestonesPath(params)}?state=closed&done=reopened`
      : `${milestonesPath(params)}?done=closed`,
});

// POST /<owner>/<name>/milestones/delete: delete it (writers); one
// already gone is what was asked.
export const deleteMilestone = formRoute({
  handler: withMilestone(milestones.deleteMilestone, "DELETE"),
  body: (form) => ({ id: form.get("id") ?? "" }),
  back: milestonesPath,
  done: (params) => `${milestonesPath(params)}?done=deleted`,
  refusal: (status, message) =>
    status === 404 && message === milestones.MILESTONE_NOT_FOUND
      ? "done"
      : undefined,
});

function projectsPath(params: RouteParams): string {
  return `${repoPath(params)}/projects`;
}

function projectPath(params: RouteParams, id?: unknown): string {
  return `${projectsPath(params)}/${String(id ?? params["project"] ?? "")}`;
}

// A board's form as the API's call: the project from the path, and the
// column or card the form names (hex ids) as path parameters too.
function onBoard(
  handler: ApiHandler,
  method: string,
  ...named: readonly ("column" | "card")[]
): ApiHandler {
  return (context) =>
    context.request.json().then((body) => {
      const rest = { ...(body as Record<string, unknown>) };
      const params: Record<string, string> = {
        ...context.params,
        id: context.params["project"] ?? "",
      };
      for (const name of named) {
        const id = rest[name];
        delete rest[name];
        if (typeof id !== "string" || !projects.PROJECT_ID.test(id))
          throw new HttpError(
            "not_found",
            name === "column"
              ? projects.COLUMN_NOT_FOUND
              : projects.CARD_NOT_FOUND,
          );
        params[name] = id;
      }
      return handler({
        ...context,
        params,
        request: new Request(context.url.toString(), {
          method,
          headers: {
            "content-type": "application/json",
            prefer: "return=minimal",
          },
          body: JSON.stringify(rest),
        }),
      });
    });
}

// A board's refusals, named for its page. A board deleted meanwhile
// comes back as "missing": its page then says it is not found, with the
// link to all projects.
const boardRefusal = (status: number, message: string) =>
  status === 404 && message === projects.PROJECT_NOT_FOUND
    ? ("missing" as const)
    : status === 409 && message === projects.ON_BOARD
      ? ("on-board" as const)
      : status === 404 && message.startsWith("there is no ")
        ? ("no-card-target" as const)
        : status === 422 && message === projects.LAST_COLUMN
          ? ("last-column" as const)
          : undefined;

function position(form: URLSearchParams): number | undefined {
  const value = form.get("position");
  return value !== null && /^(0|[1-9][0-9]{0,3})$/.test(value)
    ? Number(value)
    : undefined;
}

// POST /<owner>/<name>/projects: create a board (writers), then open it.
export const createProject = formRoute({
  handler: projects.createProject,
  body: (form) => ({
    title: (form.get("title") ?? "").trim(),
    description: (form.get("description") ?? "").trim(),
  }),
  back: projectsPath,
  done: (params, answer) =>
    `${projectPath(params, (answer as { id?: unknown } | null)?.id)}?done=created`,
});

// POST /<owner>/<name>/projects/<id>/edit: its title and description,
// only what was changed from what the page showed.
export const updateProject = formRoute({
  handler: onBoard(projects.updateProject, "PATCH"),
  body: (form) => {
    const title = (form.get("title") ?? "").trim();
    const description = (form.get("description") ?? "").trim();
    return {
      ...(title !== (form.get("shownTitle") ?? "") ? { title } : {}),
      ...(description !== (form.get("shownDescription") ?? "")
        ? { description }
        : {}),
    };
  },
  back: (params) => projectPath(params),
  done: (params) => `${projectPath(params)}?done=saved`,
  refusal: boardRefusal,
});

// POST /<owner>/<name>/projects/<id>/state: close or reopen it.
export const setProjectState = formRoute({
  handler: onBoard(projects.updateProject, "PATCH"),
  body: (form) => ({
    state: form.get("state") === "open" ? "open" : "closed",
  }),
  back: (params) => projectPath(params),
  done: (params, answer) =>
    `${projectPath(params)}?done=${(answer as { state?: unknown } | null)?.state === "open" ? "reopened" : "closed"}`,
  refusal: boardRefusal,
});

// POST /<owner>/<name>/projects/<id>/delete: delete it; one already gone
// is what was asked.
export const deleteProject = formRoute({
  handler: onBoard(projects.deleteProject, "DELETE"),
  body: () => ({}),
  back: (params) => projectPath(params),
  done: (params) => `${projectsPath(params)}?done=deleted`,
  refusal: (status, message) =>
    status === 404 && message === projects.PROJECT_NOT_FOUND
      ? "done"
      : undefined,
});

// POST /<owner>/<name>/projects/<id>/columns: add a column at the end.
export const addProjectColumn = formRoute({
  handler: onBoard(projects.addColumn, "POST"),
  body: (form) => ({ name: (form.get("name") ?? "").trim() }),
  back: (params) => projectPath(params),
  done: (params) => projectPath(params),
  refusal: boardRefusal,
});

// POST /<owner>/<name>/projects/<id>/columns/edit: rename a column and,
// with a position, move it.
export const updateProjectColumn = formRoute({
  handler: onBoard(projects.updateColumn, "PATCH", "column"),
  body: (form) => {
    const name = form.get("name");
    const at = position(form);
    return {
      column: form.get("column") ?? "",
      ...(name !== null ? { name: name.trim() } : {}),
      ...(at !== undefined ? { position: at } : {}),
    };
  },
  back: (params) => projectPath(params),
  done: (params) => projectPath(params),
  refusal: boardRefusal,
});

// POST /<owner>/<name>/projects/<id>/columns/delete: a column and its
// cards.
export const deleteProjectColumn = formRoute({
  handler: onBoard(projects.deleteColumn, "DELETE", "column"),
  body: (form) => ({ column: form.get("column") ?? "" }),
  back: (params) => projectPath(params),
  done: (params) => projectPath(params),
  refusal: (status, message) =>
    status === 404 && message === projects.COLUMN_NOT_FOUND
      ? "done"
      : boardRefusal(status, message),
});

// POST /<owner>/<name>/projects/<id>/cards: add an issue, a pull request
// (by number, "#12" too) or a note to a column.
export const addProjectCard = formRoute({
  handler: onBoard(projects.addCard, "POST"),
  body: (form) => {
    const kind = form.get("kind");
    const column = form.get("column") ?? "";
    if (kind === "note") return { column, note: field(form, "note") };
    const number = (form.get("number") ?? "").trim().replace(/^#/, "");
    return { column, [kind === "pull" ? "pull" : "issue"]: number };
  },
  back: (params) => projectPath(params),
  done: (params) => projectPath(params),
  refusal: boardRefusal,
});

// POST /<owner>/<name>/projects/<id>/cards/move: to a column and a place
// in it.
export const moveProjectCard = formRoute({
  handler: onBoard(projects.updateCard, "PATCH", "card"),
  body: (form) => {
    const at = position(form);
    const column = form.get("column");
    return {
      card: form.get("card") ?? "",
      ...(column !== null && column !== "" ? { column } : {}),
      ...(at !== undefined ? { position: at } : {}),
    };
  },
  back: (params) => projectPath(params),
  done: (params) => projectPath(params),
  refusal: boardRefusal,
});

// POST /<owner>/<name>/projects/<id>/cards/edit: a note's text.
export const editProjectCard = formRoute({
  handler: onBoard(projects.updateCard, "PATCH", "card"),
  body: (form) => ({
    card: form.get("card") ?? "",
    note: field(form, "note"),
  }),
  back: (params) => projectPath(params),
  done: (params) => projectPath(params),
  refusal: boardRefusal,
});

// POST /<owner>/<name>/projects/<id>/cards/delete: one already gone is
// what was asked.
export const deleteProjectCard = formRoute({
  handler: onBoard(projects.deleteCard, "DELETE", "card"),
  body: (form) => ({ card: form.get("card") ?? "" }),
  back: (params) => projectPath(params),
  done: (params) => projectPath(params),
  refusal: (status, message) =>
    status === 404 && message === projects.CARD_NOT_FOUND
      ? "done"
      : boardRefusal(status, message),
});

function pullPath(params: RouteParams): string {
  return `${repoPath(params)}/pulls/${params["number"] ?? ""}`;
}

// POST /<owner>/<name>/pulls/<number>/reviews: review it (comment,
// approve or request changes, from the button pressed).
export const reviewPull = formRoute({
  handler: reviews.createReview,
  // The head commit the page showed, so a push since then is not
  // approved unseen (the API answers 409: conflict).
  body: (form) => {
    const commit = form.get("commit");
    return {
      verdict: form.get("verdict") ?? "comment",
      body: field(form, "body"),
      ...(commit !== null && commit !== "" ? { commit } : {}),
    };
  },
  back: pullPath,
  done: pullPath,
});

// POST /<owner>/<name>/pulls/<number>/merge: merge it at the head commit
// the page showed, so a push since then is not merged unseen.
export const mergePull = formRoute({
  handler: pulls.mergePull,
  body: (form) => ({
    method: form.get("method") ?? "merge",
    sha: form.get("sha") ?? "",
    deleteHeadBranch: form.get("deleteHeadBranch") === "on",
  }),
  back: pullPath,
  // Said when asked to delete the branch and it could not be.
  done: (params, answer) =>
    (answer as { headBranchDeleted?: unknown } | null)?.headBranchDeleted ===
    false
      ? withError(pullPath(params), "branch-kept")
      : pullPath(params),
  // A head already in its base was merged outside ore: the pull request
  // is now merged, which is what was asked (mergePull's message).
  refusal: (status, message) =>
    status !== 409
      ? undefined
      : / is now merged$/.test(message)
        ? "done"
        : "cannot-merge",
});

// POST /<owner>/<name>/pulls/<number>/update-branch: merge the base into
// the head the page showed.
export const updateBranch = formRoute({
  handler: pulls.updateBranch,
  body: (form) => ({ ...(form.get("sha") ? { sha: form.get("sha") } : {}) }),
  back: pullPath,
  done: pullPath,
  refusal: (status) => (status === 409 ? "update-conflict" : undefined),
});

// POST /<owner>/<name>/pulls/<number>/preview: test the merge. Files
// changed on both branches, or a pipeline that runs nothing, are recorded
// on the preview the page then shows.
export const startPreview = formRoute({
  handler: preview.startPreview,
  body: () => ({}),
  back: pullPath,
  done: pullPath,
  // Answered, not thrown: the preview recorded it. A thrown 409 or 422
  // (a race, a branch gone) is the error it is.
  refusal: (status, message) =>
    message === "" && (status === 409 || status === 422) ? "done" : undefined,
});

// POST /<owner>/<name>/pulls/<number>/auto-merge: merge on its own once
// nothing blocks it (the merge form's "Merge when ready").
export const enableAutoMerge = formRoute({
  handler: automerge.enableAutoMerge,
  body: (form) => ({
    method: form.get("method") ?? "merge",
    // The head the page showed: a push since is not agreed to.
    ...(form.get("sha") ? { sha: form.get("sha") } : {}),
    deleteHeadBranch: form.get("deleteHeadBranch") === "on",
  }),
  back: pullPath,
  done: pullPath,
});

// POST /<owner>/<name>/pulls/<number>/auto-merge/disable: turn it off.
export const disableAutoMerge = formRoute({
  handler: automerge.disableAutoMerge,
  body: () => ({}),
  back: pullPath,
  done: pullPath,
});

// POST /<owner>/<name>/pulls/<number>/state: close or reopen it.
export const setPullState = formRoute({
  handler: pulls.updatePull,
  body: (form) => ({ state: form.get("state") }),
  back: pullPath,
  done: pullPath,
});

// POST /<owner>/<name>/pulls/<number>/reviewers: the users and teams
// (`org/team`) asked to review it, separated by spaces or commas (an
// empty field asks no one). A team is named by its slug when its
// organisation owns the repository; another's stays as written, and the
// API refuses it.
export const setPullReviewers = formRoute({
  handler: pulls.updatePull,
  body: (form, params) => {
    const names = (form.get("reviewers") ?? "")
      .split(/[\s,]+/)
      .map((name) => name.replace(/^@/, ""))
      .filter((name) => name !== "");
    const owner = `${(params["owner"] ?? "").toLowerCase()}/`;
    return {
      reviewers: names.filter((name) => !name.includes("/")),
      teamReviewers: names
        .filter((name) => name.includes("/"))
        .map((name) =>
          name.toLowerCase().startsWith(owner)
            ? name.slice(owner.length)
            : name,
        ),
    };
  },
  back: pullPath,
  done: pullPath,
});

// POST /<owner>/<name>/pulls/<number>/draft: mark it ready for review
// (draft=false) or turn it back into a draft (draft=true).
export const setPullDraft = formRoute({
  handler: pulls.updatePull,
  body: (form) => ({ draft: form.get("draft") === "true" }),
  back: pullPath,
  done: pullPath,
});

// POST /<owner>/<name>/pulls/<number>/threads/<thread>/comments: reply.
export const replyToThread = formRoute({
  handler: reviews.addComment,
  body: (form) => ({ body: field(form, "body") }),
  back: pullPath,
  done: (params) => `${pullPath(params)}#thread-${params["thread"] ?? ""}`,
});

// POST /<owner>/<name>/pulls/<number>/threads/<thread>/resolve: resolve
// or reopen it.
export const resolveThread = formRoute({
  handler: reviews.updateThread,
  // Anything but true or false goes to the API as it is, to be refused.
  body: (form) => {
    const resolved = form.get("resolved");
    return {
      resolved:
        resolved === "true" ? true : resolved === "false" ? false : resolved,
    };
  },
  back: pullPath,
  done: (params) => `${pullPath(params)}#thread-${params["thread"] ?? ""}`,
});

// POST /new: create a repository (under the signed-in user unless an
// owner is named); the API decides who may create where.
export const createRepo = formRoute({
  handler: handlers.createRepo,
  body: (form) => {
    // Owners' names are lower case.
    const owner = (form.get("owner") ?? "").trim().toLowerCase();
    return {
      name: form.get("name") ?? "",
      description: field(form, "description"),
      visibility: form.get("visibility") ?? "private",
      ...(owner !== "" ? { owner } : {}),
    };
  },
  back: () => "/",
  done: (_params, answer) => {
    const created = answer as { owner?: unknown; name?: unknown } | null;
    return typeof created?.owner === "string" &&
      typeof created.name === "string"
      ? `/${encodeURIComponent(created.owner)}/${encodeURIComponent(created.name)}`
      : "/";
  },
});

// POST /new/import: import a public https git repository (admin-scoped
// sessions). An import may still be running when the page opens; the
// repository's page says so until it is done.
export const importRepo = formRoute({
  // An import that failed once started leaves its record, which holds
  // the name: its page says why and offers to delete it, so go there.
  handler: async (context) => {
    const body = (await context.request.clone().json()) as {
      owner?: string;
      name: string;
    };
    try {
      return await handlers.importRepo(context);
    } catch (error) {
      if (
        isHttpError(error) &&
        error.status === 502 &&
        error.message.startsWith("import failed")
      )
        return json({
          owner: body.owner ?? context.principal?.user.login ?? "",
          name: body.name,
        });
      throw error;
    }
  },
  body: (form) => {
    const owner = (form.get("owner") ?? "").trim().toLowerCase();
    const branch = (form.get("branch") ?? "").trim();
    return {
      name: (form.get("name") ?? "").trim(),
      description: field(form, "description"),
      visibility: form.get("visibility") ?? "private",
      ...(owner !== "" ? { owner } : {}),
      source: {
        url: (form.get("url") ?? "").trim(),
        ...(branch !== "" ? { branch } : {}),
      },
      ...(form.get("github") === "1" ? { github: githubTokenField(form) } : {}),
    };
  },
  back: () => "/",
  done: (_params, answer) => {
    const created = answer as {
      owner?: unknown;
      name?: unknown;
      githubImport?: { error?: unknown };
    } | null;
    if (typeof created?.owner !== "string" || typeof created.name !== "string")
      return "/";
    const path = `/${encodeURIComponent(created.owner)}/${encodeURIComponent(created.name)}`;
    // The repository was made but its issues are not coming: its import
    // page says why and starts them again.
    const refused = created.githubImport?.error;
    return typeof refused === "string"
      ? `${path}/settings/import?error=${
          refused.includes("already running on this site")
            ? "github-busy"
            : "github-not-started"
        }`
      : path;
  },
  // The source's own problems (private, unreachable, not git, too large,
  // not https) say so, and a bad branch its own.
  refusal: (status, message) =>
    status === 422 && message.startsWith("source.branch")
      ? "import-branch"
      : status === 422 && /^(the source|source\.)/.test(message)
        ? "import-refused"
        : status === 422 && message.startsWith("issues and pull requests")
          ? "github-source"
          : githubRefusal(status, message),
});

// POST /:owner/:name/fork: fork a repository the session can read (an
// admin-scoped session, as for creating one). Like an import, the copy
// may still be running when the new repository's page opens.
export const forkRepo = formRoute({
  // A fork that failed once started leaves its record, which holds the
  // name: its page says why and offers to delete it, so go there.
  handler: async (context) => {
    const body = (await context.request.clone().json()) as {
      owner?: string;
      name?: string;
    };
    try {
      return await handlers.forkRepo(context);
    } catch (error) {
      if (
        isHttpError(error) &&
        error.status === 502 &&
        error.message.startsWith("fork failed")
      )
        return json({
          owner: body.owner ?? context.principal?.user.login ?? "",
          name: body.name ?? context.params["name"] ?? "",
        });
      throw error;
    }
  },
  body: (form) => {
    const owner = (form.get("owner") ?? "").trim().toLowerCase();
    const name = (form.get("name") ?? "").trim();
    return {
      ...(owner !== "" ? { owner } : {}),
      ...(name !== "" ? { name } : {}),
      description: field(form, "description"),
      visibility: form.get("visibility") ?? "private",
      defaultBranchOnly: form.get("defaultBranchOnly") === "1",
    };
  },
  back: (params) => `${repoPath(params)}/fork`,
  done: (_params, answer) => {
    const created = answer as { owner?: unknown; name?: unknown } | null;
    return typeof created?.owner === "string" &&
      typeof created.name === "string"
      ? `/${encodeURIComponent(created.owner)}/${encodeURIComponent(created.name)}`
      : "/";
  },
  refusal: (status, message) =>
    status === 409 && message.startsWith("the source is already being forked")
      ? "fork-busy"
      : status === 409 && / already exists$/.test(message)
        ? "repo-exists"
        : status === 422 && message.startsWith("a fork of a private")
          ? "fork-private"
          : undefined,
});

// POST /:owner/:name/generate: a new repository from a template, then
// its page.
export const generateRepo = formRoute({
  handler: generate.generateRepo,
  body: (form) => {
    const owner = (form.get("owner") ?? "").trim().toLowerCase();
    return {
      ...(owner !== "" ? { owner } : {}),
      name: (form.get("name") ?? "").trim(),
      description: field(form, "description"),
      visibility: form.get("visibility") ?? "private",
    };
  },
  back: (params) => `${repoPath(params)}/generate`,
  done: (_params, answer) => {
    const created = answer as { owner?: unknown; name?: unknown } | null;
    return typeof created?.owner === "string" &&
      typeof created.name === "string"
      ? `/${encodeURIComponent(created.owner)}/${encodeURIComponent(created.name)}`
      : "/";
  },
  refusal: (status, message) =>
    status === 409 && / already exists$/.test(message)
      ? "repo-exists"
      : status === 422 && message.startsWith("the template is too large")
        ? "template-too-large"
        : status === 422 && message.startsWith("the template has no files")
          ? "template-empty"
          : status === 422 && message.startsWith("a repository generated")
            ? "template-private"
            : undefined,
});

// POST /:owner/:name/star and /unstar: from the repository's page, back
// to it.
function starForm(handler: ApiHandler) {
  return formRoute({
    handler,
    body: () => ({}),
    back: repoPath,
    done: repoPath,
  });
}

export const starRepo = starForm(stars.starRepo);
export const unstarRepo = starForm(stars.unstarRepo);

// POST /<owner>/<name>/watch and /unwatch.
export const watchRepo = starForm(notifications.watchRepo);
export const unwatchRepo = starForm(notifications.unwatchRepo);

// POST /settings/notifications/read: marks the thread named by `id` read,
// or every thread without one.
export const markNotificationsRead = formRoute({
  handler: notifications.markNotificationsRead,
  body: (form) => {
    const id = form.get("id");
    return id === null || id === "" ? {} : { ids: [id] };
  },
  back: () => "/settings/notifications",
  done: () => "/settings/notifications",
});

function escapeHtml(text: string): string {
  return text.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ] as string,
  );
}

// A new token's secret goes from the form's POST to the page that shows
// it in a cookie, so reloading that page cannot post the form again and
// mint a second token. The cookie is sealed to the session (AES-GCM, a
// key derived from PAT_PEPPER, the session id as additional data), lives
// five minutes, is sent only to /settings/new-token and is cleared by
// the first view.
export const NEW_TOKEN_PATH = "/settings/new-token";
const NEW_TOKEN_COOKIE = "ore_new_token";
const NEW_TOKEN_SECONDS = 300;
const encoder = new TextEncoder();

async function flashKey(pepper: string): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    "raw",
    encoder.encode(pepper),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: encoder.encode("ore new token v1"),
      info: encoder.encode("flash"),
    },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

function toBase64Url(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array {
  const plain = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(plain, (c) => c.charCodeAt(0));
}

// Over https a "__Host-" cookie, which no other host of the domain (a
// static site's, src/sites/serve.ts) can set or shadow; that prefix
// requires Path=/, and the cookie lives only minutes and is sealed to the
// session either way. Over plain http (local development) it keeps to
// its page.
function flashName(url: URL, name: string): string {
  return url.protocol === "https:" ? `__Host-${name}` : name;
}

function flashScope(url: URL, path: string): string {
  return url.protocol === "https:" ? "Path=/" : `Path=${path}`;
}

function flashCookie(url: URL, value: string, maxAge: number): string {
  const secure = url.protocol === "https:" ? "; Secure" : "";
  return `${flashName(url, NEW_TOKEN_COOKIE)}=${value}; ${flashScope(url, NEW_TOKEN_PATH)}; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}

// A sealed "minted" secret that is an invitation link, not a token.
const INVITE_SCOPE = "invitation";
// One that is another user's token, from restoring them: "restored:<login>".
const RESTORED_SCOPE = "restored:";

interface Minted {
  readonly token: string;
  readonly scope: string;
  readonly expiresAt: string | null;
}

async function sealMinted(
  pepper: string,
  sessionId: string,
  minted: Minted,
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(sessionId) },
    await flashKey(pepper),
    encoder.encode(JSON.stringify(minted)),
  );
  return `${toBase64Url(iv)}.${toBase64Url(new Uint8Array(data))}`;
}

async function openMinted(
  pepper: string,
  sessionId: string,
  value: string,
): Promise<Minted | null> {
  const [iv, data] = value.split(".");
  if (iv === undefined || data === undefined) return null;
  try {
    const plain = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: fromBase64Url(iv),
        additionalData: encoder.encode(sessionId),
      },
      await flashKey(pepper),
      fromBase64Url(data),
    );
    const parsed = JSON.parse(new TextDecoder().decode(plain)) as Minted;
    return typeof parsed.token === "string" ? parsed : null;
  } catch {
    return null;
  }
}

function tokenPage(
  body: string,
  cookie: string,
  title = "New token",
): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${title}</title>
<link rel="icon" href="/ui/logo.svg" type="image/svg+xml">
<link rel="stylesheet" href="${assetPath("style.css")}">
</head>
<body>
<main><section class="narrow">
<h1>${title}</h1>
${body}
<p><a href="/settings">Back to settings</a></p>
</section></main>
</body>
</html>
`;
  const headers = pageHeaders({ "referrer-policy": "no-referrer" });
  headers.set("set-cookie", cookie);
  return new Response(html, { status: 200, headers });
}

// The cookie that carries a new token to /settings/new-token, sealed to
// the session `sessionId` (used by joining, src/api/invites.ts).
export async function newTokenFlash(
  url: URL,
  pepper: string,
  sessionId: string,
  minted: Minted,
): Promise<string> {
  return flashCookie(
    url,
    await sealMinted(pepper, sessionId, minted),
    NEW_TOKEN_SECONDS,
  );
}

// GET /settings/new-token: the new token, once. After joining
// (?welcome=1) it greets the new user and says what the token is for.
export const showNewToken: ApiHandler = async (context) => {
  const cleared = flashCookie(context.url, "", 0);
  const found = await sessionAndOwner(
    context.request,
    context.catalog,
    context.env.PAT_PEPPER,
  );
  if (found === null) {
    const response = redirect(`/login?next=${encodeURIComponent("/settings")}`);
    response.headers.set("set-cookie", cleared);
    return response;
  }
  const value = readCookie(
    context.request,
    flashName(context.url, NEW_TOKEN_COOKIE),
  );
  const minted =
    value === null
      ? null
      : await openMinted(context.env.PAT_PEPPER, found.sessionId, value);
  if (minted === null)
    return tokenPage(
      `<p>This token was already shown, and ore does not show it again. If you did not copy it, revoke it in settings and create another.</p>`,
      cleared,
    );
  if (minted.scope === INVITE_SCOPE)
    return tokenPage(
      `<p>Send this link to the person you are inviting. It makes one account${
        minted.expiresAt === null
          ? ""
          : `, until ${escapeHtml(minted.expiresAt.slice(0, 10))}`
      }. ore shows it only this once: copy it now.</p>
<p><input class="token" readonly aria-label="Invitation link" value="${escapeHtml(minted.token)}"></p>
<p class="muted">The code after # never reaches a server log. Revoke the invitation in settings if it goes astray.</p>`,
      cleared,
      "Invitation link",
    );
  if (minted.scope.startsWith(RESTORED_SCOPE)) {
    const login = minted.scope.slice(RESTORED_SCOPE.length);
    return tokenPage(
      `<p>${escapeHtml(login)} is restored. This admin-scoped token is their way back in: send it to them over a channel you trust. It works ${
        minted.expiresAt === null
          ? "until revoked"
          : `until ${escapeHtml(minted.expiresAt.slice(0, 10))}`
      }; they should make their own tokens and revoke it.</p>
<p><input class="token" readonly aria-label="Token for ${escapeHtml(login)}" value="${escapeHtml(minted.token)}"></p>
<p class="muted">ore shows it only this once.</p>`,
      cleared,
      `Token for ${escapeHtml(login)}`,
    );
  }
  const expires =
    minted.expiresAt === null
      ? "does not expire"
      : `expires ${minted.expiresAt.slice(0, 10)}`;
  const welcome = context.url.searchParams.get("welcome") === "1";
  return tokenPage(
    `${
      welcome
        ? `<p>Your account is ready. This is your first token: git uses it as the password over HTTPS, and the API takes it as a bearer token. In settings you can add a passkey to sign in without it, and an SSH key for git over SSH.</p>\n`
        : ""
    }<p>Copy it now: ore shows it only this once.</p>
<p><input class="token" readonly aria-label="Token" value="${escapeHtml(minted.token)}"></p>
<p class="muted">Scope ${escapeHtml(minted.scope)}; ${escapeHtml(expires)}.</p>`,
    cleared,
    welcome ? "Welcome to ore" : "New token",
  );
};

// POST /settings/tokens: create a token (an admin-scoped session only, as
// in the API), then show it once at /settings/new-token.
export const createToken = formRoute({
  handler: handlers.createToken,
  body: (form) => {
    const days = form.get("expiresInDays") ?? "";
    const hours = form.get("expiresInHours") ?? "";
    const repositories = (form.get("repositories") ?? "")
      .split(/[\s,]+/)
      .filter((name) => name !== "");
    const actions = form.getAll("actions");
    return {
      label: field(form, "label"),
      scope: form.get("scope") ?? "",
      // Digits only; anything else goes as it is, to be refused.
      ...(days === ""
        ? {}
        : { expiresInDays: /^[0-9]{1,6}$/.test(days) ? Number(days) : days }),
      ...(hours === ""
        ? {}
        : {
            expiresInHours: /^[0-9]{1,6}$/.test(hours) ? Number(hours) : hours,
          }),
      ...(repositories.length > 0 ? { repositories } : {}),
      ...(actions.length > 0 ? { actions } : {}),
    };
  },
  back: () => "/settings",
  done: () => NEW_TOKEN_PATH,
  respond: async (answer, context, sessionId) => {
    const minted = answer as {
      token?: unknown;
      scope?: unknown;
      expiresAt?: unknown;
    } | null;
    const sealed = await sealMinted(context.env.PAT_PEPPER, sessionId, {
      token: typeof minted?.token === "string" ? minted.token : "",
      scope: typeof minted?.scope === "string" ? minted.scope : "",
      expiresAt:
        typeof minted?.expiresAt === "string" ? minted.expiresAt : null,
    });
    return redirect(
      NEW_TOKEN_PATH,
      flashCookie(context.url, sealed, NEW_TOKEN_SECONDS),
    );
  },
});

// POST /settings/invitations: a site administrator makes an invitation,
// whose link shows once at /settings/new-token, as a new token does.
export const createInvite = formRoute({
  // Called late: src/api/invites.ts imports this module too.
  handler: (context) => invites.createInvite(context),
  body: (form) => {
    const org = (form.get("org") ?? "").trim().toLowerCase();
    const days = form.get("expiresInDays") ?? "";
    return {
      note: (form.get("note") ?? "").trim(),
      ...(org === "" ? {} : { org, role: form.get("role") ?? "member" }),
      ...(days === ""
        ? {}
        : { expiresInDays: /^[0-9]{1,6}$/.test(days) ? Number(days) : days }),
    };
  },
  back: () => "/settings",
  done: () => NEW_TOKEN_PATH,
  respond: async (answer, context, sessionId) => {
    const made = answer as {
      url?: unknown;
      invite?: { expiresAt?: unknown };
    } | null;
    const sealed = await sealMinted(context.env.PAT_PEPPER, sessionId, {
      token: typeof made?.url === "string" ? made.url : "",
      scope: INVITE_SCOPE,
      expiresAt:
        typeof made?.invite?.expiresAt === "string"
          ? made.invite.expiresAt
          : null,
    });
    return redirect(
      NEW_TOKEN_PATH,
      flashCookie(context.url, sealed, NEW_TOKEN_SECONDS),
    );
  },
});

// POST /settings/invitations/:token/revoke (the invitation's id).
export const revokeInvite = formRoute({
  handler: (context) =>
    invites.revokeInvite({
      ...context,
      params: { ...context.params, id: context.params["token"] ?? "" },
    }),
  body: () => ({}),
  back: () => "/settings",
  done: () => "/settings?done=invite-revoked",
});

// POST /settings/agents/:login/quotas: an agent's owner (or a site
// administrator) sets its quotas (src/api/agents.ts); an empty field
// turns that quota off.
export const setAgentQuotas = formRoute({
  handler: agents.setQuotas,
  body: (form) =>
    Object.fromEntries(
      AGENT_QUOTAS.filter((quota) => form.has(quota)).map((quota) => {
        const raw = (form.get(quota) ?? "").trim();
        return [
          quota,
          raw === "" ? null : /^[0-9]{1,6}$/.test(raw) ? Number(raw) : raw,
        ];
      }),
    ),
  back: (params) =>
    `/settings/agents/${encodeURIComponent(params["login"] ?? "")}`,
  done: (params) =>
    `/settings/agents/${encodeURIComponent(params["login"] ?? "")}?done=quotas`,
});

// The admin page (src/api/admin.ts), /settings/admin.
export const setSiteAdmin = formRoute({
  handler: admin.updateAdminUser,
  body: (form) => ({ siteAdmin: form.get("siteAdmin") === "true" }),
  back: () => "/settings/admin",
  done: () => "/settings/admin?done=site-admin",
});

export const suspendUser = formRoute({
  handler: admin.suspendUser,
  body: () => ({}),
  back: () => "/settings/admin",
  done: () => "/settings/admin?done=suspended",
});

// Restoring answers a new token for the user, shown once to the
// administrator to hand over.
export const restoreUser = formRoute({
  handler: admin.restoreUser,
  body: () => ({}),
  back: () => "/settings/admin",
  done: () => NEW_TOKEN_PATH,
  respond: async (answer, context, sessionId) => {
    const restored = answer as {
      token?: unknown;
      expiresAt?: unknown;
      user?: { login?: unknown };
    } | null;
    const login =
      typeof restored?.user?.login === "string" ? restored.user.login : "";
    const sealed = await sealMinted(context.env.PAT_PEPPER, sessionId, {
      token: typeof restored?.token === "string" ? restored.token : "",
      scope: `${RESTORED_SCOPE}${login}`,
      expiresAt:
        typeof restored?.expiresAt === "string" ? restored.expiresAt : null,
    });
    return redirect(
      NEW_TOKEN_PATH,
      flashCookie(context.url, sealed, NEW_TOKEN_SECONDS),
    );
  },
});

// Email (src/api/email.ts), on /settings.
const emailRefusal = (
  status: number,
  message: string,
): FormError | undefined =>
  status === 429
    ? "email-wait"
    : status === 502
      ? "email-failed"
      : status === 409 && /not set up/.test(message)
        ? "email-off"
        : status === 409 && /no code is waiting/.test(message)
          ? "email-none"
          : undefined;

// POST /settings/email: send a code to an address.
export const setEmail = formRoute({
  handler: email.setEmail,
  body: (form) => ({ address: (form.get("address") ?? "").trim() }),
  back: () => "/settings",
  done: () => "/settings?done=email-sent",
  refusal: (status, message) =>
    status === 422 ? "email-invalid" : emailRefusal(status, message),
});

// POST /settings/email/verify: enter the code.
export const verifyEmail = formRoute({
  handler: email.verifyEmail,
  body: (form) => ({ code: (form.get("code") ?? "").replace(/\s/g, "") }),
  back: () => "/settings",
  done: () => "/settings?done=email-verified",
  refusal: (status, message) =>
    status === 422 ? "email-code" : emailRefusal(status, message),
});

// POST /settings/email/notify: what to send.
export const setEmailNotify = formRoute({
  handler: email.setEmailNotify,
  body: (form) => ({ notify: form.get("notify") ?? "" }),
  back: () => "/settings",
  done: () => "/settings?done=email-notify",
});

// POST /settings/email/delete: forget the address.
export const deleteEmail = formRoute({
  handler: email.deleteEmail,
  body: () => ({}),
  back: () => "/settings",
  done: () => "/settings?done=email-deleted",
});

// POST /settings/keys: add an SSH key.
export const addSshKey = formRoute({
  handler: sshkeys.addSshKey,
  body: (form) => ({
    key: form.get("key") ?? "",
    title: (form.get("title") ?? "").trim(),
  }),
  back: () => "/settings",
  done: () => "/settings?done=key-added",
  refusal: (status, message) =>
    status === 422 && !/title/.test(message)
      ? "key-invalid"
      : status === 409 && /already in use/.test(message)
        ? "key-taken"
        : status === 409 && /as many/.test(message)
          ? "too-many-keys"
          : undefined,
});

// POST /settings/keys/:key/delete
export const deleteSshKey = formRoute({
  handler: (context) =>
    sshkeys.deleteSshKey({
      ...context,
      params: { ...context.params, id: context.params["key"] ?? "" },
    }),
  body: () => ({}),
  back: () => "/settings",
  done: () => "/settings?done=key-deleted",
});

// Passkeys and two-factor sign-in (src/api/passkeys.ts), on /settings.
// The page's script fills `credential` from navigator.credentials.create.
export const addPasskey = formRoute({
  handler: passkeys.addPasskey,
  body: (form) => ({
    name: form.get("name") ?? "",
    credential: form.get("credential") ?? "",
  }),
  back: () => "/settings",
  done: () => "/settings?done=passkey-added",
  refusal: (status, message) =>
    status === 422 && !/^name/.test(message)
      ? "passkey-invalid"
      : status === 409 && /already in use/.test(message)
        ? "passkey-taken"
        : status === 409 && /as many/.test(message)
          ? "too-many-passkeys"
          : undefined,
  maxBytes: 32 * 1024,
});

// Authenticator apps and recovery codes (src/api/totp.ts). New recovery
// codes are shown once, at RECOVERY_PATH, sealed to the session in a
// cookie as a new token is.
export const RECOVERY_PATH = "/settings/recovery-codes";
const RECOVERY_COOKIE = "ore_recovery";

function recoveryCookie(url: URL, value: string, maxAge: number): string {
  const secure = url.protocol === "https:" ? "; Secure" : "";
  return `${flashName(url, RECOVERY_COOKIE)}=${value}; ${flashScope(url, RECOVERY_PATH)}; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}

async function sealCodes(
  pepper: string,
  sessionId: string,
  codes: readonly string[],
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: encoder.encode(`recovery\n${sessionId}`),
    },
    await flashKey(pepper),
    encoder.encode(JSON.stringify(codes)),
  );
  return `${toBase64Url(iv)}.${toBase64Url(new Uint8Array(data))}`;
}

async function openCodes(
  pepper: string,
  sessionId: string,
  value: string,
): Promise<string[] | null> {
  const [iv, data] = value.split(".");
  if (iv === undefined || data === undefined) return null;
  try {
    const plain = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: fromBase64Url(iv),
        additionalData: encoder.encode(`recovery\n${sessionId}`),
      },
      await flashKey(pepper),
      fromBase64Url(data),
    );
    const parsed: unknown = JSON.parse(new TextDecoder().decode(plain));
    return Array.isArray(parsed) &&
      parsed.every((code) => typeof code === "string")
      ? (parsed as string[])
      : null;
  } catch {
    return null;
  }
}

// Answers a form that made recovery codes: to the page that shows them,
// or to `done` when there were none to show.
function showCodes(done: string) {
  return async (answer: unknown, context: ApiContext, sessionId: string) => {
    const codes = (answer as { recoveryCodes?: unknown } | null)?.recoveryCodes;
    if (!Array.isArray(codes) || codes.length === 0) return redirect(done);
    const sealed = await sealCodes(
      context.env.PAT_PEPPER,
      sessionId,
      codes.map(String),
    );
    return redirect(
      RECOVERY_PATH,
      recoveryCookie(context.url, sealed, NEW_TOKEN_SECONDS),
    );
  };
}

// GET /settings/recovery-codes: new recovery codes, once.
export const showRecoveryCodes: ApiHandler = async (context) => {
  const cleared = recoveryCookie(context.url, "", 0);
  const found = await sessionAndOwner(
    context.request,
    context.catalog,
    context.env.PAT_PEPPER,
  );
  if (found === null) {
    const response = redirect(`/login?next=${encodeURIComponent("/settings")}`);
    response.headers.set("set-cookie", cleared);
    return response;
  }
  const value = readCookie(
    context.request,
    flashName(context.url, RECOVERY_COOKIE),
  );
  const codes =
    value === null
      ? null
      : await openCodes(context.env.PAT_PEPPER, found.sessionId, value);
  if (codes === null)
    return tokenPage(
      `<p>These codes were already shown, and ore does not show them again. If you did not save them, make new ones in settings.</p>`,
      cleared,
      "Recovery codes",
    );
  return tokenPage(
    `<p>Save these somewhere safe now: ore shows them only this once. Each signs you in once when your passkeys and authenticator app are out of reach.</p>
<ul class="recovery-codes" aria-label="Recovery codes">${codes.map((code) => `<li><code>${escapeHtml(code)}</code></li>`).join("")}</ul>
<p class="muted">Click the codes to select them all. Making new codes ends these.</p>`,
    cleared,
    "Recovery codes",
  );
};

// POST /settings/totp: set up an authenticator app with the code it shows.
export const addTotp = formRoute({
  handler: totp.addTotp,
  body: (form) => ({
    setup: form.get("setup") ?? "",
    code: (form.get("code") ?? "").trim(),
  }),
  back: () => "/settings",
  done: () => "/settings?done=totp-added",
  respond: showCodes("/settings?done=totp-added"),
  refusal: (status) =>
    status === 422
      ? "totp-invalid"
      : status === 409
        ? "totp-exists"
        : undefined,
});

// POST /settings/totp/delete
export const deleteTotp = formRoute({
  handler: totp.deleteTotp,
  body: () => ({}),
  back: () => "/settings",
  done: () => "/settings?done=totp-deleted",
  refusal: (status) => (status === 409 ? "passkey-required" : undefined),
});

// POST /settings/recovery-codes: new codes, shown once.
export const regenerateRecoveryCodes = formRoute({
  handler: totp.regenerateRecoveryCodes,
  body: () => ({}),
  back: () => "/settings",
  done: () => "/settings",
  respond: showCodes("/settings"),
  refusal: (status) => (status === 409 ? "no-passkey" : undefined),
});

// POST /settings/passkeys/:passkey/delete
export const deletePasskey = formRoute({
  handler: (context) =>
    passkeys.deletePasskey({
      ...context,
      params: { ...context.params, id: context.params["passkey"] ?? "" },
    }),
  body: () => ({}),
  back: () => "/settings",
  done: () => "/settings?done=passkey-deleted",
  refusal: (status) => (status === 409 ? "passkey-required" : undefined),
});

// POST /settings/two-factor: required=on turns it on, anything else off.
export const setTwoFactor = formRoute({
  handler: passkeys.setTwoFactor,
  body: (form) => ({ required: form.get("required") === "on" }),
  back: () => "/settings",
  done: () => "/settings?done=two-factor",
  refusal: (status) => (status === 409 ? "no-passkey" : undefined),
});

// Saved replies (src/api/replies.ts), on /settings/replies.
const REPLIES_PAGE = "/settings/replies";
const replyRefusal = (status: number, message: string) =>
  status === 409 && /as many saved replies|full/.test(message)
    ? "too-many-replies"
    : undefined;
const replyParams = (context: ApiContext): ApiContext => ({
  ...context,
  params: { ...context.params, id: context.params["reply"] ?? "" },
});

// POST /settings/replies: save a reply.
export const createReply = formRoute({
  handler: replies.createReply,
  body: (form) => ({
    title: form.get("title") ?? "",
    body: form.get("body") ?? "",
  }),
  back: () => REPLIES_PAGE,
  done: () => `${REPLIES_PAGE}?done=saved`,
  refusal: replyRefusal,
});

// POST /settings/replies/:reply: change one.
export const updateReply = formRoute({
  handler: (context) => replies.updateReply(replyParams(context)),
  body: (form) => ({
    title: form.get("title") ?? "",
    body: form.get("body") ?? "",
  }),
  back: () => REPLIES_PAGE,
  done: () => `${REPLIES_PAGE}?done=updated`,
  refusal: replyRefusal,
});

// POST /settings/replies/:reply/delete
export const deleteReply = formRoute({
  handler: (context) => replies.deleteReply(replyParams(context)),
  body: () => ({}),
  back: () => REPLIES_PAGE,
  done: () => `${REPLIES_PAGE}?done=deleted`,
});

// POST /settings/tokens/<id>/revoke: revoke one of your tokens.
export const revokeToken = formRoute({
  handler: (context) =>
    handlers.deleteToken({
      ...context,
      params: { ...context.params, id: context.params["token"] ?? "" },
    }),
  body: () => ({}),
  back: () => "/settings",
  done: () => "/settings?done=revoked",
});

function settingsPath(params: RouteParams): string {
  return `${repoPath(params)}/settings`;
}

// POST /<owner>/<name>/settings: description, visibility, default branch.
export const updateRepo = formRoute({
  handler: handlers.updateRepo,
  // Fields left out of the form are left as they are.
  body: (form) => {
    const out: Record<string, unknown> = {};
    const description = form.get("description");
    if (description !== null) out["description"] = field(form, "description");
    const visibility = form.get("visibility");
    if (visibility !== null) out["visibility"] = visibility;
    const defaultBranch = form.get("defaultBranch");
    if (defaultBranch !== null) out["defaultBranch"] = defaultBranch.trim();
    const topics = form.get("topics");
    if (topics !== null)
      out["topics"] = topics.split(/[\s,]+/).filter((t) => t !== "");
    // A hidden "0" before the checkbox's "1": present means the form had it.
    const template = form.getAll("template");
    if (template.length > 0) out["template"] = template.includes("1");
    return out;
  },
  back: settingsPath,
  done: (params) => `${settingsPath(params)}?done=saved`,
  refusal: (status, message) =>
    status === 422 && message.startsWith("a fork of a private")
      ? "fork-private"
      : status === 422 && message.startsWith("a repository generated")
        ? "template-private"
        : undefined,
});

// POST /<owner>/<name>/settings/archive and .../unarchive (admins).
export const archiveRepo = formRoute({
  handler: handlers.archiveRepo,
  body: () => ({}),
  back: settingsPath,
  done: (params) => `${settingsPath(params)}?done=archived`,
});

export const unarchiveRepo = formRoute({
  handler: handlers.unarchiveRepo,
  body: () => ({}),
  back: settingsPath,
  done: (params) => `${settingsPath(params)}?done=unarchived`,
});

// POST /<owner>/<name>/delete: delete the repository (admins, with an
// admin-scoped session), once its full name is typed to confirm.
export const deleteRepo = formRoute({
  handler: async (context) => {
    // Who may comes first: only an admin is asked to retype the name.
    await handlers.loadRepo(context, "admin", true, true);
    const { confirm } = (await context.request.clone().json()) as {
      confirm: string;
    };
    if (confirm !== `${context.params["owner"]}/${context.params["name"]}`)
      throw new HttpError("unprocessable", "not confirmed");
    return handlers.deleteRepo(context);
  },
  body: (form) => ({ confirm: (form.get("confirm") ?? "").trim() }),
  // Its own page, which stays up while a deletion that did not finish
  // hides the repository everywhere else, so the form can finish it.
  back: (params) => `${repoPath(params)}/delete`,
  done: () => "/?done=repo-deleted",
  refusal: (status, message) =>
    status === 422 && message === "not confirmed"
      ? "not-confirmed"
      : status >= 500
        ? "delete-failed"
        : undefined,
});

// Where a moved repository's settings are now, from the API's answer.
function movedSettings(answer: unknown): string {
  const { owner, name } = (answer ?? {}) as { owner?: unknown; name?: unknown };
  return typeof owner === "string" && typeof name === "string"
    ? `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/settings?done=moved`
    : "/";
}

function moveRefusal(status: number, message: string): FormError | undefined {
  return status === 409 && message.endsWith("is taken by another repository")
    ? "name-taken"
    : status === 422 && message.startsWith("the repository is already")
      ? "same-name"
      : undefined;
}

// POST /<owner>/<name>/rename: a new name, on the settings page.
export const renameRepo = formRoute({
  handler: handlers.renameRepo,
  body: (form) => ({ name: (form.get("name") ?? "").trim() }),
  back: settingsPath,
  done: (_params, answer) => movedSettings(answer),
  refusal: moveRefusal,
});

// POST /<owner>/<name>/transfer: a new owner (and optionally name).
export const transferRepo = formRoute({
  handler: handlers.transferRepo,
  body: (form) => {
    const name = (form.get("name") ?? "").trim();
    return {
      owner: (form.get("owner") ?? "").trim(),
      ...(name === "" ? {} : { name }),
    };
  },
  back: settingsPath,
  done: (_params, answer) => movedSettings(answer),
  refusal: moveRefusal,
});

function orgPath(params: RouteParams): string {
  return `/settings/orgs/${encodeURIComponent(params["org"] ?? "")}`;
}

// The catalog's rule that an organisation keeps an admin.
function orgRefusal(status: number, message: string): FormError | undefined {
  if (status === 422 && message.includes("at least one admin"))
    return "last-admin";
  if (status === 422 && message.includes("at most")) return "too-many-members";
  if (status === 409 && message === "already a member") return "member-exists";
  return undefined;
}

// POST /settings/orgs: create an organisation, its creator its admin
// (admin-scoped sessions).
export const createOrg = formRoute({
  handler: handlers.createOrg,
  body: (form) => ({ name: (form.get("name") ?? "").trim() }),
  back: () => "/settings",
  done: (_params, answer) =>
    `/settings/orgs/${encodeURIComponent(String((answer as { name?: unknown } | null)?.name ?? ""))}?done=created`,
  refusal: (status) => (status === 409 ? "org-exists" : undefined),
});

// POST /settings/orgs/<org>/members: add a member or change their role
// (organisation admins).
export const setOrgMember = formRoute({
  handler: (context) =>
    context.request.json().then(async (body) => {
      const { login, role, add } = body as {
        login: string;
        role: unknown;
        add: boolean;
      };
      // Adding someone who already belongs would quietly change their
      // role (an admin's included): that is the role form's to do. Only
      // an admin of the organisation learns who belongs to it.
      if (add)
        await handlers.requireOrgAdmin(context, context.params["org"] ?? "");
      if (
        add &&
        (await context.catalog.getMembership(
          context.params["org"] ?? "",
          login,
        )) !== null
      )
        throw new HttpError("conflict", "already a member");
      return handlers.setMember({
        ...context,
        params: { ...context.params, login },
        request: new Request(context.url.toString(), {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ role }),
        }),
      });
    }),
  body: (form) => ({
    login: (form.get("login") ?? "").trim().toLowerCase(),
    role: form.get("role") ?? "member",
    add: form.get("add") === "1",
  }),
  back: orgPath,
  done: (params) => `${orgPath(params)}?done=members`,
  refusal: orgRefusal,
});

// POST /settings/orgs/<org>/two-factor: require two-factor sign-in of
// the organisation's members, or stop (organisation admins).
export const setOrgTwoFactor = formRoute({
  handler: orgTwoFactor.setOrgTwoFactor,
  body: (form) => ({ required: form.get("required") === "true" }),
  back: orgPath,
  done: (params, _answer, form) =>
    `${orgPath(params)}?done=${form?.get("required") === "true" ? "two-factor-on" : "two-factor-off"}`,
  refusal: (status, message) =>
    status === 422 && message.startsWith("turn on two-factor")
      ? "two-factor-yourself"
      : undefined,
});

// POST /settings/orgs/<org>/members/<login>/remove (organisation admins).
// Leaving it yourself lands on the home page, as the members page is
// then no longer yours to see.
export const removeOrgMember = formRoute({
  handler: async (context) => {
    await handlers.removeMember(context);
    return json({
      self:
        context.principal !== undefined &&
        ownsName(context.principal.user, context.params["login"] ?? ""),
    });
  },
  body: () => ({}),
  back: orgPath,
  done: (params, answer) =>
    (answer as { self?: unknown } | null)?.self === true
      ? "/"
      : `${orgPath(params)}?done=members`,
  refusal: orgRefusal,
});

// ---- teams -------------------------------------------------------------

function teamPath(params: RouteParams): string {
  return `${orgPath(params)}/teams/${encodeURIComponent(params["team"] ?? "")}`;
}

function teamRefusal(status: number, message: string): FormError | undefined {
  if (status === 409 && message.includes("already exists"))
    return "team-exists";
  if (
    status === 422 &&
    / (?:may have|may grant) at most \d+ (?:teams|members)$/.test(message)
  )
    return "too-many-teams";
  if (status === 422 && message.includes("is not a member of"))
    return "not-org-member";
  return undefined;
}

// A JSON API call with `params` added to the route's, for a form whose
// fields name what the API takes from its path.
function withParams(
  handler: ApiHandler,
  method: string,
  params: (body: Record<string, unknown>) => Record<string, string>,
  body: (body: Record<string, unknown>) => unknown,
): ApiHandler {
  return (context) =>
    context.request.json().then((given) => {
      const fields = given as Record<string, unknown>;
      return handler({
        ...context,
        params: { ...context.params, ...params(fields) },
        request: new Request(context.url.toString(), {
          method,
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body(fields)),
        }),
      });
    });
}

// POST /settings/orgs/<org>/teams: create a team (organisation admins).
export const createTeam = formRoute({
  handler: teams.createTeam,
  body: (form) => ({
    name: form.get("name") ?? "",
    description: (form.get("description") ?? "").trim(),
  }),
  back: orgPath,
  done: (params, answer) =>
    `${orgPath(params)}/teams/${encodeURIComponent(String((answer as { slug?: unknown } | null)?.slug ?? ""))}?done=created`,
  refusal: teamRefusal,
});

// POST /settings/orgs/<org>/teams/<team>: change its name or description.
export const updateTeam = formRoute({
  handler: teams.updateTeam,
  body: (form) => ({
    name: form.get("name") ?? "",
    description: (form.get("description") ?? "").trim(),
  }),
  back: teamPath,
  done: (params) => `${teamPath(params)}?done=updated`,
  refusal: teamRefusal,
});

// POST /settings/orgs/<org>/teams/<team>/delete.
export const deleteTeam = formRoute({
  handler: teams.deleteTeam,
  body: () => ({}),
  back: teamPath,
  done: (params) => `${orgPath(params)}?done=team-deleted`,
});

// POST /settings/orgs/<org>/teams/<team>/members: add an organisation
// member to the team.
export const addTeamMember = formRoute({
  handler: withParams(
    teams.addTeamMember,
    "PUT",
    (body) => ({ login: String(body["login"] ?? "") }),
    () => ({}),
  ),
  body: (form) => ({
    login: (form.get("login") ?? "").trim().replace(/^@/, "").toLowerCase(),
  }),
  back: teamPath,
  done: (params) => `${teamPath(params)}?done=members`,
  refusal: teamRefusal,
});

// POST /settings/orgs/<org>/teams/<team>/members/<login>/remove.
export const removeTeamMember = formRoute({
  handler: teams.removeTeamMember,
  body: () => ({}),
  back: teamPath,
  done: (params) => `${teamPath(params)}?done=members`,
});

// POST /<owner>/<name>/teams: grant a team a role, or change it.
export const setRepoTeam = formRoute({
  handler: withParams(
    teams.setRepoTeam,
    "PUT",
    (body) => ({ team: String(body["team"] ?? "") }),
    (body) => ({ role: body["role"] }),
  ),
  body: (form) => ({
    team: form.get("team") ?? "",
    role: form.get("role") ?? "",
  }),
  back: settingsPath,
  done: (params) => `${settingsPath(params)}?done=teams`,
  refusal: teamRefusal,
});

// POST /<owner>/<name>/teams/<team>/remove.
export const removeRepoTeam = formRoute({
  handler: teams.removeRepoTeam,
  body: () => ({}),
  back: settingsPath,
  done: (params) => `${settingsPath(params)}?done=teams`,
});

// POST /<owner>/<name>/collaborators: add one or change their role.
export const setCollaborator = formRoute({
  handler: (context) =>
    context.request.json().then((body) => {
      const { login, role } = body as { login: string; role: unknown };
      return handlers.setCollaborator({
        ...context,
        params: { ...context.params, login },
        request: new Request(context.url.toString(), {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ role }),
        }),
      });
    }),
  body: (form) => ({
    login: (form.get("login") ?? "").trim().replace(/^@/, "").toLowerCase(),
    role: form.get("role") ?? "",
  }),
  back: settingsPath,
  done: (params) => `${settingsPath(params)}?done=collaborators`,
});

// POST /<owner>/<name>/collaborators/<login>/remove.
export const removeCollaborator = formRoute({
  handler: handlers.removeCollaborator,
  body: () => ({}),
  back: settingsPath,
  done: (params) => `${settingsPath(params)}?done=collaborators`,
});

// POST /<owner>/<name>/secrets: set or replace a CI secret. The value
// goes to the API to seal and is never echoed, logged or put in a URL.
export const setSecret = formRoute({
  handler: (context) =>
    context.request.json().then((body) => {
      const { name, value } = body as { name: string; value: string };
      return ci.putSecret({
        ...context,
        params: { ...context.params, secret: name },
        request: new Request(context.url.toString(), {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ value }),
        }),
      });
    }),
  body: (form) => ({
    name: (form.get("name") ?? "").trim(),
    // A pasted token often ends in a line break, which would end up in
    // an Authorization header.
    value: field(form, "value").replace(/[\r\n]+$/, ""),
  }),
  back: settingsPath,
  done: (params) => `${settingsPath(params)}?done=secrets`,
});

// POST /<owner>/<name>/hooks: add a webhook. The secret goes to the API
// to seal and is never echoed.
export const createHook = formRoute({
  handler: hooks.createHook,
  body: (form) => {
    const secret = field(form, "secret").replace(/[\r\n]+$/, "");
    return {
      url: (form.get("url") ?? "").trim(),
      events: form.getAll("events"),
      ...(secret === "" ? {} : { secret }),
    };
  },
  back: settingsPath,
  done: (params) => `${settingsPath(params)}?done=hooks`,
});

// POST /<owner>/<name>/hooks/<hook>/ping, /enable, /disable and /delete.
export const pingHook = formRoute({
  handler: hooks.pingHook,
  body: () => ({}),
  back: settingsPath,
  done: (params) => `${settingsPath(params)}?done=pinged`,
});
function hookActive(active: boolean) {
  return formRoute({
    handler: hooks.updateHook,
    body: () => ({ active }),
    back: settingsPath,
    done: (params) => `${settingsPath(params)}?done=hooks`,
  });
}
export const enableHook = hookActive(true);
export const disableHook = hookActive(false);
export const deleteHook = formRoute({
  handler: hooks.deleteHook,
  body: () => ({}),
  back: settingsPath,
  done: (params) => `${settingsPath(params)}?done=hooks`,
});

function releasesPath(params: RouteParams): string {
  return `${repoPath(params)}/releases`;
}

function releasePath(params: RouteParams, id?: unknown): string {
  return `${releasesPath(params)}/${String(id ?? params["release"] ?? "")}`;
}

// POST /<owner>/<name>/releases: make a release (and its tag, at
// `target`, if the tag is new).
export const createRelease = formRoute({
  handler: releases.createRelease,
  body: (form) => ({
    tag: (form.get("tag") ?? "").trim(),
    ...((form.get("target") ?? "").trim() === ""
      ? {}
      : { target: (form.get("target") ?? "").trim() }),
    name: field(form, "name"),
    body: field(form, "body"),
    draft: form.get("draft") === "on",
    prerelease: form.get("prerelease") === "on",
  }),
  back: (params) => `${releasesPath(params)}/new`,
  done: (params, answer) =>
    releasePath(params, (answer as { id?: unknown } | null)?.id),
  refusal: (status, message) =>
    status === 409 && message.includes("already has a release")
      ? "release-exists"
      : undefined,
});

// POST /<owner>/<name>/releases/<id>/edit: name, notes, flags.
export const updateRelease = formRoute({
  handler: releases.updateRelease,
  body: (form) => ({
    name: field(form, "name"),
    body: field(form, "body"),
    draft: form.get("draft") === "on",
    prerelease: form.get("prerelease") === "on",
  }),
  back: (params) => releasePath(params),
  done: (params) => `${releasePath(params)}?done=saved`,
});

// POST /<owner>/<name>/releases/<id>/delete
export const deleteRelease = formRoute({
  handler: releases.deleteRelease,
  body: () => ({}),
  back: (params) => releasePath(params),
  done: (params) => `${releasesPath(params)}?done=deleted`,
});

// POST /<owner>/<name>/releases/<id>/assets/<asset>/delete
export const deleteReleaseAsset = formRoute({
  handler: releases.deleteAsset,
  body: () => ({}),
  back: (params) => releasePath(params),
  done: (params) => `${releasePath(params)}?done=asset-deleted`,
});

// The largest file the upload form takes; bigger ones go through the API,
// which streams up to MAX_RELEASE_ASSET_BYTES.
export const MAX_FORM_UPLOAD_BYTES = 25 * 1024 * 1024;

// POST /<owner>/<name>/releases/<id>/assets: a multipart form with `csrf`
// and `file`. The checks are formRoute's; the body is multipart, so it is
// read here, within MAX_FORM_UPLOAD_BYTES.
export const uploadReleaseAsset: ApiHandler = async (context) => {
  if (
    RESERVED_OWNER_NAMES.has(context.params["owner"] ?? "") ||
    !/^[0-9a-f]{12}$/.test(context.params["release"] ?? "")
  )
    throw new HttpError("not_found", "no such route");
  if (!sameOrigin(context))
    throw new HttpError("forbidden", "send the form from ore's own page");
  const back = releasePath(context.params);
  const found = await sessionAndOwner(
    context.request,
    context.catalog,
    context.env.PAT_PEPPER,
  );
  if (found === null)
    return redirect(`/login?next=${encodeURIComponent(back)}`);
  // Browsers send a length; a body without one is checked once read.
  // A length up front, so an oversized upload is refused before it is
  // read.
  const declared = Number(
    context.request.headers.get("content-length") ?? "NaN",
  );
  if (!Number.isSafeInteger(declared) || declared < 0) {
    await context.request.body?.cancel();
    return redirect(withError(back, "invalid"));
  }
  if (declared > MAX_FORM_UPLOAD_BYTES + 64 * 1024) {
    await context.request.body?.cancel();
    return redirect(withError(back, "too-large"));
  }
  let form: FormData;
  try {
    form = await context.request.formData();
  } catch {
    return redirect(withError(back, "invalid"));
  }
  const csrf = form.get("csrf");
  const expected = await csrfToken(context.env.PAT_PEPPER, found.sessionId);
  if (typeof csrf !== "string" || !safeEqual(csrf, expected))
    return redirect(withError(back, "expired"));
  const file = form.get("file");
  if (file === null || typeof file === "string" || file.name === "")
    return redirect(withError(back, "invalid"));
  if (file.size > MAX_FORM_UPLOAD_BYTES)
    return redirect(withError(back, "too-large"));
  try {
    await releases.uploadAsset({
      ...context,
      principal: found.principal,
      params: { ...context.params, asset: file.name },
      request: new Request(context.url.toString(), {
        method: "PUT",
        headers: {
          "content-type": file.type || "application/octet-stream",
          "content-length": String(file.size),
        },
        body: await file.arrayBuffer(),
      }),
    });
  } catch (error) {
    const code = isHttpError(error) ? errorCode(error.status) : null;
    if (code === null) throw error;
    return redirect(withError(back, code));
  }
  return redirect(`${back}?done=uploaded`);
};

// Why an upload was refused, from the API's reason.
function uploadRefusal(status: number, message: string): FormError | null {
  if (status === 409) return "conflict";
  if (status !== 422) return errorCode(status);
  const secret = secretRefusal(status, message);
  if (secret !== null) return secret;
  if (message.includes("unchanged")) return "upload-unchanged";
  if (/is not a (regular file|directory)/.test(message))
    return "upload-blocked";
  if (/at most \d+ files|at most \d+ MB/.test(message))
    return "upload-too-many";
  if (/chosen twice|as a file and as a directory/.test(message))
    return "upload-twice";
  if (/invalid path|has no name/.test(message)) return "upload-path";
  return "invalid";
}

// POST /<owner>/<name>/upload: a multipart form with `csrf`, `branch`,
// `dir`, `message` and one or more `files`. The checks are formRoute's;
// the body is multipart, so it is read here, within MAX_UPLOAD_BYTES.
export const uploadFiles: ApiHandler = async (context) => {
  if (RESERVED_OWNER_NAMES.has(context.params["owner"] ?? ""))
    throw new HttpError("not_found", "no such route");
  if (!sameOrigin(context))
    throw new HttpError("forbidden", "send the form from ore's own page");
  const page = (branch?: string, dir?: string) => {
    const search = new URLSearchParams();
    if (branch) search.set("ref", branch);
    if (dir) search.set("dir", dir);
    const query = search.toString();
    return `${repoPath(context.params)}/upload${query === "" ? "" : `?${query}`}`;
  };
  // A length up front, so an oversized upload is refused before it is
  // read.
  const declared = Number(
    context.request.headers.get("content-length") ?? "NaN",
  );
  if (!Number.isSafeInteger(declared) || declared < 0) {
    await context.request.body?.cancel();
    return redirect(withError(page(), "invalid"));
  }
  if (declared > contents.MAX_UPLOAD_BYTES + 256 * 1024) {
    await context.request.body?.cancel();
    return redirect(withError(page(), "too-large"));
  }
  // A session first: a stranger's upload is refused with its body unread,
  // and a sign-in comes back to the page the form was on (its action
  // carries the page's ref and dir).
  if (
    (await sessionAndOwner(
      context.request,
      context.catalog,
      context.env.PAT_PEPPER,
    )) === null
  ) {
    await context.request.body?.cancel();
    const from = context.url.searchParams;
    const at = page(
      from.get("ref") ?? undefined,
      (from.get("dir") ?? "").replace(/^\/+|\/+$/g, "") || undefined,
    );
    return redirect(`/login?next=${encodeURIComponent(at)}`);
  }
  let form: FormData;
  try {
    form = await context.request.formData();
  } catch {
    return redirect(withError(page(), "invalid"));
  }
  const text = (name: string) => {
    const value = form.get(name);
    return typeof value === "string" ? value.trim() : "";
  };
  const branch = text("branch");
  const dir = text("dir").replace(/^\/+|\/+$/g, "");
  const back = page(branch, dir);
  // Signed in again, they come back to the same branch and directory.
  const found = await sessionAndOwner(
    context.request,
    context.catalog,
    context.env.PAT_PEPPER,
  );
  if (found === null)
    return redirect(`/login?next=${encodeURIComponent(back)}`);
  const csrf = form.get("csrf");
  const expected = await csrfToken(context.env.PAT_PEPPER, found.sessionId);
  if (typeof csrf !== "string" || !safeEqual(csrf, expected))
    return redirect(withError(back, "expired"));
  const files = form
    .getAll("files")
    .filter(
      (file): file is File => typeof file !== "string" && file.name !== "",
    );
  if (files.length === 0) return redirect(withError(back, "invalid"));
  let answer: { branch: string; dir: string };
  try {
    const response = await contents.commitUpload(
      { ...context, principal: found.principal },
      {
        files: await Promise.all(
          files.map(async (file) => ({
            name: file.name,
            bytes: new Uint8Array(await file.arrayBuffer()),
          })),
        ),
        ...(branch !== "" ? { branch } : {}),
        dir,
        message: text("message"),
      },
    );
    answer = (await response.json()) as { branch: string; dir: string };
  } catch (error) {
    const code = isHttpError(error)
      ? error.status === 403 && error.message === ARCHIVED_REASON
        ? "archived"
        : uploadRefusal(error.status, error.message)
      : null;
    if (code === null) throw error;
    return redirect(withError(back, code));
  }
  const tree = new URLSearchParams({ ref: answer.branch });
  if (answer.dir !== "") tree.set("path", answer.dir);
  return redirect(`${repoPath(context.params)}/tree?${tree.toString()}`);
};

// POST /<owner>/<name>/secrets/<secret>/delete.
export const deleteSecret = formRoute({
  handler: ci.deleteSecret,
  body: () => ({}),
  back: settingsPath,
  done: (params) => `${settingsPath(params)}?done=secrets`,
  // Already gone is what was asked (not a repository hidden from them).
  refusal: (status, message) =>
    status === 404 && message === "secret not found"
      ? "done"
      : status === 409
        ? "secret-in-use"
        : undefined,
});

// POST /<owner>/<name>/keys: a deploy key.
export const addDeployKey = formRoute({
  handler: deployKeys.addDeployKey,
  body: (form) => ({
    key: form.get("key") ?? "",
    title: (form.get("title") ?? "").trim(),
    write: form.get("write") === "on",
  }),
  back: settingsPath,
  done: (params) => `${settingsPath(params)}?done=deploy-keys`,
  refusal: (status, message) =>
    status === 422 && !/title/.test(message)
      ? "key-invalid"
      : status === 409 && /already in use/.test(message)
        ? "deploy-key-taken"
        : status === 409 && /at most/.test(message)
          ? "too-many-deploy-keys"
          : undefined,
});

// POST /<owner>/<name>/site: publish the site from a branch and folder.
export const setSite = formRoute({
  handler: sites.setSite,
  body: (form) => ({
    branch: (form.get("branch") ?? "").trim(),
    dir: form.get("dir") === "docs" ? "docs" : "",
  }),
  back: settingsPath,
  done: (params) => `${settingsPath(params)}?done=site`,
  refusal: (status, message) =>
    status === 422 && /not available/.test(message)
      ? "site-unavailable"
      : undefined,
});

// POST /<owner>/<name>/site/remove: take the site down.
export const deleteSite = formRoute({
  handler: sites.deleteSite,
  body: () => ({}),
  back: settingsPath,
  done: (params) => `${settingsPath(params)}?done=site`,
});

// POST /<owner>/<name>/keys/:key/delete
export const deleteDeployKey = formRoute({
  handler: (context) =>
    deployKeys.deleteDeployKey({
      ...context,
      params: { ...context.params, id: context.params["key"] ?? "" },
    }),
  body: () => ({}),
  back: settingsPath,
  done: (params) => `${settingsPath(params)}?done=deploy-keys`,
  // Already gone is what was asked.
  refusal: (status, message) =>
    status === 404 && message === "key not found" ? "done" : undefined,
});

// POST /<owner>/<name>/mirror: copy every push to a remote.
export const setMirror = formRoute({
  handler: ci.putMirror,
  body: (form) => ({
    url: (form.get("url") ?? "").trim(),
    tokenSecret: (form.get("tokenSecret") ?? "").trim(),
  }),
  back: settingsPath,
  done: (params) => `${settingsPath(params)}?done=mirror`,
});

// POST /<owner>/<name>/mirror/remove.
export const removeMirror = formRoute({
  handler: ci.deleteMirror,
  body: () => ({}),
  back: settingsPath,
  done: (params) => `${settingsPath(params)}?done=mirror`,
  refusal: (status, message) =>
    status === 404 && message === "no mirror is set" ? "done" : undefined,
});

// POST /<owner>/<name>/branch-rules: replace the rules with the JSON in
// the form's `rules` field. JSON that does not parse goes as nothing, for
// the API to refuse.
export const setBranchRules = formRoute({
  handler: handlers.setBranchRules,
  body: (form) => {
    try {
      const parsed: unknown = JSON.parse(form.get("rules") ?? "");
      return typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  },
  back: settingsPath,
  done: (params) => `${settingsPath(params)}?done=rules`,
});

interface RulesChange {
  readonly shown?: unknown;
  readonly pattern?: unknown;
  readonly rule?: Record<string, unknown>;
}

// Reads the rules, refuses if they are not the ones the page showed (its
// `shown` digest), then puts them back with one branch rule changed: the
// one with the change's pattern replaced by `rule` (added at the end when
// there is none), or removed when there is no `rule`. Tag rules are kept.
function changeRule(context: ApiContext): Promise<Response> {
  return (async () => {
    // Admins only, before anything is said about the rules.
    await handlers.loadRepo(context, "admin");
    const change = (await context.request.json()) as RulesChange;
    if (typeof change.shown !== "string")
      throw new HttpError("unprocessable", "shown is required");
    const current = (await (await handlers.getBranchRules(context)).json()) as {
      rules: { pattern: string }[];
      tagRules?: unknown[];
    };
    if (change.shown !== rulesDigest(current))
      throw new HttpError("conflict", "the rules were changed meanwhile");
    const pattern = change.rule?.["pattern"] ?? change.pattern;
    const at = current.rules.findIndex((rule) => rule.pattern === pattern);
    const rules: unknown[] = [...current.rules];
    if (change.rule === undefined) {
      // Already gone: nothing to save.
      if (at < 0) return new Response(null, { status: 204 });
      rules.splice(at, 1);
    } else if (at < 0) rules.push(change.rule);
    else rules[at] = change.rule;
    return handlers.setBranchRules({
      ...context,
      request: new Request(context.url.toString(), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        // The digest again, for the write to check atomically: another
        // change between this read and that write is refused too.
        body: JSON.stringify({
          shown: change.shown,
          rules,
          ...(current.tagRules !== undefined
            ? { tagRules: current.tagRules }
            : {}),
        }),
      }),
    });
  })();
}

// An approval count from a form field: empty is none; anything else goes
// as typed, for the API to refuse if it is no count.
function count(form: URLSearchParams, name: string): number | undefined {
  const text = (form.get(name) ?? "").trim();
  return text === "" ? undefined : Number(text);
}

// POST /<owner>/<name>/branch-rules/rule: add a branch rule, or replace
// the one with its pattern, from the form's fields. Unset fields keep the
// API's defaults, so a saved rule names only what it changes.
export const saveBranchRule = formRoute({
  handler: changeRule,
  body: (form) => {
    const checked = (name: string) => form.get(name) !== null;
    const checks = (form.get("requiredChecks") ?? "")
      .split(/[\s,]+/)
      .filter((check) => check !== "");
    const humans = count(form, "humans");
    const agents = count(form, "agents");
    const batch = count(form, "mergeQueueBatch");
    const approvals = {
      // None is 0; anything but a count goes on for the API to refuse.
      ...(humans !== undefined && humans !== 0 ? { humans } : {}),
      ...(agents !== undefined && agents !== 0 ? { agents } : {}),
    };
    return {
      shown: form.get("shown") ?? undefined,
      rule: {
        pattern: (form.get("pattern") ?? "").trim(),
        ...(form.get("requiredRole") === "admin"
          ? { requiredRole: "admin" }
          : {}),
        ...(checked("allowForcePush") ? { allowForcePush: true } : {}),
        ...(checked("allowDelete") ? { allowDelete: true } : {}),
        ...(checks.length > 0 ? { requiredChecks: checks } : {}),
        ...(Object.keys(approvals).length > 0
          ? { requiredApprovals: approvals }
          : {}),
        ...(checked("requireResolvedThreads")
          ? { requireResolvedThreads: true }
          : {}),
        ...(checked("keepStaleApprovals")
          ? { dismissStaleApprovals: false }
          : {}),
        ...(checked("requireCodeOwnerReview")
          ? { requireCodeOwnerReview: true }
          : {}),
        ...(checked("requireUpToDate") ? { requireUpToDate: true } : {}),
        ...(checked("mergeQueue") ? { mergeQueue: true } : {}),
        ...(checked("queueRole") ? { queueRole: "write" } : {}),
        // Empty or 1 is no batches; anything else goes on for the API to
        // refuse if it is no batch size.
        ...(batch !== undefined && batch !== 1
          ? { mergeQueueBatch: batch }
          : {}),
      },
    };
  },
  back: settingsPath,
  done: (params) => `${settingsPath(params)}?done=rules`,
});

// POST /<owner>/<name>/branch-rules/remove: remove the branch rule with
// the form's pattern.
export const removeBranchRule = formRoute({
  handler: changeRule,
  body: (form) => ({
    shown: form.get("shown") ?? undefined,
    pattern: form.get("pattern") ?? "",
  }),
  back: settingsPath,
  done: (params) => `${settingsPath(params)}?done=rules`,
});

// POST /<owner>/<name>/files: commit one file's new text to a branch
// (writers), through the contents API with the form's path as its own.
export const writeFile = formRoute({
  // A megabyte of text, percent-encoded (three bytes a byte at most).
  maxBytes: 3 * MAX_BLOB_TEXT_BYTES + 64 * 1024,
  handler: async (context) => {
    const { path, ...rest } = (await context.request.json()) as {
      path?: unknown;
    } & Record<string, unknown>;
    return contents.putContents({
      ...context,
      params: {
        ...context.params,
        path: typeof path === "string" ? path : "",
      },
      request: new Request(context.url.toString(), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(rest),
      }),
    });
  },
  body: (form) => {
    const sha = form.get("sha");
    const message = (form.get("message") ?? "").trim();
    // Browsers send line breaks as CRLF: kept only where the file had
    // them.
    const text = field(form, "content");
    // A new file's path is typed, so stray spaces go; an edited file's is
    // its exact name.
    const path = form.get("path") ?? "";
    return {
      path: sha !== null && sha !== "" ? path : path.trim(),
      branch: form.get("branch") ?? "",
      content: form.get("crlf") === "1" ? text.replace(/\n/g, "\r\n") : text,
      ...(sha !== null && sha !== "" ? { sha } : {}),
      ...(message !== "" ? { message } : {}),
    };
  },
  // Back to the editor: the file's, or a new file's in its directory.
  back: (params, form) => {
    const ref = form?.get("branch") ?? "";
    const editing = (form?.get("sha") ?? "") !== "";
    const typed = form?.get("path") ?? "";
    const path = editing ? typed : typed.trim();
    const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    const search = new URLSearchParams(
      Object.entries(editing ? { ref, path } : { ref, dir }).filter(
        ([, value]) => value !== "",
      ),
    ).toString();
    return `${repoPath(params)}/${editing ? "edit" : "new"}${search === "" ? "" : `?${search}`}`;
  },
  done: (params, answer) => {
    const { branch, path } = (answer ?? {}) as {
      branch?: unknown;
      path?: unknown;
    };
    return `${repoPath(params)}/blob?${new URLSearchParams({
      ref: typeof branch === "string" ? branch : "",
      path: typeof path === "string" ? path : "",
    }).toString()}`;
  },
});

// POST /<owner>/<name>/workspace: commit the browser workspace's changes
// (`changes`, the JSON list the contents API takes) to a branch as one
// commit (writers); then back to the workspace, which forgets them.
export const commitWorkspace = formRoute({
  // The text in JSON (escaped), percent-encoded.
  maxBytes: 3 * contents.MAX_COMMIT_BODY_BYTES,
  handler: contents.commitFiles,
  // A file changed meanwhile; any other 409 (the branch moved while the
  // commit was made) is the plain conflict, which a retry may pass.
  refusal: (status, message) =>
    status === 409 &&
    / (was changed on|no longer exists on|already exists on) /.test(message)
      ? "files-changed"
      : undefined,
  body: (form) => {
    const message = (form.get("message") ?? "").trim();
    let changes: unknown = null;
    try {
      changes = JSON.parse(form.get("changes") ?? "null");
    } catch {
      // Not the list: the API refuses it.
    }
    return {
      branch: form.get("branch") ?? "",
      changes,
      ...(message !== "" ? { message } : {}),
    };
  },
  back: (params, form) => {
    const ref = form?.get("branch") ?? "";
    return `${repoPath(params)}/workspace${ref === "" ? "" : `?${new URLSearchParams({ ref }).toString()}`}`;
  },
  done: (params, answer) => {
    const { branch, commit } = (answer ?? {}) as {
      branch?: unknown;
      commit?: unknown;
    };
    return `${repoPath(params)}/workspace?${new URLSearchParams({
      ref: typeof branch === "string" ? branch : "",
      done: typeof commit === "string" ? commit : "",
    }).toString()}`;
  },
});

// POST /<owner>/<name>/files/delete: delete one file from a branch
// (writers), through the contents API; then to its directory.
export const deleteFile = formRoute({
  handler: async (context) => {
    const { path, ...rest } = (await context.request.json()) as {
      path?: unknown;
    } & Record<string, unknown>;
    return contents.deleteContents({
      ...context,
      params: {
        ...context.params,
        path: typeof path === "string" ? path : "",
      },
      request: new Request(context.url.toString(), {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(rest),
      }),
    });
  },
  body: (form) => {
    const message = (form.get("message") ?? "").trim();
    return {
      path: form.get("path") ?? "",
      branch: form.get("branch") ?? "",
      sha: form.get("sha") ?? "",
      ...(message !== "" ? { message } : {}),
    };
  },
  // Back to the file; before the form is read (to sign in), its tree.
  back: (params, form) =>
    form === undefined
      ? `${repoPath(params)}/tree`
      : `${repoPath(params)}/blob?${new URLSearchParams({
          ref: form.get("branch") ?? "",
          path: form.get("path") ?? "",
        }).toString()}`,
  done: (params, answer) => {
    // The nearest directory still there: one left empty went too.
    const { branch, dir: left } = (answer ?? {}) as {
      branch?: unknown;
      dir?: unknown;
    };
    const dir = typeof left === "string" ? left : "";
    const search = new URLSearchParams(
      Object.entries({
        ref: typeof branch === "string" ? branch : "",
        path: dir,
      }).filter(([, value]) => value !== ""),
    ).toString();
    return `${repoPath(params)}/tree${search === "" ? "" : `?${search}`}`;
  },
});

// ---- deployment environments --------------------------------------------

function environmentsPath(params: RouteParams): string {
  return `${repoPath(params)}/environments`;
}

// Names written with commas, spaces or line breaks between them.
function listField(form: URLSearchParams, name: string): string[] {
  return (form.get(name) ?? "").split(/[\s,]+/).filter((item) => item !== "");
}

// POST /<owner>/<name>/environments: set up an environment, or change
// one's rules.
export const setEnvironment = formRoute({
  handler: withParams(
    environments.putEnvironment,
    "PUT",
    (body) => ({ environment: String(body["name"] ?? "") }),
    ({ name: _name, ...rules }) => rules,
  ),
  body: (form) => ({
    name: (form.get("name") ?? "").trim(),
    refs: listField(form, "refs"),
    reviewers: listField(form, "reviewers"),
    preventSelfReview: form.get("preventSelfReview") === "1",
  }),
  back: environmentsPath,
  done: (params) => `${environmentsPath(params)}?done=environment`,
});

// POST /<owner>/<name>/environments/<environment>/delete.
export const deleteEnvironment = formRoute({
  handler: environments.deleteEnvironment,
  body: () => ({}),
  back: environmentsPath,
  done: (params) => `${environmentsPath(params)}?done=removed`,
});

// POST /<owner>/<name>/environments/<environment>/secrets: set one of its
// secrets. The value goes to the API to seal and is never echoed.
export const setEnvironmentSecret = formRoute({
  handler: withParams(
    environments.putEnvironmentSecret,
    "PUT",
    (body) => ({ secret: String(body["name"] ?? "") }),
    (body) => ({ value: body["value"] }),
  ),
  body: (form) => ({
    name: (form.get("name") ?? "").trim(),
    value: field(form, "value").replace(/[\r\n]+$/, ""),
  }),
  back: environmentsPath,
  done: (params) => `${environmentsPath(params)}?done=secrets`,
});

// POST /<owner>/<name>/environments/<environment>/secrets/<secret>/delete.
export const deleteEnvironmentSecret = formRoute({
  handler: environments.deleteEnvironmentSecret,
  body: () => ({}),
  back: environmentsPath,
  done: (params) => `${environmentsPath(params)}?done=secrets`,
});

// POST /<owner>/<name>/deployments/<deployment>/approve and /reject.
function decideDeployment(approve: boolean) {
  return formRoute({
    // The API takes the deployment as :id.
    handler: (context) =>
      (approve
        ? environments.approveDeployment
        : environments.rejectDeployment)({
        ...context,
        params: { ...context.params, id: context.params["deployment"] ?? "" },
      }),
    body: () => ({}),
    back: environmentsPath,
    done: (params) =>
      `${environmentsPath(params)}?done=${approve ? "approved" : "rejected"}`,
  });
}
export const approveDeployment = decideDeployment(true);
export const rejectDeployment = decideDeployment(false);

// ---- GitHub imports of issues and pull requests ------------------------------

function githubImportPath(params: RouteParams): string {
  return `${repoPath(params)}/settings/import`;
}

function githubTokenField(form: URLSearchParams): { token?: string } {
  const token = (form.get("token") ?? "").trim();
  return token === "" ? {} : { token };
}

// GitHub's refusals and the import's own, as src/api/githubimport.ts and
// src/imports/github.ts word them.
function githubRefusal(status: number, message: string): FormError | undefined {
  if (status === 422) {
    if (message.startsWith("source must be")) return "github-source";
    if (message.startsWith("token must be")) return "github-token";
    if (
      message.startsWith("GitHub refused the token") ||
      message.startsWith("GitHub refused access")
    )
      return "github-token";
    if (message.startsWith("the repository was not found on GitHub"))
      return "github-not-found";
    if (message.startsWith("GitHub's rate limit")) return "github-rate";
    if (message.includes("GitHub imports are already running"))
      return "github-busy";
  }
  if (status === 409)
    return message.startsWith("the repository already has")
      ? "github-has-issues"
      : message.startsWith("a GitHub import is already running")
        ? "github-running"
        : "github-update";
  return undefined;
}

// POST /<owner>/<name>/settings/import: start importing a GitHub
// repository's issues and pull requests. The token goes to the API to seal
// and is never echoed.
export const startGithubImport = formRoute({
  handler: githubImport.postGithubImport,
  body: (form) => ({
    source: (form.get("source") ?? "").trim(),
    ...githubTokenField(form),
    ...(form.get("update") === "1" ? { update: true } : {}),
  }),
  back: githubImportPath,
  done: (params, _answer, form) =>
    `${githubImportPath(params)}?done=${form?.get("update") === "1" ? "updating" : "started"}`,
  refusal: githubRefusal,
});

// POST /<owner>/<name>/settings/import/stop.
export const stopGithubImport = formRoute({
  handler: githubImport.deleteGithubImport,
  body: () => ({}),
  back: githubImportPath,
  done: (params) => `${githubImportPath(params)}?done=stopped`,
});
