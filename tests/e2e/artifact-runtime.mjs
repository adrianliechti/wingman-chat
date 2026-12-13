/**
 * Runs execute_script calls for model-driven tests with the production
 * runtimes where Node can host them: the virtual shell is the application's
 * own runBash, Python is the bundled Pyodide distribution, and failures carry
 * the application's hints. A script therefore sees the workspace exactly as it
 * does in the browser: mounted under /home/user, nothing to read at bare
 * artifact paths, changes committed only when the run succeeds.
 *
 * JavaScript uses the production VFS with a small console and process shim.
 * Helpers other than llm and the script tools (tools.list/tools.call, the Bash
 * tools command) are not provided.
 */
import fs from "node:fs/promises";
import path from "node:path";

const PYODIDE_DIR = path.resolve("public/pyodide");

const PYTHON_HELPERS = `
async def llm(prompt, system=None, model=None, effort=None):
    return await _bench_llm(str(prompt), "" if system is None else str(system))
`;

const CLOSE_FIGURES = `
import sys
if "matplotlib.pyplot" in sys.modules:
    sys.modules["matplotlib.pyplot"].close("all")
`;

/** A script with no callable tools, as an editor Run has. */
const NO_TOOLS = {
  list: async () => [],
  call: async (name) => {
    throw new Error(`Tool "${name}" is unavailable to this script. Use tools.list() for available tools.`);
  },
};

/**
 * @param load Loads an application module, such as the harness's Vite SSR loader.
 * @returns execute(args, workspace, llm, tools), where llm answers the helper: (prompt, system) => text,
 *   and tools is the application's script toolbox ({ list, call }) for this call.
 */
export async function createArtifactRuntime({ load }) {
  const [bash, hints, languages, traceback, protocol, sandbox, runtime, pyFiles, jsFiles, limits, bashCommands] =
    await Promise.all([
      load("/src/features/tools/lib/bashRuntime.ts"),
      load("/src/features/tools/lib/executionHints.ts"),
      load("/src/features/tools/lib/scriptLanguage.ts"),
      load("/src/features/tools/lib/pythonTraceback.ts"),
      load("/src/features/tools/lib/interpreterProtocol.ts"),
      load("/src/shared/lib/sandbox.ts"),
      load("/src/features/tools/lib/runtimeFiles.ts"),
      load("/src/features/tools/lib/pythonFiles.ts"),
      load("/src/features/tools/lib/javascriptFiles.ts"),
      load("/src/features/tools/lib/executionLimits.ts"),
      load("/src/features/tools/lib/bashCommands.ts"),
    ]);
  const toolsShim = await fs.readFile("src/features/tools/lib/toolsShim.py", "utf8");
  const defaults = limits.DEFAULT_CODE_EXECUTION_LIMITS;

  let python;
  let rewriteAsyncEntrypoints;
  const loadPython = () =>
    (python ??= (async () => {
      const [version] = await fs.readdir(PYODIDE_DIR);
      const pyodide = await pyFiles.loadPythonRuntime(`${path.join(PYODIDE_DIR, version)}/`);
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
    const mounted = runtime.mountFiles(request.files, defaults);
    pyFiles.resetPythonFiles(pyodide, mounted);
    const rootBefore = pyFiles.rootEntries(pyodide.FS);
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
      // The same bridges the interpreter worker installs for the tools shim.
      globals.set("_wingman_list_tools", async () => JSON.stringify(await request.tools.list()));
      globals.set("_wingman_call_tool", async (name, args) =>
        JSON.stringify(await request.tools.call(name, JSON.parse(args))),
      );
      pyodide.runPython(PYTHON_HELPERS, { globals });
      pyodide.runPython(toolsShim, { globals });
      const argv = [request.path ? sandbox.workspacePath(request.path) : "", ...(request.args ?? [])];
      pyodide.runPython(`import sys; sys.argv = ${JSON.stringify(argv)}`, { globals });
      if (request.path) globals.set("__file__", sandbox.workspacePath(request.path));
      await pyodide.runPythonAsync(code, { globals, filename: "<exec>" });
      return pyFiles.collectPythonFiles(pyodide, mounted, defaults, rootBefore, lines.join("\n"));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { success: false, output: lines.join("\n"), error: traceback.formatPythonTraceback(message) };
    } finally {
      pyFiles.clearStrayEntries(pyodide.FS, rootBefore);
      pyodide.runPython(CLOSE_FIGURES);
      globals.destroy();
    }
  }

  async function runJavaScript(request) {
    const files = jsFiles.createJavaScriptFiles(request.files, defaults);
    const filename = sandbox.workspacePath(request.path ?? "/sandbox.js");
    const lines = [];
    const print = (...values) =>
      lines.push(values.map((value) => (typeof value === "string" ? value : JSON.stringify(value))).join(" "));
    const process = {
      argv: ["node", filename, ...(request.args ?? [])],
      env: { HOME: sandbox.SANDBOX_HOME },
      cwd: files.cwd,
      chdir: files.chdir,
    };
    try {
      const AsyncFunction = (async () => {}).constructor;
      const value = await new AsyncFunction(
        "vfs",
        "console",
        "llm",
        "tools",
        "process",
        "__filename",
        "__dirname",
        request.code,
      )(
        files.vfs,
        { log: print, info: print, warn: print, error: print },
        (prompt, options) => request.llm(String(prompt), options?.system ?? ""),
        request.tools,
        process,
        filename,
        path.posix.dirname(filename),
      );
      if (value !== undefined) print(value);
      return { success: true, output: lines.join("\n"), files: files.snapshot() };
    } catch (error) {
      return { success: false, output: lines.join("\n"), error: String(error?.stack ?? error).split("\n    at ")[0] };
    }
  }

  const runBash = (request) =>
    bash.runBash(
      request,
      undefined,
      bashCommands.createBashCommands({
        llm: (prompt, options) => request.llm(prompt, options?.system ?? ""),
        tools: request.tools,
        ocr: async () => {
          throw new Error("ocr is not available in the benchmark");
        },
      }),
    );
  const runners = { python: runPython, javascript: runJavaScript, bash: runBash };

  /**
   * Mirrors the application's workspace transaction. `outcome` is "rejected"
   * when the call never selected a script, "failed" when the script stopped
   * with an error, and "ok" when its changes were committed.
   */
  return async function execute(args, workspace, llm, tools = NO_TOOLS) {
    const inline = typeof args.code === "string" ? args.code : "";
    const hasCode = inline.trim().length > 0;
    const scriptPath = hasCode || typeof args.path !== "string" ? undefined : sandbox.normalizeArtifactPath(args.path);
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
    const result = await runners[language]({ code, path: scriptPath, args: scriptArgs, files, llm, tools });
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
