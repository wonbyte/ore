// Examples for .semguard/rules/multipart-form-checks.dl: a function
// named bad... is caught, one named good... is not.

declare function sameOrigin(c: unknown): boolean;
declare function sessionAndOwner(
  r: Request,
): Promise<{ sessionId: string } | null>;
declare function csrfToken(p: string, s: string): Promise<string>;
declare function safeEqual(a: string, b: string): boolean;
export async function bad(request: Request) {
  const form = await request.formData();
  return form.get("file");
}
export async function good(request: Request, pepper: string) {
  if (!sameOrigin(request)) return null;
  const found = await sessionAndOwner(request);
  if (found === null) return null;
  if (Number(request.headers.get("content-length")) > 10) return null;
  const form = await request.formData();
  const csrf = form.get("csrf");
  if (
    typeof csrf !== "string" ||
    !safeEqual(csrf, await csrfToken(pepper, found.sessionId))
  )
    return null;
  return form.get("file");
}
