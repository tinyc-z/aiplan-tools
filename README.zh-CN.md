# AIPlan Tools

[English](./README.md) | 简体中文

[AIPlan.info](https://aiplan.info) 维护的长期开源开发者 CLI 工具集（**零第三方运行时依赖**，基于 Node.js >= 20 原生运行）。

主站核心爬虫与风控系统保持私有，所有通用、对开发者有益的效率工具都会持续开源到这里。

<p align="center">
  <img src="./docs/media/llm-api-probe-demo.gif" alt="llm-api-probe 本地直连防掺假演示动图" width="880" />
</p>

## 当前工具列表

| 工具 | 说明 | 文档 |
| --- | --- | --- |
| [`llm-api-probe`](./tools/llm-api-probe) | **本地直连 LLM API 防掺假检测 CLI**（支持 OpenAI 与 Anthropic 协议）：实测 TTFT、TPS、假流式/缓冲突发检测、模型身份一致性、结构化 Tool Calling（含推理模型与 `tool_choice` 自动降级）与高熵大海捞针长上下文；**官方 Env Key 仅允许发往官方域名，防误发第三方中转**。 | [README](./tools/llm-api-probe/README.md) |
| [`indexnow-submit`](./tools/indexnow-submit) | 通用 XML `sitemap.xml` / `.xml.gz` / `<sitemapindex>` -> [IndexNow](https://www.indexnow.org/) 批量实时提交工具，支持 301 重定向 host、CDATA/注释/实体解码、同源 `keyLocation` 校验、429/5xx 重试、流式响应上限与 `--dry-run`。 | [README](./tools/indexnow-submit/README.md) |
| [`aiplan-cli`](./tools/aiplan-cli) | 命令行实时查询 ChatGPT / Claude / Cursor / Gemini 订阅低价、全球官方地区价与 160+ 款官方 LLM API 单价。 | [README](./tools/aiplan-cli/README.md) |

## 快速开始

```bash
git clone https://github.com/tinyc-z/aiplan-tools.git
cd aiplan-tools

# 1. 使用内置预设检测官方端点（Key 全程不经过任何第三方）
OPENAI_API_KEY=sk-... node tools/llm-api-probe/index.mjs --preset openai --model gpt-4o-mini

# 第三方中转：不会自动发送 OPENAI_API_KEY / ANTHROPIC_API_KEY，需显式传入 LLM_API_KEY 或 --api-key
LLM_API_KEY=sk-... node tools/llm-api-probe/index.mjs \
  --base-url https://relay.example.com/v1 --model gpt-4o-mini --strict

# 2. IndexNow 批量提交（支持 <sitemapindex> 与 .xml.gz，先 dry-run 预览）
node tools/indexnow-submit/index.mjs \
  --sitemap https://example.com/sitemap.xml \
  --key my-indexnow-key-1234 \
  --dry-run

# 3. 终端实时查价
node tools/aiplan-cli/index.mjs claude --locale zh --limit 5

# 运行单元测试（Node.js >= 20）
npm test
```

### Windows PowerShell 示例

```powershell
# 检测官方端点
$env:OPENAI_API_KEY="sk-..."
node tools/llm-api-probe/index.mjs --preset openai --model gpt-4o-mini

# 检测第三方中转
$env:LLM_API_KEY="sk-..."
node tools/llm-api-probe/index.mjs --base-url https://relay.example.com/v1 --model gpt-4o-mini --strict
```

## 演示截图

### `llm-api-probe` — 真通道 vs 掺假降智对比（示例输出）

![llm-api-probe 真通道与降智中转对比截图](./docs/media/llm-api-probe-report.png)

### `aiplan-cli` — 终端实时查价（线上真实返回）

![aiplan-cli 实时查价截图](./docs/media/aiplan-cli-demo.png)

### AIPlan.info 主站

![AIPlan.info 首页](./docs/screenshots/aiplan-home.png)

## 后续路线图

- `skills/aiplan`：标准 AI Agent Skill，封装 AIPlan.info 公开查询 API 与 `/llms.txt`。
- 更多 API 探针（JSON Schema 结构化输出、Prompt Caching 命中校验、视觉输入探针）。

## 相关链接

- 官网：https://aiplan.info/zh
- API 防掺假检测器（网页版）：https://aiplan.info/zh/detector
- 公开查询接口：https://aiplan.info/api/public/search?q=claude&locale=zh
- 机器可读索引：https://aiplan.info/llms.txt
- Telegram：https://t.me/aiplan_info

## 开源协议

[MIT](./LICENSE)
