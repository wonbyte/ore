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
  override async connect(socket: Socket): Promise<void> {
    const container = this.ctx.container;
    const config = sshGatewayConfig(this.env);
    if (container === undefined || config === null) {
      await socket.close();
      return;
    }
    if (!container.running) {
      const env = this.env as Partial<Record<"SSH_HOST_KEY", string>>;
      container.start({
        enableInternet: true,
        env: {
          ORE_URL: this.env.PUBLIC_URL,
          SSH_GATEWAY_SECRET: config.secret,
          SSH_HOST_KEY: env.SSH_HOST_KEY ?? "",
        },
      });
    }
    const upstream = await this.#open(container);
    if (upstream === null) {
      await socket.close();
      return;
    }
    await splice(socket, upstream);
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
