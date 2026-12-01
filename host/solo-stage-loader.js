/* =============================================================================
 * 「为她而唱」独唱舞台 · 宿主加载器（T3-B）
 *
 * 宿主只加载这一个 <script>。收到 bridge.js 派发的 neko-solo-stage 事件后：
 *   1) 从 show_url GET 编排（show.json）
 *   2) 从 stage_base GET 舞台运行时（skins/stage-scenes/stage-lyrics/stage-runtime + CSS + fonts.json）
 *   3) 用 window.__nekoMusicLips 作为真实时钟、宿主已有的 Live2D 模型作为人物，
 *      只写模型变换与参数，不新建/替换模型
 *   4) 退出（neko-solo-stage-end / Esc / ✕）时 NekoStage.stop() 还原参数、把
 *      #live2d-container 放回原位、移除舞台 DOM
 *
 * 舞台资源拉取失败时退回现有 solo-stage.js 行为（动态补 3 个 canvas 并加载旧脚本）。
 * 不刷新页面、不导航、不改宿主模型实例。
 *
 * 诊断接口：window.__NEKO_SOLO_STAGE_LOADER__（只读 state + stop）
 * ========================================================================== */
(function (global) {
  'use strict';
  if (global.__NEKO_SOLO_STAGE_LOADER__) { return; }

  var STAGE_BUILD = '20261202snap';
  var state = {
    version: 't3b-1',
    active: false,
    legacy: false,
    showUrl: '',
    stageBase: '',
    loaded: [],
    fonts: null,
    model: false,
    containerMoved: false,
    startedAt: 0,
    lastError: '',
    lastStop: '',
    events: 0,
    starts: 0,
    ends: 0
  };

  var rootEl = null;
  var styleEl = null;
  var exitEl = null;
  var stageCssEls = [];
  var savedContainer = null;
  var starting = false;
  var startGen = 0;
  var keyHandler = null;

  function log() {
    try {
      var a = Array.prototype.slice.call(arguments);
      a.unshift('[solo-loader]');
      console.log.apply(console, a);
    } catch (e) { /* ignore */ }
  }
  function errText(e) { return String((e && (e.stack || e.message)) || e || 'unknown'); }

  /* ------------------------------ 样式 / 退出按钮 ------------------------------ */
  function ensureStyle() {
    if (styleEl) { return; }
    var st = document.createElement('style');
    st.id = 'neko-solo-loader-style';
    st.textContent = [
      '#neko-solo-stage-root{position:fixed;inset:0;width:100%;height:100%;',
      'pointer-events:none;z-index:12000;overflow:hidden;}',
      '#neko-solo-stage-root .ns-root{position:absolute;inset:0;}',
      '#neko-solo-stage-root #live2d-container{position:absolute!important;',
      'inset:0!important;right:auto!important;bottom:auto!important;',
      'width:100%!important;height:100%!important;z-index:4!important;',
      'visibility:visible!important;opacity:1!important;transform:none!important;',
      'transition:none!important;}',
      'body.neko-solo-stage #chat-container,',
      'body.neko-solo-stage #status-toast,',
      'body.neko-solo-stage #subtitle-display,',
      'body.neko-solo-stage #react-chat-window-overlay,',
      'body.neko-solo-stage #chat-avatar-preview-popup,',
      'body.neko-solo-stage .home-avatar-floating-guide-player,',
      'body.neko-solo-stage [id$="-floating-buttons"],',
      'body.neko-solo-stage #agent-task-hud,',
      'body.neko-solo-stage [id$="-return-button-container"],',
      'body.neko-solo-stage [id$="-lock-icon"]{display:none!important;}'
    ].join('');
    document.head.appendChild(st);
    styleEl = st;
  }

  function ensureExit() {
    if (exitEl) { return; }
    var b = document.createElement('div');
    b.id = 'neko-solo-exit';
    b.textContent = '✕';
    b.title = '退出独唱舞台 (Esc)';
    b.style.cssText = [
      'position:fixed;right:18px;top:18px;width:38px;height:38px;',
      'border-radius:50%;display:flex;align-items:center;justify-content:center;',
      'font:600 17px/1 system-ui,sans-serif;color:#fff;cursor:pointer;',
      'background:rgba(18,18,22,.55);backdrop-filter:blur(6px);',
      'border:1px solid rgba(255,255,255,.18);pointer-events:auto;',
      'z-index:2147483000;user-select:none;'
    ].join('');
    b.addEventListener('click', function (ev) {
      ev.stopPropagation();
      stopStage('exit-button');
      try { global.dispatchEvent(new CustomEvent('neko-solo-stage-end')); } catch (e) { }
    });
    document.body.appendChild(b);
    exitEl = b;
  }

  /* ------------------------------ 资源加载 ------------------------------ */
  function loadCss(href, id) {
    var old = id && document.getElementById(id);
    if (old) { return Promise.resolve(true); }
    return new Promise(function (res) {
      var l = document.createElement('link');
      l.rel = 'stylesheet';
      l.href = href;
      if (id) { l.id = id; }
      l.onload = function () { res(true); };
      l.onerror = function () { res(false); };
      document.head.appendChild(l);
      stageCssEls.push(l);
    });
  }

  function loadScriptOnce(url) {
    if (document.querySelector('script[data-solo-loader-src="' + url + '"]')) { return Promise.resolve(true); }
    return new Promise(function (res) {
      var s = document.createElement('script');
      s.src = url;
      s.async = false;
      s.setAttribute('data-solo-loader-src', url);
      s.onload = function () { res(true); };
      s.onerror = function () { res(false); };
      document.head.appendChild(s);
    });
  }

  function fetchJson(url, ms) {
    var c = new AbortController();
    var timer = setTimeout(function () { c.abort(); }, ms || 15000);
    return fetch(url, { cache: 'no-store', signal: c.signal })
      .then(function (r) {
        if (!r.ok) { throw new Error('HTTP ' + r.status + ' ' + url); }
        return r.json();
      })
      .finally(function () { clearTimeout(timer); });
  }

  async function ensureStageLib(base) {
    var v = '?v=' + STAGE_BUILD;
    var cssOk = await loadCss(base + 'stage.css' + v, 'neko-solo-css');
    var skinCssOk = await loadCss(base + 'skins/skins.css' + v, 'neko-solo-skins-css');
    var files = [
      ['skins/skins.js', 'NekoStageSkins'],
      ['stage-scenes.js', 'NekoStageScenes'],
      ['stage-scenes-rich.js', 'NekoStageScenes'],
      ['stage-scenes-more.js', 'NekoStageScenes'],
      ['stage-scenes-pack2.js', 'NekoStageScenes'],
      ['stage-lines.js', 'NekoStageLines'],
      ['stage-director.js', 'NekoStageDirector'],
      ['stage-learned.js', 'NekoStageLearned'],
      ['stage-templates.js', 'NekoStageTemplates'],
      ['stage-art.js', 'NekoStageArt'],
      ['stage-frames.js', 'NekoStageFrames'],
      ['stage-stinger.js', 'NekoStageStinger'],
      ['stage-look.js', 'NekoStageLook'],
      ['stage-planner.js', 'NekoStagePlanner'],
      ['stage-lyrics.js', 'NekoStageLyrics'],
      // 第六十三轮：多模型适配——转换器（vtube.json）+ 尺子 + 自适应校正
      ['vts_map.js', 'NekoVtsMap'],
      ['ruler.js', 'NekoRuler'],
      ['calib.js', 'NekoCalib'],
      ['model_fit.js', 'NekoModelFit'],
      ['stage-runtime.js', 'NekoStage']
    ];
    // 第四十五轮：开源 pixi-filters（人物 GPU 滤镜）。按宿主 PIXI 大版本挑：7 → v5，6 → v4；加载失败不影响演出
    try {
      var pv = String((global.PIXI && global.PIXI.VERSION) || '');
      var pf = pv.charAt(0) === '7' ? 'vendor/pixi-filters.v5.js' : pv.charAt(0) === '6' ? 'vendor/pixi-filters.v4.js' : '';
      if (pf && !(global.PIXI.filters && global.PIXI.filters.AdjustmentFilter)) { state.pixiFilters = (await loadScriptOnce(base + pf + v)) ? pf : 'fail'; }
    } catch (e) { state.pixiFilters = 'err'; }
    // 第五十二轮：Rough.js（MIT）手绘笔触，分镜层用；加载失败不影响演出
    try { if (!global.rough) { state.rough = (await loadScriptOnce(base + 'vendor/rough.js' + v)) ? 'ok' : 'fail'; } } catch (e) { state.rough = 'err'; }
    for (var i = 0; i < files.length; i++) {
      var url = base + files[i][0] + v;
      var ok = await loadScriptOnce(url);
      if (!ok) { throw new Error('script load failed: ' + url); }
      state.loaded.push(files[i][0]);
      if (!global[files[i][1]]) { throw new Error('global missing: ' + files[i][1]); }
    }
    if (!cssOk || !skinCssOk) { throw new Error('css load failed (stage/skins)'); }
    // 第四十轮：素材库学来的图案（没有也不影响演出）
    try {
      var lf = await fetchJson(base + 'learned_effects.json' + v, 5000);
      var n = global.NekoStageLearned ? global.NekoStageLearned.register((lf && lf.learned) || []) : 0;
      state.learned = n;
      state.templates = global.NekoStageTemplates ? global.NekoStageTemplates.register((lf && lf.templates) || []) : 0;
      global.NekoStageFramesEvolved = (lf && lf.frames) || [];
      state.frames = global.NekoStageFramesEvolved.length;
      global.NekoStageTags = (lf && lf.tags) || {};
    } catch (e) { state.learned = 0; }
    global.__NEKO_STAGE_BASE = base;
  }

  /* ------------------------------ 模型 / 时钟 ------------------------------ */
  function getModel() {
    var mgr = global.live2dManager;
    if (mgr && typeof mgr.getCurrentModel === 'function') {
      var m = mgr.getCurrentModel();
      if (m) { return m; }
    }
    if (global.LanLan1) { return global.LanLan1.live2dModel || global.LanLan1.currentModel || null; }
    return null;
  }

  function clockNow() {
    var lp = global.__nekoMusicLips;
    return lp ? (Number(lp.t) || 0) : 0;
  }

  function moveModelContainer() {
    var cont = document.getElementById('live2d-container');
    if (!cont || !rootEl) { return false; }
    var world = rootEl.querySelector('.ns-world');
    var front = rootEl.querySelector('.ns-lyfront');
    if (!world) { return false; }
    savedContainer = {
      el: cont,
      parent: cont.parentNode,
      next: cont.nextSibling,
      style: cont.getAttribute('style')
    };
    var cv = document.getElementById('live2d-canvas');
    savedContainer.canvas = cv ? { el: cv, style: cv.getAttribute('style') } : null;
    world.insertBefore(cont, front || null);
    if (cv) {
      // 重启后宿主可能处于「请她离开」状态（canvas visibility:hidden）；演出期间强制可见，退出时还原原值
      // 「请她离开」写的是 visibility:hidden !important（还带 opacity:0），普通赋值盖不掉——
      // 2026-12-01 实测：离开态下开唱，舞台在演、人物整场看不见（看起来像嘴不动）
      cv.style.setProperty('visibility', 'visible', 'important');
      cv.style.setProperty('opacity', '1', 'important');
    }
    cont.style.position = 'absolute';
    cont.style.inset = '0';
    cont.style.right = 'auto';
    cont.style.bottom = 'auto';
    cont.style.width = '100%';
    cont.style.height = '100%';
    cont.style.zIndex = '4';
    cont.style.setProperty('visibility', 'visible', 'important');
    cont.style.setProperty('opacity', '1', 'important');
    cont.style.transform = 'none';
    cont.style.transition = 'none';
    state.containerMoved = true;
    return true;
  }

  function restoreModelContainer() {
    var sv = savedContainer;
    savedContainer = null;
    state.containerMoved = false;
    if (!sv || !sv.el) { return; }
    try {
      if (sv.canvas && sv.canvas.el) {
        if (sv.canvas.style === null) { sv.canvas.el.removeAttribute('style'); }
        else { sv.canvas.el.setAttribute('style', sv.canvas.style); }
      }
      if (sv.style === null) { sv.el.removeAttribute('style'); } else { sv.el.setAttribute('style', sv.style); }
      if (sv.parent) {
        if (sv.next && sv.next.parentNode === sv.parent) { sv.parent.insertBefore(sv.el, sv.next); }
        else { sv.parent.appendChild(sv.el); }
      }
    } catch (e) { log('restore container failed', errText(e)); }
  }

  /* ------------------------------ 退出 ------------------------------ */
  function stopStage(reason) {
    // 舞台一收（✕ / Esc / 唱完 / 出错）就放开对话；清唱模式（✕ 后歌还在唱）也可以说话
    try { if (typeof setHold === 'function') setHold(false); } catch (e) { }
    if (!state.active && !starting) { return; }
    startGen += 1;          // 作废正在进行的 startStage，避免收场后又被异步启动拉回来
    starting = false;
    try {
      if (global.NekoStage) { global.NekoStage.stop(); }
    } catch (e) { log('NekoStage.stop failed', errText(e)); }
    restoreModelContainer();
    if (rootEl && rootEl.parentNode) { rootEl.parentNode.removeChild(rootEl); }
    rootEl = null;
    if (exitEl && exitEl.parentNode) { exitEl.parentNode.removeChild(exitEl); }
    exitEl = null;
    try { document.body.classList.remove('neko-solo-stage'); } catch (e) { }
    if (keyHandler) { document.removeEventListener('keydown', keyHandler, true); keyHandler = null; }
    state.active = false;
    state.lastStop = reason || 'stop';
    state.ends += 1;
    log('stop', state.lastStop);
  }

  /* ------------------------------ 旧舞台回退 ------------------------------ */
  function fallbackLegacy(detail, why) {
    if (state.legacy) { return; }
    state.legacy = true;
    state.legacyUrl = String(detail && detail.show_url || '');
    state.lastError = 'fallback: ' + why;
    log('fallback to legacy solo-stage:', why);
    stopStage('fallback');
    ['solo-bg-a', 'solo-bg-b', 'solo-fx'].forEach(function (id, i) {
      if (document.getElementById(id)) { return; }
      var c = document.createElement('canvas');
      c.id = id;
      c.className = 'neko-solo-layer';
      c.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;pointer-events:none;display:none;z-index:' + (i === 2 ? 2 : 1) + ';';
      document.body.appendChild(c);
    });
    Promise.all([
      loadScriptOnce('/static/libs/GlslCanvas.min.js'),
      loadScriptOnce('/static/live2d/solo-stage.glsl.js'),
      loadScriptOnce('/static/live2d/solo-stage.js')
    ]).then(function () {
      setTimeout(function () {
        try {
          global.dispatchEvent(new CustomEvent('neko-solo-stage', { detail: detail || {} }));
        } catch (e) { log('legacy re-dispatch failed', errText(e)); }
      }, 60);
    });
  }

  /* ------------------------------ 启动 ------------------------------ */
  async function startStage(detail) {
    var showUrl = String(detail && detail.show_url || '');
    var base = String(detail && detail.stage_base || '');
    if (!showUrl || !base) {
      fallbackLegacy(detail, 'missing show_url/stage_base');
      return;
    }
    if (state.active && state.showUrl === showUrl) { return; }
    if (state.active) { stopStage('switch-song'); }
    if (starting) { return; }
    starting = true;
    var gen = ++startGen;
    state.lastError = '';
    state.showUrl = showUrl;
    state.stageBase = base;
    try {
      // 新歌第一次唱时编排还在后台生成：本地模型读歌词要 50 s+（实测 54 s），以前只等 40 s 就退旧舞台 → 黑屏只剩人物。
      // 第四十七轮：最多等 3 分钟（36 次 × 5 s）
      var show = null, lastErr = null;
      for (var attempt = 0; attempt < 36; attempt++) {
        try { show = await fetchJson(showUrl, 15000); break; } catch (e1) {
          lastErr = e1;
          if (!/HTTP 404/.test(errText(e1)) || gen !== startGen) { throw e1; }
          await new Promise(function (r) { setTimeout(r, 5000); });
          if (gen !== startGen) { return; }
        }
      }
      if (!show) { throw lastErr || new Error('show.json missing'); }
      if (gen !== startGen) { return; }
      if (!show || !show.duration) { throw new Error('show.json invalid'); }
      await ensureStageLib(base);
      if (gen !== startGen) { return; }
      var fonts = null;
      try { fonts = await global.NekoStage.loadFonts(show); } catch (e) { log('loadFonts failed', errText(e)); }
      if (gen !== startGen) { return; }
      state.fonts = fonts ? (fonts.loaded || 0) : 0;

      ensureStyle();
      ensureExit();
      rootEl = document.createElement('div');
      rootEl.id = 'neko-solo-stage-root';
      document.body.appendChild(rootEl);
      document.body.classList.add('neko-solo-stage');

      var model = getModel();
      state.model = !!model;
      global.NekoStage.start({
        show: show,
        fonts: fonts,
        root: rootEl,
        fps: 30,
        hud: false,
        // 底部字幕条保留（用户：底部歌词要有；叠字指的是上面自由排版的字）
        sub: true,
        clock: { now: clockNow }
      });
      if (model) {
        // 只写宿主已有模型的变换/参数（NekoStage.stop() 会完整还原）
        global.NekoStage.setModel(model, model.parent || null);
      }
      moveModelContainer();
      state.active = true;
      state.startedAt = Date.now();
      state.starts += 1;
      keyHandler = function (ev) {
        if (ev.key === 'Escape' || ev.keyCode === 27) {
          stopStage('esc');
          try { global.dispatchEvent(new CustomEvent('neko-solo-stage-end')); } catch (e) { }
        }
      };
      document.addEventListener('keydown', keyHandler, true);
      try {
        global.dispatchEvent(new CustomEvent('neko-solo-stage-ready', {
          detail: {
            show_url: showUrl, stage_base: base, model: !!model,
            duration: Number(show.duration) || 0, fonts: state.fonts
          }
        }));
      } catch (e) { }
      log('started', showUrl, 'model=' + (!!model));
    } catch (e) {
      state.lastError = errText(e);
      log('start failed', state.lastError);
      stopStage('error');
      fallbackLegacy(detail, state.lastError);
    } finally {
      if (gen === startGen) { starting = false; }
    }
  }

  /* ------------------------------ 事件 ------------------------------ */
  // 用户要求（2026-11-24）：演出前强制把她从「请她离开」请回来，不用问。
  // 只改离开态，不碰其它：小剧场有现成的 DemoVNSummon 就用它，没有就点主程序自己的「回来」按钮。
  function summonForStage() {
    try {
      var m = global.live2dManager;
      var cv = document.getElementById('live2d-canvas');
      var away = !!(m && m._goodbyeClicked) || (cv && getComputedStyle(cv).visibility === 'hidden');
      if (!away) return false;
      if (global.DemoVNSummon && typeof global.DemoVNSummon.summon === 'function') {
        global.DemoVNSummon.summon('solo-stage');
      } else {
        var b = document.getElementById('live2d-btn-return');
        if (b) b.click();
        else if (typeof global.showLive2d === 'function') global.showLive2d();
      }
      state.summoned = (state.summoned || 0) + 1;
      log('summoned from goodbye for stage');
      return true;
    } catch (e) { return false; }
  }

  function onStageEvent(ev) {
    state.events += 1;
    summonForStage();
    var d = (ev && ev.detail) || {};
    // 退旧舞台只对出问题的那一首：换了一首（show_url 不同）、或同一首重新开唱，都重新尝试新舞台
    if (state.legacy && d.show_url && (d.show_url !== state.legacyUrl || state.legacyEnded)) { state.legacy = false; state.legacyEnded = false; }
    if (state.legacy) { return; }
    if (d.show_url && d.stage_base) {
      startStage(d);
    } else {
      // 旧 app-websocket 路径（只有 title/duration）：交给旧舞台
      fallbackLegacy(d, 'legacy event without urls');
    }
  }

  /* --------------------- 全屏演出期间暂停普通对话 --------------------- */
  // 用户要求（2026-11-29）：演唱模式（全屏舞台）在演时不能对话；别的程序触发的对话（插件推送、主动搭话、
  // 提醒）也先停住，演完再说。清唱模式（点 ✕ 关掉舞台、人物留在桌面上唱）不在此列。
  // 后端：stage_hold 复用「请她离开」的停住 + 存队列语义，释放时把攒下的消息按顺序放出来；
  // 租约制（每 30 s 续一次、15 分钟兜底过期），窗口崩了也不会把她永久闷住。
  var hold = global.__nekoStageHoldState || (global.__nekoStageHoldState = { on: false, timer: null });
  // 没装后端补丁的主程序（市场用户的原版）不认 stage_hold：会回 UNKNOWN_ACTION 并弹「未知操作」。
  // 看到这条回复就记下「不支持」、以后不再发（前端拦截照常生效），那一条提示也吞掉。
  function holdUnsupportedReply(text) {
    try {
      var msg = JSON.parse(text);
      if (!msg || msg.type !== 'status') return false;
      var body = JSON.parse(msg.message);
      return !!body && body.code === 'UNKNOWN_ACTION' && !!body.details && body.details.action === 'stage_hold';
    } catch (e) { return false; }
  }
  function watchHoldReplies() {
    try {
      var sock = global.appState && global.appState.socket;
      if (!sock || sock.__nekoStageHoldWatch || typeof sock.addEventListener !== 'function') return;
      sock.__nekoStageHoldWatch = true;
      sock.addEventListener('message', function (ev) {
        if (typeof ev.data === 'string' && ev.data.indexOf('stage_hold') >= 0 && holdUnsupportedReply(ev.data)) {
          global.__nekoStageHoldBackend = false;
          if (hold.timer) { clearInterval(hold.timer); hold.timer = null; }
          log('backend has no stage_hold: front-end guard only');
        }
      });
    } catch (e) { }
    try {
      var toast = global.showStatusToast;
      if (typeof toast === 'function' && !toast.__nekoStageHoldMute) {
        var muted = function (message) {
          if (typeof message === 'string' && message.indexOf('stage_hold') >= 0) return;
          return toast.apply(this, arguments);
        };
        muted.__nekoStageHoldMute = true;
        global.showStatusToast = muted;
      }
    } catch (e) { }
  }
  function holdSend(active) {
    if (global.__nekoStageHoldBackend === false) return;
    try {
      watchHoldReplies();
      var ws = global.appWebSocket;
      if (ws && typeof ws.send === 'function') ws.send({ action: 'stage_hold', active: !!active, ttl_s: 120 });
    } catch (e) { }
  }
  function setHold(on) {
    hold = hold || global.__nekoStageHoldState || (global.__nekoStageHoldState = { on: false, timer: null });
    on = !!on;
    if (hold.timer) { clearInterval(hold.timer); hold.timer = null; }
    if (on) hold.timer = setInterval(function () { holdSend(true); }, 30000);
    if (on === hold.on) { if (on) holdSend(true); return; }
    hold.on = on;
    state.holdOn = on;
    holdSend(on);
    log(on ? 'chat hold on' : 'chat hold off');
  }
  // 宿主的 status toast 在桌宠窗口里不显示，提示直接画在舞台上（右上角 ✕ 旁边，3 秒消失）
  var holdTip = null, holdTipTimer = null;
  function holdToast(kind) {
    try {
      if (!holdTip) {
        holdTip = document.createElement('div');
        holdTip.id = 'neko-solo-hold-tip';
        holdTip.style.cssText = 'position:fixed;right:68px;top:22px;padding:7px 14px;border-radius:16px;'
          + 'font:500 14px/1.4 system-ui,sans-serif;color:#fff;background:rgba(18,18,22,.62);'
          + 'backdrop-filter:blur(6px);border:1px solid rgba(255,255,255,.18);z-index:2147483000;'
          + 'pointer-events:none;transition:opacity .25s;opacity:0;';
        document.body.appendChild(holdTip);
      }
      holdTip.textContent = kind === 'voice' ? '她正在台上唱歌，唱完再说话吧' : '她正在台上唱歌，唱完再聊';
      holdTip.style.opacity = '1';
      if (holdTipTimer) clearTimeout(holdTipTimer);
      holdTipTimer = setTimeout(function () { if (holdTip) holdTip.style.opacity = '0'; }, 3000);
    } catch (e) { }
  }
  global.__nekoStageHoldToast = holdToast;
  // 拦住本窗口的普通文字 / 语音入口（服务端还有一道兜底拒绝）
  function guardFn(owner, name, kind) {
    try {
      var o = owner && owner();
      if (!o || typeof o[name] !== 'function' || o[name].__nekoStageGuard) return;
      var orig = o[name];
      var g = function () {
        if (hold.on) { holdToast(kind); return kind === 'voice' ? Promise.resolve(false) : false; }
        return orig.apply(this, arguments);
      };
      g.__nekoStageGuard = true;
      o[name] = g;
    } catch (e) { }
  }
  function installGuards() {
    guardFn(function () { return global; }, 'startMicCapture', 'voice');
    guardFn(function () { return global.appAudioCapture; }, 'startMicCapture', 'voice');
    guardFn(function () { return global; }, 'sendTextPayload', 'text');
    guardFn(function () { return global.appButtons; }, 'sendTextPayload', 'text');
  }
  global.__nekoStageHold = function () { return hold.on; };

  global.addEventListener('neko-solo-stage', onStageEvent);
  global.addEventListener('neko-solo-stage', function () { installGuards(); setHold(true); });
  global.addEventListener('neko-solo-stage-end', function () {
    setHold(false);
    if (state.legacy) { state.legacyEnded = true; return; }
    stopStage('bridge-end');
  });

  var api = {
    version: state.version,
    get state() {
      var out = {};
      for (var k in state) { out[k] = state[k]; }
      out.hasModel = !!getModel();
      out.html = {
        root: !!rootEl,
        exit: !!exitEl,
        nsRoot: !!(rootEl && rootEl.querySelector('.ns-root')),
        nsWorld: !!(rootEl && rootEl.querySelector('.ns-world')),
        containerInStage: !!(savedContainer && savedContainer.el && rootEl && rootEl.contains(savedContainer.el))
      };
      return out;
    },
    stop: stopStage
  };
  global.__NEKO_SOLO_STAGE_LOADER__ = api;
  log('loaded', state.version);
})(window);
