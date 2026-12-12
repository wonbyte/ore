// Raw TCP for the SSH gateway (src/ssh/gateway.ts). Spectrum delivers a
// connection to the Worker's connect handler; it is passed to the
// SshGateway Durable Object, whose container runs ore's SSH server
// (ssh/), and bytes flow both ways until either side closes.
//
// The handler closes every connection unless the gateway is on and the
// SSH_GATEWAY_CONTAINER binding exists; a deployment with the "ssh"
// setting (scripts/deploy-config.mjs) has both (docs/how-it-works.md,
// "SSH gateway").
//
// Capacity: a pool of SSH_GATEWAY_INSTANCES gateways (each its own Durable
// Object and container, at most SSH_GATEWAY_CONNECTIONS connections at
// once). A connection goes to the first gateway with room, the first
// ("ssh") before the rest, so the others start only under load; a gateway
// other than the first stops its container once it has been idle for
// IDLE_MS. When every gateway is full the connection is closed.

import { DurableObject } from "cloudflare:workers";
import { hashPatSecret } from "../auth/pat";
import { sshGatewayConfig } from "./gateway";

// The port ore's SSH server listens on inside the container.
export const CONTAINER_PORT = 2222;
// How long a cold container has to start listening.
const START_TRIES = 40;
const START_INTERVAL_MS = 250;
// How long a connection waits for a container at all. Right after a
// deploy creates or rolls out the container application, start() fails
// with "There is no container instance that can be provided to this
// Durable Object, try again later" until an instance is placed; a client
// waiting for the SSH banner is held through that rather than hung up on.
export const READY_DEADLINE_MS = 60_000;
export const READY_RETRY_MS = 2_000;

type GatewayBinding = DurableObjectNamespace<SshGateway>;

export const DEFAULT_INSTANCES = 1;
export const MAX_INSTANCES = 8;
export const DEFAULT_CONNECTIONS = 40;
export const MAX_CONNECTIONS = 1000;
// How long an admission waits for its connection before it lapses.
export const ADMIT_TTL_MS = 30_000;
// How long a gateway other than the first stays up with nothing open.
export const IDLE_MS = 10 * 60_000;

function bounded(value: string | undefined, fallback: number, max: number) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, max) : fallback;
}

// The pool's size and each gateway's connection limit, from the vars.
export function gatewayPool(env: Env): {
  readonly instances: number;
  readonly connections: number;
} {
  const vars = env as Partial<
    Record<"SSH_GATEWAY_INSTANCES" | "SSH_GATEWAY_CONNECTIONS", string>
  >;
  return {
    instances: bounded(
      vars.SSH_GATEWAY_INSTANCES,
      DEFAULT_INSTANCES,
      MAX_INSTANCES,
    ),
    connections: bounded(
      vars.SSH_GATEWAY_CONNECTIONS,
      DEFAULT_CONNECTIONS,
      MAX_CONNECTIONS,
    ),
  };
}

// The gateway's Durable Object name: the first keeps the name the single
// gateway had.
export function gatewayName(index: number): string {
  return index === 0 ? "ssh" : `ssh-${index}`;
}

// One client's share of a gateway's connections: a tenth, and at least
// two, so that one address cannot take every slot (each gateway counts
// its own; a client spread over the pool gets this share of each).
export function perSourceLimit(limit: number): number {
  return Math.max(2, Math.ceil(limit / 10));
}

// The client's address without its port, as the connect handler's
// socket reports it ("203.0.113.5:51234", "[2001:db8::1]:51234"); empty
// when the runtime gives none. An IPv6 address counts as its /48 prefix:
// slots are taken before the client authenticates, and one customer
// commonly holds a /56 or a whole /48 (free from tunnel brokers), so
// counting /64s would let one network fill every gateway from 40 of its
// prefixes. A /48 is the largest block normally assigned to one site.
// Used only to count, never logged.
export function sourceOf(address: string | undefined): string {
  if (address === undefined) return "";
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(address);
  if (bracketed !== null) return ipv6Prefix(bracketed[1] as string);
  const v4 = /^([0-9.]+):\d+$/.exec(address);
  if (v4 !== null) return v4[1] as string;
  return address.includes(":") ? ipv6Prefix(address) : address;
}

