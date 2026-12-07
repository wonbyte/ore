// Examples for .semguard/rules/constant-time-secret-compare.dl: a function
// named bad... is caught, one named good... is not.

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
export async function badWrapped(form: FormData, pepper: string, id: string) {
  const expected = await csrfToken(pepper, id);
  return ((form.get("csrf") as string | null) ?? "") !== expected;
}
declare function hotp(key: Uint8Array, step: number): Promise<string>;
export async function badNamed(key: Uint8Array, digits: string) {
  const code = await hotp(key, 1);
  return code === digits;
}
export function goodLength(csrf: string, expected: string) {
  return csrf.length === expected.length && safeEqual(csrf, expected);
}
