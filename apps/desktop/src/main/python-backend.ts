import { ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { logBackend, logMain } from "./logger";
import { getApiScriptPath, getPythonEnvironment, getPythonExecutable, getProjectRoot } from "./paths";

const READY_TIMEOUT_MS = 60_000;
const HEALTH_INTERVAL_MS = 100;
const HEALTH_PROBE_TIMEOUT_MS = 2_000;
const MAX_STDOUT_BUFFER_CHARS = 65_536;
const MAX_STDERR_TAIL_LINES = 40;
const MAX_STDERR_LINE_CHARS = 400;

export class PythonBackend {
  private process: ChildProcess | null = null;
  private stopPromise: Promise<void> | null = null;
  private boundPort: number;
  readonly authToken: string;

  constructor(
    private readonly allowCors: boolean,
    private readonly onUnexpectedExit: () => void,
    requestedPort = 0,
  ) {
    this.boundPort = requestedPort;
    this.authToken = randomBytes(32).toString("hex");
  }

  get port(): number {
    return this.boundPort;
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.boundPort}`;
  }

  async start(): Promise<void> {
    if (this.process) {
      return;
    }

    const python = getPythonExecutable();
    const script = getApiScriptPath();
    const root = getProjectRoot();
    const args = [script, "--port", String(this.boundPort), "--desktop", "--watch-stdin"];
    if (this.allowCors) {
      args.push("--cors");
    }

    const env = {
      ...getPythonEnvironment(),
      FERN_API_TOKEN: this.authToken,
    };

    let resolveReady: ((port: number) => void) | null = null;
    let rejectReady: ((error: Error) => void) | null = null;
    const readyPromise = new Promise<number>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });

    const proc = spawn(python, args, {
      cwd: root,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    this.process = proc;

    let stdoutBuffer = "";
    const stderrTail: string[] = [];
    let stderrPartial = "";
    const pushStderrText = (text: string) => {
      stderrPartial += text;
      const lines = stderrPartial.split(/\r?\n/);
      stderrPartial = lines.pop() ?? "";
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        stderrTail.push(line.length > MAX_STDERR_LINE_CHARS ? `${line.slice(0, MAX_STDERR_LINE_CHARS)}…` : line);
        if (stderrTail.length > MAX_STDERR_TAIL_LINES) stderrTail.shift();
      }
      if (stderrPartial.length > MAX_STDERR_LINE_CHARS * 2) {
        stderrPartial = stderrPartial.slice(-MAX_STDERR_LINE_CHARS);
      }
    };
    const formatStartupError = (baseMessage: string): Error => {
      const recent = [...stderrTail];
      const finalPartial = stderrPartial.trim();
      if (finalPartial) recent.push(finalPartial.slice(0, MAX_STDERR_LINE_CHARS));
      const detail = recent.slice(-8).join("\n").trim();
      if (!detail) return new Error(baseMessage);
      return new Error(`${baseMessage}\n\nLast backend output:\n${detail}`);
    };

    proc.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      logBackend("stdout", text);
      if (!resolveReady) return;
      stdoutBuffer += text;
      if (stdoutBuffer.length > MAX_STDOUT_BUFFER_CHARS) {
        stdoutBuffer = stdoutBuffer.slice(-MAX_STDOUT_BUFFER_CHARS);
      }
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("FERN_READY ")) continue;
        try {
          const parsed = JSON.parse(line.slice("FERN_READY ".length)) as { port?: unknown };
          if (typeof parsed.port === "number" && parsed.port > 0 && parsed.port <= 65535) {
            const done = resolveReady;
            resolveReady = null;
            rejectReady = null;
            done?.(parsed.port);
            return;
          }
        } catch {
          // Ignore malformed ready line and keep waiting.
        }
      }
    });

    proc.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      logBackend("stderr", text);
      if (resolveReady || rejectReady) {
        pushStderrText(text);
      }
    });

    let spawnError: Error | undefined;
    proc.once("error", (error) => {
      spawnError = error;
      if (this.process === proc) this.process = null;
      if (rejectReady) {
        const fail = rejectReady;
        resolveReady = null;
        rejectReady = null;
        fail(error);
      }
    });
    proc.on("exit", (code, signal) => {
      if (code !== 0 && code !== null) {
        logMain("error", `Python backend exited with code ${code} (${signal ?? "no signal"})`);
      }
      if (rejectReady) {
        const fail = rejectReady;
        resolveReady = null;
        rejectReady = null;
        fail(formatStartupError(`Fern's Python backend exited during startup (code ${code ?? "null"}).`));
      }
      if (this.process !== proc) return;
      this.process = null;
      // Workers can outlive the service. Windows gives the service a job
      // object, and Unix keeps its children in the service's process group.
      if (process.platform !== "win32" && proc.pid) {
        try {
          process.kill(-proc.pid, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
            logMain("error", "Could not stop Fern's backend workers:", error);
          }
        }
      }
      this.onUnexpectedExit();
    });

    const timeout = setTimeout(() => {
      if (rejectReady) {
        const fail = rejectReady;
        resolveReady = null;
        rejectReady = null;
        fail(formatStartupError("Timed out waiting for Fern's local service to bind."));
      }
    }, READY_TIMEOUT_MS);
    timeout.unref();

    try {
      const boundPort = await readyPromise;
      this.boundPort = boundPort;
    } catch (error) {
      clearTimeout(timeout);
      await this.stop();
      throw error;
    }
    clearTimeout(timeout);

    if (spawnError) {
      await this.stop();
      throw spawnError;
    }
    if (this.process !== proc) throw formatStartupError("Fern's Python backend exited during startup.");

    // Fast single-shot health confirmation once bound.
    try {
      await this.waitForHealth(() => {
        if (spawnError) throw spawnError;
        if (this.process !== proc) throw formatStartupError("Fern's Python backend exited during startup.");
      });
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }
    const proc = this.process;
    if (!proc || proc.killed) {
      return;
    }

    this.process = null;
    const shutdownPort = this.boundPort;

    this.stopPromise = new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const signalBackend = (signal: NodeJS.Signals) => {
        if (process.platform === "win32" || !proc.pid) {
          proc.kill(signal);
          return;
        }
        // Image and llama.cpp workers share this backend's process group.
        try {
          process.kill(-proc.pid, signal);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
            logMain("error", "Could not stop Fern's Python process group:", error);
            proc.kill(signal);
          }
        }
      };

      const timeout = setTimeout(() => {
        if (process.platform === "win32" && proc.pid) {
          const killer = spawn("taskkill", ["/pid", String(proc.pid), "/f", "/t"], { windowsHide: true });
          const fallback = setTimeout(finish, 1_500);
          fallback.unref();
          killer.once("close", () => {
            clearTimeout(fallback);
            finish();
          });
          killer.once("error", () => {
            clearTimeout(fallback);
            finish();
          });
        } else {
          signalBackend("SIGKILL");
          finish();
        }
      }, 4_500);
      timeout.unref();

      proc.once("close", () => {
        clearTimeout(timeout);
        if (process.platform !== "win32") signalBackend("SIGKILL");
        finish();
      });

      // Trigger clean shutdown via stdin EOF watchdog + authenticated HTTP shutdown
      // so Windows executes Python's finally cleanup instead of hanging for taskkill /f.
      try {
        proc.stdin?.end();
      } catch {
        // Ignore broken pipe.
      }
      if (shutdownPort > 0) {
        void fetch(`http://127.0.0.1:${shutdownPort}/api/shutdown`, {
          method: "POST",
          headers: { Authorization: `Bearer ${this.authToken}` },
          signal: AbortSignal.timeout(1_500),
        }).catch(() => {});
      }
      if (process.platform !== "win32") {
        signalBackend("SIGTERM");
      }
    }).finally(() => {
      this.stopPromise = null;
    });

    return this.stopPromise;
  }

  private async waitForHealth(checkProcess: () => void): Promise<void> {
    const deadline = Date.now() + 10_000;

    while (Date.now() < deadline) {
      checkProcess();
      try {
        const response = await fetch(`${this.baseUrl}/api/health`, {
          signal: AbortSignal.timeout(Math.min(HEALTH_PROBE_TIMEOUT_MS, Math.max(1, deadline - Date.now()))),
        });
        if (response.ok) return;
      } catch {
        // Backend socket finishing bind.
      }
      await new Promise((resolve) => setTimeout(resolve, HEALTH_INTERVAL_MS));
    }

    throw new Error(`Python API did not become ready on port ${this.boundPort}`);
  }
}
