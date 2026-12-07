/**
 * Game-inspired, low-text, zero-CDN OAuth authorization UI for WinMCP.
 * Loads ./oauth-bg.jpg once at startup and inlines it as a data URI so it works
 * directly over the existing `/authorize` tunnel route with no extra routes.
 */

import fs from "node:fs";

let bgDataUri = "";
try {
  const raw = fs.readFileSync(new URL("./oauth-bg.jpg", import.meta.url));
  bgDataUri = `data:image/jpeg;base64,${raw.toString("base64")}`;
} catch {
  try {
    const b64 = fs.readFileSync(new URL("./oauth-bg.b64", import.meta.url), "utf8").trim();
    if (b64) bgDataUri = `data:image/jpeg;base64,${b64}`;
  } catch {
    bgDataUri = "";
  }
}

function escapeHtml(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function pageShell(title, bodyHtml, headExtra = "", stateClass = "") {
  const bgImgTag = bgDataUri
    ? `<img class="scene-img" id="scene-img" src="${bgDataUri}" alt="">`
    : `<div class="scene-fallback"></div>`;
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${headExtra}
<title>${escapeHtml(title)} | WinMCP</title>
<style>
  :root {
    --bg: #030712;
    --panel: rgba(8, 15, 32, 0.78);
    --border: rgba(56, 189, 248, 0.28);
    --border-bright: rgba(56, 189, 248, 0.68);
    --text: #f0f9ff;
    --muted: #7dd3fc;
    --dim: #94a3b8;
    --cyan: #38bdf8;
    --emerald: #34d399;
    --amber: #fbbf24;
    --crimson: #fb7185;
    --font-sans: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    --font-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; min-height: 100%;
    font-family: var(--font-sans); color: var(--text); background: var(--bg);
    overflow-x: hidden; -webkit-font-smoothing: antialiased;
  }
  .scene-bg { position: fixed; inset: -18px; z-index: 0; overflow: hidden; pointer-events: none; }
  .scene-img {
    width: 100%; height: 100%; object-fit: cover; object-position: center;
    opacity: 0.58; filter: saturate(1.22) contrast(1.08);
    animation: cameraBreath 22s ease-in-out infinite alternate;
    transition: transform 0.28s ease-out;
  }
  .scene-fallback {
    width: 100%; height: 100%;
    background: radial-gradient(circle at 30% 40%, rgba(14, 165, 233, 0.28), transparent 55%),
                radial-gradient(circle at 75% 65%, rgba(37, 99, 235, 0.24), transparent 55%), #030712;
  }
  .scene-vignette {
    position: absolute; inset: 0;
    background:
      radial-gradient(circle at 50% 48%, rgba(3, 7, 18, 0.24) 0%, rgba(3, 7, 18, 0.88) 76%),
      linear-gradient(180deg, rgba(3, 7, 18, 0.72) 0%, transparent 25%, transparent 75%, rgba(3, 7, 18, 0.88) 100%);
  }
  .scanlines {
    position: absolute; inset: 0; opacity: 0.45;
    background: repeating-linear-gradient(to bottom, rgba(255,255,255,.02) 0 1px, transparent 1px 4px);
  }
  .fx-canvas { position: fixed; inset: 0; width: 100%; height: 100%; z-index: 1; pointer-events: none; }
  .arena {
    position: relative; z-index: 2; min-height: 100vh;
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    padding: 20px 16px;
  }
  main.vault {
    position: relative; width: 100%; max-width: 432px;
    padding: 26px 26px 24px; border-radius: 26px;
    background: var(--panel); backdrop-filter: blur(22px);
    border: 1px solid var(--border);
    box-shadow: 0 28px 80px rgba(0, 0, 0, 0.68), inset 0 1px 0 rgba(255, 255, 255, 0.12), 0 0 42px rgba(56, 189, 248, 0.12);
    animation: spawn .48s cubic-bezier(.22,1,.36,1) both;
  }
  main.vault.state-error {
    border-color: rgba(251, 113, 133, 0.68);
    box-shadow: 0 28px 80px rgba(0, 0, 0, 0.68), 0 0 48px rgba(251, 113, 133, 0.24);
    animation: spawn .35s ease both, glitchShake .36s cubic-bezier(.36,.07,.19,.97);
  }
  main.vault.state-success {
    border-color: rgba(52, 211, 153, 0.68);
    box-shadow: 0 28px 80px rgba(0, 0, 0, 0.68), 0 0 54px rgba(52, 211, 153, 0.26);
  }
  main.vault.state-locked {
    border-color: rgba(251, 191, 36, 0.68);
    box-shadow: 0 28px 80px rgba(0, 0, 0, 0.68), 0 0 48px rgba(251, 191, 36, 0.24);
  }
  main.vault::before, main.vault::after { content: ""; position: absolute; width: 18px; height: 18px; pointer-events: none; }
  main.vault::before { top: 10px; left: 10px; border-top: 2px solid var(--border-bright); border-left: 2px solid var(--border-bright); border-radius: 6px 0 0 0; }
  main.vault::after { bottom: 10px; right: 10px; border-bottom: 2px solid var(--border-bright); border-right: 2px solid var(--border-bright); border-radius: 0 0 6px 0; }
  @keyframes spawn { from { opacity: 0; transform: translateY(14px) scale(.97); } to { opacity: 1; transform: none; } }
  @keyframes cameraBreath { 0% { transform: scale(1.03); } 100% { transform: scale(1.1) translate3d(-1.2%, -0.8%, 0); } }
  @keyframes glitchShake { 0%,100%{transform:translate(0,0)} 20%{transform:translate(-7px,1px)} 40%{transform:translate(7px,-1px)} 60%{transform:translate(-4px,1px)} 80%{transform:translate(4px,0)} }

  .link-strip { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 14px; }
  .node-tag {
    display: inline-flex; align-items: center; gap: 6px; padding: 5px 11px; border-radius: 999px;
    background: rgba(255,255,255,.06); border: 1px solid rgba(125,211,252,.24); font-size: 12px; font-weight: 700;
  }
  .beam-track { flex: 1; height: 16px; display: flex; align-items: center; }
  .beam-track svg { width: 100%; height: 16px; }
  .beam-flow { stroke-dasharray: 5 5; animation: flowDash 1.1s linear infinite; }
  @keyframes flowDash { to { stroke-dashoffset: -20; } }

  .core-stage { position: relative; width: 126px; height: 126px; margin: 2px auto 12px; display: flex; align-items: center; justify-content: center; }
  .core-svg { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; }
  .ring-outer { transform-origin: 63px 63px; animation: spinCW 18s linear infinite; }
  .ring-inner { transform-origin: 63px 63px; animation: spinCCW 12s linear infinite; }
  .ring-charge { transform: rotate(-90deg); transform-origin: 63px 63px; transition: stroke-dashoffset .25s ease, stroke .25s ease; filter: drop-shadow(0 0 8px currentColor); }
  @keyframes spinCW { to { transform: rotate(360deg); } }
  @keyframes spinCCW { to { transform: rotate(-360deg); } }

  .core-center {
    position: relative; z-index: 2; width: 62px; height: 62px; border-radius: 50%;
    background: radial-gradient(circle at 35% 30%, rgba(56,189,248,.36), rgba(8,15,32,.92));
    border: 1px solid rgba(125,211,252,.48); color: var(--cyan);
    display: flex; align-items: center; justify-content: center; box-shadow: 0 0 24px rgba(56,189,248,.42);
  }
  .core-center.success { background: radial-gradient(circle at 35% 30%, rgba(52,211,153,.45), rgba(6,28,24,.92)); border-color: rgba(52,211,153,.8); color: var(--emerald); box-shadow: 0 0 28px rgba(52,211,153,.5); }
  .core-center.danger { background: radial-gradient(circle at 35% 30%, rgba(251,113,133,.42), rgba(38,10,18,.92)); border-color: rgba(251,113,133,.8); color: var(--crimson); box-shadow: 0 0 28px rgba(251,113,133,.5); }
  .core-center.warning { background: radial-gradient(circle at 35% 30%, rgba(251,191,36,.38), rgba(36,24,8,.92)); border-color: rgba(251,191,36,.8); color: var(--amber); box-shadow: 0 0 26px rgba(251,191,36,.42); }

  h1 { margin: 0; text-align: center; font-size: 19px; font-weight: 800; letter-spacing: .01em; }
  .sub { margin: 5px 0 13px; text-align: center; font: 11.5px/1.4 var(--font-mono); color: var(--muted); word-break: break-all; }
  .badge-strip { display: flex; align-items: center; justify-content: center; gap: 7px; margin-bottom: 16px; flex-wrap: wrap; }
  .cap-badge {
    display: inline-flex; align-items: center; gap: 5px; padding: 4px 10px; border-radius: 999px;
    background: rgba(56,189,248,.11); border: 1px solid rgba(56,189,248,.26); font-size: 11.5px; font-weight: 600; color: #e0f2fe;
  }

  .field-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
  .label-wrap { display: inline-flex; align-items: center; gap: 6px; }
  label { font-size: 13px; font-weight: 700; color: var(--text); }
  .help-btn {
    width: 20px; height: 20px; border-radius: 50%; padding: 0;
    border: 1px solid rgba(125,211,252,.45); background: rgba(56,189,248,.14); color: var(--muted);
    font: 700 11.5px/1 var(--font-mono); cursor: pointer; display: inline-flex; align-items: center; justify-content: center;
    transition: all .15s ease;
  }
  .help-btn:hover, .help-btn[aria-expanded="true"] { background: var(--cyan); color: #030712; border-color: var(--cyan); box-shadow: 0 0 12px rgba(56,189,248,.5); }
  .sfx-mini {
    border: 1px solid rgba(148,163,184,.25); background: rgba(15,23,42,.5); color: var(--dim);
    border-radius: 999px; padding: 2px 9px; font-size: 11px; cursor: pointer;
  }
  .sfx-mini:hover { border-color: var(--cyan); color: var(--text); }

  .help-pop {
    margin: 0 0 12px; padding: 11px 13px; border-radius: 12px;
    background: rgba(10, 22, 46, 0.94); border: 1px solid rgba(56, 189, 248, 0.42);
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45); font-size: 12px; line-height: 1.55; color: #cbd5e1;
  }
  .help-pop[hidden] { display: none; }
  .help-pop strong { color: #f0f9ff; }
  .help-pop code {
    font-family: var(--font-mono); font-size: 11px; color: #7dd3fc;
    background: rgba(56, 189, 248, 0.14); padding: 1px 5px; border-radius: 4px;
  }
  .help-pop ul { margin: 0; padding-left: 16px; display: grid; gap: 4px; }

  .pin-wrap { position: relative; display: flex; align-items: center; margin-bottom: 10px; }
  input[type="password"], input[type="text"] {
    width: 100%; height: 48px; padding: 0 46px 0 14px; border-radius: 13px;
    border: 1.5px solid rgba(56, 189, 248, 0.36); background: rgba(3, 8, 20, 0.72);
    color: var(--text); font: 700 17px/1 var(--font-mono); letter-spacing: 0.18em;
    transition: border-color .18s ease, box-shadow .18s ease;
  }
  input::placeholder { font: 500 13px/1 var(--font-sans); letter-spacing: normal; color: var(--dim); }
  input:focus { outline: none; border-color: var(--cyan); box-shadow: 0 0 0 3px rgba(56,189,248,.18), 0 0 18px rgba(56,189,248,.22); }
  input[aria-invalid="true"] { border-color: var(--crimson); box-shadow: 0 0 0 3px rgba(251,113,133,.18); }

  .vis-btn {
    position: absolute; right: 7px; width: 34px; height: 34px; border: none; border-radius: 8px;
    background: transparent; color: var(--dim); cursor: pointer; display: inline-flex; align-items: center; justify-content: center;
  }
  .vis-btn:hover { background: rgba(255,255,255,.08); color: var(--text); }

  .charge-dots { display: grid; grid-template-columns: repeat(8, 1fr); gap: 6px; margin-bottom: 12px; }
  .cdot { height: 4px; border-radius: 999px; background: rgba(148,163,184,.2); transition: all .2s ease; }
  .cdot.on { background: var(--cyan); box-shadow: 0 0 10px var(--cyan); }

  .error {
    margin: 0 0 12px; padding: 9px 12px; border-radius: 10px;
    background: rgba(251,113,133,.14); border: 1px solid rgba(251,113,133,.42);
    color: #fecdd3; font-size: 12.5px; text-align: center;
  }
  .actions { display: grid; grid-template-columns: 1fr auto; gap: 10px; margin-top: 14px; }
  .button {
    position: relative; overflow: hidden; height: 46px; padding: 0 20px; border-radius: 13px;
    border: 1px solid transparent; display: inline-flex; align-items: center; justify-content: center;
    font: 700 14px/1 var(--font-sans); letter-spacing: .04em; text-decoration: none; cursor: pointer;
    transition: transform .14s ease, box-shadow .2s ease;
  }
  .button:active { transform: scale(.97); }
  .primary {
    background: linear-gradient(135deg, #2563eb, #0ea5e9); color: #fff;
    border-color: rgba(125,211,252,.6); box-shadow: 0 10px 28px -6px rgba(14,165,233,.58);
  }
  .primary::after {
    content: ""; position: absolute; top: 0; left: -120%; width: 70%; height: 100%;
    background: linear-gradient(110deg, transparent, rgba(255,255,255,.35), transparent); transition: left .55s ease;
  }
  .primary:hover::after { left: 150%; }
  .secondary { background: rgba(251,113,133,.09); border-color: rgba(251,113,133,.36); color: #fda4af; }
  .secondary:hover { background: rgba(251,113,133,.18); border-color: rgba(251,113,133,.7); color: #fff; }

  .warp-bar { height: 6px; width: 100%; background: rgba(255,255,255,.1); border-radius: 999px; overflow: hidden; margin: 16px 0 18px; }
  .warp-fill { height: 100%; width: 0%; background: linear-gradient(90deg, var(--emerald), var(--cyan)); box-shadow: 0 0 12px var(--emerald); animation: warpFill 2s linear forwards; }
  @keyframes warpFill { from { width: 0%; } to { width: 100%; } }
  .draw-stroke { stroke-dasharray: 52; stroke-dashoffset: 52; animation: drawPath .5s cubic-bezier(.22,1,.36,1) .1s forwards; }
  @keyframes drawPath { to { stroke-dashoffset: 0; } }

  :focus-visible { outline: 2px solid var(--cyan); outline-offset: 2px; }
  @media (max-width: 440px) { main.vault { padding: 22px 18px 20px; } .actions { grid-template-columns: 1fr; } }
  @media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation-duration: .01ms !important; animation-iteration-count: 1 !important; transition-duration: .01ms !important; } }
</style>
</head>
<body>
<div class="scene-bg" aria-hidden="true">
  ${bgImgTag}
  <div class="scene-vignette"></div>
  <div class="scanlines"></div>
</div>
<canvas class="fx-canvas" id="fx-canvas" aria-hidden="true"></canvas>
<div class="arena">
  <main class="vault ${stateClass}" aria-labelledby="page-title">
    ${bodyHtml}
  </main>
</div>
<script>
(function(){
  var canvas = document.getElementById("fx-canvas");
  var img = document.getElementById("scene-img");
  var ctx = canvas && canvas.getContext ? canvas.getContext("2d") : null;
  var w = window.innerWidth, h = window.innerHeight, motes = [];
  function resize(){
    if (!canvas || !ctx) return;
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    w = window.innerWidth; h = window.innerHeight;
    canvas.width = Math.floor(w * dpr); canvas.height = Math.floor(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    motes = [];
    for (var i = 0; i < 34; i++) {
      motes.push({ x: Math.random()*w, y: Math.random()*h, r: 1 + Math.random()*2, vx: (Math.random()-.5)*.3, vy: -.15 - Math.random()*.35, a: .2 + Math.random()*.5 });
    }
  }
  function tick(){
    if (!ctx) return;
    ctx.clearRect(0, 0, w, h);
    for (var i = 0; i < motes.length; i++) {
      var m = motes[i];
      m.x += m.vx; m.y += m.vy;
      if (m.y < -8) { m.y = h + 8; m.x = Math.random()*w; }
      if (m.x < -8) m.x = w + 8; else if (m.x > w + 8) m.x = -8;
      ctx.beginPath(); ctx.arc(m.x, m.y, m.r, 0, Math.PI*2);
      ctx.fillStyle = "rgba(125,211,252," + m.a + ")"; ctx.fill();
    }
    requestAnimationFrame(tick);
  }
  resize(); window.addEventListener("resize", resize); requestAnimationFrame(tick);

  window.addEventListener("pointermove", function(e){
    if (!img) return;
    var dx = (e.clientX / Math.max(1, w) - 0.5) * -12;
    var dy = (e.clientY / Math.max(1, h) - 0.5) * -9;
    img.style.transform = "scale(1.07) translate3d(" + dx.toFixed(1) + "px," + dy.toFixed(1) + "px,0)";
  });

  var sfxOn = true, audioCtx = null;
  var sfxBtn = document.getElementById("sfx-btn");
  if (sfxBtn) {
    sfxBtn.addEventListener("click", function(){
      sfxOn = !sfxOn;
      sfxBtn.textContent = sfxOn ? "🔊 音效" : "🔇 静音";
    });
  }
  function beep(freq){
    if (!sfxOn) return;
    var Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    if (!audioCtx) audioCtx = new Ctx();
    if (audioCtx.state === "suspended") audioCtx.resume();
    var now = audioCtx.currentTime, osc = audioCtx.createOscillator(), g = audioCtx.createGain();
    osc.type = "triangle"; osc.frequency.setValueAtTime(freq, now);
    g.gain.setValueAtTime(0.0001, now);
    g.gain.exponentialRampToValueAtTime(0.045, now + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.08);
    osc.connect(g); g.connect(audioCtx.destination);
    osc.start(now); osc.stop(now + 0.09);
  }

  var pin = document.getElementById("pin");
  var ring = document.getElementById("ring-charge");
  var dots = document.querySelectorAll(".cdot");
  if (pin) {
    var scale = [392, 440, 494, 523, 587, 659, 740, 784];
    var circum = 2 * Math.PI * 52;
    pin.addEventListener("input", function(){
      var n = pin.value.length;
      var ratio = Math.min(1, n / 8);
      if (ring) ring.style.strokeDashoffset = (circum * (1 - ratio)).toFixed(1);
      for (var i = 0; i < dots.length; i++) dots[i].classList.toggle("on", i < n);
      if (n > 0) beep(scale[Math.min(n - 1, scale.length - 1)]);
    });
  }

  var visBtn = document.getElementById("vis-btn");
  if (visBtn && pin) {
    visBtn.addEventListener("click", function(){
      var show = pin.type === "password";
      pin.type = show ? "text" : "password";
      visBtn.setAttribute("aria-pressed", String(show));
      visBtn.setAttribute("aria-label", show ? "隐藏 PIN" : "显示 PIN");
    });
  }

  var helpBtn = document.getElementById("pin-help-btn");
  var helpPop = document.getElementById("pin-help-pop");
  if (helpBtn && helpPop) {
    helpBtn.addEventListener("click", function(){
      var open = helpPop.hidden;
      helpPop.hidden = !open;
      helpBtn.setAttribute("aria-expanded", String(open));
    });
  }
})();
</script>
</body>
</html>`;
}

function linkStrip() {
  return `<div class="link-strip">
  <span class="node-tag">✦ Gemini</span>
  <div class="beam-track" aria-hidden="true">
    <svg viewBox="0 0 120 16" preserveAspectRatio="none"><line x1="4" y1="8" x2="116" y2="8" stroke="#38bdf8" stroke-width="1.8" class="beam-flow"/></svg>
  </div>
  <span class="node-tag">◆ WinMCP</span>
</div>`;
}

function coreRing(ratio, color, iconSvg, centerClass = "") {
  const c = (2 * Math.PI * 52).toFixed(1);
  const offset = (2 * Math.PI * 52 * (1 - Math.max(0, Math.min(1, ratio)))).toFixed(1);
  return `<div class="core-stage">
  <svg class="core-svg" viewBox="0 0 126 126" aria-hidden="true">
    <circle class="ring-outer" cx="63" cy="63" r="60" fill="none" stroke="rgba(125,211,252,.22)" stroke-width="1.4" stroke-dasharray="14 8 4 8"/>
    <circle class="ring-inner" cx="63" cy="63" r="43" fill="none" stroke="rgba(125,211,252,.18)" stroke-width="1.2" stroke-dasharray="6 6"/>
    <circle cx="63" cy="63" r="52" fill="none" stroke="rgba(255,255,255,.08)" stroke-width="4.5"/>
    <circle class="ring-charge" id="ring-charge" cx="63" cy="63" r="52" fill="none" stroke="${color}" stroke-width="4.5" stroke-linecap="round" stroke-dasharray="${c}" stroke-dashoffset="${offset}"/>
  </svg>
  <div class="core-center ${centerClass}">${iconSvg}</div>
</div>`;
}

export function loginPage(p, errorMessage) {
  const hidden = (name, value) =>
    `<input type="hidden" name="${name}" value="${escapeHtml(value ?? "")}">`;
  let redirectHost = p.redirectUri ?? "";
  try { redirectHost = new URL(p.redirectUri).host; } catch {}
  const err = errorMessage
    ? `<p class="error" id="pin-error" role="alert">${escapeHtml(errorMessage)}</p>`
    : "";
  const pinAccessibility = errorMessage
    ? 'aria-describedby="pin-help-pop pin-error" aria-invalid="true"'
    : 'aria-describedby="pin-help-pop"';

  const lockIcon = errorMessage
    ? '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>'
    : '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>';

  const body = `
${linkStrip()}
${coreRing(0, errorMessage ? "#fb7185" : "#38bdf8", lockIcon, errorMessage ? "danger" : "")}
<h1 id="page-title">授权 Gemini 访问 WinMCP</h1>
<p class="sub">→ ${escapeHtml(redirectHost)}</p>
<div class="badge-strip">
  <span class="cap-badge">📁 文件</span>
  <span class="cap-badge">⚡ 命令</span>
  <span class="cap-badge">🛡️ PKCE</span>
</div>
<form method="post" action="/authorize">
  ${hidden("response_type", p.responseType)}
  ${hidden("client_id", p.clientId)}
  ${hidden("redirect_uri", p.redirectUri)}
  ${hidden("scope", p.scope)}
  ${hidden("state", p.state)}
  ${hidden("code_challenge", p.codeChallenge)}
  ${hidden("code_challenge_method", p.codeChallengeMethod)}
  ${hidden("resource", p.resource)}
  <div class="field-head">
    <span class="label-wrap">
      <label for="pin">WinMCP PIN</label>
      <button type="button" class="help-btn" id="pin-help-btn" aria-expanded="false" aria-controls="pin-help-pop" title="什么是 WinMCP PIN？">?</button>
    </span>
    <button type="button" class="sfx-mini" id="sfx-btn">🔊 音效</button>
  </div>
  <div class="help-pop" id="pin-help-pop" hidden>
    <ul>
      <li><strong>是什么：</strong>本机 WinMCP 的 OAuth 授权口令（至少 8 位），用于批准 Gemini 接入全部本地工具。</li>
      <li><strong>谁生成：</strong>由你在部署 OAuth 服务时<strong>自行设定</strong>（不是系统每次临时生成的验证码）。</li>
      <li><strong>哪里查：</strong>在运行 WinMCP 的 Windows 电脑上打开 <code>oauth-prod/.env.oauth-as-prod</code>，查看 <code>AS_OWNER_PIN</code>。</li>
    </ul>
  </div>
  <div class="pin-wrap">
    <input id="pin" type="password" name="pin" autocomplete="off" placeholder="输入 8 位以上所有者 PIN" required ${pinAccessibility}>
    <button type="button" class="vis-btn" id="vis-btn" aria-label="显示 PIN" aria-pressed="false">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
    </button>
  </div>
  <div class="charge-dots" aria-hidden="true">
    <span class="cdot"></span><span class="cdot"></span><span class="cdot"></span><span class="cdot"></span>
    <span class="cdot"></span><span class="cdot"></span><span class="cdot"></span><span class="cdot"></span>
  </div>
  ${err}
  <div class="actions">
    <button class="button primary" type="submit" name="consent" value="approve">解锁接入</button>
    <button class="button secondary" type="submit" name="consent" value="deny" formnovalidate>拒绝</button>
  </div>
</form>`;
  return pageShell("授权 Gemini", body, "", errorMessage ? "state-error" : "");
}

export function confirmationPage(redirectUrl) {
  const safe = escapeHtml(redirectUrl);
  let redirectHost = "";
  try { redirectHost = new URL(redirectUrl).host; } catch {}
  const checkIcon = '<svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"><path class="draw-stroke" d="M20 6L9 17l-5-5"/></svg>';
  const body = `
${linkStrip()}
${coreRing(1, "#34d399", checkIcon, "success")}
<h1 id="page-title" style="color:var(--emerald);">授权成功</h1>
<p class="sub">WARPING → ${escapeHtml(redirectHost || "Gemini")}</p>
<div class="warp-bar" aria-hidden="true"><div class="warp-fill"></div></div>
<div style="display:flex;">
  <a class="button primary" style="width:100%;" href="${safe}">返回 Gemini</a>
</div>`;
  return pageShell("授权成功", body, `<meta http-equiv="refresh" content="2;url=${safe}">`, "state-success");
}

export function rateLimitedPage() {
  const clockIcon = '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/></svg>';
  const body = `
${linkStrip()}
${coreRing(0.65, "#fbbf24", clockIcon, "warning")}
<h1 id="page-title" style="color:var(--amber);">护盾冷却中</h1>
<p class="sub">HTTP 429 · 失败次数过多，请稍后再试</p>`;
  return pageShell("尝试次数过多", body, "", "state-locked");
}
