const KOREAN_TRADE_TIME_ZONE = "Asia/Seoul";

const tradeDatePartsFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: KOREAN_TRADE_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function getTradeDateParts(date: Date): Record<string, string> | null {
  if (Number.isNaN(date.getTime())) return null;
  return Object.fromEntries(
    tradeDatePartsFormatter.formatToParts(date)
      .filter(({ type }) => type !== "literal")
      .map(({ type, value }) => [type, value]),
  );
}

function datePartsToUtcMilliseconds(year: number, month: number, day: number, hour: number, minute: number): number {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, 0, 0);
  return date.getTime();
}

export function formatTradeDateTime(value: Date | null, includeSeconds = false): string {
  if (value === null) return "";
  const parts = getTradeDateParts(value);
  if (!parts) return "";
  const time = `${parts.hour}:${parts.minute}${includeSeconds ? `:${parts.second}` : ""}`;
  return `${parts.year}.${parts.month}.${parts.day} ${time}`;
}

export function formatTradeDateTimeLocal(value: Date | null): string {
  if (value === null) return "";
  const parts = getTradeDateParts(value);
  if (!parts) return "";
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

/**
 * Converts a datetime-local wall time entered in Korea to its UTC ISO instant.
 * Blank values are omitted; malformed or impossible local dates are rejected.
 */
export function tradeDateTimeLocalToIso(value: string): string | undefined {
  if (value === "") return undefined;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (!match) throw new RangeError("거래일자는 YYYY-MM-DDTHH:mm 형식이어야 합니다.");

  const [, yearText, monthText, dayText, hourText, minuteText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) {
    throw new RangeError("유효하지 않은 거래일자입니다.");
  }

  const wallTimeAsUtc = datePartsToUtcMilliseconds(year, month, day, hour, minute);
  const checkDate = new Date(wallTimeAsUtc);
  if (
    checkDate.getUTCFullYear() !== year ||
    checkDate.getUTCMonth() + 1 !== month ||
    checkDate.getUTCDate() !== day
  ) {
    throw new RangeError("유효하지 않은 거래일자입니다.");
  }

  // Adjust the nominal UTC value until its Seoul wall-clock parts match the input.
  // This uses the IANA zone rules instead of relying on the viewer's local zone.
  let instant = wallTimeAsUtc;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const parts = getTradeDateParts(new Date(instant));
    if (!parts) break;
    const representedAsUtc = datePartsToUtcMilliseconds(
      Number(parts.year),
      Number(parts.month),
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute),
    );
    const adjustment = wallTimeAsUtc - representedAsUtc;
    if (adjustment === 0) return new Date(instant).toISOString();
    instant += adjustment;
  }

  throw new RangeError("해당 거래일자를 한국 시간으로 변환할 수 없습니다.");
}