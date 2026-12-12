// Runs the commands an install needs (git, npm, node, wrangler) as child
// processes. `install` and `upgrade` take the runner as an argument, so the
// tests pass a fake one and nothing is ever spawned there.
//
// Commands run without a shell, with their arguments as a list, and the
// environment given: secrets reach wrangler only through files
// (`--secrets-file`), never through arguments or the environment.

import { spawn } from "node:child_process";

/**
 * @typedef {{
 *   command: string,
 *   args: string[],
 *   cwd: string,
 *   env: Record<string, string | undefined>,
 * }} Command
 * @typedef {{ code: number, output: string }} CommandResult
 * @typedef {(command: Command) => Promise<CommandResult>} Runner
 */

/**
 * The real runner: output is collected (stdout and stderr together) and
 * returned, for the caller to scrub and show.
 *
 * @returns {Runner}
 */
export function spawnRunner() {
  return ({ command, args, cwd, env }) =>
    new Promise((resolve) => {
      /** @type {Buffer[]} */
      const chunks = [];
      const child = spawn(command, args, {
        cwd,
        env: /** @type {NodeJS.ProcessEnv} */ (env),
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.stdout.on("data", (chunk) => chunks.push(chunk));
      child.stderr.on("data", (chunk) => chunks.push(chunk));
      child.on("error", (err) =>
        resolve({
          code: 127,
          output: `could not run ${command}: ${err.message}`,
        }),
      );
      child.on("close", (code) =>
        resolve({
          code: code ?? 1,
          output: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    });
}
