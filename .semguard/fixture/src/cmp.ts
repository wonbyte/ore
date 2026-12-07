// Examples for .semguard/rules/constant-time-secret-compare.dl: `bad` is caught, `good` is not.

declare function csrfToken(p: string, s: string): Promise<string>;
declare function safeEqual(a: string, b: string): boolean;
export async function bad(form: FormData, pepper: string, id: string) {
  const csrf = form.get("csrf");
  if (csrf !== (await csrfToken(pepper, id))) return false;
  return true;
}
export async function good(form: FormData, pepper: string, id: string) {
  const csrf = form.get("csrf");
  if (csrf === null || typeof csrf !== "string") return false;
  return safeEqual(csrf, await csrfToken(pepper, id));
}
