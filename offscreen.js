import "./shared.js";
import { load } from "./vendor/chibi/js/tts.mjs";
import { loadLexiBit } from "./vendor/lexibit/index.mjs";
import { load as loadMame } from "./vendor/mame/src/index.js";

const speakerPromises = new Map(); // model key + reader -> Promise<Speaker>
let synthChain = Promise.resolve();
let playChain = Promise.resolve();
let generation = 0;
const ctx = new AudioContext();
const gain = ctx.createGain();
gain.connect(ctx.destination);
const activeSources = new Set();
const activeJobs = new Set();
let currentSpeed = 1;

function notifyState(state, id, tabId) {
  if (!id || typeof tabId !== "number") return;
  try {
    chrome.runtime.sendMessage({ type: "speakState", state, id, tabId }).catch(() => {});
  } catch {}
}

function getSpeaker(voice, reader) {
  const r = globalThis.normalizeReader(reader);
  if (r === "mame-tts") {
    const key = "mame-tts";
    if (!speakerPromises.has(key)) {
      const promise = loadMame().catch((e) => { speakerPromises.delete(key); throw e; });
      speakerPromises.set(key, promise);
    }
    return speakerPromises.get(key);
  }
  const key = `base:${r}`;
  if (!speakerPromises.has(key)) {
    const promise = (async () => {
      const options = r === "lexibit" ? { reader: await loadLexiBit() } : undefined;
      return options ? load("chibi-tts", options) : load("chibi-tts");
    })().catch((e) => { speakerPromises.delete(key); throw e; });
    speakerPromises.set(key, promise);
  }
  return speakerPromises.get(key);
}

function mameVoice(voice) {
  return ({ mio: "mio", yamato: "yamato" })[voice] || voice;
}

function logOff(kind, text) {
  // offscreen文書では chrome.storage が使えないため、background経由で保存する
  try {
    chrome.runtime.sendMessage({
      type: "offLog",
      entry: { time: new Date().toLocaleTimeString("ja-JP"), kind, text: String(text).slice(0, 80) }
    }).catch(() => {});
  } catch {}
}

function makeChunkQueue() {
  const items = [];
  const waiters = [];
  let closed = false;
  let error = null;
  return {
    push(value) {
      if (closed) return;
      const waiter = waiters.shift();
      if (waiter) waiter.resolve({ value, done: false });
      else items.push(value);
    },
    close(err) {
      if (closed) return;
      closed = true;
      error = err || null;
      while (waiters.length) {
        const waiter = waiters.shift();
        if (error) waiter.reject(error);
        else waiter.resolve({ value: undefined, done: true });
      }
    },
    next() {
      if (items.length) return Promise.resolve({ value: items.shift(), done: false });
      if (closed) return error ? Promise.reject(error) : Promise.resolve({ value: undefined, done: true });
      return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
    }
  };
}

function delayTick() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function synthesize(job) {
  if (job.gen !== generation) {
    job.chunks.close();
    return;
  }
  const speaker = await getSpeaker(job.voice, job.reader);
  if (job.gen !== generation) return;
  const speakerVoice = job.isMame ? mameVoice(job.voice) : job.voice;
  if (job.isMame) {
    let chunkCount = 0;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        // mame-ttsは同期iterableなので、チャンクごとにイベントループへ戻す。
        for (const audio of speaker.stream(job.text, { voice: speakerVoice, speed: job.speed })) {
          if (job.gen !== generation) { job.chunks.close(); return; }
          if (audio?.length) {
            chunkCount++;
            job.chunks.push({ audio, sampleRate: speaker.sampleRate });
          }
          await delayTick();
          if (job.gen !== generation) { job.chunks.close(); return; }
        }
        if (chunkCount === 0) logOff("empty-audio", job.text);
        job.chunks.close();
        return;
      } catch (e) {
        // すでにチャンクを渡した後の再試行は音声が重複するため、初回失敗時だけ再試行する。
        if (attempt === 0 && chunkCount === 0 && job.gen === generation) {
          logOff("synth-error-retry", job.text + " / " + e);
          continue;
        }
        throw e;
      }
    }
    return;
  }

  let result;
  try {
    result = speaker.speak(job.text, { voice: speakerVoice, speed: job.speed });
  } catch (e) {
    logOff("synth-error-retry", job.text + " / " + e);
    result = speaker.speak(job.text, { voice: speakerVoice, speed: job.speed });
  }
  return result;
}

