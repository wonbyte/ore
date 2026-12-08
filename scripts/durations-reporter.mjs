// A vitest reporter for scripts/test-durations.mjs: writes each test
// file's whole time (its environment, setup, import and every test and
// hook) in ms to the JSON file named by ORE_DURATIONS_OUT. The JSON
// reporter's per-file times start at the first test, leaving out setup and
// beforeAll, which are most of some files' time.

import { writeFileSync } from "node:fs";
import { relative, sep } from "node:path";

export default class DurationsReporter {
  #root = process.cwd();
  #times = {};

  onInit(vitest) {
    this.#root = vitest.config.root;
  }

  onTestModuleEnd(testModule) {
    const d = testModule.diagnostic();
    const ms =
      d.environmentSetupDuration +
      d.prepareDuration +
      d.collectDuration +
      d.setupDuration +
      d.duration;
    if (!Number.isFinite(ms)) return;
    const path = relative(this.#root, testModule.moduleId).split(sep).join("/");
    this.#times[path] = ms;
  }

  onTestRunEnd(_modules, _errors, reason) {
    const out = process.env.ORE_DURATIONS_OUT;
    if (out === undefined) return;
    writeFileSync(out, JSON.stringify({ reason, times: this.#times }));
  }
}
