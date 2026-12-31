import test from "node:test";
import assert from "node:assert/strict";
import { Relay, NonRetryableError, durationMs } from "../dist/index.js";

test("durations are bounded and unambiguous", () => {
  for (const [input, ms] of [
    ["24h", 86400000],
    ["20ms", 20],
    ["1m", 60000],
    ["2d", 172800000],
    [40, 40],
  ] as const)
    assert.equal(durationMs(input), ms);
  for (const bad of ["-5m", "7", "0s", "366d", "1.2s", NaN, Infinity, 0])
    assert.throws(() => durationMs(bad), NonRetryableError);
});
test("worker refuses invalid registrations before polling", async () => {
  const relay = new Relay();
  await assert.rejects(relay.work(), /no workflows/);
  relay.define("test", () => {});
  assert.throws(() => relay.define("test", () => {}), /duplicate/);
  assert.throws(() => relay.define("test bad", () => {}), /Invalid/);
  await assert.rejects(relay.work({ concurrency: 0 }), /Invalid/);
});
