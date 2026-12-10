// Authenticator apps and recovery codes: the codes themselves (RFC 6238
// and RFC 4226 vectors), the QR code an app scans, setting an app up,
// signing in with its codes or a recovery code, and the limits on both.

import { describe, expect, it } from "vitest";
import {
  base32Decode,
  base32Encode,
  hotp,
  matchTotp,
  newRecoveryCodes,
  normalizeRecoveryCode,
  otpauthUri,
  timeStep,
} from "../src/auth/totp";
import {
  CODE_PAUSE_MS,
  codeWindow,
  MAX_CODE_FAILURES,
} from "../src/api/totp";
import { qrCode, qrPath } from "../src/ui/qr";
import { BASE, call, createUser, type TestUser } from "./helpers/api";

const FORM = "application/x-www-form-urlencoded";
const encoder = new TextEncoder();

function cookies(response: Response): string[] {
  return response.headers.getSetCookie().map((line) => line.split(";")[0]!);
}

function sessionCookieOf(response: Response): string {
  const found = cookies(response).find((c) => c.startsWith("ore_session="));
  expect(found).toBeDefined();
  return found!;
}

// The code an app shows `offset` steps from now.
async function codeFor(secret: string, offset = 0): Promise<string> {
  return hotp(base32Decode(secret)!, timeStep() + offset);
}

async function setup(token: string) {
  const response = await call("GET", "/api/user/totp/setup", { token });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return (await response.json()) as {
    secret: string;
    uri: string;
    setup: string;
  };
}

// Sets up an app; answers its secret and the recovery codes given.
async function addApp(user: TestUser) {
  const started = await setup(user.token);
  const setupCode = await codeFor(started.secret);
  const added = await call("POST", "/api/user/totp", {
    token: user.token,
    body: { setup: started.setup, code: setupCode },
  });
  expect(added.status).toBe(201);
  const { recoveryCodes } = (await added.json()) as {
    recoveryCodes: string[] | null;
  };
  return { secret: started.secret, recoveryCodes, setupCode };
}

async function status(token: string) {
  const response = await call("GET", "/api/user/two-factor", { token });
  expect(response.status).toBe(200);
  return (await response.json()) as {
    required: boolean;
    passkeys: number;
    totp: { createdAt: string } | null;
    recoveryCodes: number;
  };
}

async function turnOn(user: TestUser) {
  const on = await call("PUT", "/api/user/two-factor", {
    token: user.token,
    body: { required: true },
  });
  expect(on.status).toBe(200);
}

// A token sign-in: the pending session's cookie.
async function pendingSignIn(user: TestUser): Promise<string> {
  const signedIn = await call("POST", "/login", {
    headers: { "content-type": FORM, origin: BASE },
    rawBody: new URLSearchParams({ token: user.token, next: "/x" }).toString(),
  });
  expect(signedIn.headers.get("location")).toBe("/login/verify?next=%2Fx");
  return sessionCookieOf(signedIn);
}

async function verify(pending: string, code: string) {
  return call("POST", "/login/verify", {
    headers: { "content-type": FORM, origin: BASE, cookie: pending },
    rawBody: new URLSearchParams({ code, next: "/x" }).toString(),
  });
}

async function bits(code: {
  size: number;
  modules: ArrayLike<boolean>;
}): Promise<string> {
  let out = "";
  for (let i = 0; i < code.size * code.size; i++)
    out += code.modules[i] ? "1" : "0";
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(out));
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

