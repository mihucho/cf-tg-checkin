---
version: 0.29.6
title: v0.29.6 — 安全加固与概览布局优化
---

### 安全加固

- 升级开发依赖（wrangler / miniflare / undici / ws / semver），消除 `npm audit` 报告的已知漏洞。
- GitHub Actions 固定到具体 commit SHA，降低可变 tag 带来的供应链风险。
- Worker 代理 Durable Object 的 `/api/*` 与入站 Webhook 响应补齐 `nosniff`、`X-Frame-Options`、`Referrer-Policy` 与 HSTS 安全头，与本地响应保持一致。

### 界面调整

- 概览页：指标看板移到「运行状态」下方；快速开始全部完成后，「最近活动」卡片占满整行，不再留出右侧空列。
- 设置 → 关于：点击版本号徽章可在新标签页打开 GitHub 仓库。
