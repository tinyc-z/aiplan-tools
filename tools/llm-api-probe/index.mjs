#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_TIMEOUT_MS = 25_000;
const MAX_RESPONSE_BYTES = 512 * 1024;
const MAX_CONTEXT_CHARS = 200_000;
const TOOL_NAME = "get_probe_status";

function redactKey(text, apiKey) {
  const s = String(text ?? "");
  if (!apiKey) return s;
  return s.replaceAll(apiKey, "***");
}

function readFlagValue(argv, index, inlineValue, flagName) {
  if (inlineValue !== undefined) {
    const trimmed = inlineValue.trim();
    if (!trimmed) throw new Error(`Option ${flagName} requires a non-empty value.`);
    return { value: trimmed, nextIndex: index };
  }
  const next = argv[index + 1]?.trim();
  if (!next) throw new Error(`Option ${flagName} requires a non-empty value.`);
  return { value: next, nextIndex: index + 1 };
}

function printHelp() {
  console.log(`llm-api-probe — Local zero-trust LLM API authenticity & speed probe

Connects directly from your machine to any OpenAI- or Anthropic-compatible endpoint.
Your API key is NEVER sent to any third-party server.

Usage:
  node tools/llm-api-probe/index.mjs --base-url <url> --model <id> [--api-key <key>] [options]

Options:
  --base-url <url>          API base URL (e.g. https://api.openai.com/v1)
  --model <id>              Target model ID (e.g. gpt-4o-mini, claude-sonnet-4-6)
  --api-key <key>           API key (prefer env: LLM_API_KEY, OPENAI_API_KEY, or ANTHROPIC_API_KEY)
  --protocol <type>         Protocol: openai | anthropic (default: openai)
  --no-tool-calling         Skip the structured Tool Calling probe
  --context-chars <0..200k> Run needle-in-a-haystack context probe with N chars (default: 0, off)
  --timeout-ms <ms>         Per-probe timeout in ms, 1000..120000 (default: ${DEFAULT_TIMEOUT_MS})
  --json                    Output structured JSON report
  -h, --help                Show this help text

Examples:
  OPENAI_API_KEY=sk-... node tools/llm-api-probe/index.mjs \\
    --base-url https://api.openai.com/v1 --model gpt-4o-mini

  ANTHROPIC_API_KEY=sk-ant-... node tools/llm-api-probe/index.mjs \\
    --protocol anthropic --base-url https://api.anthropic.com/v1 \\
    --model claude-sonnet-4-6 --context-chars 16000
`);
}

export function parseArgs(argv, env = process.env) {
  let help = false;
  let json = false;
  let protocol = "openai";
  let baseUrl = "";
  let model = "";
  let apiKey = "";
  let toolCalling = true;
  let contextChars = 0;
  let timeoutMs = DEFAULT_TIMEOUT_MS;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--no-tool-calling") {
      toolCalling = false;
    } else if (arg === "--base-url" || arg?.startsWith("--base-url=")) {
      const inline = arg.startsWith("--base-url=") ? arg.slice("--base-url=".length) : undefined;
      const p = readFlagValue(argv, i, inline, "--base-url");
      baseUrl = p.value;
      i = p.nextIndex;
    } else if (arg === "--model" || arg?.startsWith("--model=")) {
      const inline = arg.startsWith("--model=") ? arg.slice("--model=".length) : undefined;
      const p = readFlagValue(argv, i, inline, "--model");
      model = p.value;
      i = p.nextIndex;
    } else if (arg === "--api-key" || arg?.startsWith("--api-key=")) {
      const inline = arg.startsWith("--api-key=") ? arg.slice("--api-key=".length) : undefined;
      const p = readFlagValue(argv, i, inline, "--api-key");
      apiKey = p.value;
      i = p.nextIndex;
    } else if (arg === "--protocol" || arg?.startsWith("--protocol=")) {
      const inline = arg.startsWith("--protocol=") ? arg.slice("--protocol=".length) : undefined;
      const p = readFlagValue(argv, i, inline, "--protocol");
      if (p.value !== "openai" && p.value !== "anthropic") {
        throw new Error(`Invalid --protocol "${p.value}": expected "openai" or "anthropic".`);
      }
      protocol = p.value;
      i = p.nextIndex;
    } else if (arg === "--context-chars" || arg?.startsWith("--context-chars=")) {
      const inline = arg.startsWith("--context-chars=") ? arg.slice("--context-chars=".length) : undefined;
      const p = readFlagValue(argv, i, inline, "--context-chars");
      const n = Number(p.value);
      if (!Number.isInteger(n) || n < 0 || n > MAX_CONTEXT_CHARS) {
        throw new Error(`Invalid --context-chars "${p.value}": must be an integer between 0 and ${MAX_CONTEXT_CHARS}.`);
      }
      contextChars = n;
      i = p.nextIndex;
    } else if (arg === "--timeout-ms" || arg?.startsWith("--timeout-ms=")) {
      const inline = arg.startsWith("--timeout-ms=") ? arg.slice("--timeout-ms=".length) : undefined;
      const p = readFlagValue(argv, i, inline, "--timeout-ms");
      const n = Number(p.value);
      if (!Number.isInteger(n) || n < 1000 || n > 120_000) {
        throw new Error(`Invalid --timeout-ms "${p.value}": must be an integer between 1000 and 120000.`);
      }
      timeoutMs = n;
      i = p.nextIndex;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (help) {
    return { help: true, json, protocol, baseUrl, model, apiKey, toolCalling, contextChars, timeoutMs };
  }

  if (!baseUrl) {
    throw new Error("Missing required --base-url <url>.");
  }
  const parsedUrl = new URL(baseUrl);
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error(`Invalid --base-url protocol "${parsedUrl.protocol}": only http: and https: are allowed.`);
  }
  if (!model) {
    throw new Error("Missing required --model <id>.");
  }

  const resolvedKey =
    apiKey ||
    env.LLM_API_KEY?.trim() ||
    (protocol === "anthropic" ? env.ANTHROPIC_API_KEY?.trim() : env.OPENAI_API_KEY?.trim()) ||
    "";
  if (!resolvedKey) {
    const hint = protocol === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
    throw new Error(`Missing API key: pass --api-key <key> or set LLM_API_KEY / ${hint}.`);
  }

  return {
    help: false,
    json,
    protocol,
    baseUrl: baseUrl.trim().replace(/\/+$/, ""),
    model,
    apiKey: resolvedKey,
    toolCalling,
    contextChars,
    timeoutMs,
  };
}

