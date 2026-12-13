import { loadPyodide, type PyodideInterface } from "pyodide";
import { SANDBOX_HOME, SANDBOX_TMP } from "@/shared/lib/sandbox";
import type { CodeExecutionLimits } from "./interpreterProtocol";
import { createSnapshot, isStrayRoot, mountFiles } from "./runtimeFiles";

interface RootFileSystem {
  readdir(path: string): string[];
  lstat(path: string): { mode: number; size: number };
  isDir(mode: number): boolean;
  isFile(mode: number): boolean;
  readFile(path: string): Uint8Array;
  unlink(path: string): void;
  rmdir(path: string): void;
}

const children = (fs: RootFileSystem, path: string) => fs.readdir(path).filter((name) => name !== "." && name !== "..");

export function rootEntries(fs: RootFileSystem): Set<string> {
  return new Set(children(fs, "/"));
}

type Collect = (path: string, size: number, read: () => Uint8Array) => void;

function removeTree(fs: RootFileSystem, path: string, collect?: Collect): void {
  const { mode, size } = fs.lstat(path);
  if (fs.isDir(mode)) {
    for (const name of children(fs, path)) removeTree(fs, `${path}/${name}`, collect);
    fs.rmdir(path);
  } else {
    if (fs.isFile(mode)) collect?.(path, size, () => fs.readFile(path));
    fs.unlink(path);
  }
}

function clearDirectory(fs: RootFileSystem, path: string): void {
  for (const name of children(fs, path)) removeTree(fs, `${path}/${name}`);
}

/** Collect new root files directly into the snapshot, without copying over the mount. */
export function clearStrayEntries(fs: RootFileSystem, before: ReadonlySet<string>, collect?: Collect): void {
  for (const name of children(fs, "/")) {
    if (isStrayRoot(name, before)) removeTree(fs, `/${name}`, collect);
  }
}

/** Set HOME at startup so Pyodide creates only the workspace home. Keep library caches in scratch. */
export async function loadPythonRuntime(indexURL?: string) {
  const pyodide = await loadPyodide({
    indexURL,
    env: {
      HOME: SANDBOX_HOME,
      PWD: SANDBOX_HOME,
      MPLBACKEND: "Agg",
      XDG_CACHE_HOME: `${SANDBOX_TMP}/.cache`,
      XDG_CONFIG_HOME: `${SANDBOX_TMP}/.config`,
    },
  });
  pyodide.runPython("import os; _wingman_base_environ = dict(os.environ)", { filename: "<wingman-setup>" });
  return pyodide;
}

/** Reuse Python and its packages, but give each run a fresh workspace and scratch directory. */
export function resetPythonFiles(pyodide: PyodideInterface, mounted: ReturnType<typeof mountFiles>) {
  const fs = pyodide.FS;
  fs.chdir("/");
  for (const dir of [SANDBOX_HOME, SANDBOX_TMP]) {
    fs.mkdirTree(dir);
    if (!fs.isDir(fs.lstat(dir).mode)) throw new Error(`Expected a directory at ${dir}`);
    clearDirectory(fs, dir);
  }
  fs.chdir(SANDBOX_HOME);
  pyodide.runPython("import os; os.environ.clear(); os.environ.update(_wingman_base_environ)", {
    filename: "<wingman-setup>",
  });
  for (const [path, file] of mounted) {
    fs.mkdirTree(path.slice(0, path.lastIndexOf("/")));
    fs.writeFile(path, file.bytes);
  }
}

function collectFiles(fs: RootFileSystem, snapshot: ReturnType<typeof createSnapshot>, dir: string) {
  for (const name of children(fs, dir)) {
    const path = `${dir}/${name}`;
    const { mode, size } = fs.lstat(path);
    if (fs.isDir(mode)) collectFiles(fs, snapshot, path);
    else if (fs.isFile(mode)) snapshot.add(path, size, () => fs.readFile(path));
  }
}

export function collectPythonFiles(
  pyodide: PyodideInterface,
  mounted: ReturnType<typeof mountFiles>,
  limits: Required<CodeExecutionLimits>,
  before: ReadonlySet<string>,
  output: string,
) {
  const snapshot = createSnapshot(mounted, limits);
  if (!pyodide.FS.isDir(pyodide.FS.lstat(SANDBOX_HOME).mode))
    throw new Error(`Expected a directory at ${SANDBOX_HOME}`);
  collectFiles(pyodide.FS, snapshot, SANDBOX_HOME);
  clearStrayEntries(pyodide.FS, before, snapshot.recover);
  return snapshot.finish(output);
}
