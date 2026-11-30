import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileStat, openRange, resolveMaterialFile, readCappedFile } from "./files.js";
import { extOf, VIDEO_EXTS } from "./media.js";
import { setting } from "./db.js";
import { convertSubtitleToVTT, subtitleText, vttToSRT } from "./subtitles.js";
import {
  probe, browserPlayable, ffmpegRun, ffmpegProcess, ffmpegAvailable, binaries,
  remuxArgs, segmentArgs, streamArgs, keyframeProbeArgs, parseKeyframes, castPlan, hardsubStreamArgs,
  HLS_SEGMENT_SECONDS, CACHE_DIR, CACHE_LIMIT_GB, HLS_COPY_VIDEO_CODECS,
} from "./ffmpeg.js";

// 与 OfflineU 的 transcode.go / hls.go / cache.go 对应：
// /api/media/status 决策 → HLS 分片或后台 remux → /files 命中缓存 MP4 → 投屏实时流。
// 远程来源（WebDAV/SMB）恒为 raw：不 ffprobe、不转码、不投屏流。

const execFileAsync = promisify(execFile);
const BROWSER_DIR = path.join(CACHE_DIR, "browser");
const HLS_DIR = path.join(CACHE_DIR, "hls");
const jobs = new Map();
const failures = new Map();

function runJob(key, fn) {
  if (jobs.has(key)) return jobs.get(key);
  const task = Promise.resolve().then(fn)
    .catch((e) => { failures.set(key, e.message || String(e)); throw e; })
    .finally(() => jobs.delete(key));
  jobs.set(key, task);
  return task;
}

const sha = (text) => crypto.createHash("sha1").update(text).digest("hex");
const cacheKey = (target, stat) => sha(`${path.resolve(target.path)}|${stat.size}|${stat.mtimeMs}`);
// 同一个源文件可能同时存在「源视频直通（copy）」与「H.264 转码（enc）」两套缓存，
// 文件名 / 目录都必须带上模式，否则支持 HEVC 的客户端与不支持的客户端会互相踩缓存。
const browserFile = (key, copyVideo = false) => path.join(BROWSER_DIR, `${key}${copyVideo ? "-copy" : ""}.mp4`);
// 分片格式版本：改动 segmentArgs（时间戳/切片方式）后必须 +1，
// 让旧格式的 index.json 与已缓存分片全部失效（目录带版本号）。
const HLS_INDEX_VERSION = 6;
const hlsMode = (copyVideo) => (copyVideo ? "copy" : "enc");
const hlsDir = (key, copyVideo = false) => path.join(HLS_DIR, `${key}-v${HLS_INDEX_VERSION}-${hlsMode(copyVideo)}`);
const indexFile = (key, copyVideo = false) => path.join(hlsDir(key, copyVideo), "index.json");
const segmentFile = (key, i, copyVideo = false) => path.join(hlsDir(key, copyVideo), `seg_${String(i).padStart(5, "0")}.ts`);

/** 客户端通过 ?codecs=h264,hevc 声明能解码的视频编码；缺省只信任 H.264。 */
export function clientVideoCodecs(value) {
  const out = new Set(["h264"]);
  for (const part of String(value || "").split(",")) {
    const codec = part.trim().toLowerCase();
    if (HLS_COPY_VIDEO_CODECS.has(codec)) out.add(codec);
  }
  return out;
}

async function atomicWrite(file, data) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await fsp.writeFile(tmp, data);
  await fsp.rename(tmp, file);
}

async function indexFor(key, stat, copyVideo = false) {
  try {
    const idx = JSON.parse(await fsp.readFile(indexFile(key, copyVideo), "utf8"));
    if (idx.version === HLS_INDEX_VERSION && idx.size === stat.size && idx.mtime === stat.mtimeMs
      && !!idx.copy_video === !!copyVideo && Array.isArray(idx.segments) && idx.segments.length) return idx;
  } catch {}
  return null;
}

function fixedGrid(duration) {
  const out = [];
  for (let start = 0; start < duration; start += HLS_SEGMENT_SECONDS) {
    out.push({ start, duration: Math.min(HLS_SEGMENT_SECONDS, duration - start) });
  }
  return out.filter((s) => s.duration > 0.01);
}

