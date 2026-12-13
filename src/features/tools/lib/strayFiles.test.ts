// @vitest-environment node
import { loadPyodide, type PyodideInterface } from "pyodide";
import { beforeAll, describe, expect, it } from "vitest";
import { clearStrayEntries, isStrayRoot, rootEntries, rootName } from "./strayFiles";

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
  const read = (path: string) => pyodide.FS.readFile(path, { encoding: "utf8" }) as string;
  const exists = (path: string) => pyodide.FS.analyzePath(path).exists;

  beforeAll(async () => {
    pyodide = await loadPyodide();
    pyodide.FS.mkdirTree("/home/user/docs");
    pyodide.FS.chdir("/home/user");
  }, 60_000);

  it("moves files written at bare artifact paths into the workspace", () => {
    pyodide.FS.writeFile("/home/user/docs/a.md", "before");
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
    clearStrayEntries(pyodide.FS, before, true);

    expect(read("/home/user/charts/2026/revenue.csv")).toBe("region,total");
    expect(read("/home/user/summary.txt")).toBe("top");
    expect(read("/home/user/docs/a.md")).toBe("after");
    expect(exists("/home/user/tmp")).toBe(false);
    expect(exists("/charts")).toBe(false);
    expect(exists("/summary.txt")).toBe(false);
    expect(exists("/docs")).toBe(false);
    expect(rootEntries(pyodide.FS)).toEqual(new Set([...before, "tmp"]));
  });

  it("discards them after a failed run", () => {
    const before = rootEntries(pyodide.FS);
    pyodide.runPython(`open("/lost.txt", "w").write("x")`);
    clearStrayEntries(pyodide.FS, before, false);

    expect(exists("/lost.txt")).toBe(false);
    expect(exists("/home/user/lost.txt")).toBe(false);
  });

  it("keeps a workspace folder when a stray file has its name", () => {
    pyodide.FS.mkdirTree("/home/user/reports");
    pyodide.FS.writeFile("/home/user/reports/q1.txt", "kept");
    const before = rootEntries(pyodide.FS);
    pyodide.runPython(`open("/reports", "w").write("clash")`);
    clearStrayEntries(pyodide.FS, before, true);

    expect(read("/home/user/reports/q1.txt")).toBe("kept");
    expect(exists("/reports")).toBe(false);
  });
});
