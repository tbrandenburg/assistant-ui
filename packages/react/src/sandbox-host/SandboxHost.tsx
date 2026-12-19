"use client";

import { type CSSProperties, useEffect, useRef, useState } from "react";
import { useIsomorphicLayoutEffect } from "../utils/useIsomorphicLayoutEffect";
import {
  isShimLoadError,
  type RenderedFrame,
  SafeContentFrame,
  type SandboxOption,
} from "safe-content-frame";
import { invokeUserCallback } from "@assistant-ui/core/internal";

const DEFAULT_PRODUCT = "assistant-ui-sandbox";
const DEFAULT_MAX_HEIGHT = 800;
const LOAD_TIMEOUT_MS = 10_000;

export type SandboxHostConfig = {
  sandbox?: SandboxOption[];
  useShadowDom?: boolean;
  enableBrowserCaching?: boolean;
  salt?: string;
  /**
   * Loads the Safe Content Frame shim from a domain you host instead of
   * `scf.auiusercontent.com`. Isolation holds only when the domain is a public
   * suffix on the Public Suffix List.
   */
  unsafeShimDomain?: string;
  /**
   * Trusted host only: serve the prepared HTML with an independent CSP and
   * deny guest navigation. The document lease is released on teardown.
   * This path uses an opaque-origin, scripts-only iframe instead of the shim.
   */
  unsafeCreateLocalDocument?: (
    html: string,
    signal: AbortSignal,
  ) => Promise<{ url: string; dispose: () => void }>;
  product?: string;
  className?: string;
  style?: CSSProperties;
  unsafeDocumentWrite?: boolean;
};

export type SandboxHostFrame = Pick<
  RenderedFrame,
  "iframe" | "origin" | "sendMessage"
>;

export type SandboxHostApi = {
  setHeight: (height: number) => void;
};

export type SandboxBridge = {
  onMessage: (event: MessageEvent) => void;
  dispose: () => void;
};

export type SandboxContent = { html: string };

export type SandboxHostProps = {
  content: SandboxContent;
  contentKey: string;
  sandbox?: SandboxHostConfig | undefined;
  maxHeight?: number | undefined;
  createBridge: (
    frame: SandboxHostFrame,
    host: SandboxHostApi,
  ) => SandboxBridge;
  onError?: ((error: Error) => void) | undefined;
  containerProps?: Record<string, string | undefined> | undefined;
};

export function isSandboxFrameMessage(
  event: MessageEvent,
  frame: { iframe: HTMLIFrameElement; origin: string },
): boolean {
  const source = frame.iframe.contentWindow;
  return (
    source !== null &&
    event.source === source &&
    event.origin === frame.origin
  );
}

type LocalDocument = Awaited<
  ReturnType<NonNullable<SandboxHostConfig["unsafeCreateLocalDocument"]>>
>;
type LocalFrame = SandboxHostFrame & { start: () => void; dispose: () => void };

function createLocalFrame(
  doc: LocalDocument,
  container: HTMLElement,
): LocalFrame {
  const url = new URL(doc.url);
  // Only a trusted host's registered document scheme is supported here.
  if (
    !url.hostname ||
    /^(https?|file|data|javascript|blob|about|chrome|chrome-extension):$/.test(
      url.protocol,
    )
  )
    throw new TypeError("Expected a host-registered local document URL");
  const iframe = container.ownerDocument.createElement("iframe");
  iframe.setAttribute("sandbox", "allow-scripts");
  iframe.referrerPolicy = "no-referrer";
  iframe.style.cssText = "border:0;width:100%;height:100%;display:block";
  let active = true;
  let loaded = false;
  const dispose = () => {
    if (!active) return;
    active = false;
    iframe.removeEventListener("load", onLoad);
    iframe.remove();
    doc.dispose();
  };
  const onLoad = () => {
    if (loaded) dispose();
    loaded = true;
  };
  iframe.addEventListener("load", onLoad);
  return {
    iframe,
    get origin() {
      return active ? "null" : "";
    },
    sendMessage(data, transfer) {
      if (active) iframe.contentWindow?.postMessage(data, "*", transfer ?? []);
    },
    start() {
      if (!active) return;
      iframe.src = url.href;
      container.appendChild(iframe);
    },
    dispose,
  };
}

type LiveSnapshot = {
  content: SandboxContent;
  sandbox: SandboxHostConfig | undefined;
  createBridge: SandboxHostProps["createBridge"];
  onError: SandboxHostProps["onError"];
};

