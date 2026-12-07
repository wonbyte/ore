// Project boards (src/ui/pages/Projects.ts): a writer drags a card to a
// place in any column, and the board's hidden move form posts it, as the
// arrow buttons beside each card do. The page reloads on the post's
// redirect, so the board shown is the board as stored.

export function installBoard(): void {
  let dragged: HTMLElement | null = null;

  const marker = document.createElement("li");
  marker.className = "card-drop";
  marker.setAttribute("aria-hidden", "true");

  // The list a pointer is over, and the place in it: before the first
  // card whose middle is below the pointer.
  const target = (
    event: DragEvent,
  ): { list: HTMLOListElement; column: string; position: number } | null => {
    const column = (event.target as Element | null)?.closest<HTMLElement>(
      "[data-board] [data-column]",
    );
    const list = column?.querySelector<HTMLOListElement>("ol.cards");
    if (column == null || list == null) return null;
    const cards = [
      ...list.querySelectorAll<HTMLElement>(":scope > li[data-card]"),
    ].filter((card) => card !== dragged);
    let position = cards.length;
    for (const [index, card] of cards.entries()) {
      const box = card.getBoundingClientRect();
      if (event.clientY < box.top + box.height / 2) {
        position = index;
        break;
      }
    }
    return { list, column: column.dataset["column"] ?? "", position };
  };

  // Where the pointer went down: dragstart fires on the card even when
  // the drag began on a control inside it, so that is checked instead.
  let pressed: Element | null = null;
  document.addEventListener(
    "pointerdown",
    (event) => {
      pressed = event.target as Element | null;
    },
    true,
  );

  // A card with its menu open is not draggable, so the note's text can
  // be selected; it is again once the menu closes. ("toggle" does not
  // bubble: it is caught on its way down.)
  document.addEventListener(
    "toggle",
    (event) => {
      const card = (event.target as Element | null)?.closest<HTMLElement>(
        "[data-board] li[data-card]",
      );
      if (card == null || !card.hasAttribute("draggable")) return;
      card.draggable = card.querySelector("details[open]") === null;
    },
    true,
  );

  document.addEventListener("dragstart", (event) => {
    const card = (event.target as Element | null)?.closest<HTMLElement>(
      "[data-board] li[data-card][draggable]",
    );
    if (card == null) return;
    // A link drags as a link.
    if ((event.target as Element).closest("a") !== null) return;
    // A drag begun on a control, or on a card with its menu open (where
    // a note is being edited), selects text rather than moving the card.
    if (
      pressed?.closest("button, input, textarea, select, summary, label") !=
        null ||
      card.querySelector("details[open]") !== null
    ) {
      event.preventDefault();
      return;
    }
    dragged = card;
    card.classList.add("dragging");
    event.dataTransfer?.setData("text/plain", card.dataset["card"] ?? "");
    if (event.dataTransfer !== null) event.dataTransfer.effectAllowed = "move";
  });

  document.addEventListener("dragover", (event) => {
    if (dragged === null) return;
    const place = target(event);
    if (place === null) return;
    event.preventDefault();
    if (event.dataTransfer !== null) event.dataTransfer.dropEffect = "move";
    const cards = [
      ...place.list.querySelectorAll<HTMLElement>(":scope > li[data-card]"),
    ].filter((card) => card !== dragged);
    place.list.insertBefore(marker, cards[place.position] ?? null);
  });

  const end = () => {
    dragged?.classList.remove("dragging");
    dragged = null;
    marker.remove();
  };

  document.addEventListener("drop", (event) => {
    if (dragged === null) return;
    const place = target(event);
    const form = document.querySelector<HTMLFormElement>(
      "form[data-board-move]",
    );
    const card = dragged.dataset["card"] ?? "";
    end();
    if (place === null || form === null) return;
    event.preventDefault();
    const set = (name: string, value: string) => {
      const field = form.elements.namedItem(name);
      if (field instanceof HTMLInputElement) field.value = value;
    };
    set("card", card);
    set("column", place.column);
    set("position", String(place.position));
    form.submit();
  });

  document.addEventListener("dragend", end);
}
