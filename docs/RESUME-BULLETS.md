# Evidence-backed resume bullets

- Implemented recoverable video job submission with MongoDB-backed processing
  intents, BullMQ retries, lease renewal, and stale-owner fencing; verified by
  the isolated intent, media, and fault-tolerance integration tests.
- Built an FFmpeg/FFprobe pipeline for validated video variants, thumbnails,
  and HLS playlists/segments, with a controlled local storage adapter for
  repeatable media tests.
- Compared natural-scan and named-index reads on the preserved 10,000-video
  dataset: measured P95 of 12.21 ms versus 1.63 ms over 30 reads, with examined
  documents falling from 10,000 to 10.
- Measured direct processing of a deterministic 640×360, two-second media
  fixture at 1005.19 ms average across three runs; this is a direct-processing
  result, not upload acceptance or queued end-to-end time.
- Preserved legacy Redis feed captures showing 7.25×–8.96× historical
  throughput ratios at 10–100 connections; these are single-run legacy
  measurements, not a controlled Stage 26 comparison.

Use the last bullet only with its historical single-run qualification. Current
Redis-enabled and worker benchmarks were not measured in the repeated smoke
run because Redis was unavailable.
