# Wan and LTX phase timings on Intel Arc B390

These Windows samples use an Intel Core Ultra X7 358H with an Intel Arc B390 and 63.5 GiB of system RAM. They report historical physical-GPU runs. A review of the saved native logs identifies where each render spent its time.

## Wan 2.2 Turbo

The 161-frame, four-step Vulkan run aligned the requested 720 × 480 to 736 × 480 and wrote a 16 fps WebM with 161 distinct frames. At 292.78 seconds, the application reported the first decode tile. At 569.39 seconds, it reported all eight tiles complete. That interval was **276.61 seconds**, about **48%** of the **578.73-second** total. The sampled interval from the first “Writing WebM” update to the completed job was **8.69 seconds**, including writer cleanup and Fern’s save. These are observed phase boundaries. The old “Generating frames” label could appear at the model-memory estimate, so its first timestamp cannot isolate sampling or model load.

## LTX-2.3 Distilled with audio

The Fern source candidate `aab64b2` used stable-diffusion.cpp `0915ceb` with the pinned split decoder. Both renders used 512 × 320 at 24 fps. The video decoder ran on Vulkan and the audio decoder on CPU. Both clips contained 193 distinct frames and audible audio.

| Request | Weight loads | Prompt encoding | Sampling | Vulkan video decode | CPU audio decode | Wall time |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Text to video, four steps | 8.53 s | 39.53 s | 126.56 s | 68.38 s | 49.86 s | 296.36 s |
| Image to video, six steps | 8.08 s | 37.43 s | 235.52 s | 68.39 s | 55.58 s | 409.47 s |

The runtime reported the stage durations directly. Individual timers need not add up to wall time. These are different render requests with one sample each. A separate packaged Windows run completed text to video at the same dimensions with four steps in **305.31 seconds** and reopened the clip with sound in Chromium.

For new clips, Fern exposes the measured stages as `runtimeTiming` in the video record. Each key is in milliseconds. Runtimes that omit a timing line leave that field absent. Use the job’s actual sampling and decode updates to distinguish a slow stage from a process that stopped reporting progress.
