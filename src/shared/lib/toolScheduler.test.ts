import { describe, expect, it } from "vitest";
import { createToolScheduler } from "./toolScheduler";

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("createToolScheduler", () => {
  it("overlaps neighbouring parallel calls", async () => {
    const schedule = createToolScheduler();
    const first = deferred();
    const started: string[] = [];
    const a = schedule(true, async () => {
      started.push("a");
      await first.promise;
    });
    const b = schedule(true, async () => {
      started.push("b");
    });
    await b;
    expect(started).toEqual(["a", "b"]);
    first.resolve();
    await a;
  });

  it("runs other calls one at a time in call order, after the calls before them", async () => {
    const schedule = createToolScheduler();
    const read = deferred();
    const write = deferred();
    const events: string[] = [];
    const calls = [
      schedule(true, async () => {
        events.push("read 1");
        await read.promise;
        events.push("read 1 done");
      }),
      schedule(false, async () => {
        events.push("write");
        await write.promise;
        events.push("write done");
      }),
      schedule(true, async () => {
        events.push("read 2");
      }),
      schedule(false, async () => {
        events.push("script");
      }),
    ];
    await tick();
    expect(events).toEqual(["read 1"]);
    read.resolve();
    await tick();
    expect(events).toEqual(["read 1", "read 1 done", "write"]);
    write.resolve();
    await Promise.all(calls);
    expect(events).toEqual(["read 1", "read 1 done", "write", "write done", "read 2", "script"]);
  });

  it("releases later calls when an earlier one fails", async () => {
    const schedule = createToolScheduler();
    const failing = schedule(false, async () => {
      throw new Error("edit failed");
    });
    const next = schedule(false, async () => "ran");
    await expect(failing).rejects.toThrow("edit failed");
    await expect(next).resolves.toBe("ran");
  });

  it("cancels a waiting call without running it and releases the calls behind it", async () => {
    const schedule = createToolScheduler();
    const slow = deferred();
    const controller = new AbortController();
    let ran = false;
    const first = schedule(false, () => slow.promise);
    const cancelled = schedule(
      false,
      async () => {
        ran = true;
      },
      controller.signal,
    );
    const after = schedule(false, async () => "after");
    controller.abort(new Error("stopped"));
    await expect(cancelled).rejects.toThrow("stopped");
    slow.resolve();
    await first;
    await expect(after).resolves.toBe("after");
    expect(ran).toBe(false);
  });

  it("rejects a call whose signal is already aborted", async () => {
    const schedule = createToolScheduler();
    const controller = new AbortController();
    controller.abort(new Error("gone"));
    await expect(schedule(true, async () => "ran", controller.signal)).rejects.toThrow("gone");
  });
});
