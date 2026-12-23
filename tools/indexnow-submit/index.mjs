#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

export const DEFAULT_INDEXNOW_ENDPOINT = "https://api.indexnow.org/indexnow";
export const DEFAULT_BATCH_SIZE = 500;
export const MAX_BATCH_SIZE = 10_000;
export const MAX_CHILD_SITEMAPS = 20;
export const MAX_SITEMAP_DEPTH = 2;
const INDEXNOW_KEY_PATTERN = /^[a-zA-Z0-9-]{8,128}$/;
const MAX_SITEMAP_BYTES = 5 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 20_000;
const BATCH_THROTTLE_MS = 200;
const MAX_SUBMIT_RETRIES = 2;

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

export function redactKey(text, key = "") {
  let s = String(text ?? "");
  if (!key) return s;
  s = s.replaceAll(key, "***");
  try {
    const encoded = encodeURIComponent(key);
    if (encoded && encoded !== key) {
      s = s.replaceAll(encoded, "***");
    }
  } catch {
    // ignore malformed sequences
  }
  return s;
}

export function formatError(err, key = "") {
  const base = err instanceof Error ? err.message : String(err);
  const cause = err && typeof err === "object" ? err.cause : undefined;
  const causePart =
    cause && typeof cause === "object"
      ? (cause.code || cause.message || "")
      : typeof cause === "string"
        ? cause
        : "";
  const combined = causePart && !base.includes(String(causePart)) ? `${base} (${causePart})` : base;
  return redactKey(combined, key);
}

export function assertValidIndexNowKey(key) {
  if (typeof key !== "string") {
    throw new Error("Invalid IndexNow key: must be a string matching /^[a-zA-Z0-9-]{8,128}$/.");
  }
  const cleanKey = key.trim();
  if (!INDEXNOW_KEY_PATTERN.test(cleanKey)) {
    throw new Error("Invalid IndexNow key: must match /^[a-zA-Z0-9-]{8,128}$/.");
  }
  return cleanKey;
}

