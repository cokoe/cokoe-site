// KoeCut 웹앱 연결부 — 설치 프로그램의 본체(main.js)가 하던 일을 브라우저 안에서 한다.
// 화면(app.js)은 설치 프로그램과 똑같은 것을 쓰고, window.koe 의 속만 바꿔 끼운다.
import { FFmpeg } from './vendor/ffmpeg/index.js';

const core = window.KoeCore;
const LIMITS = core.WEB_LIMITS;
const SETTINGS_KEY = 'koecut-settings-v1';
const CO_CASTING_URL = 'https://casting.cokoe.kr';
const PEAKS_PER_SEC = 200;
const PEAK_RATE = 8000;
const PLAYABLE_EXT = ['mp4', 'm4a', 'm4v', 'mov', 'mp3', 'wav', 'aac'];
const PLAYABLE_AUDIO = ['aac', 'mp3', 'alac', 'pcm_s16le', 'pcm_s24le', 'pcm_f32le', 'pcm_s16be', 'pcm_s24be'];

const isTouch = matchMedia('(pointer: coarse)').matches || new URLSearchParams(location.search).has('touch');

// ------------------------------------------------------------------ 작은 도구들

const listeners = { prepare: new Set(), export: new Set(), status: new Set(), menu: new Set() };
const emit = (k, v) => listeners[k].forEach((fn) => fn(v));
const listen = (k, fn) => { listeners[k].add(fn); return () => listeners[k].delete(fn); };

function mb(bytes) {
  return Math.round(bytes / 1024 / 1024);
}

function gb(bytes) {
  return bytes >= 1024 * 1024 * 1024 ? `${(bytes / 1024 / 1024 / 1024).toFixed(1).replace(/\.0$/, '')}GB` : `${mb(bytes)}MB`;
}

