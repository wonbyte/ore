// Drives the Worker's fetch handler directly with a fresh execution
// context per call, and waits for its waitUntil work (push bookkeeping)
// before returning, so tests observe the finished state.

import {
  createExecutionContext,
  env,
  waitOnExecutionContext,
} from "cloudflare:test";
import worker from "../../src/index";

export const BASE = "http://ore.test";

export interface CallOptions {
  readonly token?: string;
  readonly admin?: boolean;
  readonly body?: unknown;
  readonly rawBody?: BodyInit;
  readonly headers?: Record<string, string>;
  // The Worker's bindings, when not the suite's (an install without
  // ore-ci: test/ci-disabled.test.ts).
  readonly env?: Env;
}

export async function call(
  method: string,
  path: string,
  options: CallOptions = {},
): Promise<Response> {
  const headers = new Headers(options.headers);
  if (options.admin === true)
    headers.set("authorization", `Bearer ${env.ADMIN_TOKEN}`);
  else if (options.token !== undefined)
    headers.set("authorization", `Bearer ${options.token}`);
  let body: BodyInit | null = null;
  if (options.body !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(options.body);
  } else if (options.rawBody !== undefined) {
    body = options.rawBody;
  }
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${BASE}${path}`, { method, headers, body }),
    options.env ?? env,
    ctx,
  );
  // Buffer the body so that streams from the proxy are fully consumed
  // before the context is waited on.
  const bytes = await response.arrayBuffer();
  const nullBody = [101, 204, 205, 304].includes(response.status);
  const buffered = new Response(nullBody ? null : bytes, response);
  await waitOnExecutionContext(ctx);
  return buffered;
}

export function unique(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export interface TestUser {
  readonly login: string;
  readonly token: string;
}

export async function createUser(siteAdmin = false): Promise<TestUser> {
  const login = unique("u");
  const response = await call("POST", "/admin/users", {
    admin: true,
    body: { login, siteAdmin },
  });
  if (response.status !== 201)
    throw new Error(
      `createUser failed: ${response.status} ${await response.text()}`,
    );
  const body = (await response.json()) as { token: string };
  return { login, token: body.token };
}

export async function createRepo(
  user: TestUser,
  name = unique("r"),
  extra: Record<string, unknown> = {},
): Promise<string> {
  const response = await call("POST", "/api/repos", {
    token: user.token,
    body: { name, ...extra },
  });
  if (response.status !== 201)
    throw new Error(
      `createRepo failed: ${response.status} ${await response.text()}`,
    );
  return name;
}

export function basic(token: string): string {
  return `Basic ${btoa(`x:${token}`)}`;
}

// Polls until `check` returns a value other than undefined, for state that
// arrives asynchronously (Durable Object alarm, then queue consumer).
export async function waitFor<T>(
  check: () => Promise<T | undefined>,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

// Ends in the fake ore-ci, as passed, every run of `repo` that reached it
// (of one trigger when given), so the owner's places in CI are free for
// the next run (src/ci/active.ts). No callback: the next admission asks
// ore-ci, finds them finished and frees their places.
export async function finishRuns(
  token: string,
  repo: string,
  trigger?: string,
): Promise<void> {
  const { runs } = (await (
    await call("GET", `/api/repos/${repo}/ci/runs`, { token })
  ).json()) as { runs: { id: string | null; trigger: string }[] };
  for (const run of runs)
    if (run.id !== null && (trigger === undefined || run.trigger === trigger))
      await env.CI.fetch(`http://ci/__test/runs/${run.id}`, {
        method: "POST",
        body: JSON.stringify({ status: "passed" }),
      });
}
