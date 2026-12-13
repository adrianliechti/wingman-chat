import { Bash, InMemoryFs, type Command, type InitialFiles } from "just-bash/browser";
import { SANDBOX_HOME, SANDBOX_TMP, workspacePath } from "@/shared/lib/sandbox";
import { BoundedOutput, DEFAULT_CODE_EXECUTION_LIMITS, resolveCodeExecutionLimits } from "./executionLimits";
import { NO_OUTPUT_MESSAGE, type CodeExecutionRequest, type CodeExecutionResult } from "./interpreterProtocol";
import { createSnapshot, isStrayRoot, mountFiles, rootName } from "./runtimeFiles";

/** A fresh shell per run; only the artifact snapshot crosses execution boundaries. */
export async function runBash(
  request: CodeExecutionRequest,
  onStarted?: () => void,
  commands: Command[] = [],
): Promise<CodeExecutionResult> {
  let output: BoundedOutput | undefined;
  let maxOutputBytes = DEFAULT_CODE_EXECUTION_LIMITS.maxOutputBytes;
  try {
    const limits = resolveCodeExecutionLimits(request.limits);
    maxOutputBytes = limits.maxOutputBytes;
    output = new BoundedOutput(limits.maxOutputBytes);
    const mounted = mountFiles(request.files ?? {}, limits);
    const initialFiles: InitialFiles = {};
    for (const [path, file] of mounted) initialFiles[path] = file.bytes;

    // Reserve a small allowance for just-bash's virtual /bin, /dev and /proc.
    // The returned workspace is checked against the exact artifact limits below.
    const fs = new InMemoryFs(initialFiles, { maxTotalBytes: limits.maxTotalFileBytes + 64 * 1024 });
    await fs.mkdir(SANDBOX_HOME, { recursive: true });
    await fs.mkdir(SANDBOX_TMP, { recursive: true });
    const bash = new Bash({
      fs,
      cwd: SANDBOX_HOME,
      env: { HOME: SANDBOX_HOME },
      customCommands: commands,
      executionLimits: {
        maxCallDepth: 50,
        maxCommandCount: 10_000,
        maxLoopIterations: 10_000,
        maxExecutionTimeMs: 120_000,
        maxFileSystemBytes: limits.maxTotalFileBytes,
        maxOutputSize: Math.max(limits.maxOutputBytes, DEFAULT_CODE_EXECUTION_LIMITS.maxOutputBytes),
      },
    });
    // The shell's own tree (/bin, /usr, /dev, /proc) and the mount exist before the script runs.
    const runtimeRoots = new Set(fs.getAllPaths().map(rootName));
    const path = request.path === undefined ? undefined : workspacePath(request.path);
    if (request.path !== undefined && (!path || !mounted.has(path))) {
      throw new Error(`Script file not found: ${request.path}`);
    }

    onStarted?.();
    // argv bypasses shell parsing, so spaces, quotes, globs and substitutions
    // in a supplied argument remain literal. bash sets $0/$1/... for both forms.
    const result = await bash.exec("bash", {
      args: path ? [path, ...(request.args ?? [])] : ["-c", request.code, "-c", ...(request.args ?? [])],
      rawScript: true,
    });
    output.append(result.stdout);
    if (result.exitCode !== 0) {
      const error = new BoundedOutput(limits.maxOutputBytes);
      error.append(`Script exited with status ${result.exitCode}`);
      if (result.stderr) error.append(`\n${result.stderr}`);
      return { success: false, output: output.value(), error: error.value() };
    }
    output.append(result.stderr);

    const snapshot = createSnapshot(mounted, limits);
    const collect = async (path: string, add: typeof snapshot.add) => {
      const stat = await fs.lstat(path);
      if (!stat.isFile) return;
      const bytes = await fs.readFileBuffer(path);
      add(path, stat.size, () => bytes);
    };
    const stray: string[] = [];
    for (const path of fs.getAllPaths()) {
      if (path.startsWith(`${SANDBOX_HOME}/`)) await collect(path, snapshot.add);
      else if (isStrayRoot(rootName(path), runtimeRoots)) stray.push(path);
    }
    for (const path of stray) await collect(path, snapshot.recover);
    return snapshot.finish(output.value().trim() || NO_OUTPUT_MESSAGE);
  } catch (error) {
    const boundedError = new BoundedOutput(maxOutputBytes);
    boundedError.append(error instanceof Error ? error.message : String(error));
    return { success: false, output: output?.value() ?? "", error: boundedError.value() };
  }
}
