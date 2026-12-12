// The clients of ore's OAuth server (src/auth/oauth.ts) and the redirect
// URIs they may use. A client is one of two kinds, both public (no
// secret: token_endpoint_auth_method "none", PKCE in its place):
//
// - a Client ID Metadata Document: the client_id is an https URL, and
//   the JSON document there names the client and its redirect URIs. ore
//   fetches it with care (https only, no IP literals or local names, no
//   redirects, five seconds, 16 KiB) and keeps it five minutes in this
//   Worker instance. The document must give its own URL as client_id.
// - a client registered with Dynamic Client Registration (RFC 7591) at
//   /oauth/register: ore stores what it said (src/catalog/model.ts,
//   OAuthClientRecord) and gives it a random client_id.
//
// Neither is verified: a client's name is its own claim, and the consent
// page says so and shows where approving sends the user. Only the host a
// metadata document was fetched from is known to be the client's.

import type { Catalog } from "../catalog/catalog";
import { randomString } from "./pat";

export const MAX_CLIENT_NAME = 100;
export const MAX_REDIRECT_URIS = 10;
const MAX_REDIRECT_URI = 512;
const MAX_CLIENT_ID_URL = 512;
const MAX_DOCUMENT_BYTES = 16 * 1024;
const FETCH_TIMEOUT_MS = 5000;
const CACHE_MS = 5 * 60 * 1000;
const MAX_CACHED = 200;
// A registration nobody approves is forgotten after a week.
export const UNAPPROVED_CLIENT_TTL_SECONDS = 7 * 24 * 60 * 60;

export interface OAuthClient {
  readonly id: string;
  // What it calls itself (unverified).
  readonly name: string;
  readonly redirectUris: readonly string[];
  // "metadata": a Client ID Metadata Document at the client_id's URL;
  // "registered": registered here with RFC 7591.
  readonly kind: "metadata" | "registered";
}

// Schemes a redirect URI may never use: they run script, read local
// files or name no application. http is allowed only to a loopback
// address (RFC 8252, section 7.3).
const FORBIDDEN_SCHEMES = new Set([
  "javascript:",
  "data:",
  "vbscript:",
  "file:",
  "blob:",
  "filesystem:",
  "about:",
  "ws:",
  "wss:",
  "ftp:",
  "mailto:",
]);

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

// Why a redirect URI cannot be registered, or null when it can: https
// anywhere, http to a loopback address only, or an app's own scheme
// (com.example.app:/callback); never one that runs script, and never a
// fragment.
export function redirectUriProblem(value: unknown): string | null {
  if (typeof value !== "string" || value === "")
    return "a redirect URI must be a non-empty string";
  if (value.length > MAX_REDIRECT_URI)
    return `a redirect URI is at most ${MAX_REDIRECT_URI} characters`;
  if (/[\0-\x20\x7f]/.test(value))
    return "a redirect URI has no spaces or control characters";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "a redirect URI must be an absolute URI";
  }
  if (url.hash !== "" || value.includes("#"))
    return "a redirect URI has no fragment";
  if (url.username !== "" || url.password !== "")
    return "a redirect URI has no user name or password";
  if (!/^[a-z][a-z0-9+.-]*:$/.test(url.protocol))
    return "a redirect URI's scheme is not valid";
  if (FORBIDDEN_SCHEMES.has(url.protocol))
    return `a redirect URI may not use ${url.protocol}`;
  if (url.protocol === "http:" && !LOOPBACK.has(url.hostname))
    return "an http redirect URI must be to localhost, 127.0.0.1 or [::1]; use https";
  return null;
}

// Where a redirect URI sends the browser, for the consent page and its
// form-action: an http(s) origin, or an app's scheme.
export function redirectTarget(uri: string): {
  readonly label: string;
  readonly source: string;
} {
  const url = new URL(uri);
  if (url.protocol === "https:" || url.protocol === "http:")
    return { label: url.host, source: url.origin };
  return {
    label: `${url.protocol} (an app on your device)`,
    source: url.protocol,
  };
}

// Whether a client_id is a metadata document's URL (else a registered
// client's id).
export function isMetadataClientId(clientId: string): boolean {
  return clientId.startsWith("https://");
}

// Why a client_id URL may not be fetched, or null when it may: https,
// a host name with a dot (no IP literal, no local name), the default
// port, a path, no user, query or fragment, and not ore itself.
export function clientIdUrlProblem(clientId: string, self: URL): string | null {
  if (clientId.length > MAX_CLIENT_ID_URL) return "client_id is too long";
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return "client_id is not a URL";
  }
  if (url.href !== clientId) return "client_id must be a normalized URL";
  if (url.protocol !== "https:") return "client_id must be an https URL";
  if (url.username !== "" || url.password !== "")
    return "client_id has no user name or password";
  if (url.search !== "" || url.hash !== "")
    return "client_id has no query or fragment";
  if (url.port !== "") return "client_id uses the default port";
  if (url.pathname === "/" || url.pathname.split("/").includes(".."))
    return "client_id must have a path";
  const host = url.hostname.toLowerCase();
  if (
    host.startsWith("[") ||
    /^[0-9.]+$/.test(host) ||
    !host.includes(".") ||
    /\.(localhost|local|internal|lan|home|arpa)$/.test(host)
  )
    return "client_id's host must be a public domain name";
  if (host === self.hostname.toLowerCase())
    return "client_id cannot be on ore itself";
  return null;
}