// A pseudonymous tag for a connection's source, for the connection log:
// "none" when the runtime gave no address, else its kind and the first 12
// hex digits of an HMAC under PAT_PEPPER of the day and the source. The
// same source gives the same tag all day and a new one the next, and the
// address itself is never logged (.semguard/rules/no-logged-secrets.dl).
// It shows whether the gateway sees clients' real addresses: behind a
// proxy that hides them (Spectrum without Proxy Protocol), every
// connection carries the same few tags.
export async function sourceTag(
  pepper: string,
  source: string,
  day: string,
): Promise<string> {
  if (source === "") return "none";
  const kind = source.includes(":") ? "v6" : "v4";
  const digest = await hashPatSecret(pepper, `ssh-source:${day}:${source}`);
  return `${kind}:${digest.slice(0, 12)}`;
}

// How many leading 16-bit groups of an IPv6 address name its source: 3,
// a /48 (see sourceOf).
const SOURCE_PREFIX_GROUPS = 3;

// The source prefix of an IPv6 address ("2001:db8:0::/48"); an
// IPv4-mapped address gives its IPv4 form; anything unparsable is kept
// as it is.
function ipv6Prefix(address: string): string {
  const bare = address.replace(/%.*$/, "").toLowerCase();
  const mapped = /^::ffff:([0-9.]+)$/.exec(bare);
  if (mapped !== null) return mapped[1] as string;
  const halves = bare.split("::");
  if (halves.length > 2) return bare;
  const head = halves[0] === "" ? [] : (halves[0] as string).split(":");
  const tail =
    halves.length === 2 && halves[1] !== ""
      ? (halves[1] as string).split(":")
      : [];
  const missing = 8 - head.length - tail.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return bare;
  const groups = [...head, ...Array<string>(missing).fill("0"), ...tail];
  if (!groups.every((group) => /^[0-9a-f]{1,4}$/.test(group))) return bare;
  return `${groups
    .slice(0, SOURCE_PREFIX_GROUPS)
    .map((group) => group.replace(/^0+(?=.)/, ""))
    .join(":")}::/${SOURCE_PREFIX_GROUPS * 16}`;
}

// One gateway's connections: those admitted (on their way) and those
// open, with the client address of each, when known. Admissions lapse
// after ADMIT_TTL_MS, so a connect handler that died between admitting
// and connecting holds no room for long.
export class Admissions {
  #admitted: { readonly at: number; readonly source: string }[] = [];
  #open = new Map<string, number>();
  #openTotal = 0;

