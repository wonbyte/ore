// A small path router: method plus a pattern with ":name" segments and an
// optional trailing "*rest" that swallows the remainder (used for file
// paths). No regular expressions in route definitions, so a route reads
// as the path it serves.

export interface RouteParams {
  readonly [name: string]: string;
}

export interface RouteMatch<H> {
  readonly handler: H;
  readonly params: RouteParams;
  // The pattern as registered, for logs ("/api/repos/:owner/:name").
  readonly pattern: string;
}

interface Route<H> {
  readonly method: string;
  readonly pattern: string;
  readonly segments: readonly string[];
  readonly handler: H;
}

export class Router<H> {
  readonly #routes: Route<H>[] = [];

  // A router with `from`'s routes first, for a table built in parts.
  constructor(from?: Router<H>) {
    if (from !== undefined) this.#routes.push(...from.#routes);
  }

  add(method: string, pattern: string, handler: H): this {
    this.#routes.push({
      method,
      pattern,
      segments: pattern.split("/").filter((segment) => segment.length > 0),
      handler,
    });
    return this;
  }

  // Every route, in the order added: what the API description
  // (src/api/openapi.ts) is made from.
  routes(): readonly { method: string; pattern: string; handler: H }[] {
    return this.#routes.map(({ method, pattern, handler }) => ({
      method,
      pattern,
      handler,
    }));
  }

  // Replaces the handler of each "METHOD pattern" in `keys` with
  // `wrap(handler)`. Every key must name a route: a list of routes kept
  // beside the table cannot name one it no longer has.
  wrap(keys: Iterable<string>, wrap: (handler: H) => H): this {
    for (const key of keys) {
      const at = this.#routes.findIndex(
        (route) => `${route.method} ${route.pattern}` === key,
      );
      const route = this.#routes[at];
      if (route === undefined) throw new Error(`no route ${key} to wrap`);
      this.#routes[at] = { ...route, handler: wrap(route.handler) };
    }
    return this;
  }

  // Returns the first route whose pattern matches, "method_mismatch" when a
  // route matches the path but not the method, or null for no route.
  match(
    method: string,
    pathname: string,
  ): RouteMatch<H> | "method_mismatch" | null {
    const parts = pathname.split("/").filter((segment) => segment.length > 0);
    let pathMatched = false;
    for (const route of this.#routes) {
      const params = matchSegments(route.segments, parts);
      if (params === null) continue;
      pathMatched = true;
      if (route.method === method)
        return { handler: route.handler, params, pattern: route.pattern };
    }
    return pathMatched ? "method_mismatch" : null;
  }
}

function matchSegments(
  pattern: readonly string[],
  parts: readonly string[],
): RouteParams | null {
  const params: Record<string, string> = {};
  for (let index = 0; index < pattern.length; index++) {
    const segment = pattern[index] as string;
    if (segment.startsWith("*")) {
      const rest = parts.slice(index);
      if (rest.length === 0) return null;
      params[segment.slice(1)] = rest.map(decodeSegment).join("/");
      return params;
    }
    const part = parts[index];
    if (part === undefined) return null;
    if (segment.startsWith(":")) {
      params[segment.slice(1)] = decodeSegment(part);
    } else if (segment !== part) {
      return null;
    }
  }
  return parts.length === pattern.length ? params : null;
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}