function scheduleSource(job, audio, sampleRate) {
  if (!audio || !audio.length || job.gen !== generation) return null;
  const buffer = ctx.createBuffer(1, audio.length, sampleRate);
  buffer.copyToChannel(audio, 0);
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.connect(gain);
  activeSources.add(source);
  job.sources.add(source);
  const startAt = Math.max(ctx.currentTime, job.nextStartTime);
  job.nextStartTime = startAt + buffer.duration;
  let finish;
  const ended = new Promise((resolve) => {
    let done = false;
    finish = (how) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      activeSources.delete(source);
      job.sources.delete(source);
      resolve(how);
    };
    // 先行予約されたチャンクは開始まで時間が空くため、開始時刻基準で打ち切る。
    const timer = setTimeout(() => finish("timeout"),
      Math.max(0, startAt - ctx.currentTime + buffer.duration) * 1000 + 3000);
    source.onended = () => finish("onended");
  });
  try {
    source.start(startAt);
  } catch (e) {
    // startに失敗した予約は、後続チャンクの再生時刻を進めない。
    job.nextStartTime = startAt;
    logOff("error", job.text + " / " + e);
    finish("error");
    job.lastSourceEnded = ended;
    return ended;
  }
  if (!job.started) {
    job.started = true;
    logOff("play", job.text);
    notifyState("start", job.id, job.tabId);
  }
  job.lastSourceEnded = ended;
  return ended;
}

async function playStream(job) {
  let hasAudio = false;
  let streamError = null;
  try {
    while (job.gen === generation) {
      const item = await job.chunks.next();
      if (job.gen !== generation || item.done) break;
      const { audio, sampleRate } = item.value;
      if (scheduleSource(job, audio, sampleRate)) hasAudio = true;
      await delayTick();
    }
  } catch (e) {
    streamError = e;
  }
  if (job.gen !== generation) return;
  // 合成が途中で失敗しても、予約済みチャンクの再生終了までは次の文を始めない。
  if (hasAudio) {
    const how = await job.lastSourceEnded;
    logOff("ended:" + how, job.text);
  }
  if (streamError || job.synthError) throw streamError || job.synthError;
}

function finishJob(job) {
  if (job.ended) return;
  job.ended = true;
  activeJobs.delete(job);
  notifyState("end", job.id, job.tabId);
}

async function playJob(job) {
  try {
    if (job.gen !== generation) return;
    await ctx.resume();
    if (job.gen !== generation) return;
    if (job.isMame) {
      await playStream(job);
      return;
    }
    const result = await job.synthPromise;
    if (job.gen !== generation) return;
    const { audio, sampleRate } = result || {};
    if (!audio || audio.length === 0) {
      logOff("empty-audio", job.text);
      return;
    }
    scheduleSource(job, audio, sampleRate);
    if (job.lastSourceEnded) {
      const how = await job.lastSourceEnded;
      logOff("ended:" + how, job.text);
    }
  } catch (e) {
    logOff("error", job.text + " / " + e);
  } finally {
    finishJob(job);
  }
}

function enqueueSpeak(msg) {
  const job = {
    text: msg.text,
    voice: msg.voice || "mio",
    reader: msg.reader,
    speed: typeof msg.speed === "number" ? globalThis.clampSpeed(msg.speed) : currentSpeed,
    gen: generation,
    id: msg.id,
    tabId: msg.tabId,
    isMame: globalThis.normalizeReader(msg.reader) === "mame-tts",
    chunks: makeChunkQueue(),
    sources: new Set(),
    nextStartTime: ctx.currentTime,
    started: false,
    ended: false,
    synthError: null,
    lastSourceEnded: null
  };
  activeJobs.add(job);
  logOff("queued", job.text);
  const synthPromise = synthChain.then(() => synthesize(job));
  job.synthPromise = synthPromise;
  synthChain = synthPromise.catch((e) => {
    job.synthError = e;
    if (job.isMame) job.chunks.close(e);
  });
  playChain = playChain.then(() => playJob(job));
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.target !== "offscreen") return;
  if (msg.type === "speak") {
    if (typeof msg.volume === "number") gain.gain.value = Math.max(0, Math.min(2, msg.volume));
    if (typeof msg.speed === "number") currentSpeed = globalThis.clampSpeed(msg.speed);
    enqueueSpeak(msg);
    sendResponse({ ok: true });
  } else if (msg.type === "volume") {
    gain.gain.value = Math.max(0, Math.min(2, msg.volume ?? 1));
    sendResponse({ ok: true });
  } else if (msg.type === "speed") {
    if (typeof msg.speed === "number") currentSpeed = globalThis.clampSpeed(msg.speed);
    sendResponse({ ok: true });
  } else if (msg.type === "stop") {
    generation++;
    for (const job of activeJobs) job.chunks.close();
    for (const source of activeSources) {
      try { source.stop(); } catch {}
    }
    sendResponse({ ok: true });
  } else if (msg.type === "warmup") {
    // 再生コンテキストも先に起こし、初回再生の待ち時間を減らす。
    ctx.resume().catch(() => {});
    // モデルだけでなく短い推論も先に実行する。結果は破棄し、音声再生はしない。
    getSpeaker(msg.voice, msg.reader).then((speaker) => {
      const voice = msg.voice || "mio";
      speaker.speak("はい。", { voice: globalThis.normalizeReader(msg.reader) === "mame-tts" ? mameVoice(voice) : voice });
      sendResponse({ ok: true });
    }).catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
});
