#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_API_BASE = "https://aiplan.info";
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 30;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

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

export function formatError(err) {
  const base = err instanceof Error ? err.message : String(err);
  const cause = err && typeof err === "object" ? err.cause : undefined;
  const causePart =
    cause && typeof cause === "object"
      ? (cause.code || cause.message || "")
      : typeof cause === "string"
        ? cause
        : "";
  return causePart && !base.includes(String(causePart)) ? `${base} (${causePart})` : base;
}

export async function readBoundedText(response, maxBytes = MAX_RESPONSE_BYTES) {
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
  console.log(`aiplan-price v${TOOL_VERSION} — Query live AI subscription & LLM API pricing from AIPlan.info

Usage:
  node tools/aiplan-cli/index.mjs <query> [options]

Options:
  --locale <zh|en>   Output locale (default: en)
  --limit <1..30>    Max results per section (default: ${DEFAULT_LIMIT})
  --json             Print raw JSON response
  --base-url <url>   Override API base URL (default: ${DEFAULT_API_BASE})
  -v, --version      Show version number
  -h, --help         Show this help text

Examples:
  node tools/aiplan-cli/index.mjs "chatgpt plus"
  node tools/aiplan-cli/index.mjs claude --locale zh --limit 5
  node tools/aiplan-cli/index.mjs "gpt-5" --json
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

export function parseArgs(argv) {
  let help = false;
  let version = false;
  let json = false;
  let locale = "en";
  let limit = DEFAULT_LIMIT;
  let baseUrl = DEFAULT_API_BASE;
  const queryParts = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "-v" || arg === "--version") {
      version = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--locale" || arg?.startsWith("--locale=")) {
      const inline = arg.startsWith("--locale=") ? arg.slice("--locale=".length) : undefined;
      const parsed = readFlagValue(argv, i, inline, "--locale");
      if (parsed.value !== "zh" && parsed.value !== "en") {
        throw new Error(`Invalid --locale "${parsed.value}": expected "zh" or "en".`);
      }
      locale = parsed.value;
      i = parsed.nextIndex;
    } else if (arg === "--limit" || arg?.startsWith("--limit=")) {
      const inline = arg.startsWith("--limit=") ? arg.slice("--limit=".length) : undefined;
      const parsed = readFlagValue(argv, i, inline, "--limit");
      const num = Number(parsed.value);
      if (!Number.isInteger(num) || num < 1 || num > MAX_LIMIT) {
        throw new Error(`Invalid --limit "${parsed.value}": must be an integer between 1 and ${MAX_LIMIT}.`);
      }
      limit = num;
      i = parsed.nextIndex;
    } else if (arg === "--base-url" || arg?.startsWith("--base-url=")) {
      const inline = arg.startsWith("--base-url=") ? arg.slice("--base-url=".length) : undefined;
      const parsed = readFlagValue(argv, i, inline, "--base-url");
      const u = new URL(parsed.value);
      if (u.protocol !== "http:" && u.protocol !== "https:") {
        throw new Error(`Invalid --base-url protocol "${u.protocol}": only http: and https: are allowed.`);
      }
      baseUrl = parsed.value.trim().replace(/\/+$/, "");
      i = parsed.nextIndex;
    } else if (arg?.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (arg) {
      queryParts.push(arg);
    }
  }

  return {
    help,
    version,
    json,
    locale,
    limit,
    baseUrl,
    query: queryParts.join(" ").trim(),
  };
}

export function buildSearchUrl({ baseUrl = DEFAULT_API_BASE, query, locale = "en", limit = DEFAULT_LIMIT }) {
  const cleanBase = String(baseUrl || DEFAULT_API_BASE).trim().replace(/\/+$/, "");
  const target = cleanBase.endsWith("/api/public/search")
    ? cleanBase
    : `${cleanBase}/api/public/search`;
  const url = new URL(target);
  url.searchParams.set("q", query);
  url.searchParams.set("locale", locale);
  url.searchParams.set("limit", String(limit));
  return url.toString();
}

function fmtMoney(val, symbol = "$") {
  if (val === null || val === undefined || val === "") return "-";
  const n = Number(val);
  if (!Number.isFinite(n)) return "-";
  return `${symbol}${val}`;
}

function fmtCtx(val) {
  if (val === null || val === undefined || val === "") return "-";
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return "-";
  return `${Math.round(n / 1000)}K`;
}

function fmtText(val, fallback = "-") {
  if (val === null || val === undefined) return fallback;
  const s = String(val).trim();
  return s || fallback;
}

export function formatSearchResults(data, locale = "en") {
  const isZh = locale === "zh";
  const lines = [];
  const subs = Array.isArray(data?.subscriptions) ? data.subscriptions : [];
  const models = Array.isArray(data?.apiModels) ? data.apiModels : [];
  const vendors = Array.isArray(data?.vendors) ? data.vendors : [];

  lines.push(
    isZh
      ? `AIPlan.info 实时搜索: "${data?.query ?? ""}" (共 ${data?.totalMatches ?? subs.length + models.length + vendors.length} 条匹配)`
      : `AIPlan.info Live Search: "${data?.query ?? ""}" (${data?.totalMatches ?? subs.length + models.length + vendors.length} matches)`,
  );

  if (subs.length > 0) {
    lines.push("", isZh ? "[AI 订阅]" : "[Subscriptions]");
    for (const s of subs) {
      const parts = [
        isZh
          ? `官方 ${fmtMoney(s?.officialMonthlyUsd, "$")}/月 (${fmtMoney(s?.officialMonthlyCny, "¥")})`
          : `Official ${fmtMoney(s?.officialMonthlyUsd, "$")}/mo`,
      ];
      if (s?.lowestInStock) {
        parts.push(
          isZh
            ? `最低 ${fmtMoney(s.lowestInStock.monthlyEquivalentUsd, "$")}/月 (${fmtMoney(s.lowestInStock.monthlyEquivalentCny, "¥")}, ${fmtText(s.lowestInStock.vendorName)})`
            : `Lowest ${fmtMoney(s.lowestInStock.monthlyEquivalentUsd, "$")}/mo (${fmtText(s.lowestInStock.vendorName)})`,
        );
      } else {
        parts.push(isZh ? "暂无现货" : "Out of stock");
      }
      if (s?.cheapestRegion) {
        parts.push(
          isZh
            ? `最低区 ${fmtText(s.cheapestRegion.countryCode)} ${fmtMoney(s.cheapestRegion.usdMonthlyPrice, "$")}/月`
            : `Lowest region ${fmtText(s.cheapestRegion.countryCode)} ${fmtMoney(s.cheapestRegion.usdMonthlyPrice, "$")}/mo`,
        );
      }
      lines.push(`- ${fmtText(s?.name)}: ${parts.join(" | ")}`);
      if (s?.url) lines.push(`  ${s.url}`);
    }
  }

  if (models.length > 0) {
    lines.push("", isZh ? "[官方 LLM API 单价 (每 1M Tokens)]" : "[Official LLM API Rates (per 1M Tokens)]");
    for (const m of models) {
      lines.push(
        `- ${fmtText(m?.displayName)} (${fmtText(m?.modelId)}): In ${fmtMoney(m?.inputUsdPer1m, "$")} | Out ${fmtMoney(m?.outputUsdPer1m, "$")} | Ctx ${fmtCtx(m?.contextWindow)}`,
      );
    }
  }

  if (vendors.length > 0) {
    lines.push("", isZh ? "[相关商家 / API 中转]" : "[Vendors / API Relays]");
    for (const v of vendors) {
      const ratio =
        typeof v?.bestRelayDiscountRatio === "number" && Number.isFinite(v.bestRelayDiscountRatio)
          ? isZh
            ? `低至 ${(v.bestRelayDiscountRatio * 10).toFixed(1)} 折`
            : `as low as ${Math.round(v.bestRelayDiscountRatio * 100)}% of official`
          : isZh
            ? `风险 ${fmtText(v?.riskLevel)}`
            : `risk ${fmtText(v?.riskLevel)}`;
      lines.push(`- ${fmtText(v?.name)}: ${ratio}${v?.url ? ` (${v.url})` : ""}`);
    }
  }

  if (subs.length === 0 && models.length === 0 && vendors.length === 0) {
    lines.push("", isZh ? "未找到匹配结果。" : "No matching results found.");
  }

  lines.push("", isZh ? "完整比价与防掺假检测: https://aiplan.info/zh" : "Full comparison & API detector: https://aiplan.info/en");
  return lines.join("\n");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.version) {
    console.log(TOOL_VERSION);
    return;
  }
  if (args.help) {
    printHelp();
    return;
  }
  if (!args.query) {
    throw new Error("Missing search query. Example: node tools/aiplan-cli/index.mjs \"chatgpt plus\"");
  }

  const url = buildSearchUrl(args);
  const res = await fetch(url, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`AIPlan.info API returned HTTP ${res.status}`);
  }
  const raw = await readBoundedText(res, MAX_RESPONSE_BYTES);
  const data = JSON.parse(raw);
  if (args.json) {
    console.log(JSON.stringify(data, null, 2));
  } else {
    console.log(formatSearchResults(data, args.locale));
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
    console.error(`[aiplan-price] Error: ${formatError(err)}`);
    process.exitCode = 1;
  });
}