async function buildIndex(target, stat, facts, key, copyVideo) {
  let segments;
  if (copyVideo) {
    const { ffprobe } = binaries();
    if (!ffprobe) throw new Error("缺少 ffprobe，无法建立关键帧索引");
    const { stdout } = await execFileAsync(ffprobe, keyframeProbeArgs(target.path),
      { timeout: 10 * 60 * 1000, maxBuffer: 32 * 1024 * 1024, windowsHide: true });
    const frames = parseKeyframes(stdout).filter((t) => t > 0.001);
    if (!frames.length) throw new Error("未找到关键帧，无法按关键帧切片");
    segments = [];
    let start = 0;
    for (const t of frames) {
      if (t >= start + HLS_SEGMENT_SECONDS && t > start + 0.25) {
        segments.push({ start, duration: t - start });
        start = t;
      }
    }
    const tail = facts.duration - start;
    if (tail > 0.25) segments.push({ start, duration: tail });
    else if (segments.length) segments[segments.length - 1].duration += Math.max(0, tail);
    if (!segments.length) throw new Error("未找到关键帧，无法按关键帧切片");
  } else {
    segments = fixedGrid(facts.duration);
  }
  await atomicWrite(indexFile(key, copyVideo), JSON.stringify({
    version: HLS_INDEX_VERSION, size: stat.size, mtime: stat.mtimeMs, duration: facts.duration,
    copy_video: copyVideo, video_codec: facts.video?.codec || "", segments,
  }));
}

function remuxReady(target, stat, key, copyVideo = false) {
  try {
    const file = browserFile(key, copyVideo);
    const st = fs.statSync(file);
    return st.size > 0 && st.mtimeMs >= stat.mtimeMs;
  } catch { return false; }
}

async function buildRemux(target, facts, key, copyVideo = false) {
  const output = browserFile(key, copyVideo);
  const tmp = `${output}.tmp`;
  await fsp.mkdir(BROWSER_DIR, { recursive: true });
  await ffmpegRun(remuxArgs(target.path, facts, tmp, { copyVideo }), 4 * 60 * 60 * 1000);
  await fsp.rename(tmp, output);
  trimCache();
}

async function trimCache() {
  if (!Number.isFinite(CACHE_LIMIT_GB) || CACHE_LIMIT_GB <= 0) return;
  const limit = CACHE_LIMIT_GB * 1024 ** 3;
  try {
    const files = [];
    for (const dir of [BROWSER_DIR, HLS_DIR]) {
      const walk = (current) => {
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
          const full = path.join(current, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (!entry.name.endsWith(".tmp")) {
            try { const st = fs.statSync(full); files.push({ full, size: st.size, mtime: st.mtimeMs }); } catch {}
          }
        }
      };
      if (fs.existsSync(dir)) walk(dir);
    }
    let total = files.reduce((sum, f) => sum + f.size, 0);
    if (total <= limit) return;
    files.sort((a, b) => a.mtime - b.mtime);
    for (const file of files) {
      if (total <= limit * 0.75) break;
      if (Date.now() - file.mtime < 2 * 60 * 1000) continue;
      try { fs.unlinkSync(file.full); total -= file.size; } catch {}
    }
  } catch {}
}

const canStreamHLS = (facts) => !!facts?.video && facts.duration > 0 && !!binaries().ffprobe;

/**
 * /api/media/status：direct / hls / remux / raw。start=false 只判定，不启动后台任务。
 * codecs 是客户端声明的可解码视频编码（h264,hevc…）：命中时 HLS / remux 直接复用
 * 源视频轨，保留 4K / HDR，只转音频，画质与「原码播放」一致。
 */
