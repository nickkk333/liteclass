import dgram from "node:dgram";
import crypto from "node:crypto";
import { XMLParser } from "fast-xml-parser";
import { get, all, run, now } from "./db.js";
import { resolveMaterialFile, readCappedFile } from "./files.js";
import { extOf, mimeOf, previewMode, VIDEO_EXTS } from "./media.js";
import { probe, ffmpegAvailable, castPlan, formatClock, hasRealVideo } from "./ffmpeg.js";
import { castStream, embeddedSubtitleVTT, pickTextTrack, subtitleBurnFile } from "./transcode.js";
import { convertSubtitleToVTT, subtitleText, vttToSRT } from "./subtitles.js";

// 与 OfflineU 的 dlna.go / castsession.go 对应：SSDP 发现 → SOAP 控制 →
// 单会话看门狗（进度回写、播完自动下一节）→ 设备拉取的 ffmpeg 实时流。
// 浏览器只负责选设备与显示状态，全部逻辑在服务端。

const SSDP_HOST = "239.255.255.250";
const AVTRANSPORT = "urn:schemas-upnp-org:service:AVTransport:1";
const parser = new XMLParser({ ignoreAttributes: false, removeNSPrefix: true, trimValues: true });
const asArray = (v) => v == null ? [] : Array.isArray(v) ? v : [v];
const xmlEscape = (s) => String(s ?? "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;").replace(/'/g, "&apos;");

export const dlnaEnabled = () => process.env.LITECLASS_DLNA !== "off" && process.env.LITECLASS_DLNA !== "0";

// ---------------- 设备发现 ----------------

let cache = { at: 0, devices: [] };

async function fetchDevice(location) {
  try {
    const res = await fetch(location, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return null;
    const root = parser.parse(await res.text())?.root;
    if (!root?.device) return null;
    const base = String(root.URLBase || location);
    let found = null;
    const walk = (device) => {
      if (!device || found) return;
      const service = asArray(device.serviceList?.service)
        .find((s) => String(s.serviceType || "").toLowerCase().includes("avtransport"));
      if (service) {
        try {
          const control = new URL(String(service.controlURL || ""), base).href;
          found = {
            udn: String(device.UDN || root.device.UDN || location),
            name: String(device.friendlyName || root.device.friendlyName || "未知设备"),
            manufacturer: String(device.manufacturer || ""),
            model: String(device.modelName || ""),
            address: new URL(control).hostname,
            location,
            control_url: control,
            service_type: String(service.serviceType || AVTRANSPORT),
          };
        } catch {}
      }
      for (const child of asArray(device.deviceList?.device)) walk(child);
    };
    walk(root.device);
    return found;
  } catch { return null; }
}

function ssdpDiscover() {
  return new Promise((resolve) => {
    const socket = dgram.createSocket("udp4");
    const locations = new Set();
    socket.on("error", () => {});
    socket.on("message", (message) => {
      for (const line of message.toString("latin1").split(/\r?\n/)) {
        const match = /^location\s*:\s*(.+)$/i.exec(line.trim());
        if (match) locations.add(match[1].trim());
      }
    });
    const packet = (st) => Buffer.from(
      `M-SEARCH * HTTP/1.1\r\nHOST: ${SSDP_HOST}:1900\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: ${st}\r\n\r\n`
    );
    try {
      socket.bind(0, () => {
        for (const st of ["urn:schemas-upnp-org:device:MediaRenderer:1", "ssdp:all"]) {
          socket.send(packet(st), 1900, SSDP_HOST);
        }
      });
    } catch { resolve([]); return; }
    setTimeout(async () => {
      try { socket.close(); } catch {}
      const devices = (await Promise.all([...locations].slice(0, 32).map(fetchDevice))).filter(Boolean);
      resolve(devices.sort((a, b) => a.name.localeCompare(b.name, "zh-CN")));
    }, 2500);
  });
}

export async function devices(force = false) {
  if (!force && Date.now() - cache.at < 30 * 1000) return cache.devices;
  const found = await ssdpDiscover();
  // 一次没扫到但有历史设备时保留旧列表，避免网络抖动让菜单变空
  cache = { at: Date.now(), devices: found.length || !cache.devices.length ? found : cache.devices };
  return cache.devices;
}

export async function lookupDevice(udn) {
  let device = (await devices()).find((d) => d.udn === udn);
  if (!device) device = (await devices(true)).find((d) => d.udn === udn);
  if (!device) throw new Error("投屏设备已不可达，请刷新设备列表");
  return device;
}

// ---------------- SOAP ----------------

async function soap(device, action, params = {}) {
  const inner = Object.entries(params).map(([key, value]) => `<${key}>${xmlEscape(value)}</${key}>`).join("");
  const body = `<?xml version="1.0" encoding="utf-8"?>`
    + `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">`
    + `<s:Body><u:${action} xmlns:u="${device.service_type}">${inner}</u:${action}></s:Body></s:Envelope>`;
  const res = await fetch(device.control_url, {
    method: "POST",
    headers: { "Content-Type": 'text/xml; charset="utf-8"', SOAPACTION: `"${device.service_type}#${action}"` },
    body,
    signal: AbortSignal.timeout(8000),
  });
  const text = await res.text();
  const fault = /<errorDescription>([\s\S]*?)<\/errorDescription>/i.exec(text);
  if (fault) throw new Error(`${fault[1]} (UPnP 错误)`);
  if (/<UPnPError>/i.test(text)) throw new Error("设备返回 UPnP 错误");
  if (!res.ok) throw new Error(`SOAP ${action} 失败 (HTTP ${res.status})`);
  return text;
}

const clockToSeconds = (value) => {
  const parts = String(value || "").split(":").map(Number);
  if (parts.length < 3 || parts.some((n) => !Number.isFinite(n))) return 0;
  return parts.reduce((total, part) => total * 60 + part, 0);
};

async function positionInfo(device) {
  // TransportState 属于 GetTransportInfo（GetPositionInfo 里通常没有），两者都要取。
  const [posText, transText] = await Promise.all([
    soap(device, "GetPositionInfo", { InstanceID: 0 }),
    soap(device, "GetTransportInfo", { InstanceID: 0 }).catch(() => ""),
  ]);
  const info = parser.parse(posText)?.Envelope?.Body?.GetPositionInfoResponse;
  if (!info) return null;
  const trans = transText ? parser.parse(transText)?.Envelope?.Body?.GetTransportInfoResponse : null;
  return {
    position: clockToSeconds(info.RelTime),
    duration: clockToSeconds(info.TrackDuration),
    state: String(trans?.CurrentTransportState || info.TransportState || "").toUpperCase(),
  };
}

export function didlLite(title, url, mime, video, subtitle = null) {
  const caption = subtitle?.url ? ` xmlns:sec="http://www.sec.co.kr/dlna"` : "";
  let out = `<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" `
    + `xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/"${caption}>`
    + `<item id="liteclass-0" parentID="-1" restricted="1">`
    + `<dc:title>${xmlEscape(title)}</dc:title>`
    + `<upnp:class>object.item.${video ? "videoItem" : "audioItem.musicTrack"}</upnp:class>`
    + `<res protocolInfo="http-get:*:${mime}:*">${xmlEscape(url)}</res>`;
  if (subtitle?.url) {
    // 三星（及同源方案）读 sec:CaptionInfoEx / CaptionInfo 扩展；
    // LG、索尼和多数安卓电视忽略 sec 扩展，而是把 MIME 明显不是视频的第二个 <res> 当成外挂字幕。
    out += `<sec:CaptionInfoEx sec:type="${xmlEscape(subtitle.type)}">${xmlEscape(subtitle.url)}</sec:CaptionInfoEx>`
      + `<sec:CaptionInfo sec:type="${xmlEscape(subtitle.type)}">${xmlEscape(subtitle.url)}</sec:CaptionInfo>`
      + `<res protocolInfo="http-get:*:*${xmlEscape(subtitle.mime)}:*">${xmlEscape(subtitle.url)}</res>`;
  }
  out += `</item></DIDL-Lite>`;
  return out;
}

// ---------------- 投屏字幕 ----------------
// 与 OfflineU 一致：字幕单独给一个 URL 由电视自己拉，视频流里不带字幕轨。
// 统一转成 SRT 再推给设备，兼容性最好（ASS/SBV/SMI 等先转 WebVTT 再转 SRT）。

function externalSubtitleTarget(material) {
  if (!material?.subtitle_path) return null;
  return resolveMaterialFile({ file_path: material.subtitle_path });
}

const isEmbeddedChoice = (choice) => /^e\d+$/.test(choice);

/** 投屏字幕选择：auto（外挂优先）/ off / external / e<index> */
export function subtitleChoiceOf(value) {
  const choice = String(value || "auto");
  if (choice === "off" || choice === "external") return choice;
  return isEmbeddedChoice(choice) ? choice : "auto";
}

export function embeddedSubtitleChoice(value) {
  const trackParam = String(value || "");
  if (isEmbeddedChoice(trackParam)) return { from: "embedded", index: Number(trackParam.slice(1)) };
  if (trackParam === "external") return { from: "external" };
  return null;
}

/** 本次投屏要附带的外挂字幕；null 表示不推字幕。 */
function castSubtitle(material, facts, choice = "auto") {
  if (choice === "off") return null;
  const base = { ext: ".srt", type: "srt", mime: "text/srt" };
  const external = !!externalSubtitleTarget(material);
  if (choice === "external") return external ? { ...base, from: "external" } : null;
  if (choice === "auto" && external) return { ...base, from: "external" };
  const wantIndex = isEmbeddedChoice(choice) ? Number(choice.slice(1)) : null;
  const track = wantIndex == null
    ? pickTextTrack(facts)
    : (facts?.subtitles || []).find((s) => s.text && Number(s.index) === wantIndex);
  if (track && ffmpegAvailable()) return { ...base, from: "embedded", index: track.index };
  return null;
}

/** 电视拉取的字幕正文：外挂字幕 / 指定内嵌轨，统一成 SRT。 */
async function castSubtitleSRT(material, offsetSeconds = 0, subtitle = null) {
  if (subtitle?.from !== "embedded") {
    const external = externalSubtitleTarget(material);
    if (external) {
      const [buffer] = await readCappedFile(external, 4 * 1024 * 1024);
      return vttToSRT(convertSubtitleToVTT(external.path, subtitleText(buffer)), offsetSeconds);
    }
    if (subtitle?.from === "external") return "";
  }
  const target = resolveMaterialFile(material);
  if (!target || target.remote) return "";
  if (Number.isInteger(subtitle?.index)) {
    return vttToSRT(await embeddedSubtitleVTT(target, subtitle.index), offsetSeconds);
  }
  const track = pickTextTrack(await probe(target.path));
  if (!track) return "";
  return vttToSRT(await embeddedSubtitleVTT(target, track.index), offsetSeconds);
}

/** 电视直接拉取的外挂字幕；同样只认 cast 令牌，不需要浏览器 JWT。 */
export async function subtitleHandler(req, res) {
  const name = String(req.params.file || "");
  const dot = name.lastIndexOf(".");
  const id = Number(dot > 0 ? name.slice(0, dot) : name);
  if (!Number.isInteger(id) || !validCastToken(req.query.cast, id)) {
    return res.status(401).type("text/plain; charset=utf-8").send("投屏令牌无效");
  }
  const material = get("SELECT * FROM materials WHERE id = ?", id);
  if (!material) return res.status(404).type("text/plain; charset=utf-8").send("章节不存在");
  const offset = Math.max(0, Number(req.query.from) || 0);
  try {
    const srt = await castSubtitleSRT(material, offset, embeddedSubtitleChoice(req.query.track));
    if (!srt) return res.status(404).type("text/plain; charset=utf-8").send("该章节没有可外挂的字幕");
    res.setHeader("Content-Type", "text/srt; charset=utf-8");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    res.send(srt);
  } catch (e) {
    res.status(500).type("text/plain; charset=utf-8").send(`字幕读取失败：${e.message || e}`);
  }
}

// ---------------- 投屏地址与令牌 ----------------

const castTokens = new Map();
export function issueCastToken(materialId, userId) {
  const nowMs = Date.now();
  if (castTokens.size > 200) {
    // 设备重试 / 长时间投屏会不断签发令牌，顺手清理过期与最旧的条目。
    for (const [key, entry] of castTokens) {
      if (entry.expires < nowMs) castTokens.delete(key);
    }
    while (castTokens.size > 400) castTokens.delete(castTokens.keys().next().value);
  }
  const token = crypto.randomBytes(12).toString("hex");
  castTokens.set(token, { materialId, userId, expires: nowMs + 6 * 3600 * 1000 });
  return token;
}
export function validCastToken(token, materialId) {
  const entry = castTokens.get(String(token || ""));
  if (!entry || entry.expires < Date.now()) return false;
  return Number(entry.materialId) === Number(materialId);
}

export function absoluteURL(req) {
  const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim()
    || (req.secure ? "https" : "http");
  const host = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim() || req.headers.host;
  return `${proto}://${host}`;
}

async function castTarget({ baseURL, material, startSeconds = 0, transcode = "auto", burn = false, subtitle = "auto", userId }) {
  const target = resolveMaterialFile(material);
  if (!target) throw new Error("章节文件不存在");
  const remote = !!target.remote;
  const facts = !remote ? await probe(target.path) : null;
  if (!remote && facts?.duration > 0 && !Number(material.duration)) {
    // 顺手把探测到的真实时长写回章节，后续自动连播不必依赖不可靠的 TrackDuration。
    run("UPDATE materials SET duration = ? WHERE id = ? AND COALESCE(duration, 0) = 0", Math.round(facts.duration), material.id);
  }
  const realVideo = hasRealVideo(facts);
  const plan = remote
    ? { needs_transcode: false, transcode_available: false }
    : castPlan(facts, extOf(material.file_path || material.title), ffmpegAvailable());
  const choice = subtitleChoiceOf(subtitle);
  const kind = castSubtitle(material, facts, choice);
  // 烧录：把字幕直接烧进画面再推流，电视不支持外挂字幕也能看到。
  if (burn) {
    if (remote) throw new Error("远程来源不支持烧录字幕");
    if (!ffmpegAvailable()) throw new Error("需要 ffmpeg 才能烧录字幕");
    if (!realVideo) throw new Error("只有视频章节需要烧录字幕");
    if (!kind) throw new Error("该章节没有可用字幕，无法烧录");
  }
  const burned = !!burn;
  let converted = burned || (transcode === "on" ? true : transcode === "off" ? false : !!plan.needs_transcode);
  if (remote) converted = false;
  if (converted && !ffmpegAvailable()) throw new Error("需要 ffmpeg 才能使用兼容转码流");
  const token = issueCastToken(material.id, userId);
  const offset = Math.max(0, Math.floor(startSeconds));
  const trackQuery = kind?.from === "embedded" ? `&track=e${kind.index}` : "&track=external";
  const url = converted
    ? `${baseURL}/api/dlna/stream?id=${material.id}&start=${offset}&cast=${token}${burned ? `&burn=1${trackQuery}` : ""}`
    : `${baseURL}/api/stream/${material.id}?cast=${token}`;
  const mime = converted
    ? (realVideo ? "video/mp2t" : (facts?.audio?.codec === "mp3" ? "audio/mpeg" : "audio/aac"))
    : (mimeOf(material.file_path || material.title, material.mime_type || "application/octet-stream"));
  // 转码流是从 offset 处起播的，字幕时间轴也要一起平移，否则一开始就对不上。
  // 烧录模式下字幕已经在画面里，不再另外推送外挂字幕。
  const caption = burned || !kind
    ? null
    : { ...kind, url: `${baseURL}/api/dlna/subtitle/${material.id}${kind.ext}?cast=${token}&from=${converted ? offset : 0}${trackQuery}` };
  return { url, mime, converted, burned, target, facts, startSeconds, plan, remote, subtitle: caption, subtitleChoice: choice, token };
}

async function pushToDevice(device, info, material) {
  await soap(device, "SetAVTransportURI", {
    InstanceID: 0,
    CurrentURI: info.url,
    CurrentURIMetaData: didlLite(material.title, info.url, info.mime, hasRealVideo(info.facts), info.subtitle),
  });
  await soap(device, "Play", { InstanceID: 0, Speed: 1 });
  if (!info.converted && info.startSeconds > 0) {
    await soap(device, "Seek", { InstanceID: 0, Unit: "REL_TIME", Target: formatClock(info.startSeconds) }).catch(() => {});
  }
}

// ---------------- 单会话与看门狗 ----------------

let session = null;
let watchdog = null;
const DEVICE_LOST_MS = 30000;      // 设备持续无响应超过该时长：停止重试并结束会话

/** 设备休眠 / 重启后 UPnP 控制地址（端口）可能变化：强制重新发现并更新会话里的设备。 */
async function refreshDevice(s) {
  try {
    const found = (await devices(true)).find((d) => d.udn === s.udn);
    if (found) { s.device = found; return found; }
  } catch {}
  return null;
}

/** 会话设备操作：地址失效时重新发现设备后重试一次。 */
async function soapOnSession(s, action, params = {}) {
  try { return await soap(s.device, action, params); }
  catch (e) {
    if (!(await refreshDevice(s))) throw e;
    return await soap(s.device, action, params);
  }
}

/** 重新推送播放地址；设备地址失效时刷新后重试，会话已被新投屏替换时中止。 */
async function pushOnSession(s, info, material) {
  if (session !== s) return false;
  try { await pushToDevice(s.device, info, material); }
  catch (e) {
    if (session !== s) return false;
    if (!(await refreshDevice(s))) throw e;
    if (session !== s) return false;
    await pushToDevice(s.device, info, material);
  }
  return true;
}

function playingElapsed(s, nowMs) {
  const paused = (s.pausedFor || 0) + (s.pausedAt ? (nowMs - s.pausedAt) / 1000 : 0);
  return Math.max(0, (nowMs - s.startedAt) / 1000 - paused);
}

function estimatePosition(s, nowMs = Date.now()) {
  if (s.reported && nowMs - s.realAt < 12000) {
    const elapsed = s.state === "playing" && !s.pausedAt ? (nowMs - s.realAt) / 1000 : 0;
    return Math.max(0, s.realPosition + elapsed);
  }
  const value = (s.startSeconds || 0) + playingElapsed(s, nowMs);
  return s.duration > 0 ? Math.min(value, s.duration) : value;
}

function markPaused(s, nowMs = Date.now(), byUser = false) {
  if (s.state === "ended") return;
  if (!s.pausedAt) s.pausedAt = nowMs;
  if (byUser) s.userPaused = true;
  s.state = "paused";
}

function markPlaying(s, nowMs = Date.now()) {
  if (s.pausedAt) {
    s.pausedFor = (s.pausedFor || 0) + (nowMs - s.pausedAt) / 1000;
    s.pausedAt = 0;
  }
  s.userPaused = false;
  s.state = "playing";
}

function saveProgress(s, position, completed) {
  const dur = Math.max(0, Number(s.duration) || 0);
  const pos = Math.max(0, Number(position) || 0);
  run(
    `INSERT INTO progress (user_id,material_id,position,duration,completed,updated_at) VALUES (?,?,?,?,?,?)
     ON CONFLICT(user_id,material_id) DO UPDATE SET
       position = MAX(progress.position, excluded.position),
       duration = excluded.duration,
       completed = MAX(progress.completed, excluded.completed),
       updated_at = excluded.updated_at`,
    s.userId, s.materialId, pos, dur, completed ? 1 : 0, now()
  );
  s.lastSaved = pos;
}

const CAST_MODES = new Set(["sequence", "loop", "single"]);
const normalizeCastMode = (value) => (CAST_MODES.has(String(value)) ? String(value) : "sequence");
const COMPLETE_RATIO = 0.95;
const isCompletePosition = (position, duration) => duration > 0 && position >= duration * COMPLETE_RATIO;

function nextPlayable(courseId, materialId) {
  const materials = all("SELECT * FROM materials WHERE course_id = ? ORDER BY sort_order ASC, id ASC", courseId);
  const index = materials.findIndex((m) => m.id === materialId);
  const next = materials.slice(index + 1).find((m) => ["video", "audio"].includes(previewMode(m.file_path || m.title, m.file_type)));
  return { materials, next };
}

export function sessionView() {
  if (!session) return { active: false, dlna_enabled: dlnaEnabled(), ffmpeg_available: ffmpegAvailable() };
  const { next } = nextPlayable(session.courseId, session.materialId);
  const progress = get("SELECT completed FROM progress WHERE user_id = ? AND material_id = ?", session.userId, session.materialId);
  return {
    active: true,
    udn: session.device.udn,
    device: session.device.name,
    material_id: session.materialId,
    lesson_title: session.title,
    course_id: session.courseId,
    position: Math.round(estimatePosition(session)),
    duration: Math.round(session.duration || 0),
    state: session.state,
    converted: session.converted,
    burned: !!session.burned,
    subtitle: session.subtitle || "auto",
    mode: session.mode || "sequence",
    material_completed: !!progress?.completed,
    reported: session.reported,
    error: session.error || "",
    next_title: next?.title || "",
    next_material_id: next?.id || null,
    dlna_enabled: dlnaEnabled(),
    ffmpeg_available: ffmpegAvailable(),
  };
}

async function startNext(s) {
  const { next } = nextPlayable(s.courseId, s.materialId);
  if (!next) {
    s.state = "ended";
    await soapOnSession(s, "Stop", { InstanceID: 0 }).catch(() => {});
    return;
  }
  saveProgress(s, s.duration || estimatePosition(s), true);
  // 上一集在烧录字幕时，下一集有字幕就继续烧录，没有就退回普通流。
  const transcode = s.transcode || "auto";
  let info;
  try {
    info = await castTarget({ baseURL: s.baseURL, material: next, startSeconds: 0, transcode, burn: !!s.burned, subtitle: s.subtitle || "auto", userId: s.userId });
  } catch {
    info = await castTarget({ baseURL: s.baseURL, material: next, startSeconds: 0, transcode, subtitle: s.subtitle || "auto", userId: s.userId });
  }
  if (!(await pushOnSession(s, info, next))) return;
  Object.assign(s, {
    materialId: next.id, title: next.title,
  });
  resetPlaybackState(s, info, Number(info.facts?.duration) || Number(next.duration) || 0);
}

/** 单曲循环：从 0 重新推送当前章节，保持转码 / 烧录 / 字幕设置。 */
async function replayCurrent(s) {
  const material = get("SELECT * FROM materials WHERE id = ?", s.materialId);
  if (!material) { s.state = "ended"; return; }
  const transcode = s.transcode || "auto";
  let info;
  try {
    info = await castTarget({ baseURL: s.baseURL, material, startSeconds: 0, transcode, burn: !!s.burned, subtitle: s.subtitle || "auto", userId: s.userId });
  } catch {
    info = await castTarget({ baseURL: s.baseURL, material, startSeconds: 0, transcode, subtitle: s.subtitle || "auto", userId: s.userId });
  }
  if (!(await pushOnSession(s, info, material))) return;
  resetPlaybackState(s, info, Number(info.facts?.duration) || Number(material.duration) || s.duration || 0);
}

/** 播完暂停：停在当前章节末尾，不自动续播。 */
async function finishPlayback(s) {
  await soapOnSession(s, "Stop", { InstanceID: 0 }).catch(() => {});
  s.resumeAt = null;
  s.interruptedAt = 0;
  s.error = "";
  s.state = "ended";
}

/** 当前章节播完（自然结束或拖到最底）：记录完成并按播放模式续播 / 重播 / 停止。 */
async function handleFinished(s) {
  saveProgress(s, s.duration || estimatePosition(s), true);
  s.resumeAt = null;
  s.interruptedAt = 0;
  if (s.mode === "loop") await replayCurrent(s);
  else if (s.mode === "single") await finishPlayback(s);
  else await startNext(s);
}

const RESTORE_WAIT_MS = 8000;      // 打断后设备迟迟不自动恢复：超时主动从断点续播
const REGRESSION_SECONDS = 5;      // 进度突然回退超过该秒数视为被打断重播
const END_MARGIN_SECONDS = 8;      // 接近末尾时的进度回落按自然播完处理（音箱播完会把进度归零）

async function tick() {
  const s = session;
  if (!s || s.busy || s.state === "ended") return;
  s.busy = true;
  const epoch = s.epoch || 0;
  // 控制操作（暂停/播放/换字幕/停止…）或新投屏会递增 epoch，本轮看门狗的旧结果直接丢弃。
  const stale = () => session !== s || (s.epoch || 0) !== epoch;
  try {
    const nowMs = Date.now();
    let info = null;
    let infoErr = null;
    try { info = await positionInfo(s.device); }
    catch (e) {
      infoErr = e;
      // 音箱休眠后 UPnP 控制端口可能变化：重新发现设备后再试一次
      if (!stale() && await refreshDevice(s)) {
        try { info = await positionInfo(s.device); infoErr = null; }
        catch (e2) { infoErr = e2; }
      }
    }
    if (stale()) return;
    if (infoErr) {
      if (!s.deviceFailAt) {
        s.deviceFailAt = nowMs;
        console.error("[dlna] 投屏设备无响应:", infoErr.message);
      }
      if (nowMs - s.deviceFailAt > DEVICE_LOST_MS) {
        s.state = "ended";
        s.error = "投屏设备连接已断开";
        console.error("[dlna] 投屏设备持续无响应，已停止会话");
      }
      return;
    }
    s.deviceFailAt = 0;

    const duration = Math.max(0, Number(s.duration) || 0);
    const prevEstimate = estimatePosition(s, nowMs);
    const prevAbs = Math.max(s.lastAbsPos || 0, prevEstimate);
    const elapsedAbs = (s.startSeconds || 0) + playingElapsed(s, nowMs);
    const nearEnd = duration > 0 && (prevAbs >= duration - END_MARGIN_SECONDS || elapsedAbs >= duration - END_MARGIN_SECONDS);

    const st = String(info?.state || "").toUpperCase();
    const rel = Math.max(0, Number(info?.position) || 0);
    const abs = (s.basePosition || 0) + rel;
    if (info && info.duration > 0 && !duration) s.duration = info.duration;

    // 直连流从中间起播/回到断点时，设备刚 Play 就 Seek 往往会被忽略（小爱音箱如此），
    // 等设备真正开始播放后再补一次 Seek，并在确认前不做打断/播完判断。
    if (s.pendingSeek != null) {
      const target = s.pendingSeek;
      const issuedAt = s.pendingSeekAt || 0;
      const seekNow = async () => {
        try {
          await soap(s.device, "Seek", { InstanceID: 0, Unit: "REL_TIME", Target: formatClock(target) });
          s.pendingSeekAt = Date.now();
          s.pendingSeekTries = (s.pendingSeekTries || 0) + 1;
        } catch {}
      };
      if (!issuedAt) {
        // 设备自己已 Seek 生效，或已经自然播到目标附近，就不必补 Seek
        if (abs >= target - 1 && abs <= target + 12) {
          s.pendingSeek = null;
          s.pendingSeekTries = 0;
        } else if (st === "PLAYING") {
          if (nowMs - s.startedAt >= 700) {
            if ((s.pendingSeekTries || 0) >= 5) { s.pendingSeek = null; s.pendingSeekTries = 0; }
            else await seekNow();
            return;
          }
          return;
        } else if ((st === "STOPPED" || st === "NO_MEDIA_PRESENT" || !st) && nowMs - s.startedAt > 4000) {
          await soap(s.device, "Play", { InstanceID: 0, Speed: 1 }).catch(() => {});
          if (stale()) return;
          s.startedAt = nowMs;
          return;
        } else return;
      } else {
        const expected = target + (nowMs - issuedAt) / 1000;
        if (Math.abs(abs - expected) <= 4) {
          // Seek 已生效
          s.pendingSeek = null;
          s.pendingSeekAt = 0;
          s.pendingSeekTries = 0;
        } else if (st === "PLAYING") {
          if ((s.pendingSeekTries || 0) >= 5) { s.pendingSeek = null; s.pendingSeekAt = 0; s.pendingSeekTries = 0; }
          else {
            await seekNow();
            return;
          }
        } else return;
      }
    }

    if (s.resumeAt != null) {
      // 已记录断点：等设备恢复；设备从头重播则拉回断点，超时仍未恢复也主动续播
      if (st === "PLAYING") {
        if (Math.abs(abs - s.resumeAt) <= REGRESSION_SECONDS) {
          s.resumeAt = null;
          s.interruptedAt = 0;
          markPlaying(s, nowMs);
          s.realPosition = abs;
          s.realAt = nowMs;
          s.reported = rel > 0;
          if (rel > 0) s.lastAbsPos = Math.max(s.lastAbsPos || 0, abs);
        } else {
          await pushAt(s, s.resumeAt);
          return;
        }
      } else {
        if (!s.pausedAt) markPaused(s, nowMs);
        if (st === "STOPPED" || st === "NO_MEDIA_PRESENT" || !st) {
          if (nowMs - (s.interruptedAt || nowMs) >= RESTORE_WAIT_MS) {
            await pushAt(s, s.resumeAt);
            return;
          }
        }
      }
    } else if (info) {
      const regressed = duration > 0 && prevAbs >= 6 && abs + REGRESSION_SECONDS < prevAbs && !nearEnd;
      if (st === "PLAYING") {
        if (regressed && nowMs - (s.lastRestoreAt || 0) > 10000) {
          // 外部打断（如整点报时）后设备自行从头重播：退回打断前的位置
          s.resumeAt = prevEstimate;
          s.interruptedAt = nowMs;
          markPaused(s, nowMs);
          await pushAt(s, prevEstimate);
          return;
        }
        markPlaying(s, nowMs);
        s.realPosition = abs;
        s.realAt = nowMs;
        s.reported = rel > 0;
        if (rel > 0) s.lastAbsPos = Math.max(s.lastAbsPos || 0, abs);
      } else if (st === "PAUSED_PLAYBACK") {
        if (regressed) {
          s.resumeAt = prevEstimate;
          s.interruptedAt = nowMs;
        }
        markPaused(s, nowMs);
        s.realPosition = abs;
        s.realAt = nowMs;
        s.reported = rel > 0;
        if (rel > 0 && s.resumeAt == null) s.lastAbsPos = Math.max(s.lastAbsPos || 0, abs);
      } else if (st === "STOPPED" || st === "NO_MEDIA_PRESENT") {
        if (duration > 0 && !nearEnd && !s.userPaused && nowMs - s.startedAt > 4000) {
          // 播放中途被外部停止（报时等）：记下断点，保持会话等待恢复
          if (s.resumeAt == null) {
            s.resumeAt = prevEstimate;
            s.interruptedAt = nowMs;
          }
          markPaused(s, nowMs);
        } else {
          s.realPosition = abs;
          s.realAt = nowMs;
          s.reported = rel > 0;
          if (rel > 0) s.lastAbsPos = Math.max(s.lastAbsPos || 0, abs);
        }
      } else if (rel > 0) {
        // TRANSITIONING 等瞬态：同步进度但不改状态
        s.realPosition = abs;
        s.realAt = nowMs;
        s.reported = true;
        s.lastAbsPos = Math.max(s.lastAbsPos || 0, abs);
      }
    }

    const position = estimatePosition(s, nowMs);
    if (s.resumeAt == null && position - s.lastSaved >= 15) {
      saveProgress(s, position, isCompletePosition(position, s.duration));
    }
    const stopped = st === "STOPPED" || st === "NO_MEDIA_PRESENT";
    const finished = s.resumeAt == null && (
      (s.duration > 0 && position >= s.duration - 2)
      || (stopped && nowMs - s.startedAt > 5000 && (s.duration <= 0 || nearEnd))
    );
    if (finished) {
      if (stale()) return;
      try {
        await handleFinished(s);
        s.finishFailAt = 0;
      } catch (e) {
        if (stale()) return;
        if (!s.finishFailAt) {
          s.finishFailAt = nowMs;
          console.error("[dlna] 播放结束处理失败:", e.message || e);
        }
        if (nowMs - s.finishFailAt > DEVICE_LOST_MS) {
          s.state = "ended";
          s.error = "投屏设备无响应，未能继续播放";
          console.error("[dlna] 播放结束处理持续失败，已停止会话");
        }
      }
    }
  } catch (e) {
    console.error("[dlna] 看门狗:", e.message);
  } finally { if (session === s) s.busy = false; }
}

function ensureWatchdog() {
  if (!watchdog) watchdog = setInterval(tick, 3000);
}

/** 断开打断后恢复到指定进度：重新推送当前章节（转码流从断点起播 / 直连流用 Seek）。 */
async function pushAt(s, seconds) {
  const material = get("SELECT * FROM materials WHERE id = ?", s.materialId);
  if (!material) { session = null; return; }
  const dur = Number(s.duration) || Number(material.duration) || 0;
  const target = Math.max(0, Math.floor(dur > 0 ? Math.min(seconds, Math.max(0, dur - 1)) : seconds));
  const transcode = s.transcode || "auto";
  let info;
  try {
    info = await castTarget({ baseURL: s.baseURL, material, startSeconds: target, transcode, burn: !!s.burned, subtitle: s.subtitle || "auto", userId: s.userId });
  } catch {
    info = await castTarget({ baseURL: s.baseURL, material, startSeconds: target, transcode, subtitle: s.subtitle || "auto", userId: s.userId });
  }
  if (!(await pushOnSession(s, info, material))) return;
  const nowMs = Date.now();
  Object.assign(s, {
    converted: info.converted, burned: !!info.burned, subtitle: info.subtitleChoice,
    streamToken: info.token,
    startSeconds: target, basePosition: info.converted ? target : 0,
    duration: Number(info.facts?.duration) || dur,
    startedAt: nowMs, pausedFor: 0, pausedAt: 0, state: "playing",
    realPosition: target, realAt: nowMs, reported: true,
    lastAbsPos: target, lastSaved: target,
    resumeAt: null, interruptedAt: 0, lastRestoreAt: nowMs,
    pendingSeek: !info.converted && target > 0 ? target : null, pendingSeekAt: 0, pendingSeekTries: 0,
    userPaused: false, error: "", deviceFailAt: 0, finishFailAt: 0,
  });
}

function resetPlaybackState(s, info, duration) {
  Object.assign(s, {
    converted: info.converted, burned: !!info.burned, subtitle: info.subtitleChoice,
    streamToken: info.token,
    startSeconds: 0, basePosition: 0, duration,
    startedAt: Date.now(), pausedFor: 0, pausedAt: 0, state: "playing",
    realPosition: 0, realAt: 0, reported: false, lastSaved: 0,
    lastAbsPos: 0, resumeAt: null, interruptedAt: 0, lastRestoreAt: 0,
    pendingSeek: null, pendingSeekAt: 0, pendingSeekTries: 0, userPaused: false,
    error: "", deviceFailAt: 0, finishFailAt: 0,
  });
}

export async function startCast({ req, udn, materialId, startSeconds = 0, transcode = "auto", burn = false, subtitle = "auto", mode = "sequence", duration = 0, userId }) {
  if (!dlnaEnabled()) throw new Error("投屏已在服务端关闭");
  const material = get("SELECT * FROM materials WHERE id = ?", Number(materialId));
  if (!material) throw new Error("章节不存在");
  if (!["video", "audio"].includes(previewMode(material.file_path || material.title, material.file_type))) {
    throw new Error("该章节没有可投屏的音视频");
  }
  // 已播完或接近结尾的章节从头开始投屏，避免刚推送就触发播完逻辑
  let start = Math.max(0, Number(startSeconds) || 0);
  const knownDuration = Number(material.duration) || 0;
  if (knownDuration > 0 && start >= knownDuration - 5) start = 0;
  let device = await lookupDevice(udn);
  const info = await castTarget({
    baseURL: absoluteURL(req), material, startSeconds: start, transcode, burn, subtitle, userId,
  });
  // 切到另一台设备时，先尽力停掉上一台设备的播放，避免两台设备同时出声
  const previous = session;
  if (previous && previous.udn !== device.udn) {
    await Promise.race([
      soap(previous.device, "Stop", { InstanceID: 0 }).catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 1200)),
    ]);
  }
  try {
    await pushToDevice(device, info, material);
  } catch (e) {
    // 缓存的设备控制地址可能已过期（设备休眠 / 重启换了端口）：强制重新发现后重试一次
    const fresh = (await devices(true)).find((d) => d.udn === device.udn);
    if (!fresh) throw e;
    device = fresh;
    await pushToDevice(device, info, material);
  }
  session = {
    udn: device.udn, device, userId, courseId: material.course_id,
    materialId: material.id, title: material.title, baseURL: absoluteURL(req),
    converted: info.converted, burned: !!info.burned, subtitle: info.subtitleChoice, transcode,
    mode: normalizeCastMode(mode),
    streamToken: info.token,
    startSeconds: info.startSeconds,
    basePosition: info.converted ? info.startSeconds : 0,
    duration: Number(info.facts?.duration) || Number(duration) || Number(material.duration) || 0,
    startedAt: Date.now(), pausedFor: 0, pausedAt: 0, state: "playing",
    realPosition: info.startSeconds, realAt: Date.now(), reported: info.startSeconds > 0,
    lastSaved: 0, lastAbsPos: info.startSeconds,
    resumeAt: null, interruptedAt: 0, lastRestoreAt: 0, busy: false,
    pendingSeek: !info.converted && info.startSeconds > 0 ? info.startSeconds : null, pendingSeekAt: 0, pendingSeekTries: 0,
    userPaused: false, epoch: 0, error: "", deviceFailAt: 0, finishFailAt: 0,
  };
  ensureWatchdog();
  return sessionView();
}

