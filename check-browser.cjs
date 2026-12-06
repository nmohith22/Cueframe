// Start Cueframe and install Playwright here or in the shared Development workspace.
const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { readFileSync, mkdirSync, mkdtempSync, rmSync } = require("node:fs");
const { once } = require("node:events");
const path = require("node:path");
const { chromium } = require(require.resolve("playwright", {
  paths: [__dirname, path.join(__dirname, "../.workspace-tools")],
}));
const root = "http://127.0.0.1:8765/";
const movie = readFileSync(path.join(__dirname, "web/leader.mp4"));

(async () => {
  const site = createServer((req, res) => {
    if (req.url === "/movie.mp4") {
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "");
      const start = range ? Number(range[1]) : 0,
        end = range?.[2] ? Number(range[2]) : movie.length - 1;
      const headers = {
        "Content-Type": "video/mp4",
        "Content-Length": end - start + 1,
        "Accept-Ranges": "bytes",
      };
      if (range) headers["Content-Range"] = "bytes " + start + "-" + end + "/" + movie.length;
      res.writeHead(range ? 206 : 200, headers);
      res.end(movie.subarray(start, end + 1));
    } else {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end('<title>Timing clip</title><video controls src="/movie.mp4"></video>');
    }
  });
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  const output = path.join(__dirname, ".checks");
  mkdirSync(output, { recursive: true });
  const profile = mkdtempSync(path.join(output, "pw-"));
  let ctx, page;
  try {
    ctx = await chromium.launchPersistentContext(profile, {
      headless: true,
      channel: "chromium",
      ignoreDefaultArgs: ["--disable-extensions"],
      executablePath: process.env.CUEFRAME_TEST_CHROME || chromium.executablePath(),
      viewport: { width: 1280, height: 830 },
      args: ["--enable-unsafe-extension-debugging", "--autoplay-policy=no-user-gesture-required"],
    });
    ctx.setDefaultTimeout(15000);
    page = ctx.pages()[0];
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(root);
    await page.screenshot({ path: path.join(output, "desktop.png") });
    await page.setViewportSize({ width: 375, height: 812 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: path.join(output, "mobile.png"), fullPage: true });
    await page.setViewportSize({ width: 1280, height: 830 });
    await page.getByRole("button", { name: "Try the timing clip" }).click();
    await page.waitForFunction(
      () => document.querySelector("#status").textContent.includes("subtitles ready"),
      null,
      { timeout: 120000 },
    );
    assert.equal(await page.locator("#cues li").count(), 3);
    await page.locator("#later").click();
    assert.equal(await page.locator("#offset").textContent(), "+0.1 s");
    await page.locator("#cues button").nth(1).click();
    await page.waitForFunction(() =>
      document.querySelector("video").textTracks[0].activeCues?.[0]?.text.toLowerCase().includes("blue"),
    );
    await page.evaluate(async () => {
      const v = document.querySelector("video");
      v.playbackRate = 2;
      await v.play();
    });
    await page.waitForFunction(() =>
      document.querySelector("video").textTracks[0].activeCues?.[0]?.text.toLowerCase().includes("green"),
    );
    await page.evaluate(() => document.querySelector("video").pause());
    const t = await page.locator("video").evaluate((v) => v.currentTime);
    await new Promise((resolve) => setTimeout(resolve, 180));
    assert.equal(await page.locator("video").evaluate((v) => v.currentTime), t);
    const download = page.waitForEvent("download");
    await page.locator("#export").click();
    assert.ok((await download).suggestedFilename().endsWith(".en.srt"));
    await page.locator("#subtitle").setInputFiles({
      name: "sample.srt",
      mimeType: "text/plain",
      buffer: Buffer.from("1\n00:00:01,000 --> 00:00:02,000\nImported cue\n"),
    });
    await page.getByRole("button", { name: /Imported cue/ }).waitFor();
    await page.locator("#find").click();
    await page.locator("#query").fill("Timing clip");
    await page.getByRole("button", { name: "Search OpenSubtitles" }).click();
    await page.locator("#links a").first().waitFor();
    await page.keyboard.press("Escape");
    console.log(
      "Player: generation, seek, 2x playback, pause, delay, import, export, search, and mobile layout passed.",
    );

    // Verify opt-in suggestions with a provider fixture. Actual release availability varies.
    await page.route("**/health", (route) =>
      route.fulfill({ json: { app: "Cueframe", subtitleSearch: true } }),
    );
    await page.route("**/matches?*", (route) =>
      route.fulfill({
        json: {
          configured: true,
          matches: [{ title: "Timing clip · test release", url: "https://www.opensubtitles.com/en" }],
        },
      }),
    );
    await page.reload();
    await page.locator("#find").click();
    await page.locator("#suggest").check();
    await page.keyboard.press("Escape");
    await page.locator("#media").setInputFiles(path.join(__dirname, "web/leader.mp4"));
    await page.getByRole("button", { name: "Subtitle matches (1)" }).click();
    await page.getByRole("link", { name: "Timing clip · test release" }).waitFor();
    await page.keyboard.press("Escape");
    await page.waitForFunction(() =>
      document.querySelector("#status").textContent.includes("subtitles ready"),
    );
    console.log(
      "File opening generates captions automatically. Opt-in provider suggestions passed with a fixture.",
    );

    const tab = await ctx.newPage();
    tab.on("pageerror", (e) => errors.push(e.message));
    const admin = await ctx.browser().newBrowserCDPSession();
    const { id } = await admin.send("Extensions.loadUnpacked", { path: path.join(__dirname, "browser") });
    for (const mode of ["Chrome extension", "Tampermonkey menu"]) {
      await tab.goto("http://127.0.0.1:" + site.address().port);
      await tab
        .locator("video")
        .evaluate((v) => (v.readyState ? null : new Promise((r) => (v.onloadedmetadata = r))));
      if (mode === "Chrome extension") {
        const { targetInfos } = await admin.send("Target.getTargets", { filter: [{ type: "tab" }] });
        const target = targetInfos.find((t) => t.url === tab.url());
        assert.ok(target, JSON.stringify(targetInfos));
        await admin.send("Extensions.triggerAction", { id, targetId: target.targetId });
      } else {
        // Exercise the GM menu callback without installing into a personal browser profile.
        await tab.evaluate(() => {
          window.GM_registerMenuCommand = (_, action) => {
            window.openCueframe = action;
          };
        });
        await tab.addScriptTag({ path: path.join(__dirname, "browser/cueframe.user.js") });
        await tab.evaluate(() => window.openCueframe());
      }
      const popup = tab.waitForEvent("popup");
      await tab.getByRole("button", { name: "Connect video" }).click();
      const companion = await popup;
      companion.on("pageerror", (e) => errors.push(e.message));
      await companion.waitForFunction(
        () =>
          !document.querySelector("#generate")?.disabled &&
          document.querySelector("#filename")?.textContent === "movie.mp4",
        null,
        { timeout: 15000 },
      );
      await companion.getByRole("button", { name: "Generate subtitles" }).click();
      await companion.waitForFunction(
        () => document.querySelector("#status").textContent.includes("subtitles ready"),
        null,
        { timeout: 120000 },
      );
      await companion.locator("#apply").click();
      await tab.bringToFront();
      await tab.waitForFunction(() => document.querySelector("video").textTracks[0]?.cues?.length === 3);
      await tab.locator("video").evaluate((v) => {
        v.currentTime = 4.3;
      });
      await tab.waitForFunction(() =>
        document.querySelector("video").textTracks[0]?.activeCues?.[0]?.text.toLowerCase().includes("blue"),
      );
      console.log(mode + ": direct page media → local generation → native page cues passed.");
      if (mode === "Chrome extension") {
        await tab.locator("video").evaluate((v) => {
          v.currentTime = 3;
        });
        await tab.waitForFunction(() => !document.querySelector("video").seeking);
        await tab.locator("dialog[data-cueframe-panel]").evaluate((dialog) => dialog.showModal());
        await tab.getByRole("button", { name: "Prepare next 30 seconds" }).click();
        await companion.waitForFunction(
          () => document.querySelector("#filename")?.textContent === "Page clip.webm",
          null,
          { timeout: 45000, polling: 150 },
        );
        await companion.getByRole("button", { name: "Generate subtitles" }).click();
        await companion.waitForFunction(
          () => document.querySelector("#status").textContent.includes("subtitles ready"),
          null,
          { timeout: 120000 },
        );
        await tab.locator("video").evaluate((v) => {
          window.previousLast = Array.from(v.textTracks[0].cues).at(-1);
        });
        await companion.locator("#apply").click();
        await tab.bringToFront();
        await tab.waitForFunction(
          () => Array.from(document.querySelector("video").textTracks[0].cues).at(-1) !== window.previousLast,
        );
        const packetStart = await tab
          .locator("video")
          .evaluate((v) => Array.from(v.textTracks[0].cues).at(-1).startTime);
        assert.ok(Math.abs(packetStart - 7) < 0.3, "Captured third marker started at " + packetStart);
        assert.ok(await tab.locator("video").evaluate((v) => v.paused && Math.abs(v.currentTime - 3) < 0.1));
        await tab.locator("video").evaluate((v) => {
          v.currentTime = 7.25;
        });
        await tab.waitForFunction(() =>
          document
            .querySelector("video")
            .textTracks[0]?.activeCues?.[0]?.text.toLowerCase()
            .includes("green"),
        );
        console.log(
          "Clip capture: rewind, recognition, translation timeline offset and page playback passed.",
        );
      }
      await companion.close();
    }
    assert.deepEqual(errors, []);
  } catch (error) {
    if (page && !page.isClosed())
      console.error(
        await page.evaluate(() => ({
          status: document.querySelector("#status")?.textContent,
          cues: document.querySelector("#cues")?.textContent,
          time: document.querySelector("video")?.currentTime,
          mediaError: document.querySelector("video")?.error?.message,
          tracks: Array.from(document.querySelector("video")?.textTracks || [], (t) => [
            t.mode,
            t.cues?.length,
          ]),
        })),
      );
    if (ctx)
      for (const tab of ctx.pages().slice(1))
        console.error(tab.url(), await tab.locator('[role="status"]').allTextContents());
    throw error;
  } finally {
    await ctx?.close();
    site.close();
    rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
