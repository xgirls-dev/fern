# Chat to image on Intel Arc B390

Fern used Gemma 4 E4B to turn a chat brief into a Z-Image Turbo render. Gemma then inspected the saved image and correctly identified the red ceramic teapot. Two back-to-back renders in the image workspace used the same prompt and settings as Chat. All six decoded images, including the repeated sequence with the progress change, had identical RGB pixels. [Raw results](arc-b390-image-sequence.json)

The test machine was an Intel Core Ultra X7 358H with an Arc B390 on Windows 11 Pro build 26300 and Intel graphics driver 32.0.101.9033. Chat and inspection used Gemma 4 E4B Instruct Q4_0 with its Q8_0 vision projector and llama.cpp Vulkan. Image generation used Z-Image Turbo Q3_K, 512 × 512, eight steps, guidance 1.0, and seed 719826. The pinned stable-diffusion.cpp runtime reported Vulkan buffers for the text encoder, diffusion weights, and VAE. [Image model catalog](../scripts/intel_media_catalog.json) · [Vulkan runtime pin](../scripts/intel_media_runtime.json)

| Operation | Baseline | Progress change |
| --- | ---: | ---: |
| Initial chat reply | 5.05 s | 3.42 s |
| Chat request to saved PNG | 23.50 s | 21.26 s |
| Inspect the saved image in Chat | 9.33 s | 6.18 s |
| First standalone repeat | 12.00 s | 12.01 s |
| Second standalone repeat | 11.51 s | 11.52 s |

The native log put the first VAE decode at **6.65 s** on the baseline and **6.49 s** on the candidate. The warm decodes took **0.83–0.85 s**. The first render loaded three sets of weights from disk, while the repeats reused the running image server and its prompt conditioning. Sampling time can include lazy loading of diffusion weights. Warm runs took place in the same backend process as Chat. The two sequences ran in order on one host, so their timing differences include host and cache variation. [Native stage timings](arc-b390-image-sequence.json)

To repeat the sequence, use a fresh Fern workspace linked to the pinned models. Send a text-only brief about a bright red ceramic teapot on a pale cream background. Enable Z-Image Turbo for that chat and ask it to create the picture with the fixed image settings above. Inspect the result using the saved image in Chat. Take the resulting render prompt from its metadata and run it twice in the image workspace without restarting Fern. Decode each saved PNG to RGB and hash the pixel buffer. The raw results record the exact generated prompt, elapsed time, progress observations, and the source identifiers.
