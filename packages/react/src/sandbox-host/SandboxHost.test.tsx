// @vitest-environment jsdom
import { act, startTransition, Suspense } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { constructorMock, renderHtmlMock } = vi.hoisted(() => ({
  constructorMock: vi.fn(),
  renderHtmlMock: vi.fn(),
}));

vi.mock("safe-content-frame", async (importOriginal) => {
  const original = await importOriginal<typeof import("safe-content-frame")>();
  return {
    ...original,
    SafeContentFrame: class extends original.SafeContentFrame {
      constructor(
        product: string,
        options?: ConstructorParameters<typeof original.SafeContentFrame>[1],
      ) {
        super(product, options);
        constructorMock(product, options);
      }
      override renderHtml = renderHtmlMock;
    },
  };
});

import {
  SandboxHost,
  isSandboxFrameMessage,
  type SandboxBridge,
  type SandboxHostApi,
} from "./SandboxHost";

const validData = { jsonrpc: "2.0", method: "x" };

function makeFrame() {
  const iframe = document.createElement("iframe");
  document.body.appendChild(iframe);
  return { iframe, origin: "https://app.example" };
}

function fakeRendered() {
  const iframe = document.createElement("iframe");
  document.body.appendChild(iframe);
  return {
    iframe,
    origin: "https://fake.scf.test",
    sendMessage: vi.fn(),
    dispose: vi.fn(),
    fullyLoadedPromiseWithTimeout: vi.fn(() => new Promise<void>(() => {})),
  };
}

const flush = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

describe("isSandboxFrameMessage", () => {
  it("accepts a message from the frame's contentWindow at its origin", () => {
    const frame = makeFrame();
    const event = new MessageEvent("message", {
      data: validData,
      origin: frame.origin,
      source: frame.iframe.contentWindow,
    });
    expect(isSandboxFrameMessage(event, frame)).toBe(true);
  });

  it("rejects a message from a different origin", () => {
    const frame = makeFrame();
    const event = new MessageEvent("message", {
      data: validData,
      origin: "https://attacker.example",
      source: frame.iframe.contentWindow,
    });
    expect(isSandboxFrameMessage(event, frame)).toBe(false);
  });

  it("rejects a message from a different source window", () => {
    const frame = makeFrame();
    const event = new MessageEvent("message", {
      data: validData,
      origin: frame.origin,
      source: window,
    });
    expect(isSandboxFrameMessage(event, frame)).toBe(false);
  });
});

