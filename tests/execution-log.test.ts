/** 概览 / 任务详情的执行日志筛选：只认真正的任务执行来源 */
import assert from "node:assert/strict";
import { test } from "./harness.ts";
import { isExecutionLog } from "../frontend/src/features/logs/execution.ts";

test("isExecutionLog：只把 auto / manual / trigger 当任务执行", () => {
  assert.equal(isExecutionLog({ id: 1, source: "auto", message: "签到成功" }), true);
  assert.equal(isExecutionLog({ id: 2, source: "manual", message: "签到成功" }), true);
  assert.equal(isExecutionLog({ id: 3, source: "trigger", message: "触发消息" }), true);
  assert.equal(isExecutionLog({ id: 4, source: "system", message: "调度出错" }), false);
  // webhook 管理日志与消息投递都不算任务执行
  assert.equal(isExecutionLog({ id: 5, source: "webhook", message: "Webhook 通道「CI 报警」已发送" }), false);
  assert.equal(isExecutionLog({ id: 6, source: "webhook", message: "已创建 Webhook 通道「CI 报警」" }), false);
  assert.equal(isExecutionLog({ id: 7, source: "monitor", message: "监控命中" }), false);
  // 老日志没有 source 时按文案兜底
  assert.equal(isExecutionLog({ id: 8, message: "签到成功" }), true);
  assert.equal(isExecutionLog({ id: 9, message: "调度出错：连接异常" }), false);
  assert.equal(isExecutionLog({ id: 10, source: "auto", message: "跳过：今天已经执行过" }), true);
});
