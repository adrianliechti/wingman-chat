/** OPFS test double with staged writes: bytes become visible only at close. */
export class MemoryOpfs {
  readonly files = new Map<string, Blob>();
  readonly directories = new Set<string>([""]);
  beforeWrite?: (path: string, blob: Blob) => Promise<void>;
  beforeRead?: (path: string) => Promise<void>;
  /** Runs before a File snapshot's bytes are read, after getFile() returned it. */
  beforeSnapshotRead?: (path: string) => Promise<void>;
  aborted: string[] = [];
  closed: string[] = [];
  /** Give each write a later lastModified instead of the fixed default. */
  tickMtimes = false;
  private readonly mtimes = new Map<string, number>();
  private readonly versions = new Map<string, number>();
  private clock = 1000;

  readonly root = this.directory("");

  reset() {
    for (const path of this.files.keys()) this.bump(path);
    this.files.clear();
    this.directories.clear();
    this.directories.add("");
    this.beforeWrite = undefined;
    this.beforeRead = undefined;
    this.beforeSnapshotRead = undefined;
    this.aborted = [];
    this.closed = [];
    this.tickMtimes = false;
    this.mtimes.clear();
    this.clock = 1000;
  }

  put(path: string, content: string | Blob) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) this.directories.add(parts.slice(0, i).join("/"));
    this.files.set(path, typeof content === "string" ? new Blob([content]) : content);
    this.bump(path);
    if (this.tickMtimes) this.mtimes.set(path, ++this.clock);
  }

  private bump(path: string) {
    this.versions.set(path, (this.versions.get(path) ?? 0) + 1);
  }

  /** Like OPFS, a File from getFile() becomes unreadable once its source file changes. */
  private snapshot(path: string, blob: Blob): File {
    const version = this.versions.get(path);
    const check = async () => {
      await this.beforeSnapshotRead?.(path);
      if (this.versions.get(path) !== version)
        throw new DOMException(
          "The requested file could not be read, typically due to permission problems that have occurred after a reference to a file was acquired.",
          "NotReadableError",
        );
    };
    const guard = <T extends Blob>(target: T): T => {
      const text = target.text.bind(target);
      const arrayBuffer = target.arrayBuffer.bind(target);
      const slice = target.slice.bind(target);
      return Object.assign(target, {
        text: async () => (await check(), text()),
        arrayBuffer: async () => (await check(), arrayBuffer()),
        slice: (...args: Parameters<Blob["slice"]>) => guard(slice(...args)),
      });
    };
    // OPFS does not retain the MIME type supplied when writing a Blob.
    return guard(new File([blob], path.split("/").at(-1)!, { lastModified: this.mtimes.get(path) ?? 1000 }));
  }

  private directory(path: string): FileSystemDirectoryHandle {
    const child = (name: string) => {
      if (!name || name === "." || name === ".." || /[\\/]/.test(name)) throw new TypeError("Invalid name");
      return path ? `${path}/${name}` : name;
    };
    const entries = () => this.entries(path);
    return {
      kind: "directory",
      name: path.split("/").at(-1) ?? "",
      getDirectoryHandle: async (name: string, options?: { create?: boolean }) => {
        const full = child(name);
        if (this.files.has(full)) throw new DOMException("Not a directory", "TypeMismatchError");
        if (!this.directories.has(full)) {
          if (!options?.create) throw new DOMException("Missing directory", "NotFoundError");
          this.directories.add(full);
        }
        return this.directory(full);
      },
      getFileHandle: async (name: string, options?: { create?: boolean }) => {
        const full = child(name);
        if (this.directories.has(full)) throw new DOMException("Not a file", "TypeMismatchError");
        if (!this.files.has(full)) {
          if (!options?.create) throw new DOMException("Missing file", "NotFoundError");
          this.put(full, "");
        }
        return this.file(full);
      },
      removeEntry: async (name: string, options?: { recursive?: boolean }) => {
        const full = child(name);
        if (this.files.delete(full)) return this.bump(full);
        if (!this.directories.has(full)) throw new DOMException("Missing entry", "NotFoundError");
        const descendants = [...this.files.keys(), ...this.directories].filter((key) => key.startsWith(`${full}/`));
        if (descendants.length && !options?.recursive) throw new DOMException("Not empty", "InvalidModificationError");
        for (const key of descendants) {
          if (this.files.delete(key)) this.bump(key);
          this.directories.delete(key);
        }
        this.directories.delete(full);
      },
      entries,
      keys: async function* () {
        for await (const [name] of entries()) yield name;
      },
    } as unknown as FileSystemDirectoryHandle;
  }

  private async *entries(path: string) {
    const prefix = path ? `${path}/` : "";
    for (const full of [...this.directories, ...this.files.keys()]) {
      if (full === path || !full.startsWith(prefix) || full.slice(prefix.length).includes("/")) continue;
      yield [full.slice(prefix.length), this.files.has(full) ? this.file(full) : this.directory(full)];
    }
  }

  private file(path: string): FileSystemFileHandle {
    return {
      kind: "file",
      name: path.split("/").at(-1),
      getFile: async () => {
        await this.beforeRead?.(path);
        const blob = this.files.get(path);
        if (!blob) throw new DOMException("Missing file", "NotFoundError");
        return this.snapshot(path, blob);
      },
      createWritable: async (options?: { keepExistingData?: boolean }) => {
        let staged = options?.keepExistingData ? this.files.get(path)! : new Blob();
        let offset = 0;
        return {
          seek: async (position: number) => {
            offset = position;
          },
          write: async (blob: Blob) => {
            staged = new Blob([staged.slice(0, offset), blob, staged.slice(offset + blob.size)]);
            offset += blob.size;
            await this.beforeWrite?.(path, blob);
          },
          close: async () => {
            this.closed.push(path);
            this.put(path, staged);
          },
          abort: async () => {
            this.aborted.push(path);
          },
        };
      },
    } as unknown as FileSystemFileHandle;
  }
}
