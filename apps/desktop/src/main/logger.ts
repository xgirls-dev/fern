import { appendFileSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { app, crashReporter } from "electron";

const MAX_LOG_BYTES = 5 * 1024 * 1024;
const MAX_ROTATED_FILES = 2;

let logsDir: string | null = null;
let crashReporterStarted = false;

function ensureLogsDir(): string | null {
  if (logsDir) return logsDir;
  try {
    const dir = join(app.getPath("userData"), "logs");
    mkdirSync(dir, { recursive: true });
    logsDir = dir;
    return dir;
  } catch {
    return null;
  }
}

function rotateIfNeeded(filePath: string): void {
  try {
    if (!existsSync(filePath)) return;
    if (statSync(filePath).size < MAX_LOG_BYTES) return;
    for (let i = MAX_ROTATED_FILES; i >= 1; i -= 1) {
      const src = i === 1 ? filePath : `${filePath}.${i - 1}`;
      const dst = `${filePath}.${i}`;
      if (!existsSync(src)) continue;
      if (existsSync(dst)) {
        try {
          unlinkSync(dst);
        } catch {
          // Ignore rotation unlink failure.
        }
      }
      renameSync(src, dst);
    }
  } catch {
    // Never crash on log rotation.
  }
}

function appendLine(filename: string, line: string): void {
  const dir = ensureLogsDir();
  if (!dir) return;
  try {
    const target = join(dir, filename);
    rotateIfNeeded(target);
    appendFileSync(target, line, "utf8");
  } catch {
    // Ignore read-only profile or disk-full logging errors.
  }
}

function formatDetail(detail: unknown): string {
  if (detail === undefined) return "";
  if (detail instanceof Error) return ` ${detail.stack || detail.message}`;
  if (typeof detail === "string") return ` ${detail}`;
  try {
    return ` ${JSON.stringify(detail)}`;
  } catch {
    return ` ${String(detail)}`;
  }
}

export function initMainLogging(): void {
  ensureLogsDir();
  if (!crashReporterStarted && process.env.FERN_E2E_HEADLESS !== "1") {
    crashReporterStarted = true;
    try {
      crashReporter.start({
        productName: "Fern",
        submitURL: "",
        uploadToServer: false,
        compress: true,
      });
    } catch {
      // Ignore crashReporter initialization failure in restricted environments.
    }
  }
}

export function logMain(level: "info" | "warn" | "error", message: string, detail?: unknown): void {
  const stamp = new Date().toISOString();
  const formatted = `${stamp} [${level.toUpperCase()}] ${message}${formatDetail(detail)}\n`;
  if (level === "error") {
    if (detail !== undefined) console.error(message, detail);
    else console.error(message);
  } else if (level === "warn") {
    if (detail !== undefined) console.warn(message, detail);
    else console.warn(message);
  } else if (detail !== undefined) {
    console.info(message, detail);
  } else {
    console.info(message);
  }
  appendLine("fern-main.log", formatted);
}

export function logBackend(stream: "stdout" | "stderr", text: string): void {
  if (!text) return;
  if (stream === "stderr") {
    process.stderr.write(`[python] ${text}`);
  } else {
    process.stdout.write(`[python] ${text}`);
  }
  const stamp = new Date().toISOString();
  const lines = text.split(/\r?\n/);
  const prefix = `${stamp} [${stream.toUpperCase()}] `;
  const payload = lines
    .filter((line, idx) => line.length > 0 || idx < lines.length - 1)
    .map((line) => `${prefix}${line}\n`)
    .join("");
  if (payload) {
    appendLine("fern-backend.log", payload);
  }
}
