import { useSyncExternalStore } from "react";
import { API_BASE_URL, IS_LOCAL_HOST } from "./config";

export type ServerHealthState = "unknown" | "ready" | "starting" | "unreachable";

export interface ServerStatusSnapshot {
  state: ServerHealthState;
  justRecovered: boolean;
  initialReady: boolean;
  startedAt: number | null;
  lastHealthyAt: number | null;
  failedAt: number | null;
  attempt: number;
  dismissed: boolean;
  pendingLoginUrl: string | null;
  isLocalHost: boolean;
  healthUrl: string;
}

const LAST_HEALTHY_STORAGE_KEY = "quill_server_last_healthy_at";

// Render free-tier web services spin down after ~15 minutes of inactivity.
// Re-check proactively after 10 minutes without a healthy response.
export const SERVER_IDLE_SLEEP_MS = 10 * 60 * 1000;

const COLD_START_GRACE_MS = 1_200;
const WARM_CHECK_GRACE_MS = 2_500;
const HEALTH_REQUEST_TIMEOUT_MS = 8_000;
const LOCAL_MAX_WAIT_MS = 20_000;
const PROD_MAX_WAIT_MS = 120_000;
const MAX_WAIT_MS = IS_LOCAL_HOST ? LOCAL_MAX_WAIT_MS : PROD_MAX_WAIT_MS;
const RECOVERED_BANNER_MS = 3_500;
const RETRY_BASE_DELAY_MS = 1_500;
const RETRY_MAX_DELAY_MS = 3_000;

const HEALTH_URL = `${API_BASE_URL}/health`;

function readStoredLastHealthyAt(): number | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(LAST_HEALTHY_STORAGE_KEY);
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

function writeStoredLastHealthyAt(timestamp: number): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(LAST_HEALTHY_STORAGE_KEY, String(timestamp));
  } catch {
    // Ignore storage quota or privacy mode errors.
  }
}

let snapshot: ServerStatusSnapshot = {
  state: "unknown",
  justRecovered: false,
  initialReady: false,
  startedAt: null,
  lastHealthyAt: readStoredLastHealthyAt(),
  failedAt: null,
  attempt: 0,
  dismissed: false,
  pendingLoginUrl: null,
  isLocalHost: IS_LOCAL_HOST,
  healthUrl: HEALTH_URL,
};

const listeners = new Set<() => void>();
let activeLoop: Promise<boolean> | null = null;
let graceTimer: ReturnType<typeof setTimeout> | null = null;
let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
let recoveredTimer: ReturnType<typeof setTimeout> | null = null;
let activeAbortController: AbortController | null = null;
let activeCheckStartedAt: number | null = null;
let watchInitialized = false;
let loopToken = 0;

function emit(patch: Partial<ServerStatusSnapshot>): void {
  snapshot = { ...snapshot, ...patch };
  listeners.forEach((listener) => listener());
}

function clearTimers(): void {
  if (graceTimer !== null) {
    clearTimeout(graceTimer);
    graceTimer = null;
  }
  if (deadlineTimer !== null) {
    clearTimeout(deadlineTimer);
    deadlineTimer = null;
  }
}

function clearRecoveredTimer(): void {
  if (recoveredTimer !== null) {
    clearTimeout(recoveredTimer);
    recoveredTimer = null;
  }
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function createAttemptSignal(
  parentSignal: AbortSignal,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  parentSignal.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal.removeEventListener("abort", onParentAbort);
    },
  };
}

function markUnreachable(token: number, startedAt: number): void {
  if (token !== loopToken) return;
  clearTimers();
  loopToken += 1;
  if (activeAbortController) {
    activeAbortController.abort();
    activeAbortController = null;
  }
  activeLoop = null;
  activeCheckStartedAt = null;
  emit({
    state: "unreachable",
    failedAt: Date.now(),
    dismissed: false,
    startedAt: snapshot.startedAt ?? startedAt,
  });
}

export function isServerLikelySleeping(now = Date.now()): boolean {
  if (snapshot.lastHealthyAt === null) return true;
  return now - snapshot.lastHealthyAt >= SERVER_IDLE_SLEEP_MS;
}

