// A fake of the two GitHub endpoints ore's OAuth sign-in calls. The OAuth
// tests put it in place of the global fetch (the Worker runs in the test's
// own isolate), passing every other request on.
//
// It keeps no state. A test makes a code naming the account and the PKCE
// challenge from the authorize URL; the token endpoint checks the client
// (vitest.config.ts sets it), the redirect URI and the verifier against
// that challenge, and answers a token that names the account.

const CLIENT_ID = "test-oauth-client";
const CLIENT_SECRET = "test-oauth-secret";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function challengeOf(verifier: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  );
  let binary = "";
  for (const byte of digest) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function fakeGithub(passThrough: typeof fetch): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (
      url.href === "https://github.com/login/oauth/access_token" &&
      request.method === "POST"
    ) {
      const form = new URLSearchParams(
        new TextDecoder().decode(await request.arrayBuffer()),
      );
      if (
        form.get("client_id") !== CLIENT_ID ||
        form.get("client_secret") !== CLIENT_SECRET
      )
        return json({ error: "incorrect_client_credentials" });
      const [id, login, challenge] = (form.get("code") ?? "").split(":");
      if (
        id === undefined ||
        login === undefined ||
        challenge === undefined ||
        (await challengeOf(form.get("code_verifier") ?? "")) !== challenge ||
        !(form.get("redirect_uri") ?? "").endsWith("/login/oauth/callback")
      )
        return json({ error: "bad_verification_code" });
      return json({
        access_token: `gho_${btoa(`${id}:${login}`)}`,
        token_type: "bearer",
        scope: "",
      });
    }
    if (url.href === "https://api.github.com/user") {
      const token = /^Bearer gho_(.+)$/.exec(
        request.headers.get("authorization") ?? "",
      )?.[1];
      if (token === undefined) return json({ message: "Bad credentials" }, 401);
      const [id, login] = atob(token).split(":");
      return json({ id: Number(id), login });
    }
    return passThrough(request);
  };
}
