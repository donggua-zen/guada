import { PluginRuntime, type V6PluginModule } from "./plugin-runtime";
import { ServiceRegistry } from "./service-registry";
import type { EffectScope } from "./effect-scope";
import type { PluginContext } from "./plugin-context";

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function makeRuntime(plugin: V6PluginModule, services = new ServiceRegistry()) {
  const logger = {
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };
  const contexts: PluginContext[] = [];
  const runtime = new PluginRuntime({
    pluginId: "p1",
    plugin,
    services,
    logger,
    createContext: (effects: EffectScope) => {
      const ctx = {
        effect: (fn: () => void | Promise<void>, label?: string) =>
          effects.add(fn, label),
      } as unknown as PluginContext;
      contexts.push(ctx);
      return ctx;
    },
  });
  return { runtime, services, logger, contexts };
}

describe("PluginRuntime", () => {
  it("waits for injected services before apply", async () => {
    const apply = jest.fn();
    const { runtime, services } = makeRuntime({ inject: ["llm"], apply });

    await runtime.start();
    expect(runtime.getState()).toBe("pending");
    expect(apply).not.toHaveBeenCalled();

    services.register("llm", {});
    await Promise.resolve();
    expect(apply).toHaveBeenCalledTimes(1);
    expect(runtime.getState()).toBe("active");
  });

  it("applies immediately when there are no dependencies", async () => {
    const apply = jest.fn();
    const { runtime } = makeRuntime({ apply });

    await runtime.start();
    expect(apply).toHaveBeenCalledTimes(1);
    expect(runtime.getState()).toBe("active");
  });

  it("disposes effects and re-applies when a dependency disappears and returns", async () => {
    const apply = jest.fn((ctx: PluginContext) => {
      ctx.effect(() => undefined, "demo");
    });
    const { runtime, services } = makeRuntime({ inject: ["llm"], apply });

    const offLlm = services.register("llm", {});
    await runtime.start();
    expect(runtime.getState()).toBe("active");
    expect(runtime.getEffectCount()).toBe(1);

    offLlm();
    await waitFor(() => runtime.getState() === "pending");
    expect(runtime.getState()).toBe("pending");
    expect(runtime.getEffectCount()).toBe(0);

    services.register("llm", {});
    await waitFor(() => runtime.getState() === "active");
    expect(apply).toHaveBeenCalledTimes(2);
    expect(runtime.getState()).toBe("active");
  });

  it("calls onStart/onStop around enable/disable without re-applying", async () => {
    const apply = jest.fn();
    const onStart = jest.fn();
    const onStop = jest.fn();
    const { runtime } = makeRuntime({ apply, onStart, onStop });

    await runtime.start();
    expect(onStart).toHaveBeenCalledTimes(1);

    await runtime.stop();
    expect(onStop).toHaveBeenCalledTimes(1);

    await runtime.startActive();
    expect(onStart).toHaveBeenCalledTimes(2);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it("unload runs onStop/onUnload and disposes effects", async () => {
    const order: string[] = [];
    const { runtime } = makeRuntime({
      apply: (ctx) => {
        ctx.effect(() => {
          order.push("effect");
        }, "demo");
        order.push("apply");
      },
      onStop: () => {
        order.push("stop");
      },
      onUnload: () => {
        order.push("unload");
      },
    });

    await runtime.start();
    await runtime.unload();

    expect(order).toEqual(["apply", "stop", "unload", "effect"]);
    expect(runtime.getState()).toBe("disposed");
  });

  it("marks the plugin failed when apply throws", async () => {
    const { runtime, logger } = makeRuntime({
      apply: () => {
        throw new Error("boom");
      },
    });

    await runtime.start();
    expect(runtime.getState()).toBe("failed");
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("apply failed"),
    );
  });
});
