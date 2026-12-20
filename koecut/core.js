// KoeCut 공통 규칙 — 설치 프로그램(Node)과 웹앱(브라우저)이 함께 쓴다.
// ffmpeg에 넘길 설정, 파일 정보 읽기, 파일 이름 다듬기가 여기 있다.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.KoeCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // 웹앱 제한 (2026-12-21: 웹앱만으로 가기로 하고 1.5GB까지 연다. 오래 걸려도 됨)
  const WEB_LIMITS = {
    maxBytes: 1.5 * 1024 * 1024 * 1024, // 파일 크기 1.5GB
    maxReencodeSeconds: Infinity,       // 영상을 새로 만드는 길이 제한 없음 (예전: 1분)
    // 휴대폰에서 '오래 걸리거나 무거운 작업'으로 보고 컴퓨터를 권하는 기준
    phoneHeavyWork: 90,                 // 일의 양: 다시 만드는 영상 초 × 화면 넓이(720p=1). 720p 1분 30초쯤
    phoneHeavyOutBytes: 600 * 1024 * 1024, // 결과 파일이 600MB를 넘을 것 같을 때 (휴대폰 메모리)
    phoneHeavyFileBytes: 500 * 1024 * 1024, // 파일을 열 때 500MB가 넘으면 미리 한 번 알림
    phoneLongEtaSeconds: 10 * 60,       // 하는 중에 남은 시간이 10분을 넘으면 알림
  };

  const AUDIO_FORMATS = {
    wav: { ext: 'wav', mime: 'audio/wav' },
    mp3: { ext: 'mp3', mime: 'audio/mpeg' },
    m4a: { ext: 'm4a', mime: 'audio/mp4' },  // AAC (.m4a)
    aac: { ext: 'aac', mime: 'audio/aac' },  // AAC (.aac, ADTS)
  };

  const VIDEO_FORMATS = {
    mp4: { ext: 'mp4', mime: 'video/mp4' },
    mov: { ext: 'mov', mime: 'video/quicktime' },
    mkv: { ext: 'mkv', mime: 'video/x-matroska' },
  };

  function parseClock(str) {
    const m = /(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(str);
    if (!m) return null;
    return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  }

  // ffmpeg -i 의 출력에서 길이·영상·소리 정보를 읽는다
  function parseProbe(stderr) {
    const info = { duration: null, container: null, hasVideo: false, hasAudio: false, video: null, audio: null };
    const input = /Input #0, ([^,]+(?:,[^,]+)*?), from/.exec(stderr);
    if (input) info.container = input[1];
    const dur = /Duration: (\d+:\d+:\d+(?:\.\d+)?)/.exec(stderr);
    if (dur) info.duration = parseClock(dur[1]);

    for (const raw of stderr.split(/\r?\n/)) {
      const line = raw.trim();
      const s = /Stream #0:\d+(?:\[[^\]]*\])?(?:\([^)]*\))?: (Video|Audio): (.*)$/.exec(line);
      if (!s) continue;
      const kind = s[1];
      const rest = s[2];
      if (kind === 'Video' && !info.hasVideo) {
        if (/attached pic/.test(line)) continue; // 앨범 표지는 영상으로 치지 않는다
        info.hasVideo = true;
        const size = /, (\d{2,5})x(\d{2,5})/.exec(rest);
        const fps = /([\d.]+) fps/.exec(rest);
        info.video = {
          codec: rest.split(/[ ,(]/)[0],
          width: size ? Number(size[1]) : null,
          height: size ? Number(size[2]) : null,
          fps: fps ? Number(fps[1]) : null,
        };
      }
      if (kind === 'Audio' && !info.hasAudio) {
        info.hasAudio = true;
        const rate = /(\d+) Hz/.exec(rest);
        let channels = null;
        if (/\bmono\b/.test(rest)) channels = 1;
        else if (/\bstereo\b/.test(rest)) channels = 2;
        else {
          const ch = /(\d)\.(\d)/.exec(rest);
          if (ch) channels = Number(ch[1]) + Number(ch[2]);
        }
        info.audio = { codec: rest.split(/[ ,(]/)[0], sampleRate: rate ? Number(rate[1]) : null, channels };
      }
    }
    return info;
  }

  function audioCodecArgs(opts) {
    const a = [];
    switch (opts.format) {
      case 'wav':
        a.push('-c:a', opts.bitDepth === 24 ? 'pcm_s24le' : 'pcm_s16le');
        break;
      case 'mp3':
        a.push('-c:a', 'libmp3lame', '-b:a', `${opts.bitrate || 320}k`);
        break;
      case 'm4a':
      case 'aac':
        a.push('-c:a', 'aac', '-b:a', `${opts.bitrate || 256}k`);
        break;
      default:
        throw new Error('알 수 없는 형식: ' + opts.format);
    }
    if (opts.sampleRate) a.push('-ar', String(opts.sampleRate));
    if (opts.channels) a.push('-ac', String(opts.channels));
    if (opts.format === 'm4a') a.push('-movflags', '+faststart');
    if (opts.format === 'aac') a.push('-f', 'adts');
    return a;
  }

  function videoArgs(reencode, preset) {
    if (!reencode) return ['-map', '0:v:0?', '-map', '0:a?', '-c', 'copy'];
    return [
      '-map', '0:v:0?', '-map', '0:a?',
      '-c:v', 'libx264', '-preset', preset || 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '192k',
    ];
  }

  // '빠르게(그대로 옮기기)'가 가능한지 — 담는 그릇(mp4·mov)마다 넣을 수 있는 형식이 다르다
  const COPY_OK = {
    mp4: { video: ['h264', 'hevc', 'av1', 'mpeg4'], audio: ['aac', 'mp3', 'ac3', 'eac3', 'alac'] },
    mov: { video: ['h264', 'hevc', 'prores', 'mpeg4', 'mjpeg'], audio: ['aac', 'mp3', 'alac', 'pcm_s16le', 'pcm_s24le', 'pcm_s16be', 'pcm_s24be'] },
  };
  function canCopy(info, format) {
    const rule = COPY_OK[format];
    if (!rule || !info) return true;
    if (info.video && !rule.video.includes(info.video.codec)) return false;
    if (info.audio && !rule.audio.includes(info.audio.codec)) return false;
    return true;
  }

  function sanitizeName(name) {
    return String(name || '')
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120);
  }

  // 내보낼 목록: 구간이 없으면 파일 전체 하나
  function planItems(job) {
    // 구간 여러 개를 하나로 이어 붙이기: 항목 하나로 만들고, 길이는 구간 길이의 합
    if (job.join && job.segments && job.segments.length > 1) {
      const parts = job.segments.map((s) => ({ start: s.start, end: s.end }));
      const total = parts.reduce((t, p) => t + Math.max(0.01, p.end - p.start), 0);
      return [{ start: 0, end: total, label: '이어붙임', whole: false, joined: true, parts }];
    }
    if (job.segments && job.segments.length) {
      return job.segments.map((s, i) => ({
        start: s.start,
        end: s.end,
        label: sanitizeName(s.name) || `구간${String(i + 1).padStart(2, '0')}`,
        whole: false,
      }));
    }
    return [{ start: 0, end: job.duration, label: null, whole: true }];
  }

  function outExt(job) {
    return job.kind === 'audio' ? AUDIO_FORMATS[job.audio.format].ext : VIDEO_FORMATS[job.video.format].ext;
  }

  function outMime(job) {
    return job.kind === 'audio' ? AUDIO_FORMATS[job.audio.format].mime : VIDEO_FORMATS[job.video.format].mime;
  }

  // ---------------------------------------------------------------- 용량 줄이기
  // level: quality(화면 크기 그대로) · balanced(720p, 기본) · light(480p) · target(원하는 용량)
  const COMPRESS = {
    quality: { maxSide: 0, crf: 26, audio: 192, kbpsAt1080: 2600 },
    balanced: { maxSide: 720, crf: 27, audio: 160, kbpsAt1080: 2600 },
    light: { maxSide: 480, crf: 29, audio: 128, kbpsAt1080: 2600 },
  };

  // 화면 크기: 짧은 쪽을 maxSide 이하로 (키우지는 않는다)
  function scaledSize(info, maxSide) {
    const w = info && info.video && info.video.width;
    const h = info && info.video && info.video.height;
    if (!w || !h) return null;
    if (!maxSide || Math.min(w, h) <= maxSide) return { w, h };
    const k = maxSide / Math.min(w, h);
    const even = (n) => Math.max(2, Math.round(n / 2) * 2);
    return { w: even(w * k), h: even(h * k) };
  }

  // 원하는 용량에 맞추려면 화면 크기를 얼마로 할지 (영상에 쓸 수 있는 kbps로 정함)
  function sideForBitrate(kbps) {
    if (kbps < 500) return 360;
    if (kbps < 900) return 480;
    if (kbps < 2200) return 720;
    return 1080;
  }

  // 어떻게 만들지 정하기: 화면 크기, 영상·소리 설정, 예상 크기
  function compressPlan(info, seconds, opts, srcBytes, srcDuration) {
    const level = (opts && opts.level) || 'balanced';
    seconds = Math.max(0.1, seconds || 0.1);
    const srcKbps = srcBytes && srcDuration ? (srcBytes * 8) / 1000 / srcDuration : null;
    if (level === 'target') {
      const targetMB = Math.max(1, Number(opts.targetMB) || 50);
      const totalKbps = (targetMB * 1024 * 1024 * 8 * 0.92) / 1000 / seconds; // 8% 여유
      const audio = totalKbps > 600 ? 160 : totalKbps > 250 ? 128 : 96;
      let video = Math.max(80, Math.floor(totalKbps - audio));
      const size = scaledSize(info, sideForBitrate(video));
      return {
        level, size, audio,
        video: { bitrate: video },
        estimateBytes: Math.round(((video + audio) * 1000 * seconds) / 8),
        tooSmall: totalKbps - audio < 150, // 너무 작게 잡으면 화질이 크게 떨어짐
      };
    }
    const c = COMPRESS[level] || COMPRESS.balanced;
    const size = scaledSize(info, c.maxSide);
    // 어림값: 1080p 기준 kbps를 화면 넓이에 비례해 줄이고, 원본보다 크지는 않게
    let kbps = c.kbpsAt1080;
    if (size) kbps = c.kbpsAt1080 * Math.pow((size.w * size.h) / (1920 * 1080), 0.75);
    if (level === 'light') kbps *= 0.8;
    let total = kbps + c.audio;
    if (srcKbps) total = Math.min(total, srcKbps * 0.9);
    return {
      level, size, audio: c.audio,
      video: { crf: c.crf },
      estimateBytes: Math.round((total * 1000 * seconds) / 8),
    };
  }

  // 짧은 쪽을 맞추는 크기 조정 — 세로로 찍은 휴대폰 영상(회전 정보가 있는 영상)도 찌그러지지 않게
  // ffmpeg은 회전을 먼저 바로잡은 뒤 크기를 바꾸므로, 가로·세로를 정하지 않고 '짧은 쪽'만 정한다
  function scaleExpr(size) {
    const side = Math.min(size.w, size.h);
    return `scale='if(gte(iw,ih),-2,${side})':'if(gte(iw,ih),${side},-2)':flags=lanczos`;
  }

  function compressArgs(plan, preset) {
    const a = ['-map', '0:v:0?', '-map', '0:a:0?'];
    if (plan.size) a.push('-vf', scaleExpr(plan.size));
    a.push('-c:v', 'libx264', '-preset', preset || 'faster', '-pix_fmt', 'yuv420p', '-profile:v', 'high');
    if (plan.video.bitrate) {
      const b = plan.video.bitrate;
      a.push('-b:v', `${b}k`, '-maxrate', `${Math.round(b * 1.3)}k`, '-bufsize', `${b * 2}k`);
    } else {
      a.push('-crf', String(plan.video.crf));
    }
    a.push('-c:a', 'aac', '-b:a', `${plan.audio}k`);
    return a;
  }

  // 한 항목을 만드는 ffmpeg 명령 (입력·출력 경로만 바꿔 끼우면 된다)
  // 이어 붙이기: 구간마다 잘라 낸 뒤 순서대로 붙인다. 이음매에서 '틱' 소리가 나지 않게 앞뒤를 아주 짧게(0.01초) 부드럽게 한다
  function joinFilter(parts, withVideo, withAudio) {
    const f = [];
    const ins = [];
    parts.forEach((p, i) => {
      const s = p.start.toFixed(3);
      const e = p.end.toFixed(3);
      const len = Math.max(0.02, p.end - p.start);
      if (withVideo) {
        f.push(`[0:v:0]trim=start=${s}:end=${e},setpts=PTS-STARTPTS[v${i}]`);
        ins.push(`[v${i}]`);
      }
      if (withAudio) {
        f.push(`[0:a:0]atrim=start=${s}:end=${e},asetpts=PTS-STARTPTS,afade=t=in:d=0.01,afade=t=out:st=${(len - 0.01).toFixed(3)}:d=0.01[a${i}]`);
        ins.push(`[a${i}]`);
      }
    });
    f.push(`${ins.join('')}concat=n=${parts.length}:v=${withVideo ? 1 : 0}:a=${withAudio ? 1 : 0}${withVideo ? '[jv]' : ''}${withAudio ? '[ja]' : ''}`);
    return f;
  }

  function buildJoinedArgs(job, it, input, output, pre, preset) {
    const len = Math.max(0.01, it.end - it.start);
    if (job.kind === 'audio') {
      const fc = joinFilter(it.parts, false, true).join(';');
      return [...pre, '-i', input, '-filter_complex', fc, '-map', '[ja]', '-map_metadata', '-1', ...audioCodecArgs(job.audio), output];
    }
    const hasAudio = !!(job.info && job.info.audio);
    const f = joinFilter(it.parts, true, hasAudio);
    let vOut = '[jv]';
    let enc;
    if (job.video.mode === 'compress') {
      const opts = { ...(job.video.compress || {}) };
      const plan = compressPlan(job.info, len, opts, job.size, job.duration);
      if (plan.size) { f.push(`[jv]${scaleExpr(plan.size)}[jvs]`); vOut = '[jvs]'; }
      enc = ['-c:v', 'libx264', '-preset', preset === 'ultrafast' ? 'veryfast' : (preset || 'faster'), '-pix_fmt', 'yuv420p'];
      if (plan.video.bitrate) enc.push('-b:v', `${plan.video.bitrate}k`, '-maxrate', `${Math.round(plan.video.bitrate * 1.3)}k`, '-bufsize', `${plan.video.bitrate * 2}k`);
      else enc.push('-crf', String(plan.video.crf));
      enc.push('-c:a', 'aac', '-b:a', `${plan.audio}k`);
    } else {
      enc = ['-c:v', 'libx264', '-preset', preset || 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k'];
    }
    const maps = ['-map', vOut, ...(hasAudio ? ['-map', '[ja]'] : [])];
    const extra = job.video.format === 'mp4' || job.video.format === 'mov' ? ['-movflags', '+faststart'] : [];
    return [...pre, '-i', input, '-filter_complex', f.join(';'), ...maps, ...enc, ...extra, output];
  }

  function buildArgs(job, it, input, output, { reencode = false, preset } = {}) {
    const len = Math.max(0.01, it.end - it.start);
    const pre = ['-hide_banner', '-nostdin', '-y'];
    if (it.joined) return buildJoinedArgs(job, it, input, output, pre, preset);
    const seek = it.whole ? [] : ['-ss', it.start.toFixed(3)];
    const limit = it.whole ? [] : ['-t', len.toFixed(3)];
    if (job.kind === 'audio') {
      return [...pre, ...seek, '-i', input, ...limit, '-map', '0:a:0', '-vn', '-map_metadata', '-1', ...audioCodecArgs(job.audio), output];
    }
    const extra = reencode && (job.video.format === 'mp4' || job.video.format === 'mov') ? ['-movflags', '+faststart'] : [];
    if (job.video.mode === 'compress') {
      // 원하는 용량은 구간마다 길이에 비례해 나눠 준다
      const opts = { ...(job.video.compress || {}) };
      if (opts.level === 'target' && job._totalLen) opts.targetMB = (opts.targetMB * len) / job._totalLen;
      const plan = compressPlan(job.info, len, opts, job.size, job.duration);
      return [...pre, ...seek, '-i', input, ...limit, ...compressArgs(plan, preset && preset !== 'ultrafast' ? preset : (preset === 'ultrafast' ? 'veryfast' : 'faster')), ...extra, output];
    }
    return [...pre, ...seek, '-i', input, ...limit, ...videoArgs(reencode, preset), ...extra, output];
  }

  // 결과 파일 이름 (확장자 빼고)
  function outName(job, base, it) {
    const suffix = job.kind === 'video' && job.video.mode === 'compress' ? '_가볍게' : '';
    return (it.whole ? base : `${base}_${it.label}`) + suffix;
  }

  // 영상을 새로 만들어야 하는지 (구간을 자르거나, 사용자가 골랐거나, 그대로 옮길 수 없을 때)
  function needsReencode(job, it) {
    if (job.kind !== 'video') return false;
    return job.video.mode === 'reencode' || job.video.mode === 'compress' || !it.whole || !canCopy(job.info, job.video.format);
  }

  // 이 작업이 얼마나 무거운지 어림 (웹앱에서 휴대폰이면 컴퓨터를 권할지 정할 때 씀)
  // work: 다시 만드는 영상 초 × 화면 넓이(720p를 1로), outBytes: 결과 파일 크기 어림
  function estimateWork(job) {
    const items = planItems(job);
    const total = items.reduce((t, it) => t + Math.max(0.01, it.end - it.start), 0) || 1;
    const dur = job.duration || total;
    const v = job.info && job.info.video;
    let work = 0;
    let outBytes = 0;
    for (const it of items) {
      const len = Math.max(0.01, it.end - it.start);
      if (job.kind === 'audio') {
        const kbps = job.audio.format === 'wav' ? 1411 * ((job.audio.bitDepth || 16) / 16) : (job.audio.bitrate || 192);
        outBytes += (kbps * 1000 * len) / 8;
        continue;
      }
      const re = needsReencode(job, it);
      if (job.video.mode === 'compress') {
        const opts = { ...(job.video.compress || {}) };
        if (opts.level === 'target') opts.targetMB = (opts.targetMB * len) / total;
        const plan = compressPlan(job.info, len, opts, job.size, job.duration);
        const px = plan.size ? plan.size.w * plan.size.h : 1280 * 720;
        work += len * (px / (1280 * 720));
        outBytes += plan.estimateBytes;
      } else if (re) {
        const px = v && v.width && v.height ? v.width * v.height : 1280 * 720;
        work += len * (px / (1280 * 720));
        outBytes += (Math.max(6000, (px / (1920 * 1080)) * 12000) * 1000 * len) / 8; // 빠른 설정이라 큼
      } else {
        outBytes += job.size ? (job.size * len) / dur : 0;
      }
    }
    return { work, outBytes, totalSeconds: total };
  }

  return {
    WEB_LIMITS,
    estimateWork,
    AUDIO_FORMATS,
    VIDEO_FORMATS,
    parseProbe,
    audioCodecArgs,
    videoArgs,
    canCopy,
    sanitizeName,
    planItems,
    outExt,
    outMime,
    buildArgs,
    needsReencode,
    compressPlan,
    outName,
    compressArgs,
    scaledSize,
  };
});
