#!/usr/bin/env node
// ore-cli: tools for installing ore on your own Cloudflare account.
// See cli/README.md.

import { createInterface } from "node:readline/promises";
import { main } from "../src/main.mjs";

// `init` asks for what its flags leave out, but only in a terminal.
/** @type {((question: string) => Promise<string>) | undefined} */
let prompt;
/** @type {import("node:readline/promises").Interface | undefined} */
let rl;
if (process.stdin.isTTY && process.stdout.isTTY) {
  prompt = (question) => {
    rl ??= createInterface({ input: process.stdin, output: process.stdout });
    return rl.question(question);
  };
}

try {
  process.exitCode = await main({
    argv: process.argv.slice(2),
    env: process.env,
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    ...(prompt ? { prompt } : {}),
  });
} finally {
  rl?.close();
}
