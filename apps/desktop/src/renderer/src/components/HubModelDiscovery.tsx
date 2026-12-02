import { CaretRightIcon as ChevronRight } from "@phosphor-icons/react/dist/csr/CaretRight";
import { DownloadSimpleIcon as Download } from "@phosphor-icons/react/dist/csr/DownloadSimple";
import { MagnifyingGlassIcon as Search } from "@phosphor-icons/react/dist/csr/MagnifyingGlass";
import { StarIcon as Star } from "@phosphor-icons/react/dist/csr/Star";
import { XIcon as X } from "@phosphor-icons/react/dist/csr/X";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  cancelHubDownload,
  fetchHubDownload,
  inspectHubRepo,
  searchHubModels,
  startHubDownload,
  type HubDownloadState,
  type HubModelSearchResult,
  type HubRepoInspection,
} from "../lib/api";
import { setExternalDownload } from "../lib/downloadActivity";
import { notify } from "../lib/notifications";
import { Collapsible } from "./ui/Collapsible";
import { Button, ErrorMessage, Input, SegmentedControl, ToggleChip } from "./ui/controls";
import "./HubModelDiscovery.css";

const QUICK_SEARCHES = ["Qwen3", "Gemma 4", "DeepSeek", "Llama 3", "Mistral"] as const;