export async function control({ req, action, position = 0, subtitle = "auto", mode = "sequence" }) {
  if (!session) throw new Error("当前没有投屏会话");
  const s = session;
  // 让可能在途的看门狗旧结果失效，避免它用旧状态覆盖本次操作
  s.epoch = (s.epoch || 0) + 1;
  if (action === "play") {
    if (s.state === "ended") {
      s.error = "";
      await replayCurrent(s);
    } else if (s.resumeAt != null) await pushAt(s, s.resumeAt);
    else if (s.userPaused) {
      // 音箱可能把暂停实现为停止（Play 会从头开始），暂停后继续时从暂停位置重新推送
      const pos = Math.floor(estimatePosition(s));
      s.userPaused = false;
      if (pos > 1) await pushAt(s, pos);
      else {
        await soapOnSession(s, "Play", { InstanceID: 0, Speed: 1 });
        markPlaying(s);
      }
    } else {
      await soapOnSession(s, "Play", { InstanceID: 0, Speed: 1 });
      markPlaying(s);
    }
  } else if (action === "pause") {
    await soapOnSession(s, "Pause", { InstanceID: 0 });
    const pos = estimatePosition(s);
    markPaused(s, Date.now(), true);
    saveProgress(s, pos, isCompletePosition(pos, s.duration));
  } else if (action === "mode") {
    s.mode = normalizeCastMode(mode);
  } else if (action === "stop") {
    const pausedAt = s.resumeAt != null ? s.resumeAt : estimatePosition(s);
    saveProgress(s, pausedAt, isCompletePosition(pausedAt, s.duration));
    session = null;
    if (watchdog) { clearInterval(watchdog); watchdog = null; }
    // 先清空会话响应前端，停止指令尽力发给设备即可，不让无响应的设备卡住界面
    await Promise.race([
      soap(s.device, "Stop", { InstanceID: 0 }).catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 1200)),
    ]);
  } else if (action === "next") {
    await startNext(s);
  } else if (action === "subtitle") {
    // 换字幕轨需要重新推送：字幕由电视按 URL 独立拉取，切换后要重新加载一次。
    const material = get("SELECT * FROM materials WHERE id = ?", s.materialId);
    const seconds = Math.max(0, Math.floor(estimatePosition(s)));
    let info;
    try {
      info = await castTarget({
        baseURL: absoluteURL(req), material, startSeconds: seconds,
        transcode: s.transcode || "auto", burn: !!s.burned, subtitle, userId: s.userId,
      });
      if (!(await pushOnSession(s, info, material))) return sessionView();
    } catch (e) {
      throw new Error(`切换字幕失败：${e.message || e}`);
    }
    if (session !== s) return sessionView();
    const nowMs = Date.now();
    Object.assign(s, {
      converted: info.converted, burned: !!info.burned, subtitle: info.subtitleChoice,
      streamToken: info.token,
      startSeconds: seconds, basePosition: info.converted ? seconds : 0,
      startedAt: nowMs,
      realPosition: seconds, realAt: nowMs, reported: true,
      pausedFor: 0, pausedAt: 0, lastSaved: seconds, lastAbsPos: seconds,
      resumeAt: null, interruptedAt: 0, state: "playing",
      pendingSeek: !info.converted && seconds > 0 ? seconds : null, pendingSeekAt: 0, pendingSeekTries: 0,
    });
  } else if (action === "seek") {
    const seconds = Math.max(0, Number(position) || 0);
    const dur = Number(s.duration) || 0;
    // 拖到最底（进度条最大值按秒取整，允许 1 秒误差）按播完处理并打勾；
    // 播放中按当前模式切下一节/重播/暂停，暂停中停在末尾等用户决定。
    if (dur > 0 && seconds >= dur - 1) {
      s.realPosition = dur;
      s.realAt = Date.now();
      s.reported = true;
      saveProgress(s, dur, true);
      if (s.state === "playing") await handleFinished(s);
      else await finishPlayback(s);
      return sessionView();
    }
    if (isCompletePosition(seconds, dur)) saveProgress(s, seconds, true);
    const wasPaused = s.state === "paused";
    if (s.converted) {
      const material = get("SELECT * FROM materials WHERE id = ?", s.materialId);
      const info = await castTarget({ baseURL: absoluteURL(req), material, startSeconds: seconds, transcode: "on", burn: !!s.burned, subtitle: s.subtitle || "auto", userId: s.userId });
      if (!(await pushOnSession(s, info, material))) return sessionView();
      const nowMs = Date.now();
      Object.assign(s, {
        streamToken: info.token, startSeconds: seconds, basePosition: seconds,
        duration: Number(info.facts?.duration) || s.duration || 0,
        startedAt: nowMs, pausedFor: 0, pausedAt: 0, state: "playing",
        realPosition: seconds, realAt: nowMs, reported: true,
        lastAbsPos: seconds, resumeAt: null, interruptedAt: 0,
        pendingSeek: null, pendingSeekAt: 0, pendingSeekTries: 0,
      });
    } else {
      await soapOnSession(s, "Seek", { InstanceID: 0, Unit: "REL_TIME", Target: formatClock(seconds) });
      if (session !== s) return sessionView();
      const nowMs = Date.now();
      s.startSeconds = seconds;
      s.basePosition = 0;
      s.startedAt = nowMs;
      s.pausedFor = 0;
      s.pausedAt = wasPaused ? nowMs : 0;
      s.realPosition = seconds;
      s.realAt = nowMs;
      s.reported = true;
      s.lastAbsPos = seconds;
      s.resumeAt = null;
      s.interruptedAt = 0;
      s.pendingSeek = null;
      s.pendingSeekTries = 0;
    }
  } else throw new Error("未知的投屏操作");
  return sessionView();
}

