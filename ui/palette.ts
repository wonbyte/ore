// The command palette in the browser: Ctrl+K (Cmd+K on a Mac) opens the
// dialog App renders (#palette), from anywhere, a text field included, as
// does the header's button. What it does once open (ui/palette-run.ts)
// is a chunk of its own, loaded when the browser is first idle or on
// first use, so it is not in the bundle every page waits for.

// On a Mac the palette is Cmd+K: Ctrl+K there is a text field's "delete
// to the end of the line".
const MAC = /Mac|iPhone|iPad/.test(navigator.platform);

type Run = typeof import("./palette-run");
let run: Promise<Run> | null = null;
// The chunk once it has loaded.
let ready: Run | null = null;

// The chunk, loaded once; a load that failed is tried again next time.
function load(): Promise<Run> {
  run ??= import("./palette-run").then(
    (module) => {
      module.install();
      ready = module;
      return module;
    },
    (error: unknown) => {
      run = null;
      throw error;
    },
  );
  return run;
}

function dialog(): HTMLDialogElement | null {
  const found = document.getElementById("palette");
  return found instanceof HTMLDialogElement ? found : null;
}

// Opens the palette. Before its chunk is here the dialog shows at once,
// its field taking what is typed (not the page's shortcuts), and Escape
// or Ctrl+K again closes it as ever; the chunk then fills it, if still
// open. A chunk from another deploy (a tab open across one) is not found:
// the palette then closes.
function show(palette: HTMLDialogElement): void {
  if (ready !== null) {
    ready.open(palette);
    return;
  }
  palette.showModal();
  palette.querySelector<HTMLInputElement>("#palette-input")?.focus();
  load().then(
    (module) => {
      if (palette.open) module.open(palette);
    },
    () => palette.close(),
  );
}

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
    const palette = dialog();
    if (palette === null) return;
    event.preventDefault();
    if (palette.open) palette.close();
    else show(palette);
  });
  addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element) || !target.closest("[data-open-palette]"))
      return;
    const palette = dialog();
    if (palette !== null && !palette.open) show(palette);
  });
  // Loaded ahead of use once the page has settled, so opening it is
  // instant; a browser without idle callbacks waits for the first use.
  if ("requestIdleCallback" in globalThis)
    requestIdleCallback(() => void load().catch(() => {}), { timeout: 5000 });
}
