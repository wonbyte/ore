// A repository's milestones: sets of issues working towards a date.
// Readers list them with their progress; writers create, change, close
// and delete them. Issues join one through the issue API's `milestone`
// (src/api/issues.ts), which keeps each milestone's index of its issues
// and their states (catalog.syncMilestoneIssue): the progress counted
// here.

import {
  MAX_MILESTONE_DESCRIPTION,
  MAX_MILESTONE_TITLE,
  MAX_MILESTONES_PER_REPO,
  type MilestoneRecord,
} from "../catalog/model";
import { byteLength } from "../catalog/stratadb";
import { HttpError } from "../errors";
import { json, noContent, readJson } from "../http";
import { loadRepo, param, type ApiContext, type ApiHandler } from "./handlers";

export const MILESTONE_NOT_FOUND = "milestone not found";

function parseTitle(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "")
    throw new HttpError("unprocessable", "title is required");
  const title = value.trim();
  if (title.length > MAX_MILESTONE_TITLE || /[\u0000-\u001f\u007f]/.test(title))
    throw new HttpError(
      "unprocessable",
      `title must be at most ${MAX_MILESTONE_TITLE} characters, on one line`,
    );
  return title;
}

function parseDescription(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value !== "string")
    throw new HttpError("unprocessable", "description must be a string");
  if (byteLength(value) > MAX_MILESTONE_DESCRIPTION)
    throw new HttpError(
      "unprocessable",
      `description must be at most ${MAX_MILESTONE_DESCRIPTION} bytes`,
    );
  return value;
}

// A calendar date, YYYY-MM-DD, that exists; null for none.
function parseDue(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value
  )
    throw new HttpError("unprocessable", "dueOn must be a date (YYYY-MM-DD)");
  return value;
}

function milestoneId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function writer(context: ApiContext) {
  return loadRepo(context, "write").then((access) => {
    if (access.principal === null || access.principal.pat.scope === "read")
      throw new HttpError(
        "forbidden",
        "a read-only token cannot change milestones",
      );
    return access;
  });
}

function sameTitle(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

// GET /api/repos/:owner/:name/milestones?state=open|closed|all: open by
// default, by due date (none last), each with its open and closed issue
// counts.
export const listMilestones: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const state = context.url.searchParams.get("state") ?? "open";
  if (state !== "open" && state !== "closed" && state !== "all")
    throw new HttpError("unprocessable", "state must be open, closed or all");
  const milestones = (await context.catalog.getMilestones(repo))
    .filter((each) => state === "all" || each.state === state)
    .sort(
      (a, b) =>
        (a.dueOn ?? "9999").localeCompare(b.dueOn ?? "9999") ||
        a.createdAt.localeCompare(b.createdAt),
    );
  const counted = await Promise.all(
    milestones.map(async (milestone) => {
      const entries = await context.catalog.getMilestoneIssues(
        repo,
        milestone.id,
      );
      const closed = entries.filter((entry) => entry.closed).length;
      return { ...milestone, open: entries.length - closed, closed };
    }),
  );
  return json({ milestones: counted });
};

// POST /api/repos/:owner/:name/milestones: { title, description?, dueOn? }
export const createMilestone: ApiHandler = async (context) => {
  const { repo } = await writer(context);
  const body = await readJson<Record<string, unknown>>(context.request);
  const milestone: MilestoneRecord = {
    id: milestoneId(),
    title: parseTitle(body["title"]),
    description: parseDescription(body["description"]),
    dueOn: parseDue(body["dueOn"]),
    state: "open",
    createdAt: new Date().toISOString(),
  };
  await context.catalog.updateMilestones(repo, (current) => {
    if (current.some((each) => sameTitle(each.title, milestone.title)))
      throw new HttpError(
        "conflict",
        `a milestone titled ${milestone.title} exists`,
      );
    if (current.length >= MAX_MILESTONES_PER_REPO)
      throw new HttpError(
        "unprocessable",
        `a repository may have at most ${MAX_MILESTONES_PER_REPO} milestones`,
      );
    return [...current, milestone];
  });
  return json({ ...milestone, open: 0, closed: 0 }, 201);
};

// PATCH /api/repos/:owner/:name/milestones/:id: { title?, description?,
// dueOn? (null clears it), state? }
export const updateMilestone: ApiHandler = async (context) => {
  const { repo } = await writer(context);
  const id = param(context, "id");
  const body = await readJson<Record<string, unknown>>(context.request);
  const title =
    body["title"] === undefined ? undefined : parseTitle(body["title"]);
  const description =
    body["description"] === undefined
      ? undefined
      : parseDescription(body["description"]);
  const dueOn =
    body["dueOn"] === undefined ? undefined : parseDue(body["dueOn"]);
  const state = body["state"];
  if (state !== undefined && state !== "open" && state !== "closed")
    throw new HttpError("unprocessable", "state must be open or closed");
  const now = new Date().toISOString();
  let changed: MilestoneRecord | undefined;
  await context.catalog.updateMilestones(repo, (current) => {
    const found = current.find((each) => each.id === id);
    if (found === undefined)
      throw new HttpError("not_found", MILESTONE_NOT_FOUND);
    if (
      title !== undefined &&
      current.some((each) => each.id !== id && sameTitle(each.title, title))
    )
      throw new HttpError("conflict", `a milestone titled ${title} exists`);
    let next: MilestoneRecord = {
      ...found,
      ...(title !== undefined ? { title } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(dueOn !== undefined ? { dueOn } : {}),
    };
    if (state === "closed" && found.state === "open")
      next = { ...next, state: "closed", closedAt: now };
    else if (state === "open" && found.state === "closed") {
      const { closedAt: _at, ...rest } = next;
      next = { ...rest, state: "open" };
    }
    changed = next;
    return current.map((each) => (each.id === id ? next : each));
  });
  const entries = await context.catalog.getMilestoneIssues(repo, id);
  const closed = entries.filter((entry) => entry.closed).length;
  return json({ ...changed, open: entries.length - closed, closed });
};

// DELETE /api/repos/:owner/:name/milestones/:id: its issues keep no
// milestone (they are shown without one).
export const deleteMilestone: ApiHandler = async (context) => {
  const { repo } = await writer(context);
  const id = param(context, "id");
  await context.catalog.updateMilestones(repo, (current) => {
    if (!current.some((each) => each.id === id))
      throw new HttpError("not_found", MILESTONE_NOT_FOUND);
    return current.filter((each) => each.id !== id);
  });
  await context.catalog.deleteMilestoneIssues(repo, id);
  return noContent();
};
