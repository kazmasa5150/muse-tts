const $ = (id) => document.getElementById(id);
let userDictionaryTimer = null;
let userDictionaryPending = null;
let userDictionarySaving = 0;
let userDictionaryRetryCount = 0;
async function renderLog() {
  const { debugLog = [], offscreenLog = [] } = await chrome.storage.local.get({ debugLog: [], offscreenLog: [] });
  const lines = debugLog.map((e) => {
    const attrs = Object.entries(e.attrs || {}).map(([k, v]) => `${k}="${v}"`).join(" ");
    return `${e.time} [${e.kind}] <${e.tag}> ${attrs} ${e.text}`;
  });
  if (offscreenLog.length) {
    lines.push("--- 再生側 ---");
    for (const e of offscreenLog) lines.push(`${e.time} [${e.kind}] ${e.text}`);
  }
  $("log").textContent = lines.length ? lines.join("\n") : "（まだなし）";
  $("log").scrollTop = $("log").scrollHeight;
}
async function init() {
  $("version").textContent = "v" + chrome.runtime.getManifest().version;
  const s = await chrome.storage.local.get({ enabled: false, voice: "mio", reader: "chibi-yomi", selector: "", volume: 100, speed: 1, userDictionary: "" });
  $("volumeRange").value = s.volume; $("volumeNum").value = s.volume;
  const speed = globalThis.clampSpeed(s.speed);
  $("speedRange").value = speed; $("speedNum").value = speed.toFixed(2);
  $("enabled").checked = s.enabled;
  $("voice").value = s.voice;
  $("reader").value = globalThis.normalizeReader(s.reader);
  $("selector").value = s.selector;
  $("userDictionary").value = s.userDictionary || "";
  renderLog();
  chrome.storage.onChanged.addListener((changes) => {
    if (changes.debugLog || changes.offscreenLog) renderLog();
    if (changes.reader) $("reader").value = globalThis.normalizeReader(changes.reader.newValue);
    if (changes.selector) $("selector").value = changes.selector.newValue || "";
    if (changes.userDictionary && userDictionaryPending === null && !userDictionaryTimer && userDictionarySaving === 0) {
      const next = changes.userDictionary.newValue || "";
      if ($("userDictionary").value !== next) $("userDictionary").value = next;
    }
  });
}
let enabledToggleSeq = 0;
$("enabled").addEventListener("change", async (e) => {
  const enabled = e.target.checked;
  const seq = ++enabledToggleSeq;
  try {
    await chrome.storage.local.set({ enabled });
  } catch (error) {
    if (seq !== enabledToggleSeq) return;
    e.target.checked = !enabled;
    $("status").textContent = "失敗: " + error;
    return;
  }
  if (seq !== enabledToggleSeq) return;
  if (!enabled) {
    $("status").textContent = "";
    return;
  }
  try {
    $("status").textContent = "モデル準備中…（初回は約10MB取得）";
    const res = await chrome.runtime.sendMessage({ type: "warmup", voice: $("voice").value, reader: globalThis.normalizeReader($("reader").value) });
    if (!res?.ok) throw new Error(res?.error || "モデル準備に失敗しました");
    // 素早くOFFに戻されていたら、先行warmupの結果でステータスを上書きしない。
    if (seq === enabledToggleSeq && $("enabled").checked) $("status").textContent = "準備完了";
  } catch (error) {
    if (seq === enabledToggleSeq && $("enabled").checked) $("status").textContent = "失敗: " + error;
  }
});
function warmupSelectedVoice() {
  if (!$("enabled").checked) return;
  chrome.runtime.sendMessage({
    type: "warmup",
    voice: $("voice").value,
    reader: globalThis.normalizeReader($("reader").value)
  }).catch(() => {});
}
$("voice").addEventListener("change", async (e) => {
  try {
    await chrome.storage.local.set({ voice: e.target.value });
  } catch (error) {
    $("status").textContent = "失敗: " + error;
    return;
  }
  warmupSelectedVoice();
});
$("reader").addEventListener("change", async (e) => {
  const reader = globalThis.normalizeReader(e.target.value);
  try {
    await chrome.storage.local.set({ reader });
  } catch (error) {
    $("status").textContent = "失敗: " + error;
    return;
  }
  warmupSelectedVoice();
});
$("test").addEventListener("click", async () => {
  try {
    $("status").textContent = "合成中…";
    const res = await chrome.runtime.sendMessage({ type: "speak", text: "こんにちは。ヤッチョだよ。読み上げのテストだよ。", voice: $("voice").value, reader: globalThis.normalizeReader($("reader").value) });
    if (!res?.ok) throw new Error(res?.error || "テスト再生に失敗しました");
    $("status").textContent = "";
  } catch (error) {
    $("status").textContent = "失敗: " + error;
  }
});
$("stop").addEventListener("click", async () => {
  try {
    const res = await chrome.runtime.sendMessage({ type: "stop" });
    if (!res?.ok) throw new Error(res?.error || "停止に失敗しました");
  } catch (error) {
    $("status").textContent = "失敗: " + error;
  }
});
$("save").addEventListener("click", async () => {
  try {
    await chrome.storage.local.set({ selector: $("selector").value.trim() });
  } catch (error) {
    $("status").textContent = "失敗: " + error;
    return;
  }
  $("status").textContent = "保存したよ。ページを再読み込みしてね。";
});
$("picker").addEventListener("click", async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) { $("status").textContent = "タブが見つからないよ。"; return; }
  try {
    await chrome.tabs.sendMessage(tab.id, { type: "startPicker" });
    window.close();
  } catch {
    $("status").textContent = "Museのページで実行してね（ページ再読み込みも試してね）。";
  }
});
$("copyLog").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("log").textContent);
    $("status").textContent = "ログをコピーしたよ。";
  } catch (error) {
    $("status").textContent = "失敗: " + error;
  }
});
$("clearLog").addEventListener("click", async () => {
  try {
    await chrome.storage.local.set({ debugLog: [], offscreenLog: [] });
  } catch (error) {
    $("status").textContent = "失敗: " + error;
    return;
  }
  renderLog();
});
init();

