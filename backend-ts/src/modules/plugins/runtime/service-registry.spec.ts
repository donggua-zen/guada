import { ServiceRegistry } from "./service-registry";

describe("ServiceRegistry", () => {
  it("registers, reads, requires, and lists services", () => {
    const registry = new ServiceRegistry();
    registry.register("llm", { complete: jest.fn() });
    registry.register("storage", { dataDir: "/tmp" });

    expect(registry.has("llm")).toBe(true);
    expect(registry.get("llm")).toEqual(expect.objectContaining({ complete: expect.any(Function) }));
    expect(registry.require("storage")).toEqual({ dataDir: "/tmp" });
    expect(registry.list()).toEqual(["llm", "storage"]);
  });

  it("rejects duplicate service names", () => {
    const registry = new ServiceRegistry();
    registry.register("llm", {});

    expect(() => registry.register("llm", {})).toThrow(/already registered/);
  });

  it("disposes a service exactly once and removes it from the registry", () => {
    const registry = new ServiceRegistry();
    const dispose = jest.fn();

    const unregister = registry.register("llm", {}, { dispose });
    unregister();
    unregister();

    expect(dispose).toHaveBeenCalledTimes(1);
    expect(registry.has("llm")).toBe(false);
    expect(() => registry.require("llm")).toThrow(/not available/);
  });

  it("waits for all dependencies before invoking the callback once", () => {
    const registry = new ServiceRegistry();
    const callback = jest.fn();

    const cancel = registry.waitFor(["llm", "storage"], callback);
    expect(callback).not.toHaveBeenCalled();

    registry.register("llm", {});
    expect(callback).not.toHaveBeenCalled();

    registry.register("storage", {});
    expect(callback).toHaveBeenCalledTimes(1);

    // Later services or removals should not re-fire.
    registry.register("tools", {});
    expect(callback).toHaveBeenCalledTimes(1);

    cancel();
  });

  it("does not invoke a cancelled waiter", () => {
    const registry = new ServiceRegistry();
    const callback = jest.fn();

    const cancel = registry.waitFor(["llm"], callback);
    cancel();
    registry.register("llm", {});

    expect(callback).not.toHaveBeenCalled();
  });

  it("notifies change listeners and isolates listener failures", () => {
    const errors: Array<{ name: string; error: unknown }> = [];
    const registry = new ServiceRegistry((name, error) => errors.push({ name, error }));
    const healthy = jest.fn();

    registry.onChange(() => {
      throw new Error("listener boom");
    });
    registry.onChange(healthy);

    registry.register("llm", {});

    expect(healthy).toHaveBeenCalledTimes(1);
    expect(errors).toHaveLength(1);
    expect(errors[0].name).toBe("listener");
  });

  it("supports service replacement across unregister/register", () => {
    const registry = new ServiceRegistry();
    const first = { generation: 1 };
    const second = { generation: 2 };

    const off = registry.register("llm", first);
    expect(registry.require("llm")).toBe(first);

    off();
    registry.register("llm", second);
    expect(registry.require("llm")).toBe(second);
  });

  it("normalizes service names", () => {
    const registry = new ServiceRegistry();
    registry.register("  llm  ", { ok: true });

    expect(registry.get("llm")).toEqual({ ok: true });
    expect(registry.has(" llm ")).toBe(true);
  });
});
