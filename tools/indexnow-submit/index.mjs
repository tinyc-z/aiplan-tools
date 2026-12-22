#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_INDEXNOW_ENDPOINT = "https://api.indexnow.org/indexnow";
export const DEFAULT_BATCH_SIZE = 500;
export const MAX_BATCH_SIZE = 10_000;
const INDEXNOW_KEY_PATTERN = /^[a-zA-Z0-9-]{8,128}$/;
const MAX_SITEMAP_BYTES = 5 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 20_000;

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

function decodeXmlEntities(raw) {
  return raw
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'");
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
  const extracted = [];
  const locRegex = /<loc\b[^>]*>([\s\S]*?)<\/loc>/gi;
  let match;
  while ((match = locRegex.exec(xml)) !== null) {
    const rawLoc = match[1];
    if (!rawLoc) continue;
    const decoded = decodeXmlEntities(rawLoc.trim());
    if (decoded) extracted.push(decoded);
  }
  return filterValidHostUrls(extracted, host);
}

export function buildIndexNowPayload(urls, key, host, options = {}) {
  const normalizedHost = normalizeHost(host);
  const cleanKey = assertValidIndexNowKey(key);
  const keyLocation = options.keyLocation
    ? assertValidHttpUrl(options.keyLocation, "keyLocation")
    : `https://${normalizedHost}/${cleanKey}.txt`;

  return {
    host: normalizedHost,
    key: cleanKey,
    keyLocation,
    urlList: filterValidHostUrls(urls, normalizedHost),
  };
}

export async function readBoundedText(response, maxBytes) {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`Response body exceeded ${maxBytes} bytes limit.`);
    }
    return text;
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

  return Buffer.concat(chunks).toString("utf8");
}

function printHelp() {
  console.log(`indexnow-submit — Zero-dependency Sitemap to IndexNow CLI

Usage:
  node tools/indexnow-submit/index.mjs --sitemap <url> --key <key> [options]

Options:
  --sitemap <url>        Sitemap XML URL (or set INDEXNOW_SITEMAP_URL)
  --key <key>            IndexNow key matching /^[a-zA-Z0-9-]{8,128}$/ (or set INDEXNOW_KEY)
  --key-location <url>   Optional custom keyLocation URL (default: https://<host>/<key>.txt)
  --endpoint <url>       IndexNow API endpoint (default: ${DEFAULT_INDEXNOW_ENDPOINT})
  --batch-size <n>       URLs per POST request, 1..${MAX_BATCH_SIZE} (default: ${DEFAULT_BATCH_SIZE})
  --dry-run              Fetch and validate sitemap without sending POST requests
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
  const next = argv[index + 1]?.trim();
  if (!next) throw new Error(`Option ${flagName} requires a non-empty value.`);
  return { value: next, nextIndex: index + 1 };
}

export function parseArgs(argv, env = process.env) {
  let dryRun = false;
  let help = false;
  let sitemapUrl = env.INDEXNOW_SITEMAP_URL?.trim() || "";
  let key = env.INDEXNOW_KEY?.trim() || "";
  let keyLocation = "";
  let endpoint = DEFAULT_INDEXNOW_ENDPOINT;
  let batchSize = DEFAULT_BATCH_SIZE;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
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

  if (help) {
    return { help: true, dryRun, sitemapUrl, key, keyLocation, endpoint, batchSize };
  }

  if (!sitemapUrl) {
    throw new Error("Missing required --sitemap <url> (or INDEXNOW_SITEMAP_URL env var).");
  }
  if (!key) {
    throw new Error("Missing required --key <key> (or INDEXNOW_KEY env var).");
  }

  return {
    help: false,
    dryRun,
    sitemapUrl: assertValidHttpUrl(sitemapUrl, "sitemap URL"),
    key: assertValidIndexNowKey(key),
    keyLocation: keyLocation ? assertValidHttpUrl(keyLocation, "keyLocation") : "",
    endpoint: assertValidHttpUrl(endpoint, "endpoint"),
    batchSize,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const host = normalizeHost(new URL(args.sitemapUrl).host);
  console.log(`[indexnow] Fetching sitemap: ${args.sitemapUrl}`);

  const sitemapRes = await fetch(args.sitemapUrl, {
    headers: { Accept: "application/xml,text/xml;q=0.9,*/*;q=0.8" },
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });
  if (!sitemapRes.ok) {
    await sitemapRes.body?.cancel().catch(() => {});
    throw new Error(`Failed to fetch sitemap: HTTP ${sitemapRes.status}`);
  }

  const xml = await readBoundedText(sitemapRes, MAX_SITEMAP_BYTES);
  const urls = extractSitemapUrls(xml, host);
  console.log(`[indexnow] Extracted ${urls.length} valid URL(s) for host "${host}".`);

  if (urls.length === 0) {
    console.log("[indexnow] No URLs to submit.");
    return;
  }

  const payloadOptions = args.keyLocation ? { keyLocation: args.keyLocation } : {};
  if (args.dryRun) {
    const sample = buildIndexNowPayload(urls.slice(0, 5), args.key, host, payloadOptions);
    console.log("[indexnow] Dry run enabled — skipping POST.");
    console.log(JSON.stringify(sample, null, 2));
    return;
  }

  const totalBatches = Math.ceil(urls.length / args.batchSize);
  for (let i = 0; i < totalBatches; i++) {
    const chunk = urls.slice(i * args.batchSize, (i + 1) * args.batchSize);
    const payload = buildIndexNowPayload(chunk, args.key, host, payloadOptions);
    console.log(`[indexnow] Submitting batch ${i + 1}/${totalBatches} (${payload.urlList.length} URL(s))...`);

    const res = await fetch(args.endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        Accept: "application/json,text/plain,*/*",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });

    const respText = await readBoundedText(res, MAX_RESPONSE_BYTES).catch(() => "");
    if (!res.ok) {
      const sanitized = respText.replaceAll(args.key, "***").trim().slice(0, 200);
      throw new Error(`IndexNow batch ${i + 1}/${totalBatches} failed: HTTP ${res.status} ${sanitized}`);
    }
    console.log(`[indexnow] Batch ${i + 1}/${totalBatches} accepted (HTTP ${res.status}).`);
  }

  console.log(`[indexnow] Done. Submitted ${urls.length} URL(s) across ${totalBatches} batch(es).`);
}

function isDirectCliRun() {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
}

if (isDirectCliRun()) {
  main().catch((err) => {
    console.error(`[indexnow] Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
