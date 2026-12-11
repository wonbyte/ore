// Builds a receive-pack request body: the command list in pkt-line form
// followed by a packfile, exactly as `git push` sends it over smart HTTP.

import { vi } from "vitest";
import { concatBytes, encodePkt, FLUSH_PKT } from "../../src/pktline";
import type { GitObject } from "./git-objects";
import { packfile } from "./git-objects";

export const ZERO = "0".repeat(40);

export interface PushCommand {
  readonly ref: string;
  readonly oldOid: string;
  readonly newOid: string;
}

export interface PushBodyOptions {
  // Object ids for "shallow" lines sent ahead of the commands.
  readonly shallow?: readonly string[];
}

export async function pushBody(
  commands: readonly PushCommand[],
  objects: readonly GitObject[],
  capabilities = "report-status side-band-64k agent=ore-test",
  options: PushBodyOptions = {},
): Promise<Uint8Array> {
  const lines: Uint8Array[] = (options.shallow ?? []).map((oid) =>
    encodePkt(`shallow ${oid}\n`),
  );
  commands.forEach((command, index) =>
    lines.push(
      encodePkt(
        `${command.oldOid} ${command.newOid} ${command.ref}${index === 0 ? `\0${capabilities}` : ""}\n`,
      ),
    ),
  );
  lines.push(FLUSH_PKT);
  // git sends a packfile unless every command is a delete; with no new
  // objects it is the empty pack (header plus checksum).
  const needsPack = commands.some((command) => command.newOid !== ZERO);
  if (objects.length > 0 || needsPack) lines.push(await packfile(objects));
  return concatBytes(lines);
}

export async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes])
    .stream()
    .pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// Runs `body` while repository storage answers the first push with a
// status report that names no ref ("unpack ok" alone, in side-band-64k
// framing), after applying the push in full: a storage that leaves refs
// out of its report, which the proxy must not take to mean "not applied".
// Later pushes (the proxy's own reverts) get the storage's real report.
export async function withReportNamingNoRef<T>(
  body: () => Promise<T>,
): Promise<T> {
  const passThrough = globalThis.fetch.bind(globalThis);
  let silenced = false;
  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        input instanceof Request
          ? input.url
          : input instanceof URL
            ? input.href
            : input;
      const response = await passThrough(input, init);
      if (silenced || !url.endsWith("/git-receive-pack")) return response;
      silenced = true;
      await response.arrayBuffer();
      const inner = concatBytes([encodePkt("unpack ok\n"), FLUSH_PKT]);
      return new Response(
        concatBytes([
          encodePkt(concatBytes([new Uint8Array([1]), inner])),
          FLUSH_PKT,
        ]),
        { status: 200 },
      );
    },
  );
  try {
    return await body();
  } finally {
    vi.unstubAllGlobals();
  }
}
