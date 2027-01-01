importScripts("shared.js");

async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  if (contexts.length) return;
  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: ["AUDIO_PLAYBACK"],
    justification: "chibi-ttsで合成した読み上げ音声を再生するため"
  });
}
const LOG_MAX_ENTRIES = 40;
const LOG_FLUSH_DELAY_MS = 500;
let logChain = Promise.resolve();
let logBuffer = [];
let logFlushTimer = null;
function flushLogs() {
  if (logFlushTimer !== null) {
    clearTimeout(logFlushTimer);
    logFlushTimer = null;
  }
  if (!logBuffer.length) return;
  const batch = logBuffer;
  logBuffer = [];
  logChain = logChain.then(async () => {
    const { offscreenLog = [] } = await chrome.storage.local.get({ offscreenLog: [] });
    await chrome.storage.local.set({ offscreenLog: offscreenLog.concat(batch).slice(-LOG_MAX_ENTRIES) });
  }).catch(() => {});
}
function enqueueLog(entry) {
  logBuffer.push(entry);
  if (logBuffer.length > LOG_MAX_ENTRIES) logBuffer = logBuffer.slice(-LOG_MAX_ENTRIES);
  if (logFlushTimer === null) {
    logFlushTimer = setTimeout(flushLogs, LOG_FLUSH_DELAY_MS);
  }
}
let initChain = Promise.resolve();
function ensureOffscreenOnce() {
  const attempt = initChain.then(ensureOffscreen);
  initChain = attempt.catch(() => {});
  return attempt;
}
const OFFSCREEN_SEND_MAX_ATTEMPTS = 5;
const OFFSCREEN_SEND_RETRY_MS = 300;
let forwardChain = Promise.resolve();
let stopEpoch = 0;
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
async function sendToOffscreenWithRetry(payload, shouldSend = () => true) {
  let lastErr;
  for (let attempt = 1; attempt <= OFFSCREEN_SEND_MAX_ATTEMPTS; attempt++) {
    try {
      await ensureOffscreenOnce();
      if (!shouldSend()) return { ok: true };
      return await chrome.runtime.sendMessage(payload);
    } catch (e) {
      lastErr = e;
      if (attempt < OFFSCREEN_SEND_MAX_ATTEMPTS) {
        await delay(OFFSCREEN_SEND_RETRY_MS);
      }
    }
  }
  throw lastErr;
}
function forwardToOffscreen(msg, sender, receivedStopEpoch) {
  const job = forwardChain.then(async () => {
    if (msg.type === "speak" && receivedStopEpoch !== stopEpoch) return { ok: true };
    const { volume = 100, speed = 1, reader = "chibi-yomi" } = await chrome.storage.local.get({ volume: 100, speed: 1, reader: "chibi-yomi" });
    const clampedVolume = Number.isFinite(Number(volume)) ? Math.max(0, Math.min(200, Number(volume))) : 100;
    const clampedSpeed = globalThis.clampSpeed(speed);
    const normalizedReader = globalThis.normalizeReader(reader);
    return sendToOffscreenWithRetry({
      ...msg,
      target: "offscreen",
      volume: clampedVolume / 100,
      speed: clampedSpeed,
      reader: normalizedReader,
      tabId: sender?.tab?.id
    }, () => msg.type !== "speak" || receivedStopEpoch === stopEpoch);
  });
  forwardChain = job.then(() => {}, () => {});
  return job;
}
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "offLog") {
    enqueueLog(msg.entry);
    return;
  }
  if (msg?.type === "speakState") {
    if (typeof msg.tabId === "number") {
      chrome.tabs.sendMessage(msg.tabId, { type: "speakState", state: msg.state, id: msg.id }).catch(() => {});
    }
    return;
  }
  if (msg?.target === "offscreen") return; // offscreen宛は素通り
  const receivedStopEpoch = stopEpoch;
  if (msg?.type === "stop") {
    stopEpoch++;
    chrome.tabs.query({}, (tabs) => {
      if (chrome.runtime.lastError || !tabs) return;
      for (const tab of tabs) if (tab.id) chrome.tabs.sendMessage(tab.id, { type: "stop" }).catch(() => {});
    });
    // 新しいstopに追い越された古いstopのリトライが、停止後の発話を止めないようにする。
    const myStopEpoch = stopEpoch;
    const stopJob = sendToOffscreenWithRetry({ type: "stop", target: "offscreen" }, () => myStopEpoch === stopEpoch);
    forwardChain = stopJob.then(() => {}, () => {});
    stopJob
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  forwardToOffscreen(msg, sender, receivedStopEpoch)
    .then(sendResponse)
    .catch((e) => sendResponse({ ok: false, error: String(e) }));
  return true;
});
chrome.runtime.onInstalled.addListener(() => {
  chrome.tabs.query({ url: ["https://muse.ai/*", "https://*.muse.ai/*"] }, (tabs) => {
    if (chrome.runtime.lastError || !tabs) return;
    for (const tab of tabs) {
      if (!tab.id) continue;
      chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["shared.js", "content.js"] }).catch(() => {});
    }
  });
});
