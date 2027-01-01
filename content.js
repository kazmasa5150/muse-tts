(() => {
const GENERATION = (window.__yachiyoTtsGeneration || 0) + 1;
window.__yachiyoTtsGeneration = GENERATION;
const isCurrentGeneration = () => window.__yachiyoTtsGeneration === GENERATION;
// 再注入時に旧世代のリスナーを蓄積させない。DOMリスナーは AbortController で一括解除し、
// chrome.* のリスナーと MutationObserver は前世代の参照を保持して明示的に外す。
if (window.__yachiyoTtsAbort) { try { window.__yachiyoTtsAbort.abort(); } catch {} }
const abortController = new AbortController();
window.__yachiyoTtsAbort = abortController;
const listenerSignal = abortController.signal;
if (window.__yachiyoTtsOnMessage) { try { chrome.runtime.onMessage.removeListener(window.__yachiyoTtsOnMessage); } catch {} }
if (window.__yachiyoTtsOnStorageChanged) { try { chrome.storage.onChanged.removeListener(window.__yachiyoTtsOnStorageChanged); } catch {} }
if (window.__yachiyoTtsObserver) { try { window.__yachiyoTtsObserver.disconnect(); } catch {} }
if (window.__yachiyoTtsComposerTimer) { clearInterval(window.__yachiyoTtsComposerTimer); }

// Museのアシスタント返信を検出し、確定した文から順に読み上げへ送る。
// 検出は2方式: (A) セレクタ方式 (B) セレクタに依存しないヒューリスティック方式。
// どちらかで検出できれば読み上げる。重複はテキスト単位で防ぐ。
const DEFAULT_SELECTORS = [
  '[data-message-author-role="assistant"]',
  '[data-role="assistant"]',
  '[data-author="assistant"]',
  '.assistant-message',
  '[class*="assistantMessage"]',
  '[class*="AssistantMessage"]'
];
let settings = { enabled: false, voice: "mio", reader: "chibi-yomi", selector: "", userDictionary: "" };
const state = new WeakMap(); // element -> { spoken: number, seenText: string }
const spokenTexts = new Map(); // 読み上げ済みテキスト -> 時刻（短時間の重複だけ防ぐ）
let initialized = false;
let pageStartAt = Date.now();
// 送信したユーザー入力の履歴（自分の発言を読み上げないため）。
// 間欠的に自分の発言を読んでしまう問題への対策として、単一の直近値ではなく
// 直近複数件を保持し、段落・文単位の断片でも照合する。
const submissions = []; // { text, fragments:Set, at, known:Set }
// これまでに画面で見たブロックのテキスト。送信時点のスナップショットと照合し、
// 送信後の再描画で戻ってきた過去の発言を新しい返信と誤認しないために使う。
const knownBlockKeys = new Set();
function recordSubmission(text, how) {
  if (!isCurrentGeneration()) return;
  const t = (text || "").trim();
  if (!t) return;
  const fragments = new Set();
  for (const part of t.split(/\n+/)) {
    const p = normKey(normalizeText(part));
    if (p.length >= 8) fragments.add(p);
    for (const sent of part.split(/(?<=[。！？!?])/)) {
      const q = normKey(normalizeText(sent));
      if (q.length >= 4) fragments.add(q);
    }
  }
  submissions.push({ text: normKey(normalizeText(t)), fragments, at: Date.now(), known: new Set(knownBlockKeys) });
  while (submissions.length > 10) submissions.shift();
  debugLog("submit:" + how, null, t.slice(0, 80));
  // 次のメッセージを送信した時点で、まだ読み始めていない古い保留バッチを破棄する。
  // 入力欄クリア検出など送信記録はDOM出現より遅れる場合があるため、
  // 開始から1秒以上経過した保留だけを対象にして新着返信の誤破棄を防ぐ。
  if (pendingBatch.size > 0 && batchStartedAt > 0 && Date.now() - batchStartedAt >= SUBMIT_DISCARD_AGE_MS) {
    discardPendingBatch("submit", true);
  }
}

// ---------- デバッグログ（ローカル保存のみ、ポップアップで表示） ----------
// 未保存分だけを保持し、保存時に既存ログへ追記する。タブごとのバッファを
// 丸ごと書き戻すと複数タブで互いのログを上書き消去してしまうため。
const debugPending = [];
let debugTimer = null;
let debugFlushChain = Promise.resolve();
let debugRetryCount = 0;
function flushDebugLog() {
  if (debugTimer !== null) {
    clearTimeout(debugTimer);
    debugTimer = null;
  }
  if (!isCurrentGeneration() || debugPending.length === 0) return debugFlushChain;
  debugFlushChain = debugFlushChain.then(async () => {
    if (!isCurrentGeneration() || debugPending.length === 0) return;
    const batch = debugPending.splice(0);
    try {
      const stored = await chrome.storage.local.get({ debugLog: [] });
      if (!isCurrentGeneration()) return;
      const existing = Array.isArray(stored.debugLog) ? stored.debugLog : [];
      await chrome.storage.local.set({ debugLog: existing.concat(batch).slice(-40) });
      debugRetryCount = 0;
    } catch {
      if (!isCurrentGeneration()) return;
      debugPending.unshift(...batch);
      if (debugPending.length > 40) debugPending.splice(0, debugPending.length - 40);
      if (debugRetryCount < 5) {
        debugRetryCount++;
        const delay = 500 * (2 ** (debugRetryCount - 1));
        if (debugTimer !== null) clearTimeout(debugTimer);
        debugTimer = setTimeout(flushDebugLog, delay);
      }
    }
  });
  return debugFlushChain;
}
function debugLog(kind, el, text) {
  if (!isCurrentGeneration()) return;
  const attrs = {};
  if (el && el.attributes) {
    for (const a of el.attributes) {
      if (a.name === "class" || a.name === "id" || a.name.startsWith("data-") || a.name === "role") {
        attrs[a.name] = String(a.value).slice(0, 120);
      }
    }
  }
  debugPending.push({
    time: new Date().toLocaleTimeString("ja-JP"),
    kind,
    tag: el ? el.tagName.toLowerCase() : "",
    attrs,
    text: (text || "").slice(0, 80)
  });
  if (debugPending.length > 40) debugPending.splice(0, debugPending.length - 40);
  clearTimeout(debugTimer);
  debugTimer = setTimeout(flushDebugLog, 500);
}

// ---------- テキスト整形 ----------
function cleanText(el) {
  const clone = el.cloneNode(true);
  clone.querySelectorAll("pre, code, table, button, svg, [aria-hidden='true']").forEach((n) => n.remove());
  clone.querySelectorAll("br").forEach((n) => n.replaceWith("\n"));
  clone.querySelectorAll("p, div, li, blockquote, h1, h2, h3, h4, h5, h6").forEach((n) => {
    n.insertBefore(document.createTextNode("\n"), n.firstChild);
    n.appendChild(document.createTextNode("\n"));
  });
  let text = clone.textContent || "";
  return normalizeText(text);
}
function normalizeText(text) {
  return text
    .replace(/https?:\/\/\S+/g, "リンク")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\*\*([^*]*)\*\*/g, "$1")
    .replace(/^#{1,6}\s*/gm, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
const normKey = (t) => t.replace(/\s+/g, " ").trim();

// ユーザー辞書（表記=読み、1行1件）をコンパイルし、1パスで置換する。
function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function compileUserDictionary(raw) {
  const map = new Map();
  if (typeof raw === "string") {
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const eqIdx = trimmed.search(/[=＝]/);
      if (eqIdx === -1) continue;
      const term = trimmed.slice(0, eqIdx).trim();
      const reading = trimmed.slice(eqIdx + 1).trim();
      if (!term || !reading) continue;
      map.set(term.toLowerCase(), { term, reading });
    }
  }
  if (map.size === 0) return null;
  const entries = [...map.values()].sort((a, b) => b.term.length - a.term.length);
  const pattern = entries.map(({ term }) => {
    const startBound = /^[A-Za-z0-9]/.test(term) ? "(?<![A-Za-z0-9_])" : "";
    const endBound = /[A-Za-z0-9]$/.test(term) ? "(?![A-Za-z0-9_])" : "";
    return `${startBound}${escapeRegExp(term)}${endBound}`;
  }).join("|");
  return { regex: new RegExp(pattern, "gi"), map };
}
let compiledUserDictionary = null;
function applyUserDictionary(text, dict = compiledUserDictionary) {
  if (!dict || !text) return text;
  return text.replace(dict.regex, (m) => {
    const entry = dict.map.get(m.toLowerCase());
    return entry ? entry.reading : m;
  });
}

// 数字+助数詞は漢数字の方がアクセントが自然なため合成前に変換する。
// 日付・時刻（年月日時分秒）と、100%や0.4.2のような表記は変換しない。
function toKanjiNumber(n) {
  if (n === 0) return "零";
  if (n > 99999999) return String(n);
  if (n >= 10000) {
    // 8桁まで（億の位は助数詞側で表すため、ここでは万の位まで組み立てる）
    let out = toKanjiNumber(Math.floor(n / 10000)) + "万";
    const rest = n % 10000;
    if (rest > 0) out += toKanjiNumber(rest);
    return out;
  }
  const digits = "一二三四五六七八九";
  const units = ["", "十", "百", "千"];
  let out = "";
  const s = String(n);
  for (let i = 0; i < s.length; i++) {
    const d = Number(s[i]);
    const unit = units[s.length - 1 - i];
    if (d === 0) continue;
    if (!(d === 1 && unit)) out += digits[d - 1];
    out += unit;
  }
  return out;
}
const COUNTER_RE = /(?<![0-9０-９.,，])((?:[0-9０-９]{1,3}(?:[,，][0-9０-９]{3})+)|[0-9０-９]{1,4})(?=(文目|段落目|回目|段落|文字|個|本|人|枚|冊|台|匹|頭|羽|歳|才|円|万|億|文|回|名|件|種|色|階|番|位|点|問|章|節|巻|話|行|列|度|倍|割|つ))/g;
function convertNumbers(text) {
  return text.replace(COUNTER_RE, (m, digits, counter) => {
    const normalized = digits
      .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
      .replace(/[,，]/g, "");
    const n = Number(normalized);
    if (!Number.isFinite(n) || n > 99999999) return m;
    if ((counter === "万" || counter === "億") && n >= 10000) return m;
    return toKanjiNumber(n);
  });
}

// ---------- 読み上げ中ハイライト（CSS Custom Highlight API） ----------
const HIGHLIGHT_NAME = "yachiyo-speaking";
const HIGHLIGHT_EXCLUDED = "pre, code, table, button, svg, [aria-hidden='true']";
let nextUtteranceId = 1;
const utterances = new Map(); // id -> { el, text }
const activeHighlights = new Map(); // id -> { range, timer }
const lastMatchEnd = new WeakMap(); // el -> last matched raw end index
let highlightStyleInjected = false;

function supportsHighlight() {
  return typeof CSS !== "undefined" && !!CSS.highlights && typeof Highlight === "function";
}
// 再注入時は旧世代の clearHighlight / syncHighlights を世代ガードで止めるため、
// 旧世代が残した共有ハイライトエントリを新世代の開始時（activeHighlightsが空の間）に消去する。
if (supportsHighlight()) CSS.highlights.delete(HIGHLIGHT_NAME);
function ensureHighlightStyle() {
  if (highlightStyleInjected || !supportsHighlight()) return;
  highlightStyleInjected = true;
  const style = document.createElement("style");
  style.dataset.yachiyoTts = "highlight";
  style.textContent = `::highlight(${HIGHLIGHT_NAME}) { background-color: rgba(255, 224, 102, 0.38); }`;
  (document.head || document.documentElement).appendChild(style);
}
function syncHighlights() {
  if (!isCurrentGeneration() || !supportsHighlight()) return;
  if (activeHighlights.size === 0) {
    CSS.highlights.delete(HIGHLIGHT_NAME);
    return;
  }
  const ranges = [...activeHighlights.values()].map((h) => h.range);
  CSS.highlights.set(HIGHLIGHT_NAME, new Highlight(...ranges));
}
function rangesOverlap(a, b) {
  try {
    return a.compareBoundaryPoints(Range.END_TO_START, b) < 0 &&
      a.compareBoundaryPoints(Range.START_TO_END, b) > 0;
  } catch {
    return false;
  }
}
function isRangeFree(range) {
  for (const h of activeHighlights.values()) {
    if (rangesOverlap(range, h.range)) return false;
  }
  return true;
}
function collectTextData(el) {
  const segments = [];
  let raw = "";
  let compact = "";
  const compactMap = [];
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.nodeValue) return NodeFilter.FILTER_REJECT;
      const parent = node.parentElement;
      if (parent && parent.closest(HIGHLIGHT_EXCLUDED)) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    }
  });
  let node;
  while ((node = walker.nextNode())) {
    const val = node.nodeValue;
    const start = raw.length;
    raw += val;
    segments.push({ node, start, end: raw.length });
    for (let i = 0; i < val.length; i++) {
      if (!/\s/.test(val[i])) {
        compact += val[i];
        compactMap.push({ node, offset: i, rawIdx: start + i });
      }
    }
  }
  return { segments, raw, compact, compactMap };
}
function rawRangeToDom(segments, startIdx, endIdx) {
  if (endIdx <= startIdx) return null;
  let startSeg = null;
  let endSeg = null;
  for (const seg of segments) {
    if (!startSeg && startIdx >= seg.start && startIdx < seg.end) startSeg = seg;
    if (endIdx > seg.start && endIdx <= seg.end) { endSeg = seg; break; }
  }
  if (!startSeg || !endSeg || !startSeg.node.isConnected || !endSeg.node.isConnected) return null;
  try {
    const range = document.createRange();
    range.setStart(startSeg.node, startIdx - startSeg.start);
    range.setEnd(endSeg.node, endIdx - endSeg.start);
    return range;
  } catch {
    return null;
  }
}
function compactRangeToDom(compactMap, startIdx, endIdx) {
  if (endIdx <= startIdx || startIdx < 0 || endIdx > compactMap.length) return null;
  const s = compactMap[startIdx];
  const e = compactMap[endIdx - 1];
  if (!s || !e || !s.node.isConnected || !e.node.isConnected) return null;
  try {
    const range = document.createRange();
    range.setStart(s.node, s.offset);
    range.setEnd(e.node, e.offset + 1);
    return range;
  } catch {
    return null;
  }
}
function pickBestCandidate(candidates, prevEnd) {
  if (!candidates.length) return null;
  const afterPrevFree = candidates.find((c) => c.sortPos >= prevEnd && isRangeFree(c.range));
  if (afterPrevFree) return afterPrevFree;
  const anyFree = candidates.find((c) => isRangeFree(c.range));
  if (anyFree) return anyFree;
  return candidates[0];
}
function findSentenceRange(el, text) {
  if (!el || !el.isConnected) return null;
  const needle = (text || "").trim();
  if (!needle) return null;
  const { segments, raw, compact, compactMap } = collectTextData(el);
  if (!raw) return null;
  const prevEnd = lastMatchEnd.get(el) || 0;

  // 1. 原文の完全一致
  const exact = [];
  let idx = 0;
  while ((idx = raw.indexOf(needle, idx)) !== -1) {
    const end = idx + needle.length;
    const range = rawRangeToDom(segments, idx, end);
    if (range) exact.push({ range, sortPos: idx, endPos: end });
    idx += Math.max(1, needle.length);
  }
  if (exact.length) {
    const chosen = pickBestCandidate(exact, prevEnd);
    if (chosen) {
      lastMatchEnd.set(el, chosen.endPos);
      return chosen.range;
    }
  }

  // 2. 空白を除いた一致（改行・連続空白・インライン要素またぎ対応）
  const needleCompact = needle.replace(/\s+/g, "");
  if (needleCompact.length >= 2) {
    const comp = [];
    idx = 0;
    while ((idx = compact.indexOf(needleCompact, idx)) !== -1) {
      const end = idx + needleCompact.length;
      const range = compactRangeToDom(compactMap, idx, end);
      if (range) {
        const sortPos = compactMap[idx].rawIdx;
        const endPos = compactMap[end - 1].rawIdx + 1;
        comp.push({ range, sortPos, endPos });
      }
      idx += Math.max(1, needleCompact.length);
    }
    if (comp.length) {
      const chosen = pickBestCandidate(comp, prevEnd);
      if (chosen) {
        lastMatchEnd.set(el, chosen.endPos);
        return chosen.range;
      }
    }
  }

  // 3. 安全な部分一致（リンク置換等で原文とずれる場合のみ、6文字以上の最長断片で照合）
  const parts = needle
    .split(/リンク|[`*#]+/)
    .map((p) => p.replace(/\s+/g, ""))
    .filter((p) => p.length >= 6)
    .sort((a, b) => b.length - a.length);
  if (parts.length) {
    const frag = parts[0];
    const partial = [];
    idx = 0;
    while ((idx = compact.indexOf(frag, idx)) !== -1) {
      const end = idx + frag.length;
      const range = compactRangeToDom(compactMap, idx, end);
      if (range) {
        const sortPos = compactMap[idx].rawIdx;
        const endPos = compactMap[end - 1].rawIdx + 1;
        partial.push({ range, sortPos, endPos });
      }
      idx += Math.max(1, frag.length);
    }
    if (partial.length) {
      const chosen = pickBestCandidate(partial, prevEnd);
      if (chosen) {
        lastMatchEnd.set(el, chosen.endPos);
        return chosen.range;
      }
    }
  }

  return null;
}
function startHighlight(id) {
  if (!isCurrentGeneration()) return;
  const entry = utterances.get(id);
  if (!entry || !settings.enabled || !supportsHighlight()) return;
  clearHighlight(id, false);
  const range = findSentenceRange(entry.el, entry.text);
  if (!range) return;
  ensureHighlightStyle();
  const maxMs = Math.max(8000, entry.text.length * 600 + 5000);
  const timer = setTimeout(() => clearHighlight(id, true), maxMs);
  activeHighlights.set(id, { range, timer });
  syncHighlights();
}
function clearHighlight(id, removeEntry = true) {
  if (!isCurrentGeneration()) return;
  const h = activeHighlights.get(id);
  if (h) {
    clearTimeout(h.timer);
    activeHighlights.delete(id);
    syncHighlights();
  }
  if (removeEntry) utterances.delete(id);
}
function clearAllHighlights() {
  if (!isCurrentGeneration()) return;
  for (const h of activeHighlights.values()) clearTimeout(h.timer);
  activeHighlights.clear();
  utterances.clear();
  if (supportsHighlight()) CSS.highlights.delete(HIGHLIGHT_NAME);
}

let speakChain = Promise.resolve();
function speak(text, el) {
  if (!isCurrentGeneration()) return;
  const key = normKey(text);
  if (!key) return;
  // 同じ文が後の返信で繰り返されたら読む。3秒以内の二重検出だけ防ぐ。
  const now = Date.now();
  if (now - (spokenTexts.get(key) || 0) < 3000) return;
  spokenTexts.set(key, now);
  if (spokenTexts.size > 500) {
    for (const [oldKey, ts] of spokenTexts) if (now - ts >= 3000) spokenTexts.delete(oldKey);
  }
  // 文を一度に送ると途中のメッセージが落ちることがあるため、1件ずつ送る
  const voice = settings.voice;
  const id = `u-${now}-${nextUtteranceId++}`;
  if (el) {
    utterances.set(id, { el, text });
    if (utterances.size > 200) {
      const oldest = utterances.keys().next().value;
      clearHighlight(oldest, true);
    }
  }
  // 辞書置換→漢数字変換→文末「だよ。」を「だょ。」に置換（ハイライト照合用の原文は変更しない）
  const spoken = convertNumbers(applyUserDictionary(text)).replace(/だよ。/g, "だょ。");
  speakChain = speakChain
    .then(async () => {
      if (!isCurrentGeneration()) return;
      const res = await chrome.runtime.sendMessage({ type: "speak", id, text: spoken, voice });
      if (!res?.ok) throw new Error(res?.error || "読み上げの送信に失敗しました");
    })
    .catch((e) => {
      clearHighlight(id, true);
      if (spokenTexts.get(key) === now) spokenTexts.delete(key);
      debugLog("speak-error", null, text + " / " + e);
    });
}

// ---------- 保留バッチ（表示完了後にDOM順で読み上げる） ----------
// 表示途中で文ごとに即読みすると、後からDOMに挿入された箇条書きなどが
// 読み上げキューの後ろに回ってしまうため、変化が止まってから一括で送る。
const BATCH_IDLE_MS = 400;       // 最終変化から表示完了とみなすまでの待ち時間
const BATCH_MAX_WAIT_MS = 20000; // 最初の保留から強制フラッシュする上限時間
const SUBMIT_DISCARD_AGE_MS = 1000; // 送信時に古い保留だけを破棄する閾値（記録遅延との競合対策）
const pendingBatch = new Map(); // el -> { kind, initialText, lastText }
// 送信時破棄された要素を覚え、その後テキストが伸びても旧返信の続きを読まないようにする。
// DOMノードが別メッセージに再利用（rewrite-skip）された場合は解除する。
const submitDiscardedElements = new WeakSet();
let batchStartedAt = 0;
let batchMutationSeq = 0;
let batchIdleTimer = null;
let batchMaxTimer = null;

function compareDomOrder(a, b) {
  if (a === b) return 0;
  const pos = a.compareDocumentPosition(b);
  if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
  if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
  return 0;
}
function splitSentences(text) {
  const parts = [];
  let rest = text;
  let m;
  while ((m = rest.match(/^[\s\S]*?[。！？!?]\s*/))) {
    parts.push({ text: m[0], terminated: true });
    rest = rest.slice(m[0].length);
  }
  if (rest.trim()) parts.push({ text: rest, terminated: false });
  return parts;
}
function clearBatchTimers() {
  if (batchIdleTimer) { clearTimeout(batchIdleTimer); batchIdleTimer = null; }
  if (batchMaxTimer) { clearTimeout(batchMaxTimer); batchMaxTimer = null; }
}
function resetBatchIdleTimer() {
  if (batchIdleTimer) clearTimeout(batchIdleTimer);
  batchIdleTimer = setTimeout(() => flushPendingBatch("idle"), BATCH_IDLE_MS);
}
function removeFromPendingBatch(el) {
  if (!pendingBatch.delete(el)) return;
  if (pendingBatch.size === 0) {
    clearBatchTimers();
    batchStartedAt = 0;
  }
}
function discardPendingBatch(reason, markAsSeen) {
  if (pendingBatch.size === 0 && !batchIdleTimer && !batchMaxTimer) return;
  const count = pendingBatch.size;
  for (const el of pendingBatch.keys()) {
    if (reason === "submit") submitDiscardedElements.add(el);
    if (markAsSeen && el.isConnected) markSeen(el);
  }
  pendingBatch.clear();
  clearBatchTimers();
  batchStartedAt = 0;
  if (count > 0) debugLog("batch:discard", null, `${reason} (${count}件)`);
}
function queueForBatch(el, kind, text) {
  const isBatchStart = pendingBatch.size === 0;
  const existing = pendingBatch.get(el);
  if (!existing) {
    const st = state.get(el);
    if (!st) state.set(el, { spoken: 0, seenText: text });
    else st.seenText = text;
    pendingBatch.set(el, { kind, initialText: text, lastText: text });
    batchMutationSeq++;
    if (isBatchStart) {
      batchStartedAt = Date.now();
      batchMaxTimer = setTimeout(() => flushPendingBatch("max-wait"), BATCH_MAX_WAIT_MS);
      debugLog("batch:hold", el, `開始 ${kind}: ${text}`);
    } else {
      debugLog("batch:hold", el, `追加 ${kind}: ${text}`);
    }
    resetBatchIdleTimer();
    return;
  }
  if (text !== existing.lastText) {
    existing.lastText = text;
    const st = state.get(el);
    if (st) st.seenText = text;
    batchMutationSeq++;
    resetBatchIdleTimer();
  }
}
function flushPendingBatch(reason) {
  if (!isCurrentGeneration()) return;
  if (reason === "idle") batchIdleTimer = null;
  else if (reason === "max-wait") batchMaxTimer = null;
  else clearBatchTimers();

  if (pendingBatch.size === 0) {
    clearBatchTimers();
    batchStartedAt = 0;
    return;
  }

  // フラッシュ直前に最新DOMを取り込む（scanの150msデバウンス内に挿入されたブロックを漏らさないため）。
  // idle の場合は追加・伸長があればリセットされたアイドルタイマーに任せ、
  // max-wait の場合は取り込んだ分も含めてそのままフラッシュする。
  const beforeSeq = batchMutationSeq;
  scan();
  if (pendingBatch.size === 0) {
    clearBatchTimers();
    batchStartedAt = 0;
    return;
  }
  if (reason === "idle" && batchMutationSeq !== beforeSeq) {
    return;
  }

  clearBatchTimers();
  const snapshot = [...pendingBatch.entries()];
  pendingBatch.clear();
  batchStartedAt = 0;

  if (!settings.enabled || !isChatPage()) {
    for (const [el] of snapshot) {
      if (el.isConnected) markSeen(el);
    }
    debugLog("batch:discard", null, `${reason}:無効/非チャット (${snapshot.length}件)`);
    return;
  }

  // DOMから消えた要素を除外してからDOM順（先頭から末尾）に並べ替える
  const items = snapshot
    .filter(([el]) => el.isConnected)
    .sort(([a], [b]) => compareDomOrder(a, b));

  if (items.length === 0) return;
  debugLog("batch:flush", null, `${reason} (${items.length}件)`);

  for (const [el, entry] of items) {
    if (!settings.enabled || !el.isConnected || !isChatPage()) break;
    const text = cleanText(el);
    if (!text) continue;
    let st = state.get(el);
    if (!st) { st = { spoken: 0, seenText: text }; state.set(el, st); }
    // 合成済み位置は巻き戻さない。
    if (text.length < st.spoken) continue;
    // 保留中にテキストが置き換わった場合は読まずに捨てる（rewrite-skip）。
    if (entry.lastText && text !== entry.lastText && !text.startsWith(entry.lastText)) {
      st.spoken = text.length;
      st.seenText = text;
      debugLog("rewrite-skip", el, text);
      continue;
    }
    if (isUserText(text)) {
      debugLog("skip-user:held", el, text);
      markSeen(el);
      continue;
    }
    const rest = text.slice(st.spoken);
    if (!rest.trim()) continue;
    const key = normKey(text);
    spokenBlockAt.set(key, Date.now());
    if (spokenBlockAt.size > 500) {
      const cutoff = Date.now() - 5 * 60 * 1000;
      for (const [k, ts] of spokenBlockAt) if (ts < cutoff) spokenBlockAt.delete(k);
      while (spokenBlockAt.size > 500) spokenBlockAt.delete(spokenBlockAt.keys().next().value);
    }
    knownBlockKeys.add(key);
    if (knownBlockKeys.size > 2000) knownBlockKeys.delete(knownBlockKeys.values().next().value);

    // 1回の合成を短くするため、文単位に分割して順に送る（文末記号のない末尾も読む）
    for (const part of splitSentences(rest)) {
      if (!part.text.trim()) continue;
      debugLog(entry.kind + (part.terminated ? ":sentence" : ":flush"), el, part.text);
      speak(part.text, el);
    }
    st.spoken = text.length;
    st.seenText = text;
  }
}
function markSeen(el) {
  const st = state.get(el);
  const text = cleanText(el);
  if (st) { st.spoken = text.length; st.seenText = text; }
  else state.set(el, { spoken: text.length, seenText: text });
}

// ---------- (A) セレクタ方式 ----------
let lastInvalidSelector = "";
function findBySelector() {
  const selectors = settings.selector ? [settings.selector] : DEFAULT_SELECTORS;
  for (const sel of selectors) {
    try {
      const found = [...document.querySelectorAll(sel)].filter((el) => cleanText(el).length > 0);
      if (sel === settings.selector) lastInvalidSelector = "";
      if (found.length) return found;
    } catch (e) {
      // ユーザー指定セレクタの構文エラーは設定ミスに気づけるようログに残す（同じ値は1回だけ）。
      if (sel === settings.selector && lastInvalidSelector !== sel) {
        lastInvalidSelector = sel;
        debugLog("selector-error", null, `セレクタが不正です: ${sel} (${e?.name || e})`);
      }
    }
  }
  return [];
}

// ---------- (B) ヒューリスティック方式 ----------
// UI要素・入力欄・ナビゲーション等を除外し、新しく現れた本文らしい
// テキストブロック（段落・リスト項目・見出し等）を返信候補として扱う。
const BLOCK_TAGS = new Set(["P", "LI", "BLOCKQUOTE", "H1", "H2", "H3", "H4", "H5", "H6", "TD", "FIGCAPTION"]);
const UI_ANCESTOR = "nav, header, footer, aside, form, button, a, select, textarea, input, " +
  "[role='navigation'], [role='banner'], [role='complementary'], [role='button'], [role='menu'], " +
  "[role='menuitem'], [role='tab'], [role='tablist'], [role='toolbar'], [aria-hidden='true'], " +
  // トースト/ダイアログ等のUI通知。aria-live は返信一覧全体に付いている
  // 可能性があるため除外条件には使わない（0.3.0で全ブロックが除外された）。
  "[role='alert'], [role='alertdialog'], " +
  "[class*='toast' i], [class*='snackbar' i]";
const UI_TEXT_PATTERNS = [
  /^(考え中|生成中|読み込み中|送信中|入力中|Thinking|Generating|Loading)[.…]*$/i,
  /^\d{1,2}:\d{2}$/, // 時刻表示
  /^(コピー|再生成|編集|削除|共有|いいね|Copy|Retry|Edit|Delete|Share)$/i,
  // 承認・許可などのUI通知文言（返信本文にこの形で単独出現することはまずない）
  /^(アクセス許可|リクエスト|承認|許可|権限).{0,20}(承認されました|許可されました|完了しました|が完了|されました)[。！]?$/,
  /^(approved|permission granted|request approved)/i,
  // 検出ログの貼り付けは読まない
  /^\d{1,2}:\d{2}:\d{2} \[(heuristic|detect|submit|skip-user|queued|play|ended|init|reuse-reset)/,
  /^--- 再生側 ---$/
];

function isVisible(el) {
  const r = el.getBoundingClientRect();
  if (r.width === 0 || r.height === 0) return false;
  const style = getComputedStyle(el);
  return style.display !== "none" && style.visibility !== "hidden";
}
function isUiElement(el) {
  if (el.closest(UI_ANCESTOR)) return true;
  // 許可ポップアップ等のダイアログ内は読まない
  if (el.closest('[role="dialog"],[role="alertdialog"],[aria-modal="true"]')) return true;
  // DT/DD はBLOCK_TAGSから外したが、承認ポップアップ等で直接候補になった場合も
  // 防御的に読まない。footnote/caption系クラスも除外する。
  if (el.tagName === "DT" || el.tagName === "DD") return true;
  const cls = typeof el.className === "string" ? el.className : "";
  if (/text-(footnote|caption)/.test(cls)) return true;
  // ユーザー発言の段落は class に text-[16px] leading-[22px] を持つ
  // （返信は whitespace-pre-line）。選択肢タップ送信など入力欄を経由しない
  // 発言もこれで除外できる。送信記録との照合は予備として残す。
  if (cls.includes("text-[16px]") && cls.includes("leading-[22px]")) return true;
  // 画面隅に浮く通知らしい要素: fixed配置の祖先の中にある小さいブロックは除外
  // （チャット本文は通常フロー配置なので影響しない）
  for (let n = el; n && n !== document.body; n = n.parentElement) {
    if (getComputedStyle(n).position === "fixed") {
      const r = n.getBoundingClientRect();
      // 小さくて画面隅に寄っているものだけ通知とみなす
      const nearCorner = r.right > window.innerWidth - 80 || r.left < 80;
      if (r.width < 420 && r.height < 220 && nearCorner) return true;
      break;
    }
  }
  if (el.closest("[contenteditable='true']")) return true;
  // 左端の細いサイドバーらしい領域は除外（チャット一覧のタイトル等）
  const r = el.getBoundingClientRect();
  if (r.left < 40 && r.width < 300 && window.innerWidth > 900) return true;
  return false;
}
function isUserText(text) {
  const a = normKey(text);
  if (!a) return false;
  const now = Date.now();
  for (const sub of submissions) {
    if (now - sub.at > 5 * 60 * 1000) continue;
    if (a === sub.text || (a.length >= 8 && sub.text.startsWith(a)) ||
        (sub.text.length >= 8 && a.startsWith(sub.text) && a.slice(sub.text.length).trim().length <= 20)) return true;
    // 複数段落の発言はブロックごとに現れるため、断片単位でも照合する
    for (const f of sub.fragments) {
      if (a === f || (a.length >= 8 && f.startsWith(a)) ||
          (f.length >= 8 && a.startsWith(f) && a.slice(f.length).trim().length <= 20)) return true;
    }
  }
  return false;
}
function findHeuristicBlocks() {
  const blocks = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT, {
    acceptNode(el) {
      if (!BLOCK_TAGS.has(el.tagName)) return NodeFilter.FILTER_SKIP;
      // 入れ子のブロックは内側だけを対象にする（重複防止）
      if (el.querySelector("p, li, blockquote, h1, h2, h3, h4, h5, h6")) return NodeFilter.FILTER_SKIP;
      return NodeFilter.FILTER_ACCEPT;
    }
  });
  let el;
  while ((el = walker.nextNode())) {
    if (!isVisible(el) || isUiElement(el)) continue;
    const text = cleanText(el);
    if (text.length < 2) continue;
    if (UI_TEXT_PATTERNS.some((re) => re.test(text))) continue;
    // 箇条書き（番号付きも LI）と引用は短文・句点なしでも本文として扱う。
    // 通常のブロックは従来どおり、文末記号または12文字以上を条件にする。
    const shortContentBlock = el.tagName === "LI" || !!el.closest("blockquote");
    if (!shortContentBlock && !/[。！？!?]/.test(text) && text.length < 12) continue;
    blocks.push(el);
  }
  return blocks;
}

function findComposerElement() {
  const viewportHeight = window.innerHeight;
  const candidates = [...document.querySelectorAll("textarea, [contenteditable='true']")]
    .filter((el) => {
      if (!isVisible(el)) return false;
      const rect = el.getBoundingClientRect();
      const bottomDistance = Math.abs(viewportHeight - rect.bottom);
      const nearBottom = rect.bottom >= viewportHeight * 0.75 || bottomDistance <= 160;
      return nearBottom && rect.height <= 200 && rect.left < window.innerWidth * 0.6;
    });
  candidates.sort((a, b) => {
    const aRect = a.getBoundingClientRect();
    const bRect = b.getBoundingClientRect();
    const bottomDistance = Math.abs(viewportHeight - aRect.bottom) - Math.abs(viewportHeight - bRect.bottom);
    return bottomDistance || aRect.height - bRect.height;
  });
  return candidates[0] || null;
}

// ユーザー入力の監視（送信内容を覚えて自分の発言を除外する）。
// inputイベントだけでは音声入力・貼り付け・IME確定等で取りこぼすことがあるため、
// (a) 入力欄の内容を常時ポーリング、(b) 非空→空の変化を送信として検出、
// (c) Enter/送信ボタンのpointerdown・keydown時点のスナップショット、の3経路で記録する。
function composerText() {
  const el = findComposerElement();
  if (!el) return "";
  return (el.tagName === "TEXTAREA" ? el.value : el.innerText) || "";
}
function watchComposer() {
  let current = "";
  const snapshot = (how) => {
    if (!isCurrentGeneration()) return;
    const v = composerText() || current;
    if (v.trim()) recordSubmission(v, how);
  };
  document.addEventListener("input", (e) => {
    if (!isCurrentGeneration()) return;
    const t = e.target;
    if (t && (t.tagName === "TEXTAREA" || t.isContentEditable)) {
      current = t.value !== undefined ? t.value : t.innerText || "";
    }
  }, { capture: true, signal: listenerSignal });
  document.addEventListener("keydown", (e) => {
    if (!isCurrentGeneration()) return;
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) snapshot("enter");
  }, { capture: true, signal: listenerSignal });
  const onPress = (e) => {
    if (!isCurrentGeneration()) return;
    const btn = e.target.closest && e.target.closest("button");
    if (btn && /送信|send/i.test(btn.getAttribute("aria-label") || btn.textContent || "")) snapshot("button");
  };
  document.addEventListener("pointerdown", onPress, { capture: true, signal: listenerSignal });
  // 入力欄が非空→空になったら送信とみなす（音声入力・オプション選択等の経路も拾う）
  const composerTimer = setInterval(() => {
    if (!isCurrentGeneration()) {
      clearInterval(composerTimer);
      return;
    }
    const v = composerText();
    if (v.trim()) { current = v; return; }
    if (current.trim()) {
      recordSubmission(current, "cleared");
      current = "";
    }
  }, 400);
  window.__yachiyoTtsComposerTimer = composerTimer;
}

// ---------- スキャン ----------
const spokenBlockAt = new Map();
let lastScrollUpAt = 0;
window.addEventListener("wheel", (e) => { if (isCurrentGeneration() && e.deltaY < 0) lastScrollUpAt = Date.now(); }, { passive: true, capture: true, signal: listenerSignal });
window.addEventListener("keydown", (e) => { if (isCurrentGeneration() && (e.key === "PageUp" || e.key === "Home")) lastScrollUpAt = Date.now(); }, { capture: true, signal: listenerSignal });
function isScrolledUp(el) {
  // 上方向へスクロールしている最中（と直後）に現れた発言だけ過去分とみなす。
  // スクロール量や末尾距離での判定は最新発言まで止めてしまうため使わない。
  return Date.now() - lastScrollUpAt < 2000;
}
function isChatPage() {
  // 読み上げるのはチャット（メイン／サイドチャット）の会話だけ。
  // フィードやライブラリなど会話以外の画面では読まない。
  if (!isExcludedPath()) return true;
  return !!findComposerElement();
}
function isExcludedPath() {
  return /^\/(feed|library|goals|ideas|spaces|settings|explore|profile)(\/|$)/.test(location.pathname);
}
let warmedKey = "";
function warmup() {
  if (!isCurrentGeneration()) return;
  const reader = globalThis.normalizeReader(settings.reader);
  const key = `${settings.voice}:${reader}`;
  if (!settings.enabled || !isChatPage() || warmedKey === key) return;
  warmedKey = key;
  chrome.runtime.sendMessage({ type: "warmup", voice: settings.voice, reader })
    .catch(() => { if (warmedKey === key) warmedKey = ""; });
}
let lastPathname = location.pathname;
function scan() {
  if (!isCurrentGeneration()) return;
  if (location.pathname !== lastPathname) {
    lastPathname = location.pathname;
    clearAllHighlights();
    discardPendingBatch("navigate", true);
    if (isChatPage()) {
      initialized = false;
      // 送信直後の新規チャット遷移は初回返信を拾えるよう既読化猶予を短縮
      const lastSubmitAt = submissions.length ? submissions[submissions.length - 1].at : 0;
      pageStartAt = Date.now() - (Date.now() - lastSubmitAt < 10000 ? 3500 : 0);
    }
  }
  if (!isChatPage()) {
    discardPendingBatch("not-chat", true);
    return;
  }
  warmup();
  const excludeRightDocumentPanel = isExcludedPath() && window.innerWidth > 900 && !!findComposerElement();
  // 広い画面でチャット横に開いた文書パネルを読み上げない。狭い画面の中央寄せチャットは除外しない。
  const isAllowedBlock = (el) =>
    !excludeRightDocumentPanel || el.getBoundingClientRect().left < window.innerWidth * 0.55;
  const bySelector = findBySelector().filter(isAllowedBlock);
  const heuristic = findHeuristicBlocks().filter((el) =>
    isAllowedBlock(el) && !bySelector.some((s) => s === el || s.contains(el) || el.contains(s)));
  const all = [
    ...bySelector.map((el) => [el, "selector"]),
    ...heuristic.map((el) => [el, "heuristic"])
  ];
  if (!initialized) {
    for (const [el] of all) { markSeen(el); knownBlockKeys.add(normKey(cleanText(el))); }
    // ページ表示直後は過去メッセージが遅れて描画されるため、数秒間は既読扱いにする
    if (Date.now() - pageStartAt < 4000) return;
    initialized = true;
    debugLog("init", null, `既存ブロック ${all.length} 件を既読にした（selector ${bySelector.length} / heuristic ${heuristic.length}）`);
    return;
  }
  for (const [el, kind] of all) {
    if (!settings.enabled) { removeFromPendingBatch(el); markSeen(el); continue; }
    const text = cleanText(el);
    const st = state.get(el);
    // DOMノードが別のメッセージに再利用された場合、テキストが前回の続きでなく
    // なるので読み上げ位置をリセットする（2段落目が読まれない問題への対策）
    if (st && st.seenText && text !== st.seenText && !text.startsWith(st.seenText)) {
      // 発話済み・保留中内容が置き換わったら新しい本文を追いかけて再読しない。
      // いったん現在の内容を既読化し、その後の追記だけを扱う。
      removeFromPendingBatch(el);
      submitDiscardedElements.delete(el);
      st.spoken = text.length;
      debugLog("rewrite-skip", el, text);
      st.seenText = text;
      continue;
    }
    if (st) st.seenText = text;
    const isNew = !st || text.length > st.spoken;
    // 送信時に破棄した旧返信の続き（伸長分）は読まない。
    if (isNew && submitDiscardedElements.has(el)) {
      markSeen(el);
      continue;
    }
    // さかのぼって現れた過去の発言は読まない（会話の末尾から遠いものだけ）。
    // 同じ文の繰り返しは新しい発言として読むため、テキスト一致では止めない。
    // すでに保留バッチに入っている要素は、待機中にユーザーが少し上にスクロールしただけで
    // 破棄しないよう、新規検出時点でのみ遡りスクロール判定する。
    if (isNew && !pendingBatch.has(el) && isScrolledUp(el)) {
      debugLog("skip-scroll", el, text);
      markSeen(el);
      continue;
    }
    if (isNew) {
      const key = normKey(text);
      const spokenAt = spokenBlockAt.get(key);
      const lastSubmitAt = submissions.length ? submissions[submissions.length-1].at : 0;
      // 同じ発言が再描画で何度も現れた場合は読まない。
      // 送信後に同じ文が新しく来た場合は読む。
      if (spokenAt && Date.now() - spokenAt > 3000 && Date.now() - lastSubmitAt > 90000) {
        removeFromPendingBatch(el);
        markSeen(el);
        debugLog("skip-repeat", el, text);
        continue;
      }
      // 送信前に画面にあった発言が再描画で戻ってきたものは読まない。
      // （拡張機能の再読み込み直後など、読み上げ履歴が空でも効く）
      const lastSub = submissions[submissions.length - 1];
      if (!st && lastSub && Date.now() - lastSub.at < 180000 && lastSub.known.has(key)) {
        removeFromPendingBatch(el);
        markSeen(el);
        debugLog("skip-repeat", el, text);
        continue;
      }
    }
    if (isNew && isUserText(text)) {
      debugLog("skip-user", el, text);
      removeFromPendingBatch(el);
      markSeen(el);
      continue;
    }
    if (!isNew) continue;
    if (kind === "heuristic" && !st) debugLog("detect", el, text);
    // 表示完了を待ってからDOM順で読むため、即座に speak() せず保留バッチへ集める。
    // （従来のヒューリスティック初検出700ms保留も、この完了待ち400msに統合している）
    queueForBatch(el, kind, text);
  }
}

// ---------- 要素ピッカー ----------
// ポップアップから開始し、クリックした要素（と祖先）からセレクタ候補を作って保存する。
let picking = false;
function selectorCandidates(el) {
  const cands = [];
  let node = el;
  for (let depth = 0; depth < 6 && node && node !== document.body; depth++, node = node.parentElement) {
    for (const a of node.attributes || []) {
      if (a.name.startsWith("data-") && a.value && a.value.length < 60) {
        cands.push(`[${a.name}="${CSS.escape(a.value)}"]`);
      }
    }
    if (node.id) cands.push("#" + CSS.escape(node.id));
    const classes = [...(node.classList || [])].filter((c) => !/^[a-z0-9]{6,}$/i.test(c) || /[-_]/.test(c));
    if (classes.length) {
      cands.push(node.tagName.toLowerCase() + classes.slice(0, 3).map((c) => "." + CSS.escape(c)).join(""));
    }
  }
  return [...new Set(cands)];
}
function startPicker() {
  if (!isCurrentGeneration() || picking) return;
  picking = true;
  const banner = document.createElement("div");
  banner.textContent = "読み上げたい返信の本文をクリックしてね（Escで中止）";
  banner.style.cssText = "position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:2147483647;" +
    "background:#222;color:#fff;padding:8px 16px;border-radius:8px;font-size:14px;pointer-events:none";
  document.body.appendChild(banner);
  let highlighted = null;
  const onMove = (e) => {
    if (!isCurrentGeneration()) { cleanup(); return; }
    if (highlighted) highlighted.style.outline = "";
    highlighted = e.target;
    if (highlighted && highlighted.style) highlighted.style.outline = "2px solid #e91e63";
  };
  const cleanup = () => {
    picking = false;
    banner.remove();
    if (highlighted) highlighted.style.outline = "";
    document.removeEventListener("mousemove", onMove, true);
    document.removeEventListener("click", onClick, true);
    document.removeEventListener("keydown", onKey, true);
    listenerSignal.removeEventListener("abort", cleanup);
  };
  const onClick = (e) => {
    if (!isCurrentGeneration()) { cleanup(); return; }
    e.preventDefault();
    e.stopPropagation();
    const el = e.target;
    const cands = selectorCandidates(el);
    // 候補のうち、ページ内に複数一致する（＝返信一覧として使える）ものを優先
    let chosen = "";
    for (const c of cands) {
      try { if (document.querySelectorAll(c).length >= 2) { chosen = c; break; } } catch {}
    }
    if (!chosen) chosen = cands[0] || "";
    debugLog("picker", el, `候補: ${cands.join(" / ")} → 採用: ${chosen}`);
    if (chosen) chrome.storage.local.set({ selector: chosen }).catch(() => {});
    cleanup();
    const done = document.createElement("div");
    done.textContent = chosen
      ? `セレクタを保存したよ: ${chosen}（ページを再読み込みしてね）`
      : "セレクタ候補が作れなかったよ。検出ログを確認してね。";
    done.style.cssText = banner.style.cssText;
    document.body.appendChild(done);
    setTimeout(() => done.remove(), 4000);
  };
  const onKey = (e) => { if (!isCurrentGeneration() || e.key === "Escape") cleanup(); };
  document.addEventListener("mousemove", onMove, { capture: true, signal: listenerSignal });
  document.addEventListener("click", onClick, { capture: true, signal: listenerSignal });
  document.addEventListener("keydown", onKey, { capture: true, signal: listenerSignal });
  listenerSignal.addEventListener("abort", cleanup, { once: true });
}
const onRuntimeMessage = (msg) => {
  if (!isCurrentGeneration()) return;
  if (msg?.type === "startPicker") startPicker();
  if (msg?.type === "speakState" && msg.id) {
    if (msg.state === "start") startHighlight(msg.id);
    else if (msg.state === "end") clearHighlight(msg.id, true);
  }
  if (msg?.type === "stop") {
    clearAllHighlights();
    discardPendingBatch("stop", true);
  }
};
window.__yachiyoTtsOnMessage = onRuntimeMessage;
chrome.runtime.onMessage.addListener(onRuntimeMessage);
window.addEventListener("pagehide", () => {
  if (!isCurrentGeneration()) return;
  clearAllHighlights();
  discardPendingBatch("pagehide", false);
}, { signal: listenerSignal });

// ---------- 初期化 ----------
async function init() {
  settings = await chrome.storage.local.get(settings);
  if (!isCurrentGeneration()) return;
  compiledUserDictionary = compileUserDictionary(settings.userDictionary);
  const onStorageChanged = (changes) => {
    if (!isCurrentGeneration()) return;
    for (const [k, v] of Object.entries(changes)) {
      if (k in settings) settings[k] = v.newValue;
    }
    if (changes.userDictionary) compiledUserDictionary = compileUserDictionary(settings.userDictionary);
    if (changes.enabled && !changes.enabled.newValue) {
      clearAllHighlights();
      discardPendingBatch("disabled", true);
    }
    if (changes.enabled || changes.voice || changes.reader) warmup();
  };
  window.__yachiyoTtsOnStorageChanged = onStorageChanged;
  chrome.storage.onChanged.addListener(onStorageChanged);
  watchComposer();
  let debounce = null;
  const observer = new MutationObserver(() => {
    if (!isCurrentGeneration()) {
      observer.disconnect();
      clearTimeout(debounce);
      return;
    }
    clearTimeout(debounce);
    debounce = setTimeout(scan, 150);
  });
  window.__yachiyoTtsObserver = observer;
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  scan();
}
init();
})();
