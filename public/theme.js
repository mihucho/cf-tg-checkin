/**
 * theme.js — 首屏渲染前应用已保存的外观偏好，避免切换主题时闪一下。
 * 取值：system（跟随系统）/ light / dark；键名与 app.js 里的主题菜单共用。
 */
(function () {
  var KEY = "cf-tg.theme";
  var theme = "system";
  try {
    var stored = localStorage.getItem(KEY);
    if (stored === "system" || stored === "light" || stored === "dark") theme = stored;
  } catch (error) {
    /* 存储不可用时跟随系统 */
  }
  var root = document.documentElement;
  root.dataset.theme = theme;
  var dark =
    theme === "dark" ||
    (theme === "system" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches);
  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", dark ? "#000000" : "#f2f2f7");
})();
