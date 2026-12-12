// Health checks after each deploy: plain GETs to the Workers' public
// routes, with no credentials.
//
//   stratadb  GET /health      { "status": "ok", "version": "<id>" }
//   ore       GET /health      { "ok": true, "service": "ore" }
//   ore       GET /api/status  { "state": "operational" | "degraded" | "down", "parts": [...] }
//
// A Worker just deployed to a new custom domain may answer only once its
// certificate is issued, so each check retries for a while.

/**
 * @typedef {{
 *   fetch: typeof globalThis.fetch,
 *   sleep: (ms: number) => Promise<void>,
 *   attempts: number,
 *   intervalMs: number,
 * }} HealthOptions
 * @typedef {{ ok: boolean, detail: string, warning?: string }} HealthResult
 */

/**
 * @typedef {"stratadb" | "ore" | "ore-status"} HealthKind
 */

/** @type {Record<HealthKind, string>} */
export const HEALTH_PATHS = {
  stratadb: "/health",
  ore: "/health",
  "ore-status": "/api/status",
};

/**
 * Reads one answer.
 * @param {HealthKind} kind
 * @param {number} status
 * @param {any} body
 * @returns {HealthResult}
 */
function judge(kind, status, body) {
  if (status !== 200) return { ok: false, detail: `HTTP ${status}` };
  if (kind === "stratadb") {
    return body?.status === "ok"
      ? { ok: true, detail: `ok, version ${body.version ?? "unknown"}` }
      : { ok: false, detail: `unexpected answer ${JSON.stringify(body)}` };
  }
  if (kind === "ore") {
    return body?.ok === true
      ? { ok: true, detail: "ok" }
      : { ok: false, detail: `unexpected answer ${JSON.stringify(body)}` };
  }
  const parts = Array.isArray(body?.parts) ? body.parts : [];
  const down = parts.filter((/** @type {any} */ p) => p?.state === "down");
  if (body?.state === "down" || down.length) {
    return {
      ok: false,
      detail: `down: ${down.map((/** @type {any} */ p) => p.id ?? p.name).join(", ") || "the server"}`,
    };
  }
  if (typeof body?.state !== "string") {
    return { ok: false, detail: `unexpected answer ${JSON.stringify(body)}` };
  }
  const degraded = parts
    .filter((/** @type {any} */ p) => p?.state !== "operational")
    .map((/** @type {any} */ p) => `${p.id ?? p.name} ${p.state}`);
  return {
    ok: true,
    detail: `ok (${body.state})`,
    // A new install has no backup drill yet, which reads as degraded.
    ...(degraded.length ? { warning: degraded.join(", ") } : {}),
  };
}

/**
 * @param {HealthOptions} options
 * @param {HealthKind} kind
 * @param {string} origin  https://host
 * @returns {Promise<HealthResult>}
 */
export async function checkHealth(options, kind, origin) {
  const url = new URL(HEALTH_PATHS[kind], origin);
  /** @type {HealthResult} */
  let last = { ok: false, detail: "not checked" };
  for (let attempt = 1; attempt <= options.attempts; attempt++) {
    if (attempt > 1) await options.sleep(options.intervalMs);
    try {
      const res = await options.fetch(url, {
        method: "GET",
        headers: { accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      const text = await res.text();
      /** @type {any} */
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = text.slice(0, 200);
      }
      last = judge(kind, res.status, body);
      if (last.ok) return last;
    } catch (err) {
      last = {
        ok: false,
        detail: `no answer: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  return last;
}
