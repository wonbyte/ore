// Errors carry a stable machine code beside the kind and the reason
// (src/errors.ts): the kind itself, or a narrower code from the closed
// list, documented in docs/api.md and the OpenAPI description.

import { describe, expect, it } from "vitest";
import { ERROR_KINDS, HttpError, kindOf, STABLE_CODES } from "../src/errors";
import { call, createRepo, createUser, unique } from "./helpers/api";
import apiDoc from "../docs/api.md?raw";

const KINDS = Object.keys(ERROR_KINDS);
const CODES = [...KINDS, ...Object.keys(STABLE_CODES)];

async function refusal(
  response: Response,
  status: number,
  code: string,
): Promise<void> {
  expect(response.status).toBe(status);
  const body = (await response.json()) as Record<string, unknown>;
  expect(body).toMatchObject({
    error: kindOf(code as never),
    code,
    reason: expect.any(String),
    requestId: response.headers.get("x-request-id"),
  });
  expect(CODES).toContain(body["code"]);
  expect(KINDS).toContain(body["error"]);
}

describe("error codes", () => {
  it("are on representative refusals, each from the closed list", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const repo = `${owner.login}/${name}`;

    await refusal(
      await call("GET", "/api/no-such-thing"),
      404,
      "no_such_route",
    );
    await refusal(
      await call("DELETE", "/api/user", { token: owner.token }),
      400,
      "method_not_allowed",
    );
    await refusal(
      await call("POST", "/api/repos", {
        token: owner.token,
        headers: { "content-type": "application/json" },
        rawBody: "{not json",
      }),
      400,
      "invalid_json",
    );
    await refusal(
      await call("POST", "/api/repos", { token: owner.token }),
      400,
      "body_required",
    );
    await refusal(
      await call("POST", "/api/repos", { body: { name: unique("r") } }),
      401,
      "authentication_required",
    );
    await refusal(
      await call("GET", `/api/repos/${owner.login}/${unique("missing")}`, {
        token: owner.token,
      }),
      404,
      "repository_not_found",
    );
    // A kind with no narrower code answers the kind as its code.
    await refusal(
      await call("POST", `/api/repos/${repo}/issues`, {
        token: owner.token,
        body: { title: "" },
      }),
      422,
      "unprocessable",
    );

    const readOnly = (await (
      await call("POST", "/api/user/tokens", {
        token: owner.token,
        body: { scope: "write" },
      })
    ).json()) as { token: string };
    await refusal(
      await call("POST", "/api/user/tokens", {
        token: readOnly.token,
        body: { scope: "read" },
      }),
      403,
      "admin_scope_required",
    );
    const limited = (await (
      await call("POST", "/api/user/tokens", {
        token: owner.token,
        body: { scope: "write", actions: ["issues:write"] },
      })
    ).json()) as { token: string };
    await refusal(
      await call("PUT", `/api/repos/${repo}/branches/x`, {
        token: limited.token,
        body: { target: "main" },
      }),
      403,
      "token_restricted",
    );

    expect(
      (await call("PUT", `/api/repos/${repo}/archive`, { token: owner.token }))
        .status,
    ).toBe(200);
    await refusal(
      await call("POST", `/api/repos/${repo}/issues`, {
        token: owner.token,
        body: { title: "t" },
      }),
      403,
      "repository_archived",
    );
  });

  it("send the kind's code unless a narrower one is given, and only one of that kind", () => {
    expect(new HttpError("conflict", "x").stable).toBe("conflict");
    expect(
      new HttpError("conflict", "x", {}, undefined, "rules_changed").stable,
    ).toBe("rules_changed");
    expect(
      () => new HttpError("forbidden", "x", {}, undefined, "rules_changed"),
    ).toThrow();
  });

  it("are all documented in docs/api.md", () => {
    for (const code of CODES) expect(apiDoc, code).toContain(`\`${code}\``);
  });
});
