/* SyncAction Interactive Dual-Screen Sync Playground (Pure Browser Simulation) */
(() => {
  const paneA = document.getElementById("sa-pane-a");
  const paneB = document.getElementById("sa-pane-b");
  const canvasA = document.getElementById("sa-canvas-a");
  const canvasB = document.getElementById("sa-canvas-b");
  const curA = document.getElementById("sa-cur-a");
  const curB = document.getElementById("sa-cur-b");
  const dmA = document.getElementById("sa-dm-a");
  const dmB = document.getElementById("sa-dm-b");
  const rttEl = document.getElementById("sa-rtt");
  const stateLabel = document.getElementById("sa-play-state");
  const playToggle = document.getElementById("sa-toggle-play");
  const clearBtn = document.getElementById("sa-clear-draw");
  const dmInput = document.getElementById("sa-dm-input");
  const dmSend = document.getElementById("sa-dm-send");
  const modeBtns = [...document.querySelectorAll("[data-sa-mode]")];
  const fills = [...document.querySelectorAll("[data-sa-fill]")];
  const times = [...document.querySelectorAll("[data-sa-time]")];
  if (!paneA || !paneB || !canvasA || !canvasB) return;

  let mode = "cursor";
  let drawing = false;
  let lastPt = null;
  let playing = true;
  let seconds = 74;
  const totalSec = 192;

  function resizeCanvas(c) {
    const rect = c.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    c.width = Math.max(1, Math.round(rect.width * dpr));
    c.height = Math.max(1, Math.round(rect.height * dpr));
  }
  const syncSizes = () => { resizeCanvas(canvasA); resizeCanvas(canvasB); };
  syncSizes();
  window.addEventListener("resize", syncSizes);

  function fmt(sec) {
    const s = Math.max(0, Math.floor(sec));
    return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  }
  function updateTimeline() {
    const pct = ((seconds % totalSec) / totalSec) * 100;
    fills.forEach((f) => { f.style.width = `${pct.toFixed(1)}%`; });
    times.forEach((t) => { t.textContent = `${fmt(seconds % totalSec)} / ${fmt(totalSec)}`; });
    if (stateLabel) stateLabel.textContent = playing ? "PLAYING" : "PAUSED";
    if (playToggle) playToggle.textContent = playing ? "同步暂停 Ⅱ" : "同步继续 ▷";
  }
  updateTimeline();
  setInterval(() => {
    if (playing) {
      seconds += 1;
      updateTimeline();
    }
    if (rttEl) {
      const rtt = 18 + Math.floor(Math.random() * 14);
      rttEl.textContent = `${rtt} ms`;
    }
  }, 1000);

  if (playToggle) {
    playToggle.addEventListener("click", () => {
      playing = !playing;
      updateTimeline();
    });
  }

  modeBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      mode = btn.dataset.saMode;
      modeBtns.forEach((b) => b.classList.toggle("is-active", b === btn));
    });
  });

  function drawStroke(canvas, from, to, color) {
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.strokeStyle = color;
    ctx.lineWidth = Math.max(2, canvas.width * 0.0045);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo(from.nx * canvas.width, from.ny * canvas.height);
    ctx.lineTo(to.nx * canvas.width, to.ny * canvas.height);
    ctx.stroke();
  }

  function clearAll() {
    [canvasA, canvasB].forEach((c) => {
      const ctx = c.getContext("2d");
      if (ctx) ctx.clearRect(0, 0, c.width, c.height);
    });
  }
  if (clearBtn) clearBtn.addEventListener("click", clearAll);

  function bindPane(pane, ownCur, peerCur, color) {
    const toNorm = (e) => {
      const r = pane.getBoundingClientRect();
      return {
        nx: Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)),
        ny: Math.max(0, Math.min(1, (e.clientY - r.top) / r.height)),
      };
    };
    const showCur = (pt) => {
      [ownCur, peerCur].forEach((c) => {
        c.style.left = `${(pt.nx * 100).toFixed(2)}%`;
        c.style.top = `${(pt.ny * 100).toFixed(2)}%`;
        c.classList.add("is-visible");
      });
    };
    pane.addEventListener("pointermove", (e) => {
      const pt = toNorm(e);
      showCur(pt);
      if (drawing && mode === "draw" && lastPt) {
        drawStroke(canvasA, lastPt, pt, color);
        setTimeout(() => drawStroke(canvasB, lastPt, pt, color), 24);
        lastPt = pt;
      }
    });
    pane.addEventListener("pointerdown", (e) => {
      const pt = toNorm(e);
      showCur(pt);
      if (mode === "draw") {
        drawing = true;
        lastPt = pt;
      }
    });
    pane.addEventListener("pointerup", () => { drawing = false; lastPt = null; });
    pane.addEventListener("pointerleave", () => {
      drawing = false;
      lastPt = null;
      ownCur.classList.remove("is-visible");
      peerCur.classList.remove("is-visible");
    });
  }
  bindPane(paneA, curA, curB, "#60a5fa");
  bindPane(paneB, curB, curA, "#34d399");

  function emitDanmaku(text) {
    const clean = String(text || "").trim().slice(0, 32);
    if (!clean) return;
    const topPct = 14 + Math.floor(Math.random() * 54);
    [dmA, dmB].forEach((layer, idx) => {
      setTimeout(() => {
        const node = document.createElement("span");
        node.className = "sa-danmaku-item";
        node.style.top = `${topPct}%`;
        node.textContent = clean;
        layer.appendChild(node);
        setTimeout(() => node.remove(), 4400);
      }, idx * 28);
    });
  }
  if (dmSend && dmInput) {
    const fire = () => {
      emitDanmaku(dmInput.value || "这一帧太绝了！");
      dmInput.value = "";
    };
    dmSend.addEventListener("click", fire);
    dmInput.addEventListener("keydown", (e) => { if (e.key === "Enter") fire(); });
  }
})();
