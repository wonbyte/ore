// Raw TCP for the SSH gateway (src/ssh/gateway.ts). Spectrum delivers a
// connection to the Worker's connect handler; it is passed to the
// SshGateway Durable Object, whose container runs ore's SSH server
// (ssh/), and bytes flow both ways until either side closes.
//
// The handler closes every connection unless the gateway is on and the
// SSH_GATEWAY_CONTAINER binding exists; wrangler.jsonc's production
// environment has both (docs/how-it-works.md, "SSH gateway").
//
// Capacity: a pool of SSH_GATEWAY_INSTANCES gateways (each its own Durable
// Object and container, at most SSH_GATEWAY_CONNECTIONS connections at
// once). A connection goes to the first gateway with room, the first
// ("ssh") before the rest, so the others start only under load; a gateway
// other than the first stops its container once it has been idle for
// IDLE_MS. When every gateway is full the connection is closed.

import { DurableObject } from "cloudflare:workers";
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

// One gateway's connections: those admitted (on their way) and those
// open. Admissions lapse after ADMIT_TTL_MS, so a connect handler that
// died between admitting and connecting holds no room for long.
export class Admissions {
  #admitted: number[] = [];
  #open = 0;

  #prune(now: number): void {
    this.#admitted = this.#admitted.filter((at) => at > now - ADMIT_TTL_MS);
  }

  // Takes room for one connection if there is any.
  admit(now: number, limit: number): boolean {
    this.#prune(now);
    if (this.#open + this.#admitted.length >= limit) return false;
    this.#admitted.push(now);
    return true;
  }

  // A connection arrived: an admission becomes an open connection. The
  // newest goes, so an admission whose connection never came lapses on
  // time rather than being renewed by a later arrival.
  opened(): void {
    this.#admitted.pop();
    this.#open += 1;
  }

  // Gives back the room the last admit took.
  release(): void {
    this.#admitted.pop();
  }

  closed(): void {
    this.#open = Math.max(0, this.#open - 1);
  }

  idle(now: number): boolean {
    this.#prune(now);
    return this.#open === 0 && this.#admitted.length === 0;
  }

  get open(): number {
    return this.#open;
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
  for (let index = 0; index < pool.instances; index++) {
    const stub = binding.getByName(gatewayName(index));
    let admitted: boolean;
    try {
      admitted = await stub.admit(pool.connections, index === 0);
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
  async admit(limit: number, first: boolean): Promise<boolean> {
    if (!this.#connections.admit(Date.now(), limit)) return false;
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
    this.#connections.opened();
    try {
      await this.#serve(socket);
    } finally {
      this.#connections.closed();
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
