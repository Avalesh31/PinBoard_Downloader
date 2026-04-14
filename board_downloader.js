const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const readline = require("readline");
const { spawnSync } = require("child_process");
const { chromium } = require("playwright");

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36";
const DEFAULT_FEED_PAGE_SIZE = 100;
const DEFAULT_DOWNLOAD_CONCURRENCY = 8;

function parseArgs(argv) {
  const args = {
    boardUrl: null,
    profileUrl: null,
    output: "exports",
    zip: false,
    stateDir: ".session/pinterest",
    headless: false,
    showBrowser: false,
    maxPins: 0,
    resumeDir: null,
    targetTotal: 0,
    concurrency: DEFAULT_DOWNLOAD_CONCURRENCY,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const current = argv[i];
    if (current === "--board-url") {
      args.boardUrl = argv[i + 1];
      i += 1;
    } else if (current === "--profile-url") {
      args.profileUrl = argv[i + 1];
      i += 1;
    } else if (current === "--output") {
      args.output = argv[i + 1];
      i += 1;
    } else if (current === "--state-dir") {
      args.stateDir = argv[i + 1];
      i += 1;
    } else if (current === "--max-pins") {
      args.maxPins = Number.parseInt(argv[i + 1], 10) || 0;
      i += 1;
    } else if (current === "--resume-dir") {
      args.resumeDir = argv[i + 1];
      i += 1;
    } else if (current === "--target-total") {
      args.targetTotal = Number.parseInt(argv[i + 1], 10) || 0;
      i += 1;
    } else if (current === "--concurrency") {
      args.concurrency = Math.max(1, Number.parseInt(argv[i + 1], 10) || DEFAULT_DOWNLOAD_CONCURRENCY);
      i += 1;
    } else if (current === "--zip") {
      args.zip = true;
    } else if (current === "--headless") {
      args.headless = true;
    } else if (current === "--show-browser") {
      args.showBrowser = true;
    } else if (current === "--help" || current === "-h") {
      printHelp();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${current}`);
    }
  }

  return args;
}

function printHelp() {
  console.log(`Usage:
  node board_downloader.js --board-url "https://www.pinterest.com/username/board-name/"
  node board_downloader.js --profile-url "https://www.pinterest.com/username/"

Options:
  --board-url <url>      Full Pinterest board URL
  --profile-url <url>    Pinterest profile URL for interactive board list / download-all mode
  --output <dir>         Base output directory (default: exports)
  --state-dir <dir>      Persistent browser profile for saved session (default: .session/pinterest)
  --zip                  Build a zip archive after download
  --max-pins <number>    Limit pins for debugging (default: 0 = all)
  --resume-dir <dir>     Continue into an existing export folder and skip already downloaded pins
  --target-total <n>     Stop once the export reaches this total number of downloaded files
  --concurrency <n>      Parallel media downloads (default: 8)
  --headless             Force headless mode
  --show-browser         Force visible browser mode
  --help                 Show this help
`);
}

function ensureDir(targetPath) {
  fs.mkdirSync(targetPath, { recursive: true });
  return targetPath;
}

function slugify(value) {
  return (value || "board")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "") || "board";
}

function sanitizeFilename(value) {
  return (value || "file")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/\s+/g, " ")
    .trim();
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hasSavedSession(stateDir) {
  if (!fs.existsSync(stateDir)) {
    return false;
  }

  const storageStatePath = path.join(stateDir, "storage-state.json");
  return fs.existsSync(storageStatePath);
}

function normalizeBoardPathFromUrl(url) {
  try {
    const parsed = new URL(url);
    return decodeURIComponent(parsed.pathname).replace(/\/+$/g, "").toLowerCase();
  } catch {
    return "";
  }
}

function renderProgress(label, current, total, extra = "") {
  const safeTotal = Math.max(total, 1);
  const width = 24;
  const ratio = Math.min(current / safeTotal, 1);
  const filled = Math.round(ratio * width);
  const bar = `${"#".repeat(filled)}${"-".repeat(width - filled)}`;
  const line = `${label} [${bar}] ${current}/${total}${extra ? ` | ${extra}` : ""}`;
  process.stdout.write(`\r${line}`);
}

function pinIdFromUrl(pinUrl) {
  const match = pinUrl.match(/\/pin\/(\d+)/);
  return match ? match[1] : null;
}

async function prompt(message) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise((resolve) => {
    rl.question(message, () => {
      rl.close();
      resolve();
    });
  });
}

async function promptLine(message) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise((resolve) => {
    rl.question(message, (answer) => {
      rl.close();
      resolve((answer || "").trim());
    });
  });
}

function parsePinCountLabel(label) {
  const normalized = String(label || "").replace(/\s+/g, " ");
  const pinMatches = Array.from(
    normalized.matchAll(/(\d[\d\s\u00a0]*)\s*(?:пин(?:а|ов)?|pins?)/giu)
  );
  if (pinMatches.length > 0) {
    const last = pinMatches[pinMatches.length - 1];
    return Number.parseInt(last[1].replace(/[^\d]/g, ""), 10) || null;
  }

  const numericMatches = Array.from(normalized.matchAll(/\d[\d\s\u00a0]*/g));
  if (numericMatches.length === 0) {
    return null;
  }
  const last = numericMatches[numericMatches.length - 1];
  return Number.parseInt(last[0].replace(/[^\d]/g, ""), 10) || null;
}

function profileRootFromBoardUrl(boardUrl) {
  try {
    const parsed = new URL(boardUrl);
    const segments = parsed.pathname.split("/").filter(Boolean);
    if (segments.length < 2) {
      return null;
    }
    return `${parsed.origin}/${segments[0]}/`;
  } catch {
    return null;
  }
}

async function collectBoardsFromProfile(page, profileUrl) {
  const normalizedProfilePath = normalizeBoardPathFromUrl(profileUrl);
  const seen = new Map();
  let stableRounds = 0;
  let lastCount = 0;

  await page.goto(profileUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.waitForTimeout(3000);

  while (stableRounds < 10) {
    const boards = await page.evaluate((targetProfilePath) => {
      const normalizePath = (href) => {
        try {
          const url = new URL(href, window.location.origin);
          return decodeURIComponent(url.pathname).replace(/\/+$/g, "").toLowerCase();
        } catch {
          return "";
        }
      };

      return Array.from(document.querySelectorAll("a[href]"))
        .map((anchor) => {
          const href = anchor.href.split("?")[0];
          const pathValue = normalizePath(href);
          const segments = pathValue.split("/").filter(Boolean);
          if (segments.length !== 2) {
            return null;
          }
          if (`/${segments[0]}` !== targetProfilePath) {
            return null;
          }
          if (segments[1].startsWith("_")) {
            return null;
          }
          const label = (anchor.textContent || "").replace(/\s+/g, " ").trim();
          return {
            url: href.endsWith("/") ? href : `${href}/`,
            slug: segments[1],
            label,
          };
        })
        .filter(Boolean);
    }, normalizedProfilePath);

    for (const board of boards) {
      if (!seen.has(board.url)) {
        seen.set(board.url, {
          url: board.url,
          slug: board.slug,
          label: board.label || decodeURIComponent(board.slug),
          pinCount: parsePinCountLabel(board.label),
        });
      }
    }

    process.stdout.write(`\rScanning boards: ${seen.size} found | stable ${stableRounds}/10`);
    await page.evaluate(() => {
      const scroller = document.scrollingElement || document.documentElement;
      window.scrollTo({ top: scroller.scrollHeight, behavior: "instant" });
    });
    await page.waitForTimeout(1200);

    if (seen.size === lastCount) {
      stableRounds += 1;
    } else {
      stableRounds = 0;
      lastCount = seen.size;
    }
  }

  process.stdout.write("\n");
  return Array.from(seen.values()).sort((left, right) => {
    const leftTitle = left.label || left.slug;
    const rightTitle = right.label || right.slug;
    return leftTitle.localeCompare(rightTitle, "ru");
  });
}

async function chooseBoardsInteractively(boards) {
  console.log("");
  console.log("Available boards:");
  boards.forEach((board, index) => {
    const countText = Number.isFinite(board.pinCount) ? `${board.pinCount} pins` : "? pins";
    console.log(`${index + 1}. ${board.label || board.slug} (${countText})`);
  });
  console.log("");

  const answer = await promptLine("Enter board numbers separated by commas, or press Enter to download all: ");
  if (!answer) {
    return boards;
  }

  const indexes = Array.from(new Set(
    answer
      .split(/[,\s]+/)
      .map((value) => Number.parseInt(value, 10))
      .filter((value) => Number.isFinite(value) && value >= 1 && value <= boards.length)
  ));

  if (indexes.length === 0) {
    throw new Error("No valid board numbers were selected.");
  }

  return indexes.map((index) => boards[index - 1]);
}

async function maybeWaitForLogin(page, boardUrl) {
  await page.goto(boardUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
  await sleep(2500);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const currentUrl = page.url();
    const needsLogin =
      currentUrl.includes("/login") ||
      currentUrl.includes("/business/create") ||
      (await page.locator('input[name="id"], input[name="password"]').count()) > 0;

    if (!needsLogin) {
      return;
    }

    console.log("");
    console.log("Pinterest requires login in the opened browser window.");
    console.log("Complete the login flow there, then return to the terminal.");
    await prompt("Press Enter after the board page is visible...");
    await page.goto(boardUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
    await sleep(2500);
  }

  const stillBlocked =
    page.url().includes("/login") ||
    (await page.locator('input[name="id"], input[name="password"]').count()) > 0;

  if (stillBlocked) {
    throw new Error("Pinterest login did not complete, so the board could not be opened.");
  }
}

async function scrollAndCollectPins(page, maxPins) {
  const seen = new Set();
  let stableRounds = 0;
  let lastCount = 0;
  let lastHeight = 0;

  while (stableRounds < 20) {
    const hrefs = await page.evaluate(() => {
      return Array.from(document.querySelectorAll('a[href*="/pin/"]'))
        .map((item) => item.href)
        .filter(Boolean);
    });

    for (const href of hrefs) {
      seen.add(href.split("?")[0]);
    }

    if (maxPins > 0 && seen.size >= maxPins) {
      break;
    }

    const heightBefore = await page.evaluate(() => {
      const scroller = document.scrollingElement || document.documentElement;
      return scroller.scrollHeight;
    });

    await page.evaluate(() => {
      const scroller = document.scrollingElement || document.documentElement;
      window.scrollTo({ top: scroller.scrollHeight, behavior: "instant" });
    });
    await sleep(1400);
    await page.waitForLoadState("networkidle", { timeout: 2500 }).catch(() => {});

    const heightAfter = await page.evaluate(() => {
      const scroller = document.scrollingElement || document.documentElement;
      return scroller.scrollHeight;
    });

    if (maxPins > 0) {
      renderProgress("Scanning candidates", seen.size, maxPins, `stable ${stableRounds}/20`);
    } else {
      process.stdout.write(`\rScanning candidates: ${seen.size} | stable ${stableRounds}/20`);
    }

    if (seen.size === lastCount && heightAfter === heightBefore && heightAfter === lastHeight) {
      stableRounds += 1;
    } else {
      stableRounds = 0;
      lastCount = seen.size;
      lastHeight = heightAfter;
    }
  }

  process.stdout.write("\n");
  const result = Array.from(seen);
  return maxPins > 0 ? result.slice(0, maxPins) : result;
}

async function extractBoardTitle(page) {
  const title = await page.evaluate(() => {
    const header = document.querySelector("h1");
    if (header && header.textContent) {
      return header.textContent.trim();
    }
    const metaTitle = document.querySelector('meta[property="og:title"]');
    if (metaTitle && metaTitle.content) {
      return metaTitle.content.trim();
    }
    return document.title.trim();
  });

  return title || "Pinterest Board";
}

function extractMediaUrlFromFeedItem(item) {
  if (item?.images?.orig?.url) {
    return item.images.orig.url;
  }
  if (item?.images?.originals?.url) {
    return item.images.originals.url;
  }
  const storyPages = item?.story_pin_data?.pages || item?.story_pin_data?.pages_preview || [];
  for (const page of storyPages) {
    for (const block of page.blocks || []) {
      const imageUrl =
        block?.image?.images?.originals?.url ||
        block?.image?.images?.orig?.url ||
        block?.image?.images?.["1200x"]?.url ||
        block?.image?.images?.["736x"]?.url;
      if (imageUrl) {
        return imageUrl;
      }
    }
  }
  return null;
}

function parseBoardFeedRequest(requestUrl) {
  const parsed = new URL(requestUrl);
  const rawData = parsed.searchParams.get("data");
  if (!rawData) {
    throw new Error("Pinterest board feed request did not include data payload.");
  }

  return {
    sourceUrl: parsed.searchParams.get("source_url") || "",
    options: JSON.parse(rawData).options || {},
  };
}

async function extractBoardBootstrap(page, targetBoardPath) {
  const pageHtml = await page.content();
  const normalizedPath = escapeRegExp(encodeURIComponent(targetBoardPath).replace(/%2F/g, "\\/"));
  const boardContextPattern = new RegExp(
    `"pin_count":(\\d+)[\\s\\S]{0,1200}"url":"${normalizedPath}"`,
    "i"
  );
  const pinCountMatch = pageHtml.match(boardContextPattern) || pageHtml.match(/"pin_count":(\d+)/i);

  return {
    declaredPinCount: pinCountMatch ? Number.parseInt(pinCountMatch[1], 10) : null,
  };
}

async function fetchBoardFeedPage(page, headers, sourceUrl, options) {
  return page.evaluate(async ({ headers, sourceUrl, options }) => {
    const requestUrl = new URL("/resource/BoardFeedResource/get/", window.location.origin);
    requestUrl.searchParams.set("source_url", sourceUrl);
    requestUrl.searchParams.set("data", JSON.stringify({ options, context: {} }));
    requestUrl.searchParams.set("_", String(Date.now() + Math.random()));

    const response = await fetch(requestUrl.toString(), {
      credentials: "include",
      headers: {
        accept: headers.accept,
        "x-requested-with": headers["x-requested-with"],
        "x-pinterest-source-url": headers["x-pinterest-source-url"],
        "x-pinterest-appstate": headers["x-pinterest-appstate"],
        "x-pinterest-pws-handler": headers["x-pinterest-pws-handler"],
        "x-app-version": headers["x-app-version"],
        referer: headers.referer,
      },
    });

    const payload = await response.json();
    return {
      ok: response.ok,
      status: response.status,
      endpointName: payload?.resource_response?.endpoint_name || null,
      items: Array.isArray(payload?.resource_response?.data) ? payload.resource_response.data : [],
      bookmarks: payload?.resource?.options?.bookmarks || null,
    };
  }, { headers, sourceUrl, options });
}

async function collectBoardPinsFast(page, boardUrl, targetBoardPath, maxPins = 0) {
  const seen = new Map();
  let pageCount = 0;
  let initialFeedRequest = null;
  let requestInfo = null;
  let declaredPinCount = null;

  const acceptItems = (items) => {
    for (const item of items || []) {
      if (!item || !item.id || !["pin", "story"].includes(item.type)) {
        continue;
      }
      if (item.type === "story" && !extractMediaUrlFromFeedItem(item)) {
        continue;
      }
      const boardPath = item?.board?.url ? normalizeBoardPathFromUrl(`https://www.pinterest.com${item.board.url}`) : "";
      if (boardPath && boardPath !== targetBoardPath) {
        continue;
      }
      if (!seen.has(String(item.id))) {
        seen.set(String(item.id), item);
      }
    }
  };

  const requestHandler = (request) => {
    if (initialFeedRequest || !request.url().includes("BoardFeedResource/get/")) {
      return;
    }
    initialFeedRequest = {
      url: request.url(),
      headers: request.headers(),
    };
  };

  page.on("request", requestHandler);
  try {
    await page.goto(boardUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.waitForTimeout(4000);

    if (!initialFeedRequest) {
      throw new Error("Pinterest board feed request was not observed on the board page.");
    }

    const bootstrap = await extractBoardBootstrap(page, targetBoardPath);
    requestInfo = parseBoardFeedRequest(initialFeedRequest.url);
    declaredPinCount = bootstrap.declaredPinCount;
    const sourceUrl = requestInfo.sourceUrl || new URL(boardUrl).pathname;
    const baseOptions = {
      add_vase: true,
      board_id: requestInfo.options.board_id,
      field_set_key: requestInfo.options.field_set_key || "react_grid_pin",
      filter_section_pins: requestInfo.options.filter_section_pins ?? false,
      is_react: requestInfo.options.is_react ?? true,
      prepend: false,
      page_size: DEFAULT_FEED_PAGE_SIZE,
    };
    let bookmarks = undefined;

    while (true) {
      const totalTarget = maxPins > 0 ? maxPins : declaredPinCount || Math.max(seen.size, 1);
      renderProgress("Fetching board feed", seen.size, totalTarget, `page ${pageCount}`);

      if (maxPins > 0 && seen.size >= maxPins) {
        break;
      }

      const response = await fetchBoardFeedPage(page, initialFeedRequest.headers, sourceUrl, {
        ...baseOptions,
        ...(bookmarks ? { bookmarks } : {}),
      });

      if (!response.ok) {
        throw new Error(`Pinterest board feed returned HTTP ${response.status}.`);
      }

      acceptItems(response.items);
      pageCount += 1;

      if (maxPins > 0 && seen.size >= maxPins) {
        break;
      }

      bookmarks = response.bookmarks;
      if (!bookmarks || bookmarks[0] === "-end-" || response.items.length === 0) {
        break;
      }

      await page.waitForTimeout(250);
    }
  } finally {
    page.off("request", requestHandler);
  }

  process.stdout.write("\n");
  const result = Array.from(seen.values());
  return {
    boardId: initialFeedRequest ? requestInfo.options.board_id || null : null,
    declaredPinCount,
    feedItems: maxPins > 0 ? result.slice(0, maxPins) : result,
  };
}

async function collectFallbackPins(
  context,
  page,
  boardUrl,
  targetBoardPath,
  targetBoardTitle,
  knownPinIds,
  targetAdditional,
  declaredPinCount
) {
  if (targetAdditional <= 0) {
    return [];
  }

  console.log(`Fast feed is short by ${targetAdditional} pin(s). Starting slow fallback...`);
  await page.goto(boardUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.waitForTimeout(2500);

  const candidateBudget = declaredPinCount > 0
    ? Math.min(1000, Math.max(declaredPinCount * 2, declaredPinCount + targetAdditional * 40))
    : 0;
  const candidateUrls = await scrollAndCollectPins(page, candidateBudget);
  const queue = [];
  const queuedPinIds = new Set();
  const queueTarget = Math.max(targetAdditional * 12, targetAdditional + 20);
  const priorityWindows = [];

  if (declaredPinCount > 0) {
    priorityWindows.push(
      Math.min(candidateUrls.length, declaredPinCount),
      Math.min(candidateUrls.length, declaredPinCount + targetAdditional * 10),
      Math.min(candidateUrls.length, Math.max(declaredPinCount * 2, declaredPinCount + targetAdditional * 20))
    );
  }
  priorityWindows.push(candidateUrls.length);

  for (const windowSize of [...new Set(priorityWindows)].filter((size) => size > 0)) {
    for (const candidateUrl of candidateUrls.slice(0, windowSize)) {
      const pinId = pinIdFromUrl(candidateUrl);
      if (!pinId || knownPinIds.has(pinId) || queuedPinIds.has(pinId)) {
        continue;
      }
      queuedPinIds.add(pinId);
      queue.push({ pinId, pinUrl: candidateUrl });
      if (queue.length >= queueTarget) {
        break;
      }
    }
    if (queue.length >= queueTarget) {
      break;
    }
  }

  const matches = [];
  let checked = 0;
  let failedChecks = 0;
  const maxChecks = Math.min(queue.length, Math.max(targetAdditional * 8, 60));

  for (const candidate of queue) {
    if (matches.length >= targetAdditional || checked >= maxChecks) {
      break;
    }

    let details;
    try {
      details = await extractPinDetails(context, candidate.pinUrl, targetBoardPath, targetBoardTitle);
    } catch {
      failedChecks += 1;
      checked += 1;
      renderProgress(
        "Fallback validate",
        matches.length,
        targetAdditional,
        `checked ${checked}/${maxChecks} | errors ${failedChecks}`
      );
      continue;
    }

    checked += 1;
    renderProgress(
      "Fallback validate",
      matches.length,
      targetAdditional,
      `checked ${checked}/${maxChecks} | errors ${failedChecks}`
    );

    if (!details.belongsToBoard) {
      continue;
    }

    const mediaUrl = details.imageUrl || details.videoUrl;
    if (!mediaUrl) {
      continue;
    }

    matches.push({
      pinId: candidate.pinId,
      pinUrl: candidate.pinUrl,
      title: typeof details.title === "string" ? details.title : null,
      note: typeof details.note === "string" ? details.note : null,
      sourceUrl: details.sourceUrl || null,
      mediaUrl,
    });
    knownPinIds.add(candidate.pinId);
  }

  process.stdout.write("\n");
  console.log(`Fallback validated ${checked} candidate pin(s), hit ${failedChecks} page error(s), and recovered ${matches.length}.`);
  return matches;
}

async function runWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function runner() {
    while (true) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      if (currentIndex >= items.length) {
        break;
      }
      results[currentIndex] = await worker(items[currentIndex], currentIndex);
    }
  }

  const runners = Array.from({ length: Math.min(concurrency, items.length || 1) }, () => runner());
  await Promise.all(runners);
  return results;
}

