// Passkeys: adding them, signing in with one, and two-factor sign-in that
// asks for one after a token sign-in. A software authenticator
// (helpers/webauthn.ts) answers each ceremony with real signatures.

import { describe, expect, it } from "vitest";
import {
  challengeExpiry,
  checkChallenge,
  issueChallenge,
} from "../src/auth/challenge";
import { isPasskeyLive } from "../src/auth/principal";
import {
  decodeCbor,
  derToRaw,
  verifyAssertion,
  verifyRegistration,
  WebAuthnError,
} from "../src/auth/webauthn";
import { BASE, call, createUser, type TestUser } from "./helpers/api";
import {
  assert,
  encodeCbor,
  makeAuthenticator,
  register,
  type Algorithm,
  type Authenticator,
} from "./helpers/webauthn";

const FORM = "application/x-www-form-urlencoded";
const RP = { challenge: "", origin: BASE, rpId: new URL(BASE).hostname };

function cookies(response: Response): string[] {
  return response.headers.getSetCookie().map((line) => line.split(";")[0]!);
}

function sessionCookieOf(response: Response): string {
  const found = cookies(response).find((c) => c.startsWith("ore_session="));
  expect(found).toBeDefined();
  return found!;
}

async function options(token: string) {
  const response = await call("GET", "/api/user/passkeys/options", { token });
  expect(response.status).toBe(200);
  return (await response.json()) as {
    challenge: string;
    user: { id: string; name: string };
    excludeCredentials: { id: string }[];
    authenticatorSelection: { userVerification: string };
  };
}

async function addPasskey(
  user: TestUser,
  algorithm: Algorithm = "ES256",
  counts = false,
): Promise<Authenticator> {
  const authenticator = await makeAuthenticator(algorithm, counts);
  const created = await call("POST", "/api/user/passkeys", {
    token: user.token,
    body: {
      name: `${algorithm} key`,
      credential: await register(
        authenticator,
        await options(user.token),
        BASE,
      ),
    },
  });
  expect(created.status).toBe(201);
  return authenticator;
}

async function list(token: string) {
  const response = await call("GET", "/api/user/passkeys", { token });
  expect(response.status).toBe(200);
  return (await response.json()) as {
    passkeys: { id: string; name: string; lastUsedAt?: string }[];
    required: boolean;
  };
}

// Signs in with a passkey as a browser would: options (and their nonce
// cookie), then the form post. Returns the response.
async function passkeySignIn(
  authenticator: Authenticator,
  tweak: { nonce?: string | null; credential?: unknown } = {},
) {
  const started = await call("GET", "/api/auth/passkey-options?purpose=signin");
  expect(started.status).toBe(200);
  const { challenge } = (await started.json()) as { challenge: string };
  const nonce = cookies(started).find((c) => c.startsWith("ore_webauthn="))!;
  const credential =
    tweak.credential ?? (await assert(authenticator, challenge, BASE));
  const cookie = tweak.nonce === undefined ? nonce : tweak.nonce;
  const response = await call("POST", "/login/passkey", {
    headers: {
      "content-type": FORM,
      origin: BASE,
      ...(cookie === null ? {} : { cookie }),
    },
    rawBody: new URLSearchParams({
      credential: JSON.stringify(credential),
      next: "/settings",
    }).toString(),
  });
  return { response, credential, nonce };
}

async function sessionScope(cookie: string): Promise<string | number> {
  const response = await call("GET", "/api/session", { headers: { cookie } });
  if (response.status !== 200) return response.status;
  return ((await response.json()) as { scope: string }).scope;
}

async function tokenSignIn(user: TestUser) {
  return call("POST", "/login", {
    headers: { "content-type": FORM, origin: BASE },
    rawBody: new URLSearchParams({ token: user.token, next: "/x" }).toString(),
  });
}

async function mint(user: TestUser, scope: string): Promise<string> {
  const minted = await call("POST", "/api/user/tokens", {
    token: user.token,
    body: { scope },
  });
  return ((await minted.json()) as { token: string }).token;
}