// 내보내는 동안 휴대폰 화면이 꺼지지 않게 (지원하는 브라우저에서만)
let wakeLock = null;
async function keepAwake(on) {
  try {
    if (on && !wakeLock && navigator.wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (!on && wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch (_) { wakeLock = null; }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && exportingNow) keepAwake(true);
});
let exportingNow = false;

function fmtLen(sec) {
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return m ? (s ? `${m}분 ${s}초` : `${m}분`) : `${s}초`;
}

// ------------------------------------------------------------------ 변환 엔진

let ffmpeg = null;
let loading = null;
let logBuf = null;
let progressFn = null;
let current = null;   // { id, file, mountDir, path }
let mountCount = 0;
const files = new Map(); // id -> File
let fileSeq = 0;

async function engine() {
  if (ffmpeg && ffmpeg.loaded) return ffmpeg;
  if (loading) return loading;
  loading = (async () => {
    emit('status', '변환 엔진을 준비하는 중… (처음 한 번은 30MB쯤 받아요)');
    const f = new FFmpeg();
    f.on('log', ({ message }) => {
      if (logBuf) {
        logBuf.push(message);
        if (logBuf.length > 4000) logBuf.splice(0, 2000);
      }
    });
    f.on('progress', ({ time }) => {
      if (progressFn && typeof time === 'number' && time >= 0) progressFn(time / 1e6);
    });
    const base = new URL('./vendor/ffmpeg-core/', location.href).href;
    await f.load({ coreURL: base + 'ffmpeg-core.js', wasmURL: base + 'ffmpeg-core.wasm' });
    ffmpeg = f;
    current = current ? { ...current, mountDir: null, path: null } : null; // 엔진을 새로 띄우면 다시 연결해야 한다
    return f;
  })();
  try {
    return await loading;
  } finally {
    loading = null;
  }
}

// 고른 파일을 엔진에서 읽을 수 있게 연결한다 (파일을 통째로 복사하지 않고 필요한 만큼만 읽음)
async function ensureMounted() {
  const f = await engine();
  if (current && current.path) return current.path;
  const dir = `/in${++mountCount}`;
  await f.createDir(dir);
  await f.mount('WORKERFS', { files: [current.file] }, dir);
  current.mountDir = dir;
  current.path = `${dir}/${current.file.name}`;
  return current.path;
}

async function unmountCurrent() {
  if (!current || !current.mountDir || !ffmpeg) return;
  try { await ffmpeg.unmount(current.mountDir); } catch (_) {}
  try { await ffmpeg.deleteDir(current.mountDir); } catch (_) {}
}

async function run(args, { totalSeconds = 0, onProgress } = {}) {
  const f = await engine();
  logBuf = [];
  // 처음에 원본 시각이 섞여 들어와 100%로 튀는 값은 버린다
  progressFn = (sec) => onProgress && totalSeconds > 0 && sec <= totalSeconds + 1 && onProgress(Math.max(0, Math.min(1, sec / totalSeconds)));
  let code;
  try {
    code = await f.exec(args);
  } catch (e) {
    const err = new Error(/terminate/i.test(String(e && e.message)) ? '취소했어요.' : '변환 중 문제가 생겼어요.');
    err.cancelled = /terminate/i.test(String(e && e.message));
    throw err;
  } finally {
    progressFn = null;
  }
  const log = logBuf.join('\n');
  logBuf = null;
  return { code, log };
}

async function readOut(path) {
  const data = await ffmpeg.readFile(path);
  try { await ffmpeg.deleteFile(path); } catch (_) {}
  return data;
}

// ------------------------------------------------------------------ 영상 칩으로 만들기 (2026-12-21)
// 휴대폰·컴퓨터의 영상 전용 칩을 브라우저(WebCodecs)로 빌려 쓴다. 파일 읽기·쓰기는 mediabunny.
// 영상을 다시 만드는 일(어디서나 열리게·용량 줄이기·영상 구간 자르기)에만 쓰고, 안 되면 지금 엔진(ffmpeg)으로 넘어간다.
// 아이폰 시험: 720p를 실제 시간의 6.3배로 만듦 (지금 엔진 약 0.25배)

let MB = null;
const mediabunny = async () => (MB ||= await import('./vendor/mediabunny/mediabunny.min.mjs'));
let chipOk = null;          // 이 기기에서 칩으로 H.264를 만들 수 있는지 (null = 아직 모름)
let currentConv = null;     // 지금 칩으로 만드는 중인 작업 (취소용)
let chipCancelled = false;

async function checkChip() {
  if (chipOk !== null) return chipOk;
  try {
    if (typeof VideoEncoder === 'undefined' || typeof VideoDecoder === 'undefined') return (chipOk = false);
    const r = await VideoEncoder.isConfigSupported({ codec: 'avc1.64001f', width: 1280, height: 720, bitrate: 2_500_000, framerate: 30 });
    chipOk = !!r.supported;
  } catch (_) { chipOk = false; }
  return chipOk;
}
checkChip();

function chipEligible(job, it) {
  return chipOk === true && job.kind === 'video' && ['mp4', 'mov'].includes(job.video.format) && !it.joined && core.needsReencode(job, it);
}

// ---- 자막을 화면에 그려 넣기 (2026-12-21)
// 글꼴은 모두 무료(OFL) 구글 글꼴이고 fonts/ 폴더에 들어 있다 (fonts.css)
const SUB_FONTS = {
  noto: { family: "'Noto Sans KR'", weight: 700 },
  blackhan: { family: "'Black Han Sans'", weight: 400 },
  dohyeon: { family: "'Do Hyeon'", weight: 400 },
  jua: { family: "'Jua'", weight: 400 },
  gowun: { family: "'Gowun Dodum'", weight: 400 },
  pen: { family: "'Nanum Pen Script'", weight: 400 },
  myeongjo: { family: "'Nanum Myeongjo'", weight: 800 },
};
const SUB_SIZES = { s: 0.05, m: 0.065, l: 0.082 };

function subFont(style, px) {
  const f = SUB_FONTS[style.font] || SUB_FONTS.noto;
  return `${f.weight} ${px}px ${f.family}, 'Apple SD Gothic Neo', 'Noto Sans KR', sans-serif`;
}
async function loadSubFont(style, text) {
  try { await document.fonts.load(subFont(style, 48), text || '가나다ABC'); } catch (_) {}
}
// 한 줄이 너무 길면 띄어쓰기 기준으로 나눈다 (띄어쓰기가 없으면 글자 단위)
function wrapLines(ctx, text, maxW) {
  const out = [];
  for (const para of String(text).split(/\n/)) {
    const words = para.split(/(\s+)/);
    let line = '';
    for (const w of words) {
      const test = line + w;
      if (line && ctx.measureText(test.trim()).width > maxW) {
        out.push(line.trim());
        line = w.trimStart();
        while (ctx.measureText(line).width > maxW && line.length > 1) {
          let k = line.length;
          while (k > 1 && ctx.measureText(line.slice(0, k)).width > maxW) k--;
          out.push(line.slice(0, k));
          line = line.slice(k);
        }
      } else line = test;
    }
    if (line.trim()) out.push(line.trim());
  }
  return out;
}
// 화면 한 장에 자막을 그린다 (미리보기와 내보내기가 함께 쓴다)
function drawSub(ctx, W, H, text, style) {
  if (!text) return;
  const px = Math.max(12, Math.round(Math.min(W, H) * (SUB_SIZES[style.size] || SUB_SIZES.m)));
  ctx.save();
  ctx.font = subFont(style, px);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const lines = wrapLines(ctx, text, W * 0.88);
  const lh = px * 1.28;
  const block = lh * lines.length;
  const margin = H * 0.07;
  let y0 = style.pos === 'top' ? margin + lh / 2 : style.pos === 'middle' ? H / 2 - block / 2 + lh / 2 : H - margin - block + lh / 2;
  if (style.box) {
    const wMax = Math.max(...lines.map((l) => ctx.measureText(l).width));
    ctx.fillStyle = 'rgba(0,0,0,0.55)';
    const pad = px * 0.35;
    const x = W / 2 - wMax / 2 - pad, y = y0 - lh / 2 - pad * 0.4;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x, y, wMax + pad * 2, block + pad * 0.8, px * 0.25); else ctx.rect(x, y, wMax + pad * 2, block + pad * 0.8);
    ctx.fill();
  }
  lines.forEach((l, i) => {
    const y = y0 + i * lh;
    if (!style.box) {
      ctx.lineJoin = 'round';
      ctx.lineWidth = Math.max(2, px * 0.16);
      ctx.strokeStyle = 'rgba(0,0,0,0.9)';
      ctx.strokeText(l, W / 2, y);
    }
    ctx.fillStyle = '#fff';
    ctx.fillText(l, W / 2, y);
  });
  ctx.restore();
}
function makeBurner(cues, style, segStart) {
  let canvas = null, ctx = null, offset = null;
  const list = cues.filter((c) => c.t && c.t.trim()).sort((a, b) => a.s - b.s);
  return (sample) => {
    const W = sample.displayWidth, H = sample.displayHeight;
    if (!canvas || canvas.width !== W || canvas.height !== H) { canvas = new OffscreenCanvas(W, H); ctx = canvas.getContext('2d'); }
    // 잘라 낸 구간이면 시각이 원본 기준으로 올 수도 있어 첫 장면으로 맞춘다
    if (offset === null) offset = segStart > 0.5 && sample.timestamp >= segStart - 0.25 ? segStart : 0;
    const t = sample.timestamp - offset + 0.001;
    ctx.clearRect(0, 0, W, H);
    sample.drawWithFit(ctx, { fit: 'fill' });
    const c = list.find((x) => t >= x.s && t < x.e);
    if (c) drawSub(ctx, W, H, c.t, style);
    return canvas;
  };
}

