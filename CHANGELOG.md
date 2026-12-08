# Changelog

Notable changes to Fern are documented here. GitHub Releases publish the
matching version section below, so release notes remain useful even when work
lands directly on `main` instead of through labeled pull requests.

## [Unreleased]

## [0.1.56] - 2026-12-08

### Added

- Add multi-reference image editing (up to 4 reference images) for **MOSS Image · HaDeS** and **Kromoss OPD · DMD2** using the Apache-2.0 `armV5-moss-edit-lora.safetensors` adapter (`akhaliq/MOSS-Image-Edit-HQ`), automatically attached only when reference images are provided so normal text-to-image stays at full speed with zero server restart.
- Unlock user LoRA selection and stacking for **MOSS Image · HaDeS** and **Kromoss OPD · DMD2** (including stacking user LoRAs alongside Kromoss's bundled DMD2 adapter and the image-edit LoRA).
- Add a one-click **Add image editing (496 MB)** add-on download in Models for existing MOSS Image and Kromoss installations without re-downloading model weights.

### Fixed

- Normalize FLUX.2 Klein text-encoder hidden states (`hidden_states.9/18/27` and tuple `hidden_states` → 12288-wide `prompt_embeds`) across standard, custom OpenVINO, and multi-reference LoRA pipelines, and surface a clear reinstall message if an incomplete text encoder emits a mismatched width (#195).

## [0.1.55] - 2026-12-07

### Added

- Add an experimental Qwen4-35B-A3B text and vision option using the official OpenVINO INT4 export and a dedicated OpenVINO runtime. [OpenVINO model card](https://huggingface.co/OpenVINO/Qwen4-35B-A3B-int4-ov)
- Bring curated model installs, local GGUF/OpenVINO import, Hugging Face discovery, runtime installation, model removal, and per-model load parameter configuration directly into the top-bar Chat Model Loader dialog.
- Add `Runtime missing` badges and pre-chat runtime installation (`POST /api/text/runtime/install`) so chat threads never attempt to download runtimes after a message is sent.
- Add a custom Prompt Enhancer system prompt popover directly on the Image thread screen (persisted per thread) so you can tailor how your loaded LLM rewrites image prompts.

### Improved

- Default Windows and Linux GGUF GPU loading to Vulkan with `--no-warmup` and cached device discovery, cutting Gemma 4 E4B load times from over a minute to under 5 seconds on Intel Arc B390.
- Reuse any already-installed working GGUF or OpenVINO runtime build across Fern updates instead of forcing a fresh runtime download.
- Restore fast TAEHV (`taew2_2.safetensors`) decoding for Wan 2.2 Turbo video generation (~3.4s decode vs 90s+ full VAE) and hardlink unchanged weights during upgrades so existing Wan installs only download the 22.8 MB decoder.
- Refine composer expand/collapse sizing so collapsed editors stay compact and expanded editors grow cleanly without taking over the viewport.
- Add inline top-bar quick Eject, manual load parameters toggle, context-length slider and presets, idle auto-unload (TTL), and `Remember settings` directly inside the Chat Model Loader.
- Reduce layout work in long chats by reserving space for distant messages and mounting pages as you approach them.
- Recommend the 491 MB Qwen2.5 0.5B chat starter on Windows when the Intel Arc B390 is the only display adapter and Vulkan is available.
- Update Electron and the YAML and math libraries used by the updater and chat renderer.

### Fixed

- Fix Prompt Enhancer reporting that no model is loaded when an LLM is already loaded (checking both Slot A and Slot B, surfacing real backend errors, raising token budget to 512, and stripping reasoning tags).
- Keep all text already shown in Chat when Stop returns an older version of the partial reply, even if you’ve started the next draft.
- Open Compute settings from a Chat reply or model load that fails because the GPU is unavailable. Returning to Chat preserves the draft for an explicit retry.
- Check for an Intel Vulkan device before offering setup or generation for Windows Vulkan image and video models.
- Show when Intel Vulkan image renders are preparing, sampling, decoding, or saving in Chat and the image workspace.
- Keep MCP environment values out of workspace backups. Restored servers start disabled and require review before connecting.
- Restore audio on long LTX clips on Intel Arc B390. The Windows installer uses the CPU for audio decoding from 145 frames onward while diffusion and video decoding stay on the GPU.
- Return a model-not-found error for unknown Local AI Server model IDs. Preserve GGUF chat function call IDs and report unsupported tool requests.

## [0.1.54] - 2026-12-04

### Added

- Install Qwen4-35B-A3B from Models on Windows or import an existing Qwen4 GGUF. Fern uses a compatible llama.cpp runtime for Vulkan inference. The Q4_K_M download includes the vision projector. [Arc B390 benchmarks](https://github.com/xgirls-dev/fern/blob/main/benchmarks/qwen4-arc-b390.md)
- Open the chat model loader from the title bar to search installed models, configure a load, and manage GPU offload. GGUF models support a layer slider, exact layer counts, automatic fitting, full offload, and CPU-only loading.
- Preview estimated GPU and system RAM use in the chat model loader before loading a GGUF. The preview updates with context length, GPU layers, and KV cache precision.
- Keep a GGUF model’s KV cache in system RAM to free GPU memory for model weights. The load preview shows the effect before you reload.
- Choose an exact denoising step count from 1 to 20 for Wan and LTX. Video threads remember custom counts, and LTX keeps its resolution presets alongside the Steps control.

### Improved

- Estimate Qwen4 context memory using its attention, indexer, and recurrent state. Long contexts and partial GPU offload show a more accurate memory estimate before loading.
- Edit a model’s saved load defaults from Models. Saving there leaves the current chat’s settings and loaded model alone.
- Automatically fit GGUF layers to the GPU by default. If GPU allocation fails in Auto compute mode, Fern can load on CPU and keep that model warm for the next reply.
- Edit context length and advanced load settings in the same place for chat and Model Deck. Opening Split Chat from the deck keeps each slot's load settings.
- Open the chat model loader from Commands. Click a model or press Enter to use its current settings. The settings button beside each model and Shift+Enter open the load configuration. Fern reuses an already-loaded model when it matches the chat's load settings or saved defaults.
- See the loaded model’s context settings, runtime allocation, and GPU placement while editing load settings. Use the model already in memory directly when the chat’s profile differs.
- Search installed models by quantization or filename. Same-named entries show which file they use in the picker and load settings.
- See which text model a load will replace and which model will stay in memory.
- Reopen a failed model load with its attempted context and GPU settings. Retry on CPU after a GPU memory error.
- Open and filter large model libraries with a picker that renders the visible rows and keeps every model reachable by search or keyboard.
- Open the picker beneath the title-bar model control. During a chat model load, the control shows the model being loaded and reopens its progress from any workspace.
- Unload a model from its row in the chat picker and see which slot still holds a model.
- Reopen a failed or interrupted load from the title bar with the context and offload settings attempted in that chat. If the text service restarts, the picker refreshes which models are still loaded.
- Keep the primary chat model loaded by sending a new load to the empty second slot from the model picker.
- Preview KV cache size with the runtime’s allocation padding and GPT-OSS sliding-window attention accounted for.

### Fixed

- Keep the image worker available for repeated FLUX.2 and Tame Pony renders.
- Fix uniformly white FLUX.3 Klein Vulkan output on the Intel Arc B390.
- Verify the local dictation decoder and CPU model during setup. Repair existing installs without restarting Fern.
- Load GPT-OSS directly on Vulkan on Windows with an Intel Arc B390, avoiding a failed OpenVINO warm-up.
- Keep the loaded model’s context and GPU settings when it receives a request through the local API.
- Keep models warm when load settings match the runtime defaults or a rejected speculative draft leaves the target ready.
- Reuse warm GGUF models across compatible compute requests. Prompt enhancement keeps the loaded model’s context and GPU placement.
- Restore the previous model’s load profile if a replacement started from Chat fails.
- Check GGUF tensor headers and shard sizes before unloading an active text model.
- Load split GGUF models that keep metadata in their first shard.
- Keep invalid numeric edits visible in the model loader and block applying them until corrected or reset.
- Catch incompatible Flash Attention and KV value precision settings before loading a model. The loader shows how to repair saved profiles with this combination.
- Refresh both model slots together after chat loads, replies, or cancellations so failed loads clear stale “Loaded” labels.
- Keep the chat model and its load settings when a replacement fails to load or is cancelled.
- Count only the GPU portion of partially offloaded GGUF models against Model Deck’s GPU budget.
- Show the extra memory a vision projector needs when you send an image. Model Deck counts it once it loads.
- Show how much GPU memory is available for a specific model load, accounting for models that will stay loaded.
- Use Vulkan for Qwen2 GGUF on Intel Arc B390. The pinned OpenVINO runtime could return corrupt text with partial offload on that GPU.
- Run Wan 2.2 Turbo’s full VAE with the Vulkan build previously used to validate full-VAE generation on Intel GPUs.
- Show Wan’s aligned canvas size before rendering and use the same dimensions in the saved clip metadata.
- Show completed VAE tiles during video decoding. Recover a finished WebM if the runtime stalls during GPU cleanup after writing it.
- Show the first decoded frame of saved videos in the preview, clip history, and Library.
- Speed up LTX prompt encoding on Intel Arc B390 with sufficient free RAM for tested clip sizes. Retry prompt encoding on CPU if the Vulkan attempt fails with an allocation or device error.
- Keep the latest stopped video render’s runtime log so a stalled render can be diagnosed after Stop.
- Show elapsed time next to the current stage during video generation.
- Show LTX audio decoding as a separate stage after the video frames are decoded.
- Explain when Intel Vulkan cannot decode LTX audio for a long clip and keep the runtime details in the render log.
- Scope Stop to the selected video job so a later render keeps running if an earlier Stop request arrives late.

## [0.1.53] - 2026-12-03

### Added

- Create separate video threads from the sidebar or from a saved image. Each thread keeps its prompt, settings, first frame, and generated clips. Deleting a draft keeps its saved clips in Library.

### Improved

- Show small spinners beside running sidebar threads and streamline title-bar download progress when a percentage is available.
- Keep the last completed image in view during a new render and show the active job’s sampling steps in the header.
- Report GGUF model layer placement when the runtime provides it. An experimental Intel Mac option supports manually supplied Metal and CPU runtimes for local testing.

### Fixed

- Make the composer expand and collapse reliably in Chat, Image, Speech, and Video.
- Read Kromoss sampling steps from spaced and split Vulkan log output.
- Preserve the actionable error and recent runtime log when Wan or LTX fails. Recover a finished clip when the runtime confirms it wrote the file before GPU cleanup failed.

## [0.1.52] - 2026-12-02

### Changed

- Updated the bundled OpenVINO runtime to **OpenVINO `2026.5.0`**, **OpenVINO GenAI `2026.5.0.0`**, **OpenVINO Tokenizers `2026.5.0.0`**, and **OpenVINO Telemetry `2026.5.1`** ([#186](https://github.com/xgirls-dev/fern/issues/186)).
- Updated the **SANA-Sprint** isolated runtime to OpenVINO `2026.5.0` / OpenVINO Tokenizers `2026.5.0.0` and moved the **Qwen Image 2.1 Turbo** export runtime from `2026.5.0.dev` nightlies onto stable `2026.5.0` / `2026.5.0.0`.

## [0.1.51] - 2026-12-02

### Added

- **FLUX.3 Klein · Vulkan** image generation wired into Fern's managed `sd-server` Vulkan runtime (`unsloth/flux-3-image-klein-GGUF` + `Qwen3-VL-4B` text encoder), replacing the retired OpenVINO FLUX.3 pipeline.
- **Unified Library** view combining Images, Videos, and Audio into a single full-width indexed grid with shared top search, sort, multi-select, and bulk delete across every tab (`All`, `Images`, `Videos`, `Audio`).
- Design-system **`ProgressBar`** component (`@base-ui/react/progress`) replacing all raw HTML `<progress>` elements across Models, Chat, and LoRA download views, plus Base UI **`Slider`** in audio waveforms.
- Dedicated **Models** workspace in the sidebar with Model Deck, Text, Image, Video, Speech, and Hugging Face Discover tabs.

### Improved

- Renamed **FLUX.2 Klein** models (`FLUX.2 Klein 4B`, `FLUX.2 Klein 9B`, LoRA, and MLX variants) to clearly distinguish FLUX.2 Klein from FLUX.3 Klein.
- Disabled **Enhance prompt** when no local text model is installed (with clear tooltip and toast guidance) and removed the hardcoded template fallback from `/api/enhance-prompt`.
- Preserved Library search, sort, and scroll position across workspace switches and restored keyboard focus cleanly after bulk deletions.
- Cleaned up sidebar navigation (single `+ Create` menu for Chat, Image, Video, Speech, and Chat folder; removed redundant per-media toolbar buttons and static sidebar loading spinners) and refined compact short-viewport composer spacing.

### Fixed

- Keep the macOS app's code signature valid after its bundled Python service starts.
- Fixed **FLUX.3 Klein · Vulkan** false GPU-residency errors on lazy-loading `sd-server` (`model_manager.cpp` Vulkan VRAM log parsing and post-first-render verification).
- Fixed Windows backend startup stalls caused by blocking stdin reads racing with native BLAS initialization by replacing the parent-exit watchdog with non-blocking `PeekNamedPipe`.
- Eliminated 404 console spam from deleted speech `.wav` files by returning live disk outputs in `/api/tts/status`, pruning stale takes, caching missing waveform URLs, and lazy-loading peaks via `IntersectionObserver`.
- Fixed CSS Cascade Layer ordering (`@layer tokens, globals, primitives, studio, workspaces, utilities;` loaded first via `layers.css`) so composer input borders, spacing, model card error colors, and compact split-chat attachment grids render consistently.
- Fixed **Video** form action overlap (`Generate video` overlapping `Aspect ratio & size`) and fixed a React StrictMode state-updater bug in `useVideo` that could leave video controls stuck after restarting the local service.

## [0.1.50] - 2026-11-30

### Added

- Unified **Settings** hub (`Ctrl+,` / `Cmd+,`) consolidating **General**, **Models** (with embedded **GPU Memory & Active Slots**), **Developer & MCP**, and **Local data** into a single left-rail settings screen.
- Dual-slot **GPU Memory & Active Slots** manager inside Settings → Models: live VRAM fuel gauge, hover footprint previews, Slot A / Slot B loading & swapping, one-click Split Chat handoff, speculative decoding, and idle auto-unload.
- **Developer & MCP** workspace: OpenAI- and Anthropic-compatible local AI server with API key masking, live hardware telemetry, MCP tool server management, and local model benchmarking.
- **Hugging Face Hub** model discovery and download directly inside Settings → Models.
- Interactive **Artifact Drawer** (sandboxed HTML/SVG/Mermaid previews), **Before/After** image comparison slider, **Quick-Chat** spotlight overlay, **Keyboard Shortcuts** sheet (`Ctrl+/`), **Personas**, **Project Settings**, **Audio Waveform** player, and local **Whisper** voice dictation.
- **Apple Silicon (`macOS arm64`)** release build with precompiled Metal `llama.cpp` shaders and unified-memory telemetry (supporting up to 256 GB+ Mac Studio systems).
- **Linux AppImage (`x86_64`)** release build for Ubuntu, Linux Mint, and other Debian/RPM distributions alongside the Omarchy Arch package.
- Automatic **NVIDIA / AMD Vulkan** routing and **CPU fallback** (`AUTO`) on Linux and Windows so non-Intel GPUs (RTX 3090, GTX 1060, Vega 64) and CPU-only machines work out of the box.

### Improved

- Decluttered sidebar navigation to focus on workspaces (`Images`, `Video`), active threads, and a single `Settings` entry.
- Refreshed monochrome design system with Geist (default) and Inter font selection, strictly 3 font weights (`400 / 500 / 600`), Phosphor icons, whisper-light light-mode hovers, and zero focus-ring glare.
- Hardened backend API security (host/origin guards, path confinement, safe subprocess execution) and fixed streaming reconciliation on Stop, keep-alive highlight cleanup, and reload timer cleanup.

## [0.1.49] - 2026-11-28

### Added

- Save workspace backups from Local data. Restore a backup into a separate workspace and switch back to the original with its chats and media.
- Open the model picker for the focused chat with Ctrl+Shift+L or Cmd+Shift+L on Mac. When opened from the composer, selecting a model or pressing Escape returns focus to the draft.
- Undo a message deletion with Ctrl+Z or Cmd+Z on Mac while the conversation or its Undo control has focus.
- Load or unload a chat model in Chat settings. Cancel a load while keeping the draft, or restart the local service from Chat after it exits.
- Open a document source at the passage sent to the model. Replace or remove a missing attachment and retry the original prompt.
- Install the compact 491 MB Qwen2.5 0.5B Instruct model from CPU chat setup on Windows, Omarchy, and Apple Silicon.
- Load compatible local `.safetensors` LoRAs in Z-Image Turbo on Intel Vulkan from Images or Chat.
- Choose clips from 4 to 10 seconds with Wan 2.2 Turbo on Intel Vulkan. Longer renders show sampling and decoding progress and can be stopped.

- Link a compatible SDXL diffusion GGUF checkpoint from Models and use it for image generation and editing on Intel Vulkan. Local LoRAs are available for the linked model.
- Keep Activity available when moving between Video and Speech threads. Completed speech takes and their audio return after restarting the local service.

### Improved

- Load the chat interface alongside saved history when reopening Fern.
- Mount fewer messages when switching to a long chat so the new draft appears sooner.
- Keep keyboard focus in the gallery after a bulk deletion, including when the last image is removed.
- Find text in saved conversation versions from Search threads. Open the matching message in a preview that keeps the active conversation intact.
- Show the full text of each received reply update immediately, so delayed animation callbacks cannot leave a reply stuck halfway through a chunk.
- Show when chat is checking hardware before it begins loading a GGUF model.
- Show when Chat prepares the Apple GPU before loading a GGUF model.
- Show when Chat checks model memory, loads weights, prepares the context, and warms up a GGUF model.
- Show progress as a local GGUF model processes the chat prompt before its first reply token.
- Keep streaming replies free of animated dots. The composer shows when Fern is responding or waiting for more text.
- Use a monochrome Stop button in the composer. Escape also stops a reply while you are reading it in the conversation.
- Keep more of the conversation visible in short windows when the draft contains an image and documents.
- Reuse a completed GGUF context summary when a follow-up or fork sends the same earlier turns to the loaded model. Chat shows when summarization takes longer.
- Reuse the loaded Vulkan chat model when switching from an image conversation to plain text.
- Start Gemma 4 GGUF chat on Vulkan on Windows systems with the tested Intel Arc B390 adapter.
- Add an Apple Silicon preview build option that precompiles Metal shaders before packaging.
- Keep chat progress on the current stage when the local text runtime writes debug messages.
- Show measured prompt processing time and reused tokens in GGUF response details.
- Tighten chat spacing and reveal older replies’ speed alongside their actions.
- Reuse the processed prompt across follow-ups in long GGUF chats when the retained history still fits.
- Start GGUF CPU chat directly on Apple Silicon by skipping Metal shader setup.

- Keep generation titles and progress together in the image workspace. Video and Speech Activity keep their scrollback between jobs.
- Open live reply updates as soon as the local service accepts the request. Reuse saved transcript rows to reduce work when sending in long chats.
- Make local chat document lookup faster, show how much source material the model received, and keep Stop available during lookup.

### Fixed

- Reopen Fern's window after a renderer crash while keeping the local service running. Windows users can launch with `--fern-software-rendering` if the window goes black during GPU inference.
- Restore the reading position in the first frame when showing a hidden chat pane.
- Keep the reading position when an earlier message changes height or when returning to a chat in a compact split pane.
- Recover a chat deletion or Undo when a reload interrupts saving the active transcript.
- Resume typing at the same caret after attaching a document. The chat composer shows when it can accept a document drop even if a conversation image is already selected.
- Keep Stop responsive while Fern reads a large chat document.
- Stop a GGUF load promptly when the model server is still starting.
- Use the GGUF engine to detect its own hardware and avoid a text worker startup stall on Windows.
- Load saved chat images once Fern connects to its local service when it reopens.
- Retry a GGUF chat on Vulkan when OpenVINO hits a GPU tensor-shape error before the reply begins.
- Restore the active image context when you remove newer turns that had replaced it.
- Keep partial Markdown readable after stopping a chat reply, including when reopening the conversation.
- Fix garbled GGUF replies on Windows and Omarchy when CPU is selected by using llama.cpp’s native CPU engine.
- Include saved chats and references in the workspace size shown in Local data.
- Recover a finished video after restarting the local service if it exited while saving the clip.
- Restart Fern’s local service from Video after an interruption. The first frame and motion prompt stay ready, and completed clips return from history.
- Finish stopping a chat even when its live stream misses the final update.
- Bring the selected Find match into view when a long reply finishes formatting.
- Find every generated image prompt in a chat reply, including saved versions, and jump to the matching image.
- Return focus to the composer when resending an edited earlier prompt. The editor explains which messages are saved in Versions.
- Keep the GGUF model loaded when Stop interrupts an in-progress chat summary after it starts generating text.
- Preserve an unsent inline prompt edit with its conversation version when switching versions.

- Settle quiet reply streams from the local service when the final update is delayed.
- Restore saved model defaults as soon as the catalog loads, and keep typed drafts and reading position when switching between chats.
- Keep search matches and keyboard focus in view after replies finish rendering.
- Keep the GGUF engine available after stopping prompt preparation.

- Verify the bundled Windows runtime before replacing the existing runtime during setup.
- Resume a prepared Windows runtime upgrade after a restart and recover the prior runtime if setup is interrupted.
- Open Linux windows with one title bar and keep the application menu within reach. Floating windows leave room for panels, and compact scaled Wayland windows open maximized.
- Use native input composition on Linux desktops that offer the first Wayland text-input protocol, including Weston.
- Return keyboard focus to the draft when opening the current chat from Commands, while keeping the transcript in place.

Full changelog on [GitHub](https://github.com/xgirls-dev/fern/compare/v0.1.48...v0.1.49).

## [0.1.48] - 2026-11-20

### Added

- Open two chats side by side with independent drafts, attachments, and settings. Resize the panes, switch between them in narrow windows, and restore both after reopening Fern.
- Organize conversations into searchable nested folders. Edit earlier prompts, restore a previous conversation version, duplicate a chat, or fork from a specific message.
- Ask questions about local PDF, DOCX, TXT, and Markdown attachments. Fern keeps documents with the chat for follow-ups and shows the passages supplied to the model.

### Improved

- Configure image generation directly in Chat with model-specific dimensions, steps, guidance, seed, batch size, style, LoRAs, and references.
- Enter exact GGUF context length, maximum output length, Temperature, and Top P. Save per-model defaults and reusable Chat presets, and configure advanced sampling, Flash Attention, batching, and KV cache precision.

Full changelog on [GitHub](https://github.com/xgirls-dev/fern/compare/v0.1.47...v0.1.48).

## [0.1.47] - 2026-11-20

### Fixed

- Fix tiled-noise output with the Consistency V2 adapter on FLUX.2 Klein 9B. Fern applies enabled 9B adapters when compiling the Intel GPU model.
- Fix slow inference with rank-8 Klein LoRAs on Intel GPUs. Fern aligns adapter tensors for the optimized GPU operation while preserving the original weights.

Full changelog on [GitHub](https://github.com/xgirls-dev/fern/compare/v0.1.46...v0.1.47).

## [0.1.46] - 2026-11-20

### Fixed

- Remove the four-minute deadline for Intel Vulkan image generation. Render until completion, a runtime error, or cancellation with Stop.
- Choose portrait and landscape presets, custom dimensions, and step counts for Kromoss OPD · DMD2. The default remains 512 × 512 at eight steps.

### Documentation

- Add a [Windows Intel Iris Xe benchmark](https://github.com/xgirls-dev/fern/blob/main/benchmarks/v0.1.45-intel-iris-xe.md) covering first and repeated runs for image, video, and speech generation, plus multi-turn Gemma text and vision.

Full changelog on [GitHub](https://github.com/xgirls-dev/fern/compare/v0.1.45...v0.1.46).

## [0.1.45] - 2026-11-19

### Added

- Install **Kromoss OPD · DMD2** on Windows with a compatible Intel GPU. It uses the OPD 69,800 Q4_K weights and the matching eight-step adapter. Create Image defaults to 512 × 512 and also offers 1024 × 1024. Chat generates at 512 × 512.
- Install **SANA-Sprint**, **MOSS Image HaDeS**, and **Z-Image Turbo** from Models on Windows with a compatible Intel GPU. Fern downloads the pinned Vulkan runtime when needed.
- Animate a first frame with **Wan 2.2 Turbo** in the Video workspace on Windows with a compatible Intel GPU. Play clips in Fern or save them as WebM.
- Install **Gemma 4 E4B** or import local GGUF chat models. Attach images with a matching vision projector and switch between Instant and Reasoning on supported models.
- Generate images in Chat with a tool-capable vision model and an installed compatible image model. Fern inspects the result before replying and carries recent images into follow-up turns. Choose a 4K, 8K, or 16K chat context.
- Download the **Omarchy x86-64 beta** package with bundled Python and OpenVINO. The beta supports FLUX.2 Klein, GGUF chat and vision, and image generation in Chat.

Full changelog on [GitHub](https://github.com/xgirls-dev/fern/compare/v0.1.44...v0.1.45).

## [0.1.44] - 2026-11-17

### Added

- Install FLUX.2 Klein 9B · LoRA from Models for image generation and editing on Intel GPUs.
- Attach and reorder up to four reference images with either FLUX.2 Klein LoRA model.
- Keep separate LoRA selections for Klein 4B and 9B in each image thread.

### Fixed

- Load Klein adapters that mix Diffusers `.lora_A`/`.lora_B` and `.lora.down`/`.lora.up` tensor names.
- Reject incomplete `.safetensors` downloads and replace invalid cached copies after a verified download.

## [0.1.43] - 2026-11-12

### Added

- Download LoRA files from Hugging Face or Civitai links and add them to an image thread.
- Use a reference image with the LoRA-ready FLUX.2 Klein 4B model on Intel GPUs.
- Use the optional uncensored text encoder with either Klein 4B model from one shared download.
- Select and delete multiple images from the Library, with a confirmation before moving them to the Recycle Bin.

### Improved

- Refined the interface across model management, image settings, Library, text, audio, and preferences with consistent controls, spacing, and focus states.
- Made LoRA controls more compact and centered the model category tabs.

### Fixed

- Restore actual removal of managed model files when a model is removed.

The LoRA-ready model uses Intel GPUs and supports one reference image. Klein 9B LoRAs are not supported.

## [0.1.42] - 2026-11-11

### Added

- Optional OpenVINO INT4 uncensored Qwen3 text encoder for FLUX.2 Klein 4B, with in-app download, persistent enable toggle, and the stock encoder retained as the default.
- A separate LoRA-ready FLUX.2 Klein 4B model for Intel GPU text-to-image, with local safetensors selection, up to four independently enabled adapters, and adjustable strengths. Render information records the active adapters.

## [0.1.36] - 2026-10-25

### Added

- A dedicated Models page for installing and managing image, text, and audio models.
- Multiple reference images for FLUX.2 Klein 4B/9B with ordering, removal, and persistence across saved threads and variations.

### Improved

- GPU is the default compute path across image, text, and audio. CPU selection stays hidden unless explicitly enabled in Preferences, and generation settings no longer expose a per-render device selector.
- Qwen3-TTS GPU decoding uses a traced static speech-tokenizer shape; warm-pipeline progress is reported once per take.
- Custom FLUX.2 Klein OpenVINO exports use Optimum Intel's Diffusers adapter.
- Model management and composer workflows include clearer model details, family-specific generation limits, and more reliable reference and thread persistence.

### Fixed

- Model removal retries after clearing Windows read-only attributes, so OpenVINO compiled-cache blobs and Hugging Face exports can be removed cleanly.
- Custom image progress ignores callbacks beyond the configured step count. Pony generation uses Fern's writable workspace and corrected SDXL scheduler metadata.

Full Changelog: https://github.com/xgirls-dev/fern/compare/v0.1.29...v0.1.36

## [0.1.35] - 2026-10-25

### Fixed

- Qwen3-TTS decode progress is wrapped only once on a warm pipeline, preventing duplicate progress messages from accumulating across takes.

## [0.1.34] - 2026-10-25

### Improved

- GPU is the default compute path across image, text, and audio. CPU selection is hidden unless explicitly enabled in Preferences.
- GPU Qwen3-TTS decoding uses the traced static speech-tokenizer shape to avoid dynamic-shape stalls.
- Custom FLUX.2 Klein OpenVINO exports use Optimum Intel's Diffusers adapter.
- Custom image progress ignores a terminal callback beyond the configured step count.

### Fixed

- Image generation settings no longer expose a per-render device selector; the app uses the available GPU automatically.

## [0.1.30] - 2026-10-24

### Added

- Multiple reference images for FLUX.2 Klein 4B and 9B: attach up to four,
  reorder or remove them, and restore them with saved threads and variations.
- A dedicated Models page for image, text, and audio model installation,
  accessible from the sidebar, model menus, and command palette.

### Improved

- One New thread menu replaces the three separate creation buttons.
- Thread groups share one scrollbar while navigation and preferences remain reachable.
- Model menus use single-line rows with truncation for long names.
- Model cards use concise summaries with expandable technical details.
- CI and release checks run the renderer workflow and layout regressions.

### Fixed

- Packaged Pony generation uses Fern's writable workspace for output validation,
  model paths, and compilation caches.
- Pony's legacy EDM scheduler metadata is corrected at runtime to DPM++ 2M
  Karras for its SDXL epsilon denoiser, resolving noisy output.
- Reference attachments persist their owning thread and finish saving before
  appearing as attached, preventing loss on an immediate reload.
- Unsupported model switches preserve attachments and explain what needs to change.
- Client-side dimension checks use the selected model family's limits.
- Custom GenAI model families retain the pipeline they load.

Full Changelog: https://github.com/xgirls-dev/fern/compare/v0.1.29...v0.1.30

## [0.1.29] - 2026-10-22

### Added

- Custom OpenVINO image models can be downloaded from Hugging Face or linked
  from a local folder. Choose a supported model family and use the model from
  the image composer.
- A browser-based renderer harness and Electron smoke coverage for custom
  model installation, validation, selection, and removal.

### Improved

- Custom image models apply family-specific generation defaults and dimension
  limits in the composer.
- FLUX.3 Klein setup reports download and runtime progress, supports
  cancellation, and surfaces more useful setup errors.
- Generated image metadata includes the custom model name and family.

### Fixed

- Runtime readiness now corresponds to the image model selected in the current
  thread.
- SDXL model setup handles the current Diffusers device lookup API.
- Removing a linked local model preserves its source files.

Full Changelog: https://github.com/xgirls-dev/fern/compare/v0.1.28...v0.1.29

## [0.1.28] - 2026-10-20

### Added

- Local text threads with streaming responses, saved conversations, and Qwen3
  4B Instruct 2507 as the recommended OpenVINO model.
- FLUX.3 Klein and Tame Pony SDXL OpenVINO model integrations, including the
  Pony INT8 variant.
- Model-specific image controls and supported-size filtering, including
  Qwen Image 2.1 Turbo's 32-pixel dimension requirements.

### Improved

- Image, text, and audio workspace navigation, composers, model selection, and
  settings for a more consistent desktop workflow.
- Model installation, runtime checks, release packaging, and local workspace
  reliability.

### Fixed

- Qwen Turbo output handling for valid dimensions and generated-file metadata.
- Text-thread lifecycle, download validation, and cancellation edge cases.

Full Changelog: https://github.com/xgirls-dev/fern/compare/v0.1.27...v0.1.28