function formatGb(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  return `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}

function formatCompact(num: number): string {
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(num);
}

export function HubModelDiscovery({
  ggufAvailable,
  onModelInstalled,
}: {
  ggufAvailable: boolean;
  onModelInstalled: () => void;
}) {
  const [query, setQuery] = useState("");
  const [format, setFormat] = useState<"gguf" | "openvino" | "mlx">("gguf");
  const [searching, setSearching] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [results, setResults] = useState<HubModelSearchResult[]>([]);
  const [expandedRepo, setExpandedRepo] = useState<string | null>(null);
  const [inspections, setInspections] = useState<Record<string, HubRepoInspection>>({});
  const [inspectingRepo, setInspectingRepo] = useState<string | null>(null);
  const [download, setDownload] = useState<HubDownloadState>({ status: "idle" });
  const searchSeqRef = useRef(0);

  const runSearch = useCallback(async (term: string, targetFormat: "gguf" | "openvino" | "mlx" = format) => {
    const seq = ++searchSeqRef.current;
    setSearching(true);
    setHasSearched(true);
    setSearchError(null);
    try {
      const response = await searchHubModels(term, 12, targetFormat);
      if (seq !== searchSeqRef.current) return;
      setResults(response.models);
      setExpandedRepo(null);
    } catch (error) {
      if (seq !== searchSeqRef.current) return;
      setSearchError(error instanceof Error ? error.message : "Could not search Hugging Face.");
    } finally {
      if (seq === searchSeqRef.current) setSearching(false);
    }
  }, [format]);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    void runSearch(query);
  };

  const toggleRepo = async (repoId: string) => {
    if (expandedRepo === repoId) {
      setExpandedRepo(null);
      return;
    }
    setExpandedRepo(repoId);
    if (format !== "gguf" || inspections[repoId]) return;
    setInspectingRepo(repoId);
    try {
      const info = await inspectHubRepo(repoId, 8192);
      setInspections((prev) => ({ ...prev, [repoId]: info }));
    } catch (error) {
      notify(error instanceof Error ? error.message : `Could not inspect ${repoId}.`, "error");
    } finally {
      setInspectingRepo((prev) => (prev === repoId ? null : prev));
    }
  };

  useEffect(() => {
    void fetchHubDownload()
      .then((res) => {
        if (res?.download) setDownload(res.download);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (download?.status !== "downloading" && download?.status !== "registering") return;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void fetchHubDownload().then((res) => {
        if (!res?.download) return;
        setDownload(res.download);
        if (res.download.status === "complete") {
          notify(`Installed ${res.download.filename || "model"} from Hugging Face.`);
          onModelInstalled();
        } else if (res.download.status === "failed" && res.download.error) {
          notify(res.download.error, "error");
        }
      }).catch(() => {});
    }, 800);
    return () => window.clearInterval(timer);
  }, [download?.status, onModelInstalled]);

  const [startingFile, setStartingFile] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);

  const handleDownload = async (repoId: string, filename: string, projectorFilename?: string | null) => {
    if (startingFile) return;
    setStartingFile(filename);
    try {
      const res = await startHubDownload(repoId, filename, projectorFilename);
      if (res?.download) setDownload(res.download);
      notify(`Downloading ${filename}…`);
    } catch (error) {
      notify(error instanceof Error ? error.message : "Could not start Hugging Face download.", "error");
    } finally {
      setStartingFile(null);
    }
  };

  const dlBusy = download?.status === "downloading" || download?.status === "registering";
  const dlPct = download?.bytes && download?.downloaded ? Math.min(100, Math.round((download.downloaded / download.bytes) * 100)) : 0;
  const dlSpeedMb = download?.bytesPerSecond ? (download.bytesPerSecond / (1024 * 1024)).toFixed(1) : null;

  useEffect(() => {
    if (dlBusy) {
      const name = download.filename ? download.filename.split("/").pop() || download.filename : "Hub model";
      const pctText = download.bytes && download.downloaded ? `${dlPct}%` : download.phase || undefined;
      setExternalDownload("hub", {
        label: `Downloading ${name}`,
        detail: pctText,
        category: "discover",
      });
    } else {
      setExternalDownload("hub", null);
    }
    return () => setExternalDownload("hub", null);
  }, [dlBusy, dlPct, download.bytes, download.downloaded, download.filename, download.phase]);

  return (
    <section className="hub-discovery" aria-label="Discover models on Hugging Face">
      <div className="hub-discovery-header">
        <div>
          <h3>Discover on Hugging Face</h3>
          <p>Search GGUF, OpenVINO, and Apple MLX repositories with live hardware fit badges and 1-click installs.</p>
        </div>
        <SegmentedControl
          label="Model format"
          value={format}
          options={[
            { value: "gguf", label: "GGUF" },
            { value: "openvino", label: "OpenVINO" },
            { value: "mlx", label: "Apple MLX" },
          ]}
          onChange={(next) => {
            setFormat(next);
            if (results.length > 0 || query.trim()) {
              void runSearch(query, next);
            }
          }}
        />
      </div>

      <form className="hub-search-bar" onSubmit={handleSubmit}>
        <Input
          aria-label={`Search Hugging Face ${format.toUpperCase()} models`}
          placeholder={`Search Hugging Face ${format === "gguf" ? "GGUF" : format === "mlx" ? "Apple MLX" : "OpenVINO"} models (e.g. Qwen3, Gemma 4, DeepSeek, Llama)…`}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <Button type="submit" variant="primary" loading={searching}>
          {!searching ? <Search size={14} aria-hidden="true" /> : null}
          {searching ? "Searching…" : "Search"}
        </Button>
      </form>

      <div className="hub-chips">
        {QUICK_SEARCHES.map((chip) => (
          <ToggleChip
            key={chip}
            selected={query.toLowerCase() === chip.toLowerCase()}
            onClick={() => {
              setQuery(chip);
              void runSearch(chip);
            }}
          >
            {chip}
          </ToggleChip>
        ))}
      </div>

      {dlBusy ? (
        <div className="hub-download-banner" role="status">
          <div className="hub-download-banner-top">
            <div>
              <strong>{download.phase || `Downloading ${download.filename}`}</strong>
              <div>
                <small>
                  {download.repoId}
                  {download.bytes ? ` · ${formatGb(download.downloaded || 0)} / ${formatGb(download.bytes)} (${dlPct}%)` : ""}
                  {dlSpeedMb ? ` · ${dlSpeedMb} MB/s` : ""}
                </small>
              </div>
            </div>
            <Button
              variant="ghost"
              loading={cancelling}
              onClick={async () => {
                if (cancelling) return;
                setCancelling(true);
                try {
                  const res = await cancelHubDownload();
                  setDownload(res.download);
                } finally {
                  setCancelling(false);
                }
              }}
            >
              {!cancelling ? <X size={14} aria-hidden="true" /> : null}
              {cancelling ? "Cancelling…" : "Cancel"}
            </Button>
          </div>
          <div className="hub-download-bar" aria-hidden="true">
            <div className="hub-download-bar-fill" style={{ width: `${dlPct}%` }} />
          </div>
        </div>
      ) : null}

      {searchError ? <ErrorMessage>{searchError}</ErrorMessage> : null}

      {results.length > 0 ? (
        <div className="hub-results">
          {results.map((repo) => {
            const isOpen = expandedRepo === repo.repoId;
            const inspection = inspections[repo.repoId];
            const loadingFiles = inspectingRepo === repo.repoId;
            return (
              <article className="hub-repo-card" key={repo.repoId}>
                <button
                  type="button"
                  className="hub-repo-summary"
                  aria-expanded={isOpen}
                  onClick={() => void toggleRepo(repo.repoId)}
                >
                  <div className="hub-repo-title">
                    <strong>{repo.repoId}</strong>
                    <div className="hub-repo-meta">
                      <span>{formatCompact(repo.downloads)} downloads</span>
                      <span>·</span>
                      <span>{formatCompact(repo.likes)} likes</span>
                      {repo.supportsVision ? <span className="hub-tag">Vision</span> : null}
                      {repo.supportsReasoning ? <span className="hub-tag">Reasoning</span> : null}
                      {repo.gated ? <span className="hub-tag">Gated</span> : null}
                    </div>
                  </div>
                  <ChevronRight size={16} className="ui-caret" data-open={isOpen || undefined} aria-hidden="true" />
                </button>

                <Collapsible open={isOpen}>
                  <div className="hub-files-panel">
                    {format !== "gguf" ? (
                      <p className="hub-files-note">
                        {format === "mlx" ? "Apple MLX" : "OpenVINO"} repositories are multi-file exports. Copy{" "}
                        <code>{repo.repoId}</code> or import the downloaded folder via <strong>Add local model</strong> on the Text tab (1-click downloads are supported for GGUF).
                      </p>
                    ) : loadingFiles ? (
                      <p role="status" className="hub-files-note">
                        Inspecting GGUF quantizations and calculating GPU fit…
                      </p>
                    ) : inspection && inspection.files.length > 0 ? (
                      <>
                        {inspection.recommendedProjector ? (
                          <small className="hub-files-note">
                            Vision projector auto-paired: <code>{inspection.recommendedProjector}</code>
                          </small>
                        ) : null}
                        {inspection.files.slice(0, 10).map((file) => {
                          const isSharded = Boolean(file.sharded || (file.splitShards ?? 1) > 1);
                          return (
                          <div className="hub-file-row" key={file.path}>
                            <span className="hub-quant-pill">{file.quant}</span>
                            <span className="hub-file-name" title={file.filename}>
                              <span>{file.filename}</span>
                              {file.path === inspection.recommendedFile ? <Star size={14} weight="fill" className="hub-file-star" aria-label="Recommended quantization" /> : null}
                            </span>
                            <span className="hub-file-size">{formatGb(file.bytes)}</span>
                            <span className={`hub-fit-badge hub-fit-badge--${file.fit.verdict}`}>
                              {file.fit.label}
                            </span>
                            <Button
                              variant={file.path === inspection.recommendedFile ? "primary" : "secondary"}
                              loading={startingFile === file.path}
                              disabled={dlBusy || Boolean(startingFile) || (format === "gguf" && !ggufAvailable)}
                              title={isSharded ? `Downloads all ${file.splitShards} GGUF shards sequentially` : undefined}
                              onClick={() => void handleDownload(repo.repoId, file.path, inspection.recommendedProjector)}
                            >
                              {startingFile !== file.path ? <Download size={14} aria-hidden="true" /> : null}
                              {startingFile === file.path
                                ? "Starting…"
                                : isSharded
                                  ? `Download (${file.splitShards} shards)`
                                  : "Download"}
                            </Button>
                          </div>
                          );
                        })}
                      </>
                    ) : (
                      <p className="hub-files-note">
                        No downloadable GGUF weights found in this repository.
                      </p>
                    )}
                  </div>
                </Collapsible>
              </article>
            );
          })}
        </div>
      ) : hasSearched && !searching && !searchError ? (
        <p className="hub-files-note" role="status">
          No {format.toUpperCase()} models matched &ldquo;{query.trim() || "your query"}&rdquo;. Try another keyword or switch format.
        </p>
      ) : null}
    </section>
  );
}
