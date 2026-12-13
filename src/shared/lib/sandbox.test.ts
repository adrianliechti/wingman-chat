import { describe, expect, it } from "vitest";
import {
  getArtifactLinkPath,
  normalizeArtifactPath,
  resolveSandboxFile,
  runtimeArtifactKey,
  workspacePath,
} from "./sandbox";

describe("normalizeArtifactPath", () => {
  it("normalizes sandbox prefixes and dot segments", () => {
    expect(normalizeArtifactPath("/home/user/./reports//result.csv")).toBe("/reports/result.csv");
  });

  it("rejects parent traversal and null bytes", () => {
    expect(normalizeArtifactPath("/reports/../secret.txt")).toBeUndefined();
    expect(normalizeArtifactPath("/bad\0name.txt")).toBeUndefined();
  });
});

describe("workspace paths", () => {
  it.each([
    "data/x.csv",
    "/data/x.csv",
    "/home/user/data/x.csv",
    "/home/pyodide/data/x.csv",
    "//home/./user//data/x.csv",
  ])("maps %s to the same file and round-trips its storage key", (name) => {
    expect(normalizeArtifactPath(name)).toBe("/data/x.csv");
    expect(workspacePath(name)).toBe("/home/user/data/x.csv");
    expect(runtimeArtifactKey(workspacePath(name))).toBe("/data/x.csv");
  });

  it("keeps the workspace root, scratch and other roots distinct", () => {
    expect(normalizeArtifactPath("/home/user")).toBe("/");
    expect(workspacePath("/")).toBe("/home/user");
    expect(runtimeArtifactKey("/tmp/file")).toBeUndefined();
    expect(runtimeArtifactKey("/home/user-other/file")).toBeUndefined();
    expect(runtimeArtifactKey("/home/user/tmp/file")).toBe("/tmp/file");
    expect(() => runtimeArtifactKey("/home/user/home/user/file")).toThrow();
    expect(getArtifactLinkPath("/home/user/reports/file.txt#details")).toBe("/reports/file.txt");
    expect(getArtifactLinkPath("/data/x.csv")).toBeNull();
  });

  it.each([
    [" //./home//user/reports/./Q3 sales.pdf/ ", "/home/user/reports/Q3 sales.pdf"],
    ["sandbox://home//user/reports/Q3 sales.pdf#page=2", "/home/user/reports/Q3 sales.pdf"],
    ["artifact:/home/pyodide/reports/Q3 sales.pdf?preview=true", "/home/user/reports/Q3 sales.pdf"],
    ["/reports/Q3 #sales?.pdf", "/home/user/reports/Q3 #sales?.pdf"],
    ["/home/user-archive/Q3 sales.pdf", "/home/user/home/user-archive/Q3 sales.pdf"],
    ["/home/pyodide/out.wav", "/home/user/out.wav"],
    ["/tmp/out.wav", "/tmp/out.wav"],
    ["tmp/out.wav", "/home/user/tmp/out.wav"],
    ["sandbox:/tmp/out.wav", "/home/user/tmp/out.wav"],
    ["artifact:/tmp/out.wav", "/home/user/tmp/out.wav"],
  ])("resolves %s consistently for reads and writes", (input, expected) => {
    expect(resolveSandboxFile(input)).toBe(expected);
  });

  it("resolves relative helper paths against the runtime working directory", () => {
    expect(resolveSandboxFile("../data/scan.pdf", "/home/user/scripts")).toBe("/home/user/data/scan.pdf");
    expect(resolveSandboxFile("out.wav", "/tmp")).toBe("/tmp/out.wav");
    expect(resolveSandboxFile("/nested/out.wav", "/home/user/scripts")).toBe("/home/user/nested/out.wav");
    expect(resolveSandboxFile(" /home/user/data/scan.pdf ", "/tmp")).toBe("/home/user/data/scan.pdf");
  });

  it.each([
    "",
    "  ",
    "/",
    "//home//user/.",
    "/home/user/",
    "/home/pyodide",
    "/tmp",
    "sandbox:/",
    "artifact:/one/../two",
    "/bad\0name",
    "/home/user/../../out",
    "/tmp/../out",
    "../../out",
  ])("rejects invalid file references and traversal %j", (input) => expect(() => resolveSandboxFile(input)).toThrow());
});
