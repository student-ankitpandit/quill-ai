import { useSyncExternalStore } from "react";
import {
  DIRECT_HEALTH_CHECK_URL,
  HEALTH_CHECK_URL,
  IS_LOCAL_HOST,
} from "./config";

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
  likelyBlocked: boolean;
}

const LAST_HEALTHY_STORAGE_KEY = "quill_server_last_healthy_at";
const WAKE_STATE_STORAGE_KEY = "quill_server_wake_state";

interface StoredWakeState {
  startedAt: number;
  state: "starting" | "unreachable";
  failedAt: number | null;
}

// Render free-tier web services spin down after ~15 minutes of inactivity.
// Re-check proactively after 10 minutes without a healthy response.
export const SERVER_IDLE_SLEEP_MS = 10 * 60 * 1000;

const COLD_START_GRACE_MS = 1_200;
const WARM_CHECK_GRACE_MS = 2_500;
const HEALTH_REQUEST_TIMEOUT_MS = 8_000;
const MAX_WAIT_MS = 60_000;
const RECOVERED_BANNER_MS = 3_500;
const RETRY_BASE_DELAY_MS = 1_500;
const RETRY_MAX_DELAY_MS = 3_000;
const BLOCKED_RETRY_DELAY_MS = 4_000;
const FAST_FAIL_MS = 100;
const BLOCKED_FAILURE_THRESHOLD = 3;

const HEALTH_URL = HEALTH_CHECK_URL;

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

function readActiveStoredWakeState(now = Date.now()): StoredWakeState | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(WAKE_STATE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredWakeState>;
    if (
      typeof parsed.startedAt !== "number" ||
      !Number.isFinite(parsed.startedAt) ||
      parsed.startedAt <= 0 ||
      parsed.startedAt > now + 5_000
    ) {
      return null;
    }
    if (parsed.state !== "starting" && parsed.state !== "unreachable") {
      return null;
    }
    // Discard stale wake attempts so a brand-new visit starts fresh.
    if (parsed.state === "starting" && now - parsed.startedAt >= MAX_WAIT_MS) {
      window.localStorage.removeItem(WAKE_STATE_STORAGE_KEY);
      return null;
    }
    return {
      startedAt: parsed.startedAt,
      state: parsed.state,
      failedAt:
        typeof parsed.failedAt === "number" && Number.isFinite(parsed.failedAt)
          ? parsed.failedAt
          : null,
    };
  } catch {
    return null;
  }
}

function writeStoredWakeState(wakeState: StoredWakeState): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(WAKE_STATE_STORAGE_KEY, JSON.stringify(wakeState));
  } catch {
    // Ignore storage quota or privacy mode errors.
  }
}

function clearStoredWakeState(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(WAKE_STATE_STORAGE_KEY);
  } catch {
    // Ignore storage quota or privacy mode errors.
  }
}

const initialStoredWake = readActiveStoredWakeState();
const initialStarting = initialStoredWake?.state === "starting" ? initialStoredWake : null;

let snapshot: ServerStatusSnapshot = {
  state: initialStarting ? "starting" : "unknown",
  justRecovered: false,
  initialReady: false,
  startedAt: initialStarting?.startedAt ?? null,
  lastHealthyAt: readStoredLastHealthyAt(),
  failedAt: null,
  attempt: 0,
  dismissed: false,
  pendingLoginUrl: null,
  isLocalHost: IS_LOCAL_HOST,
  healthUrl: HEALTH_URL,
  likelyBlocked: false,
};

const listeners = new Set<() => void>();
let activeLoop: Promise<boolean> | null = null;
let loopActive = false;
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

