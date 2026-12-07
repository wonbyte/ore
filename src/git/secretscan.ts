// The lines a change adds, read from storage and scanned for credentials
// (secrets.ts). A change is two trees: what a ref pointed at before and
// after (or, for a new ref, the default branch and the new tip). Only the
// net change is scanned, so a credential added and removed again within
// the same push is not seen; one that lands in the ref's content is.
//
// Bounded like the diffs (diff.ts): at most MAX_SCAN_FILES files and
// MAX_SCAN_BYTES read, no file over MAX_SCAN_FILE_BYTES, binary files
// skipped. A scan cut short by a bound says so (`complete: false`).

import { diffTrees, lineOrigins, textLines, type TreeReader } from "./diff";
import { scanLines, type AddedLine, type SecretFinding } from "./secrets";

export const MAX_SCAN_FILES = 300;
export const MAX_SCAN_FILE_BYTES = 1024 * 1024;
export const MAX_SCAN_BYTES = 16 * 1024 * 1024;
// Findings reported per scan: enough to say what to fix.
export const MAX_FINDINGS = 20;

export interface BlobReader extends TreeReader {
  readBlob(hash: string): Promise<Blob | null>;
}

export interface ScanResult {
  readonly findings: readonly SecretFinding[];
  // False when a bound skipped files or lines.
  readonly complete: boolean;
}

// What one scan may still read, shared by every ref of a push so the
// bounds hold for the push as a whole.
export interface ScanBudget {
  files: number;
  bytes: number;
  findings: number;
}

export function scanBudget(): ScanBudget {
  return {
    files: MAX_SCAN_FILES,
    bytes: MAX_SCAN_BYTES,
    findings: MAX_FINDINGS,
  };
}

// Regular files only: links and submodules hold no file text.
const FILE_MODES = new Set(["100644", "100755"]);

// `skip`: fingerprints already allowed, which are neither reported nor
// counted against the findings bound.
export async function scanChange(
  reader: BlobReader,
  oldTree: string | null,
  newTree: string,
  skip: ReadonlySet<string> = new Set(),
  budget: ScanBudget = scanBudget(),
): Promise<ScanResult> {
  const diff = await diffTrees(reader, oldTree, newTree);
  let complete = !diff.truncated;
  const findings: SecretFinding[] = [];
  const read = async (hash: string): Promise<Uint8Array | null> => {
    const blob = await reader.readBlob(hash);
    if (blob === null) return null;
    if (blob.size > MAX_SCAN_FILE_BYTES || blob.size > budget.bytes) {
      complete = false;
      return null;
    }
    budget.bytes -= blob.size;
    return new Uint8Array(await blob.arrayBuffer());
  };
  const files = diff.files.filter(
    (file) =>
      file.newOid !== undefined &&
      FILE_MODES.has(file.newMode ?? "") &&
      file.status !== "deleted",
  );
  for (const file of files) {
    if (budget.files <= 0 || budget.findings <= 0) {
      complete = false;
      break;
    }
    budget.files -= 1;
    const after = await read(file.newOid as string);
    if (after === null) continue;
    const beforeBytes =
      file.oldOid !== undefined && FILE_MODES.has(file.oldMode ?? "")
        ? await read(file.oldOid)
        : null;
    const found = await scanFile(file.path, after, beforeBytes, skip);
    findings.push(...found.slice(0, budget.findings));
    budget.findings -= found.length;
  }
  return { findings, complete };
}

// One file's findings: its lines that `before` does not have (all of them
// for a new file, an unreadable old one, or one with too many edits to
// diff). A private key block with any added line counts from its header,
// so a key swapped in under an old header is found. Binary files have
// none.
export async function scanFile(
  path: string,
  after: Uint8Array,
  before: Uint8Array | null,
  skip: ReadonlySet<string> = new Set(),
): Promise<SecretFinding[]> {
  if (after.byteLength > MAX_SCAN_FILE_BYTES) return [];
  const text = textLines(after);
  if (text === null) return [];
  const old =
    before === null || before.byteLength > MAX_SCAN_FILE_BYTES
      ? null
      : textLines(before);
  const origins = old === null ? null : lineOrigins(old, text);
  const isAdded = (index: number) => origins === null || origins[index] === -1;
  const headers = new Set<number>();
  if (origins !== null)
    for (let index = 0; index < text.lines.length; index += 1) {
      if (!PRIVATE_KEY_HEADER.test(text.lines[index] as string)) continue;
      for (let at = index; at < text.lines.length; at += 1) {
        if (isAdded(at)) {
          headers.add(index);
          break;
        }
        if (
          at > index &&
          /-----END [A-Z ]*PRIVATE KEY/.test(text.lines[at] as string)
        )
          break;
      }
    }
  const added: AddedLine[] = text.lines.flatMap((line, index) =>
    isAdded(index) || headers.has(index)
      ? [{ number: index + 1, text: line }]
      : [],
  );
  return scanLines(path, added, text.lines, skip);
}

const PRIVATE_KEY_HEADER = /-----BEGIN [A-Z ]*PRIVATE KEY/;

export interface FileEdit {
  readonly path: string;
  // The version the edit replaces, when the file existed.
  readonly oldOid: string | null;
  readonly bytes: Uint8Array;
}

// The findings in files ore is about to commit itself (a browser edit, an
// upload, applied suggestions): their new bytes against the versions in
// storage.
export async function scanEdits(
  reader: Pick<BlobReader, "readBlob">,
  edits: readonly FileEdit[],
  skip: ReadonlySet<string> = new Set(),
): Promise<ScanResult> {
  const findings: SecretFinding[] = [];
  let complete = edits.length <= MAX_SCAN_FILES;
  for (const edit of edits.slice(0, MAX_SCAN_FILES)) {
    let before: Uint8Array | null = null;
    if (edit.oldOid !== null) {
      const blob = await reader.readBlob(edit.oldOid);
      if (blob !== null && blob.size <= MAX_SCAN_FILE_BYTES)
        before = new Uint8Array(await blob.arrayBuffer());
    }
    findings.push(...(await scanFile(edit.path, edit.bytes, before, skip)));
    if (findings.length >= MAX_FINDINGS) {
      complete = false;
      break;
    }
  }
  return { findings: findings.slice(0, MAX_FINDINGS), complete };
}
