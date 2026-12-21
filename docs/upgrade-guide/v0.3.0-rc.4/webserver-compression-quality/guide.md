---
kind: upgrade-guide
description: "The Web server replaces `compressionLevel` with `compressionQuality` and adds Brotli negotiation."
---

# Web server compression uses `compressionQuality`

English | [中文](guide.zh.md)

## Change

The `webserver` plugin no longer accepts `compressionLevel`. A profile, bundle, overlay, or patch that still sets this key fails configuration validation. Use `compressionQuality` instead: it accepts integer effort values from 0 through 11, and gzip clamps values above 9 to its own maximum.

The `compression` setting now accepts `auto`, `br`, `gzip`, and `none`. The shipped Web bundle selects `auto` with quality 5, so eligible responses use Brotli when the client accepts it and gzip otherwise. Deployments can override these bundle defaults with `DSH_WEB_COMPRESSION` and `DSH_WEB_COMPRESSION_QUALITY`.

## Migration

1. In every `webserver` configuration row, rename `compressionLevel` to `compressionQuality`. For example, replace `compressionLevel: 1` with `compressionQuality: 1`.
2. Keep `compression: gzip` to preserve gzip-only behavior, or select `compression: auto` to negotiate Brotli before gzip. Remove the setting only from compositions that intentionally use the plugin default of no compression.
3. Restart the affected profile and confirm that its composed `webserver` configuration contains no `compressionLevel`. When compression is enabled, confirm that an eligible response carries the negotiated `Content-Encoding` and `Vary: Accept-Encoding` headers.
