// Outgoing webhooks: each event the queue delivers is POSTed as JSON to
// the repository's active hooks that asked for its kind.
//
// - Headers: X-Ore-Event (push, issues, pull_request, check or ping),
//   X-Ore-Delivery (a UUID), and, for a hook with a secret,
//   X-Ore-Signature-256: "sha256=" and the hex HMAC-SHA-256 of the body.
// - At most once: a delivery that fails (no answer in 10 seconds, or a
//   status outside 2xx) is recorded on the hook and not retried, and a
//   message the consumer retries for its own reasons is delivered only
//   when it finally succeeds. A batch spends at most about 30 seconds on
//   deliveries; what it could not start is recorded as not sent.
// - An issue's or pull request's title, state and author are read when
//   delivering, so they are the current ones, not those at the event.
// - Each hook keeps its latest deliveries (catalog.recordHookDeliveries).
// - A hook delivers only while the admin who last set it could set it
//   again (adminStandingProblem): once they are removed, suspended, or
//   have revoked their tokens since, its deliveries are recorded as not
//   sent until a current admin saves it again.

import type { Catalog } from "../catalog/catalog";
import type {
  HookDelivery,
  HookEvent,
  HookRecord,
  RepoRecord,
} from "../catalog/model";
import { adminStandingProblem } from "../auth/principal";
import { open } from "../ci/sealed";
import { log } from "../log";
import type { CheckEvent } from "./check";
import type { IssueEvent } from "./issue";
import type { PullRequestEvent } from "./pull";
import type { PushEvent } from "./push";

export type OreEvent = PushEvent | IssueEvent | PullRequestEvent | CheckEvent;

const TIMEOUT_MS = 10_000;
// The longest a batch's deliveries may hold up the queue: a delivery not
// started by then is recorded as not sent.
const BATCH_BUDGET_MS = 30_000;
// Deliveries in flight at once, across a batch.
const PARALLEL = 6;

export interface HookEnv {
  readonly CI_SECRETS_KEY: string;
  readonly PUBLIC_URL: string;
}

// The additional data that binds a hook's sealed secret to it.
export function hookSecretContext(repo: RepoRecord, id: string): string {
  return `hook\n${repo.artifactsName}\n${repo.generation}\n${id}`;
}

// A hook URL: HTTPS, a DNS name that is not ore's own or a local one, no
// credentials or fragment. Returns the reason it is refused, or null.
export function hookUrlProblem(url: string, publicUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "url must be an https URL";
  }
  if (parsed.protocol !== "https:" || url.length > 500)
    return "url must be an https URL of at most 500 characters";
  if (parsed.username !== "" || parsed.password !== "")
    return "url must not hold credentials; use a secret to sign deliveries";
  if (parsed.hash !== "") return "url must not have a fragment";
  const host = parsed.hostname.toLowerCase();
  if (
    // "box.local." is "box.local": a trailing dot would slip past the
    // suffix and own-host checks.
    host.endsWith(".") ||
    host.startsWith("[") ||
    /^[0-9.]+$/.test(host) ||
    !host.includes(".") ||
    /\.(localhost|local|internal|lan|home|arpa)$/.test(host)
  )
    return "url must name a public host by its DNS name";
  if (host === new URL(publicUrl).hostname.toLowerCase())
    return "url must not be ore itself";
  return null;
}

function event(e: OreEvent): HookEvent {
  return e.type === "issue" ? "issues" : e.type;
}