describe("passkeys", () => {
  it("adds passkeys of each algorithm and signs in with them", async () => {
    const user = await createUser();
    for (const algorithm of ["ES256", "EdDSA", "RS256"] as const) {
      const authenticator = await addPasskey(user, algorithm);
      const { response } = await passkeySignIn(authenticator);
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe("/settings");
      const cookie = sessionCookieOf(response);
      // The nonce cookie is cleared.
      expect(response.headers.getSetCookie().join("\n")).toMatch(
        /ore_webauthn=;.*Max-Age=0/,
      );
      // It writes while the token that added the passkey lives.
      expect(await sessionScope(cookie)).toBe("write");
    }
    const listed = await list(user.token);
    expect(listed.passkeys.map((p) => p.name)).toEqual([
      "ES256 key",
      "EdDSA key",
      "RS256 key",
    ]);
    expect(listed.passkeys.every((p) => p.lastUsedAt !== undefined)).toBe(true);
    expect(listed.required).toBe(false);
    // Options exclude what the user already has.
    expect((await options(user.token)).excludeCredentials).toHaveLength(3);
  });

  it("refuses a replay, a missing nonce and another browser's challenge", async () => {
    const user = await createUser();
    const authenticator = await addPasskey(user);
    const first = await passkeySignIn(authenticator);
    expect(first.response.status).toBe(303);
    // The same signed answer, with its nonce, again: refused.
    const again = await call("POST", "/login/passkey", {
      headers: { "content-type": FORM, origin: BASE, cookie: first.nonce },
      rawBody: new URLSearchParams({
        credential: JSON.stringify(first.credential),
      }).toString(),
    });
    expect(again.headers.get("location")).toBe("/login?error=passkey&next=%2F");
    expect(cookies(again).some((c) => c.startsWith("ore_session="))).toBe(
      false,
    );
    // No nonce cookie, or another browser's.
    const bare = await passkeySignIn(authenticator, { nonce: null });
    expect(bare.response.headers.get("location")).toMatch(/error=passkey/);
    const other = await passkeySignIn(authenticator, {
      nonce: "ore_webauthn=AAAAAAAAAAAAAAAAAAAAAA",
    });
    expect(other.response.headers.get("location")).toMatch(/error=passkey/);
    // A form from another site.
    const cross = await call("POST", "/login/passkey", {
      headers: { "content-type": FORM, origin: "https://evil.test" },
      rawBody: "credential=x",
    });
    expect(cross.status).toBe(403);
  });

  it("refuses a signature from another passkey or a wrong user handle", async () => {
    const [user, other] = await Promise.all([createUser(), createUser()]);
    const mine = await addPasskey(user);
    const theirs = await addPasskey(other);
    // My credential id with their key's signature.
    const started = await call(
      "GET",
      "/api/auth/passkey-options?purpose=signin",
    );
    const { challenge } = (await started.json()) as { challenge: string };
    const forged = await assert(theirs, challenge, BASE);
    const result = await passkeySignIn(mine, {
      credential: { ...forged, id: mine.id },
    });
    expect(result.response.headers.get("location")).toMatch(/error=passkey/);
    // My passkey, but naming another user.
    const wrongHandle = await passkeySignIn(mine, {
      credential: undefined,
    });
    expect(wrongHandle.response.status).toBe(303);
    const started2 = await call(
      "GET",
      "/api/auth/passkey-options?purpose=signin",
    );
    const { challenge: c2 } = (await started2.json()) as { challenge: string };
    const handleless = await assert(mine, c2, BASE, {
      userHandle: theirs.userHandle!,
    });
    const refused = await passkeySignIn(mine, { credential: handleless });
    expect(refused.response.headers.get("location")).toMatch(/error=passkey/);
  });

  it("refuses bad registrations and tokens that may not add passkeys", async () => {
    const user = await createUser();
    const opts = await options(user.token);
    expect(opts.authenticatorSelection.userVerification).toBe("required");
    const post = async (credential: unknown, token = user.token) =>
      (
        await call("POST", "/api/user/passkeys", {
          token,
          body: { credential },
        })
      ).status;
    const fresh = () => makeAuthenticator();
    // Wrong origin, wrong relying party, no user verification, wrong type.
    expect(
      await post(
        await register(await fresh(), opts, BASE, {
          origin: "https://evil.test",
        }),
      ),
    ).toBe(422);
    expect(
      await post(
        await register(await fresh(), opts, BASE, { rpId: "evil.test" }),
      ),
    ).toBe(422);
    expect(
      await post(await register(await fresh(), opts, BASE, { flags: 0x41 })),
    ).toBe(422);
    expect(
      await post(
        await register(await fresh(), opts, BASE, { type: "webauthn.get" }),
      ),
    ).toBe(422);
    // A challenge for another token, or made up.
    const otherToken = await mint(user, "admin");
    expect(
      await post(await register(await fresh(), opts, BASE), otherToken),
    ).toBe(422);
    expect(
      await post(await register(await fresh(), { challenge: "bm9wZQ" }, BASE)),
    ).toBe(422);
    expect(await post("not a credential")).toBe(422);
    // A name too long.
    const named = await call("POST", "/api/user/passkeys", {
      token: user.token,
      body: {
        name: "x".repeat(65),
        credential: await register(await fresh(), opts, BASE),
      },
    });
    expect(named.status).toBe(422);
    // The same passkey twice.
    const once = await fresh();
    expect(await post(await register(once, opts, BASE))).toBe(201);
    expect(
      await post(await register(once, await options(user.token), BASE)),
    ).toBe(409);
    // Write and read tokens list but neither start nor add.
    for (const scope of ["write", "read"]) {
      const token = await mint(user, scope);
      expect(
        (await call("GET", "/api/user/passkeys/options", { token })).status,
      ).toBe(403);
      expect(await post(await register(await fresh(), opts, BASE), token)).toBe(
        403,
      );
      expect(
        (
          await call("PUT", "/api/user/two-factor", {
            token,
            body: { required: false },
          })
        ).status,
      ).toBe(403);
      expect((await list(token)).passkeys).toHaveLength(1);
    }
    expect((await call("GET", "/api/user/passkeys")).status).toBe(401);
  });

  it("refuses a replay after many later sign-ins", async () => {
    const user = await createUser();
    const authenticator = await addPasskey(user);
    const first = await passkeySignIn(authenticator);
    expect(first.response.status).toBe(303);
    for (let i = 0; i < 5; i++)
      expect((await passkeySignIn(authenticator)).response.status).toBe(303);
    const again = await call("POST", "/login/passkey", {
      headers: { "content-type": FORM, origin: BASE, cookie: first.nonce },
      rawBody: new URLSearchParams({
        credential: JSON.stringify(first.credential),
      }).toString(),
    });
    expect(again.headers.get("location")).toMatch(/error=passkey/);
  });

  it("does not bring back sessions when a deleted passkey is added again", async () => {
    const user = await createUser();
    const authenticator = await addPasskey(user);
    const old = sessionCookieOf((await passkeySignIn(authenticator)).response);
    expect(await sessionScope(old)).toBe("write");
    expect(
      (
        await call("DELETE", `/api/user/passkeys/${authenticator.id}`, {
          token: user.token,
        })
      ).status,
    ).toBe(204);
    expect(await sessionScope(old)).toBe(401);
    const again = await call("POST", "/api/user/passkeys", {
      token: user.token,
      body: {
        credential: await register(
          authenticator,
          await options(user.token),
          BASE,
        ),
      },
    });
    expect(again.status).toBe(201);
    expect(await sessionScope(old)).toBe(401);
    const fresh = sessionCookieOf(
      (await passkeySignIn(authenticator)).response,
    );
    expect(await sessionScope(fresh)).toBe("write");
  });

  it("refuses a counter that went back", async () => {
    const user = await createUser();
    const authenticator = await addPasskey(user, "ES256", true);
    expect((await passkeySignIn(authenticator)).response.status).toBe(303);
    // A copy of the key that has not counted as far.
    authenticator.signCount = 1;
    const copied = await passkeySignIn(authenticator);
    expect(copied.response.headers.get("location")).toMatch(/error=passkey/);
  });

  it("asks for a passkey after a token sign-in when two-factor is on", async () => {
    const user = await createUser();
    // Not without a passkey.
    expect(
      (
        await call("PUT", "/api/user/two-factor", {
          token: user.token,
          body: { required: true },
        })
      ).status,
    ).toBe(409);
    const authenticator = await addPasskey(user);
    const on = await call("PUT", "/api/user/two-factor", {
      token: user.token,
      body: { required: true },
    });
    expect(await on.json()).toEqual({ required: true });
    expect((await list(user.token)).required).toBe(true);

    const signedIn = await tokenSignIn(user);
    expect(signedIn.headers.get("location")).toBe("/login/verify?next=%2Fx");
    const pending = sessionCookieOf(signedIn);
    expect(signedIn.headers.get("set-cookie")).toMatch(/Max-Age=600/);
    // A pending session lets nothing in.
    expect(await sessionScope(pending)).toBe(401);
    const me = await call("GET", "/api/user", { headers: { cookie: pending } });
    expect(me.status).toBe(401);

    // The second factor: options for the pending session, then the form.
    const started = await call(
      "GET",
      "/api/auth/passkey-options?purpose=verify",
      { headers: { cookie: pending } },
    );
    expect(started.status).toBe(200);
    const opts = (await started.json()) as {
      challenge: string;
      allowCredentials: { id: string }[];
    };
    expect(opts.allowCredentials.map((c) => c.id)).toEqual([authenticator.id]);
    // Another user's passkey does not answer it.
    const other = await createUser();
    const theirs = await addPasskey(other);
    const wrong = await call("POST", "/login/verify", {
      headers: { "content-type": FORM, origin: BASE, cookie: pending },
      rawBody: new URLSearchParams({
        credential: JSON.stringify(await assert(theirs, opts.challenge, BASE)),
        next: "/x",
      }).toString(),
    });
    expect(wrong.headers.get("location")).toBe(
      "/login/verify?next=%2Fx&error=passkey",
    );
    const verified = await call("POST", "/login/verify", {
      headers: { "content-type": FORM, origin: BASE, cookie: pending },
      rawBody: new URLSearchParams({
        credential: JSON.stringify(
          await assert(authenticator, opts.challenge, BASE),
        ),
        next: "/x",
      }).toString(),
    });
    expect(verified.status).toBe(303);
    expect(verified.headers.get("location")).toBe("/x");
    const full = sessionCookieOf(verified);
    // The full session is the token's, with its scope.
    expect(await sessionScope(full)).toBe("admin");
    // The pending one is gone.
    expect(
      (
        await call("GET", "/api/auth/passkey-options?purpose=verify", {
          headers: { cookie: pending },
        })
      ).status,
    ).toBe(401);
    // Verifying without a pending session goes back to sign in.
    const late = await call("POST", "/login/verify", {
      headers: { "content-type": FORM, origin: BASE, cookie: full },
      rawBody: "credential=x",
    });
    expect(late.headers.get("location")).toMatch(/^\/login\?error=expired/);

    // A passkey sign-in needs no second step.
    expect(
      (await passkeySignIn(authenticator)).response.headers.get("location"),
    ).toBe("/settings");
    // A token used directly is not affected.
    expect((await call("GET", "/api/user", { token: user.token })).status).toBe(
      200,
    );
  });

  it("keeps the last passkey while two-factor is on", async () => {
    const user = await createUser();
    const authenticator = await addPasskey(user);
    await call("PUT", "/api/user/two-factor", {
      token: user.token,
      body: { required: true },
    });
    const del = () =>
      call("DELETE", `/api/user/passkeys/${authenticator.id}`, {
        token: user.token,
      });
    expect((await del()).status).toBe(409);
    expect(
      (
        await call("PUT", "/api/user/two-factor", {
          token: user.token,
          body: { required: false },
        })
      ).status,
    ).toBe(200);
    expect((await del()).status).toBe(204);
    expect((await del()).status).toBe(404);
    // A deleted passkey signs no one in, and frees its id.
    expect(
      (await passkeySignIn(authenticator)).response.headers.get("location"),
    ).toMatch(/error=passkey/);
    expect((await tokenSignIn(user)).headers.get("location")).toBe("/x");
  });

  it("ends passkeys and their sessions at a revoke-all", async () => {
    const user = await createUser();
    const authenticator = await addPasskey(user);
    await call("PUT", "/api/user/two-factor", {
      token: user.token,
      body: { required: true },
    });
    const session = sessionCookieOf(
      (await passkeySignIn(authenticator)).response,
    );
    expect(await sessionScope(session)).toBe("write");
    const revoked = await call("POST", `/admin/users/${user.login}/tokens`, {
      admin: true,
      body: { revokeExisting: true },
    });
    const fresh: TestUser = {
      login: user.login,
      token: String(((await revoked.json()) as { token: string }).token),
    };
    expect(await sessionScope(session)).toBe(401);
    expect(
      (await passkeySignIn(authenticator)).response.headers.get("location"),
    ).toMatch(/error=passkey/);
    // With no live passkey, two-factor asks for nothing.
    expect(await list(fresh.token)).toEqual({ passkeys: [], required: false });
    expect((await tokenSignIn(fresh)).headers.get("location")).toBe("/x");
    // Nor does a new passkey turn it back on unasked.
    await addPasskey(fresh);
    expect((await list(fresh.token)).required).toBe(false);
    expect((await tokenSignIn(fresh)).headers.get("location")).toBe("/x");
  });

  it("reads only once the token that added it is gone", async () => {
    const user = await createUser();
    const adder = await mint(user, "admin");
    const authenticator = await makeAuthenticator();
    const created = await call("POST", "/api/user/passkeys", {
      token: adder,
      body: {
        credential: await register(authenticator, await options(adder), BASE),
      },
    });
    expect(created.status).toBe(201);
    const session = sessionCookieOf(
      (await passkeySignIn(authenticator)).response,
    );
    expect(await sessionScope(session)).toBe("write");
    const id = adder.split("_")[1]!;
    expect(
      (await call("DELETE", `/api/user/tokens/${id}`, { token: user.token }))
        .status,
    ).toBe(204);
    expect(await sessionScope(session)).toBe("read");
    // A passkey session is never admin: it adds no passkeys.
    expect(
      (
        await call("GET", "/api/user/passkeys/options", {
          headers: { cookie: session },
        })
      ).status,
    ).toBe(403);
  });

  it("is managed from the settings page", async () => {
    const user = await createUser();
    const signedIn = await tokenSignIn(user);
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
    expect(await page()).toContain("New passkey");

    // The page's script gets options with the session cookie.
    const started = await call("GET", "/api/user/passkeys/options", {
      headers: { cookie },
    });
    expect(started.status).toBe(200);
    const authenticator = await makeAuthenticator();
    const credential = await register(
      authenticator,
      await started.json(),
      BASE,
    );
    const added = await post("/settings/passkeys", {
      name: "Phone",
      credential: JSON.stringify(credential),
    });
    expect(added.headers.get("location")).toBe("/settings?done=passkey-added");
    expect(await page()).toContain("Phone");
    const again = await post("/settings/passkeys", {
      name: "Phone",
      credential: JSON.stringify(credential),
    });
    expect(again.headers.get("location")).toBe("/settings?error=passkey-taken");
    const bad = await post("/settings/passkeys", { credential: "{}" });
    expect(bad.headers.get("location")).toBe("/settings?error=passkey-invalid");

    expect(
      (await post("/settings/two-factor", { required: "on" })).headers.get(
        "location",
      ),
    ).toBe("/settings?done=two-factor");
    expect(await page()).toContain("Turn off two-factor sign-in");
    const kept = await post(
      `/settings/passkeys/${authenticator.id}/delete`,
      {},
    );
    expect(kept.headers.get("location")).toBe(
      "/settings?error=passkey-required",
    );
    await post("/settings/two-factor", { required: "off" });
    const deleted = await post(
      `/settings/passkeys/${authenticator.id}/delete`,
      {},
    );
    expect(deleted.headers.get("location")).toBe(
      "/settings?done=passkey-deleted",
    );
    // The sign-in page offers a passkey; the verify page asks for one.
    const login = await (await call("GET", "/login")).text();
    expect(login).toContain('data-passkey="signin"');
    const verify = await (await call("GET", "/login/verify?next=%2F")).text();
    expect(verify).toContain('data-passkey="verify"');
  });
});

