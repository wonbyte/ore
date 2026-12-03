// What the web UI reads from ore's JSON API, as Schemas. Each names only
// the fields the pages show; the API's other fields are ignored when a
// response is decoded.

import { Schema } from "effect";

export const User = Schema.Struct({
  login: Schema.String,
  name: Schema.String,
});
export type User = typeof User.Type;

export const Me = Schema.Struct({ user: User });

// The signed-in browser's session: what forms need to write.
export const SessionInfo = Schema.Struct({
  login: Schema.String,
  scope: Schema.String,
  csrf: Schema.String,
});

export const AuthProviders = Schema.Struct({ github: Schema.Boolean });

export const GithubLink = Schema.Struct({
  available: Schema.Boolean,
  account: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      login: Schema.String,
      linkedAt: Schema.String,
    }),
  ),
});

export const Repo = Schema.Struct({
  owner: Schema.String,
  name: Schema.String,
  description: Schema.String,
  visibility: Schema.String,
  defaultBranch: Schema.String,
  cloneUrl: Schema.String,
  // The viewer's role, after their session's scope cap.
  yourRole: Schema.optional(Schema.String),
});
export type Repo = typeof Repo.Type;

export const Repos = Schema.Struct({ repos: Schema.Array(Repo) });

export const TreeEntry = Schema.Struct({
  name: Schema.String,
  path: Schema.String,
  type: Schema.String,
});
export type TreeEntry = typeof TreeEntry.Type;

export const Tree = Schema.Struct({
  ref: Schema.String,
  // Null for the root of a repository with nothing pushed yet.
  commit: Schema.NullOr(Schema.String),
  path: Schema.String,
  entries: Schema.Array(TreeEntry),
});
export type Tree = typeof Tree.Type;

export const Blob = Schema.Struct({
  ref: Schema.String,
  commit: Schema.String,
  path: Schema.String,
  type: Schema.String,
  size: Schema.NullOr(Schema.Number),
  binary: Schema.NullOr(Schema.Boolean),
  text: Schema.optional(Schema.String),
  tooLarge: Schema.optional(Schema.Boolean),
});
export type Blob = typeof Blob.Type;

export const Label = Schema.Struct({
  name: Schema.String,
  color: Schema.String,
  description: Schema.String,
});

export const Issue = Schema.Struct({
  number: Schema.Number,
  title: Schema.String,
  body: Schema.String,
  state: Schema.String,
  author: Schema.String,
  labels: Schema.Array(Label),
  assignees: Schema.Array(Schema.String),
  comments: Schema.Number,
  createdAt: Schema.String,
  closeReason: Schema.optional(Schema.String),
  closedByPull: Schema.optional(Schema.Number),
});
export type Issue = typeof Issue.Type;

export const Issues = Schema.Struct({
  issues: Schema.Array(Issue),
  next: Schema.NullOr(Schema.Number),
});

export const Comment = Schema.Struct({
  id: Schema.String,
  author: Schema.String,
  body: Schema.String,
  createdAt: Schema.String,
});
export type Comment = typeof Comment.Type;

export const Comments = Schema.Struct({
  comments: Schema.Array(Comment),
  next: Schema.NullOr(Schema.String),
});

export const Pull = Schema.Struct({
  number: Schema.Number,
  title: Schema.String,
  body: Schema.String,
  state: Schema.String,
  author: Schema.String,
  base: Schema.String,
  head: Schema.String,
  createdAt: Schema.String,
  commits: Schema.optional(Schema.Number),
  reviewDecision: Schema.optional(Schema.String),
  // Each blocker is described with src/api/blockers.ts's describeBlocker.
  blockers: Schema.optional(Schema.Array(Schema.Unknown)),
});
export type Pull = typeof Pull.Type;

export const Pulls = Schema.Struct({
  pulls: Schema.Array(Pull),
  next: Schema.NullOr(Schema.Number),
});

// A failed API call: its status (0 when the call did not complete) and
// the API's reason.
export class ApiError extends Schema.TaggedError<ApiError>()("ApiError", {
  status: Schema.Number,
  message: Schema.String,
}) {}