export class ClientError extends Error {
  // The RFC 7591 error code, for a registration refused.
  readonly code: "invalid_client_metadata" | "invalid_redirect_uri";

  constructor(
    message: string,
    code:
      | "invalid_client_metadata"
      | "invalid_redirect_uri" = "invalid_client_metadata",
  ) {
    super(message);
    this.name = "ClientError";
    this.code = code;
  }
}

interface Cached {
  readonly at: number;
  readonly client: OAuthClient;
}
const documents = new Map<string, Cached>();

async function readLimited(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (reader === undefined) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_DOCUMENT_BYTES) {
      await reader.cancel();
      throw new ClientError("the client's metadata document is too large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

// The client a metadata document describes, checked; ClientError when it
// cannot be fetched or does not describe a client ore can serve.
export function parseClientDocument(
  clientId: string,
  document: unknown,
): OAuthClient {
  if (
    typeof document !== "object" ||
    document === null ||
    Array.isArray(document)
  )
    throw new ClientError(
      "the client's metadata document is not a JSON object",
    );
  const doc = document as Record<string, unknown>;
  if (doc["client_id"] !== clientId)
    throw new ClientError(
      "the client's metadata document names another client_id",
    );
  const method = doc["token_endpoint_auth_method"];
  if (method !== undefined && method !== "none")
    throw new ClientError(
      'ore serves public clients only: token_endpoint_auth_method must be "none"',
    );
  if (doc["client_secret"] !== undefined)
    throw new ClientError("a metadata document must not hold a client_secret");
  const uris = redirectUris(doc["redirect_uris"]);
  return {
    id: clientId,
    name: clientName(doc["client_name"], new URL(clientId).host),
    redirectUris: uris,
    kind: "metadata",
  };
}

async function fetchClientDocument(clientId: string): Promise<OAuthClient> {
  let response: Response;
  try {
    response = await fetch(clientId, {
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch {
    throw new ClientError(
      "the client's metadata document could not be fetched",
    );
  }
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new ClientError(
      `the client's metadata document answered ${response.status}`,
    );
  }
  const text = await readLimited(response);
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    throw new ClientError("the client's metadata document is not JSON");
  }
  return parseClientDocument(clientId, document);
}

// The client a client_id names, or ClientError.
export async function findClient(
  catalog: Catalog,
  clientId: string,
  self: URL,
  now = Date.now(),
): Promise<OAuthClient> {
  if (isMetadataClientId(clientId)) {
    const problem = clientIdUrlProblem(clientId, self);
    if (problem !== null) throw new ClientError(problem);
    const cached = documents.get(clientId);
    if (cached !== undefined && now - cached.at < CACHE_MS)
      return cached.client;
    const client = await fetchClientDocument(clientId);
    documents.delete(clientId);
    documents.set(clientId, { at: now, client });
    if (documents.size > MAX_CACHED)
      documents.delete(documents.keys().next().value as string);
    return client;
  }
  if (!/^[a-z0-9]{24}$/.test(clientId)) throw new ClientError("unknown client");
  const record = await catalog.getOAuthClient(clientId);
  if (record === null) throw new ClientError("unknown client");
  return {
    id: record.id,
    name: record.name,
    redirectUris: record.redirectUris,
    kind: "registered",
  };
}

// For tests: forget the cached documents.
export function forgetClientDocuments(): void {
  documents.clear();
}

export function newClientId(): string {
  return randomString(24);
}

function redirectUris(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_REDIRECT_URIS
  )
    throw new ClientError(
      `redirect_uris must list 1 to ${MAX_REDIRECT_URIS} URIs`,
      "invalid_redirect_uri",
    );
  for (const uri of value) {
    const problem = redirectUriProblem(uri);
    if (problem !== null)
      throw new ClientError(problem, "invalid_redirect_uri");
  }
  return [...new Set(value as string[])];
}

function clientName(value: unknown, fallback: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== "string")
    throw new ClientError("client_name must be a string");
  // One line of printable text: a name cannot pose as the page around it.
  const name = value
    .replace(/[\0-\x1f\x7f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, "")
    .trim();
  if (name === "") return fallback;
  return name.length > MAX_CLIENT_NAME ? name.slice(0, MAX_CLIENT_NAME) : name;
}

export interface Registration {
  readonly name: string;
  readonly redirectUris: readonly string[];
}

// A Dynamic Client Registration request (RFC 7591), checked: public
// clients using the authorization code with PKCE, and refresh tokens.
export function parseRegistration(body: unknown): Registration {
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new ClientError("the registration must be a JSON object");
  const doc = body as Record<string, unknown>;
  const method = doc["token_endpoint_auth_method"];
  if (method !== undefined && method !== "none")
    throw new ClientError(
      'ore registers public clients only: token_endpoint_auth_method must be "none"',
    );
  const grants = doc["grant_types"];
  if (
    grants !== undefined &&
    (!Array.isArray(grants) ||
      !grants.every(
        (grant) => grant === "authorization_code" || grant === "refresh_token",
      ))
  )
    throw new ClientError(
      "grant_types may list only authorization_code and refresh_token",
    );
  const responses = doc["response_types"];
  if (
    responses !== undefined &&
    (!Array.isArray(responses) || !responses.every((type) => type === "code"))
  )
    throw new ClientError('response_types may list only "code"');
  const uris = redirectUris(doc["redirect_uris"]);
  return {
    name: clientName(
      doc["client_name"],
      new URL(uris[0] as string).host || "unnamed app",
    ),
    redirectUris: uris,
  };
}