function markUnreachable(
  token: number,
  startedAt: number,
  options: { broadcast?: boolean; failedAt?: number } = {},
): void {
  if (token !== loopToken) return;
  const broadcast = options.broadcast ?? true;
  const effectiveStartedAt = snapshot.startedAt ?? startedAt;
  const failedAt = options.failedAt ?? Date.now();
  clearTimers();
  loopToken += 1;
  if (activeAbortController) {
    activeAbortController.abort();
    activeAbortController = null;
  }
  activeLoop = null;
  loopActive = false;
  activeCheckStartedAt = null;
  if (broadcast) {
    writeStoredWakeState({
      startedAt: effectiveStartedAt,
      state: "unreachable",
      failedAt,
    });
  }
  emit({
    state: "unreachable",
    failedAt,
    dismissed: false,
    startedAt: effectiveStartedAt,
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

export function markServerHealthy(
  options: { broadcast?: boolean; timestamp?: number } = {},
): void {
  const broadcast = options.broadcast ?? true;
  const now = options.timestamp ?? Date.now();
  if (broadcast) {
    writeStoredLastHealthyAt(now);
    clearStoredWakeState();
  }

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
  loopActive = false;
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
    likelyBlocked: false,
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
  sharedStartedAt?: number;
  freshTimer?: boolean;
} = {}): Promise<boolean> {
  if (typeof window === "undefined") {
    return Promise.resolve(false);
  }

  if (loopActive || activeLoop) {
    if (
      activeCheckStartedAt !== null &&
      Date.now() - activeCheckStartedAt >= MAX_WAIT_MS
    ) {
      markUnreachable(loopToken, activeCheckStartedAt);
      return Promise.resolve(false);
    }
    if (
      typeof options.sharedStartedAt === "number" &&
      activeCheckStartedAt !== null &&
      options.sharedStartedAt < activeCheckStartedAt
    ) {
      activeCheckStartedAt = options.sharedStartedAt;
      if (deadlineTimer !== null) {
        clearTimeout(deadlineTimer);
      }
      const remaining = Math.max(0, MAX_WAIT_MS - (Date.now() - options.sharedStartedAt));
      const tokenSnapshot = loopToken;
      deadlineTimer = setTimeout(() => {
        markUnreachable(tokenSnapshot, options.sharedStartedAt!);
      }, remaining);
      emit({ startedAt: options.sharedStartedAt });
    }
    if (options.showImmediately && snapshot.state !== "starting") {
      clearTimers();
      const startedAt = snapshot.startedAt ?? activeCheckStartedAt ?? Date.now();
      writeStoredWakeState({ startedAt, state: "starting", failedAt: null });
      emit({
        state: "starting",
        startedAt,
        failedAt: null,
        dismissed: false,
      });
    }
    return activeLoop ?? Promise.resolve(false);
  }

  if (!options.force && snapshot.state === "ready" && !isServerLikelySleeping()) {
    return Promise.resolve(true);
  }

  clearRecoveredTimer();
  clearTimers();

  loopActive = true;
  const currentToken = ++loopToken;
  const controller = new AbortController();
  activeAbortController = controller;
  const now = Date.now();
  const storedWake = options.freshTimer ? null : readActiveStoredWakeState(now);
  const sharedStart =
    options.sharedStartedAt ??
    (storedWake?.state === "starting" ? storedWake.startedAt : undefined);
  const checkStartedAt =
    typeof sharedStart === "number" && now - sharedStart < MAX_WAIT_MS
      ? sharedStart
      : now;
  const adoptingSharedTimer = checkStartedAt < now;
  activeCheckStartedAt = checkStartedAt;
  const isInitialBoot = !snapshot.initialReady;
  const graceMs =
    options.showImmediately || isInitialBoot || adoptingSharedTimer
      ? 0
      : isServerLikelySleeping(now)
        ? COLD_START_GRACE_MS
        : WARM_CHECK_GRACE_MS;

  if (graceMs === 0) {
    if (options.sharedStartedAt === undefined) {
      writeStoredWakeState({
        startedAt: checkStartedAt,
        state: "starting",
        failedAt: null,
      });
    }
    emit({
      state: "starting",
      startedAt: checkStartedAt,
      failedAt: null,
      attempt: 0,
      justRecovered: false,
      dismissed: false,
      likelyBlocked: false,
    });
  } else {
    emit({
      justRecovered: false,
      dismissed: false,
      failedAt: null,
      likelyBlocked: false,
      startedAt: snapshot.state === "starting" ? snapshot.startedAt : null,
    });
    graceTimer = setTimeout(() => {
      graceTimer = null;
      if (currentToken !== loopToken) return;
      const startedAt = snapshot.startedAt ?? checkStartedAt;
      writeStoredWakeState({ startedAt, state: "starting", failedAt: null });
      emit({
        state: "starting",
        startedAt,
        dismissed: false,
      });
    }, graceMs);
  }

  // Hard deadline guarantees the wake screen can never spin forever even if a
  // browser throttles background timers or a request hangs.
  const initialRemainingMs = Math.max(0, MAX_WAIT_MS - (Date.now() - checkStartedAt));
  deadlineTimer = setTimeout(() => {
    markUnreachable(currentToken, checkStartedAt);
  }, initialRemainingMs);

  const loop = (async (): Promise<boolean> => {
    let attempt = 0;
    let delayMs = RETRY_BASE_DELAY_MS;
    let useDirectUrl = HEALTH_URL === DIRECT_HEALTH_CHECK_URL;
    let fastFailures = 0;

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

      const targetUrl = useDirectUrl ? DIRECT_HEALTH_CHECK_URL : HEALTH_URL;
      const attemptStartedAt = Date.now();
      let failedInstantly = false;
      const { signal, cleanup } = createAttemptSignal(
        controller.signal,
        Math.min(HEALTH_REQUEST_TIMEOUT_MS, remainingMs),
      );
      try {
        const res = await fetch(targetUrl, {
          method: "GET",
          cache: "no-store",
          signal,
        });
        cleanup();
        if (currentToken !== loopToken) return false;
        const contentType = res.headers.get("content-type") ?? "";
        const isJsonHealth = res.ok && contentType.includes("application/json");
        if (isJsonHealth) {
          markServerHealthy();
          return true;
        }
        
        if (!useDirectUrl && (res.status === 404 || (res.ok && !contentType.includes("application/json")))) {
          useDirectUrl = true;
          emit({ healthUrl: DIRECT_HEALTH_CHECK_URL });
          continue;
        }
        fastFailures = 0;
      } catch {
        cleanup();
        if (currentToken !== loopToken) return false;
        failedInstantly = Date.now() - attemptStartedAt < FAST_FAIL_MS;
      }

      if (failedInstantly) {
        fastFailures += 1;
        if (
          !IS_LOCAL_HOST &&
          fastFailures >= BLOCKED_FAILURE_THRESHOLD &&
          (typeof navigator === "undefined" || navigator.onLine !== false) &&
          !snapshot.likelyBlocked
        ) {
          emit({ likelyBlocked: true });
        }
      } else {
        fastFailures = 0;
        if (snapshot.likelyBlocked) emit({ likelyBlocked: false });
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
        const startedAt = snapshot.startedAt ?? checkStartedAt;
        writeStoredWakeState({ startedAt, state: "starting", failedAt: null });
        emit({
          state: "starting",
          startedAt,
          attempt,
          dismissed: false,
        });
      }

      const nextDelay = failedInstantly ? BLOCKED_RETRY_DELAY_MS : delayMs;
      await wait(nextDelay, controller.signal);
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

  const syncFromOtherTab = (event: StorageEvent) => {
    if (event.key === LAST_HEALTHY_STORAGE_KEY && event.newValue) {
      const timestamp = Number(event.newValue);
      if (!Number.isFinite(timestamp) || timestamp <= 0) return;
      if (snapshot.state === "ready" && snapshot.initialReady) {
        snapshot = { ...snapshot, lastHealthyAt: timestamp };
        return;
      }
      markServerHealthy({ broadcast: false, timestamp });
      return;
    }

    if (event.key === WAKE_STATE_STORAGE_KEY && event.newValue) {
      const incoming = readActiveStoredWakeState();
      if (!incoming) return;
      if (incoming.state === "starting") {
        if (snapshot.state === "unreachable" || !activeLoop) {
          void checkServerHealth({
            force: true,
            showImmediately: true,
            sharedStartedAt: incoming.startedAt,
          });
        } else if (
          activeCheckStartedAt === null ||
          incoming.startedAt < activeCheckStartedAt
        ) {
          activeCheckStartedAt = incoming.startedAt;
          if (deadlineTimer !== null) clearTimeout(deadlineTimer);
          const remaining = Math.max(0, MAX_WAIT_MS - (Date.now() - incoming.startedAt));
          const tokenSnapshot = loopToken;
          deadlineTimer = setTimeout(() => {
            markUnreachable(tokenSnapshot, incoming.startedAt);
          }, remaining);
          emit({
            state: "starting",
            startedAt: incoming.startedAt,
            failedAt: null,
            dismissed: false,
          });
        }
      } else if (incoming.state === "unreachable") {
        if (snapshot.state !== "ready") {
          markUnreachable(loopToken, incoming.startedAt, {
            broadcast: false,
            failedAt: incoming.failedAt ?? Date.now(),
          });
        }
      }
    }
  };

  document.addEventListener("visibilitychange", checkOnResume);
  window.addEventListener("focus", checkOnResume);
  window.addEventListener("storage", syncFromOtherTab);

  return () => {
    document.removeEventListener("visibilitychange", checkOnResume);
    window.removeEventListener("focus", checkOnResume);
    window.removeEventListener("storage", syncFromOtherTab);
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
