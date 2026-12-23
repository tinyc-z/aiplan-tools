# llm-api-probe

Local, zero-dependency CLI to verify LLM API endpoints (OpenAI- and Anthropic-compatible) directly from your own machine — **your API key never passes through any third-party server**.

<p align="center">
  <img src="../../docs/media/llm-api-probe-demo.gif" alt="llm-api-probe demo animation" width="880" />
</p>

Checks:
1. **Streaming TTFT, TPS & Model Consistency**: Measures Time To First Token (TTFT), Tokens Per Second (TPS), and compares the requested model ID against the upstream reported model.
2. **Structured Tool Calling**: Verifies whether the endpoint returns valid structured `tool_calls` (OpenAI) or `tool_use` (Anthropic) blocks instead of silently degrading.
3. **Needle-in-a-Haystack Context (optional)**: Embeds a random verification code in an `N`-character prompt (`--context-chars`) to test whether long context is truly preserved.

## Sample Comparison (Illustrative Output)

![llm-api-probe PASS vs FAIL report comparison](../../docs/media/llm-api-probe-report.png)

## Quick Start

```bash
# OpenAI-compatible endpoint
OPENAI_API_KEY=sk-... \
node tools/llm-api-probe/index.mjs \
  --base-url https://api.openai.com/v1 \
  --model gpt-4o-mini

# Anthropic-compatible endpoint with 16k-char context probe
ANTHROPIC_API_KEY=sk-ant-... \
node tools/llm-api-probe/index.mjs \
  --protocol anthropic \
  --base-url https://api.anthropic.com/v1 \
  --model claude-sonnet-4-6 \
  --context-chars 16000

# Structured JSON output for CI or scripts
LLM_API_KEY=sk-... \
node tools/llm-api-probe/index.mjs \
  --base-url https://example-relay.com/v1 \
  --model gpt-4o-mini \
  --json
```

## Options

| Flag | Env Var | Default | Description |
| --- | --- | --- | --- |
| `--base-url <url>` | — | required | Endpoint base URL (with or without `/v1`) |
| `--model <id>` | — | required | Target model ID |
| `--api-key <key>` | `LLM_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` | required | API key (prefer env var to avoid shell history) |
| `--protocol <type>` | — | `openai` | `openai` or `anthropic` |
| `--no-tool-calling` | — | off | Skip Tool Calling probe |
| `--context-chars <n>` | — | `0` | Enable needle-in-a-haystack test (`0..200000`) |
| `--timeout-ms <ms>` | — | `25000` | Per-probe timeout (`1000..120000`) |
| `--json` | — | `false` | Emit structured JSON report |
| `-h, --help` | — | — | Show help text |

## Security Notes

- Zero runtime dependencies (Node.js >= 20 native `fetch`).
- Never logs or prints your API key; upstream error previews redact the key before printing.
- Exit code is `0` on `PASS` / `WARN`, and `1` on `FAIL`.
