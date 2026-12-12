// A step's outputs (docs/how-it-works.md, "CI outputs"): the paths a step
// names in "outputs" are packed into one .tar.gz once its command passes
// and left in the container's upload spool (uploads.ts). When the command
// has ended, the sandbox's Durable Object (sandbox.ts) streams the archive
// out of the container and into the run's bucket through the R2 binding.
// No credential and no upload URL reaches the container: it can write no
// object at all, and only the upload the step's pass made is ever served
// (records.ts pins it by etag).
//
// They live under runs/<run id>/outputs/, so the bucket's lifecycle rule
// removes them with the rest of the run's records (14 days).

import {
  MAX_CI_OUTPUT_BYTES,
  MAX_CI_REPORT_BYTES,
} from "../../src/ci/contract";

// Where a step's wrapper (steps.ts) leaves what the sandbox uploads once
// the command has ended (uploads.ts): a directory of the container's own,
// named to the wrapper by ORE_SPOOL. Each attempt of a step runs in a new
// container, so attempts never share it; the wrapper takes the variable
// out of the command's environment, so a wrapper run by the command (ore's
// own tests) has no spool.
export const SPOOL_ENV = "ORE_SPOOL";
export const SPOOL_DIR = "/tmp/ore-uploads";
export const OUTPUTS_FILE = "outputs.tar.gz";
export const REPORTS_FILE = "reports.tar.gz";
// A link to the running command's output file, which the sandbox tails.
export const LIVE_FILE = "live";

// The step's own directory (steps.ts makes it), or /tmp when these run
// on their own.
const TMP = "${ore_tmp:-/tmp}";

export const outputKey = (runId: string, step: string) =>
  `runs/${runId}/outputs/${step}.tar.gz`;
// The tail of a running step's output, which the sandbox copies every few
// seconds (uploads.ts) and the log route serves until the step ends.
export const liveKey = (runId: string, step: string) =>
  `runs/${runId}/live/${step}`;

// A step's test reports: kept whether the step passed or failed.
export const reportKey = (runId: string, step: string) =>
  `runs/${runId}/reports/${step}.tar.gz`;
export const reportPinKey = (runId: string, step: string) =>
  `runs/${runId}/reports/${step}.json`;

// Extra time a step with reports gets to pack and upload them.
export const REPORTS_ALLOWANCE_MS = 2 * 60_000;

// The shell that follows a step's command, passed or failed, when it has
// reports: pack the report files that exist (a test run that crashed may
// have written none), refuse an archive over the limit, leave it in the
// spool for the sandbox to upload. None of this changes the step's
// outcome: a line says what happened, and the sandbox adds whether the
// upload worked.
export function reportsCommand(paths: readonly string[]): string {
  const archive = `"${TMP}/reports.tar.gz"`;
  return [
    // Each file once, however many patterns match it, kept as one
    // argument whatever its name.
    `set --`,
    `for ore_path in ${paths.join(" ")}; do`,
    `  [ -f "$ore_path" ] || continue`,
    `  ore_seen=""`,
    `  for ore_kept in "$@"; do [ "$ore_kept" = "$ore_path" ] && ore_seen=1; done`,
    `  [ -n "$ore_seen" ] || set -- "$@" "$ore_path"`,
    `done`,
    `if [ $# -eq 0 ]; then`,
    `  echo "ore: no test reports were written"`,
    `elif ! tar -czf ${archive} -- "$@" >/dev/null 2>&1; then`,
    `  echo "ore: the step's test reports could not be packed"`,
    `elif [ "$(wc -c < ${archive})" -gt ${MAX_CI_REPORT_BYTES} ]; then`,
    `  echo "ore: the step's test reports are over the limit of ${MAX_CI_REPORT_BYTES} bytes packed, and were not kept"`,
    `elif [ -z "$ore_spool" ] || ! mkdir -p "$ore_spool" || ! mv ${archive} "$ore_spool/${REPORTS_FILE}"; then`,
    `  echo "ore: the step's test reports could not be kept"`,
    `fi`,
  ].join("\n");
}

// Which upload the step's pass kept (records.ts).
export const outputPinKey = (runId: string, step: string) =>
  `runs/${runId}/outputs/${step}.json`;

// Extra time a step with outputs gets, beyond its timeoutMinutes, to pack
// and upload them: timeoutMinutes is the build's own limit. The upload
// comes after the command's process ends, inside the same Workflow step,
// whose timeout includes this allowance (steps.ts).
export const OUTPUTS_ALLOWANCE_MS = 10 * 60_000;

// The shell that follows a passing command whose step has outputs: pack
// the paths (globs expanded by the shell; config.ts allowed only safe
// characters), refuse an archive over the limit, leave it in the spool
// for the sandbox to upload. Any failure fails the step, with a line
// saying why; so does an upload that fails (uploads.ts).
export function outputsCommand(paths: readonly string[]): string {
  const archive = `"${TMP}/outputs.tar.gz"`;
  return [
    `if ! tar -czf ${archive} -- ${paths.join(" ")} >"${TMP}/outputs.log" 2>&1; then`,
    `  echo "ore: the step's outputs could not be packed:"`,
    `  tail -c 2000 "${TMP}/outputs.log"`,
    `  exit 1`,
    `fi`,
    `ore_bytes=$(wc -c < ${archive})`,
    `if [ "$ore_bytes" -gt ${MAX_CI_OUTPUT_BYTES} ]; then`,
    `  echo "ore: the step's outputs are $ore_bytes bytes packed, over the limit of ${MAX_CI_OUTPUT_BYTES}"`,
    `  exit 1`,
    `fi`,
    `if [ -z "$ore_spool" ] || ! mkdir -p "$ore_spool" || ! mv ${archive} "$ore_spool/${OUTPUTS_FILE}"; then`,
    `  echo "ore: the step's outputs could not be kept"`,
    `  exit 1`,
    `fi`,
  ].join("\n");
}
