import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  classifyDiscordGatewayEvent,
  createDiscordGatewaySupervisor,
} from "./gateway-supervisor.js";

describe("classifyDiscordGatewayEvent", () => {
  it("maps raw gateway errors onto domain events", () => {
    const reconnectEvent = classifyDiscordGatewayEvent({
      err: new Error("Max reconnect attempts (0) reached after code 1006"),
      isDisallowedIntentsError: () => false,
    });
    const fatalEvent = classifyDiscordGatewayEvent({
      err: new Error("Fatal Gateway error: 4000"),
      isDisallowedIntentsError: () => false,
    });
    const disallowedEvent = classifyDiscordGatewayEvent({
      err: new Error("Fatal Gateway error: 4014"),
      isDisallowedIntentsError: (err) => String(err).includes("4014"),
    });
    const transientEvent = classifyDiscordGatewayEvent({
      err: new Error("transient"),
      isDisallowedIntentsError: () => false,
    });

    // maxAttempts=0 means intentional abort by health-monitor — must not stop lifecycle
    expect(reconnectEvent.type).toBe("reconnect-aborted");
    expect(reconnectEvent.shouldStopLifecycle).toBe(false);
    expect(fatalEvent.type).toBe("fatal");
    expect(disallowedEvent.type).toBe("disallowed-intents");
    expect(transientEvent.type).toBe("other");
    expect(transientEvent.shouldStopLifecycle).toBe(false);
  });

  it("treats genuine reconnect exhaustion as lifecycle-stopping", () => {
    const exhaustedEvent = classifyDiscordGatewayEvent({
      err: new Error("Max reconnect attempts (5) reached after code 1006"),
      isDisallowedIntentsError: () => false,
    });

    expect(exhaustedEvent.type).toBe("reconnect-exhausted");
    expect(exhaustedEvent.shouldStopLifecycle).toBe(true);
  });
});

describe("createDiscordGatewaySupervisor", () => {
  it("buffers early errors, routes active ones, and logs late teardown errors", () => {
    const emitter = new EventEmitter();
    const runtime = {
      error: vi.fn(),
    };
    const supervisor = createDiscordGatewaySupervisor({
      client: {
        getPlugin: vi.fn(() => ({ emitter })),
      } as never,
      isDisallowedIntentsError: (err) => String(err).includes("4014"),
      runtime: runtime as never,
    });
    const seen: string[] = [];

    emitter.emit("error", new Error("Fatal Gateway error: 4014"));
    expect(
      supervisor.drainPending((event) => {
        seen.push(event.type);
        return "continue";
      }),
    ).toBe("continue");

    supervisor.attachLifecycle((event) => {
      seen.push(event.type);
    });
    emitter.emit("error", new Error("Fatal Gateway error: 4000"));

    supervisor.detachLifecycle();
    emitter.emit("error", new Error("Max reconnect attempts (0) reached after code 1006"));

    expect(seen).toEqual(["disallowed-intents", "fatal"]);
    expect(runtime.error).toHaveBeenCalledWith(
      expect.stringContaining("suppressed late gateway reconnect-aborted error during teardown"),
    );
  });

  it("is idempotent on dispose and noops without an emitter", () => {
    const supervisor = createDiscordGatewaySupervisor({
      client: {
        getPlugin: vi.fn(() => undefined),
      } as never,
      isDisallowedIntentsError: () => false,
      runtime: { error: vi.fn() } as never,
    });

    expect(supervisor.drainPending(() => "continue")).toBe("continue");
    expect(() => supervisor.attachLifecycle(() => {})).not.toThrow();
    expect(() => supervisor.detachLifecycle()).not.toThrow();
    expect(() => supervisor.dispose()).not.toThrow();
    expect(() => supervisor.dispose()).not.toThrow();
  });
});
