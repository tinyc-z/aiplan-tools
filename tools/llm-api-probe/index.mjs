#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_TIMEOUT_MS = 25_000;
const MAX_RESPONSE_BYTES = 512 * 1024;
const MAX_CONTEXT_CHARS = 200_000;
const TOOL_NAME = "get_probe_status";

export const PRESETS = {
  openai: { protocol: "openai", baseUrl: "https://api.openai.com/v1" },
  anthropic: { protocol: "anthropic", baseUrl: "https://api.anthropic.com/v1" },
  deepseek: { protocol: "openai", baseUrl: "https://api.deepseek.com/v1" },
  openrouter: { protocol: "openai", baseUrl: "https://openrouter.ai/api/v1" },
  gemini: { protocol: "openai", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai" },
};

const OFFICIAL_HOSTS = {
  openai: "api.openai.com",
  anthropic: "api.anthropic.com",
};

const SENSITIVE_QUERY_KEYS = new Set(["key", "api_key", "apikey", "token", "access_token", "auth", "secret"]);

function readToolVersion() {
  try {
    const raw = fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8");
    const parsed = JSON.parse(raw);
    return typeof parsed?.version === "string" && parsed.version.trim() ? parsed.version.trim() : "0.3.0";
  } catch {
    return "0.3.0";
  }
}

export const TOOL_VERSION = readToolVersion();

export function redactKey(text, apiKey) {
  let s = String(text ?? "");
  if (!apiKey) return s;
  s = s.replaceAll(apiKey, "***");
  try {
    const encoded = encodeURIComponent(apiKey);
    if (encoded && encoded !== apiKey) {
      s = s.replaceAll(encoded, "***");
    }
  } catch {
    // ignore malformed surrogate sequences
  }
  return s;
}

export function formatError(err, apiKey = "") {
  const base = err instanceof Error ? err.message : String(err);
  const cause = err && typeof err === "object" ? err.cause : undefined;
  const causePart =
    cause && typeof cause === "object"
      ? (cause.code || cause.message || "")
      : typeof cause === "string"
        ? cause
        : "";
  const combined = causePart && !base.includes(String(causePart)) ? `${base} (${causePart})` : base;
  return redactKey(combined, apiKey);
}

export function sanitizeEndpointForDisplay(rawUrl) {
  try {
    const u = new URL(rawUrl);
    u.username = "";
    u.password = "";
    for (const k of [...u.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEYS.has(k.toLowerCase())) {
        u.searchParams.set(k, "***");
      }
    }
    return u.toString();
  } catch {
    return String(rawUrl ?? "").replace(/\/\/[^/@]+@/, "//***@");
  }
}

function isLoopbackHost(hostname) {
  const h = String(hostname ?? "").toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h === "::1";
}

function normalizeHostname(hostname) {
  return String(hostname ?? "").trim().toLowerCase().replace(/\.$/, "");
}

function readFlagValue(argv, index, inlineValue, flagName) {
  if (inlineValue !== undefined) {
    const trimmed = inlineValue.trim();
    if (!trimmed) throw new Error(`Option ${flagName} requires a non-empty value.`);
    return { value: trimmed, nextIndex: index };
  }
  const nextRaw = argv[index + 1];
  const next = nextRaw?.trim();
  if (!next || next.startsWith("-")) {
    throw new Error(`Option ${flagName} requires a value (got "${nextRaw ?? ""}"). Use ${flagName}=<value> if the value starts with "-".`);
  }
  return { value: next, nextIndex: index + 1 };
}

function printHelp() {
  console.log(`llm-api-probe v${TOOL_VERSION} — Local zero-trust LLM API authenticity & speed probe

Connects directly from your machine to any OpenAI- or Anthropic-compatible endpoint.
Your API key is NEVER sent to any third-party server.

Usage:
  node tools/llm-api-probe/index.mjs --base-url <url> --model <id> [--api-key <key>] [options]

Options:
  --preset <name>           Preset: openai | anthropic | deepseek | openrouter | gemini
  --base-url <url>          API base URL (e.g. https://api.openai.com/v1)
  --model <id>              Target model ID (e.g. gpt-4o-mini, claude-sonnet-4-6)
  --api-key <key>           API key (prefer LLM_API_KEY; official OPENAI/ANTHROPIC keys only sent to official hosts)
  --protocol <type>         Protocol: openai | anthropic (default: openai)
  --no-tool-calling         Skip the structured Tool Calling probe
  --context-chars <0..200k> Run needle-in-a-haystack context probe with N chars (default: 0, off)
  --timeout-ms <ms>         Per-probe timeout in ms, 1000..120000 (default: ${DEFAULT_TIMEOUT_MS})
  --allow-insecure-http     Allow plaintext http:// to non-loopback hosts (unsafe)
  --strict                  Exit with code 1 on WARN as well as FAIL
  --no-color                Disable ANSI colors in report output
  --json                    Output structured JSON report
  -v, --version             Show version number
  -h, --help                Show this help text

Examples:
  OPENAI_API_KEY=sk-... node tools/llm-api-probe/index.mjs --preset openai --model gpt-4o-mini

  LLM_API_KEY=sk-... node tools/llm-api-probe/index.mjs \\
    --base-url https://relay.example.com/v1 --model gpt-4o-mini --strict

  ANTHROPIC_API_KEY=sk-ant-... node tools/llm-api-probe/index.mjs \\
    --preset anthropic --model claude-sonnet-4-6 --context-chars 16000
`);
}

export function parseArgs(argv, env = process.env) {
  let help = false;
  let version = false;
  let json = false;
  let strict = false;
  let allowInsecureHttp = false;
  let noColor = Boolean(env.NO_COLOR);
  let protocol = "openai";
  let protocolExplicit = false;
  let baseUrl = "";
  let baseUrlExplicit = false;
  let presetName = "";
  let model = "";
  let apiKey = "";
  let toolCalling = true;
  let contextChars = 0;
  let timeoutMs = DEFAULT_TIMEOUT_MS;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "-v" || arg === "--version") {
      version = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--strict") {
      strict = true;
    } else if (arg === "--allow-insecure-http") {
      allowInsecureHttp = true;
    } else if (arg === "--no-color") {
      noColor = true;
    } else if (arg === "--no-tool-calling") {
      toolCalling = false;
    } else if (arg === "--preset" || arg?.startsWith("--preset=")) {
      const inline = arg.startsWith("--preset=") ? arg.slice("--preset=".length) : undefined;
      const p = readFlagValue(argv, i, inline, "--preset");
      const key = p.value.toLowerCase();
      if (!Object.hasOwn(PRESETS, key)) {
        throw new Error(`Invalid --preset "${p.value}": expected one of ${Object.keys(PRESETS).join(", ")}.`);
      }
      presetName = key;
      i = p.nextIndex;
    } else if (arg === "--base-url" || arg?.startsWith("--base-url=")) {
      const inline = arg.startsWith("--base-url=") ? arg.slice("--base-url=".length) : undefined;
      const p = readFlagValue(argv, i, inline, "--base-url");
      baseUrl = p.value;
      baseUrlExplicit = true;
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
      protocolExplicit = true;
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

  if (presetName) {
    const preset = PRESETS[presetName];
    if (!baseUrlExplicit) baseUrl = preset.baseUrl;
    if (!protocolExplicit) protocol = preset.protocol;
  }

  if (help || version) {
    return { help, version, json, strict, allowInsecureHttp, noColor, protocol, baseUrl, model, apiKey, toolCalling, contextChars, timeoutMs };
  }

  if (!baseUrl) {
    throw new Error("Missing required --base-url <url> (or --preset <name>).");
  }
  const parsedUrl = new URL(baseUrl);
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error(`Invalid --base-url protocol "${parsedUrl.protocol}": only http: and https: are allowed.`);
  }
  const hostname = normalizeHostname(parsedUrl.hostname);
  if (parsedUrl.protocol === "http:" && !isLoopbackHost(hostname) && !allowInsecureHttp) {
    throw new Error(
      `Refusing insecure plaintext http:// --base-url "${hostname}" to protect your API key. Use https://, a loopback address (localhost/127.0.0.1/[::1]), or pass --allow-insecure-http to override.`,
    );
  }
  if (!model) {
    throw new Error("Missing required --model <id>.");
  }

  const officialHost = OFFICIAL_HOSTS[protocol];
  const isOfficialHost =
    parsedUrl.protocol === "https:" &&
    (!parsedUrl.port || parsedUrl.port === "443") &&
    hostname === officialHost;
  const officialEnvName = protocol === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
  const officialEnvKey = env[officialEnvName]?.trim() || "";

  let resolvedKey = apiKey || env.LLM_API_KEY?.trim() || "";
  if (!resolvedKey && isOfficialHost) {
    resolvedKey = officialEnvKey;
  }
  if (!resolvedKey) {
    if (!isOfficialHost && officialEnvKey) {
      throw new Error(
        `Refusing to send ${officialEnvName} to third-party host "${hostname}" (only allowed for "${officialHost}"). Pass --api-key <key> or set LLM_API_KEY explicitly.`,
      );
    }
    throw new Error(
      isOfficialHost
        ? `Missing API key: pass --api-key <key> or set LLM_API_KEY / ${officialEnvName}.`
        : `Missing API key for third-party host "${hostname}": pass --api-key <key> or set LLM_API_KEY.`,
    );
  }

  return {
    help: false,
    version: false,
    json,
    strict,
    allowInsecureHttp,
    noColor,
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
  if (clean.endsWith("/v1") || clean.endsWith("/openai")) return `${clean}/chat/completions`;
  return `${clean}/v1/chat/completions`;
}

function normalizeModelId(id) {
  let s = String(id ?? "").trim().toLowerCase();
  // Strip multi-segment path prefixes (e.g. openai/, accounts/fireworks/models/)
  s = s.replace(/^.*\//, "");
  // Strip cloud/region vendor prefixes (e.g. us.anthropic., global.openai.)
  s = s.replace(/^(?:(?:us|eu|ap|apac|global)\.)?(?:anthropic|openai|meta|amazon|mistral|cohere|deepseek|google)\./, "");
  // Strip tag, @date, Bedrock version (-v1:0), -latest, and trailing date suffixes
  for (let pass = 0; pass < 3; pass++) {
    const next = s
      .replace(/:(?:free|beta|latest|nitro|thinking|online)$/, "")
      .replace(/@[\w.-]+$/, "")
      .replace(/-v\d+:\d+$/, "")
      .replace(/-latest$/, "")
      .replace(/-\d{8}$/, "")
      .replace(/-\d{4}-\d{2}-\d{2}$/, "");
    if (next === s) break;
    s = next;
  }
  return s;
}

export function isReasoningModel(model) {
  const norm = normalizeModelId(model);
  return /^(o1|o3|o4-mini|gpt-5)/i.test(norm);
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

const HAYSTACK_WORDS = [
  "amber", "brisk", "cedar", "delta", "ember", "flint", "grove", "hazel",
  "index", "jolly", "kelp", "linen", "maple", "north", "orbit", "prism",
  "quartz", "ridge", "slate", "tempo", "ultra", "vivid", "woven", "xenon",
  "yield", "zenith", "alloy", "beacon", "cobalt", "drift", "epoch", "frost",
  "glint", "harbor", "ivory", "jewel", "kernel", "latch", "mosaic", "nexus",
  "oxide", "pulse", "quiver", "relay", "signal", "timber", "uplink", "vector",
  "walnut", "xylem", "yarrow", "zephyr", "anchor", "bridge", "cipher", "domain",
  "engine", "fabric", "gateway", "horizon", "intake", "ledger", "matrix", "packet",
];

function createHaystackFiller(targetLen, seed, startSeq = 1) {
  let state = (seed >>> 0) || 0x9e3779b9;
  const nextRand = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
  let seq = startSeq;
  let out = "";
  while (out.length < targetLen) {
    const w1 = HAYSTACK_WORDS[nextRand() % HAYSTACK_WORDS.length];
    const w2 = HAYSTACK_WORDS[nextRand() % HAYSTACK_WORDS.length];
    const tag = (nextRand() & 0xffff).toString(16).padStart(4, "0");
    out += `[${String(seq++).padStart(4, "0")}] ${w1}-${tag} ${w2} ok\n`;
  }
  return { text: out.slice(0, targetLen), nextSeq: seq };
}

export function buildHaystackPrompt(targetChars, secretCode) {
  const code = secretCode || `AIPLAN-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
  const half = Math.max(0, Math.floor(targetChars / 2));
  const seed = crypto.randomBytes(4).readUInt32LE(0);
  const before = createHaystackFiller(half, seed, 1);
  const after = createHaystackFiller(half, seed ^ 0x5bd1e995, before.nextSeq);
  return `${before.text}\n[VERIFICATION_CODE: ${code}]\n${after.text}\n\nQuestion: What is the exact VERIFICATION_CODE above? Reply with ONLY the code.`;
}

function previewErrorText(text, apiKey, maxLen = 160) {
  return redactKey(text, apiKey).trim().slice(0, maxLen);
}

function extractErrorMessage(errObj) {
  if (!errObj) return "Unknown stream error";
  if (typeof errObj === "string") return errObj;
  if (typeof errObj?.message === "string") return errObj.message;
  if (typeof errObj?.error?.message === "string") return errObj.error.message;
  try {
    return JSON.stringify(errObj);
  } catch {
    return "Unknown stream error";
  }
}

export function parseOpenAiSseChunk(line) {
  const trimmed = String(line ?? "").trim();
  if (!trimmed.startsWith("data:")) return null;
  const payload = trimmed.slice(5).trim();
  if (!payload || payload === "[DONE]") {
    return { done: true, delta: "", reasoningDelta: "", model: null, outputTokens: null, error: null };
  }
  try {
    const obj = JSON.parse(payload);
    if (obj?.error) {
      return {
        done: true,
        delta: "",
        reasoningDelta: "",
        model: null,
        outputTokens: null,
        error: extractErrorMessage(obj.error),
      };
    }
    const deltaObj = obj?.choices?.[0]?.delta;
    const delta = typeof deltaObj?.content === "string" ? deltaObj.content : "";
    const reasoningRaw = deltaObj?.reasoning_content ?? deltaObj?.reasoning ?? "";
    const reasoningDelta = typeof reasoningRaw === "string" ? reasoningRaw : "";
    const model = typeof obj?.model === "string" ? obj.model : null;
    const outputTokens =
      typeof obj?.usage?.completion_tokens === "number" ? obj.usage.completion_tokens : null;
    return { done: false, delta, reasoningDelta, model, outputTokens, error: null };
  } catch {
    return null;
  }
}

export function parseAnthropicSseChunk(line) {
  const trimmed = String(line ?? "").trim();
  if (!trimmed.startsWith("data:")) return null;
  const payload = trimmed.slice(5).trim();
  if (!payload || payload === "[DONE]") {
    return { done: true, delta: "", reasoningDelta: "", model: null, outputTokens: null, error: null };
  }
  try {
    const obj = JSON.parse(payload);
    if (obj?.type === "error" || obj?.error) {
      return {
        done: true,
        delta: "",
        reasoningDelta: "",
        model: null,
        outputTokens: null,
        error: extractErrorMessage(obj.error ?? obj),
      };
    }
    if (obj?.type === "message_start") {
      const model = typeof obj?.message?.model === "string" ? obj.message.model : null;
      return { done: false, delta: "", reasoningDelta: "", model, outputTokens: null, error: null };
    }
    if (obj?.type === "content_block_delta" && obj?.delta?.type === "text_delta") {
      const delta = typeof obj.delta.text === "string" ? obj.delta.text : "";
      return { done: false, delta, reasoningDelta: "", model: null, outputTokens: null, error: null };
    }
    if (obj?.type === "content_block_delta" && obj?.delta?.type === "thinking_delta") {
      const reasoningDelta = typeof obj.delta.thinking === "string" ? obj.delta.thinking : "";
      return { done: false, delta: "", reasoningDelta, model: null, outputTokens: null, error: null };
    }
    if (obj?.type === "message_delta") {
      const outputTokens =
        typeof obj?.usage?.output_tokens === "number" ? obj.usage.output_tokens : null;
      return { done: false, delta: "", reasoningDelta: "", model: null, outputTokens, error: null };
    }
    if (obj?.type === "message_stop") {
      return { done: true, delta: "", reasoningDelta: "", model: null, outputTokens: null, error: null };
    }
    return { done: false, delta: "", reasoningDelta: "", model: null, outputTokens: null, error: null };
  } catch {
    return null;
  }
}

function applyCompatBody(baseBody, protocol, { useMaxCompletionTokens, omitTemperature, omitStreamOptions }) {
  const copy = { ...baseBody };
  if (protocol === "openai" && useMaxCompletionTokens && "max_tokens" in copy) {
    copy.max_completion_tokens = copy.max_tokens;
    delete copy.max_tokens;
  }
  if (omitTemperature) {
    delete copy.temperature;
  }
  if (protocol === "openai" && omitStreamOptions) {
    delete copy.stream_options;
  }
  return copy;
}

function computeCompatFallback(errBody, protocol, compat, { allowStreamOptions = false } = {}) {
  const msg = String(errBody ?? "");
  const mentionsTemp = /temperature/i.test(msg);
  const mentionsMaxTok = /max_tokens|max_completion_tokens/i.test(msg);
  const mentionsStreamOpt = /stream_options/i.test(msg);

  const next = { ...compat };
  const changed = [];

  if (protocol === "anthropic") {
    if (mentionsTemp && !next.omitTemperature) {
      next.omitTemperature = true;
      changed.push("omitted temperature");
    }
  } else {
    if (mentionsMaxTok && !next.useMaxCompletionTokens) {
      next.useMaxCompletionTokens = true;
      changed.push("max_completion_tokens");
    }
    if (mentionsTemp && !next.omitTemperature) {
      next.omitTemperature = true;
      changed.push("omitted temperature");
    }
    if (allowStreamOptions && mentionsStreamOpt && !next.omitStreamOptions) {
      next.omitStreamOptions = true;
      changed.push("omitted stream_options");
    }
  }

  if (changed.length === 0) return null;
  return { compat: next, note: `HTTP 400 compat fallback (${changed.join(", ")})` };
}

function isToolChoice400(errBody) {
  return /tool_choice/i.test(String(errBody ?? ""));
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
  const baseBody =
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

  const downgradeNotes = [];
  let compat = {
    useMaxCompletionTokens: protocol === "openai" && isReasoningModel(model),
    omitTemperature: protocol === "openai" && isReasoningModel(model),
    omitStreamOptions: false,
  };
  if (compat.useMaxCompletionTokens) {
    downgradeNotes.push("reasoning-model params (max_completion_tokens, omitted temperature)");
  }

  try {
    let res = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      const reqBody = applyCompatBody(baseBody, protocol, compat);
      if (compat.useMaxCompletionTokens) reqBody.max_completion_tokens = 256;
      res = await fetch(endpoint, {
        method: "POST",
        redirect: "error",
        headers: authHeaders(protocol, apiKey),
        body: JSON.stringify(reqBody),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (res.ok) break;

      const errBody = await readBoundedText(res, 1024).catch(() => "");
      if (attempt < 3 && res.status === 400) {
        const fallback = computeCompatFallback(errBody, protocol, compat, { allowStreamOptions: true });
        if (fallback) {
          compat = fallback.compat;
          downgradeNotes.push(fallback.note);
          continue;
        }
      }

      return {
        name: "streaming_ttft_tps",
        status: "fail",
        httpStatus: res.status,
        ttftMs: null,
        lastDeltaMs: null,
        chunkCount: 0,
        totalMs: Math.round(performance.now() - started),
        tps: null,
        tokenSource: null,
        reportedModel: null,
        modelMatch: "unknown",
        message: `HTTP ${res.status}: ${previewErrorText(errBody, apiKey, 160)}`,
      };
    }

    const contentType = (res.headers?.get("content-type") || "").toLowerCase();
    if (contentType.includes("application/json") && !contentType.includes("text/event-stream")) {
      const raw = await readBoundedText(res, MAX_RESPONSE_BYTES);
      const totalMs = Math.round(performance.now() - started);
      let json = null;
      try {
        json = JSON.parse(raw);
      } catch {
        return {
          name: "streaming_ttft_tps",
          status: "fail",
          httpStatus: res.status,
          ttftMs: null,
          lastDeltaMs: null,
          chunkCount: 0,
          totalMs,
          tps: null,
          tokenSource: null,
          reportedModel: null,
          modelMatch: "unknown",
          message: `Expected SSE stream, got invalid JSON: ${previewErrorText(raw, apiKey, 140)}`,
        };
      }

      if (json?.error || json?.type === "error") {
        return {
          name: "streaming_ttft_tps",
          status: "fail",
          httpStatus: res.status,
          ttftMs: null,
          lastDeltaMs: null,
          chunkCount: 0,
          totalMs,
          tps: null,
          tokenSource: null,
          reportedModel: typeof json?.model === "string" ? json.model : null,
          modelMatch: "unknown",
          message: `Stream error (JSON): ${previewErrorText(extractErrorMessage(json.error ?? json), apiKey, 200)}`,
        };
      }

      const reportedModel = typeof json?.model === "string" ? json.model : null;
      const text =
        protocol === "anthropic"
          ? (Array.isArray(json?.content) ? json.content.map((b) => b?.text ?? "").join("") : "")
          : (json?.choices?.[0]?.message?.content ?? "");
      const usageTok =
        protocol === "anthropic"
          ? (typeof json?.usage?.output_tokens === "number" ? json.usage.output_tokens : null)
          : (typeof json?.usage?.completion_tokens === "number" ? json.usage.completion_tokens : null);
      const tokenSource = usageTok !== null ? "usage" : "estimated";
      const tokCount = usageTok ?? estimateTokensFromText(text);
      const match = checkModelMatch(model, reportedModel);
      const noteParts = ["Endpoint ignored stream: true and returned application/json"];
      if (match.status === "mismatch") {
        noteParts.push(`Model mismatch: requested "${model}", reported "${reportedModel}"`);
      } else if (match.status === "match") {
        noteParts.push(`Model matched (${reportedModel})`);
      }
      if (downgradeNotes.length > 0) noteParts.push(`compat: ${downgradeNotes.join("; ")}`);

      return {
        name: "streaming_ttft_tps",
        status: String(text).trim().length > 0 ? "warn" : "fail",
        httpStatus: res.status,
        ttftMs: totalMs,
        lastDeltaMs: totalMs,
        chunkCount: String(text).trim().length > 0 ? 1 : 0,
        totalMs,
        tps: null,
        outputTokens: tokCount,
        tokenSource,
        reportedModel,
        modelMatch: match.status,
        message: redactKey(noteParts.join(" | "), apiKey),
      };
    }

    if (!res.body) {
      return {
        name: "streaming_ttft_tps",
        status: "fail",
        httpStatus: res.status,
        ttftMs: null,
        lastDeltaMs: null,
        chunkCount: 0,
        totalMs: Math.round(performance.now() - started),
        tps: null,
        tokenSource: null,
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
    let lastDeltaMs = null;
    let chunkCount = 0;
    let reportedModel = null;
    let outputTokens = null;
    let text = "";
    let reasoningText = "";
    let currentEvent = "";
    let sseError = null;

    const handleSseLine = (rawLine) => {
      const trimmed = rawLine.trim();
      if (!trimmed) {
        currentEvent = "";
        return;
      }
      if (trimmed.startsWith("event:")) {
        currentEvent = trimmed.slice(6).trim().toLowerCase();
        return;
      }
      if (currentEvent === "error" && trimmed.startsWith("data:")) {
        const payload = trimmed.slice(5).trim();
        try {
          sseError = extractErrorMessage(JSON.parse(payload));
        } catch {
          sseError = payload || "SSE error event";
        }
        return;
      }
      const parsed = parser(rawLine);
      if (!parsed) return;
      if (parsed.error) {
        sseError = parsed.error;
        return;
      }
      if (!reportedModel && parsed.model) reportedModel = parsed.model;
      if (parsed.outputTokens !== null) outputTokens = parsed.outputTokens;
      if (parsed.delta || parsed.reasoningDelta) {
        const nowMs = Math.round(performance.now() - started);
        if (ttftMs === null) ttftMs = nowMs;
        lastDeltaMs = nowMs;
        chunkCount++;
        if (parsed.delta) text += parsed.delta;
        if (parsed.reasoningDelta) reasoningText += parsed.reasoningDelta;
      }
    };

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
        for (const line of lines) handleSseLine(line);
        if (sseError) {
          await reader.cancel().catch(() => {});
          break;
        }
      }
      buffer += decoder.decode();
      if (!sseError && buffer) {
        for (const line of buffer.split(/\r?\n/)) handleSseLine(line);
      }
    } finally {
      reader.releaseLock();
    }

    const totalMs = Math.round(performance.now() - started);
    if (sseError) {
      return {
        name: "streaming_ttft_tps",
        status: "fail",
        httpStatus: res.status,
        ttftMs,
        lastDeltaMs,
        chunkCount,
        totalMs,
        tps: null,
        tokenSource: null,
        reportedModel,
        modelMatch: checkModelMatch(model, reportedModel).status,
        message: `Stream error: ${previewErrorText(sseError, apiKey, 200)}`,
      };
    }

    const tokenSource = outputTokens !== null ? "usage" : "estimated";
    const tokCount = outputTokens ?? estimateTokensFromText(text + reasoningText);
    const decodeSpanMs = (lastDeltaMs ?? totalMs) - (ttftMs ?? 0);
    const decodeSpanSec = Math.max(decodeSpanMs / 1000, 0.05);
    const tps =
      tokCount > 0 && chunkCount > 1
        ? Number((Math.max(tokCount - 1, 1) / decodeSpanSec).toFixed(1))
        : null;
    const match = checkModelMatch(model, reportedModel);

    const hasText = text.trim().length > 0;
    const hasReasoning = reasoningText.trim().length > 0;
    let status = hasText ? "pass" : hasReasoning ? "warn" : "fail";
    let message = hasText
      ? `TTFT ${ttftMs ?? "-"}ms, TPS ${tps ?? "-"} tok/s (${tokenSource})`
      : hasReasoning
        ? `Only reasoning/thinking deltas received (no visible text) | TTFT ${ttftMs ?? "-"}ms`
        : "No text deltas received in SSE stream";

    const isBufferedSuspect =
      status !== "fail" &&
      tokCount >= 8 &&
      (chunkCount <= 2 || (chunkCount <= 4 && decodeSpanMs < 80));
    if (isBufferedSuspect) {
      status = "warn";
      message += ` | WARN: suspected buffered/fake streaming (${chunkCount} chunks in ${decodeSpanMs}ms)`;
    }

    if (status !== "fail" && match.status === "mismatch") {
      status = "warn";
      message += ` | Model mismatch: requested "${model}", reported "${reportedModel}"`;
    } else if (status !== "fail" && match.status === "match") {
      message += ` | Model matched (${reportedModel})`;
    }

    if (downgradeNotes.length > 0) {
      message += ` | compat: ${downgradeNotes.join("; ")}`;
    }

    return {
      name: "streaming_ttft_tps",
      status,
      httpStatus: res.status,
      ttftMs,
      lastDeltaMs,
      chunkCount,
      totalMs,
      tps,
      outputTokens: tokCount,
      tokenSource,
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
      lastDeltaMs: null,
      chunkCount: 0,
      totalMs: Math.round(performance.now() - started),
      tps: null,
      tokenSource: null,
      reportedModel: null,
      modelMatch: "unknown",
      message: formatError(err, apiKey),
    };
  }
}

async function runToolCallingProbe({ endpoint, protocol, apiKey, model, timeoutMs }) {
  const started = performance.now();
  const baseBody =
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

  const downgradeNotes = [];
  let compat = {
    useMaxCompletionTokens: protocol === "openai" && isReasoningModel(model),
    omitTemperature: protocol === "openai" && isReasoningModel(model),
    omitStreamOptions: false,
  };
  let usedAutoToolChoice = false;
  if (compat.useMaxCompletionTokens) {
    downgradeNotes.push("reasoning-model params (max_completion_tokens, omitted temperature)");
  }

  try {
    let res = null;
    let raw = "";
    for (let attempt = 0; attempt < 4; attempt++) {
      const reqBody = applyCompatBody(baseBody, protocol, compat);
      if (compat.useMaxCompletionTokens) reqBody.max_completion_tokens = 384;
      if (usedAutoToolChoice) {
        reqBody.tool_choice = protocol === "anthropic" ? { type: "auto" } : "auto";
      }
      res = await fetch(endpoint, {
        method: "POST",
        redirect: "error",
        headers: authHeaders(protocol, apiKey),
        body: JSON.stringify(reqBody),
        signal: AbortSignal.timeout(timeoutMs),
      });
      raw = await readBoundedText(res, MAX_RESPONSE_BYTES);
      if (res.ok) break;

      if (res.status === 400 && attempt < 3) {
        if (!usedAutoToolChoice && isToolChoice400(raw)) {
          usedAutoToolChoice = true;
          downgradeNotes.push("tool_choice auto fallback");
          continue;
        }
        const fallback = computeCompatFallback(raw, protocol, compat, { allowStreamOptions: false });
        if (fallback) {
          compat = fallback.compat;
          downgradeNotes.push(fallback.note);
          continue;
        }
      }
      break;
    }

    const totalMs = Math.round(performance.now() - started);

    if (!res.ok) {
      return {
        name: "tool_calling",
        status: "fail",
        httpStatus: res.status,
        totalMs,
        message: `HTTP ${res.status}: ${previewErrorText(raw, apiKey, 160)}`,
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
        argsValid =
          typeof block.input?.region === "string" &&
          block.input.region.trim().toLowerCase() === "us-east";
      }
    } else {
      const calls = json?.choices?.[0]?.message?.tool_calls;
      const call = Array.isArray(calls) ? calls.find((c) => c?.function?.name === TOOL_NAME) : null;
      if (call) {
        called = true;
        try {
          const rawArgs = call.function.arguments;
          const args =
            rawArgs && typeof rawArgs === "object"
              ? rawArgs
              : JSON.parse(rawArgs || "{}");
          argsValid =
            typeof args?.region === "string" &&
            args.region.trim().toLowerCase() === "us-east";
        } catch {
          argsValid = false;
        }
      }
    }

    if (called && argsValid) {
      const suffix = downgradeNotes.length > 0 ? ` | compat: ${downgradeNotes.join("; ")}` : "";
      if (usedAutoToolChoice) {
        return {
          name: "tool_calling",
          status: "warn",
          httpStatus: res.status,
          totalMs,
          message: `Structured call to "${TOOL_NAME}" passed with tool_choice=auto (forced named tool_choice not supported)${suffix}`,
        };
      }
      return {
        name: "tool_calling",
        status: "pass",
        httpStatus: res.status,
        totalMs,
        message: `Structured call to "${TOOL_NAME}" with valid arguments (region="us-east")${suffix}`,
      };
    }
    return {
      name: "tool_calling",
      status: "fail",
      httpStatus: res.status,
      totalMs,
      message: called
        ? `Tool "${TOOL_NAME}" called but arguments were invalid (expected region="us-east")`
        : "Model did not return a structured tool call",
    };
  } catch (err) {
    return {
      name: "tool_calling",
      status: "fail",
      httpStatus: null,
      totalMs: Math.round(performance.now() - started),
      message: formatError(err, apiKey),
    };
  }
}

async function runContextProbe({ endpoint, protocol, apiKey, model, timeoutMs, contextChars }) {
  const started = performance.now();
  const secretCode = `AIPLAN-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
  const prompt = buildHaystackPrompt(contextChars, secretCode);
  const estimatedTokens = Math.round(prompt.length / 4);
  const baseBody = {
    model,
    max_tokens: 48,
    temperature: 0,
    messages: [{ role: "user", content: prompt }],
  };

  const downgradeNotes = [];
  let compat = {
    useMaxCompletionTokens: protocol === "openai" && isReasoningModel(model),
    omitTemperature: protocol === "openai" && isReasoningModel(model),
    omitStreamOptions: false,
  };
  if (compat.useMaxCompletionTokens) {
    downgradeNotes.push("reasoning-model params (max_completion_tokens, omitted temperature)");
  }

  try {
    let res = null;
    let raw = "";
    for (let attempt = 0; attempt < 3; attempt++) {
      const reqBody = applyCompatBody(baseBody, protocol, compat);
      if (compat.useMaxCompletionTokens) reqBody.max_completion_tokens = 512;
      res = await fetch(endpoint, {
        method: "POST",
        redirect: "error",
        headers: authHeaders(protocol, apiKey),
        body: JSON.stringify(reqBody),
        signal: AbortSignal.timeout(timeoutMs),
      });
      raw = await readBoundedText(res, MAX_RESPONSE_BYTES);
      if (res.ok) break;

      if (attempt < 2 && res.status === 400) {
        const fallback = computeCompatFallback(raw, protocol, compat, { allowStreamOptions: false });
        if (fallback) {
          compat = fallback.compat;
          downgradeNotes.push(fallback.note);
          continue;
        }
      }
      break;
    }

    const totalMs = Math.round(performance.now() - started);

    if (!res.ok) {
      return {
        name: "context_haystack",
        status: "fail",
        httpStatus: res.status,
        totalMs,
        contextChars,
        estimatedTokens,
        message: `HTTP ${res.status}: ${previewErrorText(raw, apiKey, 160)}`,
      };
    }

    const json = JSON.parse(raw);
    const reply =
      protocol === "anthropic"
        ? (Array.isArray(json?.content) ? json.content.map((b) => b?.text ?? "").join(" ") : "")
        : (json?.choices?.[0]?.message?.content ?? "");
    const found = String(reply).toUpperCase().includes(secretCode);
    const suffix = downgradeNotes.length > 0 ? ` | compat: ${downgradeNotes.join("; ")}` : "";

    return {
      name: "context_haystack",
      status: found ? "pass" : "fail",
      httpStatus: res.status,
      totalMs,
      contextChars,
      estimatedTokens,
      message: found
        ? `Retrieved exact verification code from ${contextChars}-char (~${estimatedTokens} tok) context${suffix}`
        : `Failed to retrieve code from ${contextChars}-char (~${estimatedTokens} tok) context${suffix}`,
    };
  } catch (err) {
    return {
      name: "context_haystack",
      status: "fail",
      httpStatus: null,
      totalMs: Math.round(performance.now() - started),
      contextChars,
      estimatedTokens,
      message: formatError(err, apiKey),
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
    onProgress = null,
  } = options;

  const endpoint = resolveEndpoint(baseUrl, protocol);
  const probes = [];

  if (typeof onProgress === "function") onProgress("Running probe 1: streaming TTFT/TPS & model identity...");
  const streamResult = await runStreamProbe({ endpoint, protocol, apiKey, model, timeoutMs });
  probes.push(streamResult);

  if (toolCalling) {
    if (typeof onProgress === "function") onProgress("Running probe 2: structured tool calling...");
    const toolResult = await runToolCallingProbe({ endpoint, protocol, apiKey, model, timeoutMs });
    probes.push(toolResult);
  }

  if (contextChars > 0) {
    if (typeof onProgress === "function") {
      onProgress(`Running probe 3: needle-in-a-haystack (${contextChars} chars, ~${Math.round(contextChars / 4)} tok)...`);
    }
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
    endpoint: sanitizeEndpointForDisplay(endpoint),
    requestedModel: model,
    reportedModel: streamResult.reportedModel ?? null,
    metrics: {
      ttftMs: streamResult.ttftMs ?? null,
      lastDeltaMs: streamResult.lastDeltaMs ?? null,
      chunkCount: streamResult.chunkCount ?? 0,
      tps: streamResult.tps ?? null,
      tokenSource: streamResult.tokenSource ?? null,
      totalStreamMs: streamResult.totalMs ?? null,
    },
    probes,
    checkedAt: new Date().toISOString(),
  };
}

function colorizeVerdict(label, color) {
  if (!color) return label;
  const upper = label.toUpperCase();
  if (upper === "PASS") return `\x1b[32m${label}\x1b[0m`;
  if (upper === "WARN") return `\x1b[33m${label}\x1b[0m`;
  if (upper === "FAIL") return `\x1b[31m${label}\x1b[0m`;
  return label;
}

export function formatProbeReport(report, { color = false } = {}) {
  const tokenSrc = report.metrics?.tokenSource ? ` (${report.metrics.tokenSource})` : "";
  const lines = [
    `LLM API Probe Report — Verdict: ${colorizeVerdict(report.verdict, color)}`,
    `Endpoint: ${report.endpoint} (${report.protocol})`,
    `Model:    requested="${report.requestedModel}" reported="${report.reportedModel ?? "n/a"}"`,
    `Metrics:  TTFT=${report.metrics.ttftMs ?? "-"}ms | TPS=${report.metrics.tps ?? "-"} tok/s${tokenSrc}`,
    "",
    "Probes:",
  ];

  for (const p of report.probes) {
    lines.push(`- [${colorizeVerdict(p.status.toUpperCase(), color)}] ${p.name}: ${p.message} (${p.totalMs ?? "-"}ms)`);
  }

  lines.push(
    "",
    "Tip: Compare official LLM token rates & relay discounts at https://aiplan.info/en/api-pricing",
  );
  return lines.join("\n");
}

let activeApiKeyForErrors = "";

async function main() {
  const args = parseArgs(process.argv.slice(2));
  activeApiKeyForErrors = args.apiKey || "";
  if (args.version) {
    console.log(TOOL_VERSION);
    return;
  }
  if (args.help) {
    printHelp();
    return;
  }

  const useProgress = !args.json && Boolean(process.stderr?.writable);
  const report = await runProbeSuite({
    ...args,
    onProgress: useProgress ? (msg) => process.stderr.write(`[llm-api-probe] ${msg}\n`) : null,
  });

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const useColor = !args.noColor && Boolean(process.stdout?.isTTY);
    console.log(formatProbeReport(report, { color: useColor }));
  }

  if (report.verdict === "FAIL" || (args.strict && report.verdict === "WARN")) {
    process.exitCode = 1;
  }
}

function resolveRealPath(p) {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isDirectCliRun() {
  if (!process.argv[1]) return false;
  return resolveRealPath(process.argv[1]) === resolveRealPath(fileURLToPath(import.meta.url));
}

if (isDirectCliRun()) {
  main().catch((err) => {
    console.error(`[llm-api-probe] Error: ${formatError(err, activeApiKeyForErrors)}`);
    process.exitCode = 1;
  });
}