export async function mediaStatus(target, { materialId, token = "", hls = true, start = true, codecs = "" } = {}) {
  const base = { mode: "raw", ready: true, preparing: false, hls_ready: false, needs_reencode: false, video_copy: false };
  if (!target || target.remote) return { ...base, remote: !!target?.remote };

  // 原生可播的文件始终直连，不受转码开关影响。
  const stat = await fileStat(target);
  const facts = await probe(target.path);
  const playable = browserPlayable(facts);
  const fileInfo = { size: stat.size, duration: facts?.duration || 0 };
  if (playable) return { ...base, ...fileInfo, mode: "direct", mime: playable };
  const info = facts
    ? { ...fileInfo, video_codec: facts.video?.codec || "", audio_codec: facts.audio?.codec || "", needs_transcode: true }
    : fileInfo;
  if (setting("enable_transcoding", "true") === "false") {
    return facts ? { ...base, ...info, transcoding_disabled: true } : base;
  }
  if (!ffmpegAvailable()) return facts ? { ...base, ...info, ffmpeg_missing: true } : base;
  if (!facts) return base;

  const key = cacheKey(target, stat);
  const clientCodecs = clientVideoCodecs(codecs);
  const videoCopy = !!facts.video && HLS_COPY_VIDEO_CODECS.has(facts.video.codec) && clientCodecs.has(facts.video.codec);
  const needsReencode = !!facts.video && !videoCopy;
  const common = {
    size: stat.size, duration: facts.duration, video_codec: facts.video?.codec || "",
    audio_codec: facts.audio?.codec || "", needs_reencode: needsReencode, video_copy: videoCopy,
  };
  const copyQuery = videoCopy ? "&copy=1" : "";

  if (hls && canStreamHLS(facts)) {
    const idx = await indexFor(key, stat, videoCopy);
    const jobKey = `hls-index:${key}:${hlsMode(videoCopy)}`;
    if (!idx && start && !jobs.has(jobKey)) runJob(jobKey, () => buildIndex(target, stat, facts, key, videoCopy)).catch(() => {});
    return {
      ...base, ...common, mode: "hls", hls_ready: !!idx,
      hls_url: `/api/hls/playlist.m3u8?id=${materialId}&token=${encodeURIComponent(token)}${copyQuery}`,
      error: failures.get(jobKey) || "",
    };
  }

  const ready = remuxReady(target, stat, key, videoCopy);
  const jobKey = `remux:${key}:${hlsMode(videoCopy)}`;
  if (!ready && start && !jobs.has(jobKey)) runJob(jobKey, () => buildRemux(target, facts, key, videoCopy)).catch(() => {});
  const error = failures.get(jobKey) || "";
  return { ...base, ...common, mode: "remux", ready, preparing: !ready && !error, error };
}

/** VOD 播放列表；索引未就绪返回 null（路由回 503）。 */
export async function hlsPlaylist(target, materialId, token = "", copyVideo = false) {
  const stat = await fileStat(target);
  const key = cacheKey(target, stat);
  const idx = await indexFor(key, stat, copyVideo);
  if (!idx) return null;
  const maxDuration = Math.max(...idx.segments.map((s) => s.duration));
  const lines = [
    "#EXTM3U",
    // 只有「HEVC 源视频直通」需要 HLS v7；转码输出 H.264 时保持 v3 兼容老设备。
    `#EXT-X-VERSION:${idx.copy_video && idx.video_codec === "hevc" ? "7" : "3"}`,
    "#EXT-X-PLAYLIST-TYPE:VOD", "#EXT-X-MEDIA-SEQUENCE:0",
    "#EXT-X-INDEPENDENT-SEGMENTS",
    `#EXT-X-TARGETDURATION:${Math.ceil(maxDuration)}`,
  ];
  idx.segments.forEach((segment, i) => {
    lines.push(`#EXTINF:${Number(segment.duration).toFixed(3)},`);
    lines.push(`/api/hls/segment?id=${materialId}&i=${i}&token=${encodeURIComponent(token)}${copyVideo ? "&copy=1" : ""}`);
  });
  lines.push("#EXT-X-ENDLIST", "");
  return lines.join("\n");
}

/** 返回 {status, stream, size}；status: ready / pending / error。 */
export async function hlsSegment(target, index, copyVideo = false) {
  const stat = await fileStat(target);
  const key = cacheKey(target, stat);
  const idx = await indexFor(key, stat, copyVideo);
  if (!idx) return { status: "pending" };
  const segment = idx.segments[index];
  if (!segment) return { status: "error", message: "分片序号越界" };
  const file = segmentFile(key, index, copyVideo);
  if (!fs.existsSync(file)) {
    const jobKey = `hls-segment:${key}:${hlsMode(copyVideo)}:${index}`;
    if (jobs.has(jobKey)) return { status: "pending" };
    const facts = await probe(target.path);
    try {
      await runJob(jobKey, async () => {
        const tmp = `${file}.tmp`;
        await fsp.mkdir(hlsDir(key, copyVideo), { recursive: true });
        await ffmpegRun(segmentArgs(target.path, facts, segment, tmp, { copyVideo }), 5 * 60 * 1000);
        await fsp.rename(tmp, file);
        trimCache();
      });
    } catch (e) { return { status: "error", message: e.message }; }
  }
  const size = fs.statSync(file).size;
  return { status: "ready", stream: fs.createReadStream(file), size };
}

