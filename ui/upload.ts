// The upload page (src/ui/pages/Upload.ts): files dropped anywhere on its
// drop zone go into the zone's file input, as if chosen, and the zone
// lists what is chosen. Without this script the input still works when
// clicked (or dropped on directly).

export function installUpload(): void {
  const zoneOf = (event: Event): HTMLElement | null =>
    (event.target as Element | null)?.closest<HTMLElement>(
      "form.upload .dropzone",
    ) ?? null;
  const inputOf = (zone: HTMLElement) =>
    zone.querySelector<HTMLInputElement>('input[type="file"]');

  const show = (zone: HTMLElement) => {
    const input = inputOf(zone);
    const list = zone.querySelector<HTMLElement>("[data-chosen]");
    if (input === null || list === null) return;
    const files = [...(input.files ?? [])];
    const bytes = files.reduce((total, file) => total + file.size, 0);
    list.textContent =
      files.length === 0
        ? ""
        : `${files.length === 1 ? files[0]!.name : `${files.length} files`} · ${
            bytes < 1024 * 1024
              ? `${Math.max(1, Math.round(bytes / 1024))} KB`
              : `${(bytes / 1024 / 1024).toFixed(1)} MB`
          }`;
  };

  document.addEventListener("dragover", (event) => {
    const zone = zoneOf(event);
    if (zone === null || !event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    zone.classList.add("dragging");
  });
  document.addEventListener("dragleave", (event) => {
    const zone = zoneOf(event);
    if (zone !== null && !zone.contains(event.relatedTarget as Node | null))
      zone.classList.remove("dragging");
  });
  document.addEventListener("drop", (event) => {
    const zone = zoneOf(event);
    if (zone === null) return;
    // Never opened by the browser in place of the page.
    event.preventDefault();
    zone.classList.remove("dragging");
    const input = inputOf(zone);
    const files = event.dataTransfer?.files;
    if (input === null || files === undefined || files.length === 0) return;
    input.files = files;
    show(zone);
  });
  document.addEventListener("change", (event) => {
    const zone = zoneOf(event);
    if (zone !== null) show(zone);
  });
}
