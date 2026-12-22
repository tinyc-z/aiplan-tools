# AIPlan Tools

[English](./README.md) | 简体中文

[AIPlan.info](https://aiplan.info) 维护的长期开源开发者 CLI 工具集（**零第三方运行时依赖**，基于 Node.js >= 20 原生运行）。

主站核心爬虫与风控系统保持私有，所有通用、对开发者有益的效率工具都会持续开源到这里。

## 当前工具列表

| 工具 | 说明 | 文档 |
| --- | --- | --- |
| [`indexnow-submit`](./tools/indexnow-submit) | 通用 XML `sitemap.xml` -> [IndexNow](https://www.indexnow.org/) 批量实时提交工具，内置密钥/URL 严格校验、流式响应体上限与 `--dry-run`。 | [README](./tools/indexnow-submit/README.md) |
| [`aiplan-cli`](./tools/aiplan-cli) | 命令行实时查询 ChatGPT / Claude / Cursor / Gemini 订阅低价、全球官方地区价与 160+ 款官方 LLM API 单价。 | [README](./tools/aiplan-cli/README.md) |

## 快速开始

```bash
git clone https://github.com/tinyc-z/aiplan-tools.git
cd aiplan-tools

# IndexNow 批量提交（先 dry-run 预览）
node tools/indexnow-submit/index.mjs \
  --sitemap https://example.com/sitemap.xml \
  --key my-indexnow-key-1234 \
  --dry-run

# 终端实时查价
node tools/aiplan-cli/index.mjs claude --locale zh --limit 5

# 运行单元测试（Node.js >= 20）
npm test
```

## 后续路线图

- `tools/llm-api-probe`：本地直连检测中转 LLM API（TTFT、TPS、Tool Calling、上下文窗口），API Key 完全不经过任何第三方服务器。
- `skills/aiplan`：标准 AI Agent Skill，封装 AIPlan.info 公开查询 API 与 `/llms.txt`。

## 相关链接

- 官网：https://aiplan.info/zh
- 公开查询接口：https://aiplan.info/api/public/search?q=claude&locale=zh
- 机器可读索引：https://aiplan.info/llms.txt
- API 防掺假检测器（网页版）：https://aiplan.info/zh/detector
- Telegram：https://t.me/aiplan_info

## 开源协议

[MIT](./LICENSE)
