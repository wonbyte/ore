// When ore-ci destroys a CI sandbox whatever its Durable Object believes
// (see sandbox.ts). Kept apart from sandbox.ts, which imports Workers-only
// modules, so tests and wrangler.jsonc checks can read it.

import { MAX_CI_TIMEOUT_MINUTES } from "../../src/ci/contract";

export const REAP_AFTER_SECONDS = (MAX_CI_TIMEOUT_MINUTES + 15) * 60;
