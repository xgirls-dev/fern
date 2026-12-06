import { PulseIcon as Activity } from "@phosphor-icons/react/dist/csr/Pulse";
import { CheckIcon as Check } from "@phosphor-icons/react/dist/csr/Check";
import { CopyIcon as Copy } from "@phosphor-icons/react/dist/csr/Copy";
import { CpuIcon as Cpu } from "@phosphor-icons/react/dist/csr/Cpu";
import { PlayIcon as Play } from "@phosphor-icons/react/dist/csr/Play";
import { PlugIcon as Plug } from "@phosphor-icons/react/dist/csr/Plug";
import { PlusIcon as Plus } from "@phosphor-icons/react/dist/csr/Plus";
import { ArrowsClockwiseIcon as RefreshCw } from "@phosphor-icons/react/dist/csr/ArrowsClockwise";
import { HardDrivesIcon as Server } from "@phosphor-icons/react/dist/csr/HardDrives";
import { StopIcon as Square } from "@phosphor-icons/react/dist/csr/Stop";
import { TrashIcon as Trash2 } from "@phosphor-icons/react/dist/csr/Trash";
import { LightningIcon as Zap } from "@phosphor-icons/react/dist/csr/Lightning";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  callMcpTool,
  clearDeveloperLogs,
  fetchDeveloperServer,
  fetchHardwareInventory,
  fetchMcpServers,
  removeMcpServer,
  runModelBenchmark,
  saveMcpServer,
  setModelIdleTtl,
  startDeveloperServer,
  stopDeveloperServer,
  testMcpServer,
  toggleMcpServer,
  type BenchmarkResult,
  type DeveloperServerStatus,
  type HardwareInventory,
  type McpProbeResult,
  type McpServerSummary,
  type McpToolCallResult,
} from "../lib/api";
import { notify } from "../lib/notifications";
import { formatTextTokenRate, type TextDevice } from "../lib/textThreads";
import { Button, Input, PageHeader, SegmentedControl, Select, ToggleChip } from "./ui/controls";
import "./DeveloperView.css";

interface DeveloperViewProps {
  active: boolean;
  onServerStatusChange?: (status: DeveloperServerStatus) => void;
}

const TTL_OPTIONS = [
  { value: 0, label: "Never auto-unload" },
  { value: 300, label: "Unload after 5 min idle" },
  { value: 900, label: "Unload after 15 min idle" },
  { value: 1800, label: "Unload after 30 min idle" },
  { value: 3600, label: "Unload after 60 min idle" },
] as const;

const HOST_OPTIONS = [
  { value: "127.0.0.1", label: "Localhost only (127.0.0.1)" },
  { value: "0.0.0.0", label: "Local network (0.0.0.0)" },
] as const;

const BENCHMARK_DEVICES = [
  { value: "AUTO", label: "Auto" },
  { value: "GPU", label: "GPU" },
  { value: "CPU", label: "CPU" },
] as const;

function benchmarkSpeed(result: BenchmarkResult) {
  const decodeRate = result.decodeTokensPerSecond;
  const hasDecodeRate = typeof decodeRate === "number" && Number.isFinite(decodeRate) && decodeRate > 0;
  return {
    label: hasDecodeRate ? "Decode speed" : "Overall generation speed",
    value: `${formatTextTokenRate(hasDecodeRate ? decodeRate : result.tokensPerSecond)} tok/s`,
  };
}

