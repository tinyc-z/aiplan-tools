# llm-api-probe

Local, zero-dependency CLI to verify LLM API endpoints (OpenAI- and Anthropic-compatible) directly from your own machine — **your API key never passes through any third-party server**.

<p align="center">
  <img src="../../docs/media/llm-api-probe-demo.gif" alt="llm-api-probe demo animation" width="880" />
</p>

Checks:
1. **Streaming TTFT, TPS, Fake-Stream & Model Consistency**: Measures Time To First Token (TTFT), decode Tokens Per Second (TPS with `usage` / `estimated` source label), flags buffered/fake streaming bursts (when `>= 8` tokens arrive in `<= 2` chunks or `< 80ms`), detects non-SSE `application/json` responses and in-stream errors, recognizes `reasoning_content` / `reasoning` / `thinking_delta`, and compares normalized model IDs (including multi-segment path/cloud prefixes and tag/date suffixes).
2. **Structured Tool Calling**: Verifies whether the endpoint returns valid structured `tool_calls` (OpenAI, string or object arguments) or `tool_use` (Anthropic) blocks matching `region="us-east"`. Automatically adapts reasoning models (`o1`/`o3`/`o4-mini`/`gpt-5`) and HTTP 400 parameter incompatibilities (`max_completion_tokens`, omitting `temperature` / `stream_options`). If forced named `tool_choice` fails with HTTP 400, it retries with `auto` and reports `WARN`.
3. **High-Entropy Needle-in-a-Haystack Context (optional)**: Embeds a `crypto.randomBytes` verification code inside unique numbered low-repetition lines (`--context-chars`) to avoid KV-cache / sliding-window dedup shortcuts and prints estimated token count (`~chars/4`).

## Sample Comparison (Illustrative Output)

![llm-api-probe PASS vs FAIL report comparison](../../docs/media/llm-api-probe-report.png)

## Quick Start

```bash
# Official OpenAI endpoint via preset (OPENAI_API_KEY only sent to api.openai.com)
OPENAI_API_KEY=sk-... \
node tools/llm-api-probe/index.mjs --preset openai --model gpt-4o-mini

# Official Anthropic endpoint with 16k-char context probe
ANTHROPIC_API_KEY=sk-ant-... \
node tools/llm-api-probe/index.mjs \
  --preset anthropic \
  --model claude-sonnet-4-6 \
  --context-chars 16000

# Third-party relay (must use LLM_API_KEY or --api-key) with strict CI exit code
LLM_API_KEY=sk-... \
node tools/llm-api-probe/index.mjs \
  --base-url https://example-relay.com/v1 \
  --model gpt-4o-mini \
  --strict \
  --json
```

### Windows PowerShell

```powershell
# Official endpoint
$env:OPENAI_API_KEY="sk-..."
node tools/llm-api-probe/index.mjs --preset openai --model gpt-4o-mini

# Third-party relay (never auto-sends OPENAI_API_KEY / ANTHROPIC_API_KEY)
$env:LLM_API_KEY="sk-..."
node tools/llm-api-probe/index.mjs --base-url https://example-relay.com/v1 --model gpt-4o-mini --strict
```

## Options

| Flag | Env Var | Default | Description |
| --- | --- | --- | --- |
| `--preset <name>` | — | — | Preset: `openai`, `anthropic`, `deepseek`, `openrouter`, `gemini` |
| `--base-url <url>` | — | required (or `--preset`) | Endpoint base URL (with or without `/v1`) |
| `--model <id>` | — | required | Target model ID |
| `--api-key <key>` | `LLM_API_KEY` (or official env for official host) | required | API key (prefer env var to avoid shell history) |
| `--protocol <type>` | — | `openai` | `openai` or `anthropic` |
| `--no-tool-calling` | — | off | Skip Tool Calling probe |
| `--context-chars <n>` | — | `0` | Enable high-entropy needle-in-a-haystack test (`0..200000`) |
| `--timeout-ms <ms>` | — | `25000` | Per-probe timeout (`1000..120000`) |
| `--allow-insecure-http` | — | `false` | Allow plaintext `http://` to non-loopback hosts (unsafe) |
| `--strict` | — | `false` | Return exit code `1` on `WARN` as well as `FAIL` |
| `--no-color` | `NO_COLOR` | auto (TTY) | Disable ANSI color output |
| `--json` | — | `false` | Emit structured JSON report |
| `-v, --version` | — | — | Show version number |
| `-h, --help` | — | — | Show help text |

## Security Notes

- Zero runtime dependencies (Node.js >= 20 native `fetch`).
- **Official env-key isolation**: `OPENAI_API_KEY` is only auto-sent to `api.openai.com`, and `ANTHROPIC_API_KEY` is only auto-sent to `api.anthropic.com`. Third-party hosts require an explicit `--api-key` or `LLM_API_KEY`.
- **Redirect & HTTP protection**: All credentialed POST requests set `redirect: "error"` to prevent cross-host header forwarding; non-loopback plaintext `http://` URLs are rejected unless `--allow-insecure-http` is explicitly passed.
- **Redaction**: Upstream error previews and thrown errors redact both raw and URL-encoded API keys; `report.endpoint` strips `user:pass@` credentials and masks sensitive query parameters (`key`, `api_key`, `token`, etc.).
- Exit code is `0` on `PASS`, `0` on `WARN` (or `1` with `--strict`), and `1` on `FAIL`.
