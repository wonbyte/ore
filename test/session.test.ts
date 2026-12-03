// Browser sessions: a token posted to /login becomes a session cookie that
// authenticates reads of the JSON API, and nothing else.

import { describe, expect, it } from "vitest";
import { safeNext } from "../src/api/session";
import { BASE, call, createRepo, createUser } from "./helpers/api";

function form(fields: Record<string, string>): string {
  return new URLSearchParams(fields).toString();
}

async function signIn(
  token: string,
  extra: Record<string, string> = {},
  headers: Record<string, string> = { origin: BASE },
): Promise<Response> {
  return call("POST", "/login", {
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...headers,
    },
    rawBody: form({ token, ...extra }),
  });
}

function cookieOf(response: Response): string {
  const header = response.headers.get("set-cookie") ?? "";
  return header.split(";")[0] as string;
}

describe("sessions", () => {
  it("signs in with a token and reads the API with the cookie", async () => {
    const user = await createUser();
    const name = await createRepo(user, undefined, { visibility: "private" });
    const response = await signIn(user.token, { next: `/${user.login}` });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`/${user.login}`);
    const setCookie = response.headers.get("set-cookie") ?? "";
    expect(setCookie).toMatch(/^ore_session=[a-z0-9]{16}\.[a-z0-9]{40}; /);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    // The token never appears in the cookie.
    expect(setCookie).not.toContain(user.token);
    const cookie = cookieOf(response);

    const me = await call("GET", "/api/user", { headers: { cookie } });
    expect(me.status).toBe(200);
    expect(((await me.json()) as { user: { login: string } }).user.login).toBe(
      user.login,
    );
    expect(
      (
        await call("GET", `/api/repos/${user.login}/${name}`, {
          headers: { cookie },
        })
      ).status,
    ).toBe(200);

    // Writes and git ignore the cookie.
    expect(
      (
        await call("POST", "/api/repos", {
          headers: { cookie },
          body: { name: "made-by-cookie" },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await call(
          "GET",
          `/${user.login}/${name}.git/info/refs?service=git-upload-pack`,
          { headers: { cookie } },
        )
      ).status,
    ).toBe(401);

    // Signing out ends the session.
    const out = await call("POST", "/logout", {
      headers: { cookie, origin: BASE },
    });
    expect(out.status).toBe(303);
    expect(out.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(
      (await call("GET", "/api/user", { headers: { cookie } })).status,
    ).toBe(401);
  });

  it("ends with the token it was started with", async () => {
    const user = await createUser();
    const minted = await call("POST", "/api/user/tokens", {
      token: user.token,
      body: { label: "browser", scope: "read" },
    });
    const { token, id } = (await minted.json()) as {
      token: string;
      id: string;
    };
    const cookie = cookieOf(await signIn(token));
    expect(
      (await call("GET", "/api/user", { headers: { cookie } })).status,
    ).toBe(200);
    await call("DELETE", `/api/user/tokens/${id}`, { token: user.token });
    expect(
      (await call("GET", "/api/user", { headers: { cookie } })).status,
    ).toBe(401);
  });

  it("refuses bad tokens, other origins and forged cookies", async () => {
    const user = await createUser();
    const bad = await signIn("ore_0000000000000000_" + "0".repeat(40), {
      next: "/x",
    });
    expect(bad.status).toBe(303);
    expect(bad.headers.get("location")).toBe("/login?error=invalid&next=%2Fx");
    expect(bad.headers.get("set-cookie")).toBeNull();
    expect((await signIn("nonsense")).headers.get("location")).toContain(
      "error=invalid",
    );
    expect(
      (await signIn(user.token, {}, { origin: "https://evil.example" })).status,
    ).toBe(403);
    expect((await signIn(user.token, {}, {})).status).toBe(403);
    expect(
      (
        await call("POST", "/login", {
          headers: { origin: BASE },
          body: { token: user.token },
        })
      ).status,
    ).toBe(422);

    // A token with a control character is refused, not a server error.
    expect((await signIn("ore_abc\ndef")).headers.get("location")).toContain(
      "error=invalid",
    );
    const cookie = cookieOf(await signIn(user.token));
    const forged = cookie.replace(/\.[a-z0-9]+$/, `.${"a".repeat(40)}`);
    expect(
      (await call("GET", "/api/user", { headers: { cookie: forged } })).status,
    ).toBe(401);
  });

  it("serves the sign-in and home pages", async () => {
    const user = await createUser();
    const form = await call("GET", "/login?error=invalid&next=%2F%22%3E");
    expect(form.status).toBe(200);
    const html = await form.text();
    expect(html).toContain('action="/login"');
    expect(html).toContain("not accepted");
    expect(html).toContain('value="/&quot;&gt;"');
    expect(await (await call("GET", "/")).text()).toContain('href="/login"');
    const cookie = cookieOf(await signIn(user.token));
    expect(
      await (await call("GET", "/", { headers: { cookie } })).text(),
    ).toContain(`Signed in as ${user.login}`);
  });

  it("replaces a session signed in over and keeps at most twenty", async () => {
    const user = await createUser();
    const first = cookieOf(await signIn(user.token));
    const second = cookieOf(
      await signIn(user.token, {}, { origin: BASE, cookie: first }),
    );
    expect(
      (await call("GET", "/api/user", { headers: { cookie: first } })).status,
    ).toBe(401);
    const cookies = [second];
    for (let index = 0; index < 20; index++)
      cookies.push(cookieOf(await signIn(user.token)));
    // The oldest of the twenty-one live sessions was ended.
    expect(
      (await call("GET", "/api/user", { headers: { cookie: second } })).status,
    ).toBe(401);
    expect(
      (
        await call("GET", "/api/user", {
          headers: { cookie: cookies.at(-1) as string },
        })
      ).status,
    ).toBe(200);
  });

  it("only redirects within the site", () => {
    expect(safeNext("/greg/ore")).toBe("/greg/ore");
    expect(safeNext("//evil.example")).toBe("/");
    expect(safeNext("/\\evil.example")).toBe("/");
    expect(safeNext("https://evil.example")).toBe("/");
    expect(safeNext(null)).toBe("/");
  });

  it("reserves the UI's own names", async () => {
    const response = await call("POST", "/admin/users", {
      admin: true,
      body: { login: "login" },
    });
    expect(response.status).toBe(422);
  });
});