// The JSON body for an event.
async function payload(
  catalog: Catalog,
  env: HookEnv,
  repo: RepoRecord,
  e: OreEvent,
): Promise<Record<string, unknown>> {
  const repository = {
    owner: repo.owner,
    name: repo.name,
    fullName: `${repo.owner}/${repo.name}`,
    visibility: repo.visibility,
    url: `${env.PUBLIC_URL}/${repo.owner}/${repo.name}`,
    cloneUrl: `${env.PUBLIC_URL}/${repo.owner}/${repo.name}.git`,
  };
  // An agent's work says for whom it was done.
  const provenance = e.type === "check" ? undefined : e.provenance;
  const common = {
    repository,
    by: e.by,
    at: e.at,
    ...(provenance !== undefined ? { provenance } : {}),
  };
  switch (e.type) {
    case "push":
      return {
        ...common,
        ref: e.ref,
        before: e.before,
        after: e.after,
        kind: e.kind,
      };
    case "issue": {
      const issue = await catalog.getIssue(repo, e.number);
      return {
        ...common,
        action: e.action,
        issue: {
          number: e.number,
          title: issue?.title ?? null,
          state: issue?.state ?? null,
          author: issue?.author ?? null,
          url: `${repository.url}/issues/${e.number}`,
        },
        ...(e.commentId !== undefined ? { commentId: e.commentId } : {}),
        ...(e.pull !== undefined ? { pull: e.pull } : {}),
      };
    }
    case "pull_request": {
      const pull = await catalog.getPull(repo, e.number);
      return {
        ...common,
        action: e.action,
        pullRequest: {
          number: e.number,
          title: pull?.title ?? null,
          state: pull?.state ?? null,
          author: pull?.author ?? null,
          // As it was when the event happened.
          draft: e.draft === true,
          base: e.base,
          head: e.head,
          // The ref the head commit is read from in this repository.
          headRef:
            e.headRepo === undefined
              ? `refs/heads/${e.head}`
              : `refs/pull/${e.number}/head`,
          ...(e.headRepo !== undefined ? { headRepo: e.headRepo } : {}),
          url: `${repository.url}/pulls/${e.number}`,
        },
        ...(e.reviewId !== undefined ? { reviewId: e.reviewId } : {}),
        ...(e.review !== undefined ? { review: e.review } : {}),
        ...(e.threadId !== undefined ? { threadId: e.threadId } : {}),
      };
    }
    case "check":
      return {
        ...common,
        action: e.action,
        sha: e.sha,
        check: e.check,
        status: e.status,
        conclusion: e.conclusion ?? null,
        ...(e.run !== undefined ? { run: e.run } : {}),
      };
  }
}