export function assertValidHttpUrl(rawUrl, label = "URL") {
  if (typeof rawUrl !== "string") {
    throw new Error(`Invalid ${label}: value must be a string.`);
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error(`Invalid ${label}: value cannot be empty.`);
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${label}: "${trimmed}" is not a valid URL.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Invalid ${label} protocol "${parsed.protocol}": only http: and https: are allowed.`);
  }
  return parsed.toString();
}

function normalizeHost(rawHost) {
  return rawHost.trim().toLowerCase().replace(/\.$/, "");
}

function stripXmlComments(xml) {
  return String(xml ?? "").replace(/<!--[\s\S]*?-->/g, "");
}

function decodeXmlEntities(raw) {
  return String(raw ?? "").replace(
    /&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g,
    (full, entity) => {
      if (entity === "amp") return "&";
      if (entity === "lt") return "<";
      if (entity === "gt") return ">";
      if (entity === "quot") return '"';
      if (entity === "apos") return "'";
      if (entity.startsWith("#x")) {
        const code = Number.parseInt(entity.slice(2), 16);
        if (Number.isInteger(code) && code >= 0 && code <= 0x10ffff) {
          return String.fromCodePoint(code);
        }
      } else if (entity.startsWith("#")) {
        const code = Number.parseInt(entity.slice(1), 10);
        if (Number.isInteger(code) && code >= 0 && code <= 0x10ffff) {
          return String.fromCodePoint(code);
        }
      }
      return full;
    },
  );
}

function extractRawLocs(xml) {
  const cleaned = stripXmlComments(xml);
  const extracted = [];
  const locRegex = /<loc\b[^>]*>([\s\S]*?)<\/loc>/gi;
  let match;
  while ((match = locRegex.exec(cleaned)) !== null) {
    const rawLoc = match[1];
    if (!rawLoc) continue;
    const parts = rawLoc.split(/(<!\[CDATA\[[\s\S]*?\]\]>)/g);
    const decoded = parts
      .map((part) => {
        if (part.startsWith("<![CDATA[") && part.endsWith("]]>")) {
          return part.slice(9, -3);
        }
        return decodeXmlEntities(part);
      })
      .join("")
      .trim();
    if (decoded) extracted.push(decoded);
  }
  return extracted;
}

export function isSitemapIndex(xml) {
  const cleaned = stripXmlComments(xml);
  return /<sitemapindex\b/i.test(cleaned);
}

function filterValidHostUrls(urls, host) {
  const targetHost = normalizeHost(host);
  if (!targetHost) return [];

  const seen = new Set();
  const valid = [];

  for (const raw of urls) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      continue;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
    if (normalizeHost(parsed.host) !== targetHost) continue;

    const normalized = parsed.toString();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    valid.push(normalized);
  }

  return valid;
}

export function extractSitemapUrls(xml, host) {
  return filterValidHostUrls(extractRawLocs(xml), host);
}

export function assertSameOriginKeyLocation(keyLocationUrl, targetHost, expectedProtocol) {
  const parsed = new URL(assertValidHttpUrl(keyLocationUrl, "keyLocation"));
  const normalizedTarget = normalizeHost(targetHost);
  if (normalizeHost(parsed.host) !== normalizedTarget) {
    throw new Error(
      `Invalid keyLocation host "${parsed.host}": must match sitemap host "${normalizedTarget}" (same origin required).`,
    );
  }
  if (expectedProtocol && parsed.protocol !== expectedProtocol) {
    throw new Error(
      `Invalid keyLocation protocol "${parsed.protocol}": must match sitemap origin "${expectedProtocol}//${normalizedTarget}".`,
    );
  }
  return parsed.toString();
}

export function buildIndexNowPayload(urls, key, host, options = {}) {
  const normalizedHost = normalizeHost(host);
  const cleanKey = assertValidIndexNowKey(key);
  const protocol = options.protocol === "http:" ? "http:" : "https:";
  const keyLocation = options.keyLocation
    ? assertSameOriginKeyLocation(options.keyLocation, normalizedHost, protocol)
    : `${protocol}//${normalizedHost}/${cleanKey}.txt`;

  return {
    host: normalizedHost,
    key: cleanKey,
    keyLocation,
    urlList: filterValidHostUrls(urls, normalizedHost),
  };
}

export async function readBoundedBuffer(response, maxBytes) {
  if (!response.body) {
    const ab = await response.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new Error(`Response body exceeded ${maxBytes} bytes limit.`);
    }
    return Buffer.from(ab);
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Response body exceeded ${maxBytes} bytes limit.`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks);
}

export async function readBoundedText(response, maxBytes) {
  const buf = await readBoundedBuffer(response, maxBytes);
  return buf.toString("utf8");
}

function decodeSitemapBuffer(buf) {
  const isGzipMagic = buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
  if (isGzipMagic) {
    return gunzipSync(buf, { maxOutputLength: MAX_SITEMAP_BYTES }).toString("utf8");
  }
  return buf.toString("utf8");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(headerVal, attempt) {
  const fallback = Math.min(500 * 2 ** attempt, 5000);
  if (!headerVal) return fallback;
  const secs = Number(headerVal.trim());
  if (Number.isFinite(secs) && secs >= 0) {
    return Math.min(Math.round(secs * 1000), 5000);
  }
  return fallback;
}

export async function fetchSitemapUrls(rootSitemapUrl, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxChildren = options.maxChildren ?? MAX_CHILD_SITEMAPS;
  const maxDepth = options.maxDepth ?? MAX_SITEMAP_DEPTH;
  const logger = options.onLog ?? (() => {});

  const visited = new Set();
  const collected = new Set();
  let childCount = 0;
  let host = "";
  let protocol = "https:";

  async function visit(url, depth) {
    const cleanUrl = assertValidHttpUrl(url, "sitemap URL");
    if (visited.has(cleanUrl)) return;
    visited.add(cleanUrl);

    logger(`[indexnow] Fetching sitemap: ${cleanUrl}`);
    const res = await fetch(cleanUrl, {
      headers: { Accept: "application/xml,text/xml;q=0.9,*/*;q=0.8" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Failed to fetch sitemap: HTTP ${res.status}`);
    }

    const effectiveUrl = res.url || cleanUrl;
    visited.add(effectiveUrl);
    const parsedEffective = new URL(effectiveUrl);

    if (depth === 0) {
      host = normalizeHost(parsedEffective.host);
      protocol = parsedEffective.protocol === "http:" ? "http:" : "https:";
    }

    const buf = await readBoundedBuffer(res, MAX_SITEMAP_BYTES);
    const xml = decodeSitemapBuffer(buf);

    if (isSitemapIndex(xml)) {
      if (depth >= maxDepth) {
        logger(`[indexnow] Skipping nested sitemapindex at max depth ${maxDepth}: ${effectiveUrl}`);
        return;
      }
      const childUrls = extractSitemapUrls(xml, host);
      for (const childUrl of childUrls) {
        if (visited.has(childUrl)) continue;
        if (childCount >= maxChildren) {
          logger(`[indexnow] Reached max child sitemap limit (${maxChildren}); stopping recursion.`);
          break;
        }
        childCount++;
        await visit(childUrl, depth + 1);
      }
      return;
    }

    const urls = extractSitemapUrls(xml, host);
    for (const u of urls) collected.add(u);
  }

  await visit(rootSitemapUrl, 0);
  return { host, protocol, urls: [...collected] };
}

