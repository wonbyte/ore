// Raw TCP for the SSH gateway (src/ssh/gateway.ts). Spectrum delivers a
// connection to the Worker's connect handler; it is passed to the
// SshGateway Durable Object, whose container runs ore's SSH server
// (ssh/), and bytes flow both ways until either side closes.
//
// The container is not in wrangler.jsonc yet: the handler closes every
// connection unless the gateway is on and the SSH_GATEWAY_CONTAINER
// binding exists. README, "SSH gateway", has the configuration to add.

import { DurableObject } from "cloudflare:workers";
import { sshGatewayConfig } from "./gateway";

// The port ore's SSH server listens on inside the container.
export const CONTAINER_PORT = 2222;
// How long a cold container has to start listening.
const START_TRIES = 40;
const START_INTERVAL_MS = 250;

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
    try {
      this.#starting ??= this.#ensureStarted(container, config.secret);
      await this.#starting;
    } catch {
      await socket.close();
      return;
    } finally {
      this.#starting = null;
    }
    const upstream = await this.#open(container);
    if (upstream === null) {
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

  async #open(container: Container): Promise<Socket | null> {
    const port = container.getTcpPort(CONTAINER_PORT);
    for (let i = 0; i < START_TRIES; i++) {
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
