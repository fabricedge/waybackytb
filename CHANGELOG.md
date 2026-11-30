# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- Stream web downloads in bounded memory and return actionable downloader errors.
- Handle split HTTP request bodies and reject oversized web requests.
- Translate the web app interface and download progress into Brazilian Portuguese.
- Add a production Docker image for Coolify deployments.
- Allow slow archived media streams to finish instead of timing out after one minute.

## [0.2.0] - 2026-09-19

### Added

- Support for **live broadcasts** archived under `/live/<id>` (`/watch?v=` and
  `/live/` forms across `youtube.com` and `www.youtube.com`), with
  `is_live`/`live_start`/`live_end` metadata.
- Accept **any archived URL form**: watch, live, shorts, embed, and *direct
  media links* (the archive player's "Copy video address", an `oe_`
  `videoplayback` URL) are identified and downloaded as-is; channel,
  playlist, user and `@handle` pages are rejected with a clear message.
- `--max-size <SIZE>` (e.g. `150M`, `1.5G`, `500MiB`): picks the largest
  **stored media copy** that fits the limit; the default stays the largest
  copy (highest quality). Never truncates (the smallest copy is used when
  none fits, with a warning).
- Stored media copies are enumerated from the fake-url index and shown by
  `--list-snapshots`, with a hint to use `--max-size`.
- Auto-fallback to the closest capture when a pinned snapshot holds only the
  page, not the media; empty CDX results are retried with backoff.
- Pull request policies (`CONTRIBUTING.md`), a PR template, and CI checks
  validating PR titles and documentation sync on `src/` changes.

## [0.1.0] - 2026-09-18

### Added

- Download YouTube media preserved by the Wayback Machine via the
  `wayback-fakeurl` media index (`oe_` replay flag), bypassing YouTube's
  signature ciphers.
- Input modes: bare video ID, `youtube.com`/`youtu.be` URL, and pinned
  `web.archive.org` snapshot URL.
- Snapshot resolution: CDX `--list-snapshots`, `--date` pinning, and archive
  default (`2`) when no date is given.
- Resumable downloads with HTTP Range via `*.part` files; existing files are
  detected and skipped.
- Best-effort metadata (title, uploader, channel ID, upload date, duration,
  thumbnail) including `videoDescriptionHeaderRenderer` fallback, written to a
  `.info.json` sidecar.
- itag format table with content-type fallback for extension/audio detection;
  video-only (no audio) captures are reported and flagged in metadata.
- Retry with exponential backoff for transient archive failures (5xx/429);
  terminal 4xx fail fast.
- `--dry-run`, `--verbose`, and configurable retries/backoff.
- CI (fmt, clippy `-D warnings`, tests) and a release workflow publishing
  Linux (gnu + musl) and Windows binaries with `SHA256SUMS`.

[0.2.0]: https://github.com/fabricedge/waybackytb/releases/tag/v0.2.0
[0.1.0]: https://github.com/fabricedge/waybackytb/releases/tag/v0.1.0
