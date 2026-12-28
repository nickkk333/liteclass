import { Router } from "express";
import { spawn } from "node:child_process";
import { get, run } from "./db.js";
import { currentUser } from "./auth.js";
import { resolveMaterialFile } from "./files.js";
import { probe, binaries } from "./ffmpeg.js";
import { extOf } from "./media.js";

const router = Router();

// 连续播放辅助接口（Android WebView 无法在无用户手势时自动 play()）：
// 1) /sequence/clip：用 ffmpeg 从指定时间点截取 MP3 余下部分（-c:a copy，按帧定位），
//    供前端 MediaSource 在续播/拖动进度条时从目标位置追加缓冲。
// 2) /sequence/durations：批量读写章节精确时长，供 MediaSource 连续播放时映射章节边界。

router.get("/sequence/clip", async (req, res) => {
  if (!currentUser(req)) return res.status(401).json({ error: "Unauthorized" });
  const material = get("SELECT * FROM materials WHERE id = ?", Number(req.query.id || 0));
  if (!material) return res.status(404).json({ error: "章节不存在" });
  const target = resolveMaterialFile(material);
  if (!target) return res.status(404).json({ error: "文件不存在" });
  if (target.remote) return res.status(400).json({ error: "远程来源暂不支持连续播放" });
  if (extOf(target.path) !== ".mp3") return res.status(400).json({ error: "仅支持 MP3 章节" });
  const start = Math.max(0, Number(req.query.start) || 0);
  const { ffmpeg } = binaries();
  if (!ffmpeg) return res.status(500).json({ error: "服务端缺少 ffmpeg" });
  res.status(200);
  res.setHeader("Content-Type", "audio/mpeg");
  res.setHeader("Cache-Control", "no-store");
  // -ss 放在 -i 前：按索引/帧定位后再复制帧，速度快且与原始时间轴对齐。
  const args = ["-v", "error", "-ss", start.toFixed(3), "-i", target.path, "-vn", "-c:a", "copy", "-f", "mp3", "pipe:1"];
  const child = spawn(ffmpeg, args, { windowsHide: true });
  let closed = false;
  const stop = () => { if (!closed) { closed = true; try { child.kill("SIGKILL"); } catch {} } };
  res.on("close", stop);
  req.on("closed", stop);
  child.on("error", () => {
    stop();
    if (!res.headersSent) res.status(500).json({ error: "截取音频失败" });
    else if (!res.writableEnded) res.end();
  });
  child.stderr.on("data", () => {});
  child.stdout.on("data", (chunk) => {
    if (res.writableEnded || res.destroyed) { stop(); return; }
    if (!res.write(chunk)) {
      child.stdout.pause();
      res.once("drain", () => { if (!closed) { try { child.stdout.resume(); } catch {} } });
    }
  });
  child.on("close", () => {
    closed = true;
    if (!res.writableEnded) res.end();
  });
});

router.get("/sequence/durations", async (req, res) => {
  if (!currentUser(req)) return res.status(401).json({ error: "Unauthorized" });
  const ids = [...new Set(
    String(req.query.ids || "").split(",").map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n > 0)
  )].slice(0, 48);
  const out = {};
  let cursor = 0;
  const worker = async () => {
    while (cursor < ids.length) {
      const id = ids[cursor++];
      const m = get("SELECT * FROM materials WHERE id = ?", id);
      if (!m) continue;
      const target = resolveMaterialFile(m);
      if (!target) continue;
      try {
        const facts = await probe(target.path);
        const dur = Number(facts?.duration) || 0;
        if (dur > 0) {
          out[id] = dur;
          const precise = Math.round(dur * 1000) / 1000;
          if (Math.abs(precise - (Number(m.duration) || 0)) > 0.05) {
            run("UPDATE materials SET duration = ? WHERE id = ?", precise, id);
          }
        }
      } catch {}
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, ids.length) }, worker));
  res.setHeader("Cache-Control", "no-store");
  res.json({ durations: out });
});

export default router;
