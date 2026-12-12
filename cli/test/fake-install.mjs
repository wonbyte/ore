// A fake Cloudflare account for the install and upgrade tests: a stateful
// API (queues, R2 buckets and lifecycles, D1, Worker deployments), the
// Workers' public health routes, and a fake command runner standing in for
// git, npm, node and wrangler. Nothing here touches the network or spawns
// a process.

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { ACCOUNT, healthyRoutes } from "./fake-cloudflare.mjs";

/**
 * @typedef {{ command: string, args: string[], cwd: string }} Ran
 * @typedef {{ method: string, path: string, body?: any }} Write
 */

/**
 * @param {{ prefix?: string, domain?: string }} [options]
 */
export function fakeCloud({
  prefix = "acme",
  domain = "git.example.com",
} = {}) {
  const a = `/accounts/${ACCOUNT}`;
  const workers = {
    stratadb: `${prefix}-stratadb`,
    ci: `${prefix}-ore-ci`,
    ore: `${prefix}-ore`,
  };
  const parent = domain.split(".").slice(1).join(".");
  const hosts = {
    [domain]: workers.ore,
    [`db.${parent}`]: workers.stratadb,
    [`${workers.ore}.acme-sub.workers.dev`]: workers.ore,
    [`${workers.stratadb}.acme-sub.workers.dev`]: workers.stratadb,
  };

  const cloud = {
    /** @type {{ queue_id: string, queue_name: string }[]} */
    queues: [],
    /** @type {string[]} */
    buckets: [],
    /** @type {Record<string, any[]>} */
    lifecycles: {},
    /** @type {{ uuid: string, name: string }[]} */
    databases: [],
    /** @type {Record<string, { versionId: string, release: string }[]>} */
    versions: {},
    /** @type {Record<string, { versionId: string, release: string }>} */
    live: {},
    /** Writes the API received, in order. */
    /** @type {Write[]} */
    writes: [],
    /** Every request: method and URL. */
    /** @type {{ method: string, url: string }[]} */
    requests: [],
    /** Commands the runner was asked to run. */
    /** @type {Ran[]} */
    commands: [],
    /** Secret names each deploy sent, by Worker. */
    /** @type {Record<string, string[]>} */
    secretsSent: {},
    /** "METHOD path" of API writes that fail once. */
    /** @type {Set<string>} */
    failWrites: new Set(),
    /** Commands that fail: a predicate over the command. */
    /** @type {(ran: Ran) => boolean} */
    failCommand: () => false,
    /** Releases a Worker is broken in: health answers 500. */
    /** @type {(worker: string, release: string) => boolean} */
    broken: () => false,
    /** Lines a failing command prints (to test redaction). */
    /** @type {(ran: Ran) => string} */
    failOutput: () => "something went wrong",
    workers,
    subdomain: "acme-sub",
  };

  let nextId = 1;
  const id = (/** @type {string} */ kind) => `${kind}-${nextId++}`;
  /** @param {any} result @param {any} [info] */
  const ok = (result, info) =>
    Response.json({
      success: true,
      errors: [],
      messages: [],
      result,
      result_info: info,
    });
  /** @param {number} status @param {number} code @param {string} message */
  const err = (status, code, message) =>
    Response.json(
      {
        success: false,
        errors: [{ code, message }],
        messages: [],
        result: null,
      },
      { status },
    );

  const routes = healthyRoutes();

  /** @type {typeof globalThis.fetch} */
  const fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    cloud.requests.push({ method, url: url.toString() });

    if (url.origin !== "https://api.cloudflare.com") {
      // A Worker's public routes.
      const worker = hosts[url.host];
      if (!worker || method !== "GET")
        throw new Error(`unexpected request ${method} ${url}`);
      const live = cloud.live[worker];
      if (!live) return new Response("no such Worker", { status: 404 });
      if (cloud.broken(worker, live.release))
        return new Response("Worker threw an exception", { status: 500 });
      if (url.pathname === "/health" && worker === workers.stratadb)
        return Response.json({ status: "ok", version: live.versionId });
      if (url.pathname === "/health")
        return Response.json({ ok: true, service: "ore" });
      if (url.pathname === "/api/status")
        return Response.json({
          state: "degraded",
          parts: [
            { id: "catalog", state: "operational" },
            { id: "backups", state: "degraded" },
          ],
        });
      return new Response("not found", { status: 404 });
    }

    const path = url.pathname.slice("/client/v4".length);
    /** @type {any} */
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (method !== "GET") {
      cloud.writes.push({ method, path, body });
      const key = `${method} ${path}`;
      if (cloud.failWrites.has(key)) {
        cloud.failWrites.delete(key);
        return err(500, 10001, "internal error, try again");
      }
    }

    if (path === `${a}/queues`) {
      if (method === "GET")
        return ok(cloud.queues, { page: 1, total_pages: 1 });
      if (method === "POST") {
        const q = { queue_id: id("queue"), queue_name: body.queue_name };
        cloud.queues.push(q);
        return ok(q);
      }
    }
    if (path === `${a}/r2/buckets`) {
      if (method === "GET")
        return ok({ buckets: cloud.buckets.map((name) => ({ name })) });
      if (method === "POST") {
        cloud.buckets.push(body.name);
        return ok({ name: body.name });
      }
    }
    const lifecycle = path.match(
      /^\/accounts\/[0-9a-f]+\/r2\/buckets\/([^/]+)\/lifecycle$/,
    );
    if (lifecycle) {
      const bucket = /** @type {string} */ (lifecycle[1]);
      if (!cloud.buckets.includes(bucket))
        return err(404, 10006, "bucket not found");
      if (method === "GET")
        return ok({ rules: cloud.lifecycles[bucket] ?? [] });
      if (method === "PUT") {
        cloud.lifecycles[bucket] = body.rules;
        return ok({});
      }
    }
    if (path === `${a}/d1/database`) {
      if (method === "GET") {
        const name = url.searchParams.get("name");
        return ok(cloud.databases.filter((db) => !name || db.name === name));
      }
      if (method === "POST") {
        const db = {
          uuid: `${String(nextId++).padStart(8, "0")}-0000-4000-8000-000000000000`,
          name: body.name,
        };
        cloud.databases.push(db);
        return ok(db);
      }
    }
    if (path === `${a}/workers/subdomain` && method === "GET") {
      return ok({ subdomain: cloud.subdomain });
    }
    const deployments = path.match(
      /^\/accounts\/[0-9a-f]+\/workers\/scripts\/([^/]+)\/deployments$/,
    );
    if (deployments && method === "GET") {
      const live = cloud.live[/** @type {string} */ (deployments[1])];
      if (!live)
        return err(404, 10007, "This Worker does not exist on your account.");
      return ok({
        deployments: [
          {
            id: id("deployment"),
            versions: [{ version_id: live.versionId, percentage: 100 }],
          },
        ],
      });
    }

    // Preflight's reads.
    if (method === "GET") {
      let key = path;
      if (key === "/zones") key += `?name=${url.searchParams.get("name")}`;
      const answer = routes[key];
      if (answer && !(answer instanceof Error))
        return Response.json(answer.body, { status: answer.status });
    }
    throw new Error(`the fake API has no route for ${method} ${path}`);
  };

  /** @type {import("../src/runner.mjs").Runner} */
  const runner = async ({ command, args, cwd }) => {
    /** @type {Ran} */
    const ran = { command, args, cwd };
    cloud.commands.push(ran);
    if (cloud.failCommand(ran))
      return { code: 1, output: cloud.failOutput(ran) };

    if (command === "git" && args[0] === "clone") {
      const dest = /** @type {string} */ (args.at(-1));
      const url = /** @type {string} */ (args.at(-2));
      mkdirSync(join(dest, "deploy"), { recursive: true });
      writeFileSync(join(dest, "package.json"), "{}");
      if (/ore\.git$/.test(url))
        mkdirSync(join(dest, "ci"), { recursive: true });
      return { code: 0, output: "" };
    }
    if (command === "npm" && args[0] === "ci")
      return { code: 0, output: "added 0 packages" };
    if (command === "node" && args[0] === "scripts/deploy-config.mjs") {
      const name = /** @type {string} */ (args[1]);
      JSON.parse(readFileSync(join(cwd, "deploy", `${name}.json`), "utf8"));
      writeFileSync(join(cwd, `.wrangler.${name}.jsonc`), "{}");
      return { code: 0, output: "" };
    }
    if (command === "npm" && args.join(" ") === "run --silent build:ui") {
      mkdirSync(join(cwd, "public", "ui"), { recursive: true });
      writeFileSync(join(cwd, "public/ui/client.js"), "console.log(1)");
      writeFileSync(join(cwd, "public/ui/style.css"), "body{}");
      return { code: 0, output: "" };
    }
    if (command === "npx" && args[0] === "--no" && args[1] === "wrangler") {
      const worker = workerOf(cwd, args);
      const release = releaseOf(cwd);
      if (args[2] === "deploy") {
        const at = args.indexOf("--secrets-file");
        if (at >= 0) {
          const file = /** @type {string} */ (args[at + 1]);
          assert.equal(statSync(file).mode & 0o777, 0o600, "secrets file mode");
          cloud.secretsSent[worker] = Object.keys(
            JSON.parse(readFileSync(file, "utf8")),
          ).sort((x, y) => x.localeCompare(y));
        }
        const version = { versionId: id(`${worker}-version`), release };
        (cloud.versions[worker] ??= []).push(version);
        cloud.live[worker] = version;
        return { code: 0, output: `Uploaded ${worker}` };
      }
      if (args[2] === "rollback") {
        const target = (cloud.versions[worker] ?? []).find(
          (v) => v.versionId === args[3],
        );
        assert.ok(target, `rollback to an unknown version ${args[3]}`);
        cloud.live[worker] = target;
        return { code: 0, output: `Rolled back ${worker}` };
      }
    }
    throw new Error(
      `the fake runner does not know ${command} ${args.join(" ")}`,
    );
  };

  /**
   * @param {string} cwd
   * @param {string[]} args
   */
  function workerOf(cwd, args) {
    if (args.some((arg) => arg.includes("ci-placeholder"))) return workers.ci;
    if (basename(cwd) === "stratadb") return workers.stratadb;
    if (basename(cwd) === "ci") return workers.ci;
    return workers.ore;
  }

  /** @param {string} cwd */
  function releaseOf(cwd) {
    const match = cwd.match(/releases\/([^/]+)\//);
    return match ? /** @type {string} */ (match[1]) : "unknown";
  }

  /** The deploy commands, as "worker@release" in order. */
  function deploys() {
    return cloud.commands
      .filter((c) => c.command === "npx" && c.args[2] === "deploy")
      .map((c) => `${workerOf(c.cwd, c.args)}@${releaseOf(c.cwd)}`);
  }

  return { cloud, fetch, runner, deploys };
}
