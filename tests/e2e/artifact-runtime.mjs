/**
 * Runs execute_script calls for model-driven tests with the production
 * runtimes where Node can host them: the virtual shell is the application's
 * own runBash, Python is the bundled Pyodide distribution, and failures carry
 * the application's hints. A script therefore sees the workspace exactly as it
 * does in the browser: mounted under /home/user, nothing to read at bare
 * artifact paths, changes committed only when the run succeeds.
 *
 * JavaScript is a small stand-in (vfs, console and llm) because the worker
 * runtime needs browser globals. Helpers other than llm are not provided.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { loadPyodide } from "pyodide";

const HOME = "/home/user";
const PYODIDE_DIR = path.resolve("public/pyodide");

const RESET_HOME = `
import os, shutil
for _name in os.listdir("${HOME}"):
    _path = os.path.join("${HOME}", _name)
    if os.path.isdir(_path) and not os.path.islink(_path):
        shutil.rmtree(_path)
    else:
        os.remove(_path)
os.chdir("${HOME}")
`;

const PYTHON_HELPERS = `
async def llm(prompt, system=None, model=None, effort=None):
    return await _bench_llm(str(prompt), "" if system is None else str(system))
`;

const CLOSE_FIGURES = `
import sys
if "matplotlib.pyplot" in sys.modules:
    sys.modules["matplotlib.pyplot"].close("all")
`;

/**
 * @param load Loads an application module, such as the harness's Vite SSR loader.
 * @returns execute(args, workspace, llm), where llm answers the helper: (prompt, system) => text.
 */