async function setVolume(v) {
  v = Math.max(0, Math.min(200, Math.round(Number(v) || 0)));
  $("volumeRange").value = v; $("volumeNum").value = v;
  try {
    await chrome.storage.local.set({ volume: v });
  } catch (error) {
    $("status").textContent = "失敗: " + error;
    return;
  }
  chrome.runtime.sendMessage({ type: "volume" }).catch(() => {});
}
$("volumeRange").addEventListener("input", (e) => setVolume(e.target.value));
$("volumeNum").addEventListener("change", (e) => {
  const value = e.target.value;
  if (!value.trim() || !Number.isFinite(Number(value))) {
    e.target.value = $("volumeRange").value;
    return;
  }
  setVolume(value);
});
async function setSpeed(v) {
  v = globalThis.clampSpeed(v);
  $("speedRange").value = v; $("speedNum").value = v.toFixed(2);
  try {
    await chrome.storage.local.set({ speed: v });
  } catch (error) {
    $("status").textContent = "失敗: " + error;
    return;
  }
  chrome.runtime.sendMessage({ type: "speed", speed: v }).catch(() => {});
}
$("speedRange").addEventListener("input", (e) => setSpeed(e.target.value));
$("speedNum").addEventListener("change", (e) => {
  const value = e.target.value;
  if (!value.trim() || !Number.isFinite(Number(value))) {
    e.target.value = Number($("speedRange").value).toFixed(2);
    return;
  }
  setSpeed(value);
});
async function saveUserDictionary() {
  if (userDictionaryTimer) { clearTimeout(userDictionaryTimer); userDictionaryTimer = null; }
  if (userDictionaryPending === null) return;
  const value = userDictionaryPending;
  userDictionaryPending = null;
  userDictionarySaving++;
  try {
    await chrome.storage.local.set({ userDictionary: value });
    userDictionaryRetryCount = 0;
  } catch (error) {
    $("status").textContent = "失敗: " + error;
    if (userDictionaryPending === null) {
      userDictionaryPending = value;
      if (userDictionaryRetryCount < 5) {
        userDictionaryRetryCount++;
        if (userDictionaryTimer) clearTimeout(userDictionaryTimer);
        userDictionaryTimer = setTimeout(saveUserDictionary, 2000);
      }
    }
  } finally {
    userDictionarySaving--;
  }
}
$("userDictionary").addEventListener("input", (e) => {
  userDictionaryPending = e.target.value;
  userDictionaryRetryCount = 0;
  if (userDictionaryTimer) clearTimeout(userDictionaryTimer);
  userDictionaryTimer = setTimeout(saveUserDictionary, 300);
});
// ポップアップを閉じる直前の入力を取りこぼさないよう、未保存分を流す。
window.addEventListener("pagehide", saveUserDictionary);