async function extractPinDetails(context, pinUrl, targetBoardPath, targetBoardTitle) {
  const page = await context.newPage();
  try {
    await page.goto(pinUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
    await sleep(1200);
    await page.waitForLoadState("networkidle", { timeout: 1500 }).catch(() => {});

    const readDetails = async () => {
      return page.evaluate(({ boardPath, boardTitle }) => {
      const first = (selectors, attribute = "content") => {
        for (const selector of selectors) {
          const node = document.querySelector(selector);
          if (!node) {
            continue;
          }
          const value = attribute === "text" ? node.textContent : node.getAttribute(attribute);
          if (value && value.trim()) {
            return value.trim();
          }
        }
        return null;
      };

      const imageFromScripts = Array.from(document.scripts)
        .map((script) => script.textContent || "")
        .find((text) => text.includes('"orig"') || text.includes('"image_url"'));

      let scriptImageUrl = null;
      if (imageFromScripts) {
        const match = imageFromScripts.match(/https?:\/\/i\.pinimg\.com\/[^"'\\]+/);
        if (match) {
          scriptImageUrl = match[0].replace(/\\u002F/g, "/").replace(/\\\\/g, "");
        }
      }

      const anchors = Array.from(document.querySelectorAll("a[href]")).map((anchor) => anchor.href);

      const sourceLink = anchors.find((href) => {
          try {
            const url = new URL(href);
            return !url.hostname.includes("pinterest.");
          } catch {
            return false;
          }
        });

      const normalizePath = (href) => {
        try {
          const url = new URL(href, window.location.origin);
          return decodeURIComponent(url.pathname).replace(/\/+$/g, "").toLowerCase();
        } catch {
          return null;
        }
      };

      const matchedBoardHref = anchors.find((href) => normalizePath(href) === boardPath) || null;
      const htmlSnapshot = document.documentElement.innerHTML.toLowerCase();
      const textSnapshot = document.documentElement.innerText.toLowerCase();
      const hasBoardSection = textSnapshot.includes("доска, содержащая этот пин");
      const hasBoardTitle = boardTitle ? textSnapshot.includes(boardTitle) : false;
      const belongsToBoard =
        Boolean(matchedBoardHref) ||
        (boardPath && htmlSnapshot.includes(boardPath)) ||
        (hasBoardSection && hasBoardTitle);

      return {
        title: first(['meta[property="og:title"]', 'meta[name="twitter:title"]']) || document.title,
        note:
          first(['meta[property="og:description"]', 'meta[name="description"]']) ||
          first(["h1", "div[data-test-id='CloseupDetails'] span"], "text"),
        sourceUrl: sourceLink || null,
        imageUrl:
          first(['meta[property="og:image"]', 'meta[name="twitter:image"]']) || scriptImageUrl || null,
        videoUrl: first(['meta[property="og:video"]', 'meta[name="twitter:player:stream"]']),
        matchedBoardHref,
        belongsToBoard,
        boardMatchReason: matchedBoardHref
          ? "matched_board_link"
          : hasBoardSection && hasBoardTitle
            ? "matched_board_text"
            : boardPath && htmlSnapshot.includes(boardPath)
              ? "matched_board_html"
              : null,
      };
      }, { boardPath: targetBoardPath, boardTitle: targetBoardTitle });
    };

    let details = await readDetails();
    if (!details.belongsToBoard) {
      await sleep(1200);
      await page.waitForLoadState("networkidle", { timeout: 1500 }).catch(() => {});
      details = await readDetails();
    }

    return details;
  } finally {
    await page.close();
  }
}

function extensionFromContentType(contentType) {
  if (!contentType) {
    return ".bin";
  }
  if (contentType.includes("jpeg")) {
    return ".jpg";
  }
  if (contentType.includes("png")) {
    return ".png";
  }
  if (contentType.includes("webp")) {
    return ".webp";
  }
  if (contentType.includes("gif")) {
    return ".gif";
  }
  if (contentType.includes("mp4")) {
    return ".mp4";
  }
  return ".bin";
}

function extensionFromUrl(url) {
  try {
    const parsed = new URL(url);
    const ext = path.extname(parsed.pathname);
    return ext || null;
  } catch {
    return null;
  }
}

async function downloadFile(url, targetStem) {
  const response = await fetch(url, {
    headers: {
      "user-agent": USER_AGENT,
      referer: "https://www.pinterest.com/",
    },
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status} while downloading media`);
  }

  const ext = extensionFromUrl(url) || extensionFromContentType(response.headers.get("content-type"));
  const finalPath = `${targetStem}${ext}`;
  const buffer = Buffer.from(await response.arrayBuffer());
  await fsp.writeFile(finalPath, buffer);
  return finalPath;
}

function writeJson(filePath, payload) {
  fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), "utf8");
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function buildResultFolder(baseOutput, boardTitle, boardUrl) {
  const timestamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+/, "").replace("T", "_");
  const boardSlug = slugify(boardTitle);
  const rawSuffix = boardUrl.split("/").filter(Boolean).slice(-1)[0] || "board";
  let decodedSuffix = rawSuffix;
  try {
    decodedSuffix = decodeURIComponent(rawSuffix);
  } catch {
    decodedSuffix = rawSuffix;
  }
  const boardSuffix = slugify(decodedSuffix);
  const folder = path.resolve(baseOutput, `${boardSlug}_${boardSuffix}_${timestamp}`);
  ensureDir(folder);
  ensureDir(path.join(folder, "media"));
  return folder;
}

function loadExistingExport(resumeDir) {
  const resultFolder = path.resolve(resumeDir);
  const metadataPath = path.join(resultFolder, "metadata.json");
  const mediaFolder = path.join(resultFolder, "media");
  if (!fs.existsSync(metadataPath) || !fs.existsSync(mediaFolder)) {
    throw new Error("--resume-dir must point to an existing export folder containing metadata.json and media/");
  }

  const metadata = readJson(metadataPath);
  const items = Array.isArray(metadata.items) ? metadata.items : [];
  const itemMap = new Map();
  const downloadedPinIds = new Set();
  let nextSequence = 1;

  for (const item of items) {
    const itemKey = item.pin_id || item.pinterest_pin_url;
    if (!itemKey) {
      continue;
    }
    itemMap.set(itemKey, item);

    if (typeof item.sequence_number === "number" && item.sequence_number >= nextSequence) {
      nextSequence = item.sequence_number + 1;
    }

    if (item.status === "downloaded" && item.relative_file_path && item.pin_id) {
      const existingFile = path.join(resultFolder, item.relative_file_path);
      if (fs.existsSync(existingFile)) {
        downloadedPinIds.add(item.pin_id);
      }
    }
  }

  const existingMediaFiles = fs.readdirSync(mediaFolder, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
  for (const fileName of existingMediaFiles) {
    const match = fileName.match(/^(\d{4,})_/);
    if (match) {
      const sequence = Number.parseInt(match[1], 10);
      if (Number.isFinite(sequence) && sequence >= nextSequence) {
        nextSequence = sequence + 1;
      }
    }
  }

  return {
    resultFolder,
    mediaFolder,
    itemMap,
    downloadedPinIds,
    nextSequence,
    existingMediaCount: existingMediaFiles.length,
  };
}

function compressToZip(folderPath) {
  const zipPath = `${folderPath}.zip`;
  const escapedFolder = folderPath.replace(/'/g, "''");
  const escapedZip = zipPath.replace(/'/g, "''");
  const command =
    `if (Test-Path -LiteralPath '${escapedZip}') { Remove-Item -LiteralPath '${escapedZip}' -Force }\n` +
    `Compress-Archive -LiteralPath '${escapedFolder}\\*' -DestinationPath '${escapedZip}' -Force`;

  const result = spawnSync("powershell.exe", ["-NoProfile", "-Command", command], {
    stdio: "pipe",
    encoding: "utf8",
  });

  if (result.status !== 0) {
    throw new Error(result.stderr || "Compress-Archive failed");
  }

  return zipPath;
}

function buildMetadata(boardTitle, boardUrl, pinUrls, items, downloaded, reusedExisting, feedStats = {}) {
  const downloadedTotal = items.filter((item) => item.status === "downloaded" && item.relative_file_path).length;
  const filteredTotal = items.filter((item) => item.status === "filtered_out").length;
  const failedTotal = items.filter((item) => item.status === "failed" || item.status === "missing_media").length;
  const declaredPinCount = Number.isFinite(feedStats.declaredPinCount) ? feedStats.declaredPinCount : null;
  const feedPinCount = Number.isFinite(feedStats.feedPinCount) ? feedStats.feedPinCount : pinUrls.length;

  return {
    generated_at: new Date().toISOString(),
    mode: "unofficial_browser_automation",
    board: {
      title: boardTitle,
      url: boardUrl,
    },
    summary: {
      candidate_pin_links_found: pinUrls.length,
      board_declared_pin_count: declaredPinCount,
      pins_returned_by_board_feed: feedPinCount,
      pins_validated_for_board: downloadedTotal,
      files_downloaded_total: downloadedTotal,
      files_downloaded_new: downloaded,
      files_reused_existing: reusedExisting,
      pins_filtered_out: filteredTotal,
      files_failed_or_skipped: failedTotal,
    },
    items,
  };
}

function buildArchiveFolder(baseOutput, profileUrl) {
  const timestamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+/, "").replace("T", "_");
  const profileSlug = slugify(normalizeBoardPathFromUrl(profileUrl).split("/").filter(Boolean).join("-") || "profile");
  const folder = path.resolve(baseOutput, `${profileSlug}_all_${timestamp}`);
  ensureDir(folder);
  return folder;
}

async function downloadBoard(context, page, args, boardUrl, options = {}) {
  const outputRoot = options.outputRoot || args.output;
  const resumeDir = options.resumeDir || null;
  const shouldZip = options.zip ?? args.zip;
  const targetTotal = options.targetTotal ?? args.targetTotal;
  const targetBoardPath = normalizeBoardPathFromUrl(boardUrl);

  console.log("");
  console.log("Opening Pinterest board...");
  await maybeWaitForLogin(page, boardUrl);

  const boardTitle = await extractBoardTitle(page);
  console.log(`Board: ${boardTitle}`);
  console.log("Fetching exact pins from board feed...");
  const { boardId, declaredPinCount, feedItems } = await collectBoardPinsFast(
    page,
    boardUrl,
    targetBoardPath,
    args.maxPins
  );

  if (feedItems.length === 0) {
    throw new Error("No board pins were returned by the board feed.");
  }

  if (declaredPinCount && feedItems.length < declaredPinCount) {
    console.log(`Board feed returned ${feedItems.length} pin(s), while the board page declares ${declaredPinCount}.`);
  }

  const resumeState = resumeDir ? loadExistingExport(resumeDir) : null;
  const resultFolder = resumeState ? resumeState.resultFolder : buildResultFolder(outputRoot, boardTitle, boardUrl);
  const mediaFolder = resumeState ? resumeState.mediaFolder : path.join(resultFolder, "media");
  const itemMap = resumeState ? resumeState.itemMap : new Map();
  const downloadedPinIds = resumeState ? resumeState.downloadedPinIds : new Set();
  const currentFeedKeys = new Set(
    feedItems.map((item) => String(item.id) || item.seo_url || `/pin/${String(item.id)}/`)
  );
  const knownBoardPinIds = new Set([
    ...downloadedPinIds,
    ...feedItems.map((item) => String(item.id)),
  ]);
  let nextSequence = resumeState ? resumeState.nextSequence : 1;
  let downloaded = 0;
  let failed = 0;
  let reusedExisting = 0;
  let checkpointCounter = 0;

  if (resumeState) {
    for (const [itemKey, item] of itemMap.entries()) {
      if (item?.status === "downloaded") {
        continue;
      }
      if (!currentFeedKeys.has(itemKey)) {
        itemMap.delete(itemKey);
      }
    }
  }

  const persistMetadata = () => {
    const items = Array.from(itemMap.values()).sort((left, right) => {
      const leftSequence = typeof left.sequence_number === "number" ? left.sequence_number : Number.MAX_SAFE_INTEGER;
      const rightSequence = typeof right.sequence_number === "number" ? right.sequence_number : Number.MAX_SAFE_INTEGER;
      return leftSequence - rightSequence;
    });
    const metadata = buildMetadata(
      boardTitle,
      boardUrl,
      feedItems.map((item) => item.id),
      items,
      downloaded,
      reusedExisting,
      { boardId, declaredPinCount, feedPinCount: feedItems.length }
    );
    writeJson(path.join(resultFolder, "metadata.json"), metadata);
    return { items, metadata };
  };

  const currentTotalAtStart = resumeState ? resumeState.existingMediaCount : downloadedPinIds.size;
  const neededCount =
    targetTotal > 0
      ? Math.max(0, targetTotal - currentTotalAtStart)
      : Number.MAX_SAFE_INTEGER;

  const jobs = [];
  for (const item of feedItems) {
    const pinId = String(item.id);
    const itemKey = pinId || item.seo_url || `/pin/${pinId}/`;
    if (pinId && downloadedPinIds.has(pinId)) {
      reusedExisting += 1;
      continue;
    }
    if (jobs.length >= neededCount) {
      break;
    }
    jobs.push({ item, itemKey, pinId });
  }

  const fallbackTarget =
    declaredPinCount && declaredPinCount > knownBoardPinIds.size
      ? Math.min(neededCount - jobs.length, declaredPinCount - knownBoardPinIds.size)
      : 0;

  if (fallbackTarget > 0) {
    const fallbackMatches = await collectFallbackPins(
      context,
      page,
      boardUrl,
      targetBoardPath,
      boardTitle,
      knownBoardPinIds,
      fallbackTarget,
      declaredPinCount
    );

    for (const match of fallbackMatches) {
      if (jobs.length >= neededCount) {
        break;
      }
      jobs.push({
        item: null,
        itemKey: match.pinId,
        pinId: match.pinId,
        fallback: match,
      });
    }
  }

  console.log(`Preparing ${feedItems.length} exact board pin(s)...`);
  console.log(`Downloading ${jobs.length} new pin(s) with concurrency ${args.concurrency}...`);

  let completedJobs = 0;
  await runWithConcurrency(jobs, args.concurrency, async ({ item, itemKey, pinId, fallback }) => {
    try {
      const mediaUrl = fallback ? fallback.mediaUrl : extractMediaUrlFromFeedItem(item);
      if (!mediaUrl) {
        failed += 1;
        itemMap.set(itemKey, {
          sequence_number: null,
          pin_id: pinId,
          pin_title: fallback ? fallback.title : item.title || item.grid_title || null,
          pin_note: fallback ? fallback.note : item.description || item.unauth_on_page_description || null,
          source_url: fallback ? fallback.sourceUrl : item.link || null,
          pinterest_pin_url: fallback ? fallback.pinUrl : `https://ru.pinterest.com/pin/${pinId}/`,
          source_media_url: null,
          relative_file_path: null,
          status: "missing_media",
          error: fallback
            ? "Slow fallback validated the pin, but no downloadable media URL was exposed."
            : "No downloadable media URL was exposed by the board feed item.",
        });
        return;
      }

      const existingItem = itemMap.get(itemKey);
      const sequenceNumber =
        existingItem && typeof existingItem.sequence_number === "number" ? existingItem.sequence_number : nextSequence++;
      const targetStem = path.join(
        mediaFolder,
        `${String(sequenceNumber).padStart(4, "0")}_${sanitizeFilename(pinId || "pin")}`
      );
      const savedFile = await downloadFile(mediaUrl, targetStem);
      downloaded += 1;
      downloadedPinIds.add(pinId);
      itemMap.set(itemKey, {
        sequence_number: sequenceNumber,
        pin_id: pinId,
        pin_title: fallback ? fallback.title : item.title || item.grid_title || null,
        pin_note: fallback ? fallback.note : item.description || item.unauth_on_page_description || null,
        source_url: fallback ? fallback.sourceUrl : item.link || null,
        pinterest_pin_url: fallback ? fallback.pinUrl : `https://ru.pinterest.com/pin/${pinId}/`,
        source_media_url: mediaUrl,
        relative_file_path: path.relative(resultFolder, savedFile).replace(/\\/g, "/"),
        status: "downloaded",
        error: null,
      });
    } catch (error) {
      failed += 1;
      itemMap.set(itemKey, {
        sequence_number: null,
        pin_id: pinId,
        pin_title: fallback ? fallback.title : item.title || item.grid_title || null,
        pin_note: fallback ? fallback.note : item.description || item.unauth_on_page_description || null,
        source_url: fallback ? fallback.sourceUrl : item.link || null,
        pinterest_pin_url: fallback ? fallback.pinUrl : `https://ru.pinterest.com/pin/${pinId}/`,
        source_media_url: null,
        relative_file_path: null,
        status: "failed",
        error: error.message,
      });
    } finally {
      completedJobs += 1;
      renderProgress(
        "Downloading",
        completedJobs,
        Math.max(jobs.length, 1),
        `new ${downloaded} | reused ${reusedExisting} | failed ${failed}`
      );
      checkpointCounter += 1;
      if (checkpointCounter >= 25 || (downloaded > 0 && downloaded % 10 === 0)) {
        persistMetadata();
        checkpointCounter = 0;
      }
    }
  });

  process.stdout.write("\n");

  const { metadata } = persistMetadata();
  const downloadedTotal = metadata.summary.files_downloaded_total;
  const failedTotal = metadata.summary.files_failed_or_skipped;

  let finalPath = resultFolder;
  if (shouldZip) {
    finalPath = compressToZip(resultFolder);
  }

  console.log("Completed.");
  console.log(`Candidate pin links found: ${feedItems.length}`);
  console.log(`Pins validated for this board: ${downloadedTotal}`);
  console.log(`New files downloaded: ${downloaded}`);
  console.log(`Existing files reused: ${reusedExisting}`);
  console.log(`Files skipped or failed: ${failedTotal}`);
  console.log(`Result path: ${path.resolve(finalPath)}`);

  return {
    boardTitle,
    boardUrl,
    declaredPinCount,
    feedPinCount: feedItems.length,
    downloadedTotal,
    downloadedNew: downloaded,
    reusedExisting,
    failedTotal,
    finalPath: path.resolve(finalPath),
  };
}