export async function createArtifactRuntime({ load }) {
  const [bash, hints, languages, traceback, protocol, content, types, stray] = await Promise.all([
    load("/src/features/tools/lib/bashRuntime.ts"),
    load("/src/features/tools/lib/executionHints.ts"),
    load("/src/features/tools/lib/scriptLanguage.ts"),
    load("/src/features/tools/lib/pythonTraceback.ts"),
    load("/src/features/tools/lib/interpreterProtocol.ts"),
    load("/src/shared/lib/fileContent.ts"),
    load("/src/shared/lib/fileTypes.ts"),
    load("/src/features/tools/lib/strayFiles.ts"),
  ]);
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

  /** The stored form of a file the script left behind: text when it decodes, a data URL otherwise. */
  const stored = (artifactPath, bytes, original) => {
    let contentType = original?.contentType ?? types.inferContentTypeFromPath(artifactPath);
    if (types.isTextContentType(contentType)) {
      try {
        return { content: decoder.decode(bytes), contentType };
      } catch {
        contentType = "application/octet-stream";
      }
    }
    contentType ??= "application/octet-stream";
    return { content: content.bytesToDataUrl(bytes, contentType), contentType };
  };

  let python;
  let rewriteAsyncEntrypoints;
  const loadPython = () =>
    (python ??= (async () => {
      const [version] = await fs.readdir(PYODIDE_DIR);
      const pyodide = await loadPyodide({ indexURL: `${path.join(PYODIDE_DIR, version)}/` });
      pyodide.FS.mkdirTree(HOME);
      pyodide.runPython("import os; os.environ.setdefault('MPLBACKEND', 'Agg')");
      await pyodide.runPythonAsync(await fs.readFile("src/features/tools/lib/asyncioShim.py", "utf8"));
      rewriteAsyncEntrypoints = pyodide.globals.get("_wingman_rewrite_async");
      return pyodide;
    })());

  // One interpreter serves every run, as one worker does in the application.
  let pythonQueue = Promise.resolve();
  const runPython = (request) => {
    const run = pythonQueue.then(() => runPythonNow(request));
    pythonQueue = run.catch(() => {});
    return run;
  };

  async function runPythonNow(request) {
    const pyodide = await loadPython();
    const lines = [];
    pyodide.setStdout({ batched: (line) => lines.push(line) });
    pyodide.setStderr({ batched: (line) => lines.push(line) });
    pyodide.runPython(RESET_HOME);
    for (const [artifactPath, file] of Object.entries(request.files)) {
      const fsPath = `${HOME}${artifactPath}`;
      pyodide.FS.mkdirTree(path.posix.dirname(fsPath));
      pyodide.FS.writeFile(fsPath, content.dataUrlToBytes(file.content)?.bytes ?? encoder.encode(file.content));
    }

    const rootBefore = stray.rootEntries(pyodide.FS);
    const globals = pyodide.toPy({});
    try {
      let code = request.code.replace(/^﻿/, "");
      try {
        code = rewriteAsyncEntrypoints(code);
      } catch {
        // Run the original, as the application does.
      }
      await pyodide.loadPackagesFromImports(code, { messageCallback: () => {}, errorCallback: () => {} });
      globals.set("_bench_llm", request.llm);
      pyodide.runPython(PYTHON_HELPERS, { globals });
      const argv = [request.path ? `${HOME}${request.path}` : "", ...(request.args ?? [])];
      pyodide.runPython(`import sys; sys.argv = ${JSON.stringify(argv)}`, { globals });
      if (request.path) globals.set("__file__", `${HOME}${request.path}`);
      await pyodide.runPythonAsync(code, { globals, filename: "<exec>" });
      stray.clearStrayEntries(pyodide.FS, rootBefore, true);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { success: false, output: lines.join("\n"), error: traceback.formatPythonTraceback(message) };
    } finally {
      stray.clearStrayEntries(pyodide.FS, rootBefore, false);
      pyodide.runPython(CLOSE_FIGURES);
      globals.destroy();
    }

    const files = {};
    const walk = (directory) => {
      for (const name of pyodide.FS.readdir(directory)) {
        if (name === "." || name === "..") continue;
        const fsPath = `${directory}/${name}`;
        const mode = pyodide.FS.stat(fsPath).mode;
        if (pyodide.FS.isDir(mode)) walk(fsPath);
        else if (pyodide.FS.isFile(mode)) {
          const artifactPath = fsPath.slice(HOME.length);
          files[artifactPath] = stored(artifactPath, pyodide.FS.readFile(fsPath), request.files[artifactPath]);
        }
      }
    };
    walk(HOME);
    return { success: true, output: lines.join("\n"), files };
  }

  async function runJavaScript(request) {
    const files = structuredClone(request.files);
    const lines = [];
    const print = (...values) =>
      lines.push(values.map((value) => (typeof value === "string" ? value : JSON.stringify(value))).join(" "));
    const read = (file) => {
      if (!(file in files)) throw new Error(`ENOENT: file not found: ${file}`);
      return files[file].content;
    };
    const vfs = {
      read: async (file) => read(file),
      readJSON: async (file) => JSON.parse(read(file)),
      write: async (file, value, contentType) => {
        files[file] = { content: String(value), contentType: contentType ?? types.inferContentTypeFromPath(file) };
      },
      writeJSON: async (file, value) => {
        files[file] = { content: JSON.stringify(value, null, 2), contentType: "application/json" };
      },
      list: async () => Object.keys(files),
      exists: async (file) => file in files,
      remove: async (file) => delete files[file],
    };
    try {
      const AsyncFunction = (async () => {}).constructor;
      const value = await new AsyncFunction("vfs", "console", "llm", request.code)(
        vfs,
        { log: print, info: print, warn: print, error: print },
        (prompt, options) => request.llm(String(prompt), options?.system ?? ""),
      );
      if (value !== undefined) print(value);
      return { success: true, output: lines.join("\n"), files };
    } catch (error) {
      return { success: false, output: lines.join("\n"), error: String(error?.stack ?? error).split("\n    at ")[0] };
    }
  }

  const runners = { python: runPython, javascript: runJavaScript, bash: (request) => bash.runBash(request) };

  /**
   * Mirrors the application's workspace transaction. `outcome` is "rejected"
   * when the call never selected a script, "failed" when the script stopped
   * with an error, and "ok" when its changes were committed.
   */
  return async function execute(args, workspace, llm) {
    const inline = typeof args.code === "string" ? args.code : "";
    const hasCode = inline.trim().length > 0;
    const scriptPath = hasCode || typeof args.path !== "string" ? undefined : args.path;
    if (!hasCode && !scriptPath) {
      return {
        outcome: "rejected",
        text: "No executable input received. Pass nonempty code with language, or path to an existing artifact or selected-skill script. path selects a script, not a working directory.",
      };
    }

    const files = {};
    for (const entry of await workspace.list()) {
      files[entry.path] = { content: (await workspace.read(entry.path)).content, contentType: entry.contentType };
    }
    if (scriptPath && !files[scriptPath]) {
      return { outcome: "rejected", text: `Error executing code: file not found: ${scriptPath}` };
    }
    const code = hasCode ? inline : files[scriptPath].content;

    let language;
    try {
      language = languages.resolveScriptLanguage(args.language, scriptPath, code);
    } catch (error) {
      return { outcome: "rejected", text: `Code execution failed: ${error.message}` };
    }

    const scriptArgs = Array.isArray(args.args) ? args.args.map(String) : undefined;
    const result = await runners[language]({ code, path: scriptPath, args: scriptArgs, files, llm });
    if (!result.success) {
      const error = hints.withExecutionHints(result.error || "Unknown error", { language, files: Object.keys(files) });
      const output = (result.output ?? "").trim();
      const text = `Error executing code: ${error}`;
      return { outcome: "failed", language, text: output ? `Output before the failure:\n${output}\n\n${text}` : text };
    }

    for (const [file, next] of Object.entries(result.files ?? {})) {
      if (files[file]?.content !== next.content) await workspace.source.write(file, next.content, next.contentType);
    }
    for (const file of Object.keys(files)) {
      if (!(file in (result.files ?? {}))) await workspace.source.remove(file);
    }
    return { outcome: "ok", language, text: result.output?.trim() ? result.output : protocol.NO_OUTPUT_MESSAGE };
  };
}
