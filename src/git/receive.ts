// Parsing of the two ends of a push (gitprotocol-pack, gitprotocol-http):
//
//   request  = *shallow-line command-list [push-options] packfile
//   response = unpack-status *command-status flush
//
// The request is the interesting one. The command list says exactly which
// refs the client wants to change and from what, so the proxy can decide
// about a push before a single byte of the packfile reaches Artifacts.

import { HttpError } from "../errors";
import {
  decodeText,
  PktLineError,
  PktReader,
  splitSideband,
  type Pkt,
} from "../pktline";
import { isValidOid, isValidRefName, ZERO_OID } from "./refs";

export interface RefCommand {
  readonly ref: string;
  readonly oldOid: string;
  readonly newOid: string;
  readonly kind: "create" | "update" | "delete";
}

export interface PushRequest {
  readonly commands: readonly RefCommand[];
  // Capabilities the client chose, from the first command line.
  readonly capabilities: readonly string[];
  // Lines from `git push --push-option`; present only when the client
  // advertised the push-options capability.
  readonly pushOptions: readonly string[];
}

// Reads the head of a receive-pack request body. The reader is left
// positioned at the packfile; the caller normally cancels it.
export async function parsePushRequest(
  reader: PktReader,
): Promise<PushRequest> {
  const commands: RefCommand[] = [];
  let capabilities: string[] = [];
  let first = true;

  for (;;) {
    let line: string | null;
    try {
      line = await reader.nextLine();
    } catch (error) {
      if (error instanceof PktLineError)
        throw new HttpError("bad_request", error.message);
      throw error;
    }
    if (line === null) break;

    // A client with a shallow clone announces its shallow boundaries before
    // the commands. They matter to the server's connectivity check, not to
    // policy, so they are forwarded and otherwise ignored.
    if (line.startsWith("shallow ")) {
      if (!isValidOid(line.slice("shallow ".length))) {
        throw new HttpError("bad_request", "invalid shallow line in push");
      }
      continue;
    }
    // Signed pushes wrap the commands in a certificate. Policy would need
    // to parse the certificate body and verify it; neither is supported.
    if (line === "push-cert" || line.startsWith("push-cert ")) {
      throw new HttpError(
        "unprocessable",
        "signed pushes (push-cert) are not supported",
      );
    }

    let commandText = line;
    if (first) {
      // The first command carries "\0" and the capability list.
      const nul = line.indexOf("\0");
      if (nul !== -1) {
        commandText = line.slice(0, nul);
        capabilities = line
          .slice(nul + 1)
          .split(" ")
          .filter((capability) => capability.length > 0);
      }
      first = false;
    } else if (line.includes("\0")) {
      throw new HttpError(
        "bad_request",
        "capabilities may only follow the first command",
      );
    }
    commands.push(parseCommand(commandText));
  }

  if (commands.length === 0) {
    throw new HttpError("bad_request", "push carries no ref update commands");
  }
  const seen = new Set<string>();
  for (const command of commands) {
    if (seen.has(command.ref)) {
      throw new HttpError(
        "bad_request",
        `ref ${command.ref} is named twice in one push`,
      );
    }
    seen.add(command.ref);
  }

  const pushOptions: string[] = [];
  if (capabilities.includes("push-options")) {
    for (;;) {
      const option = await reader.nextLine();
      if (option === null) break;
      pushOptions.push(option);
    }
  }

  return { commands, capabilities, pushOptions };
}

function parseCommand(text: string): RefCommand {
  const parts = text.split(" ");
  if (parts.length !== 3) {
    throw new HttpError("bad_request", "malformed ref update command");
  }
  const [oldOid, newOid, ref] = parts as [string, string, string];
  if (!isValidOid(oldOid) || !isValidOid(newOid)) {
    throw new HttpError(
      "bad_request",
      `malformed object id in command for ${ref}`,
    );
  }
  if (!isValidRefName(ref)) {
    throw new HttpError("bad_request", `invalid ref name "${ref}"`);
  }
  if (oldOid === ZERO_OID && newOid === ZERO_OID) {
    throw new HttpError("bad_request", `command for ${ref} changes nothing`);
  }
  const kind =
    oldOid === ZERO_OID ? "create" : newOid === ZERO_OID ? "delete" : "update";
  return { ref, oldOid, newOid, kind };
}

export interface RefResult {
  readonly ref: string;
  readonly ok: boolean;
  readonly reason?: string;
}

export interface PushReport {
  readonly unpackOk: boolean;
  readonly unpackMessage: string;
  readonly results: readonly RefResult[];
}

// Parses the server's status report (report-status / report-status-v2).
// With side-band-64k the report is the band-1 payload of the packets;
// progress and error bands are skipped. Anything that does not parse is
// treated as "nothing confirmed", never as success.
export async function parsePushReport(
  stream: ReadableStream<Uint8Array>,
  sideband: boolean,
): Promise<PushReport> {
  const reader = new PktReader(stream);
  const lines: string[] = [];
  try {
    if (sideband) {
      // Band-1 bytes are themselves a pkt-line stream, possibly split across
      // several side-band packets, so they are reassembled first.
      const inner: Uint8Array[] = [];
      for (;;) {
        const pkt = await reader.next();
        if (pkt.kind === "eof") break;
        if (pkt.kind !== "data") continue;
        const { band, payload } = splitSideband(pkt.payload);
        if (band === 1) inner.push(payload);
      }
      const innerReader = new PktReader(bytesToStream(inner));
      await collectLines(innerReader, lines);
    } else {
      await collectLines(reader, lines);
    }
  } catch (error) {
    if (error instanceof PktLineError) {
      return {
        unpackOk: false,
        unpackMessage: `unparseable status report: ${error.message}`,
        results: [],
      };
    }
    throw error;
  } finally {
    await reader.cancel().catch(() => undefined);
  }

  const first = lines[0];
  if (first === undefined || !first.startsWith("unpack ")) {
    return {
      unpackOk: false,
      unpackMessage: "missing unpack status",
      results: [],
    };
  }
  const unpackMessage = first.slice("unpack ".length);
  const results: RefResult[] = [];
  for (const line of lines.slice(1)) {
    if (line.startsWith("ok ")) {
      results.push({ ref: line.slice(3), ok: true });
    } else if (line.startsWith("ng ")) {
      const rest = line.slice(3);
      const space = rest.indexOf(" ");
      results.push(
        space === -1
          ? { ref: rest, ok: false, reason: "rejected" }
          : {
              ref: rest.slice(0, space),
              ok: false,
              reason: rest.slice(space + 1),
            },
      );
    }
    // "option ..." lines of report-status-v2 refine the preceding ok; they
    // carry nothing policy needs.
  }
  return { unpackOk: unpackMessage === "ok", unpackMessage, results };
}

async function collectLines(reader: PktReader, into: string[]): Promise<void> {
  for (;;) {
    const pkt: Pkt = await reader.next();
    if (pkt.kind === "eof" || pkt.kind === "flush") break;
    if (pkt.kind === "data") {
      const text = decodeText(pkt.payload);
      into.push(text.endsWith("\n") ? text.slice(0, -1) : text);
    }
  }
}

function bytesToStream(
  chunks: readonly Uint8Array[],
): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}
