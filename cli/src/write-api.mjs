// The only requests ore-cli sends that change a Cloudflare account. Used by
// `install` and `upgrade` alone; preflight gets the read-only client
// (src/http.mjs) and never this one.
//
// The client is four named operations, not a general request function:
//
//   createQueue(name)                POST /accounts/{id}/queues
//   createBucket(name)               POST /accounts/{id}/r2/buckets
//   putBucketLifecycle(name, rules)  PUT  /accounts/{id}/r2/buckets/{name}/lifecycle
//   createD1Database(name)           POST /accounts/{id}/d1/database
//
// Everything else an install changes (Workers, their secrets, custom
// domains, KV namespaces) goes through `wrangler deploy` and `wrangler
// rollback`, run by src/install.mjs. A dry run swaps this client for
// `dryRunWriteApi`, which prints each request and sends nothing.

import { API_BASE, failure, readResponse } from "./http.mjs";

/** @typedef {import("./http.mjs").ApiResponse} ApiResponse */

/**
 * @typedef {{
 *   createQueue: (name: string) => Promise<ApiResponse>,
 *   createBucket: (name: string) => Promise<ApiResponse>,
 *   putBucketLifecycle: (bucket: string, rules: object[]) => Promise<ApiResponse>,
 *   createD1Database: (name: string) => Promise<ApiResponse>,
 * }} WriteApi
 */

const NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;

/**
 * The requests each operation sends, so the live and the dry-run clients
 * describe them in the same words.
 *
 * @param {string} accountId
 */
function requests(accountId) {
  if (!/^[0-9a-f]{32}$/.test(accountId)) {
    throw new Error("the write client needs a 32-character account id");
  }
  const a = `/accounts/${accountId}`;
  /** @param {string} name */
  const checked = (name) => {
    if (!NAME.test(name)) throw new Error(`not a resource name: ${name}`);
    return name;
  };
  return {
    /** @param {string} name */
    createQueue: (name) => ({
      method: "POST",
      path: `${a}/queues`,
      body: { queue_name: checked(name) },
    }),
    /** @param {string} name */
    createBucket: (name) => ({
      method: "POST",
      path: `${a}/r2/buckets`,
      body: { name: checked(name) },
    }),
    /**
     * @param {string} bucket
     * @param {object[]} rules
     */
    putBucketLifecycle: (bucket, rules) => ({
      method: "PUT",
      path: `${a}/r2/buckets/${checked(bucket)}/lifecycle`,
      body: { rules },
    }),
    /** @param {string} name */
    createD1Database: (name) => ({
      method: "POST",
      path: `${a}/d1/database`,
      body: { name: checked(name) },
    }),
  };
}

/**
 * @param {{
 *   apiToken: string,
 *   accountId: string,
 *   fetch?: typeof globalThis.fetch,
 *   base?: string,
 *   timeoutMs?: number,
 *   onRequest?: (line: string) => void,
 * }} options
 * @returns {WriteApi}
 */
export function createWriteApi({
  apiToken,
  accountId,
  fetch = globalThis.fetch,
  base = API_BASE,
  timeoutMs = 30000,
  onRequest = () => {},
}) {
  const make = requests(accountId);
  /**
   * @param {{ method: string, path: string, body: object }} req
   * @returns {Promise<ApiResponse>}
   */
  async function send({ method, path, body }) {
    onRequest(`${method} ${path} ${JSON.stringify(body)}`);
    try {
      const res = await fetch(new URL(base + path), {
        method,
        headers: {
          authorization: `Bearer ${apiToken}`,
          accept: "application/json",
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      return await readResponse(res);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return failure(0, [{ message: `no answer from the API: ${message}` }]);
    }
  }
  return {
    createQueue: async (name) => send(make.createQueue(name)),
    createBucket: async (name) => send(make.createBucket(name)),
    putBucketLifecycle: async (bucket, rules) =>
      send(make.putBucketLifecycle(bucket, rules)),
    createD1Database: async (name) => send(make.createD1Database(name)),
  };
}

/**
 * The dry-run stand-in: prints each request it would send and answers as
 * if it had worked, without a network call.
 *
 * @param {string} accountId
 * @param {(line: string) => void} print
 * @returns {WriteApi}
 */
export function dryRunWriteApi(accountId, print) {
  const make = requests(accountId);
  /**
   * @param {{ method: string, path: string, body: object }} req
   * @param {any} result
   * @returns {Promise<ApiResponse>}
   */
  const pretend = async ({ method, path, body }, result) => {
    print(`would send ${method} ${path} ${JSON.stringify(body)}`);
    return {
      ok: true,
      status: 200,
      result,
      resultInfo: undefined,
      errors: [],
    };
  };
  return {
    createQueue: (name) =>
      pretend(make.createQueue(name), {
        queue_id: "(dry run)",
        queue_name: name,
      }),
    createBucket: (name) => pretend(make.createBucket(name), { name }),
    putBucketLifecycle: (bucket, rules) =>
      pretend(make.putBucketLifecycle(bucket, rules), {}),
    createD1Database: (name) =>
      pretend(make.createD1Database(name), { uuid: "(dry run)", name }),
  };
}
