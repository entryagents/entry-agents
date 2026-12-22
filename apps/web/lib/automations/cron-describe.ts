export interface CronPreset {
  id: string;
  label: string;
  shortLabel: string;
  expression: string;
}

export const CRON_PRESETS: readonly CronPreset[] = [
  {
    id: "weekdays-9am",
    label: "Every weekday at 9:00 AM",
    shortLabel: "Weekdays 9 AM",
    expression: "0 9 * * 1-5",
  },
  {
    id: "daily-9am",
    label: "Every day at 9:00 AM",
    shortLabel: "Daily 9 AM",
    expression: "0 9 * * *",
  },
  {
    id: "hourly",
    label: "Every hour",
    shortLabel: "Every hour",
    expression: "0 * * * *",
  },
  {
    id: "every-6h",
    label: "Every 6 hours",
    shortLabel: "Every 6h",
    expression: "0 */6 * * *",
  },
  {
    id: "every-30m",
    label: "Every 30 minutes",
    shortLabel: "Every 30m",
    expression: "*/30 * * * *",
  },
  {
    id: "mon-9am",
    label: "Every Monday at 9:00 AM",
    shortLabel: "Mondays 9 AM",
    expression: "0 9 * * 1",
  },
  {
    id: "sun-8pm",
    label: "Every Sunday at 8:00 PM",
    shortLabel: "Sundays 8 PM",
    expression: "0 20 * * 0",
  },
  {
    id: "monthly-1st",
    label: "On the 1st of every month at 9:00 AM",
    shortLabel: "1st of month",
    expression: "0 9 1 * *",
  },
] as const;

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const FULL_DAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;
const MONTH_NAMES = [
  "",
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

export interface CronFieldBreakdown {
  key: "minute" | "hour" | "dayOfMonth" | "month" | "dayOfWeek";
  label: string;
  rangeHint: string;
  token: string;
  meaning: string;
  valid: boolean;
}

function format12Hour(hour: number, minute: number): string {
  const period = hour >= 12 ? "PM" : "AM";
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  const mm = String(minute).padStart(2, "0");
  return `${h12}:${mm} ${period}`;
}

function formatOrdinal(n: number): string {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) {
    return `${n}th`;
  }
  switch (n % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
}

function parseInteger(token: string, min: number, max: number): number | null {
  if (!/^\d+$/.test(token)) {
    return null;
  }
  const n = Number(token);
  if (!Number.isInteger(n) || n < min || n > max) {
    return null;
  }
  return n;
}

function parseStep(token: string): number | null {
  const m = /^\*\/(\d+)$/.exec(token);
  if (!m) {
    return null;
  }
  const step = Number(m[1]);
  return Number.isInteger(step) && step > 0 ? step : null;
}

function normalizeDow(d: number): number {
  return d === 7 ? 0 : d;
}

function parseSimpleFieldSet(
  token: string,
  min: number,
  max: number,
  isDow = false,
): number[] | null {
  const out = new Set<number>();
  for (const seg of token.split(",")) {
    const trimmed = seg.trim();
    if (!trimmed) {
      return null;
    }
    const parts = trimmed.split("/");
    if (parts.length > 2) {
      return null;
    }
    const [rangePart, stepPart] = parts;
    const hasStep = stepPart !== undefined;
    const step = hasStep ? Number(stepPart) : 1;
    if (
      (hasStep && !/^\d+$/.test(stepPart)) ||
      !Number.isInteger(step) ||
      step <= 0
    ) {
      return null;
    }

    if (rangePart === "*") {
      for (let v = min; v <= max; v += step) {
        out.add(isDow ? normalizeDow(v) : v);
      }
    } else if (rangePart?.includes("-")) {
      const rangeParts = rangePart.split("-");
      if (rangeParts.length !== 2) {
        return null;
      }
      const [sStr, eStr] = rangeParts;
      const start = parseInteger(sStr ?? "", min, max);
      const end = parseInteger(eStr ?? "", min, max);
      if (start === null || end === null || start > end) {
        return null;
      }
      for (let v = start; v <= end; v += step) {
        out.add(isDow ? normalizeDow(v) : v);
      }
    } else {
      const single = parseInteger(rangePart ?? "", min, max);
      if (single === null) {
        return null;
      }
      if (hasStep) {
        for (let v = single; v <= max; v += step) {
          out.add(isDow ? normalizeDow(v) : v);
        }
      } else {
        out.add(isDow ? normalizeDow(single) : single);
      }
    }
  }
  return Array.from(out).sort((a, b) => a - b);
}

function describeDayOfWeek(token: string): string {
  if (token === "*") {
    return "Every day";
  }
  const values = parseSimpleFieldSet(token, 0, 7, true);
  if (!values || values.length === 0) {
    return "Invalid weekday";
  }
  if (values.length === 7) {
    return "Every day";
  }
  if (
    values.length === 5 &&
    values[0] === 1 &&
    values[1] === 2 &&
    values[2] === 3 &&
    values[3] === 4 &&
    values[4] === 5
  ) {
    return "Weekdays (Mon–Fri)";
  }
  if (values.length === 2 && values[0] === 0 && values[1] === 6) {
    return "Weekends (Sat–Sun)";
  }
  if (values.length === 1) {
    return FULL_DAY_NAMES[values[0]!] ?? String(values[0]);
  }
  return values.map((d) => DAY_NAMES[d] ?? String(d)).join(", ");
}

function describeMonth(token: string): string {
  if (token === "*") {
    return "Every month";
  }
  const step = parseStep(token);
  if (step) {
    return `Every ${step} months`;
  }
  const values = parseSimpleFieldSet(token, 1, 12);
  if (!values || values.length === 0) {
    return "Invalid month";
  }
  if (values.length === 12) {
    return "Every month";
  }
  return values.map((m) => MONTH_NAMES[m] ?? String(m)).join(", ");
}

function describeDayOfMonth(token: string): string {
  if (token === "*") {
    return "Every day";
  }
  const step = parseStep(token);
  if (step) {
    return `Every ${step} days`;
  }
  const values = parseSimpleFieldSet(token, 1, 31);
  if (!values || values.length === 0) {
    return "Invalid day";
  }
  if (values.length === 31) {
    return "Every day";
  }
  return values.map(formatOrdinal).join(", ");
}

function describeHour(token: string): string {
  if (token === "*") {
    return "Every hour";
  }
  const step = parseStep(token);
  if (step) {
    return step === 1 ? "Every hour" : `Every ${step} hours`;
  }
  const values = parseSimpleFieldSet(token, 0, 23);
  if (!values || values.length === 0) {
    return "Invalid hour";
  }
  if (values.length === 24) {
    return "Every hour";
  }
  return values
    .map((h) => {
      const period = h >= 12 ? "PM" : "AM";
      const h12 = h % 12 === 0 ? 12 : h % 12;
      return `${h12} ${period}`;
    })
    .join(", ");
}

function describeMinute(token: string): string {
  if (token === "*") {
    return "Every minute";
  }
  const step = parseStep(token);
  if (step) {
    return step === 1 ? "Every minute" : `Every ${step} min`;
  }
  const values = parseSimpleFieldSet(token, 0, 59);
  if (!values || values.length === 0) {
    return "Invalid minute";
  }
  if (values.length === 1 && values[0] === 0) {
    return "On the hour (:00)";
  }
  return values.map((m) => `:${String(m).padStart(2, "0")}`).join(", ");
}

/**
 * Translates any syntactically valid 5-field cron expression into a plain-English
 * human summary. Returns null if the expression cannot be parsed; cadence limits
 * (such as the 15-minute minimum) are enforced separately by validateSchedule().
 */
export function describeCronExpression(
  expression: string,
  timezone?: string,
): string | null {
  const trimmed = expression.trim();
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) {
    return null;
  }

  const [minTok, hourTok, domTok, monthTok, dowTok] = parts as [
    string,
    string,
    string,
    string,
    string,
  ];

  const mins = parseSimpleFieldSet(minTok, 0, 59);
  const hours = parseSimpleFieldSet(hourTok, 0, 23);
  const doms = parseSimpleFieldSet(domTok, 1, 31);
  const months = parseSimpleFieldSet(monthTok, 1, 12);
  const dows = parseSimpleFieldSet(dowTok, 0, 7, true);
  if (!mins || !hours || !doms || !months || !dows) {
    return null;
  }

  const tzSuffix = timezone ? ` (${timezone})` : "";

  const isAllDom = domTok === "*" || doms.length === 31;
  const isAllMonth = monthTok === "*" || months.length === 12;
  const isAllDow = dowTok === "*" || dows.length === 7;

  // 1. Sub-hourly step across all hours (e.g. "*/30 * * * *", "*/15 * * * 1-5")
  const minStep = parseStep(minTok);
  if (
    minStep &&
    (hourTok === "*" || hours.length === 24) &&
    isAllDom &&
    isAllMonth
  ) {
    // "Every N minutes" is only accurate when the step is uniform from the
    // start of the hour. A single-value step like "5/15" produces gaps that
    // reset each hour, so fall through to the explicit minute-list phrasing.
    if (minTok === "*" || /^\*\/\d+$/.test(minTok)) {
      const base = minStep === 1 ? "Every minute" : `Every ${minStep} minutes`;
      if (isAllDow) {
        return `${base}${tzSuffix}`;
      }
      const dowLabel = describeDayOfWeek(dowTok);
      return `${base} on ${dowLabel.toLowerCase()}${tzSuffix}`;
    }
  }

  // 2. Hourly / multi-hour step (e.g. "0 * * * *", "0 */6 * * *", "30 */4 * * *")
  const hourStep = parseStep(hourTok);
  if (
    mins.length === 1 &&
    (hourTok === "*" || hourStep !== null) &&
    isAllDom &&
    isAllMonth
  ) {
    const m = mins[0]!;
    const cadence =
      hourTok === "*" || hourStep === 1
        ? m === 0
          ? "Every hour"
          : `Every hour at :${String(m).padStart(2, "0")}`
        : m === 0
          ? `Every ${hourStep} hours`
          : `Every ${hourStep} hours at :${String(m).padStart(2, "0")}`;
    if (isAllDow) {
      return `${cadence}${tzSuffix}`;
    }
    const dowLabel = describeDayOfWeek(dowTok);
    return `${cadence} on ${dowLabel.toLowerCase()}${tzSuffix}`;
  }

  // 3. Specific time(s) of day (e.g. "0 9 * * 1-5", "30 14 1 * *", "0 9,17 * * *")
  let timePhrase: string;
  if (mins.length === 1 && hours.length === 1) {
    timePhrase = `at ${format12Hour(hours[0]!, mins[0]!)}`;
  } else if (mins.length === 1 && hours.length <= 4) {
    timePhrase = `at ${hours.map((h) => format12Hour(h, mins[0]!)).join(" and ")}`;
  } else {
    timePhrase = `${describeMinute(minTok).toLowerCase()}, ${describeHour(hourTok).toLowerCase()}`;
  }

  if (isAllDom && isAllMonth) {
    if (isAllDow) {
      return `Every day ${timePhrase}${tzSuffix}`;
    }
    if (
      dows.length === 5 &&
      dows[0] === 1 &&
      dows[1] === 2 &&
      dows[2] === 3 &&
      dows[3] === 4 &&
      dows[4] === 5
    ) {
      return `Every weekday ${timePhrase}${tzSuffix}`;
    }
    if (dows.length === 2 && dows[0] === 0 && dows[1] === 6) {
      return `Every weekend ${timePhrase}${tzSuffix}`;
    }
    if (dows.length === 1) {
      return `Every ${FULL_DAY_NAMES[dows[0]!]} ${timePhrase}${tzSuffix}`;
    }
    return `Every ${dows.map((d) => DAY_NAMES[d]).join(", ")} ${timePhrase}${tzSuffix}`;
  }

  if (!isAllDom && isAllMonth && isAllDow) {
    const domStep = parseStep(domTok);
    if (domStep) {
      // Day-of-month resets each month, so this is not a continuous cadence
      // across month boundaries -- say so instead of "Every N days".
      const dayList =
        domStep === 1
          ? "every day"
          : `days ${Array.from({ length: Math.ceil(31 / domStep) }, (_, i) => i * domStep + 1).join(", ")}`;
      return `On ${dayList} of every month at ${timePhrase.replace(/^at /, "")}${tzSuffix}`;
    }
    return `On the ${describeDayOfMonth(domTok)} of every month ${timePhrase}${tzSuffix}`;
  }

  if (!isAllDom && !isAllMonth && isAllDow) {
    const monthStep = parseStep(monthTok);
    const dayStep = parseStep(domTok);
    const dayPhrase = dayStep
      ? dayStep === 1
        ? "every day"
        : `days ${Array.from({ length: Math.ceil(31 / dayStep) }, (_, i) => i * dayStep + 1).join(", ")}`
      : describeDayOfMonth(domTok);
    if (monthStep) {
      return `Every ${monthStep === 1 ? "" : `${monthStep} `}months on ${dayStep ? dayPhrase : `the ${dayPhrase}`} ${timePhrase}${tzSuffix}`;
    }
    return `On ${describeMonth(monthTok)} ${dayPhrase} ${timePhrase}${tzSuffix}`;
  }

  // Note: the scheduler intersects day-of-month AND day-of-week when both are set.
  const segments: string[] = [];
  if (!isAllDow && !isAllDom) {
    segments.push(
      `on ${describeDayOfWeek(dowTok)} AND the ${describeDayOfMonth(domTok)}`,
    );
  } else {
    if (!isAllDow) {
      segments.push(`on ${describeDayOfWeek(dowTok)}`);
    }
    if (!isAllDom) {
      segments.push(`day ${describeDayOfMonth(domTok)}`);
    }
  }
  if (!isAllMonth) {
    segments.push(`in ${describeMonth(monthTok)}`);
  }
  return `Runs ${timePhrase}${segments.length ? ` (${segments.join(", ")})` : ""}${tzSuffix}`;
}

