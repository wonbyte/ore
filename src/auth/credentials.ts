// Extracts the caller's token from an Authorization header. Two forms are
// accepted because two kinds of client speak to ore:
//
//   Basic   git sends "user:password" base64-encoded. The password slot
//           carries the personal access token; the username is ignored,
//           as it is by GitHub and by Artifacts itself.
//   Bearer  API clients send the token directly.

export interface Credential {
  readonly token: string;
  readonly scheme: "basic" | "bearer";
}

export function credentialFrom(request: Request): Credential | null {
  const header = request.headers.get("authorization");
  if (header === null) return null;
  const space = header.indexOf(" ");
  if (space === -1) return null;
  const scheme = header.slice(0, space).toLowerCase();
  const value = header.slice(space + 1).trim();
  if (value.length === 0) return null;

  if (scheme === "bearer") {
    return { token: value, scheme: "bearer" };
  }
  if (scheme === "basic") {
    let decoded: string;
    try {
      decoded = atob(value);
    } catch {
      return null;
    }
    const colon = decoded.indexOf(":");
    const password = colon === -1 ? decoded : decoded.slice(colon + 1);
    if (password.length === 0) return null;
    return { token: password, scheme: "basic" };
  }
  return null;
}