describe("authenticator codes", () => {
  it("matches the RFC 4226 and RFC 6238 vectors", async () => {
    const key = encoder.encode("12345678901234567890");
    // RFC 4226 appendix D.
    const expected = [
      "755224",
      "287082",
      "359152",
      "969429",
      "338314",
      "254676",
      "287922",
      "162583",
      "399871",
      "520489",
    ];
    for (const [counter, code] of expected.entries())
      expect(await hotp(key, counter)).toBe(code);
    // RFC 6238 appendix B (SHA-1, the last six digits).
    const secret = base32Encode(key);
    for (const [seconds, code] of [
      [59, "287082"],
      [1111111109, "081804"],
      [1111111111, "050471"],
      [1234567890, "005924"],
      [2000000000, "279037"],
      [20000000000, "353130"],
    ] as const)
      expect(await matchTotp(secret, code, undefined, seconds * 1000)).toBe(
        Math.floor(seconds / 30),
      );
  });

  it("accepts a step either side, once, and nothing else", async () => {
    const secret = base32Encode(encoder.encode("12345678901234567890"));
    const now = 1111111109 * 1000;
    const step = timeStep(now);
    const key = base32Decode(secret)!;
    expect(
      await matchTotp(secret, await hotp(key, step - 1), undefined, now),
    ).toBe(step - 1);
    expect(
      await matchTotp(secret, await hotp(key, step + 1), undefined, now),
    ).toBe(step + 1);
    expect(
      await matchTotp(secret, await hotp(key, step + 2), undefined, now),
    ).toBeNull();
    expect(
      await matchTotp(secret, await hotp(key, step - 2), undefined, now),
    ).toBeNull();
    // Not again once a step at or after it was accepted.
    expect(
      await matchTotp(secret, await hotp(key, step), step, now),
    ).toBeNull();
    expect(await matchTotp(secret, await hotp(key, step), step - 1, now)).toBe(
      step,
    );
    // Spaces are forgiven; other text is not a code.
    const spaced = (await hotp(key, step)).replace(/^(...)/, "$1 ");
    expect(await matchTotp(secret, spaced, undefined, now)).toBe(step);
    expect(await matchTotp(secret, "12345", undefined, now)).toBeNull();
    expect(await matchTotp(secret, "abcdef", undefined, now)).toBeNull();
  });

  it("encodes base32, recovery codes and the app's URI", () => {
    expect(base32Encode(encoder.encode("foobar"))).toBe("MZXW6YTBOI");
    expect(base32Decode("mzxw 6ytb-oi======")).toEqual(
      encoder.encode("foobar"),
    );
    expect(base32Decode("not base32!")).toBeNull();
    const codes = newRecoveryCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) {
      expect(code).toMatch(/^[a-hjkmnp-z2-9]{5}-[a-hjkmnp-z2-9]{5}$/);
      expect(normalizeRecoveryCode(code.toUpperCase().replace("-", " "))).toBe(
        code,
      );
    }
    expect(normalizeRecoveryCode("abcde-fghi")).toBeNull();
    expect(normalizeRecoveryCode("abcde-fghij!")).toBeNull();
    expect(
      otpauthUri("ore (git.example.com)", "alice", "JBSWY3DPEHPK3PXP"),
    ).toBe(
      "otpauth://totp/ore%20(git.example.com)%3Aalice?secret=JBSWY3DPEHPK3PXP&issuer=ore+%28git.example.com%29&algorithm=SHA1&digits=6&period=30",
    );
  });

  it("draws QR codes as a reference encoder does", async () => {
    // Pinned against an independent encoder, mask by mask.
    const pins: [string, number, number, string][] = [
      [
        "hi",
        2,
        21,
        "69f439bee9c38226e7083e46a19ae10b8ccdb499cde4ffb017b59653fb2a8b5b",
      ],
      [
        "y".repeat(100),
        5,
        41,
        "c5971f977751582abaf9399b7fb5e3851ac02cbdfa6a08e6523bc6f81173f2e1",
      ],
      [
        "otpauth://totp/ore%20(git.example.com)%3Aalice?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=ore",
        3,
        41,
        "35b79849a97668e7fae33c64f8cbb7275cf0432ac4c7133bf63e438977b003ec",
      ],
      [
        "w".repeat(200),
        7,
        57,
        "1feaf2ad4da83865979bba19cc21bed8df651e217b8efeacef1de4d786351847",
      ],
    ];
    for (const [text, mask, size, hash] of pins) {
      const code = qrCode(text, mask)!;
      expect(code.size).toBe(size);
      expect(await bits(code)).toBe(hash);
    }
    // Too long for version 10 at level M.
    expect(qrCode("z".repeat(214))).toBeNull();
    const hi = qrCode("hi")!;
    // The path stays inside the quiet zone.
    for (const [, x, y] of qrPath(hi).matchAll(/M(\d+) (\d+)/g)) {
      expect(Number(x)).toBeGreaterThanOrEqual(4);
      expect(Number(y)).toBeLessThan(hi.size + 4);
    }
  });
});

