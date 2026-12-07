// A repository's project boards: its issues, pull requests and notes laid
// out in columns ("To do", "In progress", "Done" to start with). Readers
// see them; writers create, rename, close, reopen and delete boards, add,
// rename, move and delete columns, and add, move, edit and delete cards.
// Each board's summary is in the repository's index of projects; its
// columns and cards are one value of their own, changed under its version
// (catalog.updateProjectBoard), so two writers moving cards at once each
// see the other's move.

import {
  MAX_PROJECT_CARDS,
  MAX_PROJECT_COLUMN_NAME,
  MAX_PROJECT_COLUMNS,
  MAX_PROJECT_DESCRIPTION,
  MAX_PROJECT_NOTE,
  MAX_PROJECT_TITLE,
  MAX_PROJECTS_PER_REPO,
} from "../catalog/limits";
import type {
  ProjectBoard,
  ProjectCard,
  ProjectColumn,
  ProjectSummary,
  RepoRef,
} from "../catalog/model";
import type { Catalog } from "../catalog/catalog";
import { byteLength, MAX_VALUE_BYTES } from "../catalog/stratadb";
import { HttpError } from "../errors";
import { json, noContent, readJson } from "../http";
import {
  loadRepo,
  param,
  type ApiContext,
  type ApiHandler,
  type RepoAccess,
} from "./handlers";

export const PROJECT_NOT_FOUND = "project not found";
export const COLUMN_NOT_FOUND = "column not found";
export const CARD_NOT_FOUND = "card not found";
export const ON_BOARD = "already on this board";
export const LAST_COLUMN = "a board keeps at least one column";

// The ids in a board's paths: hex, as the forms check them too.
export const PROJECT_ID = /^[0-9a-f]{12}$/;

const DEFAULT_COLUMNS = ["To do", "In progress", "Done"];

const CONTROL = /[\u0000-\u001f\u007f]/;

function newId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// One line of at most `max` characters, required unless `optional`.
function line(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || value.trim() === "")
    throw new HttpError("unprocessable", `${field} is required`);
  const text = value.trim();
  if (text.length > max || CONTROL.test(text))
    throw new HttpError(
      "unprocessable",
      `${field} must be at most ${max} characters, on one line`,
    );
  return text;
}

function parseDescription(given: unknown): string {
  if (given === undefined) return "";
  if (typeof given !== "string")
    throw new HttpError("unprocessable", "description must be a string");
  const value = given.trim();
  if (value.length > MAX_PROJECT_DESCRIPTION || CONTROL.test(value))
    throw new HttpError(
      "unprocessable",
      `description must be at most ${MAX_PROJECT_DESCRIPTION} characters, on one line`,
    );
  return value;
}

// A note: several lines and tabs are fine, as a card shows them.
function parseNote(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "")
    throw new HttpError("unprocessable", "note is required");
  const note = value.replace(/\r\n/g, "\n").trim();
  if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(note))
    throw new HttpError(
      "unprocessable",
      "note must not hold control characters",
    );
  if (note.length > MAX_PROJECT_NOTE)
    throw new HttpError(
      "unprocessable",
      `note must be at most ${MAX_PROJECT_NOTE} characters`,
    );
  return note;
}

function parseNumber(value: unknown, field: string): number {
  const number =
    typeof value === "string" && /^[1-9][0-9]{0,8}$/.test(value.trim())
      ? Number(value.trim())
      : value;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1)
    throw new HttpError("unprocessable", `${field} must be a number`);
  return number;
}

// A position in a list: a whole number, put in range by the caller.
function parsePosition(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value))
    throw new HttpError("unprocessable", "position must be a whole number");
  return value;
}

async function readObject(request: Request): Promise<Record<string, unknown>> {
  const body = await readJson<unknown>(request);
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new HttpError("unprocessable", "the body must be a JSON object");
  return body as Record<string, unknown>;
}

async function writer(context: ApiContext): Promise<RepoAccess> {
  const access = await loadRepo(context, "write");
  if (access.principal === null || access.principal.pat.scope === "read")
    throw new HttpError(
      "forbidden",
      "a read-only token cannot change projects",
    );
  return access;
}

