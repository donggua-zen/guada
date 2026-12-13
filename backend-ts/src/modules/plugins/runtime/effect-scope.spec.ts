import { EffectScope } from "./effect-scope";

describe("EffectScope", () => {
  it("runs disposers in reverse registration order", async () => {
    const scope = new EffectScope();
    const order: string[] = [];

    scope.add(() => {
      order.push("first");
    }, "first");
    scope.add(() => {
      order.push("second");
    }, "second");
    scope.add(() => {
      order.push("third");
    }, "third");

    await scope.dispose();

    expect(order).toEqual(["third", "second", "first"]);
    expect(scope.size).toBe(0);
  });

  it("is idempotent and does not run disposers twice", async () => {
    const scope = new EffectScope();
    const dispose = jest.fn();

    scope.add(dispose, "once");
    await scope.dispose();
    await scope.dispose();

    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("isolates disposer failures and continues cleanup", async () => {
    const errors: Array<{ label: string; error: unknown }> = [];
    const scope = new EffectScope((label, error) => errors.push({ label, error }));
    const order: string[] = [];

    scope.add(() => {
      order.push("first");
    }, "first");
    scope.add(() => {
      throw new Error("boom");
    }, "broken");
    scope.add(() => {
      order.push("third");
    }, "third");

    await scope.dispose();

    expect(order).toEqual(["third", "first"]);
    expect(errors).toHaveLength(1);
    expect(errors[0].label).toBe("broken");
  });

  it("supports async disposers", async () => {
    const scope = new EffectScope();
    const order: string[] = [];

    scope.add(async () => {
      await Promise.resolve();
      order.push("async");
    }, "async");

    await scope.dispose();
    expect(order).toEqual(["async"]);
  });

  it("runs a disposer immediately when added after disposal", async () => {
    const scope = new EffectScope();
    const dispose = jest.fn();

    await scope.dispose();
    scope.add(dispose, "late");

    // add() schedules the disposer; let the microtask run.
    await Promise.resolve();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("returns an idempotent per-entry disposer", async () => {
    const scope = new EffectScope();
    const dispose = jest.fn();

    const run = scope.add(dispose, "manual");
    run();
    run();
    await scope.dispose();

    expect(dispose).toHaveBeenCalledTimes(1);
  });
});