export function isColdStartStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504;
}

export function isNetworkError(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  if (error instanceof Error) {
    return error.name === "TypeError" || /failed to fetch|networkerror|load failed/i.test(error.message);
  }
  return false;
}

export function markServerHealthy(): void {
  const now = Date.now();
  writeStoredLastHealthyAt(now);

  const wasInitialBoot = !snapshot.initialReady;
  const wasShowingIssue =
    !wasInitialBoot &&
    (snapshot.state === "starting" || snapshot.state === "unreachable");
  const pendingUrl = snapshot.pendingLoginUrl;

  clearTimers();
  loopToken += 1;
  if (activeAbortController) {
    activeAbortController.abort();
    activeAbortController = null;
  }
  activeLoop = null;
  activeCheckStartedAt = null;

  clearRecoveredTimer();
  emit({
    state: "ready",
    initialReady: true,
    lastHealthyAt: now,
    startedAt: null,
    failedAt: null,
    attempt: 0,
    dismissed: false,
    justRecovered: wasShowingIssue,
    pendingLoginUrl: null,
  });

  if (wasShowingIssue) {
    recoveredTimer = setTimeout(() => {
      recoveredTimer = null;
      emit({ justRecovered: false });
    }, RECOVERED_BANNER_MS);
  }

  if (pendingUrl && typeof window !== "undefined") {
    window.location.href = pendingUrl;
  }
}

export function noteRequestSuccess(): void {
  if (snapshot.state === "ready" && snapshot.pendingLoginUrl === null) {
    const now = Date.now();
    // Avoid writing to localStorage on every single API request.
    if (snapshot.lastHealthyAt === null || now - snapshot.lastHealthyAt >= 30_000) {
      writeStoredLastHealthyAt(now);
      snapshot = { ...snapshot, lastHealthyAt: now };
    }
    return;
  }
  markServerHealthy();
}

export function noteRequestFailure(error?: unknown, status?: number): void {
  if (typeof status === "number" && !isColdStartStatus(status)) return;
  if (typeof status !== "number" && error !== undefined && !isNetworkError(error)) return;
  void checkServerHealth({ force: true });
}

export function dismissServerBanner(): void {
  emit({ dismissed: true });
}

export function skipInitialServerGate(): void {
  emit({ initialReady: true });
}

export function cancelPendingLogin(): void {
  emit({ pendingLoginUrl: null });
}

export function proceedPendingLoginNow(): void {
  const pendingUrl = snapshot.pendingLoginUrl;
  if (!pendingUrl || typeof window === "undefined") return;
  emit({ pendingLoginUrl: null });
  window.location.href = pendingUrl;
}

export function beginLoginRedirect(url: string): void {
  if (typeof window === "undefined") return;
  if (snapshot.state === "ready" && !isServerLikelySleeping()) {
    window.location.href = url;
    return;
  }
  emit({ pendingLoginUrl: url, dismissed: false });
  void checkServerHealth({ force: snapshot.state === "unreachable" });
}