/**
 * Breaks a cron expression into 5 annotated fields so users who don't know
 * cron syntax can see what each position controls in real time.
 */
export function explainCronFields(expression: string): CronFieldBreakdown[] {
  const parts = expression.trim().split(/\s+/);
  const [minTok = "", hourTok = "", domTok = "", monthTok = "", dowTok = ""] =
    parts;

  return [
    {
      key: "minute",
      label: "Minute",
      rangeHint: "0–59",
      token: minTok || "—",
      meaning: minTok ? describeMinute(minTok) : "Missing",
      valid: minTok.length > 0 && parseSimpleFieldSet(minTok, 0, 59) !== null,
    },
    {
      key: "hour",
      label: "Hour",
      rangeHint: "0–23",
      token: hourTok || "—",
      meaning: hourTok ? describeHour(hourTok) : "Missing",
      valid: hourTok.length > 0 && parseSimpleFieldSet(hourTok, 0, 23) !== null,
    },
    {
      key: "dayOfMonth",
      label: "Day",
      rangeHint: "1–31",
      token: domTok || "—",
      meaning: domTok ? describeDayOfMonth(domTok) : "Missing",
      valid: domTok.length > 0 && parseSimpleFieldSet(domTok, 1, 31) !== null,
    },
    {
      key: "month",
      label: "Month",
      rangeHint: "1–12",
      token: monthTok || "—",
      meaning: monthTok ? describeMonth(monthTok) : "Missing",
      valid:
        monthTok.length > 0 && parseSimpleFieldSet(monthTok, 1, 12) !== null,
    },
    {
      key: "dayOfWeek",
      label: "Weekday",
      rangeHint: "0=Sun..6=Sat",
      token: dowTok || "—",
      meaning: dowTok ? describeDayOfWeek(dowTok) : "Missing",
      valid:
        dowTok.length > 0 && parseSimpleFieldSet(dowTok, 0, 7, true) !== null,
    },
  ];
}
