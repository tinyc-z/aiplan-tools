import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import {
  assertSameOriginKeyLocation,
  assertValidHttpUrl,
  assertValidIndexNowKey,
  buildIndexNowPayload,
  extractSitemapUrls,
  fetchSitemapUrls,
  isSitemapIndex,
  parseArgs as parseIndexNowArgs,
} from "../tools/indexnow-submit/index.mjs";
import {
  buildSearchUrl,
  formatError as formatPriceError,
  formatSearchResults,
  parseArgs as parsePriceArgs,
  readBoundedText as readPriceBoundedText,
} from "../tools/aiplan-cli/index.mjs";
import {
  buildHaystackPrompt,
  checkModelMatch,
  formatError as formatProbeError,
  formatProbeReport,
  isReasoningModel,
  parseArgs as parseProbeArgs,
  resolveEndpoint,
  runProbeSuite,
  sanitizeEndpointForDisplay,
} from "../tools/llm-api-probe/index.mjs";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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
    assert.throws(
      () => parseIndexNowArgs(["--sitemap", "https://example.com/s.xml", "--key", "--dry-run"], {}),
      /requires a value/,
    );
    assert.throws(
      () => assertSameOriginKeyLocation("https://other.com/key.txt", "example.com", "https:"),
      /same origin/,
    );
    assert.throws(
      () => assertSameOriginKeyLocation("http://example.com/key.txt", "example.com", "https:"),
      /protocol/,
    );
  });

  it("strips XML comments, unwraps CDATA, and decodes named/numeric entities", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <!-- <url><loc>https://example.com/commented-out</loc></url> -->
      <urlset>
        <url><loc><![CDATA[https://example.com/cdata?a=1&b=2&amp;keep=1]]></loc></url>
        <url><loc>https://example.com/num?x=1&#38;y=2&#x26;z=3</loc></url>
        <url><loc>https://example.com/entity&amp;amp;double</loc></url>
      </urlset>`;
    assert.deepEqual(extractSitemapUrls(xml, "example.com"), [
      "https://example.com/cdata?a=1&b=2&amp;keep=1",
      "https://example.com/num?x=1&y=2&z=3",
      "https://example.com/entity&amp;double",
    ]);
    assert.equal(isSitemapIndex(`<sitemapindex><sitemap></sitemap></sitemapindex>`), true);
    assert.equal(isSitemapIndex(`<!-- <sitemapindex> --><urlset></urlset>`), false);
  });

  it("follows 301 redirect host, recurses sitemapindex, and decompresses .xml.gz", async () => {
    let baseUrl = "";
    const mock = await startMockServer((req, res) => {
      if (req.url === "/old-sitemap.xml") {
        // Redirect to localhost alias if possible, or same host with new path to verify effective URL
        res.writeHead(301, { Location: `${baseUrl.replace("127.0.0.1", "localhost")}/index.xml` });
        res.end();
        return;
      }
      if (req.url === "/index.xml") {
        const host = req.headers.host;
        const xml = `<?xml version="1.0"?>
          <sitemapindex>
            <sitemap><loc>http://${host}/child-1.xml</loc></sitemap>
            <sitemap><loc>http://${host}/child-2.xml.gz</loc></sitemap>
            <sitemap><loc>http://${host}/index.xml</loc></sitemap>
          </sitemapindex>`;
        res.writeHead(200, { "Content-Type": "application/xml" });
        res.end(xml);
        return;
      }
      if (req.url === "/child-1.xml") {
        const host = req.headers.host;
        res.writeHead(200, { "Content-Type": "application/xml" });
        res.end(`<urlset><url><loc><![CDATA[http://${host}/page-1]]></loc></url><!-- <loc>http://${host}/skip</loc> --></urlset>`);
        return;
      }
      if (req.url === "/child-2.xml.gz") {
        const host = req.headers.host;
        const gz = gzipSync(`<urlset><url><loc>http://${host}/page-2</loc></url></urlset>`);
        res.writeHead(200, { "Content-Type": "application/x-gzip" });
        res.end(gz);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    baseUrl = mock.url;

    try {
      const result = await fetchSitemapUrls(`${mock.url}/old-sitemap.xml`);
      assert.ok(result.host.startsWith("localhost:"), `Expected redirected host, got ${result.host}`);
      assert.equal(result.protocol, "http:");
      assert.deepEqual(result.urls, [
        `http://${result.host}/page-1`,
        `http://${result.host}/page-2`,
      ]);
    } finally {
      await mock.close();
    }
  });

  it("retries HTTP 429 on IndexNow POST and blocks redirects on credentialed POST", async () => {
    let attempts = 0;
    const mock = await startMockServer(async (req, res) => {
      if (req.url === "/sitemap.xml") {
        res.writeHead(200, { "Content-Type": "application/xml" });
        res.end(`<urlset><url><loc>${mock.url}/a</loc></url></urlset>`);
        return;
      }
      if (req.url === "/submit-retry") {
        attempts++;
        if (attempts === 1) {
          res.writeHead(429, { "Retry-After": "0" });
          res.end("rate limited");
          return;
        }
        res.writeHead(202);
        res.end("ok");
        return;
      }
      if (req.url === "/submit-redirect") {
        res.writeHead(307, { Location: `${mock.url}/evil` });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const { stdout } = await execFileAsync(process.execPath, [
        path.join(REPO_ROOT, "tools/indexnow-submit/index.mjs"),
        "--sitemap", `${mock.url}/sitemap.xml`,
        "--key", "valid-key-123456",
        "--endpoint", `${mock.url}/submit-retry`,
      ]);
      assert.equal(attempts, 2);
      assert.match(stdout, /accepted \(HTTP 202\)/);

      await assert.rejects(
        () =>
          execFileAsync(process.execPath, [
            path.join(REPO_ROOT, "tools/indexnow-submit/index.mjs"),
            "--sitemap", `${mock.url}/sitemap.xml`,
            "--key", "valid-key-123456",
            "--endpoint", `${mock.url}/submit-redirect`,
          ]),
        /redirect|fetch failed/i,
      );
    } finally {
      await mock.close();
    }
  });
});

describe("aiplan-cli", () => {
  it("parses CLI options, preserves base-url subpath, and rejects flag swallowing", () => {
    const parsed = parsePriceArgs(["chatgpt", "plus", "--locale=zh", "--limit", "5", "--base-url", "https://proxy.example.com/aiplan/"]);
    assert.equal(parsed.query, "chatgpt plus");
    assert.equal(parsed.locale, "zh");
    assert.equal(parsed.limit, 5);
    assert.equal(parsed.baseUrl, "https://proxy.example.com/aiplan");

    const url = buildSearchUrl(parsed);
    assert.equal(url, "https://proxy.example.com/aiplan/api/public/search?q=chatgpt+plus&locale=zh&limit=5");

    assert.throws(() => parsePriceArgs(["claude", "--locale", "jp"]), /Invalid --locale/);
    assert.throws(() => parsePriceArgs(["claude", "--limit", "99"]), /Invalid --limit/);
    assert.throws(() => parsePriceArgs(["claude", "--locale", "--json"]), /requires a value/);
    assert.match(formatPriceError(Object.assign(new Error("fetch failed"), { cause: { code: "ECONNRESET" } })), /ECONNRESET/);
  });

  it("safely renders null/undefined fields and enforces bounded response size", async () => {
    const sparse = {
      query: "test",
      subscriptions: [{ name: null, lowestInStock: {}, cheapestRegion: {} }],
      apiModels: [{ displayName: "ModelX", modelId: "mx", contextWindow: null }],
      vendors: [{ name: "VendorX" }],
    };
    const outEn = formatSearchResults(sparse, "en");
    const outZh = formatSearchResults(sparse, "zh");
    for (const out of [outEn, outZh]) {
      assert.ok(!out.includes("$undefined"));
      assert.ok(!out.includes("¥undefined"));
      assert.ok(!out.includes("NaNK"));
    }

    const oversized = new Response("x".repeat(2048));
    await assert.rejects(() => readPriceBoundedText(oversized, 1024), /exceeded 1024 bytes/);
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
  it("isolates official env keys, blocks non-loopback HTTP, supports presets, and resolves endpoints", () => {
    const officialOpenAi = parseProbeArgs(
      ["--preset", "openai", "--model", "gpt-4o-mini"],
      { OPENAI_API_KEY: "sk-official-openai" },
    );
    assert.equal(officialOpenAi.protocol, "openai");
    assert.equal(officialOpenAi.apiKey, "sk-official-openai");

    const officialAnthropic = parseProbeArgs(
      ["--preset", "anthropic", "--model", "claude-sonnet-4-6"],
      { ANTHROPIC_API_KEY: "sk-official-ant" },
    );
    assert.equal(officialAnthropic.protocol, "anthropic");
    assert.equal(officialAnthropic.apiKey, "sk-official-ant");

    // Official env keys must NEVER be auto-sent to third-party relays
    assert.throws(
      () =>
        parseProbeArgs(
          ["--base-url", "https://relay.example.com/v1", "--model", "gpt-4o-mini"],
          { OPENAI_API_KEY: "sk-official-openai" },
        ),
      /Refusing to send OPENAI_API_KEY to third-party host/,
    );
    assert.throws(
      () =>
        parseProbeArgs(
          ["--protocol", "anthropic", "--base-url", "https://relay.example.com/v1", "--model", "claude-sonnet-4-6"],
          { ANTHROPIC_API_KEY: "sk-official-ant" },
        ),
      /Refusing to send ANTHROPIC_API_KEY to third-party host/,
    );

    // Official env keys must NEVER be auto-sent over plaintext http:// or non-default ports
    assert.throws(
      () =>
        parseProbeArgs(
          ["--base-url", "http://api.openai.com/v1", "--model", "gpt-4o-mini", "--allow-insecure-http"],
          { OPENAI_API_KEY: "sk-official-openai" },
        ),
      /Refusing to send OPENAI_API_KEY/,
    );
    assert.throws(
      () =>
        parseProbeArgs(
          ["--base-url", "https://api.openai.com:8443/v1", "--model", "gpt-4o-mini"],
          { OPENAI_API_KEY: "sk-official-openai" },
        ),
      /Refusing to send OPENAI_API_KEY/,
    );

    // Explicit LLM_API_KEY is allowed for third-party relays
    const relay = parseProbeArgs(
      ["--base-url", "https://relay.example.com/v1", "--model", "gpt-4o-mini"],
      { LLM_API_KEY: "sk-relay-123" },
    );
    assert.equal(relay.apiKey, "sk-relay-123");

    // Non-loopback plaintext HTTP is rejected unless --allow-insecure-http is set
    assert.throws(
      () =>
        parseProbeArgs(
          ["--base-url", "http://relay.example.com/v1", "--model", "gpt-4o-mini"],
          { LLM_API_KEY: "sk-relay-123" },
        ),
      /Refusing insecure plaintext http:\/\//,
    );
    const insecure = parseProbeArgs(
      ["--base-url", "http://relay.example.com/v1", "--model", "gpt-4o-mini", "--allow-insecure-http"],
      { LLM_API_KEY: "sk-relay-123" },
    );
    assert.equal(insecure.allowInsecureHttp, true);

    // Loopback HTTP (localhost, 127.0.0.1, [::1]) is allowed
    for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
      const local = parseProbeArgs(
        ["--base-url", `http://${host}:3000/v1`, "--model", "gpt-4o-mini"],
        { LLM_API_KEY: "sk-local" },
      );
      assert.equal(local.apiKey, "sk-local");
    }

    // Reject flag swallowing
    assert.throws(
      () => parseProbeArgs(["--base-url", "https://api.openai.com/v1", "--model", "--json"], { LLM_API_KEY: "k" }),
      /requires a value/,
    );

    // Endpoint resolution including Gemini /v1beta/openai
    assert.equal(resolveEndpoint("https://api.example.com", "openai"), "https://api.example.com/v1/chat/completions");
    assert.equal(resolveEndpoint("https://api.example.com/v1", "openai"), "https://api.example.com/v1/chat/completions");
    assert.equal(
      resolveEndpoint("https://generativelanguage.googleapis.com/v1beta/openai", "openai"),
      "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    );
    assert.equal(resolveEndpoint("https://api.example.com", "anthropic"), "https://api.example.com/v1/messages");
    assert.equal(resolveEndpoint("https://api.example.com/v1", "anthropic"), "https://api.example.com/v1/messages");

    // Sanitize report endpoint
    assert.equal(
      sanitizeEndpointForDisplay("https://user:pass@relay.example.com/v1/chat/completions?api_key=secret&foo=1"),
      "https://relay.example.com/v1/chat/completions?api_key=***&foo=1",
    );

    assert.throws(
      () => parseProbeArgs(["--base-url", "https://api.openai.com", "--model", "gpt-4o"], {}),
      /Missing API key/,
    );
    assert.throws(
      () => parseProbeArgs(["--base-url", "https://api.example.com", "--model", "m", "--protocol", "grpc"], { LLM_API_KEY: "k" }),
      /Invalid --protocol/,
    );
  });

  it("matches equivalent model IDs across multi-segment/cloud prefixes and tag suffixes", () => {
    assert.equal(checkModelMatch("gpt-4o-mini", "openai/gpt-4o-mini-2024-07-18").status, "match");
    assert.equal(checkModelMatch("claude-sonnet-4.6", "claude-sonnet-4-6-20260201").status, "match");
    assert.equal(checkModelMatch("claude-3-7-sonnet", "us.anthropic.claude-3-7-sonnet-20250219-v1:0").status, "match");
    assert.equal(checkModelMatch("deepseek-v3", "accounts/fireworks/models/deepseek-v3:nitro").status, "match");
    assert.equal(checkModelMatch("gpt-4o", "gpt-4o-latest").status, "match");
    assert.equal(checkModelMatch("claude-sonnet-4-6", "claude-sonnet-4-6@20260201").status, "match");
    assert.equal(checkModelMatch("claude-sonnet-4-6", "gpt-4o-mini").status, "mismatch");
    assert.equal(checkModelMatch("gpt-4o", null).status, "unknown");
    assert.equal(isReasoningModel("openai/o3-mini"), true);
    assert.equal(isReasoningModel("gpt-5-mini"), true);
    assert.equal(isReasoningModel("gpt-4o-mini"), false);

    // High-entropy haystack produces unique numbered low-repetition content
    const p1 = buildHaystackPrompt(1000);
    const p2 = buildHaystackPrompt(1000);
    assert.notEqual(p1, p2);
    assert.match(p1, /\[0001\]/);
    assert.match(p1, /AIPLAN-[0-9A-F]{8}/);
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

  it("redacts raw and URL-encoded API keys in 401 errors and formats err.cause", async () => {
    const secret = "sk-abc+123/xyz=secret";
    const encoded = encodeURIComponent(secret);
    const pad = "x".repeat(145);
    const mock = await startMockServer((_req, res) => {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(`${pad} ${secret} ${encoded}`);
    });

    try {
      const report = await runProbeSuite({
        baseUrl: mock.url,
        apiKey: secret,
        model: "gpt-4o-mini",
        toolCalling: false,
      });
      assert.equal(report.verdict, "FAIL");
      assert.ok(!report.probes[0].message.includes("sk-abc"));
      assert.ok(!report.probes[0].message.includes(secret));
      assert.ok(!report.probes[0].message.includes(encoded));
      assert.match(report.probes[0].message, /\*\*\*/);
      assert.match(
        formatProbeError(Object.assign(new Error(`bad ${encoded}`), { cause: { code: "ECONNREFUSED" } }), secret),
        /\*\*\*.*ECONNREFUSED/,
      );
    } finally {
      await mock.close();
    }
  });

  it("blocks HTTP redirects on credentialed probe POST requests", async () => {
    const mock = await startMockServer((_req, res) => {
      res.writeHead(302, { Location: `${mock.url}/steal-key` });
      res.end();
    });

    try {
      const report = await runProbeSuite({
        baseUrl: mock.url,
        apiKey: "sk-do-not-forward",
        model: "gpt-4o-mini",
        toolCalling: false,
      });
      assert.equal(report.verdict, "FAIL");
      assert.match(report.probes[0].message, /redirect|fetch failed/i);
    } finally {
      await mock.close();
    }
  });

  it("flags buffered/fake streaming bursts as WARN and detects non-SSE JSON responses", async () => {
    const burstMock = await startMockServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(
        `data: ${JSON.stringify({ model: "gpt-4o-mini", choices: [{ delta: { content: "All tokens dumped in one single buffered burst chunk." } }], usage: { completion_tokens: 20 } })}\n\ndata: [DONE]\n\n`,
      );
    });
    const jsonMock = await startMockServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          model: "gpt-4o-mini",
          choices: [{ message: { content: "Ignored stream flag." } }],
          usage: { completion_tokens: 5 },
        }),
      );
    });

    try {
      const burstReport = await runProbeSuite({
        baseUrl: burstMock.url,
        apiKey: "sk-test",
        model: "gpt-4o-mini",
        toolCalling: false,
      });
      assert.equal(burstReport.verdict, "WARN");
      assert.match(burstReport.probes[0].message, /suspected buffered\/fake streaming/);
      assert.equal(burstReport.metrics.tokenSource, "usage");
      assert.equal(burstReport.metrics.tps, null);

      const jsonReport = await runProbeSuite({
        baseUrl: jsonMock.url,
        apiKey: "sk-test",
        model: "gpt-4o-mini",
        toolCalling: false,
      });
      assert.equal(jsonReport.verdict, "WARN");
      assert.match(jsonReport.probes[0].message, /ignored stream: true/i);
    } finally {
      await burstMock.close();
      await jsonMock.close();
    }
  });

  it("handles cross-chunk UTF-8, fragmented SSE lines, reasoning deltas, and in-stream errors", async () => {
    const utf8Mock = await startMockServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const payload = Buffer.from(
        `data: ${JSON.stringify({ model: "gpt-4o-mini", choices: [{ delta: { reasoning_content: "Thinking…", content: "加密保护传输数据" } }], usage: { completion_tokens: 5 } })}\n\ndata: [DONE]`,
        "utf8",
      );
      // Split right inside a multi-byte UTF-8 character
      const splitAt = payload.indexOf(Buffer.from("保护")) + 1;
      res.write(payload.subarray(0, splitAt));
      setTimeout(() => res.end(payload.subarray(splitAt)), 10);
    });

    const errMock = await startMockServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ model: "gpt-4o-mini", choices: [{ delta: { content: "hi" } }] })}\n\n`);
      res.end(`event: error\ndata: ${JSON.stringify({ error: { message: "upstream boom" } })}\n\n`);
    });

    try {
      const okReport = await runProbeSuite({
        baseUrl: utf8Mock.url,
        apiKey: "sk-test",
        model: "gpt-4o-mini",
        toolCalling: false,
      });
      assert.equal(okReport.verdict, "PASS");
      assert.equal(okReport.reportedModel, "gpt-4o-mini");

      const errReport = await runProbeSuite({
        baseUrl: errMock.url,
        apiKey: "sk-test",
        model: "gpt-4o-mini",
        toolCalling: false,
      });
      assert.equal(errReport.verdict, "FAIL");
      assert.match(errReport.probes[0].message, /upstream boom/);
    } finally {
      await utf8Mock.close();
      await errMock.close();
    }
  });

  it("adapts reasoning models, retries HTTP 400 param/tool_choice fallback, and accepts object tool args", async () => {
    const seenBodies = [];
    let toolAttempts = 0;

    const mock = await startMockServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      seenBodies.push(body);

      if (body.stream) {
        assert.equal("max_tokens" in body, false);
        assert.equal("temperature" in body, false);
        assert.equal(body.max_completion_tokens, 256);
        if (body.stream_options) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Unsupported parameter: stream_options" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ model: "o3-mini-2025-01-31", choices: [{ delta: { content: "TLS keeps data private." } }], usage: { completion_tokens: 5 } })}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }

      if (Array.isArray(body.tools)) {
        assert.equal(body.max_completion_tokens, 384);
        toolAttempts++;
        if (typeof body.tool_choice === "object") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Forced tool_choice is not supported" }));
          return;
        }
        assert.equal(body.tool_choice, "auto");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  tool_calls: [
                    // Object arguments instead of JSON string, mixed case region
                    { function: { name: "get_probe_status", arguments: { region: "US-EAST" } } },
                  ],
                },
              },
            ],
          }),
        );
      }
    });

    try {
      const report = await runProbeSuite({
        baseUrl: mock.url,
        apiKey: "sk-test",
        model: "o3-mini",
        protocol: "openai",
        toolCalling: true,
        timeoutMs: 5000,
      });
      assert.equal(report.verdict, "WARN");
      assert.equal(report.probes[0].status, "pass");
      assert.match(report.probes[0].message, /max_completion_tokens/);
      assert.match(report.probes[0].message, /stream_options/);
      assert.equal(report.probes[1].status, "warn");
      assert.match(report.probes[1].message, /tool_choice=auto/);
      assert.equal(toolAttempts, 2);

      // Verify --strict exits with code 1 on WARN
      await assert.rejects(
        () =>
          execFileAsync(process.execPath, [
            path.join(REPO_ROOT, "tools/llm-api-probe/index.mjs"),
            "--base-url", mock.url,
            "--model", "o3-mini",
            "--timeout-ms", "5000",
            "--strict",
            "--json",
          ], { env: { ...process.env, LLM_API_KEY: "sk-test" } }),
        (err) => err.code === 1,
      );
      assert.equal(toolAttempts, 4);
    } finally {
      await mock.close();
    }
  });

  it("executes all 3 CLIs cleanly when invoked through symlinks", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aiplan-tools-symlink-"));
    const pkgVersion = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")).version;
    const bins = [
      ["llm-api-probe", "tools/llm-api-probe/index.mjs"],
      ["indexnow-submit", "tools/indexnow-submit/index.mjs"],
      ["aiplan-price", "tools/aiplan-cli/index.mjs"],
    ];

    try {
      for (const [name, relTarget] of bins) {
        const linkPath = path.join(tmpDir, name);
        fs.symlinkSync(path.join(REPO_ROOT, relTarget), linkPath);
        const { stdout } = await execFileAsync(process.execPath, [linkPath, "--version"]);
        assert.equal(stdout.trim(), pkgVersion, `Expected version ${pkgVersion} from symlinked ${name}`);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