async function signature(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)),
  );
  return `sha256=${[...mac].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

// POSTs one body to one hook and says how it went. Never throws.
export async function deliver(
  env: HookEnv,
  repo: RepoRecord,
  hook: HookRecord,
  kind: string,
  action: string | undefined,
  body: Record<string, unknown>,
): Promise<HookDelivery> {
  const id = crypto.randomUUID();
  const at = new Date().toISOString();
  const started = Date.now();
  const done = (fields: {
    status: number;
    ok: boolean;
    error?: string;
  }): HookDelivery => ({
    id,
    event: kind,
    ...(action !== undefined ? { action } : {}),
    at,
    ms: Date.now() - started,
    ...fields,
  });
  const text = JSON.stringify({ event: kind, ...body });
  let secret: string | null = null;
  if (hook.secret !== null) {
    try {
      secret = await open(
        env.CI_SECRETS_KEY,
        "catalog",
        hook.secret,
        hookSecretContext(repo, hook.id),
      );
    } catch {
      // Sealed under another CI_SECRETS_KEY, or damaged: nothing is sent
      // unsigned in its place.
      return done({
        status: 0,
        ok: false,
        error: "could not sign: set the secret again",
      });
    }
  }
  try {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "user-agent": "ore-webhooks",
      "x-ore-event": kind,
      "x-ore-delivery": id,
    };
    if (secret !== null)
      headers["x-ore-signature-256"] = await signature(secret, text);
    const response = await fetch(hook.url, {
      method: "POST",
      headers,
      body: text,
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await response.body?.cancel();
    return done({
      status: response.status,
      ok: response.status >= 200 && response.status < 300,
      ...(response.status >= 200 && response.status < 300
        ? {}
        : { error: `answered ${response.status}` }),
    });
  } catch (error) {
    const timedOut =
      error instanceof Error &&
      (error.name === "TimeoutError" || error.name === "AbortError");
    return done({
      status: 0,
      ok: false,
      error: timedOut
        ? "no answer in 10 seconds"
        : error instanceof TypeError
          ? "could not connect"
          : `could not send: ${error instanceof Error ? error.name : "error"}`,
    });
  }
}

// A delivery the batch had no time left for, or that was withheld.
function skipped(
  kind: string,
  action: string | undefined,
  error = "not sent: slow deliveries used up the batch's time",
): HookDelivery {
  return {
    id: crypto.randomUUID(),
    event: kind,
    ...(action !== undefined ? { action } : {}),
    at: new Date().toISOString(),
    status: 0,
    ok: false,
    error,
    ms: 0,
  };
}

// Delivers a batch's recorded events to the hooks that asked for them.
// Never throws: a failure is logged and recorded, and the queue messages
// are already settled.
export async function deliverEvents(
  env: HookEnv,
  catalog: Catalog,
  events: readonly OreEvent[],
): Promise<void> {
  const byRepo = new Map<string, OreEvent[]>();
  for (const e of events) {
    const key = `${e.owner}/${e.repo}/${e.generation}`;
    byRepo.set(key, [...(byRepo.get(key) ?? []), e]);
  }
  const jobs: ((late: boolean) => Promise<void>)[] = [];
  const results = new Map<
    string,
    { repo: RepoRecord; deliveries: HookDelivery[] }
  >();
  for (const group of byRepo.values()) {
    const first = group[0]!;
    try {
      const repo = await catalog.findRepo(
        first.owner,
        first.repo,
        first.generation,
      );
      if (
        repo === null ||
        repo.generation !== first.generation ||
        repo.state !== "active"
      )
        continue;
      const hooks = (await catalog.getHooks(repo)).filter((h) => h.active);
      if (hooks.length === 0) continue;
      // Why each hook's setter may no longer have it deliver, if so.
      const withheld = new Map<string, string>();
      for (const hook of hooks) {
        const problem = await adminStandingProblem(
          catalog,
          repo,
          hook.updatedBy ?? hook.createdBy,
          hook.lineageAt ?? hook.updatedAt,
        );
        if (problem !== null)
          withheld.set(
            hook.id,
            `not sent: ${problem}; an admin saves the hook again`,
          );
      }
      for (const e of group) {
        const wanted = hooks.filter((h) => h.events.includes(event(e)));
        if (wanted.length === 0) continue;
        const body = await payload(catalog, env, repo, e);
        const action = "action" in e ? e.action : undefined;
        for (const hook of wanted)
          jobs.push(async (late) => {
            const reason = withheld.get(hook.id);
            const delivery =
              reason !== undefined
                ? skipped(event(e), action, reason)
                : late
                  ? skipped(event(e), action)
                  : await deliver(env, repo, hook, event(e), action, body);
            const key = `${repo.owner}/${repo.name}/${hook.id}`;
            const known = results.get(key) ?? { repo, deliveries: [] };
            known.deliveries.push(delivery);
            results.set(key, known);
          });
      }
    } catch (error) {
      log("error", "hooks.prepare_failed", {
        owner: first.owner,
        repo: first.repo,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const deadline = Date.now() + BATCH_BUDGET_MS;
  const run = async () => {
    for (let job = jobs.shift(); job !== undefined; job = jobs.shift())
      await job(Date.now() > deadline);
  };
  await Promise.all(Array.from({ length: PARALLEL }, run));
  for (const [key, { repo, deliveries }] of results) {
    const hookId = key.slice(key.lastIndexOf("/") + 1);
    try {
      await catalog.recordHookDeliveries(repo, hookId, deliveries);
    } catch (error) {
      log("error", "hooks.record_failed", {
        owner: repo.owner,
        repo: repo.name,
        hook: hookId,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
