import { clipUrl, streamUrl, sequenceDurations } from "./api.js";

// Android WebView（含飞牛 App 内置浏览器）默认开启 mediaPlaybackRequiresUserGesture：
// 播放结束后自动切下一节时调用 audio.play() 会抛 NotAllowedError("play() can only be
// initiated by a user gesture")，监听端表现为「播完一节就停住，不顺序播放」。
// 这里用 MediaSource 把连续的 MP3 章节追加进同一个 <audio>：用户手势起播后，跨章节只是
// 继续向 SourceBuffer 追加数据，不再调用 play()；拖动进度条/续播则由本模块按时间截取重
// 建缓冲，避免浏览器对拼接 VBR 流原生寻址不准的问题。

const LOOKAHEAD_SEC = 40;
// WebView 的 MSE 缓冲配额有限（十几 MB 长章节整段追加会触发 QuotaExceededError），
// 因此按块流式追加：缓冲领先播放位置不超过 MAX_AHEAD，已播过的历史按 KEEP_BEHIND 释放。
const MAX_AHEAD_SEC = 30;
const MAX_TOTAL_BUFFER_SEC = 70;
const KEEP_BEHIND_SEC = 12;
const APPEND_CHUNK = 192 * 1024;
const ABORT = { aborted: true };

// ---- 将 MP3 按完整帧切分后再 appendBuffer ----
// Chrome 的 MP3 MSE 解析器遇到半帧数据时会一直停在 PARSING_MEDIA_SEGMENT，
// 期间既不能改 timestampOffset 也不能可靠地重建缓冲；所以每次追加都以完整帧结束。
const MP3_BITRATES = {
  mpeg1: {
    1: [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448, 0],
    2: [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 0],
    3: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0],
  },
  mpeg2: {
    1: [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256, 0],
    2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0],
    3: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0],
  },
};
const MP3_RATES = {
  mpeg1: [44100, 48000, 32000],
  mpeg2: [22050, 24000, 16000],
  mpeg25: [11025, 12000, 8000],
};

const mp3HeaderLen = (buf, pos) => {
  if (pos + 4 > buf.length) return 0;
  if (buf[pos] !== 0xff || (buf[pos + 1] & 0xe0) !== 0xe0) return 0;
  const verBits = (buf[pos + 1] >> 3) & 3;
  const layerBits = (buf[pos + 1] >> 1) & 3;
  if (verBits === 1 || layerBits === 0) return 0;
  const brIdx = (buf[pos + 2] >> 4) & 15;
  const srIdx = (buf[pos + 2] >> 2) & 3;
  if (brIdx === 0 || brIdx === 15 || srIdx === 3) return 0;
  const pad = (buf[pos + 2] >> 1) & 1;
  const ver = verBits === 3 ? "mpeg1" : verBits === 2 ? "mpeg2" : "mpeg25";
  const layer = 4 - layerBits; // 1=I 2=II 3=III
  const table = ver === "mpeg1" ? MP3_BITRATES.mpeg1 : MP3_BITRATES.mpeg2;
  const bitrate = table[layer][brIdx] * 1000;
  const sr = MP3_RATES[ver][srIdx];
  if (!bitrate || !sr) return 0;
  let spf;
  if (layer === 1) spf = 384;
  else if (layer === 2) spf = 1152;
  else spf = ver === "mpeg1" ? 1152 : 576;
  const flen = Math.floor(((spf / 8) * bitrate) / sr) + pad;
  return flen >= 24 ? flen : 0;
};

