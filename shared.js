// background（importScripts）/ popup（scriptタグ）/ offscreen（ES module import）/
// content scriptの4文脈で共用するため、import/exportを使わずglobalThisへ定義する。
globalThis.normalizeReader = function normalizeReader(v) {
  return v === "lexibit" || v === "mame-tts" ? v : "chibi-yomi";
};

globalThis.clampSpeed = function clampSpeed(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 1;
  return Math.round(Math.max(0.5, Math.min(2.0, n)) * 100) / 100;
};
