// @vitest-environment node
import type { PyodideInterface } from "pyodide";
import { beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_CODE_EXECUTION_LIMITS } from "./executionLimits";
import { createSnapshot, isStrayRoot, mountFiles, rootName } from "./runtimeFiles";
import { clearStrayEntries, loadPythonRuntime, resetPythonFiles, rootEntries } from "./pythonFiles";

describe("stray root entries", () => {
  it("names the first path segment", () => {
    expect(rootName("/docs/a.md")).toBe("docs");
    expect(rootName("/summary.txt")).toBe("summary.txt");
    expect(rootName("/")).toBe("");
  });

  it("treats only names the runtime did not have as the script's", () => {
    const before = new Set(["home", "lib", "dev"]);
    expect(isStrayRoot("charts", before)).toBe(true);
    expect(isStrayRoot("lib", before)).toBe(false);
    expect(isStrayRoot("tmp", before)).toBe(false);
    expect(isStrayRoot("", before)).toBe(false);
  });
});

// The interpreter keeps one Emscripten filesystem for the whole session, so the
// rules are checked against the real thing rather than a stand-in.
describe("stray files in the Python filesystem", () => {
  let pyodide: PyodideInterface;
  const snapshot = () => createSnapshot(mountFiles({}, DEFAULT_CODE_EXECUTION_LIMITS), DEFAULT_CODE_EXECUTION_LIMITS);
  const exists = (path: string) => pyodide.FS.analyzePath(path).exists;

  beforeAll(async () => {
    pyodide = await loadPythonRuntime();
  }, 60_000);

  it("starts in the workspace home, removes scratch files and resets changed environment variables", () => {
    expect(pyodide.runPython("import os; (os.getcwd(), os.environ['HOME']) == ('/home/user', '/home/user')")).toBe(
      true,
    );
    pyodide.runPython("os.environ['HOME'] = '/tmp'; os.chdir('/tmp'); open('scratch', 'w').close()");
    resetPythonFiles(pyodide, mountFiles({}, DEFAULT_CODE_EXECUTION_LIMITS));
    expect(exists("/tmp/scratch")).toBe(false);
    expect(pyodide.runPython("os.environ['HOME'] == os.getcwd() == '/home/user'")).toBe(true);
  });

  it("collects new outputs without writing back to the mount", () => {
    const before = rootEntries(pyodide.FS);
    pyodide.runPython(`
import os
os.makedirs("/charts/2026", exist_ok=True)
open("/charts/2026/revenue.csv", "w").write("region,total")
open("/summary.txt", "w").write("top")
os.makedirs("/docs", exist_ok=True)
open("/docs/a.md", "w").write("after")
open("/tmp/work.txt", "w").write("scratch")
`);
    const result = snapshot();
    clearStrayEntries(pyodide.FS, before, result.recover);
    const { files, output } = result.finish("");
    expect(output).toContain("Recovered output");

    expect(files["/charts/2026/revenue.csv"].content).toBe("region,total");
    expect(files["/summary.txt"].content).toBe("top");
    expect(files["/docs/a.md"].content).toBe("after");
    expect(exists("/home/user/docs/a.md")).toBe(false);
    expect(exists("/home/user/tmp")).toBe(false);
    expect(exists("/charts")).toBe(false);
    expect(exists("/summary.txt")).toBe(false);
    expect(exists("/docs")).toBe(false);
    expect(rootEntries(pyodide.FS)).toEqual(new Set([...before, "tmp"]));
  });

  it("discards them after a failed run", () => {
    const before = rootEntries(pyodide.FS);
    pyodide.runPython(`open("/lost.txt", "w").write("x")`);
    clearStrayEntries(pyodide.FS, before);

    expect(exists("/lost.txt")).toBe(false);
    expect(exists("/home/user/lost.txt")).toBe(false);
  });

  it("rejects a stray file that would replace a workspace folder", () => {
    pyodide.FS.mkdirTree("/home/user/reports");
    pyodide.FS.writeFile("/home/user/reports/q1.txt", "kept");
    const before = rootEntries(pyodide.FS);
    pyodide.runPython(`open("/reports", "w").write("clash")`);
    const result = snapshot();
    result.add("/home/user/reports/q1.txt", 4, () => pyodide.FS.readFile("/home/user/reports/q1.txt"));
    clearStrayEntries(pyodide.FS, before, result.recover);
    expect(() => result.finish("")).toThrow(/file at \/reports/);
    expect(exists("/reports")).toBe(false);
  });
});
