import { useEffect, useState } from "react";
import { AlertCircle, CheckCircle2, Loader2, X } from "lucide-react";
import {
  cancelPendingLogin,
  checkServerHealth,
  dismissServerBanner,
  proceedPendingLoginNow,
  useServerStatus,
} from "@/lib/serverStatus";
import "./ServerStatusBanner.css";

interface ServerStatusBannerProps {
  theme?: "light" | "dark";
}

export function ServerStatusBanner({ theme = "dark" }: ServerStatusBannerProps) {
  const status = useServerStatus();
  const [now, setNow] = useState(() => Date.now());

  const waitingForLogin = Boolean(status.pendingLoginUrl);
  const isStarting =
    status.state === "starting" ||
    (waitingForLogin && status.state === "unknown");
  const isUnreachable = status.state === "unreachable";
  const isRecovered = status.state === "ready" && status.justRecovered;

  const visible =
    isRecovered ||
    waitingForLogin ||
    ((isStarting || isUnreachable) && !status.dismissed);

  useEffect(() => {
    if (!isStarting) return;
    setNow(Date.now());
    const interval = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(interval);
  }, [isStarting]);

  if (!visible) return null;

  const bannerState = isRecovered
    ? "ready"
    : isUnreachable
      ? "unreachable"
      : "starting";

  const elapsedSeconds =
    isStarting && status.startedAt
      ? Math.max(0, Math.floor((now - status.startedAt) / 1_000))
      : null;

  let title = "Server is starting…";
  let detail =
    "Our free-tier server spins down after inactivity and usually takes about a minute to start.";

  if (isRecovered) {
    title = "Server is ready";
    detail = "Connected. You can continue using Quill.";
  } else if (isUnreachable) {
    title = "Server is taking longer than expected";
    detail =
      "It may still be starting up or temporarily unavailable. Try again in a moment.";
  } else if (waitingForLogin) {
    title = "Server is starting…";
    detail =
      "We’ll redirect you to GitHub sign-in as soon as the server is ready (usually about a minute).";
  }

  return (
    <div
      className="server-status-banner"
      data-theme={theme}
      data-state={bannerState}
      role="status"
      aria-live="polite"
    >
      <div className="server-status-indicator" aria-hidden="true">
        {bannerState === "ready" && <CheckCircle2 size={17} />}
        {bannerState === "unreachable" && <AlertCircle size={17} />}
        {bannerState === "starting" && (
          <Loader2 size={17} className="server-status-spinner" />
        )}
      </div>

      <div className="server-status-body">
        <div className="server-status-title-row">
          <p className="server-status-title">{title}</p>
          {elapsedSeconds !== null && elapsedSeconds > 0 && (
            <span className="server-status-elapsed">{elapsedSeconds}s</span>
          )}
        </div>
        <p className="server-status-detail">{detail}</p>

        {(isUnreachable || waitingForLogin) && (
          <div className="server-status-actions">
            {isUnreachable && (
              <button
                type="button"
                className="server-status-btn server-status-btn-primary"
                onClick={() => void checkServerHealth({ force: true, showImmediately: true, freshTimer: true })}
              >
                Retry
              </button>
            )}
            {waitingForLogin && (
              <>
                <button
                  type="button"
                  className="server-status-btn"
                  onClick={proceedPendingLoginNow}
                >
                  Open anyway
                </button>
                <button
                  type="button"
                  className="server-status-btn"
                  onClick={cancelPendingLogin}
                >
                  Cancel
                </button>
              </>
            )}
          </div>
        )}
      </div>

      {!waitingForLogin && (
        <button
          type="button"
          className="server-status-dismiss"
          aria-label="Dismiss server status notice"
          onClick={dismissServerBanner}
        >
          <X size={15} />
        </button>
      )}
    </div>
  );
}
