#!/usr/bin/env node
/**
 * 端到端集成测试：真的起一个 `wrangler dev`（独立持久化目录 + 独立端口），
 * 然后用 HTTP 打完整的 Worker → Durable Object → SQLite 链路。
 *
 * 单测（npm test）覆盖纯函数；这里覆盖单测碰不到的东西：
 * 路由、登录/Cookie、Origin 校验、DO 内嵌 SQLite 的建表/迁移/去重/分页、内部接口隔离。
 *
 * 用法：node scripts/integration.mjs [--verbose]
 */
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";

const verbose = process.argv.includes("--verbose");
const PORT = 8700 + Math.floor(Math.random() * 200);
const BASE = `http://127.0.0.1:${PORT}`;
const PASSWORD = "it-password-9f3a";
const persistDir = mkdtempSync(join(tmpdir(), "cf-tg-it-"));

let passed = 0;
const failures = [];

function check(name, condition, detail = "") {
  if (condition) {
    passed += 1;
    if (verbose) console.log(`  ✓ ${name}`);
    return;
  }
  failures.push(`${name}${detail ? `\n    ${detail}` : ""}`);
  console.log(`  ✗ ${name}${detail ? `\n    ${detail}` : ""}`);
}

/** 直接读 DO 内嵌 SQLite；接口不会回传脱敏原文，需要从库里确认内部状态。 */
function storedKvValue(key) {
  const doDir = join(persistDir, "v3", "do", "cf-tg-checkin-TgAgent");
  if (!existsSync(doDir)) return null;
  for (const file of readdirSync(doDir).filter((name) => name.endsWith(".sqlite"))) {
    try {
      const db = new DatabaseSync(join(doDir, file), { readOnly: true });
      const row = db.prepare("SELECT value FROM kv WHERE key = ?").get(key);
      db.close();
      if (row?.value !== undefined && row?.value !== null) return String(row.value);
    } catch {
      /* 可能是 metadata.sqlite 或正被写入，换下一个 */
    }
  }
  return null;
}

function storedSettings() {
  const raw = storedKvValue("settings");
  return raw ? JSON.parse(raw) : null;
}

/** 直接读 DO 内嵌 SQLite 的任意查询（只读） */
function queryDoSqlite(sql, ...params) {
  const doDir = join(persistDir, "v3", "do", "cf-tg-checkin-TgAgent");
  if (!existsSync(doDir)) return [];
  for (const file of readdirSync(doDir).filter((name) => name.endsWith(".sqlite"))) {
    try {
      const db = new DatabaseSync(join(doDir, file), { readOnly: true });
      try {
        return db.prepare(sql).all(...params);
      } catch {
        /* 这个库没有对应表，换下一个 */
      } finally {
        db.close();
      }
    } catch {
      /* 正被写入，换下一个 */
    }
  }
  return [];
}

/** 直接写 DO 内嵌 SQLite（测试用：模拟已落库的指标/告警节流 key，验证接口级联清理） */
function writeDoSqlite(sql, ...params) {
  const doDir = join(persistDir, "v3", "do", "cf-tg-checkin-TgAgent");
  if (!existsSync(doDir)) return false;
  for (const file of readdirSync(doDir).filter((name) => name.endsWith(".sqlite"))) {
    try {
      const db = new DatabaseSync(join(doDir, file));
      try {
        db.exec("PRAGMA busy_timeout = 5000");
        db.prepare(sql).run(...params);
        return true;
      } finally {
        db.close();
      }
    } catch {
      /* 可能是 metadata.sqlite 或正被写入，换下一个 */
    }
  }
  return false;
}

