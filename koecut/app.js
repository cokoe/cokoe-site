// KoeCut 화면 — 파형, 구간 고르기, 내보내기
import WaveSurfer from './vendor/wavesurfer.esm.js';
import RegionsPlugin from './vendor/regions.esm.js';
import TimelinePlugin from './vendor/timeline.esm.js';

const koe = window.koe;
const $ = (id) => document.getElementById(id);
const IS_WEB = !!koe.isWeb;       // 웹앱(브라우저)인지, 설치 프로그램인지
const IS_TOUCH = !!koe.isTouch;   // 휴대폰처럼 손가락으로 쓰는지

// ------------------------------------------------------------------ 상태

const COLORS = ['#ff8a3d', '#4fd1a5', '#6ea8ff', '#f472b6', '#facc15', '#a78bfa', '#38bdf8', '#fb7185'];
const NUDGE = 0.1;      // 방향키로 옮기는 단위(초)
const MIN_LEN = 0.05;   // 가장 짧은 구간(초)
const MAX_PX_PER_SEC = 1000;

let settings = null;
let media = null;        // 지금 연 파일 정보
let ws = null;
let regions = null;
let segs = new Map();    // region.id -> { region, name, color, no }
let segNo = 0;
let activeId = null;
let loop = false;
let pendingIn = null;    // I로 찍은 시작 위치
let markerRegion = null;
let creatingMarker = false;
let lastOutputs = [];
let exporting = false;

// ------------------------------------------------------------------ 시간 표시·읽기

function fmt(t) {
  if (!isFinite(t) || t < 0) t = 0;
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t - h * 3600 - m * 60;
  const ss = s.toFixed(2).padStart(5, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

function parseTime(str) {
  str = String(str || '').trim().replace(/,/g, '.').replace(/초$/, '');
  if (!str) return NaN;
  if (!/^[\d:.]+$/.test(str)) return NaN;
  const parts = str.split(':');
  if (parts.length > 3) return NaN;
  let t = 0;
  for (const p of parts) {
    if (p === '' || isNaN(Number(p))) return NaN;
    t = t * 60 + Number(p);
  }
  return t;
}

function fmtLen(t) {
  return t < 60 ? `${t.toFixed(1)}초` : fmt(t);
}

function fmtSize(b) {
  if (b > 1e9) return (b / 1e9).toFixed(1) + 'GB';
  if (b > 1e6) return (b / 1e6).toFixed(1) + 'MB';
  return Math.max(1, Math.round(b / 1e3)) + 'KB';
}

let toastTimer = null;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2200);
}

// ------------------------------------------------------------------ 파형 준비

function setupWave() {
  regions = RegionsPlugin.create();
  ws = WaveSurfer.create({
    container: '#waveform',
    height: 140,
    waveColor: '#5d6678',
    progressColor: '#ff8a3d',
    cursorColor: '#ffffff',
    cursorWidth: 2,
    barWidth: 2,
    barGap: 1,
    barRadius: 2,
    media: $('player'),
    autoScroll: true,
    autoCenter: true,
    dragToSeek: false,
    plugins: [
      TimelinePlugin.create({
        height: 20,
        insertPosition: 'beforebegin',
        style: { color: '#8b93a4', fontSize: '11px' },
      }),
      regions,
    ],
  });

  regions.enableDragSelection({ color: 'rgba(255,138,61,0.25)' }, 3);

  regions.on('region-created', (r) => {
    if (creatingMarker || r.end === r.start) return; // 시작 표시(마커)는 구간이 아님
    if (r.end - r.start < MIN_LEN) {
      r.remove();
      return;
    }
    registerSeg(r);
  });
  regions.on('region-update', (r) => updateRow(r));
  regions.on('region-updated', (r) => {
    updateRow(r);
    setActive(r.id);
  });
  regions.on('region-clicked', (r, e) => {
    e.stopPropagation();
    if (r === markerRegion) return;
    setActive(r.id);
    ws.setTime(r.start);
  });
  regions.on('region-removed', (r) => {
    if (segs.has(r.id)) {
      segs.delete(r.id);
      if (activeId === r.id) activeId = null;
      renderList();
    }
  });
  regions.on('region-out', (r) => {
    if (loop && r.id === activeId && ws.isPlaying()) r.play();
  });

  ws.on('timeupdate', (t) => { $('curTime').textContent = fmt(t); placeKnob(); });
  ws.on('scroll', placeKnob);
  ws.on('zoom', () => requestAnimationFrame(placeKnob));
  ws.on('redrawcomplete', placeKnob);
  ws.on('ready', placeKnob);
  setupScrub();
  ws.on('play', () => setPlayIcon(true));
  ws.on('pause', () => setPlayIcon(false));
  ws.on('finish', () => setPlayIcon(false));

  // Ctrl/⌘ + 휠로 확대·축소
  $('waveform').addEventListener('wheel', (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    const z = $('zoom');
    z.value = Math.max(0, Math.min(1000, Number(z.value) - Math.sign(e.deltaY) * 60));
    applyZoom();
  }, { passive: false });
}

// ------------------------------------------------------------------ 재생 위치 꼭지 (파형 위 띠에서 잡아 끌기)

function waveGeom() {
  const wrap = ws.getWrapper();
  const full = wrap ? wrap.scrollWidth || wrap.clientWidth : $('waveform').clientWidth;
  return { full: full || 1, scroll: ws.getScroll() || 0 };
}

function placeKnob() {
  const knob = $('scrubKnob');
  if (!ws || !media || !media.duration || !media.hasAudio) { knob.style.display = 'none'; return; }
  const { full, scroll } = waveGeom();
  const x = (ws.getCurrentTime() / media.duration) * full - scroll;
  const w = $('scrubTrack').clientWidth;
  knob.style.display = x < -2 || x > w + 2 ? 'none' : 'block';
  knob.style.left = `${Math.max(0, Math.min(w, x))}px`;
}

