import assert from "node:assert/strict";
import test from "node:test";
import {
  formatTradeDateTime,
  formatTradeDateTimeLocal,
  tradeDateTimeLocalToIso,
} from "../client/src/lib/trade-date.ts";

test("trade timestamps display and edit in Asia/Seoul wall time", () => {
  const timestamp = new Date("2026-09-28T06:27:00.000Z");

  assert.equal(formatTradeDateTime(timestamp), "2026.09.28 15:27");
  assert.equal(formatTradeDateTime(timestamp, true), "2026.09.28 15:27:00");
  assert.equal(formatTradeDateTimeLocal(timestamp), "2026-09-28T15:27");
  assert.equal(tradeDateTimeLocalToIso("2026-09-28T15:27"), "2026-09-28T06:27:00.000Z");
});

test("trade date formatters explicitly return empty text for missing or invalid dates", () => {
  assert.equal(formatTradeDateTime(null), "");
  assert.equal(formatTradeDateTime(new Date(Number.NaN)), "");
  assert.equal(formatTradeDateTimeLocal(null), "");
  assert.equal(formatTradeDateTimeLocal(new Date(Number.NaN)), "");
});

test("datetime-local conversion omits blank values and rejects non-strict or impossible dates", () => {
  assert.equal(tradeDateTimeLocalToIso(""), undefined);
  assert.throws(() => tradeDateTimeLocalToIso("2026-9-28T15:27"), RangeError);
  assert.throws(() => tradeDateTimeLocalToIso("2026-02-30T15:27"), RangeError);
  assert.throws(() => tradeDateTimeLocalToIso("2026-09-28T24:00"), RangeError);
});