const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const IMF_DATE = /^(\w{3}), (\d{2}) (\w{3}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const RFC850_DATE =
  /^(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday), (\d{2})-(\w{3})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const ASCTIME_DATE = /^(\w{3}) (\w{3}) ( \d|\d{2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

function retryAfterSeconds(header: string | undefined, now = Date.now()): number | undefined {
  const value = header?.trim();
  if (value === undefined || value === '') return undefined;
  if (/^\d+$/.test(value)) {
    const seconds = Number(value);
    return seconds <= Number.MAX_SAFE_INTEGER / 1000 ? seconds : undefined;
  }
  let fields = (IMF_DATE.exec(value) ?? RFC850_DATE.exec(value))?.slice(1);
  if (!fields) {
    const match = ASCTIME_DATE.exec(value);
    if (!match) return undefined;
    fields = [match[1], match[3], match[2], match[7], match[4], match[5], match[6]];
  }
  const [weekday, dayText, monthText, yearText, hourText, minuteText, secondText] = fields;
  const day = Number(dayText);
  const month = MONTHS.indexOf(monthText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  let year = Number(yearText);
  if (yearText.length === 2) {
    const cutoff = new Date(now);
    year += Math.floor(cutoff.getUTCFullYear() / 100) * 100;
    cutoff.setUTCFullYear(cutoff.getUTCFullYear() + 50);
    if (Date.UTC(year, month, day, hour, minute, second) > cutoff.getTime()) year -= 100;
  }
  const instant = new Date(Date.UTC(year, month, day, hour, minute, Math.min(second, 59)));
  if (
    year < 1900 ||
    month < 0 ||
    day !== instant.getUTCDate() ||
    month !== instant.getUTCMonth() ||
    hour > 23 ||
    minute > 59 ||
    second > 60 ||
    WEEKDAYS[instant.getUTCDay()] !== weekday.slice(0, 3)
  )
    return undefined;
  return Math.max(0, Math.ceil((instant.getTime() + (second === 60 ? 1000 : 0) - now) / 1000));
}

export class CdpRateLimitError extends Error {
  constructor(hostname: string, header: string | undefined) {
    const browserbase = hostname === 'browserbase.com' || hostname.endsWith('.browserbase.com');
    const reason = browserbase
      ? 'Browserbase rate limit reached (max concurrent sessions).'
      : 'Browser service rate limit reached.';
    const seconds = retryAfterSeconds(header);
    const advice =
      seconds !== undefined
        ? `Wait at least ${String(seconds)} seconds before another browser request.`
        : browserbase
          ? 'Wait for a free session or upgrade your plan.'
          : 'Wait for capacity before another browser request.';
    super(`${reason} ${advice}`);
  }
}
