import React from "react";
import { createRoot } from "react-dom/client";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { CloudSkyBackdrop } from "@/components/landing/cloud-sky-backdrop";
const params = new URLSearchParams(location.search);
const variant = params.get("variant") === "login" ? "login" : "hero";
const canvasProbe = params.get("canvas") === "1";
const cloudDraws: Record<string, number> = {};
if (canvasProbe) {
  const originalDraw = CanvasRenderingContext2D.prototype.drawImage;
  CanvasRenderingContext2D.prototype.drawImage = function (
    this: CanvasRenderingContext2D,
    ...args: [CanvasImageSource, number, number, ...number[]]
  ) {
    const section = this.canvas.closest("section")?.id;
    if (section) cloudDraws[section] = (cloudDraws[section] ?? 0) + 1;
    Reflect.apply(originalDraw, this, args);
  };
  const canvasIntersectionObservers = new Set<IntersectionObserver>();
  const cloudVisibility: Record<string, boolean> = {};
  const NativeObserver = window.IntersectionObserver;
  // Record the real observer callback after the production callback has run.
  // This does not synthesize intersection or change browser scheduling.
  window.IntersectionObserver = class extends NativeObserver {
    constructor(
      callback: IntersectionObserverCallback,
      options?: IntersectionObserverInit,
    ) {
      super((entries, observer) => {
        callback(entries, observer);
        for (const entry of entries) {
          if (!(entry.target instanceof HTMLCanvasElement)) continue;
          const section = entry.target.closest("section")?.id;
          if (section) cloudVisibility[section] = entry.isIntersecting;
        }
      }, options);
    }
  };
  const observe = IntersectionObserver.prototype.observe;
  const disconnect = IntersectionObserver.prototype.disconnect;
  IntersectionObserver.prototype.observe = function (target) {
    if (target instanceof HTMLCanvasElement)
      canvasIntersectionObservers.add(this);
    observe.call(this, target);
  };
  IntersectionObserver.prototype.disconnect = function () {
    canvasIntersectionObservers.delete(this);
    disconnect.call(this);
  };
  let fixtureHidden = false;
  Object.defineProperty(document, "hidden", {
    configurable: true,
    get: () => fixtureHidden,
  });
  Object.assign(window, {
    cloudDraws,
    cloudVisibility,
    canvasObserverCount: () => canvasIntersectionObservers.size,
    setFixtureHidden: (value: boolean) => {
      fixtureHidden = value;
      document.dispatchEvent(new Event("visibilitychange"));
    },
  });
}
// Use the actual root class theme mechanism (including explicit override of OS theme).
document.documentElement.classList.toggle(
  "dark",
  params.get("theme") === "dark",
);
const fixtureRoot = createRoot(document.querySelector("#root")!);
Object.assign(window, { unmountCanvasFixture: () => fixtureRoot.unmount() });
fixtureRoot.render(
  <AppRouterContext.Provider
    value={{
      push() {},
      replace() {},
      prefetch() {},
      back() {},
      forward() {},
      refresh() {},
      bfcacheId: "fixture",
    }}
  >
    <main className="landing relative min-h-[1000px] overflow-hidden bg-(--l-bg) text-(--l-fg)">
      {canvasProbe ? (
        <>
          <section id="hero" className="relative h-[900px] overflow-hidden">
            <CloudSkyBackdrop variant="hero" />
            <h1 className="relative z-10 pt-24 text-4xl">
              Entry Agents fixture
            </h1>
          </section>
          <div style={{ height: 2000 }} />
          <section id="closing" className="relative h-[700px] overflow-hidden">
            <CloudSkyBackdrop variant="closing" />
          </section>
        </>
      ) : (
        <>
          <CloudSkyBackdrop variant={variant} />
          <h1 className="relative z-10 pt-24 text-4xl">Entry Agents fixture</h1>
        </>
      )}
    </main>
  </AppRouterContext.Provider>,
);