describe("SandboxHost", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    constructorMock.mockReset();
    renderHtmlMock.mockReset();
  });

  afterEach(() => {
    act(() => {
      try {
        root.unmount();
      } catch {
        // already unmounted by the test
      }
    });
    container.remove();
  });

  it("mounts an opaque local document and releases its lease", async () => {
    const dispose = vi.fn();
    const onMessage = vi.fn();
    const unsafeCreateLocalDocument = vi.fn(async () => ({
      url: "aui-probe://example/",
      dispose,
    }));

    await act(async () => {
      root.render(
        <SandboxHost
          content={{ html: "<h1>Local</h1>" }}
          contentKey="local"
          sandbox={{ unsafeCreateLocalDocument }}
          createBridge={(frame) => {
            expect(frame.iframe.isConnected).toBe(false);
            expect(frame.origin).toBe("null");
            return { onMessage, dispose: vi.fn() };
          }}
        />,
      );
    });

    expect(unsafeCreateLocalDocument).toHaveBeenCalledWith(
      "<h1>Local</h1>",
      expect.any(AbortSignal),
    );
    expect(constructorMock).not.toHaveBeenCalled();
    const iframe = container.querySelector("iframe")!;
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    window.dispatchEvent(
      new MessageEvent("message", {
        source: iframe.contentWindow,
        origin: "null",
        data: validData,
      }),
    );
    expect(onMessage).toHaveBeenCalledTimes(1);
    window.dispatchEvent(
      new MessageEvent("message", {
        source: window,
        origin: "null",
        data: validData,
      }),
    );
    expect(onMessage).toHaveBeenCalledTimes(1);

    await act(async () => root.unmount());
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(iframe.isConnected).toBe(false);
  });

  it("releases a late local document without replacing the current frame", async () => {
    const staleDispose = vi.fn();
    const currentDispose = vi.fn();
    const onMessage = vi.fn();
    let resolveStale!: (lease: { url: string; dispose: () => void }) => void;
    const pending = new Promise<{ url: string; dispose: () => void }>(
      (resolve) => {
        resolveStale = resolve;
      },
    );
    const unsafeCreateLocalDocument = vi.fn((html: string, _signal: AbortSignal) =>
      html === "old"
        ? pending
        : Promise.resolve({
            url: "aui-probe://current/",
            dispose: currentDispose,
          }),
    );
    const createBridge = vi.fn(() => ({ onMessage, dispose: vi.fn() }));

    const render = (key: string) =>
      root.render(
        <SandboxHost
          content={{ html: key }}
          contentKey={key}
          sandbox={{ unsafeCreateLocalDocument }}
          createBridge={createBridge}
        />,
      );

    await act(async () => render("old"));
    const signal = unsafeCreateLocalDocument.mock.calls[0]![1];
    expect(signal.aborted).toBe(false);
    expect(container.querySelector("iframe")).toBeNull();

    await act(async () => render("new"));
    expect(signal.aborted).toBe(true);
    const current = container.querySelector("iframe")!;
    expect(current.src).toBe("aui-probe://current/");

    await act(async () => {
      resolveStale({ url: "aui-probe://stale/", dispose: staleDispose });
    });

    expect(staleDispose).toHaveBeenCalledTimes(1);
    expect(currentDispose).not.toHaveBeenCalled();
    expect(container.querySelectorAll("iframe")).toHaveLength(1);
    expect(container.querySelector("iframe")).toBe(current);
    expect(createBridge).toHaveBeenCalledTimes(1);
    window.dispatchEvent(
      new MessageEvent("message", {
        source: current.contentWindow,
        origin: "null",
        data: validData,
      }),
    );
    expect(onMessage).toHaveBeenCalledTimes(1);

    await act(async () => root.unmount());
    expect(currentDispose).toHaveBeenCalledTimes(1);
  });

  it("aborts pending local document creation and disposes a late lease on unmount", async () => {
    let resolveLease!: (lease: { url: string; dispose: () => void }) => void;
    const pending = new Promise<{ url: string; dispose: () => void }>(
      (resolve) => {
        resolveLease = resolve;
      },
    );
    const unsafeCreateLocalDocument = vi.fn(
      (_html: string, _signal: AbortSignal) => pending,
    );
    const dispose = vi.fn();
    const createBridge = vi.fn(() => ({
      onMessage: vi.fn(),
      dispose: vi.fn(),
    }));
    const onError = vi.fn();

    await act(async () => {
      root.render(
        <SandboxHost
          content={{ html: "pending" }}
          contentKey="pending"
          sandbox={{ unsafeCreateLocalDocument }}
          createBridge={createBridge}
          onError={onError}
        />,
      );
    });
    const signal = unsafeCreateLocalDocument.mock.calls[0]![1];
    expect(signal.aborted).toBe(false);

    await act(async () => root.unmount());
    expect(signal.aborted).toBe(true);
    await act(async () => {
      resolveLease({ url: "aui-probe://late/", dispose });
    });

    expect(dispose).toHaveBeenCalledTimes(1);
    expect(createBridge).not.toHaveBeenCalled();
    expect(container.querySelector("iframe")).toBeNull();
    expect(onError).not.toHaveBeenCalled();
  });

  it("releases a local document lease that does not use a local scheme", async () => {
    const dispose = vi.fn();
    const onError = vi.fn();
    const createBridge = vi.fn(() => ({
      onMessage: vi.fn(),
      dispose: vi.fn(),
    }));

    await act(async () => {
      root.render(
        <SandboxHost
          content={{ html: "invalid" }}
          contentKey="invalid"
          sandbox={{
            unsafeCreateLocalDocument: async () => ({
              url: "https://example.test/",
              dispose,
            }),
          }}
          createBridge={createBridge}
          onError={onError}
        />,
      );
    });
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Expected a host-registered local document URL" }),
    );
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(createBridge).not.toHaveBeenCalled();
    expect(container.querySelector("iframe")).toBeNull();
    expect(renderHtmlMock).not.toHaveBeenCalled();
  });

  it("loads the shim from the configured unsafeShimDomain", async () => {
    renderHtmlMock.mockImplementation(() => new Promise(() => {}));

    await act(async () => {
      root.render(
        <SandboxHost
          content={{ html: "" }}
          contentKey="k"
          sandbox={{ product: "app", unsafeShimDomain: "frames.example.com" }}
          createBridge={() => ({ onMessage: vi.fn(), dispose: vi.fn() })}
        />,
      );
    });

    expect(constructorMock).toHaveBeenCalledWith("app", {
      unsafeShimDomain: "frames.example.com",
    });
  });

  it("reports an invalid unsafeShimDomain through onError instead of crashing mount", async () => {
    const onError = vi.fn();

    await act(async () => {
      root.render(
        <SandboxHost
          content={{ html: "" }}
          contentKey="k"
          sandbox={{
            product: "app",
            unsafeShimDomain: "https://frames.example.com",
          }}
          createBridge={() => ({ onMessage: vi.fn(), dispose: vi.fn() })}
          onError={onError}
        />,
      );
    });

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]![0]).toBeInstanceOf(TypeError);
    expect(renderHtmlMock).not.toHaveBeenCalled();
  });

  it("delivers only frame-validated messages to the bridge", async () => {
    const rendered = fakeRendered();
    renderHtmlMock.mockResolvedValue(rendered);
    const onMessage = vi.fn();
    const bridge: SandboxBridge = { onMessage, dispose: vi.fn() };

    await act(async () => {
      root.render(
        <SandboxHost
          content={{ html: "" }}
          contentKey="k"
          createBridge={() => bridge}
        />,
      );
    });
    await flush();

    window.dispatchEvent(
      new MessageEvent("message", {
        data: validData,
        origin: rendered.origin,
        source: rendered.iframe.contentWindow,
      }),
    );
    expect(onMessage).toHaveBeenCalledTimes(1);

    window.dispatchEvent(
      new MessageEvent("message", {
        data: validData,
        origin: "https://attacker.example",
        source: rendered.iframe.contentWindow,
      }),
    );
    window.dispatchEvent(
      new MessageEvent("message", {
        data: validData,
        origin: rendered.origin,
        source: window,
      }),
    );
    expect(onMessage).toHaveBeenCalledTimes(1);
  });

  it("reports a frame that never finishes loading through onError", async () => {
    const rendered = fakeRendered();
    rendered.fullyLoadedPromiseWithTimeout.mockImplementation(() =>
      Promise.reject(
        Object.assign(new Error("Failed to load shim: https://fake.scf.test"), {
          code: "shim-unavailable",
        }),
      ),
    );
    renderHtmlMock.mockResolvedValue(rendered);
    const onError = vi.fn();

    await act(async () => {
      root.render(
        <SandboxHost
          content={{ html: "" }}
          contentKey="k"
          createBridge={() => ({ onMessage: vi.fn(), dispose: vi.fn() })}
          onError={onError}
        />,
      );
    });
    await flush();

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]![0]).toBeInstanceOf(Error);
    expect(onError.mock.calls[0]![0]).toMatchObject({
      code: "shim-unavailable",
      message: "Failed to load shim: https://fake.scf.test",
    });
    expect(rendered.dispose).not.toHaveBeenCalled();
  });

  it("stays silent when the shim started and the render is merely slow", async () => {
    const rendered = fakeRendered();
    rendered.fullyLoadedPromiseWithTimeout.mockImplementation(() =>
      Promise.reject(
        Object.assign(new Error("Timeout"), { code: "render-timeout" }),
      ),
    );
    renderHtmlMock.mockResolvedValue(rendered);
    const onError = vi.fn();

    await act(async () => {
      root.render(
        <SandboxHost
          content={{ html: "" }}
          contentKey="k"
          createBridge={() => ({ onMessage: vi.fn(), dispose: vi.fn() })}
          onError={onError}
        />,
      );
    });
    await flush();

    expect(rendered.fullyLoadedPromiseWithTimeout).toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(rendered.dispose).not.toHaveBeenCalled();
  });

  it("reports a load failure that carries no shim code", async () => {
    const rendered = fakeRendered();
    rendered.fullyLoadedPromiseWithTimeout.mockImplementation(() =>
      Promise.reject(new Error("Failed to load iframe")),
    );
    renderHtmlMock.mockResolvedValue(rendered);
    const onError = vi.fn();

    await act(async () => {
      root.render(
        <SandboxHost
          content={{ html: "" }}
          contentKey="k"
          createBridge={() => ({ onMessage: vi.fn(), dispose: vi.fn() })}
          onError={onError}
        />,
      );
    });
    await flush();

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]![0].message).toBe("Failed to load iframe");
  });

  it("does not report a load failure after unmount", async () => {
    const rendered = fakeRendered();
    let rejectLoad: (error: Error) => void;
    rendered.fullyLoadedPromiseWithTimeout.mockReturnValue(
      new Promise<void>((_, reject) => {
        rejectLoad = reject;
      }),
    );
    renderHtmlMock.mockResolvedValue(rendered);
    const onError = vi.fn();

    await act(async () => {
      root.render(
        <SandboxHost
          content={{ html: "" }}
          contentKey="k"
          createBridge={() => ({ onMessage: vi.fn(), dispose: vi.fn() })}
          onError={onError}
        />,
      );
    });
    await flush();

    await act(async () => {
      root.unmount();
    });
    rejectLoad!(new Error("Timeout"));
    await flush();

    expect(rendered.fullyLoadedPromiseWithTimeout).toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("clamps the bridge-reported height to maxHeight and ignores invalid values", async () => {
    const rendered = fakeRendered();
    renderHtmlMock.mockResolvedValue(rendered);
    let host!: SandboxHostApi;
    const bridge: SandboxBridge = { onMessage: vi.fn(), dispose: vi.fn() };

    await act(async () => {
      root.render(
        <SandboxHost
          content={{ html: "" }}
          contentKey="k"
          maxHeight={800}
          createBridge={(_frame, h) => {
            host = h;
            return bridge;
          }}
        />,
      );
    });
    await flush();

    const div = container.firstElementChild as HTMLDivElement;
    await act(async () => host.setHeight(200));
    expect(div.style.height).toBe("200px");
    await act(async () => host.setHeight(5000));
    expect(div.style.height).toBe("800px");
    await act(async () => host.setHeight(0));
    expect(div.style.height).toBe("800px");
  });

  it("disposes the bridge before the frame and detaches the listener on unmount", async () => {
    const rendered = fakeRendered();
    renderHtmlMock.mockResolvedValue(rendered);
    const order: string[] = [];
    const onMessage = vi.fn();
    const bridge: SandboxBridge = {
      onMessage,
      dispose: vi.fn(() => order.push("bridge")),
    };
    rendered.dispose = vi.fn(() => order.push("frame"));

    await act(async () => {
      root.render(
        <SandboxHost
          content={{ html: "" }}
          contentKey="k"
          createBridge={() => bridge}
        />,
      );
    });
    await flush();

    await act(async () => {
      root.unmount();
    });

    expect(order).toEqual(["bridge", "frame"]);

    onMessage.mockClear();
    window.dispatchEvent(
      new MessageEvent("message", {
        data: validData,
        origin: rendered.origin,
        source: rendered.iframe.contentWindow,
      }),
    );
    expect(onMessage).not.toHaveBeenCalled();
  });

  it("disposes the frame when bridge cleanup throws", async () => {
    const rendered = fakeRendered();
    renderHtmlMock.mockResolvedValue(rendered);
    const cleanupError = new Error("bridge cleanup failed");
    const onMessage = vi.fn();
    const bridge: SandboxBridge = {
      onMessage,
      dispose: vi.fn(() => {
        throw cleanupError;
      }),
    };

    await act(async () => {
      root.render(
        <SandboxHost
          content={{ html: "" }}
          contentKey="k"
          createBridge={() => bridge}
        />,
      );
    });
    await flush();

    expect(() => {
      act(() => root.unmount());
    }).toThrow(cleanupError);

    expect(bridge.dispose).toHaveBeenCalledOnce();
    expect(rendered.dispose).toHaveBeenCalledOnce();

    window.dispatchEvent(
      new MessageEvent("message", {
        data: validData,
        origin: rendered.origin,
        source: rendered.iframe.contentWindow,
      }),
    );
    expect(onMessage).not.toHaveBeenCalled();
  });

  it("calls onError when rendering rejects", async () => {
    renderHtmlMock.mockRejectedValue(new Error("boom"));
    const onError = vi.fn();

    await act(async () => {
      root.render(
        <SandboxHost
          content={{ html: "" }}
          contentKey="k"
          createBridge={() => ({ onMessage: vi.fn(), dispose: vi.fn() })}
          onError={onError}
        />,
      );
    });
    await flush();

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]![0].message).toBe("boom");
  });

  it("does not report render failures after unmount", async () => {
    let rejectRender!: (error: Error) => void;
    renderHtmlMock.mockReturnValue(
      new Promise((_, reject) => {
        rejectRender = reject;
      }),
    );
    const onError = vi.fn();

    await act(async () => {
      root.render(
        <SandboxHost
          content={{ html: "" }}
          contentKey="k"
          createBridge={() => ({ onMessage: vi.fn(), dispose: vi.fn() })}
          onError={onError}
        />,
      );
    });

    await act(async () => {
      root.unmount();
    });
    rejectRender(new Error("late failure"));
    await flush();

    expect(onError).not.toHaveBeenCalled();
  });

  it("cancels pending renders on replacement and unmount", async () => {
    renderHtmlMock.mockImplementation(() => new Promise(() => {}));

    await act(async () => {
      root.render(
        <SandboxHost
          content={{ html: "first" }}
          contentKey="first"
          createBridge={() => ({ onMessage: vi.fn(), dispose: vi.fn() })}
        />,
      );
    });
    const firstSignal = renderHtmlMock.mock.calls[0]![2].signal as AbortSignal;

    await act(async () => {
      root.render(
        <SandboxHost
          content={{ html: "second" }}
          contentKey="second"
          createBridge={() => ({ onMessage: vi.fn(), dispose: vi.fn() })}
        />,
      );
    });
    const secondSignal = renderHtmlMock.mock.calls[1]![2].signal as AbortSignal;

    expect(firstSignal.aborted).toBe(true);
    expect(secondSignal.aborted).toBe(false);

    await act(async () => {
      root.unmount();
    });
    expect(secondSignal.aborted).toBe(true);
  });

  it("contains failures thrown by onError", async () => {
    const renderError = new Error("render failed");
    const callbackError = new Error("error callback failed");
    renderHtmlMock.mockRejectedValue(renderError);
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    try {
      await act(async () => {
        root.render(
          <SandboxHost
            content={{ html: "" }}
            contentKey="k"
            createBridge={() => ({ onMessage: vi.fn(), dispose: vi.fn() })}
            onError={() => {
              throw callbackError;
            }}
          />,
        );
      });
      await flush();

      expect(consoleError).toHaveBeenCalledWith(
        "[assistant-ui] SandboxHost onError callback threw an error",
        callbackError,
      );
    } finally {
      consoleError.mockRestore();
    }
  });

  it("disposes the rendered frame when bridge creation fails", async () => {
    const rendered = fakeRendered();
    renderHtmlMock.mockResolvedValue(rendered);
    const error = new Error("bridge failed");
    const onError = vi.fn();

    await act(async () => {
      root.render(
        <SandboxHost
          content={{ html: "" }}
          contentKey="k"
          createBridge={() => {
            throw error;
          }}
          onError={onError}
        />,
      );
    });
    await flush();

    expect(onError).toHaveBeenCalledWith(error);
    expect(rendered.dispose).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
    });
    expect(rendered.dispose).toHaveBeenCalledTimes(1);
  });

  it("keeps bridge options scoped to committed renders", async () => {
    let resolveRender!: (frame: ReturnType<typeof fakeRendered>) => void;
    renderHtmlMock.mockReturnValue(
      new Promise((resolve) => {
        resolveRender = resolve;
      }),
    );
    const rendered = fakeRendered();
    const bridge = { onMessage: vi.fn(), dispose: vi.fn() };
    const createBridgeA = vi.fn(() => bridge);
    const createBridgeB = vi.fn(() => bridge);
    const interruptedRender = vi.fn();
    const pending = new Promise<never>(() => {});
    const Block = () => {
      interruptedRender();
      throw pending;
    };
    const view = (createBridge: typeof createBridgeA, blocked: boolean) => (
      <Suspense fallback={null}>
        <SandboxHost
          content={{ html: "" }}
          contentKey="k"
          createBridge={createBridge}
        />
        {blocked ? <Block /> : null}
      </Suspense>
    );

    await act(async () => {
      root.render(view(createBridgeA, false));
    });
    act(() => {
      startTransition(() => root.render(view(createBridgeB, true)));
    });
    await vi.waitFor(() => expect(interruptedRender).toHaveBeenCalled());
    await act(async () => {
      resolveRender(rendered);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(createBridgeA).toHaveBeenCalledTimes(1);
    expect(createBridgeB).not.toHaveBeenCalled();
  });
});
