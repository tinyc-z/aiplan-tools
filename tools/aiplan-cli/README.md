# aiplan-cli

Query live AI subscription prices, global official App Store regional floors, and official LLM API token rates right from your terminal via the public read-only [AIPlan.info](https://aiplan.info) search API.

## Quick Start

```bash
# English output (default)
node tools/aiplan-cli/index.mjs "chatgpt plus"

# Chinese output, limited to 5 entries
node tools/aiplan-cli/index.mjs claude --locale zh --limit 5

# Raw JSON output for scripts / piping to jq
node tools/aiplan-cli/index.mjs "gpt-5" --json
```

## Options

| Flag | Default | Description |
| --- | --- | --- |
| `--locale <zh\|en>` | `en` | Output language |
| `--limit <1..30>` | `10` | Max items per section |
| `--json` | `false` | Emit raw JSON response |
| `--base-url <url>` | `https://aiplan.info` | Override API origin |
| `-h, --help` | — | Show help text |
