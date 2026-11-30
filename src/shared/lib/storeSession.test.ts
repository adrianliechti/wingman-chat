import { beforeEach, expect, it, vi } from "vitest";
import type { KeystoreState } from "./keystore";

const state = { keystore: { accountId: "account", generation: 1 } } as unknown as KeystoreState;
const rotated = { keystore: { accountId: "account", generation: 2 } } as unknown as KeystoreState;
const dek = new Uint8Array(32);

const mocks = vi.hoisted(() => ({
  chatCreate: vi.fn(),
  fileCreate: vi.fn(),
  unlockWithPin: vi.fn(),
  loadKeystore: vi.fn(),
  rememberBackup: vi.fn(),
}));

vi.mock("@/shared/config", () => ({ getConfig: () => ({ store: true }) }));
vi.mock("./storeClient", () => ({
  fetchMe: vi.fn(async () => ({ id: "user" })),
  setBackupGeneration: vi.fn(),
  setDirectUploads: vi.fn(),
}));
vi.mock("./backupReset", () => ({
  assertWorkspaceOwner: vi.fn(async () => {}),
  completePendingBackupReset: vi.fn(async () => {}),
  prepareBackupAccount: vi.fn(async () => true),
  recordBackupAccount: vi.fn(async () => {}),
}));
vi.mock("./backupLifecycle", () => ({
  invalidateBackupSessions: vi.fn(),
  isBackupSessionCurrent: () => true,
  withBackupStorage: (fn: () => Promise<unknown>) => fn(),
}));
vi.mock("./chatBackupActivity", () => ({ onChatBackupReady: () => () => {} }));
vi.mock("./notify", () => ({ notify: { error: vi.fn() } }));
vi.mock("./persistence", () => ({
  flushPersistence: vi.fn(async () => {}),
  withPersistenceLock: (_name: string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock("./rememberedBackup", () => ({
  forgetBackup: vi.fn(async () => {}),
  loadRememberedBackup: vi.fn(async () => null),
  rememberBackup: mocks.rememberBackup,
}));
vi.mock("./keystore", () => ({
  loadKeystore: mocks.loadKeystore,
  unlockWithPin: mocks.unlockWithPin,
  prepareSetup: vi.fn(),
  isPasskeyProtected: () => false,
}));
vi.mock("./chatSync", () => ({ ChatSync: { create: mocks.chatCreate } }));
vi.mock("./fileSync", () => ({ FileSync: { create: mocks.fileCreate } }));

const engines = () => {
  const chat = { pull: vi.fn(async () => []), flushPending: vi.fn(async () => {}) };
  const files = { start: vi.fn(), stop: vi.fn(), flushDirty: vi.fn(async () => {}), fullSync: vi.fn() };
  mocks.chatCreate.mockResolvedValue(chat);
  mocks.fileCreate.mockResolvedValue(files);
  return { chat, files };
};

async function lockedSession() {
  vi.resetModules();
  const session = await import("./storeSession");
  await session.initSession();
  expect(session.getSession().status).toBe("locked");
  return session;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("document", { addEventListener: vi.fn(), removeEventListener: vi.fn(), visibilityState: "visible" });
  mocks.loadKeystore.mockResolvedValue(state);
  mocks.unlockWithPin.mockResolvedValue(dek);
  mocks.rememberBackup.mockResolvedValue(undefined);
});

it("restores with the PIN and starts both sync engines", async () => {
  const { chat, files } = engines();
  const session = await lockedSession();

  await session.unlock("123456");

  expect(session.getSession()).toMatchObject({ status: "ready", userId: "user", remembered: true });
  expect(mocks.unlockWithPin).toHaveBeenCalledWith(state, "123456");
  expect(files.start).toHaveBeenCalled();
  await vi.waitFor(() => expect(chat.pull).toHaveBeenCalled());
});

it("stays locked without creating engines when the PIN is wrong", async () => {
  engines();
  mocks.unlockWithPin.mockRejectedValue(new Error("Wrong PIN"));
  const session = await lockedSession();

  await expect(session.unlock("000000")).rejects.toThrow("Wrong PIN");

  expect(session.getSession()).toMatchObject({ status: "locked", keystore: state });
  expect(mocks.chatCreate).not.toHaveBeenCalled();
});

it("returns to locked with the latest keystore when local restore fails, then succeeds on retry", async () => {
  engines();
  mocks.chatCreate.mockRejectedValueOnce(new DOMException("The file changed", "NotReadableError"));
  mocks.loadKeystore.mockResolvedValueOnce(state).mockResolvedValue(rotated);
  const session = await lockedSession();

  await expect(session.unlock("123456")).rejects.toThrow("The file changed");
  expect(session.getSession()).toMatchObject({ status: "locked", keystore: rotated });

  await session.unlock("123456");
  expect(session.getSession()).toMatchObject({ status: "ready", keystore: rotated });
  expect(mocks.unlockWithPin).toHaveBeenLastCalledWith(rotated, "123456");
});

it("rejects unlocking a session that is not locked", async () => {
  engines();
  const session = await lockedSession();
  await session.unlock("123456");

  await expect(session.unlock("123456")).rejects.toThrow("session is not locked");
});