function projectParam(context: ApiContext): string {
  const id = param(context, "id");
  if (!PROJECT_ID.test(id)) throw new HttpError("not_found", PROJECT_NOT_FOUND);
  return id;
}

// A board is one catalog value: notes in scripts that take several bytes
// a character must still fit.
function fits(board: ProjectBoard): ProjectBoard {
  if (byteLength(JSON.stringify(board)) > MAX_VALUE_BYTES)
    throw new HttpError(
      "unprocessable",
      "this board holds as much text as it can",
    );
  return board;
}

function existing(board: ProjectBoard | null): ProjectBoard {
  if (board === null) throw new HttpError("not_found", PROJECT_NOT_FOUND);
  return board;
}

function cardCount(board: ProjectBoard): number {
  return board.columns.reduce((sum, column) => sum + column.cards.length, 0);
}

function clamp(position: number, length: number): number {
  return Math.max(0, Math.min(position, length));
}

// `list` with `item` put at `position` (clamped), after taking it out
// wherever it was.
function placed<T extends { readonly id: string }>(
  list: readonly T[],
  item: T,
  position: number | undefined,
): T[] {
  const rest = list.filter((each) => each.id !== item.id);
  const at =
    position === undefined
      ? list.findIndex((each) => each.id === item.id) === -1
        ? rest.length
        : list.findIndex((each) => each.id === item.id)
      : clamp(position, rest.length);
  return [...rest.slice(0, at), item, ...rest.slice(at)];
}

async function summaryOf(
  context: ApiContext,
  repo: RepoRef,
  id: string,
): Promise<ProjectSummary> {
  const found = (await context.catalog.getProjects(repo)).find(
    (each) => each.id === id,
  );
  if (found === undefined) throw new HttpError("not_found", PROJECT_NOT_FOUND);
  return found;
}

// What a card shows of the issue or pull request it names: its title and
// state now, or that it is gone (moved to another repository, or never
// there after a repository's history was replaced).
interface Shown {
  readonly title: string;
  readonly state: string;
  readonly draft?: boolean;
}

async function lookup(
  catalog: Catalog,
  repo: RepoRef,
  board: ProjectBoard,
): Promise<Map<string, Shown>> {
  const wanted = [
    ...new Set(
      board.columns.flatMap((column) =>
        column.cards
          .filter((card) => card.kind !== "note")
          .map((card) => `${card.kind}:${card.number ?? 0}`),
      ),
    ),
  ];
  const shown = new Map<string, Shown>();
  for (let at = 0; at < wanted.length; at += 25) {
    const chunk = wanted.slice(at, at + 25);
    const found = await Promise.all(
      chunk.map(async (ref): Promise<Shown | null> => {
        const [kind, n] = ref.split(":") as [string, string];
        if (kind === "issue") {
          const issue = await catalog.getIssue(repo, Number(n));
          return issue === null || issue.transferred !== undefined
            ? null
            : { title: issue.title, state: issue.state };
        }
        const pull = await catalog.getPull(repo, Number(n));
        return pull === null
          ? null
          : {
              title: pull.title,
              state: pull.state,
              ...(pull.draft === true ? { draft: true } : {}),
            };
      }),
    );
    for (const [index, each] of found.entries())
      if (each !== null) shown.set(chunk[index] as string, each);
  }
  return shown;
}

async function boardView(
  context: ApiContext,
  repo: RepoRef,
  summary: ProjectSummary,
  board: ProjectBoard,
) {
  // A caller that only wants the change made (the board's forms, which
  // reload the board after) skips reading what each card names.
  const minimal = /\breturn=minimal\b/.test(
    context.request.headers.get("prefer") ?? "",
  );
  const shown = minimal ? null : await lookup(context.catalog, repo, board);
  return {
    ...summary,
    columns: board.columns.map((column) => ({
      id: column.id,
      name: column.name,
      cards: column.cards.map((card) => {
        if (card.kind === "note" || shown === null) return card;
        const found = shown.get(`${card.kind}:${card.number ?? 0}`);
        return found === undefined
          ? { ...card, missing: true }
          : { ...card, ...found };
      }),
    })),
  };
}

