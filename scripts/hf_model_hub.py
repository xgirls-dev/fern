"""Live Hugging Face GGUF search, quant inspection, VRAM fit estimation, and managed downloads."""
from __future__ import annotations

import hashlib
import json
import os
import re
import threading
import time
import urllib.parse
import urllib.request
import uuid
from pathlib import Path
from typing import Any, Callable

import gguf_metadata
import hardware_inventory

HF_API_BASE = "https://huggingface.co/api"
HF_RESOLVE_BASE = "https://huggingface.co"
_REPO_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._-]*$")
_SPLIT_SHARD_PATTERN = re.compile(r"-(\d{5})-of-(\d{5})\.gguf$", re.IGNORECASE)
_QUANT_PREFERENCE = ("Q4_K_M", "Q4_0", "IQ4_XS", "Q5_K_M", "Q6_K", "Q8_0", "Q4_K_S", "Q3_K_M")


def _hf_headers(token: str | None = None) -> dict[str, str]:
    headers = {"User-Agent": "Fern/1.0", "Accept": "application/json"}
    auth = token or os.environ.get("HF_TOKEN", "").strip()
    if auth:
        headers["Authorization"] = f"Bearer {auth}"
    return headers


def _http_get_json(url: str, *, timeout: float = 12.0, token: str | None = None) -> Any:
    req = urllib.request.Request(url, headers=_hf_headers(token))
    with urllib.request.urlopen(req, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8"))


def normalize_repo_id(value: str) -> str:
    raw = value.strip()
    if raw.startswith(("https://", "http://")):
        parsed = urllib.parse.urlsplit(raw)
        parts = [p for p in parsed.path.strip("/").split("/") if p]
        if parsed.hostname not in ("huggingface.co", "www.huggingface.co") or len(parts) < 2:
            raise ValueError("Enter a Hugging Face repo as owner/model or paste its huggingface.co URL.")
        raw = f"{parts[0]}/{parts[1]}"
    if not _REPO_PATTERN.fullmatch(raw):
        raise ValueError("Enter a valid Hugging Face repository (owner/model).")
    return raw


def search_gguf_models(query: str, *, limit: int = 12, fmt: str = "gguf", token: str | None = None) -> list[dict[str, Any]]:
    cleaned = query.strip()
    capped = max(1, min(int(limit), 30))
    normalized_fmt = fmt.strip().lower() if isinstance(fmt, str) else "gguf"
    if normalized_fmt not in ("gguf", "openvino", "mlx"):
        normalized_fmt = "gguf"
    params: dict[str, str] = {
        "sort": "downloads",
        "direction": "-1",
        "limit": str(capped),
    }
    if normalized_fmt == "gguf":
        params["filter"] = "gguf"
    elif normalized_fmt == "openvino":
        params["filter"] = "openvino"
    elif normalized_fmt == "mlx":
        params["filter"] = "mlx"
    if cleaned:
        params["search"] = cleaned
    url = f"{HF_API_BASE}/models?{urllib.parse.urlencode(params)}"
    rows = _http_get_json(url, token=token)
    if not isinstance(rows, list):
        return []
    results: list[dict[str, Any]] = []
    for item in rows:
        if not isinstance(item, dict):
            continue
        repo_id = str(item.get("id") or item.get("modelId") or "").strip()
        if "/" not in repo_id:
            continue
        author, name = repo_id.split("/", 1)
        tags = [str(t) for t in (item.get("tags") or []) if isinstance(t, str)]
        lower_tags = {t.lower() for t in tags}
        results.append({
            "repoId": repo_id,
            "author": author,
            "name": name,
            "format": normalized_fmt,
            "downloads": int(item.get("downloads") or 0),
            "likes": int(item.get("likes") or 0),
            "lastModified": item.get("lastModified"),
            "gated": bool(item.get("gated")),
            "supportsVision": bool(lower_tags & {"image-text-to-text", "vision", "multimodal"}) or "vl" in name.lower(),
            "supportsReasoning": any(k in name.lower() for k in ("r1", "qwq", "thinking", "reason")),
            "tags": tags[:8],
        })
    return results


def inspect_gguf_repo(
    repo_id: str,
    *,
    context_size: int = 8192,
    hardware: dict[str, Any] | None = None,
    token: str | None = None,
) -> dict[str, Any]:
    repo = normalize_repo_id(repo_id)
    url = f"{HF_API_BASE}/models/{urllib.parse.quote(repo, safe='/')}/tree/main?recursive=1"
    tree = _http_get_json(url, token=token)
    if not isinstance(tree, list):
        raise ValueError("Could not read files from this Hugging Face repository.")

    hw = hardware or hardware_inventory.probe_hardware()
    projectors: list[dict[str, Any]] = []
    weights: list[dict[str, Any]] = []
    shard_groups: dict[tuple[str, int], list[tuple[int, str, int, str | None]]] = {}
    standalone_entries: list[tuple[str, int, str | None]] = []

    for entry in tree:
        if not isinstance(entry, dict) or entry.get("type") != "file":
            continue
        rel = str(entry.get("path") or "").strip()
        if not rel.lower().endswith(".gguf"):
            continue
        lfs = entry.get("lfs") if isinstance(entry.get("lfs"), dict) else {}
        size = int(lfs.get("size") or entry.get("size") or 0)
        if size <= 0:
            continue
        oid = str(lfs.get("oid") or "").strip().lower() or None
        filename = Path(rel).name
        if "mmproj" in filename.lower():
            projectors.append({
                "path": rel,
                "filename": filename,
                "bytes": size,
                "quant": gguf_metadata.quantization_label(filename=filename),
                **({"sha256": oid} if oid and len(oid) == 64 else {}),
            })
            continue
        shard_match = _SPLIT_SHARD_PATTERN.search(rel)
        if shard_match:
            shard_idx = int(shard_match.group(1))
            shard_total = int(shard_match.group(2))
            prefix = rel[:shard_match.start()]
            shard_groups.setdefault((prefix, shard_total), []).append((shard_idx, rel, size, oid))
        else:
            standalone_entries.append((rel, size, oid))

    for rel, size, oid in standalone_entries:
        filename = Path(rel).name
        quant = gguf_metadata.quantization_label(filename=filename)
        fit = hardware_inventory.estimate_model_fit(size, context_size=context_size, hardware=hw)
        weights.append({
            "path": rel,
            "filename": filename,
            "bytes": size,
            "quant": quant,
            "splitShards": 1,
            "sharded": False,
            "fit": fit,
            **({"sha256": oid} if oid and len(oid) == 64 else {}),
        })

    for (_prefix, shard_total), shards in shard_groups.items():
        shards.sort(key=lambda item: item[0])
        first = next((item for item in shards if item[0] == 1), None)
        if first is None:
            continue
        rel = first[1]
        filename = Path(rel).name
        total_bytes = sum(item[2] for item in shards)
        shard_paths = [item[1] for item in shards]
        quant = gguf_metadata.quantization_label(filename=filename)
        fit = hardware_inventory.estimate_model_fit(total_bytes, context_size=context_size, hardware=hw)
        weights.append({
            "path": rel,
            "filename": filename,
            "bytes": total_bytes,
            "quant": quant,
            "splitShards": shard_total,
            "sharded": shard_total > 1,
            "shardFilenames": shard_paths,
            "fit": fit,
        })

    def _rank(item: dict[str, Any]) -> tuple[int, int, int]:
        verdict_order = {"full-gpu": 0, "partial-offload": 1, "cpu-only": 2, "too-large": 3}
        q_idx = _QUANT_PREFERENCE.index(item["quant"]) if item["quant"] in _QUANT_PREFERENCE else 99
        return (verdict_order.get(item["fit"]["verdict"], 4), q_idx, item["bytes"])

    weights.sort(key=_rank)
    projectors.sort(key=lambda p: p["bytes"])
    recommended = next((w["path"] for w in weights if not w["sharded"]), weights[0]["path"] if weights else None)
    recommended_projector = projectors[0]["path"] if projectors else None
    return {
        "repoId": repo,
        "contextSize": context_size,
        "recommendedFile": recommended,
        "recommendedProjector": recommended_projector,
        "files": weights,
        "projectors": projectors,
    }


class HubDownloadManager:
    """Managed single-flight resumable downloader for arbitrary Hugging Face GGUF files."""

    def __init__(self, target_root: Path, on_registered: Callable[[str, str | None], dict[str, Any]]) -> None:
        self._root = target_root
        self._on_registered = on_registered
        self._lock = threading.Lock()
        self._cancel: threading.Event | None = None
        self._state: dict[str, Any] = {"status": "idle"}

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            return dict(self._state)

    def busy(self) -> bool:
        with self._lock:
            return self._state.get("status") in ("downloading", "registering")

    def cancel(self) -> dict[str, Any]:
        with self._lock:
            if self._cancel is not None:
                self._cancel.set()
            return dict(self._state)

    def start(self, repo_id: str, filename: str, *, projector_filename: str | None = None) -> dict[str, Any]:
        repo = normalize_repo_id(repo_id)
        for candidate in (filename, projector_filename):
            if candidate is None:
                continue
            if (
                not isinstance(candidate, str)
                or not candidate.lower().endswith(".gguf")
                or ".." in candidate
                or "\\" in candidate
                or candidate.startswith("/")
                or os.path.isabs(candidate)
            ):
                raise ValueError("Choose a valid .gguf file from the repository.")
        with self._lock:
            if self._state.get("status") in ("downloading", "registering"):
                raise RuntimeError("A Hugging Face model download is already in progress.")
            job_id = uuid.uuid4().hex[:12]
            cancel = threading.Event()
            self._cancel = cancel
            self._state = {
                "id": job_id,
                "status": "downloading",
                "repoId": repo,
                "filename": filename,
                "projectorFilename": projector_filename,
                "phase": f"Downloading {Path(filename).name}…",
                "downloaded": 0,
                "bytes": 0,
                "bytesPerSecond": 0,
                "error": None,
                "modelId": None,
            }
        thread = threading.Thread(
            target=self._run,
            args=(job_id, repo, filename, projector_filename, cancel),
            name=f"fern-hf-dl-{job_id}",
            daemon=True,
        )
        thread.start()
        return self.snapshot()

    def _download_single(
        self,
        repo: str,
        rel_path: str,
        destination: Path,
        cancel: threading.Event,
        offset_bytes: int,
        total_expected: int,
        *,
        expected_sha256: str | None = None,
    ) -> int:
        destination.parent.mkdir(parents=True, exist_ok=True)
        partial = destination.with_name(destination.name + ".part")
        etag_file = partial.with_name(partial.name + ".etag")
        existing = partial.stat().st_size if partial.is_file() else 0
        saved_etag = ""
        if existing > 0 and etag_file.is_file():
            try:
                saved_etag = etag_file.read_text(encoding="utf-8").strip()
            except OSError:
                saved_etag = ""
        url = f"{HF_RESOLVE_BASE}/{urllib.parse.quote(repo, safe='/')}/resolve/main/{urllib.parse.quote(rel_path, safe='/')}"
        started = time.monotonic()
        written_this_session = 0

        def _open_stream(byte_offset: int, if_range: str = ""):
            hdrs = _hf_headers()
            if byte_offset > 0:
                hdrs["Range"] = f"bytes={byte_offset}-"
                if if_range:
                    hdrs["If-Range"] = if_range
            req = urllib.request.Request(url, headers=hdrs)
            return urllib.request.urlopen(req, timeout=30)

        try:
            response = _open_stream(existing, saved_etag)
        except urllib.error.HTTPError as err:
            if err.code == 416 and existing > 0:
                # Partial file exceeded/mismatched upstream length: discard stale .part and restart cleanly.
                partial.unlink(missing_ok=True)
                etag_file.unlink(missing_ok=True)
                existing = 0
                saved_etag = ""
                response = _open_stream(0)
            else:
                raise

        resp_etag = (response.headers.get("ETag") or "").strip()
        status = getattr(response, "status", 200)
        if status == 206 and existing > 0:
            content_range = (response.headers.get("Content-Range") or "").strip()
            range_ok = content_range.lower().startswith(f"bytes {existing}-")
            etag_mismatch = bool(saved_etag and resp_etag and saved_etag != resp_etag)
            if not range_ok or etag_mismatch:
                response.close()
                partial.unlink(missing_ok=True)
                etag_file.unlink(missing_ok=True)
                existing = 0
                saved_etag = ""
                response = _open_stream(0)
                resp_etag = (response.headers.get("ETag") or "").strip()
                status = getattr(response, "status", 200)

        with response:
            if status == 206 and existing > 0:
                mode = "ab"
                content_len = int(response.headers.get("Content-Length") or 0)
                file_total = existing + content_len if content_len > 0 else 0
            else:
                existing = 0
                mode = "wb"
                file_total = int(response.headers.get("Content-Length") or 0)
                if resp_etag:
                    try:
                        etag_file.write_text(resp_etag, encoding="utf-8")
                    except OSError:
                        pass
                else:
                    etag_file.unlink(missing_ok=True)
            known_total = max(total_expected, offset_bytes + file_total)
            with self._lock:
                self._state["bytes"] = known_total
            with partial.open(mode) as handle:
                while True:
                    if cancel.is_set():
                        raise InterruptedError("Download cancelled.")
                    chunk = response.read(512 * 1024)
                    if not chunk:
                        break
                    handle.write(chunk)
                    existing += len(chunk)
                    written_this_session += len(chunk)
                    elapsed = max(0.05, time.monotonic() - started)
                    with self._lock:
                        self._state["downloaded"] = offset_bytes + existing
                        self._state["bytesPerSecond"] = int(written_this_session / elapsed)

        if file_total > 0 and existing != file_total:
            raise RuntimeError(f"Download truncated ({existing} of {file_total} bytes received). Retry to resume.")
        # Verify GGUF magic header (and optional LFS SHA-256 digest) before promoting partial file.
        with partial.open("rb") as verify_fh:
            magic = verify_fh.read(4)
            if magic != b"GGUF":
                partial.unlink(missing_ok=True)
                etag_file.unlink(missing_ok=True)
                raise RuntimeError("Downloaded file is not a valid GGUF binary (bad header).")
            if expected_sha256 and len(expected_sha256) == 64:
                hasher = hashlib.sha256()
                hasher.update(magic)
                while True:
                    if cancel.is_set():
                        raise InterruptedError("Download cancelled.")
                    buf = verify_fh.read(1024 * 1024)
                    if not buf:
                        break
                    hasher.update(buf)
                actual = hasher.hexdigest().lower()
                if actual != expected_sha256.lower():
                    partial.unlink(missing_ok=True)
                    etag_file.unlink(missing_ok=True)
                    raise RuntimeError("Downloaded GGUF file failed SHA-256 integrity verification.")
        partial.replace(destination)
        etag_file.unlink(missing_ok=True)
        return existing

    def _resolve_repo_files(self, repo: str, filename: str, projector_filename: str | None) -> tuple[list[tuple[str, int, str | None]], tuple[str, int, str | None] | None]:
        """Resolve all GGUF shards + expected LFS SHA-256 digests when available."""
        shard_match = _SPLIT_SHARD_PATTERN.search(filename)
        expected_shards: list[str]
        if shard_match:
            total_shards = int(shard_match.group(2))
            prefix = filename[:shard_match.start()]
            expected_shards = [f"{prefix}-{idx:05d}-of-{total_shards:05d}.gguf" for idx in range(1, total_shards + 1)]
        else:
            expected_shards = [filename]

        size_and_oid: dict[str, tuple[int, str | None]] = {}
        try:
            url = f"{HF_API_BASE}/models/{urllib.parse.quote(repo, safe='/')}/tree/main?recursive=1"
            tree = _http_get_json(url, timeout=10.0)
            if isinstance(tree, list):
                for entry in tree:
                    if not isinstance(entry, dict) or entry.get("type") != "file":
                        continue
                    rel = str(entry.get("path") or "").strip()
                    lfs = entry.get("lfs") if isinstance(entry.get("lfs"), dict) else {}
                    sz = int(lfs.get("size") or entry.get("size") or 0)
                    oid = str(lfs.get("oid") or "").strip().lower() or None
                    if oid and len(oid) != 64:
                        oid = None
                    if rel:
                        size_and_oid[rel] = (sz, oid)
        except Exception:
            pass

        model_items = [(rel, *size_and_oid.get(rel, (0, None))) for rel in expected_shards]
        proj_item = (projector_filename, *size_and_oid.get(projector_filename, (0, None))) if projector_filename else None
        return model_items, proj_item

    def _run(self, job_id: str, repo: str, filename: str, projector_filename: str | None, cancel: threading.Event) -> None:
        slug = re.sub(r"[^A-Za-z0-9._-]+", "-", repo).strip("-").lower()
        folder = self._root / slug
        model_dest = folder / Path(filename).name
        proj_dest = (folder / Path(projector_filename).name) if projector_filename else None
        try:
            model_items, proj_item = self._resolve_repo_files(repo, filename, projector_filename)
            total_expected = sum(sz for _, sz, _ in model_items) + (proj_item[1] if proj_item else 0)
            done_bytes = 0
            total_shards = len(model_items)
            for idx, (rel_path, _sz, oid) in enumerate(model_items, start=1):
                dest = folder / Path(rel_path).name
                if total_shards > 1:
                    with self._lock:
                        self._state["phase"] = f"Downloading shard {idx}/{total_shards}: {dest.name}…"
                done_bytes += self._download_single(
                    repo,
                    rel_path,
                    dest,
                    cancel,
                    done_bytes,
                    total_expected,
                    expected_sha256=oid,
                )
            if proj_dest and proj_item:
                with self._lock:
                    self._state["phase"] = f"Downloading vision projector {proj_dest.name}…"
                self._download_single(
                    repo,
                    proj_item[0],
                    proj_dest,
                    cancel,
                    done_bytes,
                    max(total_expected, done_bytes),
                    expected_sha256=proj_item[2],
                )
            with self._lock:
                self._state.update(status="registering", phase="Verifying GGUF metadata…")
            registered = self._on_registered(str(model_dest), str(proj_dest) if proj_dest else None)
            with self._lock:
                self._state.update(
                    status="complete",
                    phase="Installed and ready.",
                    modelId=registered.get("id"),
                    error=None,
                )
        except InterruptedError:
            with self._lock:
                self._state.update(status="cancelled", phase="Download paused (partial file kept).", error=None)
        except Exception as error:
            with self._lock:
                self._state.update(status="failed", phase="Download failed.", error=str(error)[:600])
        finally:
            with self._lock:
                if self._cancel is cancel:
                    self._cancel = None
