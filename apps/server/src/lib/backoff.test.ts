import { afterEach, describe, expect, it, vi } from "vitest";
import { backoffDelay, sleep } from "./backoff.js";

afterEach(() => void vi.useRealTimers());

describe("backoffDelay", () => {
  it("doubles up to the maximum, minus at most half", () => {
    expect([1, 2, 3, 7, 5000].map((attempt) => backoffDelay(attempt, 60_000, () => 0))).toEqual([1000, 2000, 4000, 60_000, 60_000]);
    expect(backoffDelay(3, 60_000, () => 1)).toBe(2000);
  });
});

describe("sleep", () => {
  it("rejects with the signal's reason the moment it aborts, leaving no timer behind", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const reason = new Error("stop");
    const sleeping = sleep(3_600_000, controller.signal);
    controller.abort(reason);
    await expect(sleeping).rejects.toBe(reason);
    expect(vi.getTimerCount()).toBe(0);
    await expect(sleep(1, controller.signal)).rejects.toBe(reason);
  });

  it("doesn't end early when the delay is longer than a timer can be", async () => {
    vi.useFakeTimers();
    let done = false;
    void sleep(2 ** 40, new AbortController().signal).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(done).toBe(false);
  });
});
