"""Safely jailed read-only project workspace file browser & reader for Fern Smart Project Folders."""
from __future__ import annotations

import os
from pathlib import Path
from typing import Any

_IGNORED_DIRS = {
    ".git",
    "node_modules",
    ".venv",
    "venv",
    "__pycache__",
    "dist",
    "build",
    "out",
    ".next",
    ".cache",
    "target",
    ".idea",
    ".vscode",
}

_ALLOWED_TEXT_EXTS = {
    ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".rs", ".go", ".java", ".kt",
    ".c", ".cpp", ".h", ".hpp", ".cs", ".rb", ".php", ".swift", ".sh", ".ps1",
    ".json", ".yaml", ".yml", ".toml", ".ini", ".md", ".txt", ".csv",
    ".html", ".htm", ".css", ".scss", ".sql", ".xml", ".svg", ".dockerfile",
}

_ALLOWED_EXTENSIONLESS_NAMES = {
    "dockerfile", "makefile", "rakefile", "gemfile", "procfile", "justfile",
    "readme", "license", "licence", "changelog", "authors", "contributing", "notice",
}

_BLOCKED_SECRET_NAMES = {
    ".env", ".npmrc", ".netrc", ".pypirc", ".git-credentials",
    "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa", "credentials", "credentials.json",
    "authorized_keys", "known_hosts", "kubeconfig", "shadow", "passwd",
    "mcp.json", "secrets.json", "secrets.yaml", "secrets.yml", "token.json",
    "service-account.json", "terraform.tfstate", ".htpasswd",
}
_BLOCKED_SECRET_EXTS = {
    ".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".env", ".kdbx", ".ovpn",
    ".tfvars", ".ppk",
}

_FERN_ROOT = Path(__file__).resolve().parents[1]
_FERN_PROTECTED_DIRS = tuple((_FERN_ROOT / sub).resolve() for sub in ("data", "models", ".cache", ".runtime"))


def _clean_segment(name: str) -> str:
    # Strip trailing dots and spaces so Windows filename normalization (e.g. "id_rsa.", "server.pem.")
    # cannot bypass secret or extension checks.
    return name.rstrip(". ").lower()


def _is_blocked_secret_file(path: Path) -> bool:
    clean = _clean_segment(path.name)
    if not clean:
        return True
    if clean in _BLOCKED_SECRET_NAMES or clean.startswith(".env.") or clean.startswith(".env"):
        return True
    if clean.endswith("_history") or clean in (".bash_history", ".zsh_history", ".python_history"):
        return True
    suffix = Path(clean).suffix.lower()
    if suffix in _BLOCKED_SECRET_EXTS:
        return True
    return False


def _is_allowed_text_file(path: Path) -> bool:
    if _is_blocked_secret_file(path):
        return False
    clean = _clean_segment(path.name)
    if not clean:
        return False
    suffix = Path(clean).suffix.lower()
    if suffix:
        return suffix in _ALLOWED_TEXT_EXTS
    return clean in _ALLOWED_EXTENSIONLESS_NAMES


def _resolve_root(workspace_path: str) -> Path:
    raw = str(workspace_path or "").strip()
    if not raw:
        raise ValueError("Provide a local workspace folder path.")
    if raw.startswith("\\\\") or raw.startswith("//"):
        raise ValueError("Network/UNC paths cannot be used as a project workspace.")
    root = Path(raw).expanduser().resolve()
    if not root.exists() or not root.is_dir():
        raise ValueError(f"Workspace directory not found: {raw}")
    if root.parent == root:
        raise ValueError("Filesystem root cannot be used as a project workspace.")
    try:
        home = Path.home().resolve()
    except Exception:
        home = None
    if home is not None and root == home:
        raise ValueError("Choose a specific project subfolder rather than your home directory.")
    # Block Fern's own internal data/model/runtime directories (e.g., data/mcp.json).
    for protected in _FERN_PROTECTED_DIRS:
        if root == protected or root.is_relative_to(protected):
            raise ValueError("Fern internal storage directories cannot be used as a project workspace.")
    # Reject sensitive OS / hidden directories across any drive letter (e.g., ~/.ssh, /etc, X:\Windows, AppData).
    lower_str = str(root).lower().replace("\\", "/")
    blocked_prefixes = ("/etc", "/proc", "/sys", "/dev", "/private/etc")
    if any(lower_str == p or lower_str.startswith(p + "/") for p in blocked_prefixes):
        raise ValueError("System directories cannot be used as a project workspace.")
    clean_parts = [_clean_segment(part) for part in root.parts]
    if len(clean_parts) >= 2 and clean_parts[1] in ("windows", "programdata", "program files", "program files (x86)"):
        raise ValueError("System directories cannot be used as a project workspace.")
    sensitive_dirs = {".ssh", ".aws", ".kube", ".gnupg", ".docker", ".azure", ".gcloud", ".config"}
    if any(part in sensitive_dirs for part in clean_parts):
        raise ValueError("Sensitive configuration directories cannot be used as a project workspace.")
    if "appdata" in clean_parts:
        appdata_idx = clean_parts.index("appdata")
        # Allow temporary scratch/test directories under AppData/Local/Temp/<dir>,
        # while blocking AppData itself and all Roaming/Local app profiles.
        tail = clean_parts[appdata_idx + 1 :]
        if not (len(tail) >= 3 and tail[0] == "local" and tail[1] == "temp"):
            raise ValueError("Sensitive configuration directories cannot be used as a project workspace.")
    return root


