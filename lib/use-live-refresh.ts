"use client";

import { useEffect, useRef } from "react";

export function useLiveRefresh(refresh: (signal: AbortSignal) => Promise<void>, enabled = true) {
  const callback = useRef(refresh);
  useEffect(() => { callback.current = refresh; }, [refresh]);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let running = false;
    async function tick() {
      if (running || document.visibilityState === "hidden") return;
      running = true;
      try {
        await callback.current(controller.signal);
      } catch {
        // Keep the last successful view while the local service reconnects.
      } finally {
        running = false;
      }
    }
    void tick();
    const timer = window.setInterval(tick, 3000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [enabled]);
}

export async function readLiveData<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(path, { cache: "no-store", signal });
  if (!response.ok) throw new Error(`读取失败（HTTP ${response.status}）`);
  return response.json() as Promise<T>;
}