async function chipConvert(job, it, len, report, opt = {}) {
  const t0 = performance.now();
  const M = await mediabunny();
  const input = new M.Input({ source: new M.BlobSource(opt.source || current.file), formats: M.ALL_FORMATS });
  const vt = await input.getPrimaryVideoTrack();
  if (!vt) throw new Error('영상 트랙 없음');
  const at = await input.getPrimaryAudioTrack();
  const dw = vt.displayWidth, dh = vt.displayHeight;   // 세로 영상이면 회전을 바로잡은 크기
  let size = null, vbps, abps;
  if (job.video.mode === 'compress') {
    const opts = { ...(job.video.compress || {}) };
    if (opts.level === 'target' && job._totalLen) opts.targetMB = (opts.targetMB * len) / job._totalLen;
    const plan = core.compressPlan({ video: { width: dw, height: dh } }, len, opts, job.size, job.duration);
    size = plan.size && (plan.size.w !== dw || plan.size.h !== dh) ? plan.size : null;
    abps = plan.audio * 1000;
    vbps = plan.video.bitrate ? plan.video.bitrate * 1000 : Math.max(300_000, Math.round((plan.estimateBytes * 8) / len - abps));
  } else {
    // 어디서나 열리게 다시 만들기·구간 자르기: 화질을 넉넉하게
    vbps = Math.round(Math.max(2_000_000, (8_000_000 * dw * dh) / (1920 * 1080)));
    abps = 192_000;
  }
  const target = new M.BufferTarget();
  const output = new M.Output({
    format: job.video.format === 'mov' ? new M.MovOutputFormat() : new M.Mp4OutputFormat({ fastStart: 'in-memory' }),
    target,
  });
  const conv = await M.Conversion.init({
    input, output, tracks: 'primary', showWarnings: false,
    video: {
      codec: 'avc', bitrate: vbps, forceTranscode: true, keyFrameInterval: 2,
      ...(size ? { width: size.w, height: size.h, fit: 'fill' } : {}),
      ...(opt.burn ? { process: makeBurner(opt.burn.cues, opt.burn.style, it.whole ? 0 : it.start), processedWidth: size ? size.w : dw, processedHeight: size ? size.h : dh } : {}),
    },
    // 원본 소리가 이미 AAC면 다시 만들지 않고 그대로 옮긴다 (음질 그대로, 더 빠름)
    audio: at && at.codec === 'aac' ? { codec: 'aac' } : { codec: 'aac', bitrate: abps },
    ...(it.whole ? {} : { trim: { start: it.start, end: it.end } }),
  });
  if (!conv.isValid) throw new Error('칩으로 만들 수 없음: ' + conv.discardedTracks.map((d) => d.reason).join(','));
  if (at && !conv.utilizedTracks.some((t) => t.type === 'audio')) throw new Error('소리를 칩 방식으로 옮길 수 없음');
  console.log(`칩 준비 ${((performance.now() - t0) / 1000).toFixed(1)}초`);
  conv.onProgress = (p) => report(Math.max(0, Math.min(1, p)));
  currentConv = conv;
  try {
    await conv.execute();
  } finally {
    currentConv = null;
  }
  return new Uint8Array(target.buffer);
}