/** 电视拉取的转码流：靠一次性 cast 令牌鉴权，不依赖浏览器 JWT。 */
export async function streamHandler(req, res) {
  const id = Number(req.query.id);
  const token = String(req.query.cast || "");
  if (!validCastToken(token, id)) return res.status(401).type("text/plain").send("投屏令牌无效");
  const material = get("SELECT * FROM materials WHERE id = ?", id);
  const target = material && resolveMaterialFile(material);
  if (!target) return res.status(404).type("text/plain").send("章节不存在");
  if (target.remote) return res.status(501).type("text/plain").send("远程来源不支持投屏转码流");
  if (!ffmpegAvailable()) return res.status(501).type("text/plain").send("服务端没有 ffmpeg");
  const facts = await probe(target.path) || {
    video: VIDEO_EXTS.has(extOf(target.path)) ? { codec: "unknown", height: 0 } : null,
    audio: { codec: "unknown" }, duration: 0,
  };
  const realVideo = hasRealVideo(facts);
  if (req.method === "HEAD") {
    res.setHeader("Content-Type", realVideo ? "video/mp2t" : (facts.audio?.codec === "mp3" ? "audio/mpeg" : "audio/aac"));
    return res.status(200).end();
  }
  let start = Math.max(0, Number(req.query.start) || 0);
  // 同一播放地址被设备再次请求（整点报时等外部打断后重新拉流）：
  // 从当前播放进度续播，避免转码流又从 0 重头开始。
  const entry = castTokens.get(token);
  if (entry) {
    entry.fetches = (entry.fetches || 0) + 1;
    const s = session;
    if (entry.fetches > 1 && s && s.streamToken === token && s.materialId === id && s.state !== "ended") {
      const est = Math.round(estimatePosition(s));
      const dur = Math.max(0, Number(s.duration) || 0);
      if (est > 3 && (!dur || est < dur - 1)) {
        start = est;
        const nowMs = Date.now();
        Object.assign(s, {
          basePosition: start, startSeconds: start, startedAt: nowMs,
          pausedFor: 0, pausedAt: 0, state: "playing",
          realPosition: start, realAt: nowMs, reported: true,
          lastAbsPos: Math.max(s.lastAbsPos || 0, start),
          resumeAt: null, interruptedAt: 0,
        });
      }
    }
  }
  // burn=1：把字幕烧进画面再推给电视（电视不支持外挂字幕时用）。
  let burn = "";
  if (req.query.burn === "1" && realVideo) {
    try { burn = await subtitleBurnFile(material, embeddedSubtitleChoice(req.query.track)); } catch { burn = ""; }
  }
  castStream(target, facts, start, req, res, burn || "");
}
