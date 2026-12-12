#!/usr/bin/env node
// ore-cli: tools for installing ore on your own Cloudflare account.
// See cli/README.md.

import { main } from "../src/main.mjs";

process.exitCode = await main({
  argv: process.argv.slice(2),
  env: process.env,
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
});
