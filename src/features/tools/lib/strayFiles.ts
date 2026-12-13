import { SANDBOX_HOME } from "@/shared/lib/sandbox";

/**
 * Artifact paths such as /report/out.csv name workspace files in every other
 * tool, so scripts write them that way too. In a runtime the workspace is
 * mounted under /home/user, which puts such a file at the root of the runtime's
 * own tree: the script succeeds and the file vanishes with the run. These
 * helpers move what a script left at the root into the mount instead.
 */

/** Scratch space by convention: scripts put temporary files there on purpose. */
const SCRATCH = "tmp";

/** First path segment: "docs" for /docs/a.md. */
export function rootName(path: string): string {
  return path.split("/", 2)[1] ?? "";
}

/** Whether a root entry belongs to the script rather than to the runtime that existed before it ran. */
export function isStrayRoot(name: string, before: ReadonlySet<string>): boolean {
  return name !== "" && name !== SCRATCH && !before.has(name);
}

/** The slice of Emscripten's FS this needs; Pyodide's `FS` satisfies it. */
export interface RootFileSystem {
  readdir(path: string): string[];
  lstat(path: string): { mode: number };
  isDir(mode: number): boolean;
  isFile(mode: number): boolean;
  readFile(path: string): Uint8Array;
  writeFile(path: string, data: Uint8Array): void;
  mkdirTree(path: string): void;
  unlink(path: string): void;
  rmdir(path: string): void;
}

const children = (fs: RootFileSystem, path: string) => fs.readdir(path).filter((name) => name !== "." && name !== "..");

/** Names at the root, taken before a script runs. */
export function rootEntries(fs: RootFileSystem): Set<string> {
  return new Set(children(fs, "/"));
}

/**
 * Remove what a script added at the root of a long-lived filesystem. With
 * `adopt`, its files first move to the same path in the workspace, replacing a
 * file already there; without it they are discarded, as a failed run's changes are.
 */
export function clearStrayEntries(fs: RootFileSystem, before: ReadonlySet<string>, adopt: boolean): void {
  const sweep = (path: string) => {
    const mode = fs.lstat(path).mode;
    if (fs.isDir(mode)) {
      for (const name of children(fs, path)) sweep(`${path}/${name}`);
      fs.rmdir(path);
      return;
    }
    if (adopt && fs.isFile(mode)) {
      const target = `${SANDBOX_HOME}${path}`;
      try {
        fs.mkdirTree(target.slice(0, target.lastIndexOf("/")));
        fs.writeFile(target, fs.readFile(path));
      } catch {
        // A workspace file or folder of the other kind holds the name; it stays.
      }
    }
    fs.unlink(path);
  };
  for (const name of children(fs, "/")) {
    if (isStrayRoot(name, before)) sweep(`/${name}`);
  }
}