export function SandboxHost({
  content,
  contentKey,
  sandbox,
  maxHeight = DEFAULT_MAX_HEIGHT,
  createBridge,
  onError,
  containerProps,
}: SandboxHostProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [contentHeight, setContentHeight] = useState<number | undefined>(
    undefined,
  );

  const liveRef = useRef<LiveSnapshot>({
    content,
    sandbox,
    createBridge,
    onError,
  });
  useIsomorphicLayoutEffect(() => {
    liveRef.current = { content, sandbox, createBridge, onError };
  }, [content, sandbox, createBridge, onError]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let cancelled = false;
    let frame: RenderedFrame | LocalFrame | null = null;
    let bridge: SandboxBridge | null = null;
    let onMessage: ((event: MessageEvent) => void) | null = null;
    const renderController = new AbortController();

    const { content: liveContent, sandbox: sb } = liveRef.current;

    const reportError = (err: unknown) => {
      const error = err instanceof Error ? err : new Error(String(err));
      invokeUserCallback(
        "assistant-ui",
        "SandboxHost onError",
        liveRef.current.onError?.bind(liveRef.current),
        error,
      );
    };

    const renderFrame = async (): Promise<RenderedFrame | LocalFrame> => {
      if (sb?.unsafeCreateLocalDocument) {
        if (
          sb.unsafeShimDomain !== undefined ||
          sb.sandbox !== undefined ||
          sb.enableBrowserCaching !== undefined ||
          sb.salt !== undefined ||
          sb.useShadowDom !== undefined ||
          sb.unsafeDocumentWrite !== undefined
        ) {
          throw new TypeError(
            "A local document cannot use Safe Content Frame options",
          );
        }
        const doc = await sb.unsafeCreateLocalDocument(
          liveContent.html,
          renderController.signal,
        );
        try {
          return createLocalFrame(doc, container);
        } catch (error) {
          doc.dispose();
          throw error;
        }
      }
      const scf = new SafeContentFrame(sb?.product ?? DEFAULT_PRODUCT, {
        ...(sb?.sandbox !== undefined && { sandbox: sb.sandbox }),
        ...(sb?.useShadowDom !== undefined && { useShadowDom: sb.useShadowDom }),
        ...(sb?.enableBrowserCaching !== undefined && {
          enableBrowserCaching: sb.enableBrowserCaching,
        }),
        ...(sb?.salt !== undefined && { salt: sb.salt }),
        ...(sb?.unsafeShimDomain !== undefined && { unsafeShimDomain: sb.unsafeShimDomain }),
      });
      return scf.renderHtml(liveContent.html, container, {
        signal: renderController.signal,
        ...(sb?.unsafeDocumentWrite !== undefined && {
          unsafeDocumentWrite: sb.unsafeDocumentWrite,
        }),
      });
    };

    void renderFrame()
      .then((rendered) => {
        if (cancelled) {
          rendered.dispose();
          return;
        }
        frame = rendered;

        const hostApi: SandboxHostApi = {
          setHeight: (height) => {
            if (
              typeof height === "number" &&
              Number.isFinite(height) &&
              height > 0
            ) {
              setContentHeight(height);
            }
          },
        };

        bridge = liveRef.current.createBridge(
          {
            iframe: rendered.iframe,
            origin: rendered.origin,
            sendMessage: rendered.sendMessage,
          },
          hostApi,
        );

        // Single owner of the window listener; the cross-origin guard runs
        // here so the bridge only sees frame-validated messages.
        onMessage = (event) => {
          if (!isSandboxFrameMessage(event, rendered)) return;
          bridge?.onMessage(event);
        };
        window.addEventListener("message", onMessage);

        if ("start" in rendered) {
          // Install the bridge before a local document can send its first request.
          rendered.start();
          return;
        }

        // renderHtml resolves at iframe load, which a shim that was never
        // served also reaches, so a completed render is only known once the
        // frame says so. render-timeout is excluded because the shim is
        // running and the guest may still paint, and reporting it would leave
        // a host that renders an error state showing one over a frame that
        // recovers.
        rendered.fullyLoadedPromiseWithTimeout(LOAD_TIMEOUT_MS).catch((err) => {
          if (cancelled) return;
          if (isShimLoadError(err) && err.code === "render-timeout") return;
          reportError(err);
        });
      })
      .catch((err) => {
        if (cancelled) return;
        frame?.dispose();
        frame = null;
        reportError(err);
      });

    return () => {
      cancelled = true;
      let cleanupFailed = false;
      let cleanupError: unknown;
      const runCleanup = (cleanup: () => void) => {
        try {
          cleanup();
        } catch (error) {
          if (cleanupFailed) {
            console.error(error);
          } else {
            cleanupFailed = true;
            cleanupError = error;
          }
        }
      };

      if (onMessage) {
        const listener = onMessage;
        onMessage = null;
        runCleanup(() => window.removeEventListener("message", listener));
      }
      const bridgeToDispose = bridge;
      bridge = null;
      if (bridgeToDispose) runCleanup(() => bridgeToDispose.dispose());
      runCleanup(() => renderController.abort());
      const frameToDispose = frame;
      frame = null;
      if (frameToDispose) runCleanup(() => frameToDispose.dispose());
      runCleanup(() => setContentHeight(undefined));

      if (cleanupFailed) throw cleanupError;
    };
    // oxlint-disable-next-line react/exhaustive-deps -- re-init only on contentKey change; live values flow through liveRef
  }, [contentKey]);

  const resolvedHeight =
    contentHeight != null ? Math.min(contentHeight, maxHeight) : undefined;
  const mergedStyle =
    resolvedHeight != null
      ? { ...sandbox?.style, height: resolvedHeight }
      : sandbox?.style;

  return (
    <div
      {...containerProps}
      ref={containerRef}
      className={sandbox?.className}
      style={mergedStyle}
    />
  );
}