function setupScrub() {
  const track = $('scrubTrack');
  const knob = $('scrubKnob');
  let dragging = false;
  const timeAt = (clientX) => {
    const r = track.getBoundingClientRect();
    const { full, scroll } = waveGeom();
    const x = Math.max(0, Math.min(r.width, clientX - r.left));
    return Math.max(0, Math.min(media.duration, ((x + scroll) / full) * media.duration));
  };
  const move = (e) => {
    if (!dragging) return;
    e.preventDefault();
    ws.setTime(timeAt(e.clientX));
    placeKnob();
  };
  const end = (e) => {
    if (!dragging) return;
    dragging = false;
    knob.classList.remove('dragging');
    try { track.releasePointerCapture(e.pointerId); } catch (_) {}
  };
  // 띠 어디를 눌러도 그 위치로 가고, 누른 채 끌면 따라온다
  track.addEventListener('pointerdown', (e) => {
    if (!media || !media.hasAudio) return;
    e.preventDefault();
    dragging = true;
    knob.classList.add('dragging');
    try { track.setPointerCapture(e.pointerId); } catch (_) {}
    ws.setTime(timeAt(e.clientX));
    placeKnob();
  });
  track.addEventListener('pointermove', move);
  track.addEventListener('pointerup', end);
  track.addEventListener('pointercancel', end);
}

function setPlayIcon(playing) {
  document.querySelector('.i-play').classList.toggle('hidden', playing);
  document.querySelector('.i-pause').classList.toggle('hidden', !playing);
}

function fitPx() {
  if (!media || !media.duration) return 1;
  const w = $('waveform').clientWidth || 800;
  return w / media.duration;
}

function applyZoom() {
  if (!ws || !media) return;
  const v = Number($('zoom').value) / 1000;
  const fit = fitPx();
  const max = Math.max(fit, MAX_PX_PER_SEC);
  const px = v === 0 ? 0 : fit * Math.pow(max / fit, v);
  ws.zoom(px);
}

// ------------------------------------------------------------------ 구간

function registerSeg(r) {
  segNo++;
  const color = COLORS[(segNo - 1) % COLORS.length];
  r.setOptions({ color: hexA(color, 0.14), content: String(segNo) });
  segs.set(r.id, { region: r, name: `구간 ${segNo}`, color, no: segNo });
  setActive(r.id);
  renderList();
}