// GET /api/repos/:owner/:name/projects?state=open|closed|all: open by
// default, newest first, each with its count of columns and cards.
export const listProjects: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const state = context.url.searchParams.get("state") ?? "open";
  if (state !== "open" && state !== "closed" && state !== "all")
    throw new HttpError("unprocessable", "state must be open, closed or all");
  const projects = (await context.catalog.getProjects(repo))
    .filter((each) => state === "all" || each.state === state)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const counted = await Promise.all(
    projects.map(async (project) => {
      const board = await context.catalog.getProjectBoard(repo, project.id);
      return {
        ...project,
        columns: board?.columns.length ?? 0,
        cards: board === null ? 0 : cardCount(board),
      };
    }),
  );
  return json({ projects: counted });
};

// POST /api/repos/:owner/:name/projects: { title, description?,
// columns? (names; "To do", "In progress" and "Done" when left out) }
export const createProject: ApiHandler = async (context) => {
  const { repo, principal } = await writer(context);
  const body = await readObject(context.request);
  const title = line(body["title"], "title", MAX_PROJECT_TITLE);
  const description = parseDescription(body["description"]);
  const names =
    body["columns"] === undefined
      ? DEFAULT_COLUMNS
      : Array.isArray(body["columns"])
        ? body["columns"].map((name) =>
            line(name, "a column's name", MAX_PROJECT_COLUMN_NAME),
          )
        : (() => {
            throw new HttpError(
              "unprocessable",
              "columns must be a list of names",
            );
          })();
  if (names.length === 0 || names.length > MAX_PROJECT_COLUMNS)
    throw new HttpError(
      "unprocessable",
      `a board has from 1 to ${MAX_PROJECT_COLUMNS} columns`,
    );
  const summary: ProjectSummary = {
    id: newId(),
    title,
    description,
    state: "open",
    createdAt: new Date().toISOString(),
    createdBy: principal?.user.login ?? "",
  };
  // The board first, so the index never names a board that is not there;
  // a board the index then refuses is deleted again.
  const board = await context.catalog.updateProjectBoard(
    repo,
    summary.id,
    () => ({
      columns: names.map((name) => ({ id: newId(), name, cards: [] })),
    }),
  );
  try {
    await context.catalog.updateProjects(repo, (current) => {
      if (current.length >= MAX_PROJECTS_PER_REPO)
        throw new HttpError(
          "unprocessable",
          `a repository may have at most ${MAX_PROJECTS_PER_REPO} projects`,
        );
      const next = [...current, summary];
      if (byteLength(JSON.stringify(next)) > MAX_VALUE_BYTES)
        throw new HttpError(
          "unprocessable",
          "the repository's projects hold as much text as they can",
        );
      return next;
    });
  } catch (error) {
    await context.catalog.deleteProjectBoard(repo, summary.id);
    throw error;
  }
  return json(await boardView(context, repo, summary, board), 201);
};

// GET /api/repos/:owner/:name/projects/:id: the board, each card with the
// title and state of the issue or pull request it names.
export const getProject: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const id = projectParam(context);
  const [summary, board] = await Promise.all([
    summaryOf(context, repo, id),
    context.catalog.getProjectBoard(repo, id),
  ]);
  return json(await boardView(context, repo, summary, existing(board)));
};

// PATCH /api/repos/:owner/:name/projects/:id: { title?, description?,
// state? }
export const updateProject: ApiHandler = async (context) => {
  const { repo } = await writer(context);
  const id = projectParam(context);
  const body = await readObject(context.request);
  const title =
    body["title"] === undefined
      ? undefined
      : line(body["title"], "title", MAX_PROJECT_TITLE);
  const description =
    body["description"] === undefined
      ? undefined
      : parseDescription(body["description"]);
  const state = body["state"];
  if (state !== undefined && state !== "open" && state !== "closed")
    throw new HttpError("unprocessable", "state must be open or closed");
  const now = new Date().toISOString();
  let changed: ProjectSummary | undefined;
  await context.catalog.updateProjects(repo, (current) => {
    const found = current.find((each) => each.id === id);
    if (found === undefined)
      throw new HttpError("not_found", PROJECT_NOT_FOUND);
    let next: ProjectSummary = {
      ...found,
      ...(title !== undefined ? { title } : {}),
      ...(description !== undefined ? { description } : {}),
    };
    if (state === "closed" && found.state === "open")
      next = { ...next, state: "closed", closedAt: now };
    else if (state === "open" && found.state === "closed") {
      const { closedAt: _at, ...rest } = next;
      next = { ...rest, state: "open" };
    }
    changed = next;
    const all = current.map((each) => (each.id === id ? next : each));
    if (byteLength(JSON.stringify(all)) > MAX_VALUE_BYTES)
      throw new HttpError(
        "unprocessable",
        "the repository's projects hold as much text as they can",
      );
    return all;
  });
  const board = existing(await context.catalog.getProjectBoard(repo, id));
  return json(await boardView(context, repo, changed as ProjectSummary, board));
};

