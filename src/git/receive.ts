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
  concatBytes,
  decodeText,
  encodePkt,
  FLUSH_PKT,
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
  // Object ids from the client's "shallow" lines, in order. They matter to
  // the server's connectivity check and are re-emitted when the command
  // section is rewritten.
  readonly shallow: readonly string[];
}

// Rebuilds the head of a receive-pack body (everything before the
// packfile) for a subset of the original commands: the shallow lines, the
// commands with the capability list on the first, the flush, and the push
// options when the client sent them. A body made of this plus the
// original packfile is what the proxy forwards when it drops refused refs
// from a non-atomic push.
export function encodeCommandSection(
  push: PushRequest,
  commands: readonly RefCommand[],
): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const oid of push.shallow) parts.push(encodePkt(`shallow ${oid}\n`));
  commands.forEach((command, index) => {
    const capabilities =
      index === 0 && push.capabilities.length > 0
        ? `\0${push.capabilities.join(" ")}`
        : "";
    parts.push(
      encodePkt(
        `${command.oldOid} ${command.newOid} ${command.ref}${capabilities}\n`,
      ),
    );
  });
  parts.push(FLUSH_PKT);
  if (push.capabilities.includes("push-options")) {
    for (const option of push.pushOptions) parts.push(encodePkt(`${option}\n`));
    parts.push(FLUSH_PKT);
  }
  return concatBytes(parts);
}

// What a receive-pack body can be: a push, or git's probe.
//
// When a request body is larger than its http.postBuffer (1 MiB by
// default), git first sends a probe: the same POST with a body of just a
// flush-pkt ("0000"), to find out whether authentication is needed before
// it streams the real body with chunked encoding (probe_rpc in
// remote-curl.c). The probe carries no commands and must be answered with
// a plain 200, or git aborts the push.
export type ReceivePackBody =
  | { readonly kind: "push"; readonly push: PushRequest }
  | { readonly kind: "probe" };

// Upper bounds on the part of a push the proxy reads and holds in memory.
// The command section must fit in the bytes the inspected tee branch is
// allowed to run ahead of the forwarded branch. Artifacts accepts at most
// 1 MiB of ref updates per push, so a legitimate push never comes close.
export const MAX_COMMAND_SECTION_BYTES = 1024 * 1024;
export const MAX_COMMANDS = 10_000;
export const MAX_PUSH_OPTIONS = 100;

function tooLarge(what: string): HttpError {
  return new HttpError(
    "payload_too_large",
    `${what} exceeds what one push may carry`,
  );
}

async function nextPkt(reader: PktReader): Promise<Pkt> {
  try {
    const pkt = await reader.next();
    if (reader.consumed > MAX_COMMAND_SECTION_BYTES)
      throw tooLarge("the command list");
    return pkt;
  } catch (error) {
    if (error instanceof PktLineError)
      throw new HttpError("bad_request", error.message);
    throw error;
  }
}

function pktText(pkt: Pkt & { kind: "data" }): string {
  const text = decodeText(pkt.payload);
  return text.endsWith("\n") ? text.slice(0, -1) : text;
}

// Command-list lines are decoded strictly. Storage applies the ref name
// as the client's bytes, while policy, reverts and rewritten command
// sections use the decoded string re-encoded as UTF-8; a lossy decode
// would turn bytes that are not UTF-8 into U+FFFD, and a revert would then
// name a different ref than the one storage updated.
const strictDecoder = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

function commandLineText(pkt: Pkt & { kind: "data" }): string {
  let text: string;
  try {
    text = strictDecoder.decode(pkt.payload);
  } catch {
    throw new HttpError("bad_request", "push command line is not valid UTF-8");
  }
  return text.endsWith("\n") ? text.slice(0, -1) : text;
}

// Reads the head of a receive-pack request body. The reader is left
// positioned at the packfile; the caller normally cancels it.
export async function parseReceivePackBody(
  reader: PktReader,
): Promise<ReceivePackBody> {
  const commands: RefCommand[] = [];
  const seen = new Set<string>();
  let capabilities: string[] = [];
  let first = true;
  const shallow: string[] = [];

  for (;;) {
    const pkt = await nextPkt(reader);
    if (pkt.kind === "flush") break;
    if (pkt.kind === "eof")
      throw new HttpError(
        "bad_request",
        "push body ends inside the command list",
      );
    if (pkt.kind !== "data")
      throw new HttpError(
        "bad_request",
        `unexpected ${pkt.kind} packet in the command list`,
      );
    const line = commandLineText(pkt);

    // A client with a shallow clone announces its shallow boundaries before
    // the commands. They matter to the server's connectivity check, not to
    // policy, so they are forwarded and otherwise ignored.
    if (line.startsWith("shallow ")) {
      const oid = line.slice("shallow ".length);
      if (!first || !isValidOid(oid)) {
        throw new HttpError("bad_request", "invalid shallow line in push");
      }
      shallow.push(oid);
      continue;
    }

    // The first command carries "\0" and the capability list, so every
    // check on the command itself looks at the text before the NUL.
    const nul = line.indexOf("\0");
    const commandText = nul === -1 ? line : line.slice(0, nul);

    // Signed pushes wrap the commands in a certificate; the first line is
    // "push-cert\0<capabilities>". Policy would need to parse and verify
    // the certificate; neither is supported.
    if (commandText === "push-cert" || commandText.startsWith("push-cert ")) {
      throw new HttpError(
        "unprocessable",
        "signed pushes (push-cert) are not supported",
      );
    }

    if (first) {
      if (nul !== -1) {
        capabilities = line
          .slice(nul + 1)
          .split(" ")
          .filter((capability) => capability.length > 0);
      }
      first = false;
    } else if (nul !== -1) {
      throw new HttpError(
        "bad_request",
        "capabilities may only follow the first command",
      );
    }
    const command = parseCommand(commandText);
    if (seen.has(command.ref)) {
      throw new HttpError(
        "bad_request",
        `ref ${command.ref} is named twice in one push`,
      );
    }
    seen.add(command.ref);
    commands.push(command);
    if (commands.length > MAX_COMMANDS)
      throw tooLarge(`a list of more than ${MAX_COMMANDS} ref updates`);
  }

  if (commands.length === 0) {
    // Exactly "0000" and nothing after it is git's probe. Anything else
    // that names no ref is a malformed push.
    const after = await nextPkt(reader);
    if (shallow.length === 0 && after.kind === "eof") return { kind: "probe" };
    throw new HttpError("bad_request", "push carries no ref update commands");
  }

  const pushOptions: string[] = [];
  if (capabilities.includes("push-options")) {
    for (;;) {
      const pkt = await nextPkt(reader);
      if (pkt.kind === "flush") break;
      if (pkt.kind !== "data")
        throw new HttpError("bad_request", "push options end unexpectedly");
      pushOptions.push(pktText(pkt));
      if (pushOptions.length > MAX_PUSH_OPTIONS)
        throw tooLarge(`more than ${MAX_PUSH_OPTIONS} push options`);
    }
  }

  return {
    kind: "push",
    push: { commands, capabilities, pushOptions, shallow },
  };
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
