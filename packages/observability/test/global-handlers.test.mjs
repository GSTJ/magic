/**
 * Driven against a fake `process`, because the real one cannot be asked to
 * pretend to crash.
 */
import { describe, expect, it } from "bun:test";

import { installGlobalHandlers } from "../dist/node/global-handlers.js";

const fakeProcess = () => {
  const listeners = new Map();
  const exits = [];
  const kills = [];

  const add = (event, handler) => {
    const existing = listeners.get(event) ?? [];
    listeners.set(event, [...existing, handler]);
  };

  return {
    exits,
    kills,
    listeners,
    emit: (event, ...args) => {
      for (const handler of listeners.get(event) ?? []) handler(...args);
    },
    ref: {
      pid: 4242,
      on: add,
      once: add,
      off: (event, handler) => {
        listeners.set(
          event,
          (listeners.get(event) ?? []).filter((entry) => entry !== handler),
        );
      },
      exit: (code) => exits.push(code),
      kill: (pid, signal) => kills.push([pid, signal]),
    },
  };
};

const recordingClient = () => {
  const captured = [];
  let shutdowns = 0;
  return {
    captured,
    shutdownCount: () => shutdowns,
    client: {
      enabled: true,
      disabledReason: null,
      capture: () => {},
      captureError: (error, context) => captured.push([error, context]),
      identify: () => {},
      reset: () => {},
      register: () => {},
      flush: () => Promise.resolve(),
      shutdown: () => {
        shutdowns += 1;
        return Promise.resolve();
      },
    },
  };
};

const tick = () =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

describe("installGlobalHandlers", () => {
  it("captures an uncaught exception, flushes, then restores the crash", async () => {
    const proc = fakeProcess();
    const { captured, client, shutdownCount } = recordingClient();
    installGlobalHandlers(client, { processRef: proc.ref });

    proc.emit("uncaughtException", new Error("boom"));
    await tick();

    expect(captured[0][0].message).toBe("boom");
    expect(captured[0][1].source).toBe("uncaughtException");
    expect(captured[0][1].fatal).toBe(true);
    expect(shutdownCount()).toBe(1);
    expect(proc.exits).toStrictEqual([1]);
  });

  it("can be told not to exit, for a supervisor that handles it", async () => {
    const proc = fakeProcess();
    const { client } = recordingClient();
    installGlobalHandlers(client, {
      processRef: proc.ref,
      exitOnUncaughtException: false,
    });

    proc.emit("uncaughtException", new Error("boom"));
    await tick();
    expect(proc.exits).toStrictEqual([]);
  });

  it("captures an unhandled rejection without killing the process", async () => {
    const proc = fakeProcess();
    const { captured, client } = recordingClient();
    installGlobalHandlers(client, { processRef: proc.ref });

    proc.emit("unhandledRejection", "a string rejection");
    await tick();

    expect(captured[0][1].source).toBe("unhandledRejection");
    expect(captured[0][1].fatal).toBe(false);
    expect(proc.exits).toStrictEqual([]);
  });

  it("flushes on SIGTERM and re-raises so the exit code is honest", async () => {
    const proc = fakeProcess();
    const { client, shutdownCount } = recordingClient();
    installGlobalHandlers(client, { processRef: proc.ref });

    proc.emit("SIGTERM");
    await tick();

    expect(shutdownCount()).toBe(1);
    expect(proc.kills).toStrictEqual([[4242, "SIGTERM"]]);
  });

  it("removes every listener it added", () => {
    const proc = fakeProcess();
    const { client } = recordingClient();
    const uninstall = installGlobalHandlers(client, { processRef: proc.ref });

    const total = () =>
      [...proc.listeners.values()].reduce(
        (count, handlers) => count + handlers.length,
        0,
      );

    expect(total()).toBe(4);
    uninstall();
    expect(total()).toBe(0);
  });

  it("installs only what it was asked for", () => {
    const proc = fakeProcess();
    const { client } = recordingClient();
    installGlobalHandlers(client, {
      processRef: proc.ref,
      captureUncaughtExceptions: false,
      captureUnhandledRejections: false,
      handleSignals: false,
    });

    expect(proc.listeners.size).toBe(0);
  });
});
