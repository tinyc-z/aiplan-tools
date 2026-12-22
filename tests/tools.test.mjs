import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import {
  assertValidHttpUrl,
  assertValidIndexNowKey,
  buildIndexNowPayload,
  extractSitemapUrls,
  parseArgs as parseIndexNowArgs,
} from "../tools/indexnow-submit/index.mjs";
import {
  buildSearchUrl,
  formatSearchResults,
  parseArgs as parsePriceArgs,
} from "../tools/aiplan-cli/index.mjs";
import {
  checkModelMatch,
  formatProbeReport,
  parseArgs as parseProbeArgs,
  resolveEndpoint,
  runProbeSuite,
} from "../tools/llm-api-probe/index.mjs";

describe("indexnow-submit", () => {
  it("validates IndexNow keys strictly", () => {
    assert.equal(assertValidIndexNowKey("  my-valid-key-2026  "), "my-valid-key-2026");
    for (const bad of ["short", "bad/path", "bad?query", "bad..key", "has space 1234"]) {
      assert.throws(() => assertValidIndexNowKey(bad), /Invalid IndexNow key/);
    }
  });

  it("validates http/https URLs and rejects unsafe schemes", () => {
    assert.equal(assertValidHttpUrl("https://example.com/sitemap.xml"), "https://example.com/sitemap.xml");
    assert.throws(() => assertValidHttpUrl(""), /empty/);
    assert.throws(() => assertValidHttpUrl("file:///etc/passwd"), /protocol/);
    assert.throws(() => assertValidHttpUrl("not-a-url"), /not a valid URL/);
  });

  it("extracts, decodes, filters host, and deduplicates sitemap URLs", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
        <url><loc>https://example.com/a?x=1&amp;y=2</loc></url>
        <url><loc>https://example.com/a?x=1&amp;y=2</loc></url>
        <url><loc>https://other.example.org/skip</loc></url>
        <url><loc>ftp://example.com/skip</loc></url>
        <url><loc>https://EXAMPLE.COM/b</loc></url>
      </urlset>`;
    assert.deepEqual(extractSitemapUrls(xml, "example.com"), [
      "https://example.com/a?x=1&y=2",
      "https://example.com/b",
    ]);
  });

  it("builds valid IndexNow payloads with default and custom keyLocation", () => {
    const payload = buildIndexNowPayload(
      ["https://example.com/page-1", "https://evil.com/x"],
      "valid-key-123456",
      "example.com",
    );
    assert.deepEqual(payload, {
      host: "example.com",
      key: "valid-key-123456",
      keyLocation: "https://example.com/valid-key-123456.txt",
      urlList: ["https://example.com/page-1"],
    });

    const custom = buildIndexNowPayload(
      ["https://example.com/page-1"],
      "valid-key-123456",
      "example.com",
      { keyLocation: "https://example.com/.well-known/indexnow.txt" },
    );
    assert.equal(custom.keyLocation, "https://example.com/.well-known/indexnow.txt");
  });

  it("parses CLI flags and validates required options", () => {
    const parsed = parseIndexNowArgs(
      ["--sitemap=https://example.com/sitemap.xml", "--key", "valid-key-123456", "--batch-size", "100", "--dry-run"],
      {},
    );
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.batchSize, 100);
    assert.equal(parsed.key, "valid-key-123456");

    assert.throws(() => parseIndexNowArgs(["--sitemap", "https://example.com/sitemap.xml"], {}), /--key/);
    assert.throws(() => parseIndexNowArgs(["--key", "valid-key-123456"], {}), /--sitemap/);
    assert.throws(
      () => parseIndexNowArgs(["--sitemap", "https://example.com/s.xml", "--key", "valid-key-123456", "--batch-size", "0"], {}),
      /batch-size/,
    );
  });
});

describe("aiplan-cli", () => {
  it("parses CLI options and builds search URL", () => {
    const parsed = parsePriceArgs(["chatgpt", "plus", "--locale=zh", "--limit", "5"]);
    assert.equal(parsed.query, "chatgpt plus");
    assert.equal(parsed.locale, "zh");
    assert.equal(parsed.limit, 5);

    const url = buildSearchUrl(parsed);
    assert.equal(url, "https://aiplan.info/api/public/search?q=chatgpt+plus&locale=zh&limit=5");

    assert.throws(() => parsePriceArgs(["claude", "--locale", "jp"]), /Invalid --locale/);
    assert.throws(() => parsePriceArgs(["claude", "--limit", "99"]), /Invalid --limit/);
  });

  it("formats subscription, API model, and relay results cleanly", () => {
    const sample = {
      query: "claude",
      totalMatches: 2,
      subscriptions: [
        {
          name: "Claude Pro",
          officialMonthlyUsd: 20,
          officialMonthlyCny: 134.24,
          lowestInStock: {
            monthlyEquivalentUsd: 35.31,
            monthlyEquivalentCny: 237,
            vendorName: "DGT Store",
          },
          cheapestRegion: {
            countryCode: "EG",
            usdMonthlyPrice: 18.54,
          },
          url: "https://aiplan.info/en/subscriptions/claude-pro",
        },
      ],
      apiModels: [
        {
          displayName: "Claude Sonnet 4.6",
          modelId: "anthropic/claude-sonnet-4.6",
          inputUsdPer1m: 3,
          outputUsdPer1m: 15,
          contextWindow: 1000000,
        },
      ],
      vendors: [
        {
          name: "PoloAPI",
          riskLevel: "medium",
          bestRelayDiscountRatio: 0.24,
          url: "https://aiplan.info/en/vendors/poloai",
        },
      ],
    };

    const en = formatSearchResults(sample, "en");
    assert.match(en, /Claude Pro: Official \$20\/mo/);
    assert.match(en, /Lowest region EG \$18\.54\/mo/);
    assert.match(en, /Claude Sonnet 4\.6/);
    assert.match(en, /PoloAPI: as low as 24% of official/);

    const zh = formatSearchResults(sample, "zh");
    assert.match(zh, /AIPlan\.info 实时搜索/);
    assert.match(zh, /低至 2\.4 折/);
  });
});

function startMockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

describe("llm-api-probe", () => {
  it("parses options, env fallbacks, and resolves endpoints", () => {
    const openai = parseProbeArgs(
      ["--base-url", "https://api.example.com/", "--model", "gpt-4o-mini"],
      { OPENAI_API_KEY: "sk-test-123" },
    );
    assert.equal(openai.protocol, "openai");
    assert.equal(openai.apiKey, "sk-test-123");
    assert.equal(resolveEndpoint("https://api.example.com", "openai"), "https://api.example.com/v1/chat/completions");
    assert.equal(resolveEndpoint("https://api.example.com/v1", "openai"), "https://api.example.com/v1/chat/completions");
    assert.equal(resolveEndpoint("https://api.example.com", "anthropic"), "https://api.example.com/v1/messages");
    assert.equal(resolveEndpoint("https://api.example.com/v1", "anthropic"), "https://api.example.com/v1/messages");

    assert.throws(
      () => parseProbeArgs(["--base-url", "https://api.example.com", "--model", "gpt-4o"], {}),
      /Missing API key/,
    );
    assert.throws(
      () => parseProbeArgs(["--base-url", "https://api.example.com", "--model", "m", "--protocol", "grpc"], { LLM_API_KEY: "k" }),
      /Invalid --protocol/,
    );
  });

  it("matches equivalent model IDs and flags mismatches", () => {
    assert.equal(checkModelMatch("gpt-4o-mini", "openai/gpt-4o-mini-2024-07-18").status, "match");
    assert.equal(checkModelMatch("claude-sonnet-4.6", "claude-sonnet-4-6-20260201").status, "match");
    assert.equal(checkModelMatch("claude-sonnet-4-6", "gpt-4o-mini").status, "mismatch");
    assert.equal(checkModelMatch("gpt-4o", null).status, "unknown");
  });

  it("passes full OpenAI probe suite (stream + tool_calls + haystack) against mock server", async () => {
    const mock = await startMockServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));

      if (body.stream) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ model: "gpt-4o-mini-2024-07-18", choices: [{ delta: { content: "TLS protects " } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ model: "gpt-4o-mini-2024-07-18", choices: [{ delta: { content: "data in transit." } }], usage: { completion_tokens: 6 } })}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }

      if (Array.isArray(body.tools)) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  tool_calls: [
                    { function: { name: "get_probe_status", arguments: JSON.stringify({ region: "us-east" }) } },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }

      const content = body.messages?.[0]?.content ?? "";
      const m = content.match(/\[VERIFICATION_CODE: ([^\]]+)\]/);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: m ? m[1] : "MISSING" } }] }));
    });

    try {
      const report = await runProbeSuite({
        baseUrl: mock.url,
        apiKey: "sk-secret-do-not-leak",
        model: "gpt-4o-mini",
        protocol: "openai",
        toolCalling: true,
        contextChars: 2000,
        timeoutMs: 5000,
      });
      assert.equal(report.verdict, "PASS");
      assert.equal(report.probes.length, 3);
      assert.ok(report.probes.every((p) => p.status === "pass"));
      const formatted = formatProbeReport(report);
      assert.match(formatted, /Verdict: PASS/);
      assert.ok(!formatted.includes("sk-secret-do-not-leak"));
    } finally {
      await mock.close();
    }
  });

  it("detects Anthropic model mismatch as WARN while passing tool_use", async () => {
    const mock = await startMockServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));

      if (body.stream) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ type: "message_start", message: { model: "claude-3-5-haiku" } })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "TLS secures traffic." } })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 4 } })}\n\n`);
        res.end(`data: ${JSON.stringify({ type: "message_stop" })}\n\n`);
        return;
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          content: [{ type: "tool_use", name: "get_probe_status", input: { region: "us-east" } }],
        }),
      );
    });

    try {
      const report = await runProbeSuite({
        baseUrl: mock.url,
        apiKey: "sk-ant-secret",
        model: "claude-sonnet-4-6",
        protocol: "anthropic",
        toolCalling: true,
        contextChars: 0,
        timeoutMs: 5000,
      });
      assert.equal(report.verdict, "WARN");
      assert.equal(report.probes[0].status, "warn");
      assert.equal(report.probes[1].status, "pass");
      assert.match(report.probes[0].message, /Model mismatch/);
    } finally {
      await mock.close();
    }
  });
});
