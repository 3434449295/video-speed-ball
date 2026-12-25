// ==UserScript==
// @name         通用视频倍速球 (v74 位置漂移修复)
// @namespace    kebao
// @version      74.0
// @description  倍速球（上下滑调档 / 点击跳广告 / 左右滑快进）+ YouTube 按钮直连原生全屏并保持后台返回横屏 + iframe 自动接管 + OMOFun 安全解锁 + HUD 三位置记忆
// @match        *://*/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // v42：允许脚本进入 iframe。很多动漫/影视站把真正的 <video> 放在跨域 iframe 里，
  // 顶层页面本身根本看不到 video。这里用 postMessage 让所有 frame 向顶层“报到”，
  // 由顶层选出当前最像主播放器的 frame；只有获胜者显示悬浮控件，避免重复出球。
  const KB_FRAME_CHANNEL = 'kb-video-speed-controller-v51';
  const FRAME_ID = 'kb-' + Math.random().toString(36).slice(2) + '-' + Date.now().toString(36);
  const IS_TOP_FRAME = window.self === window.top;
  let FRAME_DEPTH = 0;
  try {
    let w = window;
    while (w !== w.top && FRAME_DEPTH < 20) { FRAME_DEPTH++; w = w.parent; }
  } catch (e) {}

  let frameOwnsUI = false;
  let topOwnerId = null;
  const topClaims = IS_TOP_FRAME ? new Map() : null;
  const LOCAL_TOP_HOST = IS_TOP_FRAME ? String(location.hostname || '').toLowerCase() : '';
  let remoteTopHost = LOCAL_TOP_HOST;

  // v45：OMOFun / 211dm / AGE 使用一次性“安全解锁”。
  // 广告阶段完全不碰 video；倒计时结束、正片稳定走起来后永久解锁，避免隐藏广告文案让脚本一直卡在广告态。
  let remoteSpeedSuspend = false;
  let adGateCache = { t: 0, active: false };
  let sensitiveUnlocked = false;
  let sensitiveStableSince = 0;

  function localAdGateActive() {
    const now = Date.now();
    if (now - adGateCache.t < 1200) return adGateCache.active;
    let active = false;
    try {
      const text = (document.body && document.body.innerText) || '';
      active = /展示即将结束\s*[:：]?\s*\d+\s*秒|广告(?:剩余|倒计时|即将结束)[^\n]{0,30}\d+\s*秒|\d+\s*秒后(?:关闭|跳过|结束)广告/.test(text);
    } catch (e) {}
    adGateCache = { t: now, active };
    return active;
  }

  function isPrerollSensitiveSite() {
    const h = String(remoteTopHost || location.hostname || '').toLowerCase();
    return /(?:^|\.)(?:211dm\.com|age211\.com|omofun(?:a|s)?\.com|omoo\.tv)$/.test(h);
  }

  function contentVideoReady() {
    if (!isPrerollSensitiveSite()) return true;
    if (sensitiveUnlocked) return true;

    // 倒计时文字还明确可见时绝不接管。
    if (remoteSpeedSuspend || localAdGateActive()) {
      sensitiveStableSince = 0;
      return false;
    }

    let v = null;
    try { v = mainVideo(); } catch (e) {}
    if (!v) { sensitiveStableSince = 0; return false; }

    try {
      // 不再要求 duration 必须是有限值。HLS / MSE 播放器在刚进入正片时
      // duration 可能是 Infinity / NaN，但 currentTime 已经正常前进。
      const moving = !v.paused && !v.ended && v.readyState >= 2 && v.currentTime >= 0.5;
      const d = Number(v.duration);
      const notObviousShortAd = !Number.isFinite(d) || d >= 30;
      if (!moving || !notObviousShortAd) {
        sensitiveStableSince = 0;
        return false;
      }

      if (!sensitiveStableSince) sensitiveStableSince = Date.now();
      if (Date.now() - sensitiveStableSince < 900) return false;

      // 一旦确认正片，永久解锁；之后不再因为残留/隐藏的广告文字重新锁死。
      sensitiveUnlocked = true;
      remoteSpeedSuspend = false;
      adGateCache = { t: Date.now(), active: false };
      return true;
    } catch (e) {
      sensitiveStableSince = 0;
      return false;
    }
  }

  function speedSuspended() {
    if (isPrerollSensitiveSite()) return !contentVideoReady();
    return remoteSpeedSuspend || localAdGateActive() || !contentVideoReady();
  }

  function speedTargets() {
    if (isPrerollSensitiveSite()) {
      const v = mainVideo();
      return v ? [v] : [];
    }
    return [...document.querySelectorAll('video')];
  }

  function localVideoMetric() {
    const vids = [...document.querySelectorAll('video')];
    if (!vids.length) return { hasVideo: false, playing: false, area: 0 };

    let best = { hasVideo: true, playing: false, area: 0 };
    for (const v of vids) {
      let area = 0;
      try {
        const r = v.getBoundingClientRect();
        const cs = getComputedStyle(v);
        const visible = cs.display !== 'none' && cs.visibility !== 'hidden' &&
                        Number(cs.opacity || 1) > 0 && r.width > 1 && r.height > 1;
        if (visible) {
          const vw = window.innerWidth || document.documentElement.clientWidth || r.width;
          const vh = window.innerHeight || document.documentElement.clientHeight || r.height;
          const iw = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));
          const ih = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
          area = iw * ih;
        }
      } catch (e) {}

      let playing = false;
      try { playing = !v.paused && !v.ended && v.readyState >= 2; } catch (e) {}

      if ((playing && !best.playing) ||
          (playing === best.playing && area > best.area)) {
        best = { hasVideo: true, playing, area };
      }
    }
    return best;
  }

  function compareClaim(a, b) {
    // 正在播放 > 暂停；可见视频面积更大 > 更小；同分时更深层 iframe 优先。
    if (!!a.playing !== !!b.playing) return a.playing ? 1 : -1;
    if ((a.area || 0) !== (b.area || 0)) return (a.area || 0) > (b.area || 0) ? 1 : -1;
    if ((a.depth || 0) !== (b.depth || 0)) return (a.depth || 0) > (b.depth || 0) ? 1 : -1;
    return (a.last || 0) >= (b.last || 0) ? 1 : -1;
  }

  function setFrameOwnership(ownerId) {
    const owns = ownerId === FRAME_ID;
    if (frameOwnsUI === owns) return;
    frameOwnsUI = owns;
    if (owns) boot();
    applyHidden();
  }

  function broadcastOwner() {
    if (!IS_TOP_FRAME) return;
    const now = Date.now();

    // frame 被移除/导航后不会再报到，几秒后自动剔除。
    for (const [id, c] of topClaims) {
      if (now - c.last > 3500) topClaims.delete(id);
    }

    let best = null;
    for (const c of topClaims.values()) {
      if (!best || compareClaim(c, best) > 0) best = c;
    }
    topOwnerId = best ? best.id : null;
    setFrameOwnership(topOwnerId);

    const msg = {
      channel: KB_FRAME_CHANNEL,
      kind: 'owner',
      ownerId: topOwnerId,
      suspendSpeed: localAdGateActive(),
      topHost: LOCAL_TOP_HOST
    };
    for (const c of topClaims.values()) {
      if (!c.source) continue;
      try { c.source.postMessage(msg, '*'); } catch (e) {}
    }
  }

  function refreshFrameClaim() {
    const m = localVideoMetric();
    const now = Date.now();
    const claim = {
      channel: KB_FRAME_CHANNEL,
      kind: 'claim',
      id: FRAME_ID,
      hasVideo: m.hasVideo,
      playing: m.playing,
      area: m.area,
      depth: FRAME_DEPTH
    };

    if (IS_TOP_FRAME) {
      if (m.hasVideo) {
        topClaims.set(FRAME_ID, { ...claim, last: now, source: null });
      } else {
        topClaims.delete(FRAME_ID);
      }
      broadcastOwner();
      return;
    }

    if (!m.hasVideo) setFrameOwnership(null);
    try { window.top.postMessage(claim, '*'); } catch (e) {}
  }

  // v60：跨域 iframe 本身可能被 sandbox 禁止 orientation.lock，
  // 但它进入 Fullscreen 后，顶层页面通常也处于 fullscreen chain 中。
  // 因此由播放器 iframe 发消息给顶层，让顶层调用 Screen Orientation API。
  // 成功时 Android/Edge 的系统界面也会真正横过来；失败时现有 CSS 横屏自动兜底。
  let topOrientationSeq = 0;
  let topOrientationLockedByBridge = false;

  function postTopOrientation(kind, dir) {
    if (IS_TOP_FRAME) return;
    try {
      window.top.postMessage({
        channel: KB_FRAME_CHANNEL,
        kind,
        id: FRAME_ID,
        dir: dir > 0 ? 1 : -1,
        requestId: FRAME_ID + '-ori-' + (++topOrientationSeq)
      }, '*');
    } catch (e) {}
  }

  function requestTopSystemLandscape(dir) {
    postTopOrientation('orientation-lock-request', dir);
  }

  function requestTopSystemUnlock() {
    if (IS_TOP_FRAME) return;
    try {
      window.top.postMessage({
        channel: KB_FRAME_CHANNEL,
        kind: 'orientation-unlock-request',
        id: FRAME_ID,
        requestId: FRAME_ID + '-ori-' + (++topOrientationSeq)
      }, '*');
    } catch (e) {}
    topOrientationLockedByBridge = false;
  }

  function bridgeSourceIsKnown(id, source) {
    if (!IS_TOP_FRAME || !topClaims || !id || !source) return false;
    const c = topClaims.get(id);
    return !!(c && c.source === source);
  }

  function replyOrientation(source, requestId, ok, error) {
    if (!source) return;
    try {
      source.postMessage({
        channel: KB_FRAME_CHANNEL,
        kind: 'orientation-lock-result',
        requestId,
        ok: !!ok,
        error: error ? String(error) : ''
      }, '*');
    } catch (e) {}
  }

  window.addEventListener('message', e => {
    const d = e.data;
    if (!d || d.channel !== KB_FRAME_CHANNEL) return;

    // v60：真正的系统方向锁由顶层 browsing context 执行。
    // 只接受已经参加主播放器竞选的已知 iframe，避免页面里别的脚本随便触发方向锁。
    if (IS_TOP_FRAME && d.kind === 'orientation-lock-request' && d.id) {
      if (!bridgeSourceIsKnown(d.id, e.source)) return;
      const dir = Number(d.dir) > 0 ? 1 : -1;
      if (!(screen.orientation && screen.orientation.lock)) {
        replyOrientation(e.source, d.requestId, false, '浏览器不支持方向锁定');
        return;
      }
      let p;
      try {
        // 不在这里重新 requestFullscreen：message 回调没有可靠的用户激活。
        // 子 iframe 已在原始滑动手势中先进入全屏，此处只负责锁系统方向。
        p = screen.orientation.lock(dir > 0 ? 'landscape-primary' : 'landscape-secondary');
      } catch (err) {
        p = Promise.reject(err);
      }
      Promise.resolve(p)
        .then(() => replyOrientation(e.source, d.requestId, true, ''))
        .catch(err => replyOrientation(e.source, d.requestId, false, (err && err.message) || err));
      return;
    }

    if (IS_TOP_FRAME && d.kind === 'orientation-unlock-request' && d.id) {
      if (!bridgeSourceIsKnown(d.id, e.source)) return;
      try {
        if (screen.orientation && screen.orientation.unlock) screen.orientation.unlock();
      } catch (err) {}
      return;
    }

    if (!IS_TOP_FRAME && d.kind === 'orientation-lock-result') {
      topOrientationLockedByBridge = !!d.ok;
      // 成功后 viewport 会发生 resize/orientationchange；主动补一次布局，
      // 让 CSS 旋转在真横屏下自动归零，只保留播放器全屏尺寸和 HUD。
      if (d.ok && typeof schedulePlayerFsLayout === 'function') {
        try { schedulePlayerFsLayout(); } catch (e2) {}
      }
      return;
    }

    if (IS_TOP_FRAME && d.kind === 'claim' && d.id) {
      if (d.hasVideo) {
        topClaims.set(d.id, {
          id: d.id,
          playing: !!d.playing,
          area: Number(d.area) || 0,
          depth: Number(d.depth) || 0,
          last: Date.now(),
          source: e.source
        });
      } else {
        topClaims.delete(d.id);
      }
      broadcastOwner();
      return;
    }

    if (!IS_TOP_FRAME && d.kind === 'owner') {
      remoteSpeedSuspend = !!d.suspendSpeed;
      if (d.topHost) remoteTopHost = String(d.topHost).toLowerCase();
      setFrameOwnership(d.ownerId || null);
      applyHidden();
      if (!speedSuspended()) applySpeed();
    }
  }, false);

  // ==================== 配置 ====================
  // 伪全屏横屏按钮：iOS 需要（系统播放器接管），安卓有原生全屏，开了会打架导致黑屏
  const IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
                 (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const IS_ANDROID = /Android/i.test(navigator.userAgent);
  const IS_YOUTUBE_TOP_FRAME = IS_TOP_FRAME && IS_ANDROID &&
    /(?:^|\.)youtube(?:-nocookie)?\.com$|^youtu\.be$/i.test(String(location.hostname || ''));
  const ENABLE_FAKE_FS = IS_IOS;
  // v60：跨域播放器常位于 sandbox iframe 中，iframe 自己调用 Screen Orientation API
  // 仍可能因缺少 allow-orientation-lock 被拒绝；因此 iframe 保留 CSS 旋转兜底，
  // 同时在全屏后请求顶层页面执行 orientation.lock。顶层成功后 viewport 真正横屏，
  // layoutPlayerFs 会自动停止 CSS 的 ±90° 旋转。
  const USE_CSS_FS = ENABLE_FAKE_FS || !IS_TOP_FRAME;
  // v49：Android 跨域 iframe 不再使用自建 kb-fs-layer。
  // 直接全屏并旋转“播放器根元素”，这样网站自己的进度条、双击暂停、手势层都保留。
  const USE_PLAYER_PASSTHROUGH_FS = !IS_IOS && !IS_TOP_FRAME;
  let playerFsOn = false;
  let playerFsDir = 1;
  // v51：playerFsRoot 只负责旋转“播放器内容”；fullscreenElement 本身保持不旋转。
  // 这样悬浮球可以作为 fullscreenElement 的兄弟 HUD，用真实屏幕 fixed 坐标固定。
  let playerFsRoot = null;
  let playerFsPrevStyle = null;
  let playerFsHost = null;
  let playerFsOwnsBrowserFullscreen = false;
  let playerFsEntering = false;
  let playerFsTimers = [];

  // v66：区分“用户主动退出全屏”和“切到别的 App 导致浏览器临时丢失全屏”。
  // 只要用户没有点退出/按返回，就保留横屏意图；回来后自动恢复。
  let playerFsWanted = false;
  let playerFsBackgroundSuspended = false;
  let playerFsLastHiddenAt = 0;
  let playerFsExitCheckTimer = 0;
  let playerFsResumeBusy = false;
  let playerFsNeedsGestureResume = false;

  // v53：播放器内容层被 CSS ±90° 旋转后，很多站点的原生进度条仍按 clientX 算拖动，
  // 视觉上的左右拖动实际落在物理 clientY，于是滑块只会原地抖一下。
  // 下面只在 playerFs 横屏旋转状态下接管“进度条本身”的拖动，直接换算成 currentTime。
  let nativeSeekFixInstalled = false;
  let nativeSeekDrag = null;
  let nativeSeekSuppressUntil = 0;

  // v54：画面区域的原生“左右滑动快进/快退”在 CSS 旋转后仍按竖屏坐标算。
  // 单独接管画面滑动，并把物理 dx/dy 映射回用户看到的横屏左右。
  let screenSeekFixInstalled = false;
  let screenSeekDrag = null;
  let screenSeekDeadDrag = null; // v65：从虚区起手后，整次触摸序列与播放器隔离
  let screenSeekSuppressUntil = 0;

  // v54：进入播放器横屏前保存 HUD 位置。全屏期间只旋转按钮朝向，不重新计算位置；
  // 退出后恢复进入前的位置，避免 fullscreen/resize 把三个球来回甩。
  let playerFsHudNormalPos = null;
  // v55：playerFs 横屏期间 HUD 使用绝对屏幕坐标锁。
  // 任何 fullscreenchange / resize / 定时 reattach 都只能重新应用这组坐标，不能自行重算。
  let playerFsHudLock = null;

  // v68：顶层原生全屏（YouTube）也有独立位置锁。首次进入时先在已稳定的
  // 横屏视口内归位一次，之后才锁死，不能把竖屏 y 坐标直接带进横屏。
  let nativeFsHudActive = false;
  let nativeFsHudReady = false;
  let nativeFsHudNormalPos = null;
  let nativeFsHudLock = null;
  let nativeFsHudSettleTimer = 0;

  // v71：YouTube 顶层继续使用网站自己的全屏/控件，只记住原生全屏会话，
  // 回到前台时重新请求横屏锁；绝不替换 fullscreenElement 或接管播放器触摸事件。
  let youtubeNativeFsWanted = false;
  let youtubeNativeFsBackgroundSuspended = false;
  let youtubeNativeFsNeedsGestureResume = false;
  let youtubeNativeFsDir = 1;
  let youtubeNativeFsExitTimer = 0;
  let youtubeOrientationRetryTimers = [];
  let youtubeNativeReflowTimers = [];
  const YOUTUBE_NATIVE_FS_SESSION_KEY = 'kb_youtube_native_fs_session_v72';

  let cssFsOwnsBrowserFullscreen = false;
  let cssFsEntering = false;

  const SPEEDS = [0.5, 1, 1.25, 1.5, 2, 2.5, 3, 4, 8, 10];
  const SKIP_SPEED = 8;
  const SEEK_SEC = 5;
  const CTRL_SEEK_SEC = 10;      // 全屏控件里的快进/快退秒数
  const DBL_SEEK_SEC  = 15;      // 全屏下双击左右两侧的快退/快进秒数
  const DBL_GAP       = 300;     // 双击判定窗口(ms)
  const FS_SWIPE_MIN  = 50;      // 全屏下切换横屏方向的最小滑动距离
  const K_DIR         = 'kb_fs_dir';   // 横屏方向：1=顺时针 -1=逆时针
  const SWIPE_MIN = 24;
  const DRAG_THRESHOLD = 10;
  const LONGPRESS_MS = 400;
  const ENFORCE_MS = 3000;
  const HIDE_DELAY = 4000;       // 控件自动隐藏延时
  const BALL_SIZE = 44;
  const STORAGE_KEY = 'kb_speed_idx';
  const SPEED_SCHEMA_KEY = 'kb_speed_schema';
  const POS_KEY = 'kb_ball_pos3';              // 竖屏位置
  const FSPOS_KEY = 'kb_fsbtn_pos3';           // 竖屏位置
  const MINI_SIZE = 22;                        // 隐藏按钮直径
  const MINIPOS_KEY = 'kb_minibtn_pos3';       // 竖屏位置
  // v56：横屏单独保存一套 HUD 位置，不再从竖屏坐标比例换算。
  const LAND_POS_KEY = 'kb_ball_pos_land_v56';
  const LAND_FSPOS_KEY = 'kb_fsbtn_pos_land_v56';
  const LAND_MINIPOS_KEY = 'kb_minibtn_pos_land_v56';
  const NATIVE_LAND_POS_KEY = 'kb_ball_pos_native_land_v68';
  const NATIVE_LAND_FSPOS_KEY = 'kb_fsbtn_pos_native_land_v68';
  const NATIVE_LAND_MINIPOS_KEY = 'kb_minibtn_pos_native_land_v68';
  const HIDE_KEY = 'kb_ui_hidden';
  // =============================================

  let idx = parseInt(localStorage.getItem(STORAGE_KEY));
  // v40 及更早版本保存的是数组下标；插入 1.25× 后先迁移，避免原有档位错位。
  if (localStorage.getItem(SPEED_SCHEMA_KEY) !== '41') {
    const oldSpeeds = [0.5, 1, 1.5, 2, 2.5, 3, 4, 8, 10];
    if (!isNaN(idx) && idx >= 0 && idx < oldSpeeds.length) {
      const migratedIdx = SPEEDS.indexOf(oldSpeeds[idx]);
      if (migratedIdx >= 0) {
        idx = migratedIdx;
        localStorage.setItem(STORAGE_KEY, idx);
      }
    }
    localStorage.setItem(SPEED_SCHEMA_KEY, '41');
  }
  if (isNaN(idx) || idx < 0 || idx >= SPEEDS.length) idx = SPEEDS.indexOf(1);

  let skipping = false;
  let currentSpeed = SPEEDS[idx];
  let ball = null, fsBtn = null, hintEl = null, miniBtn = null;
  let uiHidden = false;
  try { uiHidden = localStorage.getItem(HIDE_KEY) === '1'; } catch (e) {}

  const fmt = v => Number(v).toFixed(2).replace(/\.?0+$/, '') + '×';
  const CAN_VIBRATE = typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function';
  function buzz(p) { if (CAN_VIBRATE) { try { navigator.vibrate(p); } catch (e) {} } }

  function timeStr(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = Math.floor(sec % 60);
    return (h > 0 ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
  }

  function mainVideo() {
    const vids = [...document.querySelectorAll('video')];
    if (!vids.length) return null;
    const playing = vids.filter(v => !v.paused && v.readyState > 2);
    const pool = playing.length ? playing : vids;
    return pool.sort((a, b) =>
      (b.offsetWidth * b.offsetHeight) - (a.offsetWidth * a.offsetHeight))[0];
  }

  // ==================== 速度控制 ====================
  let enforceUntil = 0, enforcing = false;

  function enforceLoop() {
    if (performance.now() > enforceUntil) { enforcing = false; return; }
    if (!speedSuspended()) {
      speedTargets().forEach(v => {
        if (v.playbackRate !== currentSpeed) v.playbackRate = currentSpeed;
      });
    }
    requestAnimationFrame(enforceLoop);
  }

  function startEnforce() {
    enforceUntil = performance.now() + ENFORCE_MS;
    if (!enforcing) { enforcing = true; requestAnimationFrame(enforceLoop); }
  }

  function applySpeed() {
    // 广告/倒计时阶段直接返回，连事件监听都不绑定。
    if (speedSuspended()) return;

    // OMOFun 安全模式：默认 1× 时完全不写 playbackRate，也不绑定 ratechange/play 等监听。
    // 只有用户真的选择了非 1×（或跳广告 8×）才写入，避免和播放器自己的状态机互相抢控制。
    if (isPrerollSensitiveSite()) {
      if (!skipping && currentSpeed === 1) return;
      speedTargets().forEach(v => {
        try { if (v.playbackRate !== currentSpeed) v.playbackRate = currentSpeed; } catch (e) {}
      });
      return;
    }

    speedTargets().forEach(v => {
      if (v.playbackRate !== currentSpeed) v.playbackRate = currentSpeed;
      if (!v.dataset.kbBound) {
        v.dataset.kbBound = '1';
        v.addEventListener('ratechange', () => {
          if (!speedSuspended() && v.playbackRate !== currentSpeed) v.playbackRate = currentSpeed;
        });
        ['play', 'loadedmetadata', 'durationchange', 'loadeddata', 'playing', 'canplay'].forEach(ev => {
          v.addEventListener(ev, () => {
            if (!speedSuspended() && v.playbackRate !== currentSpeed) v.playbackRate = currentSpeed;
          });
        });
      }
    });
  }

  function commitSpeed() {
    if (speedSuspended()) {
      flashHint('广告倒计时中');
      return;
    }
    applySpeed(); startEnforce();
  }

  function stepSpeed(dir) {
    const next = Math.max(0, Math.min(SPEEDS.length - 1, idx + dir));
    if (next === idx && !skipping) {
      flashHint(fmt(currentSpeed) + (dir > 0 ? '  已最快' : '  已最慢'));
      buzz(35); pulse('rgba(255,120,80,0.6)');
      return;
    }
    idx = next; skipping = false;
    currentSpeed = SPEEDS[idx];
    localStorage.setItem(STORAGE_KEY, idx);
    commitSpeed(); updateBall(); updateCtrl();
    flashHint(fmt(currentSpeed));
    buzz(12); pulse();
  }

  function toggleSkip() {
    if (skipping) { skipping = false; currentSpeed = SPEEDS[idx]; buzz(12); pulse(); }
    else { skipping = true; currentSpeed = SKIP_SPEED; buzz([0, 20, 40, 20]); pulse('rgba(255,140,60,0.7)'); }
    commitSpeed(); updateBall(); updateCtrl();
    flashHint(skipping ? fmt(SKIP_SPEED) + '  跳过' : fmt(currentSpeed));
  }

  // v58：倍速球左右滑时使用一整次手势的起点，提示累计跳转量。
  let ballSeekStartTime = null;

  function beginBallSeekHint() {
    const v = fsOn ? fsVideo : mainVideo();
    ballSeekStartTime = v && Number.isFinite(v.currentTime) ? v.currentTime : null;
  }

  function endBallSeekHint() {
    // 提示层自身会在最后一次更新后自动淡出；这里只结束累计基准。
    ballSeekStartTime = null;
  }

  function seek(dir, sec) {
    const v = fsOn ? fsVideo : mainVideo();
    if (!v || !isFinite(v.duration)) { flashHint('无法跳转'); return; }

    const before = v.currentTime;
    const step = sec || SEEK_SEC;
    const target = Math.max(0, Math.min(v.duration - 0.1, before + dir * step));
    v.currentTime = target;

    const base = Number.isFinite(ballSeekStartTime) ? ballSeekStartTime : before;
    showScreenSeekHint(v.currentTime - base, v.currentTime);
    buzz(10); pulse('rgba(120,200,255,0.6)');
  }

  // ==================== 全屏（通用实现） ====================
  // 思路：只旋转 <video> 本身（旋转其祖先会导致 iOS 合成层失效 → 黑屏），
  // 控件层作为兄弟节点独立旋转。控件只调用 HTML5 video 标准 API，
  // 不依赖任何站点的 DOM，因此对所有视频网站通用。
  let fsOn = false;
  let fsVideo = null;
  let fsPlaceholder = null;
  let fsPrevStyle = '';
  let fsLayer = null, fsCtrl = null, fsStyleTag = null;
  let hideTimer = null, rafId = null;

  function ensureFsStyle() {
    if (fsStyleTag) return;
    fsStyleTag = document.createElement('style');
    fsStyleTag.textContent = `
      html.kb-fs, html.kb-fs body { overflow: hidden !important; background:#000 !important; }
      #kb-fs-layer {
        position: fixed; inset: 0; background: #000;
        z-index: 2147483630; overflow: hidden;
      }
      #kb-fs-layer > video {
        position: absolute; top: 50%; left: 50%;
        margin: 0 !important; padding: 0 !important;
        max-width: none !important; max-height: none !important;
        object-fit: contain; background: #000;
      }
      #kb-fs-ctrl {
        position: absolute; top: 50%; left: 50%;
        z-index: 6; color: #fff;
        font: 400 13px/1 -apple-system, system-ui, sans-serif;
        transition: opacity .25s;
      }
      /* 隐藏时只让底栏失去点击，.kb-tap 必须保持可点，
         否则控件一旦自动隐藏就再也唤不回来（事件会穿透到 video）。 */
      #kb-fs-ctrl.hidden { opacity: 0; }
      #kb-fs-ctrl.hidden .kb-bottom { pointer-events: none; }
      #kb-fs-ctrl.hidden .kb-tap { pointer-events: auto !important; }
      /* 搬进来的字幕连同其子节点一律不接收触摸，否则会挡住控件的唤出 */
      #kb-fs-cap, #kb-fs-cap * { pointer-events: none !important; }
      #kb-fs-ctrl .kb-tap {
        position: absolute; inset: 0;
      }
      #kb-fs-ctrl .kb-bottom {
        position: absolute; left: 0; right: 0; bottom: 0;
        padding: 10px 16px 16px;
        background: linear-gradient(transparent, rgba(0,0,0,0.75));
        display: flex; flex-direction: column; gap: 8px;
      }
      #kb-fs-ctrl .kb-row {
        display: flex; align-items: center; gap: 14px;
      }
      #kb-fs-ctrl .kb-bar {
        position: relative; flex: 1; height: 22px;
        display: flex; align-items: center;
      }
      #kb-fs-ctrl .kb-track {
        position: absolute; left: 0; right: 0; height: 4px;
        background: rgba(255,255,255,0.3); border-radius: 2px;
      }
      #kb-fs-ctrl .kb-buf {
        position: absolute; left: 0; height: 4px;
        background: rgba(255,255,255,0.45); border-radius: 2px;
      }
      #kb-fs-ctrl .kb-fill {
        position: absolute; left: 0; height: 4px;
        background: #ff3b30; border-radius: 2px;
      }
      #kb-fs-ctrl .kb-knob {
        position: absolute; width: 13px; height: 13px; border-radius: 50%;
        background: #ff3b30; transform: translateX(-50%);
        box-shadow: 0 1px 4px rgba(0,0,0,0.5);
      }
      #kb-fs-ctrl .kb-time {
        font-variant-numeric: tabular-nums; font-size: 12px;
        white-space: nowrap; opacity: .95;
      }
      #kb-fs-ctrl .kb-tbtn {
        padding: 6px 10px; border-radius: 8px;
        background: rgba(255,255,255,0.14);
        white-space: nowrap; user-select: none; font-size: 12px;
      }
    `;
    document.head.appendChild(fsStyleTag);
  }

  // 取视口尺寸：优先 visualViewport（Alook 工具栏/沉浸模式下更准）
  function vpSize() {
    const v = window.visualViewport;
    const w = Math.round((v && v.width) || window.innerWidth || document.documentElement.clientWidth || 1);
    const h = Math.round((v && v.height) || window.innerHeight || document.documentElement.clientHeight || 1);
    return { w: Math.max(1, w), h: Math.max(1, h) };
  }

  // 带 !important 写样式，防止站点样式表/内部循环回写
  function imp(el, k, val) {
    if (!el) return;
    try { el.style.setProperty(k, val, 'important'); }
    catch (e) { try { el.style[k] = val; } catch (e2) {} }
  }

  let fsRotate = false;
  let fsDir = 1;
  try { if (localStorage.getItem(K_DIR) === '-1') fsDir = -1; } catch (e) {}
  let fsCapWrap = null, fsCap = null, fsCapPh = null, fsCapPrev = '';

  function layoutFs() {
    if (!fsOn || !fsVideo) return;
    const vp = vpSize();
    const rotate = vp.h > vp.w;             // 竖屏时旋转成横屏
    const w = rotate ? vp.h : vp.w;
    const h = rotate ? vp.w : vp.h;
    const deg = fsDir > 0 ? 90 : -90;
    const tf = 'translate(-50%,-50%)' + (rotate ? ' rotate(' + deg + 'deg)' : '');
    fsRotate = rotate;

    imp(fsVideo, 'position', 'absolute');
    imp(fsVideo, 'top', '50%');
    imp(fsVideo, 'left', '50%');
    imp(fsVideo, 'right', 'auto');
    imp(fsVideo, 'bottom', 'auto');
    imp(fsVideo, 'width', w + 'px');
    imp(fsVideo, 'height', h + 'px');
    imp(fsVideo, 'min-width', '0');
    imp(fsVideo, 'min-height', '0');
    imp(fsVideo, 'max-width', 'none');
    imp(fsVideo, 'max-height', 'none');
    imp(fsVideo, 'margin', '0');
    imp(fsVideo, 'padding', '0');
    imp(fsVideo, 'display', 'block');
    imp(fsVideo, 'visibility', 'visible');
    imp(fsVideo, 'opacity', '1');
    imp(fsVideo, 'object-fit', 'contain');
    imp(fsVideo, 'transform-origin', 'center center');
    imp(fsVideo, '-webkit-transform-origin', 'center center');
    imp(fsVideo, 'transform', tf);
    imp(fsVideo, '-webkit-transform', tf);

    if (fsCtrl) {
      // 控件层铺满整个屏幕，而不是只盖住视频画面。
      // 否则宽银幕电影的上下黑边点不出控件（YouTube 画面接近铺满，所以看不出这个毛病）
      const cw = rotate ? window.innerHeight : window.innerWidth;
      const ch = rotate ? window.innerWidth  : window.innerHeight;
      imp(fsCtrl, 'width', cw + 'px');
      imp(fsCtrl, 'height', ch + 'px');
      imp(fsCtrl, 'transform-origin', 'center center');
      imp(fsCtrl, '-webkit-transform-origin', 'center center');
      imp(fsCtrl, 'transform', tf);
      imp(fsCtrl, '-webkit-transform', tf);
      fsCtrl.dataset.rotate = rotate ? '1' : '';
    }
    if (fsCapWrap) {
      imp(fsCapWrap, 'width', w + 'px');
      imp(fsCapWrap, 'height', h + 'px');
      imp(fsCapWrap, 'transform-origin', 'center center');
      imp(fsCapWrap, 'transform', tf);
      imp(fsCapWrap, '-webkit-transform', tf);
    }
    applyBallRotation(rotate);
  }

  // iOS 上 DOM 移动后首帧布局常常还没结算，多打几次
  let layoutTimers = [];
  function scheduleLayout() {
    layoutTimers.forEach(clearTimeout);
    layoutTimers = [0, 60, 180, 400, 800].map(t => setTimeout(layoutFs, t));
  }
  function clearLayoutTimers() {
    layoutTimers.forEach(clearTimeout);
    layoutTimers = [];
  }

  // 守卫：站点回写了 video 的 transform 就立刻改回来
  let guardTimer = null;
  function startGuard() {
    stopGuard();
    guardTimer = setInterval(() => {
      if (!fsOn || !fsVideo) return;
      const cur = fsVideo.style.transform || '';
      if (!cur || (fsRotate && cur.indexOf('rotate') === -1)) layoutFs();
    }, 700);
  }
  function stopGuard() {
    if (guardTimer) { clearInterval(guardTimer); guardTimer = null; }
  }

  // 建元素小工具。注意：YouTube 等站点启用了 Trusted Types，
  // 对 innerHTML 赋值会直接抛 "This assignment requires a TrustedHTML"，
  // 所以控件必须用 DOM API 逐个创建，不能用模板字符串。
  function el(tag, cls, attrs, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (attrs) for (const k in attrs) e.setAttribute(k, attrs[k]);
    if (text != null) e.textContent = text;
    return e;
  }

  // 字幕是独立于 <video> 的 DOM 元素（实测 textTracks 为空，
  // YouTube 用 .ytp-caption-window-container 自己渲染），留在原播放器里
  // 会被 overflow:hidden 藏掉。而且它是按需创建、会被反复重建的，
  // 所以不能只抓一次，必须持续盯着重新收编。
  const CAP_SEL = [
    '.ytp-caption-window-container',
    '.caption-window',
    '[class*="caption-window"]',
    '[class*="captions-container"]'
  ];

  function findCap() {
    for (const sel of CAP_SEL) {
      let el = null;
      try { el = document.querySelector(sel); } catch (e) { continue; }
      if (el && el !== fsVideo && !el.contains(fsVideo)) return el;
    }
    return null;
  }

  function ensureCapWrap() {
    if (fsCapWrap && fsCapWrap.isConnected) return false;
    fsCapWrap = document.createElement('div');
    fsCapWrap.id = 'kb-fs-cap';
    Object.assign(fsCapWrap.style, {
      position: 'absolute', top: '50%', left: '50%',
      width: '0px', height: '0px',
      pointerEvents: 'none', zIndex: '2', overflow: 'visible'
    });
    if (fsLayer) fsLayer.appendChild(fsCapWrap);
    return true;   // 告诉调用方：这是新建的，需要立刻套一次布局
  }

  // 把字幕容器收编进全屏层；已经在里面就什么都不做
  function adoptCap() {
    if (!fsOn || !fsLayer) return false;
    const el = findCap();
    if (!el) return false;
    const fresh = ensureCapWrap();
    if (fresh) layoutFs();   // 新 wrapper 必须马上拿到尺寸和 transform
    if (el.parentNode === fsCapWrap) return true;

    // 第一次收编时记下原位置，退出时好还原
    if (!fsCapPh) {
      fsCap = el;
      fsCapPrev = el.getAttribute('style') || '';
      fsCapPh = document.createComment('kb-cap-ph');
      el.parentNode.insertBefore(fsCapPh, el);
    }
    fsCapWrap.appendChild(el);

    imp(el, 'position', 'absolute');
    imp(el, 'left', '0');
    imp(el, 'right', '0');
    imp(el, 'bottom', '10%');
    imp(el, 'top', 'auto');
    imp(el, 'width', '100%');
    imp(el, 'height', 'auto');
    imp(el, 'text-align', 'center');
    imp(el, 'display', 'block');
    imp(el, 'visibility', 'visible');
    imp(el, 'opacity', '1');
    imp(el, 'transform', 'none');
    imp(el, 'z-index', '2');
    return true;
  }

  let capObs = null, capTimer = null;
  function startCapWatch() {
    stopCapWatch();
    adoptCap();
    // YouTube 会重建字幕容器，DOM 一变就重新收编
    try {
      capObs = new MutationObserver(() => { adoptCap(); });
      capObs.observe(document.body, { childList: true, subtree: true });
    } catch (e) {}
    // 兜底轮询，防止 observer 被节流漏掉
    capTimer = setInterval(adoptCap, 1000);
  }
  function stopCapWatch() {
    if (capObs) { try { capObs.disconnect(); } catch (e) {} capObs = null; }
    if (capTimer) { clearInterval(capTimer); capTimer = null; }
  }

  function releaseCaptions() {
    stopCapWatch();
    if (fsCap && fsCapPh && fsCapPh.parentNode) {
      fsCapPh.parentNode.insertBefore(fsCap, fsCapPh);
      fsCapPh.remove();
      if (fsCapPrev) fsCap.setAttribute('style', fsCapPrev);
      else fsCap.removeAttribute('style');
    }
    if (fsCapWrap) fsCapWrap.remove();
    fsCap = fsCapWrap = fsCapPh = null;
    fsCapPrev = '';
  }

  function buildCtrl() {
    const c = document.createElement('div');
    c.id = 'kb-fs-ctrl';

    c.appendChild(el('div', 'kb-tap'));

    const bar = el('div', 'kb-bar', { 'data-act': 'seekbar' });
    bar.appendChild(el('div', 'kb-track'));
    bar.appendChild(el('div', 'kb-buf', { 'data-el': 'buf' }));
    bar.appendChild(el('div', 'kb-fill', { 'data-el': 'fill' }));
    bar.appendChild(el('div', 'kb-knob', { 'data-el': 'knob' }));

    const row = el('div', 'kb-row');
    row.appendChild(el('span', 'kb-time', { 'data-el': 'cur' }, '0:00'));
    row.appendChild(bar);
    row.appendChild(el('span', 'kb-time', { 'data-el': 'dur' }, '0:00'));
    row.appendChild(el('div', 'kb-tbtn', { 'data-act': 'speed' }, '1\u00D7'));
    row.appendChild(el('div', 'kb-tbtn', { 'data-act': 'exit' }, '\u9000\u51FA'));

    const bottom = el('div', 'kb-bottom');
    bottom.appendChild(row);
    c.appendChild(bottom);

    return c;
  }

  // 把屏幕坐标换算成进度条上的比例（考虑旋转）
  function barRatio(bar, clientX, clientY) {
    const r = bar.getBoundingClientRect();
    let ratio;
    if (fsRotate) {
      // 顺时针 90°：进度条起点在屏幕上方；逆时针则相反
      const t = (clientY - r.top) / r.height;
      ratio = fsDir > 0 ? t : (1 - t);
    } else {
      ratio = (clientX - r.left) / r.width;
    }
    return Math.max(0, Math.min(1, ratio));
  }

  function showCtrl(auto) {
    if (!fsCtrl) return;
    fsCtrl.classList.remove('hidden');
    clearTimeout(hideTimer);
    if (auto !== false) {
      hideTimer = setTimeout(() => {
        if (fsVideo && !fsVideo.paused) fsCtrl.classList.add('hidden');
      }, HIDE_DELAY);
    }
  }

  function updateCtrl() {
    if (!fsOn || !fsCtrl || !fsVideo) return;
    const v = fsVideo;
    const dur = isFinite(v.duration) ? v.duration : 0;
    const pct = dur ? (v.currentTime / dur) * 100 : 0;

    const q = sel => fsCtrl.querySelector(sel);
    q('[data-el="cur"]').textContent = timeStr(v.currentTime);
    q('[data-el="dur"]').textContent = timeStr(dur);
    q('[data-el="fill"]').style.width = pct + '%';
    q('[data-el="knob"]').style.left = pct + '%';
    q('[data-act="speed"]').textContent = fmt(currentSpeed);

    let bufPct = 0;
    try {
      if (v.buffered.length && dur) {
        bufPct = (v.buffered.end(v.buffered.length - 1) / dur) * 100;
      }
    } catch (e) {}
    q('[data-el="buf"]').style.width = bufPct + '%';
  }

  function tick() {
    if (!fsOn) { rafId = null; return; }
    updateCtrl();
    rafId = requestAnimationFrame(tick);
  }

  // 把触点换算成"用户视觉上的左/中/右"。
  // 注意：横屏时控件层被 rotate(90deg) 顺时针转过，
  // 用户看到的水平方向对应的是物理屏幕的纵向（上=左，下=右），
  // 所以这里必须按 fsRotate 分别取 clientY / clientX。
  // 把屏幕坐标换算成"用户视觉上的水平比例"，兼顾两种旋转方向
  function hRatio(clientX, clientY) {
    const vp = vpSize();
    if (!fsRotate) return clientX / vp.w;
    const t = clientY / vp.h;
    return fsDir > 0 ? t : (1 - t);
  }

  function zoneOf(clientX, clientY) {
    const r = hRatio(clientX, clientY);
    if (r < 0.32) return 'left';
    if (r > 0.68) return 'right';
    return 'center';
  }

  // 全屏下左右滑切换横屏方向
  function flipDir(d) {
    if (!fsOn) return;
    if (fsDir === d) { flashHint(d > 0 ? '已是向右横屏' : '已是向左横屏'); return; }
    fsDir = d;
    try { localStorage.setItem(K_DIR, String(d)); } catch (e) {}
    // v48：左右横屏切换相当于视觉坐标系翻转 180°。
    // 把所有悬浮按钮一起镜像过去，避免只有视频/横屏按钮变了，倍速球还留在原地。
    syncFloatingDirection(d);
    layoutFs();
    flashHint(d > 0 ? '向右横屏' : '向左横屏');
    buzz(14);
  }

  function onDoubleTap(zone) {
    const v = fsVideo;
    if (!v) return;
    if (zone === 'left') seek(-1, DBL_SEEK_SEC);
    else if (zone === 'right') seek(1, DBL_SEEK_SEC);
    else {
      if (v.paused) { const p = v.play(); if (p && p.catch) p.catch(function () {}); flashHint('\u25B6'); }
      else { v.pause(); flashHint('\u2759\u2759'); }
      showCtrl();
    }
    buzz(12);
    updateCtrl();
  }

  function bindCtrl(c) {
    let dragging = false;
    let lastTap = null, singleTimer = null;
    let tapStart = null, swiped = false;
    const bar = c.querySelector('[data-act="seekbar"]');

    function actOn(act) {
      const v = fsVideo;
      if (!v) return;
      if (act === 'speed') { stepSpeed(1); showCtrl(); }
      else if (act === 'exit') { exitFs(); }
      updateCtrl();
    }

    c.addEventListener('touchstart', e => {
      if (e.target.classList.contains('kb-tap')) {
        const p = e.touches[0];
        tapStart = { x: p.clientX, y: p.clientY };
        swiped = false;
      }
      const t = e.target.closest('[data-act]');
      if (t && t.dataset.act === 'seekbar') {
        dragging = true;
        clearTimeout(hideTimer);
        const p = e.touches[0];
        const v = fsVideo;
        if (v && isFinite(v.duration)) {
          v.currentTime = barRatio(bar, p.clientX, p.clientY) * v.duration;
          updateCtrl();
        }
        e.preventDefault();
      }
    }, { passive: false });

    c.addEventListener('touchmove', e => {
      if (!dragging && tapStart && !swiped) {
        const p = e.touches[0];
        // 换算成用户视觉上的水平位移
        const dx = p.clientX - tapStart.x, dy = p.clientY - tapStart.y;
        const h = fsRotate ? (fsDir > 0 ? dy : -dy) : dx;
        const vTotal = fsRotate ? Math.abs(dx) : Math.abs(dy);
        if (Math.abs(h) >= FS_SWIPE_MIN && Math.abs(h) > vTotal) {
          swiped = true;
          clearTimeout(singleTimer);
          lastTap = null;
          flipDir(h > 0 ? 1 : -1);
        }
        return;
      }
      if (!dragging) return;
      e.preventDefault();
      const p = e.touches[0];
      const v = fsVideo;
      if (v && isFinite(v.duration)) {
        v.currentTime = barRatio(bar, p.clientX, p.clientY) * v.duration;
        updateCtrl();
      }
    }, { passive: false });

    c.addEventListener('touchend', e => {
      if (dragging) { dragging = false; showCtrl(); e.preventDefault(); return; }
      const t = e.target.closest('[data-act]');
      if (t && t.dataset.act !== 'seekbar') {
        e.preventDefault();
        actOn(t.dataset.act);
        buzz(10);
        return;
      }
      // 点击空白区：单击切换控件显隐，双击按左/中/右执行动作
      if (e.target.classList.contains('kb-tap')) {
        e.preventDefault();
        if (swiped) { swiped = false; tapStart = null; return; }
        tapStart = null;
        const p = e.changedTouches && e.changedTouches[0];
        if (!p) return;
        const zone = zoneOf(p.clientX, p.clientY);
        const now = Date.now();
        if (lastTap && now - lastTap.t <= DBL_GAP && lastTap.zone === zone) {
          clearTimeout(singleTimer);
          lastTap = null;
          onDoubleTap(zone);
          return;
        }
        lastTap = { t: now, zone: zone };
        clearTimeout(singleTimer);
        singleTimer = setTimeout(function () {
          lastTap = null;
          if (c.classList.contains('hidden')) showCtrl();
          else c.classList.add('hidden');
        }, DBL_GAP + 20);
      }
    }, { passive: false });

    // 桌面端
    c.addEventListener('click', e => {
      const t = e.target.closest('[data-act]');
      if (t && t.dataset.act !== 'seekbar') { actOn(t.dataset.act); return; }
      if (t && t.dataset.act === 'seekbar') {
        const v = fsVideo;
        if (v && isFinite(v.duration)) {
          v.currentTime = barRatio(bar, e.clientX, e.clientY) * v.duration;
          updateCtrl();
        }
        return;
      }
      if (e.target.classList.contains('kb-tap')) {
        c.classList.contains('hidden') ? showCtrl() : c.classList.add('hidden');
      }
    });
  }

  function enterFs() {
    try {
    const v = mainVideo();
      if (!v) { flashHint('没找到视频'); return; }
      ensureFsStyle();
  
      fsVideo = v;
      fsPrevStyle = v.getAttribute('style') || '';
      fsPlaceholder = document.createComment('kb-fs-ph');
      v.parentNode.insertBefore(fsPlaceholder, v);
  
      fsLayer = document.createElement('div');
      fsLayer.id = 'kb-fs-layer';
      document.body.appendChild(fsLayer);
      fsLayer.appendChild(v);
  
      v.setAttribute('playsinline', '');
      v.setAttribute('webkit-playsinline', '');
      v.removeAttribute('controls');
  
      fsCtrl = buildCtrl();
      fsLayer.appendChild(fsCtrl);
      bindCtrl(fsCtrl);

      // 兜底：点在控件之外的任何地方（视频、黑边、字幕层），只要控件是隐藏的就唤出来。
      // 用捕获阶段，免得被中间层 stopPropagation 掉。
      fsLayer.addEventListener('touchend', function (e) {
        if (!fsOn || !fsCtrl) return;
        const t = e.target;
        if (t && fsCtrl.contains(t)) return;              // 控件内部交给原逻辑
        if (t && t.classList && t.classList.contains('kb-tap')) return;
        if (fsCtrl.classList.contains('hidden')) showCtrl();
      }, true);
  
      document.documentElement.classList.add('kb-fs');
      fsOn = true;
      // +90° 是 v46 的物理位置基准；如果用户选择 -90°，首次布局时整体镜像一次。
      floatingFsDir = 1;
      syncFloatingDirection(fsDir);
      layoutFs();
      scheduleLayout();
      startGuard();
      startCapWatch();   // 必须在 fsOn=true 和 layoutFs() 之后
      applySpeed();
      updateFsBtn();
      showCtrl();
      if (!rafId) rafId = requestAnimationFrame(tick);
      flashHint('全屏');
      buzz(15);
    } catch (err) {
      // 任何一步失败都必须回滚，否则 video 会被留在孤立的层里，
      // 而且每点一次就多堆一层，页面越来越卡。
      flashHint('全屏失败: ' + (err && err.message ? err.message : err));
      try { forceExitFs(); } catch (e2) {}
    }
  }

  function exitFs() {
    if (!fsOn) return;
    fsOn = false;
    fsRotate = false;
    clearLayoutTimers();
    stopGuard();
    if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
    clearTimeout(hideTimer);

    if (fsVideo && fsPlaceholder && fsPlaceholder.parentNode) {
      fsPlaceholder.parentNode.insertBefore(fsVideo, fsPlaceholder);
      fsPlaceholder.remove();
      if (fsPrevStyle) fsVideo.setAttribute('style', fsPrevStyle);
      else fsVideo.removeAttribute('style');
    }
    releaseCaptions();
    if (fsLayer) { fsLayer.remove(); fsLayer = null; }
    fsCtrl = null;
    fsVideo = null;
    fsPlaceholder = null;
    document.documentElement.classList.remove('kb-fs');
    // 如果当前是 -90°，退出前镜像回普通页面的基准位置。
    if (floatingFsDir === -1) mirrorFloatingPositions();
    floatingFsDir = 0;
    applyBallRotation(false);
    updateFsBtn();
    flashHint('退出全屏');
    buzz(12);
    setTimeout(() => {
      try { window.dispatchEvent(new Event('resize')); } catch (e) {}
    }, 100);
  }

  // 强制退出：状态卡死时的保险绳
  function forceExitFs() {
    try {
      const layer = document.getElementById('kb-fs-layer');
      const v = layer && layer.querySelector('video');
      if (v && fsPlaceholder && fsPlaceholder.parentNode) {
        fsPlaceholder.parentNode.insertBefore(v, fsPlaceholder);
        fsPlaceholder.remove();
        v.removeAttribute('style');
      }
      try { releaseCaptions(); } catch (e3) {}
      if (layer) layer.remove();
    } catch (e) {}
    fsOn = false; fsRotate = false; clearLayoutTimers(); stopGuard();
    fsVideo = null; fsCtrl = null; fsLayer = null; fsPlaceholder = null;
    if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
    document.documentElement.classList.remove('kb-fs');
    // 如果当前是 -90°，退出前镜像回普通页面的基准位置。
    if (floatingFsDir === -1) mirrorFloatingPositions();
    floatingFsDir = 0;
    applyBallRotation(false);
    updateFsBtn();
    flashHint('已强制退出');
  }

  function toggleFs() { fsOn ? exitFs() : enterFs(); }

  // ==================== 悬浮球 ====================
  // v48：悬浮按钮必须和视频使用同一个 ±90° 方向；v46 固定写死 +90°，
  // 所以切到另一侧横屏时按钮方向和手势会错。
  let floatingFsDir = 0;

  function rotDegForFloating() {
    return fsRotate ? (fsDir > 0 ? 90 : -90) : 0;
  }

  function rotPrefix(el) {
    const deg = Number(el && el.dataset ? el.dataset.kbRotDeg : 0) || 0;
    return deg ? 'rotate(' + deg + 'deg) ' : '';
  }

  function mirrorFloatingPositions() {
    const W = window.innerWidth || 1, H = window.innerHeight || 1;
    [ball, fsBtn, miniBtn].forEach(el => {
      if (!el || !el.isConnected) return;
      const r = el.getBoundingClientRect();
      const w = r.width || (el === miniBtn ? MINI_SIZE : BALL_SIZE);
      const h = r.height || (el === miniBtn ? MINI_SIZE : BALL_SIZE);
      const left = Math.max(0, Math.min(W - w, W - r.right));
      const top  = Math.max(0, Math.min(H - h, H - r.bottom));
      el.style.left = left + 'px';
      el.style.top = top + 'px';
      el.style.right = 'auto';
      el.style.bottom = 'auto';
    });
  }

  function syncFloatingDirection(dir) {
    if (!fsOn || !(window.innerHeight > window.innerWidth)) return;
    dir = dir > 0 ? 1 : -1;
    if (!floatingFsDir) floatingFsDir = 1; // v46 的原始位置作为 +90° 基准
    if (floatingFsDir !== dir) {
      mirrorFloatingPositions();
      floatingFsDir = dir;
    }
  }

  function applyBallRotation(rotate) {
    const deg = rotate ? (fsDir > 0 ? 90 : -90) : 0;
    [ball, fsBtn, miniBtn].forEach(el => {
      if (!el) return;
      el.dataset.kbRot = deg ? '1' : '';
      el.dataset.kbRotDeg = String(deg);
      el.style.transform = deg ? 'rotate(' + deg + 'deg)' : '';
    });
  }

  function mapDelta(dx, dy) {
    // v52：playerFs 模式下按钮虽然固定在屏幕坐标里，但视觉方向会跟着画面一起旋转，
    // 所以手势解释也要沿当前横屏方向映射。
    if ((fsOn || playerFsOn) && window.innerHeight > window.innerWidth) {
      return fsDir > 0 ? { dx: dy, dy: -dx } : { dx: -dy, dy: dx };
    }
    return { dx, dy };
  }

  let pulseTimer = null;
  function pulse(color) {
    if (!ball) return;
    ball.style.transform = rotPrefix(ball) + 'scale(1.22)';
    ball.style.boxShadow = '0 0 0 4px ' + (color || 'rgba(255,255,255,0.55)') +
                           ', 0 2px 10px rgba(0,0,0,0.35)';
    clearTimeout(pulseTimer);
    pulseTimer = setTimeout(() => {
      ball.style.transform = ball.dataset.kbRot ? rotPrefix(ball).trim() : 'scale(1)';
      ball.style.boxShadow = '0 2px 10px rgba(0,0,0,0.35)';
    }, 130);
  }

  function ballStyle(el, bottom) {
    Object.assign(el.style, {
      position: 'fixed', width: BALL_SIZE + 'px', height: BALL_SIZE + 'px',
      borderRadius: '50%', background: 'rgba(0,0,0,0.62)', color: '#fff',
      font: '600 12px/1 -apple-system,system-ui,sans-serif',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      zIndex: '2147483647', cursor: 'pointer', userSelect: 'none',
      webkitUserSelect: 'none', touchAction: 'none',
      backdropFilter: 'blur(6px)', boxShadow: '0 2px 10px rgba(0,0,0,0.35)',
      transition: 'opacity .2s, transform .13s cubic-bezier(.2,1.6,.4,1), background .2s, box-shadow .13s',
      opacity: '0.55', right: '6px', bottom: bottom
    });
  }

  function restorePos(el, key) {
    let pos = null;
    try { pos = JSON.parse(localStorage.getItem(key)); } catch (e) {}
    if (pos && typeof pos.x === 'number') {
      el.style.left = Math.min(pos.x, window.innerWidth - BALL_SIZE) + 'px';
      el.style.top = Math.min(pos.y, window.innerHeight - BALL_SIZE) + 'px';
      el.style.right = 'auto'; el.style.bottom = 'auto';
    }
  }

  function createBall() {
    if (ball) return;
    ball = document.createElement('div');
    ball.id = 'kb-speed-ball';
    ballStyle(ball, '54%');
    restorePos(ball, POS_KEY);
    fsHost().appendChild(ball);
    updateBall();
    bindBall(ball, POS_KEY, {
      tap: toggleSkip,
      vertical: d => stepSpeed(d),
      horizontalStart: beginBallSeekHint,
      horizontalOnce: d => seek(d, 30),
      horizontalEnd: endBallSeekHint
    });
  }

  // ===== v49：iframe 原生控件保留横屏 =====
  // 不搬走 <video>，不创建覆盖全屏的透明触摸层；旋转播放器根节点本身。
  // 因此站点自己的进度条、双击暂停、单击唤出控制条等事件仍由站点处理。
  function currentFullscreenEl() {
    return document.fullscreenElement || document.webkitFullscreenElement ||
           document.mozFullScreenElement || document.msFullscreenElement || null;
  }

  function findPlayerRoot(ignoreFullscreen) {
    const existing = currentFullscreenEl();
    if (existing && !ignoreFullscreen) return existing;
    const v = mainVideo();
    if (!v) return null;

    // 优先常见播放器容器；必须真的是 video 的祖先，避免误抓页面其他区域。
    const preferred = [
      '.art-video-player', '.dplayer', '.xgplayer', '.video-js', '.plyr', '.jwplayer',
      '[class*="video-player"]', '[class*="player-container"]', '[class*="player-wrap"]',
      '[id*="video-player"]', '[id*="player"]'
    ];
    for (const sel of preferred) {
      try {
        const e = v.closest(sel);
        if (e && e !== document.body && e !== document.documentElement) return e;
      } catch (e) {}
    }

    // 兜底：取 body 下面最高一级、仍包含 video 的祖先。一般就是 iframe 内播放器根节点。
    let cur = v.parentElement, best = v.parentElement;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      best = cur;
      if (!cur.parentElement || cur.parentElement === document.body || cur.parentElement === document.documentElement) break;
      cur = cur.parentElement;
    }
    return best || v.parentElement || v;
  }

  // 已经由网站自己进入全屏时，fullscreenElement 不能再旋转——否则 HUD 也会跟着转。
  // 尽量找到它内部包含 video 的最高一级子层，把“画面+网站原生控件”一起旋转。
  function innerRotateTarget(host, preferredRoot) {
    if (!host) return preferredRoot;
    if (preferredRoot && preferredRoot !== host && host.contains(preferredRoot)) return preferredRoot;
    const v = mainVideo();
    if (!v || !host.contains(v)) return preferredRoot && preferredRoot !== host ? preferredRoot : null;
    let t = v;
    while (t.parentElement && t.parentElement !== host) t = t.parentElement;
    return (t && t !== host) ? t : null;
  }

  function rotatedNativeSeekActive() {
    return !!(playerFsOn && fsRotate && playerFsRoot && playerFsRoot.isConnected);
  }

  function seekBarFromTarget(target) {
    // v61：进度条识别在“系统真横屏”里也要工作，
    // 这样屏幕滑动接管不会误抢网站自己的进度条。
    // 真正的进度条坐标修正仍只在 rotatedNativeSeekActive() 时启用。
    if (!playerFsOn || !playerFsRoot || !playerFsRoot.isConnected || !target || !target.closest) return null;
    const selectors = [
      '.art-control-progress', '.art-progress',
      '.dplayer-bar-wrap', '.dplayer-bar',
      '.xgplayer-progress', '.xgplayer-progress-outer',
      '.vjs-progress-control', '.vjs-progress-holder',
      '.plyr__progress',
      '[data-control="progress"]', '[data-action="seek"]',
      '[role="slider"]', 'input[type="range"]',
      '[class*="progress"]', '[class*="seek"]', '[class*="slider"]'
    ];

    for (const sel of selectors) {
      let el = null;
      try { el = target.closest(sel); } catch (e) {}
      if (!el || !playerFsRoot.contains(el)) continue;

      let sig = '';
      try {
        let cur = el;
        for (let i = 0; cur && i < 4; i++, cur = cur.parentElement) {
          sig += ' ' + (cur.id || '') + ' ' +
                 (typeof cur.className === 'string' ? cur.className : '') + ' ' +
                 (cur.getAttribute && (cur.getAttribute('aria-label') || ''));
        }
      } catch (e) {}
      if (/volume|sound|audio|brightness|音量|声音/i.test(sig)) continue;

      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      const explicit = /art-control-progress|art-progress|dplayer-bar|xgplayer-progress|vjs-progress|plyr__progress|progress|seek/i.test(sig);
      if (!explicit && Math.max(r.width, r.height) < 80) continue;
      return el;
    }
    return null;
  }

  function nativeSeekRatio(bar, clientX, clientY) {
    const r = bar.getBoundingClientRect();
    let ratio;
    if (fsRotate) {
      const t = (clientY - r.top) / Math.max(1, r.height);
      ratio = playerFsDir > 0 ? t : (1 - t);
    } else {
      ratio = (clientX - r.left) / Math.max(1, r.width);
    }
    return Math.max(0, Math.min(1, ratio));
  }

  function nativeSeekApply(bar, clientX, clientY) {
    const v = mainVideo();
    if (!v || !Number.isFinite(v.duration) || v.duration <= 0) return false;
    const ratio = nativeSeekRatio(bar, clientX, clientY);
    const t = Math.max(0, Math.min(v.duration - 0.05, ratio * v.duration));
    try { v.currentTime = t; }
    catch (e) { return false; }
    return true;
  }

  function stopSeekEvent(e) {
    if (!e) return;
    try { if (e.cancelable) e.preventDefault(); } catch (x) {}
    try { e.stopImmediatePropagation(); } catch (x) { try { e.stopPropagation(); } catch (y) {} }
  }

  function installNativeSeekFix() {
    if (nativeSeekFixInstalled) return;
    nativeSeekFixInstalled = true;

    document.addEventListener('touchstart', e => {
      if (!rotatedNativeSeekActive()) return;
      const bar = seekBarFromTarget(e.target);
      if (!bar) return;
      const p = e.touches && e.touches[0];
      if (!p) return;
      nativeSeekDrag = { bar, touchId: p.identifier, pointer: false };
      nativeSeekSuppressUntil = Date.now() + 700;
      stopSeekEvent(e);
      nativeSeekApply(bar, p.clientX, p.clientY);
    }, { capture: true, passive: false });

    document.addEventListener('touchmove', e => {
      if (!nativeSeekDrag || nativeSeekDrag.pointer) return;
      let p = null;
      const list = e.touches || [];
      for (let i = 0; i < list.length; i++) {
        if (list[i].identifier === nativeSeekDrag.touchId) { p = list[i]; break; }
      }
      if (!p) p = list[0];
      stopSeekEvent(e);
      if (p) nativeSeekApply(nativeSeekDrag.bar, p.clientX, p.clientY);
    }, { capture: true, passive: false });

    const finishTouchSeek = e => {
      if (!nativeSeekDrag || nativeSeekDrag.pointer) return;
      let p = null;
      const list = e.changedTouches || [];
      for (let i = 0; i < list.length; i++) {
        if (list[i].identifier === nativeSeekDrag.touchId) { p = list[i]; break; }
      }
      stopSeekEvent(e);
      if (p) nativeSeekApply(nativeSeekDrag.bar, p.clientX, p.clientY);
      nativeSeekDrag = null;
      nativeSeekSuppressUntil = Date.now() + 500;
    };
    document.addEventListener('touchend', finishTouchSeek, { capture: true, passive: false });
    document.addEventListener('touchcancel', finishTouchSeek, { capture: true, passive: false });

    document.addEventListener('pointerdown', e => {
      if (!rotatedNativeSeekActive() || nativeSeekDrag) return;
      if (e.pointerType === 'mouse') return;
      const bar = seekBarFromTarget(e.target);
      if (!bar) return;
      nativeSeekDrag = { bar, pointerId: e.pointerId, pointer: true };
      nativeSeekSuppressUntil = Date.now() + 700;
      stopSeekEvent(e);
      nativeSeekApply(bar, e.clientX, e.clientY);
    }, true);

    document.addEventListener('pointermove', e => {
      if (!nativeSeekDrag || !nativeSeekDrag.pointer || e.pointerId !== nativeSeekDrag.pointerId) return;
      stopSeekEvent(e);
      nativeSeekApply(nativeSeekDrag.bar, e.clientX, e.clientY);
    }, true);

    const finishPointerSeek = e => {
      if (!nativeSeekDrag || !nativeSeekDrag.pointer || e.pointerId !== nativeSeekDrag.pointerId) return;
      stopSeekEvent(e);
      nativeSeekApply(nativeSeekDrag.bar, e.clientX, e.clientY);
      nativeSeekDrag = null;
      nativeSeekSuppressUntil = Date.now() + 500;
    };
    document.addEventListener('pointerup', finishPointerSeek, true);
    document.addEventListener('pointercancel', finishPointerSeek, true);

    document.addEventListener('click', e => {
      if (Date.now() > nativeSeekSuppressUntil) return;
      if (!seekBarFromTarget(e.target)) return;
      stopSeekEvent(e);
    }, true);
  }

  function screenSeekGestureActive() {
    // v61：屏幕左右滑进度与 CSS 旋转解耦。
    // 只要处在 iframe 播放器全屏，就保留我们自己的细调手势与中央提示；
    // fsRotate=true 时会做坐标旋转，系统真横屏(fsRotate=false)则直接用正常 X/Y。
    return !!(playerFsOn && playerFsRoot && playerFsRoot.isConnected);
  }

  function screenSeekDeadZoneKind(clientX, clientY) {
    // v64：返回视觉上的 top / bottom，供“真正虚区”拦截原生横滑。
    // CSS 横屏兜底时仍按用户看到的上下方向换算。
    const vp = vpSize();
    let visualY, visualH;
    if (!fsRotate) {
      visualY = clientY;
      visualH = vp.h;
    } else {
      visualH = vp.w;
      visualY = playerFsDir > 0 ? (vp.w - clientX) : clientX;
    }

    const topDead = Math.max(80, Math.min(110, visualH * 0.15));
    const bottomDead = Math.max(64, Math.min(90, visualH * 0.12));

    if (visualY <= topDead) return 'top';
    if (visualY >= visualH - bottomDead) return 'bottom';
    return null;
  }

  function screenSeekVerticalDeadZone(clientX, clientY) {
    return !!screenSeekDeadZoneKind(clientX, clientY);
  }

  function screenSeekBlockedTarget(target) {
    if (!target || !target.closest || !playerFsRoot || !playerFsRoot.contains(target)) return true;
    // 进度条由 v53 的专用修正处理；底栏/按钮/设置/字幕等原生控件完全放行。
    if (seekBarFromTarget(target)) return true;
    try {
      if (target.closest('#kb-speed-ball,#kb-fs-btn,#kb-mini-btn,#kb-fs-ctrl')) return true;
      if (target.closest('button,input,select,textarea,a,[role="button"],[role="slider"]')) return true;
      if (target.closest('.art-controls,.art-control,.art-setting,.art-contextmenus,.art-layer,.art-notice')) return true;
      if (target.closest('.dplayer-controller,.xgplayer-controls,.vjs-control-bar,.plyr__controls')) return true;
    } catch (e) {}
    return false;
  }

  function screenSeekVisualDelta(sx, sy, x, y) {
    const dx = x - sx, dy = y - sy;
    if (!fsRotate) return { dx, dy };
    return playerFsDir > 0 ? { dx: dy, dy: -dx } : { dx: -dy, dy: dx };
  }

  // v57：画面滑动专用提示。
  // 不复用普通 flashHint，避免 fullscreen host 变化/旋转布局后提示被搬出屏幕。
  let screenSeekHintEl = null;
  let screenSeekHintTimer = null;

  function showScreenSeekHint(deltaSec, targetTime) {
    const host = document.fullscreenElement || document.webkitFullscreenElement ||
                 document.mozFullScreenElement || document.msFullscreenElement ||
                 document.documentElement;

    if (!screenSeekHintEl) {
      screenSeekHintEl = document.createElement('div');
      screenSeekHintEl.id = 'kb-screen-seek-hint';
      Object.assign(screenSeekHintEl.style, {
        position: 'fixed',
        left: '50%',
        top: '45%',
        minWidth: '108px',
        padding: '11px 16px',
        borderRadius: '12px',
        background: 'rgba(0,0,0,0.78)',
        color: '#fff',
        textAlign: 'center',
        font: '700 19px/1.2 -apple-system,system-ui,sans-serif',
        fontVariantNumeric: 'tabular-nums',
        whiteSpace: 'pre-line',
        pointerEvents: 'none',
        zIndex: '2147483647',
        opacity: '0',
        transition: 'opacity .08s'
      });
    }

    if (screenSeekHintEl.parentNode !== host) {
      try { host.appendChild(screenSeekHintEl); } catch (e) {
        try { document.documentElement.appendChild(screenSeekHintEl); } catch (e2) {}
      }
    }

    const rounded = Math.round(deltaSec);
    const sign = rounded > 0 ? '+' : rounded < 0 ? '−' : '±';
    screenSeekHintEl.textContent =
      (rounded > 0 ? '▶  ' : rounded < 0 ? '◀  ' : '') +
      sign + Math.abs(rounded) + 's\n' + timeStr(targetTime);

    // 按钮/视频朝哪边，提示文字也朝同一边，但位置始终固定在屏幕中央。
    const deg = fsRotate ? (playerFsDir > 0 ? 90 : -90) : 0;
    screenSeekHintEl.style.setProperty(
      'transform',
      'translate(-50%,-50%)' + (deg ? ' rotate(' + deg + 'deg)' : ''),
      'important'
    );
    screenSeekHintEl.style.setProperty('left', '50%', 'important');
    screenSeekHintEl.style.setProperty('top', '45%', 'important');
    screenSeekHintEl.style.setProperty('z-index', '2147483647', 'important');
    screenSeekHintEl.style.opacity = '1';

    clearTimeout(screenSeekHintTimer);
    screenSeekHintTimer = setTimeout(() => {
      if (screenSeekHintEl) screenSeekHintEl.style.opacity = '0';
    }, 700);
  }

  function screenSeekApply(drag, clientX, clientY) {
    const v = drag.video;
    if (!v || !v.isConnected || !Number.isFinite(drag.duration) || drag.duration <= 0) return;
    const md = screenSeekVisualDelta(drag.sx, drag.sy, clientX, clientY);
    const vp = vpSize();
    // v56：固定低灵敏度，完全只看位移，不看手指速度，也不随视频时长放大。
    // 视觉上从屏幕一边完整滑到另一边 ≈ 40 秒；半屏 ≈ 20 秒。
    const visualWidth = Math.max(1, fsRotate ? vp.h : vp.w);
    const SEEK_SECONDS_PER_SCREEN = 40;
    const delta = (md.dx / visualWidth) * SEEK_SECONDS_PER_SCREEN;
    const t = Math.max(0, Math.min(drag.duration - 0.05, drag.startTime + delta));
    try { v.currentTime = t; } catch (e) { return; }
    const ds = t - drag.startTime;
    showScreenSeekHint(ds, t);
  }

  function stopDeadZonePropagation(e) {
    // v65：只阻断网页播放器收到触摸，不 preventDefault。
    // 这样 Android / Edge 的系统顶部下拉、系统边缘手势仍可继续处理默认行为。
    if (!e) return;
    try { e.stopImmediatePropagation(); }
    catch (x) { try { e.stopPropagation(); } catch (y) {} }
  }

  function installScreenSeekFix() {
    if (screenSeekFixInstalled) return;
    screenSeekFixInstalled = true;

    // v65：虚区必须从 touchstart 就截住。
    // window capture 会先于播放器元素 / document 的大多数监听器收到事件，
    // 因此播放器根本拿不到这一整次手势的起点。
    window.addEventListener('touchstart', e => {
      if (!screenSeekGestureActive() || screenSeekDrag || screenSeekDeadDrag || nativeSeekDrag) return;
      if (screenSeekBlockedTarget(e.target)) return;

      const p = e.touches && e.touches[0];
      if (!p) return;
      const deadKind = screenSeekDeadZoneKind(p.clientX, p.clientY);
      if (!deadKind) return;

      screenSeekDeadDrag = {
        touchId: p.identifier,
        sx: p.clientX,
        sy: p.clientY,
        kind: deadKind,
        moved: false
      };

      // 注意：这里只 stopPropagation，不 preventDefault。
      stopDeadZonePropagation(e);
    }, { capture: true, passive: true });

    document.addEventListener('touchstart', e => {
      if (!screenSeekGestureActive() || screenSeekDrag || screenSeekDeadDrag || nativeSeekDrag) return;
      if (screenSeekBlockedTarget(e.target)) return;
      const p = e.touches && e.touches[0];
      const v = mainVideo();
      if (!p || !v || !Number.isFinite(v.duration) || v.duration <= 0) return;

      // 正常情况下虚区事件已在 window capture 被截住。
      // 留这层只是保险，绝不再把虚区手势交给普通屏幕调进度。
      if (screenSeekVerticalDeadZone(p.clientX, p.clientY)) return;

      screenSeekDrag = {
        touchId: p.identifier,
        sx: p.clientX, sy: p.clientY,
        startTime: v.currentTime || 0,
        duration: v.duration,
        video: v,
        active: false,
        cancelled: false
      };
      // touchstart 不拦截，让原播放器的单击/双击逻辑仍然正常。
    }, { capture: true, passive: true });

    // v65：只要从虚区起手，后续方向怎么变化都不再交还给播放器。
    // 这里仍然不 preventDefault，所以系统级下拉/边缘手势不受网页脚本主动取消。
    window.addEventListener('touchmove', e => {
      const d = screenSeekDeadDrag;
      if (!d) return;
      if (!screenSeekGestureActive()) {
        screenSeekDeadDrag = null;
        return;
      }

      let p = null;
      const list = e.touches || [];
      for (let i = 0; i < list.length; i++) {
        if (list[i].identifier === d.touchId) { p = list[i]; break; }
      }
      if (!p) p = list[0];

      if (p && !d.moved) {
        const md = screenSeekVisualDelta(d.sx, d.sy, p.clientX, p.clientY);
        if (Math.hypot(md.dx, md.dy) >= 10) {
          d.moved = true;
          screenSeekSuppressUntil = Date.now() + 500;
        }
      }

      stopDeadZonePropagation(e);
    }, { capture: true, passive: true });

    document.addEventListener('touchmove', e => {
      const d = screenSeekDrag;
      if (!d || d.cancelled) return;
      if (!screenSeekGestureActive()) {
        screenSeekDrag = null;
        return;
      }
      let p = null;
      const list = e.touches || [];
      for (let i = 0; i < list.length; i++) {
        if (list[i].identifier === d.touchId) { p = list[i]; break; }
      }
      if (!p) p = list[0];
      if (!p) return;

      const md = screenSeekVisualDelta(d.sx, d.sy, p.clientX, p.clientY);
      const ax = Math.abs(md.dx), ay = Math.abs(md.dy);
      if (!d.active) {
        if (ay >= 18 && ay > ax * 1.15) {
          // 视觉上的上下滑继续交给播放器原生音量/亮度手势。
          d.cancelled = true;
          screenSeekDrag = null;
          return;
        }
        if (ax < 18 || ax <= ay * 1.10) return;
        d.active = true;
        screenSeekSuppressUntil = Date.now() + 700;
        buzz(10);
      }

      stopSeekEvent(e);
      screenSeekApply(d, p.clientX, p.clientY);
    }, { capture: true, passive: false });

    const finishDead = e => {
      const d = screenSeekDeadDrag;
      if (!d) return;

      // touchend / touchcancel 也不交给播放器，保证它永远收不到完整手势链。
      if (d.moved) screenSeekSuppressUntil = Date.now() + 350;
      stopDeadZonePropagation(e);
      screenSeekDeadDrag = null;
    };
    window.addEventListener('touchend', finishDead, { capture: true, passive: true });
    window.addEventListener('touchcancel', finishDead, { capture: true, passive: true });

    const finish = e => {
      const d = screenSeekDrag;
      if (!d) return;
      if (!screenSeekGestureActive()) {
        screenSeekDrag = null;
        return;
      }
      let p = null;
      const list = e.changedTouches || [];
      for (let i = 0; i < list.length; i++) {
        if (list[i].identifier === d.touchId) { p = list[i]; break; }
      }
      if (d.active) {
        stopSeekEvent(e);
        if (p) screenSeekApply(d, p.clientX, p.clientY);
        screenSeekSuppressUntil = Date.now() + 500;
      }
      screenSeekDrag = null;
    };
    document.addEventListener('touchend', finish, { capture: true, passive: false });
    document.addEventListener('touchcancel', finish, { capture: true, passive: false });

    document.addEventListener('click', e => {
      if (Date.now() > screenSeekSuppressUntil) return;
      if (!screenSeekGestureActive() || !playerFsRoot.contains(e.target)) return;
      if (screenSeekBlockedTarget(e.target)) return;
      stopSeekEvent(e);
    }, true);
  }

  function captureHudPositions() {
    return [ball, fsBtn, miniBtn].map(el => {
      if (!el || !el.isConnected) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left, y: r.top };
    });
  }

  function restoreHudPositions(pos) {
    if (!pos) return;
    [ball, fsBtn, miniBtn].forEach((el, i) => {
      const p = pos[i];
      if (!el || !p) return;
      el.style.left = p.x + 'px';
      el.style.top = p.y + 'px';
      el.style.right = 'auto';
      el.style.bottom = 'auto';
    });
  }


  const LAND_KEYS = [LAND_POS_KEY, LAND_FSPOS_KEY, LAND_MINIPOS_KEY];

  function readStoredPoint(key) {
    try {
      const p = JSON.parse(localStorage.getItem(key));
      if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) return { x: p.x, y: p.y };
    } catch (e) {}
    return null;
  }

  function writeStoredPoint(key, p) {
    if (!p) return;
    try { localStorage.setItem(key, JSON.stringify({ x: p.x, y: p.y })); } catch (e) {}
  }

  function loadLandscapeHudPositions() {
    const current = captureHudPositions();
    return LAND_KEYS.map((key, i) => readStoredPoint(key) || current[i]);
  }

  function saveLandscapeHudPosition(el, p) {
    const i = el === ball ? 0 : (el === fsBtn ? 1 : 2);
    writeStoredPoint(LAND_KEYS[i], p);
  }

  function restorePortraitHudPositions() {
    const keys = [POS_KEY, FSPOS_KEY, MINIPOS_KEY];
    [ball, fsBtn, miniBtn].forEach((el, i) => {
      if (!el) return;
      const p = readStoredPoint(keys[i]);
      if (!p) return;
      const size = el === miniBtn ? MINI_SIZE : BALL_SIZE;
      const W = Math.max(1, window.innerWidth || 1);
      const H = Math.max(1, window.innerHeight || 1);
      el.style.left = Math.max(0, Math.min(W - size, p.x)) + 'px';
      el.style.top = Math.max(0, Math.min(H - size, p.y)) + 'px';
      el.style.right = 'auto';
      el.style.bottom = 'auto';
    });
  }

  function capturePlayerFsHudLock() {
    if (!playerFsOn) return;
    playerFsHudLock = [ball, fsBtn, miniBtn].map(el => {
      if (!el || !el.isConnected) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left, y: r.top };
    });
  }

  function applyPlayerFsHudLock() {
    if (!playerFsOn || !playerFsHudLock) return;
    const W = Math.max(1, window.innerWidth || 1);
    const H = Math.max(1, window.innerHeight || 1);
    [ball, fsBtn, miniBtn].forEach((el, i) => {
      const p = playerFsHudLock[i];
      if (!el || !p) return;
      const size = el === miniBtn ? MINI_SIZE : BALL_SIZE;
      // 只在真的超出屏幕时夹回边缘，不按比例迁移，也不镜像。
      const x = Math.max(0, Math.min(W - size, p.x));
      const y = Math.max(0, Math.min(H - size, p.y));
      el.style.left = x + 'px';
      el.style.top = y + 'px';
      el.style.right = 'auto';
      el.style.bottom = 'auto';
      // 不把临时 clamp 后的位置写回锁定值。
      // 全屏切换中途的窄视口不能污染真正的横屏保存位置。
    });
  }

  // ===== 顶层网页原生全屏（YouTube 等）独立 HUD 位置 =====
  const NATIVE_LAND_KEYS = [
    NATIVE_LAND_POS_KEY,
    NATIVE_LAND_FSPOS_KEY,
    NATIVE_LAND_MINIPOS_KEY
  ];

  function readNativeFsHudPositions() {
    return NATIVE_LAND_KEYS.map(readStoredPoint);
  }

  function saveNativeFsHudPosition(el, p) {
    const i = el === ball ? 0 : (el === fsBtn ? 1 : 2);
    writeStoredPoint(NATIVE_LAND_KEYS[i], p);
  }

  function applyNativeFsHudLock() {
    if (!nativeFsHudActive || !nativeFsHudReady || !nativeFsHudLock) return;
    [ball, fsBtn, miniBtn].forEach((el, i) => {
      const p = nativeFsHudLock[i];
      if (!el || !p) return;
      // 初始化完成后，地址栏/控制条造成的 resize 不再重算、不再夹边。
      el.style.left = p.x + 'px';
      el.style.top = p.y + 'px';
      el.style.right = 'auto';
      el.style.bottom = 'auto';
    });
  }

  function settleNativeFsHudLock() {
    if (!nativeFsHudActive || nativeFsHudReady) return;
    const W = Math.max(1, window.innerWidth || 1);
    const H = Math.max(1, window.innerHeight || 1);
    const saved = nativeFsHudLock || [];

    nativeFsHudLock = [ball, fsBtn, miniBtn].map((el, i) => {
      if (!el || !el.isConnected) return null;
      const prior = saved[i];
      const r = el.getBoundingClientRect();
      const size = el === miniBtn ? MINI_SIZE : BALL_SIZE;
      const rawX = prior && Number.isFinite(prior.x) ? prior.x : r.left;
      const rawY = prior && Number.isFinite(prior.y) ? prior.y : r.top;
      // 只在首次进入、且已经挂到 fullscreen host 后归位一次。
      const p = {
        x: Math.max(0, Math.min(W - size, rawX)),
        y: Math.max(0, Math.min(H - size, rawY))
      };
      if (!prior) saveNativeFsHudPosition(el, p);
      return p;
    });

    nativeFsHudReady = true;
    applyNativeFsHudLock();
  }

  function nativeFsShouldLock() {
    return IS_TOP_FRAME && frameOwnsUI && !!currentFullscreenEl() &&
      !playerFsOn && !fsOn;
  }

  function enterNativeFsHudLock() {
    if (nativeFsHudActive) return;
    nativeFsHudNormalPos = captureHudPositions();
    nativeFsHudLock = readNativeFsHudPositions();
    nativeFsHudActive = true;
    nativeFsHudReady = false;
    clearTimeout(nativeFsHudSettleTimer);
    // fullscreenchange 发生时 Android 的横屏 viewport 可能还在切换；等宿主和
    // 尺寸稳定后再写第一组位置，避免把竖屏 y 值误当作横屏 y 值。
    nativeFsHudSettleTimer = setTimeout(() => {
      nativeFsHudSettleTimer = 0;
      if (!nativeFsHudActive) return;
      reattachOverlay();
      settleNativeFsHudLock();
    }, 280);
  }

  function exitNativeFsHudLock() {
    if (!nativeFsHudActive) return;
    const normal = nativeFsHudNormalPos;
    clearTimeout(nativeFsHudSettleTimer);
    nativeFsHudSettleTimer = 0;
    nativeFsHudActive = false;
    nativeFsHudReady = false;
    nativeFsHudLock = null;
    // 退出原生全屏时回到进入前的竖屏坐标，不把横屏拖动污染回来。
    [0, 80, 220, 500, 900].forEach(ms => setTimeout(() => {
      if (nativeFsHudActive || playerFsOn) return;
      reattachOverlay();
      restoreHudPositions(normal);
    }, ms));
    setTimeout(() => { nativeFsHudNormalPos = null; }, 1000);
  }

  function syncNativeFsHudLock() {
    if (nativeFsShouldLock()) enterNativeFsHudLock();
    else exitNativeFsHudLock();
  }

  function youtubePlayerIsNativeFullscreen() {
    if (!IS_YOUTUBE_TOP_FRAME) return false;
    const host = currentFullscreenEl();
    let player = null;
    let video = null;
    try {
      player = document.querySelector('#movie_player') || document.querySelector('.html5-video-player');
      video = document.querySelector('video.html5-main-video') || mainVideo();
    } catch (e) {}

    // Android YouTube 不同内核的 Fullscreen API 表现并不一样：
    // 有的给 video，有的给播放器容器，有的只保留 ytp-fullscreen 类名。
    // 这只用于识别 YouTube 自己的全屏会话，不修改任何播放器 DOM。
    try {
      if (video && video.webkitDisplayingFullscreen) return true;
      if (player && player.classList && player.classList.contains('ytp-fullscreen')) return true;
    } catch (e) {}

    if (!host) {
      return false;
    }

    for (const target of [player, video]) {
      if (!target) continue;
      try {
        if (host === target || host.contains(target) || target.contains(host)) return true;
      } catch (e) {}
    }
    return false;
  }

  function clearYoutubeOrientationRetries() {
    youtubeOrientationRetryTimers.forEach(clearTimeout);
    youtubeOrientationRetryTimers = [];
  }

  function queueYoutubeNativePlayerReflow() {
    if (!IS_YOUTUBE_TOP_FRAME || document.hidden) return;
    youtubeNativeReflowTimers.forEach(clearTimeout);
    youtubeNativeReflowTimers = [160, 480, 1000].map(ms => setTimeout(() => {
      if (document.hidden || !youtubeNativeFsWanted) return;
      // 只通知页面重新按当前视口布局；不改播放器 class/style，也不覆盖原生控件。
      try { window.dispatchEvent(new Event('resize')); } catch (e) {}
    }, ms));
  }

  function requestYoutubeNativeLandscapeLock() {
    if (!IS_YOUTUBE_TOP_FRAME || !youtubeNativeFsWanted || document.hidden) return;
    try {
      if (!screen.orientation || !screen.orientation.lock) return;
      const p = screen.orientation.lock(
        youtubeNativeFsDir > 0 ? 'landscape-primary' : 'landscape-secondary'
      );
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (e) {}
  }

  function findYoutubeNativeFullscreenButton() {
    if (!IS_YOUTUBE_TOP_FRAME) return null;
    const selectors = [
      '.ytp-fullscreen-button',
      'button[aria-label*="Full screen"]',
      'button[aria-label*="全屏"]',
      '[data-tooltip-target-id="ytp-fullscreen-button"]'
    ];
    for (const sel of selectors) {
      try {
        const el = document.querySelector(sel);
        if (el) return el;
      } catch (e) {}
    }
    return null;
  }

  function toggleYoutubeNativeFullscreen(dir) {
    if (!IS_YOUTUBE_TOP_FRAME) return false;
    if (dir) {
      youtubeNativeFsDir = dir > 0 ? 1 : -1;
      try { localStorage.setItem(K_DIR, String(youtubeNativeFsDir)); } catch (e) {}
    }
    const button = findYoutubeNativeFullscreenButton();
    if (!button) {
      flashHint('先点一下视频，显示 YouTube 控件');
      return false;
    }
    // 关键：只点击 YouTube 自己的全屏按钮。绝不 requestFullscreen(documentElement)，
    // 因而搜索栏不会被脚本带进全屏，设置/进度条仍由 YouTube 原生处理。
    try { button.click(); } catch (e) { return false; }
    return true;
  }

  function rememberYoutubeNativeFsSession() {
    if (!IS_YOUTUBE_TOP_FRAME) return;
    try { sessionStorage.setItem(YOUTUBE_NATIVE_FS_SESSION_KEY, String(Date.now())); } catch (e) {}
  }

  function clearYoutubeNativeFsSession() {
    try { sessionStorage.removeItem(YOUTUBE_NATIVE_FS_SESSION_KEY); } catch (e) {}
  }

  function restoreRememberedYoutubeNativeFsSession() {
    if (!IS_YOUTUBE_TOP_FRAME || youtubeNativeFsWanted) return;
    try {
      const t = Number(sessionStorage.getItem(YOUTUBE_NATIVE_FS_SESSION_KEY));
      // 后台被系统回收、回来时重建网页，sessionStorage 还在；只认近期会话，
      // 防止用户后来正常打开 YouTube 页面时被旧状态重新锁横屏。
      if (Number.isFinite(t) && Date.now() - t >= 0 && Date.now() - t < 10 * 60 * 1000) {
        youtubeNativeFsWanted = true;
        youtubeNativeFsBackgroundSuspended = true;
        try { youtubeNativeFsDir = Number(localStorage.getItem(K_DIR)) > 0 ? 1 : -1; } catch (e) {}
      }
    } catch (e) {}
  }

  function queueYoutubeNativeLandscapeLock(allowRestoringWithoutElement) {
    if (!IS_YOUTUBE_TOP_FRAME || !youtubeNativeFsWanted || document.hidden) return;
    clearYoutubeOrientationRetries();
    [0, 100, 320, 700, 1300].forEach(ms => {
      youtubeOrientationRetryTimers.push(setTimeout(() => {
        if (!IS_YOUTUBE_TOP_FRAME || !youtubeNativeFsWanted || document.hidden) return;
        // 后台回来的一小段过渡期，部分内核先清空 fullscreenElement、后恢复播放器。
        // 这里仅重试“方向锁”，不调用 requestFullscreen，也不碰 YouTube 控件。
        if (youtubePlayerIsNativeFullscreen() || allowRestoringWithoutElement) {
          requestYoutubeNativeLandscapeLock();
        }
      }, ms));
    });
    queueYoutubeNativePlayerReflow();
  }

  function syncYoutubeNativeLandscapeLock() {
    if (!IS_YOUTUBE_TOP_FRAME) return;
    if (youtubePlayerIsNativeFullscreen()) {
      clearTimeout(youtubeNativeFsExitTimer);
      youtubeNativeFsExitTimer = 0;
      youtubeNativeFsWanted = true;
      youtubeNativeFsBackgroundSuspended = false;
      youtubeNativeFsNeedsGestureResume = false;
      rememberYoutubeNativeFsSession();
      queueYoutubeNativeLandscapeLock();
      updateFsBtn();
      return;
    }

    // Android 切到其他应用时可能临时丢失 fullscreenElement；hidden 期间保留意图，
    // 回来后重新检查。只有页面仍在前台且持续退出全屏，才释放方向锁。
    if (!youtubeNativeFsWanted || document.hidden || youtubeNativeFsExitTimer) return;
    youtubeNativeFsExitTimer = setTimeout(() => {
      youtubeNativeFsExitTimer = 0;
      if (document.hidden || youtubePlayerIsNativeFullscreen()) return;
      // 后台回来时 Chromium/Edge 可能禁止无手势重进原生全屏。
      // 保留一次“任意首次触摸”补回的机会，但不拦截那次触摸。
      if (youtubeNativeFsBackgroundSuspended) {
        youtubeNativeFsNeedsGestureResume = true;
        updateFsBtn();
        return;
      }
      youtubeNativeFsWanted = false;
      youtubeNativeFsBackgroundSuspended = false;
      youtubeNativeFsNeedsGestureResume = false;
      clearYoutubeOrientationRetries();
      youtubeNativeReflowTimers.forEach(clearTimeout);
      youtubeNativeReflowTimers = [];
      clearYoutubeNativeFsSession();
      try { if (screen.orientation && screen.orientation.unlock) screen.orientation.unlock(); } catch (e) {}
      updateFsBtn();
    }, 1600);
  }

  function resumeYoutubeNativeLandscapeLock() {
    if (!IS_YOUTUBE_TOP_FRAME || document.hidden) return;
    restoreRememberedYoutubeNativeFsSession();
    if (!youtubeNativeFsWanted) return;
    // 不调用 requestFullscreen。后台恢复时即使内核暂时没有上报 fullscreenElement，
    // 也先补横屏锁，避免恢复流程先按竖屏重新排版。
    queueYoutubeNativeLandscapeLock(youtubeNativeFsBackgroundSuspended);
    syncYoutubeNativeLandscapeLock();
  }

  function clearPlayerFsTimers() {
    playerFsTimers.forEach(clearTimeout);
    playerFsTimers = [];
  }

  function layoutPlayerFs() {
    if (!playerFsOn || !playerFsRoot || !playerFsRoot.isConnected) return;
    const vp = vpSize();
    const rotate = vp.h > vp.w;
    const w = rotate ? vp.h : vp.w;
    const h = rotate ? vp.w : vp.h;
    const deg = playerFsDir > 0 ? 90 : -90;
    const tf = 'translate(-50%,-50%)' + (rotate ? ' rotate(' + deg + 'deg)' : '');
    const r = playerFsRoot;
    fsRotate = rotate;

    imp(r, 'position', 'fixed');
    imp(r, 'top', '50%');
    imp(r, 'left', '50%');
    imp(r, 'right', 'auto');
    imp(r, 'bottom', 'auto');
    imp(r, 'width', w + 'px');
    imp(r, 'height', h + 'px');
    imp(r, 'min-width', '0');
    imp(r, 'min-height', '0');
    imp(r, 'max-width', 'none');
    imp(r, 'max-height', 'none');
    imp(r, 'margin', '0');
    imp(r, 'padding', '0');
    imp(r, 'transform-origin', 'center center');
    imp(r, '-webkit-transform-origin', 'center center');
    imp(r, 'transform', tf);
    imp(r, '-webkit-transform', tf);
    imp(r, 'overflow', 'hidden');
    imp(r, 'background', '#000');
    imp(r, 'z-index', '2147483630');

    // v55：fullscreen host 本身不旋转；按钮只改变朝向，left/top 永远来自 HUD 锁。
    applyBallRotation(rotate);
    applyPlayerFsHudLock();
  }

  function schedulePlayerFsLayout() {
    clearPlayerFsTimers();
    playerFsTimers = [0, 60, 180, 400, 800].map(t => setTimeout(layoutPlayerFs, t));
  }

  function restorePlayerFsRoot() {
    clearPlayerFsTimers();
    if (playerFsRoot) {
      try {
        if (playerFsPrevStyle == null) playerFsRoot.removeAttribute('style');
        else playerFsRoot.setAttribute('style', playerFsPrevStyle);
      } catch (e) {}
    }
    playerFsRoot = null;
    playerFsPrevStyle = null;
    playerFsHost = null;
    playerFsOn = false;
    playerFsEntering = false;
    playerFsHudLock = null;
    fsRotate = false;
    applyBallRotation(false);
    updateFsBtn();
  }

  function enterPlayerFs(dir) {
    if (playerFsOn || playerFsEntering) return;
    playerFsWanted = true;
    playerFsBackgroundSuspended = false;
    playerFsNeedsGestureResume = false;
    playerFsHudNormalPos = captureHudPositions();
    playerFsDir = fsDir = dir > 0 ? 1 : -1;
    try { localStorage.setItem(K_DIR, String(playerFsDir)); } catch (e) {}

    const existingFs = currentFullscreenEl();
    const alreadyFullscreen = !!existingFs;
    const naturalRoot = findPlayerRoot(true);
    if (!naturalRoot) { flashHint('没找到播放器'); return; }

    // 关键：如果还没全屏，不再让“被旋转的播放器根节点”自己成为 fullscreenElement。
    // 让整个 iframe document 进入全屏，再只旋转里面的播放器层，HUD 才能独立固定在屏幕上。
    const fsTarget = alreadyFullscreen ? existingFs : document.documentElement;
    playerFsHost = fsTarget;
    playerFsRoot = null;
    playerFsPrevStyle = null;
    playerFsOwnsBrowserFullscreen = false;
    playerFsEntering = true;

    let p;
    if (alreadyFullscreen) {
      p = Promise.resolve();
    } else {
      try {
        if (fsTarget.requestFullscreen) p = fsTarget.requestFullscreen({ navigationUI: 'hide' });
        else if (fsTarget.webkitRequestFullscreen) p = Promise.resolve(fsTarget.webkitRequestFullscreen());
        else p = Promise.reject(new Error('浏览器不支持全屏'));
      } catch (e) { p = Promise.reject(e); }
    }

    Promise.resolve(p)
      .then(() => {
        playerFsEntering = false;
        playerFsOwnsBrowserFullscreen = !alreadyFullscreen;
        playerFsHost = currentFullscreenEl() || fsTarget;

        // v60：此时 iframe 已经处于 Fullscreen chain 中，再让顶层锁系统方向。
        // 若 Edge/Android 接受，整个系统会横过来；若拒绝，下面原有 CSS 旋转继续生效。
        requestTopSystemLandscape(playerFsDir);

        // 未手动全屏：naturalRoot 一般就是完整播放器（含进度条/双击层）。
        // 已手动全屏：若 naturalRoot 恰好就是 fullscreenElement，则改旋转其内部最高一级视频层。
        let target = naturalRoot;
        if (target === playerFsHost || (playerFsHost && !playerFsHost.contains(target))) {
          target = innerRotateTarget(playerFsHost, naturalRoot);
        }
        if (!target || target === playerFsHost) {
          throw new Error('找不到可独立旋转的播放器内容层');
        }

        playerFsRoot = target;
        playerFsPrevStyle = target.getAttribute('style');
        playerFsOn = true;

        // v56：横屏读取自己独立保存的坐标，不再从竖屏位置换算。
        reattachOverlay();
        playerFsHudLock = loadLandscapeHudPositions();
        applyPlayerFsHudLock();
        layoutPlayerFs();
        schedulePlayerFsLayout();
        lastVW = window.innerWidth; lastVH = window.innerHeight;
        updateFsBtn();
        flashHint(playerFsDir > 0 ? '向右横屏' : '向左横屏');
        buzz(14);
      })
      .catch(e => {
        playerFsEntering = false;
        playerFsWanted = false;
        playerFsBackgroundSuspended = false;
        playerFsNeedsGestureResume = false;
        requestTopSystemUnlock();
        // 若是我们刚申请的 document 全屏但后续找内容层失败，主动退出来，避免留黑屏。
        const owned = playerFsOwnsBrowserFullscreen;
        playerFsOwnsBrowserFullscreen = false;
        playerFsRoot = null;
        playerFsPrevStyle = null;
        playerFsHost = null;
        if (owned) {
          try {
            if (document.exitFullscreen && document.fullscreenElement) document.exitFullscreen();
            else if (document.webkitExitFullscreen && document.webkitFullscreenElement) document.webkitExitFullscreen();
          } catch (e2) {}
        }
        flashHint('横屏失败：' + ((e && e.message) || e));
      });
  }

  function flipPlayerFs(dir) {
    if (!playerFsOn) { enterPlayerFs(dir); return; }
    dir = dir > 0 ? 1 : -1;
    if (playerFsDir === dir) return;
    playerFsDir = fsDir = dir;
    try { localStorage.setItem(K_DIR, String(dir)); } catch (e) {}
    // v60：左右翻转时系统方向也跟着切换；失败仍由 CSS ±90° 表现方向。
    requestTopSystemLandscape(dir);
    layoutPlayerFs();
    schedulePlayerFsLayout();
    flashHint(dir > 0 ? '向右横屏' : '向左横屏');
    buzz(12);
  }

  function exitPlayerFs(exitBrowser) {
    // v66：走到这里就代表真正退出（按钮 / 返回键），清掉后台保持意图。
    playerFsWanted = false;
    playerFsBackgroundSuspended = false;
    playerFsNeedsGestureResume = false;
    playerFsResumeBusy = false;
    clearTimeout(playerFsExitCheckTimer);
    playerFsExitCheckTimer = 0;

    // v60：无论是点按钮还是浏览器返回键退出，都通知顶层释放系统方向锁。
    requestTopSystemUnlock();
    const owned = playerFsOwnsBrowserFullscreen;
    playerFsOwnsBrowserFullscreen = false;
    restorePlayerFsRoot();
    if (exitBrowser !== false && owned) {
      try {
        if (document.exitFullscreen && document.fullscreenElement) document.exitFullscreen();
        else if (document.webkitExitFullscreen && document.webkitFullscreenElement) document.webkitExitFullscreen();
      } catch (e) {}
    }
    // v56：退出横屏只恢复竖屏自己保存的那套位置。
    [0, 80, 220, 500, 900].forEach(ms => setTimeout(() => {
      if (playerFsOn) return;
      reattachOverlay();
      restorePortraitHudPositions();
    }, ms));
    setTimeout(() => { playerFsHudNormalPos = null; }, 1000);
  }

  // ===== sandbox iframe 横屏 =====
  // iframe 自己仍不直接调用 screen.orientation.lock()，避免
  // "The window is sandboxed and lacks allow-orientation-lock"。
  // v60 会在 iframe 先进入全屏后，通过 postMessage 请求顶层页面锁系统方向；
  // 顶层失败时继续使用现有 CSS 横屏作为兜底。
  function enterCssLandscape(dir) {
    if (fsOn || cssFsEntering) return;
    fsDir = dir;
    try { localStorage.setItem(K_DIR, String(dir)); } catch (e) {}

    // iOS 沿用原来的 CSS 方案；顶层 CSS 模式也直接进入。
    if (IS_IOS || IS_TOP_FRAME) { enterFs(); return; }

    cssFsEntering = true;
    const el = document.documentElement;
    let p = null;
    try {
      if (document.fullscreenElement || document.webkitFullscreenElement) {
        cssFsOwnsBrowserFullscreen = true;
        p = Promise.resolve();
      } else if (el.requestFullscreen) {
        p = el.requestFullscreen({ navigationUI: 'hide' }).then(() => {
          cssFsOwnsBrowserFullscreen = true;
        });
      } else if (el.webkitRequestFullscreen) {
        p = Promise.resolve(el.webkitRequestFullscreen()).then(() => {
          cssFsOwnsBrowserFullscreen = true;
        });
      } else {
        p = Promise.reject(new Error('fullscreen unavailable'));
      }
    } catch (e) {
      p = Promise.reject(e);
    }

    Promise.resolve(p)
      .catch(() => { cssFsOwnsBrowserFullscreen = false; })
      .then(() => {
        cssFsEntering = false;
        enterFs();
      });
  }

  function exitCssLandscape() {
    cssFsEntering = false;
    if (fsOn) exitFs();
    if (cssFsOwnsBrowserFullscreen) {
      cssFsOwnsBrowserFullscreen = false;
      try {
        if (document.exitFullscreen && document.fullscreenElement) document.exitFullscreen();
        else if (document.webkitExitFullscreen && document.webkitFullscreenElement) document.webkitExitFullscreen();
      } catch (e) {}
    }
  }

  // ===== 安卓：系统级横屏 = 真全屏 + 屏幕方向锁定（不搬 video，不做 CSS 假旋转）=====
  let landscapeOn = false;
  let landscapeDir = 1;   // 1 = 右横屏，-1 = 左横屏
  try { landscapeDir = Number(localStorage.getItem(K_DIR)) || 1; } catch (e) {}

  function lockLandscape(dir) {
    if (!(screen.orientation && screen.orientation.lock)) {
      return Promise.reject(new Error('浏览器不支持方向锁定'));
    }
    return screen.orientation.lock(dir > 0 ? 'landscape-primary' : 'landscape-secondary');
  }

  function enterLandscape(dir) {
    const el = document.documentElement;
    let p;
    if (document.fullscreenElement || document.webkitFullscreenElement) {
      p = Promise.resolve();
    } else if (el.requestFullscreen) {
      // 必须同步调用以保留用户手势上下文
      p = el.requestFullscreen({ navigationUI: 'hide' });
    } else if (el.webkitRequestFullscreen) {
      p = Promise.resolve(el.webkitRequestFullscreen());
    } else {
      p = Promise.reject(new Error('浏览器不支持全屏'));
    }
    Promise.resolve(p)
      .then(() => lockLandscape(dir))
      .then(() => {
        landscapeOn = true; landscapeDir = dir;
        try { localStorage.setItem(K_DIR, String(dir)); } catch (e) {}
        updateFsBtn();
      })
      .catch(e => {
        landscapeOn = false; updateFsBtn();
        flashHint('横屏失败：' + ((e && e.message) || e));
      });
  }

  function flipLandscape(dir) {
    if (dir === landscapeDir) return;
    lockLandscape(dir)
      .then(() => {
        landscapeDir = dir;
        try { localStorage.setItem(K_DIR, String(dir)); } catch (e) {}
      })
      .catch(e => flashHint('翻转失败：' + ((e && e.message) || e)));
  }

  function exitLandscape() {
    try { if (screen.orientation && screen.orientation.unlock) screen.orientation.unlock(); } catch (e) {}
    try {
      if (document.exitFullscreen && document.fullscreenElement) document.exitFullscreen();
      else if (document.webkitExitFullscreen && document.webkitFullscreenElement) document.webkitExitFullscreen();
    } catch (e) {}
    landscapeOn = false;
    updateFsBtn();
  }

  function createFsBtn() {
    if (fsBtn) return;
    fsBtn = document.createElement('div');
    fsBtn.id = 'kb-fs-btn';
    ballStyle(fsBtn, '46%');
    fsBtn.style.fontSize = '17px';
    restorePos(fsBtn, FSPOS_KEY);
    fsHost().appendChild(fsBtn);
    updateFsBtn();
    if (IS_YOUTUBE_TOP_FRAME) {
      // YouTube 顶层网页：倍速球的横屏键只代理到 YouTube 原生全屏键。
      // 不能走 enterLandscape()，那会把 documentElement（含搜索栏）整页全屏。
      bindBall(fsBtn, FSPOS_KEY, {
        swipeOnce: d => { toggleYoutubeNativeFullscreen(d > 0 ? 1 : -1); },
        tap: () => {
          if (!toggleYoutubeNativeFullscreen()) flashHint('先点一下视频，显示 YouTube 控件');
        }
      });
      return;
    }
    if (!USE_CSS_FS) {
      // 安卓顶层页面：原生 Fullscreen + Screen Orientation API。
      bindBall(fsBtn, FSPOS_KEY, {
        swipeOnce: d => {
          const dir = d > 0 ? 1 : -1;
          if (!landscapeOn) enterLandscape(dir);
          else flipLandscape(dir);
        },
        tap: () => {
          if (landscapeOn) exitLandscape();
          else flashHint('左右滑动进入横屏');
        }
      });
      return;
    }

    if (USE_PLAYER_PASSTHROUGH_FS) {
      bindBall(fsBtn, FSPOS_KEY, {
        swipeOnce: d => {
          const dir = d > 0 ? 1 : -1;
          if (!playerFsOn) enterPlayerFs(dir);
          else flipPlayerFs(dir);
        },
        tap: () => {
          if (playerFsOn) exitPlayerFs(true);
          else flashHint('左右滑动进入横屏');
        },
        force: () => exitPlayerFs(true)
      });
      return;
    }

    bindBall(fsBtn, FSPOS_KEY, {
      // iOS 或 iframe：CSS 旋转。iframe 中绝不调用 orientation.lock。
      swipeOnce: d => {
        const dir = d > 0 ? 1 : -1;
        if (!fsOn) {
          enterCssLandscape(dir);
        } else {
          flipDir(dir);
        }
      },
      tap: () => {
        if (fsOn) exitCssLandscape();
        else flashHint('左右滑动进入横屏');
      },
      force: () => {
        forceExitFs();
        if (cssFsOwnsBrowserFullscreen) {
          cssFsOwnsBrowserFullscreen = false;
          try {
            if (document.exitFullscreen && document.fullscreenElement) document.exitFullscreen();
            else if (document.webkitExitFullscreen && document.webkitFullscreenElement) document.webkitExitFullscreen();
          } catch (e) {}
        }
      }
    });
  }

  function applyHidden() {
    // 非主播放器 frame / 广告倒计时阶段不显示控件；倒计时结束后自动恢复。
    const suspended = speedSuspended();
    if (ball)  ball.style.display  = (!frameOwnsUI || uiHidden || suspended) ? 'none' : 'flex';
    if (fsBtn) fsBtn.style.display = (!frameOwnsUI || uiHidden || suspended) ? 'none' : 'flex';
    if (miniBtn) {
      miniBtn.style.display = (frameOwnsUI && !suspended) ? 'flex' : 'none';
      miniBtn.style.background = uiHidden ? 'rgba(40,110,235,0.85)' : 'rgba(0,0,0,0.5)';
      miniBtn.style.opacity    = uiHidden ? '0.5' : '0.42';
      miniBtn.textContent      = uiHidden ? '○' : '●';
    }
    if (hintEl && !frameOwnsUI) hintEl.style.opacity = '0';
  }

  function createMiniBtn() {
    if (miniBtn) return;
    miniBtn = document.createElement('div');
    miniBtn.id = 'kb-mini-btn';
    ballStyle(miniBtn, '39%');
    Object.assign(miniBtn.style, {
      width: MINI_SIZE + 'px', height: MINI_SIZE + 'px',
      fontSize: '9px', boxShadow: 'none',
      background: 'rgba(0,0,0,0.5)', opacity: '0.42'
    });
    restorePos(miniBtn, MINIPOS_KEY);
    fsHost().appendChild(miniBtn);
    applyHidden();
    bindBall(miniBtn, MINIPOS_KEY, {
      tap: () => {
        uiHidden = !uiHidden;
        try { localStorage.setItem(HIDE_KEY, uiHidden ? '1' : '0'); } catch (e) {}
        applyHidden();
      }
    });
  }

  function updateBall() {
    if (!ball) return;
    ball.textContent = fmt(currentSpeed);
    ball.style.background = skipping ? 'rgba(220,80,40,0.85)' : 'rgba(0,0,0,0.62)';
  }

  function updateFsBtn() {
    if (!fsBtn) return;
    const on = IS_YOUTUBE_TOP_FRAME
      ? youtubePlayerIsNativeFullscreen()
      : (USE_PLAYER_PASSTHROUGH_FS ? playerFsOn : (USE_CSS_FS ? fsOn : landscapeOn));
    fsBtn.textContent = on ? '⤡' : '⤢';
    fsBtn.style.background = on ? 'rgba(40,140,90,0.85)' : 'rgba(0,0,0,0.62)';
  }

  // 统一的手势绑定（含 ghost click 防护）
  function bindBall(el, posKey, handlers) {
    let sx = 0, sy = 0, ox = 0, oy = 0;
    let act = false, mode = null, timer = null, forceTimer = null;
    let lastSeekX = 0, lastSeekY = 0, lastTE = 0;
    let stickArmed = false;   // 摇杆是否已拉到触发阈值
    const ghost = () => (Date.now() - lastTE) < 700;
    const pt = e => (e.touches && e.touches[0] ? e.touches[0] : e);

    function down(e) {
      act = true; mode = null;
      if (handlers.horizontalStart) handlers.horizontalStart();
      const p = pt(e);
      sx = p.clientX; sy = p.clientY;
      lastSeekX = p.clientX; lastSeekY = p.clientY;
      const r = el.getBoundingClientRect();
      ox = r.left; oy = r.top;
      el.style.opacity = '1';
      timer = setTimeout(() => {
        if (mode === null) {
          mode = 'drag';
          el.style.transform = rotPrefix(el) + 'scale(1.15)';
          el.style.background = 'rgba(40,110,220,0.85)';
          buzz(18);
        }
      }, LONGPRESS_MS);
      if (handlers.force) {
        clearTimeout(forceTimer);
        forceTimer = setTimeout(() => {
          if (fsOn) { handlers.force(); mode = 'done'; act = false; }
        }, 1300);
      }
    }

    function move(e) {
      if (!act) return;
      const p = pt(e);
      const dx = p.clientX - sx, dy = p.clientY - sy;
      if (mode === null && Math.hypot(dx, dy) > DRAG_THRESHOLD) {
        clearTimeout(timer); clearTimeout(forceTimer);
        mode = 'swipe';
      }
      if (mode === 'swipe') {
        e.preventDefault();
        if (handlers.swipeOnce) {
          // 摇杆效果：跟手偏移 + 橡皮筋阻尼（越拉越沉）
          const md = mapDelta(dx, dy);
          const MAXPULL = 34;
          const pull = Math.max(-1, Math.min(1, md.dx / (SWIPE_MIN * 2)));
          const off = Math.sign(pull) * MAXPULL * (1 - Math.pow(1 - Math.abs(pull), 2));
          const armed = Math.abs(md.dx) >= SWIPE_MIN && Math.abs(md.dx) > Math.abs(md.dy);
          const rot = rotPrefix(el);
          // 沿视觉水平方向推开，同时轻微倾斜，像拨杆被压弯
          const tilt = (off / MAXPULL) * 12;
          el.style.transition = 'none';
          el.style.transform = rot + 'translateX(' + off.toFixed(1) + 'px) ' +
                               'rotate(' + tilt.toFixed(1) + 'deg) ' +
                               'scale(' + (1 + Math.abs(pull) * 0.14).toFixed(3) + ')';
          el.style.background = armed
            ? 'rgba(40,150,235,0.92)'
            : 'rgba(0,0,0,' + (0.62 + Math.abs(pull) * 0.2).toFixed(2) + ')';
          el.style.boxShadow = armed
            ? '0 0 16px rgba(60,160,255,0.75)'
            : '0 2px 10px rgba(0,0,0,0.35)';
          el.textContent = armed ? (md.dx > 0 ? '\u21BB' : '\u21BA') : el.textContent;
          if (armed && !stickArmed) { stickArmed = true; buzz(16); }
          if (!armed && stickArmed) { stickArmed = false; }
          return;
        }
        if (!handlers.horizontal) return;
        const md = mapDelta(dx, dy);
        if (Math.abs(md.dx) > Math.abs(md.dy)) {
          const mm = mapDelta(p.clientX - lastSeekX, p.clientY - lastSeekY);
          if (Math.abs(mm.dx) >= SWIPE_MIN) {
            handlers.horizontal(mm.dx > 0 ? 1 : -1);
            lastSeekX = p.clientX; lastSeekY = p.clientY;
          }
        }
      } else if (mode === 'drag') {
        e.preventDefault();
        el.style.left = Math.max(0, Math.min(window.innerWidth - BALL_SIZE, ox + dx)) + 'px';
        el.style.top = Math.max(0, Math.min(window.innerHeight - BALL_SIZE, oy + dy)) + 'px';
        el.style.right = 'auto'; el.style.bottom = 'auto';
      }
    }

    function up(e) {
      clearTimeout(forceTimer);
      if (!act) return;
      clearTimeout(timer);
      act = false;
      el.style.opacity = '0.72';
      stickArmed = false;
      if (handlers.swipeOnce) {
        // 松手回弹：带一点过冲的弹簧曲线
        el.style.transition = 'transform .34s cubic-bezier(.22,1.4,.4,1), background .2s, box-shadow .2s';
        el.style.transform = el.dataset.kbRot ? rotPrefix(el).trim() : 'scale(1)';
        setTimeout(() => { el.style.transition = ''; }, 360);
      } else {
        el.style.transform = el.dataset.kbRot ? rotPrefix(el).trim() : 'scale(1)';
      }
      el.style.boxShadow = '0 2px 10px rgba(0,0,0,0.35)';

      if (mode === null) {
        handlers.tap && handlers.tap();
      } else if (mode === 'swipe') {
        const p = (e.changedTouches && e.changedTouches[0]) ? e.changedTouches[0] : e;
        const dx = (p.clientX || sx) - sx, dy = (p.clientY || sy) - sy;
        const md = mapDelta(dx, dy);
        if (handlers.swipeOnce &&
            Math.abs(md.dx) > Math.abs(md.dy) && Math.abs(md.dx) >= SWIPE_MIN) {
          handlers.swipeOnce(md.dx > 0 ? 1 : -1);
        } else if (handlers.horizontalOnce &&
            Math.abs(md.dx) > Math.abs(md.dy) && Math.abs(md.dx) >= SWIPE_MIN) {
          // v59：倍速球左右滑作为快捷跳转，一整次手势只执行一次。
          handlers.horizontalOnce(md.dx > 0 ? 1 : -1);
        } else if (handlers.vertical &&
            Math.abs(md.dy) > Math.abs(md.dx) && Math.abs(md.dy) >= SWIPE_MIN) {
          handlers.vertical(md.dy < 0 ? 1 : -1);
        }
      } else if (mode === 'drag') {
        const r = el.getBoundingClientRect();
        if (playerFsOn) {
          // v55：全屏里用户手动拖到哪里，那里就成为新的“锁定位置”；不会过几百毫秒又被旧逻辑搬回去。
          if (!playerFsHudLock) capturePlayerFsHudLock();
          const i = el === ball ? 0 : (el === fsBtn ? 1 : 2);
          if (playerFsHudLock && playerFsHudLock[i]) {
            playerFsHudLock[i] = { x: r.left, y: r.top };
            saveLandscapeHudPosition(el, playerFsHudLock[i]);
          }
          applyPlayerFsHudLock();
        } else if (nativeFsHudActive) {
          // YouTube 顶层原生全屏：只写独立横屏坐标，竖屏 POS_KEY 保持原样。
          if (!nativeFsHudReady) settleNativeFsHudLock();
          const i = el === ball ? 0 : (el === fsBtn ? 1 : 2);
          if (nativeFsHudLock && nativeFsHudLock[i]) {
            nativeFsHudLock[i] = { x: r.left, y: r.top };
            saveNativeFsHudPosition(el, nativeFsHudLock[i]);
          }
          applyNativeFsHudLock();
        } else if (!fsOn) {
          localStorage.setItem(posKey, JSON.stringify({ x: r.left, y: r.top }));
        }
      }
      updateBall(); updateFsBtn();
      if (handlers.horizontalEnd) handlers.horizontalEnd();
      mode = null;
    }

    el.addEventListener('touchstart', down, { passive: true });
    el.addEventListener('touchmove', move, { passive: false });
    el.addEventListener('touchend', e => {
      lastTE = Date.now();
      if (e.cancelable) e.preventDefault();
      up(e);
    }, { passive: false });
    el.addEventListener('touchcancel', e => { lastTE = Date.now(); up(e); });
    el.addEventListener('mousedown', e => { if (!ghost()) down(e); });
    document.addEventListener('mousemove', e => { if (!ghost()) move(e); });
    document.addEventListener('mouseup', e => { if (!ghost()) up(e); });
    el.addEventListener('click', e => {
      if (ghost()) { e.preventDefault(); e.stopPropagation(); }
    }, true);
    el.addEventListener('wheel', e => {
      e.preventDefault();
      handlers.vertical && handlers.vertical(e.deltaY < 0 ? 1 : -1);
    }, { passive: false });
  }

  // ==================== 提示 ====================
  let hintTimer = null;
  function flashHint(text) {
    if (!hintEl) {
      hintEl = document.createElement('div');
      Object.assign(hintEl.style, {
        position: 'fixed', left: '50%', top: '50%',
        transform: 'translate(-50%,-50%)', padding: '12px 22px',
        borderRadius: '12px', background: 'rgba(0,0,0,0.75)', color: '#fff',
        font: '700 22px/1 -apple-system,system-ui,sans-serif',
        zIndex: '2147483647', pointerEvents: 'none', opacity: '0',
        transition: 'opacity .15s', whiteSpace: 'nowrap'
      });
      fsHost().appendChild(hintEl);
    }
    hintEl.textContent = text;
    // 横屏时提示也要转，不然文字是侧躺的
    hintEl.style.transform = 'translate(-50%,-50%)' + (fsRotate ? ' rotate(' + (fsDir > 0 ? 90 : -90) + 'deg)' : '');
    hintEl.style.opacity = '1';
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => { hintEl.style.opacity = '0'; }, 600);
  }

  // ==================== 启动 ====================
  window.addEventListener('resize', () => { if (fsOn) scheduleLayout(); });
  window.addEventListener('orientationchange', () => { if (fsOn) scheduleLayout(); });
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', () => { if (fsOn) scheduleLayout(); });
  }

  function boot() {
    if (!frameOwnsUI) { applyHidden(); return; }
    if (speedSuspended()) { applyHidden(); return; }
    if (document.querySelector('video')) {
      createBall(); createFsBtn(); createMiniBtn(); applySpeed(); applyHidden();
    }
  }

  const mo = new MutationObserver(muts => {
    // OMOFun 等播放器开始运行后 DOM 会高频变化；安全模式下不跟着每次 mutation 扫描，
    // 只靠下面的低频定时器解锁/维护，避免主线程触摸卡顿。
    if (isPrerollSensitiveSite()) return;
    const relevant = muts.some(m => {
      const t = m.target;
      if (t === ball || t === fsBtn || t === miniBtn || t === hintEl || t === screenSeekHintEl) return false;
      if (t && (t.id === 'kb-fs-layer' || t.id === 'kb-fs-ctrl')) return false;
      if (t && t.closest && t.closest('#kb-fs-ctrl')) return false;
      return true;
    });
    if (relevant) boot();
  });
  // ============ 全屏重挂载（安卓真全屏 Fullscreen API） ============
  function fsHost() {
    return document.fullscreenElement || document.webkitFullscreenElement ||
           document.mozFullScreenElement || document.msFullscreenElement ||
           document.documentElement;
  }
  function reattachOverlay() {
    const host = fsHost();
    [ball, fsBtn, miniBtn, hintEl].forEach(el => {
      if (!el) return;
      let keep = null;
      if (el.id !== 'kb-hint' && el.isConnected) {
        const r = el.getBoundingClientRect();
        keep = { x: r.left, y: r.top };
      }
      if (el.parentNode !== host) {
        try { host.appendChild(el); } catch (e) {}
      }
      if (el.id !== 'kb-hint') {
        el.style.position = 'fixed';
        el.style.zIndex = '2147483647';
        if (keep) {
          el.style.left = keep.x + 'px';
          el.style.top = keep.y + 'px';
          el.style.right = 'auto';
          el.style.bottom = 'auto';
        }
      }
    });
    if (playerFsOn) applyPlayerFsHudLock();
    else if (nativeFsHudActive) {
      if (nativeFsHudReady) applyNativeFsHudLock();
      else {
        // 等待横屏稳定的几百毫秒内仅做临时可见性保护，不保存也不锁定。
        clampToViewport(ball); clampToViewport(fsBtn); clampToViewport(miniBtn);
      }
    }
  }
  // 视口尺寸变化（横竖屏切换）后，把悬浮元素收回可视范围，防止被甩出屏幕
  //
  // 【v74 修复「向右拖会漂 / 漂到一定程度跑到上面去」】
  // v73 的错误：拿「当前内联 left/top」（可能是另一个方向的坐标）直接硬 clamp。
  //   竖屏 innerWidth=360 → maxL=314；横屏存下的 left=620 一切回竖屏就被夹成 314，
  //   视觉上按钮突然贴到最右边。top 同理，横屏 innerHeight=360 → maxT=314，
  //   竖屏拖到 top=400 的按钮切横屏后被夹成 314，就是「跑到上面去」。
  //   而 resize 在一次旋转里会连续触发十几次，于是来回跳、看起来像在漂。
  //
  // 正确做法：
  //   · 记住上一次的视口尺寸（lastVW/lastVH，已有）；
  //   · 视口真的变了 → 用「中心点比例」把位置迁移到新视口，而不是硬夹；
  //   · 视口没变 → 只做纯边界保护（此时坐标本来就是对的，不会误伤）。
  function clampToViewport(el) {
    if (!el || !el.isConnected) return;
    const r = el.getBoundingClientRect();
    const w = r.width  || BALL_SIZE;
    const h = r.height || BALL_SIZE;

    const vw = window.innerWidth  || 1;
    const vh = window.innerHeight || 1;
    const maxL = Math.max(0, vw - w - 2);
    const maxT = Math.max(0, vh - h - 2);

    let l = parseFloat(el.style.left);
    let t = parseFloat(el.style.top);
    if (!isFinite(l)) l = r.left;
    if (!isFinite(t)) t = r.top;

    // 视口是否真的换了个方向（阈值 8px，过滤地址栏伸缩这类小抖动）
    const resized = lastVW && lastVH &&
                    (Math.abs(vw - lastVW) > 8 || Math.abs(vh - lastVH) > 8);

    if (resized) {
      // 用中心点比例迁移，避免「横屏像素直接进竖屏」导致的越界与跳边
      const rx = (l + w / 2) / (lastVW || vw);
      const ry = (t + h / 2) / (lastVH || vh);
      const nl = rx * vw - w / 2;
      const nt = ry * vh - h / 2;
      el.style.left = Math.min(Math.max(nl, 0), maxL) + 'px';
      el.style.top  = Math.min(Math.max(nt, 0), maxT) + 'px';
    } else {
      // 视口没变，只是常规边界保护
      el.style.left = Math.min(Math.max(l, 0), maxL) + 'px';
      el.style.top  = Math.min(Math.max(t, 0), maxT) + 'px';
    }

    el.style.right = 'auto';
    el.style.bottom = 'auto';
  }
  // 视口尺寸变化时按「中心点比例」迁移位置：竖屏中间 -> 横屏中间
  let lastVW = window.innerWidth, lastVH = window.innerHeight;
  function rescaleToViewport(el) {
    if (!el || !el.isConnected) return;
    const r = el.getBoundingClientRect();
    const w = r.width  || BALL_SIZE;
    const h = r.height || BALL_SIZE;
    let l = parseFloat(el.style.left);
    let t = parseFloat(el.style.top);
    if (!isFinite(l)) l = r.left;
    if (!isFinite(t)) t = r.top;
    // 旧视口里的中心点比例
    const rx = (l + w / 2) / (lastVW || window.innerWidth  || 1);
    const ry = (t + h / 2) / (lastVH || window.innerHeight || 1);
    const maxL = Math.max(0, window.innerWidth  - w - 2);
    const maxT = Math.max(0, window.innerHeight - h - 2);
    el.style.left = Math.min(Math.max(rx * window.innerWidth  - w / 2, 0), maxL) + 'px';
    el.style.top  = Math.min(Math.max(ry * window.innerHeight - h / 2, 0), maxT) + 'px';
    el.style.right = 'auto';
    el.style.bottom = 'auto';
  }
  function clampAll() {
    applyHidden();
    const vw = window.innerWidth, vh = window.innerHeight;
    if (playerFsOn) {
      // v55：每次异步 resize / fullscreenchange / 定时维护都重新“钉”回锁定位置，
      // 防止浏览器全屏宿主变化或旧样式把按钮偷偷搬走。
      applyPlayerFsHudLock();
      lastVW = vw; lastVH = vh;
      return;
    }
    if (nativeFsHudActive) {
      applyNativeFsHudLock();
      lastVW = vw; lastVH = vh;
      return;
    }
    // v56：竖屏位置也不再随 resize 按比例迁移，只做越界保护。
    clampToViewport(ball); clampToViewport(fsBtn); clampToViewport(miniBtn);
    lastVW = vw; lastVH = vh;
  }

  function requestPlayerFsBrowserFullscreenResume(fromGesture) {
    if (!playerFsWanted || !playerFsOn || document.hidden) return Promise.resolve(false);
    if (currentFullscreenEl()) {
      playerFsNeedsGestureResume = false;
      playerFsBackgroundSuspended = false;
      requestTopSystemLandscape(playerFsDir);
      schedulePlayerFsLayout();
      return Promise.resolve(true);
    }
    if (playerFsResumeBusy) return Promise.resolve(false);

    const target = document.documentElement;
    let p;
    try {
      if (target.requestFullscreen) p = target.requestFullscreen({ navigationUI: 'hide' });
      else if (target.webkitRequestFullscreen) p = Promise.resolve(target.webkitRequestFullscreen());
      else return Promise.resolve(false);
    } catch (e) {
      p = Promise.reject(e);
    }

    playerFsResumeBusy = true;
    return Promise.resolve(p)
      .then(() => {
        playerFsResumeBusy = false;
        if (!playerFsWanted || !playerFsOn) return false;
        playerFsOwnsBrowserFullscreen = true;
        playerFsHost = currentFullscreenEl() || target;
        playerFsNeedsGestureResume = false;
        playerFsBackgroundSuspended = false;
        requestTopSystemLandscape(playerFsDir);
        reattachOverlay();
        applyPlayerFsHudLock();
        layoutPlayerFs();
        schedulePlayerFsLayout();
        return true;
      })
      .catch(() => {
        playerFsResumeBusy = false;
        if (!playerFsWanted || !playerFsOn) return false;

        // Edge/Chromium 可能禁止 visibilitychange 中无用户激活地重新 requestFullscreen。
        // 横屏意图和播放器布局继续保留，并在用户回来后的第一次触摸中重试。
        playerFsNeedsGestureResume = true;
        requestTopSystemLandscape(playerFsDir);
        layoutPlayerFs();
        schedulePlayerFsLayout();
        return false;
      });
  }

  function resumePlayerFsAfterBackground() {
    if (!playerFsWanted || !playerFsOn || document.hidden) return;
    clearTimeout(playerFsExitCheckTimer);
    playerFsExitCheckTimer = 0;

    // 给 Android/Edge 一点时间恢复 viewport，再尝试补回 fullscreen + orientation lock。
    [40, 220, 650].forEach((ms, i) => setTimeout(() => {
      if (!playerFsWanted || !playerFsOn || document.hidden) return;
      if (currentFullscreenEl()) {
        playerFsBackgroundSuspended = false;
        playerFsNeedsGestureResume = false;
        requestTopSystemLandscape(playerFsDir);
        reattachOverlay();
        applyPlayerFsHudLock();
        layoutPlayerFs();
        schedulePlayerFsLayout();
      } else if (i === 0) {
        requestPlayerFsBrowserFullscreenResume(false);
      } else {
        requestTopSystemLandscape(playerFsDir);
        layoutPlayerFs();
        schedulePlayerFsLayout();
      }
    }, ms));
  }

  // v66：切后台不等于退出全屏。
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      playerFsLastHiddenAt = Date.now();
      if (playerFsWanted && playerFsOn) playerFsBackgroundSuspended = true;
      if (IS_YOUTUBE_TOP_FRAME && youtubeNativeFsWanted) {
        youtubeNativeFsBackgroundSuspended = true;
        rememberYoutubeNativeFsSession();
      }
      return;
    }
    resumeYoutubeNativeLandscapeLock();
    if (playerFsWanted && playerFsOn) resumePlayerFsAfterBackground();
  }, true);

  window.addEventListener('pagehide', () => {
    playerFsLastHiddenAt = Date.now();
    if (playerFsWanted && playerFsOn) playerFsBackgroundSuspended = true;
    if (IS_YOUTUBE_TOP_FRAME && youtubeNativeFsWanted) {
      youtubeNativeFsBackgroundSuspended = true;
      rememberYoutubeNativeFsSession();
    }
  }, true);

  window.addEventListener('pageshow', () => {
    resumeYoutubeNativeLandscapeLock();
    if (playerFsWanted && playerFsOn) resumePlayerFsAfterBackground();
  }, true);

  window.addEventListener('focus', () => {
    resumeYoutubeNativeLandscapeLock();
    if (playerFsWanted && playerFsOn && playerFsBackgroundSuspended) {
      resumePlayerFsAfterBackground();
    }
  }, true);

  // 如果浏览器拒绝“回来即自动全屏”，利用回来后的第一次触摸所带的用户激活补回。
  // 不拦截这次触摸，也不改变原有播放器操作。
  window.addEventListener('touchstart', () => {
    if (IS_YOUTUBE_TOP_FRAME && youtubeNativeFsNeedsGestureResume &&
        youtubeNativeFsWanted && !document.hidden && !youtubePlayerIsNativeFullscreen()) {
      // 不阻断原触摸。只借 Android 给这次触摸的用户激活，重新点 YouTube 原生全屏键。
      youtubeNativeFsNeedsGestureResume = false;
      toggleYoutubeNativeFullscreen(youtubeNativeFsDir);
      return;
    }
    if (!playerFsNeedsGestureResume || !playerFsWanted || !playerFsOn || document.hidden) return;
    requestPlayerFsBrowserFullscreenResume(true);
  }, { capture: true, passive: true });

  ['fullscreenchange','webkitfullscreenchange','mozfullscreenchange','MSFullscreenChange']
    .forEach(ev => document.addEventListener(ev, () => {
      syncYoutubeNativeLandscapeLock();
      if (!USE_CSS_FS && landscapeOn &&
          !document.fullscreenElement && !document.webkitFullscreenElement) {
        try { if (screen.orientation && screen.orientation.unlock) screen.orientation.unlock(); } catch (e) {}
        landscapeOn = false;
        updateFsBtn();
      }
      // v66：fullscreenElement 消失不一定是用户返回。
      // Android 切到别的 App 时 Edge 也可能临时发 fullscreenchange。
      // 延迟一点再看页面是否已经 hidden：hidden = 后台挂起，保留横屏意图；
      // 仍然 visible = 用户真的按返回退出全屏。
      if (USE_PLAYER_PASSTHROUGH_FS && playerFsOn && !currentFullscreenEl()) {
        clearTimeout(playerFsExitCheckTimer);
        playerFsExitCheckTimer = setTimeout(() => {
          playerFsExitCheckTimer = 0;
          if (!playerFsOn || currentFullscreenEl()) return;

          const backgroundLike =
            document.hidden ||
            playerFsBackgroundSuspended ||
            (Date.now() - playerFsLastHiddenAt < 900);

          if (backgroundLike && playerFsWanted) {
            playerFsBackgroundSuspended = true;
            playerFsNeedsGestureResume = true;
            // 关键：不 restorePlayerFsRoot、不 requestTopSystemUnlock。
            // 这样回来时还能恢复同一个横屏会话。
            return;
          }

          // 页面仍在前台，视为真正的返回键退出。
          playerFsOwnsBrowserFullscreen = false;
          exitPlayerFs(false);
        }, 260);
      }
      // 旧 CSS 模式仅给 iOS 使用；Android iframe 已改走播放器根节点旋转。
      if (!USE_PLAYER_PASSTHROUGH_FS && USE_CSS_FS && cssFsOwnsBrowserFullscreen &&
          !document.fullscreenElement && !document.webkitFullscreenElement) {
        cssFsOwnsBrowserFullscreen = false;
        if (fsOn) exitFs();
      }
      if (USE_PLAYER_PASSTHROUGH_FS && playerFsWanted && playerFsOn && currentFullscreenEl()) {
        playerFsBackgroundSuspended = false;
        playerFsNeedsGestureResume = false;
        playerFsOwnsBrowserFullscreen = true;
        playerFsHost = currentFullscreenEl();
        requestTopSystemLandscape(playerFsDir);
        schedulePlayerFsLayout();
      }
      syncNativeFsHudLock();
      setTimeout(reattachOverlay, 0);
      setTimeout(() => { reattachOverlay(); clampAll(); }, 250);
      setTimeout(clampAll, 600);
    }, true));

  // 【v74】旋转时 resize 会连续触发十几次（实测一次旋转 20+ 次）。
  // 每次都 clampAll 会让按钮在「横屏坐标 / 竖屏坐标」之间来回夹，看着就是在漂。
  // 改成防抖：等视口稳定 260ms 后才执行一次。
  let resizeClampTimer = 0;
  window.addEventListener('resize', () => {
    if (playerFsOn) schedulePlayerFsLayout();
    clearTimeout(resizeClampTimer);
    resizeClampTimer = setTimeout(clampAll, 260);
  });
  window.addEventListener('orientationchange', () => {
    if (playerFsOn) schedulePlayerFsLayout();
    syncYoutubeNativeLandscapeLock();
    clearTimeout(resizeClampTimer);
    resizeClampTimer = setTimeout(clampAll, 350);
  });

  installNativeSeekFix();
  installScreenSeekFix();
  mo.observe(document.documentElement, { childList: true, subtree: true });

  // 每个 frame 定期上报自己有没有主视频；顶层负责裁决唯一的 UI 所有者。
  refreshFrameClaim();
  setInterval(refreshFrameClaim, 1200);
  // 【v74 修复】原来这里每 1.2 秒无条件 clampAll()，
  // 而 clampAll → clampToViewport 会按当前视口硬夹 left/top。
  // 结果：用户拖到哪里，1.2 秒内必被夹一次；横竖屏切换时更是每秒被夹好几下，
  // 表现为「越拖越漂 / 漂到一定程度被甩到边上」。
  // 现在维护只做「元素还在不在、要不要重新挂载」，不再碰位置。
  setInterval(() => {
    boot(); reattachOverlay();
    // 安全模式下用户选择了非 1× 后，用低频轻量兜底维持倍速；不挂高频事件监听。
    if (isPrerollSensitiveSite() && sensitiveUnlocked && frameOwnsUI && (skipping || currentSpeed !== 1)) {
      applySpeed();
    }
  }, 1200);
  boot();
  if (IS_YOUTUBE_TOP_FRAME) setTimeout(resumeYoutubeNativeLandscapeLock, 0);
})();