// ------------------------------------------------------------------ 자막 (2026-12-21)
// 영상에서 '소리만' 16kHz 한 채널 FLAC으로 뽑아 자막 서버(koecut-subs, 구글 음성 인식)로 보낸다.
// 구글 로그인(Co.Casting과 같은 COKOE 계정)이 필요하고, 1인 하루 20분까지. 서버는 받아쓴 뒤 소리를 바로 지운다.

const SUBS_URL = 'https://koecut-subs-1026364918133.asia-northeast3.run.app';
const FB_VERSION = '11.0.2';
const FB_CONFIG = {
  apiKey: 'AIzaSyDOQRAJ_WKeTD64tD8hEAcTkzaH4is0oP8',
  authDomain: 'cokoe-kr.firebaseapp.com',
  projectId: 'cokoe-kr',
  storageBucket: 'cokoe-kr.firebasestorage.app',
  messagingSenderId: '1026364918133',
  appId: '1:1026364918133:web:9a6f4fb6bd4519203eeb3c',
};
let fb = null;        // { authM, auth }
let fbLoading = null;
const authListeners = new Set();

async function firebase() {
  if (fb) return fb;
  if (fbLoading) return fbLoading;
  fbLoading = (async () => {
    const CDN = `https://www.gstatic.com/firebasejs/${FB_VERSION}/`;
    const [appM, authM] = await Promise.all([import(CDN + 'firebase-app.js'), import(CDN + 'firebase-auth.js')]);
    const app = appM.initializeApp(FB_CONFIG, 'koecut');
    const auth = authM.getAuth(app);
    authM.onAuthStateChanged(auth, (u) => authListeners.forEach((fn) => fn(u ? { email: u.email, name: u.displayName } : null)));
    fb = { authM, auth };
    return fb;
  })();
  try { return await fbLoading; } finally { fbLoading = null; }
}

// 로그인 창은 누르는 순간 바로 열어야(휴대폰이 막지 않게) 하므로, 미리 불러 둔 상태에서만 부른다
function signIn() {
  if (!fb) return Promise.reject(new Error('잠깐만요, 로그인 준비 중이에요. 다시 눌러 주세요.'));
  return fb.authM.signInWithPopup(fb.auth, new fb.authM.GoogleAuthProvider()).then((r) => ({ email: r.user.email }));
}

// 내 컴퓨터 시험 때만(127.0.0.1 + ?subsTest) 로그인 없이 가짜 열쇠를 쓴다
const SUBS_TEST = location.hostname === '127.0.0.1' && new URLSearchParams(location.search).has('subsTest');

