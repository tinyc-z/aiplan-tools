#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_API_BASE = "https://aiplan.info";
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 30;
const DEFAULT_TIMEOUT_MS = 15_000;

function printHelp() {
  console.log(`aiplan-price — Query live AI subscription & LLM API pricing from AIPlan.info

Usage:
  node tools/aiplan-cli/index.mjs <query> [options]

Options:
  --locale <zh|en>   Output locale (default: en)
  --limit <1..30>    Max results per section (default: ${DEFAULT_LIMIT})
  --json             Print raw JSON response
  --base-url <url>   Override API base URL (default: ${DEFAULT_API_BASE})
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
  const next = argv[index + 1]?.trim();
  if (!next) throw new Error(`Option ${flagName} requires a non-empty value.`);
  return { value: next, nextIndex: index + 1 };
}

export function parseArgs(argv) {
  let help = false;
  let json = false;
  let locale = "en";
  let limit = DEFAULT_LIMIT;
  let baseUrl = DEFAULT_API_BASE;
  const queryParts = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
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
      baseUrl = u.origin;
      i = parsed.nextIndex;
    } else if (arg?.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (arg) {
      queryParts.push(arg);
    }
  }

  return {
    help,
    json,
    locale,
    limit,
    baseUrl,
    query: queryParts.join(" ").trim(),
  };
}

export function buildSearchUrl({ baseUrl = DEFAULT_API_BASE, query, locale = "en", limit = DEFAULT_LIMIT }) {
  const url = new URL("/api/public/search", baseUrl);
  url.searchParams.set("q", query);
  url.searchParams.set("locale", locale);
  url.searchParams.set("limit", String(limit));
  return url.toString();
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
          ? `官方 $${s.officialMonthlyUsd}/月 (¥${s.officialMonthlyCny})`
          : `Official $${s.officialMonthlyUsd}/mo`,
      ];
      if (s.lowestInStock) {
        parts.push(
          isZh
            ? `最低 $${s.lowestInStock.monthlyEquivalentUsd}/月 (¥${s.lowestInStock.monthlyEquivalentCny}, ${s.lowestInStock.vendorName})`
            : `Lowest $${s.lowestInStock.monthlyEquivalentUsd}/mo (${s.lowestInStock.vendorName})`,
        );
      } else {
        parts.push(isZh ? "暂无现货" : "Out of stock");
      }
      if (s.cheapestRegion) {
        parts.push(
          isZh
            ? `最低区 ${s.cheapestRegion.countryCode} $${s.cheapestRegion.usdMonthlyPrice}/月`
            : `Lowest region ${s.cheapestRegion.countryCode} $${s.cheapestRegion.usdMonthlyPrice}/mo`,
        );
      }
      lines.push(`- ${s.name}: ${parts.join(" | ")}`);
      if (s.url) lines.push(`  ${s.url}`);
    }
  }

  if (models.length > 0) {
    lines.push("", isZh ? "[官方 LLM API 单价 (每 1M Tokens)]" : "[Official LLM API Rates (per 1M Tokens)]");
    for (const m of models) {
      const ctx = m.contextWindow ? `${Math.round(Number(m.contextWindow) / 1000)}K` : "-";
      lines.push(
        `- ${m.displayName} (${m.modelId}): In $${m.inputUsdPer1m} | Out $${m.outputUsdPer1m} | Ctx ${ctx}`,
      );
    }
  }

  if (vendors.length > 0) {
    lines.push("", isZh ? "[相关商家 / API 中转]" : "[Vendors / API Relays]");
    for (const v of vendors) {
      const ratio =
        typeof v.bestRelayDiscountRatio === "number"
          ? isZh
            ? `低至 ${(v.bestRelayDiscountRatio * 10).toFixed(1)} 折`
            : `as low as ${Math.round(v.bestRelayDiscountRatio * 100)}% of official`
          : isZh
            ? `风险 ${v.riskLevel}`
            : `risk ${v.riskLevel}`;
      lines.push(`- ${v.name}: ${ratio}${v.url ? ` (${v.url})` : ""}`);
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
  const data = await res.json();
  if (args.json) {
    console.log(JSON.stringify(data, null, 2));
  } else {
    console.log(formatSearchResults(data, args.locale));
  }
}

function isDirectCliRun() {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
}

if (isDirectCliRun()) {
  main().catch((err) => {
    console.error(`[aiplan-price] Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
