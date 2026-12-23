# AIPlan Tools

English | [简体中文](./README.zh-CN.md)

Open-source, zero-dependency developer CLI tools maintained by [AIPlan.info](https://aiplan.info) — the transparent price & risk radar for AI subscriptions and LLM APIs.

Every tool in this repository runs on standard Node.js >= 20 with **zero third-party runtime dependencies**.

<p align="center">
  <img src="./docs/media/llm-api-probe-demo.gif" alt="llm-api-probe local demo" width="880" />
</p>

## Included Tools

| Tool | Description | Docs |
| --- | --- | --- |
| [`llm-api-probe`](./tools/llm-api-probe) | **Local zero-trust LLM API authenticity probe** (OpenAI & Anthropic protocols): measures TTFT, TPS, buffered/fake streaming, model-ID consistency, structured Tool Calling (with reasoning-model & `tool_choice` fallback), and high-entropy needle-in-a-haystack context without leaking official env keys to third-party relays. | [README](./tools/llm-api-probe/README.md) |
| [`indexnow-submit`](./tools/indexnow-submit) | Generic XML `sitemap.xml` / `.xml.gz` / `<sitemapindex>` -> [IndexNow](https://www.indexnow.org/) batch submitter with 301 redirect host handling, CDATA/comment/entity parsing, same-origin key validation, 429/5xx retry, bounded reads, and `--dry-run`. | [README](./tools/indexnow-submit/README.md) |
| [`aiplan-cli`](./tools/aiplan-cli) | Terminal lookup for live AI subscription prices, cheapest official regions, and 160+ official LLM API token rates via `aiplan.info/api/public/search`. | [README](./tools/aiplan-cli/README.md) |

## Quick Start

```bash
git clone https://github.com/tinyc-z/aiplan-tools.git
cd aiplan-tools

# 1. Probe an official endpoint using a built-in preset (key never leaves your machine)
OPENAI_API_KEY=sk-... node tools/llm-api-probe/index.mjs --preset openai --model gpt-4o-mini

# Third-party relay: official OPENAI_API_KEY / ANTHROPIC_API_KEY are NEVER auto-sent;
# explicitly pass LLM_API_KEY or --api-key
LLM_API_KEY=sk-... node tools/llm-api-probe/index.mjs \
  --base-url https://relay.example.com/v1 --model gpt-4o-mini --strict

# 2. Submit any sitemap (including <sitemapindex> and .xml.gz) to IndexNow (dry run)
node tools/indexnow-submit/index.mjs \
  --sitemap https://example.com/sitemap.xml \
  --key my-indexnow-key-1234 \
  --dry-run

# 3. Look up live AI subscription & LLM API pricing
node tools/aiplan-cli/index.mjs "claude" --locale en --limit 5

# Run built-in tests (Node.js >= 20)
npm test
```

### Windows PowerShell

```powershell
# Official endpoint
$env:OPENAI_API_KEY="sk-..."
node tools/llm-api-probe/index.mjs --preset openai --model gpt-4o-mini

# Third-party relay
$env:LLM_API_KEY="sk-..."
node tools/llm-api-probe/index.mjs --base-url https://relay.example.com/v1 --model gpt-4o-mini --strict
```

## Screenshots

### `llm-api-probe` — Authentic vs Downgraded Relay (Illustrative Output)

![llm-api-probe PASS vs FAIL comparison](./docs/media/llm-api-probe-report.png)

### `aiplan-cli` — Live Terminal Pricing Lookup

![aiplan-cli live pricing lookup](./docs/media/aiplan-cli-demo.png)

### AIPlan.info Web Radar

![AIPlan.info Home](./docs/screenshots/aiplan-home.png)

## Roadmap

- `skills/aiplan` — Standard Agent Skill integration wrapping AIPlan.info's public OpenAPI & `/llms.txt` endpoints.
- Additional OpenAI/Anthropic probe presets (JSON Schema structured output, vision input check, multi-round caching ratio).

## Links

- Website: https://aiplan.info
- Online API Detector (Web): https://aiplan.info/en/detector
- Public Search API: https://aiplan.info/api/public/search?q=claude&locale=en
- Machine-readable Index: https://aiplan.info/llms.txt
- Telegram: https://t.me/aiplan_info

## License

[MIT](./LICENSE)
