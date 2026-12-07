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

  document.addEventListener("dragstart", (event) => {
    const card = (event.target as Element | null)?.closest<HTMLElement>(
      "[data-board] li[data-card][draggable]",
    );
    // A drag that starts on a link or a form control is that element's.
    if (
      card == null ||
      (event.target as Element).closest(
        "a, button, input, textarea, select, details",
      ) !== null
    )
      return;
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
