import { useEffect, useState } from "react";
import { Cloud, CloudAlert, CloudCheck, CloudOff, CloudSync, CloudUpload } from "lucide-react";
import { needsAttention, type SyncHealth, useSyncStatus } from "../hooks/useSyncStatus";
import { describeSyncProgress } from "@/shared/lib/syncProgress";

interface SyncIndicatorProps {
  /** Open the settings drawer at Backup. */
  onClick?: () => void;
}

const BUSY_DELAY_MS = 1_500;

/** Keep showing the last settled state (null before the first) while connecting or syncing briefly. */
function useSettledHealth(health: SyncHealth): { health: SyncHealth | null; busy: boolean } {
  const busy = health === "connecting" || health === "syncing";
  const [settled, setSettled] = useState<SyncHealth | null>(busy ? null : health);
  const [showBusy, setShowBusy] = useState(false);
  if (!busy && settled !== health) setSettled(health);
  useEffect(() => {
    if (!busy) return;
    const timer = setTimeout(() => setShowBusy(true), BUSY_DELAY_MS);
    return () => {
      clearTimeout(timer);
      setShowBusy(false);
    };
  }, [busy]);
  return busy && !showBusy ? { health: settled, busy: false } : { health, busy };
}

function describe(health: SyncHealth, pendingCount: number): string {
  switch (health) {
    case "connecting":
      return "Connecting to sync server…";
    case "setup":
      return "Backup is off — click to turn on";
    case "locked":
      return "Backup locked — unlock in Backup";
    case "error":
      return "Sync error — click for details";
    case "syncing":
      return "Syncing…";
    case "pending":
      return `${pendingCount} change${pendingCount === 1 ? "" : "s"} waiting to sync`;
    default:
      return "All changes synced";
  }
}

/** Small always-visible cloud status in the top bar. Hidden when the
 *  deployment has no sync server. */
export function SyncIndicator({ onClick }: SyncIndicatorProps) {
  const { health: liveHealth, pendingCount, progress } = useSyncStatus();
  const { health, busy } = useSettledHealth(liveHealth);

  if (health === "disabled") return null;

  const attention = health !== null && needsAttention(health);
  const description =
    health === null
      ? "Checking backup…"
      : busy && progress.length
        ? progress.map((item) => describeSyncProgress(item, item.unit)).join("; ")
        : describe(health, pendingCount);

  return (
    <button
      type="button"
      onClick={onClick}
      title={description}
      aria-label={description}
      className={`p-2 rounded transition-all duration-150 ease-out ${
        attention
          ? "text-amber-600 dark:text-amber-500 hover:text-amber-700 dark:hover:text-amber-400"
          : "text-neutral-600 dark:text-neutral-400 hover:text-neutral-800 dark:hover:text-neutral-200"
      }`}
    >
      {health === null ? (
        <Cloud size={20} aria-hidden="true" className="shrink-0" />
      ) : (
        <BackupStatusIcon health={health} />
      )}
    </button>
  );
}

export function BackupStatusIcon({ health, size = 20 }: { health: SyncHealth; size?: number }) {
  const attention = needsAttention(health);
  const syncing = health === "syncing" || health === "connecting";
  if (health === "setup") {
    return <CloudOff size={size} aria-hidden="true" className="shrink-0 text-neutral-500 dark:text-neutral-400" />;
  }

  const Icon = attention ? CloudAlert : syncing ? CloudSync : health === "pending" ? CloudUpload : CloudCheck;

  return (
    <Icon
      size={size}
      aria-hidden="true"
      className={`shrink-0 ${attention ? "translate-y-[3px] text-amber-600 dark:text-amber-500" : "text-neutral-600 dark:text-neutral-400"} ${!attention && syncing ? "backup-cloud-sync" : ""}`}
    />
  );
}