describe("webauthn verifier", () => {
  it("decodes CBOR and DER", () => {
    const bytes = encodeCbor(
      new Map<never, never>([
        [1 as never, -7 as never],
        ["a" as never, new Uint8Array([1, 2]) as never],
      ]),
    );
    const { value, end } = decodeCbor(bytes);
    expect(end).toBe(bytes.length);
    expect(value).toEqual(
      new Map<unknown, unknown>([
        [1, -7],
        ["a", new Uint8Array([1, 2])],
      ]),
    );
    expect(() => decodeCbor(new Uint8Array([0x5f]))).toThrow(WebAuthnError);
    expect(() => decodeCbor(new Uint8Array([0x82, 0x01]))).toThrow();
    const der = new Uint8Array([
      0x30, 0x08, 0x02, 0x02, 0x00, 0x80, 0x02, 0x02, 0x01, 0x02,
    ]);
    const raw = derToRaw(der);
    expect(raw.length).toBe(64);
    expect(raw[31]).toBe(0x80);
    expect([raw[62], raw[63]]).toEqual([1, 2]);
  });

  it("verifies a registration and assertions, refusing tampering", async () => {
    const authenticator = await makeAuthenticator("EdDSA");
    const expected = { ...RP, challenge: "Y2hhbGxlbmdl" };
    const credential = await register(authenticator, expected, BASE);
    const registered = await verifyRegistration(credential.response, expected);
    expect(registered.id).toBe(authenticator.id);
    const answer = await assert(authenticator, expected.challenge, BASE);
    expect(
      await verifyAssertion(answer.response, registered.key, 0, expected),
    ).toEqual({ signCount: 0 });
    const tampered = {
      ...answer.response,
      clientDataJSON: (await assert(authenticator, "b3RoZXI", BASE)).response
        .clientDataJSON,
    };
    await expect(
      verifyAssertion(tampered, registered.key, 0, expected),
    ).rejects.toThrow(WebAuthnError);
    await expect(
      verifyAssertion(
        (await assert(authenticator, expected.challenge, BASE, { flags: 0x01 }))
          .response,
        registered.key,
        0,
        expected,
      ),
    ).rejects.toThrow(/verified/);
  });

  it("ends a passkey whose adding token's lineage a revoke-all cut", () => {
    const passkey = {
      id: "x",
      name: "x",
      key: { alg: -7 as const, jwk: { kty: "EC" } },
      signCount: 0,
      patId: "p",
      // Added after the cutoff, by a token whose lineage began before it.
      createdAt: "2026-01-03T00:00:00.000Z",
      lineageAt: "2026-01-01T00:00:00.000Z",
    };
    const user = {
      login: "u",
      tokensValidFrom: "2026-01-02T00:00:00.000Z",
    };
    expect(isPasskeyLive(passkey, user as never)).toBe(false);
    expect(
      isPasskeyLive(
        { ...passkey, lineageAt: "2026-01-02T00:00:00.000Z" },
        user as never,
      ),
    ).toBe(true);
  });

  it("binds challenges to their purpose, binding and time", async () => {
    const pepper = "pepper";
    const now = Date.now();
    const challenge = await issueChallenge(pepper, "signin", "abc", now);
    expect(await checkChallenge(pepper, "signin", "abc", challenge, now)).toBe(
      true,
    );
    expect(await checkChallenge(pepper, "verify", "abc", challenge, now)).toBe(
      false,
    );
    expect(await checkChallenge(pepper, "signin", "abd", challenge, now)).toBe(
      false,
    );
    expect(
      await checkChallenge(pepper, "signin", "abc", challenge, now + 300_001),
    ).toBe(false);
    expect(await checkChallenge("other", "signin", "abc", challenge, now)).toBe(
      false,
    );
    expect(await checkChallenge(pepper, "signin", "abc", "!!", now)).toBe(
      false,
    );
    expect(challengeExpiry(challenge)).toBe(now + 300_000);
    expect(challengeExpiry("!!")).toBe(null);
  });
});
