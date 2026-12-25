/** 日志写入统一入口：buildLogEntry 补齐默认值，所有写入方只写关心字段 */
import assert from "node:assert/strict";
import { test } from "./harness.ts";
import { buildLogEntry } from "../backend/log.ts";

test("buildLogEntry：省略字段补齐默认值（system / ok / level / at / detail）", () => {
  const entry = buildLogEntry({ message: "系统事件" }, 1_800_000_000_000);
  assert.deepEqual(entry, {
    taskId: null,
    taskName: null,
    at: 1_800_000_000_000,
    ok: true,
    level: "info",
    message: "系统事件",
    detail: null,
    source: "system",
    durationMs: null,
  });
});

test("buildLogEntry：显式字段原样保留，失败未指定 level 时默认 warn", () => {
  const entry = buildLogEntry(
    {
      taskId: 7,
      taskName: "每日签到",
      at: 123,
      ok: false,
      message: "执行失败",
      detail: "原因",
      source: "auto",
      durationMs: 456,
    },
    999,
  );
  assert.equal(entry.taskId, 7);
  assert.equal(entry.taskName, "每日签到");
  assert.equal(entry.at, 123);
  assert.equal(entry.ok, false);
  assert.equal(entry.level, "warn");
  assert.equal(entry.detail, "原因");
  assert.equal(entry.source, "auto");
  assert.equal(entry.durationMs, 456);
});
