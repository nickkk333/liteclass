import React, { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import {
  ArrowLeft, Heart, Settings2, Play, Pause, SkipBack, SkipForward, SquarePlay,
  Volume2, VolumeX, Repeat1, Maximize, ListVideo, StickyNote, FolderOpen, MessageCircle,
  Music, FileText, Video, Trash2, Send, Clock, Download, Pencil, CornerDownRight,
  X, ListMusic, PauseCircle, CheckCircle2, Minimize, Check,
  Image as ImageIcon, ExternalLink, Server, MonitorPlay,
} from "lucide-react";
import { api, fmtDuration, fmtDateTime, fmtSize, streamUrl, previewUrl, subtitleUrl } from "../api.js";
import { isRestrictedWebView, mseMimeOf, buildSequenceItems, fetchDurations, createSequenceEngine } from "../sequenceAudio.js";
import { useAuth } from "../App.jsx";
import { useToast, Empty, Avatar, Modal, Confirm, Spinner } from "../components/ui.jsx";
import usePlaybackSource from "../hooks/usePlaybackSource.js";
import useSubtitles from "../hooks/useSubtitles.js";
import CastMenu from "../components/CastMenu.jsx";
import SubtitleOverlay from "../components/SubtitleOverlay.jsx";
import { SubtitleMenu } from "../components/SubtitleTracks.jsx";

const TABS = [
  ["list", "目录", ListVideo],
  ["notes", "笔记", StickyNote],
  ["files", "资料", FolderOpen],
  ["chat", "讨论", MessageCircle],
];

const PLAY_MODES = [
  ["sequence", "顺序播放", ListMusic],
  ["loop", "单曲循环", Repeat1],
  ["single", "播完暂停", PauseCircle],
];
const PLAY_MODE_KEY = "liteclass.playMode";
// 播放方式（服务端转码 / 原码直连）按课程记住，同一课程内换章节不再重复询问。
const choiceKeyOf = (courseId) => `liteclass.playSource.${courseId}`;

const TIMED_MODES = new Set(["video", "audio"]);
const DOC_MODES = new Set(["pdf", "html", "text", "markdown", "office"]);
const MODE_LABELS = {
  video: "视频", audio: "音频", image: "图片", pdf: "PDF",
  html: "网页", text: "文本", markdown: "Markdown", office: "Office 文档", other: "文件",
};

/** 章节的展示方式，服务端已按扩展名算好（preview_mode） */
const mediaModeOf = (m) => {
  if (!m) return "other";
  if (m.preview_mode) return m.preview_mode;
  if (TIMED_MODES.has(m.file_type) || DOC_MODES.has(m.file_type)) return m.file_type;
  return "other";
};

function FileIcon({ type, size = 16 }) {
  if (type === "video") return <Video size={size} />;
  if (type === "audio") return <Music size={size} />;
  if (type === "image") return <ImageIcon size={size} />;
  return <FileText size={size} />;
}

export default function CourseDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { user, isAdmin } = useAuth();
  const toast = useToast();

  const [course, setCourse] = useState(null);
  const [tab, setTab] = useState("list");
  const [currentId, setCurrentId] = useState(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [rate, setRate] = useState(1);
  const [mode, setMode] = useState(() => {
    const saved = localStorage.getItem(PLAY_MODE_KEY);
    return PLAY_MODES.some(([key]) => key === saved) ? saved : "sequence";
  });
  const [notes, setNotes] = useState([]);
  const [discussions, setDiscussions] = useState([]);
  const [noteText, setNoteText] = useState("");
  const [chatText, setChatText] = useState("");
  const [replyTo, setReplyTo] = useState(null);
  const [showNoteCompose, setShowNoteCompose] = useState(false);
  const [withTimestamp, setWithTimestamp] = useState(true);
  const [confirmDelete, setConfirmDelete] = useState(null);
  const [dirOpen, setDirOpen] = useState(true);
  const [isFull, setIsFull] = useState(false);
  const [fauxFull, setFauxFull] = useState(false);
  const [modeMenu, setModeMenu] = useState(false);
  const [subMenu, setSubMenu] = useState(false);
  const [mediaFailed, setMediaFailed] = useState(false);
  // 本课程记住的播放方式："" 未选（需要转码时询问）/ "server" 服务端转码 / "raw" 原码直连
  const [sourceChoice, setSourceChoice] = useState(() => {
    try { return sessionStorage.getItem(choiceKeyOf(id)) || ""; } catch { return ""; }
  });

  const audioRef = useRef(null);
  const playerRef = useRef(null);
  const lastReport = useRef(0);
  const stateRef = useRef({ currentId, playing, time });
  // 「想不想播」和「正在播」分开记：换章节后播放源可能先失败再回退到重封装流，
  // 中途的 pause 事件只是加载失败，不代表用户想停，自动续播的意图必须保留。
  const wantPlayRef = useRef(false);
  // 手机飞牛 App（Android WebView）强制要求用户手势才能 play()，顺序播放靠 MediaSource
  // 把连续 MP3 章节追加进同一个 <audio> 来延续播放，这里保存当前引擎与待启动请求。
  const restrictedWebView = useMemo(() => isRestrictedWebView(), []);
  const mseRef = useRef(null);
  const msePendingRef = useRef(null);
  const modeRef = useRef(mode);
  useEffect(() => { modeRef.current = mode; }, [mode]);
  const courseRef = useRef(null);

  const current = useMemo(() => course?.materials?.find((m) => m.id === currentId) || null, [course, currentId]);
  const currentIndex = useMemo(() => course?.materials?.findIndex((m) => m.id === currentId) ?? -1, [course, currentId]);
  const mediaMode = mediaModeOf(current);
  const timed = TIMED_MODES.has(mediaMode);
  // 当前章节能否走 MSE 连续播放（Android WebView 里的 MP3 音频）
  const mseMime = useMemo(() => (restrictedWebView ? mseMimeOf(current) : ""), [restrictedWebView, current]);
  const mseActive = !!mseMime;
  const ModeIcon = PLAY_MODES.find(([key]) => key === mode)?.[2] || ListMusic;
  const modeLabel = PLAY_MODES.find(([key]) => key === mode)?.[1] || "顺序播放";
  const fullActive = isFull || fauxFull;
  // 投屏转码跟随播放器右上角的播放方式：服务端转码 → 强制转码流，原码播放 → 直连原始流。
  const castTranscode = mediaMode === "video" ? (sourceChoice === "server" ? "on" : sourceChoice === "raw" ? "off" : "auto") : "auto";
  // 投屏烧录模式：把播放源换成服务端烧好字幕的转码流（投屏菜单里勾选后生效）。
  const [castBurnUrl, setCastBurnUrl] = useState("");
  const playback = usePlaybackSource({
    mediaRef: audioRef,
    materialId: current?.id,
    enabled: timed && !mseActive,
    streamUrl: current ? streamUrl(current.id) : "",
    autoPlayRef: wantPlayRef,
    overrideUrl: castBurnUrl,
    sourceChoice: mediaMode === "video" ? sourceChoice : "",
    askChoice: mediaMode === "video",
  });

  // 换课程时读取该课程记住的播放方式。
  useEffect(() => {
    try { setSourceChoice(sessionStorage.getItem(choiceKeyOf(id)) || ""); } catch { setSourceChoice(""); }
  }, [id]);

  // 选择播放方式：本课程内记住，并清掉上一轮的播放失败提示。
  const decideSource = (value) => {
    setSourceChoice(value);
    setMediaFailed(false);
    try { sessionStorage.setItem(choiceKeyOf(id), value); } catch {}
  };

  // 换章节时退出烧录流，避免把上一集的转码流套到新章节上。
  useEffect(() => { setCastBurnUrl(""); }, [current?.id]);

  // 切到烧录流并等媒体就绪（切换后 <video> 会重建，所以直接轮询 readyState）。
  const applyCastSource = (url) => {
    setCastBurnUrl(url || "");
    if (!url) return Promise.resolve();
    return new Promise((resolve) => {
      const startedAt = Date.now();
      const timer = setInterval(() => {
        const el = audioRef.current;
        if ((el && el.readyState >= 2) || Date.now() - startedAt > 12000) {
          clearInterval(timer);
          resolve();
        }
      }, 250);
    });
  };
  const subtitle = useSubtitles({
    materialId: current?.id,
    enabled: mediaMode === "video",
    // 视频字幕一律画在画面里（SubtitleOverlay），不走 <track> 原生渲染：
    // 镜像投屏（Miracast / AirCast / 标签页投射）只传屏幕画面，原生字幕容易丢。
    native: false,
    mediaRef: audioRef,
    elementKey: playback.elementKey,
  });
  // 字幕菜单和播放模式菜单互斥，避免两个浮层叠在一起。
  const openSubMenu = (updater) => setSubMenu((prev) => {
    const next = typeof updater === "function" ? updater(prev) : updater;
    if (next) setModeMenu(false);
    return next;
  });

  const load = async () => {
    const c = await api(`/courses/${id}`);
    setCourse(c);
    if (!currentId) {
      const resume = c.materials.find((m) => m.position > 0 && !m.completed) || c.materials[0];
      setCurrentId(resume?.id ?? null);
    }
  };

  useEffect(() => {
    load().catch((e) => { toast(e.message, "error"); navigate("/courses"); });
    api(`/notes?course_id=${id}`).then(setNotes).catch(() => {});
    api(`/courses/${id}/discussions`).then(setDiscussions).catch(() => {});
  }, [id]);

  // 投屏进度/完成状态变化（播完、拖到末尾、自动切下一节）后刷新目录，及时显示打勾。
  useEffect(() => {
    const onCast = (e) => {
      const detail = e.detail || {};
      if (detail.active && detail.course_id && Number(detail.course_id) !== Number(id)) return;
      api(`/courses/${id}`).then(setCourse).catch(() => {});
    };
    window.addEventListener("liteclass:cast-session", onCast);
    return () => window.removeEventListener("liteclass:cast-session", onCast);
  }, [id]);

  useEffect(() => {
    stateRef.current = { currentId, playing, time };
  }, [currentId, playing, time]);

  // 切换播放源（HLS → 重封装、换章节）时清掉上一轮的播放失败标记。
  useEffect(() => {
    setMediaFailed(false);
  }, [playback.elementKey, playback.src, playback.mode]);

  const report = (materialId, position, dur) => {
    if (!materialId) return;
    api("/progress", { method: "POST", body: { material_id: materialId, position, duration: dur } }).catch(() => {});
    setCourse((c) => c ? {
      ...c,
      materials: c.materials.map((m) => m.id === materialId ? { ...m, position: Math.max(m.position || 0, position), completed: dur > 0 && position >= dur * 0.95 ? 1 : m.completed } : m),
    } : c);
  };

  useEffect(() => { courseRef.current = course; }, [course]);

  // ---- Android WebView 连续播放（MSE）----
  // 章节的续播位置：太靠前（<5s）或已接近结尾时从头播。
  const resumePosOf = (m) => {
    const pos = Number(m?.position) || 0;
    const dur = Number(m?.duration) || 0;
    if (pos <= 5) return 0;
    if (dur > 0 && pos >= dur - 5) return 0;
    return pos;
  };

  // 单曲循环 / 播完暂停只在引擎里装当前这一章，顺序播放装连续的所有 MP3 章节。
  const mseItemsFor = (material, modeValue) => {
    const seq = buildSequenceItems(courseRef.current?.materials || [], material?.id);
    if (!seq || !seq.items.length) return null;
    if (modeValue === "loop" || modeValue === "single") {
      return { mime: seq.mime, items: [seq.items[0]] };
    }
    return seq;
  };

  const destroyMse = () => {
    const entry = mseRef.current;
    mseRef.current = null;
    if (entry) {
      try { entry.engine.destroy(); } catch {}
    }
  };

  const startMseFor = (material, { autoplay = true, startPos, mode: modeValue = modeRef.current } = {}) => {
    if (!restrictedWebView || !material) return false;
    const el = audioRef.current;
    // 只接管真正的 <audio> 元素：视频模式下 audioRef 指向的是 <video>
    if (!el || el.tagName !== "AUDIO") return false;
    const seq = mseItemsFor(material, modeValue);
    if (!seq || !seq.items.length) return false;
    destroyMse();
    const prevMode = modeValue;
    const items = seq.items.map((it) => ({ ...it }));
    // 单曲循环总是从本章开头播起，循环点固定在开头
    const pos = prevMode === "loop"
      ? 0
      : startPos != null ? Math.max(0, Number(startPos) || 0) : resumePosOf(material);
    const entry = { items, mime: seq.mime, baseId: material.id, engine: null };

    const engine = createSequenceEngine({
      audio: el,
      items,
      mime: seq.mime,
      startIndex: 0,
      startPos: pos,
      loop: prevMode === "loop",
      onPosition: (info) => {
        if (mseRef.current !== entry) return;
        setTime(info.local);
        const dur = info.duration || info.item.duration || 0;
        if (dur > 0) setDuration(dur);
        // 回拖或单曲循环回绕后重置上报基准
        if (info.local + 1 < lastReport.current) lastReport.current = 0;
        if (dur > 0 && info.local >= dur * 0.95 && lastReport.current < dur) {
          lastReport.current = dur;
          report(info.item.id, dur, dur);
          return;
        }
        if (stateRef.current.playing && info.local > lastReport.current + 4) {
          lastReport.current = info.local;
          report(info.item.id, info.local, dur);
        }
      },
      onChapter: (info, prev) => {
        if (mseRef.current !== entry) return;
        if (prev >= 0 && entry.items[prev]) {
          const p = entry.items[prev];
          const pd = Number(p.duration) || 0;
          if (pd > 0) report(p.id, pd, pd);
        }
        lastReport.current = 0;
        if (!info?.item) return;
        setCurrentId(info.item.id);
        setTime(info.local || 0);
        setDuration(info.duration || info.item.duration || 0);
      },
      onEnded: (info) => {
        if (mseRef.current !== entry) return;
        setPlaying(false);
        lastReport.current = 0;
        const item = info?.item;
        const dur = info?.duration || item?.duration || 0;
        if (item && dur > 0) report(item.id, dur, dur);
        if (prevMode === "loop") return;
        if (prevMode === "sequence") {
          const mats = courseRef.current?.materials || [];
          const idx = mats.findIndex((x) => x.id === item?.id);
          if (idx >= 0 && idx < mats.length - 1) {
            // 连续音频到此结束（后面是非 MP3 章节）：切到下一章
            selectMaterial(mats[idx + 1]);
            return;
          }
        }
        wantPlayRef.current = false;
      },
      onError: (err) => {
        if (mseRef.current !== entry) return;
        setPlaying(false);
        destroyMse();
        toast(`音频播放失败：${err?.message || "未知错误"}`, "error");
      },
      onPlayBlocked: () => {
        setPlaying(false);
        toast("自动播放被拦截，请点击播放继续", "error");
      },
    });
    entry.engine = engine;
    mseRef.current = entry;
    engine.start({ autoplay });
    // 预取后续章节精确时长，供时间轴与目录显示（服务端顺带回写缓存）
    const missing = items.filter((it) => !(it.duration > 0)).map((it) => it.id).slice(0, 48);
    if (missing.length) {
      fetchDurations(missing).then((map) => {
        let changed = false;
        for (const it of items) {
          if (!(it.duration > 0) && map[it.id] > 0) { it.duration = map[it.id]; changed = true; }
        }
        if (changed && mseRef.current === entry) {
          const info = engine.getPosition(el.currentTime);
          if (info) setDuration(info.duration || info.item.duration || 0);
        }
      }).catch(() => {});
    }
    return true;
  };

  // 画面渲染完成后如果还有待启动的连续播放请求（例如从视频/文档切到音频），在这里起播。
  useEffect(() => {
    const pending = msePendingRef.current;
    if (!pending) return;
    if (!mseActive) { msePendingRef.current = null; return; }
    const el = audioRef.current;
    if (!el || el.tagName !== "AUDIO") return;
    if (pending.materialId !== currentId) return;
    msePendingRef.current = null;
    startMseFor(current, { autoplay: pending.autoplay, startPos: pending.startPos });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentId, mseActive]);

  // 离开音频章节或卸载页面时释放 MSE 引擎
  useEffect(() => {
    if (!mseActive) destroyMse();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mseActive]);

  useEffect(() => () => {
    msePendingRef.current = null;
    destroyMse();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const timer = setInterval(() => {
      const el = audioRef.current;
      const { currentId, playing } = stateRef.current;
      if (!el || !playing || !currentId) return;
      const entry = mseRef.current;
      if (entry && el.tagName === "AUDIO") {
        const p = entry.engine.getPosition(el.currentTime);
        if (p && p.local > lastReport.current + 4) {
          lastReport.current = p.local;
          report(p.item.id, p.local, p.duration || p.item.duration || 0);
        }
        return;
      }
      if (el.currentTime > lastReport.current + 4) {
        lastReport.current = el.currentTime;
        report(currentId, el.currentTime, el.duration || 0);
      }
    }, 5000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const onUnload = () => {
      const el = audioRef.current;
      const { currentId, playing } = stateRef.current;
      if (!el || !playing) return;
      const entry = mseRef.current;
      if (entry && el.tagName === "AUDIO") {
        const p = entry.engine.getPosition(el.currentTime);
        if (p) report(p.item.id, p.local, p.duration || 0);
        return;
      }
      if (currentId) report(currentId, el.currentTime, el.duration || 0);
    };
    window.addEventListener("pagehide", onUnload);
    return () => { window.removeEventListener("pagehide", onUnload); onUnload(); };
  }, []);

  // 全屏状态同步（含 Safari / WebView 前缀）
  useEffect(() => {
    const sync = () => {
      const native = !!(document.fullscreenElement || document.webkitFullscreenElement);
      setIsFull(native);
      if (native) setFauxFull(false);
    };
    document.addEventListener("fullscreenchange", sync);
    document.addEventListener("webkitfullscreenchange", sync);
    return () => {
      document.removeEventListener("fullscreenchange", sync);
      document.removeEventListener("webkitfullscreenchange", sync);
    };
  }, []);

  // 浏览器不支持全屏 API 时（iPhone / 部分 WebView）用 CSS 伪全屏兜底
  useEffect(() => {
    if (!fauxFull) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e) => { if (e.key === "Escape") setFauxFull(false); };
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = prev;
      window.removeEventListener("keydown", onKey);
    };
  }, [fauxFull]);

  const toggleFullscreen = async () => {
    const card = playerRef.current;
    const docFull = document.fullscreenElement || document.webkitFullscreenElement;
    if (docFull) {
      const exit = document.exitFullscreen || document.webkitExitFullscreen;
      try { await exit?.call(document); } catch {}
      return;
    }
    if (fauxFull) { setFauxFull(false); return; }

    // 1) 原生元素全屏（桌面浏览器）。部分环境返回的 Promise 会一直挂起，用超时兜底
    const request = card?.requestFullscreen || card?.webkitRequestFullscreen || card?.msRequestFullscreen;
    if (card && request) {
      try {
        const pending = request.call(card);
        if (pending && typeof pending.then === "function") {
          await Promise.race([
            pending.catch(() => {}),
            new Promise((resolve) => setTimeout(resolve, 800)),
          ]);
        }
      } catch {}
      if (document.fullscreenElement || document.webkitFullscreenElement) return;
    }

    // 2) iPhone Safari：普通元素不支持全屏，退回视频原生全屏
    const video = card?.querySelector("video");
    if (video?.webkitEnterFullscreen) {
      try { video.webkitEnterFullscreen(); return; } catch {}
    }

    // 3) 最后的兜底：CSS 伪全屏，任何环境都能铺满屏幕
    setFauxFull(true);
  };

  // 自动播放被浏览器拦截时给出可感知的提示
  const safePlay = (el) => {
    if (!el) return;
    el.play().then(() => setPlaying(true)).catch(() => {
      setPlaying(false);
      toast("浏览器阻止了自动播放，请点击播放继续", "error");
    });
  };

  const selectMaterial = (m) => {
    if (!m) return;
    // MSE 连续播放中点到当前章节：保持播放不打断
    if (m.id === currentId && mseRef.current && restrictedWebView && mseMimeOf(m)) return;
    const el = audioRef.current;
    if (el && currentId && playing) {
      const entry = mseRef.current;
      if (entry && el.tagName === "AUDIO") {
        const p = entry.engine.getPosition(el.currentTime);
        if (p) report(p.item.id, p.local, p.duration || 0);
      } else {
        report(currentId, el.currentTime, el.duration || 0);
      }
    }
    lastReport.current = 0;
    const nextMode = mediaModeOf(m);
    const isTimed = TIMED_MODES.has(nextMode);
    wantPlayRef.current = isTimed;
    setCurrentId(m.id);
    setPlaying(isTimed);
    setTime(0);
    setDuration(isTimed ? (m.duration || 0) : 0);
    setMediaFailed(false);
    setSubMenu(false);
    setModeMenu(false);
    // 文档、图片、PDF 没有播放进度：打开即记录为已学完
    if (!isTimed) report(m.id, 1, 1);

    if (restrictedWebView && mseMimeOf(m)) {
      msePendingRef.current = null;
      if (startMseFor(m, { autoplay: isTimed, startPos: resumePosOf(m) })) return;
      // 音频元素还没挂载（例如从视频/文档切到音频）：渲染完成后由 effect 启动
      if (isTimed) msePendingRef.current = { materialId: m.id, startPos: resumePosOf(m), autoplay: true };
      return;
    }
    msePendingRef.current = null;
    destroyMse();
  };

  const onMediaError = () => {
    if (mseActive) return; // MSE 引擎的错误由 onError 处理
    // HLS 在 Chrome 里可能因分片时间戳问题让 MSE 追加失败：自动退回 MP4 重封装，
    // 只有重封装也不可用时才提示「无法直接播放」。
    if (playback.mode === "hls") { playback.fallback(); return; }
    setMediaFailed(true);
  };

  const onLoadedMetadata = () => {
    const el = audioRef.current;
    if (!el || !current) return;
    if (mseActive) return; // 连续播放引擎自己管理时间轴与续播位置
    setDuration(el.duration || current.duration || 0);
    const resume = current.position > 5 && (!el.duration || current.position < el.duration - 5) ? current.position : 0;
    if (resume) el.currentTime = resume;
    el.volume = volume;
    el.playbackRate = rate;
    el.loop = false;
    if (wantPlayRef.current) safePlay(el);
  };

  const togglePlay = () => {
    const el = audioRef.current;
    if (!el || !current) return;
    if (mseActive) {
      if (el.paused) {
        wantPlayRef.current = true;
        const engineEnded = !!(mseRef.current?.engine.isEnded?.());
        if (!mseRef.current || el.ended || engineEnded) {
          const startPos = (el.ended || engineEnded) ? 0 : resumePosOf(current);
          if (!startMseFor(current, { autoplay: true, startPos })) {
            msePendingRef.current = { materialId: current.id, startPos, autoplay: true };
          }
        } else {
          const p = el.play();
          if (p && typeof p.catch === "function") {
            p.catch((e) => {
              if (e?.name === "AbortError") return;
              setPlaying(false);
              toast("自动播放被拦截，请点击播放继续", "error");
            });
          }
        }
        setPlaying(true);
      } else {
        wantPlayRef.current = false;
        el.pause();
        setPlaying(false);
        const info = mseRef.current?.engine.getPosition(el.currentTime);
        if (info) report(info.item.id, info.local, info.duration || 0);
      }
      return;
    }
    if (el.paused) { wantPlayRef.current = true; el.play().catch(() => {}); setPlaying(true); }
    else { wantPlayRef.current = false; el.pause(); setPlaying(false); if (current) report(current.id, el.currentTime, el.duration || 0); }
  };

  const seek = (value) => {
    const el = audioRef.current;
    if (!el) return;
    const target = Math.max(0, Number(value) || 0);
    // 拖到最底（与完成判定一致的 95% 以上）立即记为已学完：
    // 暂停状态下拖到末尾浏览器不会派发 ended，不能只等播放结束事件。
    if (mseActive && current) {
      setTime(target);
      const total = Number(duration) || Number(current.duration) || 0;
      if (total > 0 && target >= total * 0.95 && !current.completed) {
        report(current.id, total, total);
      }
      lastReport.current = target;
      const entry = mseRef.current;
      if (entry && el.tagName === "AUDIO") {
        const info = entry.engine.getPosition(el.currentTime);
        if (info && info.item.id === current.id) {
          entry.engine.seek(target);
          return;
        }
        if (info) {
          startMseFor(current, { autoplay: false, startPos: target });
          return;
        }
        return;
      }
      // 引擎还没起播：直接在目标位置加载，等用户点播放再出声
      startMseFor(current, { autoplay: false, startPos: target });
      return;
    }
    el.currentTime = target;
    setTime(target);
    const total = Number(el.duration) || Number(duration) || Number(current?.duration) || 0;
    if (current && total > 0 && target >= total * 0.95 && !current.completed) {
      report(current.id, total, total);
    }
  };

  // 开始 DLNA 投屏后停掉浏览器本地播放（避免本机和音箱同时出声；手机 WebView 的 MSE 引擎一并停掉）
  const pauseLocalForCast = () => {
    wantPlayRef.current = false;
    destroyMse();
    const el = audioRef.current;
    if (el && !el.paused) {
      try { el.pause(); } catch {}
    }
    setPlaying(false);
  };

  const prev = () => { if (currentIndex > 0) selectMaterial(course.materials[currentIndex - 1]); };
  const next = () => { if (currentIndex < course.materials.length - 1) selectMaterial(course.materials[currentIndex + 1]); };

  const applyMode = (value) => {
    const [, label] = PLAY_MODES.find(([key]) => key === value) || PLAY_MODES[0];
    setMode(value);
    modeRef.current = value;
    setModeMenu(false);
    localStorage.setItem(PLAY_MODE_KEY, value);
    toast(`播放模式：${label}`, "ok");
    // MSE 连续播放：播放模式决定引擎里装哪些章节（单曲循环/播完暂停只装当前章）
    const entry = mseRef.current;
    const el = audioRef.current;
    if (entry && el && el.tagName === "AUDIO" && restrictedWebView && current && mseMimeOf(current)) {
      const info = entry.engine.getPosition(el.currentTime);
      const curMat = info?.item ? (courseRef.current?.materials || []).find((x) => x.id === info.item.id) || current : current;
      const pos = value === "loop" ? 0 : info ? info.local : time;
      const wasPlaying = !!info && !el.paused && !el.ended;
      if (curMat.id !== current.id) {
        setCurrentId(curMat.id);
        setTime(pos);
        setDuration(info?.duration || curMat.duration || 0);
      }
      startMseFor(curMat, { autoplay: wasPlaying, startPos: pos, mode: value });
      setPlaying(wasPlaying);
      return;
    }
    if (el && !entry) el.loop = false;
  };

  // 播放结束：记录完成，并按当前播放模式续播 / 重播 / 停止（普通浏览器原生播放路径）
  const handleEnded = (el) => {
    setPlaying(false);
    lastReport.current = 0;
    if (!current) return;
    const total = Number(el?.duration) || Number(current.duration) || 0;
    report(current.id, total, total);

    if (mode === "loop") {
      wantPlayRef.current = true;
      if (el) {
        el.currentTime = 0;
        safePlay(el);
      } else {
        setPlaying(true);
      }
      return;
    }
    if (mode === "sequence" && currentIndex >= 0 && currentIndex < course.materials.length - 1) {
      next(); // selectMaterial 会重新置上播放意图
      return;
    }
    wantPlayRef.current = false;
  };

  const cycleRate = () => {
    const rates = [0.5, 0.75, 1, 1.25, 1.5, 2];
    const nextRate = rates[(rates.indexOf(rate) + 1) % rates.length];
    setRate(nextRate);
    if (audioRef.current) audioRef.current.playbackRate = nextRate;
  };

  const toggleMute = () => {
    const el = audioRef.current;
    if (!el) return;
    const m = !muted;
    setMuted(m);
    el.muted = m;
  };

  const toggleFavorite = async () => {
    try {
      const r = await api(`/courses/${id}/favorite`, { method: "POST" });
      setCourse((c) => ({ ...c, is_favorited: r.is_favorited }));
      toast(r.is_favorited ? "已收藏" : "已取消收藏", "ok");
    } catch (e) { toast(e.message, "error"); }
  };

  const exportNotes = () => {
    if (!notes.length) { toast("还没有笔记可以导出", "error"); return; }
    const lines = [`# ${course.title} · 学习笔记`, ""];
    notes.forEach((n) => {
      const m = course.materials.find((x) => x.id === n.material_id);
      lines.push(`## ${n.content.slice(0, 40)}`);
      lines.push(`- 章节：${m?.title || "课程笔记"}`);
      if (n.timestamp_seconds != null) lines.push(`- 时间点：${fmtDuration(n.timestamp_seconds)}`);
      lines.push(`- 更新：${fmtDateTime(n.updated_at)}`);
      lines.push("", n.content, "");
    });
    const blob = new Blob([lines.join("\n")], { type: "text/markdown;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${course.title}-笔记.md`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 3000);
    toast("笔记已导出", "ok");
  };

  const saveNote = async () => {
    if (!noteText.trim()) return;
    try {
      const n = await api("/notes", { method: "POST", body: {
        course_id: Number(id), material_id: current?.id, content: noteText,
        timestamp_seconds: withTimestamp && current ? Math.floor(time) : null,
      } });
      setNotes((list) => [n, ...list]);
      setNoteText("");
      setShowNoteCompose(false);
      toast("笔记已保存", "ok");
    } catch (e) { toast(e.message, "error"); }
  };

  const removeNote = async (noteId) => {
    try {
      await api(`/notes/${noteId}`, { method: "DELETE" });
      setNotes((list) => list.filter((n) => n.id !== noteId));
      toast("已删除", "ok");
    } catch (e) { toast(e.message, "error"); }
  };

  const sendMessage = async () => {
    if (!chatText.trim()) return;
    try {
      const d = await api(`/courses/${id}/discussions`, { method: "POST", body: { content: chatText, parent_id: replyTo?.id ?? null } });
      setDiscussions((list) => [...list, d]);
      setChatText("");
      setReplyTo(null);
    } catch (e) { toast(e.message, "error"); }
  };

  if (!course) return <div className="loading-screen"><div className="spinner" /></div>;

  const topNotes = discussions.filter((d) => !d.parent_id);
  const repliesOf = (pid) => discussions.filter((d) => d.parent_id === pid);

  return (
    <>
      <header className="app-header">
        <div className="head-side">
          <button className="icon-btn" onClick={() => navigate("/courses")}><ArrowLeft size={19} /></button>
        </div>
        <div className="head-title">{course.title}</div>
        <div className="head-actions">
          <button className="icon-btn" title="发起一起看" onClick={() => navigate("/courses?tab=rooms")}><SquarePlay size={17} /></button>
          <button className="icon-btn" title="导出笔记" onClick={exportNotes}><Download size={17} /></button>
          <button className={`icon-btn ${course.is_favorited ? "primary" : ""}`} title="收藏" onClick={toggleFavorite}>
            <Heart size={17} fill={course.is_favorited ? "currentColor" : "none"} />
          </button>
          {course.can_manage && <button className="icon-btn" title="管理" onClick={() => navigate(`/course/${id}/manage`)}><Settings2 size={17} /></button>}
        </div>
      </header>

      <div className="page-plain">
        <div className="course-layout">
          <div className={`player-card ${fauxFull ? "is-faux-full" : ""}`} ref={playerRef}>
            {mediaMode === "video" && current && (
              <div className="player-stage video">
                <video
                  key={playback.elementKey}
                  ref={audioRef}
                  src={playback.src}
                  controls={false}
                  playsInline
                  x-webkit-airplay="allow"
                  onLoadedMetadata={onLoadedMetadata}
                  onTimeUpdate={(e) => setTime(e.target.currentTime)}
                  onPlay={() => { wantPlayRef.current = true; setPlaying(true); }}
                  onPause={() => setPlaying(false)}
                  onEnded={(e) => handleEnded(e.currentTarget)}
                  onError={onMediaError}
                />
                <SubtitleOverlay
                  url={subtitle.active?.url || ""}
                  mediaRef={audioRef}
                  elementKey={playback.elementKey}
                />
                {playback.preparing && (
                  <div className="media-preparing">
                    <Spinner /> {playback.mode === "hls"
                      ? "正在准备可播版本（HLS 分片）…"
                      : playback.mode === "remux"
                        ? "正在准备可播版本（MP4 重封装）…"
                        : "正在检查播放方式…"}
                  </div>
                )}
                {playback.error ? <div className="media-error">{playback.error}</div> : null}
                {playback.notice ? <div className="media-notice">{playback.notice}</div> : null}
                {castBurnUrl ? (
                  <div className="cast-burn-hint">
                    <span>投屏烧录模式：字幕已烧进画面（该流不支持拖动进度条）</span>
                    <button type="button" className="cast-burn-exit" onClick={() => setCastBurnUrl("")}>退出</button>
                  </div>
                ) : null}
                {playback.needsTranscode && sourceChoice && !castBurnUrl && !mediaFailed && (
                  <div className="play-source-hint">
                    <span>
                      {sourceChoice === "raw"
                        ? "原码播放：由播放端解码，不占服务器 CPU"
                        : playback.videoCopy
                          ? "原画直通：保留原始分辨率与 HDR，仅转换音频"
                          : "服务端转码：兼容性最好，占用服务器 CPU"}
                    </span>
                    <button
                      type="button"
                      className="cast-burn-exit"
                      onClick={() => decideSource(sourceChoice === "raw" ? "server" : "raw")}
                    >
                      {sourceChoice === "raw" ? "改用服务端转码" : "改用原码播放"}
                    </button>
                  </div>
                )}
                {mediaFailed && !playback.preparing && (
                  <div className="media-error">
                    <span>
                      {sourceChoice === "raw"
                        ? "播放端无法解码该视频的原码，字幕也随之无法显示"
                        : "浏览器无法直接播放该格式，可下载后用本地播放器打开"}
                    </span>
                    {sourceChoice === "raw" && (
                      <button type="button" className="btn btn-sm" onClick={() => decideSource("server")}>改用服务端转码</button>
                    )}
                    <a className="btn btn-sm" href={`${streamUrl(current.id)}&download=1`} download><Download size={14} /> 下载后播放</a>
                  </div>
                )}
              </div>
            )}

            {mediaMode === "audio" && (
              <div className="player-stage audio" onClick={(e) => { if (!e.target.closest("button")) togglePlay(); }}>
                {course.cover_image
                  ? <div className="player-cover-wrap">
                    <img className="player-cover" src={course.cover_image} alt="" />
                    {playing ? <div className="player-bars">{[...Array(5)].map((_, c) => (
                      <span key={c} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                        {[...Array(9)].map((_, r) => <i key={r} style={{ animationDelay: `${(c * 7 + r * 3) % 12 / 10}s` }} />)}
                      </span>
                    ))}</div> : (
                      <button className="stage-play" onClick={togglePlay} aria-label="播放">
                        <Play size={28} fill="currentColor" style={{ marginLeft: 3 }} />
                      </button>
                    )}
                  </div>
                  : <div className="player-fallback"><Music size={52} /></div>}
                {playback.preparing && !mseActive ? <div className="subtitle-hint small muted">正在准备可播音源…</div> : null}
                {playback.error ? <div className="subtitle-hint small">{playback.error}</div> : null}
                {playback.notice ? <div className="subtitle-hint small muted">{playback.notice}</div> : null}
                {(mediaFailed || current.has_subtitle) && (
                  <div className="subtitle-hint small muted">
                    <FileText size={13} /> {mediaFailed ? "浏览器无法播放该音频，可下载后播放" : "本音频包含字幕"}
                  </div>
                )}
              </div>
            )}

            {mediaMode === "image" && current && (
              <div className="player-stage image">
                <a className="player-image-wrap" href={streamUrl(current.id)} target="_blank" rel="noreferrer" title="查看原图">
                  <img className="player-image" src={streamUrl(current.id)} alt={current.title} />
                </a>
              </div>
            )}

            {DOC_MODES.has(mediaMode) && current && (
              <div className="doc-stage">
                <iframe
                  key={`${current.id}-${mediaMode}`}
                  className="doc-iframe"
                  src={mediaMode === "pdf" ? streamUrl(current.id) : previewUrl(current.id)}
                  title={current.title}
                  sandbox={mediaMode === "pdf" ? undefined : "allow-same-origin"}
                />
                <div className="doc-stage-bar">
                  <span className="kind-tag">{MODE_LABELS[mediaMode]}</span>
                  <a className="doc-open" href={mediaMode === "pdf" ? streamUrl(current.id) : previewUrl(current.id)} target="_blank" rel="noreferrer">
                    <ExternalLink size={13} /> 新窗口打开
                  </a>
                </div>
              </div>
            )}

            {mediaMode === "other" && (
              <div className="player-stage doc-fallback">
                <FileText size={46} />
                <div className="player-meta">
                  <h2>{current?.title || "该课程还没有章节"}</h2>
                  {current && <p className="small muted">该格式暂不支持在线预览</p>}
                </div>
              </div>
            )}

            {timed && (
            <div className="player-controls">
              <div className="player-toolbar">
                <div className="player-buttons">
                  <button className="icon-btn" onClick={prev} disabled={currentIndex <= 0}><SkipBack size={17} /></button>
                  <button className="play-main" onClick={togglePlay}>{playing ? <Pause size={17} fill="currentColor" /> : <Play size={17} fill="currentColor" style={{ marginLeft: 2 }} />}</button>
                  <button className="icon-btn" onClick={next} disabled={currentIndex >= course.materials.length - 1}><SkipForward size={17} /></button>
                </div>
                <div className="now ellipsis">{current?.title || "未选择章节"}</div>
              </div>
              <input
                className="seek-input"
                type="range"
                min={0}
                max={duration || current?.duration || 0}
                step={0.1}
                value={Math.min(time, duration || current?.duration || 0)}
                onChange={(e) => seek(e.target.value)}
              />
              <div className="player-toolbar">
                <div className="player-times" style={{ flex: 1, justifyContent: "flex-start" }}>
                  <span>{fmtDuration(time)} / {fmtDuration(duration || current?.duration || 0)}</span>
                </div>
                <div className="volume-group">
                  <button className="icon-btn" onClick={toggleMute}>{muted ? <VolumeX size={16} /> : <Volume2 size={16} />}</button>
                  <input type="range" min={0} max={1} step={0.01} value={volume} onChange={(e) => {
                    const v = Number(e.target.value); setVolume(v); if (audioRef.current) audioRef.current.volume = v; if (v > 0 && muted) { setMuted(false); if (audioRef.current) audioRef.current.muted = false; }
                  }} />
                  <button className="rate-btn" onClick={cycleRate}>{rate}x</button>
                  <SubtitleMenu subtitle={subtitle} open={subMenu} setOpen={openSubMenu} />
                  <div className="mode-wrap">
                    <button
                      type="button"
                      className={`mode-btn ${mode !== "sequence" ? "active" : ""}`}
                      onClick={(e) => { e.stopPropagation(); setSubMenu(false); setModeMenu((v) => !v); }}
                      title="选择播放结束后的行为"
                      aria-label={`播放模式：${modeLabel}`}
                      aria-expanded={modeMenu}
                    >
                      <ModeIcon size={14} />
                      <span className="mode-label">{modeLabel}</span>
                    </button>
                    {modeMenu && (
                      <>
                        <div className="mode-backdrop" onClick={() => setModeMenu(false)} />
                        <div className="mode-menu" role="menu">
                          {PLAY_MODES.map(([key, label, Icon]) => (
                            <button
                              key={key}
                              type="button"
                              role="menuitemradio"
                              aria-checked={key === mode}
                              className={key === mode ? "active" : ""}
                              onClick={(e) => { e.stopPropagation(); applyMode(key); }}
                            >
                              <Icon size={15} />
                              <span>{label}</span>
                              {key === mode && <Check size={14} />}
                            </button>
                          ))}
                        </div>
                      </>
                    )}
                  </div>
                  <CastMenu material={current} mode={mediaMode} mediaRef={audioRef} onCastSource={applyCastSource} onCasted={pauseLocalForCast} transcode={castTranscode} subtitleTrack={subtitle.selected} compact />
                  <button
                    className={`icon-btn player-dir-btn ${dirOpen ? "active" : ""}`}
                    onClick={() => setDirOpen((v) => !v)}
                    title={dirOpen ? "收起目录" : "显示目录"}
                    aria-label={dirOpen ? "收起目录" : "显示目录"}
                    aria-pressed={dirOpen}
                  >
                    <ListVideo size={16} />
                  </button>
                  <button
                    className="icon-btn player-fullscreen-btn"
                    onClick={toggleFullscreen}
                    title={fullActive ? "退出全屏" : "全屏"}
                    aria-label={fullActive ? "退出全屏" : "全屏"}
                  >
                    {fullActive ? <Minimize size={16} /> : <Maximize size={16} />}
                  </button>
                </div>
              </div>
            </div>
            )}

            {!timed && current && (
              <div className="player-controls doc-controls">
                <div className="player-toolbar">
                  <div className="player-buttons">
                    <button className="icon-btn" onClick={prev} disabled={currentIndex <= 0} title="上一章"><SkipBack size={17} /></button>
                    <button className="icon-btn" onClick={next} disabled={currentIndex >= course.materials.length - 1} title="下一章"><SkipForward size={17} /></button>
                  </div>
                  <div className="now ellipsis">{current.title}</div>
                  <div className="player-buttons">
                    <button
                      className={`icon-btn player-dir-btn ${dirOpen ? "active" : ""}`}
                      onClick={() => setDirOpen((v) => !v)}
                      title={dirOpen ? "收起目录" : "显示目录"}
                      aria-label={dirOpen ? "收起目录" : "显示目录"}
                      aria-pressed={dirOpen}
                    >
                      <ListVideo size={16} />
                    </button>
                    <button className="icon-btn" onClick={toggleFullscreen} title={fullActive ? "退出全屏" : "全屏"}>
                      {fullActive ? <Minimize size={16} /> : <Maximize size={16} />}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {mediaMode === "audio" && current && (
              <audio
                key={mseActive ? "mse" : playback.elementKey}
                ref={audioRef}
                src={mseActive ? undefined : playback.src}
                x-webkit-airplay="allow"
                onLoadedMetadata={onLoadedMetadata}
                onTimeUpdate={(e) => { if (!mseActive) setTime(e.target.currentTime); }}
                onPlay={() => { wantPlayRef.current = true; setPlaying(true); }}
                onPause={() => {
                  setPlaying(false);
                  if (mseActive) return; // 连续播放模式的进度由引擎位置上报
                  const el = audioRef.current;
                  if (el) report(current.id, el.currentTime, el.duration || 0);
                }}
                onEnded={() => { if (!mseActive) handleEnded(audioRef.current); }}
                onError={onMediaError}
              >
                {current.has_subtitle ? (
                  <track kind="subtitles" src={subtitleUrl(current.id)} srcLang="zh" label="字幕" default />
                ) : null}
              </audio>
            )}
          </div>

          {dirOpen && (
          <div className="player-panel">
            <div className="panel-tabs">
              {TABS.map(([key, label, Icon]) => (
                <button key={key} className={tab === key ? "active" : ""} onClick={() => setTab(key)}><Icon size={13} /> {label}</button>
              ))}
              <button className="panel-close" title="收起目录" onClick={() => setDirOpen(false)}><X size={14} /></button>
            </div>

            <div className="panel-body">
              {tab === "list" && (
                course.materials.length === 0
                  ? <Empty icon={<ListVideo size={26} />} text="暂无章节" />
                  : (
                    <div className="material-list">
                      {course.materials.map((m, idx) => (
                        <div key={m.id} className={`material-row ${m.id === currentId ? "active" : ""}`} onClick={() => selectMaterial(m)}>
                          <div className="material-thumb"><FileIcon type={mediaModeOf(m)} /></div>
                          <div className="material-info">
                            <div className="t clamp-2">{m.title}{m.file_ext ? <span className="file-ext">{m.file_ext}</span> : null}</div>
                            <div className="m">
                              {MODE_LABELS[mediaModeOf(m)] || "文件"}
                              {TIMED_MODES.has(mediaModeOf(m)) && ` · 时长 ${Number(m.duration) > 0 ? fmtDuration(m.duration) : "未知"}`}
                              {TIMED_MODES.has(mediaModeOf(m)) && m.position > 0 ? ` · 已观看 ${fmtDuration(m.position)}` : ""}
                              {m.has_subtitle ? " · 含字幕" : ""}
                            </div>
                          </div>
                          {m.completed
                            ? <CheckCircle2 size={17} color="var(--success)" title="已完成" />
                            : <span className="kind">{String(idx + 1).padStart(3, "0")}</span>}
                        </div>
                      ))}
                    </div>
                  )
              )}

              {tab === "notes" && (
                <>
                  <div className="note-compose">
                    {showNoteCompose ? (
                      <>
                        <textarea autoFocus placeholder="记点什么…" value={noteText} onChange={(e) => setNoteText(e.target.value)} />
                        <div className="actions">
                          <label className="small muted row" style={{ gap: 5 }}>
                            <input type="checkbox" checked={withTimestamp} onChange={(e) => setWithTimestamp(e.target.checked)} />
                            记录当前时间 {current ? fmtDuration(time) : ""}
                          </label>
                          <button className="btn btn-sm" onClick={() => { setShowNoteCompose(false); setNoteText(""); }}>取消</button>
                          <button className="btn btn-sm btn-primary" onClick={saveNote}>保存</button>
                        </div>
                      </>
                    ) : (
                      <button className="row" style={{ width: "100%", gap: 8, color: "var(--muted)", fontSize: 13 }} onClick={() => setShowNoteCompose(true)}>
                        <Pencil size={14} /> 添加笔记{current ? `（${fmtDuration(time)}）` : ""}…
                      </button>
                    )}
                  </div>
                  {notes.length === 0 ? <Empty icon={<StickyNote size={24} />} text="还没有笔记" /> : notes.map((n) => (
                    <div className="note-item" key={n.id}>
                      <div className="who">
                        <Avatar user={{ name: n.user_name || user?.nickname }} size={20} />
                        <span>{n.user_name || user?.nickname}</span>
                        {n.timestamp_seconds != null && (
                          <button className="time-chip" onClick={() => { const m = course.materials.find((x) => x.id === n.material_id); if (m) selectMaterial(m); setTimeout(() => seek(n.timestamp_seconds), 400); }}>
                            {fmtDuration(n.timestamp_seconds)}
                          </button>
                        )}
                        <span style={{ marginLeft: "auto" }}>{fmtDateTime(n.updated_at)}</span>
                      </div>
                      <div className="content">{n.content}</div>
                      {n.user_id === user?.id && <div className="ops"><button onClick={() => removeNote(n.id)}>删除</button></div>}
                    </div>
                  ))}
                </>
              )}

              {tab === "files" && (
                <>
                  <div className="doc-toolbar"><FileText size={14} /><span className="small muted">共 {course.materials.length} 个文件</span></div>
                  {course.materials.length === 0 ? <Empty icon={<FolderOpen size={24} />} text="暂无资料" /> : (
                    <div className="material-list">
                      {course.materials.map((m) => (
                        <div className="material-row" key={m.id} onClick={() => selectMaterial(m)}>
                          <div className="material-thumb"><FileIcon type={mediaModeOf(m)} /></div>
                          <div className="material-info">
                            <div className="t clamp-2">{m.title}{m.file_ext ? <span className="file-ext">{m.file_ext}</span> : null}</div>
                            <div className="m">
                              {MODE_LABELS[mediaModeOf(m)] || "文件"}
                              {TIMED_MODES.has(mediaModeOf(m)) && ` · 时长 ${Number(m.duration) > 0 ? fmtDuration(m.duration) : "未知"}`}
                              {TIMED_MODES.has(mediaModeOf(m)) && m.position ? ` · 已观看 ${fmtDuration(m.position)}` : ""}
                            </div>
                          </div>
                          <a className="icon-btn" href={`${streamUrl(m.id)}&download=1`} download onClick={(e) => e.stopPropagation()}><Download size={15} /></a>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}

              {tab === "chat" && (
                <>
                  <div className="note-compose">
                    {replyTo && <div className="small muted" style={{ marginBottom: 4 }}>回复 @{replyTo.user_name}<button className="link" style={{ marginLeft: 8 }} onClick={() => setReplyTo(null)}>取消</button></div>}
                    <textarea placeholder="说点什么…" value={chatText} onChange={(e) => setChatText(e.target.value)} />
                    <div className="actions"><span className="hint" /><button className="btn btn-sm btn-primary" onClick={sendMessage}><Send size={13} /> 发送</button></div>
                  </div>
                  {topNotes.length === 0 ? <Empty icon={<MessageCircle size={24} />} text="还没有讨论，来抢沙发" /> : topNotes.map((d) => (
                    <React.Fragment key={d.id}>
                      <div className="discussion-item">
                        <Avatar user={d} size={30} />
                        <div className="bubble">
                          <div className="meta">
                            <span className="name">{d.user_name || d.username}</span>
                            {d.role === "admin" && <span className="badge badge-purple" style={{ padding: "0 5px" }}>管理员</span>}
                            <span className="time">{fmtDateTime(d.created_at)}</span>
                          </div>
                          <div className="text">{d.content}</div>
                          <div className="ops">
                            <button onClick={() => setReplyTo(d)}>回复</button>
                            {(d.user_id === user?.id || isAdmin) && <button onClick={() => setConfirmDelete(d)}>删除</button>}
                          </div>
                        </div>
                      </div>
                      {repliesOf(d.id).map((r) => (
                        <div className="discussion-item reply" key={r.id}>
                          <CornerDownRight size={14} style={{ color: "var(--muted)", marginTop: 6 }} />
                          <Avatar user={r} size={24} />
                          <div className="bubble">
                            <div className="meta"><span className="name">{r.user_name}</span><span className="time">{fmtDateTime(r.created_at)}</span></div>
                            <div className="text">{r.content}</div>
                            {(r.user_id === user?.id || isAdmin) && <div className="ops"><button onClick={() => setConfirmDelete(r)}>删除</button></div>}
                          </div>
                        </div>
                      ))}
                    </React.Fragment>
                  ))}
                </>
              )}
            </div>
          </div>
          )}
        </div>
      </div>

      {confirmDelete && (
        <Confirm title="删除讨论" text="确定删除这条讨论吗？" onClose={() => setConfirmDelete(null)} onOk={async () => {
          try {
            await api(`/discussions/${confirmDelete.id}`, { method: "DELETE" });
            setDiscussions((list) => list.filter((x) => x.id !== confirmDelete.id && x.parent_id !== confirmDelete.id));
            setConfirmDelete(null);
          } catch (e) { toast(e.message, "error"); }
        }} />
      )}

      {playback.choose && (
        <Modal
          title="选择播放方式"
          onClose={() => decideSource("server")}
          wide
        >
          <p className="muted" style={{ fontSize: 13.5, lineHeight: 1.7, marginTop: 0 }}>
            该视频需要服务端处理才能在浏览器里直接播放（
            {playback.choose.needs_reencode ? "视频编码浏览器不支持" : "容器或音轨浏览器不支持"}
            ）。请选择播放方式，两种方式都会显示字幕：
          </p>
          <div className="source-choice">
            <button type="button" className="source-option primary" onClick={() => decideSource("server")}>
              <Server size={19} />
              <strong>服务端转码</strong>
              <span>
                {playback.choose.video_copy
                  ? "源画面直通：保留原始分辨率与 HDR，只把不兼容的音轨转成 AAC；几乎不占 CPU，画质与原码播放一致。"
                  : "由 NAS 实时转码后播放，兼容性最好；占用服务器 CPU，起播稍慢，拖动进度条时会边转边播。"}
              </span>
            </button>
            <button type="button" className="source-option" onClick={() => decideSource("raw")}>
              <MonitorPlay size={19} />
              <strong>原码播放（播放端解码）</strong>
              <span>直接播放原始文件，由播放端自行解码，不占服务器 CPU、可秒开拖动；播放设备不支持该编码时无法播放。</span>
            </button>
          </div>
          <p className="muted small" style={{ marginBottom: 0, lineHeight: 1.7 }}>
            {fmtSize(playback.choose.size)}
            {playback.choose.video_codec ? ` · ${playback.choose.video_codec}` : ""}
            {playback.choose.audio_codec ? ` / ${playback.choose.audio_codec}` : ""}
            {" · "}本课程内会记住你的选择，可随时在播放器上切换。
          </p>
        </Modal>
      )}
    </>
  );
}
