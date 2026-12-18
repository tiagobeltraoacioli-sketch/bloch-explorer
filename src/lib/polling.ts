// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Poll only while the page is visible and only after the previous read has
 * settled. The interval is a rest period, so a slow upstream can never create
 * overlapping browser requests.
 */
export function pollWhileVisible(fn: () => void | Promise<unknown>, ms: number): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let busy = false;
  let rerun = false;
  let disposed = false;

  const clear = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  const schedule = () => {
    clear();
    if (disposed || document.visibilityState !== "visible") return;
    timer = setTimeout(() => void run(), ms);
  };

  const run = async () => {
    if (disposed || document.visibilityState !== "visible") return;
    if (busy) {
      rerun = true;
      return;
    }
    clear();
    busy = true;
    try {
      await fn();
    } catch {
      // Poll owners render their own errors. A rejected tick must not kill the
      // scheduler or become an unhandled promise rejection in the browser.
    } finally {
      busy = false;
      if (disposed || document.visibilityState !== "visible") return;
      if (rerun) {
        rerun = false;
        void run();
      } else {
        schedule();
      }
    }
  };

  const onVis = () => {
    clear();
    if (document.visibilityState === "visible") void run();
    else rerun = false;
  };

  onVis();
  document.addEventListener("visibilitychange", onVis);
  return () => {
    disposed = true;
    rerun = false;
    clear();
    document.removeEventListener("visibilitychange", onVis);
  };
}

/**
 * Read once; if that read fails or yields nothing usable, read once more after
 * a short pause, and report "nothing" only when both did.
 *
 * A poll that marks its source unavailable on a single failed read turns one
 * stalled connection into a minute of warning on the page. The second read is
 * the cheap evidence that tells a blip from an outage: an outage fails both
 * and is reported a few seconds later than before, never hidden. There is no
 * third read, so a source that is down costs two requests a tick, not a loop.
 *
 * `stopped` lets an unmounted owner cancel the second read during the pause.
 */
export async function readTwice<T>(
  read: () => Promise<T | null>,
  pauseMs = 1500,
  stopped: () => boolean = () => false,
): Promise<T | null> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) {
      await new Promise(resolve => setTimeout(resolve, pauseMs));
      if (stopped()) return null;
    }
    try {
      const value = await read();
      if (value !== null) return value;
    } catch {
      // The owner renders the final outcome; a rejected read is "nothing yet".
    }
  }
  return null;
}