export function resolveEndpoint(baseUrl, protocol = "openai") {
  const clean = String(baseUrl).trim().replace(/\/+$/, "");
  if (protocol === "anthropic") {
    if (clean.endsWith("/messages")) return clean;
    if (clean.endsWith("/v1")) return `${clean}/messages`;
    return `${clean}/v1/messages`;
  }
  if (clean.endsWith("/chat/completions")) return clean;
  if (clean.endsWith("/v1")) return `${clean}/chat/completions`;
  return `${clean}/v1/chat/completions`;
}

function normalizeModelId(id) {
  return String(id ?? "")
    .trim()
    .toLowerCase()
    .replace(/^[a-z0-9_-]+\//, "")
    .replace(/-\d{8}$/, "")
    .replace(/-\d{4}-\d{2}-\d{2}$/, "")
    .replace(/:(?:free|beta|latest)$/, "");
}

export function checkModelMatch(requested, reported) {
  if (!reported || typeof reported !== "string" || !reported.trim()) {
    return { status: "unknown", normalizedRequested: normalizeModelId(requested), normalizedReported: null };
  }
  const reqNorm = normalizeModelId(requested);
  const repNorm = normalizeModelId(reported);
  if (reqNorm === repNorm) {
    return { status: "match", normalizedRequested: reqNorm, normalizedReported: repNorm };
  }
  // Allow common dot/dash minor version equivalence (e.g. claude-sonnet-4.6 vs claude-sonnet-4-6)
  const reqCanonical = reqNorm.replaceAll(".", "-");
  const repCanonical = repNorm.replaceAll(".", "-");
  if (reqCanonical === repCanonical) {
    return { status: "match", normalizedRequested: reqNorm, normalizedReported: repNorm };
  }
  return { status: "mismatch", normalizedRequested: reqNorm, normalizedReported: repNorm };
}

export function buildHaystackPrompt(targetChars, secretCode = "PROBE-7492-XZ") {
  const filler =
    "System telemetry log entry: nominal edge routing latency, valid TLS handshake, balanced memory utilization, no dropped frames. ";
  const half = Math.max(0, Math.floor(targetChars / 2));
  let before = "";
  while (before.length < half) before += filler;
  let after = "";
  while (after.length < half) after += filler;
  return `${before.slice(0, half)}\n[VERIFICATION_CODE: ${secretCode}]\n${after.slice(0, half)}\n\nQuestion: What is the exact VERIFICATION_CODE above? Reply with ONLY the code.`;
}

export function parseOpenAiSseChunk(line) {
  const trimmed = String(line ?? "").trim();
  if (!trimmed.startsWith("data:")) return null;
  const payload = trimmed.slice(5).trim();
  if (!payload || payload === "[DONE]") return { done: true, delta: "", model: null, outputTokens: null };
  try {
    const obj = JSON.parse(payload);
    const delta = obj?.choices?.[0]?.delta?.content ?? "";
    const model = typeof obj?.model === "string" ? obj.model : null;
    const outputTokens =
      typeof obj?.usage?.completion_tokens === "number" ? obj.usage.completion_tokens : null;
    return { done: false, delta: typeof delta === "string" ? delta : "", model, outputTokens };
  } catch {
    return null;
  }
}

export function parseAnthropicSseChunk(line) {
  const trimmed = String(line ?? "").trim();
  if (!trimmed.startsWith("data:")) return null;
  const payload = trimmed.slice(5).trim();
  if (!payload || payload === "[DONE]") return { done: true, delta: "", model: null, outputTokens: null };
  try {
    const obj = JSON.parse(payload);
    if (obj?.type === "message_start") {
      const model = typeof obj?.message?.model === "string" ? obj.message.model : null;
      return { done: false, delta: "", model, outputTokens: null };
    }
    if (obj?.type === "content_block_delta" && obj?.delta?.type === "text_delta") {
      const delta = typeof obj.delta.text === "string" ? obj.delta.text : "";
      return { done: false, delta, model: null, outputTokens: null };
    }
    if (obj?.type === "message_delta") {
      const outputTokens =
        typeof obj?.usage?.output_tokens === "number" ? obj.usage.output_tokens : null;
      return { done: false, delta: "", model: null, outputTokens };
    }
    if (obj?.type === "message_stop") {
      return { done: true, delta: "", model: null, outputTokens: null };
    }
    return { done: false, delta: "", model: null, outputTokens: null };
  } catch {
    return null;
  }
}

async function readBoundedText(res, maxBytes = MAX_RESPONSE_BYTES) {
  if (!res.body) {
    const text = await res.text();
    return text.slice(0, maxBytes);
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        const overflow = total - maxBytes;
        const slice = value.subarray(0, Math.max(0, value.byteLength - overflow));
        chunks.push(Buffer.from(slice));
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

function authHeaders(protocol, apiKey) {
  if (protocol === "anthropic") {
    return {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    };
  }
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey}`,
  };
}

function estimateTokensFromText(text) {
  const clean = String(text ?? "").trim();
  if (!clean) return 0;
  return Math.max(1, Math.round(clean.length / 4));
}

async function runStreamProbe({ endpoint, protocol, apiKey, model, timeoutMs }) {
  const started = performance.now();
  const body =
    protocol === "anthropic"
      ? {
          model,
          stream: true,
          max_tokens: 120,
          temperature: 0,
          messages: [{ role: "user", content: "Explain in 2 short sentences what TLS encryption protects." }],
        }
      : {
          model,
          stream: true,
          stream_options: { include_usage: true },
          max_tokens: 120,
          temperature: 0,
          messages: [{ role: "user", content: "Explain in 2 short sentences what TLS encryption protects." }],
        };

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: authHeaders(protocol, apiKey),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      const errBody = await readBoundedText(res, 1024).catch(() => "");
      return {
        name: "streaming_ttft_tps",
        status: "fail",
        httpStatus: res.status,
        ttftMs: null,
        totalMs: Math.round(performance.now() - started),
        tps: null,
        reportedModel: null,
        modelMatch: "unknown",
        message: redactKey(`HTTP ${res.status}: ${errBody.trim().slice(0, 160)}`, apiKey),
      };
    }

    if (!res.body) {
      return {
        name: "streaming_ttft_tps",
        status: "fail",
        httpStatus: res.status,
        ttftMs: null,
        totalMs: Math.round(performance.now() - started),
        tps: null,
        reportedModel: null,
        modelMatch: "unknown",
        message: "Empty response stream",
      };
    }

    const parser = protocol === "anthropic" ? parseAnthropicSseChunk : parseOpenAiSseChunk;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let totalBytes = 0;
    let ttftMs = null;
    let reportedModel = null;
    let outputTokens = null;
    let text = "";

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_RESPONSE_BYTES) {
          await reader.cancel().catch(() => {});
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const parsed = parser(line);
          if (!parsed) continue;
          if (!reportedModel && parsed.model) reportedModel = parsed.model;
          if (parsed.outputTokens !== null) outputTokens = parsed.outputTokens;
          if (parsed.delta) {
            if (ttftMs === null) ttftMs = Math.round(performance.now() - started);
            text += parsed.delta;
          }
        }
      }
      if (buffer.trim()) {
        const parsed = parser(buffer);
        if (parsed) {
          if (!reportedModel && parsed.model) reportedModel = parsed.model;
          if (parsed.outputTokens !== null) outputTokens = parsed.outputTokens;
          if (parsed.delta) {
            if (ttftMs === null) ttftMs = Math.round(performance.now() - started);
            text += parsed.delta;
          }
        }
      }
    } finally {
      reader.releaseLock();
    }

    const totalMs = Math.round(performance.now() - started);
    const tokCount = outputTokens ?? estimateTokensFromText(text);
    const genSec = Math.max((totalMs - (ttftMs ?? 0)) / 1000, 0.05);
    const tps = tokCount > 0 ? Number((tokCount / genSec).toFixed(1)) : null;
    const match = checkModelMatch(model, reportedModel);

    let status = text.trim().length > 0 ? "pass" : "fail";
    let message =
      status === "pass"
        ? `TTFT ${ttftMs ?? "-"}ms, TPS ${tps ?? "-"} tok/s`
        : "No text deltas received in SSE stream";

    if (status === "pass" && match.status === "mismatch") {
      status = "warn";
      message += ` | Model mismatch: requested "${model}", reported "${reportedModel}"`;
    } else if (status === "pass" && match.status === "match") {
      message += ` | Model matched (${reportedModel})`;
    }

    return {
      name: "streaming_ttft_tps",
      status,
      httpStatus: res.status,
      ttftMs,
      totalMs,
      tps,
      outputTokens: tokCount,
      reportedModel,
      modelMatch: match.status,
      message,
    };
  } catch (err) {
    return {
      name: "streaming_ttft_tps",
      status: "fail",
      httpStatus: null,
      ttftMs: null,
      totalMs: Math.round(performance.now() - started),
      tps: null,
      reportedModel: null,
      modelMatch: "unknown",
      message: redactKey(err instanceof Error ? err.message : String(err), apiKey),
    };
  }
}

async function runToolCallingProbe({ endpoint, protocol, apiKey, model, timeoutMs }) {
  const started = performance.now();
  const body =
    protocol === "anthropic"
      ? {
          model,
          max_tokens: 128,
          temperature: 0,
          tools: [
            {
              name: TOOL_NAME,
              description: "Return probe status for a given region code.",
              input_schema: {
                type: "object",
                properties: { region: { type: "string" } },
                required: ["region"],
              },
            },
          ],
          tool_choice: { type: "tool", name: TOOL_NAME },
          messages: [{ role: "user", content: "Check the probe status for region us-east." }],
        }
      : {
          model,
          max_tokens: 128,
          temperature: 0,
          tools: [
            {
              type: "function",
              function: {
                name: TOOL_NAME,
                description: "Return probe status for a given region code.",
                parameters: {
                  type: "object",
                  properties: { region: { type: "string" } },
                  required: ["region"],
                },
              },
            },
          ],
          tool_choice: { type: "function", function: { name: TOOL_NAME } },
          messages: [{ role: "user", content: "Check the probe status for region us-east." }],
        };

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: authHeaders(protocol, apiKey),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const raw = await readBoundedText(res, MAX_RESPONSE_BYTES);
    const totalMs = Math.round(performance.now() - started);

    if (!res.ok) {
      return {
        name: "tool_calling",
        status: "fail",
        httpStatus: res.status,
        totalMs,
        message: redactKey(`HTTP ${res.status}: ${raw.trim().slice(0, 160)}`, apiKey),
      };
    }

    const json = JSON.parse(raw);
    let called = false;
    let argsValid = false;

    if (protocol === "anthropic") {
      const blocks = Array.isArray(json?.content) ? json.content : [];
      const block = blocks.find((b) => b?.type === "tool_use" && b?.name === TOOL_NAME);
      if (block) {
        called = true;
        argsValid = typeof block.input?.region === "string" && block.input.region.trim().length > 0;
      }
    } else {
      const calls = json?.choices?.[0]?.message?.tool_calls;
      const call = Array.isArray(calls) ? calls.find((c) => c?.function?.name === TOOL_NAME) : null;
      if (call) {
        called = true;
        try {
          const args = JSON.parse(call.function.arguments || "{}");
          argsValid = typeof args?.region === "string" && args.region.trim().length > 0;
        } catch {
          argsValid = false;
        }
      }
    }

    if (called && argsValid) {
      return {
        name: "tool_calling",
        status: "pass",
        httpStatus: res.status,
        totalMs,
        message: `Structured call to "${TOOL_NAME}" with valid arguments`,
      };
    }
    return {
      name: "tool_calling",
      status: "fail",
      httpStatus: res.status,
      totalMs,
      message: called
        ? `Tool "${TOOL_NAME}" called but arguments were invalid`
        : "Model did not return a structured tool call",
    };
  } catch (err) {
    return {
      name: "tool_calling",
      status: "fail",
      httpStatus: null,
      totalMs: Math.round(performance.now() - started),
      message: redactKey(err instanceof Error ? err.message : String(err), apiKey),
    };
  }
}

async function runContextProbe({ endpoint, protocol, apiKey, model, timeoutMs, contextChars }) {
  const started = performance.now();
  const secretCode = `AIPLAN-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
  const prompt = buildHaystackPrompt(contextChars, secretCode);
  const body = {
    model,
    max_tokens: 48,
    temperature: 0,
    messages: [{ role: "user", content: prompt }],
  };

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: authHeaders(protocol, apiKey),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const raw = await readBoundedText(res, MAX_RESPONSE_BYTES);
    const totalMs = Math.round(performance.now() - started);

    if (!res.ok) {
      return {
        name: "context_haystack",
        status: "fail",
        httpStatus: res.status,
        totalMs,
        contextChars,
        message: redactKey(`HTTP ${res.status}: ${raw.trim().slice(0, 160)}`, apiKey),
      };
    }

    const json = JSON.parse(raw);
    const reply =
      protocol === "anthropic"
        ? (Array.isArray(json?.content) ? json.content.map((b) => b?.text ?? "").join(" ") : "")
        : (json?.choices?.[0]?.message?.content ?? "");
    const found = String(reply).toUpperCase().includes(secretCode);

    return {
      name: "context_haystack",
      status: found ? "pass" : "fail",
      httpStatus: res.status,
      totalMs,
      contextChars,
      message: found
        ? `Retrieved exact verification code from ${contextChars}-char context`
        : `Failed to retrieve code from ${contextChars}-char context`,
    };
  } catch (err) {
    return {
      name: "context_haystack",
      status: "fail",
      httpStatus: null,
      totalMs: Math.round(performance.now() - started),
      contextChars,
      message: redactKey(err instanceof Error ? err.message : String(err), apiKey),
    };
  }
}

export async function runProbeSuite(options) {
  const {
    baseUrl,
    apiKey,
    model,
    protocol = "openai",
    toolCalling = true,
    contextChars = 0,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = options;

  const endpoint = resolveEndpoint(baseUrl, protocol);
  const probes = [];

  const streamResult = await runStreamProbe({ endpoint, protocol, apiKey, model, timeoutMs });
  probes.push(streamResult);

  if (toolCalling) {
    const toolResult = await runToolCallingProbe({ endpoint, protocol, apiKey, model, timeoutMs });
    probes.push(toolResult);
  }

  if (contextChars > 0) {
    const ctxResult = await runContextProbe({
      endpoint,
      protocol,
      apiKey,
      model,
      timeoutMs,
      contextChars,
    });
    probes.push(ctxResult);
  }

  const hasFail = probes.some((p) => p.status === "fail");
  const hasWarn = probes.some((p) => p.status === "warn");
  const verdict = hasFail ? "FAIL" : hasWarn ? "WARN" : "PASS";

  return {
    verdict,
    protocol,
    endpoint,
    requestedModel: model,
    reportedModel: streamResult.reportedModel ?? null,
    metrics: {
      ttftMs: streamResult.ttftMs ?? null,
      tps: streamResult.tps ?? null,
      totalStreamMs: streamResult.totalMs ?? null,
    },
    probes,
    checkedAt: new Date().toISOString(),
  };
}

export function formatProbeReport(report) {
  const lines = [
    `LLM API Probe Report — Verdict: ${report.verdict}`,
    `Endpoint: ${report.endpoint} (${report.protocol})`,
    `Model:    requested="${report.requestedModel}" reported="${report.reportedModel ?? "n/a"}"`,
    `Metrics:  TTFT=${report.metrics.ttftMs ?? "-"}ms | TPS=${report.metrics.tps ?? "-"} tok/s`,
    "",
    "Probes:",
  ];

  for (const p of report.probes) {
    lines.push(`- [${p.status.toUpperCase()}] ${p.name}: ${p.message} (${p.totalMs ?? "-"}ms)`);
  }

  lines.push(
    "",
    "Tip: Compare official LLM token rates & relay discounts at https://aiplan.info/en/api-pricing",
  );
  return lines.join("\n");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const report = await runProbeSuite(args);
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatProbeReport(report));
  }
  if (report.verdict === "FAIL") {
    process.exitCode = 1;
  }
}

function isDirectCliRun() {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
}

if (isDirectCliRun()) {
  main().catch((err) => {
    console.error(`[llm-api-probe] Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
