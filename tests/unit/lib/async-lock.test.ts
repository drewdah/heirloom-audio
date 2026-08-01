import { describe, it, expect } from "vitest";
import { withLock, pendingLockCount } from "@/lib/async-lock";

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

describe("withLock", () => {
  it("serializes callers sharing a key", async () => {
    const events: string[] = [];

    // Without the lock these interleave as start-a, start-b, end-b, end-a,
    // which is exactly the check-then-create window that duplicated folders.
    const a = withLock("k", async () => {
      events.push("start-a");
      await tick(20);
      events.push("end-a");
    });
    const b = withLock("k", async () => {
      events.push("start-b");
      await tick(0);
      events.push("end-b");
    });

    await Promise.all([a, b]);
    expect(events).toEqual(["start-a", "end-a", "start-b", "end-b"]);
  });

  it("does not block across different keys", async () => {
    const order: string[] = [];
    await Promise.all([
      withLock("one", async () => {
        await tick(20);
        order.push("slow");
      }),
      withLock("two", async () => {
        await tick(0);
        order.push("fast");
      }),
    ]);
    // The fast holder of a different key finishes first rather than queueing.
    expect(order).toEqual(["fast", "slow"]);
  });

  it("runs queued work even when the holder ahead of it throws", async () => {
    const failed = withLock("k", async () => {
      throw new Error("boom");
    });
    const after = withLock("k", async () => "ran");

    await expect(failed).rejects.toThrow("boom");
    // A failure must not deadlock everyone queued behind it.
    await expect(after).resolves.toBe("ran");
  });

  it("propagates the callback's resolved value", async () => {
    await expect(withLock("k", async () => 42)).resolves.toBe(42);
  });

  it("releases keys once drained, so the map does not grow unboundedly", async () => {
    const before = pendingLockCount();
    await Promise.all(
      Array.from({ length: 25 }, (_, i) => withLock(`key-${i}`, async () => tick(0)))
    );
    await tick(0); // let the cleanup microtask run
    expect(pendingLockCount()).toBe(before);
  });
});
