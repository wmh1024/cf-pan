/**
 * Go `time.Parse` with Go reference layouts (`Mon Jan 2 15:04:05 -0700 MST 2006`).
 * Returns epoch ms, or throws if the value does not match the layout. Times without a zone are UTC.
 */

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

type Chunk =
  | "LongMonth" | "Month" | "NumMonth" | "ZeroMonth" | "LongWeekDay" | "WeekDay" | "Day" | "UnderDay" | "ZeroDay"
  | "UnderYearDay" | "ZeroYearDay" | "Hour" | "Hour12" | "ZeroHour12" | "Minute" | "ZeroMinute" | "Second" | "ZeroSecond"
  | "LongYear" | "Year" | "PM" | "pm" | "TZ" | "ISO8601TZ" | "ISO8601SecondsTZ" | "ISO8601ShortTZ" | "ISO8601ColonTZ"
  | "ISO8601ColonSecondsTZ" | "NumTZ" | "NumSecondsTz" | "NumShortTZ" | "NumColonTZ" | "NumColonSecondsTZ"
  | { frac: number; nines: boolean };

/** Port of Go's `nextStdChunk`: split layout into literal prefix, std chunk and suffix. */
function nextStdChunk(layout: string): [string, Chunk | null, string] {
  for (let i = 0; i < layout.length; i++) {
    const c = layout[i];
    const rest = layout.slice(i);
    const ret = (std: Chunk, len: number): [string, Chunk, string] => [layout.slice(0, i), std, layout.slice(i + len)];
    switch (c) {
      case "J":
        if (rest.startsWith("Jan")) return rest.startsWith("January") ? ret("LongMonth", 7) : ret("Month", 3);
        break;
      case "M":
        if (rest.startsWith("Mon")) return rest.startsWith("Monday") ? ret("LongWeekDay", 6) : ret("WeekDay", 3);
        if (rest.startsWith("MST")) return ret("TZ", 3);
        break;
      case "0":
        if (/^0[1-6]/.test(rest)) {
          return ret((["ZeroMonth", "ZeroDay", "ZeroHour12", "ZeroMinute", "ZeroSecond", "Year"] as const)[Number(rest[1]) - 1], 2);
        }
        if (rest.startsWith("002")) return ret("ZeroYearDay", 3);
        break;
      case "1":
        return rest.startsWith("15") ? ret("Hour", 2) : ret("NumMonth", 1);
      case "2":
        return rest.startsWith("2006") ? ret("LongYear", 4) : ret("Day", 1);
      case "_":
        if (rest.startsWith("_2")) {
          if (rest.startsWith("_2006")) return [layout.slice(0, i + 1), "LongYear", layout.slice(i + 5)];
          return ret("UnderDay", 2);
        }
        if (rest.startsWith("__2")) return ret("UnderYearDay", 3);
        break;
      case "3":
        return ret("Hour12", 1);
      case "4":
        return ret("Minute", 1);
      case "5":
        return ret("Second", 1);
      case "P":
        if (rest.startsWith("PM")) return ret("PM", 2);
        break;
      case "p":
        if (rest.startsWith("pm")) return ret("pm", 2);
        break;
      case "-":
        if (rest.startsWith("-070000")) return ret("NumSecondsTz", 7);
        if (rest.startsWith("-07:00:00")) return ret("NumColonSecondsTZ", 9);
        if (rest.startsWith("-0700")) return ret("NumTZ", 5);
        if (rest.startsWith("-07:00")) return ret("NumColonTZ", 6);
        if (rest.startsWith("-07")) return ret("NumShortTZ", 3);
        break;
      case "Z":
        if (rest.startsWith("Z070000")) return ret("ISO8601SecondsTZ", 7);
        if (rest.startsWith("Z07:00:00")) return ret("ISO8601ColonSecondsTZ", 9);
        if (rest.startsWith("Z0700")) return ret("ISO8601TZ", 5);
        if (rest.startsWith("Z07:00")) return ret("ISO8601ColonTZ", 6);
        if (rest.startsWith("Z07")) return ret("ISO8601ShortTZ", 3);
        break;
      case ".":
      case ",":
        if (rest[1] === "0" || rest[1] === "9") {
          const ch = rest[1];
          let j = 1;
          while (rest[j] === ch) j++;
          if (!/\d/.test(rest[j] ?? "")) return ret({ frac: j - 1, nines: ch === "9" }, j);
        }
        break;
    }
  }
  return [layout, null, ""];
}

function lookup(names: string[], v: string, short: boolean): [number, string] {
  const low = v.toLowerCase();
  for (let i = 0; i < names.length; i++) {
    const n = short ? names[i].slice(0, 3) : names[i];
    if (low.startsWith(n)) return [i, v.slice(n.length)];
  }
  throw new Error("bad name");
}

function getnum(v: string, fixed: boolean, digits = 2): [number, string] {
  const m = (fixed ? new RegExp(`^\\d{${digits}}`) : new RegExp(`^\\d{1,${digits}}`)).exec(v);
  if (!m) throw new Error("bad number");
  return [Number(m[0]), v.slice(m[0].length)];
}