describe("authenticator apps", () => {
  it("sets one up only with a matching code from the same token", async () => {
    const user = await createUser();
    expect(await status(user.token)).toEqual({
      required: false,
      passkeys: 0,
      totp: null,
      recoveryCodes: 0,
    });
    const started = await setup(user.token);
    expect(started.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(started.uri).toContain(`secret=${started.secret}`);
    expect(started.uri).toContain(encodeURIComponent(`:${user.login}`));
    const post = (token: string, body: unknown) =>
      call("POST", "/api/user/totp", { token, body });
    // A wrong code, a forged setup, another token's setup.
    const wrong =
      (await codeFor(started.secret)) === "000000" ? "111111" : "000000";
    expect(
      (await post(user.token, { setup: started.setup, code: wrong })).status,
    ).toBe(422);
    expect(
      (
        await post(user.token, {
          setup: "AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAA",
          code: await codeFor(started.secret),
        })
      ).status,
    ).toBe(422);
    const minted = await call("POST", "/api/user/tokens", {
      token: user.token,
      body: { scope: "admin" },
    });
    const other = ((await minted.json()) as { token: string }).token;
    expect(
      (
        await post(other, {
          setup: started.setup,
          code: await codeFor(started.secret),
        })
      ).status,
    ).toBe(422);
    // Another user's setup.
    const stranger = await createUser();
    expect(
      (
        await post(stranger.token, {
          setup: started.setup,
          code: await codeFor(started.secret),
        })
      ).status,
    ).toBe(422);
    // A write token may not.
    const writer = await call("POST", "/api/user/tokens", {
      token: user.token,
      body: { scope: "write" },
    });
    const write = ((await writer.json()) as { token: string }).token;
    expect(
      (await call("GET", "/api/user/totp/setup", { token: write })).status,
    ).toBe(403);

    const added = await post(user.token, {
      setup: started.setup,
      code: await codeFor(started.secret),
    });
    expect(added.status).toBe(201);
    const { recoveryCodes } = (await added.json()) as {
      recoveryCodes: string[];
    };
    expect(recoveryCodes).toHaveLength(10);
    const now = await status(user.token);
    expect(now.totp).not.toBeNull();
    expect(now.recoveryCodes).toBe(10);
    // One app at a time.
    expect(
      (await call("GET", "/api/user/totp/setup", { token: user.token })).status,
    ).toBe(409);
    expect(
      (
        await post(user.token, {
          setup: started.setup,
          code: await codeFor(started.secret, 1),
        })
      ).status,
    ).toBe(409);
    // New recovery codes replace the old.
    const again = await call("POST", "/api/user/recovery-codes", {
      token: user.token,
    });
    expect(again.status).toBe(200);
    const fresh = ((await again.json()) as { recoveryCodes: string[] })
      .recoveryCodes;
    expect(fresh).toHaveLength(10);
    expect(fresh.some((code) => recoveryCodes.includes(code))).toBe(false);
  });

  it("signs in with each code once, and with recovery codes once each", async () => {
    const user = await createUser();
    const { secret, recoveryCodes, setupCode } = await addApp(user);
    await turnOn(user);
    expect((await status(user.token)).required).toBe(true);

    const pending = await pendingSignIn(user);
    const factors = await call("GET", "/api/auth/second-factor", {
      headers: { cookie: pending },
    });
    expect(await factors.json()).toEqual({ passkey: false, code: true });
    // The code that set the app up does not sign in.
    // The exact code, not one recomputed now: the time step may have moved.
    const replayed = await verify(pending, setupCode);
    expect(replayed.headers.get("location")).toBe(
      "/login/verify?next=%2Fx&error=code",
    );
    const next = await codeFor(secret, 1);
    const verified = await verify(pending, next);
    expect(verified.headers.get("location")).toBe("/x");
    const full = sessionCookieOf(verified);
    expect(
      (await call("GET", "/api/session", { headers: { cookie: full } })).status,
    ).toBe(200);
    // Nor does any code twice.
    const second = await pendingSignIn(user);
    expect((await verify(second, next)).headers.get("location")).toMatch(
      /error=code$/,
    );

    // A recovery code, typed loosely, once.
    const recovery = recoveryCodes![0]!;
    const loose = ` ${recovery.toUpperCase().replace("-", "")} `;
    expect((await verify(second, loose)).headers.get("location")).toBe("/x");
    expect((await status(user.token)).recoveryCodes).toBe(9);
    const third = await pendingSignIn(user);
    expect((await verify(third, recovery)).headers.get("location")).toMatch(
      /error=code$/,
    );
    expect(
      (await verify(third, recoveryCodes![1]!)).headers.get("location"),
    ).toBe("/x");
    // Only a pending session asks.
    expect(
      (
        await call("GET", "/api/auth/second-factor", {
          headers: { cookie: full },
        })
      ).status,
    ).toBe(401);
  });

  it("pauses code sign-ins after too many wrong codes", async () => {
    const user = await createUser();
    const { secret, recoveryCodes } = await addApp(user);
    await turnOn(user);
    const pending = await pendingSignIn(user);
    for (let i = 0; i < MAX_CODE_FAILURES; i++)
      expect(
        (await verify(pending, "abcde-fghjk")).headers.get("location"),
      ).toMatch(/error=code$/);
    // Even right ones, for now.
    expect(
      (await verify(pending, await codeFor(secret, 1))).headers.get("location"),
    ).toMatch(/error=paused$/);
    expect(
      (await verify(pending, recoveryCodes![0]!)).headers.get("location"),
    ).toMatch(/error=paused$/);
    // A recovery code tried while paused is not used up.
    expect((await status(user.token)).recoveryCodes).toBe(10);
  });

  it("does not count text that cannot be a code", async () => {
    const user = await createUser();
    const { secret } = await addApp(user);
    await turnOn(user);
    const pending = await pendingSignIn(user);
    for (let i = 0; i < MAX_CODE_FAILURES + 2; i++)
      for (const junk of ["", "   ", "12", "not a code!"])
        expect((await verify(pending, junk)).headers.get("location")).toMatch(
          /error=code$/,
        );
    expect(
      (await verify(pending, await codeFor(secret, 1))).headers.get("location"),
    ).toBe("/x");
  });

  it("keeps the last factor while two-factor is on, and ends at a revoke-all", async () => {
    const user = await createUser();
    const { recoveryCodes } = await addApp(user);
    await turnOn(user);
    const remove = () =>
      call("DELETE", "/api/user/totp", { token: user.token });
    expect((await remove()).status).toBe(409);
    // Recovery codes alone do not answer two-factor.
    const off = await call("PUT", "/api/user/two-factor", {
      token: user.token,
      body: { required: false },
    });
    expect(off.status).toBe(200);
    expect((await remove()).status).toBe(204);
    expect((await remove()).status).toBe(404);
    expect(
      (await call("POST", "/api/user/recovery-codes", { token: user.token }))
        .status,
    ).toBe(409);
    expect(
      (
        await call("PUT", "/api/user/two-factor", {
          token: user.token,
          body: { required: true },
        })
      ).status,
    ).toBe(409);

    // A revoke-all ends the app and its codes, and two-factor with them.
    const second = await addApp(user);
    expect(second.recoveryCodes).toBeNull();
    await turnOn(user);
    const revoked = await call("POST", `/admin/users/${user.login}/tokens`, {
      admin: true,
      body: { revokeExisting: true },
    });
    const fresh: TestUser = {
      login: user.login,
      token: String(((await revoked.json()) as { token: string }).token),
    };
    expect(await status(fresh.token)).toEqual({
      required: false,
      passkeys: 0,
      totp: null,
      recoveryCodes: 0,
    });
    // An app set up straight after, with nothing pruned first, does not
    // turn two-factor back on.
    const after = await addApp(fresh);
    expect(after.recoveryCodes).toHaveLength(10);
    expect((await status(fresh.token)).required).toBe(false);
    expect(
      (await call("DELETE", "/api/user/totp", { token: fresh.token })).status,
    ).toBe(204);
    const signedIn = await call("POST", "/login", {
      headers: { "content-type": FORM, origin: BASE },
      rawBody: new URLSearchParams({
        token: fresh.token,
        next: "/x",
      }).toString(),
    });
    expect(signedIn.headers.get("location")).toBe("/x");
    expect(recoveryCodes).toHaveLength(10);
  });

  it("is set up from the settings page, showing recovery codes once", async () => {
    const user = await createUser();
    const signedIn = await call("POST", "/login", {
      headers: { "content-type": FORM, origin: BASE },
      rawBody: new URLSearchParams({
        token: user.token,
        next: "/x",
      }).toString(),
    });
    const cookie = sessionCookieOf(signedIn);
    const { csrf } = (await (
      await call("GET", "/api/session", { headers: { cookie } })
    ).json()) as { csrf: string };
    const post = (path: string, fields: Record<string, string>) =>
      call("POST", path, {
        headers: { "content-type": FORM, origin: BASE, cookie },
        rawBody: new URLSearchParams({ csrf, ...fields }).toString(),
      });
    const page = async () =>
      (await call("GET", "/settings", { headers: { cookie } })).text();
    const before = await page();
    expect(before).toContain("Set up an authenticator app");
    expect(before).toContain('class="qr"');

    const started = (await (
      await call("GET", "/api/user/totp/setup", { headers: { cookie } })
    ).json()) as { secret: string; setup: string };
    const bad = await post("/settings/totp", {
      setup: started.setup,
      code: "12",
    });
    expect(bad.headers.get("location")).toBe("/settings?error=totp-invalid");
    const added = await post("/settings/totp", {
      setup: started.setup,
      code: await codeFor(started.secret),
    });
    expect(added.headers.get("location")).toBe("/settings/recovery-codes");
    const flash = cookies(added).find((c) => c.startsWith("ore_recovery="))!;
    const shown = await call("GET", "/settings/recovery-codes", {
      headers: { cookie: `${cookie}; ${flash}` },
    });
    const html = await shown.text();
    expect(
      html.match(/<li><code>[a-z2-9]{5}-[a-z2-9]{5}<\/code><\/li>/g),
    ).toHaveLength(10);
    expect(shown.headers.get("set-cookie")).toMatch(
      /ore_recovery=;.*Max-Age=0/,
    );
    // Not to another session.
    const otherSession = sessionCookieOf(
      await call("POST", "/login", {
        headers: { "content-type": FORM, origin: BASE },
        rawBody: new URLSearchParams({ token: user.token }).toString(),
      }),
    );
    const elsewhere = await (
      await call("GET", "/settings/recovery-codes", {
        headers: { cookie: `${otherSession}; ${flash}` },
      })
    ).text();
    expect(elsewhere).toContain("already shown");

    const after = await page();
    expect(after).toContain("Remove authenticator app");
    expect(after).toContain("10 left");
    expect(
      (await post("/settings/recovery-codes", {})).headers.get("location"),
    ).toBe("/settings/recovery-codes");
    await post("/settings/two-factor", { required: "on" });
    expect(
      (await post("/settings/totp/delete", {})).headers.get("location"),
    ).toBe("/settings?error=passkey-required");
    await post("/settings/two-factor", { required: "off" });
    expect(
      (await post("/settings/totp/delete", {})).headers.get("location"),
    ).toBe("/settings?done=totp-deleted");
    expect(await page()).toContain("Set up an authenticator app");

    // The verify page offers a code form.
    const verifyPage = await (
      await call("GET", "/login/verify?next=%2F")
    ).text();
    expect(verifyPage).toContain('name="code"');
  });
});

describe("the wrong-code window", () => {
  it("doubles the pause for each window in a row that ended paused", () => {
    const start = Date.parse("2026-01-01T00:00:00Z");
    const paused = {
      count: MAX_CODE_FAILURES,
      since: new Date(start).toISOString(),
    };
    // Still within the first window: it counts.
    expect(codeWindow(paused, start + CODE_PAUSE_MS - 1)).toBe(paused);
    // After it, a fresh window with one strike: twice as long.
    const next = codeWindow(paused, start + CODE_PAUSE_MS);
    expect(next).toMatchObject({ count: 0, strikes: 1 });
    const later = { ...next!, count: MAX_CODE_FAILURES };
    const since = Date.parse(later.since);
    expect(codeWindow(later, since + CODE_PAUSE_MS)).toBe(later);
    expect(codeWindow(later, since + 2 * CODE_PAUSE_MS)).toMatchObject({
      strikes: 2,
    });
    // A window that ended below the limit is simply over.
    expect(
      codeWindow({ count: 3, since: paused.since }, start + CODE_PAUSE_MS),
    ).toBeNull();
  });
});
