/** Workers expose absolute POSIX paths. Snapshots and OPFS use keys relative to this mount, with a leading slash. */
export const SANDBOX_HOME = "/home/user";
export const SANDBOX_TMP = "/tmp";

const HOMES = [SANDBOX_HOME, "/home/pyodide"];
const ARTIFACT_LINK_SCHEME = /^(sandbox|artifact):/i;

function within(path: string, directory: string): boolean {
  return path === directory || path.startsWith(`${directory}/`);
}

/** Accept legacy mount spellings at the boundary. Never resolve traversal in stored keys. */
export function normalizeArtifactPath(path: string | undefined): string | undefined {
  const value = path?.trim();
  if (!value || value.includes("\0")) return undefined;
  const parts = value.split("/").filter((part) => part && part !== ".");
  if (parts.includes("..")) return undefined;
  const absolute = `/${parts.join("/")}`;
  const home = HOMES.find((root) => within(absolute, root));
  if (!home) return absolute;
  const key = absolute.slice(home.length) || "/";
  // An ambiguous nested mount would lose another prefix on the next normalization.
  return HOMES.some((root) => within(key, root)) ? undefined : key;
}

/** Public path for a workspace entry, including script filenames and file-tool results. */
export function workspacePath(path: string): string {
  const key = normalizeArtifactPath(path);
  if (!key) throw new Error(`Invalid artifact path: ${path}`);
  return key === "/" ? SANDBOX_HOME : `${SANDBOX_HOME}${key}`;
}

/** Only files inside the mount are part of the committed snapshot. */
export function runtimeArtifactKey(path: string): string | undefined {
  if (!path.startsWith(`${SANDBOX_HOME}/`)) return undefined;
  const key = path.slice(SANDBOX_HOME.length);
  if (key === "/" || normalizeArtifactPath(key) !== key) throw new Error(`Invalid workspace filename: ${path}`);
  return key;
}

export function getArtifactLinkPath(url: string): string | null {
  if (!url || !(ARTIFACT_LINK_SCHEME.test(url) || HOMES.some((home) => url.startsWith(`${home}/`)))) return null;
  const candidate = url.replace(ARTIFACT_LINK_SCHEME, "").split(/[?#]/, 1)[0];
  const normalized = normalizeArtifactPath(candidate);
  return normalized && normalized !== "/" ? normalized : null;
}

/**
 * Shared by the JavaScript VFS, local fetch and file-backed helpers. A path
 * always resolves to the same location for reads and writes. An explicit
 * artifact:/tmp/x names a workspace file even though /tmp/x is scratch.
 */
export function resolveSandboxPath(path: string, cwd = SANDBOX_HOME): string {
  const value = typeof path === "string" ? path.trim() : "";
  if (!value || value.includes("\0")) throw new Error("Expected a nonempty file path");
  if (ARTIFACT_LINK_SCHEME.test(value)) {
    const key = getArtifactLinkPath(value);
    if (!key) throw new Error(`Expected an artifact file path: ${value}`);
    return workspacePath(key);
  }

  const absolute = value.startsWith("/");
  const parts = (absolute ? value : `${cwd}/${value}`).split("/").filter((part) => part && part !== ".");
  const joined = `/${parts.join("/")}`;
  const root = [SANDBOX_TMP, ...HOMES].find((dir) => within(joined, dir));
  // Older scripts passed storage keys such as /reports/q1.csv to helpers.
  if (!root && absolute && joined !== "/") return workspacePath(joined);
  if (root) {
    const relative: string[] = [];
    for (const part of joined.slice(root.length + 1).split("/")) {
      if (part === "..") {
        if (!relative.length) throw new Error(`Path escapes ${root}: ${value}`);
        relative.pop();
      } else if (part) relative.push(part);
    }
    const mount = root === SANDBOX_TMP ? SANDBOX_TMP : SANDBOX_HOME;
    if (!relative.length) return mount;
    const resolved = `${mount}/${relative.join("/")}`;
    if (mount === SANDBOX_HOME) runtimeArtifactKey(resolved);
    return resolved;
  }
  throw new Error(`Expected a path under ${SANDBOX_HOME} or ${SANDBOX_TMP}: ${value}`);
}

export function resolveSandboxFile(path: string, cwd = SANDBOX_HOME): string {
  const resolved = resolveSandboxPath(path, cwd);
  if (resolved === SANDBOX_HOME || resolved === SANDBOX_TMP) throw new Error(`Expected a file path: ${path}`);
  return resolved;
}
