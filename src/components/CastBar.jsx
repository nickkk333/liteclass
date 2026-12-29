import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Ban, Check, ListMusic, PauseCircle, Repeat1, Subtitles } from "lucide-react";
import { api, fmtDuration, getToken, subtitleTracks } from "../api.js";

const MODE_OPTIONS = [
  { key: "sequence", label: "顺序播放", Icon: ListMusic },
  { key: "loop", label: "单曲循环", Icon: Repeat1 },
  { key: "single", label: "播完暂停", Icon: PauseCircle },
];

/** 全局投屏条：与 OfflineU 的 CastBar 对应，轮询单会话并接管播放控制。 */
export default function CastBar() {
  const [session, setSession] = useState(null);
  const [seek, setSeek] = useState(0);
  const [error, setError] = useState("");
  const [subMenu, setSubMenu] = useState(false);
  const [modeMenu, setModeMenu] = useState(false);
  const [tracks, setTracks] = useState(null);
  const [loadingTracks, setLoadingTracks] = useState(false);
  const lastKeyRef = useRef("");
  const draggingRef = useRef(false);
  const seqRef = useRef(0);

  const applyView = useCallback((view) => {
    setSession(view);
    // 拖动进度条期间轮询不能把滑块拽回当前播放位置
    if (!draggingRef.current) {
      setSeek((current) => Number(view?.position) || (view?.active ? current || 0 : 0) || 0);
    }
    // 章节、完成状态或会话开关变化时通知课程页刷新目录勾选
    // （投屏播完 / 拖到末尾后服务端会写 progress，但列表不会自己更新）。
    const key = view?.active
      ? `${view.course_id}|${view.material_id}|${view.material_completed ? 1 : 0}`
      : "inactive";
    if (key !== lastKeyRef.current) {
      lastKeyRef.current = key;
      window.dispatchEvent(new CustomEvent("liteclass:cast-session", { detail: view }));
    }
  }, []);

  useEffect(() => {
    let alive = true;
    let timer = null;
    const poll = async () => {
      // 未登录时也保持轮询：在登录页登录（SPA 不刷新页面）或登录态过期后重新登录，
      // 下一轮就能自动接管投屏条，不必手动刷新页面。
      if (!getToken()) {
        if (alive && lastKeyRef.current && lastKeyRef.current !== "inactive") applyView({ active: false });
        return;
      }
      const seq = seqRef.current;
      try {
        const view = await api("/dlna/session");
        if (!alive || seq !== seqRef.current) return;
        applyView(view);
      } catch {
        // 401 时 api() 会清掉登录态，继续轮询等待重新登录后恢复
      }
    };
    poll();
    timer = setInterval(poll, 1500);
    return () => { alive = false; if (timer) clearInterval(timer); };
  }, [applyView]);

  const materialId = session?.material_id;

  // 每次打开菜单或切到下一节时重新取一次字幕轨。
  useEffect(() => {
    if (!subMenu || !materialId) return undefined;
    let alive = true;
    setLoadingTracks(true);
    subtitleTracks(materialId)
      .then((data) => { if (alive) setTracks(data || { external: null, embedded: [] }); })
      .catch(() => { if (alive) setTracks({ external: null, embedded: [] }); })
      .finally(() => { if (alive) setLoadingTracks(false); });
    return () => { alive = false; };
  }, [subMenu, materialId]);

  const subtitleOptions = useMemo(() => {
    const list = [];
    if (!tracks) return list;
    if (tracks.external) list.push({ key: "external", label: "外挂字幕", hint: tracks.external.name || "" });
    (tracks.embedded || []).forEach((track, i) => {
      list.push({
        key: `e${track.index}`,
        label: track.title || track.lang || `内嵌字幕 ${i + 1}`,
        hint: track.text ? (track.forced ? "强制" : "") : "图形字幕，暂不支持",
        disabled: !track.text,
      });
    });
    return list;
  }, [tracks]);

  if (!session?.active) return null;

  const act = async (action, position = 0, extra = null) => {
    setError("");
    const seq = ++seqRef.current;
    try {
      const view = await api("/dlna/control", { method: "POST", body: { action, position, ...(extra || {}) } });
      if (seq !== seqRef.current) return;
      applyView(view);
    } catch (e) { if (seq === seqRef.current) setError(e.message); }
  };

  const duration = Number(session.duration) || 0;
  const position = Number(session.position) || 0;
  const selectedSubtitle = session.subtitle || "auto";
  const currentMode = MODE_OPTIONS.find((m) => m.key === (session.mode || "sequence")) || MODE_OPTIONS[0];
  const ModeIcon = currentMode.Icon;
  const pickSubtitle = (key) => {
    setSubMenu(false);
    act("subtitle", 0, { subtitle: key });
  };
  const pickMode = (key) => {
    setModeMenu(false);
    act("mode", 0, { mode: key });
  };

  return (
    <div className="cast-bar">
      <div className="cast-bar-main">
        <span className="cast-bar-icon" aria-hidden="true">▣</span>
        <div className="cast-bar-info">
          <div className="cast-bar-title">
            {session.lesson_title}
            {session.state === "paused" ? <span className="tag tiny">已暂停</span> : null}
            {session.state === "ended" ? <span className="tag tiny">{session.error ? "已断开" : "已播完"}</span> : null}
          </div>
          <div className="muted tiny">
            {session.device} · {fmtDuration(position)}{duration ? ` / ${fmtDuration(duration)}` : ""}
            {session.next_title ? ` · 下一节：${session.next_title}` : ""}
          </div>
        </div>
        <input
          className="cast-bar-seek" type="range" min="0" max={Math.max(duration, 1)} value={Math.min(seek, Math.max(duration, 1))}
          onChange={(e) => setSeek(Number(e.target.value))}
          onPointerDown={() => { draggingRef.current = true; }}
          onPointerUp={(e) => {
            draggingRef.current = false;
            const value = Number(e.currentTarget.value);
            setSeek(value);
            act("seek", value);
          }}
          onKeyDown={() => { draggingRef.current = true; }}
          onKeyUp={(e) => {
            draggingRef.current = false;
            const value = Number(e.currentTarget.value);
            setSeek(value);
            act("seek", value);
          }}
          onBlur={() => { draggingRef.current = false; }}
          disabled={!duration}
          aria-label="投屏进度"
        />
        <div className="cast-bar-actions">
          <div className="mode-wrap">
            <button
              type="button"
              className="btn tiny ghost"
              onClick={() => { setSubMenu(false); setModeMenu((open) => !open); }}
              title="选择播放结束后的行为"
              aria-haspopup="menu"
              aria-expanded={modeMenu}
            >
              <ModeIcon size={13} /> {currentMode.label}
            </button>
            {modeMenu ? (
              <>
                <div className="mode-backdrop" onClick={() => setModeMenu(false)} />
                <div className="mode-menu" role="menu" aria-label="播放模式">
                  {MODE_OPTIONS.map((o) => (
                    <button
                      key={o.key} type="button" role="menuitemradio" aria-checked={currentMode.key === o.key}
                      className={currentMode.key === o.key ? "active" : ""}
                      onClick={() => pickMode(o.key)}
                    >
                      <o.Icon size={15} />
                      <span>{o.label}</span>
                      {currentMode.key === o.key && <Check size={14} />}
                    </button>
                  ))}
                </div>
              </>
            ) : null}
          </div>
          <div className="mode-wrap">
            <button
              type="button"
              className="btn tiny ghost"
              onClick={() => { setModeMenu(false); setSubMenu((open) => !open); }}
              title="选择字幕"
              aria-haspopup="menu"
              aria-expanded={subMenu}
            >
              <Subtitles size={13} /> 字幕
            </button>
            {subMenu ? (
              <>
                <div className="mode-backdrop" onClick={() => setSubMenu(false)} />
                <div className="mode-menu subtitle-menu" role="menu" aria-label="投屏字幕">
                  <button
                    type="button" role="menuitemradio" aria-checked={selectedSubtitle === "auto"}
                    className={selectedSubtitle === "auto" ? "active" : ""}
                    onClick={() => pickSubtitle("auto")}
                  >
                    <span>跟随默认</span>
                    {selectedSubtitle === "auto" && <Check size={14} />}
                  </button>
                  <button
                    type="button" role="menuitemradio" aria-checked={selectedSubtitle === "off"}
                    className={selectedSubtitle === "off" ? "active" : ""}
                    disabled={Boolean(session.burned)}
                    title={session.burned ? "烧录字幕模式下不能关闭字幕" : ""}
                    onClick={() => pickSubtitle("off")}
                  >
                    <Ban size={15} />
                    <span>关闭字幕</span>
                    {selectedSubtitle === "off" && <Check size={14} />}
                  </button>
                  {loadingTracks ? <div className="muted small" style={{ padding: "6px 9px" }}>正在读取字幕…</div> : null}
                  {!loadingTracks && !subtitleOptions.length ? (
                    <div className="muted small" style={{ padding: "6px 9px" }}>该章节没有可用字幕</div>
                  ) : null}
                  {subtitleOptions.map((o) => (
                    <button
                      key={o.key} type="button" role="menuitemradio" aria-checked={selectedSubtitle === o.key}
                      className={selectedSubtitle === o.key ? "active" : ""}
                      disabled={o.disabled}
                      title={o.hint || ""}
                      onClick={() => pickSubtitle(o.key)}
                    >
                      <span className="sub-item">
                        <span className="sub-label">{o.label}</span>
                        {o.hint ? <span className="sub-hint">{o.hint}</span> : null}
                      </span>
                      {selectedSubtitle === o.key && <Check size={14} />}
                    </button>
                  ))}
                </div>
              </>
            ) : null}
          </div>
          <button type="button" className="btn tiny ghost" onClick={() => act(session.state === "playing" ? "pause" : "play")}>
            {session.state === "ended" ? "重播" : session.state === "playing" ? "暂停" : "播放"}
          </button>
          {session.next_material_id ? (
            <button type="button" className="btn tiny ghost" onClick={() => act("next")}>下一节</button>
          ) : null}
          <button type="button" className="btn tiny ghost" onClick={() => act("stop")}>停止</button>
        </div>
      </div>
      {error || session.error ? <div className="hint tiny">{error || session.error}</div> : null}
    </div>
  );
}