function parseRange(req, size) {
  const header = req.headers?.range;
  if (!header) return null;
  const m = /bytes=(\d*)-(\d*)/.exec(header);
  let start = m?.[1] ? parseInt(m[1], 10) : 0;
  let end = m?.[2] ? parseInt(m[2], 10) : size - 1;
  if (!Number.isFinite(start) || start < 0) start = 0;
  if (!Number.isFinite(end) || end >= size) end = size - 1;
  return { start, end };
}

/** /api/stream/:id 命中已生成的浏览器 MP4 时替换原始文件（与 OfflineU ServeBrowser 一致）。 */
export async function serveBrowser(target, req, res) {
  if (!target || target.remote) return false;
  const facts = await probe(target.path);
  // 已经生成的缓存 MP4 与 ffmpeg 当前是否可用无关；探测失败时按扩展名兜底。
  if (facts && browserPlayable(facts)) return false;
  const stat = await fileStat(target);
  const key = cacheKey(target, stat);
  // 只有客户端明确声明能解码源编码时才用「源视频直通」缓存；
  // 投屏 / 老客户端不带 codecs，继续走 H.264 兼容缓存。
  const copyVideo = !!facts?.video && HLS_COPY_VIDEO_CODECS.has(facts.video.codec)
    && clientVideoCodecs(req.query.codecs).has(facts.video.codec);
  if (!remuxReady(target, stat, key, copyVideo)) return false;
  const cache = { remote: false, path: browserFile(key, copyVideo) };
  const total = (await fileStat(cache)).size;
  const range = parseRange(req, total);
  const opened = await openRange(cache, range?.start ?? 0, range?.end ?? Infinity);
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("Content-Type", facts ? (facts.video ? "video/mp4" : "audio/mp4")
    : (VIDEO_EXTS.has(extOf(target.path)) ? "video/mp4" : "audio/mp4"));
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (opened.unsatisfiable) {
    res.status(416).setHeader("Content-Range", `bytes */${total}`);
    res.end();
    return true;
  }
  if (opened.partial) {
    res.status(206);
    res.setHeader("Content-Range", `bytes ${opened.start}-${opened.end}/${total}`);
  }
  res.setHeader("Content-Length", Math.max(0, opened.end - opened.start + 1));
  opened.stream.pipe(res);
  return true;
}

/** 投屏能力评估；externalSubtitle 表示章节已有同名外挂字幕文件。 */
export async function castPlanFor(target, externalSubtitle = false) {
  if (!target || target.remote) {
    return { needs_transcode: false, transcode_available: false, reason: "remote", has_subtitle: externalSubtitle };
  }
  const facts = await probe(target.path);
  const embedded = (facts?.subtitles || []).some((s) => s.text);
  return {
    ...castPlan(facts, extOf(target.path)),
    has_subtitle: externalSubtitle || (embedded && ffmpegAvailable()),
  };
}

// ---------------- 字幕 ----------------

const SUBTITLE_DIR = path.join(CACHE_DIR, "subtitles");
const subtitleJobs = new Map();

function embeddedSubtitleFile(target, stat, index) {
  const key = crypto.createHash("sha1")
    .update(`${path.resolve(target.path)}|${stat.size}|${stat.mtimeMs}|${index}`)
    .digest("hex");
  return path.join(SUBTITLE_DIR, `${key}.vtt`);
}

/**
 * 内嵌文本字幕轨 → WebVTT 文本（按文件 size+mtime+轨道号做磁盘缓存，
 * 同一轨的并发请求合并成一次 ffmpeg 转换）。浏览器 <track> 与投屏外挂字幕共用。
 */
export function embeddedSubtitleVTT(target, index) {
  const jobKey = `${target.path}#${index}`;
  if (subtitleJobs.has(jobKey)) return subtitleJobs.get(jobKey);
  const task = (async () => {
    const stat = await fileStat(target);
    const output = embeddedSubtitleFile(target, stat, index);
    try {
      const cached = await fsp.readFile(output, "utf8");
      if (cached) return cached;
    } catch {}
    await fsp.mkdir(SUBTITLE_DIR, { recursive: true });
    const tmp = `${output}.${process.pid}.tmp.vtt`;
    try {
      await ffmpegRun([
        "-hide_banner", "-loglevel", "error", "-nostdin",
        "-i", target.path, "-map", `0:${index}`, "-c:s", "webvtt", "-f", "webvtt", tmp,
      ], 5 * 60 * 1000);
      const text = await fsp.readFile(tmp, "utf8");
      await fsp.rename(tmp, output);
      return text;
    } finally {
      await fsp.rm(tmp, { force: true }).catch(() => {});
    }
  })().finally(() => subtitleJobs.delete(jobKey));
  subtitleJobs.set(jobKey, task);
  return task;
}

