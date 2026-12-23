// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { usePersistentCollection } from "./usePersistentCollection";
import { usePersistedState } from "./usePersistedState";
import { publishStorageChanges } from "../lib/storageChanges";
import { MemoryOpfs } from "../lib/test-support/memoryOpfs";
import { writeJson } from "../lib/opfs-core";
import { flushPersistence } from "../lib/persistence";

interface Item {
  id: string;
  title: string;
}
let disk: Item[] = [];
const storage = {
  load: vi.fn(async () => disk),
  store: vi.fn(async (_item: Item) => {}),
  remove: vi.fn(async () => {}),
  update: vi.fn(async (id: string, edit: (item: Item) => Item) => {
    const current = disk.find((item) => item.id === id);
    return current && edit(current);
  }),
};
let collection!: ReturnType<typeof usePersistentCollection<Item>>;
let profile!: ReturnType<typeof usePersistedState<{ name: string }>>;
let root: Root;
const memory = new MemoryOpfs();
function Fixture({ profileKey = "profile.json" }: { profileKey?: string }) {
  collection = usePersistentCollection(storage, "projects");
  profile = usePersistedState({ key: profileKey, defaultValue: { name: "" }, debounceMs: 60_000 });
  return null;
}
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("navigator", { storage: { getDirectory: async () => memory.root } });
  memory.reset();
  disk = [{ id: "old", title: "initial" }];
  storage.load.mockImplementation(async () => disk);
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Fixture />));
});
afterEach(async () => {
  await act(async () => {
    await profile.flush();
    await collection.flush("old");
    root.unmount();
  });
  vi.unstubAllGlobals();
});

it("refreshes mounted collections and profile after a restore, including deletions", async () => {
  disk = [{ id: "new", title: "restored" }];
  await writeJson("profile.json", { name: "Restored profile" });
  await act(async () => publishStorageChanges(["projects/index.json", "profile.json"]));
  expect(collection.items).toEqual(disk);
  expect(profile.value.name).toBe("Restored profile");
  disk = [];
  await act(async () => publishStorageChanges(["projects/new/project.json"]));
  expect(collection.items).toEqual([]);
});

it("preserves unsaved local edits during a restore", async () => {
  await act(async () => {
    collection.update("old", (item) => ({ ...item, title: "unsaved" }));
    profile.setValue({ name: "Unsaved profile" });
    disk = [
      { id: "old", title: "remote" },
      { id: "new", title: "restored" },
    ];
    await writeJson("profile.json", { name: "Remote profile" });
    publishStorageChanges(["projects/index.json", "profile.json"]);
  });
  expect(collection.items).toContainEqual({ id: "old", title: "unsaved" });
  expect(collection.items).toContainEqual({ id: "new", title: "restored" });
  expect(profile.value.name).toBe("Unsaved profile");
});

it("preserves an edit made while the refresh read is in flight", async () => {
  let resolve!: (items: Item[]) => void;
  storage.load.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  await act(async () => publishStorageChanges(["projects/index.json"]));
  await act(async () => {
    collection.update("old", (item) => ({ ...item, title: "during restore" }));
    await collection.flush("old");
    resolve([{ id: "old", title: "remote" }]);
  });
  expect(collection.items).toEqual([{ id: "old", title: "during restore" }]);
});

it("stores a newly created item with an edit queued before the first write", async () => {
  await act(async () => {
    const creating = collection.create({ id: "new", title: "new" });
    collection.update("new", (item) => ({ ...item, title: "edited" }));
    expect(await creating).toEqual({ id: "new", title: "edited" });
  });

  expect(storage.store).toHaveBeenCalledWith({ id: "new", title: "edited" });
  expect(collection.items).toContainEqual({ id: "new", title: "edited" });
});

it("rebases a queued settings change on the saved data when the initial read recovers", async () => {
  const path = "recovering-profile.json";
  memory.put(path, '{"name":"Saved"}');
  memory.beforeRead = async (file) => {
    if (file === path) throw new DOMException("Storage unavailable", "InvalidStateError");
  };
  await act(async () => root.render(<Fixture profileKey={path} />));
  expect(profile.isLoaded).toBe(false);
  await act(async () => {
    profile.setValue(({ name }) => ({ name: `${name} edited` }));
    await expect(flushPersistence()).rejects.toThrow("Could not finish saving changes");
  });

  memory.beforeRead = undefined;
  await act(async () => flushPersistence());
  expect(profile.value.name).toBe("Saved edited");
  expect(await memory.files.get(path)!.text()).toBe('{"name":"Saved edited"}');
});
