// Raw TCP for the SSH gateway (src/ssh/gateway.ts). Spectrum delivers a
// connection to the Worker's connect handler; it is passed to the
// SshGateway Durable Object, whose container runs ore's SSH server
// (ssh/), and bytes flow both ways until either side closes.
//
// The handler closes every connection unless the gateway is on and the
// SSH_GATEWAY_CONTAINER binding exists; wrangler.jsonc's production
// environment has both (docs/how-it-works.md, "SSH gateway").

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
  const stub = binding.getByName("ssh");
  const upstream = stub.connect(`localhost:${CONTAINER_PORT}`, {
    allowHalfOpen: false,
  });
  await splice(socket, upstream);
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

  override async connect(socket: Socket): Promise<void> {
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
