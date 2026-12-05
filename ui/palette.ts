// The command palette in the browser: Ctrl+K (Cmd+K on a Mac) opens the
// dialog App renders (#palette), from anywhere, a text field included.
// Typing filters the page's commands (src/ui/palette.ts), adds searches
// across ore, and, after a pause, repositories that match; arrow keys
// move, Enter goes, Escape closes.

import {
  pageCommands,
  rank,
  searchCommands,
  MAX_FOUND,
  type Command,
} from "../src/ui/palette";
import { act, follow } from "./shortcuts";

// Waits this long after typing stops before asking for repositories.
const PAUSE_MS = 150;
// How long a command's follow-up shortcut waits for its page.
const ARRIVE_MS = 3000;

interface Found {
  readonly repositories?: readonly {
    readonly owner: string;
    readonly name: string;
    readonly description: string;
  }[];
}

// On a Mac the palette is Cmd+K: Ctrl+K there is a text field's "delete
// to the end of the line".
const MAC = /Mac|iPhone|iPad/.test(navigator.platform);

// What one opening of the palette knows. Listeners are attached once, to
// the document, and read the current state: a dialog's close event is
// queued, so it may arrive after the palette has opened again.
interface State {
  readonly page: ReturnType<typeof context>;
  readonly commands: readonly Command[];
  rows: Command[];
  selected: number;
  found: Command[];
  foundFor: string;
}

let state: State | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
// Bumped per question and on every open and close: an answer for an
// older ticket is dropped.
let ticket = 0;

export function installPalette(): void {
  // The header button says which key it is here.
  for (const key of document.querySelectorAll("[data-open-palette] kbd"))
    if (MAC) key.textContent = "⌘ K";
  addEventListener("keydown", (event) => {
    if (event.isComposing || event.altKey || event.shiftKey) return;
    const modifier = MAC
      ? event.metaKey && !event.ctrlKey
      : event.ctrlKey && !event.metaKey;
    if (!modifier || event.key.toLowerCase() !== "k") return;
    const dialog = paletteDialog();
    if (dialog === null) return;
    event.preventDefault();
    if (dialog.open) dialog.close();
    else open(dialog);
  });
  addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.closest("[data-open-palette]")) {
      const dialog = paletteDialog();
      if (dialog !== null && !dialog.open) open(dialog);
      return;
    }
    const option = target.closest<HTMLElement>("#palette-list [data-index]");
    const row = state?.rows[Number(option?.dataset["index"])];
    if (option !== null && row !== undefined) go(row);
  });
  addEventListener("mousemove", (event) => {
    const target = event.target;
    if (state === null || !(target instanceof Element)) return;
    const option = target.closest<HTMLElement>("#palette-list [data-index]");
    const index = Number(option?.dataset["index"]);
    if (option !== null && index !== state.selected) {
      state.selected = index;
      mark();
    }
  });
  addEventListener("input", (event) => {
    if (!isInput(event.target) || state === null) return;
    state.selected = 0;
    render();
    ask();
  });
  addEventListener("keydown", (event) => {
    if (!isInput(event.target) || state === null) return;
    // Enter that ends an input method's composition is the method's.
    if (event.isComposing || event.keyCode === 229) return;
    const { rows } = state;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (rows.length === 0) return;
      const by = event.key === "ArrowDown" ? 1 : -1;
      state.selected = (state.selected + by + rows.length) % rows.length;
      mark();
    } else if (event.key === "Enter") {
      event.preventDefault();
      const row = rows[state.selected];
      if (row !== undefined) go(row);
    }
  });
  // Closing (Escape, a command, Ctrl+K again) drops a pending question.
  addEventListener(
    "close",
    (event) => {
      if (event.target === paletteDialog()) {
        clearTimeout(timer);
        ticket++;
      }
    },
    true,
  );
}

function isInput(target: EventTarget | null): target is HTMLInputElement {
  return target instanceof HTMLInputElement && target.id === "palette-input";
}

function paletteDialog(): HTMLDialogElement | null {
  const dialog = document.getElementById("palette");
  return dialog instanceof HTMLDialogElement ? dialog : null;
}

function parts() {
  const dialog = paletteDialog();
  const input = dialog?.querySelector<HTMLInputElement>("#palette-input");
  const list = dialog?.querySelector<HTMLUListElement>("#palette-list");
  return dialog && input && list ? { dialog, input, list } : null;
}