async function subsFetch(body, query) {
  const u = fb && fb.auth.currentUser;
  if (!u && !SUBS_TEST) { const e = new Error('로그인이 필요해요.'); e.code = 'login'; throw e; }
  const token = SUBS_TEST ? 'test' : await u.getIdToken();
  const res = await fetch(`${SUBS_URL}/?${new URLSearchParams(query || {})}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
    body: body || new Uint8Array(0),
  });
  let j = {};
  try { j = await res.json(); } catch (_) {}
  if (!res.ok) {
    const e = new Error(
      res.status === 429
        ? (j.error === 'month' ? '이번 달 자막 시간이 모두 찼어요. 다음 달에 다시 써 주세요.'
          : `오늘 쓸 수 있는 자막 시간이 모자라요. (남은 시간 ${Math.floor((j.leftSec || 0) / 60)}분 ${(j.leftSec || 0) % 60}초 · 필요한 시간 ${Math.ceil((j.needSec || 0) / 60)}분)\n구간을 짧게 고르거나 내일 다시 해 주세요.`)
        : res.status === 401 ? '로그인이 풀렸어요. 다시 로그인해 주세요.'
        : j.error === 'too long' ? '한 번에 20분까지만 자막을 만들 수 있어요. 구간을 나눠 주세요.'
        : '자막 서버에서 문제가 생겼어요. 잠시 뒤 다시 해 주세요.'
    );
    e.code = res.status === 401 ? 'login' : res.status === 429 ? 'quota' : 'server';
    e.detail = j.error;
    throw e;
  }
  return j;
}

// 예전 서버가 보낸 조각난 낱말(▁홈 페 이 지 를)도 화면에서 바로잡는다
function cleanPieces(t) {
  t = String(t || '');
  if (!t.includes('\u2581')) return t;
  let out = '';
  for (const tok of t.split(/\s+/)) {
    if (!tok) continue;
    if (tok.startsWith('\u2581') || !out) out += (out ? ' ' : '') + tok.replace(/\u2581/g, '');
    else out += tok.replace(/\u2581/g, '');
  }
  return out.trim();
}

// 한 화면에 최대 7낱말: 넘으면 나눠서 시간도 글자 수 비율로 나눈다 (서버가 이미 나눠 보내지만 한 번 더)
const MAX_WORDS = 7;
function splitCue(c) {
  const words = String(c.t || '').trim().split(/\s+/).filter(Boolean);
  if (words.length <= MAX_WORDS) return [c];
  const n = Math.ceil(words.length / MAX_WORDS);
  const per = Math.ceil(words.length / n);
  const groups = [];
  for (let i = 0; i < words.length; i += per) groups.push(words.slice(i, i + per).join(' '));
  const total = groups.reduce((t, g) => t + g.length, 0) || 1;
  const out = [];
  let t = c.s;
  groups.forEach((g, i) => {
    const e = i === groups.length - 1 ? c.e : t + ((c.e - c.s) * g.length) / total;
    out.push({ s: Math.round(t * 100) / 100, e: Math.round(e * 100) / 100, t: g });
    t = e;
  });
  return out;
}

async function subsLeft() {
  const j = await subsFetch(null, { check: 1 });
  return j.leftSec;
}

// job: 내보내기와 같은 모양(구간·이어 붙이기 포함). 결과 파일마다 자막을 만든다
// 돌려주는 값: [{ stem, cues: [{ s, e, t, at }] }]  — s·e는 결과 파일 기준 시각, at은 원본 기준 시각(파형으로 이동할 때)
async function makeSubs(job, lang, onStatus) {
  const items = core.planItems(job);
  const parts = [];
  for (const it of items) for (const p of (it.joined ? it.parts : [{ start: it.start, end: it.end }])) parts.push(p);
  const need = parts.reduce((t, p) => t + Math.ceil(Math.max(0.1, p.end - p.start)), 0);
  const left = await subsLeft();
  if (need > left) {
    const e = new Error(`오늘 쓸 수 있는 자막 시간이 모자라요. (남은 시간 ${Math.floor(left / 60)}분 · 필요한 시간 ${Math.ceil(need / 60)}분)\n구간을 짧게 고르거나 내일 다시 해 주세요.`);
    e.code = 'quota';
    throw e;
  }
  const src = await ensureMounted();
  const base = core.sanitizeName(job.baseName) || 'KoeCut';
  const out = [];
  let done = 0, leftSec = left;
  for (const it of items) {
    const ps = it.joined ? it.parts : [{ start: it.start, end: it.end }];
    const cues = [];
    let offset = 0;
    for (const p of ps) {
      const len = Math.max(0.1, p.end - p.start);
      onStatus && onStatus(`소리를 뽑는 중… (${done + 1}/${parts.length})`);
      const r = await run(['-hide_banner', '-ss', p.start.toFixed(3), '-t', len.toFixed(3), '-i', src, '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '16000', '-sample_fmt', 's16', '-c:a', 'flac', '/subs.flac']);
      if (r.code !== 0) throw new Error('소리를 뽑지 못했어요.');
      const flac = await readOut('/subs.flac');
      onStatus && onStatus(`받아쓰는 중… (${done + 1}/${parts.length}) · ${fmtLen(len)}짜리 소리는 보통 ${fmtLen(Math.max(10, len * 0.4))}쯤 걸려요`);
      const j = await subsFetch(flac, { lang });
      leftSec = j.leftSec;
      for (const c0 of j.cues || []) {
        for (const c of splitCue({ s: c0.s, e: c0.e, t: cleanPieces(c0.t) })) cues.push({ s: c.s + offset, e: c.e + offset, t: c.t, at: p.start + c.s });
      }
      offset += len;
      done++;
    }
    out.push({ stem: core.outName(job, base, it), cues });
  }
  return { items: out, leftSec };
}

// ------------------------------------------------------------------ 설정

function loadSettings() {
  const defaults = {
    kind: 'audio',
    audio: { format: 'mp3', bitrate: 320, sampleRate: 0, channels: 0, bitDepth: 16 },
    video: { format: 'mp4', mode: 'fast', compress: { level: 'balanced', targetMB: 50 } },
  };
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    return {
      ...defaults,
      ...saved,
      audio: { ...defaults.audio, ...(saved.audio || {}) },
      video: { ...defaults.video, ...(saved.video || {}), compress: { ...defaults.video.compress, ...((saved.video || {}).compress || {}) } },
    };
  } catch (_) {
    return defaults;
  }
}

function saveSettings(s) {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(s)); } catch (_) {}
}

// ------------------------------------------------------------------ 파일 고르기

function registerFile(file) {
  const id = `web-file-${++fileSeq}`;
  files.set(id, file);
  return id;
}

function openFileDialog() {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'video/*,audio/*,.mkv,.avi,.webm,.flac,.ogg,.opus,.aif,.aiff,.wma,.mts,.m2ts';
    input.style.display = 'none';
    document.body.appendChild(input);
    input.addEventListener('change', () => {
      const f = input.files && input.files[0];
      input.remove();
      resolve(f ? registerFile(f) : null);
    });
    input.addEventListener('cancel', () => { input.remove(); resolve(null); });
    input.click();
  });
}

// ------------------------------------------------------------------ 파일 정보·파형

async function probe(id) {
  const file = files.get(id);
  if (!file) throw new Error('파일을 찾지 못했어요. 다시 골라 주세요.');
  if (file.size > LIMITS.maxBytes) {
    throw new Error(
      `이 파일은 ${gb(file.size)}라서 열 수 없어요. KoeCut은 ${gb(LIMITS.maxBytes)}까지 다룰 수 있어요.\n` +
      '휴대폰 사진 앱이나 편집 앱에서 필요한 부분만 먼저 잘라 낸 뒤 열어 주세요.'
    );
  }
  await unmountCurrent();
  current = { id, file, mountDir: null, path: null };
  const p = await ensureMounted();
  emit('status', '파일을 읽는 중…');
  const { log } = await run(['-hide_banner', '-i', p]);
  const info = core.parseProbe(log);
  if (!info.hasAudio && !info.hasVideo) throw new Error('이 파일에서 영상이나 소리를 찾지 못했어요.');
  const dot = file.name.lastIndexOf('.');
  return {
    ...info,
    file: id,
    name: file.name,
    base: dot > 0 ? file.name.slice(0, dot) : file.name,
    size: file.size,
  };
}

let lastPreviewUrl = null;

async function prepare(id, duration) {
  const file = files.get(id);
  const p = await ensureMounted();
  emit('prepare', 0);
  // 1) 파형: 낮은 음질의 소리를 뽑아 크기만 잰다
  const r = await run(['-hide_banner', '-i', p, '-map', '0:a:0', '-vn', '-ac', '1', '-ar', String(PEAK_RATE), '-f', 's16le', '/peaks.pcm'], {
    totalSeconds: duration,
    onProgress: (v) => emit('prepare', v * 0.9),
  });
  if (r.code !== 0) throw new Error('파형을 그리지 못했어요.');
  const raw = await readOut('/peaks.pcm');
  const pcm = new Int16Array(raw.buffer, raw.byteOffset, raw.byteLength >> 1);
  const bucket = PEAK_RATE / PEAKS_PER_SEC;
  const peaks = new Float32Array(Math.ceil(pcm.length / bucket));
  let max = 0;
  for (let i = 0, k = 0; i < pcm.length; i += bucket, k++) {
    let m = 0;
    const end = Math.min(pcm.length, i + bucket);
    for (let j = i; j < end; j++) {
      const a = pcm[j] < 0 ? -pcm[j] : pcm[j];
      if (a > m) m = a;
    }
    peaks[k] = m / 32768;
    if (peaks[k] > max) max = peaks[k];
  }
  if (max > 0 && max < 1) for (let i = 0; i < peaks.length; i++) peaks[i] /= max;

  // 2) 미리듣기: 브라우저가 바로 재생할 수 있으면 원본을 그대로, 아니면 듣기용 파일을 만든다
  if (lastPreviewUrl) URL.revokeObjectURL(lastPreviewUrl);
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  const info = core.parseProbe(r.log);
  const playable = PLAYABLE_EXT.includes(ext) && (!info.audio || PLAYABLE_AUDIO.includes(info.audio.codec));
  if (playable) {
    lastPreviewUrl = URL.createObjectURL(file);
  } else {
    emit('status', '듣기용 소리를 만드는 중…');
    const r2 = await run(['-hide_banner', '-i', p, '-map', '0:a:0', '-vn', '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-ar', '44100', '/preview.m4a'], {
      totalSeconds: duration,
      onProgress: (v) => emit('prepare', 0.9 + v * 0.1),
    });
    if (r2.code !== 0) throw new Error('미리듣기 파일을 만들지 못했어요.');
    const data = await readOut('/preview.m4a');
    lastPreviewUrl = URL.createObjectURL(new Blob([data], { type: 'audio/mp4' }));
  }
  emit('prepare', 1);
  return { previewUrl: lastPreviewUrl, peaks, peaksPerSec: PEAKS_PER_SEC };
}

// ------------------------------------------------------------------ 내보내기

let results = new Map(); // 파일 이름 -> { url, blob }

function download(name) {
  const r = results.get(name);
  if (!r) return;
  const a = document.createElement('a');
  a.href = r.url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

async function exportJob(job) {
  try {
    const items = core.planItems(job);
    await checkChip();
    chipCancelled = false;
    let usedChip = false;
    for (const r of results.values()) URL.revokeObjectURL(r.url);
    results = new Map();

    const base = core.sanitizeName(job.baseName) || 'KoeCut';
    const ext = core.outExt(job);
    const mime = core.outMime(job);
    const totalLen = items.reduce((t, it) => t + Math.max(0.01, it.end - it.start), 0) || 1;
    const notes = [];
    job._totalLen = totalLen;
    let doneLen = 0;
    const t0 = performance.now();
    exportingNow = true;
    keepAwake(true);
    // 남은 시간 어림: 5초 넘게, 2% 넘게 진행된 뒤부터 지금까지의 빠르기로 계산
    const etaOf = (overall) => {
      const el = (performance.now() - t0) / 1000;
      if (el < 5 || overall < 0.02) return null;
      return Math.max(0, (el * (1 - overall)) / overall);
    };

    for (let idx = 0; idx < items.length; idx++) {
      const it = items[idx];
      const len = Math.max(0.01, it.end - it.start);
      const report = (v) => {
        const overall = (doneLen + v * len) / totalLen;
        emit('export', { index: idx, count: items.length, item: v, overall, eta: etaOf(overall) });
      };
      let reencode = core.needsReencode(job, it);
      if (job.kind === 'video' && it.whole && job.video.mode === 'fast' && reencode) notes.push('파일형식만 바꿔서는 열리지 않는 파일이라 어디서나 열리게 다시 만들었어요.');
      let data = null;
      const burn = job.burn && job.kind === 'video' ? job.burn.items[idx] : null;
      if (burn) {
        if (chipOk !== true || !['mp4', 'mov'].includes(job.video.format)) {
          return { ok: false, message: "자막 넣기는 MP4·MOV로, 최신 크롬·사파리에서만 할 수 있어요." };
        }
        if (burn.stem !== core.outName(job, base, it)) {
          return { ok: false, message: '자막을 만든 뒤 구간이 바뀌었어요. 자막을 다시 만들어 주세요.' };
        }
        await loadSubFont(job.burn.style, burn.cues.map((c) => c.t).join(''));
      }
      if (burn && !it.joined) {
        try {
          data = await chipConvert(job, it, len, report, { burn: { cues: burn.cues, style: job.burn.style } });
          usedChip = true;
        } catch (e) {
          if (chipCancelled || (e && e.name === 'ConversionCanceledError')) { const c = new Error('취소했어요.'); c.cancelled = true; throw c; }
          return { ok: false, message: '자막을 넣지 못했어요.', detail: String((e && e.message) || e) };
        }
      } else if (chipEligible(job, it)) {
        try {
          data = await chipConvert(job, it, len, report);
          usedChip = true;
        } catch (e) {
          if (chipCancelled || (e && e.name === 'ConversionCanceledError')) { const c = new Error('취소했어요.'); c.cancelled = true; throw c; }
          console.warn('칩 방식 실패, 지금 엔진으로 다시 해요', e && e.name, e && e.message);
          data = null;
        }
      }
      if (!data) {
        const out = `/out_${idx}.${ext}`;
        const p = await ensureMounted();
        let r = await run(core.buildArgs(job, it, p, out, { reencode, preset: 'ultrafast' }), { totalSeconds: len, onProgress: report });
        if (r.code !== 0 && job.kind === 'video' && !reencode) {
          notes.push('파일형식만 바꿔서는 열리지 않는 파일이라 어디서나 열리게 다시 만들었어요.');
          reencode = true;
          r = await run(core.buildArgs(job, it, p, out, { reencode, preset: 'ultrafast' }), { totalSeconds: len, onProgress: report });
        }
        if (r.code !== 0) {
          try { await ffmpeg.deleteFile(out); } catch (_) {}
          return { ok: false, message: '변환 중 문제가 생겼어요.', detail: r.log.split('\n').filter(Boolean).slice(-6).join('\n') };
        }
        data = await readOut(out);
        // 이어 붙인 파일에 자막 넣기: 만든 파일 위에 한 번 더 칩으로 그려 넣는다
        if (burn) {
          try {
            const half = (v) => report(0.5 + v * 0.5);
            data = await chipConvert({ ...job, size: data.length, duration: len, video: { ...job.video, mode: job.video.mode === 'compress' ? 'compress' : 'reencode' } }, { whole: true, start: 0, end: len }, len, half,
              { source: new Blob([data], { type: mime }), burn: { cues: burn.cues, style: job.burn.style } });
          } catch (e) {
            if (chipCancelled || (e && e.name === 'ConversionCanceledError')) { const c = new Error('취소했어요.'); c.cancelled = true; throw c; }
            return { ok: false, message: '자막을 넣지 못했어요.', detail: String((e && e.message) || e) };
          }
        }
      }
      const stem = core.outName(job, base, it);
      let name = `${stem}.${ext}`;
      for (let n = 2; results.has(name); n++) name = `${stem}_${n}.${ext}`;
      const blob = new Blob([data], { type: mime });
      if (job.kind === 'video' && job.video.mode === 'compress' && job.size && job.duration && blob.size >= (job.size * len) / job.duration * 0.95) {
        notes.push('원본이 이미 가벼워서 거의 줄지 않았어요. 원본을 그대로 쓰셔도 돼요.');
      }
      results.set(name, { url: URL.createObjectURL(blob), blob });
      doneLen += len;
    }
    emit('export', { index: items.length - 1, count: items.length, item: 1, overall: 1 });
    // 컴퓨터 브라우저에서 파일이 하나면 바로 받는다 (휴대폰은 '받기'를 눌러 저장)
    if (!isTouch && results.size === 1) download([...results.keys()][0]);
    return { ok: true, outputs: [...results.keys()], notes: [...new Set(notes)] };
  } catch (e) {
    const big = /memory|allocation|out of bounds/i.test(String(e && e.message));
    return {
      ok: false, cancelled: !!e.cancelled,
      message: big
        ? '기기 메모리가 모자라서 멈췄어요. 노트북·데스크톱에서 다시 해 보시거나, 구간을 나누거나 \'용량 줄이기\'로 결과를 가볍게 해 주세요.'
        : (e.message || '변환 중 문제가 생겼어요.'),
    };
  } finally {
    exportingNow = false;
    keepAwake(false);
  }
}

function cancel() {
  chipCancelled = true;
  if (currentConv) { try { currentConv.cancel(); } catch (_) {} }
  if (ffmpeg) {
    try { ffmpeg.terminate(); } catch (_) {}
  }
  ffmpeg = null;
  if (current) current = { ...current, mountDir: null, path: null };
}

// ------------------------------------------------------------------ 화면에 열어 주기

window.koe = {
  isWeb: true,
  isTouch,
  // 이 작업을 칩으로 할 수 있는지 (휴대폰에서 '오래 걸림' 판단에 씀)
  hasChip: () => chipOk === true,
  drawSub, loadSubFont,
  subs: {
    prepare: () => firebase().then(() => true).catch(() => false),   // 파일을 열 때 미리 불러 둔다
    onUser: (fn) => { authListeners.add(fn); if (fb) fn(fb.auth.currentUser ? { email: fb.auth.currentUser.email } : null); return () => authListeners.delete(fn); },
    signIn,
    signOut: () => fb && fb.authM.signOut(fb.auth),
    left: subsLeft,
    make: makeSubs,
  },
  usesChip: (job) => chipOk === true && core.planItems(job).every((it) => chipEligible(job, it)),
  limits: LIMITS,
  getSettings: async () => loadSettings(),
  setSettings: async (s) => saveSettings(s),
  openFileDialog,
  pickFolder: async () => null,
  pathForFile: (file) => registerFile(file),
  probe,
  prepare,
  exportJob,
  cancel: async () => cancel(),
  openFolder: async () => { for (const name of results.keys()) download(name); },
  showFile: async (name) => download(name),
  openCoCasting: async () => { window.open(CO_CASTING_URL, '_blank', 'noopener'); },
  appInfo: async () => ({ version: 'web', platform: 'web' }),
  onPrepareProgress: (fn) => listen('prepare', fn),
  onExportProgress: (fn) => listen('export', fn),
  onStatus: (fn) => listen('status', fn),
  onMenu: (fn) => listen('menu', fn),
};