export function checkServerHealth(options: {
  force?: boolean;
  showImmediately?: boolean;
} = {}): Promise<boolean> {
  if (typeof window === "undefined") {
    return Promise.resolve(false);
  }

  if (activeLoop) {
    if (
      activeCheckStartedAt !== null &&
      Date.now() - activeCheckStartedAt >= MAX_WAIT_MS
    ) {
      markUnreachable(loopToken, activeCheckStartedAt);
      return Promise.resolve(false);
    }
    if (options.showImmediately && snapshot.state !== "starting") {
      clearTimers();
      emit({
        state: "starting",
        startedAt: snapshot.startedAt ?? Date.now(),
        failedAt: null,
        dismissed: false,
      });
    }
    return activeLoop;
  }

  if (!options.force && snapshot.state === "ready" && !isServerLikelySleeping()) {
    return Promise.resolve(true);
  }

  clearRecoveredTimer();
  clearTimers();

  const currentToken = ++loopToken;
  const controller = new AbortController();
  activeAbortController = controller;
  const checkStartedAt = Date.now();
  activeCheckStartedAt = checkStartedAt;
  const isInitialBoot = !snapshot.initialReady;
  const graceMs =
    options.showImmediately || isInitialBoot
      ? 0
      : isServerLikelySleeping(checkStartedAt)
        ? COLD_START_GRACE_MS
        : WARM_CHECK_GRACE_MS;

  if (graceMs === 0) {
    emit({
      state: "starting",
      startedAt: checkStartedAt,
      failedAt: null,
      attempt: 0,
      justRecovered: false,
      dismissed: false,
    });
  } else {
    emit({
      justRecovered: false,
      dismissed: false,
      failedAt: null,
      startedAt: snapshot.state === "starting" ? snapshot.startedAt : null,
    });
    graceTimer = setTimeout(() => {
      graceTimer = null;
      if (currentToken !== loopToken) return;
      emit({
        state: "starting",
        startedAt: snapshot.startedAt ?? checkStartedAt,
        dismissed: false,
      });
    }, graceMs);
  }

  // Hard deadline guarantees the wake screen can never spin forever even if a
  // browser throttles background timers or a request hangs.
  deadlineTimer = setTimeout(() => {
    markUnreachable(currentToken, checkStartedAt);
  }, MAX_WAIT_MS);

  const loop = (async (): Promise<boolean> => {
    let attempt = 0;
    let delayMs = RETRY_BASE_DELAY_MS;

    while (currentToken === loopToken && !controller.signal.aborted) {
      attempt += 1;
      if (snapshot.state === "starting") {
        emit({ attempt });
      }

      const remainingMs = MAX_WAIT_MS - (Date.now() - checkStartedAt);
      if (remainingMs <= 0) {
        markUnreachable(currentToken, checkStartedAt);
        return false;
      }

      const { signal, cleanup } = createAttemptSignal(
        controller.signal,
        Math.min(HEALTH_REQUEST_TIMEOUT_MS, remainingMs),
      );
      try {
        const res = await fetch(HEALTH_URL, {
          method: "GET",
          cache: "no-store",
          signal,
        });
        cleanup();
        if (currentToken !== loopToken) return false;
        if (res.ok) {
          markServerHealthy();
          return true;
        }
      } catch {
        cleanup();
        if (currentToken !== loopToken) return false;
      }

      if (Date.now() - checkStartedAt >= MAX_WAIT_MS) {
        markUnreachable(currentToken, checkStartedAt);
        return false;
      }

      // A failed attempt is a clear sign the server is down/waking — show the
      // indicator immediately instead of waiting for the rest of the grace period.
      if (snapshot.state !== "starting") {
        if (graceTimer !== null) {
          clearTimeout(graceTimer);
          graceTimer = null;
        }
        emit({
          state: "starting",
          startedAt: snapshot.startedAt ?? checkStartedAt,
          attempt,
          dismissed: false,
        });
      }

      await wait(delayMs, controller.signal);
      delayMs = Math.min(delayMs + 500, RETRY_MAX_DELAY_MS);
    }

    return false;
  })();

  activeLoop = loop;
  return loop;
}

export function startServerWatch(): () => void {
  if (typeof window === "undefined" || watchInitialized) return () => {};
  watchInitialized = true;

  void checkServerHealth();

  const checkOnResume = () => {
    if (document.visibilityState === "hidden") return;
    if (
      activeLoop &&
      activeCheckStartedAt !== null &&
      Date.now() - activeCheckStartedAt >= MAX_WAIT_MS
    ) {
      markUnreachable(loopToken, activeCheckStartedAt);
      return;
    }
    if (isServerLikelySleeping()) {
      void checkServerHealth();
    }
  };

  document.addEventListener("visibilitychange", checkOnResume);
  window.addEventListener("focus", checkOnResume);

  return () => {
    document.removeEventListener("visibilitychange", checkOnResume);
    window.removeEventListener("focus", checkOnResume);
    watchInitialized = false;
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): ServerStatusSnapshot {
  return snapshot;
}

export function useServerStatus(): ServerStatusSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
