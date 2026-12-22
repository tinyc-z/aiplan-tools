# AIPlan Tools

English | [简体中文](./README.zh-CN.md)

Open-source, zero-dependency developer CLI tools maintained by [AIPlan.info](https://aiplan.info) — the transparent price & risk radar for AI subscriptions and LLM APIs.

Every tool in this repository runs on standard Node.js >= 20 with **zero third-party runtime dependencies**.

## Included Tools

| Tool | Description | Docs |
| --- | --- | --- |
| [`indexnow-submit`](./tools/indexnow-submit) | Generic XML `sitemap.xml` -> [IndexNow](https://www.indexnow.org/) batch submitter with strict key/URL validation, bounded streaming reads, and `--dry-run`. | [README](./tools/indexnow-submit/README.md) |
| [`aiplan-cli`](./tools/aiplan-cli) | Terminal lookup for live AI subscription prices, cheapest official regions, and 160+ official LLM API token rates via `aiplan.info/api/public/search`. | [README](./tools/aiplan-cli/README.md) |

## Quick Start

```bash
git clone https://github.com/tinyc-z/aiplan-tools.git
cd aiplan-tools

# Submit any sitemap to IndexNow (dry run)
node tools/indexnow-submit/index.mjs \
  --sitemap https://example.com/sitemap.xml \
  --key my-indexnow-key-1234 \
  --dry-run

# Look up live AI subscription & LLM API pricing
node tools/aiplan-cli/index.mjs "claude" --locale en --limit 5

# Run built-in tests (Node.js >= 20)
npm test
```

## Roadmap

- `tools/llm-api-probe` — Local CLI probe to test LLM API endpoints (TTFT, TPS, tool-calling, context window) without sending keys to any third-party server.
- `skills/aiplan` — Standard Agent Skill integration wrapping AIPlan.info's public OpenAPI & `/llms.txt` endpoints.

## Links

- Website: https://aiplan.info
- Public Search API: https://aiplan.info/api/public/search?q=claude&locale=en
- Machine-readable Index: https://aiplan.info/llms.txt
- Telegram: https://t.me/aiplan_info

## License

[MIT](./LICENSE)
