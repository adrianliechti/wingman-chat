import {
  ChevronDown,
  CloudOff,
  Download,
  EllipsisVertical,
  LoaderCircle,
  Lock,
  MessageSquare,
  MessageSquareWarning,
  Power,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import * as storeSession from "@/shared/lib/storeSession";
import { PIN_MAX_LENGTH, PIN_MIN_LENGTH } from "@/shared/lib/keystore";
import { supportsPasskeys } from "@/shared/lib/passkey";
import { notify } from "@/shared/lib/notify";
import { confirm } from "@/shared/lib/confirm";
import { adoptLocalWorkspace, requestBackupReset } from "@/shared/lib/backupReset";
import { BACKUP_RESET_KEY, REOPEN_BACKUP_SETTINGS_KEY } from "@/shared/lib/backupLifecycle";
import { type SyncHealth, useSyncStatus } from "../hooks/useSyncStatus";
import { describeSyncProgress } from "@/shared/lib/syncProgress";
import { BackupSetup, type BackupSetupStep } from "./BackupSetup";
import { BackupRecoveryMethods } from "./BackupRecoveryMethods";
import { BackupStatusIcon } from "./SyncIndicator";
import { PinForm } from "./PinForm";
import { hasLocalChat } from "@/shared/lib/localChats";
import { DropdownMenu, DropdownMenuItem, MenuButton } from "@/shared/ui/DropdownMenu";

import { getBackupSize } from "@/shared/lib/storeClient";
import { formatBytes } from "@/shared/lib/utils";

const ACTIVE_BACKUP_DESCRIPTIONS = {
  error: "Changes are saved on this device. Try syncing again.",
  pending: "Changes are saved here and will back up when connected.",
};

const BACKUP_HEALTH_TITLES: Partial<Record<SyncHealth, string>> = {
  synced: "Everything looks fine",
  syncing: "Syncing your backup",
  pending: "Waiting to back up",
  error: "Backup needs attention",
};

interface FailedChatActions {
  title: (chatId: string) => string | undefined;
  open: (chatId: string) => void;
  remove: (chatId: string) => void;
}

interface SyncSectionProps {
  showHeading?: boolean;
  renderHeader?: (actions: ReactNode) => ReactNode;
  children?: ReactNode;
  dangerActions?: ReactNode;
  dangerDisabled?: boolean;
  failedChatActions?: FailedChatActions;
}

export function SyncSection({
  children,
  dangerActions,
  dangerDisabled = false,
  showHeading = true,
  renderHeader,
  failedChatActions,
}: SyncSectionProps) {
  const {
    session: status,
    health: syncHealth,
    pendingCount,
    progress,
    lastSyncAt,
    lastError,
    failedChats,
    localOnly,
    pinProtected,
    passkeyProtected,
    remembered,
    ownerMismatch,
  } = useSyncStatus();
  const [backupBytes, setBackupBytes] = useState<number | null>(null);
  useEffect(() => {
    let cancelled = false;
    if (status === "ready") {
      void getBackupSize().then(
        (bytes) => {
          if (!cancelled) setBackupBytes(bytes);
        },
        () => {
          if (!cancelled) setBackupBytes(null);
        },
      );
    } else {
      setBackupBytes(null);
    }
    return () => {
      cancelled = true;
    };
  }, [status, lastSyncAt]);
  const [dangerOpen, setDangerOpen] = useState(false);
  const [hasLocalChats, setHasLocalChats] = useState(true);
  useEffect(() => {
    if (status !== "locked") return;
    let cancelled = false;
    void hasLocalChat()
      .then((hasChats) => {
        if (!cancelled) setHasLocalChats(hasChats);
      })
      .catch(() => {
        /* Keep the unlock wording if local storage cannot be read. */
      });
    return () => {
      cancelled = true;
    };
  }, [status]);
  const recovering = !hasLocalChats && status === "locked";
  const unlockLabel = recovering ? "Restore backup" : "Unlock backup";
  const [syncBusy, setSyncBusy] = useState(false);
  const health = syncBusy && syncHealth !== "error" ? "syncing" : syncHealth;

  // Backup setup and PIN form state
  const [setupStep, setSetupStep] = useState<BackupSetupStep>("intro");
  const setupStartRef = useRef<HTMLButtonElement>(null);
  const [mode, setMode] = useState<"none" | "restore" | "set" | "change" | "confirm">("none");
  const [oldPin, setOldPin] = useState("");
  const [newPin, setNewPin] = useState("");
  const [confirmPin, setConfirmPin] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [startingReset, setStartingReset] = useState(false);
  const [resumingReset] = useState(() => localStorage.getItem(BACKUP_RESET_KEY) !== null);
  const resetting = startingReset || (status === "initializing" && resumingReset);

  async function onResetBackup() {
    if (
      !(await confirm({
        title: "Reset backups?",
        message:
          "Permanently delete all online backup data and reset your PIN/passkey protection and backup settings. Local chats and files stay on this browser. Open tabs will reload and active responses will stop. Backups stay off until you set them up again. This cannot be undone.",
        confirmLabel: "Delete online backup and reset",
        danger: true,
      }))
    )
      return;
    setBusy(true);
    setStartingReset(true);
    setError(null);
    try {
      sessionStorage.setItem(REOPEN_BACKUP_SETTINGS_KEY, "true");
      await requestBackupReset();
    } catch (err) {
      sessionStorage.removeItem(REOPEN_BACKUP_SETTINGS_KEY);
      notify.error("Couldn't reset backups", err);
      setStartingReset(false);
      setBusy(false);
    }
  }

  async function onAdoptWorkspace() {
    if (
      !(await confirm({
        title: "Use this workspace with your account?",
        message:
          "The chats and files in this browser were saved under a different account ID. They stay on this browser and will be backed up to your current account once you turn on backup. Only continue if this data is yours. Open tabs will reload.",
        confirmLabel: "Use with my account",
      }))
    )
      return;
    setBusy(true);
    try {
      await adoptLocalWorkspace();
    } catch (err) {
      notify.error("Couldn't use this workspace", err);
      setBusy(false);
    }
  }

  async function onSyncNow() {
    const startedAt = performance.now();
    setSyncBusy(true);
    try {
      await storeSession.syncNow();
    } catch (err) {
      notify.error("Sync failed", err);
    } finally {
      // Keep fast syncs visible without adding delay to longer syncs.
      const remaining = 1_500 - (performance.now() - startedAt);
      if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
      setSyncBusy(false);
    }
  }

  function resetForm() {
    setMode("none");
    setOldPin("");
    setNewPin("");
    setConfirmPin("");
    setError(null);
    setBusy(false);
  }

  function validatePin(pin: string): string | null {
    if (pin.length < PIN_MIN_LENGTH) return `PIN must be at least ${PIN_MIN_LENGTH} characters`;
    if (pin.length > PIN_MAX_LENGTH) return `PIN must be at most ${PIN_MAX_LENGTH} characters`;
    return null;
  }

  async function onUnlock() {
    setError(null);
    if (!oldPin) return;
    setBusy(true);
    try {
      await storeSession.unlock(oldPin);
      resetForm();
    } catch (err) {
      setError(
        err instanceof Error && err.message
          ? err.message
          : "Couldn’t restore your backup. Check your PIN and try again.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function savePin(save: () => Promise<void>, mismatch: string, failure: string): Promise<boolean> {
    setError(null);
    const invalid = validatePin(newPin);
    if (invalid) return (setError(invalid), false);
    if (newPin !== confirmPin) return (setError(mismatch), false);
    setBusy(true);
    try {
      await save();
      resetForm();
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : failure);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function onSetPin() {
    if (
      (await savePin(() => storeSession.setPin(newPin), "PINs do not match", "Failed to set PIN")) &&
      setupStep === "pin"
    )
      setSetupStep("passkey");
  }

  async function onChangePin() {
    await savePin(() => storeSession.changePin(oldPin, newPin), "New PINs do not match", "Failed to change PIN");
  }

  async function onConfirmPin() {
    setError(null);
    if (!oldPin) return;
    setBusy(true);
    try {
      await storeSession.confirmPin(oldPin);
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : "Couldn’t confirm your PIN. Please try again.");
      setBusy(false);
      return;
    }
    setBusy(false);
    resetForm();
    await onPasskey("set");
  }

  function onAddPasskey() {
    if (storeSession.needsPinToChangeProtection()) {
      setError(null);
      setMode("confirm");
    } else void onPasskey("set");
  }

  async function onPasskey(action: "unlock" | "set") {
    setError(null);
    setBusy(true);
    try {
      if (action === "unlock") await storeSession.unlockPasskey();
      else await storeSession.setPasskey();
      resetForm();
      if (action === "set" && setupStep === "passkey") setSetupStep("intro");
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : "Passkey request didn’t finish. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  const active = status === "ready" && !resetting;
  // Saving the PIN moves the session through locked and ready before the next step is shown.
  const settingUp =
    (setupStep === "pin" && (status === "setup" || busy)) || (status === "ready" && setupStep === "passkey");
  const description = active
    ? health === "error" && failedChats.some((chat) => chat.error === lastError)
      ? `${failedChats.length === 1 ? "A chat" : "Some chats"} can't be backed up. Other changes keep syncing.`
      : health === "error" || health === "pending"
        ? ACTIVE_BACKUP_DESCRIPTIONS[health]
        : ""
    : status === "locked"
      ? recovering
        ? "Restore your online backup to bring your data to this browser."
        : "Backup is off on this browser. Your online copy is kept. Unlock to resume."
      : status === "initializing"
        ? "Checking your backup status. This should only take a moment."
        : "We couldn’t connect to your backup. We’ll retry automatically.";

  const lastSynced = lastSyncAt
    ? `Last synced ${new Date(lastSyncAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`
    : "Not synced yet";
  const syncSummary = `${syncBusy || health === "syncing" ? "Syncing…" : lastSynced}${pendingCount > 0 ? ` · ${pendingCount} pending` : ""}`;

  const backupMenu = active ? (
    <DropdownMenu
      anchor="bottom end"
      trigger={
        <MenuButton
          type="button"
          disabled={busy}
          aria-label="Backup options"
          title="Backup options"
          className="-mr-2 -my-1 shrink-0 rounded-lg p-2 text-neutral-500 transition-colors hover:bg-neutral-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-neutral-500 disabled:opacity-50 dark:text-neutral-400 dark:hover:bg-neutral-800"
        >
          <EllipsisVertical size={18} aria-hidden="true" />
        </MenuButton>
      }
    >
      <DropdownMenuItem
        icon={<Power size={14} aria-hidden="true" />}
        onClick={() => {
          setBusy(true);
          void storeSession
            .stopDeviceSync()
            .catch((error) => notify.error("Couldn't deactivate backup", error))
            .finally(() => setBusy(false));
        }}
      >
        Deactivate backup
      </DropdownMenuItem>
    </DropdownMenu>
  ) : null;

  return (
    <div className="flex flex-1 flex-col gap-4">
      {renderHeader?.(backupMenu)}
      {status !== "disabled" && (
        <section aria-label="Online backup" className="space-y-4">
          {!renderHeader && showHeading && (
            <div className="flex items-center justify-between gap-3">
              <h4 className="text-xs font-medium text-neutral-800 dark:text-neutral-100">Online backup</h4>
              {backupMenu}
            </div>
          )}
          {(resetting || !settingUp) && (
            <BackupStatusRow
              compact={resetting}
              icon={
                resetting ? (
                  <LoaderCircle
                    size={14}
                    aria-hidden="true"
                    className="shrink-0 text-neutral-500 motion-safe:animate-spin dark:text-neutral-400"
                  />
                ) : status === "setup" || status === "locked" ? (
                  <CloudOff size={28} aria-hidden="true" className="shrink-0 text-neutral-500 dark:text-neutral-400" />
                ) : (
                  <BackupStatusIcon health={health} size={28} />
                )
              }
              title={
                resetting
                  ? "Deletion pending"
                  : active
                    ? (BACKUP_HEALTH_TITLES[health] ?? "Checking your backup")
                    : status === "setup" || status === "locked"
                      ? recovering
                        ? "Ready to restore"
                        : "Backup is off"
                      : status === "error"
                        ? "Backup needs attention"
                        : "Checking your backup"
              }
              size={active && backupBytes !== null ? `≈ ${formatBytes(backupBytes)}` : undefined}
              description={
                resetting ? null : status === "setup" ? (
                  "Your data is saved only in this browser. Turn on backup to keep a copy online."
                ) : active ? (
                  <>
                    {progress.length > 0 ? (
                      <span className="block min-h-8 space-y-2" aria-live="polite" aria-atomic="true">
                        {progress.map((item, index) => {
                          const label = describeSyncProgress(item, item.unit);
                          return (
                            <span key={`${item.unit}-${item.direction}-${index}`} className="block">
                              <span className="block tabular-nums">{label}</span>
                              {item.total !== 0 && (
                                <progress
                                  aria-label={label}
                                  max={item.total ?? 1}
                                  value={item.total === null ? undefined : item.completed}
                                  className="mt-1 block h-1.5 w-full max-w-64 overflow-hidden rounded-full accent-neutral-600 grayscale dark:accent-neutral-400"
                                />
                              )}
                            </span>
                          );
                        })}
                      </span>
                    ) : (
                      <span className="block min-h-8">{syncSummary}</span>
                    )}
                    {description && <span className="block">{description}</span>}
                  </>
                ) : (
                  description
                )
              }
              actions={
                <>
                  {!resetting && status === "setup" && setupStep === "intro" && (
                    <button
                      ref={setupStartRef}
                      type="button"
                      disabled={busy}
                      onClick={() => setSetupStep("pin")}
                      className="inline-flex items-center justify-center rounded-lg bg-neutral-900 px-3 py-2 text-xs font-medium text-white transition-colors hover:bg-neutral-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-neutral-500 disabled:opacity-50 dark:bg-neutral-100 dark:text-neutral-900 dark:hover:bg-neutral-300"
                    >
                      Turn on backup
                    </button>
                  )}
                  {active && (
                    <button
                      type="button"
                      onClick={() => void onSyncNow()}
                      disabled={syncBusy}
                      className="inline-flex shrink-0 items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-neutral-300 dark:border-neutral-600 text-neutral-700 dark:text-neutral-300 hover:bg-neutral-100/50 dark:hover:bg-neutral-800/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-neutral-500 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <RefreshCw size={12} aria-hidden="true" className={syncBusy ? "animate-spin" : undefined} />
                      Sync now
                    </button>
                  )}
                  {!resetting && status === "locked" && mode === "none" && (
                    <button
                      type="button"
                      disabled={busy || (passkeyProtected && !supportsPasskeys())}
                      onClick={() => {
                        if (passkeyProtected) void onPasskey("unlock");
                        else {
                          setError(null);
                          setMode("restore");
                        }
                      }}
                      className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-neutral-900 px-3 py-2 text-xs font-medium text-white transition-colors hover:bg-neutral-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-neutral-500 disabled:opacity-50 dark:bg-neutral-100 dark:text-neutral-900 dark:hover:bg-neutral-300"
                    >
                      {recovering ? <Download size={14} aria-hidden="true" /> : <Lock size={14} aria-hidden="true" />}
                      {busy ? (recovering ? "Restoring…" : "Unlocking…") : unlockLabel}
                    </button>
                  )}
                </>
              }
            />
          )}
          {status === "error" && lastError && (
            <p role="alert" className="text-xs text-neutral-600 dark:text-neutral-300">
              {lastError}
            </p>
          )}
          {status === "error" && ownerMismatch && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void onAdoptWorkspace()}
              className="inline-flex items-center justify-center rounded-lg bg-neutral-900 px-3 py-2 text-xs font-medium text-white transition-colors hover:bg-neutral-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-neutral-500 disabled:opacity-50 dark:bg-neutral-100 dark:text-neutral-900 dark:hover:bg-neutral-300"
            >
              {busy ? "Switching…" : "Use with my account"}
            </button>
          )}
          {active && failedChats.length > 0 && (
            <details className="group min-w-0 space-y-2">
              <summary className="grid w-fit cursor-pointer list-none grid-cols-[0.875rem_auto_0.875rem] items-center gap-x-2.5 rounded text-xs font-medium text-neutral-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-neutral-500 dark:text-neutral-100 [&::-webkit-details-marker]:hidden">
                <MessageSquareWarning size={14} aria-hidden="true" className="text-amber-600 dark:text-amber-500" />
                {failedChats.length === 1 ? "1 chat isn't backed up" : `${failedChats.length} chats aren't backed up`}
                <ChevronDown
                  size={14}
                  aria-hidden="true"
                  className="-ml-1.5 -rotate-90 text-neutral-500 transition-transform group-open:rotate-0 dark:text-neutral-400"
                />
              </summary>
              <p className="pl-6 text-[11px] leading-relaxed text-neutral-500 dark:text-neutral-400">
                {failedChats.length === 1 ? "It's" : "They're"} only saved on this device. Open a chat to review it, or
                delete it if you no longer need it.
              </p>
              <ul className="divide-y divide-neutral-200/60 dark:divide-neutral-800/60">
                {failedChats.map(({ id, title: syncedTitle, error }) => {
                  const title = failedChatActions?.title(id) || syncedTitle || "Untitled chat";
                  const reason = error.split(/(?<=\.)\s/)[0].replace(/\.$/, "");
                  return (
                    <li key={id} className="grid grid-cols-[0.875rem_minmax(0,1fr)_auto] items-center gap-x-2.5 py-2">
                      <MessageSquare size={14} aria-hidden="true" className="text-neutral-500 dark:text-neutral-400" />
                      <div className="min-w-0 space-y-0.5">
                        <span className="block truncate text-xs font-medium text-neutral-800 dark:text-neutral-100">
                          {title}
                        </span>
                        <span
                          title={error}
                          className="line-clamp-2 text-[11px] leading-relaxed text-neutral-500 dark:text-neutral-400"
                        >
                          {reason}
                        </span>
                      </div>
                      {failedChatActions && (
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => failedChatActions.open(id)}
                            aria-label={`Open ${title}`}
                            className="rounded-lg border border-neutral-300 px-2.5 py-1.5 text-xs font-medium text-neutral-600 transition-colors hover:bg-neutral-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-neutral-500 dark:border-neutral-600 dark:text-neutral-300 dark:hover:bg-neutral-800"
                          >
                            Open
                          </button>
                          <button
                            type="button"
                            aria-label={`Delete ${title}`}
                            title="Delete chat"
                            onClick={() => {
                              void confirm({
                                title: "Delete chat?",
                                message: `"${title}" isn't backed up. Deleting it removes it from this device permanently.`,
                                confirmLabel: "Delete chat",
                                danger: true,
                              }).then((ok) => {
                                if (ok) failedChatActions.remove(id);
                              });
                            }}
                            className="rounded-lg border border-neutral-300 p-1.5 text-neutral-500 transition-colors hover:border-red-300 hover:bg-red-50/50 hover:text-red-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-neutral-500 dark:border-neutral-600 dark:text-neutral-400 dark:hover:border-red-800 dark:hover:bg-red-950/30 dark:hover:text-red-400"
                          >
                            <Trash2 size={14} aria-hidden="true" />
                          </button>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </details>
          )}
          {active && lastError && !failedChats.some((chat) => chat.error === lastError) && (
            <details className="min-w-0 text-xs text-neutral-500 dark:text-neutral-400">
              <summary className="w-fit cursor-pointer rounded focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-neutral-500">
                Error details
              </summary>
              <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-neutral-100 p-3 text-[11px] dark:bg-neutral-800">
                {lastError}
              </pre>
            </details>
          )}
          {active && localOnly.length > 0 && (
            <details className="min-w-0 text-xs text-neutral-500 dark:text-neutral-400">
              <summary className="w-fit cursor-pointer rounded focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-neutral-500">
                {localOnly.length === 1 ? "1 file" : `${localOnly.length} files`} kept on this device only
              </summary>
              <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-neutral-100 p-3 text-[11px] dark:bg-neutral-800">
                {localOnly.join("\n")}
              </pre>
            </details>
          )}
          {status !== "setup" && (
            <>
              {status === "locked" && pinProtected && passkeyProtected && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setError(null);
                    setMode(mode === "restore" ? "none" : "restore");
                  }}
                  className="rounded text-xs font-medium text-neutral-600 underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-neutral-500 disabled:opacity-50 dark:text-neutral-300"
                >
                  {mode === "restore" ? "Use passkey instead" : "Use PIN instead"}
                </button>
              )}

              {status === "ready" && !remembered && (
                <p className="text-xs leading-relaxed text-neutral-500 dark:text-neutral-400">
                  This device will need to unlock your backup again next visit.
                </p>
              )}
            </>
          )}
          <section
            aria-label="Backup protection"
            className={settingUp ? "space-y-4" : "space-y-3 border-t border-neutral-100 pt-3 dark:border-neutral-800"}
          >
            {!settingUp && (
              <>
                <h4 className="text-xs font-medium text-neutral-800 dark:text-neutral-100">Backup protection</h4>
                <p className="text-[11px] leading-relaxed text-neutral-500 dark:text-neutral-400">
                  Your chats and files are encrypted on your device before they’re backed up. The backup server can’t
                  read them. Use your PIN or passkey to decrypt and restore your backup.
                </p>
              </>
            )}
            {status === "setup" || settingUp ? (
              <BackupSetup
                step={setupStep}
                onStepChange={setSetupStep}
                startRef={setupStartRef}
                busy={busy}
                error={error}
                pin={newPin}
                confirmation={confirmPin}
                onPinChange={setNewPin}
                onConfirmationChange={setConfirmPin}
                onSetPin={onSetPin}
                onSetPasskey={() => onPasskey("set")}
                onReset={resetForm}
              />
            ) : (
              <>
                {status === "ready" && mode === "none" && (
                  <BackupRecoveryMethods
                    pinProtected={pinProtected}
                    passkeyProtected={passkeyProtected}
                    busy={busy}
                    onAddPin={() => {
                      setError(null);
                      setMode("set");
                    }}
                    onAddPasskey={onAddPasskey}
                    onChangePin={() => {
                      setError(null);
                      setMode("change");
                    }}
                  />
                )}

                {/* Unprotected devices get this hint from the recovery methods list. */}
                {passkeyProtected && (status === "ready" || status === "locked") && !supportsPasskeys() && (
                  <p className="text-xs text-neutral-500 dark:text-neutral-400">
                    Passkeys aren’t available in this browser. Try a supported browser or device.
                  </p>
                )}
                {error && mode === "none" && (status !== "locked" || passkeyProtected) && (
                  <p role="alert" className="text-xs text-red-600 dark:text-red-400">
                    {error}
                  </p>
                )}

                {status === "locked" && mode === "restore" && pinProtected && (
                  <PinForm
                    title={unlockLabel}
                    description={
                      recovering ? "Enter your PIN to restore your backup." : "Enter your PIN to unlock automatic sync."
                    }
                    fields={[{ label: "PIN", value: oldPin, setter: setOldPin, current: true }]}
                    error={error}
                    busy={busy}
                    autoFocus
                    onSubmit={onUnlock}
                    onCancel={resetForm}
                    confirmLabel={unlockLabel}
                    busyLabel={recovering ? "Restoring…" : "Unlocking…"}
                  />
                )}

                {status === "ready" && mode === "set" && (
                  <PinForm
                    title="Add recovery PIN"
                    description="Choose a long PIN and keep it somewhere you can access without your passkey. Your passkey will keep working."
                    fields={[
                      { label: "New PIN", value: newPin, setter: setNewPin },
                      { label: "Confirm PIN", value: confirmPin, setter: setConfirmPin },
                    ]}
                    error={error}
                    busy={busy}
                    onSubmit={onSetPin}
                    onCancel={resetForm}
                  />
                )}

                {status === "ready" && mode === "change" && (
                  <PinForm
                    title="Change PIN"
                    fields={[
                      { label: "Current PIN", value: oldPin, setter: setOldPin, current: true },
                      { label: "New PIN", value: newPin, setter: setNewPin },
                      { label: "Confirm new PIN", value: confirmPin, setter: setConfirmPin },
                    ]}
                    error={error}
                    busy={busy}
                    onSubmit={onChangePin}
                    onCancel={resetForm}
                  />
                )}

                {status === "ready" && mode === "confirm" && (
                  <PinForm
                    title="Confirm your PIN"
                    description="This device remembers your backup without keeping your key readable. Enter your PIN to add a passkey."
                    fields={[{ label: "PIN", value: oldPin, setter: setOldPin, current: true }]}
                    error={error}
                    busy={busy}
                    autoFocus
                    onSubmit={onConfirmPin}
                    onCancel={resetForm}
                    confirmLabel="Continue"
                    busyLabel="Checking…"
                  />
                )}
              </>
            )}
          </section>
        </section>
      )}

      {children}

      <section
        aria-labelledby="reset-backup-heading"
        className="mt-auto space-y-3 border-t border-red-200/70 pt-5 dark:border-red-900/40"
      >
        <h4 id="reset-backup-heading">
          <button
            type="button"
            aria-expanded={dangerOpen}
            aria-controls="backup-danger-actions"
            onClick={() => setDangerOpen((open) => !open)}
            className="flex w-full items-center justify-between rounded text-xs font-medium text-red-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-500 dark:text-red-400"
          >
            Danger zone
            <ChevronDown
              size={14}
              aria-hidden="true"
              className={`transition-transform ${dangerOpen ? "rotate-180" : ""}`}
            />
          </button>
        </h4>
        <div id="backup-danger-actions" hidden={!dangerOpen} className="space-y-3">
          <p className="mt-1 text-xs text-neutral-500 dark:text-neutral-400">
            {dangerActions
              ? "These actions permanently remove data and cannot be undone."
              : "Permanently delete your online backup and start over. Local chats and files are kept. Remove passkeys from your password manager separately."}
          </p>
          {dangerActions && status !== "disabled" && (
            <p className="text-xs text-neutral-500 dark:text-neutral-400">
              Resetting your online backup keeps local chats and files. Remove passkeys from your password manager
              separately.
            </p>
          )}
          <fieldset disabled={busy || resetting || syncBusy || dangerDisabled} className="flex flex-wrap gap-2">
            {status !== "disabled" && (
              <button
                type="button"
                disabled={busy || syncBusy || dangerDisabled || status === "initializing"}
                onClick={() => void onResetBackup()}
                className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-red-300 px-3 py-2 text-xs font-medium text-red-600 transition-colors hover:bg-red-50/50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-red-800 dark:text-red-400 dark:hover:bg-red-950/30"
              >
                <Trash2 size={14} aria-hidden="true" />
                {resetting ? "Resetting…" : "Reset online backup"}
              </button>
            )}
            {dangerActions}
          </fieldset>
        </div>
      </section>
    </div>
  );
}

interface BackupStatusRowProps {
  compact?: boolean;
  icon: ReactNode;
  title: string;
  size?: string;
  description: ReactNode;
  actions: ReactNode;
}

function BackupStatusRow({ compact = false, icon, title, size, description, actions }: BackupStatusRowProps) {
  return (
    <div
      className={
        compact
          ? "flex items-center gap-2"
          : "grid grid-cols-[28px_minmax(0,1fr)] items-center gap-x-3 gap-y-3 sm:grid-cols-[28px_minmax(0,1fr)_auto]"
      }
    >
      {icon}
      <div className="min-w-0 space-y-0.5" role="status">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className="text-sm font-medium text-neutral-800 dark:text-neutral-100">{title}</span>
          {size && (
            <span
              className="text-xs text-neutral-500 dark:text-neutral-400"
              title="Approximate online backup size"
              aria-label={`Approximate online backup size: ${size}`}
            >
              {size}
            </span>
          )}
        </div>
        <div className="text-xs leading-relaxed text-neutral-500 dark:text-neutral-400">{description}</div>
      </div>
      <div className="col-start-2 flex flex-wrap items-center gap-2 justify-self-start empty:hidden sm:col-start-3 sm:row-start-1">
        {actions}
      </div>
    </div>
  );
}
