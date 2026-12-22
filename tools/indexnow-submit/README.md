# indexnow-submit

Zero-dependency Node.js CLI to fetch any XML `sitemap.xml`, validate and deduplicate URLs for the target host, and submit them in batches to [IndexNow](https://www.indexnow.org/) (Bing, Yandex, Naver, Seznam, and search indexes like ChatGPT Search).

## Quick Start

```bash
# Dry run (validates sitemap and previews payload without POST)
node tools/indexnow-submit/index.mjs \
  --sitemap https://example.com/sitemap.xml \
  --key my-indexnow-key-1234 \
  --dry-run

# Submit live
INDEXNOW_KEY=my-indexnow-key-1234 \
node tools/indexnow-submit/index.mjs \
  --sitemap https://example.com/sitemap.xml
```

## Features

- Zero runtime dependencies (uses built-in `fetch` and `node:url`, Node.js >= 20)
- Strict key validation (`/^[a-zA-Z0-9-]{8,128}$/`) and `http:` / `https:` URL validation
- Bounded streaming body reader (`5 MB` sitemap cap, `256 KB` API response cap)
- XML entity decoding (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;`), host filtering, and deduplication
- Automatic batching (default `500` URLs per request, configurable up to `10000`)
- Error responses redact the IndexNow key before printing

## Options

| Flag | Env Var | Default | Description |
| --- | --- | --- | --- |
| `--sitemap <url>` | `INDEXNOW_SITEMAP_URL` | required | Sitemap XML URL |
| `--key <key>` | `INDEXNOW_KEY` | required | IndexNow verification key |
| `--key-location <url>` | — | `https://<host>/<key>.txt` | Custom key file location |
| `--endpoint <url>` | — | `https://api.indexnow.org/indexnow` | Target IndexNow endpoint |
| `--batch-size <n>` | — | `500` | URLs per POST (`1..10000`) |
| `--dry-run` | — | `false` | Preview payload without sending |
| `-h, --help` | — | — | Show help text |