// DELETE /api/repos/:owner/:name/projects/:id: the board and its cards;
// the issues and pull requests they named stay as they are.
export const deleteProject: ApiHandler = async (context) => {
  const { repo } = await writer(context);
  const id = projectParam(context);
  await context.catalog.updateProjects(repo, (current) => {
    if (!current.some((each) => each.id === id))
      throw new HttpError("not_found", PROJECT_NOT_FOUND);
    return current.filter((each) => each.id !== id);
  });
  await context.catalog.deleteProjectBoard(repo, id);
  return noContent();
};

// Changes a board of a project in the index, then answers it as GET does.
async function changeBoard(
  context: ApiContext,
  repo: RepoRef,
  id: string,
  change: (board: ProjectBoard) => ProjectBoard,
  status = 200,
): Promise<Response> {
  const summary = await summaryOf(context, repo, id);
  const board = await context.catalog.updateProjectBoard(repo, id, (current) =>
    fits(change(existing(current))),
  );
  return json(await boardView(context, repo, summary, board), status);
}

function findColumn(board: ProjectBoard, id: string): ProjectColumn {
  const column = board.columns.find((each) => each.id === id);
  if (column === undefined) throw new HttpError("not_found", COLUMN_NOT_FOUND);
  return column;
}

// POST /api/repos/:owner/:name/projects/:id/columns: { name, position? }
export const addColumn: ApiHandler = async (context) => {
  const { repo } = await writer(context);
  const id = projectParam(context);
  const body = await readObject(context.request);
  const name = line(body["name"], "name", MAX_PROJECT_COLUMN_NAME);
  const position = parsePosition(body["position"]);
  return changeBoard(
    context,
    repo,
    id,
    (board) => {
      if (board.columns.length >= MAX_PROJECT_COLUMNS)
        throw new HttpError(
          "unprocessable",
          `a board may have at most ${MAX_PROJECT_COLUMNS} columns`,
        );
      return {
        columns: placed(
          board.columns,
          { id: newId(), name, cards: [] },
          position,
        ),
      };
    },
    201,
  );
};

// PATCH /api/repos/:owner/:name/projects/:id/columns/:column: { name?,
// position? }
export const updateColumn: ApiHandler = async (context) => {
  const { repo } = await writer(context);
  const id = projectParam(context);
  const columnId = param(context, "column");
  const body = await readObject(context.request);
  const name =
    body["name"] === undefined
      ? undefined
      : line(body["name"], "name", MAX_PROJECT_COLUMN_NAME);
  const position = parsePosition(body["position"]);
  return changeBoard(context, repo, id, (board) => {
    const column = findColumn(board, columnId);
    const next = { ...column, ...(name !== undefined ? { name } : {}) };
    return {
      columns:
        position === undefined
          ? board.columns.map((each) => (each.id === columnId ? next : each))
          : placed(board.columns, next, position),
    };
  });
};

// DELETE /api/repos/:owner/:name/projects/:id/columns/:column: the column
// and its cards. A board keeps at least one column.
export const deleteColumn: ApiHandler = async (context) => {
  const { repo } = await writer(context);
  const id = projectParam(context);
  const columnId = param(context, "column");
  return changeBoard(context, repo, id, (board) => {
    findColumn(board, columnId);
    if (board.columns.length === 1)
      throw new HttpError("unprocessable", LAST_COLUMN);
    return { columns: board.columns.filter((each) => each.id !== columnId) };
  });
};

