const fs = require("fs");
const path = require("path");
const os = require("os");
const readline = require("readline");
const { chromium } = require("playwright-core");

const ROOT = __dirname;
const CONFIG_PATH = path.join(ROOT, "config.json");
const EXAMPLE_CONFIG_PATH = path.join(ROOT, "config.example.json");
const LOG_PATH = path.join(ROOT, "run-log.json");

function readJson(filePath, fallback = {}) {
  if (!fs.existsSync(filePath)) return fallback;
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function mergeConfig(base, override) {
  const out = { ...base, ...override };
  out.browser = { ...(base.browser || {}), ...(override.browser || {}) };
  out.limits = { ...(base.limits || {}), ...(override.limits || {}) };
  out.uiText = { ...(base.uiText || {}), ...(override.uiText || {}) };
  return out;
}

function loadConfig() {
  const example = readJson(EXAMPLE_CONFIG_PATH, {});
  const local = readJson(CONFIG_PATH, {});
  return mergeConfig(example, local);
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function sanitizeFileName(input) {
  const name = String(input || "未命名录制")
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  return name || "未命名录制";
}

function nowStamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function normalizeText(text) {
  return String(text || "")
    .replace(/\r/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractMeetingId(text) {
  const match = String(text || "").match(/(\d{3})\s*(\d{3})\s*(\d{3})/);
  return match ? `${match[1]} ${match[2]} ${match[3]}` : "";
}

function extractRecordingDate(text) {
  const match = String(text || "").match(/(\d{4}[-/年]\d{1,2}[-/月]\d{1,2}(?:日)?\s+\d{1,2}:\d{2}|\d{1,2}\/\d{1,2}\s+\d{1,2}:\d{2})/);
  return match ? match[1].replace(/[年月]/g, "-").replace(/日/g, "").replace(/\s+/g, " ").trim() : "";
}

function extractDuration(text) {
  const match = String(text || "").match(/\b(\d{1,2}:\d{2}(?::\d{2})?)\b/);
  return match ? match[1] : "";
}

function readRunLog() {
  const data = readJson(LOG_PATH, { processed: {}, failures: [] });
  data.processed = data.processed || {};
  data.failures = data.failures || [];
  return data;
}

function writeRunLog(log) {
  fs.writeFileSync(LOG_PATH, JSON.stringify(log, null, 2), "utf8");
}

function ask(question) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

function autoDetectBrowserExecutable(config) {
  if (config.browser && config.browser.executablePath) {
    return config.browser.executablePath;
  }

  const candidates = [
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
    process.env["ProgramFiles(x86)"] && path.join(process.env["ProgramFiles(x86)"], "Microsoft", "Edge", "Application", "msedge.exe"),
    process.env.LocalAppData && path.join(process.env.LocalAppData, "Microsoft", "Edge", "Application", "msedge.exe"),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, "Google", "Chrome", "Application", "chrome.exe"),
    process.env["ProgramFiles(x86)"] && path.join(process.env["ProgramFiles(x86)"], "Google", "Chrome", "Application", "chrome.exe"),
    process.env.LocalAppData && path.join(process.env.LocalAppData, "Google", "Chrome", "Application", "chrome.exe")
  ].filter(Boolean);

  return candidates.find((candidate) => fs.existsSync(candidate)) || "";
}

async function waitForUserReady(page, config) {
  console.log("\n浏览器已经打开。");
  console.log("请确认：1）已登录腾讯会议；2）当前页面是“我的录制/云录制”的列表页。");
  console.log("如果页面不对，可以直接在这个浏览器里手动打开正确页面。");
  await ask("准备好后按回车开始批量导出...");
  await page.waitForTimeout(config.limits.afterActionDelayMs || 800);
}

async function collectVisibleRecordings(page) {
  return page.evaluate(() => {
    const visible = (el) => {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.visibility !== "hidden" && style.display !== "none" && rect.width > 20 && rect.height > 12;
    };

    const clean = (text) => String(text || "").replace(/\s+/g, " ").trim();
    const dateLike = /(\d{1,2}\/\d{1,2}\s+\d{1,2}:\d{2}|\d{4}[年/-]\d{1,2}[月/-]\d{1,2}|昨天|今天|前天)/;
    const durationLike = /\b\d{1,2}:\d{2}(?::\d{2})?\b/;
    const sizeLike = /\b\d+(?:\.\d+)?\s*(?:KB|MB|GB)\b/i;
    const meetingIdOf = (text) => {
      const match = String(text || "").match(/(\d{3})\s*(\d{3})\s*(\d{3})/);
      return match ? `${match[1]} ${match[2]} ${match[3]}` : "";
    };
    const dateOf = (text) => {
      const match = String(text || "").match(/(\d{4}[-/年]\d{1,2}[-/月]\d{1,2}(?:日)?\s+\d{1,2}:\d{2}|\d{1,2}\/\d{1,2}\s+\d{1,2}:\d{2})/);
      return match ? match[1].replace(/[年月]/g, "-").replace(/日/g, "").replace(/\s+/g, " ").trim() : "";
    };
    const durationOf = (text) => {
      const match = String(text || "").match(/\b(\d{1,2}:\d{2}(?::\d{2})?)\b/);
      return match ? match[1] : "";
    };
    const scoreRecording = (text, rect) => {
      let score = 0;
      if (meetingIdOf(text)) score += 8;
      if (durationLike.test(text)) score += 6;
      if (sizeLike.test(text)) score += 5;
      if (dateLike.test(text)) score += 2;
      if (/会议|录制/.test(text)) score += 2;
      if (/^转写[_-]|转写_/.test(text)) score -= 20;
      if (/逐字稿文本|时间轴文本|纪要文本/.test(text)) score -= 20;
      if (rect.height > 240 || rect.height < 24) score -= 8;
      return score;
    };

    const all = Array.from(document.querySelectorAll("tr, li, a, [role='row'], [role='listitem'], [class*='row'], [class*='item'], [class*='file'], div"))
      .filter(visible)
      .map((el) => {
        const text = clean(el.innerText || el.textContent || "");
        const rect = el.getBoundingClientRect();
        const meetingId = meetingIdOf(text);
        const recordingDate = dateOf(text);
        const duration = durationOf(text);
        return {
          text,
          meetingId,
          recordingDate,
          duration,
          recordingKey: meetingId ? `${meetingId}|${recordingDate || "unknown-date"}|${duration || "unknown-duration"}` : "",
          tag: el.tagName.toLowerCase(),
          role: el.getAttribute("role") || "",
          href: el.href || "",
          top: Math.round(rect.top + window.scrollY),
          left: Math.round(rect.left + window.scrollX),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          score: scoreRecording(text, rect)
        };
      })
      .filter((item) => item.text.length >= 8 && item.text.length <= 600);

    const bestByRecording = new Map();
    for (const item of all) {
      const hasMeetingSignal = Boolean(item.meetingId);
      const hasRecordingSignal = durationLike.test(item.text) || sizeLike.test(item.text);
      const looksLikeTranscriptOnly = /^转写[_-]|转写_|逐字稿文本|时间轴文本|纪要文本/.test(item.text);
      if (!hasMeetingSignal || !hasRecordingSignal || looksLikeTranscriptOnly || item.score < 10) continue;

      const key = item.recordingKey || item.meetingId;
      const existing = bestByRecording.get(key);
      if (!existing || item.score > existing.score || item.text.length > existing.text.length) {
        bestByRecording.set(key, item);
      }
    }

    return Array.from(bestByRecording.values())
      .sort((a, b) => a.top - b.top || b.score - a.score);
  });
}

async function collectAllRecordingRows(page, config, options = {}) {
  const maxScrollRounds = options.maxScrollRounds || config.limits.maxScrollRounds || 80;
  const maxRecordings = config.limits.maxRecordings || 0;
  const rows = [];
  const seenText = new Set();
  let lastScrollState = "";
  let stableRounds = 0;

  await resetAllScrollContainers(page);
  await page.waitForTimeout(config.limits.afterActionDelayMs || 800);

  for (let round = 0; round < maxScrollRounds; round += 1) {
    const visibleRows = await collectVisibleRecordings(page);
    for (const row of visibleRows) {
      const key = row.recordingKey ? `recording:${row.recordingKey}` : row.text.replace(/\s+/g, " ").slice(0, 220);
      if (!seenText.has(key)) {
        seenText.add(key);
        rows.push(row);
        if (maxRecordings > 0 && rows.length >= maxRecordings) {
          const picked = dedupeRecordingRows(rows);
          if (!options.silent) {
            picked.forEach((item, index) => {
              console.log(`发现录制 ${index + 1}: ${item.meetingId || ""} ${item.text.slice(0, 90)}`);
            });
          }
          return picked;
        }
      }
    }

    const scrollInfo = await scrollBestRecordingListContainer(page);

    await page.waitForTimeout(config.limits.afterActionDelayMs || 800);
    const scrollState = `${scrollInfo.index}:${scrollInfo.after}:${scrollInfo.max}`;
    if (!scrollInfo.moved || scrollState === lastScrollState || scrollInfo.after >= scrollInfo.max - 3) {
      stableRounds += 1;
    } else {
      stableRounds = 0;
      lastScrollState = scrollState;
    }
    if (stableRounds >= 3) break;
  }

  await resetAllScrollContainers(page);
  await page.waitForTimeout(config.limits.afterActionDelayMs || 800);
  const picked = dedupeRecordingRows(rows);
  if (!options.silent) {
    picked.forEach((item, index) => {
      console.log(`发现录制 ${index + 1}: ${item.meetingId || ""} ${item.text.slice(0, 90)}`);
    });
  }
  return picked;
}

function makePageSignature(rows) {
  return rows
    .map((row) => row.recordingKey || row.text.replace(/\s+/g, " ").slice(0, 120))
    .join("|");
}

async function resetAllScrollContainers(page) {
  await page.evaluate(() => {
    for (const item of getCandidateScrollContainers()) {
      if (item.el === document.scrollingElement || item.el === document.documentElement || item.el === document.body) {
        window.scrollTo(0, 0);
      } else {
        item.el.scrollTop = 0;
      }
    }

    function getCandidateScrollContainers() {
      const elements = [document.scrollingElement || document.documentElement, document.body, ...document.querySelectorAll("*")];
      return elements
        .filter((el) => {
          if (!el) return false;
          if (el === document.scrollingElement || el === document.documentElement || el === document.body) {
            return el.scrollHeight > el.clientHeight + 50;
          }
          const style = window.getComputedStyle(el);
          return /(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 50;
        })
        .map((el, index) => ({ el, index }));
    }
  }).catch(() => {});
}

async function scrollBestRecordingListContainer(page) {
  return page.evaluate(() => {
    const candidates = getCandidateScrollContainers()
      .map((item) => {
        const rect = item.el === document.scrollingElement || item.el === document.documentElement || item.el === document.body
          ? { top: 0, left: 0, width: window.innerWidth, height: window.innerHeight }
          : item.el.getBoundingClientRect();
        const text = String(item.el.innerText || item.el.textContent || "");
        const meetingHits = (text.match(/\d{3}\s*\d{3}\s*\d{3}/g) || []).length;
        const area = Math.max(1, rect.width * rect.height);
        return {
          ...item,
          rect,
          area,
          meetingHits,
          before: item.el.scrollTop,
          max: item.el.scrollHeight - item.el.clientHeight
        };
      })
      .filter((item) => item.max > item.before + 3)
      .sort((a, b) => b.meetingHits - a.meetingHits || b.area - a.area);

    const item = candidates[0];
    if (!item) return { moved: false, index: -1, before: 0, after: 0, max: 0 };

    const amount = Math.max(420, Math.floor((item.rect.height || window.innerHeight) * 0.78));
    if (item.el === document.scrollingElement || item.el === document.documentElement || item.el === document.body) {
      window.scrollBy(0, amount);
    } else {
      item.el.scrollBy(0, amount);
    }
    return {
      moved: true,
      index: item.index,
      before: item.before,
      after: item.el.scrollTop,
      max: item.max
    };

    function getCandidateScrollContainers() {
      const elements = [document.scrollingElement || document.documentElement, document.body, ...document.querySelectorAll("*")];
      return elements
        .filter((el) => {
          if (!el) return false;
          if (el === document.scrollingElement || el === document.documentElement || el === document.body) {
            return el.scrollHeight > el.clientHeight + 50;
          }
          const style = window.getComputedStyle(el);
          return /(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 50;
        })
        .map((el, index) => ({ el, index }));
    }
  }).catch(() => ({ moved: false, index: -1, before: 0, after: 0, max: 0 }));
}

function dedupeRecordingRows(rows) {
  const sorted = [...rows].sort((a, b) => {
    const aDate = Boolean(a.recordingDate);
    const bDate = Boolean(b.recordingDate);
    return Number(bDate) - Number(aDate) || (b.score || 0) - (a.score || 0) || String(b.text || "").length - String(a.text || "").length;
  });
  const picked = [];
  for (const row of sorted) {
    const meetingId = row.meetingId || extractMeetingId(row.text);
    const duration = row.duration || extractDuration(row.text);
    const recordingDate = row.recordingDate || extractRecordingDate(row.text);
    const duplicate = picked.some((item) => {
      const sameMeeting = (item.meetingId || extractMeetingId(item.text)) === meetingId;
      const sameDuration = (item.duration || extractDuration(item.text)) === duration;
      if (!sameMeeting || !sameDuration) return false;
      const itemDate = item.recordingDate || extractRecordingDate(item.text);
      return !recordingDate || !itemDate || recordingDate === itemDate;
    });
    if (!duplicate) {
      picked.push({ ...row, meetingId, duration, recordingDate });
    }
  }
  return picked.sort((a, b) => a.top - b.top);
}

async function clickTextCandidate(page, texts, options = {}) {
  const timeout = options.timeout || 1500;
  for (const text of texts) {
    const locators = [
      page.getByRole("button", { name: new RegExp(escapeRegExp(text), "i") }),
      page.getByRole("link", { name: new RegExp(escapeRegExp(text), "i") }),
      page.getByText(text, { exact: false })
    ];
    for (const locator of locators) {
      try {
        const first = locator.first();
        await first.waitFor({ state: "visible", timeout });
        await first.click({ timeout });
        return { ok: true, text };
      } catch (_) {
        // Try the next locator.
      }
    }
  }
  return { ok: false };
}

async function visibleTextLocator(page, texts, options = {}) {
  const timeout = options.timeout || 1500;
  const exact = Boolean(options.exact);
  for (const text of texts) {
    const locators = [
      page.getByRole("button", { name: exact ? text : new RegExp(escapeRegExp(text), "i") }),
      page.getByRole("menuitem", { name: exact ? text : new RegExp(escapeRegExp(text), "i") }),
      page.getByRole("link", { name: exact ? text : new RegExp(escapeRegExp(text), "i") }),
      page.getByText(text, { exact })
    ];
    for (const locator of locators) {
      try {
        const count = await locator.count();
        for (let index = 0; index < count; index += 1) {
          const item = locator.nth(index);
          if (await item.isVisible({ timeout: Math.min(timeout, 800) }).catch(() => false)) {
            return { ok: true, text, locator: item };
          }
        }
      } catch (_) {
        // Try the next locator.
      }
    }
  }
  return { ok: false };
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function clickRecordingByText(page, row, config) {
  const delay = config.limits.afterActionDelayMs || 800;
  const beforeUrl = page.url();
  const saveAsTexts = (config.uiText && config.uiText.saveAsButtons) || ["另存为"];

  let clickTarget = await findRecordingClickTarget(page, row, config);
  await page.waitForTimeout(delay);

  clickTarget = clickTarget || await getVisibleRecordingClickTarget(page, row).catch(() => null);

  try {
    const popupPromise = page.context().waitForEvent("page", { timeout: 5000 }).catch(() => null);
    if (clickTarget) {
      await page.mouse.click(clickTarget.x, clickTarget.y);
    } else {
      const title = pickLikelyTitle(row.text);
      await page.getByText(title || row.meetingId || row.text.slice(0, 40), { exact: false }).first().click({ timeout: 3000 });
    }

    const popup = await popupPromise;
    const detailPage = popup || page;
    await detailPage.waitForLoadState("domcontentloaded", { timeout: 8000 }).catch(() => {});
    await detailPage.waitForTimeout(delay);

    let saveAs = await visibleTextLocator(detailPage, saveAsTexts, { timeout: 4000 });
    if (!saveAs.ok && detailPage.url() !== beforeUrl) {
      await detailPage.waitForTimeout(1500);
      saveAs = await visibleTextLocator(detailPage, saveAsTexts, { timeout: 3000 });
    }
    if (!saveAs.ok) {
      return { ok: false, page: detailPage, reason: `opened_but_no_save_as url=${detailPage.url()}` };
    }

    return { ok: true, page: detailPage };
  } catch (err) {
    return { ok: false, page, reason: err.message || "click_failed" };
  }
}

async function findRecordingClickTarget(page, row, config) {
  const maxRounds = config.limits.maxScrollRounds || 80;
  const delay = config.limits.afterActionDelayMs || 800;
  await resetAllScrollContainers(page);
  await page.waitForTimeout(delay);

  for (let round = 0; round < maxRounds; round += 1) {
    const target = await getVisibleRecordingClickTarget(page, row).catch(() => null);
    if (target) return target;

    const moved = await scrollBestRecordingListContainer(page);

    if (!moved.moved) break;
    await page.waitForTimeout(delay);
  }
  return null;
}

async function getVisibleRecordingClickTarget(page, row) {
  return page.evaluate((rowInfo) => {
    const visible = (el) => {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.visibility !== "hidden" && style.display !== "none" && rect.width > 20 && rect.height > 12 && rect.bottom > 0 && rect.top < window.innerHeight;
    };
    const clean = (text) => String(text || "").replace(/\s+/g, " ").trim();
    const meetingIdOf = (text) => {
      const match = String(text || "").match(/(\d{3})\s*(\d{3})\s*(\d{3})/);
      return match ? `${match[1]} ${match[2]} ${match[3]}` : "";
    };
    const dateOf = (text) => {
      const match = String(text || "").match(/(\d{4}[-/年]\d{1,2}[-/月]\d{1,2}(?:日)?\s+\d{1,2}:\d{2}|\d{1,2}\/\d{1,2}\s+\d{1,2}:\d{2})/);
      return match ? match[1].replace(/[年月]/g, "-").replace(/日/g, "").replace(/\s+/g, " ").trim() : "";
    };
    const durationLike = /\b\d{1,2}:\d{2}(?::\d{2})?\b/;
    const sizeLike = /\b\d+(?:\.\d+)?\s*(?:KB|MB|GB)\b/i;
    const scoreRecording = (text, rect) => {
      let score = 0;
      if (meetingIdOf(text) === rowInfo.meetingId) score += 20;
      if (durationLike.test(text)) score += 6;
      if (sizeLike.test(text)) score += 5;
      if (/会议|录制/.test(text)) score += 2;
      if (/^转写[_-]|转写_|逐字稿文本|时间轴文本|纪要文本/.test(text)) score -= 20;
      if (rect.height > 240 || rect.height < 24) score -= 8;
      return score;
    };

    const candidates = Array.from(document.querySelectorAll("tr, li, a, [role='row'], [role='listitem'], [class*='row'], [class*='item'], [class*='file'], div"))
      .filter(visible)
      .map((el) => {
        const text = clean(el.innerText || el.textContent || "");
        const rect = el.getBoundingClientRect();
        return { el, text, rect, meetingId: meetingIdOf(text), score: scoreRecording(text, rect) };
      })
      .filter((item) => {
        const sameMeeting = item.meetingId === rowInfo.meetingId;
        const sameDate = !rowInfo.recordingDate || dateOf(item.text) === rowInfo.recordingDate;
        const sameDuration = !rowInfo.duration || item.text.includes(rowInfo.duration);
        return sameMeeting && sameDate && sameDuration && item.score >= 10;
      })
      .sort((a, b) => b.score - a.score || a.rect.height - b.rect.height);

    const best = candidates[0];
    if (!best) return null;

    const child = Array.from(best.el.querySelectorAll("a, button, [role='button'], [role='link'], img, video, canvas, [class*='thumb'], [class*='cover'], [class*='name'], [class*='title']"))
      .filter(visible)
      .map((el) => ({ el, rect: el.getBoundingClientRect(), text: clean(el.innerText || el.textContent || el.getAttribute("aria-label") || "") }))
      .filter((item) => !/更多|删除|分享|复制|权限|操作/.test(item.text))
      .sort((a, b) => {
        const aTextHit = a.text.includes(rowInfo.meetingId) || /会议|录制/.test(a.text);
        const bTextHit = b.text.includes(rowInfo.meetingId) || /会议|录制/.test(b.text);
        return Number(bTextHit) - Number(aTextHit) || a.rect.left - b.rect.left;
      })[0];

    const rect = child ? child.rect : best.rect;
    return {
      x: Math.round(rect.left + Math.min(Math.max(rect.width * 0.25, 24), Math.max(rect.width - 8, 8))),
      y: Math.round(rect.top + Math.min(Math.max(rect.height * 0.5, 12), Math.max(rect.height - 6, 6))),
      text: best.text
    };
  }, row);
}

function pickLikelyTitle(text) {
  const lines = String(text || "")
    .split(/\n| {2,}/)
    .map((line) => line.trim())
    .filter(Boolean);
  const bad = /(\d{1,2}\/\d{1,2}|\d{1,2}:\d{2}|\d{3}\s?\d{3}\s?\d{3}|所有人|申请|观看者|查看者)/;
  return lines.find((line) => line.length >= 2 && line.length <= 60 && !bad.test(line)) || lines[0] || "";
}

async function openTranscriptIfNeeded(page, config) {
  const keywords = config.uiText.transcriptEntry || [];
  const alreadyLooksLikeTranscript = await page.evaluate(() => /逐字稿|文字记录|会议记录|说话人|发言人|智能纪要|纪要/.test(document.body.innerText || ""));
  if (alreadyLooksLikeTranscript) return true;

  const clicked = await clickTextCandidate(page, keywords, { timeout: 1300 });
  if (!clicked.ok) return false;

  await page.waitForLoadState("domcontentloaded", { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(config.limits.afterActionDelayMs || 800);
  return true;
}

async function tryNativeExport(page, config, outputDir, baseName) {
  return tryTencentSaveAsTranscriptDownload(page, config, outputDir, baseName);
}

async function tryTencentSaveAsTranscriptDownload(page, config, outputDir, baseName) {
  const uiText = config.uiText || {};
  const saveAsTexts = uiText.saveAsButtons || ["另存为"];
  const downloadLocalTexts = uiText.downloadLocalItems || ["下载至本地"];
  const transcriptTextItems = uiText.transcriptTextItems || ["逐字稿文本"];
  const wordFormatOptions = uiText.wordFormatOptions || ["Word 文档", "Word文档", "word 文档", "word文档"];
  const finalDownloadButtons = uiText.finalDownloadButtons || ["下载"];
  const delay = config.limits.afterActionDelayMs || 800;
  const downloadTimeout = config.limits.downloadTimeoutMs || 120000;
  const formatDialogTimeout = config.limits.formatDialogTimeoutMs || 15000;
  const attempts = config.limits.menuRetryAttempts || 8;
  const retryDelay = config.limits.menuRetryDelayMs || 1200;

  let lastReason = "not_started";
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    await closeTransientMenus(page, Math.min(delay, retryDelay));
    const result = await tryTencentSaveAsTranscriptDownloadOnce(page, {
      saveAsTexts,
      downloadLocalTexts,
      transcriptTextItems,
      wordFormatOptions,
      finalDownloadButtons,
      delay,
      downloadTimeout,
      formatDialogTimeout
    });
    if (result.ok) {
      const download = result.download;
      const suggested = sanitizeFileName(download.suggestedFilename() || `${baseName}.txt`);
      const ext = path.extname(suggested) || ".txt";
      const filePath = path.join(outputDir, `${baseName}${ext}`);
      await download.saveAs(filePath);
      if (!fs.existsSync(filePath) || fs.statSync(filePath).size === 0) {
        lastReason = "downloaded_file_empty";
      } else {
        return { ok: true, filePath, method: "tencent-save-as-transcript", attempts: attempt };
      }
    } else {
      lastReason = result.reason || "download_step_failed";
    }
    console.log(`菜单未完成，第 ${attempt}/${attempts} 次：${lastReason}，准备重试...`);
    await page.waitForTimeout(retryDelay);
  }

  return { ok: false, reason: `${lastReason}_after_${attempts}_attempts` };
}

async function tryTencentSaveAsTranscriptDownloadOnce(page, options) {
  const {
    saveAsTexts,
    downloadLocalTexts,
    transcriptTextItems,
    wordFormatOptions,
    finalDownloadButtons,
    delay,
    downloadTimeout,
    formatDialogTimeout
  } = options;

  try {
    const saveAs = await visibleTextLocator(page, saveAsTexts, { timeout: 5000 });
    if (!saveAs.ok) return { ok: false, reason: "save_as_not_found" };

    await saveAs.locator.click({ timeout: 2000 });
    await page.waitForTimeout(delay);

    let downloadLocal = await visibleTextLocator(page, downloadLocalTexts, { timeout: 5000 });
    if (!downloadLocal.ok) {
      await saveAs.locator.click({ timeout: 2000 }).catch(() => {});
      await page.waitForTimeout(delay);
      downloadLocal = await visibleTextLocator(page, downloadLocalTexts, { timeout: 5000 });
    }
    if (!downloadLocal.ok) return { ok: false, reason: "download_local_not_found" };

    await hoverMenuItem(page, downloadLocal.locator, delay);

    let transcriptItem = await visibleTextLocator(page, transcriptTextItems, { timeout: 4500 });
    if (!transcriptItem.ok) {
      await hoverMenuItem(page, downloadLocal.locator, delay);
      transcriptItem = await visibleTextLocator(page, transcriptTextItems, { timeout: 5000 });
    }
    if (!transcriptItem.ok) {
      await downloadLocal.locator.click({ timeout: 2000 }).catch(() => {});
      await page.waitForTimeout(delay);
      transcriptItem = await visibleTextLocator(page, transcriptTextItems, { timeout: 5000 });
    }
    if (!transcriptItem.ok) return { ok: false, reason: "transcript_text_not_found" };

    const directDownloadPromise = page.waitForEvent("download", { timeout: Math.min(downloadTimeout, 15000) }).catch(() => null);
    await transcriptItem.locator.click({ timeout: 3000 });
    await page.waitForTimeout(delay);

    const dialogResult = await chooseTranscriptWordFormat(page, wordFormatOptions, finalDownloadButtons, {
      dialogTimeout: formatDialogTimeout,
      downloadTimeout,
      delay
    });
    let download = dialogResult.download;
    if (!dialogResult.ok) {
      if (dialogResult.reason !== "format_dialog_not_found") {
        return dialogResult;
      }
      download = await directDownloadPromise;
    }
    if (!download) return { ok: false, reason: dialogResult.reason || `download_timeout_${downloadTimeout}ms` };
    return { ok: true, download };
  } catch (err) {
    return { ok: false, reason: err.message || "download_exception" };
  }
}

async function closeTransientMenus(page, delay) {
  await page.keyboard.press("Escape").catch(() => {});
  await page.waitForTimeout(Math.max(200, Math.floor(delay / 2))).catch(() => {});
  await page.mouse.click(20, 20).catch(() => {});
  await page.waitForTimeout(Math.max(200, Math.floor(delay / 2))).catch(() => {});
}

async function hoverMenuItem(page, locator, delay) {
  await locator.hover({ timeout: 2500 }).catch(() => {});
  const box = await locator.boundingBox().catch(() => null);
  if (box) {
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2).catch(() => {});
    await page.waitForTimeout(Math.max(400, Math.floor(delay / 2)));
    await page.mouse.move(box.x + Math.max(8, box.width - 8), box.y + box.height / 2).catch(() => {});
  }
  await page.waitForTimeout(Math.max(700, delay));
}

async function chooseTranscriptWordFormat(page, wordFormatOptions, finalDownloadButtons, options) {
  const { dialogTimeout, downloadTimeout, delay } = options;
  const wordOption = await visibleTextLocator(page, wordFormatOptions, { timeout: dialogTimeout });
  if (!wordOption.ok) {
    return { ok: false, reason: "format_dialog_not_found" };
  }

  const wordRadio = page.getByRole("radio", { name: /word/i }).first();
  if (await wordRadio.isVisible({ timeout: 1000 }).catch(() => false)) {
    await wordRadio.click({ timeout: 2000 }).catch(async () => {
      await wordOption.locator.click({ timeout: 2000 });
    });
  } else {
    await wordOption.locator.click({ timeout: 2000 });
  }
  const wordBox = await wordOption.locator.boundingBox().catch(() => null);
  if (wordBox) {
    await page.mouse.click(Math.max(8, wordBox.x - 24), wordBox.y + wordBox.height / 2).catch(() => {});
  }
  await page.waitForTimeout(Math.max(500, Math.floor(delay / 2)));

  const downloadButton = await visibleTextLocator(page, finalDownloadButtons, { timeout: 5000, exact: true });
  if (!downloadButton.ok) {
    return { ok: false, reason: "format_download_button_not_found" };
  }

  const downloadPromise = page.waitForEvent("download", { timeout: downloadTimeout }).catch(() => null);
  await downloadButton.locator.click({ timeout: 3000 });
  const download = await downloadPromise;
  if (!download) {
    return { ok: false, reason: `format_download_timeout_${downloadTimeout}ms` };
  }
  return { ok: true, download };
}

async function extractTranscriptText(page) {
  return page.evaluate(() => {
    const clean = (text) => String(text || "")
      .replace(/\u00a0/g, " ")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    const visible = (el) => {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.visibility !== "hidden" && style.display !== "none" && rect.width > 20 && rect.height > 12;
    };
    const scoreText = (text) => {
      let score = 0;
      if (/逐字稿|会议记录|文字记录|发言人|说话人|智能纪要|纪要/.test(text)) score += 8;
      if (/\d{1,2}:\d{2}/.test(text)) score += 3;
      if (text.length > 1000) score += 6;
      if (text.length > 300) score += 3;
      if (/下载|导出|分享|删除|上传|全部文件|最近浏览/.test(text.slice(0, 300))) score -= 3;
      return score;
    };

    const candidates = Array.from(document.querySelectorAll("main, article, section, [role='main'], [class*='trans'], [class*='subtitle'], [class*='record'], [class*='note'], [class*='minute'], [class*='content'], body"))
      .filter(visible)
      .map((el) => {
        const text = clean(el.innerText || el.textContent || "");
        return { text, score: scoreText(text) };
      })
      .filter((item) => item.text.length > 80)
      .sort((a, b) => b.score - a.score || b.text.length - a.text.length);

    return candidates[0] ? candidates[0].text : clean(document.body.innerText || "");
  });
}

async function goBackToList(page, listUrl, config) {
  const backTexts = config.uiText.backButtons || [];
  const clicked = await clickTextCandidate(page, backTexts, { timeout: 800 });
  if (clicked.ok) {
    await page.waitForTimeout(config.limits.afterActionDelayMs || 800);
    return;
  }
  if (page.url() !== listUrl) {
    await page.goto(listUrl, { waitUntil: "domcontentloaded", timeout: 30000 }).catch(async () => {
      await page.goBack({ waitUntil: "domcontentloaded", timeout: 10000 }).catch(() => {});
    });
  } else {
    await page.keyboard.press("Alt+Left").catch(() => {});
  }
  await page.waitForTimeout(config.limits.afterActionDelayMs || 800);
}

async function saveFailureSnapshot(page, title, reason) {
  const debugDir = path.join(ROOT, "debug");
  ensureDir(debugDir);
  const baseName = sanitizeFileName(`${nowStamp()}-${title || "unknown"}-${reason || "failed"}`);
  const screenshotPath = path.join(debugDir, `${baseName}.png`);
  await page.screenshot({ path: screenshotPath, fullPage: true }).catch(() => null);
  return screenshotPath;
}

async function returnToList(detailPage, listPage, listUrl, config) {
  if (detailPage && detailPage !== listPage) {
    await detailPage.close().catch(() => {});
    await listPage.bringToFront().catch(() => {});
    return;
  }
  await goBackToList(listPage, listUrl, config);
}

async function runDiagnose(page, config) {
  await waitForUserReady(page, config);
  const rows = await collectAllRecordingRows(page, config);
  console.log(`\n诊断完成：识别到 ${rows.length} 条可能的录制。`);
  console.log("前 10 条如下：");
  rows.slice(0, 10).forEach((row, index) => {
    console.log(`${index + 1}. ${row.text.slice(0, 180)}`);
  });
  const controls = await page.evaluate(() => Array.from(document.querySelectorAll("button, a, [role='button'], [role='link']"))
    .map((el) => (el.innerText || el.textContent || el.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .slice(0, 80));
  console.log("\n页面按钮/链接文字片段：");
  controls.forEach((text) => console.log(`- ${text}`));
}

async function processRecordings(page, config) {
  await waitForUserReady(page, config);
  const outputDir = path.resolve(ROOT, config.outputDir || "exports");
  ensureDir(outputDir);

  const listPage = page;
  const listUrl = listPage.url();
  console.log("\n正在滚动列表并收集录制条目...");
  const rows = await collectAllRecordingRows(listPage, config);
  console.log(`收集完成：共识别到 ${rows.length} 条可能的录制。`);
  if (!rows.length) {
    console.log("没有识别到录制。可以运行 npm run diagnose，把输出发给 Codex 调整规则。");
    return;
  }

  const log = readRunLog();
  const failuresBeforeRun = log.failures.length;
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const title = sanitizeFileName(pickLikelyTitle(row.text));
    const meetingId = row.meetingId || extractMeetingId(row.text);
    const recordingDate = row.recordingDate || extractRecordingDate(row.text);
    const recordingKey = row.recordingKey || (meetingId ? `${meetingId}|${recordingDate || "unknown-date"}` : "");
    const rowKey = recordingKey ? `recording:${recordingKey}` : row.text.replace(/\s+/g, " ").slice(0, 260);
    const legacyRowKey = meetingId ? `recording:${meetingId}|${recordingDate || "unknown-date"}` : "";
    const previous = log.processed[rowKey] || (legacyRowKey ? log.processed[legacyRowKey] : null);
    if (previous && previous.method === "tencent-save-as-transcript" && previous.filePath && fs.existsSync(previous.filePath)) {
      console.log(`跳过已导出 ${index + 1}/${rows.length}: ${title}`);
      continue;
    }
    if (previous && previous.method && previous.method !== "tencent-save-as-transcript") {
      console.log(`忽略旧的无效记录，重新下载 ${index + 1}/${rows.length}: ${title}`);
    }

    console.log(`\n处理 ${index + 1}/${rows.length}: ${title}`);
    const opened = await clickRecordingByText(listPage, row, config);
    const detailPage = opened.page || listPage;
    if (!opened.ok) {
      console.log("未能打开该录制，记入失败列表。");
      const screenshotPath = await saveFailureSnapshot(detailPage, title, "open_failed");
      log.failures.push({ at: new Date().toISOString(), title, meetingId, recordingDate, reason: opened.reason || "open_failed", screenshotPath, row: row.text });
      writeRunLog(log);
      await returnToList(detailPage, listPage, listUrl, config);
      continue;
    }

    await detailPage.waitForTimeout(config.limits.afterActionDelayMs || 800);
    const baseName = sanitizeFileName(`${String(index + 1).padStart(3, "0")}-${title}-${nowStamp()}`);
    const nativeResult = await tryNativeExport(detailPage, config, outputDir, baseName);
    if (!nativeResult.ok) {
      const reason = nativeResult.reason || "download_failed";
      console.log(`没有完成“另存为 → 下载至本地 → 逐字稿文本”下载：${reason}。记入失败列表，不保存页面文字。`);
      const screenshotPath = await saveFailureSnapshot(detailPage, title, reason);
      log.failures.push({ at: new Date().toISOString(), title, meetingId, recordingDate, reason, url: detailPage.url(), screenshotPath, row: row.text });
      writeRunLog(log);
      await returnToList(detailPage, listPage, listUrl, config);
      continue;
    }

    log.processed[rowKey] = {
      at: new Date().toISOString(),
      title,
      meetingId,
      recordingDate,
      url: detailPage.url(),
      filePath: nativeResult.filePath,
      method: nativeResult.method
    };
    writeRunLog(log);
    console.log(`已保存：${nativeResult.filePath}`);
    await returnToList(detailPage, listPage, listUrl, config);
  }

  console.log("\n全部处理完成。");
  console.log(`导出目录：${outputDir}`);
  const failuresThisRun = log.failures.length - failuresBeforeRun;
  if (failuresThisRun > 0) {
    console.log(`本次失败记录：${failuresThisRun} 条，详情见 run-log.json`);
  }
  if (log.failures.length > failuresThisRun) {
    console.log(`历史失败记录累计：${log.failures.length} 条`);
  }
}

async function processRecordings(page, config) {
  await waitForUserReady(page, config);
  const outputDir = path.resolve(ROOT, config.outputDir || "exports");
  ensureDir(outputDir);

  const listPage = page;
  const log = readRunLog();
  const failuresBeforeRun = log.failures.length;
  const seenPageSignatures = new Set();
  const maxPages = config.limits.maxPages || 0;
  let pageNumber = 1;
  let globalIndex = 0;

  while (true) {
    const listUrl = listPage.url();
    console.log(`\n=== 录制列表第 ${pageNumber} 页：开始收集 ===`);
    const rows = await collectAllRecordingRows(listPage, config);
    console.log(`第 ${pageNumber} 页收集完成：共识别到 ${rows.length} 条可能的录制。`);

    if (!rows.length) {
      console.log("当前页没有识别到录制，停止。可以运行 npm run diagnose，把输出发给 Codex 调整规则。");
      break;
    }

    const pageSignature = makePageSignature(rows);
    if (seenPageSignatures.has(pageSignature)) {
      console.log("检测到下一页内容与已处理页面重复，停止翻页，避免循环。");
      break;
    }
    seenPageSignatures.add(pageSignature);

    for (let index = 0; index < rows.length; index += 1) {
      globalIndex += 1;
      await processOneRecordingRow({
        row: rows[index],
        index,
        total: rows.length,
        globalIndex,
        listPage,
        listUrl,
        config,
        outputDir,
        log
      });
    }

    if (maxPages > 0 && pageNumber >= maxPages) {
      console.log(`已达到 maxPages=${maxPages}，停止翻页。`);
      break;
    }

    const next = await goToNextRecordingsPage(listPage, config, pageNumber + 1, pageSignature);
    if (!next.ok) {
      console.log(`没有找到可用的下一页按钮，分页结束：${next.reason || "no_next_page"}`);
      break;
    }

    pageNumber = next.pageNumber || pageNumber + 1;
    console.log(`已进入第 ${pageNumber} 页，继续处理。`);
  }

  console.log("\n全部处理完成。");
  console.log(`导出目录：${outputDir}`);
  const failuresThisRun = log.failures.length - failuresBeforeRun;
  if (failuresThisRun > 0) {
    console.log(`本次失败记录：${failuresThisRun} 条，详情见 run-log.json`);
  }
  if (log.failures.length > failuresThisRun) {
    console.log(`历史失败记录累计：${log.failures.length} 条`);
  }
}

async function processOneRecordingRow({ row, index, total, globalIndex, listPage, listUrl, config, outputDir, log }) {
  const title = sanitizeFileName(pickLikelyTitle(row.text));
  const meetingId = row.meetingId || extractMeetingId(row.text);
  const recordingDate = row.recordingDate || extractRecordingDate(row.text);
  const duration = row.duration || extractDuration(row.text);
  const recordingKey = row.recordingKey || (meetingId ? `${meetingId}|${recordingDate || "unknown-date"}|${duration || "unknown-duration"}` : "");
  const rowKey = recordingKey ? `recording:${recordingKey}` : row.text.replace(/\s+/g, " ").slice(0, 260);
  const legacyRowKey = meetingId ? `recording:${meetingId}|${recordingDate || "unknown-date"}` : "";
  const previous = log.processed[rowKey] || (legacyRowKey ? log.processed[legacyRowKey] : null);

  if (previous && previous.method === "tencent-save-as-transcript" && previous.filePath && fs.existsSync(previous.filePath)) {
    console.log(`跳过已导出 ${index + 1}/${total}: ${title}`);
    return;
  }
  if (previous && previous.method && previous.method !== "tencent-save-as-transcript") {
    console.log(`忽略旧的无效记录，重新下载 ${index + 1}/${total}: ${title}`);
  }

  console.log(`\n处理 ${index + 1}/${total}: ${title}`);
  const opened = await clickRecordingByText(listPage, row, config);
  const detailPage = opened.page || listPage;
  if (!opened.ok) {
    console.log("未能打开该录制，记入失败列表。");
    const screenshotPath = await saveFailureSnapshot(detailPage, title, "open_failed");
    log.failures.push({ at: new Date().toISOString(), title, meetingId, recordingDate, duration, reason: opened.reason || "open_failed", screenshotPath, row: row.text });
    writeRunLog(log);
    await returnToList(detailPage, listPage, listUrl, config);
    return;
  }

  await detailPage.waitForTimeout(config.limits.afterActionDelayMs || 800);
  const baseName = sanitizeFileName(`${String(globalIndex).padStart(3, "0")}-${title}-${nowStamp()}`);
  const nativeResult = await tryNativeExport(detailPage, config, outputDir, baseName);
  if (!nativeResult.ok) {
    const reason = nativeResult.reason || "download_failed";
    console.log(`没有完成“另存为 → 下载至本地 → 逐字稿文本”下载：${reason}。记入失败列表，不保存页面文字。`);
    const screenshotPath = await saveFailureSnapshot(detailPage, title, reason);
    log.failures.push({ at: new Date().toISOString(), title, meetingId, recordingDate, duration, reason, url: detailPage.url(), screenshotPath, row: row.text });
    writeRunLog(log);
    await returnToList(detailPage, listPage, listUrl, config);
    return;
  }

  log.processed[rowKey] = {
    at: new Date().toISOString(),
    title,
    meetingId,
    recordingDate,
    duration,
    url: detailPage.url(),
    filePath: nativeResult.filePath,
    method: nativeResult.method
  };
  writeRunLog(log);
  console.log(`已保存：${nativeResult.filePath}`);
  await returnToList(detailPage, listPage, listUrl, config);
}

async function goToNextRecordingsPage(page, config, targetPageNumber, previousSignature) {
  const delay = config.limits.afterActionDelayMs || 800;
  await page.bringToFront().catch(() => {});
  let lastFailure = "next_page_not_found";

  for (let attempt = 1; attempt <= 5; attempt += 1) {
    await scrollToPaginationArea(page);
    await page.waitForTimeout(delay);

    const clicked = await clickNextPageControl(page, targetPageNumber);
    if (clicked.ok) {
      console.log(`点击下一页：${clicked.label || "next"}。`);
      await page.waitForLoadState("domcontentloaded", { timeout: 8000 }).catch(() => {});
      await page.waitForTimeout(Math.max(1500, delay * 2));
      const changed = await waitForRecordingsPageChange(page, config, previousSignature);
      if (changed.ok) {
        return { ok: true, pageNumber: targetPageNumber };
      }
      lastFailure = changed.reason || "content_not_changed";
      console.log(`翻页后内容没有变化（${changed.reason || "content_not_changed"}），第 ${attempt}/5 次重试。`);
    } else {
      lastFailure = clicked.reason || "next_page_not_found";
    }

    await page.waitForTimeout(delay);
  }

  return { ok: false, reason: lastFailure };
}

async function waitForRecordingsPageChange(page, config, previousSignature) {
  const delay = config.limits.afterActionDelayMs || 800;
  const timeoutMs = Math.max(10000, delay * 10);
  const startedAt = Date.now();
  let lastSignature = "";

  while (Date.now() - startedAt < timeoutMs) {
    await resetAllScrollContainers(page);
    await page.waitForTimeout(Math.max(700, delay));
    const rows = await collectAllRecordingRows(page, config, { silent: true });
    lastSignature = makePageSignature(rows);
    if (lastSignature && lastSignature !== previousSignature) {
      return { ok: true, signature: lastSignature };
    }
    await page.waitForTimeout(delay);
  }

  return { ok: false, reason: lastSignature ? "content_not_changed" : "no_recordings_after_click" };
}

async function scrollToPaginationArea(page) {
  await page.evaluate(() => {
    window.scrollTo(0, document.body.scrollHeight);
    const elements = [document.scrollingElement || document.documentElement, document.body, ...document.querySelectorAll("*")];
    for (const el of elements) {
      if (!el) continue;
      const style = window.getComputedStyle(el);
      const scrollable = (el === document.scrollingElement || el === document.documentElement || el === document.body)
        ? el.scrollHeight > el.clientHeight + 50
        : /(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 50;
      if (scrollable) {
        el.scrollTop = el.scrollHeight;
      }
    }
  }).catch(() => {});
}

async function clickNextPageControl(page, targetPageNumber) {
  return page.evaluate((targetPageNumber) => {
    const visible = (el) => {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.visibility !== "hidden" && style.display !== "none" && rect.width > 8 && rect.height > 8 && rect.bottom > 0 && rect.top < window.innerHeight;
    };
    const clean = (text) => String(text || "").replace(/\s+/g, " ").trim();
    const clickableTarget = (el) => el.closest("button,a,li,[role='button'],[tabindex]") || el;
    const isDisabled = (el) => {
      const target = clickableTarget(el);
      const classText = String(target.className || "");
      return target.disabled ||
        target.getAttribute("aria-disabled") === "true" ||
        /disabled|disable/.test(classText);
    };
    const clickElement = (el) => {
      const target = clickableTarget(el);
      const rect = target.getBoundingClientRect();
      target.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 }));
      target.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 }));
      target.click();
    };
    const paginationHint = (el) => {
      const target = clickableTarget(el);
      const rect = target.getBoundingClientRect();
      const labels = [];
      let node = target;
      for (let depth = 0; node && depth < 4; depth += 1, node = node.parentElement) {
        labels.push(String(node.className || ""));
        labels.push(node.getAttribute("aria-label") || "");
        labels.push(node.getAttribute("title") || "");
        labels.push(node.getAttribute("role") || "");
      }
      return /pagination|pager|page|页|分页/i.test(labels.join(" ")) || rect.top > window.innerHeight * 0.45;
    };

    const elements = Array.from(document.querySelectorAll("button,a,li,span,div,[role='button'],[aria-label],[title]")).filter(visible);
    const targetText = String(targetPageNumber || "");
    if (/^\d+$/.test(targetText)) {
      const exactPageItems = elements
        .map((el) => ({ el, target: clickableTarget(el), text: clean(el.innerText || el.textContent) }))
        .filter((item) => item.text === targetText && !isDisabled(item.el))
        .filter((item, index, arr) => arr.findIndex((other) => other.target === item.target) === index)
        .sort((a, b) => Number(paginationHint(b.el)) - Number(paginationHint(a.el)));

      if (exactPageItems.length) {
        clickElement(exactPageItems[0].el);
        return { ok: true, label: `page ${targetText}` };
      }
    }

    const next = elements.find((el) => {
      if (isDisabled(el)) return false;
      const label = `${clean(el.innerText || el.textContent)} ${el.getAttribute("aria-label") || ""} ${el.getAttribute("title") || ""} ${String(el.className || "")}`;
      if (/上一页|上页|前一页|prev|previous|pagination-prev|pager-prev|chevron-left|arrow-left|\bleft\b/i.test(label)) return false;
      return /下一页|下页|后一页|next|pagination-next|pager-next|chevron-right|arrow-right|\bright\b|^>$|^›$|^»$/i.test(label);
    });
    if (next) {
      clickElement(next);
      return { ok: true, label: clean(next.innerText || next.textContent || next.getAttribute("aria-label") || next.getAttribute("title") || "下一页") };
    }

    return { ok: false };
  }, targetPageNumber).catch(() => ({ ok: false }));
}

async function main() {
  const config = loadConfig();
  const executablePath = autoDetectBrowserExecutable(config);
  if (!executablePath && !config.browser.channel) {
    throw new Error("没有找到 Edge/Chrome。请在 config.json 的 browser.executablePath 里填写浏览器 exe 路径。");
  }

  const userDataDir = path.join(ROOT, ".browser-profile");
  const launchOptions = {
    headless: Boolean(config.browser.headless),
    acceptDownloads: true,
    viewport: { width: 1440, height: 950 },
    locale: "zh-CN"
  };
  if (executablePath) {
    launchOptions.executablePath = executablePath;
  } else if (config.browser.channel) {
    launchOptions.channel = config.browser.channel;
  }

  const context = await chromium.launchPersistentContext(userDataDir, launchOptions);
  const page = context.pages()[0] || await context.newPage();
  page.setDefaultTimeout(5000);
  page.on("pageerror", (err) => console.warn("页面脚本错误：", err.message));

  const startUrl = config.startUrl || "https://meeting.tencent.com/user-center/recording";
  await page.goto(startUrl, { waitUntil: "domcontentloaded", timeout: 30000 }).catch((err) => {
    console.warn(`默认页面打开失败：${err.message}`);
  });

  try {
    if (process.argv.includes("--diagnose")) {
      await runDiagnose(page, config);
    } else {
      await processRecordings(page, config);
    }
  } finally {
    await ask("\n按回车关闭浏览器...");
    await context.close();
  }
}

main().catch((err) => {
  console.error("\n运行失败：");
  console.error(err.stack || err.message || err);
  process.exitCode = 1;
});
