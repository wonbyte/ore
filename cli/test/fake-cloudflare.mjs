// A fake Cloudflare API for the tests: a fetch that answers from a table
// of routes and records every request. Nothing here touches the network.

export const ACCOUNT = "0123456789abcdef0123456789abcdef";
export const OTHER_ACCOUNT = "fedcba9876543210fedcba9876543210";
export const API_TOKEN = "test-token-value-never-printed";

/**
 * @param {any} result
 * @param {any} [resultInfo]
 */
export function ok(result, resultInfo) {
  return {
    status: 200,
    body: {
      success: true,
      errors: [],
      messages: [],
      result,
      result_info: resultInfo,
    },
  };
}

/**
 * @param {number} status
 * @param {number} code
 * @param {string} message
 */
export function error(status, code, message) {
  return {
    status,
    body: {
      success: false,
      errors: [{ code, message }],
      messages: [],
      result: null,
    },
  };
}

/** @typedef {{ status: number, body: any } | Error} Answer */

/** A healthy Workers Paid account with the zone example.com. */
export function healthyRoutes() {
  const a = `/accounts/${ACCOUNT}`;
  /** @type {Record<string, Answer>} */
  const routes = {
    "/user/tokens/verify": ok({ id: "tok1", status: "active" }),
    "/accounts": ok([{ id: ACCOUNT, name: "Acme" }], {
      page: 1,
      per_page: 50,
      total_pages: 1,
    }),
    [`${a}/tokens/verify`]: ok({ id: "tok1", status: "active" }),
    [`${a}/subscriptions`]: ok([
      {
        id: "s1",
        rate_plan: { id: "workers_paid", public_name: "Workers Paid" },
      },
    ]),
    [`${a}/r2/buckets`]: ok({ buckets: [] }),
    [`${a}/artifacts/namespaces`]: ok([]),
    [`${a}/containers/applications`]: ok([]),
    [`${a}/workflows`]: ok([]),
    [`${a}/workers/durable_objects/namespaces`]: ok([]),
    [`${a}/queues`]: ok([]),
    [`${a}/d1/database`]: ok([]),
    [`${a}/storage/kv/namespaces`]: ok([]),
    [`${a}/email/sending/limits`]: ok({ daily: 100 }),
    "/zones?name=git.example.com": ok([]),
    "/zones?name=example.com": ok([
      {
        id: "zone1",
        name: "example.com",
        status: "active",
        plan: { name: "Pro Website", legacy_id: "pro" },
      },
    ]),
    "/zones/zone1/email/sending/subdomains": ok([{ name: "example.com" }]),
    "/zones/zone1/spectrum/apps": ok([]),
  };
  return routes;
}

/**
 * A fetch over `routes`. A route key is the API path, plus `?name=` for
 * /zones. Unknown paths answer 404 and are recorded in `unmatched`.
 *
 * @param {Record<string, Answer>} routes
 */
export function fakeFetch(routes) {
  /** @type {{ method: string, url: URL, headers: Record<string, string> }[]} */
  const calls = [];
  /** @type {string[]} */
  const unmatched = [];
  /** @type {typeof globalThis.fetch} */
  const fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push({
      method: init?.method ?? "GET",
      url,
      headers: /** @type {Record<string, string>} */ (init?.headers ?? {}),
    });
    if (
      url.origin !== "https://api.cloudflare.com" ||
      !url.pathname.startsWith("/client/v4/")
    ) {
      throw new Error(`unexpected host or path ${url}`);
    }
    let key = url.pathname.slice("/client/v4".length);
    if (key === "/zones") key += `?name=${url.searchParams.get("name")}`;
    const answer = routes[key];
    if (answer instanceof Error) throw answer;
    if (!answer) {
      unmatched.push(key);
      return new Response(
        JSON.stringify(error(404, 7003, "No route for that URI").body),
        { status: 404 },
      );
    }
    return new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetch, calls, unmatched };
}
