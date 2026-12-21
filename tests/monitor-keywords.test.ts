/** 前端监控关键词输入拆分/序列化：正则按行、普通关键词按逗号或换行 */
import assert from "node:assert/strict";
import { test } from "./harness.ts";
import {
  joinMonitorKeywords,
  splitMonitorKeywords,
} from "../frontend/src/features/monitors/keywords.ts";

test("关键词往返：正则模式每行一条，不按逗号拆分（保留量词/字面逗号）", () => {
  const regexList = ["优惠{1,3}", "a,b", "限免\\s+\\d+"];
  const joined = joinMonitorKeywords(regexList, true);
  assert.equal(joined, "优惠{1,3}\na,b\n限免\\s+\\d+");
  assert.deepEqual(splitMonitorKeywords(joined, true), regexList);
  assert.deepEqual(splitMonitorKeywords(" 优惠{1,3} \n\n a,b ", true), ["优惠{1,3}", "a,b"]);
});

test("关键词往返：普通模式按逗号/顿号/换行拆分", () => {
  const list = ["优惠", "限免", "福利"];
  const joined = joinMonitorKeywords(list, false);
  assert.equal(joined, "优惠, 限免, 福利");
  assert.deepEqual(splitMonitorKeywords(joined, false), list);
  assert.deepEqual(splitMonitorKeywords("优惠，限免、福利\n促销", false), ["优惠", "限免", "福利", "促销"]);
  assert.deepEqual(splitMonitorKeywords("", true), []);
});
