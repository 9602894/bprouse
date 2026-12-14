// src/renderer/pages/LivePage.tsx
// ★ 2026-12-13（TS 追帧失控修复版）：
//   · 根因：liveBufferLatencyChasing 在抖动源上反复触发，currentTime 以 3~8 倍速狂奔，
//     把播放头追到 buffered.end 之外导致死循环 waiting/canplay。
//   · 修复：彻底关闭追帧（liveBufferLatencyChasing: false），牺牲实时性换流畅。
//   · 加回看门狗：10 秒阈值，只在真死锁时才重建播放器。
//   · H.265 fail-fast 极保守化：仅当 readyState 持续 5 秒为 0 才触发，避免误杀能解码的 H.265 源。
//
// ★ 2026-12-14（HLS/m3u8 缓冲空洞优化）：
//   · 根因：源分片时间戳不连续导致 bufferStalledError 与 bufferSeekOverHole 交替出现，
//     hls.js 反复"卡住→跳洞→短暂恢复→再卡住"。
//   · 优化：调大 maxBufferLength / maxBufferHole / nudgeMaxRetry / highBufferWatchdogPeriod，
//     让 hls.js 优先"等待补齐"而不是"立即跳洞"，减少抖动。
import { useEffect, useRef, useState, useCallback } from 'react';
import Hls from 'hls.js';
import { client } from '../api/client';
import { ipcInvoke } from '../api/ipc';
import type {
  LiveGroup,
  LiveBean,
  LiveEpgEntry,
  EpgChannelRef,
  LiveSubscription,
} from '../../shared/types';
import { splitLine } from '../../engine/live/LiveUtils';
import {
  sharedHlsPlaylistProbe,
  containerHintForUrl,
  isHlsProbeCandidate,
  resolveDirectPlaybackMode,
  type PlaybackMode,
} from '../live/livePlaybackProbe';

// ============================================================================
// ===== TS/HLS 诊断日志 =====
// ============================================================================
const TS_DIAG_MAX = 800;
const tsDiagBuffer: string[] = [];

function tsDiagSafeJson(v: unknown): string {
  try {
    if (v instanceof Error) {
      return JSON.stringify({ name: v.name, message: v.message, stack: v.stack?.split('\n').slice(0, 3) });
    }
    return JSON.stringify(v, (_k, val) => {
      if (typeof val === 'function') return `[Function ${val.name || 'anonymous'}]`;
      return val;
    });
  } catch {
    return String(v);
  }
}

function tsDiag(tag: string, payload?: unknown): void {
  const ts = new Date().toISOString().slice(11, 23);
  const line = payload === undefined
    ? `[TS-DIAG ${ts}] ${tag}`
    : `[TS-DIAG ${ts}] ${tag} ${tsDiagSafeJson(payload)}`;
  tsDiagBuffer.push(line);
  if (tsDiagBuffer.length > TS_DIAG_MAX) tsDiagBuffer.shift();
  // eslint-disable-next-line no-console
  console.log(line);
}

function tsDiagCopyAll(): string {
  const text = tsDiagBuffer.join('\n');
  try {
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).catch(() => undefined);
    }
  } catch { /* ignore */ }
  return text;
}

// ---- 频道选择记忆 ----
const LIVE_MEM_KEY = 'winbox-live-mem';
interface LiveMem { liveIdx?: number; groupName?: string; channelName?: string; lineIdx?: number }
function loadLiveMem(): LiveMem {
  try { return JSON.parse(localStorage.getItem(LIVE_MEM_KEY) || '{}') as LiveMem; } catch { return {}; }
}
function saveLiveMem(m: LiveMem): void {
  try { localStorage.setItem(LIVE_MEM_KEY, JSON.stringify(m)); } catch { /* ignore */ }
}

type EpgStatus = 'idle' | 'loading' | 'ok' | 'empty' | 'error';

interface LiveSubChangedPayload {
  updated: boolean;
  updatedIds: string[];
  failedIds: string[];
  reason: 'startup' | 'manual' | 'crud';
}

type MediaKind = 'hls' | 'flv' | 'ts' | 'native' | 'unknown';