def list_project_files(workspace_path: str, *, query: str = "", limit: int = 30) -> list[dict[str, Any]]:
    root = _resolve_root(workspace_path)
    q = str(query or "").strip().lower()
    cap = max(1, min(int(limit or 30), 80))
    matches: list[dict[str, Any]] = []
    scanned = 0

    for current, dirs, files in os.walk(root):
        dirs[:] = sorted(d for d in dirs if d not in _IGNORED_DIRS and not d.startswith("."))
        for filename in sorted(files):
            scanned += 1
            if scanned > 6000:
                return matches
            full = Path(current) / filename
            if full.is_symlink():
                try:
                    resolved_target = full.resolve()
                    if not resolved_target.is_relative_to(root):
                        continue
                except OSError:
                    continue
            if not _is_allowed_text_file(full):
                continue
            try:
                rel = full.relative_to(root).as_posix()
            except ValueError:
                continue
            if q and q not in rel.lower():
                continue
            try:
                size = full.stat().st_size
            except OSError:
                continue
            if size > 512_000:
                continue
            matches.append({"path": rel, "name": filename, "size": size})
            if len(matches) >= cap:
                return matches
    return matches


def read_project_file(workspace_path: str, relative_path: str, *, max_bytes: int = 120_000) -> dict[str, Any]:
    root = _resolve_root(workspace_path)
    rel = str(relative_path or "").strip().replace("\\", "/")
    parts = Path(rel).parts
    if not rel or rel.startswith("/") or ".." in parts:
        raise ValueError("Invalid relative file path.")
    # Reject dot-directories and ignored directories in the requested relative path.
    for part in parts[:-1]:
        cleaned_dir = _clean_segment(part)
        if cleaned_dir in _IGNORED_DIRS or cleaned_dir.startswith("."):
            raise ValueError("Hidden or ignored directories cannot be accessed in project workspace.")
    if _clean_segment(parts[-1]).startswith("."):
        raise ValueError("Hidden files cannot be attached as chat context.")
    target = (root / rel).resolve()
    if not target.is_relative_to(root):
        raise ValueError("Access outside the configured project workspace is blocked.")
    # Also verify resolved relative parts (defeats symlinks pointing into dot-dirs inside root).
    resolved_rel = target.relative_to(root)
    for part in resolved_rel.parts[:-1]:
        if _clean_segment(part) in _IGNORED_DIRS or _clean_segment(part).startswith("."):
            raise ValueError("Hidden or ignored directories cannot be accessed in project workspace.")
    if not target.is_file():
        raise ValueError(f"File not found in workspace: {rel}")
    if _is_blocked_secret_file(target):
        raise ValueError("Environment and credential files (.env, private keys) cannot be attached as chat context.")
    if not _is_allowed_text_file(target):
        raise ValueError("Binary or unsupported files cannot be attached as text context.")

    limit = max(1, int(max_bytes))
    try:
        file_size = target.stat().st_size
        with target.open("rb") as fh:
            raw = fh.read(limit + 1)
    except OSError as exc:
        raise ValueError(f"Could not read file in workspace: {rel}") from exc
    if b"\x00" in raw[:4096]:
        raise ValueError("Binary files cannot be attached as text context.")
    truncated = len(raw) > limit
    text = raw[:limit].decode("utf-8", errors="replace")
    return {
        "path": resolved_rel.as_posix(),
        "name": target.name,
        "content": text,
        "size": file_size,
        "truncated": truncated,
    }