async function run() {
  const args = parseArgs(process.argv.slice(2));
  const stateDir = path.resolve(args.stateDir);
  ensureDir(stateDir);
  const storageStatePath = path.join(stateDir, "storage-state.json");
  const hasStorageState = hasSavedSession(stateDir);
  const shouldRunHeadless = args.showBrowser ? false : args.headless || hasStorageState;
  const browser = await chromium.launch({
    channel: "msedge",
    headless: shouldRunHeadless,
  });
  const context = await browser.newContext({
    storageState: hasStorageState ? storageStatePath : undefined,
    viewport: { width: 1440, height: 1080 },
    userAgent: USER_AGENT,
  });

  const page = context.pages()[0] || (await context.newPage());

  try {
    console.log("Opening Pinterest...");
    console.log(`Browser mode: ${shouldRunHeadless ? "headless" : "visible"}`);

    if (args.boardUrl) {
      const result = await downloadBoard(context, page, args, args.boardUrl, {
        resumeDir: args.resumeDir,
        zip: args.zip,
      });
      await context.storageState({ path: storageStatePath });
      return result;
    }

    let profileUrl = args.profileUrl;
    if (!profileUrl) {
      profileUrl = await promptLine("Enter Pinterest profile URL to scan boards: ");
    }
    if (!profileUrl) {
      throw new Error("Interactive mode requires a profile URL when --board-url is not provided.");
    }

    await maybeWaitForLogin(page, profileUrl);
    await context.storageState({ path: storageStatePath });

    const boards = await collectBoardsFromProfile(page, profileUrl);
    if (boards.length === 0) {
      throw new Error("No boards were found on the provided profile page.");
    }

    const selectedBoards = await chooseBoardsInteractively(boards);
    const isBatch = selectedBoards.length > 1;
    const batchOutputRoot = isBatch ? buildArchiveFolder(args.output, profileUrl) : args.output;
    const results = [];

    for (const board of selectedBoards) {
      const result = await downloadBoard(context, page, args, board.url, {
        outputRoot: batchOutputRoot,
        zip: false,
      });
      results.push(result);
      await context.storageState({ path: storageStatePath });
    }

    let finalBatchPath = null;
    if (isBatch && args.zip) {
      finalBatchPath = compressToZip(batchOutputRoot);
    }

    console.log("");
    console.log("Archive summary:");
    console.log(`Boards selected: ${selectedBoards.length}`);
    console.log(`Total files downloaded: ${results.reduce((sum, item) => sum + item.downloadedNew, 0)}`);
    console.log(`Total files reused: ${results.reduce((sum, item) => sum + item.reusedExisting, 0)}`);
    console.log(`Total failures: ${results.reduce((sum, item) => sum + item.failedTotal, 0)}`);
    console.log(`Result path: ${path.resolve(finalBatchPath || (results.length === 1 ? results[0].finalPath : batchOutputRoot))}`);
  } finally {
    await context.close();
    await browser.close();
  }
}

run().catch((error) => {
  console.error(`Error: ${error.message}`);
  process.exit(1);
});