class StreamDetector {
  static detectByUrl(url: string): MediaKind {
    const lower = url.toLowerCase();
    if (lower.includes('.m3u8')) return 'hls';
    if (lower.includes('.flv')) return 'flv';
    if (/\.ts(\?|#|$)/.test(lower)) return 'ts';
    if (/\.(mp4|mkv|mov|webm|m4v|avi)(\?|#|$)/.test(lower)) return 'native';
    return 'unknown';
  }

  static async detect(url: string): Promise<MediaKind> {
    const byUrl = StreamDetector.detectByUrl(url);
    if (byUrl !== 'unknown') return byUrl;
    try {
      const res = await fetch(url, { method: 'HEAD', mode: 'cors' });
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      tsDiag('detect.HEAD', { url, status: res.status, contentType: ct });
      if (ct.includes('mpegurl') || ct.includes('m3u8')) return 'hls';
      if (ct.includes('flv')) return 'flv';
      if (ct.includes('mp2t') || ct.includes('mpegts')) return 'ts';
      if (ct.includes('video/') || ct.includes('audio/')) return 'native';
    } catch (e) {
      tsDiag('detect.HEAD.fail', e);
      try {
        const res = await fetch(url, { method: 'GET', mode: 'cors' });
        const text = await res.text();
        tsDiag('detect.GET', { url, status: res.status, head: text.slice(0, 120) });
        if (text.trim().startsWith('#EXTM3U')) return 'hls';
        if (text.includes('FLV')) return 'flv';
        return 'hls';
      } catch (e2) {
        tsDiag('detect.GET.fail', e2);
        return 'unknown';
      }
    }
    return 'hls';
  }
}

async function detectPlaybackSource(
  url: string,
): Promise<{ kind: MediaKind; mode: PlaybackMode; reason: string }> {
  const hint = containerHintForUrl(url);
  const urlKind = StreamDetector.detectByUrl(url);
  const isProbe = isHlsProbeCandidate(url);
  tsDiag('probe.start', { url, urlKind, hint: hint ?? null, isProbeCandidate: isProbe });

  if (hint) {
    const r = { kind: (urlKind === 'unknown' ? 'native' : urlKind) as MediaKind, mode: hint, reason: 'container' };
    tsDiag('probe.decision', r);
    return r;
  }
  if (isProbe) {
    const probe = await sharedHlsPlaylistProbe.probe(url);
    const decision = resolveDirectPlaybackMode({ url, probe });
    const r = { kind: 'hls' as MediaKind, mode: decision.mode, reason: decision.reason ?? '' };
    tsDiag('probe.hlsManifest', { probe, decision, result: r });
    return r;
  }
  if (urlKind !== 'unknown') {
    const r = { kind: urlKind, mode: 'live' as PlaybackMode, reason: 'default-live' };
    tsDiag('probe.decision', r);
    return r;
  }
  const kind = await StreamDetector.detect(url);
  const r = { kind, mode: 'live' as PlaybackMode, reason: 'default-live' };
  tsDiag('probe.decision', r);
  return r;
}

function LiveVideoPlayer({
  url,
  onVideoError,
  onModeDetected,
}: {
  url: string;
  onVideoError: (msg: string) => void;
  onModeDetected?: (mode: PlaybackMode, reason: string) => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<any>(null);
  const mpegtsRef = useRef<any>(null);
  const cbRef = useRef({ onVideoError, onModeDetected });
  cbRef.current = { onVideoError, onModeDetected };
  const modeRef = useRef<PlaybackMode>('live');
  const kindRef = useRef<MediaKind>('unknown');

  useEffect(() => {
    const v = videoRef.current;
    if (!v || !url) return;
    tsDiag('player.mount', { url });

    let destroyed = false;
    let retryTimer: number | null = null;
    let lastRetryAt = 0;
    let diagTimer: number | null = null;
    let watchdogTimer: number | null = null;
    let hevcFailTimer: number | null = null;

    const destroyHls = () => {
      if (hlsRef.current) {
        try { hlsRef.current.destroy(); } catch { /* ignore */ }
        hlsRef.current = null;
      }
    };
    const destroyMpegts = () => {
      if (diagTimer != null) { window.clearInterval(diagTimer); diagTimer = null; }
      if (watchdogTimer != null) { window.clearInterval(watchdogTimer); watchdogTimer = null; }
      if (hevcFailTimer != null) { window.clearTimeout(hevcFailTimer); hevcFailTimer = null; }
      if (mpegtsRef.current) {
        try { mpegtsRef.current.destroy(); } catch { /* ignore */ }
        mpegtsRef.current = null;
      }
    };

    const safePlay = () => {
      const p = v.play();
      if (p && typeof p.catch === 'function') p.catch((e: unknown) => tsDiag('video.play.reject', e));
    };

    function playNative() {
      tsDiag('native.play', { url });
      if (v.src !== url) {
        v.src = url;
        try { v.load(); } catch { /* ignore */ }
      }
      safePlay();
    }

    function scheduleRetry() {
      if (destroyed || modeRef.current !== 'live') return;
      if (retryTimer != null) return;
      const now = Date.now();
      const wait = Math.max(0, 3000 - (now - lastRetryAt));
      tsDiag('retry.schedule', { waitMs: wait, kind: kindRef.current });
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        if (destroyed || modeRef.current !== 'live') return;
        lastRetryAt = Date.now();
        tsDiag('retry.fire', { kind: kindRef.current });

        const kind = kindRef.current;
        if (kind === 'hls' && hlsRef.current) {
          try {
            hlsRef.current.stopLoad();
            hlsRef.current.loadSource(url);
            hlsRef.current.startLoad();
            return;
          } catch { /* fallthrough */ }
        }
        if (kind === 'flv') { void playMpegts('flv', url, 'live'); return; }
        if (kind === 'ts') { void playMpegts('mpegts', url, 'live'); return; }
        if (kind === 'native') { playNative(); return; }
        playHls(url);
      }, wait);
    }

    /**
     * ★ 2026-12-14（HLS/m3u8 缓冲空洞优化）：
     *   针对 bufferStalledError + bufferSeekOverHole 交替出现的源：
     *   · maxBufferLength 20→30、maxMaxBufferLength 60 —— 缓冲目标更长，抗分片加载慢；
     *   · maxBufferHole 0.5→1.5 —— 容忍分片间小间隙，优先等待补齐而非立即跳洞；
     *   · nudgeMaxRetry 3→5、nudgeOffset 0.1→0.2 —— 停滞时微调更积极，减少跳洞；
     *   · highBufferWatchdogPeriod 3→5 —— 判断停滞前多等 2 秒，避免过早干预。
     *   非致命错误完全交给 hls.js 自愈，只在 fatal 时才重连/恢复。
     */
    function playHls(sourceUrl: string) {
      destroyHls();
      if (!Hls.isSupported()) { tsDiag('hls.unsupported'); playNative(); return; }
      tsDiag('hls.create', { sourceUrl });

      const hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,

        // 缓冲目标更长，减少分片加载慢导致的 bufferStalledError
        maxBufferLength: 30,
        maxMaxBufferLength: 60,
        backBufferLength: 30,

        // 容忍更大的缓冲空洞，减少 bufferSeekOverHole 触发频率
        maxBufferHole: 1.5,

        // 停滞时微调更积极，给 gap-controller 更多自愈机会
        nudgeMaxRetry: 5,
        nudgeOffset: 0.2,

        // 判断停滞前多等 2 秒，避免过早干预
        highBufferWatchdogPeriod: 5,

        // 网络超时与重试
        manifestLoadingTimeOut: 15000,
        manifestLoadingMaxRetry: 6,
        manifestLoadingRetryDelay: 500,
        levelLoadingTimeOut: 15000,
        fragLoadingTimeOut: 30000,
        xhrSetup: (xhr: XMLHttpRequest) => { xhr.withCredentials = false; },
      });

      hlsRef.current = hls;
      hls.loadSource(sourceUrl);
      hls.attachMedia(v);

      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        tsDiag('hls.manifestParsed');
        if (destroyed) return;
        safePlay();
      });

      hls.on(Hls.Events.ERROR, (_evt: unknown, data: any) => {
        tsDiag('hls.error', {
          fatal: data?.fatal, type: data?.type, details: data?.details,
          reason: data?.reason, url: data?.url,
        });
        if (destroyed) return;
        // 非致命错误交给 hls.js 内部自愈，不做额外干预
        if (!data?.fatal) return;
        // 致命错误才触发重连
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          try { hls.startLoad(); } catch { /* ignore */ }
          scheduleRetry();
        } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          try { hls.recoverMediaError(); } catch { /* ignore */ }
        } else {
          scheduleRetry();
        }
      });
    }

    async function playMpegts(type: 'flv' | 'mpegts', sourceUrl: string, mode: PlaybackMode) {
      destroyMpegts();
      try {
        const mod = await import(/* @vite-ignore */ 'mpegts.js').catch((e: unknown) => {
          tsDiag('mpegts.import.fail', e);
          return null;
        });
        const mpegts: any = (mod as any)?.default || (mod as any);
        if (destroyed) return;
        if (!mpegts || typeof mpegts.isSupported !== 'function' || !mpegts.isSupported()) {
          tsDiag('mpegts.unsupported', { hasModule: !!mpegts });
          playNative();
          return;
        }

        // ★ 2026-12-13 追帧失控修复版配置：
        //   · liveBufferLatencyChasing: false —— 彻底关闭追帧，这是修复抖动的关键。
        //   · liveSync: false —— 同样关闭，避免任何形式的播放速率调整。
        //   · stashInitialSize 2MB —— 初始缓冲用足，让开播前多积累一些数据。
        //   · autoCleanup 60/30 —— 缩短清理窗口。
        const playerConfig = {
          enableWorker: true,
          enableWorkerForMSE: false,

          enableStashBuffer: true,
          stashInitialSize: 2 * 1024 * 1024,

          lazyLoad: false,

          liveSync: false,
          liveBufferLatencyChasing: false,
          liveBufferLatencyChasingOnPaused: false,

          accurateSeek: false,

          autoCleanupSourceBuffer: true,
          autoCleanupMaxBackwardDuration: 60,
          autoCleanupMinBackwardDuration: 30,

          deferLoadAfterSourceOpen: true,
          fixAudioTimestampGap: true,
          reuseRedirectedURL: true,
        };

        const mediaDataSource = {
          type, url: sourceUrl, isLive: mode === 'live',
          hasAudio: true, hasVideo: true,
        };
        tsDiag('mpegts.create', { mediaDataSource, playerConfig });

        const player = mpegts.createPlayer(mediaDataSource, playerConfig);
        mpegtsRef.current = player;
        player.attachMediaElement(v);
        player.load();
        try { player.play(); } catch (e) { tsDiag('mpegts.play.throw', e); }

        // H.265 极保守 fail-fast：仅在 readyState 持续 5 秒为 0 才中断。
        let detectedHevc = false;
        player.on((mpegts.Events as any)?.MEDIA_INFO, (info: any) => {
          tsDiag('mpegts.MEDIA_INFO', info);
          const codec = String(info?.videoCodec || '');
          if (codec.startsWith('hvc1') || codec.startsWith('hev1')) {
            detectedHevc = true;
            tsDiag('h265.detected', { codec });
            hevcFailTimer = window.setTimeout(() => {
              if (destroyed) return;
              if (v.readyState === 0) {
                tsDiag('h265.unsupported.failfast', { readyState: v.readyState, codec });
                destroyMpegts();
                cbRef.current.onVideoError('该 H.265 流当前环境无法解码，请切换其他线路');
              }
            }, 5000);
          }
        });

        const diagEvents = ['ERROR', 'LOADING_COMPLETE', 'RECOVERED_EARLY_EOF', 'STATISTICS_INFO', 'LOG'];
        for (const name of diagEvents) {
          const ev = (mpegts.Events as any)?.[name];
          if (!ev) continue;
          player.on(ev, (info: unknown) => {
            tsDiag(`mpegts.${name}`, info);
            if (name === 'ERROR' && !destroyed && modeRef.current === 'live' && !detectedHevc) {
              scheduleRetry();
            }
          });
        }
        if (!(mpegts.Events as any)?.ERROR) {
          player.on('error', (info: unknown) => {
            tsDiag('mpegts.ERROR(fallback)', info);
            if (!destroyed && modeRef.current === 'live' && !detectedHevc) scheduleRetry();
          });
        }

        // video 状态采样
        let diagTick = 0;
        diagTimer = window.setInterval(() => {
          if (destroyed) return;
          diagTick++;
          if (diagTick > 30 && diagTick % 2 !== 0) return;
          const buf: Array<{ start: number; end: number }> = [];
          try {
            for (let i = 0; i < v.buffered.length; i++) {
              buf.push({ start: +v.buffered.start(i).toFixed(2), end: +v.buffered.end(i).toFixed(2) });
            }
          } catch { /* ignore */ }
          tsDiag('video.state', {
            readyState: v.readyState,
            networkState: v.networkState,
            paused: v.paused,
            currentTime: +v.currentTime.toFixed(2),
            buffered: buf,
            error: v.error ? { code: v.error.code, message: v.error.message } : null,
          });
        }, 1000);

        // 卡顿看门狗：10 秒阈值，仅在真死锁时重建
        let lastWatchdogTime = 0;
        let stuckSeconds = 0;
        watchdogTimer = window.setInterval(() => {
          if (destroyed) return;
          if (modeRef.current !== 'live') return;
          if (v.paused) { stuckSeconds = 0; lastWatchdogTime = v.currentTime; return; }
          if (Math.abs(v.currentTime - lastWatchdogTime) < 0.1) {
            stuckSeconds += 1;
            if (stuckSeconds >= 10) {
              tsDiag('watchdog.stuck10s', { currentTime: +v.currentTime.toFixed(2), readyState: v.readyState });
              stuckSeconds = 0;
              scheduleRetry();
            }
          } else {
            stuckSeconds = 0;
            lastWatchdogTime = v.currentTime;
          }
        }, 1000);
      } catch (e) {
        tsDiag('mpegts.playMpegts.throw', e);
        playNative();
      }
    }

    (async () => {
      const { kind, mode, reason } = await detectPlaybackSource(url);
      if (destroyed) return;
      kindRef.current = kind;
      modeRef.current = mode;
      cbRef.current.onModeDetected?.(mode, reason);
      if (kind === 'hls') playHls(url);
      else if (kind === 'flv') void playMpegts('flv', url, mode);
      else if (kind === 'ts') void playMpegts('mpegts', url, mode);
      else if (kind === 'native') playNative();
      else playHls(url);
    })();

    const onEnded = () => {
      tsDiag('video.event.ended');
      if (modeRef.current === 'live') scheduleRetry();
    };
    const onErr = () => {
      const code = v.error?.code;
      tsDiag('video.event.error', { code, message: v.error?.message });
      if (modeRef.current === 'live') {
        scheduleRetry();
      } else {
        const msg = code === 1 ? '用户中止' : code === 2 ? '网络错误' : code === 3 ? '解码错误' : code === 4 ? '源不支持' : `错误(${code ?? '?'})`;
        cbRef.current.onVideoError(msg);
      }
    };
    const onPlaying = () => {
      tsDiag('video.event.playing');
      if (retryTimer != null) { window.clearTimeout(retryTimer); retryTimer = null; }
      cbRef.current.onVideoError('');
    };
    const onWaiting = () => tsDiag('video.event.waiting');
    const onStalled = () => tsDiag('video.event.stalled');
    const onSuspend = () => tsDiag('video.event.suspend');
    const onLoadedMetadata = () => tsDiag('video.event.loadedmetadata', {
      duration: v.duration, videoWidth: v.videoWidth, videoHeight: v.videoHeight,
    });
    const onCanPlay = () => tsDiag('video.event.canplay');

    v.addEventListener('ended', onEnded);
    v.addEventListener('error', onErr);
    v.addEventListener('playing', onPlaying);
    v.addEventListener('play', onPlaying);
    v.addEventListener('waiting', onWaiting);
    v.addEventListener('stalled', onStalled);
    v.addEventListener('suspend', onSuspend);
    v.addEventListener('loadedmetadata', onLoadedMetadata);
    v.addEventListener('canplay', onCanPlay);

    return () => {
      tsDiag('player.unmount', { url });
      destroyed = true;
      if (retryTimer != null) { window.clearTimeout(retryTimer); retryTimer = null; }
      if (diagTimer != null) { window.clearInterval(diagTimer); diagTimer = null; }
      if (watchdogTimer != null) { window.clearInterval(watchdogTimer); watchdogTimer = null; }
      if (hevcFailTimer != null) { window.clearTimeout(hevcFailTimer); hevcFailTimer = null; }
      v.removeEventListener('ended', onEnded);
      v.removeEventListener('error', onErr);
      v.removeEventListener('playing', onPlaying);
      v.removeEventListener('play', onPlaying);
      v.removeEventListener('waiting', onWaiting);
      v.removeEventListener('stalled', onStalled);
      v.removeEventListener('suspend', onSuspend);
      v.removeEventListener('loadedmetadata', onLoadedMetadata);
      v.removeEventListener('canplay', onCanPlay);
      destroyHls();
      destroyMpegts();
    };
  }, [url]);

  return (
    <video
      ref={videoRef}
      autoPlay
      playsInline
      controls
      style={{ width: '100%', height: '100%', background: '#000', display: 'block' }}
    />
  );
}

