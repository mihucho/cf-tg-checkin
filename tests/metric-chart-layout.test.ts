/** 指标趋势弹窗：375px 窄屏下坐标轴可读（横向滚动，不把 640px 图表压缩到 5.8px 字体） */
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "./harness.ts";

function cssBlock(source: string, selector: string): string {
  const start = source.indexOf(`${selector} {`);
  assert.ok(start >= 0, `styles.css 缺少 ${selector}`);
  const end = source.indexOf("}", start);
  assert.ok(end > start);
  return source.slice(start, end + 1);
}

test("指标趋势图：375px 下使用横向滚动保持坐标轴字号可读", () => {
  const component = fs.readFileSync("frontend/src/features/metrics/MetricChartDialog.tsx", "utf8");
  const styles = fs.readFileSync("frontend/src/styles.css", "utf8");
  assert.match(component, /metric-chart-scroll/, "图表外层需要可横向滚动容器");
  const viewBoxMatch = /const width = (\d+);/.exec(component);
  assert.ok(viewBoxMatch);
  const viewBoxWidth = Number(viewBoxMatch[1]);

  const scrollBlock = cssBlock(styles, ".metric-chart-scroll");
  assert.match(scrollBlock, /overflow-x:\s*auto/);
  const svgBlock = cssBlock(styles, ".metric-chart-svg");
  const minWidthMatch = /min-width:\s*(\d+)px/.exec(svgBlock);
  assert.ok(minWidthMatch, "窄屏需要最小宽度避免 SVG 整体缩放");
  const minWidth = Number(minWidthMatch[1]);
  const axisBlock = cssBlock(styles, ".metric-chart-axis");
  const fontSizeMatch = /font-size:\s*(\d+)px/.exec(axisBlock);
  assert.ok(fontSizeMatch);
  const fontSize = Number(fontSizeMatch[1]);

  const renderedWidth = Math.max(375, minWidth);
  const effectiveFontSize = (fontSize * renderedWidth) / viewBoxWidth;
  assert.ok(minWidth > 375, "375px 下应出现横向滚动而不是压缩");
  assert.ok(effectiveFontSize >= 11, `375px 轴字号约 ${effectiveFontSize.toFixed(1)}px，过小`);
});
