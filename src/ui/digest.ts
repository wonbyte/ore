// A short digest of text, the same in the browser and the Worker, so an
// edit form can say which text it showed and the server can refuse to
// overwrite a newer one. Not a security measure: FNV-1a over UTF-16
// code units, twice with different offsets, as 16 hex digits.

export function textDigest(text: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193) >>> 0;
    b = Math.imul(b ^ code, 0x01000193 ^ 0x5bd1e995) >>> 0;
  }
  return a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0");
}

// What an issue's or pull request's edit form showed: title and body.
export function editedDigest(title: string | null, body: string): string {
  return textDigest(title === null ? body : `${title}\u0000${body}`);
}

// What the branch rules forms showed: the rules as JSON with every
// object's keys sorted, so the page's decoded copy and the stored one
// digest alike.
export function rulesDigest(rules: unknown): string {
  const sorted = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(sorted)
      : typeof value === "object" && value !== null
        ? Object.fromEntries(
            Object.entries(value)
              .filter(([, entry]) => entry !== undefined)
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([key, entry]) => [key, sorted(entry)]),
          )
        : value;
  return textDigest(JSON.stringify(sorted(rules)));
}
