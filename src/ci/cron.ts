// Cron schedules for CI pipelines (`"on": { "schedule": ["17 3 * * *"] }`
// in .ore/ci.json, src/ci/config.ts): the five standard fields, minute,
// hour, day of the month, month and day of the week, read in UTC.
//
// Each field is `*`, a number, a range `a-b`, a step `*/n` or `a-b/n`, or
// a list of those separated by commas. Days of the week run 0-7, where
// both 0 and 7 are Sunday. As in cron, when both day fields are
// restricted a day matches if either does; a field that starts with `*`
// (`*/2` too) counts as unrestricted for that rule. Names (JAN, MON) and the
// non-standard `@daily` forms are refused rather than half supported.
//
// A schedule may fire at most every MIN_CRON_INTERVAL_MINUTES minutes: a
// run takes a container for minutes, and the site's runners are shared.

export const MAX_CI_SCHEDULES = 5;
export const MIN_CRON_INTERVAL_MINUTES = 5;

export interface Cron {
  readonly source: string;
  // What it fires on, the same for every spelling of the same schedule
  // ("0 3 * * 0" and "0  3 * * 7").
  readonly canonical: string;
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly days: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly weekdays: ReadonlySet<number>;
  readonly anyDay: boolean;
  readonly anyWeekday: boolean;
}

export class CronError extends Error {}

const FIELDS = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of the month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day of the week", min: 0, max: 7 },
] as const;

function number(text: string, field: (typeof FIELDS)[number]): number {
  if (!/^\d{1,2}$/.test(text))
    throw new CronError(`the ${field.name} field has "${text}"`);
  const value = Number(text);
  if (value < field.min || value > field.max)
    throw new CronError(
      `the ${field.name} must be ${field.min}-${field.max}, not ${value}`,
    );
  return value;
}

function parseField(text: string, field: (typeof FIELDS)[number]): Set<number> {
  const values = new Set<number>();
  for (const part of text.split(",")) {
    const [range = "", stepText, ...rest] = part.split("/");
    if (rest.length > 0 || range === "")
      throw new CronError(`the ${field.name} field has "${part}"`);
    let from: number;
    let to: number;
    if (range === "*") {
      from = field.min;
      to = field.max;
    } else if (range.includes("-")) {
      const [a = "", b = "", ...more] = range.split("-");
      if (more.length > 0)
        throw new CronError(`the ${field.name} field has "${part}"`);
      from = number(a, field);
      to = number(b, field);
      if (from > to)
        throw new CronError(`the ${field.name} range ${range} runs backwards`);
    } else {
      from = number(range, field);
      // `5/15` is "from 5, every 15", as in most crons.
      to = stepText === undefined ? from : field.max;
    }
    const step = stepText === undefined ? 1 : Number(stepText);
    if (stepText !== undefined && (!/^\d{1,2}$/.test(stepText) || step < 1))
      throw new CronError(
        `the ${field.name} step "${stepText}" is not 1 or more`,
      );
    for (let value = from; value <= to; value += step) values.add(value);
  }
  return values;
}

export function parseCron(source: string): Cron {
  const parts = source.trim().split(/\s+/);
  if (parts.length !== 5 || parts[0] === "")
    throw new CronError(
      `"${source}" must have five fields: minute hour day month weekday`,
    );
  const field = (index: number) => parseField(parts[index]!, FIELDS[index]!);
  const minute = field(0);
  const hour = field(1);
  const day = field(2);
  const month = field(3);
  const weekday = field(4);
  // Sunday is 0 and 7.
  if (weekday.delete(7)) weekday.add(0);
  const sorted = [...minute].sort((a, b) => a - b);
  const gaps = sorted.map((value, i) =>
    i === 0 ? value + 60 - sorted[sorted.length - 1]! : value - sorted[i - 1]!,
  );
  if (sorted.length > 1 && Math.min(...gaps) < MIN_CRON_INTERVAL_MINUTES)
    throw new CronError(
      `"${source}" runs more often than every ${MIN_CRON_INTERVAL_MINUTES} minutes`,
    );
  const anyDay = parts[2]!.startsWith("*");
  const anyWeekday = parts[4]!.startsWith("*");
  const list = (values: Set<number>) =>
    [...values].sort((a, b) => a - b).join(",");
  return {
    source: source.trim(),
    canonical: [
      list(minute),
      list(hour),
      anyDay ? `*${list(day)}` : list(day),
      list(month),
      anyWeekday ? `*${list(weekday)}` : list(weekday),
    ].join(" "),
    minutes: minute,
    hours: hour,
    days: day,
    months: month,
    weekdays: weekday,
    anyDay,
    anyWeekday,
  };
}

// Whether the schedule fires in the UTC minute `at` falls in.
export function cronMatches(cron: Cron, at: Date): boolean {
  if (!cron.minutes.has(at.getUTCMinutes())) return false;
  if (!cron.hours.has(at.getUTCHours())) return false;
  if (!cron.months.has(at.getUTCMonth() + 1)) return false;
  const day = cron.days.has(at.getUTCDate());
  const weekday = cron.weekdays.has(at.getUTCDay());
  // As in Vixie cron: either day field unrestricted, both must hold
  // ("0 0 */2 * 1" is Mondays on odd days); both restricted, either does.
  if (cron.anyDay || cron.anyWeekday) return day && weekday;
  return day || weekday;
}