function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return "n/a";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(1)} ${units[index]}`;
}

export function DeveloperView({ active, onServerStatusChange }: DeveloperViewProps) {
  const [loaded, setLoaded] = useState(false);
  const [server, setServer] = useState<DeveloperServerStatus | null>(null);
  const [hardware, setHardware] = useState<HardwareInventory | null>(null);
  const [mcpServers, setMcpServers] = useState<McpServerSummary[]>([]);
  const [mcpProbes, setMcpProbes] = useState<Record<string, McpProbeResult>>({});
  const [probingName, setProbingName] = useState<string | null>(null);

  const [port, setPort] = useState("1234");
  const [host, setHost] = useState<"127.0.0.1" | "0.0.0.0">("127.0.0.1");
  const [cors, setCors] = useState(true);
  const [apiKey, setApiKey] = useState("");
  const [serverBusy, setServerBusy] = useState(false);
  const [hwRefreshing, setHwRefreshing] = useState(false);
  const [snippetTab, setSnippetTab] = useState<"curl" | "openai" | "anthropic">("curl");
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // MCP add form
  const [mcpName, setMcpName] = useState("");
  const [mcpCommand, setMcpCommand] = useState("");
  const [mcpArgs, setMcpArgs] = useState("");
  const [mcpSaving, setMcpSaving] = useState(false);
  const [mcpCallOutput, setMcpCallOutput] = useState<McpToolCallResult | null>(null);
  const [callingToolKey, setCallingToolKey] = useState<string | null>(null);

  // Model benchmark state
  const [benchBusy, setBenchBusy] = useState(false);
  const [benchmark, setBenchmark] = useState<BenchmarkResult | null>(null);
  const [benchmarkDeviceChoice, setBenchmarkDeviceChoice] = useState<TextDevice>("AUTO");
  const syncedServerConfig = useRef(false);

  const refreshAll = useCallback(async (forceHardware = false) => {
    try {
      const [srv, hw, mcp] = await Promise.all([
        fetchDeveloperServer(),
        fetchHardwareInventory(forceHardware, forceHardware),
        fetchMcpServers(),
      ]);
      if (srv) {
        setServer(srv);
        if (!syncedServerConfig.current || srv.running) {
          syncedServerConfig.current = true;
          setPort(String(srv.port || 1234));
          setHost(srv.host === "0.0.0.0" ? "0.0.0.0" : "127.0.0.1");
          setCors(srv.cors ?? true);
        }
        onServerStatusChange?.(srv);
      }
      if (hw) setHardware(hw);
      setMcpServers(Array.isArray(mcp?.servers) ? mcp.servers : []);
    } catch (error) {
      notify(error instanceof Error ? error.message : "Could not load developer diagnostics.", "error");
    } finally {
      setLoaded(true);
    }
  }, [onServerStatusChange]);

  useEffect(() => {
    if (!active) return;
    void refreshAll(false);
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void fetchDeveloperServer().then((srv) => {
        setServer(srv);
        onServerStatusChange?.(srv);
      }).catch(() => {});
    }, 3000);
    return () => window.clearInterval(timer);
  }, [active, onServerStatusChange, refreshAll]);

  const copyText = async (id: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1600);
    } catch {
      notify("Could not copy to clipboard.", "error");
    }
  };

  const handleToggleServer = async () => {
    setServerBusy(true);
    try {
      if (server?.running) {
        const next = await stopDeveloperServer();
        setServer(next);
        onServerStatusChange?.(next);
        notify("Stopped local AI server.");
      } else {
        const parsedPort = Number.parseInt(port, 10);
        if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
          throw new Error("Enter a valid port between 1 and 65535.");
        }
        const next = await startDeveloperServer({ host, port: parsedPort, cors, apiKey: apiKey.trim() || undefined });
        setServer(next);
        onServerStatusChange?.(next);
        notify(`Local AI server listening on ${next.baseUrl}`);
      }
    } catch (error) {
      notify(error instanceof Error ? error.message : "Could not update local AI server.", "error");
    } finally {
      setServerBusy(false);
    }
  };

  const [ttlSaving, setTtlSaving] = useState(false);
  const [clearingLogs, setClearingLogs] = useState(false);
  const [togglingMcp, setTogglingMcp] = useState<string | null>(null);
  const [removingMcp, setRemovingMcp] = useState<string | null>(null);

  const handleTtlChange = async (seconds: number) => {
    if (ttlSaving) return;
    setTtlSaving(true);
    try {
      const result = await setModelIdleTtl(seconds);
      setServer((prev) => (prev ? { ...prev, idleTtlSeconds: result.idleTtlSeconds } : prev));
      setHardware((prev) => (prev ? { ...prev, idleTtlSeconds: result.idleTtlSeconds } : prev));
      notify(seconds > 0 ? `Auto-unload set to ${Math.round(seconds / 60)} min idle.` : "Auto-unload disabled.");
    } catch (error) {
      notify(error instanceof Error ? error.message : "Could not update idle TTL.", "error");
    } finally {
      setTtlSaving(false);
    }
  };

  const handleAddMcp = async (event: FormEvent) => {
    event.preventDefault();
    if (!mcpName.trim() || !mcpCommand.trim()) return;
    setMcpSaving(true);
    try {
      const argMatches = mcpArgs.trim().match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
      const args = argMatches.map((part) => part.replace(/^(['"])(.*)\1$/, "$2"));
      const res = await saveMcpServer({ name: mcpName.trim(), command: mcpCommand.trim(), args, enabled: true });
      setMcpServers(Array.isArray(res?.servers) ? res.servers : []);
      setMcpName("");
      setMcpCommand("");
      setMcpArgs("");
      notify(`Saved MCP server "${res.server.name}".`);
    } catch (error) {
      notify(error instanceof Error ? error.message : "Could not save MCP server.", "error");
    } finally {
      setMcpSaving(false);
    }
  };

  const handleTestMcp = async (name: string) => {
    setProbingName(name);
    try {
      const result = await testMcpServer(name);
      setMcpProbes((prev) => ({ ...prev, [name]: result }));
      if (result.ok) {
        notify(`${name}: connected (${result.tools?.length ?? 0} tool${result.tools?.length === 1 ? "" : "s"}, ${result.latencyMs ?? 0} ms).`);
      } else {
        notify(`${name}: ${result.error || "probe failed"}`, "error");
      }
    } catch (error) {
      notify(error instanceof Error ? error.message : "Could not probe MCP server.", "error");
    } finally {
      setProbingName(null);
    }
  };

  const handleRunTool = async (serverName: string, toolName: string) => {
    const key = `${serverName}:${toolName}`;
    setCallingToolKey(key);
    try {
      const result = await callMcpTool(serverName, toolName, {});
      setMcpCallOutput(result);
      if (!result.ok) {
        notify(`${toolName}: ${result.error || "returned an error"}`, "error");
      }
    } catch (error) {
      notify(error instanceof Error ? error.message : `Could not run ${toolName}.`, "error");
    } finally {
      setCallingToolKey(null);
    }
  };

  const handleRunBenchmark = async () => {
    setBenchBusy(true);
    try {
      const result = await runModelBenchmark(undefined, 128, benchmarkDeviceChoice);
      setBenchmark(result);
      const speed = benchmarkSpeed(result);
      notify(`${speed.label} ${speed.value} · First token ${result.ttftMs} ms`);
    } catch (error) {
      notify(error instanceof Error ? error.message : "Could not run model benchmark.", "error");
    } finally {
      setBenchBusy(false);
    }
  };

  const fernMcpSnippet = JSON.stringify(
    {
      mcpServers: {
        fern: {
          command: "python",
          args: ["scripts/fern_cli.py", "mcp-serve"],
        },
      },
    },
    null,
    2,
  );

  const speed = benchmark && benchmarkSpeed(benchmark);
  const benchmarkDevice = benchmark && [benchmark.device === "GPU" ? benchmark.gpuName : benchmark.device, benchmark.backend]
    .filter(Boolean).join(" · ");
  const benchmarkMarkdown = benchmark && speed
    ? `**Fern Benchmark** · ${benchmark.modelName} (${benchmark.format.toUpperCase()}) on ${benchmarkDevice}\n- First token \`${benchmark.ttftMs} ms\`\n- ${speed.label} \`${speed.value}\`\n- Output \`${benchmark.outputTokens} tokens\` in \`${(benchmark.totalMs / 1000).toFixed(2)} s\``
    : "";

  const serverHasAuth = Boolean(server?.requireAuth || server?.authEnabled || apiKey.trim());
  const baseDisplay = server?.running && server.baseUrl ? server.baseUrl : `http://${host}:${port || "1234"}`;
  const openaiUrl = `${baseDisplay}/v1`;
  const anthropicUrl = baseDisplay;
  const snippetApiKey = serverHasAuth ? "$FERN_API_KEY" : "fern-local";
  const authHeader = serverHasAuth ? ` \\\n  -H "Authorization: Bearer $FERN_API_KEY"` : "";

  const snippet =
    snippetTab === "curl"
      ? `curl ${openaiUrl}/chat/completions \\\n  -H "Content-Type: application/json"${authHeader} \\\n  -d '{\n    "model": "auto",\n    "messages": [{"role": "user", "content": "Explain SIMD in one paragraph"}],\n    "stream": true\n  }'`
      : snippetTab === "openai"
        ? `import OpenAI from "openai";\n\nconst client = new OpenAI({\n  baseURL: "${openaiUrl}",\n  apiKey: process.env.FERN_API_KEY || "${snippetApiKey}",\n});\n\nconst reply = await client.chat.completions.create({\n  model: "auto",\n  messages: [{ role: "user", content: "Hello from Fern!" }],\n});`
        : `# Point Claude Code or any Anthropic SDK directly at Fern\nexport ANTHROPIC_BASE_URL="${anthropicUrl}"\nexport ANTHROPIC_API_KEY="${snippetApiKey}"\n\n# Or call /v1/messages directly:\ncurl ${anthropicUrl}/v1/messages \\\n  -H "Content-Type: application/json" \\\n  -H "x-api-key: ${snippetApiKey}" \\\n  -d '{"model":"auto","max_tokens":512,"messages":[{"role":"user","content":"Hello!"}]}'`;

  const ramTotal = hardware?.memory?.totalBytes ?? 0;
  const ramAvail = hardware?.memory?.availableBytes ?? 0;
  const ramUsedPct = ramTotal > 0 ? Math.min(100, Math.max(0, Math.round(((ramTotal - ramAvail) / ramTotal) * 100))) : 0;
  const gpu = hardware?.primaryGpu;
  const gpuUsedPct =
    gpu?.totalMemoryBytes && gpu.usedMemoryBytes
      ? Math.min(100, Math.round((gpu.usedMemoryBytes / gpu.totalMemoryBytes) * 100))
      : null;

  return (
    <section className="shell-page developer-view" hidden={!active} aria-labelledby="developer-view-title">
      <PageHeader
        className="shell-page-header"
        id="developer-view-title"
        title="Developer"
        description="Serve local models over OpenAI & Anthropic APIs, monitor GPU/NPU memory, and connect MCP tools."
        actions={
          <Button
            variant="ghost"
            disabled={hwRefreshing}
            aria-busy={hwRefreshing || undefined}
            onClick={async () => {
              setHwRefreshing(true);
              await refreshAll(true);
              setHwRefreshing(false);
            }}
          >
            <RefreshCw size={14} className={hwRefreshing ? "spin" : undefined} aria-hidden="true" />
            Refresh
          </Button>
        }
      />

      <div className="shell-page-body developer-body">
        {/* Local API Server Card */}
        <article className="dev-card">
          <div className="dev-card-header">
            <div className="dev-card-title">
              <span className="dev-card-icon"><Server size={16} aria-hidden="true" /></span>
              <div>
                <h3>Local AI Server</h3>
                <p>Serve local text through OpenAI and Anthropic endpoints. Use a tool-capable GGUF model for OpenAI function calls. Embeddings use <code>fern-local-embed</code> to produce local hashed text vectors.</p>
              </div>
            </div>
            <div className="dev-card-header-actions">
              <span className={`dev-status-pill${server?.running ? " is-live" : ""}`}>
                <span className="dev-status-dot" aria-hidden="true" />
                {!loaded && !server ? "Checking…" : server?.running ? `Running · :${server.port}` : "Stopped"}
              </span>
              <Button
                variant={server?.running ? "secondary" : "primary"}
                loading={serverBusy}
                onClick={() => void handleToggleServer()}
              >
                {!serverBusy ? (server?.running ? <Square size={14} weight="fill" aria-hidden="true" /> : <Play size={14} weight="fill" aria-hidden="true" />) : null}
                {serverBusy ? (server?.running ? "Stopping…" : "Starting…") : (server?.running ? "Stop server" : "Start server")}
              </Button>
            </div>
          </div>

          <div className="dev-server-controls">
            <div className="dev-field">
              <label htmlFor="dev-server-port">Port</label>
              <Input
                id="dev-server-port"
                type="number"
                min={1}
                max={65535}
                value={port}
                disabled={server?.running}
                onChange={(event) => setPort(event.target.value)}
              />
            </div>
            <div className="dev-field">
              <label htmlFor="dev-server-host">Bind interface</label>
              <Select
                id="dev-server-host"
                aria-label="Bind interface"
                value={host}
                disabled={server?.running}
                options={HOST_OPTIONS}
                onChange={(val) => setHost(val)}
              />
            </div>
            <div className="dev-field">
              <label htmlFor="dev-server-key">
                {host === "0.0.0.0" ? "API key (required for 0.0.0.0)" : "Optional API key"}
              </label>
              <Input
                id="dev-server-key"
                type="password"
                placeholder={
                  server?.running && (server.requireAuth || server.authEnabled)
                    ? "Authentication enabled"
                    : host === "0.0.0.0"
                      ? "Required for LAN binding"
                      : "No authentication"
                }
                value={apiKey}
                disabled={server?.running}
                onChange={(event) => setApiKey(event.target.value)}
              />
            </div>
            <ToggleChip
              selected={cors}
              disabled={server?.running}
              onClick={() => setCors((v) => !v)}
            >
              CORS {cors ? "On" : "Off"}
            </ToggleChip>
          </div>

          <div className="dev-endpoints-grid">
            <div className="dev-endpoint-box">
              <div>
                <small>OpenAI-compatible base URL</small>
                <code>{openaiUrl}</code>
              </div>
              <Button variant="ghost" aria-label="Copy OpenAI base URL" onClick={() => void copyText("openai-url", openaiUrl)}>
                {copiedId === "openai-url" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
              </Button>
            </div>
            <div className="dev-endpoint-box">
              <div>
                <small>Anthropic / Claude Code base URL</small>
                <code>{anthropicUrl}</code>
              </div>
              <Button variant="ghost" aria-label="Copy Anthropic base URL" onClick={() => void copyText("anth-url", anthropicUrl)}>
                {copiedId === "anth-url" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
              </Button>
            </div>
          </div>

          <div className="dev-snippet-header">
            <SegmentedControl
              label="Client code snippet"
              value={snippetTab}
              options={[
                { value: "curl", label: "cURL" },
                { value: "openai", label: "OpenAI SDK" },
                { value: "anthropic", label: "Claude Code / Anthropic" },
              ]}
              onChange={setSnippetTab}
            />
            <Button variant="ghost" onClick={() => void copyText("snippet", snippet)}>
              {copiedId === "snippet" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
              {copiedId === "snippet" ? "Copied" : "Copy snippet"}
            </Button>
          </div>
          <pre className="dev-snippet-pre">{snippet}</pre>
        </article>

        {/* Hardware & Memory Telemetry */}
        <article className="dev-card">
          <div className="dev-card-header">
            <div className="dev-card-title">
              <span className="dev-card-icon"><Cpu size={16} aria-hidden="true" /></span>
              <div>
                <h3>Hardware &amp; Memory Telemetry</h3>
                <p>Live GPU, Intel NPU, and system memory inventory used for GGUF fit estimates.</p>
              </div>
            </div>
          </div>

          <div className="dev-hw-grid">
            <div className="dev-hw-tile">
              <span className="dev-hw-tile-label">Primary GPU</span>
              <span className="dev-hw-tile-value">
                {!loaded && !hardware ? "Probing…" : (gpu?.name ?? "No discrete/integrated GPU detected")}
              </span>
              <span className="dev-hw-tile-sub">
                {!loaded && !hardware
                  ? "Checking adapters…"
                  : gpu
                    ? `${gpu.deviceType} · ${formatBytes(gpu.totalMemoryBytes)} budget${gpu.integrated ? " (shared)" : ""}`
                    : "Using CPU inference"}
              </span>
              {gpuUsedPct !== null ? (
                <div className="dev-meter" aria-hidden="true">
                  <div className="dev-meter-fill" style={{ width: `${gpuUsedPct}%` }} />
                </div>
              ) : null}
            </div>

            <div className="dev-hw-tile">
              <span className="dev-hw-tile-label">System Memory</span>
              <span className="dev-hw-tile-value">
                {hardware ? `${formatBytes(ramAvail)} free / ${formatBytes(ramTotal)}` : loaded ? "Unavailable" : "Probing…"}
              </span>
              <span className="dev-hw-tile-sub">
                {hardware ? `${ramUsedPct}% currently allocated across OS` : loaded ? "Retry refresh once service connects" : "Checking system RAM…"}
              </span>
              <div className="dev-meter" aria-hidden="true">
                <div className="dev-meter-fill" style={{ width: `${ramUsedPct}%` }} />
              </div>
            </div>

            <div className="dev-hw-tile">
              <span className="dev-hw-tile-label">Neural Processor (NPU)</span>
              <span className="dev-hw-tile-value">
                {!loaded && !hardware
                  ? "Probing…"
                  : hardware?.npu?.available
                    ? hardware.npu.name || "Intel AI Boost NPU"
                    : "Not detected"}
              </span>
              <span className="dev-hw-tile-sub">
                {!loaded && !hardware
                  ? "Checking CPU & NPU…"
                  : hardware?.npu?.available
                    ? "OpenVINO NPU ready"
                    : `${hardware?.cpu?.logicalCores ?? 0} CPU logical cores`}
              </span>
            </div>
          </div>

          <div className="dev-ttl-row">
            <div className="dev-ttl-copy">
              <strong>Idle Model Auto-Unload (TTL)</strong>
              <small>Automatically evict resident chat weights from VRAM/RAM after inactivity.</small>
            </div>
            <Select
              aria-label="Idle model auto-unload timeout"
              disabled={ttlSaving}
              value={server?.idleTtlSeconds ?? hardware?.idleTtlSeconds ?? 0}
              options={TTL_OPTIONS}
              onChange={(val) => void handleTtlChange(val)}
            />
          </div>
        </article>

        {/* 1-Click Model Benchmark */}
        <article className="dev-card">
          <div className="dev-card-header">
            <div className="dev-card-title">
              <span className="dev-card-icon"><Zap size={16} aria-hidden="true" /></span>
              <div>
                <h3>Model Benchmark</h3>
                <p>Measure time to first token and generation speed on the active compute device.</p>
              </div>
            </div>
            <div className="dev-card-header-actions">
              <Select aria-label="Benchmark device" options={BENCHMARK_DEVICES} value={benchmarkDeviceChoice}
                disabled={benchBusy} onChange={setBenchmarkDeviceChoice} />
              {benchmark ? (
                <Button variant="ghost" onClick={() => void copyText("bench-md", benchmarkMarkdown)}>
                  {copiedId === "bench-md" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                  {copiedId === "bench-md" ? "Copied" : "Copy result"}
                </Button>
              ) : null}
              <Button variant="primary" loading={benchBusy} onClick={() => void handleRunBenchmark()}>
                {!benchBusy ? <Zap size={14} aria-hidden="true" /> : null}
                {benchBusy ? "Benchmarking…" : "Run benchmark"}
              </Button>
            </div>
          </div>

          {benchmark && speed ? (
            <div className="dev-hw-grid">
              <div className="dev-hw-tile">
                <span className="dev-hw-tile-label">{speed.label}</span>
                <span className="dev-hw-tile-value">{speed.value}</span>
                <span className="dev-hw-tile-sub">{benchmark.outputTokens} output tokens</span>
              </div>
              <div className="dev-hw-tile">
                <span className="dev-hw-tile-label">Time to First Token</span>
                <span className="dev-hw-tile-value">{benchmark.ttftMs} ms</span>
                <span className="dev-hw-tile-sub">Total {(benchmark.totalMs / 1000).toFixed(2)} s</span>
              </div>
              <div className="dev-hw-tile">
                <span className="dev-hw-tile-label">Model &amp; Accelerator</span>
                <span className="dev-hw-tile-value">{benchmark.modelName}</span>
                <span className="dev-hw-tile-sub">{benchmarkDevice}</span>
              </div>
            </div>
          ) : (
            <p className="dev-empty">
              Run a 128-token standardized benchmark against your loaded (or first installed) local chat model.
            </p>
          )}
        </article>

        {/* Live Request Inspector */}
        <article className="dev-card">
          <div className="dev-card-header">
            <div className="dev-card-title">
              <span className="dev-card-icon"><Activity size={16} aria-hidden="true" /></span>
              <div>
                <h3>Request Inspector</h3>
                <p>Live trace of OpenAI &amp; Anthropic API traffic hitting your local server ({server?.requestCount ?? 0} total).</p>
              </div>
            </div>
            {server?.recentRequests?.length ? (
              <Button
                variant="ghost"
                loading={clearingLogs}
                onClick={async () => {
                  if (clearingLogs) return;
                  setClearingLogs(true);
                  try {
                    const next = await clearDeveloperLogs();
                    setServer(next);
                  } catch (error) {
                    notify(error instanceof Error ? error.message : "Could not clear request log.", "error");
                  } finally {
                    setClearingLogs(false);
                  }
                }}
              >
                {clearingLogs ? "Clearing…" : "Clear log"}
              </Button>
            ) : null}
          </div>

          {server?.recentRequests?.length ? (
            <div className="dev-inspector-table-wrap">
              <table className="dev-inspector-table">
                <thead>
                  <tr>
                    <th>Status</th>
                    <th>Endpoint</th>
                    <th>Model</th>
                    <th>Latency</th>
                    <th>Speed</th>
                  </tr>
                </thead>
                <tbody>
                  {server.recentRequests.slice(0, 20).map((entry) => (
                    <tr key={entry.id}>
                      <td>
                        <span className={`dev-http-badge ${entry.status < 400 ? "is-ok" : "is-err"}`}>
                          {entry.status}
                        </span>
                      </td>
                      <td>{entry.method} {entry.path}{entry.stream ? " (SSE)" : ""}</td>
                      <td>{entry.model || "—"}</td>
                      <td>{entry.latencyMs} ms</td>
                      <td>{entry.tokensPerSecond ? `${entry.tokensPerSecond} tok/s` : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="dev-empty">
              No API requests recorded yet. Start the local server above and send a request via cURL, OpenAI SDK, or Claude Code.
            </p>
          )}
        </article>

        {/* MCP Servers Hub */}
        <article className="dev-card">
          <div className="dev-card-header">
            <div className="dev-card-title">
              <span className="dev-card-icon"><Plug size={16} aria-hidden="true" /></span>
              <div>
                <h3>MCP Servers (<code>mcp.json</code>)</h3>
                <p>Register local stdio Model Context Protocol tool servers and verify their JSON-RPC handshake.</p>
              </div>
            </div>
          </div>

          <div className="dev-mcp-recipes">
            <span className="dev-mcp-recipes-label">1-Click local recipes</span>
            <div className="dev-mcp-recipe-chips">
              {[
                { name: "filesystem", label: "Filesystem", command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "."] },
                { name: "git", label: "Git", command: "uvx", args: ["mcp-server-git", "--repository", "."] },
                { name: "fetch", label: "Web Fetch", command: "uvx", args: ["mcp-server-fetch"] },
                { name: "sqlite", label: "SQLite", command: "uvx", args: ["mcp-server-sqlite", "--db-path", "data/local.db"] },
                { name: "playwright", label: "Playwright", command: "npx", args: ["-y", "@playwright/mcp@latest"] },
              ].map((recipe) => {
                const installed = mcpServers.some((srv) => srv.name === recipe.name);
                return (
                  <Button
                    key={recipe.name}
                    variant="secondary"
                    className="dev-tool-chip"
                    disabled={installed || mcpSaving}
                    onClick={async () => {
                      setMcpSaving(true);
                      try {
                        const res = await saveMcpServer({
                          name: recipe.name,
                          command: recipe.command,
                          args: recipe.args,
                          enabled: true,
                        });
                        setMcpServers(Array.isArray(res?.servers) ? res.servers : []);
                        notify(`Added "${recipe.name}" MCP server. Enable it inside Chat Tools.`);
                      } catch (error) {
                        notify(error instanceof Error ? error.message : `Could not add ${recipe.name}.`, "error");
                      } finally {
                        setMcpSaving(false);
                      }
                    }}
                  >
                    <Plus size={12} aria-hidden="true" />
                    <span>{installed ? `${recipe.label} added` : recipe.label}</span>
                  </Button>
                );
              })}
            </div>
          </div>

          {mcpServers.length ? (
            <div className="dev-mcp-list">
              {mcpServers.map((srv) => {
                const probe = mcpProbes[srv.name];
                return (
                  <div className="dev-mcp-row" key={srv.name}>
                    <div className="dev-mcp-row-main">
                      <div className="dev-mcp-meta">
                        <strong>{srv.name}</strong>
                        <code>{srv.command} {srv.args.join(" ")}</code>
                        {srv.requiresReview ? <small>Restored from a backup. Review the command before enabling.</small> : null}
                      </div>
                      <div className="dev-mcp-actions">
                        <ToggleChip
                          selected={srv.enabled}
                          disabled={togglingMcp === srv.name || removingMcp === srv.name}
                          onClick={async () => {
                            if (togglingMcp === srv.name) return;
                            setTogglingMcp(srv.name);
                            try {
                              const res = await toggleMcpServer(srv.name, !srv.enabled, srv.requiresReview);
                              setMcpServers(Array.isArray(res?.servers) ? res.servers : []);
                            } catch (error) {
                              notify(error instanceof Error ? error.message : `Could not update MCP server "${srv.name}".`, "error");
                            } finally {
                              setTogglingMcp((cur) => (cur === srv.name ? null : cur));
                            }
                          }}
                        >
                          {togglingMcp === srv.name ? "Updating…" : srv.requiresReview ? "Enable" : srv.enabled ? "Enabled" : "Disabled"}
                        </ToggleChip>
                        <Button
                          variant="secondary"
                          loading={probingName === srv.name}
                          disabled={srv.requiresReview}
                          onClick={() => void handleTestMcp(srv.name)}
                        >
                          {probingName === srv.name ? "Probing…" : "Test"}
                        </Button>
                        <Button
                          variant="ghost"
                          aria-label={`Remove ${srv.name}`}
                          loading={removingMcp === srv.name}
                          disabled={removingMcp === srv.name}
                          onClick={async () => {
                            if (removingMcp === srv.name) return;
                            setRemovingMcp(srv.name);
                            try {
                              const res = await removeMcpServer(srv.name);
                              setMcpServers(Array.isArray(res?.servers) ? res.servers : []);
                              notify(`Removed MCP server "${srv.name}".`);
                            } catch (error) {
                              notify(error instanceof Error ? error.message : `Could not remove MCP server "${srv.name}".`, "error");
                            } finally {
                              setRemovingMcp((cur) => (cur === srv.name ? null : cur));
                            }
                          }}
                        >
                          {removingMcp !== srv.name ? <Trash2 size={14} aria-hidden="true" /> : null}
                        </Button>
                      </div>
                    </div>
                    {probe ? (
                      <div className="dev-mcp-tools">
                        {probe.ok ? (
                          <>
                            <span className="dev-tool-chip">
                              {probe.serverInfo?.name || "Connected"} · {probe.latencyMs ?? 0} ms
                            </span>
                            {(probe.tools ?? []).map((tool) => {
                              const toolKey = `${srv.name}:${tool.name}`;
                              return (
                                <Button
                                  variant="secondary"
                                  className="dev-tool-chip"
                                  key={tool.name}
                                  disabled={callingToolKey === toolKey}
                                  title={`${tool.description || tool.name} — click to test-run`}
                                  onClick={() => void handleRunTool(srv.name, tool.name)}
                                >
                                  <Play size={14} weight="fill" aria-hidden="true" />
                                  <span>{callingToolKey === toolKey ? `${tool.name}…` : tool.name}</span>
                                </Button>
                              );
                            })}
                          </>
                        ) : (
                          <span className="dev-tool-chip dev-tool-chip--error">
                            Error: {probe.error}
                          </span>
                        )}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="dev-empty">
              No MCP servers configured yet. Add a stdio server below (for example <code>npx</code> with <code>-y @modelcontextprotocol/server-filesystem .</code>).
            </p>
          )}

          <form className="dev-mcp-form" onSubmit={(event) => void handleAddMcp(event)}>
            <div className="dev-field">
              <label htmlFor="mcp-name">Server name</label>
              <Input
                id="mcp-name"
                placeholder="filesystem"
                value={mcpName}
                onChange={(event) => setMcpName(event.target.value)}
              />
            </div>
            <div className="dev-field">
              <label htmlFor="mcp-cmd">Command</label>
              <Input
                id="mcp-cmd"
                placeholder="npx"
                value={mcpCommand}
                onChange={(event) => setMcpCommand(event.target.value)}
              />
            </div>
            <div className="dev-field">
              <label htmlFor="mcp-args">Arguments (space-separated)</label>
              <Input
                id="mcp-args"
                placeholder="-y @modelcontextprotocol/server-filesystem ."
                value={mcpArgs}
                onChange={(event) => setMcpArgs(event.target.value)}
              />
            </div>
            <Button type="submit" variant="primary" loading={mcpSaving} disabled={mcpSaving || !mcpName.trim() || !mcpCommand.trim()}>
              {!mcpSaving ? <Plus size={14} aria-hidden="true" /> : null}
              {mcpSaving ? "Adding…" : "Add server"}
            </Button>
          </form>

          {mcpCallOutput ? (
            <div className="dev-mcp-output">
              <div className="dev-snippet-header">
                <small className="dev-mcp-output-meta">
                  Last tool output: {mcpCallOutput.server}.{mcpCallOutput.tool} · {mcpCallOutput.latencyMs ?? 0} ms
                </small>
                <Button variant="ghost" className="ui-button--sm" onClick={() => setMcpCallOutput(null)}>Dismiss</Button>
              </div>
              <pre className="dev-snippet-pre">{mcpCallOutput.text || mcpCallOutput.error || "(empty output)"}</pre>
            </div>
          ) : null}

          <div className="dev-ttl-row">
            <div className="dev-ttl-copy">
              <strong>Expose Fern as an MCP Server</strong>
              <small>Let Cursor, Claude Code, Codex, or Antigravity query Fern’s local models and hardware fit analyzer.</small>
            </div>
            <Button variant="ghost" onClick={() => void copyText("fern-mcp", fernMcpSnippet)}>
              {copiedId === "fern-mcp" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
              {copiedId === "fern-mcp" ? "Copied" : "Copy mcp.json"}
            </Button>
          </div>
          <pre className="dev-snippet-pre">{fernMcpSnippet}</pre>
        </article>
      </div>
    </section>
  );
}