/** 内嵌字幕里挑一条能转文本的轨（优先 default）。PGS/DVD 图形字幕无法烧录成文本。 */
export function pickTextTrack(facts) {
  const list = facts?.subtitles || [];
  return list.find((s) => s.text && s.default) || list.find((s) => s.text) || null;
}

/**
 * 烧录投屏用的字幕文件：外挂字幕或内嵌文本轨统一转成 SRT 落到缓存目录，
 * 返回磁盘路径（libass 的 subtitles 滤镜直接读文件）；没有可用字幕返回 ""。
 * subtitle: null / { from: "external" } / { from: "embedded", index }，不传时自动挑轨。
 */
export async function subtitleBurnFile(material, subtitle = null) {
  if (!material) return "";
  let vtt = "";
  let key = "";
  if (material.subtitle_path && subtitle?.from !== "embedded") {
    const external = resolveMaterialFile({ file_path: material.subtitle_path });
    if (external) {
      const [buffer] = await readCappedFile(external, 4 * 1024 * 1024);
      vtt = convertSubtitleToVTT(external.path, subtitleText(buffer));
      key = `ext|${external.path}|${buffer.length}`;
    }
  }
  if (!vtt) {
    const target = resolveMaterialFile(material);
    if (!target || target.remote) return "";
    const facts = await probe(target.path);
    const track = Number.isInteger(subtitle?.index)
      ? (facts?.subtitles || []).find((s) => s.text && s.index === subtitle.index)
      : pickTextTrack(facts);
    if (!track) return "";
    vtt = await embeddedSubtitleVTT(target, track.index);
    key = `emb|${target.path}|${track.index}`;
  }
  const srt = vttToSRT(vtt);
  if (!srt) return "";
  await fsp.mkdir(SUBTITLE_DIR, { recursive: true });
  const file = path.join(SUBTITLE_DIR, `burn-${sha(key).slice(0, 20)}.srt`);
  try {
    if (await fsp.readFile(file, "utf8") === srt) return file;
  } catch {}
  await fsp.writeFile(file, srt);
  return file;
}

/** 投屏设备拉取的实时转码流；请求断开即杀掉 ffmpeg。 */
export function castStream(target, facts, start, req, res, subtitleFile = "") {
  // 有烧录字幕时走重编码流（字幕烧进画面，电视不用支持外挂字幕）。
  if (subtitleFile) {
    burnStream(target, facts, start, req, res, subtitleFile, "ts");
    return;
  }
  const { args, mime } = streamArgs(target.path, facts, start, extOf(target.path));
  const { child, done } = ffmpegProcess(args);
  res.setHeader("Content-Type", mime);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-LiteClass-Stream", "ffmpeg");
  child.stdout.pipe(res);
  const stop = () => { if (!child.killed) child.kill(); };
  req.on("close", stop);
  res.on("close", stop);
  done.catch(() => { if (!res.headersSent) res.status(500).end("转码失败"); else res.end(); });
}

/** 烧录字幕的实时流：container="ts" 给 DLNA 电视，"mp4"（fMP4）给浏览器 / 接力投屏。 */
export function burnStream(target, facts, start, req, res, subtitleFile, container = "mp4") {
  const { args, mime } = hardsubStreamArgs(target.path, facts, start, subtitleFile, container);
  const { child, done } = ffmpegProcess(args);
  res.setHeader("Content-Type", mime);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-LiteClass-Stream", "ffmpeg-hardsub");
  child.stdout.pipe(res);
  // 设备/浏览器断开就立刻杀掉编码进程，避免继续占 CPU。
  const stop = () => { if (!child.killed) child.kill(); };
  req.on("close", stop);
  res.on("close", stop);
  done.catch(() => { if (!res.headersSent) res.status(500).end("烧录转码失败"); else res.end(); });
}