export default function LivePage() {
  const [lives, setLives] = useState<LiveBean[]>([]);
  const [liveIdx, setLiveIdx] = useState(0);
  const [groups, setGroups] = useState<LiveGroup[]>([]);
  const [groupName, setGroupName] = useState('');
  const [channelName, setChannelName] = useState('');
  const [lineIdx, setLineIdx] = useState(0);
  const [playUrl, setPlayUrl] = useState('');
  const [playbackUrl, setPlaybackUrl] = useState('');
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const [epg, setEpg] = useState<Record<string, LiveEpgEntry>>({});
  const [epgStatus, setEpgStatus] = useState<EpgStatus>('idle');
  const epgTimer = useRef<number | null>(null);

  const [subCount, setSubCount] = useState(0);
  const [subEnabled, setSubEnabled] = useState(0);
  const [reconnectMsg, setReconnectMsg] = useState('');
  const [playMode, setPlayMode] = useState<PlaybackMode>('live');
  const [playModeReason, setPlayModeReason] = useState('');
  const [diagCopied, setDiagCopied] = useState(false);

  const playStateRef = useRef({ liveIdx, groupName, channelName, lineIdx, playUrl });
  useEffect(() => {
    playStateRef.current = { liveIdx, groupName, channelName, lineIdx, playUrl };
  }, [liveIdx, groupName, channelName, lineIdx, playUrl]);

  useEffect(() => {
    if (!playUrl) { setPlaybackUrl(''); return; }
    setPlaybackUrl(playUrl);
    setReconnectMsg('');
  }, [playUrl]);

  const handleVideoError = useCallback((msg: string) => {
    if (msg) setReconnectMsg(msg);
  }, []);

  const reloadLives = useCallback(async () => {
    try {
      const m = await client.liveMeta();
      setLives(m);
      const idx = liveIdx < m.length ? liveIdx : 0;
      setLiveIdx(idx);
      if (m.length && idx !== liveIdx) await loadLiveInternal(idx, m);
    } catch (e) {
      console.warn('[Live] reload lives 失败：', e);
    }
  }, [liveIdx]);

  async function loadLiveInternal(index: number, meta?: LiveBean[], forceRefresh = false) {
    const m = meta ?? lives;
    if (!m.length) return;
    setLoading(true);
    setErr('');
    try {
      const r = await client.loadLive(index, { forceRefresh });
      setGroups(r.groups);
      if (r.groups.length) {
        const mem = loadLiveMem();
        const fromMem = mem.liveIdx === index;
        const g = fromMem && mem.groupName ? r.groups.find((x) => x.group === mem.groupName) : undefined;
        const group = g || r.groups[0];
        setGroupName(group.group);
        const ch = fromMem && mem.channelName && group.channels.some((c) => c.name === mem.channelName)
          ? group.channels.find((c) => c.name === mem.channelName)!
          : group.channels[0];
        if (group.channels.length && ch) {
          pickChannelInternal(group, ch.name, fromMem ? (mem.lineIdx || 0) : 0, r.groups, index);
        }
      } else {
        setGroups([]);
        setGroupName('');
        setChannelName('');
        setPlayUrl('');
      }
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setLoading(false);
    }
  }

  function pickLive(index: number, meta?: LiveBean[]) {
    const m = meta ?? lives;
    if (!m.length) return;
    setLiveIdx(index);
    client.cfgSetActiveLive(index).catch(() => undefined);
    void loadLiveInternal(index, m);
  }

  function pickChannelInternal(g: LiveGroup, name: string, li: number, all = groups, idx = liveIdx) {
    setGroupName(g.group);
    setChannelName(name);
    setLineIdx(li);
    saveLiveMem({ liveIdx: idx, groupName: g.group, channelName: name, lineIdx: li });
    const ch = g.channels.find((c) => c.name === name);
    if (ch && ch.urls.length) {
      const line = splitLine(ch.urls[li] || ch.urls[0], li + 1);
      setPlayUrl(line.url);
    }
    if (all !== groups) setGroups(all);
  }
  const pickChannel = pickChannelInternal;

  const loadSubStatus = useCallback(async () => {
    try {
      const list = await ipcInvoke<LiveSubscription[]>('live:subscription:list');
      const arr = Array.isArray(list) ? list : [];
      setSubCount(arr.length);
      setSubEnabled(arr.filter((s) => s.enabled).length);
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const cfg = await client.cfgGet();
        const m = await client.liveMeta();
        if (cancelled) return;
        setLives(m);
        if (m.length) {
          const start = cfg.ui.activeLiveIndex < m.length ? cfg.ui.activeLiveIndex : 0;
          setLiveIdx(start);
          await loadLiveInternal(start, m);
        }
      } catch (e) {
        if (!cancelled) setErr((e as Error).message);
      }
    })();
    void loadSubStatus();
    return () => { cancelled = true; };
  }, []);

  const applySubscriptionUpdate = useCallback(async () => {
    const cur = playStateRef.current;
    try {
      const newMeta = await client.liveMeta();
      if (!Array.isArray(newMeta) || newMeta.length === 0) return;
      setLives(newMeta);
      const idx = cur.liveIdx < newMeta.length ? cur.liveIdx : 0;
      if (idx !== cur.liveIdx) setLiveIdx(idx);
      const r = await client.loadLive(idx, { forceRefresh: true });
      const newGroups = r.groups;
      if (!cur.groupName || !cur.channelName) { setGroups(newGroups); return; }
      const curGroup = newGroups.find((g) => g.group === cur.groupName);
      const curChannel = curGroup?.channels.find((c) => c.name === cur.channelName);
      if (!curGroup || !curChannel) return;
      setGroups(newGroups);
      const newLine = splitLine(curChannel.urls[cur.lineIdx] || curChannel.urls[0], cur.lineIdx + 1);
      const newUrl = newLine.url || '';
      if (newUrl && newUrl !== cur.playUrl) setPlayUrl(newUrl);
    } catch (e) {
      console.warn('[Live] 处理订阅更新失败：', e);
    }
  }, []);

  useEffect(() => {
    const w = window as any;
    const off = w?.winboxIpc?.on?.('live:subscriptions-changed', (payload?: LiveSubChangedPayload) => {
      void loadSubStatus();
      if (!payload) { void reloadLives(); return; }
      if (!payload.updated) { if (payload.reason === 'crud') void reloadLives(); return; }
      void applySubscriptionUpdate();
    });
    return () => { if (typeof off === 'function') off(); };
  }, [loadSubStatus, reloadLives, applySubscriptionUpdate]);

  useEffect(() => {
    const w = window as any;
    const off = w?.winboxIpc?.on?.('live:changed', () => {
      void (async () => {
        try {
          const m = await client.liveMeta();
          setLives(m);
          const idx = liveIdx < m.length ? liveIdx : 0;
          if (idx !== liveIdx) setLiveIdx(idx);
          if (m.length) await loadLiveInternal(idx, m);
        } catch (e) {
          console.warn('[Live] live:changed 处理后失败：', e);
        }
      })();
    });
    return () => { if (typeof off === 'function') off(); };
  }, [liveIdx]);

  const curGroup = groups.find((g) => g.group === groupName);
  const curChannel = curGroup?.channels.find((c) => c.name === channelName);
  const curEpg = curChannel ? (epg[curChannel['tvg-id']] || epg[curChannel['tvg-name']] || epg[curChannel.name]) : undefined;
  const lines = curChannel ? curChannel.urls.map((u, i) => splitLine(u, i + 1)) : [];

  async function refreshEpg(index: number, gs: LiveGroup[], currentChannelName: string) {
    if (!currentChannelName) { setEpg({}); setEpgStatus('empty'); return; }
    const refs: EpgChannelRef[] = [];
    outer: for (const g of gs) {
      for (const c of g.channels) {
        if (c.name !== currentChannelName) continue;
        const r: EpgChannelRef = { tvgId: c['tvg-id'], tvgName: c['tvg-name'], name: c.name, epg: c.epg };
        if (r.tvgId || r.tvgName || r.name) refs.push(r);
        break outer;
      }
    }
    if (!refs.length) { setEpg({}); setEpgStatus('empty'); return; }
    setEpgStatus('loading');
    try {
      const r = await client.liveEpg(index, refs);
      setEpg(r.byKey);
      setEpgStatus(Object.keys(r.byKey).length ? 'ok' : 'empty');
    } catch (e) {
      setEpg({});
      setEpgStatus('error');
      console.warn('[EPG] 加载失败：', e);
    }
  }

  useEffect(() => {
    if (!groups.length) return;
    void refreshEpg(liveIdx, groups, channelName);
  }, [liveIdx, groups, channelName]);

  useEffect(() => {
    if (epgTimer.current != null) { window.clearTimeout(epgTimer.current); epgTimer.current = null; }
    if (!curChannel) return;
    const e = epg[curChannel['tvg-id']] || epg[curChannel['tvg-name']] || epg[curChannel.name];
    const at = e?.current?.endTime ?? e?.next?.startTime;
    if (!at) return;
    const delay = Math.max(1000, Math.min(at - Date.now() + 1000, 6 * 3600 * 1000));
    epgTimer.current = window.setTimeout(() => { void refreshEpg(liveIdx, groups, channelName); }, delay);
    return () => {
      if (epgTimer.current != null) { window.clearTimeout(epgTimer.current); epgTimer.current = null; }
    };
  }, [epg, groupName, channelName, liveIdx]);

  async function openPrograms(channel: { name: string; 'tvg-id'?: string; 'tvg-name'?: string }) {
    const name = (channel.name || '').trim();
    if (!name) return;
    const groupList = groups
      .map((g) => ({
        group: String(g.group || '').trim(),
        channels: g.channels
          .map((c) => ({
            name: String(c.name || '').trim(),
            tvgId: String(c['tvg-id'] || '').trim(),
            tvgName: String(c['tvg-name'] || '').trim(),
          }))
          .filter((c) => !!c.name),
      }))
      .filter((g) => !!g.group && g.channels.length > 0);
    try {
      await ipcInvoke('epg:openWindow', {
        channelName: name,
        tvgId: (channel['tvg-id'] || '').trim(),
        tvgName: (channel['tvg-name'] || '').trim(),
        groups: groupList,
        currentGroup: groupName,
      });
    } catch (e) {
      console.warn('[EPG] 打开节目单窗口失败', e);
    }
  }

  const epgStatusText =
    epgStatus === 'loading' ? '加载中…'
      : epgStatus === 'ok' ? `命中 ${Object.keys(epg).length} 键`
        : epgStatus === 'empty' ? '无节目单'
          : epgStatus === 'error' ? '失败（看日志）'
            : '未触发';

  const handleCopyDiag = useCallback(() => {
    tsDiagCopyAll();
    setDiagCopied(true);
    window.setTimeout(() => setDiagCopied(false), 1600);
  }, []);

  return (
    <>
      <div className="topbar">
        <select value={liveIdx} onChange={(e) => pickLive(Number(e.target.value))} disabled={loading}>
          {lives.map((l, i) => <option key={i} value={i}>{l.name}</option>)}
        </select>

        <span className="status" style={{ marginLeft: 'auto' }}>
          {loading ? '加载中…' : `${groups.length} 组`}
        </span>
        <span className="status" style={{ marginLeft: 12, fontSize: 12, opacity: 0.7 }}>
          订阅 {subEnabled}/{subCount}
        </span>
        <span className="status" style={{ marginLeft: 12, fontSize: 12, opacity: 0.7 }}>
          EPG：{epgStatusText}
        </span>
        <span className="status" style={{ marginLeft: 12, fontSize: 12, opacity: 0.7 }}>
          播放方式：{playMode === 'vod' ? '点播' : '直播'}
          {playModeReason ? `（${playModeReason}）` : ''}
        </span>
        <button
          type="button"
          onClick={handleCopyDiag}
          title="复制最近 800 条 TS/HLS 诊断日志到剪贴板，同时 DevTools Console 里也能看到"
          style={{
            marginLeft: 12, padding: '2px 10px', borderRadius: 4,
            border: '1px solid #555', background: diagCopied ? '#2e7d32' : '#333',
            color: '#fff', fontSize: 12, cursor: 'pointer',
          }}
        >
          {diagCopied ? '✓ 已复制' : '📋 复制 TS 诊断日志'}
        </button>
      </div>

      <div className="layout-2 content" style={{ padding: 12 }}>
        <div className="left">
          {groups.map((g) => (
            <div
              key={g.group}
              className={`nav-item ${g.group === groupName ? 'active' : ''}`}
              onClick={() => {
                setGroupName(g.group);
                if (g.channels.length) pickChannel(g, g.channels[0].name, 0, groups);
              }}
            >
              {g.group} <span className="muted">({g.channels.length})</span>
            </div>
          ))}
        </div>
        <div className="right">
          {err && <div className="err" style={{ marginBottom: 10 }}>{err}</div>}
          {curGroup ? (
            <>
              <div className="row" style={{ marginBottom: 10, maxHeight: 180, overflow: 'auto' }}>
                {curGroup.channels.map((c) => (
                  <span
                    key={c.name}
                    className={`tag ${c.name === channelName ? 'active' : ''}`}
                    onClick={() => pickChannel(curGroup, c.name, 0, groups)}
                    onDoubleClick={() => openPrograms(c)}
                    title="双击查看完整节目单（独立窗口，可拖到屏幕任意位置）"
                  >
                    {c.name}
                  </span>
                ))}
              </div>
              {lines.length > 1 && (
                <div className="row" style={{ marginBottom: 8 }}>
                  <span className="muted">线路：</span>
                  {lines.map((l) => (
                    <span
                      key={l.index}
                      className={`tag ${l.index - 1 === lineIdx ? 'active' : ''}`}
                      onClick={() => {
                        setLineIdx(l.index - 1);
                        setPlayUrl(l.url);
                        saveLiveMem({ liveIdx, groupName, channelName, lineIdx: l.index - 1 });
                      }}
                    >
                      {l.name}
                    </span>
                  ))}
                </div>
              )}
              {curEpg && (curEpg.current || curEpg.next) && curChannel && (
                <div
                  className="live-epg"
                  onClick={() => openPrograms(curChannel)}
                  style={{ cursor: 'pointer' }}
                  title="点击查看完整节目单（独立窗口，可拖到屏幕任意位置）"
                >
                  {curEpg.current && (
                    <span className="live-epg-now">
                      <b>正在播</b> {curEpg.current.start}~{curEpg.current.end} {curEpg.current.title || '（无标题）'}
                    </span>
                  )}
                  {curEpg.next && (
                    <span className="muted">
                      <b>下一档</b> {curEpg.next.start} {curEpg.next.title || '（无标题）'}
                    </span>
                  )}
                  <span className="muted" style={{ marginLeft: 8, fontSize: 12 }}>📺</span>
                </div>
              )}

              {playUrl ? (
                <div className="live-player" style={{ position: 'relative' }}>
                  {playbackUrl ? (
                    <LiveVideoPlayer
                      url={playbackUrl}
                      onVideoError={handleVideoError}
                      onModeDetected={(mode, reason) => {
                        setPlayMode(mode);
                        setPlayModeReason(reason);
                      }}
                    />
                  ) : (
                    <div className="empty" style={{ width: '100%', height: '100%' }}>加载中…</div>
                  )}
                  {reconnectMsg && (
                    <div
                      style={{
                        position: 'absolute', top: 12, left: 12,
                        padding: '6px 12px', borderRadius: 6,
                        background: 'rgba(0,0,0,0.7)', color: '#ffb74d', fontSize: 13,
                        pointerEvents: 'none', zIndex: 20,
                      }}
                    >{reconnectMsg}</div>
                  )}
                </div>
              ) : (
                <div className="empty">无播放地址</div>
              )}
            </>
          ) : (
            <div className="empty">{groups.length ? '选择左侧分组' : '无直播（请先导入含 lives 的配置）'}</div>
          )}
        </div>
      </div>
    </>
  );
}
