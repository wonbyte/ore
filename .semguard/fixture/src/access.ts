// Examples for .semguard/rules/repo-access-checked.dl: `bad` is caught, `good` is not.

declare const catalog: {
  getRepo(o: string, n: string): Promise<object | null>;
};
declare function resolveRole(r: object): Promise<string>;
export async function bad(owner: string, name: string) {
  return catalog.getRepo(owner, name);
}
export async function good(owner: string, name: string) {
  const repo = await catalog.getRepo(owner, name);
  if (repo === null || (await resolveRole(repo)) === "none") return null;
  return repo;
}
export async function goodClosure(names: string[]) {
  const all = await Promise.all(names.map((n) => catalog.getRepo("o", n)));
  return Promise.all(all.map((r) => (r === null ? null : resolveRole(r))));
}
export async function excused(owner: string) {
  // semguard: -repo-access-checked -- fixture: a service callback
  return catalog.getRepo(owner, "x");
}
