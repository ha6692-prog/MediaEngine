# Optional NVIDIA NVENC encoding

MediaEngine retains `libx264` as its default encoder. NVIDIA hardware encoding is opt-in and uses FFmpeg's `h264_nvenc` encoder; output remains H.264 for MP4 and HLS playback.

## Configuration

```dotenv
FFMPEG_ENCODER_MODE=cpu
FFMPEG_GPU_FALLBACK=false
FFMPEG_NVENC_PRESET=p4
```

- `cpu` always uses `libx264` and does not probe for a GPU.
- `gpu` first performs a small runtime encode using `h264_nvenc`. If it cannot encode, the job fails unless `FFMPEG_GPU_FALLBACK=true`.
- `auto` performs the same functional probe and uses CPU encoding if NVENC is unavailable.
- `FFMPEG_NVENC_PRESET` accepts FFmpeg NVENC presets `p1` through `p7`; the default `p4` balances speed and quality. CPU presets remain controlled by `FFMPEG_VIDEO_PRESET`.

The functional probe is cached for the lifetime of a Node.js process. A successful probe confirms a working encoder session at startup, not uninterrupted GPU availability for every later job. If a later FFmpeg failure matches a known NVENC device/session-unavailable signature, `auto` or enabled fallback retries with libx264 after removing partial output. Other errors, including timeouts and invalid media, are not masked and use the existing retry policy. Processing leases, output validation, HLS segment validation, and cleanup remain enabled.

## Hardware and compatibility

GPU mode requires a supported NVIDIA GPU, an installed compatible driver, and an FFmpeg build containing `h264_nvenc`. Encoder listing alone is not sufficient; the application runs a real, small encode before selecting it. Windows and Linux paths must expose the FFmpeg binary and GPU driver to the API/worker process. A container needs a compatible NVIDIA Container Toolkit configuration and GPU access; GPU passthrough is not enabled by default in Compose.

H.264 output is validated in MP4 and HLS segments. `generateHls` uses the selected encoder as well, then probes every generated segment. CPU remains available for machines without a GPU or when fallback is explicitly enabled. The current integration checks validate playlists and segment codecs with FFprobe; they are not browser/player playback tests.

## Reproducible benchmark

Run the measured comparison from the repository root:

```powershell
$env:NVENC_REPETITIONS = "3"
$env:NVENC_CONCURRENCY = "2"
npm run benchmark:nvenc
```

The script creates a new directory under `benchmarks/nvenc/results/` and refuses to overwrite an existing run. It records the host, FFmpeg, GPU driver, deterministic 720p/1080p/2160p fixtures, raw repetitions, concurrent jobs, output sizes, encoding duration, FPS, real-time factor, SSIM, system CPU, memory, and GPU samples. Comparisons use the same source, frame rate, GOP, H.264 format, and per-resolution CBR target for both encoders.

To measure API responsiveness during concurrent encoding, start MediaEngine separately and pass its base URL:

```powershell
$env:NVENC_API_URL = "http://127.0.0.1:8001"
$env:NVENC_API_DURATION_SECONDS = "10"
npm run benchmark:nvenc
```

To run only the API-overlap scenario (without repeating the resolution matrix):

```powershell
$env:NVENC_API_URL = "http://127.0.0.1:8001"
$env:NVENC_API_DURATION_SECONDS = "10"
$env:NVENC_API_ONLY = "true"
npm run benchmark:nvenc
```

The script records API results separately and does not claim that this optional pre-existing API load is a BullMQ end-to-end test. For a real Redis/MongoDB worker and HLS recovery integration test, run:

```powershell
$env:FFMPEG_ENCODER_MODE = "gpu"
npm run test:video-worker:real
```

The test uses an isolated MongoDB database, queue namespace, temporary media storage, and a loopback Redis fault proxy; it requires configured test MongoDB and Redis services. For direct HLS artifact validation with NVENC:

```powershell
$env:FFMPEG_ENCODER_MODE = "gpu"
npm run test:hls
```

Benchmark results are specific to GPU, driver, FFmpeg build, encoder preset, bitrate, thermal/power limits, concurrency, and synthetic inputs. Inspect SSIM and output sizes alongside speed; do not infer general superiority or production capacity from one system.

## Recorded local results

The measured run `benchmarks/nvenc/results/2026-12-24-cbr-balanced-01` used an RTX 4060 Laptop GPU (driver 610.91), Ryzen 7 7840HS, and FFmpeg 9.1. With three measured runs per codec and workload at the same target bitrate:

- Static 720p: NVENC was 38.7% slower (401 ms vs 289.1 ms); SSIM was 1.00000 for both.
- 1080p testsrc2: NVENC was 65.5% faster (1,233.5 ms vs 3,574.5 ms), 2.90x measured FPS; SSIM was 0.99389 vs 0.99614.
- 2160p testsrc2: NVENC was 77.1% faster (1,775.3 ms vs 7,750.5 ms), 4.40x measured FPS; SSIM was 0.99210 vs 0.99331.
- Concurrent 1080p runs at two jobs measured 35.97 jobs/min on NVENC and 18.34 jobs/min on libx264.

The corrected API-overlap run (`2026-12-24-api-overlap-p95-02`) measured 511 requests/s over five seconds with 10 connections, 19.55 ms average latency, P50 16.29 ms, P95 33.62 ms, P99 109.78 ms, and zero errors/timeouts during sustained two-job NVENC encoding. The earlier 10-second run measured 371.1 requests/s, 26.5 ms average, P50 23 ms, P97.5 84 ms, and P99 103 ms; it did not capture exact P95, so do not treat P97.5 as P95. These runs used an isolated empty MongoDB database with Redis/cache disabled and direct FFmpeg jobs, not BullMQ; the BullMQ integration test independently verified the GPU-backed worker and recovery paths. The API-overlap run observed a minimum available system RAM sample of about 1.01 GiB, so treat its throughput as a local result, not a capacity target. See raw JSON for CPU, RSS, GPU utilization, NVENC engine utilization, VRAM, and run-level values.
