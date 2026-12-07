// Failure drill: what a person sees through ore's API, web pages and git
// when stratadb is unhealthy. Each request runs through ore's real fetch
// handler with an env whose STRATADB binding misbehaves the way stratadb
// can: unreachable, overloaded (503), rate limited (429) or in read-only
// maintenance mode. The faults live in this file's env only, so other test
// files (which share the fake stratadb) never see them.
//
// What must hold, whatever the fault:
// - ore answers 503 with Retry-After, never a 500 or a hang;
// - API errors keep ore's JSON shape; pages stay HTML;
// - nothing is half-written: once stratadb is back, a retry works.

import {
  createExecutionContext,
  env,
  waitOnExecutionContext,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { BASE, createRepo, createUser, unique } from "./helpers/api";

type Fault = "down" | "busy" | "rate_limited" | "read_only";

function strataError(status: number, code: string, retryAfter: string) {
  return Response.json(
    { error: code, reason: `drill: ${code}`, requestId: "drill" },
    { status, headers: { "retry-after": retryAfter } },
  );
}

/** The real fake stratadb behind a fault. */
function faulty(fault: Fault): Fetcher {
  return {
    async fetch(input: RequestInfo | URL, init?: RequestInit) {
      const request = new Request(input, init);
      switch (fault) {
        case "down":
          throw new TypeError("Network connection lost.");
        case "busy":
          return strataError(503, "overloaded", "0");
        case "rate_limited":
          return strataError(429, "rate_limited", "0");
        case "read_only": {
          const write =
            request.method === "PUT" ||
            request.method === "DELETE" ||
            (request.method === "POST" &&
              new URL(request.url).pathname === "/transactions/commit");
          if (write) return strataError(503, "read_only", "30");
          return env.STRATADB.fetch(request);
        }
      }
    },
    connect() {
      throw new Error("not used");
    },
  } as unknown as Fetcher;
}

/** Like helpers/api `call`, against an env whose stratadb has `fault`. */
async function callWith(
  fault: Fault,
  method: string,
  path: string,
  options: {
    token?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<Response> {
  const headers = new Headers(options.headers);
  if (options.token !== undefined)
    headers.set("authorization", `Bearer ${options.token}`);
  let body: string | null = null;
  if (options.body !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(options.body);
  }
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${BASE}${path}`, { method, headers, body }),
    { ...env, STRATADB: faulty(fault) },
    ctx,
  );
  const bytes = await response.arrayBuffer();
  await waitOnExecutionContext(ctx);
  return new Response(
    [204, 304].includes(response.status) ? null : bytes,
    response,
  );
}

/** ore's answer to an outage: 503, Retry-After, and its error shape. */
async function expectUnavailable(response: Response, kind: "json" | "html") {
  expect(response.status).toBe(503);
  expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
  const type = response.headers.get("content-type") ?? "";
  if (kind === "json") {
    expect(type).toContain("application/json");
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ error: "unavailable" });
    expect(typeof body["reason"]).toBe("string");
  } else {
    expect(type).toContain("text/html");
    const page = await response.text();
    expect(page).toMatch(/<html/i);
    expect(page).toContain("ore can't reach its data");
  }
}

describe("stratadb failure drill", () => {
  for (const fault of ["down", "busy", "rate_limited"] as const) {
    it(`answers 503 with Retry-After when stratadb is ${fault}`, async () => {
      const user = await createUser();
      const repo = await createRepo(user);
      const path = `/api/repos/${user.login}/${repo}`;

      await expectUnavailable(
        await callWith(fault, "GET", path, { token: user.token }),
        "json",
      );
      await expectUnavailable(
        await callWith(fault, "GET", `/${user.login}/${repo}`),
        "html",
      );
      await expectUnavailable(
        await callWith(
          fault,
          "GET",
          `/${user.login}/${repo}.git/info/refs?service=git-upload-pack`,
          {
            headers: {
              authorization: `Basic ${btoa(`${user.login}:${user.token}`)}`,
            },
          },
        ),
        "json",
      );
      await expectUnavailable(
        await callWith(fault, "PUT", `${path}/star`, { token: user.token }),
        "json",
      );
    });
  }

  it("keeps serving reads in read-only mode and refuses writes cleanly", async () => {
    const user = await createUser();
    const repo = await createRepo(user);

    const read = await callWith(
      "read_only",
      "GET",
      `/api/repos/${user.login}/${repo}`,
      { token: user.token },
    );
    expect(read.status).toBe(200);

    const name = unique("r");
    await expectUnavailable(
      await callWith("read_only", "POST", "/api/repos", {
        token: user.token,
        body: { name },
      }),
      "json",
    );

    // Nothing half-made: the repository does not exist, and creating it
    // again once stratadb is back works.
    const missing = await callWith(
      "read_only",
      "GET",
      `/api/repos/${user.login}/${name}`,
      { token: user.token },
    );
    expect(missing.status).toBe(404);
    expect((await createRepo(user, name)).length).toBeGreaterThan(0);
  });
});