  #prune(now: number): void {
    this.#admitted = this.#admitted.filter(
      (entry) => entry.at > now - ADMIT_TTL_MS,
    );
  }

  // Takes room for one connection if there is any, and if `source` (when
  // known) holds fewer than `perSource` of this gateway's connections.
  admit(
    now: number,
    limit: number,
    source = "",
    perSource = Number.POSITIVE_INFINITY,
  ): boolean {
    this.#prune(now);
    if (this.#openTotal + this.#admitted.length >= limit) return false;
    if (source !== "") {
      const held =
        (this.#open.get(source) ?? 0) +
        this.#admitted.filter((entry) => entry.source === source).length;
      if (held >= perSource) return false;
    }
    this.#admitted.push({ at: now, source });
    return true;
  }

  // A connection arrived: an admission becomes an open connection. The
  // newest goes, so an admission whose connection never came lapses on
  // time rather than being renewed by a later arrival. Returns the source
  // it is counted under, for closed(). (Two admissions racing may swap
  // sources; the counts stay bounded, the total stays exact.)
  opened(): string {
    const source = this.#admitted.pop()?.source ?? "";
    this.#openTotal += 1;
    if (source !== "")
      this.#open.set(source, (this.#open.get(source) ?? 0) + 1);
    return source;
  }

  // Gives back the room the last admit took.
  release(): void {
    this.#admitted.pop();
  }

  closed(source = ""): void {
    this.#openTotal = Math.max(0, this.#openTotal - 1);
    if (source === "") return;
    const left = (this.#open.get(source) ?? 0) - 1;
    if (left > 0) this.#open.set(source, left);
    else this.#open.delete(source);
  }

  idle(now: number): boolean {
    this.#prune(now);
    return this.#openTotal === 0 && this.#admitted.length === 0;
  }

  get open(): number {
    return this.#openTotal;
  }
}

function gatewayBinding(env: Env): GatewayBinding | null {
  return (
    (env as { SSH_GATEWAY_CONTAINER?: GatewayBinding }).SSH_GATEWAY_CONTAINER ??
    null
  );
}

// Copies bytes both ways; closes both sockets once either direction ends.
export async function splice(a: Socket, b: Socket): Promise<void> {
  const one = a.readable.pipeTo(b.writable).catch(() => {});
  const two = b.readable.pipeTo(a.writable).catch(() => {});
  await Promise.race([one, two]);
  await Promise.allSettled([a.close(), b.close()]);
}

// The Worker's connect handler.
export async function handleConnect(socket: Socket, env: Env): Promise<void> {
  const binding = gatewayBinding(env);
  if (sshGatewayConfig(env) === null || binding === null) {
    await socket.close();
    return;
  }
  const pool = gatewayPool(env);
  const source = sourceOf(
    await Promise.resolve(socket.opened).then(
      (info) => info?.remoteAddress,
      () => undefined,
    ),
  );
  console.log(
    JSON.stringify({
      msg: "ssh gateway: connection",
      source: await sourceTag(
        env.PAT_PEPPER,
        source,
        new Date().toISOString().slice(0, 10),
      ),
    }),
  );
  for (let index = 0; index < pool.instances; index++) {
    const stub = binding.getByName(gatewayName(index));
    let admitted: boolean;
    try {
      admitted = await stub.admit(pool.connections, index === 0, source);
    } catch (error) {
      console.error(
        JSON.stringify({
          msg: "ssh gateway: admit failed",
          gateway: index,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      continue;
    }
    if (!admitted) continue;
    const upstream = stub.connect(`localhost:${CONTAINER_PORT}`, {
      allowHalfOpen: false,
    });
    await splice(socket, upstream);
    return;
  }
  console.error(
    JSON.stringify({
      msg: "ssh gateway: full",
      instances: pool.instances,
      connections: pool.connections,
    }),
  );
  await socket.close();
}

export interface RetryClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

const realClock: RetryClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export interface RetryOptions {
  readonly clock?: RetryClock;
  readonly deadlineMs?: number;
  readonly retryMs?: number;
  // True once the client has gone: there is no one left to wait for.
  readonly abandoned?: () => boolean;
}

// Calls attempt, which is given the deadline (a clock reading) and must
// not run past it, until it gives a value; a failure or a null is
// retried until the deadline passes or the client goes. Giving up is
// reported with the last error any try threw, not thrown.
export async function retryUntilReady<T>(
  attempt: (deadline: number) => Promise<T | null>,
  onError: (error: unknown) => void,
  options: RetryOptions = {},
): Promise<T | null> {
  const clock = options.clock ?? realClock;
  const retryMs = options.retryMs ?? READY_RETRY_MS;
  const abandoned = options.abandoned ?? (() => false);
  const deadline = clock.now() + (options.deadlineMs ?? READY_DEADLINE_MS);
  let lastError: unknown = null;
  for (;;) {
    try {
      const value = await attempt(deadline);
      if (value !== null) return value;
    } catch (error) {
      lastError = error;
    }
    if (abandoned()) return null;
    if (clock.now() + retryMs > deadline) {
      onError(lastError ?? new Error("container did not start listening"));
      return null;
    }
    await clock.sleep(retryMs);
  }
}

export class SshGateway extends DurableObject<Env> {
  // A start under way, so connections that arrive together while the
  // container is cold start it once.
  #starting: Promise<void> | null = null;
  #connections = new Admissions();
  // Whether this gateway stops its container when idle (all but the first).
  #idleStop = false;
  // A stop under way: connections that arrive meanwhile wait for it and
  // then start the container afresh.
  #stopping: Promise<void> | null = null;

  // Room for one more connection, which then comes through connect().
  // The first gateway stays up. The others keep an alarm IDLE_MS ahead
  // while in use; it is stored, so it fires even if this object restarts
  // (a deploy) with connections open whose ends it never sees.
  async admit(limit: number, first: boolean, source = ""): Promise<boolean> {
    if (
      !this.#connections.admit(Date.now(), limit, source, perSourceLimit(limit))
    )
      return false;
    this.#idleStop = !first;
    if (first) return true;
    try {
      await this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
    } catch (error) {
      this.#connections.release();
      throw error;
    }
    return true;
  }

  override async connect(socket: Socket): Promise<void> {
    const source = this.#connections.opened();
    try {
      await this.#serve(socket);
    } finally {
      this.#connections.closed(source);
      if (this.#idleStop && this.#connections.idle(Date.now()))
        await this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
    }
  }

  // Stops the container of a gateway that stayed idle; one still in use
  // is looked at again later.
  override async alarm(): Promise<void> {
    if (!this.#connections.idle(Date.now())) {
      await this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
      return;
    }
    const container = this.ctx.container;
    if (container?.running !== true || this.#stopping !== null) return;
    this.#stopping = container
      .destroy()
      .catch((error: unknown) =>
        console.error(
          JSON.stringify({
            msg: "ssh gateway: stop failed",
            error: error instanceof Error ? error.message : String(error),
          }),
        ),
      )
      .finally(() => (this.#stopping = null));
    await this.#stopping;
  }

  async #serve(socket: Socket): Promise<void> {
    const container = this.ctx.container;
    const config = sshGatewayConfig(this.env);
    if (container === undefined || config === null) {
      await socket.close();
      return;
    }
    let gone = false;
    socket.closed.then(
      () => (gone = true),
      () => (gone = true),
    );
    const upstream = await retryUntilReady(
      async (deadline) => {
        await this.#stopping;
        try {
          this.#starting ??= this.#ensureStarted(container, config.secret);
          await this.#starting;
        } finally {
          this.#starting = null;
        }
        return this.#open(container, deadline);
      },
      (error) =>
        console.error(
          JSON.stringify({
            msg: "ssh gateway: no container",
            error: error instanceof Error ? error.message : String(error),
          }),
        ),
      { abandoned: () => gone },
    );
    if (upstream === null || gone) {
      await upstream?.close();
      await socket.close();
      return;
    }
    await splice(socket, upstream);
  }

  // Starts the container with the current configuration. One running
  // with another (a rotated secret or host key) is restarted, since its
  // environment is fixed at start: its connections end.
  async #ensureStarted(container: Container, secret: string): Promise<void> {
    const env = this.env as Partial<Record<"SSH_HOST_KEY", string>>;
    const vars = {
      ORE_URL: this.env.PUBLIC_URL,
      SSH_GATEWAY_SECRET: secret,
      SSH_HOST_KEY: env.SSH_HOST_KEY ?? "",
    };
    const digest = await configDigest(vars);
    if (container.running) {
      if ((await this.ctx.storage.get<string>("config")) === digest) return;
      await container.destroy();
    }
    await this.ctx.storage.put("config", digest);
    container.start({ enableInternet: true, env: vars });
  }

  // Connects to the server once it listens, giving up at the deadline.
  async #open(container: Container, deadline: number): Promise<Socket | null> {
    const port = container.getTcpPort(CONTAINER_PORT);
    for (let i = 0; i < START_TRIES && Date.now() < deadline; i++) {
      const upstream = port.connect(`10.0.0.1:${CONTAINER_PORT}`);
      try {
        await upstream.opened;
        return upstream;
      } catch {
        if (!container.running) return null;
        await new Promise((r) => setTimeout(r, START_INTERVAL_MS));
      }
    }
    return null;
  }
}

// A digest of the container's environment, stored instead of the secrets.
async function configDigest(vars: Record<string, string>): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(vars));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...hash].map((b) => b.toString(16).padStart(2, "0")).join("");
}