// POST /api/repos/:owner/:name/projects/:id/cards: { column, issue? |
// pull? | note?, position? (the end of the column when left out) }
export const addCard: ApiHandler = async (context) => {
  const { repo, principal } = await writer(context);
  const id = projectParam(context);
  const body = await readObject(context.request);
  const column = typeof body["column"] === "string" ? body["column"] : "";
  const given = ["issue", "pull", "note"].filter(
    (field) => body[field] !== undefined && body[field] !== "",
  );
  if (given.length !== 1)
    throw new HttpError(
      "unprocessable",
      "a card names an issue, a pull request or a note",
    );
  const kind = given[0] as ProjectCard["kind"];
  const position = parsePosition(body["position"]);
  let card: ProjectCard = {
    id: newId(),
    kind,
    addedBy: principal?.user.login ?? "",
    addedAt: new Date().toISOString(),
  };
  if (kind === "note") card = { ...card, note: parseNote(body["note"]) };
  else {
    const number = parseNumber(body[kind], kind);
    if (kind === "issue") {
      const issue = await context.catalog.getIssue(repo, number);
      if (issue === null || issue.transferred !== undefined)
        throw new HttpError("not_found", `there is no issue #${number}`);
    } else if ((await context.catalog.getPull(repo, number)) === null)
      throw new HttpError("not_found", `there is no pull request #${number}`);
    card = { ...card, number };
  }
  return changeBoard(
    context,
    repo,
    id,
    (board) => {
      const target = findColumn(board, column);
      if (cardCount(board) >= MAX_PROJECT_CARDS)
        throw new HttpError(
          "unprocessable",
          `a board may have at most ${MAX_PROJECT_CARDS} cards`,
        );
      if (
        card.kind !== "note" &&
        board.columns.some((each) =>
          each.cards.some(
            (other) => other.kind === card.kind && other.number === card.number,
          ),
        )
      )
        throw new HttpError("conflict", ON_BOARD);
      return {
        columns: board.columns.map((each) =>
          each.id === target.id
            ? { ...each, cards: placed(each.cards, card, position) }
            : each,
        ),
      };
    },
    201,
  );
};

function findCard(
  board: ProjectBoard,
  id: string,
): { card: ProjectCard; column: ProjectColumn } {
  for (const column of board.columns) {
    const card = column.cards.find((each) => each.id === id);
    if (card !== undefined) return { card, column };
  }
  throw new HttpError("not_found", CARD_NOT_FOUND);
}

// PATCH /api/repos/:owner/:name/projects/:id/cards/:card: { column?,
// position?, note? (a note's text) }. A move to another column without a
// position puts the card at the end of it.
export const updateCard: ApiHandler = async (context) => {
  const { repo } = await writer(context);
  const id = projectParam(context);
  const cardId = param(context, "card");
  const body = await readObject(context.request);
  const to = body["column"];
  if (to !== undefined && typeof to !== "string")
    throw new HttpError("unprocessable", "column must be a column's id");
  const position = parsePosition(body["position"]);
  const note = body["note"] === undefined ? undefined : parseNote(body["note"]);
  return changeBoard(context, repo, id, (board) => {
    const { card, column } = findCard(board, cardId);
    if (note !== undefined && card.kind !== "note")
      throw new HttpError("unprocessable", "only a note card has text");
    const target = to === undefined ? column : findColumn(board, to);
    const next = { ...card, ...(note !== undefined ? { note } : {}) };
    return {
      columns: board.columns.map((each) => {
        if (each.id === target.id)
          return {
            ...each,
            cards:
              target.id === column.id
                ? placed(each.cards, next, position)
                : placed(each.cards, next, position ?? each.cards.length),
          };
        if (each.id === column.id)
          return {
            ...each,
            cards: each.cards.filter((other) => other.id !== cardId),
          };
        return each;
      }),
    };
  });
};

// DELETE /api/repos/:owner/:name/projects/:id/cards/:card: the card; the
// issue or pull request it named stays as it is.
export const deleteCard: ApiHandler = async (context) => {
  const { repo } = await writer(context);
  const id = projectParam(context);
  const cardId = param(context, "card");
  return changeBoard(context, repo, id, (board) => {
    findCard(board, cardId);
    return {
      columns: board.columns.map((each) => ({
        ...each,
        cards: each.cards.filter((card) => card.id !== cardId),
      })),
    };
  });
};
