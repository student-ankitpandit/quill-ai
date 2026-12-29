import { useEffect, useState } from "react";
import { QuillMark } from "@/components/QuillMark";
import {
  checkServerHealth,
  skipInitialServerGate,
  useServerStatus,
} from "@/lib/serverStatus";
import "./ServerWakeScreen.css";

interface ServerWakeScreenProps {
  theme?: "light" | "dark";
  onComplete: () => void;
}

function formatElapsed(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

function getStageText(elapsedSeconds: number, isUnreachable: boolean, isReady: boolean): string {
  if (isReady) return "Connected — loading Quill…";
  if (isUnreachable) return "Still waiting for a response from the server.";
  if (elapsedSeconds < 8) return "Checking server status…";
  if (elapsedSeconds < 25) return "Starting Render service…";
  if (elapsedSeconds < 50) return "Almost there — connecting services…";
  return "Finishing startup — just a moment longer…";
}

function calculateProgress(elapsedSeconds: number, isReady: boolean, isUnreachable: boolean): number {
  if (isReady) return 100;
  if (isUnreachable) return 96;
  // Smooth asymptotic progression matched to Render's ~1 minute boot time.
  // Reaches ~90% around 60s and never hits 100% until /health confirms readiness.
  const raw = 6 + 90 * (1 - Math.exp(-elapsedSeconds / 22));
  return Math.min(95, Math.round(raw * 10) / 10);
}

export function ServerWakeScreen({
  theme = "light",
  onComplete,
}: ServerWakeScreenProps) {
  const status = useServerStatus();
  const [mountTime] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());
  const [leaving, setLeaving] = useState(false);

  const isReady = status.initialReady && status.state === "ready";
  const isSkipped = status.initialReady && status.state !== "ready";
  const isUnreachable = !status.initialReady && status.state === "unreachable";

  useEffect(() => {
    if (status.initialReady || isUnreachable) return;
    if (status.state === "unknown") {
      void checkServerHealth({ showImmediately: true });
    }
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [status.initialReady, status.state, isUnreachable]);

  useEffect(() => {
    if (!status.initialReady) return;
    if (isSkipped) {
      onComplete();
      return;
    }
    setLeaving(true);
    const timer = setTimeout(onComplete, 280);
    return () => clearTimeout(timer);
  }, [status.initialReady, isSkipped, onComplete]);

  const startedAt = status.startedAt ?? mountTime;
  const effectiveNow = isUnreachable ? (status.failedAt ?? now) : now;
  const elapsedSeconds = Math.max(0, Math.floor((effectiveNow - startedAt) / 1_000));
  const progress = calculateProgress(elapsedSeconds, isReady, isUnreachable);
  const stageText = getStageText(elapsedSeconds, isUnreachable, isReady);
  const visualState = isReady
    ? "ready"
    : isUnreachable
      ? "unreachable"
      : "starting";

  return (
    <div
      className="server-wake-screen"
      data-theme={theme}
      data-state={visualState}
      data-leaving={leaving}
      role="status"
      aria-live="polite"
    >
      <div className="server-wake-glow" aria-hidden="true" />
      <section className="server-wake-card">
        <div className="server-wake-brand">
          <span className="server-wake-mark" aria-hidden="true">
            <QuillMark size={21} />
          </span>
          <span className="server-wake-wordmark">quill</span>
        </div>

        <h1 className="server-wake-title">
          {isReady
            ? "Server is ready"
            : isUnreachable
              ? status.isLocalHost
                ? "Local backend isn’t responding"
                : "Server is taking longer than expected"
              : "Server is starting…"}
        </h1>
        <p className="server-wake-description">
          {isReady
            ? "Connected to Quill. Opening the app now."
            : isUnreachable
              ? status.isLocalHost
                ? `Could not reach ${status.healthUrl}. Start the backend server locally and retry.`
                : status.likelyBlocked
                  ? "Your browser or an extension (such as Brave Shields, an ad blocker, or Requestly) appears to be blocking the health check. Disable it for this site or continue anyway."
                  : "The backend hasn’t responded yet. It may still be waking up on Render or temporarily unavailable."
              : status.likelyBlocked
                ? "Your browser or an extension (such as Brave Shields, an ad blocker, or Requestly) may be blocking the server status check. You can continue while we keep checking."
                : "Hosted on Render’s free tier — it usually takes about a minute to start after inactivity. This page will open automatically once ready."}
        </p>

        <div className="server-wake-progress-wrap"> 
          <div
            className="server-wake-track"
            role="progressbar"
            aria-label="Server startup progress"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(progress)}
          >
            <div
              className="server-wake-fill"
              style={{ width: `${progress}%` }}
            />
          </div>

          <div className="server-wake-meta">
            <span className="server-wake-stage">{stageText}</span>
            <span className="server-wake-time">{formatElapsed(elapsedSeconds)}</span>
          </div>
        </div>

        {!isReady && !isUnreachable && !status.likelyBlocked && (
          <p className="server-wake-note">
            Free-tier servers sleep after ~15 min of inactivity.
          </p>
        )}

        {(isUnreachable || status.likelyBlocked) && (
          <div className="server-wake-actions">
            {isUnreachable && (
              <button
                type="button"
                className="server-wake-btn server-wake-btn-primary"
                onClick={() => void checkServerHealth({ force: true, showImmediately: true, freshTimer: true })}
              >
                Retry
              </button>
            )}
            <button
              type="button"
              className={`server-wake-btn${!isUnreachable ? " server-wake-btn-primary" : ""}`}
              onClick={skipInitialServerGate}
            >
              Continue anyway
            </button>
          </div>
        )}
      </section>
    </div>
  );
}
