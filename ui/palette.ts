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

export function installPalette(): void {
  addEventListener("keydown", (event) => {
    if (event.isComposing || event.altKey || event.shiftKey) return;
    if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "k")
      return;
    const dialog = paletteDialog();
    if (dialog === null) return;
    event.preventDefault();
    if (dialog.open) dialog.close();
    else open(dialog);
  });
  addEventListener("click", (event) => {
    const target = event.target;
    if (target instanceof Element && target.closest("[data-open-palette]")) {
      const dialog = paletteDialog();
      if (dialog !== null && !dialog.open) open(dialog);
    }
  });
}

function paletteDialog(): HTMLDialogElement | null {
  const dialog = document.getElementById("palette");
  return dialog instanceof HTMLDialogElement ? dialog : null;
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
    tabs,
  };
}

// One palette per open: its state lives until it closes.
function open(dialog: HTMLDialogElement): void {
  const input = dialog.querySelector<HTMLInputElement>("#palette-input");
  const list = dialog.querySelector<HTMLUListElement>("#palette-list");
  if (input === null || list === null) return;
  const page = context();
  const commands = pageCommands(page);
  let rows: Command[] = [];
  let selected = 0;
  let found: Command[] = [];
  let foundFor = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let asked = 0;

  const render = () => {
    const text = input.value;
    rows = rank(commands, text, [
      ...(foundFor === text ? found : []),
      ...searchCommands(text, page.repo),
    ]);
    selected = Math.min(selected, Math.max(0, rows.length - 1));
    list.replaceChildren(
      ...rows.map((row, i) => {
        const item = document.createElement("li");
        item.id = `palette-option-${i}`;
        item.setAttribute("role", "option");
        item.setAttribute("aria-selected", String(i === selected));
        const title = document.createElement("span");
        title.className = "palette-title";
        title.textContent = row.title;
        const group = document.createElement("span");
        group.className = "palette-group";
        group.textContent = row.group;
        item.append(title, group);
        item.addEventListener("mousemove", () => {
          if (selected !== i) {
            selected = i;
            mark();
          }
        });
        item.addEventListener("click", () => go(row));
        return item;
      }),
    );
    if (rows.length === 0) {
      const empty = document.createElement("li");
      empty.className = "palette-empty";
      empty.textContent = "No commands match.";
      list.append(empty);
    }
    mark();
  };
  const mark = () => {
    for (const [i, item] of [...list.children].entries())
      if (item.getAttribute("role") === "option")
        item.setAttribute("aria-selected", String(i === selected));
    input.setAttribute(
      "aria-activedescendant",
      rows.length === 0 ? "" : `palette-option-${selected}`,
    );
    list.children[selected]?.scrollIntoView({ block: "nearest" });
  };
  // Repositories matching the text, once typing pauses; a later answer
  // replaces an earlier one, and an answer for older text is dropped.
  const ask = () => {
    clearTimeout(timer);
    const text = input.value;
    if (text.trim() === "") return;
    timer = setTimeout(async () => {
      const ticket = ++asked;
      try {
        const response = await fetch(
          `/api/search?type=repositories&q=${encodeURIComponent(text)}`,
        );
        if (!response.ok || ticket !== asked) return;
        const body = (await response.json()) as Found;
        found = (body.repositories ?? []).slice(0, MAX_FOUND).map((repo) => ({
          title: `${repo.owner}/${repo.name}`,
          href: `/${repo.owner}/${repo.name}`,
          group: "Repository",
        }));
        foundFor = text;
        if (input.value === text && dialog.open) render();
      } catch {
        // Nothing found is what the palette shows anyway.
      }
    }, PAUSE_MS);
  };
  const go = (row: Command) => {
    dialog.close();
    follow(row.href);
    if (row.then !== undefined) arrive(row.href, row.then);
  };

  const onInput = () => {
    selected = 0;
    render();
    ask();
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (rows.length === 0) return;
      const by = event.key === "ArrowDown" ? 1 : -1;
      selected = (selected + by + rows.length) % rows.length;
      mark();
    } else if (event.key === "Enter") {
      event.preventDefault();
      const row = rows[selected];
      if (row !== undefined) go(row);
    }
  };
  const onClose = () => {
    clearTimeout(timer);
    asked++;
    input.removeEventListener("input", onInput);
    input.removeEventListener("keydown", onKey);
  };
  input.addEventListener("input", onInput);
  input.addEventListener("keydown", onKey);
  dialog.addEventListener("close", onClose, { once: true });
  input.value = "";
  render();
  dialog.showModal();
  input.focus();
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