function writeDoSqliteMany(sql, rows) {
  const doDir = join(persistDir, "v3", "do", "cf-tg-checkin-TgAgent");
  if (!existsSync(doDir)) return false;
  for (const file of readdirSync(doDir).filter((name) => name.endsWith(".sqlite"))) {
    let db;
    try {
      db = new DatabaseSync(join(doDir, file));
      db.exec("PRAGMA busy_timeout = 5000");
      db.exec("BEGIN");
      const stmt = db.prepare(sql);
      for (const row of rows) stmt.run(...row);
      db.exec("COMMIT");
      return true;
    } catch {
      try {
        db?.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
    } finally {
      try {
        db?.close();
      } catch {
        /* ignore */
      }
    }
  }
  return false;
}

async function main() {
  console.log(`集成测试：起 wrangler dev（端口 ${PORT}，持久化 ${persistDir}）`);
  const wranglerBin = join(process.cwd(), "node_modules", ".bin", "wrangler");
  if (!existsSync(wranglerBin)) throw new Error("找不到 wrangler，先跑 npm install");
  const child = spawn(
    wranglerBin,
    [
      "dev",
      "--port",
      String(PORT),
      "--ip",
      "127.0.0.1",
      "--var",
      `ADMIN_PASSWORD:${PASSWORD}`,
      "--persist-to",
      persistDir,
    ],
    {
      stdio: verbose ? "inherit" : ["ignore", "pipe", "pipe"],
      env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" },
      // 独立进程组：wrangler 会再拉 workerd / esbuild，按组 kill 才不会留孤儿进程
      detached: true,
    },
  );

  const logs = [];
  child.stdout?.on("data", (chunk) => logs.push(String(chunk)));
  child.stderr?.on("data", (chunk) => logs.push(String(chunk)));

  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    try {
      process.kill(-child.pid, "SIGKILL"); // 整组（wrangler + workerd + esbuild）
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }
    child.stdout?.destroy();
    child.stderr?.destroy();
  };
  process.on("exit", stop);

  // 看门狗：卡住就杀掉并报错，绝不无限等
  const watchdog = setTimeout(() => {
    console.error("\n✗ 集成测试超时（180s），已中止");
    console.error(logs.join("").slice(-2000));
    stop();
    process.exit(1);
  }, 180_000);
  watchdog.unref();

  try {
    await waitForServer(logs, stop);

    // ---------- 未登录 ----------
    let res = await fetch(`${BASE}/api/state`);
    check("未登录访问 /api/state 返回 401", res.status === 401, `status=${res.status}`);

    res = await fetch(`${BASE}/api/auth/turnstile`);
    check("未登录时内部接口返回 401（先过登录）", res.status === 401, `status=${res.status}`);

    // ---------- workers.dev 主机限制（与 Worker 路由共用精确正则） ----------
    const workersDevState = await requestWithHost("it.workers.dev", "GET", "/api/state");
    check(
      "workers.dev 主机非 hook 路径返回 403",
      workersDevState.status === 403 && /仅允许访问入站/.test(String(workersDevState.error ?? "")),
      JSON.stringify(workersDevState),
    );
    const workersDevVersion = await requestWithHost("it.workers.dev", "GET", "/api/version");
    check("workers.dev 主机 /api/version 返回 403", workersDevVersion.status === 403, `status=${workersDevVersion.status}`);
    const workersDevHookRoot = await requestWithHost(
      "it.workers.dev",
      "POST",
      "/api/hook/",
      { "content-type": "application/json" },
      "{}",
    );
    check(
      "workers.dev 主机 /api/hook/ 返回 403（精确路由）",
      workersDevHookRoot.status === 403,
      `status=${workersDevHookRoot.status}`,
    );
    const workersDevHookNested = await requestWithHost(
      "it.workers.dev",
      "POST",
      "/api/hook/a/b",
      { "content-type": "application/json" },
      "{}",
    );
    check(
      "workers.dev 主机 /api/hook/a/b 返回 403（精确路由）",
      workersDevHookNested.status === 403,
      `status=${workersDevHookNested.status}`,
    );

    // ---------- 登录 ----------
    res = await post("/api/login", { password: "wrong" });
    check("错误口令返回 401", res.status === 401, `status=${res.status}`);

    res = await post("/api/login", { password: PASSWORD });
    const cookie = (res.headers.get("set-cookie") || "").split(";")[0];
    check("登录成功并下发 Cookie", res.status === 200 && cookie.startsWith("tg_checkin=v1."), `cookie=${cookie.slice(0, 12)}…`);
    check("Cookie 带 HttpOnly + SameSite=Lax + Secure", /HttpOnly/i.test(res.headers.get("set-cookie") || "") && /SameSite=Lax/i.test(res.headers.get("set-cookie") || "") && /Secure/i.test(res.headers.get("set-cookie") || ""));

    // ---------- 登录限速原子占位 ----------
    let tenthAttempt = null;
    let eleventhAttempt = null;
    for (let attempt = 1; attempt <= 11; attempt += 1) {
      const limitedAttempt = await post("/api/auth/attempt", {
        ip: "203.0.113.10",
        mode: "fail",
      });
      if (attempt === 10) tenthAttempt = limitedAttempt;
      if (attempt === 11) eleventhAttempt = limitedAttempt;
    }
    check(
      "登录限速第 10 次仍放行并标记 justLocked",
      tenthAttempt?.allowed === true &&
        tenthAttempt?.failures === 10 &&
        tenthAttempt?.justLocked === true,
      JSON.stringify(tenthAttempt),
    );
    check(
      "登录限速封禁后的请求不再插入记录",
      eleventhAttempt?.allowed === false &&
        eleventhAttempt?.failures === 10 &&
        eleventhAttempt?.justLocked === false,
      JSON.stringify(eleventhAttempt),
    );

    res = await request("GET", "/api/auth/turnstile");
    check("已登录也无法读到 Turnstile secret（403）", res.status === 403, `status=${res.status}`);

    // ---------- Origin 校验 ----------
    res = await post("/api/tasks", { name: "x" }, { origin: "https://evil.example" });
    check("跨站 Origin 的写请求被拒（403）", res.status === 403, `status=${res.status}`);

    // ---------- 初始状态 ----------
    const state = await get("/api/state");
    check("/api/state 返回 settings / tasks / events", !!state.settings && Array.isArray(state.tasks) && !!state.events);
    check("/api/state 不下发 Turnstile secret", state.settings.turnstileSecretKey === "" && "turnstileSecretConfigured" in state.settings);
    check("/api/state 趋势为 7 天", Array.isArray(state.events.trend) && state.events.trend.length === 7);

    // ---------- 建任务 / 去重 / 多目标指纹 ----------
    const taskA = {
      name: "集成-多目标",
      enabled: true,
      target: { kind: "user", id: "a_bot", username: "a_bot" },
      targets: [
        { kind: "user", id: "a_bot", username: "a_bot" },
        { kind: "user", id: "b_bot", username: "b_bot" },
      ],
      schedule: { kind: "daily", time: "08:15" },
      steps: [{ type: "text", text: "签到" }],
      successKeywords: [],
      timeoutSeconds: 30,
      stepDelaySeconds: 3,
      deleteAfterSeconds: 0,
      cleanupPrevious: true,
      source: "ui",
    };
    const created = await post("/api/tasks", taskA);
    const task = created.task;
    check("创建多目标任务", created.status === 200 && Array.isArray(task?.targets) && task.targets.length === 2, `status=${created.status}`);
    check("主目标仍是第一个", task?.target?.username === "a_bot");

    const dup = await post("/api/tasks", taskA);
    check("完全相同的任务被去重（409）", dup.status === 409, `status=${dup.status}`);

    const other = {
      ...taskA,
      targets: [taskA.targets[0], { kind: "user", id: "c_bot", username: "c_bot" }],
    };
    const second = await post("/api/tasks", other);
    check("附加目标不同 → 不算重复，能建第二个", second.status === 200 && second.task.id !== task.id, `status=${second.status}`);

    // ---------- 输入边界 ----------
    const emptyTarget = await post("/api/tasks", {
      ...taskA,
      name: "空目标",
      target: { kind: "user", id: "" },
      targets: undefined,
    });
    check("空目标被拒（400，而不是建出来永远跑不了）", emptyTarget.status === 400, `status=${emptyTarget.status}`);

    const nullTask = await post("/api/tasks", null);
    check(
      "null 请求体建任务返回 400 而不是内部错误",
      nullTask.status === 400 && /对象|格式/.test(String(nullTask.error ?? "")),
      JSON.stringify({ status: nullTask.status, error: nullTask.error }),
    );
    const nullPatch = await request("PATCH", `/api/tasks/${task.id}`, null);
    check(
      "null 请求体修改任务返回 400 而不是内部错误",
      nullPatch.status === 400 && /对象|格式/.test(String(nullPatch.error ?? "")),
      JSON.stringify({ status: nullPatch.status, error: nullPatch.error }),
    );

    const badNumbers = await post("/api/tasks", {
      ...taskA,
      name: "非法数字",
      target: { kind: "user", id: "num_bot", username: "num_bot" },
      targets: undefined,
      timeoutSeconds: "abc",
      stepDelaySeconds: "abc",
      deleteAfterSeconds: "abc",
      schedule: { kind: "daily", time: "09:30", jitterSeconds: "abc" },
    });
    check(
      "非法数字回落到默认值",
      badNumbers.status === 200 &&
        badNumbers.task?.timeoutSeconds === 30 &&
        badNumbers.task?.stepDelaySeconds === 3 &&
        badNumbers.task?.deleteAfterSeconds === 0,
      JSON.stringify({ status: badNumbers.status, task: badNumbers.task }),
    );
    if (badNumbers.task?.id) await request("DELETE", `/api/tasks/${badNumbers.task.id}`);

    // ---------- 编辑不丢字段 ----------
    const patched = await request("PATCH", `/api/tasks/${task.id}`, { enabled: false });
    check(
      "只改 enabled 不会丢目标/步骤",
      patched.task?.enabled === false && patched.task?.targets?.length === 2 && patched.task?.steps?.[0]?.text === "签到",
      JSON.stringify({ enabled: patched.task?.enabled, targets: patched.task?.targets?.length }),
    );
    await request("PATCH", `/api/tasks/${task.id}`, { enabled: true });

    // 清空附加目标：前端发送 targets: []
    const clearable = await post("/api/tasks", { ...taskA, name: "清空附加目标" });
    const clearedTargets = await request("PATCH", `/api/tasks/${clearable.task.id}`, { targets: [] });
    check(
      "把 targets 传空数组能删掉附加目标",
      clearedTargets.task?.targets === undefined && clearedTargets.task?.target?.username === "a_bot",
      JSON.stringify(clearedTargets.task?.targets),
    );
    await request("DELETE", `/api/tasks/${clearable.task.id}`);

    // ---------- 自动重试字段 ----------
    const retryOn = await post("/api/tasks", { ...taskA, name: "自动重试", autoRetry: true });
    check(
      "创建任务带 autoRetry 能保存并映射为重试策略",
      retryOn.status === 200 &&
        retryOn.task?.autoRetry === true &&
        retryOn.task?.retryPolicy?.maxAttempts === 2 &&
        retryOn.task?.retryPolicy?.backoffMinutes?.[0] === 0 &&
        retryOn.task?.retryPolicy?.retryOn?.[0] === "any" &&
        retryOn.task?.retryPolicy?.allowSideEffectRetry === true &&
        retryOn.task?.retryPolicySource === undefined,
      JSON.stringify({ status: retryOn.status, autoRetry: retryOn.task?.autoRetry, retryPolicy: retryOn.task?.retryPolicy }),
    );
    const retryPatched = await request("PATCH", `/api/tasks/${retryOn.task.id}`, { enabled: false });
    check("只改 enabled 不会丢 autoRetry", retryPatched.task?.autoRetry === true);
    const retryOff = await request("PATCH", `/api/tasks/${retryOn.task.id}`, { autoRetry: false });
    check(
      "autoRetry 可以关掉并清掉映射的重试策略",
      retryOff.task?.autoRetry === false && retryOff.task?.retryPolicy === undefined,
      JSON.stringify({ autoRetry: retryOff.task?.autoRetry, retryPolicy: retryOff.task?.retryPolicy }),
    );
    await request("DELETE", `/api/tasks/${retryOn.task.id}`);
    const explicitRetry = await post("/api/tasks", {
      ...taskA,
      name: "显式重试策略",
      target: { kind: "user", id: "explicit_retry_bot", username: "explicit_retry_bot" },
      targets: undefined,
      retryPolicy: { maxAttempts: 3, backoffMinutes: [5], retryOn: ["timeout"] },
    });
    const explicitPatched = await request("PATCH", `/api/tasks/${explicitRetry.task.id}`, { autoRetry: false });
    check(
      "显式 retryPolicy 不会被 PATCH autoRetry:false 误删",
      explicitPatched.task?.retryPolicy?.maxAttempts === 3 &&
        explicitPatched.task?.retryPolicy?.allowSideEffectRetry === false,
      JSON.stringify({ task: explicitPatched.task?.retryPolicy }),
    );
    await request("DELETE", `/api/tasks/${explicitRetry.task.id}`);

    // ---------- 条件分支与智能重试字段 ----------
    const taskColumns = queryDoSqlite("PRAGMA table_info(tasks)").map((row) => row.name);
    check(
      "tasks 表具备重试独立列",
      ["retry_policy", "retry_at", "retry_attempt", "retry_day", "retry_count_day"].every((name) =>
        taskColumns.includes(name),
      ),
      JSON.stringify(taskColumns),
    );
    const branchTask = await post("/api/tasks", {
      ...taskA,
      name: "条件重试任务",
      target: { kind: "user", id: "branch_bot", username: "branch_bot" },
      targets: undefined,
      steps: [
        { type: "text", text: "签到" },
        { type: "branch", when: { contains: "已签到" }, then: { action: "stop-ok" } },
      ],
      retryPolicy: { maxAttempts: 3, backoffMinutes: [5, 15, 45], retryOn: ["timeout", "no-reply", "busy"] },
    });
    check(
      "创建带条件步骤与重试策略的任务并落库 retry_policy 列",
      branchTask.status === 200 &&
        branchTask.task?.steps?.[1]?.type === "branch" &&
        branchTask.task?.steps?.[1]?.when?.contains === "已签到" &&
        branchTask.task?.retryPolicy?.maxAttempts === 3 &&
        String(
          queryDoSqlite("SELECT retry_policy, retry_at FROM tasks WHERE id = ?", branchTask.task?.id)[0]
            ?.retry_policy ?? "",
        ).includes("maxAttempts"),
      JSON.stringify({ status: branchTask.status, steps: branchTask.task?.steps, retryPolicy: branchTask.task?.retryPolicy }),
    );
    const branchCommand = await get(`/api/tasks/${branchTask.task.id}/command`);
    check(
      "条件与重试策略可导出为指令",
      String(branchCommand.command || "").includes("if:contains=已签到 stop-ok") &&
        String(branchCommand.command || "").includes("#retry:3@5,15,45:timeout,no-reply,busy"),
      JSON.stringify(branchCommand.command),
    );
    const branchParsed = await post("/api/trigger/parse", { text: branchCommand.command });
    check(
      "条件与重试指令解析回等价任务",
      branchParsed.ok === true &&
        branchParsed.task?.steps?.[1]?.type === "branch" &&
        branchParsed.task?.steps?.[1]?.when?.contains === "已签到" &&
        branchParsed.task?.retryPolicy?.maxAttempts === 3 &&
        JSON.stringify(branchParsed.task?.retryPolicy?.retryOn) === JSON.stringify(["timeout", "no-reply", "busy"]),
      JSON.stringify({ steps: branchParsed.task?.steps, retryPolicy: branchParsed.task?.retryPolicy }),
    );
    const branchExport = await get("/api/tasks/export");
    const exportedBranch = (branchExport.tasks || []).find((item) => item.name === "条件重试任务");
    check(
      "导出保留条件步骤与重试策略",
      exportedBranch?.steps?.[1]?.type === "branch" && exportedBranch?.retryPolicy?.maxAttempts === 3,
      JSON.stringify(exportedBranch),
    );
    const badBranch = await post("/api/tasks", {
      ...taskA,
      name: "病态条件正则",
      target: { kind: "user", id: "bad_branch_bot", username: "bad_branch_bot" },
      targets: undefined,
      steps: [{ type: "branch", when: { regex: "(a+)+" }, then: { action: "stop-ok" } }],
    });
    check("病态条件正则保存被拒（400）", badBranch.status === 400, `status=${badBranch.status}`);
    const tooManyBranches = await post("/api/tasks", {
      ...taskA,
      name: "条件过多",
      target: { kind: "user", id: "many_branch_bot", username: "many_branch_bot" },
      targets: undefined,
      steps: Array.from({ length: 6 }, () => ({
        type: "branch",
        when: { contains: "a" },
        then: { action: "stop-ok" },
      })),
    });
    check("超过 5 个条件步骤保存被拒（400）", tooManyBranches.status === 400, `status=${tooManyBranches.status}`);
    await request("DELETE", `/api/tasks/${branchTask.task.id}`);

    // ---------- 实时执行日志 ----------
    await post(`/api/tasks/${task.id}/run`, {});
    const live = await get(`/api/tasks/${task.id}/live`);
    check(
      "手动执行后能读到实时状态与步骤事件",
      live.running === false && live.ok === false && Array.isArray(live.events) && live.events.length > 0,
      JSON.stringify({ running: live.running, ok: live.ok, events: live.events?.length }),
    );

    // ---------- 指令往返 ----------
    const command = await get(`/api/tasks/${task.id}/command`);
    check("任务可导出为指令", typeof command.command === "string" && command.command.includes("到:@a_bot|@b_bot"), command.command);
    const parsed = await post("/api/trigger/parse", { text: command.command });
    check(
      "指令解析回等价任务",
      parsed.ok === true && parsed.task?.targets?.length === 2 && parsed.task?.steps?.[0]?.text === "签到",
      JSON.stringify(parsed.task?.steps),
    );

    // ---------- 回复数据提取与指标 ----------
    const extractTest = await post("/api/extract/test", {
      pattern: "当前积分[：:]\\s*(-?[\\d,]+(?:\\.\\d+)?)",
      kind: "number",
      input: "签到成功\n当前积分：-1,234.5",
    });
    check(
      "提取试算：千分位/小数/负数解析正确且 no-store",
      extractTest.matched === true &&
        extractTest.valueNum === -1234.5 &&
        extractTest.headers.get("cache-control") === "no-store",
      JSON.stringify({ matched: extractTest.matched, valueNum: extractTest.valueNum }),
    );
    const extractBad = await post("/api/extract/test", {
      pattern: "(a+)+",
      kind: "number",
      input: "aaaa",
    });
    check("提取试算：病态正则被拒（400）", extractBad.status === 400, `status=${extractBad.status}`);
    const extractNull = await post("/api/extract/test", null);
    check(
      "提取试算：JSON null 返回 400 而不是 500",
      extractNull.status === 400 && /对象/.test(String(extractNull.error ?? "")),
      JSON.stringify({ status: extractNull.status, error: extractNull.error }),
    );
    const extractNoGroup = await post("/api/extract/test", {
      pattern: "当前积分\\d+",
      kind: "number",
      input: "当前积分 10",
    });
    check(
      "提取试算：缺少捕获组 1 被拒（400）",
      extractNoGroup.status === 400 && /捕获组/.test(String(extractNoGroup.error ?? "")),
      `status=${extractNoGroup.status}`,
    );
    const extractTruncated = await post("/api/extract/test", {
      pattern: "(\\d+)",
      kind: "number",
      input: "x".repeat(4010),
    });
    check(
      "提取试算：输入超过 4000 字符被截断",
      extractTruncated.status === 200 && extractTruncated.truncated === true && extractTruncated.matched === false,
      JSON.stringify({ status: extractTruncated.status, truncated: extractTruncated.truncated }),
    );

    const extractRules = [
      {
        id: "r_score",
        name: "积分",
        kind: "number",
        pattern: "当前积分[：:]\\s*([\\d,]+)",
        unit: "分",
        alert: { onChange: true, thresholdAbove: 1000, thresholdBelow: null, deltaAtLeast: 100 },
      },
    ];
    const extractTask = await post("/api/tasks", {
      ...taskA,
      name: "提取任务",
      target: { kind: "user", id: "extract_bot", username: "extract_bot" },
      targets: undefined,
      extractRules,
    });
    check(
      "创建带提取规则的任务并落库 extract_rules 列",
      extractTask.status === 200 &&
        extractTask.task?.extractRules?.[0]?.unit === "分" &&
        extractTask.task?.extractRules?.[0]?.alert?.thresholdAbove === 1000 &&
        String(
          queryDoSqlite("SELECT extract_rules FROM tasks WHERE id = ?", extractTask.task?.id)[0]?.extract_rules ?? "",
        ).includes("r_score"),
      JSON.stringify({ status: extractTask.status, rules: extractTask.task?.extractRules }),
    );
    const extractCommand = await get(`/api/tasks/${extractTask.task.id}/command`);
    check(
      "提取规则指令含预设简写且带附属配置提示",
      String(extractCommand.command || "").includes("#extract:积分") &&
        String(extractCommand.hint || "").includes("附属配置"),
      JSON.stringify({ command: extractCommand.command, hint: extractCommand.hint }),
    );
    const extractExport = await get("/api/tasks/export");
    const exportedExtract = (extractExport.tasks || []).find((item) => item.name === "提取任务");
    check(
      "导出保留提取规则的单位与告警配置",
      exportedExtract?.extractRules?.[0]?.unit === "分" &&
        exportedExtract?.extractRules?.[0]?.alert?.deltaAtLeast === 100,
      JSON.stringify(exportedExtract?.extractRules),
    );
    const dupRuleTask = await post("/api/tasks", {
      ...taskA,
      name: "重复提取规则",
      target: { kind: "user", id: "extract_dup_bot", username: "extract_dup_bot" },
      targets: undefined,
      extractRules: [
        { name: "积分", kind: "number", pattern: "(\\d+)" },
        { name: "积分", kind: "number", pattern: "(\\d+)" },
      ],
    });
    check("重复提取规则名称被拒（400）", dupRuleTask.status === 400, `status=${dupRuleTask.status}`);
    const unsafeRuleTask = await post("/api/tasks", {
      ...taskA,
      name: "病态正则任务",
      target: { kind: "user", id: "extract_bad_bot", username: "extract_bad_bot" },
      targets: undefined,
      extractRules: [{ name: "坏", kind: "number", pattern: "(a+)+" }],
    });
    check("病态提取正则保存被拒（400）", unsafeRuleTask.status === 400, `status=${unsafeRuleTask.status}`);
    const noGroupRuleTask = await post("/api/tasks", {
      ...taskA,
      name: "无捕获组任务",
      target: { kind: "user", id: "extract_nogroup_bot", username: "extract_nogroup_bot" },
      targets: undefined,
      extractRules: [{ name: "无组", kind: "number", pattern: "当前积分\\d+" }],
    });
    check("缺少捕获组的提取规则保存被拒（400）", noGroupRuleTask.status === 400, `status=${noGroupRuleTask.status}`);
    const badThresholdTask = await post("/api/tasks", {
      ...taskA,
      name: "阈值关系错误",
      target: { kind: "user", id: "extract_threshold_bot", username: "extract_threshold_bot" },
      targets: undefined,
      extractRules: [
        {
          name: "积分",
          kind: "number",
          pattern: "(\\d+)",
          alert: { onChange: false, thresholdAbove: 100, thresholdBelow: 100, deltaAtLeast: null },
        },
      ],
    });
    check(
      "阈值上下限关系错误保存被拒（400）",
      badThresholdTask.status === 400 && /thresholdBelow/.test(String(badThresholdTask.error ?? "")),
      JSON.stringify({ status: badThresholdTask.status, error: badThresholdTask.error }),
    );

    const metricsEmpty = await get(`/api/metrics?taskId=${extractTask.task.id}&days=30`);
    check(
      "指标接口按任务返回分组与 no-store",
      Array.isArray(metricsEmpty.groups) &&
        metricsEmpty.groups.length === 0 &&
        metricsEmpty.headers.get("cache-control") === "no-store",
      JSON.stringify({ status: metricsEmpty.status, groups: metricsEmpty.groups }),
    );
    const overviewMetrics = await get("/api/metrics/overview");
    check(
      "指标概览接口返回 cards 且 no-store",
      Array.isArray(overviewMetrics.cards) && overviewMetrics.headers.get("cache-control") === "no-store",
    );
    const metricsTable = queryDoSqlite(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'metrics'",
    )[0];
    check("metrics 表已创建", metricsTable?.name === "metrics");
    const presetParse = await post("/api/trigger/parse", { text: "tg 9.30 签到 @a_bot #extract:积分" });
    check(
      "触发语法解析 #extract 预设",
      presetParse.ok === true && presetParse.task?.extractRules?.[0]?.name === "积分",
      JSON.stringify(presetParse.task?.extractRules),
    );
    // 任务删除级联：写入指标与告警节流 key 后删除任务，行数归零
    const metricInserted = writeDoSqlite(
      "INSERT INTO metrics (task_id, target_key, rule_id, rule_name, value_num, value_text, raw, at, log_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      extractTask.task.id,
      "extract_bot#",
      "r_score",
      "积分",
      321,
      null,
      "321",
      Date.now(),
      null,
    );
    const alertKey = `notify:metric_alert:task:${extractTask.task.id}:rule:r_score:at`;
    const alertKeyInserted = writeDoSqlite("INSERT INTO kv (key, value) VALUES (?, ?)", alertKey, String(Date.now()));
    const metricCountBefore = queryDoSqlite(
      "SELECT COUNT(*) AS n FROM metrics WHERE task_id = ?",
      extractTask.task.id,
    )[0];
    check(
      "测试指标与告警节流 key 已写入",
      metricInserted && alertKeyInserted && Number(metricCountBefore?.n ?? 0) === 1,
      JSON.stringify({ metricInserted, alertKeyInserted, metricCountBefore }),
    );
    await request("DELETE", `/api/tasks/${extractTask.task.id}`);

    // 400 天保留期清理：无到期任务/空闲状态下 tick 也要在预算内循环删完 201+ 行积压
    const cleanupTask = await post("/api/tasks", {
      ...taskA,
      name: "指标清理测试",
      enabled: false,
      target: { kind: "user", id: "cleanup_bot", username: "cleanup_bot" },
      targets: undefined,
      extractRules: [{ name: "清理", kind: "number", pattern: "(\\d+)" }],
    });
    const cleanupId = cleanupTask.task?.id;
    const expiredAt = Date.now() - 401 * 86_400_000;
    const bulkInserted = writeDoSqliteMany(
      "INSERT INTO metrics (task_id, target_key, rule_id, rule_name, value_num, value_text, raw, at, log_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      Array.from({ length: 450 }, () => [cleanupId, "cleanup_bot#", "r_clean", "清理", 1, null, "1", expiredAt, null]),
    );
    const freshInserted = writeDoSqlite(
      "INSERT INTO metrics (task_id, target_key, rule_id, rule_name, value_num, value_text, raw, at, log_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      cleanupId,
      "cleanup_bot#",
      "r_clean",
      "清理",
      2,
      null,
      "2",
      Date.now(),
      null,
    );
    await post("/api/tick", {});
    const expiredLeft = queryDoSqlite(
      "SELECT COUNT(*) AS n FROM metrics WHERE task_id = ? AND at < ?",
      cleanupId,
      Date.now() - 400 * 86_400_000,
    )[0];
    const freshLeft = queryDoSqlite(
      "SELECT COUNT(*) AS n FROM metrics WHERE task_id = ? AND at > ?",
      cleanupId,
      Date.now() - 400 * 86_400_000,
    )[0];
    check(
      "空闲 tick 循环清理 201+ 行过期指标且保留未过期数据",
      bulkInserted &&
        freshInserted &&
        Number(expiredLeft?.n ?? -1) === 0 &&
        Number(freshLeft?.n ?? -1) === 1,
      JSON.stringify({ bulkInserted, freshInserted, expiredLeft, freshLeft }),
    );
    if (cleanupId) await request("DELETE", `/api/tasks/${cleanupId}`);

    const metricCountAfter = queryDoSqlite(
      "SELECT COUNT(*) AS n FROM metrics WHERE task_id = ?",
      extractTask.task.id,
    )[0];
    const alertKeyAfter = queryDoSqlite("SELECT COUNT(*) AS n FROM kv WHERE key = ?", alertKey)[0];
    check(
      "删除任务级联删除指标与告警节流 key",
      Number(metricCountAfter?.n ?? -1) === 0 && Number(alertKeyAfter?.n ?? -1) === 0,
      JSON.stringify({ metricCountAfter, alertKeyAfter }),
    );

    // ---------- 分组重命名 ----------
    const groupA = { ...taskA, name: "分组样本-甲", group: "甲组" };
    const groupB = { ...taskA, name: "分组样本-乙", group: "甲组" };
    const groupC = { ...taskA, name: "分组样本-丙" }; // 未分组
    const createdA = await post("/api/tasks", groupA);
    const createdB = await post("/api/tasks", groupB);
    const createdC = await post("/api/tasks", groupC);
    check(
      "分组字段能存下来",
      createdA.task?.group === "甲组" && createdC.task?.group === undefined,
      JSON.stringify({ a: createdA.task?.group, c: createdC.task?.group }),
    );

    const renamed = await post("/api/tasks/group-rename", { from: "甲组", to: "乙组" });
    check("一键重命名分组（返回改动数）", renamed.updated === 2, JSON.stringify(renamed));
    const afterRename = await get("/api/state");
    const moved = afterRename.tasks.filter((item) => item.group === "乙组").length;
    check("该分组下所有任务都改了名", moved === 2, `乙组有 ${moved} 个`);
    check("别的分组不受影响", afterRename.tasks.find((t) => t.id === createdC.task.id)?.group === undefined);

    const ungroupedRename = await post("/api/tasks/group-rename", { from: "", to: "已归类" });
    check(
      "「未分组」也能重命名（把未分组任务归到新组）",
      ungroupedRename.updated >= 1,
      JSON.stringify(ungroupedRename),
    );
    const emptyName = await post("/api/tasks/group-rename", { from: "乙组", to: "  " });
    check("新分组名为空被拒（400）", emptyName.status === 400, `status=${emptyName.status}`);

    // 按分组导出
    const exportGroup = await get(`/api/tasks/export?group=${encodeURIComponent("乙组")}`);
    check(
      "导出可以按分组过滤",
      exportGroup.tasks.length === 2 && exportGroup.tasks.every((item) => item.group === "乙组"),
      JSON.stringify({ n: exportGroup.tasks.length }),
    );
    const exportUngrouped = await get("/api/tasks/export?group=__ungrouped");
    check(
      "导出未分组",
      exportUngrouped.tasks.every((item) => !item.group),
      JSON.stringify({ n: exportUngrouped.tasks.length }),
    );

    // 清理这几个测试任务
    for (const item of [createdA, createdB, createdC]) {
      if (item.task?.id) await request("DELETE", `/api/tasks/${item.task.id}`);
    }

    // ---------- 按分组的批量操作 ----------
    const scopedTask = {
      ...taskA,
      name: "分组执行样本",
      group: "执行组",
    };
    const scopedCreated = await post("/api/tasks", scopedTask);
    const otherTask = await post("/api/tasks", { ...taskA, name: "不在执行组", group: "别的组" });
    const runScoped = await post(`/api/tasks/run-all?offset=0&limit=5&group=${encodeURIComponent("执行组")}`);
    check(
      "执行全部可以只跑指定分组",
      runScoped.processed === 1 && String(runScoped.logs?.[0]?.taskName ?? "").includes("分组执行样本"),
      JSON.stringify({ processed: runScoped.processed, names: (runScoped.logs || []).map((l) => l.taskName) }),
    );

    const importedIntoGroup = await post("/api/tasks/import", {
      group: "导入目标组",
      tasks: [{ ...taskA, name: "导入到分组-甲" }, { ...taskA, name: "导入到分组-乙", group: "保留原组" }],
    });
    check(
      "导入会把没分组的任务放进指定分组",
      importedIntoGroup.created === 2,
      JSON.stringify(importedIntoGroup),
    );
    const afterImport = await get("/api/state");
    const importedA = afterImport.tasks.find((item) => item.name === "导入到分组-甲");
    const importedB = afterImport.tasks.find((item) => item.name === "导入到分组-乙");
    check(
      "文件里没分组 → 用目标分组；自带分组 → 保持原样",
      importedA?.group === "导入目标组" && importedB?.group === "保留原组",
      JSON.stringify({ a: importedA?.group, b: importedB?.group }),
    );
    for (const item of [scopedCreated, otherTask]) {
      if (item.task?.id) await request("DELETE", `/api/tasks/${item.task.id}`);
    }
    for (const item of [importedA, importedB]) {
      if (item?.id) await request("DELETE", `/api/tasks/${item.id}`);
    }

    // ---------- 导出 / 导入 ----------
    const exported = await get("/api/tasks/export");
    check("导出包含全部任务且不含运行态字段", exported.tasks.length >= 2 && !("id" in exported.tasks[0]) && !("nextRunAt" in exported.tasks[0]));
    const imported = await post("/api/tasks/import", { tasks: exported.tasks });
    const exportedWithRules = exported.tasks.filter((item) => Object.prototype.hasOwnProperty.call(item, "extractRules")).length;
    check(
      "原样导入：带提取规则的重复任务更新，其余跳过",
      imported.created === 0 &&
        imported.updated === exportedWithRules &&
        imported.updatedIds?.length === exportedWithRules &&
        imported.skipped.length === exported.tasks.length - exportedWithRules,
      JSON.stringify({ updated: imported.updated, skipped: imported.skipped?.length, exportedWithRules }),
    );

    // ---------- 设置 / 模板 ----------
    const saved = await post("/api/settings", { templates: [{ id: "t1", name: "集成模板", command: "tg 09:30 @a_bot 签到" }] });
    check("自定义模板写入设置", saved.settings?.templates?.[0]?.name === "集成模板");
    const state2 = await get("/api/state");
    check("模板在 /api/state 里可见", state2.settings?.templates?.length === 1);

    // ---------- 任务模板库 ----------
    const myTemplatesAfterLegacy = await get("/api/templates");
    check(
      "旧 settings.templates 写入后迁移到 templates 表（source=mine）",
      myTemplatesAfterLegacy.status === 200 &&
        myTemplatesAfterLegacy.templates?.some((item) => item.id === "t1" && item.source === "mine") &&
        myTemplatesAfterLegacy.headers.get("cache-control") === "no-store",
      JSON.stringify(myTemplatesAfterLegacy.templates?.[0] || null),
    );
    const badTemplatesPatch = await post("/api/settings", { templates: null });
    check("settings.templates 非数组返回 400", badTemplatesPatch.status === 400, `status=${badTemplatesPatch.status}`);
    const overwriteLegacy = await post("/api/settings", {
      templates: [{ id: "t1", name: "改坏", command: "tg 09:30 @a_bot 改坏" }],
    });
    const t1AfterOverwrite = await get("/api/templates/t1");
    check(
      "settings.templates 同 ID 写入保留现有模板完整包",
      overwriteLegacy.status === 200 && t1AfterOverwrite.template?.name === "集成模板",
      JSON.stringify({ status: overwriteLegacy.status, name: t1AfterOverwrite.template?.name }),
    );
    const catalogRes = await get("/api/templates/catalog");
    check(
      "内置模板目录返回 10–20 个且全部只读",
      catalogRes.status === 200 &&
        catalogRes.headers.get("cache-control") === "no-store" &&
        catalogRes.templates?.length >= 10 &&
        catalogRes.templates?.length <= 20 &&
        catalogRes.templates.every((item) => item.source === "builtin") &&
        !JSON.stringify(catalogRes.templates).includes("accessHash"),
      `count=${catalogRes.templates?.length}`,
    );
    const mineTemplatesForStats = await get("/api/templates");
    const stateTemplateStats = await get("/api/state");
    check(
      "state.stats 模板总数与内置/我的拆分等于模板库",
      stateTemplateStats.stats?.totalTemplates ===
        catalogRes.templates.length + mineTemplatesForStats.templates.length &&
        stateTemplateStats.stats?.builtinTemplates === catalogRes.templates.length &&
        stateTemplateStats.stats?.myTemplates === mineTemplatesForStats.templates.length,
      JSON.stringify({
        stats: stateTemplateStats.stats,
        builtin: catalogRes.templates.length,
        mine: mineTemplatesForStats.templates.length,
      }),
    );
    const appliedDefault = await post("/api/templates/apply", {
      id: "generic-daily-checkin",
      source: "builtin",
    });
    check(
      "套用内置模板：变量默认值替换并返回任务草稿",
      appliedDefault.status === 200 &&
        appliedDefault.task?.schedule?.time === "09:30" &&
        appliedDefault.task?.steps?.[0]?.text === "签到" &&
        appliedDefault.task?.target?.username === "example_bot" &&
        appliedDefault.headers.get("cache-control") === "no-store",
      JSON.stringify(appliedDefault.task || appliedDefault),
    );
    const appliedOverride = await post("/api/templates/apply", {
      id: "generic-daily-checkin",
      source: "builtin",
      variables: { time: "10:15", message: "打卡" },
    });
    check(
      "套用内置模板可覆盖变量",
      appliedOverride.status === 200 &&
        appliedOverride.task?.schedule?.time === "10:15" &&
        appliedOverride.task?.steps?.[0]?.text === "打卡",
      JSON.stringify(appliedOverride.task || appliedOverride),
    );
    const copyRes = await post("/api/templates/copy", { id: "generic-daily-checkin" });
    check(
      "内置模板可复制为我的模板",
      copyRes.status === 200 &&
        copyRes.template?.source === "mine" &&
        copyRes.template?.id !== "generic-daily-checkin",
      JSON.stringify(copyRes.template?.id),
    );
    const builtinDelete = await request("DELETE", "/api/templates/generic-daily-checkin");
    check("内置模板不可删除（只读）", builtinDelete.status === 400, `status=${builtinDelete.status}`);

    const taskForTemplate = await post("/api/tasks", {
      ...taskA,
      name: "集成-模板来源",
      threadId: 15,
      target: { kind: "user", id: "a_bot", username: "a_bot", accessHash: "secret-template-hash", threadId: 12 },
      targets: [],
      steps: [{ type: "text", text: "签到 #kw:签到成功" }],
      successKeywords: ["签到成功"],
    });
    const fromTask = await post("/api/templates/from-task", { taskId: taskForTemplate.task?.id });
    const fromTaskJson = JSON.stringify(fromTask.template || {});
    check(
      "从任务生成模板：保留 @username、剥离 accessHash 与运行态字段、话题取 target.threadId",
      fromTask.status === 200 &&
        fromTask.template?.task?.targetHint === "@a_bot" &&
        fromTask.template?.task?.threadId === 12 &&
        fromTask.template?.schema === "cf-tg-checkin/template@1" &&
        !fromTaskJson.includes("secret-template-hash") &&
        !fromTaskJson.includes("accessHash") &&
        !fromTaskJson.includes("lastDetail") &&
        !fromTaskJson.includes("nextRunAt"),
      fromTaskJson.slice(0, 200),
    );
    if (taskForTemplate.task?.id) await request("DELETE", `/api/tasks/${taskForTemplate.task.id}`);

    const customTemplate = {
      schema: "cf-tg-checkin/template@1",
      id: "integration-custom",
      name: "集成自定义模板",
      description: "需要填目标变量",
      author: "example",
      version: "1.0.0",
      minAppVersion: "0.24.0",
      category: "测试",
      tags: ["集成"],
      variables: [{ key: "target", label: "目标", default: "@example_bot" }],
      task: {
        name: "集成模板任务",
        targetHint: "{{target}}",
        schedule: { kind: "daily", time: "08:30" },
        steps: [{ type: "text", text: "签到" }],
        successKeywords: ["签到成功"],
      },
    };
    const maliciousTemplate = {
      ...customTemplate,
      id: "integration-evil",
      name: "恶意模板",
      script: "alert(1)",
    };
    const previewRes = await post("/api/templates/import", {
      text: JSON.stringify([customTemplate, maliciousTemplate]),
    });
    check(
      "导入预览：逐条报告合法与非法条目（含脚本字段被拒）且不落库",
      previewRes.status === 200 &&
        previewRes.validCount === 1 &&
        previewRes.invalidCount === 1 &&
        previewRes.items?.find((item) => item.index === 1)?.error?.includes("script") &&
        previewRes.headers.get("cache-control") === "no-store",
      JSON.stringify({ valid: previewRes.validCount, invalid: previewRes.invalidCount }),
    );
    const importConfirm = await post("/api/templates", { templates: [customTemplate] });
    check(
      "确认导入后写入我的模板（source=import）",
      importConfirm.status === 200 &&
        importConfirm.created?.some((item) => item.id === "integration-custom") &&
        importConfirm.templates?.some(
          (item) => item.id === "integration-custom" && item.source === "import",
        ),
      JSON.stringify(importConfirm.created),
    );
    const applyMissingTarget = await post("/api/templates/apply", {
      id: "integration-custom",
      variables: { target: "" },
    });
    check(
      "有默认值的变量留空时回落默认值",
      applyMissingTarget.status === 200 && applyMissingTarget.task?.target?.username === "example_bot",
      JSON.stringify(applyMissingTarget.task?.target),
    );
    const applyCustom = await post("/api/templates/apply", {
      id: "integration-custom",
      variables: { target: "@other_bot" },
    });
    check(
      "导入的模板可套用（变量替换到目标提示）",
      applyCustom.status === 200 && applyCustom.task?.target?.username === "other_bot",
      JSON.stringify(applyCustom.task?.target),
    );
    const requiredTemplate = {
      ...customTemplate,
      id: "integration-required",
      name: "必填变量模板",
      variables: [{ key: "message", label: "必填内容" }],
      task: {
        ...customTemplate.task,
        targetHint: "@example_bot",
        steps: [{ type: "text", text: "{{message}}" }],
      },
    };
    const requiredConfirm = await post("/api/templates", { text: JSON.stringify(requiredTemplate) });
    check(
      "确认接口接收原始 JSON 文本并落库",
      requiredConfirm.status === 200 &&
        requiredConfirm.created?.some((item) => item.id === "integration-required"),
      JSON.stringify(requiredConfirm.created),
    );
    const requiredMissing = await post("/api/templates/apply", {
      id: "integration-required",
      variables: { message: "   " },
    });
    check(
      "无默认值的必填变量拒绝空串/纯空白",
      requiredMissing.status === 400 && /缺少模板变量/.test(String(requiredMissing.error ?? "")),
      JSON.stringify({ status: requiredMissing.status, error: requiredMissing.error }),
    );
    const requiredOk = await post("/api/templates/apply", {
      id: "integration-required",
      variables: { message: "打卡" },
    });
    check(
      "必填变量填写后可套用",
      requiredOk.status === 200 && requiredOk.task?.steps?.[0]?.text === "打卡",
      JSON.stringify(requiredOk.task?.steps),
    );
    const importTooBig = await post("/api/templates/import", {
      text: JSON.stringify({ ...customTemplate, description: "x".repeat(70 * 1024) }),
    });
    check("导入内容超过 64 KB 返回 413", importTooBig.status === 413, `status=${importTooBig.status}`);
    const deleteImported = await request("DELETE", "/api/templates/integration-custom");
    check("可删除我的模板", deleteImported.status === 200 && deleteImported.ok === true);
    await request("DELETE", "/api/templates/integration-required");
    const deleteCopied = await request("DELETE", `/api/templates/${copyRes.template?.id}`);
    check("可删除复制的模板", deleteCopied.status === 200, `status=${deleteCopied.status}`);

    // 50 个模板合计约 61 KB：预览成功，用原始文本确认不能被规范化膨胀触发 413
    const existingBeforeBulk = await get("/api/templates");
    for (const item of existingBeforeBulk.templates || []) {
      await request("DELETE", `/api/templates/${item.id}`);
    }
    const bulkTemplates = Array.from({ length: 50 }, (_, index) => ({
      schema: "cf-tg-checkin/template@1",
      id: `it-bulk-${index}`,
      name: `批量模板 ${index}`,
      description: `批量导入 ${index} ` + "x".repeat(260),
      author: "example",
      version: "1.0.0",
      minAppVersion: "0.24.0",
      category: "测试",
      tags: [],
      variables: [],
      task: {
        name: `批量任务 ${index}`,
        targetHint: "@example_bot",
        schedule: { kind: "daily", time: "09:30" },
        steps: [{ type: "text", text: `签到 ${index} ` + "y".repeat(460) }],
        successKeywords: [`成功${index}` + "a".repeat(50), `完成${index}` + "b".repeat(50)],
      },
    }));
    const bulkText = JSON.stringify(bulkTemplates);
    const bulkBytes = new TextEncoder().encode(bulkText).byteLength;
    const bulkPreview = await post("/api/templates/import", { text: bulkText });
    check(
      "50 个模板约 61 KB 预览全部通过",
      bulkBytes > 60 * 1024 &&
        bulkBytes <= 64 * 1024 &&
        bulkPreview.status === 200 &&
        bulkPreview.validCount === 50 &&
        bulkPreview.invalidCount === 0,
      `bytes=${bulkBytes} valid=${bulkPreview.validCount} invalid=${bulkPreview.invalidCount} status=${bulkPreview.status}`,
    );
    const bulkConfirm = await post("/api/templates", { text: bulkText });
    check(
      "按原始文本确认导入 50 个模板成功（不因规范化膨胀 413）",
      bulkConfirm.status === 200 && bulkConfirm.created?.length === 50,
      JSON.stringify({
        status: bulkConfirm.status,
        created: bulkConfirm.created?.length,
        skipped: bulkConfirm.skipped?.length,
        error: bulkConfirm.error,
      }),
    );
    const afterBulkTemplates = await get("/api/templates");
    check("批量导入后我的模板为 50 个", afterBulkTemplates.templates?.length === 50, `got ${afterBulkTemplates.templates?.length}`);
    for (const item of afterBulkTemplates.templates || []) {
      await request("DELETE", `/api/templates/${item.id}`);
    }
    const normalizedBatch = (bulkPreview.items || []).map((item) => item.template).filter(Boolean);
    const normalizedBatchBytes = new TextEncoder().encode(JSON.stringify({ templates: normalizedBatch })).byteLength;
    const normalizedConfirm = await post("/api/templates", { templates: normalizedBatch });
    check(
      "按预览输出（规范化模板数组 >64 KB）批量确认也成功",
      normalizedBatchBytes > 64 * 1024 &&
        normalizedConfirm.status === 200 &&
        normalizedConfirm.created?.length === 50,
      JSON.stringify({
        bytes: normalizedBatchBytes,
        status: normalizedConfirm.status,
        created: normalizedConfirm.created?.length,
        error: normalizedConfirm.error,
      }),
    );
    const afterNormalized = await get("/api/templates");
    for (const item of afterNormalized.templates || []) {
      await request("DELETE", `/api/templates/${item.id}`);
    }

    const cleanupOff = await post("/api/settings", { cleanupPrevious: false });
    check("全局清理上次消息开关可关闭", cleanupOff.settings?.cleanupPrevious === false);
    const cleanupOn = await post("/api/settings", { cleanupPrevious: true });
    check("全局清理上次消息开关可恢复", cleanupOn.settings?.cleanupPrevious === true);

    const chatSwitch = await post("/api/settings", { controlChat: "@example_group" });
    const ownSelfAfterSwitch = storedKvValue("trigger:ownMsgs:self");
    const ownGroupAfterSwitch = storedKvValue("trigger:ownMsgs:@example_group");
    check(
      "切换控制会话会以空集合保留自身消息键（不退回旧首字符启发式）",
      chatSwitch.settings?.controlChat === "@example_group" &&
        ownSelfAfterSwitch === "[]" &&
        ownGroupAfterSwitch === "[]",
      JSON.stringify({ chat: chatSwitch.settings?.controlChat, ownSelfAfterSwitch, ownGroupAfterSwitch }),
    );
    await post("/api/settings", { controlChat: "self" });

    // ---------- Webhook 渠道 ----------
    const hookSaved = await post("/api/settings", {
      notifyWebhook: "https://oapi.dingtalk.com/robot/send?access_token=abc",
      notifyWebhookKind: "dingtalk",
      notifyWebhookSecret: "SECit123456",
    });
    check("Webhook 渠道可保存", hookSaved.settings?.notifyWebhookKind === "dingtalk", `got ${hookSaved.settings?.notifyWebhookKind}`);
    check(
      "Webhook 加签密钥不回传、只给已配置标记",
      hookSaved.settings?.notifyWebhookSecret === "" && hookSaved.settings?.notifyWebhookSecretConfigured === true,
    );
    const badKind = await post("/api/settings", { notifyWebhookKind: "hacker" });
    check("非法渠道被忽略（保留原值）", badKind.settings?.notifyWebhookKind === "dingtalk", `got ${badKind.settings?.notifyWebhookKind}`);
    // ---------- 固定渠道：只填 token ----------
    const tokenSaved = await post("/api/settings", {
      notifyWebhookKind: "dingtalk",
      notifyWebhookToken: "integration-token-1",
    });
    check(
      "只填 token 就按渠道生成固定地址（回显脱敏，只给已配置标记）",
      tokenSaved.settings?.notifyWebhookConfigured === true &&
        /^https:\/\/oapi\.dingtalk\.com\/robot\/send\?access_token=inte\*\*\*\*/.test(
          String(tokenSaved.settings?.notifyWebhook ?? ""),
        ),
      tokenSaved.settings?.notifyWebhook,
    );
    // 真实 token 接口永远不回传，只能从 DO 内嵌 SQLite 确认
    const storedAfterSave = storedSettings();
    check(
      "真实 token 确实写进了库里",
      String(storedAfterSave?.notifyWebhook ?? "").includes("access_token=integration-token-1"),
      String(storedAfterSave?.notifyWebhook ?? ""),
    );
    // 提交脱敏值，真实 token 保持不变
    await post("/api/settings", { notifyWebhookKind: "dingtalk", notifyWebhookToken: "inte****-1" });
    const storedAfterMasked = storedSettings();
    check(
      "带 **** 的脱敏 token 再次保存不会覆盖真实 token",
      String(storedAfterMasked?.notifyWebhook ?? "") ===
        "https://oapi.dingtalk.com/robot/send?access_token=integration-token-1",
      String(storedAfterMasked?.notifyWebhook ?? ""),
    );
    const fullUrlInToken = await post("/api/settings", {
      notifyWebhookKind: "wecom",
      notifyWebhookToken: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc-9",
    });
    check(
      "token 框里粘整条地址也能认（回显脱敏）",
      /^https:\/\/qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send\?key=abc-9$/.test(
        String(fullUrlInToken.settings?.notifyWebhook ?? ""),
      ) || fullUrlInToken.settings?.notifyWebhookConfigured === true,
      fullUrlInToken.settings?.notifyWebhook,
    );
    const cleared = await post("/api/settings", { clearNotifyWebhookSecret: true });
    check("可清除加签密钥", cleared.settings?.notifyWebhookSecretConfigured === false);

    // ---------- 通知类型 / 日报 ----------
    const stateNotify = await get("/api/state");
    check(
      "通知类型目录由服务端下发（14 种，含指标与监控）",
      Array.isArray(stateNotify.notifyCatalog) &&
        stateNotify.notifyCatalog.length === 14 &&
        stateNotify.notifyCatalog.some((item) => item.id === "metric_changed") &&
        stateNotify.notifyCatalog.some((item) => item.id === "metric_threshold") &&
        stateNotify.notifyCatalog.some((item) => item.id === "monitor_hit"),
      `got ${stateNotify.notifyCatalog?.length}`,
    );
    const picked = await post("/api/settings", { notifyEvents: ["run_failed", "daily_digest", "hack"], digestHour: 7 });
    check(
      "通知类型只保留认识的（hack 被丢弃）",
      JSON.stringify(picked.settings?.notifyEvents) === JSON.stringify(["run_failed", "daily_digest"]),
      JSON.stringify(picked.settings?.notifyEvents),
    );
    check("日报时间可保存", picked.settings?.digestHour === 7, `got ${picked.settings?.digestHour}`);
    const weekly = await post("/api/settings", { digestWeekday: 5, weeklyHour: 9 });
    check(
      "周报的星期/时间独立保存",
      weekly.settings?.digestWeekday === 5 && weekly.settings?.weeklyHour === 9,
      JSON.stringify({ day: weekly.settings?.digestWeekday, hour: weekly.settings?.weeklyHour }),
    );
    const badHour = await post("/api/settings", { digestHour: 99 });
    check("日报时间越界收敛到 23", badHour.settings?.digestHour === 23, `got ${badHour.settings?.digestHour}`);
    await post("/api/settings", { digestHour: 7 });

    // ---------- 通知测试 ----------
    // 先清空 webhook，保证这里是「未配置」分支（前面 Webhook 渠道那节配过地址）
    // 清空要用显式标记：notifyWebhook 留空现在表示"不修改"
    await post("/api/settings", { clearNotifyWebhook: true });
    const tested = await post("/api/notify/test", {});
    check(
      "通知测试返回两个通道的结果",
      tested.result && typeof tested.result.telegram?.ok === "boolean" && typeof tested.result.webhook?.ok === "boolean",
      JSON.stringify(tested.result),
    );
    check(
      "没配 Webhook 时明确说明（而不是静默成功）",
      tested.result?.webhook?.ok === false && /Webhook 地址/.test(String(tested.result?.webhook?.error ?? "")),
      JSON.stringify(tested.result?.webhook),
    );
    check(
      "未登录 Telegram 时说明原因（跳过而不是失败）",
      tested.result?.telegram?.ok === false && tested.result?.telegram?.skipped === true,
      JSON.stringify(tested.result?.telegram),
    );
    // overlay：用表单里的值测（指向本地未监听端口，快速失败且不碰外网）
    const overlayTest = await post("/api/notify/test", {
      notifyWebhook: "http://127.0.0.1:9/nowhere",
      notifyWebhookKind: "feishu",
    });
    check(
      "测试用表单里传的值（不用先保存）",
      overlayTest.result?.webhook?.kind === "feishu",
      JSON.stringify(overlayTest.result?.webhook),
    );
    check(
      "测试结果回显推送地址（token 打码）",
      /^https?:\/\/127\.0\.0\.1:9\/nowhere/.test(String(overlayTest.result?.webhook?.target ?? "")),
      String(overlayTest.result?.webhook?.target),
    );
    const tokenOverlay = await post("/api/notify/test", {
      notifyWebhookKind: "dingtalk",
      notifyWebhookToken: "integration-token-2",
    });
    check(
      "测试也支持只传 token（自动拼渠道地址）",
      String(tokenOverlay.result?.webhook?.target ?? "").startsWith(
        "https://oapi.dingtalk.com/robot/send?access_token=inte",
      ),
      String(tokenOverlay.result?.webhook?.target),
    );
    const stateAfterTest = await get("/api/state");
    check(
      "测试不会写入设置",
      stateAfterTest.settings?.notifyWebhookConfigured === false,
      `notifyWebhookConfigured=${stateAfterTest.settings?.notifyWebhookConfigured}`,
    );

    // ---------- 事件白名单 ----------
    const badEvent = await post("/api/events", { name: "hack" });
    check("未知事件被拒（400）", badEvent.status === 400, `status=${badEvent.status}`);
    const okEvent = await post("/api/events", { name: "failure_handled" });
    check("白名单事件被接受", okEvent.status === 200);
    const state3 = await get("/api/state");
    check("事件计数自增", state3.events.failureHandled >= 1, `got ${state3.events.failureHandled}`);

    // ---------- 日志 ----------
    const logsRes = await get("/api/logs?pageSize=5&sinceHours=24");
    check("/api/logs 分页字段完整", typeof logsRes.total === "number" && Array.isArray(logsRes.logs) && logsRes.pageSize === 5);

    // ---------- run-all 分批 ----------
    const batch = await post("/api/tasks/run-all?offset=0&limit=1");
    check(
      "run-all 分批返回 nextCursor/nextOffset/remaining",
      typeof batch.nextCursor === "number" &&
        batch.nextOffset === batch.nextCursor &&
        typeof batch.remaining === "number" &&
        batch.processed <= 1,
      JSON.stringify({ processed: batch.processed, remaining: batch.remaining, nextCursor: batch.nextCursor }),
    );
    const legacyOffset = await post("/api/tasks/run-all?offset=1&limit=1");
    check(
      "旧页面使用非零 offset 时要求刷新",
      legacyOffset.status === 400 && /刷新页面/.test(String(legacyOffset.error ?? "")),
      JSON.stringify({ status: legacyOffset.status, error: legacyOffset.error }),
    );
    const resumed = await post(`/api/tasks/run-all?after=${batch.nextCursor}&limit=1`);
    check(
      "run-all 可按 after>0 / nextCursor 续跑下一批",
      resumed.status === 200 &&
        resumed.processed === 1 &&
        resumed.nextCursor > batch.nextCursor &&
        resumed.logs?.[0]?.taskId !== batch.logs?.[0]?.taskId,
      JSON.stringify({
        first: { cursor: batch.nextCursor, taskId: batch.logs?.[0]?.taskId },
        resumed: { cursor: resumed.nextCursor, taskId: resumed.logs?.[0]?.taskId },
      }),
    );

    // ---------- 复制 / 批量修改 ----------
    const cloned = await post(`/api/tasks/${task.id}/clone`, {});
    check(
      "复制任务：名字加「副本」、默认停用、沿用分组",
      cloned.task?.id !== task.id && cloned.task?.name === `${task.name} 副本` && cloned.task?.enabled === false,
      JSON.stringify({ id: cloned.task?.id, name: cloned.task?.name, enabled: cloned.task?.enabled }),
    );

    const bulkEdited = await post("/api/tasks/batch-update", {
      ids: [cloned.task.id],
      group: "批量改组",
      enabled: true,
    });
    check("批量修改分组 + 启用", bulkEdited.updated === 1, JSON.stringify(bulkEdited));
    const afterBulkEdit = await get("/api/state");
    const editedTask = afterBulkEdit.tasks.find((item) => item.id === cloned.task.id);
    check(
      "批量修改生效",
      editedTask?.group === "批量改组" && editedTask?.enabled === true,
      JSON.stringify({ group: editedTask?.group, enabled: editedTask?.enabled }),
    );
    const emptyBulkEdit = await post("/api/tasks/batch-update", { ids: [] });
    check("批量修改空选择被拒（400）", emptyBulkEdit.status === 400, `status=${emptyBulkEdit.status}`);
    await request("DELETE", `/api/tasks/${cloned.task.id}`);

    // ---------- 批量删除 ----------
    const bulkA = await post("/api/tasks", { ...taskA, name: "批量删除-甲" });
    const bulkB = await post("/api/tasks", { ...taskA, name: "批量删除-乙" });
    const bulk = await post("/api/tasks/delete-batch", { ids: [bulkA.task.id, bulkB.task.id, 999999] });
    check("批量删除返回实际删除数（忽略不存在的 id）", bulk.deleted === 2, JSON.stringify(bulk));
    const afterBulk = await get("/api/state");
    check(
      "被删的任务不在列表里",
      !afterBulk.tasks.some((item) => item.id === bulkA.task.id || item.id === bulkB.task.id),
    );
    const emptyBulk = await post("/api/tasks/delete-batch", { ids: [] });
    check("空选择被拒（400）", emptyBulk.status === 400, `status=${emptyBulk.status}`);

    // ---------- 删除 ----------
    const liveBeforeDelete = storedKvValue(`live:${task.id}`);
    const del = await request("DELETE", `/api/tasks/${task.id}`);
    const liveAfterDelete = storedKvValue(`live:${task.id}`);
    check(
      "删除任务成功并清理 live 缓存",
      liveBeforeDelete !== null && del.status === 200 && liveAfterDelete === null,
      JSON.stringify({ status: del.status, liveBeforeDelete, liveAfterDelete }),
    );
    const state4 = await get("/api/state");
    check("删除后不再出现在列表里", !state4.tasks.some((item) => item.id === task.id));

    // ---------- 入站 Webhook 通道 ----------
    const hookChannelA = await post("/api/hooks", {
      name: "集成告警",
      target: {
        kind: "channel",
        id: "-1001234567890",
        title: "示例运维群",
        username: "example_group",
        accessHash: "secret-access-hash",
      },
      template: "🚨 {{title}}\n{{body}}\n{{url}}",
      ratePerMinute: 10,
      ratePerDay: 50,
    });
    const hookA = hookChannelA.channel;
    const hookAToken = String(hookChannelA.token || "");
    check(
      "创建 Webhook 通道并一次性返回 token",
      hookChannelA.status === 200 && /^ch_[0-9a-f]{16}$/.test(String(hookA?.id || "")) && hookAToken.length >= 40,
      `status=${hookChannelA.status}`,
    );
    const hookCreateJson = JSON.stringify(hookChannelA);
    check(
      "通道响应不含 accessHash / tokenHash / hmacSecret",
      !hookCreateJson.includes("accessHash") &&
        !hookCreateJson.includes("secret-access-hash") &&
        !hookCreateJson.includes("tokenHash") &&
        !hookCreateJson.includes('"hmacSecret"'),
      hookCreateJson.slice(0, 200),
    );
    const storedHook = queryDoSqlite("SELECT token_hash, hmac_secret FROM hook_channels WHERE id = ?", hookA.id)[0];
    check(
      "库里只存 token 的 SHA-256 哈希（不存明文）",
      !!storedHook && /^[0-9a-f]{64}$/.test(String(storedHook.token_hash)) && storedHook.token_hash !== hookAToken,
      JSON.stringify(storedHook),
    );

    const hookList = await get("/api/hooks");
    check(
      "通道列表返回脱敏目标与今日计数",
      hookList.status === 200 &&
        hookList.channels?.length === 1 &&
        hookList.channels[0].target?.accessHash === undefined &&
        hookList.channels[0].todayAccepted === 0,
      JSON.stringify(hookList.channels?.[0]),
    );
    const badHookName = await post("/api/hooks", {
      name: {},
      target: { kind: "user", id: "123", username: "example_bot" },
    });
    check(
      "创建通道非字符串 name 返回 400（不落成 [object Object]）",
      badHookName.status === 400,
      JSON.stringify({ status: badHookName.status, error: badHookName.error }),
    );
    const badHookTarget = await post("/api/hooks", {
      name: "坏目标",
      target: { kind: "user", id: { bad: true }, username: "example_bot" },
    });
    check(
      "创建通道非字符串 target.id 返回 400",
      badHookTarget.status === 400,
      JSON.stringify({ status: badHookTarget.status, error: badHookTarget.error }),
    );
    const badHookPatch = await request("PATCH", `/api/hooks/${hookA.id}`, { enabled: "false" });
    check(
      "PATCH 通道非布尔 enabled 返回 400",
      badHookPatch.status === 400,
      JSON.stringify({ status: badHookPatch.status, error: badHookPatch.error }),
    );
    const hookDetail = await get(`/api/hooks/${hookA.id}`);
    check(
      "通道详情返回最近投递列表",
      hookDetail.status === 200 && Array.isArray(hookDetail.deliveries) && hookDetail.deliveries.length === 0,
      `status=${hookDetail.status}`,
    );

    const hookPost = async (id, token, body, headers = {}) => {
      const res = await fetch(`${BASE}/api/hook/${id}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...headers,
        },
        body: body instanceof Uint8Array ? body : typeof body === "string" ? body : JSON.stringify(body),
      });
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = { raw: text.slice(0, 200) };
      }
      return { status: res.status, headers: res.headers, data };
    };

    let hookRes = await hookPost(hookA.id, "", { title: "无令牌", body: "x" });
    check("入站无令牌返回 401", hookRes.status === 401, `status=${hookRes.status}`);
    hookRes = await hookPost(hookA.id, "wrong-token", { title: "错令牌", body: "x" });
    check("入站错误令牌返回 401", hookRes.status === 401, `status=${hookRes.status}`);
    const workersDevHookExact = await requestWithHost(
      "it.workers.dev",
      "POST",
      `/api/hook/${hookA.id}`,
      { "content-type": "application/json", authorization: "Bearer wrong-token" },
      JSON.stringify({ body: "x" }),
    );
    check(
      "workers.dev 主机精确 /api/hook/<id> 放行到 DO（错误 token 返回 401 而非 403）",
      workersDevHookExact.status === 401,
      JSON.stringify(workersDevHookExact),
    );

    const hookGet = await fetch(`${BASE}/api/hook/${hookA.id}`, {
      method: "GET",
      headers: { authorization: `Bearer ${hookAToken}` },
    });
    check("入站非 POST 返回 405", hookGet.status === 405 && hookGet.headers.get("allow") === "POST", `status=${hookGet.status}`);

    hookRes = await hookPost(
      hookA.id,
      hookAToken,
      JSON.stringify({ title: "构建失败", body: "main 分支 CI 红了", url: "https://example.com/ci/1" }),
      { origin: "https://evil.example", "idempotency-key": "it-idem-1" },
    );
    const firstHookId = hookRes.data?.id;
    check(
      "入站投递通过（不校验 Cookie / Origin）并返回 202 与 no-store",
      hookRes.status === 202 &&
        hookRes.data?.queued === true &&
        typeof firstHookId === "number" &&
        hookRes.headers.get("cache-control") === "no-store",
      JSON.stringify({ status: hookRes.status, data: hookRes.data }),
    );
    const queuedRow = queryDoSqlite(
      "SELECT status, payload, content_hash FROM hook_queue WHERE id = ?",
      firstHookId,
    )[0];
    check(
      "队列落库为 pending、持久化 content_hash 且已完成模板渲染",
      queuedRow?.status === "pending" &&
        /^[0-9a-f]{64}$/.test(String(queuedRow?.content_hash ?? "")) &&
        String(queuedRow?.payload ?? "").includes("🚨 构建失败") &&
        String(queuedRow?.payload ?? "").includes("https://example.com/ci/1"),
      JSON.stringify(queuedRow),
    );
    const hookListAfterQueue = await get("/api/hooks");
    check(
      "今日已受理计数与入队口径一致（pending 也计入限额）",
      hookListAfterQueue.channels?.find((item) => item.id === hookA.id)?.todayAccepted === 1,
      JSON.stringify(hookListAfterQueue.channels?.[0]),
    );

    hookRes = await hookPost(
      hookA.id,
      hookAToken,
      JSON.stringify({ title: "构建失败", body: "main 分支 CI 红了", url: "https://example.com/ci/1" }),
      { "idempotency-key": "it-idem-1" },
    );
    check(
      "同一幂等键重复请求返回 200 duplicated 且 id 一致",
      hookRes.status === 200 && hookRes.data?.duplicated === true && hookRes.data?.id === firstHookId,
      JSON.stringify({ status: hookRes.status, data: hookRes.data }),
    );
    hookRes = await hookPost(
      hookA.id,
      hookAToken,
      JSON.stringify({ title: "构建失败", body: "完全不同的内容" }),
      { "idempotency-key": "it-idem-1" },
    );
    check(
      "同一幂等键不同内容返回 409",
      hookRes.status === 409,
      JSON.stringify({ status: hookRes.status, data: hookRes.data }),
    );
    hookRes = await hookPost(
      hookA.id,
      hookAToken,
      JSON.stringify({ title: "构建失败", body: "main 分支 CI 红了", url: "https://example.com/ci/1" }),
    );
    check(
      "同内容 60 秒内重复投递返回 duplicated",
      hookRes.status === 200 && hookRes.data?.duplicated === true && hookRes.data?.id === firstHookId,
      JSON.stringify({ status: hookRes.status, data: hookRes.data }),
    );
    writeDoSqlite("UPDATE hook_queue SET status = 'failed', error = ? WHERE id = ?", "修正前失败", firstHookId);
    hookRes = await hookPost(
      hookA.id,
      hookAToken,
      JSON.stringify({ title: "构建失败", body: "main 分支 CI 红了", url: "https://example.com/ci/1" }),
    );
    check(
      "failed 记录不参与 60 秒同内容去重，可重新入队",
      hookRes.status === 202 && hookRes.data?.queued === true && hookRes.data?.id !== firstHookId,
      JSON.stringify({ status: hookRes.status, data: hookRes.data }),
    );
    const hookListAfterFailedRetry = await get("/api/hooks");
    check(
      "今日已受理计数包含 failed 与重新入队的记录",
      hookListAfterFailedRetry.channels?.find((item) => item.id === hookA.id)?.todayAccepted === 2,
      JSON.stringify(hookListAfterFailedRetry.channels?.[0]),
    );
    hookRes = await hookPost(hookA.id, hookAToken, { body: "超长幂等键" }, { "idempotency-key": "k".repeat(129) });
    check("幂等键超过 128 字符返回 400", hookRes.status === 400, `status=${hookRes.status}`);

    // PATCH 白名单 + 同身份保留 accessHash + 不能写 hmac_secret / token_hash
    const patchTargetRes = await request("PATCH", `/api/hooks/${hookA.id}`, {
      name: "集成告警-改名",
      target: { kind: "channel", id: "-1001234567890", username: "example_group", title: "示例运维群" },
      hmac_secret: "client-hacked",
      token_hash: "client-hacked",
      hmacSecret: "client-hacked",
    });
    const storedPatchedTarget = queryDoSqlite("SELECT target, hmac_secret, token_hash FROM hook_channels WHERE id = ?", hookA.id)[0];
    check(
      "PATCH 保留服务端 accessHash、拒绝写入 hmac_secret / token_hash",
      patchTargetRes.status === 200 &&
        !JSON.stringify(patchTargetRes.channel).includes("accessHash") &&
        String(storedPatchedTarget?.target ?? "").includes("secret-access-hash") &&
        storedPatchedTarget?.hmac_secret === null &&
        storedPatchedTarget?.token_hash === storedHook?.token_hash,
      JSON.stringify({ status: patchTargetRes.status, stored: storedPatchedTarget }),
    );

    const bigBody = JSON.stringify({ title: "大包", body: "x".repeat(17 * 1024) });
    hookRes = await hookPost(hookA.id, hookAToken, bigBody);
    check("入站请求体超过 16 KB 返回 413", hookRes.status === 413, `status=${hookRes.status}`);

    hookRes = await hookPost(hookA.id, hookAToken, "{bad json", { "content-type": "application/json" });
    check("入站 JSON 格式错误返回 400", hookRes.status === 400, `status=${hookRes.status}`);

    // 限流：每分钟 1 条的新通道
    const limitedChannel = await post("/api/hooks", {
      name: "限流测试",
      target: { kind: "user", id: "123456789", username: "example_bot" },
      ratePerMinute: 1,
      ratePerDay: 10,
    });
    const limitedId = limitedChannel.channel?.id;
    const limitedToken = String(limitedChannel.token || "");
    hookRes = await hookPost(limitedId, limitedToken, { body: "第一条" }, { "idempotency-key": "limit-1" });
    check("限流通道第一条投递成功", hookRes.status === 202, `status=${hookRes.status}`);
    hookRes = await hookPost(limitedId, limitedToken, { body: "第二条" });
    check(
      "超过每分钟限额返回 429 且带 Retry-After",
      hookRes.status === 429 && Number(hookRes.headers.get("retry-after")) > 0,
      `status=${hookRes.status} retry=${hookRes.headers.get("retry-after")}`,
    );
    hookRes = await hookPost(limitedId, limitedToken, { body: "第一条" }, { "idempotency-key": "limit-1" });
    check(
      "超限后相同幂等键仍返回已有记录（200 duplicated）",
      hookRes.status === 200 && hookRes.data?.duplicated === true,
      JSON.stringify({ status: hookRes.status, data: hookRes.data }),
    );

    const disabled = await request("PATCH", `/api/hooks/${limitedId}`, { enabled: false });
    check("通道可停用", disabled.status === 200 && disabled.channel?.enabled === false, `status=${disabled.status}`);
    hookRes = await hookPost(limitedId, limitedToken, { body: "第三条" });
    check("停用通道入站投递返回 403", hookRes.status === 403, `status=${hookRes.status}`);

    // 轮换：旧 token 立即失效
    const rotated = await post(`/api/hooks/${limitedId}/rotate`, {});
    const rotatedToken = String(rotated.token || "");
    check(
      "轮换 token 返回新值且与旧值不同",
      rotated.status === 200 && rotatedToken.length >= 40 && rotatedToken !== limitedToken,
      `status=${rotated.status}`,
    );
    hookRes = await hookPost(limitedId, limitedToken, { body: "旧令牌" });
    check("轮换后旧 token 立即失效（401）", hookRes.status === 401, `status=${hookRes.status}`);
    hookRes = await hookPost(limitedId, rotatedToken, { body: "新令牌" });
    check("停用状态用新 token 仍返回 403", hookRes.status === 403, `status=${hookRes.status}`);

    // HMAC 模式：时间戳 ±5 分钟 + 必须带幂等键，签名覆盖时间戳/幂等键/原始 body
    const hmacChannel = await post("/api/hooks", {
      name: "签名通道",
      target: { kind: "user", id: "123456789", username: "example_bot" },
      hmacSecret: "integration-hmac-secret",
      ratePerMinute: 10,
      ratePerDay: 10,
    });
    const hmacId = hmacChannel.channel?.id;
    const hmacToken = String(hmacChannel.token || "");
    check(
      "HMAC 密钥创建后不回传",
      !JSON.stringify(hmacChannel).includes("integration-hmac-secret") &&
        hmacChannel.channel?.hmacSecretConfigured === true,
      JSON.stringify(hmacChannel.channel),
    );
    const hmacBody = JSON.stringify({ title: "签名", body: "sign me" });
    const hmacSignFor = (timestamp, idem) =>
      createHmac("sha256", "integration-hmac-secret")
        .update(`${timestamp}\n${idem}\n${hmacBody}`)
        .digest("hex");
    const hmacTimestamp = String(Date.now());
    const hmacIdem = "hmac-idem-1";
    hookRes = await hookPost(hmacId, hmacToken, hmacBody, {
      "x-hook-timestamp": hmacTimestamp,
      "x-hook-signature": `sha256=${hmacSignFor(hmacTimestamp, hmacIdem)}`,
    });
    check("HMAC 模式缺少 Idempotency-Key 返回 400", hookRes.status === 400, `status=${hookRes.status}`);
    hookRes = await hookPost(hmacId, hmacToken, hmacBody, {
      "idempotency-key": hmacIdem,
      "x-hook-signature": `sha256=${hmacSignFor(hmacTimestamp, hmacIdem)}`,
    });
    check("HMAC 模式缺少 X-Hook-Timestamp 返回 400", hookRes.status === 400, `status=${hookRes.status}`);
    const staleTimestamp = String(Date.now() - 6 * 60_000);
    hookRes = await hookPost(hmacId, hmacToken, hmacBody, {
      "idempotency-key": hmacIdem,
      "x-hook-timestamp": staleTimestamp,
      "x-hook-signature": `sha256=${hmacSignFor(staleTimestamp, hmacIdem)}`,
    });
    check("HMAC 时间戳超出 ±5 分钟返回 401", hookRes.status === 401, `status=${hookRes.status}`);
    hookRes = await hookPost(hmacId, hmacToken, hmacBody, {
      "idempotency-key": hmacIdem,
      "x-hook-timestamp": hmacTimestamp,
      "x-hook-signature": "sha256=deadbeef",
    });
    check("HMAC 签名错误返回 401", hookRes.status === 401, `status=${hookRes.status}`);

    // 原始字节校验：带 UTF-8 BOM 的请求体必须按实际发送字节签名
    const rawJsonText = JSON.stringify({ title: "原始字节", body: "BOM 必须保留" });
    const rawJsonBytes = new TextEncoder().encode(rawJsonText);
    const rawWithBom = new Uint8Array(3 + rawJsonBytes.length);
    rawWithBom.set([0xef, 0xbb, 0xbf], 0);
    rawWithBom.set(rawJsonBytes, 3);
    const rawIdem = "hmac-raw-bom";
    const rawTs = String(Date.now());
    // 若按「解码后重编码」（丢掉 BOM）计算签名，应被拒绝
    const reencodedSign = createHmac("sha256", "integration-hmac-secret")
      .update(`${rawTs}\n${rawIdem}\n${rawJsonText}`)
      .digest("hex");
    hookRes = await hookPost(hmacId, hmacToken, rawWithBom, {
      "idempotency-key": rawIdem,
      "x-hook-timestamp": rawTs,
      "x-hook-signature": `sha256=${reencodedSign}`,
    });
    check("HMAC 按解码重编码签名（丢 BOM）返回 401", hookRes.status === 401, `status=${hookRes.status}`);
    // 按实际发送的原始字节（含 BOM）签名应通过
    const rawBytesSign = createHmac("sha256", "integration-hmac-secret")
      .update(`${rawTs}\n${rawIdem}\n`)
      .update(rawWithBom)
      .digest("hex");
    hookRes = await hookPost(hmacId, hmacToken, rawWithBom, {
      "idempotency-key": rawIdem,
      "x-hook-timestamp": rawTs,
      "x-hook-signature": `sha256=${rawBytesSign}`,
    });
    const rawQueued = queryDoSqlite(
      "SELECT content_hash FROM hook_queue WHERE id = ?",
      hookRes.data?.id,
    )[0];
    check(
      "HMAC 原始字节（含 BOM）签名正确才返回 202",
      hookRes.status === 202 && /^[0-9a-f]{64}$/.test(String(rawQueued?.content_hash ?? "")),
      JSON.stringify({ status: hookRes.status, data: hookRes.data }),
    );

    hookRes = await hookPost(hmacId, hmacToken, hmacBody, {
      "idempotency-key": hmacIdem,
      "x-hook-timestamp": hmacTimestamp,
      "x-hook-signature": `sha256=${hmacSignFor(hmacTimestamp, hmacIdem)}`,
    });
    check("HMAC 签名正确可入队（202）", hookRes.status === 202, `status=${hookRes.status}`);

    // 删除通道：级联删除 hook_queue 与 kv
    const deletedHook = await request("DELETE", `/api/hooks/${hmacId}`);
    const leftoverQueue = queryDoSqlite("SELECT COUNT(*) AS n FROM hook_queue WHERE channel_id = ?", hmacId)[0];
    const leftoverRate = queryDoSqlite("SELECT COUNT(*) AS n FROM kv WHERE key = ?", `hook:rl:ch:${hmacId}`)[0];
    check(
      "删除 Webhook 通道成功并级联清理 queue / kv",
      deletedHook.status === 200 &&
        deletedHook.ok === true &&
        Number(leftoverQueue?.n ?? 0) === 0 &&
        Number(leftoverRate?.n ?? 0) === 0,
      JSON.stringify({ status: deletedHook.status, leftoverQueue, leftoverRate }),
    );
    hookRes = await hookPost(hmacId, hmacToken, { body: "已删除" });
    check("删除后入站返回 401", hookRes.status === 401, `status=${hookRes.status}`);
    const missingHook = await get(`/api/hooks/${hmacId}`);
    check("删除后详情返回 404", missingHook.status === 404, `status=${missingHook.status}`);
    const rotateDeletedHook = await post(`/api/hooks/${hmacId}/rotate`, {});
    check("删除后轮换返回 404", rotateDeletedHook.status === 404, `status=${rotateDeletedHook.status}`);
    const deleteDeletedHook = await request("DELETE", `/api/hooks/${hmacId}`);
    check("重复删除返回 404", deleteDeletedHook.status === 404, `status=${deleteDeletedHook.status}`);

    // 日志 source 与 token 不落地
    const webhookLogs = await get("/api/logs?pageSize=50&q=Webhook");
    const logText = JSON.stringify(webhookLogs.logs || []);
    check(
      "通道操作写 webhook 来源日志且不含 token 明文",
      Array.isArray(webhookLogs.logs) &&
        webhookLogs.logs.some((item) => item.source === "webhook") &&
        !logText.includes(hookAToken) &&
        !logText.includes(limitedToken) &&
        !logText.includes(rotatedToken),
      logText.slice(0, 200),
    );

    // 无效 token 按来源 IP 限速：同一 IP 1 分钟内最多 30 次失败
    let sawInvalidRateLimited = false;
    let retryAfter = "";
    for (let attempt = 0; attempt < 35; attempt += 1) {
      const rawRes = await fetch(`${BASE}/api/hook/ch_rateprobe`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer definitely-wrong",
          "cf-connecting-ip": "203.0.113.77",
        },
        body: JSON.stringify({ body: `probe-${attempt}` }),
      });
      if (rawRes.status === 429) {
        sawInvalidRateLimited = true;
        retryAfter = rawRes.headers.get("retry-after") || "";
        break;
      }
    }
    check(
      "无效 token 超过每分钟上限返回 429 + Retry-After",
      sawInvalidRateLimited && Number(retryAfter) > 0,
      `retryAfter=${retryAfter}`,
    );

    // ---------- 关键词监控 ----------
    const emptyMonitors = await get("/api/monitors");
    check(
      "监控列表初始为空且返回上限 10",
      Array.isArray(emptyMonitors.monitors) && emptyMonitors.monitors.length === 0 && emptyMonitors.limit === 10,
      JSON.stringify({ count: emptyMonitors.monitors?.length, limit: emptyMonitors.limit }),
    );
    const badMonitor = await post("/api/monitors", { name: "私聊", source: { kind: "user", id: "123" }, include: ["优惠"] });
    check(
      "监控来源私聊被拒绝",
      badMonitor.status === 400 && /私聊/.test(String(badMonitor.error || "")),
      `status=${badMonitor.status} error=${badMonitor.error}`,
    );
    const badMonitorRegex = await post("/api/monitors", {
      name: "坏正则",
      source: { kind: "channel", id: "@some_channel", username: "some_channel" },
      include: ["(a+)+"],
      useRegex: true,
    });
    check("监控病态正则被拒绝", badMonitorRegex.status === 400, `status=${badMonitorRegex.status}`);
    const createdMonitor = await post("/api/monitors", {
      name: "集成监控",
      source: { kind: "channel", id: "@some_channel", username: "some_channel", accessHash: "integration-access-hash" },
      include: ["优惠"],
      exclude: ["广告"],
      forwardTo: "self",
      pollMinutes: 5,
      dailyCap: 5,
      quietHours: { start: 22, end: 7 },
    });
    const monitorId = createdMonitor.monitor?.id;
    check(
      "创建监控成功且不返回 accessHash",
      createdMonitor.status === 200 &&
        typeof monitorId === "number" &&
        !JSON.stringify(createdMonitor).includes("accessHash") &&
        !JSON.stringify(createdMonitor).includes("integration-access-hash") &&
        createdMonitor.monitor?.baselinePending === true,
      JSON.stringify(createdMonitor).slice(0, 200),
    );
    const monitorStateAfterCreate = await get("/api/state");
    check(
      "创建监控后 state.stats 总数/启用/上限同步",
      monitorStateAfterCreate.stats?.totalMonitors === 1 &&
        monitorStateAfterCreate.stats?.enabledMonitors === 1 &&
        monitorStateAfterCreate.stats?.monitorLimit === 10,
      JSON.stringify(monitorStateAfterCreate.stats),
    );
    const storedMonitor = queryDoSqlite(
      "SELECT source, baseline_pending FROM monitors WHERE id = ?",
      monitorId,
    )[0];
    const storedMonitorSource = String(storedMonitor?.source ?? "");
    check(
      "监控写库且丢弃客户端 accessHash",
      Boolean(storedMonitor) &&
        storedMonitorSource.includes("some_channel") &&
        !storedMonitorSource.includes("integration-access-hash") &&
        Number(storedMonitor.baseline_pending) === 1,
      JSON.stringify(storedMonitor),
    );
    // 模拟服务端此前解析落库的隐藏值，验证同身份 PATCH 只继承服务端 accessHash
    const seededSource = { ...JSON.parse(storedMonitorSource), accessHash: "integration-server-access-hash" };
    writeDoSqlite("UPDATE monitors SET source = ? WHERE id = ?", JSON.stringify(seededSource), monitorId);
    const patchedMonitor = await request("PATCH", `/api/monitors/${monitorId}`, {
      name: "集成监控改",
      source: {
        kind: "channel",
        id: "@some_channel",
        username: "some_channel",
        accessHash: "integration-client-patch-hash",
      },
      unknownField: 1,
    });
    const storedPatched = queryDoSqlite("SELECT name, source FROM monitors WHERE id = ?", monitorId)[0];
    check(
      "PATCH 白名单、丢弃客户端 accessHash 且同身份保留服务端 accessHash",
      patchedMonitor.status === 200 &&
        storedPatched?.name === "集成监控改" &&
        String(storedPatched?.source ?? "").includes("integration-server-access-hash") &&
        !String(storedPatched?.source ?? "").includes("integration-client-patch-hash") &&
        !JSON.stringify(patchedMonitor).includes("accessHash"),
      JSON.stringify({ status: patchedMonitor.status, name: storedPatched?.name, source: storedPatched?.source }),
    );
    const disabledMonitor = await request("PATCH", `/api/monitors/${monitorId}`, { enabled: false });
    check(
      "停用监控置基线并清空下次轮询",
      disabledMonitor.status === 200 &&
        disabledMonitor.monitor?.enabled === false &&
        disabledMonitor.monitor?.baselinePending === true &&
        disabledMonitor.monitor?.nextPollAt === null,
      JSON.stringify(disabledMonitor.monitor),
    );
    const monitorStateAfterDisable = await get("/api/state");
    check(
      "停用监控后 state.stats.enabledMonitors 同步为 0",
      monitorStateAfterDisable.stats?.totalMonitors === 1 &&
        monitorStateAfterDisable.stats?.enabledMonitors === 0,
      JSON.stringify(monitorStateAfterDisable.stats),
    );
    const enabledMonitor = await request("PATCH", `/api/monitors/${monitorId}`, { enabled: true });
    check(
      "重新启用监控重置基线并安排下次轮询",
      enabledMonitor.status === 200 &&
        enabledMonitor.monitor?.baselinePending === true &&
        enabledMonitor.monitor?.lastMessageId === null &&
        typeof enabledMonitor.monitor?.nextPollAt === "number",
      JSON.stringify(enabledMonitor.monitor),
    );
    const monitorStateAfterEnable = await get("/api/state");
    check(
      "重新启用监控后 state.stats.enabledMonitors 同步为 1",
      monitorStateAfterEnable.stats?.totalMonitors === 1 &&
        monitorStateAfterEnable.stats?.enabledMonitors === 1,
      JSON.stringify(monitorStateAfterEnable.stats),
    );
    const hitsEmpty = await get(`/api/monitors/${monitorId}/hits`);
    check(
      "监控命中记录可读",
      hitsEmpty.status === 200 && Array.isArray(hitsEmpty.hits) && hitsEmpty.hits.length === 0,
      JSON.stringify(hitsEmpty).slice(0, 200),
    );
    writeDoSqlite(
      "INSERT INTO monitor_hits (monitor_id, source_msg_id, matched, excerpt, status, forwarded, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      monitorId,
      123,
      JSON.stringify(["优惠"]),
      "优惠 测试",
      "confirmed",
      1,
      Date.now(),
    );
    writeDoSqlite(
      "INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)",
      `notify:monitor_hit:monitor:${monitorId}:at`,
      String(Date.now()),
    );
    const hitBeforeDelete = await get(`/api/monitors/${monitorId}/hits`);
    check(
      "命中记录回传摘要与链接",
      hitBeforeDelete.hits?.length === 1 &&
        hitBeforeDelete.hits[0]?.forwarded === true &&
        typeof hitBeforeDelete.hits[0]?.link === "string",
      JSON.stringify(hitBeforeDelete.hits),
    );
    const deletedMonitor = await request("DELETE", `/api/monitors/${monitorId}`);
    const leftoverHits = queryDoSqlite("SELECT COUNT(*) AS n FROM monitor_hits WHERE monitor_id = ?", monitorId)[0];
    const leftoverMonitorKv = queryDoSqlite(
      "SELECT COUNT(*) AS n FROM kv WHERE key = ?",
      `notify:monitor_hit:monitor:${monitorId}:at`,
    )[0];
    check(
      "删除监控级联清理命中与节流键",
      deletedMonitor.status === 200 &&
        Number(leftoverHits?.n ?? 0) === 0 &&
        Number(leftoverMonitorKv?.n ?? 0) === 0,
      JSON.stringify({ leftoverHits, leftoverMonitorKv }),
    );
    const monitorStateAfterDelete = await get("/api/state");
    check(
      "删除监控后 state.stats 总数/启用回落到 0",
      monitorStateAfterDelete.stats?.totalMonitors === 0 &&
        monitorStateAfterDelete.stats?.enabledMonitors === 0,
      JSON.stringify(monitorStateAfterDelete.stats),
    );
    const missingMonitor = await get(`/api/monitors/${monitorId}`);
    check("删除后监控详情返回 404", missingMonitor.status === 404, `status=${missingMonitor.status}`);

    // ---------- 安全头 ----------
    res = await fetch(`${BASE}/api/version`);
    check("API 响应带 no-store 与 HSTS", res.headers.get("cache-control") === "no-store" && !!res.headers.get("strict-transport-security"));
    const proxiedState = await get("/api/state");
    check(
      "代理自 DO 的 API 响应同样带安全头",
      proxiedState.headers.get("cache-control") === "no-store" &&
        proxiedState.headers.get("x-content-type-options") === "nosniff" &&
        proxiedState.headers.get("x-frame-options") === "DENY" &&
        proxiedState.headers.get("referrer-policy") === "no-referrer" &&
        !!proxiedState.headers.get("strict-transport-security"),
      JSON.stringify(Object.fromEntries(proxiedState.headers)),
    );

    // ---------- 登出 ----------
    res = await post("/api/logout", {}, { origin: "https://evil.example" });
    check("跨站登出被拒（403）", res.status === 403, `status=${res.status}`);
    res = await post("/api/logout", {});
    check("登出返回 200", res.status === 200);
  } finally {
    stop();
    rmSync(persistDir, { recursive: true, force: true });
  }

  clearTimeout(watchdog);
  console.log(`\n${failures.length ? "✗" : "✓"} ${passed} 项通过${failures.length ? ` / ${failures.length} 项失败` : ""}`);
  if (failures.length) {
    console.log(failures.map((item) => `  · ${item}`).join("\n"));
    process.exit(1);
  }
  process.exit(0);
}

/* ------------------------------------------------------------------ 工具 */

let cookieJar = "";

async function request(method, path, body, extraHeaders = {}) {
  const headers = { accept: "application/json", ...(extraHeaders.origin ? { origin: extraHeaders.origin } : {}) };
  if (cookieJar) headers.cookie = cookieJar;
  const init = { method, headers };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    // 登录请求不带 Origin，模拟 curl；其他写请求也默认不带（等价同源脚本）
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`${BASE}${path}`, init);
  const setCookie = res.headers.get("set-cookie");
  if (setCookie) cookieJar = setCookie.split(";")[0];
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text.slice(0, 200) };
  }
  return {
    status: res.status,
    headers: res.headers,
    ...(data && typeof data === "object" ? data : {}),
    _raw: data,
  };
}

async function requestWithHost(host, method, path, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port: PORT,
        path,
        method,
        headers: {
          accept: "application/json",
          host,
          ...(payload
            ? { "content-type": "application/json", "content-length": String(payload.length) }
            : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let data = null;
          try {
            data = text ? JSON.parse(text) : null;
          } catch {
            data = { raw: text.slice(0, 200) };
          }
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            ...(data && typeof data === "object" ? data : {}),
            _raw: data,
          });
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function get(path) {
  return request("GET", path);
}

async function post(path, body, extraHeaders = {}) {
  return request("POST", path, body, extraHeaders);
}

async function waitForServer(logs, stop) {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/version`);
      if (res.ok) return;
    } catch {
      /* 还没起来 */
    }
    await sleep(500);
  }
  stop();
  throw new Error(`wrangler dev 没能在 90s 内启动：\n${logs.join("").slice(-2000)}`);
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