// What the page offers, read from it when the palette opens.
function context() {
  const header = document.querySelector<HTMLElement>(".repo-header");
  const repo = header?.dataset["repo"] ?? null;
  const tabs = [
    ...(header?.querySelectorAll<HTMLAnchorElement>("nav.tabs a[href]") ?? []),
  ].map((tab) => [tab.textContent?.trim() ?? "", tab.pathname] as const);
  return {
    signedIn: document.querySelector("header.top .who") !== null,
    repo,
    archived: header?.dataset["archived"] !== undefined,
    tabs,
  };
}

function open(dialog: HTMLDialogElement): void {
  const found = parts();
  if (found === null) return;
  clearTimeout(timer);
  ticket++;
  const page = context();
  state = {
    page,
    commands: pageCommands(page),
    rows: [],
    selected: 0,
    found: [],
    foundFor: "",
  };
  found.input.value = "";
  render();
  dialog.showModal();
  found.input.focus();
}

function render(): void {
  const found = parts();
  if (found === null || state === null) return;
  const { input, list } = found;
  const text = input.value;
  state.rows = rank(state.commands, text, [
    ...(state.foundFor === text ? state.found : []),
    ...searchCommands(text, state.page.repo, state.page.signedIn),
  ]);
  state.selected = Math.min(state.selected, Math.max(0, state.rows.length - 1));
  list.replaceChildren(
    ...state.rows.map((row, i) => {
      const item = document.createElement("li");
      item.id = `palette-option-${i}`;
      item.dataset["index"] = String(i);
      item.setAttribute("role", "option");
      const title = document.createElement("span");
      title.className = "palette-title";
      title.textContent = row.title;
      const group = document.createElement("span");
      group.className = "palette-group";
      group.textContent = row.group;
      item.append(title, group);
      return item;
    }),
  );
  if (state.rows.length === 0) {
    const empty = document.createElement("li");
    empty.className = "palette-empty";
    empty.textContent = "No commands match.";
    list.append(empty);
  }
  mark();
}

function mark(): void {
  const found = parts();
  if (found === null || state === null) return;
  const { input, list } = found;
  const selected = state.selected;
  for (const item of list.querySelectorAll<HTMLElement>("[data-index]"))
    item.setAttribute(
      "aria-selected",
      String(Number(item.dataset["index"]) === selected),
    );
  input.setAttribute(
    "aria-activedescendant",
    state.rows.length === 0 ? "" : `palette-option-${selected}`,
  );
  list
    .querySelector(`#palette-option-${selected}`)
    ?.scrollIntoView({ block: "nearest" });
}

// Repositories matching the text, once typing pauses; a later answer
// replaces an earlier one, and one for older text is dropped.
function ask(): void {
  clearTimeout(timer);
  const input = parts()?.input;
  const text = input?.value ?? "";
  if (text.trim() === "") return;
  const mine = ++ticket;
  timer = setTimeout(async () => {
    try {
      const response = await fetch(
        `/api/search?type=repositories&q=${encodeURIComponent(text)}`,
      );
      if (!response.ok || mine !== ticket || state === null) return;
      const body = (await response.json()) as Found;
      if (mine !== ticket || state === null) return;
      state.found = (body.repositories ?? [])
        .slice(0, MAX_FOUND)
        .map((repo) => ({
          title: `${repo.owner}/${repo.name}`,
          href: `/${repo.owner}/${repo.name}`,
          group: "Repository",
        }));
      state.foundFor = text;
      if (input?.value === text) render();
    } catch {
      // Nothing found is what the palette shows anyway.
    }
  }, PAUSE_MS);
}

function go(row: Command): void {
  paletteDialog()?.close();
  state = null;
  follow(row.href);
  if (row.then !== undefined) arrive(row.href, row.then);
}

// Once the page at `href` has rendered, acts on its shortcut `keys` (as
// typing it would); gives up after ARRIVE_MS.
function arrive(href: string, keys: string): void {
  const path = new URL(href, location.href).pathname;
  const until = Date.now() + ARRIVE_MS;
  const look = () => {
    const target =
      location.pathname === path
        ? document.querySelector<HTMLElement>(
            `main [data-hotkey="${CSS.escape(keys)}"]`,
          )
        : null;
    if (target !== null) act(target);
    else if (Date.now() < until) requestAnimationFrame(look);
  };
  requestAnimationFrame(look);
}
