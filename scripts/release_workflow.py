"""Check release provenance before building, uploading, or publishing Fern."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile


VERSION = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?")
COMMIT = re.compile(r"[a-f0-9]{40}")
SHA256 = re.compile(r"[a-fA-F0-9]{64}")
RECEIPT = "fern-release-build.json"
CHECKSUMS = "SHA256SUMS.txt"


def command(*args, missing=None):
    result = subprocess.run(args, capture_output=True, text=True, encoding="utf-8")
    if result.returncode == 0:
        return result.stdout
    if missing is not None and missing(result.stderr.strip()):
        return None
    raise ValueError(f"{' '.join(args[:3])} failed: {result.stderr.strip()}")


def release(tag):
    response = command("gh", "release", "view", tag, "--json", "tagName,isDraft,targetCommitish,assets",
                       missing=lambda error: error.lower().removeprefix("gh: ") == "release not found")
    return json.loads(response) if response is not None else None


def tag_commit(tag):
    # ls-remote distinguishes a missing ref from a transport error and peels annotated tags.
    ref = f"refs/tags/{tag}"
    response = command("git", "ls-remote", "--tags", "origin", ref, f"{ref}^{{}}")
    refs = {name: sha for sha, name in (line.split("\t") for line in response.splitlines())}
    return refs.get(f"{ref}^{{}}", refs.get(ref))


def read_source(source, file):
    return command("git", "show", f"{source}:{file}")


def source_version(source):
    root = json.loads(read_source(source, "package.json"))["version"]
    desktop = json.loads(read_source(source, "apps/desktop/package.json"))["version"]
    if not isinstance(root, str) or not VERSION.fullmatch(root) or root != desktop:
        raise ValueError(f"Package versions must agree: root={root}, desktop={desktop}")
    return root


def release_notes(source, version):
    changelog = read_source(source, "CHANGELOG.md")
    match = re.search(rf"^## \[{re.escape(version)}\][^\n]*\n(.*?)(?=^## \[|\Z)",
                      changelog, flags=re.M | re.S)
    if not match or not match[1].strip():
        raise ValueError(f"CHANGELOG.md needs release notes for {version}")
    return match[1].strip() + "\n"


def verify_target(tag, source, mode, current, tagged_source):
    if tagged_source is not None and tagged_source != source:
        raise ValueError(f"{tag} points to {tagged_source}, expected {source}")
    if current is None:
        if mode in {"extras", "tested"}:
            raise ValueError(f"{mode} requires an existing release for {tag}")
        return
    if current["tagName"] != tag:
        raise ValueError(f"GitHub returned a different release for {tag}")
    if current["isDraft"]:
        if current["targetCommitish"] != source:
            raise ValueError(f"The draft for {tag} must target {source}")
    elif mode != "extras" or tagged_source is None:
        raise ValueError(f"{tag} is already public; only an explicit same-source platform rebuild may update it")


def plan(source, event_tag, requested_tag, mode, tested_digest):
    if not COMMIT.fullmatch(source):
        raise ValueError("Expected a full source commit")
    if tested_digest and not SHA256.fullmatch(tested_digest):
        raise ValueError("Expected a 64-character Windows installer SHA-256")
    if event_tag and requested_tag and event_tag != requested_tag:
        raise ValueError(f"The requested tag {requested_tag} differs from the pushed tag {event_tag}")
    tag = event_tag or requested_tag or f"v{source_version(source)}"
    if not tag.startswith("v") or not VERSION.fullmatch(tag[1:]):
        raise ValueError(f"Invalid Fern release tag: {tag}")
    if mode == "tested":
        current = release(tag)
        if current is None or not current["isDraft"]:
            raise ValueError(f"Expected a staged draft for {tag}")
        target = current["targetCommitish"]
        if not COMMIT.fullmatch(target):
            raise ValueError("The tested draft must name an exact source commit")
        ancestry = command("git", "merge-base", "--is-ancestor", target, source, missing=lambda error: not error)
        if ancestry is None:
            raise ValueError(f"The staged source {target} is outside the selected commit's history")
        source = target
    version = source_version(source)
    if tag != f"v{version}":
        raise ValueError(f"{tag} does not match package version {version}")
    if mode != "verify":
        verify_target(tag, source, mode, release(tag), tag_commit(tag))
        if mode != "extras":
            release_notes(source, version)
    return {"tag": tag, "source": source, "version": version, "mode": mode}


def asset_paths(version, mode):
    paths = {
        "fern-linux-appimage": (f"Fern-{version}-x86_64.AppImage", "latest-linux.yml"),
        "fern-macos-arm64": (f"Fern-{version}-macOS-arm64-preview.zip", "latest-mac.yml"),
    }
    if mode != "extras":
        paths.update({
            "fern-windows": (f"Fern-Setup-{version}.exe", f"Fern-Setup-{version}.exe.blockmap", "latest.yml"),
            "fern-omarchy": (f"fern-{version}-1-x86_64.pkg.tar.zst",),
        })
    return [Path(folder) / name for folder, names in paths.items() for name in names]


def fingerprint(path):
    size = path.stat().st_size
    if not size:
        raise ValueError(f"Empty release artifact: {path.name}")
    with path.open("rb") as stream:
        return {"size": size, "digest": "sha256:" + hashlib.file_digest(stream, "sha256").hexdigest()}


def remote_fingerprints(current):
    return {asset["name"]: {"size": asset["size"], "digest": asset["digest"]}
            for asset in current["assets"]}


def verify_assets(expected, actual):
    for name, match in expected.items():
        if actual.get(name) != match:
            raise ValueError(f"Release asset differs from its verified build: {name}")


def write_checksums(path, actual):
    rows = []
    for name, asset in sorted(actual.items()):
        digest = asset["digest"] or ""
        if name != CHECKSUMS and digest.startswith("sha256:") and SHA256.fullmatch(digest[7:]):
            rows.append(f"{digest[7:]}  {name}")
    path.write_text("\n".join(rows) + "\n", encoding="utf-8")


def publish(build, root, tested_digest):
    tag, source, version, mode = (build[key] for key in ("tag", "source", "version", "mode"))
    if source_version(source) != version or tag != f"v{version}":
        raise ValueError("The release plan no longer matches the source manifests")
    current = release(tag)
    tagged_source = tag_commit(tag)
    verify_target(tag, source, mode, current, tagged_source)
    with tempfile.TemporaryDirectory(prefix="fern-release-") as scratch:
        temp = Path(scratch)
        checksums = temp / CHECKSUMS
        if mode == "tested":
            receipt = json.loads(command("gh", "release", "download", tag, "--pattern", RECEIPT, "--output", "-"))
            required = {path.name for path in asset_paths(version, "build")}
            expected = receipt["assets"]
            if receipt["tag"] != tag or receipt["source"] != source or expected.keys() != required:
                raise ValueError("The release receipt does not match the staged source and platform matrix")
            if expected[f"Fern-Setup-{version}.exe"]["digest"] != f"sha256:{tested_digest.lower()}":
                raise ValueError("The tested Windows digest does not match the build receipt")
            verify_assets(expected, remote_fingerprints(current))
        else:
            files = [root / path for path in asset_paths(version, mode)]
            expected = {path.name: fingerprint(path) for path in files}
            if mode != "extras":
                notes = temp / "release-notes.md"
                notes.write_text(release_notes(source, version), encoding="utf-8")
                receipt = temp / RECEIPT
                receipt.write_text(json.dumps({"tag": tag, "source": source, "runId": os.environ["GITHUB_RUN_ID"],
                                               "assets": expected}, indent=2) + "\n", encoding="utf-8")
                files.append(receipt)
                expected = {**expected, RECEIPT: fingerprint(receipt)}
                if current is None:
                    command("gh", "release", "create", tag, "--draft", "--target", source,
                            "--title", f"Fern {tag}", "--notes-file", str(notes))
                else:
                    command("gh", "release", "edit", tag, "--notes-file", str(notes))
            command("gh", "release", "upload", tag, *map(str, files), "--clobber")
        current = release(tag)
        verify_target(tag, source, mode, current, tag_commit(tag))
        actual = remote_fingerprints(current)
        verify_assets(expected, actual)
        write_checksums(checksums, actual)
        command("gh", "release", "upload", tag, str(checksums), "--clobber")
        if mode in {"build", "tested"}:
            command("gh", "release", "edit", tag, "--draft=false", "--latest")
            if tag_commit(tag) != source:
                raise ValueError(f"The published tag {tag} does not resolve to {source}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("plan", "publish"))
    args = parser.parse_args()
    env = os.environ
    tested_digest = env.get("TESTED_WINDOWS_SHA256", "")
    if args.operation == "plan":
        flags = {"verify": env.get("VERIFY_ONLY") == "true", "extras": env.get("ONLY_EXTRAS") == "true",
                 "stage": env.get("STAGE_ONLY") == "true", "tested": bool(tested_digest)}
        enabled = [mode for mode, active in flags.items() if active]
        if len(enabled) > 1:
            raise ValueError("Choose only one of verify, stage, tested promotion, or extra platforms")
        source = command("git", "rev-parse", f"{env['GITHUB_SHA']}^{{commit}}").strip()
        build = plan(source, env["GITHUB_REF_NAME"] if env.get("GITHUB_REF_TYPE") == "tag" else "",
                     env.get("RELEASE_TAG", ""), enabled[0] if enabled else "build", tested_digest)
        with Path(env["GITHUB_OUTPUT"]).open("a", encoding="utf-8") as output:
            for key, value in build.items():
                print(f"{key}={value}", file=output)
        print(json.dumps(build))
    else:
        build = {key: env[f"RELEASE_{key.upper()}"] for key in ("tag", "source", "version", "mode")}
        publish(build, Path("release-artifacts"), tested_digest)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError) as error:
        raise SystemExit(str(error)) from error
