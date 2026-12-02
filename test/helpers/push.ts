// Builds a receive-pack request body: the command list in pkt-line form
// followed by a packfile, exactly as `git push` sends it over smart HTTP.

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