function hexA(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`;
}

function sortedSegs() {
  return [...segs.values()].sort((a, b) => a.region.start - b.region.start);
}

function setActive(id) {
  activeId = id;
  for (const s of segs.values()) {
    s.region.setOptions({ color: hexA(s.color, s.region.id === id ? 0.3 : 0.14) });
  }
  document.querySelectorAll('.seg').forEach((el) => el.classList.toggle('active', el.dataset.id === id));
}

function addSegment(start, end, name) {
  const r = regions.addRegion({ start, end });
  // region-created에서 등록됨
  if (name && segs.has(r.id)) {
    segs.get(r.id).name = name;
    renderList();
  }
  return r;
}

const ICON_PLAY = '<svg viewBox="0 0 24 24"><path d="M7 4v16l13-8z"/></svg>';
const ICON_DEL = '<svg viewBox="0 0 24 24"><path d="M6 7h12l-1 13H7zM9 4h6l1 2H8z"/></svg>';

function renderList() {
  const list = $('segList');
  list.innerHTML = '';
  const arr = sortedSegs();
  for (const s of arr) {
    const r = s.region;
    const row = document.createElement('div');
    row.className = 'seg' + (r.id === activeId ? ' active' : '');
    row.dataset.id = r.id;
    row.innerHTML = `
      <span class="dot" style="background:${s.color}"></span>
      <input type="text" class="name" spellcheck="false" />
      <input type="text" class="time start" spellcheck="false" />
      <span class="to">~</span>
      <input type="text" class="time end" spellcheck="false" />
      <span class="len"></span>
      <span class="acts">
        <button class="play" title="이 구간 듣기">${ICON_PLAY}</button>
        <button class="del" title="구간 지우기">${ICON_DEL}</button>
      </span>`;
    const nameEl = row.querySelector('.name');
    nameEl.value = s.name;
    nameEl.addEventListener('input', () => (s.name = nameEl.value));
    for (const cls of ['start', 'end']) {
      const el = row.querySelector('.' + cls);
      const commit = () => {
        const v = parseTime(el.value);
        let start = r.start;
        let end = r.end;
        if (cls === 'start') start = v;
        else end = v;
        if (!isFinite(v) || start < 0 || end > media.duration + 0.001 || end - start < MIN_LEN) {
          el.classList.add('bad');
          toast('시간을 다시 확인해 주세요. (예: 1:23.5 또는 83.5)');
          setTimeout(() => { el.classList.remove('bad'); updateRow(r); }, 900);
          return;
        }
        r.setOptions({ start, end: Math.min(end, media.duration) });
        updateRow(r);
      };
      el.addEventListener('change', commit);
      el.addEventListener('keydown', (e) => { if (e.key === 'Enter') el.blur(); });
    }
    row.querySelector('.play').addEventListener('click', (e) => {
      e.stopPropagation();
      setActive(r.id);
      r.play(!loop);
    });
    row.querySelector('.del').addEventListener('click', (e) => {
      e.stopPropagation();
      r.remove();
    });
    row.addEventListener('mousedown', (e) => {
      if (e.target.closest('input,button')) { setActive(r.id); return; }
      setActive(r.id);
      ws.setTime(r.start);
    });
    list.appendChild(row);
    fillRow(row, r);
  }
  $('segCount').textContent = arr.length;
  $('segEmpty').classList.toggle('hidden', arr.length > 0);
  updateTarget();
}

function fillRow(row, r) {
  const st = row.querySelector('.start');
  const en = row.querySelector('.end');
  if (document.activeElement !== st) st.value = fmt(r.start);
  if (document.activeElement !== en) en.value = fmt(r.end);
  row.querySelector('.len').textContent = fmtLen(r.end - r.start);
  updateCompress();
}

function updateRow(r) {
  const row = document.querySelector(`.seg[data-id="${CSS.escape(r.id)}"]`);
  if (row) fillRow(row, r);
}

function clearSegments() {
  for (const s of [...segs.values()]) s.region.remove();
  segs.clear();
  segNo = 0;
  activeId = null;
  clearMarker();
  renderList();
}

function clearMarker() {
  pendingIn = null;
  if (markerRegion) {
    markerRegion.remove();
    markerRegion = null;
  }
}

function markIn() {
  if (!media) return;
  const t = ws.getCurrentTime();
  clearMarker();
  pendingIn = t;
  creatingMarker = true;
  markerRegion = regions.addRegion({ start: t, color: '#ff8a3d', content: '시작', drag: false });
  creatingMarker = false;
  toast(`시작 ${fmt(t)} — 끝 지점에서 O를 누르세요`);
}

function markOut() {
  if (!media) return;
  const t = ws.getCurrentTime();
  if (pendingIn == null) {
    toast('먼저 I(시작 표시)를 눌러 주세요');
    return;
  }
  if (t - pendingIn < MIN_LEN) {
    toast('끝은 시작보다 뒤여야 해요');
    return;
  }
  const start = pendingIn;
  clearMarker();
  addSegment(start, t);
}

function nudge(which, delta) {
  const s = segs.get(activeId);
  if (!s) return false;
  const r = s.region;
  if (which === 'start') {
    const v = Math.max(0, Math.min(r.end - MIN_LEN, r.start + delta));
    r.setOptions({ start: v });
    ws.setTime(v);
  } else {
    const v = Math.min(media.duration, Math.max(r.start + MIN_LEN, r.end + delta));
    r.setOptions({ end: v });
    ws.setTime(Math.max(r.start, v - 1));
  }
  updateRow(r);
  return true;
}

function togglePlay() {
  if (!media) return;
  const s = segs.get(activeId);
  if (!ws.isPlaying() && loop && s) {
    const t = ws.getCurrentTime();
    if (t < s.region.start || t >= s.region.end - 0.02) s.region.play();
    else ws.play();
    return;
  }
  ws.playPause();
}

function setLoop(v) {
  loop = v;
  $('btnLoop').classList.toggle('on', loop);
  if (loop && !segs.get(activeId)) toast('구간을 하나 고르면 그 구간만 반복해서 들려줘요');
}

// ------------------------------------------------------------------ 파일 열기

async function openFile(file) {
  if (!file || exporting) return;
  if (segs.size && !confirm('지금 고른 구간이 지워져요. 새 파일을 열까요?')) return;

  showWork();
  hideResult();
  subsData = null;
  burnFrame = null;
  if ($('subsResult')) { renderSubs(); subsStatus(''); }
  if (ws) ws.pause();
  clearSegments();
  $('waveLoading').classList.remove('hidden');
  $('waveLoadingText').textContent = '파일을 읽는 중…';

  let info;
  try {
    info = await koe.probe(file);
  } catch (e) {
    $('waveLoading').classList.add('hidden');
    showError(cleanErr(e));
    if (!media) showEmpty();
    return;
  }
  media = info;
  renderFileHead();
  if (IS_WEB && IS_TOUCH && !(koe.hasChip && koe.hasChip()) && info.size > ((koe.limits || {}).phoneHeavyFileBytes || 500 * 1024 * 1024)) {
    showPcAddress();
    $('pcAdviceText').textContent = `큰 파일(${bytesText(info.size)})이라 휴대폰에서는 파형을 그리고 내보내는 데 오래 걸릴 수 있어요.\n소리만 뽑기나 짧은 구간은 휴대폰에서도 괜찮아요. 긴 영상을 다시 만들거나 줄이는 일은 노트북·데스크톱에서 아래 주소로 해 주세요.`;
  }
  $('totTime').textContent = fmt(info.duration);
  $('curTime').textContent = fmt(0);

  const kindBtnAudio = document.querySelector('[data-kind="audio"]');
  const kindBtnVideo = document.querySelector('[data-kind="video"]');
  kindBtnAudio.disabled = !info.hasAudio;
  kindBtnVideo.disabled = !info.hasVideo;
  if (!info.hasVideo && settings.kind === 'video') setKind('audio');
  else if (!info.hasAudio) setKind('video');
  else setKind(settings.kind);

  if (!info.hasAudio) {
    $('waveLoadingText').textContent = '이 영상에는 소리가 없어요. 형식 바꾸기만 할 수 있어요.';
    $('waveLoading').querySelector('.spinner').classList.add('hidden');
    ws.empty && ws.empty();
    return;
  }
  $('waveLoading').querySelector('.spinner').classList.remove('hidden');
  $('waveLoadingText').textContent = '파형을 그리는 중… 0%';

  try {
    const prep = await koe.prepare(file, info.duration);
    if (media !== info) return; // 그 사이 다른 파일을 열었음
    info.previewUrl = prep.previewUrl;
    await ws.load(prep.previewUrl, [prep.peaks], info.duration);
    $('zoom').value = 0;
    applyZoom();
  } catch (e) {
    if (e && /취소/.test(String(e.message))) return;
    showError(cleanErr(e));
  } finally {
    if (media === info) $('waveLoading').classList.add('hidden');
  }
}

function cleanErr(e) {
  const m = String((e && e.message) || e || '');
  // Electron이 붙이는 앞부분을 떼어 낸다
  return m.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

function renderFileHead() {
  $('fileHead').classList.remove('hidden');
  $('btnOpenOther').classList.remove('hidden');
  $('fileName').textContent = media.name;
  $('fileName').title = media.file;
  const chips = [];
  chips.push(`<span class="chip kind">${media.hasVideo ? '영상' : '오디오'}</span>`);
  chips.push(`<span class="chip">${fmt(media.duration)}</span>`);
  if (media.video) chips.push(`<span class="chip">${media.video.codec.toUpperCase()}${media.video.width ? ` · ${media.video.width}×${media.video.height}` : ''}</span>`);
  if (media.audio) {
    const ch = media.audio.channels === 1 ? '모노' : media.audio.channels === 2 ? '스테레오' : media.audio.channels ? `${media.audio.channels}채널` : '';
    chips.push(`<span class="chip">${media.audio.codec.replace(/^pcm_.*/, 'PCM').toUpperCase()}${media.audio.sampleRate ? ` · ${(media.audio.sampleRate / 1000).toFixed(1)}kHz` : ''}${ch ? ` · ${ch}` : ''}</span>`);
  }
  chips.push(`<span class="chip">${fmtSize(media.size)}</span>`);
  $('fileChips').innerHTML = chips.join('');
}

function showWork() {
  $('emptyView').classList.add('hidden');
  $('workView').classList.remove('hidden');
}
function showEmpty() {
  $('emptyView').classList.remove('hidden');
  $('workView').classList.add('hidden');
  $('fileHead').classList.add('hidden');
  $('btnOpenOther').classList.add('hidden');
}

async function pickAndOpen() {
  const f = await koe.openFileDialog();
  if (f) openFile(f);
}

// ------------------------------------------------------------------ 내보내기 설정

const QUALITY = {
  mp3: [[320, '320kbps (가장 좋음)'], [256, '256kbps'], [192, '192kbps'], [128, '128kbps (작은 용량)']],
  m4a: [[256, '256kbps (가장 좋음)'], [192, '192kbps'], [128, '128kbps (작은 용량)']],
  aac: [[256, '256kbps (가장 좋음)'], [192, '192kbps'], [128, '128kbps (작은 용량)']],
  wav: [[16, '16bit (일반)'], [24, '24bit (스튜디오 납품용)']],
};

function fillQuality() {
  const fmtV = $('aFormat').value;
  const sel = $('aQuality');
  sel.innerHTML = '';
  for (const [v, label] of QUALITY[fmtV]) {
    const o = document.createElement('option');
    o.value = v;
    o.textContent = label;
    sel.appendChild(o);
  }
  const cur = fmtV === 'wav' ? settings.audio.bitDepth : settings.audio.bitrate;
  if ([...sel.options].some((o) => Number(o.value) === cur)) sel.value = String(cur);
  else {
    sel.selectedIndex = 0;
    readAudioOpts();
  }
}

function readAudioOpts() {
  const f = $('aFormat').value;
  settings.audio.format = f;
  if (f === 'wav') settings.audio.bitDepth = Number($('aQuality').value);
  else settings.audio.bitrate = Number($('aQuality').value);
  settings.audio.sampleRate = Number($('aRate').value);
  settings.audio.channels = Number($('aChannels').value);
  koe.setSettings(settings);
}

function readVideoOpts() {
  settings.video.format = $('vFormat').value;
  settings.video.mode = $('vMode').value;
  const t = parseFloat(String($('cTarget').value).replace(',', '.'));
  settings.video.compress = {
    level: $('cLevel').value,
    targetMB: isFinite(t) && t > 0 ? t : (settings.video.compress && settings.video.compress.targetMB) || 50,
  };
  koe.setSettings(settings);
  updateTarget();
}

function fmtMB(bytes) {
  const mb = bytes / 1024 / 1024;
  if (mb >= 1024) return (mb / 1024).toFixed(1) + 'GB';
  return (mb >= 10 ? Math.round(mb) : mb.toFixed(1)) + 'MB';
}

// 용량 줄이기 칸 보이기·예상 크기 계산
function updateCompress() {
  const on = settings.kind === 'video' && settings.video.mode === 'compress';
  const c = settings.video.compress || { level: 'balanced', targetMB: 50 };
  document.querySelectorAll('.compress-only').forEach((el) => el.classList.toggle('hide', !on));
  $('cTargetWrap').classList.toggle('hide', !on || c.level !== 'target');
  const est = $('cEstimate');
  est.classList.remove('warn');
  if (!on || !media || !window.KoeCore) { est.textContent = ''; return; }
  const parts = segs.size
    ? sortedSegs().map((s) => Math.max(0.01, Math.min(s.region.end, media.duration) - s.region.start))
    : [media.duration];
  const total = parts.reduce((a, b) => a + b, 0) || 1;
  let bytes = 0;
  let tooSmall = false;
  let size = null;
  for (const len of parts) {
    const opts = { ...c };
    if (c.level === 'target') opts.targetMB = (c.targetMB * len) / total;
    const plan = window.KoeCore.compressPlan(media, len, opts, media.size, media.duration);
    bytes += plan.estimateBytes;
    tooSmall = tooSmall || plan.tooSmall;
    size = plan.size;
  }
  const src = segs.size ? (media.size * total) / media.duration : media.size;
  const res = size ? ` · 화면 ${size.w}×${size.h}` : '';
  const head = c.level === 'target' ? '목표 크기' : '예상 크기';
  est.textContent = `${head}: 약 ${fmtMB(bytes)} (지금 ${fmtMB(src)})${res}` + (c.level === 'target' ? '' : ' — 영상에 따라 달라지는 어림값이에요');
  if (c.level === 'target' && c.targetMB < 1) {
    est.textContent += '\n1MB보다 작게는 만들 수 없어서 1MB로 맞춰요.';
    est.classList.add('warn');
  } else if (tooSmall) {
    est.textContent += '\n목표 용량이 너무 작아서 화질이 많이 떨어질 수 있어요.';
    est.classList.add('warn');
  }
  if (bytes >= src * 0.75) {
    est.textContent += c.level === 'target'
      ? '\n지금 파일이 이미 목표보다 작거나 비슷해서, 줄일 필요가 없을 수 있어요.'
      : '\n지금 파일이 이미 가벼운 편이라 많이 줄지 않을 수 있어요.';
    est.classList.add('warn');
  }
}

function setKind(kind) {
  settings.kind = kind;
  koe.setSettings(settings);
  document.querySelectorAll('#kindCtrl button').forEach((b) => b.classList.toggle('on', b.dataset.kind === kind));
  $('audioOpts').classList.toggle('hidden', kind !== 'audio');
  $('videoOpts').classList.toggle('hidden', kind !== 'video');
  updateTarget();
}

function outDir() {
  return settings.kind === 'video' ? settings.videoDir : settings.audioDir;
}

function updateTarget() {
  const n = segs.size;
  const join = !!settings.join && n > 1;
  $('joinLine').classList.toggle('hidden', n < 2);
  document.querySelectorAll('#joinCtrl button').forEach((b) => b.classList.toggle('on', (b.dataset.join === '1') === !!settings.join));
  $('targetText').textContent = !n ? '파일 전체'
    : n === 1 ? '구간 1개'
    : join ? `구간 ${n}개 → 이어 붙여 파일 1개 (시간 순서대로)`
    : `구간 ${n}개 → 파일 ${n}개`;
  $('outDir').textContent = outDir();
  $('outDir').title = outDir();
  $('vNote').classList.toggle('hidden', !(n && settings.kind === 'video' && settings.video.mode === 'fast'));
  updateCompress();
}

function hideResult() {
  if ($('pcAdvice')) $('pcAdvice').classList.add('hidden');
  $('doneBox').classList.add('hidden');
  $('errorBox').classList.add('hidden');
}

function showError(msg, detail) {
  const box = $('errorBox');
  box.innerHTML = '';
  box.appendChild(document.createTextNode(msg));
  if (detail) {
    const d = document.createElement('details');
    d.innerHTML = '<summary>자세한 내용</summary>';
    const pre = document.createElement('div');
    pre.textContent = detail;
    d.appendChild(pre);
    box.appendChild(d);
  }
  box.classList.remove('hidden');
}

// 휴대폰에서 일의 양(720p 1초 = 1)을 걸리는 시간으로 아주 넓게 어림 (휴대폰은 1초 영상에 대략 3~6초)
function roughTime(work) {
  const lo = Math.max(1, Math.round((work * 3) / 60));
  const hi = Math.max(lo + 1, Math.round((work * 6) / 60));
  if (hi >= 120) return `${Math.round(lo / 60)}~${Math.round(hi / 60)}시간`;
  return `${lo}~${hi}분`;
}
function bytesText(b) {
  return b >= 1024 * 1024 * 1024 ? `${(b / 1024 / 1024 / 1024).toFixed(1)}GB` : `${Math.max(1, Math.round(b / 1024 / 1024))}MB`;
}
function etaText(sec) {
  if (sec == null) return '';
  if (sec < 60) return ' · 남은 시간 1분 이내';
  const m = Math.round(sec / 60);
  if (m < 60) return ` · 남은 시간 약 ${m}분`;
  const h = Math.floor(m / 60);
  const r = m % 60;
  return ` · 남은 시간 약 ${h}시간${r ? ` ${r}분` : ''}`;
}

let phoneAcked = false;   // 이번 내보내기에서 휴대폰 경고를 이미 보고 '그래도 하기'를 눌렀는지
let longWarned = false;

function askPhoneOrPc(text) {
  return new Promise((resolve) => {
    $('pcAdviceText').textContent = text;
    $('pcAdviceAsk').classList.remove('hidden');
    $('pcAdviceAddr').classList.add('hidden');
    $('pcAdvice').classList.remove('hidden');
    const done = (v) => {
      $('btnStayPhone').onclick = null;
      $('btnGoPc').onclick = null;
      if (v) $('pcAdvice').classList.add('hidden');
      else showPcAddress();
      resolve(v);
    };
    $('btnStayPhone').onclick = () => done(true);
    $('btnGoPc').onclick = () => done(false);
    $('pcAdvice').scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
}

function showPcAddress() {
  $('pcAdviceText').textContent = '노트북이나 데스크톱 브라우저에서 아래 주소를 열고, 같은 파일을 넣어 주세요.\n파일은 카카오톡 나에게 보내기·에어드롭·클라우드 등으로 옮길 수 있어요.';
  $('pcAdviceAsk').classList.add('hidden');
  $('pcAdviceAddr').classList.remove('hidden');
  $('pcAdvice').classList.remove('hidden');
}

// 지금 화면에서 고른 것으로 작업 내용(구간·형식·이어 붙이기)을 만든다 — 내보내기와 자막이 함께 쓴다
function currentJob() {
  const segments = sortedSegs().map((s) => ({
    start: s.region.start,
    end: Math.min(s.region.end, media.duration),
    name: s.name,
  }));
  const job = {
    input: media.file,
    outDir: outDir(),
    baseName: media.base,
    duration: media.duration,
    info: { video: media.video, audio: media.audio },
    size: media.size,
    kind: settings.kind,
    audio: { ...settings.audio },
    video: { ...settings.video },
    segments,
    join: !!settings.join && segments.length > 1,
  };
  if (job.audio.sampleRate === 0) delete job.audio.sampleRate;
  if (job.audio.channels === 0) delete job.audio.channels;
  return job;
}

async function doExport(override) {
  if (!media || exporting || subsBusy) return;
  hideResult();
  if (ws.isPlaying()) ws.pause();
  const job = override || currentJob();

  // 휴대폰에서 오래 걸리거나 무거운 작업이면 먼저 컴퓨터를 권한다
  phoneAcked = false;
  if (IS_WEB && IS_TOUCH && window.KoeCore && KoeCore.estimateWork) {
    const L = koe.limits || {};
    const est = KoeCore.estimateWork(job);
    // 영상 칩으로 할 수 있으면 지금 엔진보다 20배쯤 빠르다 (아이폰 시험: 25배)
    if (koe.usesChip && koe.usesChip(job)) est.work /= 20;
    const heavyWork = est.work > (L.phoneHeavyWork || 90);
    const heavyOut = est.outBytes > (L.phoneHeavyOutBytes || 600 * 1024 * 1024);
    if (heavyWork || heavyOut) {
      const why = [];
      if (heavyWork) why.push(`영상을 새로 만드는 양이 많아서 휴대폰에서는 ${roughTime(est.work)} 걸릴 수 있어요.`);
      if (heavyOut) why.push(`결과 파일이 ${bytesText(est.outBytes)}쯤 될 것 같아서 휴대폰 메모리가 모자랄 수 있어요.`);
      const go = await askPhoneOrPc(
        why.join('\n') + '\n노트북·데스크톱 브라우저에서 같은 주소로 열면 훨씬 빠르고 안전해요.' +
        '\n휴대폰에서 하실 땐 끝날 때까지 이 화면을 켜 두세요. 다른 앱으로 가면 멈출 수 있어요.'
      );
      if (!go) return;
      phoneAcked = true;
    }
  }

  exporting = true;
  longWarned = false;
  $('pcAdvice').classList.add('hidden');
  $('progressLong').classList.add('hidden');
  $('btnExport').disabled = true;
  $('progressBox').classList.remove('hidden');
  $('progressFill').style.width = '0%';
  $('progressText').textContent = '준비 중…';

  const r = await koe.exportJob(job);
  exporting = false;
  $('btnExport').disabled = false;
  $('progressBox').classList.add('hidden');

  if (!r.ok) {
    if (r.cancelled) toast('내보내기를 취소했어요');
    else showError(r.message, r.detail);
    return;
  }
  lastOutputs = r.outputs;
  $('doneTitle').textContent = `${r.outputs.length}개 파일을 만들었어요` + (r.notes.length ? ` — ${r.notes.join(' ')}` : '');
  const ul = $('doneList');
  ul.innerHTML = '';
  for (const p of r.outputs) {
    const li = document.createElement('li');
    li.textContent = p.split(/[\\/]/).pop();
    li.title = IS_WEB ? '눌러서 받기' : p;
    if (IS_WEB) {
      const b = document.createElement('span');
      b.className = 'get';
      b.textContent = '받기';
      li.prepend(b);
    }
    li.addEventListener('click', () => koe.showFile(p));
    ul.appendChild(li);
  }
  $('doneBox').classList.remove('hidden');
}

// ------------------------------------------------------------------ 연결

function bind() {
  $('btnOpen').addEventListener('click', pickAndOpen);
  $('btnOpenOther').addEventListener('click', pickAndOpen);
  koe.onMenu((m) => { if (m === 'open') pickAndOpen(); });

  $('btnPlay').addEventListener('click', togglePlay);
  $('btnToStart').addEventListener('click', () => ws && ws.setTime(0));
  $('btnMarkIn').addEventListener('click', markIn);
  $('btnMarkOut').addEventListener('click', markOut);
  $('btnLoop').addEventListener('click', () => setLoop(!loop));
  $('zoom').addEventListener('input', applyZoom);
  $('btnZoomIn').addEventListener('click', () => { $('zoom').value = Math.min(1000, Number($('zoom').value) + 100); applyZoom(); });
  $('btnZoomOut').addEventListener('click', () => { $('zoom').value = Math.max(0, Number($('zoom').value) - 100); applyZoom(); });

  $('btnAddSeg').addEventListener('click', () => {
    if (!media) return;
    const s = parseTime($('addStart').value);
    const e = parseTime($('addEnd').value);
    if (!isFinite(s) || !isFinite(e) || s < 0 || e - s < MIN_LEN || s >= media.duration) {
      toast('시작과 끝 시간을 확인해 주세요. (예: 1:23.5 ~ 1:30)');
      return;
    }
    addSegment(s, Math.min(e, media.duration));
    $('addStart').value = '';
    $('addEnd').value = '';
    $('addStart').focus();
  });
  for (const id of ['addStart', 'addEnd']) {
    $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btnAddSeg').click(); });
  }
  $('btnClearSegs').addEventListener('click', () => {
    if (!segs.size) return;
    if (confirm('구간을 모두 지울까요?')) clearSegments();
  });

  document.querySelectorAll('#kindCtrl button').forEach((b) =>
    b.addEventListener('click', () => !b.disabled && setKind(b.dataset.kind)));
  $('aFormat').addEventListener('change', () => { fillQuality(); readAudioOpts(); });
  for (const id of ['aQuality', 'aRate', 'aChannels']) $(id).addEventListener('change', readAudioOpts);
  for (const id of ['vFormat', 'vMode', 'cLevel']) $(id).addEventListener('change', readVideoOpts);
  $('cTarget').addEventListener('input', readVideoOpts);

  document.querySelectorAll('#joinCtrl button').forEach((b) =>
    b.addEventListener('click', () => {
      settings.join = b.dataset.join === '1';
      koe.setSettings(settings);
      updateTarget();
    }));

  $('btnPickDir').addEventListener('click', async () => {
    const d = await koe.pickFolder(outDir());
    if (!d) return;
    if (settings.kind === 'video') settings.videoDir = d;
    else settings.audioDir = d;
    koe.setSettings(settings);
    updateTarget();
  });

  $('btnExport').addEventListener('click', () => doExport());
  $('btnCancel').addEventListener('click', () => koe.cancel());
  $('btnOpenOut').addEventListener('click', () => koe.openFolder(outDir()));
  $('btnCoCasting').addEventListener('click', () => koe.openCoCasting(lastOutputs[0]));

  if (koe.onStatus) {
    koe.onStatus((t) => {
      if (!$('waveLoading').classList.contains('hidden')) $('waveLoadingText').textContent = t;
    });
  }
  koe.onPrepareProgress((v) => {
    if (!$('waveLoading').classList.contains('hidden')) {
      $('waveLoadingText').textContent = `파형을 그리는 중… ${Math.round(v * 100)}%`;
    }
  });
  koe.onExportProgress((p) => {
    $('progressFill').style.width = `${(p.overall * 100).toFixed(1)}%`;
    const pre = p.count > 1 ? `${p.index + 1}/${p.count}번째 파일 ` : '';
    $('progressText').textContent = `${pre}만드는 중… ${Math.round(p.overall * 100)}%${etaText(p.eta)}`;
    // 휴대폰에서 하다 보니 오래 걸릴 것 같으면 한 번 알려 준다
    const L = koe.limits || {};
    if (IS_WEB && IS_TOUCH && !longWarned && p.eta != null && p.eta > (L.phoneLongEtaSeconds || 600)) {
      longWarned = true;
      const el = $('progressLong');
      el.textContent = (phoneAcked ? '예상보다 오래 걸리고 있어요.' : '휴대폰에서는 꽤 오래 걸리는 작업이에요.') +
        '\n끝날 때까지 이 화면을 켜 두세요. 다른 앱으로 가거나 화면이 꺼지면 멈출 수 있어요.' +
        "\n노트북·데스크톱에서 cokoe.kr/koecut 을 열면 훨씬 빨라요. 그렇게 하시려면 '취소'를 누르세요.";
      el.classList.remove('hidden');
    }
  });
  $('btnCopyAddr').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText('https://cokoe.kr/koecut'); toast('주소를 복사했어요'); }
    catch (_) { toast('cokoe.kr/koecut'); }
  });

  // 끌어다 놓기
  let dragDepth = 0;
  document.addEventListener('dragenter', (e) => {
    if (![...(e.dataTransfer?.types || [])].includes('Files')) return;
    e.preventDefault();
    dragDepth++;
    $('dragCover').classList.remove('hidden');
  });
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) $('dragCover').classList.add('hidden');
  });
  document.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    $('dragCover').classList.add('hidden');
    const f = e.dataTransfer.files && e.dataTransfer.files[0];
    if (!f) {
      toast('파일만 끌어다 놓을 수 있어요');
      return;
    }
    let p = '';
    try { p = koe.pathForFile(f); } catch (_) {}
    if (!p) {
      // 사진 앱·브라우저에서 끌어온 것처럼 실제 파일 위치가 없는 경우
      toast("이 파일은 끌어다 놓을 수 없어요. '파일 고르기'로 열어 주세요");
      return;
    }
    openFile(p);
  });

  // 단축키
  document.addEventListener('keydown', (e) => {
    const tag = (e.target && e.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    if (!media || !ws) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key;
    if (k === ' ') { e.preventDefault(); togglePlay(); }
    else if (k === 'i' || k === 'I' || k === 'ㅑ') { e.preventDefault(); markIn(); }
    else if (k === 'o' || k === 'O' || k === 'ㅐ') { e.preventDefault(); markOut(); }
    else if (k === 'l' || k === 'L' || k === 'ㅣ') { e.preventDefault(); setLoop(!loop); }
    else if (k === 'ArrowLeft' || k === 'ArrowRight') {
      e.preventDefault();
      const d = k === 'ArrowLeft' ? -NUDGE : NUDGE;
      if (!nudge(e.shiftKey ? 'end' : 'start', d)) {
        ws.setTime(Math.max(0, Math.min(media.duration, ws.getCurrentTime() + (k === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 5 : 1))));
      }
    }
    else if (k === 'Delete' || k === 'Backspace') {
      const s = segs.get(activeId);
      if (s) { e.preventDefault(); s.region.remove(); }
    }
    else if (k === 'Escape') { clearMarker(); setActive(null); }
    else if (k === 'Home') { ws.setTime(0); }
    else if (k === '+' || k === '=') { $('btnZoomIn').click(); }
    else if (k === '-' || k === '_') { $('btnZoomOut').click(); }
  });

  window.addEventListener('resize', () => applyZoom());
}

// ------------------------------------------------------------------ 자막 (웹앱)

const SUBS_OK_KEY = 'koecut-subs-consent-v1';
let subsBusy = false;
let subsUser = null;
let subsData = null;   // [{ stem, cues }]
let subsTab = 0;

function subsStatus(text, err) {
  const el = $('subsStatus');
  el.textContent = text || '';
  el.classList.toggle('err', !!err);
  el.classList.toggle('hidden', !text);
}
function srtTime(t) {
  const ms = Math.max(0, Math.round(t * 1000));
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
}
function renderSubsUser() {
  const el = $('subsUser');
  el.innerHTML = '';
  if (!subsUser) return;
  el.textContent = subsUser.email || '로그인됨';
  const a = document.createElement('a');
  a.href = '#';
  a.textContent = '로그아웃';
  a.onclick = (e) => { e.preventDefault(); koe.subs.signOut(); };
  el.appendChild(a);
}
function renderSubs() {
  if (!subsData) { $('subsResult').classList.add('hidden'); return; }
  const tabs = $('subsTabs');
  tabs.innerHTML = '';
  if (subsData.length > 1) {
    subsData.forEach((it, i) => {
      const b = document.createElement('button');
      b.textContent = it.stem.replace(/^.*?_(?=[^_]+$)/, '') || `파일 ${i + 1}`;
      b.title = it.stem;
      b.className = i === subsTab ? 'on' : '';
      b.onclick = () => { subsTab = i; renderSubs(); };
      tabs.appendChild(b);
    });
  }
  const it = subsData[subsTab];
  const ol = $('subsList');
  ol.innerHTML = '';
  if (!it.cues.length) {
    const li = document.createElement('li');
    li.textContent = '알아들은 말이 없어요. 말하는 언어를 확인해 주세요.';
    ol.appendChild(li);
  }
  it.cues.forEach((c) => {
    const li = document.createElement('li');
    const t = document.createElement('span');
    t.className = 't';
    t.textContent = `${fmt(c.s)} → ${fmt(c.e)}`;
    t.title = '눌러서 이 자리 듣기';
    t.onclick = () => { if (ws) { ws.setTime(c.at); ws.play(); } grabFrame(c.at + 0.05); };
    const ta = document.createElement('textarea');
    ta.value = c.t;
    ta.rows = 1;
    ta.oninput = () => { c.t = ta.value; drawBurnPreview(); };
    li.append(t, ta);
    ol.appendChild(li);
  });
  $('subsResult').classList.remove('hidden');
  syncBurnCtrls();
  grabFrame(ws ? ws.getCurrentTime() : 0);
  drawBurnPreview();
}
function toSrt(cues) {
  return cues.filter((c) => c.t.trim()).map((c, i) => `${i + 1}\n${srtTime(c.s)} --> ${srtTime(c.e)}\n${c.t.trim()}\n`).join('\n');
}
async function runSubs() {
  if (!media || subsBusy || exporting) return;
  if (!media.hasAudio) { subsStatus('이 파일에는 소리가 없어서 자막을 만들 수 없어요.', true); return; }
  subsBusy = true;
  $('btnSubs').disabled = true;
  $('btnExport').disabled = true;
  subsStatus('준비 중…');
  try {
    const r = await koe.subs.make(currentJob(), $('subsLang').value, (t) => subsStatus(t));
    subsData = r.items;
    subsTab = 0;
    renderSubs();
    const n = r.items.reduce((t, it) => t + it.cues.length, 0);
    subsStatus(n
      ? `자막 ${n}줄을 만들었어요. 틀린 글자는 바로 고칠 수 있어요. 시간을 누르면 그 자리를 들려줘요.`
      : '알아들은 말이 없어요. 말하는 언어가 맞는지, 말소리가 들어 있는지 확인해 주세요.', !n);
    $('subsLeft').textContent = `오늘 남은 자막 시간 ${Math.floor(r.leftSec / 60)}분`;
  } catch (e) {
    if (e && e.code === 'login') { $('subsConsent').classList.remove('hidden'); $('btnSubsYes').textContent = '구글로 로그인'; }
    subsStatus((e && e.message) || '자막을 만들지 못했어요.', true);
  } finally {
    subsBusy = false;
    $('btnSubs').disabled = false;
    $('btnExport').disabled = false;
  }
}
// ---- 자막 넣기 설정·미리보기
function burnStyle() {
  const b = settings.burn || {};
  return { pos: b.pos || 'bottom', font: b.font || 'noto', size: b.size || 'm', box: !!b.box };
}
let burnFrame = null;      // 미리보기용 영상 한 장
let burnVideo = null;
function grabFrame(t) {
  if (!media || !media.hasVideo || !media.previewUrl) return;
  if (!burnVideo) {
    burnVideo = document.createElement('video');
    burnVideo.muted = true; burnVideo.playsInline = true; burnVideo.preload = 'auto';
    burnVideo.addEventListener('seeked', () => { burnFrame = burnVideo; drawBurnPreview(); });
    burnVideo.addEventListener('loadeddata', () => { try { burnVideo.currentTime = burnVideo._want || 0; } catch (_) {} });
  }
  burnVideo._want = t;
  if (burnVideo.src !== media.previewUrl) { burnVideo.src = media.previewUrl; burnFrame = null; }
  else { try { burnVideo.currentTime = t; } catch (_) {} }
}
function previewText() {
  if (!subsData) return '자막이 이렇게 들어가요';
  const it = subsData[subsTab];
  const now = ws ? ws.getCurrentTime() : 0;
  const c = it.cues.find((x) => now >= x.at && now < x.at + (x.e - x.s)) || it.cues.find((x) => x.t.trim());
  return c ? c.t : '자막이 이렇게 들어가요';
}
async function drawBurnPreview() {
  const cv = $('burnPreview');
  if (!cv || !koe.drawSub) return;
  let W = 640, H = 360;
  if (burnFrame && burnFrame.videoWidth) { const k = Math.min(640 / burnFrame.videoWidth, 640 / burnFrame.videoHeight); W = Math.round(burnFrame.videoWidth * k); H = Math.round(burnFrame.videoHeight * k); }
  if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
  const ctx = cv.getContext('2d');
  if (burnFrame && burnFrame.videoWidth) ctx.drawImage(burnFrame, 0, 0, W, H);
  else { const g = ctx.createLinearGradient(0, 0, W, H); g.addColorStop(0, '#3a4252'); g.addColorStop(1, '#1b1f27'); ctx.fillStyle = g; ctx.fillRect(0, 0, W, H); }
  const style = burnStyle(), text = previewText();
  await koe.loadSubFont(style, text);
  koe.drawSub(ctx, W, H, text, style);
}
function syncBurnCtrls() {
  const st = burnStyle();
  const mark = (id, v) => document.querySelectorAll(`#${id} button`).forEach((b) => b.classList.toggle('on', b.dataset.v === String(v)));
  mark('burnPos', st.pos); mark('burnSize', st.size); mark('burnLook', st.box ? '1' : '0');
  $('burnFont').value = st.font;
  $('burnBox').classList.toggle('hidden', !(media && media.hasVideo));
}
function setBurn(k, v) {
  settings.burn = { ...burnStyle(), [k]: v };
  koe.setSettings(settings);
  syncBurnCtrls();
  drawBurnPreview();
}
function burnExport() {
  if (!subsData || !media || !media.hasVideo) return;
  const job = currentJob();
  job.kind = 'video';
  if (!['mp4', 'mov'].includes(job.video.format)) { toast('자막 넣기는 MP4나 MOV로만 돼요. 위에서 형식을 바꿔 주세요.'); return; }
  job.burn = { style: burnStyle(), items: subsData.map((it) => ({ stem: it.stem, cues: it.cues })) };
  doExport(job);
}

