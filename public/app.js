// MV Studio 前端 NLE 控制器（零外部依賴 Vanilla JS · 雙畫幅即時同步 · 多軌時間軸 · AI 游標 SSE）

(function () {
  const $ = (id) => document.getElementById(id);

  const state = {
    project: null,
    telemetry: null,
    history: null,
    projects: [],
    playhead: 0,
    playing: false,
    selectedClipId: null,
    selectedSubId: null,
    showSubs: true,
    snapBeat: true,
    showBeats: true,
    mediaFilterTag: '',
    mediaQuery: '',
    pxPerSec: 36,
    activeMediaKey: '',
    activeMediaIsImg: false,
    drag: null, // { mode: 'scrub'|'move'|'trimL'|'trimR', clipId, startX, origStart, origDur }
  };

  const TRACK_HEADER_W = 58;
  const RULER_H = 28;
  const V1_Y = 34, V1_H = 68;
  const SUB_Y = 108, SUB_H = 34;
  const A1_Y = 148, A1_H = 58;

  const videoEl = $('videoA');
  const stillEl = $('stillA');
  const audioEl = $('masterAudio');
  const glCanvas = $('glCanvas');
  const overlayImg = $('overlayImg');
  const subLayer = $('subLayer');
  const flashLayer = $('flashLayer');
  const clipBadge = $('clipBadge');
  const previewFrame = $('previewFrame');
  const tlCanvas = $('timelineCanvas');
  const tlCtx = tlCanvas.getContext('2d');
  const tlScroll = $('timelineScroll');
  const tlWrap = $('timelineWrap');

  const renderer = new window.GLPreviewRenderer(glCanvas);

  // ===== 工具函式 =====
  function fmtTime(sec) {
    const s = Math.max(0, sec || 0);
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${String(m).padStart(2, '0')}:${rem.toFixed(2).padStart(5, '0')}`;
  }

  async function apiGet(url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(await r.text());
    return r.json();
  }

  async function apiPost(url, body = {}) {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await r.json();
    if (!r.ok || data.error) throw new Error(data.error || `HTTP ${r.status}`);
    return data;
  }

  async function uploadRawFile(file, projectId, bucket) {
    const q = new URLSearchParams({ projectId, bucket, filename: file.name });
    const r = await fetch(`/api/upload/file?${q.toString()}`, {
      method: 'POST',
      headers: { 'Content-Type': file.type || 'application/octet-stream' },
      body: file,
    });
    const data = await r.json();
    if (!r.ok || data.error) throw new Error(data.error || `Upload failed: ${file.name}`);
    return data.path;
  }

  function renderFilterPills() {
    const pills = $('filterPills');
    const cbPool = $('cbPool');
    const tagSet = new Set();
    for (const a of state.project?.assets || []) {
      for (const t of a.tags || []) tagSet.add(t);
    }
    const tags = [...tagSet].slice(0, 6);
    if (state.mediaFilterTag && !tagSet.has(state.mediaFilterTag)) state.mediaFilterTag = '';

    pills.innerHTML = '';
    const allBtn = document.createElement('button');
    allBtn.className = `chip${state.mediaFilterTag === '' ? ' active' : ''}`;
    allBtn.textContent = '全部';
    allBtn.addEventListener('click', () => {
      state.mediaFilterTag = '';
      renderFilterPills();
      renderMediaBin();
    });
    pills.appendChild(allBtn);

    for (const t of tags) {
      const btn = document.createElement('button');
      btn.className = `chip${state.mediaFilterTag === t ? ' active' : ''}`;
      btn.textContent = t;
      btn.addEventListener('click', () => {
        state.mediaFilterTag = t;
        renderFilterPills();
        renderMediaBin();
      });
      pills.appendChild(btn);
    }

    if (cbPool) {
      cbPool.innerHTML = '<option value="">全部素材</option>';
      for (const t of tags) {
        const opt = document.createElement('option');
        opt.value = t;
        opt.textContent = `僅標籤：${t}`;
        cbPool.appendChild(opt);
      }
    }
  }

  function applyEnvelope(env) {
    const prevAudio = state.project?.audioPath;
    const prevAspect = state.project?.aspect;
    state.project = env.project;
    state.telemetry = env.telemetry;
    state.history = env.history;
    state.projects = env.projects || [];

    if (prevAudio !== state.project.audioPath) {
      audioEl.src = `/api/audio?v=${encodeURIComponent(state.project.id)}_${Date.now()}`;
    }
    if (prevAspect !== state.project.aspect) {
      state.activeMediaKey = '';
    }

    updateAspectUI();
    renderProjectSelect();
    renderTelemetryHud();
    renderFilterPills();
    renderMediaBin();
    renderSubList();
    renderMarkerList();
    syncInspectorFromSelection();
    resizeTimelineCanvas();
    drawTimeline();
    $('totalTimecode').textContent = fmtTime(state.project.duration);
    $('btnUndo').disabled = !state.history?.canUndo;
    $('btnRedo').disabled = !state.history?.canRedo;
  }

  function updateAspectUI() {
    const is16 = state.project.aspect === '16:9';
    $('btnAspect916').classList.toggle('active', !is16);
    $('btnAspect169').classList.toggle('active', is16);
    previewFrame.classList.toggle('ratio-169', is16);
    previewFrame.classList.toggle('ratio-916', !is16);
    renderer.resize(is16 ? 960 : 540, is16 ? 540 : 960);
    $('expAspect').value = state.project.aspect;
  }

  function renderProjectSelect() {
    const sel = $('projectSelect');
    sel.innerHTML = '';
    for (const p of state.projects) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.name;
      if (p.id === state.project.id) opt.selected = true;
      sel.appendChild(opt);
    }
  }

  function renderTelemetryHud() {
    const t = state.telemetry;
    if (!t) return;
    $('hudShots').textContent = `${t.uniqueAssetsUsed} 獨立鏡 · ${t.clipCount} 刀`;
    const dupCount = t.adjacentDuplicates.length + t.nonCallbackRepeats.length;
    const hudDup = $('hudDup');
    if (dupCount === 0) {
      hudDup.className = 'hud-pill hud-ok';
      hudDup.textContent = '零重複 ✓';
      hudDup.title = '全片無相鄰重複與非回放區重複';
    } else {
      hudDup.className = 'hud-pill hud-warn';
      hudDup.textContent = `⚠ 重複 ${dupCount} 處`;
      hudDup.title = '點擊跳至第一個重複鏡頭';
    }
    $('hudFocus').textContent = `${t.taggedLabel} ${t.taggedRatioPct}%`;
    const bpm = state.project.musicAnalysis?.bpm;
    $('hudBpm').textContent = bpm ? `BPM ${bpm.toFixed(1)}` : 'BPM --';
  }

  // ===== 媒體庫 =====
  function renderMediaBin() {
    const grid = $('mediaGrid');
    const assets = state.project.assets || [];
    const usedIds = new Set(state.project.clips.map((c) => c.assetId));
    const q = state.mediaQuery.trim().toLowerCase();
    const tag = state.mediaFilterTag;

    const filtered = assets.filter((a) => {
      if (tag && !(a.tags || []).includes(tag)) return false;
      if (q) {
        const hay = `${a.id} ${a.name} ${a.note} ${(a.tags || []).join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    $('mediaCount').textContent = `(${filtered.length}/${assets.length})`;
    grid.innerHTML = '';
    const aspectParam = encodeURIComponent(state.project.aspect);

    for (const a of filtered) {
      const card = document.createElement('div');
      card.className = `media-card${usedIds.has(a.id) ? ' used' : ''}`;
      card.title = `${a.id}\n${a.note || a.name}\n\n點一下：替換目前選中鏡頭\n雙擊：插入於播放頭`;
      const focusTag = state.project.focusTag;
      const isFocus = focusTag && (a.tags || []).includes(focusTag);
      card.innerHTML = `
        <img class="media-thumb" loading="lazy" src="/api/thumb/${encodeURIComponent(a.id)}?aspect=${aspectParam}" alt="${a.id}" />
        <div class="media-meta">
          <div class="media-id"><span>${a.id}</span>${isFocus ? `<span class="media-tag-dot">${focusTag}</span>` : ''}</div>
          <div class="media-note">${a.note || a.name}</div>
        </div>
      `;
      card.addEventListener('click', async () => {
        if (!state.selectedClipId) {
          // 若未選取鏡頭，自動選取目前播放頭所在鏡頭
          const active = findClipAt(state.playhead);
          if (active) state.selectedClipId = active.id;
        }
        if (state.selectedClipId) {
          const res = await apiPost('/api/clip/update', {
            clipId: state.selectedClipId,
            patch: { assetId: a.id, label: (a.note || a.name).slice(0, 24) },
            label: `換鏡為 ${a.id}`,
          });
          applyEnvelope(res.state);
        }
      });
      card.addEventListener('dblclick', async () => {
        const res = await apiPost('/api/clip/add', {
          assetId: a.id,
          start: snapTime(state.playhead),
          duration: Math.min(3.6, a.duration || 3.5),
        });
        state.selectedClipId = res.clip.id;
        applyEnvelope(res.state);
      });
      grid.appendChild(card);
    }
  }

  // ===== 查找與吸附 =====
  function findClipAt(t) {
    if (!state.project) return null;
    return state.project.clips.find((c) => t >= c.start && t < c.start + c.duration) || null;
  }

  function findSubAt(t) {
    if (!state.project) return null;
    return state.project.subtitles.find((s) => t >= s.start && t <= s.end) || null;
  }

  function snapTime(t) {
    t = Math.max(0, t);
    if (!state.snapBeat || !state.project?.musicAnalysis?.beats?.length) return Number(t.toFixed(3));
    const beats = state.project.musicAnalysis.beats;
    let best = t;
    let bestDist = 0.14; // 140ms 吸附半徑
    for (let i = 0; i < beats.length; i++) {
      const d = Math.abs(beats[i] - t);
      if (d < bestDist) {
        bestDist = d;
        best = beats[i];
      }
    }
    // 同時吸附核心對點標記
    for (const mk of state.project.markers || []) {
      const d = Math.abs(mk.time - t);
      if (d < bestDist) {
        bestDist = d;
        best = mk.time;
      }
    }
    return Number(best.toFixed(3));
  }

  // ===== 即時預覽同步與 WebGL2 渲染循環 =====
  function syncMediaElementForClip(clip, t) {
    if (!clip || clip.isBlack || clip.assetId === 'BLACK') {
      if (!videoEl.paused) videoEl.pause();
      clipBadge.textContent = clip ? `純黑屏息 (${clip.duration.toFixed(2)}s)` : '無鏡頭';
      overlayImg.classList.add('hidden');
      return { isBlack: true };
    }

    const asset = state.project.assets.find((a) => a.id === clip.assetId);
    if (!asset) return { isBlack: true };

    const isImg = Boolean(asset.forceStill || asset.kind === 'image');
    const url = `/api/media/${encodeURIComponent(asset.id)}?aspect=${encodeURIComponent(state.project.aspect)}`;
    const mediaKey = `${asset.id}|${state.project.aspect}|${isImg}`;

    if (state.activeMediaKey !== mediaKey) {
      state.activeMediaKey = mediaKey;
      state.activeMediaIsImg = isImg;
      // 仿 Editroom ScrubCache：先載入縮圖作為零延遲緩衝底圖，影片解碼完成立即無縫切換
      stillEl.src = isImg
        ? url
        : `/api/thumb/${encodeURIComponent(asset.id)}?aspect=${encodeURIComponent(state.project.aspect)}`;
      if (isImg) {
        if (!videoEl.paused) videoEl.pause();
      } else {
        videoEl.src = url;
        videoEl.load();
      }
    }

    const localT = Math.max(0, clip.sourceStart + (t - clip.start) * (clip.speed || 1));
    if (!isImg) {
      const dur = Number.isFinite(videoEl.duration) && videoEl.duration > 0 ? videoEl.duration : asset.duration || 4;
      const clampedT = Math.min(localT, Math.max(0, dur - 0.05));
      videoEl.playbackRate = Math.max(0.25, Math.min(4, clip.speed || 1));
      if (state.playing) {
        if (videoEl.paused && videoEl.readyState >= 2) videoEl.play().catch(() => {});
        if (Math.abs(videoEl.currentTime - clampedT) > 0.28 && videoEl.readyState >= 1) {
          videoEl.currentTime = clampedT;
        }
      } else {
        if (!videoEl.paused) videoEl.pause();
        if (Math.abs(videoEl.currentTime - clampedT) > 0.06 && videoEl.readyState >= 1) {
          videoEl.currentTime = clampedT;
        }
      }
    }

    // 片頭 / 覆蓋層 PNG
    if (clip.overlay) {
      const localElapsed = t - clip.start;
      if (localElapsed >= clip.overlay.inOffset && localElapsed <= clip.overlay.outOffset) {
        const ovUrl = `/api/overlay/${encodeURIComponent(clip.id)}?aspect=${encodeURIComponent(state.project.aspect)}`;
        if (overlayImg.dataset.src !== ovUrl) {
          overlayImg.dataset.src = ovUrl;
          overlayImg.src = ovUrl;
        }
        overlayImg.classList.remove('hidden');
      } else {
        overlayImg.classList.add('hidden');
      }
    } else {
      overlayImg.classList.add('hidden');
    }

    clipBadge.textContent = `${clip.assetId} · ${clip.grade.look || 'none'}${clip.flash !== 'none' ? ' · ⚡' + clip.flash : ''}`;
    return { isBlack: false, isImg, localElapsed: t - clip.start };
  }

  function renderSubtitlesAt(t) {
    if (!state.showSubs || !state.project) {
      subLayer.innerHTML = '';
      return;
    }
    const cue = findSubAt(t);
    if (!cue) {
      subLayer.innerHTML = '';
      return;
    }
    if (cue.kind === 'echo1' || cue.kind === 'echo2') {
      subLayer.innerHTML = `<div class="sub-echo">${cue.main}</div>`;
      return;
    }
    let mainHtml = cue.main;
    for (const kw of [...(state.project.goldHighlights || [])].sort((a, b) => b.length - a.length)) {
      if (kw && mainHtml.includes(kw)) {
        mainHtml = mainHtml.split(kw).join(`<span class="gold">${kw}</span>`);
      }
    }
    subLayer.innerHTML = `
      ${cue.tailo ? `<div class="sub-tailo">${cue.tailo}</div>` : ''}
      <div class="sub-main ${cue.kind === 'classical' ? 'classical' : ''}">${mainHtml}</div>
      ${cue.sub ? `<div class="sub-sub">${cue.sub}</div>` : ''}
    `;
  }

  function renderLoop() {
    if (state.project) {
      if (state.playing) {
        if (!audioEl.paused && Number.isFinite(audioEl.currentTime)) {
          state.playhead = audioEl.currentTime;
        } else {
          state.playhead += 1 / 60;
        }
        const endBound = state.project.outPoint !== null ? state.project.outPoint : state.project.duration;
        if (state.playhead >= endBound) {
          pausePlayback();
          state.playhead = state.project.inPoint ?? 0;
          audioEl.currentTime = state.playhead;
        }
      }

      $('timecode').textContent = fmtTime(state.playhead);
      const clip = findClipAt(state.playhead);
      const info = syncMediaElementForClip(clip, state.playhead);

      if (info.isBlack || !clip) {
        renderer.renderBlack();
        flashLayer.style.opacity = '0';
      } else {
        const progress = Math.min(1, Math.max(0, info.localElapsed / Math.max(0.01, clip.duration)));
        const zoom = 1 + (clip.zoom || 0) * progress;
        let opacity = 1.0;
        if (clip.fadeIn > 0.02 && info.localElapsed < clip.fadeIn) {
          opacity = Math.min(opacity, info.localElapsed / clip.fadeIn);
        }
        const rem = clip.duration - info.localElapsed;
        if (clip.fadeOut > 0.02 && rem < clip.fadeOut) {
          opacity = Math.min(opacity, Math.max(0, rem / clip.fadeOut));
        }

        if (!info.isImg && videoEl.readyState >= 2 && videoEl.videoWidth > 0) {
          renderer.renderFrame(videoEl, videoEl.videoWidth, videoEl.videoHeight, clip.grade, zoom, opacity);
        } else if (stillEl.complete && stillEl.naturalWidth > 0) {
          renderer.renderFrame(stillEl, stillEl.naturalWidth, stillEl.naturalHeight, clip.grade, zoom, opacity);
        }

        // 2 格重擊瞬閃（80ms）
        if (clip.flash !== 'none' && info.localElapsed >= 0 && info.localElapsed < 0.085) {
          flashLayer.style.background = clip.flash === 'white' ? 'rgba(255,255,255,0.45)' : 'rgba(255,210,122,0.35)';
          flashLayer.style.opacity = '1';
        } else {
          flashLayer.style.opacity = '0';
        }
      }

      renderSubtitlesAt(state.playhead);
      drawTimeline();
    }
    requestAnimationFrame(renderLoop);
  }

  function seekTo(t) {
    if (!state.project) return;
    state.playhead = Math.max(0, Math.min(state.project.duration, t));
    if (audioEl.readyState >= 1) {
      audioEl.currentTime = state.playhead;
    }
    const active = findClipAt(state.playhead);
    if (active && !state.drag) {
      state.selectedClipId = active.id;
      syncInspectorFromSelection();
    }
  }

  function startPlayback() {
    if (!state.project) return;
    state.playing = true;
    $('btnPlay').textContent = '⏸';
    audioEl.currentTime = state.playhead;
    audioEl.play().catch(() => {});
  }

  function pausePlayback() {
    state.playing = false;
    $('btnPlay').textContent = '▶';
    audioEl.pause();
    videoEl.pause();
  }

  // ===== 多軌 Canvas 時間軸 =====
  function timeToX(t) {
    return TRACK_HEADER_W + t * state.pxPerSec;
  }
  function xToTime(x) {
    return Math.max(0, (x - TRACK_HEADER_W) / state.pxPerSec);
  }

  function resizeTimelineCanvas() {
    if (!state.project) return;
    const totalW = Math.max(tlScroll.clientWidth, Math.ceil(TRACK_HEADER_W + (state.project.duration + 6) * state.pxPerSec));
    tlWrap.style.width = `${totalW}px`;
    tlCanvas.width = totalW;
    tlCanvas.height = 214;
  }

  const GRADE_COLORS = {
    cold: '#254b7a',
    warm: '#8f5a22',
    epic_gold: '#a67617',
    bright_red: '#992b2b',
    desat: '#444b5a',
    warm_film: '#7d5636',
    teal_orange: '#1f6f78',
    cool_night: '#22335c',
    mono: '#4b5563',
    none: '#344157',
  };

  function drawTimeline() {
    if (!state.project) return;
    const p = state.project;
    const ctx = tlCtx;
    const W = tlCanvas.width;
    const H = tlCanvas.height;

    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#0d0f15';
    ctx.fillRect(0, 0, W, H);

    // 軌道底色
    ctx.fillStyle = '#12151f';
    ctx.fillRect(TRACK_HEADER_W, V1_Y, W - TRACK_HEADER_W, V1_H);
    ctx.fillRect(TRACK_HEADER_W, SUB_Y, W - TRACK_HEADER_W, SUB_H);
    ctx.fillRect(TRACK_HEADER_W, A1_Y, W - TRACK_HEADER_W, A1_H);

    // In/Out 高亮區間
    if (p.inPoint !== null || p.outPoint !== null) {
      const ix = timeToX(p.inPoint ?? 0);
      const ox = timeToX(p.outPoint ?? p.duration);
      ctx.fillStyle = 'rgba(245, 185, 66, 0.10)';
      ctx.fillRect(ix, RULER_H, Math.max(2, ox - ix), H - RULER_H);
      ctx.strokeStyle = '#f5b942';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(ix, 0); ctx.lineTo(ix, H);
      ctx.moveTo(ox, 0); ctx.lineTo(ox, H);
      ctx.stroke();
    }

    // 時間尺規
    ctx.fillStyle = '#151824';
    ctx.fillRect(0, 0, W, RULER_H);
    ctx.strokeStyle = '#2a3042';
    ctx.beginPath();
    ctx.moveTo(0, RULER_H); ctx.lineTo(W, RULER_H);
    ctx.stroke();

    const step = state.pxPerSec >= 70 ? 1 : state.pxPerSec >= 30 ? 2 : 5;
    ctx.fillStyle = '#8b95ad';
    ctx.font = '10px ui-monospace, Consolas, monospace';
    for (let t = 0; t <= p.duration + 2; t += step) {
      const x = timeToX(t);
      ctx.strokeStyle = '#2d3448';
      ctx.beginPath();
      ctx.moveTo(x, RULER_H - 8); ctx.lineTo(x, RULER_H);
      ctx.stroke();
      ctx.fillText(fmtTime(t).slice(0, 5), x + 3, 14);
    }

    // BPM 節拍網格（Editroom 演算法結果）
    if (state.showBeats && p.musicAnalysis?.beats?.length) {
      const { beats, barPhase } = p.musicAnalysis;
      for (let i = 0; i < beats.length; i++) {
        const x = timeToX(beats[i]);
        const isBar = (i - barPhase + 4000) % 4 === 0;
        ctx.strokeStyle = isBar ? 'rgba(245, 185, 66, 0.26)' : 'rgba(148, 163, 184, 0.08)';
        ctx.lineWidth = isBar ? 1 : 0.7;
        ctx.beginPath();
        ctx.moveTo(x, RULER_H);
        ctx.lineTo(x, H);
        ctx.stroke();
      }
    }

    // 查重標記集合
    const dupClipIds = new Set();
    if (state.telemetry) {
      for (const d of state.telemetry.adjacentDuplicates) dupClipIds.add(d.clipId);
      for (const r of state.telemetry.nonCallbackRepeats) {
        for (const id of r.clipIds) dupClipIds.add(id);
      }
    }

    // V1 視訊鏡頭方塊
    for (const c of p.clips) {
      const x = timeToX(c.start);
      const w = Math.max(3, c.duration * state.pxPerSec - 1);
      const selected = c.id === state.selectedClipId;
      const isDup = dupClipIds.has(c.id);

      ctx.fillStyle = c.isBlack ? '#050608' : GRADE_COLORS[c.grade?.look || 'none'] || '#344157';
      ctx.fillRect(x, V1_Y + 2, w, V1_H - 4);

      ctx.strokeStyle = selected ? '#f5b942' : isDup ? '#ef4444' : 'rgba(255,255,255,0.16)';
      ctx.lineWidth = selected ? 2 : 1;
      ctx.strokeRect(x + 0.5, V1_Y + 2.5, w - 1, V1_H - 5);

      // 閃光標誌條
      if (c.flash && c.flash !== 'none') {
        ctx.fillStyle = c.flash === 'white' ? '#ffffff' : '#ffd266';
        ctx.fillRect(x + 1, V1_Y + 3, 4, V1_H - 6);
      }

      if (w > 26) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(x + 4, V1_Y + 4, w - 8, V1_H - 8);
        ctx.clip();
        ctx.fillStyle = '#ffffff';
        ctx.font = 'bold 11px "Microsoft JhengHei", sans-serif';
        ctx.fillText(c.isBlack ? '■ 黑幕' : `${c.assetId}${c.flash !== 'none' ? ' ⚡' : ''}`, x + 7, V1_Y + 20);
        ctx.fillStyle = 'rgba(226,232,240,0.78)';
        ctx.font = '10px "Microsoft JhengHei", sans-serif';
        ctx.fillText(c.label || '', x + 7, V1_Y + 37);
        ctx.fillStyle = 'rgba(203,213,225,0.6)';
        ctx.font = '9px monospace';
        ctx.fillText(`${c.duration.toFixed(2)}s`, x + 7, V1_Y + 54);
        ctx.restore();
      }
    }

    // 字幕軌
    for (const s of p.subtitles) {
      const x = timeToX(s.start);
      const w = Math.max(4, (s.end - s.start) * state.pxPerSec - 1);
      const sel = s.id === state.selectedSubId;
      ctx.fillStyle = s.kind === 'tw' ? '#5b21b6' : s.kind === 'classical' ? '#92400e' : s.kind.startsWith('echo') ? '#b45309' : '#1e3a5f';
      ctx.fillRect(x, SUB_Y + 3, w, SUB_H - 6);
      ctx.strokeStyle = sel ? '#f5b942' : 'rgba(255,255,255,0.18)';
      ctx.lineWidth = sel ? 1.8 : 1;
      ctx.strokeRect(x + 0.5, SUB_Y + 3.5, w - 1, SUB_H - 7);
      if (w > 22) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(x + 3, SUB_Y + 4, w - 6, SUB_H - 8);
        ctx.clip();
        ctx.fillStyle = '#f8fafc';
        ctx.font = '10px "Microsoft JhengHei", sans-serif';
        ctx.fillText(s.main, x + 5, SUB_Y + 21);
        ctx.restore();
      }
    }

    // A1 音軌波形
    const peaks = p.musicAnalysis?.peaks;
    const pps = p.musicAnalysis?.peaksPerSec || 20;
    if (peaks && peaks.length > 0) {
      const midY = A1_Y + A1_H / 2;
      ctx.fillStyle = 'rgba(56, 189, 248, 0.55)';
      const stepPx = Math.max(1, state.pxPerSec / pps);
      for (let i = 0; i < peaks.length; i++) {
        const x = TRACK_HEADER_W + (i / pps) * state.pxPerSec;
        const h = Math.max(1, peaks[i] * (A1_H * 0.44));
        ctx.fillRect(x, midY - h, Math.max(1, stepPx - 0.5), h * 2);
      }
    }

    // 核心對點標記（尺規上方旗標）
    for (const mk of p.markers || []) {
      const x = timeToX(mk.time);
      ctx.strokeStyle = mk.color || '#f5b942';
      ctx.lineWidth = mk.kind === 'core_hit' ? 1.6 : 1;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, H);
      ctx.stroke();

      ctx.fillStyle = mk.color || '#f5b942';
      ctx.beginPath();
      ctx.moveTo(x - 5, 0); ctx.lineTo(x + 5, 0); ctx.lineTo(x, 9);
      ctx.closePath();
      ctx.fill();
    }

    // 軌道左標頭
    ctx.fillStyle = '#151926';
    ctx.fillRect(0, RULER_H, TRACK_HEADER_W, H - RULER_H);
    ctx.strokeStyle = '#262b3a';
    ctx.beginPath(); ctx.moveTo(TRACK_HEADER_W, 0); ctx.lineTo(TRACK_HEADER_W, H); ctx.stroke();
    ctx.fillStyle = '#94a3b8';
    ctx.font = 'bold 11px ui-monospace, sans-serif';
    ctx.fillText('V1 影像', 7, V1_Y + 38);
    ctx.fillText('SUB 詞', 7, SUB_Y + 21);
    ctx.fillText('A1 音軌', 7, A1_Y + 34);

    // 播放頭紅金線
    const px = timeToX(state.playhead);
    ctx.strokeStyle = '#f5b942';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(px, 0);
    ctx.lineTo(px, H);
    ctx.stroke();
    ctx.fillStyle = '#f5b942';
    ctx.beginPath();
    ctx.moveTo(px - 6, 0); ctx.lineTo(px + 6, 0); ctx.lineTo(px, 11);
    ctx.closePath();
    ctx.fill();
  }

  // ===== 時間軸滑鼠互動（拖曳移動、雙邊緣微調、點擊選字幕、刮擦播放頭）=====
  tlCanvas.addEventListener('mousedown', (ev) => {
    if (!state.project) return;
    const rect = tlCanvas.getBoundingClientRect();
    const x = ev.clientX - rect.left;
    const y = ev.clientY - rect.top;
    if (x < TRACK_HEADER_W) return;
    const t = xToTime(x);

    // 點擊字幕軌
    if (y >= SUB_Y && y <= SUB_Y + SUB_H) {
      const sub = findSubAt(t);
      if (sub) {
        state.selectedSubId = sub.id;
        loadSubToEditor(sub);
        switchTab('sub');
      }
      seekTo(t);
      return;
    }

    // 點擊 V1 鏡頭（支援移動與邊緣裁切）
    if (y >= V1_Y && y <= V1_Y + V1_H) {
      const clip = findClipAt(t);
      if (clip) {
        state.selectedClipId = clip.id;
        syncInspectorFromSelection();
        switchTab('clip');
        const cx = timeToX(clip.start);
        const cw = clip.duration * state.pxPerSec;
        let mode = 'move';
        if (Math.abs(x - cx) < 8) mode = 'trimL';
        else if (Math.abs(x - (cx + cw)) < 8) mode = 'trimR';
        state.drag = { mode, clipId: clip.id, startX: x, origStart: clip.start, origDur: clip.duration, moved: false };
        seekTo(t);
        return;
      }
    }

    state.drag = { mode: 'scrub' };
    seekTo(t);
  });

  window.addEventListener('mousemove', (ev) => {
    if (!state.drag || !state.project) return;
    const rect = tlCanvas.getBoundingClientRect();
    const x = ev.clientX - rect.left;
    if (state.drag.mode === 'scrub') {
      seekTo(xToTime(x));
      return;
    }
    const dxSec = (x - state.drag.startX) / state.pxPerSec;
    if (Math.abs(x - state.drag.startX) > 3) state.drag.moved = true;
    const clip = state.project.clips.find((c) => c.id === state.drag.clipId);
    if (!clip) return;

    if (state.drag.mode === 'move') {
      clip.start = snapTime(Math.max(0, state.drag.origStart + dxSec));
    } else if (state.drag.mode === 'trimR') {
      const newEnd = snapTime(state.drag.origStart + state.drag.origDur + dxSec);
      clip.duration = Math.max(0.12, Number((newEnd - clip.start).toFixed(3)));
    } else if (state.drag.mode === 'trimL') {
      const origEnd = state.drag.origStart + state.drag.origDur;
      const newStart = Math.min(origEnd - 0.12, snapTime(state.drag.origStart + dxSec));
      clip.start = newStart;
      clip.duration = Number((origEnd - newStart).toFixed(3));
    }
    syncInspectorFromSelection();
    drawTimeline();
  });

  window.addEventListener('mouseup', async () => {
    if (!state.drag) return;
    const d = state.drag;
    state.drag = null;
    if (d.mode !== 'scrub' && d.moved && state.project) {
      const clip = state.project.clips.find((c) => c.id === d.clipId);
      if (clip) {
        const res = await apiPost('/api/clip/update', {
          clipId: clip.id,
          patch: { start: clip.start, duration: clip.duration },
          label: d.mode === 'move' ? `移動鏡頭 ${clip.assetId}` : `調整時長 ${clip.assetId}`,
        });
        applyEnvelope(res.state);
      }
    }
  });

  // ===== 右側檢查器 =====
  function switchTab(name) {
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
    $('tabClip').classList.toggle('active', name === 'clip');
    $('tabSub').classList.toggle('active', name === 'sub');
    $('tabMarkers').classList.toggle('active', name === 'markers');
  }

  function populateLookSelect() {
    const sel = $('fLook');
    sel.innerHTML = '';
    for (const look of Object.values(window.__MV_LOOKS__ || {})) {
      const opt = document.createElement('option');
      opt.value = look.id;
      opt.textContent = look.label;
      sel.appendChild(opt);
    }
  }

  function syncInspectorFromSelection() {
    const clip = state.project?.clips.find((c) => c.id === state.selectedClipId);
    if (!clip) {
      $('noClipSelected').classList.remove('hidden');
      $('clipEditor').classList.add('hidden');
      return;
    }
    $('noClipSelected').classList.add('hidden');
    $('clipEditor').classList.remove('hidden');
    $('inspClipTitle').textContent = `${clip.assetId} · ${clip.label || clip.id}`;
    $('fStart').value = clip.start.toFixed(2);
    $('fDuration').value = clip.duration.toFixed(2);
    $('fSourceStart').value = clip.sourceStart.toFixed(2);
    $('fSpeed').value = (clip.speed || 1).toFixed(2);
    $('fFadeIn').value = (clip.fadeIn || 0).toFixed(2);
    $('fFadeOut').value = (clip.fadeOut || 0).toFixed(2);
    $('fFlash').value = clip.flash || 'none';
    $('fZoom').value = (clip.zoom || 0).toFixed(2);

    const g = clip.grade || {};
    $('fGradeOff').checked = Boolean(g.off);
    $('fLook').value = g.look || 'none';
    $('fLookInt').value = g.lookIntensity ?? 1;
    $('vLookInt').textContent = Number(g.lookIntensity ?? 1).toFixed(2);
    $('fExp').value = g.exposure || 0;
    $('vExp').textContent = Number(g.exposure || 0).toFixed(2);
    $('fCon').value = g.contrast || 0;
    $('vCon').textContent = String(Math.round(g.contrast || 0));
    $('fSat').value = g.saturation || 0;
    $('vSat').textContent = String(Math.round(g.saturation || 0));
    $('fTemp').value = g.temperature || 0;
    $('vTemp').textContent = String(Math.round(g.temperature || 0));
    $('fTint').value = g.tint || 0;
    $('vTint').textContent = String(Math.round(g.tint || 0));
  }

  async function commitInspectorPatch(patch, label) {
    if (!state.selectedClipId) return;
    const res = await apiPost('/api/clip/update', { clipId: state.selectedClipId, patch, label });
    applyEnvelope(res.state);
  }

  // 即時拖動調色滑桿不卡頓（滑動時本地即時反映 WebGL2，放開時寫入後端與 Undo）
  function bindLiveGradeSlider(inputId, valId, field, fmt) {
    const el = $(inputId);
    el.addEventListener('input', () => {
      const val = Number(el.value);
      $(valId).textContent = fmt(val);
      const clip = state.project?.clips.find((c) => c.id === state.selectedClipId);
      if (clip) clip.grade[field] = val;
    });
    el.addEventListener('change', () => {
      commitInspectorPatch({ grade: { [field]: Number(el.value) } }, `調色 ${field}`);
    });
  }

  // ===== 字幕與標記清單 =====
  function loadSubToEditor(s) {
    $('sStart').value = s.start.toFixed(2);
    $('sEnd').value = s.end.toFixed(2);
    $('sKind').value = s.kind;
    $('sMain').value = s.main;
    $('sSub').value = s.sub || '';
    $('sTailo').value = s.tailo || '';
  }

  function renderSubList() {
    const el = $('subList');
    el.innerHTML = '';
    for (const s of state.project.subtitles || []) {
      const div = document.createElement('div');
      div.className = `list-item${s.id === state.selectedSubId ? ' active' : ''}`;
      div.innerHTML = `
        <div class="list-item-top"><span>${fmtTime(s.start)} - ${fmtTime(s.end)}</span><span>${s.kind.toUpperCase()}</span></div>
        <div class="list-item-main">${s.main}</div>
      `;
      div.addEventListener('click', () => {
        state.selectedSubId = s.id;
        loadSubToEditor(s);
        seekTo(s.start + 0.05);
        renderSubList();
      });
      el.appendChild(div);
    }
  }

  function renderMarkerList() {
    const el = $('markerList');
    el.innerHTML = '';
    for (const mk of state.project.markers || []) {
      const div = document.createElement('div');
      div.className = 'list-item';
      div.innerHTML = `
        <div class="list-item-top">
          <span style="color:${mk.color}">${fmtTime(mk.time)} · ${mk.kind}</span>
          <button class="btn-danger-xs" data-del="${mk.id}">×</button>
        </div>
        <div class="list-item-main">${mk.label}</div>
      `;
      div.addEventListener('click', (e) => {
        if (e.target.dataset.del) {
          e.stopPropagation();
          apiPost('/api/marker/delete', { id: e.target.dataset.del }).then(applyEnvelope);
          return;
        }
        seekTo(mk.time);
        tlScroll.scrollLeft = Math.max(0, timeToX(mk.time) - 240);
      });
      el.appendChild(div);
    }
  }

  // ===== SSE 連線（AI 副導即時游標與時間軸更新）=====
  let cursorHideTimer = null;
  function showAgentCursor(presence) {
    if (!presence) return;
    const cursor = $('agentCursor');
    const x = timeToX(presence.time || 0);
    cursor.style.left = `${x}px`;
    $('agentCursorText').textContent = `${presence.agentName} · ${presence.action}`;
    cursor.classList.remove('hidden');
    $('agentBanner').textContent = `✦ ${presence.agentName}：${presence.action} (@${fmtTime(presence.time)})`;
    clearTimeout(cursorHideTimer);
    cursorHideTimer = setTimeout(() => {
      cursor.classList.add('hidden');
    }, 12000);
  }

  function connectSse() {
    const es = new EventSource('/api/events');
    es.addEventListener('state_changed', (ev) => {
      const data = JSON.parse(ev.data);
      if (data.state) applyEnvelope(data.state);
    });
    es.addEventListener('agent_cursor', (ev) => {
      showAgentCursor(JSON.parse(ev.data));
    });
    es.addEventListener('seek', (ev) => {
      const data = JSON.parse(ev.data);
      seekTo(data.time);
      tlScroll.scrollLeft = Math.max(0, timeToX(data.time) - 240);
    });
    es.addEventListener('export_progress', (ev) => {
      const job = JSON.parse(ev.data);
      $('expProgressBox').classList.remove('hidden');
      $('expBarFill').style.width = `${job.progress || 0}%`;
      if (job.status === 'done') {
        $('expStatusText').innerHTML = `✅ ${job.message} — <a href="${job.outputUrl}" target="_blank" style="color:#7dd3fc">下載成片</a>`;
        $('btnRunExport').disabled = false;
      } else if (job.status === 'error') {
        $('expStatusText').textContent = `❌ 錯誤：${job.error}`;
        $('btnRunExport').disabled = false;
      } else {
        $('expStatusText').textContent = `${job.progress}% · ${job.message}`;
      }
    });
  }

  // ===== 綁定全部按鈕與熱鍵 =====
  function bindEvents() {
    populateLookSelect();

    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    $('btnAspect916').addEventListener('click', () => apiPost('/api/aspect', { aspect: '9:16' }).then(applyEnvelope));
    $('btnAspect169').addEventListener('click', () => apiPost('/api/aspect', { aspect: '16:9' }).then(applyEnvelope));
    $('btnUndo').addEventListener('click', () => apiPost('/api/undo').then(applyEnvelope));
    $('btnRedo').addEventListener('click', () => apiPost('/api/redo').then(applyEnvelope));

    $('projectSelect').addEventListener('change', (e) => {
      apiPost('/api/project/load', { id: e.target.value }).then(applyEnvelope);
    });
    $('btnLoadDemo').addEventListener('click', async () => {
      $('btnLoadDemo').disabled = true;
      try {
        const env = await apiPost('/api/demo');
        applyEnvelope(env);
        seekTo(4.5);
      } finally {
        $('btnLoadDemo').disabled = false;
      }
    });

    // 媒體庫一鍵匯入 + 拖拉新增素材
    async function ingestQuickFiles(fileList) {
      if (!fileList || fileList.length === 0 || !state.project) return;
      const bucket = state.project.aspect === '16:9' ? '16x9' : '9x16';
      for (const file of fileList) {
        const savedPath = await uploadRawFile(file, state.project.id, bucket);
        const res = await apiPost('/api/media/add-uploaded', { filePath: savedPath, aspect: state.project.aspect });
        applyEnvelope(res.state);
      }
    }
    $('btnAddMediaFiles').addEventListener('click', () => $('quickMediaInput').click());
    $('quickMediaInput').addEventListener('change', async (e) => {
      try {
        await ingestQuickFiles(e.target.files);
      } catch (err) {
        alert(err.message);
      } finally {
        e.target.value = '';
      }
    });
    const mediaPanel = $('mediaPanel');
    mediaPanel.addEventListener('dragover', (e) => {
      e.preventDefault();
      mediaPanel.classList.add('drag-over');
    });
    mediaPanel.addEventListener('dragleave', () => mediaPanel.classList.remove('drag-over'));
    mediaPanel.addEventListener('drop', async (e) => {
      e.preventDefault();
      mediaPanel.classList.remove('drag-over');
      try {
        await ingestQuickFiles(e.dataTransfer?.files);
      } catch (err) {
        alert(err.message);
      }
    });

    $('hudDup').addEventListener('click', () => {
      const t = state.telemetry;
      if (!t) return;
      const hit = t.adjacentDuplicates[0]?.time ?? t.nonCallbackRepeats[0]?.times[1];
      if (typeof hit === 'number') {
        seekTo(hit);
        tlScroll.scrollLeft = Math.max(0, timeToX(hit) - 200);
      }
    });

    $('mediaSearch').addEventListener('input', (e) => {
      state.mediaQuery = e.target.value;
      renderMediaBin();
    });

    // 傳輸列
    $('btnPlay').addEventListener('click', () => (state.playing ? pausePlayback() : startPlayback()));
    $('btnStepBack').addEventListener('click', () => seekTo(state.playhead - 1 / (state.project?.fps || 25)));
    $('btnStepFwd').addEventListener('click', () => seekTo(state.playhead + 1 / (state.project?.fps || 25)));
    $('btnPrevMarker').addEventListener('click', () => {
      const mks = (state.project?.markers || []).filter((m) => m.time < state.playhead - 0.2);
      if (mks.length) seekTo(mks[mks.length - 1].time);
    });
    $('btnNextMarker').addEventListener('click', () => {
      const mks = (state.project?.markers || []).filter((m) => m.time > state.playhead + 0.2);
      if (mks.length) seekTo(mks[0].time);
    });

    $('btnSetIn').addEventListener('click', () =>
      apiPost('/api/in-out', { inPoint: state.playhead, outPoint: state.project.outPoint }).then(applyEnvelope)
    );
    $('btnSetOut').addEventListener('click', () =>
      apiPost('/api/in-out', { inPoint: state.project.inPoint, outPoint: state.playhead }).then(applyEnvelope)
    );
    $('btnClearIO').addEventListener('click', () =>
      apiPost('/api/in-out', { inPoint: null, outPoint: null }).then(applyEnvelope)
    );
    $('btnToggleSubs').addEventListener('click', () => {
      state.showSubs = !state.showSubs;
      $('btnToggleSubs').classList.toggle('active', state.showSubs);
    });

    // 時間軸工具
    $('btnSplit').addEventListener('click', async () => {
      try {
        const res = await apiPost('/api/clip/split', { time: snapTime(state.playhead) });
        state.selectedClipId = res.right.id;
        applyEnvelope(res.state);
      } catch (err) {
        alert(err.message);
      }
    });
    $('btnInsertBlack').addEventListener('click', async () => {
      const res = await apiPost('/api/clip/add', { assetId: 'BLACK', start: state.playhead, duration: 0.5, isBlack: true });
      state.selectedClipId = res.clip.id;
      applyEnvelope(res.state);
    });
    $('btnSnapBeat').addEventListener('click', () => {
      state.snapBeat = !state.snapBeat;
      $('btnSnapBeat').classList.toggle('active', state.snapBeat);
    });
    $('btnShowBeats').addEventListener('click', () => {
      state.showBeats = !state.showBeats;
      $('btnShowBeats').classList.toggle('active', state.showBeats);
    });
    $('tlZoom').addEventListener('input', (e) => {
      state.pxPerSec = Number(e.target.value);
      resizeTimelineCanvas();
      drawTimeline();
    });
    $('btnFitTimeline').addEventListener('click', () => {
      if (!state.project) return;
      const avail = Math.max(300, tlScroll.clientWidth - TRACK_HEADER_W - 24);
      state.pxPerSec = Math.max(6, avail / Math.max(10, state.project.duration));
      $('tlZoom').value = String(Math.round(state.pxPerSec));
      resizeTimelineCanvas();
      drawTimeline();
    });

    // 鏡頭檢查器欄位
    const bindNum = (id, key) => {
      $(id).addEventListener('change', () => commitInspectorPatch({ [key]: Number($(id).value) }, `調整 ${key}`));
    };
    bindNum('fStart', 'start');
    bindNum('fDuration', 'duration');
    bindNum('fSourceStart', 'sourceStart');
    bindNum('fSpeed', 'speed');
    bindNum('fFadeIn', 'fadeIn');
    bindNum('fFadeOut', 'fadeOut');
    bindNum('fZoom', 'zoom');
    $('fFlash').addEventListener('change', () => commitInspectorPatch({ flash: $('fFlash').value }, '調整重擊閃光'));
    $('fLook').addEventListener('change', () => commitInspectorPatch({ grade: { look: $('fLook').value } }, '套用電影色票'));
    $('fGradeOff').addEventListener('change', () => commitInspectorPatch({ grade: { off: $('fGradeOff').checked } }, '切換調色開關'));

    bindLiveGradeSlider('fLookInt', 'vLookInt', 'lookIntensity', (v) => v.toFixed(2));
    bindLiveGradeSlider('fExp', 'vExp', 'exposure', (v) => v.toFixed(2));
    bindLiveGradeSlider('fCon', 'vCon', 'contrast', (v) => String(Math.round(v)));
    bindLiveGradeSlider('fSat', 'vSat', 'saturation', (v) => String(Math.round(v)));
    bindLiveGradeSlider('fTemp', 'vTemp', 'temperature', (v) => String(Math.round(v)));
    bindLiveGradeSlider('fTint', 'vTint', 'tint', (v) => String(Math.round(v)));

    $('btnResetGrade').addEventListener('click', () => {
      commitInspectorPatch(
        { grade: { exposure: 0, contrast: 0, saturation: 0, temperature: 0, tint: 0, lookIntensity: 1, off: false } },
        '重設調色微調'
      );
    });
    $('btnApplyGradeAll').addEventListener('click', () => {
      commitInspectorPatch({ grade: { look: $('fLook').value } }, '套用色票');
    });
    $('btnDeleteClip').addEventListener('click', async () => {
      if (!state.selectedClipId) return;
      const env = await apiPost('/api/clip/delete', { clipIds: [state.selectedClipId], ripple: false });
      state.selectedClipId = null;
      applyEnvelope(env);
    });

    // 字幕編輯
    $('btnNewSub').addEventListener('click', () => {
      state.selectedSubId = null;
      $('sStart').value = state.playhead.toFixed(2);
      $('sEnd').value = (state.playhead + 3.0).toFixed(2);
      $('sKind').value = 'tw';
      $('sMain').value = '';
      $('sSub').value = '';
      $('sTailo').value = '';
      $('sMain').focus();
    });
    $('btnSaveSub').addEventListener('click', async () => {
      const res = await apiPost('/api/subtitle/upsert', {
        id: state.selectedSubId || undefined,
        start: Number($('sStart').value),
        end: Number($('sEnd').value),
        kind: $('sKind').value,
        main: $('sMain').value,
        sub: $('sSub').value,
        tailo: $('sTailo').value,
      });
      state.selectedSubId = res.cue.id;
      applyEnvelope(res.state);
    });
    $('btnDelSub').addEventListener('click', async () => {
      if (!state.selectedSubId) return;
      const env = await apiPost('/api/subtitle/delete', { id: state.selectedSubId });
      state.selectedSubId = null;
      applyEnvelope(env);
    });

    // 標記新增
    $('btnAddMarker').addEventListener('click', async () => {
      const kind = $('mKind').value;
      const color = kind === 'core_hit' ? '#ff4d4f' : kind === 'section' ? '#38bdf8' : '#f5b942';
      const res = await apiPost('/api/marker/set', {
        time: Number($('mTime').value || state.playhead),
        label: $('mLabel').value || '自訂標記',
        kind,
        color,
      });
      $('mLabel').value = '';
      applyEnvelope(res.state);
    });

    // 彈窗：匯出
    $('btnExportModal').addEventListener('click', () => {
      $('expAspect').value = state.project.aspect;
      $('expRange').value = state.project.inPoint !== null && state.project.outPoint !== null ? 'in_out' : 'full';
      $('exportModal').classList.remove('hidden');
    });
    $('btnCloseExport').addEventListener('click', () => $('exportModal').classList.add('hidden'));
    $('btnExportFcpxml').addEventListener('click', async () => {
      const res = await apiPost('/api/export/fcpxml', { aspect: $('expAspect').value });
      window.open(res.downloadUrl, '_blank');
    });
    $('btnRunExport').addEventListener('click', async () => {
      $('btnRunExport').disabled = true;
      $('expProgressBox').classList.remove('hidden');
      $('expBarFill').style.width = '2%';
      $('expStatusText').textContent = '已送出算圖任務...';
      try {
        await apiPost('/api/export/video', {
          aspect: $('expAspect').value,
          rangeMode: $('expRange').value,
          filename: $('expFilename').value,
          includeSubtitles: $('expSubs').checked,
          normalizeLoudness: $('expLufs').checked,
        });
      } catch (err) {
        $('expStatusText').textContent = `❌ ${err.message}`;
        $('btnRunExport').disabled = false;
      }
    });

    // 彈窗：對拍快剪
    $('btnCutBeatModal').addEventListener('click', () => {
      $('cbStart').value = (state.project.inPoint ?? state.playhead).toFixed(1);
      $('cbEnd').value = (state.project.outPoint ?? Math.min(state.project.duration, state.playhead + 24)).toFixed(1);
      $('beatModal').classList.remove('hidden');
    });
    $('btnCloseBeat').addEventListener('click', () => $('beatModal').classList.add('hidden'));
    $('btnRunBeatCut').addEventListener('click', async () => {
      const poolTag = $('cbPool').value;
      const assetIds = poolTag
        ? state.project.assets.filter((a) => (a.tags || []).includes(poolTag)).map((a) => a.id)
        : undefined;
      const res = await apiPost('/api/cut-to-beats', {
        start: Number($('cbStart').value),
        end: Number($('cbEnd').value),
        beatsPerCut: Number($('cbBeats').value),
        assetIds,
        flashOnDownbeat: $('cbFlash').checked,
      });
      $('beatModal').classList.add('hidden');
      applyEnvelope(res.state);
    });

    // 彈窗：新增 MV 專案（支援選檔直傳與資料夾路徑雙模式）
    let newProjMode = 'upload';
    document.querySelectorAll('.mtab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        newProjMode = btn.dataset.mtab;
        document.querySelectorAll('.mtab-btn').forEach((b) => b.classList.toggle('active', b === btn));
        $('mtabUpload').classList.toggle('active', newProjMode === 'upload');
        $('mtabFolder').classList.toggle('active', newProjMode === 'folder');
      });
    });

    $('btnNewProject').addEventListener('click', () => {
      $('upStatus').textContent = '';
      $('newProjModal').classList.remove('hidden');
    });
    $('btnCloseNewProj').addEventListener('click', () => $('newProjModal').classList.add('hidden'));
    $('btnCreateNewProj').addEventListener('click', async () => {
      try {
        $('btnCreateNewProj').disabled = true;
        const name = $('npName').value.trim() || '新 MV 專案';
        const beatsPerCut = Number($('npBeats').value);

        if (newProjMode === 'upload') {
          const audioFile = $('upAudio').files?.[0];
          const clips9 = [...($('upClips9').files || [])];
          const clips16 = [...($('upClips16').files || [])];
          if (!audioFile && clips9.length === 0) {
            throw new Error('請至少選取歌曲音檔或鏡頭檔案');
          }
          const projId = `mv_${Date.now()}`;
          let audioPath = '';
          if (audioFile) {
            $('upStatus').textContent = `上傳音檔：${audioFile.name}...`;
            audioPath = await uploadRawFile(audioFile, projId, 'audio');
          }
          const files9 = [];
          for (let i = 0; i < clips9.length; i++) {
            $('upStatus').textContent = `匯入 9:16 鏡頭 (${i + 1}/${clips9.length})：${clips9[i].name}...`;
            files9.push(await uploadRawFile(clips9[i], projId, '9x16'));
          }
          const files16 = [];
          for (let i = 0; i < clips16.length; i++) {
            $('upStatus').textContent = `匯入 16:9 鏡頭 (${i + 1}/${clips16.length})：${clips16[i].name}...`;
            files16.push(await uploadRawFile(clips16[i], projId, '16x9'));
          }
          $('upStatus').textContent = '正在執行 FFT 節拍偵測與自動排鏡...';
          const env = await apiPost('/api/project/create-from-uploads', {
            projectId: projId,
            name,
            audioPath,
            files9,
            files16,
            beatsPerCut,
          });
          $('newProjModal').classList.add('hidden');
          applyEnvelope(env);
        } else {
          const env = await apiPost('/api/project/new', {
            name,
            audioPath: $('npAudio').value.trim(),
            mediaDir9x16: $('npDir9').value.trim(),
            mediaDir16x9: $('npDir16').value.trim(),
            beatsPerCut,
          });
          $('newProjModal').classList.add('hidden');
          applyEnvelope(env);
        }
      } catch (err) {
        alert(err.message);
      } finally {
        $('btnCreateNewProj').disabled = false;
      }
    });

    // 彈窗：MCP 說明
    $('btnMcpInfo').addEventListener('click', () => $('mcpModal').classList.remove('hidden'));
    $('btnCloseMcp').addEventListener('click', () => $('mcpModal').classList.add('hidden'));

    // 全域快捷鍵
    window.addEventListener('keydown', (ev) => {
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
      if (ev.code === 'Space') {
        ev.preventDefault();
        state.playing ? pausePlayback() : startPlayback();
      } else if (ev.key === 'ArrowLeft') {
        ev.preventDefault();
        seekTo(state.playhead - (ev.shiftKey ? 1 : 1 / (state.project?.fps || 25)));
      } else if (ev.key === 'ArrowRight') {
        ev.preventDefault();
        seekTo(state.playhead + (ev.shiftKey ? 1 : 1 / (state.project?.fps || 25)));
      } else if (ev.key.toLowerCase() === 's' && !ev.ctrlKey) {
        ev.preventDefault();
        $('btnSplit').click();
      } else if (ev.key.toLowerCase() === 'i') {
        $('btnSetIn').click();
      } else if (ev.key.toLowerCase() === 'o') {
        $('btnSetOut').click();
      } else if (ev.key === 'Delete' || ev.key === 'Backspace') {
        if (state.selectedClipId) $('btnDeleteClip').click();
      } else if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'z' && !ev.shiftKey) {
        ev.preventDefault();
        $('btnUndo').click();
      } else if ((ev.ctrlKey || ev.metaKey) && (ev.key.toLowerCase() === 'y' || (ev.shiftKey && ev.key.toLowerCase() === 'z'))) {
        ev.preventDefault();
        $('btnRedo').click();
      }
    });

    window.addEventListener('resize', () => {
      resizeTimelineCanvas();
      drawTimeline();
    });
  }

  // ===== 啟動 =====
  async function init() {
    bindEvents();
    connectSse();
    const env = window.__INITIAL_STATE__ || (await apiGet('/api/state'));
    applyEnvelope(env);
    if (state.project.clips.length > 0) {
      // 預設停在第一個有亮度的代表鏡頭讓畫面與字幕立刻呈現
      const initTime =
        state.project.duration > 60
          ? 59.6
          : state.project.duration >= 8
            ? 4.6
            : Math.min(1.5, state.project.duration * 0.25);
      seekTo(initTime);
      tlScroll.scrollLeft = Math.max(0, timeToX(initTime) - 220);
      drawTimeline();
    }
    requestAnimationFrame(renderLoop);
  }

  init().catch((err) => console.error('[MV Studio] 初始化失敗：', err));
})();