export function parseGoTime(value: string, layout: string): number {
  let v = value;
  let year = 1, month = 1, day = 1, hour = 0, min = 0, sec = 0, ms = 0, yday = -1;
  let pm: boolean | null = null;
  let offset = 0; // seconds east of UTC
  for (;;) {
    const [prefix, std, suffix] = nextStdChunk(layout);
    if (!v.startsWith(prefix)) throw new Error(`cannot parse "${v}" as "${prefix}"`);
    v = v.slice(prefix.length);
    if (std === null) {
      if (v.length) throw new Error(`extra text: "${v}"`);
      break;
    }
    layout = suffix;
    if (typeof std === "object") {
      const m = (std.nines ? /^[.,]\d*/ : new RegExp(`^[.,]\\d{${std.frac}}`)).exec(v);
      if (!m) throw new Error("bad fraction");
      ms = Math.round(Number("0." + (m[0].slice(1) || "0")) * 1000);
      v = v.slice(m[0].length);
      continue;
    }
    switch (std) {
      case "LongYear": {
        const m = /^\d{4}/.exec(v);
        if (!m) throw new Error("bad year");
        year = Number(m[0]);
        v = v.slice(4);
        break;
      }
      case "Year": {
        let y: number;
        [y, v] = getnum(v, true);
        year = y >= 69 ? 1900 + y : 2000 + y;
        break;
      }
      case "LongMonth":
        [month, v] = lookup(MONTHS, v, false);
        month++;
        break;
      case "Month":
        [month, v] = lookup(MONTHS, v, true);
        month++;
        break;
      case "NumMonth":
      case "ZeroMonth":
        [month, v] = getnum(v, std === "ZeroMonth");
        break;
      case "LongWeekDay":
        v = lookup(DAYS, v, false)[1];
        break;
      case "WeekDay":
        v = lookup(DAYS, v, true)[1];
        break;
      case "Day":
      case "UnderDay":
      case "ZeroDay":
        if (std === "UnderDay" && v[0] === " ") v = v.slice(1);
        [day, v] = getnum(v, std === "ZeroDay");
        break;
      case "UnderYearDay":
      case "ZeroYearDay":
        if (std === "UnderYearDay") v = v.replace(/^ {1,2}/, "");
        [yday, v] = getnum(v, std === "ZeroYearDay", 3);
        break;
      case "Hour":
        [hour, v] = getnum(v, false);
        break;
      case "Hour12":
      case "ZeroHour12":
        [hour, v] = getnum(v, std === "ZeroHour12");
        break;
      case "Minute":
      case "ZeroMinute":
        [min, v] = getnum(v, std === "ZeroMinute");
        break;
      case "Second":
      case "ZeroSecond": {
        [sec, v] = getnum(v, std === "ZeroSecond");
        // Go accepts a fractional second here even if the layout has none.
        const m = /^[.,]\d+/.exec(v);
        if (m && typeof nextStdChunk(layout)[1] !== "object") {
          ms = Math.round(Number("0." + m[0].slice(1)) * 1000);
          v = v.slice(m[0].length);
        }
        break;
      }
      case "PM":
      case "pm": {
        const s = v.slice(0, 2).toUpperCase();
        if (s !== "AM" && s !== "PM") throw new Error("bad AM/PM");
        pm = s === "PM";
        v = v.slice(2);
        break;
      }
      case "TZ": {
        if (v.startsWith("UTC")) {
          v = v.slice(3);
          break;
        }
        const m = /^[A-Z]{3,5}([+-]\d+)?/.exec(v);
        if (!m) throw new Error("bad time zone");
        v = v.slice(m[0].length);
        break;
      }
      default: {
        // numeric zones (optionally "Z" for the ISO8601 variants)
        if (std.startsWith("ISO8601") && v[0] === "Z") {
          v = v.slice(1);
          break;
        }
        const colon = std.includes("Colon");
        const short = std.includes("Short");
        const secs = std.includes("Seconds") || std === "NumSecondsTz";
        const re = new RegExp(`^([+-])(\\d\\d)${short ? "" : colon ? ":(\\d\\d)" : "(\\d\\d)"}${secs ? (colon ? ":(\\d\\d)" : "(\\d\\d)") : ""}`);
        const m = re.exec(v);
        if (!m) throw new Error("bad time zone offset");
        offset = (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 3600 + Number(m[3] ?? 0) * 60 + Number(m[4] ?? 0));
        v = v.slice(m[0].length);
      }
    }
  }
  if (pm !== null) {
    if (hour > 12) throw new Error("bad hour");
    if (pm && hour < 12) hour += 12;
    if (!pm && hour === 12) hour = 0;
  }
  if (yday >= 0) {
    const d = new Date(Date.UTC(year, 0, yday));
    month = d.getUTCMonth() + 1;
    day = d.getUTCDate();
  }
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || min > 59 || sec > 59) throw new Error("value out of range");
  return Date.UTC(year, month - 1, day, hour, min, sec, ms) - offset * 1000;
}