function setupSubs() {
  if (!IS_WEB || !koe.subs) return;
  document.querySelectorAll('#burnPos button').forEach((b) => b.addEventListener('click', () => setBurn('pos', b.dataset.v)));
  document.querySelectorAll('#burnSize button').forEach((b) => b.addEventListener('click', () => setBurn('size', b.dataset.v)));
  document.querySelectorAll('#burnLook button').forEach((b) => b.addEventListener('click', () => setBurn('box', b.dataset.v === '1')));
  $('burnFont').addEventListener('change', () => setBurn('font', $('burnFont').value));
  $('btnBurn').addEventListener('click', burnExport);
  koe.subs.prepare();
  koe.subs.onUser((u) => { subsUser = u; renderSubsUser(); });
  $('btnSubs').addEventListener('click', () => {
    if (!media) return;
    let agreed = false;
    try { agreed = localStorage.getItem(SUBS_OK_KEY) === '1'; } catch (_) {}
    if (!agreed || !subsUser) {
      $('btnSubsYes').textContent = agreed ? '구글로 로그인' : (subsUser ? '동의하고 시작' : '동의하고 구글로 로그인');
      $('subsConsent').classList.remove('hidden');
      return;
    }
    runSubs();
  });
  $('btnSubsNo').addEventListener('click', () => $('subsConsent').classList.add('hidden'));
  $('btnSubsYes').addEventListener('click', () => {
    try { localStorage.setItem(SUBS_OK_KEY, '1'); } catch (_) {}
    // 로그인 창은 누른 순간 바로 열어야 휴대폰이 막지 않는다
    const go = subsUser ? Promise.resolve() : koe.subs.signIn();
    go.then(() => { $('subsConsent').classList.add('hidden'); runSubs(); })
      .catch((e) => {
        const c = String((e && e.code) || '');
        subsStatus(
          /popup-closed|cancelled-popup/.test(c) ? '로그인을 마치지 않았어요. 다시 눌러 주세요.'
          : /unauthorized-domain/.test(c) ? '이 주소에서는 아직 로그인할 수 없어요. (운영자 설정 필요)'
          : /popup-blocked/.test(c) ? '로그인 창이 막혔어요. 한 번 더 눌러 주세요.'
          : (e && e.message) || '로그인하지 못했어요.', true);
      });
  });
  $('btnSrt').addEventListener('click', () => {
    if (!subsData) return;
    const it = subsData[subsTab];
    const blob = new Blob(['\ufeff' + toSrt(it.cues)], { type: 'application/x-subrip' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${it.stem}.srt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  });
  $('btnSubsCopy').addEventListener('click', async () => {
    if (!subsData) return;
    const text = subsData[subsTab].cues.map((c) => c.t.trim()).filter(Boolean).join('\n');
    try { await navigator.clipboard.writeText(text); toast('자막 글자를 복사했어요'); } catch (_) { toast('복사하지 못했어요'); }
  });
}

function setupWebLook() {
  if (!IS_WEB) return;
  document.body.classList.add('web');
  if (IS_TOUCH) document.body.classList.add('touch');
  $('btnOpenOut').textContent = '모두 받기';
  if (IS_TOUCH) {
    $('hint').innerHTML = '재생 위치는 위쪽 꼬몰로 얼굴을 잡아 끌어 옮겨요. 파형 위를 손가락으로 끌어 구간을 고르거나, 재생하면서 <b>시작 표시</b>·<b>끝 표시</b>를 누르세요. 구간 목록에서 시간을 직접 고칠 수도 있어요.';
  }
}

async function init() {
  setupWebLook();
  setupSubs();
  settings = await koe.getSettings();
  setupWave();
  bind();
  $('aFormat').value = settings.audio.format;
  fillQuality();
  $('aRate').value = String(settings.audio.sampleRate || 0);
  $('aChannels').value = String(settings.audio.channels || 0);
  $('vFormat').value = settings.video.format;
  $('vMode').value = settings.video.mode;
  $('cLevel').value = (settings.video.compress && settings.video.compress.level) || 'balanced';
  $('cTarget').value = String((settings.video.compress && settings.video.compress.targetMB) || 50);
  setKind(settings.kind);
  renderList();
}

init();

// 시험용: 화면 점검 때만 쓴다
window.__job = () => currentJob();
window.__showSubs = (r) => { subsData = r.items; subsTab = 0; renderSubs(); $('subsLeft').textContent = `오늘 남은 자막 시간 ${Math.floor(r.leftSec / 60)}분`; };
window.__koeTest = { openFile, addSegment, markIn, markOut, setActive, segs: () => segs, ws: () => ws, placeKnob };
