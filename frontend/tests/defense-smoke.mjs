// 由 backend/tests/defense_smoke.py 启动，使用独立的浏览器上下文和临时数据库。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright";
import { createServer } from "vite";

const port = Number(process.argv[2]);
assert(port > 0, "请从 backend 目录运行 python -m tests.defense_smoke");
const api = "http://127.0.0.1:" + port;
const vite = await createServer({
  configFile: false, logLevel: "error",
  server: { host: "127.0.0.1", port: 0, hmr: false, proxy: { "/api": api } },
});
let browser;
try {
  await vite.listen();
  const origin = vite.resolvedUrls.local[0];
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 }, locale: "zh-CN" });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", route => route.request().url().startsWith(origin) ? route.continue() : route.abort());
  const password = randomUUID();
  const login = async username => {
    const registration = await page.request.post(api + "/api/auth/register", { data: { username, password } });
    assert.equal(registration.status(), 200);
    await page.getByPlaceholder("用户名").fill(username);
    await page.getByPlaceholder("密码", { exact: true }).fill(password);
    await page.getByPlaceholder("密码", { exact: true }).press("Enter");
    await page.locator(".entry-stage").waitFor();
  };
  await page.goto(origin);
  await login("demo_a");
  const search = page.getByLabel("查股或提问");
  await search.fill("000000");
  await search.press("Enter");
  await page.locator(".stock-study canvas").first().waitFor({ state: "attached" });
  await page.getByText("加自选", { exact: true }).click();
  await page.getByText("已加自选", { exact: true }).waitFor();
  console.log("登录、代码回车进入行情、K 线和加入自选通过");

  let reports = 0;
  page.on("request", request => { if (request.url().endsWith("/api/chat/stream")) reports++; });
  await page.getByText("生成投研报告").click();
  const report = page.locator(".study-report");
  const verifyReport = async () => {
    await report.locator("footer").getByText("来源冲突，未调用 AI", { exact: true }).waitFor();
    await report.locator(".research-trace summary").click();
    const text = await report.innerText();
    for (const fact of ["行情核对报告", "日线", "+8.00%", "周线", "冲突", "12", "10.8", "月线", "暂无行情"]) {
      assert(text.includes(fact), "报告缺少 " + fact);
    }
  };
  await verifyReport();
  const watchlist = page.locator('nav a[href="/watchlist"]');
  await watchlist.click();
  await page.locator(".watch-main").filter({ hasText: "示例科技" }).waitFor();
  await page.getByRole("button", { name: "新建对话" }).click();
  await page.locator("a.recent-item").click();
  const saved = page.url();
  await page.reload();
  await verifyReport();
  assert.equal(reports, 1);
  console.log("冲突核对、投研过程、保存后刷新回读通过");

  const follow = report.getByText("继续追问");
  await page.route(/\/api\/chat\/threads\/[^/?]+$/, route => route.fulfill({ status: 503, json: {} }), { times: 1 });
  await follow.click();
  await page.getByRole("alert").filter({ hasText: "对话暂时无法加载" }).waitFor();
  assert.equal(await page.locator(".entry-stage, .desk-composer").count(), 0);
  await page.getByText("重新加载对话").click();
  await page.locator(".desk-messages").getByText(/暂不判断走势/).first().waitFor();
  await page.getByTitle("盯盘", { exact: true }).click();
  await page.locator(".live-stock").filter({ hasText: "示例科技" }).getByTitle("取消盯盘").waitFor();
  await page.getByLabel("收起盯盘").click();
  assert.equal(await page.locator(".chat-bubble-user").count(), 1);
  assert.equal(await page.locator(".chat-bubble-assistant").count(), 1);
  assert.equal(reports, 1);
  console.log("继续追问、原对话与盯盘关联通过");

  await page.getByLabel("账户设置").click();
  await page.getByText("退出登录").click();
  await login("demo_b");
  const denied = page.waitForResponse(r => r.url().includes("/api/research/reports/") && r.status() === 404);
  await page.goto(saved);
  await denied;
  await page.getByText(/找不到这份报告/).waitFor();
  assert.equal(await report.count(), 0);
  await watchlist.click();
  await page.locator(".watch-start").waitFor();
  assert.deepEqual(errors, []);
  console.log("切换账号后，报告和自选隔离通过");
} finally {
  await browser?.close();
  await vite.close();
}