function printHelp() {
  console.log(`indexnow-submit v${TOOL_VERSION} — Zero-dependency Sitemap to IndexNow CLI

Usage:
  node tools/indexnow-submit/index.mjs --sitemap <url> --key <key> [options]

Options:
  --sitemap <url>        Sitemap XML URL (or set INDEXNOW_SITEMAP_URL)
  --key <key>            IndexNow key matching /^[a-zA-Z0-9-]{8,128}$/ (or set INDEXNOW_KEY)
  --key-location <url>   Optional custom keyLocation URL (same origin as sitemap host)
  --endpoint <url>       IndexNow API endpoint (default: ${DEFAULT_INDEXNOW_ENDPOINT})
  --batch-size <n>       URLs per POST request, 1..${MAX_BATCH_SIZE} (default: ${DEFAULT_BATCH_SIZE})
  --dry-run              Fetch and validate sitemap without sending POST requests
  -v, --version          Show version number
  -h, --help             Show this help text

Examples:
  node tools/indexnow-submit/index.mjs --sitemap https://example.com/sitemap.xml --key my-indexnow-key-1234 --dry-run
  INDEXNOW_KEY=my-indexnow-key-1234 node tools/indexnow-submit/index.mjs --sitemap https://example.com/sitemap.xml
`);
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

export function parseArgs(argv, env = process.env) {
  let dryRun = false;
  let help = false;
  let version = false;
  let sitemapUrl = env.INDEXNOW_SITEMAP_URL?.trim() || "";
  let key = env.INDEXNOW_KEY?.trim() || "";
  let keyLocation = "";
  let endpoint = DEFAULT_INDEXNOW_ENDPOINT;
  let batchSize = DEFAULT_BATCH_SIZE;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "-v" || arg === "--version") {
      version = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--sitemap" || arg?.startsWith("--sitemap=")) {
      const inline = arg.startsWith("--sitemap=") ? arg.slice("--sitemap=".length) : undefined;
      const parsed = readFlagValue(argv, i, inline, "--sitemap");
      sitemapUrl = parsed.value;
      i = parsed.nextIndex;
    } else if (arg === "--key" || arg?.startsWith("--key=")) {
      const inline = arg.startsWith("--key=") ? arg.slice("--key=".length) : undefined;
      const parsed = readFlagValue(argv, i, inline, "--key");
      key = parsed.value;
      i = parsed.nextIndex;
    } else if (arg === "--key-location" || arg?.startsWith("--key-location=")) {
      const inline = arg.startsWith("--key-location=") ? arg.slice("--key-location=".length) : undefined;
      const parsed = readFlagValue(argv, i, inline, "--key-location");
      keyLocation = parsed.value;
      i = parsed.nextIndex;
    } else if (arg === "--endpoint" || arg?.startsWith("--endpoint=")) {
      const inline = arg.startsWith("--endpoint=") ? arg.slice("--endpoint=".length) : undefined;
      const parsed = readFlagValue(argv, i, inline, "--endpoint");
      endpoint = parsed.value;
      i = parsed.nextIndex;
    } else if (arg === "--batch-size" || arg?.startsWith("--batch-size=")) {
      const inline = arg.startsWith("--batch-size=") ? arg.slice("--batch-size=".length) : undefined;
      const parsed = readFlagValue(argv, i, inline, "--batch-size");
      const num = Number(parsed.value);
      if (!Number.isInteger(num) || num < 1 || num > MAX_BATCH_SIZE) {
        throw new Error(`Invalid --batch-size "${parsed.value}": must be an integer between 1 and ${MAX_BATCH_SIZE}.`);
      }
      batchSize = num;
      i = parsed.nextIndex;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (help || version) {
    return { help, version, dryRun, sitemapUrl, key, keyLocation, endpoint, batchSize };
  }

  if (!sitemapUrl) {
    throw new Error("Missing required --sitemap <url> (or INDEXNOW_SITEMAP_URL env var).");
  }
  if (!key) {
    throw new Error("Missing required --key <key> (or INDEXNOW_KEY env var).");
  }

  return {
    help: false,
    version: false,
    dryRun,
    sitemapUrl: assertValidHttpUrl(sitemapUrl, "sitemap URL"),
    key: assertValidIndexNowKey(key),
    keyLocation: keyLocation ? assertValidHttpUrl(keyLocation, "keyLocation") : "",
    endpoint: assertValidHttpUrl(endpoint, "endpoint"),
    batchSize,
  };
}

let activeKeyForErrors = "";

async function postIndexNowBatch(endpoint, payload, apiKey, batchLabel) {
  for (let attempt = 0; attempt <= MAX_SUBMIT_RETRIES; attempt++) {
    const res = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        Accept: "application/json,text/plain,*/*",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });

    const respText = await readBoundedText(res, MAX_RESPONSE_BYTES).catch(() => "");
    if (res.ok) {
      return res.status;
    }

    const retryable = res.status === 429 || res.status >= 500;
    if (retryable && attempt < MAX_SUBMIT_RETRIES) {
      const waitMs = parseRetryAfterMs(res.headers?.get("retry-after"), attempt);
      console.log(`[indexnow] ${batchLabel} got HTTP ${res.status}, retrying in ${waitMs}ms (${attempt + 1}/${MAX_SUBMIT_RETRIES})...`);
      await sleep(waitMs);
      continue;
    }

    const sanitized = redactKey(respText, apiKey).trim().slice(0, 200);
    throw new Error(`${batchLabel} failed: HTTP ${res.status} ${sanitized}`);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  activeKeyForErrors = args.key || "";
  if (args.version) {
    console.log(TOOL_VERSION);
    return;
  }
  if (args.help) {
    printHelp();
    return;
  }

  const { host, protocol, urls } = await fetchSitemapUrls(args.sitemapUrl, {
    onLog: (msg) => console.log(msg),
  });
  console.log(`[indexnow] Extracted ${urls.length} valid URL(s) for host "${host}".`);

  if (args.keyLocation) {
    assertSameOriginKeyLocation(args.keyLocation, host, protocol);
  }

  if (urls.length === 0) {
    console.log("[indexnow] No URLs to submit.");
    return;
  }

  const payloadOptions = { protocol, ...(args.keyLocation ? { keyLocation: args.keyLocation } : {}) };
  if (args.dryRun) {
    const sample = buildIndexNowPayload(urls.slice(0, 5), args.key, host, payloadOptions);
    console.log("[indexnow] Dry run enabled — skipping POST.");
    console.log(JSON.stringify(sample, null, 2));
    return;
  }

  const totalBatches = Math.ceil(urls.length / args.batchSize);
  for (let i = 0; i < totalBatches; i++) {
    if (i > 0) await sleep(BATCH_THROTTLE_MS);
    const chunk = urls.slice(i * args.batchSize, (i + 1) * args.batchSize);
    const payload = buildIndexNowPayload(chunk, args.key, host, payloadOptions);
    const batchLabel = `IndexNow batch ${i + 1}/${totalBatches}`;
    console.log(`[indexnow] Submitting batch ${i + 1}/${totalBatches} (${payload.urlList.length} URL(s))...`);

    const status = await postIndexNowBatch(args.endpoint, payload, args.key, batchLabel);
    console.log(`[indexnow] Batch ${i + 1}/${totalBatches} accepted (HTTP ${status}).`);
  }

  console.log(`[indexnow] Done. Submitted ${urls.length} URL(s) across ${totalBatches} batch(es).`);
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
    console.error(`[indexnow] Error: ${formatError(err, activeKeyForErrors)}`);
    process.exitCode = 1;
  });
}