// 在缓冲区里找到可以安全追加的完整帧区间：
// - 跳过文件/截取流开头的 ID3v2 标签（可能有几百 KB 封面）与前导垃圾字节
// - 返回 { appendStart, appendEnd } 或 { wait: true, drop }（drop 表示可丢弃的前缀字节数）
const mp3ChunkRange = (buf) => {
  let base = 0;
  if (buf.length >= 3 && buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) {
    if (buf.length < 10) return { wait: true, drop: 0 };
    const tagLen = 10 + (
      ((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f)
    ) + ((buf[5] & 0x10) ? 10 : 0);
    if (buf.length < tagLen) return { wait: true, drop: 0 };
    base = tagLen;
  }
  let pos = base;
  while (pos + 4 <= buf.length && mp3HeaderLen(buf, pos) === 0) pos++;
  if (pos + 4 > buf.length) {
    // 还没找到帧头：只保留末尾 3 字节，防止帧头被切在两个分块之间
    return { wait: true, drop: Math.max(base, buf.length - 3) };
  }
  const start = pos;
  while (pos + 4 <= buf.length) {
    const flen = mp3HeaderLen(buf, pos);
    if (!flen) break;
    if (pos + flen > buf.length) break;
    pos += flen;
  }
  if (pos === start) return { wait: true, drop: start };
  return { appendStart: start, appendEnd: pos };
};

let mseSupport = null;
function supportsMp3Mse() {
  if (mseSupport !== null) return mseSupport;
  try {
    mseSupport = typeof MediaSource !== "undefined" && MediaSource.isTypeSupported("audio/mpeg");
  } catch {
    mseSupport = false;
  }
  return mseSupport;
}

/** 是否处于强制要求用户手势的 Android WebView */
export function isRestrictedWebView() {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  return /Android/i.test(ua) && /\bwv\b/i.test(ua);
}

/** 该章节能否进入 MediaSource 连续播放（当前仅 MP3 音频） */
export function mseMimeOf(material) {
  if (!material) return "";
  const ext = String(material.file_ext || "").toLowerCase();
  const mime = String(material.mime_type || "").toLowerCase();
  const audio = material.preview_mode === "audio" || material.file_type === "audio";
  if (!audio) return "";
  if (ext !== ".mp3" && mime !== "audio/mpeg" && mime !== "audio/mp3") return "";
  return supportsMp3Mse() ? "audio/mpeg" : "";
}

/** 从当前章节向后取连续可连续播放的音频章节 */
export function buildSequenceItems(materials, startId) {
  const idx = (materials || []).findIndex((m) => m.id === startId);
  if (idx < 0) return null;
  const mime = mseMimeOf(materials[idx]);
  if (!mime) return null;
  const items = [];
  for (let i = idx; i < materials.length; i++) {
    const m = materials[i];
    if (mseMimeOf(m) !== mime) break;
    items.push({
      id: m.id,
      title: m.title,
      duration: Number(m.duration) || 0,
      position: Number(m.position) || 0,
    });
  }
  if (!items.length) return null;
  return { mime, items };
}

export async function fetchDurations(ids) {
  const clean = [...new Set((ids || []).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 48);
  if (!clean.length) return {};
  try {
    const r = await sequenceDurations(clean);
    return r?.durations || {};
  } catch {
    return {};
  }
}

export function createSequenceEngine({
  audio, items, mime, startIndex = 0, startPos = 0, loop = false,
  onPosition, onChapter, onEnded, onError, onPlayBlocked,
}) {
  let destroyed = false;
  let ms = null;
  let sb = null;
  let objUrl = "";
  let sbError = null;
  let gen = 0;
  let runs = [];
  let loadIndex = startIndex;
  let loadPos = Math.max(0, Number(startPos) || 0);
  let loadOffset = 0;
  let fetchCtl = null;
  let lastIndex = -1;
  let pendingSeekTimer = null;
  let pendingSeekTarget = null;
  let pumpBusy = false;
  let pumpQueuedGen = null;
  let pendingLoopRebuild = false;
  let loopTimer = null;
  let endedSynthesized = false;

  // 单曲循环不依赖 <audio loop>：MSE 下缓冲会被回收，原生 loop 跳回开头可能没有数据。
  // 这里在接近结尾时把播放位置跳回本章开头（已缓冲则直接改 currentTime，未缓冲则按时间
  // 从服务端重新截取开头部分并重建缓冲），全程不调用 play()，WebView 手势限制不影响。
  const checkLoop = () => {
    if (destroyed || !loop || !sb || audio.paused) return;
    const info = describe(audio.currentTime);
    if (!info || !info.done || !(info.duration > 0)) return;
    const run = runs[info.index];
    if (!run) return;
    const remain = info.duration - info.local;
    if (remain > 5) { pendingLoopRebuild = false; return; }
    // 本章 0 秒在时间轴上的位置（从中间续播/拖动后 localBase > 0，需要回到真正的 0）
    const zeroT = run.t0 - run.localBase;
    if (zeroT >= 0 && covered(zeroT)) {
      if (remain <= 0.2) {
        pendingLoopRebuild = false;
        try { audio.currentTime = zeroT; } catch {}
        schedulePump(gen);
      }
      return;
    }
    if (remain <= 2.5 && !pendingLoopRebuild) {
      pendingLoopRebuild = true;
      rebuild(info.index, 0);
      setTimeout(() => { pendingLoopRebuild = false; }, 1500);
    }
  };

  const waitIdle = async () => {
    while (!destroyed && sb && sb.updating) {
      await new Promise((resolve) => {
        const done = () => {
          sb?.removeEventListener("updateend", done);
          sb?.removeEventListener("error", done);
          resolve();
        };
        sb?.addEventListener("updateend", done);
        sb?.addEventListener("error", done);
      });
    }
  };

  const bufferedEnd = () => {
    try {
      const b = sb?.buffered;
      if (!b || !b.length) return 0;
      return b.end(b.length - 1);
    } catch {
      return 0;
    }
  };

  const bufferedRanges = () => {
    const out = [];
    try {
      const b = sb?.buffered;
      if (b) for (let i = 0; i < b.length; i++) out.push([b.start(i), b.end(i)]);
    } catch {}
    return out;
  };

  const covered = (t, eps = 0.35) => bufferedRanges().some(([s, e]) => t >= s - eps && t <= e + eps);

  const describe = (time) => {
    const t = Number.isFinite(time) ? time : 0;
    let cur = null;
    for (let i = 0; i < runs.length; i++) {
      const r = runs[i];
      if (!r) continue;
      if (t + 0.12 >= r.t0 && (!cur || r.t0 >= cur.t0)) cur = r;
    }
    if (!cur) cur = runs.find(Boolean) || null;
    if (!cur) return null;
    const duration = cur.done ? cur.duration : (Number(cur.item.duration) || 0);
    let local = (t - cur.t0) + cur.localBase;
    if (duration > 0) local = Math.max(0, Math.min(local, duration));
    else local = Math.max(0, local);
    return {
      index: cur.index,
      item: cur.item,
      local,
      duration,
      t0: cur.t0,
      t1: cur.t1,
      done: !!cur.done,
    };
  };

  const fail = (err) => {
    if (destroyed) return;
    destroyed = true;
    gen += 1;
    try { fetchCtl?.abort(); } catch {}
    try { onError?.(err instanceof Error ? err : new Error(String(err || "播放失败"))); } catch {}
  };

  const appendBytes = async (bytes, runGen) => {
    if (destroyed || runGen !== gen) throw ABORT;
    await waitIdle();
    if (destroyed || runGen !== gen) throw ABORT;
    if (sbError) throw sbError;
    await freeSpace(runGen, KEEP_BEHIND_SEC, false);
    for (let attempt = 0; attempt < 6; attempt++) {
      if (destroyed || runGen !== gen) throw ABORT;
      if (sbError) throw sbError;
      try {
        sb.appendBuffer(bytes);
        await waitIdle();
        if (sbError) throw sbError;
        return;
      } catch (e) {
        if (e?.name === "QuotaExceededError" && sb) {
          // 缓冲空间不足：逐级更激进地释放已播历史后重试
          const keeps = [8, 4, 1];
          const keep = keeps[Math.min(attempt, keeps.length - 1)];
          const freed = await freeSpace(runGen, keep, true);
          if (freed) continue;
        }
        throw e;
      }
    }
    throw new Error("音频缓冲空间不足");
  };

  // 从缓冲头部释放已播放的历史数据；short 章节（总缓冲不超过上限）整段保留，
  // 保证单曲循环/回拖都在本地缓冲内。返回是否确实释放了空间。
  const freeSpace = async (runGen, keepBehind, force = false) => {
    if (destroyed || !sb || runGen !== gen) return false;
    const t = Number(audio.currentTime) || 0;
    let start = 0;
    let end = 0;
    try {
      const b = sb.buffered;
      if (!b || !b.length) return false;
      start = b.start(0);
      end = bufferedEnd();
    } catch { return false; }
    if (!force && end - start <= MAX_TOTAL_BUFFER_SEC) return false;
    const cutoff = t - keepBehind;
    if (cutoff <= start + 0.5 || cutoff >= end) return false;
    await waitIdle();
    if (destroyed || !sb || runGen !== gen || sb.updating) return false;
    try {
      sb.remove(start, cutoff);
      await waitIdle();
      return true;
    } catch {
      return false;
    }
  };

  // 缓冲领先播放位置超过上限时等待播放消耗：长章节不能一次性全塞进 SourceBuffer
  const waitDrain = async (runGen) => {
    for (;;) {
      if (destroyed || runGen !== gen) throw ABORT;
      const ahead = bufferedEnd() - (Number(audio.currentTime) || 0);
      if (ahead <= MAX_AHEAD_SEC) return;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  };

  const makeSourceBuffer = () => {
    const next = ms.addSourceBuffer(mime);
    next.addEventListener("error", () => {
      sbError = sbError || new Error("音频缓冲出错");
    });
    return next;
  };

  // 设置 timestampOffset 前必须等上一次 append 的解析完全结束（appendState 不能处于
  // PARSING_MEDIA_SEGMENT），否则会抛 InvalidStateError，这里短暂重试直到成功。
  const setTimestampOffset = async (t0, runGen) => {
    if (Math.abs((Number(sb.timestampOffset) || 0) - t0) <= 0.0005) return;
    for (let i = 0; i < 60; i++) {
      if (destroyed || runGen !== gen) throw ABORT;
      await waitIdle();
      try {
        sb.timestampOffset = t0;
        return;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    throw new Error("音频时间轴初始化失败");
  };

  const loadRun = async (run, runGen) => {
    const t0 = Number(run.t0) || 0;
    const url = run.localBase > 0.05 ? clipUrl(run.item.id, run.localBase) : streamUrl(run.item.id);
    const ctl = new AbortController();
    fetchCtl = ctl;
    let res;
    try {
      res = await fetch(url, { signal: ctl.signal });
    } catch (e) {
      if (runGen !== gen || e?.name === "AbortError") throw ABORT;
      throw new Error("加载音频失败");
    }
    if (!res.ok || !res.body) {
      throw new Error(`加载音频失败 (${res.status})`);
    }
    const reader = res.body.getReader();
    await waitIdle();
    if (destroyed || runGen !== gen) { try { ctl.abort(); } catch {} throw ABORT; }
    await setTimestampOffset(t0, runGen);
    let pending = new Uint8Array(0);
    const drainFrames = async (final) => {
      for (;;) {
        if (destroyed || runGen !== gen) throw ABORT;
        if (!pending.length) return;
        const r = mp3ChunkRange(pending);
        if (r.appendStart != null) {
          const out = pending.slice(r.appendStart, r.appendEnd);
          pending = pending.subarray(r.appendEnd);
          if (out.length) {
            await waitDrain(runGen);
            await appendBytes(out, runGen);
          }
          continue;
        }
        if (r.drop > 0 && r.drop < pending.length) {
          pending = pending.subarray(r.drop);
          if (final) continue;
          continue;
        }
        if (final) pending = new Uint8Array(0);
        return;
      }
    };
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (destroyed || runGen !== gen) { try { ctl.abort(); } catch {} throw ABORT; }
        if (value && value.length) {
          if (!pending.length) pending = value.slice();
          else {
            const merged = new Uint8Array(pending.length + value.length);
            merged.set(pending, 0);
            merged.set(value, pending.length);
            pending = merged;
          }
        }
        if (done) break;
        if (pending.length >= APPEND_CHUNK) await drainFrames(false);
      }
      await drainFrames(true);
    } finally {
      if (fetchCtl === ctl) fetchCtl = null;
    }
  };

  const pumpOnce = async (runGen) => {
    while (!destroyed && runGen === gen && loadIndex < items.length) {
      const ahead = bufferedEnd() - (Number(audio.currentTime) || 0);
      // 第一章直接加载；后续章节仅在缓冲不足 LOOKAHEAD 时继续追加，避免整门课程一次性下载
      if (loadIndex !== startIndex && ahead > LOOKAHEAD_SEC) break;
      const idx = loadIndex;
      const item = items[idx];
      const run = {
        index: idx,
        item,
        t0: loadOffset,
        t1: null,
        localBase: loadPos,
        done: false,
        duration: Number(item.duration) || 0,
      };
      runs[idx] = run;
      await loadRun(run, runGen);
      if (destroyed || runGen !== gen) return;
      await waitIdle();
      const endT = bufferedEnd();
      run.t1 = endT;
      run.done = true;
      run.duration = Math.max(0, (endT - run.t0) + run.localBase);
      if (run.duration > 0) item.duration = run.duration;
      loadIndex = idx + 1;
      loadPos = 0;
      loadOffset = endT;
      if (loadIndex >= items.length) {
        try { if (ms && ms.readyState === "open") ms.duration = endT; } catch {}
      }
    }
  };

  const schedulePump = (runGen = gen) => {
    pumpQueuedGen = runGen;
    if (pumpBusy) return;
    pumpBusy = true;
    (async () => {
      try {
        while (pumpQueuedGen != null && !destroyed) {
          const g = pumpQueuedGen;
          pumpQueuedGen = null;
          if (g !== gen) continue;
          try {
            await pumpOnce(g);
          } catch (e) {
            if (e !== ABORT && e?.name !== "AbortError" && !destroyed && g === gen) {
              fail(e);
              return;
            }
          }
        }
      } finally {
        pumpBusy = false;
      }
    })();
  };

  const handleTime = () => {
    if (destroyed) return;
    const info = describe(audio.currentTime);
    if (!info) return;
    if (info.index !== lastIndex) {
      const prev = lastIndex;
      lastIndex = info.index;
      try { onChapter?.(info, prev); } catch {}
    }
    try { onPosition?.(info); } catch {}
    schedulePump(gen);
    // MP3 的 MSE 时长估算可能比实际可解码长度多几十毫秒，最后一段播到缓冲末尾时
    // currentTime 会卡在 duration 之前而始终不派发 ended；这里在末段停滞时补发结束处理。
    if (!loop && !endedSynthesized && info.done && info.duration > 0 && info.index === items.length - 1) {
      const run = runs[info.index];
      const endT = run ? run.t1 : audio.duration;
      if (Number.isFinite(endT) && audio.readyState <= 2 && audio.currentTime >= endT - 0.12) {
        endedSynthesized = true;
        try { audio.pause(); } catch {}
        handleEnded();
      }
    }
  };

  const handleEnded = () => {
    if (destroyed) return;
    endedSynthesized = true;
    const info = describe(audio.currentTime);
    if (info) {
      try { onPosition?.(info); } catch {}
    }
    try { onEnded?.(info); } catch {}
  };

  const rebuild = async (index, localPos) => {
    if (destroyed || !sb || !ms) return;
    endedSynthesized = false;
    const runGen = ++gen;
    pumpQueuedGen = null;
    if (fetchCtl) { try { fetchCtl.abort(); } catch {} fetchCtl = null; }
    try {
      await waitIdle();
      if (destroyed || runGen !== gen) return;
      const end = bufferedEnd();
      if (end > 0) {
        try {
          sb.remove(0, end + 1);
          await waitIdle();
        } catch {}
      }
      if (destroyed || runGen !== gen) return;
      runs = [];
      loadIndex = index;
      loadPos = Math.max(0, Number(localPos) || 0);
      loadOffset = 0;
      try { audio.currentTime = 0; } catch {}
      // 单章（循环/播完暂停）重建后总时长要按截取起点重新估算，等整章加载完再校正
      if (items.length === 1) {
        const total = Number(items[0].duration) || 0;
        if (total > 0) {
          try { ms.duration = Math.max(0.1, total - loadPos); } catch {}
        }
      }
      // 帧对齐追加保证 appendState 已回到 WAITING_FOR_SEGMENT，这里可安全把时间轴归零
      await setTimestampOffset(0, runGen);
      schedulePump(runGen);
    } catch (e) {
      if (!destroyed && runGen === gen) fail(e);
    }
  };

  const seek = (localSeconds) => {
    if (destroyed || !sb) return;
    const cur = describe(audio.currentTime);
    if (!cur) return;
    const idx = cur.index;
    const dur = cur.duration;
    const target = dur > 0 ? Math.max(0, Math.min(Number(localSeconds) || 0, dur)) : Math.max(0, Number(localSeconds) || 0);
    const run = runs[idx];
    if (run) {
      const timelineT = run.t0 + (target - run.localBase);
      if (timelineT >= 0 && covered(timelineT)) {
        pendingSeekTarget = null;
        if (pendingSeekTimer) { clearTimeout(pendingSeekTimer); pendingSeekTimer = null; }
        endedSynthesized = false;
        try { audio.currentTime = timelineT; } catch {}
        schedulePump(gen);
        return;
      }
    }
    pendingSeekTarget = { index: idx, local: target };
    if (pendingSeekTimer) clearTimeout(pendingSeekTimer);
    pendingSeekTimer = setTimeout(() => {
      pendingSeekTimer = null;
      const tgt = pendingSeekTarget;
      pendingSeekTarget = null;
      if (tgt) rebuild(tgt.index, tgt.local);
    }, 140);
  };

  const start = ({ autoplay = false } = {}) => {
    try {
      ms = new MediaSource();
      objUrl = URL.createObjectURL(ms);
      ms.addEventListener("sourceopen", () => {
        if (destroyed) return;
        try {
          sb = makeSourceBuffer();
          // 单章（单曲循环/播完暂停）可以先按已知时长给出总长度，
          // 长章节边播边加载时也能正确触发循环/结束。
          if (items.length === 1) {
            const total = Number(items[0].duration) || 0;
            if (total > 0) {
              const est = Math.max(0.1, total - (Number(loadPos) || 0));
              try { ms.duration = est; } catch {}
            }
          }
          schedulePump(gen);
        } catch (e) {
          fail(e);
        }
      }, { once: true });
      audio.addEventListener("timeupdate", handleTime);
      audio.addEventListener("seeked", handleTime);
      audio.addEventListener("ended", handleEnded);
      try { audio.loop = false; } catch {}
      if (loop) {
        if (loopTimer) clearInterval(loopTimer);
        loopTimer = setInterval(checkLoop, 40);
      }
      audio.src = objUrl;
      // 必须在用户手势调用栈内同步调用 play()：WebView 要求播放由用户手势发起，
      // 放到 sourceopen 回调里就已经不是手势上下文了。
      if (autoplay) {
        const p = audio.play();
        if (p && typeof p.catch === "function") {
          p.catch((e) => {
            if (e?.name === "AbortError") return;
            try { onPlayBlocked?.(e); } catch {}
          });
        }
      }
    } catch (e) {
      fail(e);
    }
  };

  const destroy = () => {
    destroyed = true;
    gen += 1;
    pumpQueuedGen = null;
    if (loopTimer) { clearInterval(loopTimer); loopTimer = null; }
    if (pendingSeekTimer) { clearTimeout(pendingSeekTimer); pendingSeekTimer = null; }
    try { fetchCtl?.abort(); } catch {}
    fetchCtl = null;
    try {
      audio.removeEventListener("timeupdate", handleTime);
      audio.removeEventListener("seeked", handleTime);
      audio.removeEventListener("ended", handleEnded);
    } catch {}
    try { if (sb && ms && ms.readyState === "open" && !sb.updating) sb.abort?.(); } catch {}
    try { audio.removeAttribute("src"); audio.load?.(); } catch {}
    try { if (objUrl) URL.revokeObjectURL(objUrl); } catch {}
    try { if (ms && ms.readyState === "open") ms.endOfStream?.(); } catch {}
    runs = [];
    sb = null;
    ms = null;
    objUrl = "";
  };

  return {
    start, seek, destroy,
    getPosition: (time) => describe(time == null ? audio.currentTime : time),
    isEnded: () => endedSynthesized || !!audio.ended,
    markReplayed: () => { endedSynthesized = false; },
  };
}
