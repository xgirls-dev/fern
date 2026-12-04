# Contributing

Thanks for helping improve Fern.

## Scope

Fern provides separate image, text, and audio workspaces. Image model families
include Flux.2 Klein, FLUX.3 Klein, Qwen Image 2.1 Turbo, and Tame Pony SDXL;
text and speech models use their own OpenVINO runtimes. Model integrations must
preserve the workspace boundaries, verify pinned model downloads, expose only
supported controls, and report device/runtime limitations clearly. Keep
contributions focused on those integrations, performance, desktop experience,
installation, reliability, accessibility, and docs.

## Development workflow

1. Fetch and prune `origin`. Start from the latest `origin/main`.
2. Install the Node and Python dependencies described in `README.md`.
3. Make a focused change with no generated models, outputs, runtimes, or release
   binaries.
4. Run `npm run check`.
5. For maintainer work, push the verified change directly to `main` without
   force-pushing. If `main` advances while you work, sync and verify your change
   again before pushing. Record the new commit and acceptance percentage in
   the Fern roadmap after each push.

Verify the active GitHub account before posting or publishing on Fern’s behalf.

External contributors without write access can open a pull request from their
fork. Include the behavior change and how you verified it.

GPU generation is intentionally not part of CI. If a change affects inference,
include the tested device, resolution, steps, and observed result in the
verification notes.

## Desktop chat smoke test

Run `npm run test:electron --workspace @fern/desktop` for the source-built
desktop app. To verify a package, set `FERN_E2E_EXECUTABLE` to the absolute path
of its executable and run `node apps/desktop/e2e/smoke.mjs` on the target OS.
The release workflows run the same smoke tests in the packaged app.
They seed an isolated history and verify exact search, reply deletion, Undo,
and persistence through reload without downloading a model. The composer test
uses Chromium's input pipeline for multiline typing, composition, chooser
selection and cancellation, and file drops. On each supported OS, also try
candidate selection and cancellation with an installed input method, paste text
and an image, and attach a document using the system file picker.

On an eligible Mac or Windows machine, run `node apps/desktop/e2e/gguf-smoke.mjs`
with `FERN_E2E_EXECUTABLE` pointing to the package to exercise Gemma 4 E4B on the
GPU. The test downloads the model, checks a first reply from a preserved draft,
then measures a warm Stop and follow-up. It records reply, runtime, and renderer
timings under `artifacts/release-test/`. The macOS preview workflow runs this test
when GPU smoke is enabled and uses the downloaded weights again for backend checks.

## Verify workspace backup and search

Run `npm run build`, then `node apps/desktop/e2e/workspace-backup.mjs`. The test uses disposable profiles and verifies backup, restore, and search in the original and recovered workspaces.

Set `FERN_E2E_EXECUTABLE` to run against the packaged app. To check an upgrade, set `FERN_E2E_PREVIOUS_EXECUTABLE` to the prior package or set `FERN_E2E_PREVIOUS_SOURCE_ENTRY` to that checkout’s built `apps/desktop/out/main/index.js`. For legacy builds such as v0.1.48, the test saves a draft in the old app and opens the same profile in the new build to verify chat migration before making and restoring a backup. For builds with Save Backup, it saves the archive in the old app and restores it in the new one.

## Release notes

Add user-visible changes to `CHANGELOG.md` under **Unreleased** as they land.
Before a release, move those notes into a dated `## [version]` section and group
them under **Added**, **Improved**, or **Fixed**. The release workflow uses that
section for the GitHub Release description.

Use **verify_only** to test the packages for the current commit in GitHub
Actions. The packages stay attached to that workflow run.

Use **stage_only** to upload a draft for installer testing. Promotion with
**tested_windows_sha256** checks the staged commit and the digest of every
package and updater file against the build receipt. If main has moved since
staging, enter the staged tag and dispatch from main. The staged commit must
still be in its history.

An **only_extra_platforms** rebuild can update Linux AppImage and Apple Silicon
assets from the commit that the existing release tag already names.

New model support should include a pinned catalog, safe download and removal
behavior, packaging-resource entries, model-specific control constraints,
automated regression coverage, and a concise user-facing setup path. Do not add
large model weights, generated media, credentials, or environment-specific
caches to the repository.

