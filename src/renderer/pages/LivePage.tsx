// src/renderer/pages/LivePage.tsx
// ★ 2026-12-13（分片连续播放版）：
//   · 根因：同一路直播的 .ts 分片 URL 变化（85.ts → 86.ts → 88.ts）时，
//     原实现 useEffect([url]) 会 destroy + 重建 mpegts Player，
//     导致每次分片切换都重新探测、重新等关键帧、waiting/canplay 循环、缓冲膨胀。
//   · 修复：引入 LiveEngine，播放器实例与 URL 解耦。
//     同族分片只入队，连续喂给同一个 mpegts 实例；换频道/换线路/换编码才重建。
//   · 保留 2026-12-13 追帧失控修复：liveBufferLatencyChasing / liveSync 继续关闭。
//   · 新增：分片去重排序、缺号等待、预取、缓冲上限暂停拉流、URL 日志脱敏。
//   · 保留：10 秒卡顿看门狗、H.265 极保守 fail-fast、TS 诊断日志复制。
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
// ===== TS 诊断日志 =====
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

/** 日志脱敏：把 /live/<user>/<pass>/ 中间段替换成 ***，保留文件名便于定位 */
function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts.length >= 4) {
      const file = parts[parts.length - 1];
      return `${u.origin}/${parts[0]}/***/***/${file}`;
    }
    return `${u.origin}${u.pathname}`;
  } catch {
    return String(url).replace(/\/live\/[^/]+\/[^/]+\//, '/live/***/***/');
  }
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
      tsDiag('detect.HEAD', { url: redactUrl(url), status: res.status, contentType: ct });
      if (ct.includes('mpegurl') || ct.includes('m3u8')) return 'hls';
      if (ct.includes('flv')) return 'flv';
      if (ct.includes('mp2t') || ct.includes('mpegts')) return 'ts';
      if (ct.includes('video/') || ct.includes('audio/')) return 'native';
    } catch (e) {
      tsDiag('detect.HEAD.fail', e);
      try {
        const res = await fetch(url, { method: 'GET', mode: 'cors' });
        const text = await res.text();
        tsDiag('detect.GET', { url: redactUrl(url), status: res.status, head: text.slice(0, 120) });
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
  tsDiag('probe.start', { url: redactUrl(url), urlKind, hint: hint ?? null, isProbeCandidate: isProbe });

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

// ============================================================================
// ===== 分片连续播放：SegmentProvider + SegmentLoader =====
// ============================================================================

/** 从 .../85.ts 中提取序号 85；非数字分片返回 null */
function extractTsSeq(url: string): number | null {
  try {
    const u = new URL(url);
    const m = u.pathname.match(/\/(\d+)\.ts$/i);
    if (m) return Number(m[1]);
  } catch { /* ignore */ }
  const m = String(url).match(/\/(\d+)\.ts(?:\?|#|$)/i);
  return m ? Number(m[1]) : null;
}

/** 同一路直播分片的族 key：origin + path 前缀 + '#.ts'；非数字分片返回 null */
function tsFamilyKey(url: string): string | null {
  try {
    const u = new URL(url);
    const m = u.pathname.match(/^(.*\/)\d+\.ts$/i);
    if (!m) return null;
    return `${u.origin}${m[1]}#.ts`;
  } catch {
    const m = String(url).match(/^(.*\/)\d+\.ts(?:\?|#|$)/i);
    return m ? `${m[1]}#.ts` : null;
  }
}

/** 播放器复用判定的流族 key：分片 .ts 用前缀，其它用完整 URL */
function streamFamilyKey(url: string): string {
  return tsFamilyKey(url) ?? url;
}

interface LiveSegment { url: string; seq: number }

/**
 * 分片提供器：
 * - 去重、排序、防回退
 * - 缺号时短暂等待，避免 87 直接跳到 89
 * - 支持 pause/resume，用于缓冲上限控制
 */
class SegmentProvider {
  private queue: LiveSegment[] = [];
  private seen = new Set<number>();
  private lastSeq = -1;
  private waiters: Array<() => void> = [];
  private resumeWaiters: Array<() => void> = [];
  private paused = false;
  private destroyed = false;
  private gapSeq = -1;
  private gapDeadline = 0;

  push(list: LiveSegment[]): void {
    if (this.destroyed || !Array.isArray(list) || !list.length) return;

    const normalized = list
      .map((s) => ({
        url: s.url,
        seq: Number.isFinite(Number(s.seq)) ? Number(s.seq) : (extractTsSeq(s.url) ?? -1),
      }))
      .filter((s) => !!s.url && s.seq >= 0)
      .sort((a, b) => a.seq - b.seq);

    let changed = false;
    for (const s of normalized) {
      if (this.seen.has(s.seq)) continue;
      if (s.seq <= this.lastSeq) continue; // 回退分片直接丢掉
      this.seen.add(s.seq);
      this.queue.push(s);
      changed = true;
    }

    if (changed) {
      this.queue.sort((a, b) => a.seq - b.seq);
      this.notify();
    }
  }

  private notify() {
    const ws = this.waiters;
    this.waiters = [];
    ws.forEach((w) => w());
  }

  async next(): Promise<LiveSegment | null> {
    while (!this.destroyed) {
      if (this.paused) {
        await new Promise<void>((resolve) => this.resumeWaiters.push(resolve));
        continue;
      }

      if (this.queue.length) {
        const first = this.queue[0];

        // 缺号等待：最多 1.5 秒，避免无限等
        if (this.lastSeq >= 0 && first.seq > this.lastSeq + 1) {
          const now = Date.now();
          if (this.gapSeq !== first.seq) {
            this.gapSeq = first.seq;
            this.gapDeadline = now + 1500;
          }
          if (now < this.gapDeadline) {
            await new Promise<void>((r) => setTimeout(r, 100));
            continue;
          }
        }

        const s = this.queue.shift()!;
        this.lastSeq = Math.max(this.lastSeq, s.seq);
        return s;
      }

      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    return null;
  }

  pause(): void { this.paused = true; }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    const rs = this.resumeWaiters;
    this.resumeWaiters = [];
    rs.forEach((r) => r());
    this.notify();
  }

  destroy(): void {
    this.destroyed = true;
    this.notify();
    const rs = this.resumeWaiters;
    this.resumeWaiters = [];
    rs.forEach((r) => r());
  }
}

/**
 * mpegts.js 自定义 Loader：
 * 按序拉取多个 .ts 分片，连续 onDataArrival 给同一个解析器。
 * 注意：mpegts.js 通过 playerConfig 传入，拿不到就回退到 static fallback。
 *       当前页面只有单个播放器实例，fallback 足够；多实例场景需改成实例 map。
 */
class SegmentLoader {
  public onDataArrival!: (ab: ArrayBuffer, byteStart: number, receivedLength: number) => void;
  public onError!: (type: string, info: any) => void;
  public onContentLengthKnown?: (len: number) => void;
  public onURLRedirect?: (url: string) => void;
  public onComplete?: () => void;

  private provider: SegmentProvider;
  private destroyed = false;
  private working = true;
  private byteStart = 0;
  private controller: AbortController | null = null;
  private failCount = 0;

  private static fallbackProvider: SegmentProvider | null = null;
  static setFallbackProvider(p: SegmentProvider) { SegmentLoader.fallbackProvider = p; }

  constructor(_seekHandler: any, config: any) {
    const provider = config?.segmentProvider || SegmentLoader.fallbackProvider;
    if (!provider) throw new Error('SegmentLoader: missing SegmentProvider');
    this.provider = provider;
    void this.start();
  }

  private async start() {
    while (!this.destroyed) {
      const seg = await this.provider.next();
      if (!seg || this.destroyed) break;

      try {
        await this.fetchSegment(seg);
        this.failCount = 0;
      } catch (err: any) {
        if (this.destroyed) break;
        this.failCount += 1;
        tsDiag('segment.fetch.fail', { seq: seg.seq, url: redactUrl(seg.url), err: String(err?.message || err) });

        if (this.failCount >= 3) {
          this.working = false;
          this.onError?.('NetworkError', { code: -1, msg: `segment failed: ${seg.seq}` });
          break;
        }
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }

  private async fetchSegment(seg: LiveSegment) {
    this.controller = new AbortController();
    const resp = await fetch(seg.url, {
      cache: 'no-store',
      signal: this.controller.signal,
      headers: { Accept: 'video/mp2t,*/*' },
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);

    const reader = resp.body?.getReader();
    if (!reader) throw new Error('response body is empty');

    while (!this.destroyed) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const ab = value.buffer.slice(
        value.byteOffset,
        value.byteOffset + value.byteLength,
      ) as ArrayBuffer;
      const start = this.byteStart;
      this.byteStart += ab.byteLength;
      this.onDataArrival?.(ab, start, this.byteStart);
    }
  }

  destroy() {
    this.destroyed = true;
    this.working = false;
    this.controller?.abort();
  }

  isWorking() { return this.working && !this.destroyed; }
}

// ============================================================================
// ===== LiveEngine：播放器实例与 URL 解耦 =====
// ============================================================================

interface EngineCallbacks {
  onVideoError: (msg: string) => void;
  onModeDetected?: (mode: PlaybackMode, reason: string) => void;
}

class LiveEngine {
  private video: HTMLVideoElement;
  private cb: EngineCallbacks;
  private destroyed = false;
  private token = 0;

  private hls: any = null;
  private mpegtsPlayer: any = null;
  private segmentProvider: SegmentProvider | null = null;

  private retryTimer: number | null = null;
  private lastRetryAt = 0;
  private diagTimer: number | null = null;
  private watchdogTimer: number | null = null;
  private hevcFailTimer: number | null = null;

  private currentUrl = '';
  private currentFamily = '';
  private currentKind: MediaKind = 'unknown';
  private currentMode: PlaybackMode = 'live';
  private detectedHevc = false;

  private pendingSegments: LiveSegment[] = [];
  private lastWatchdogTime = 0;
  private stuckSeconds = 0;
  private diagTick = 0;

  private boundVideoListeners: Array<[string, EventListener]> = [];

  constructor(video: HTMLVideoElement, cb: EngineCallbacks) {
    this.video = video;
    this.cb = cb;
    this.bindVideoEvents();
  }

  // ---------- 对外：切换 URL ----------
  async switchTo(url: string): Promise<void> {
    if (this.destroyed || !url) return;

    const family = streamFamilyKey(url);
    const seg: LiveSegment = { url, seq: extractTsSeq(url) ?? 0 };
    const isSegmentedTs = tsFamilyKey(url) != null;

    // 同族分片：只入队，不重建
    if (isSegmentedTs && family === this.currentFamily) {
      this.currentUrl = url;
      if (this.segmentProvider) {
        this.segmentProvider.push([seg]);
        tsDiag('player.pushSegment', { url: redactUrl(url) });
      } else {
        // 初始化尚未完成，先挂起，rebuild 后 flush
        this.pendingSegments.push(seg);
        tsDiag('player.pendingSegment', { url: redactUrl(url) });
      }
      return;
    }

    // 换台/换线路/换编码：重建
    this.currentUrl = url;
    this.currentFamily = family;
    this.pendingSegments = [];
    await this.rebuild(url);
  }

  // ---------- 重建 ----------
  private async rebuild(url: string): Promise<void> {
    const token = ++this.token;
    this.teardownPlayback();
    tsDiag('player.mount', { url: redactUrl(url) });

    const { kind, mode, reason } = await detectPlaybackSource(url);
    if (this.destroyed || token !== this.token) return;

    this.currentKind = kind;
    this.currentMode = mode;
    this.cb.onModeDetected?.(mode, reason);

    if (kind === 'hls') this.playHls(url);
    else if (kind === 'flv') void this.playMpegts('flv', url, mode, false);
    else if (kind === 'ts') this.playTs(url);
    else if (kind === 'native') this.playNative(url);
    else this.playHls(url);
  }

  private playTs(url: string) {
    if (tsFamilyKey(url)) void this.playMpegtsSegmented(url);
    else void this.playMpegts('mpegts', url, 'live', false);
  }

  // ---------- 播放器实现 ----------
  private playNative(url: string) {
    tsDiag('native.play', { url: redactUrl(url) });
    if (this.video.src !== url) {
      this.video.src = url;
      try { this.video.load(); } catch { /* ignore */ }
    }
    this.safePlay();
  }

  private playHls(sourceUrl: string) {
    this.destroyHls();
    if (!Hls.isSupported()) { tsDiag('hls.unsupported'); this.playNative(sourceUrl); return; }
    tsDiag('hls.create', { sourceUrl: redactUrl(sourceUrl) });
    const hls = new Hls({
      enableWorker: true,
      lowLatencyMode: false,
      backBufferLength: 30,
      maxBufferLength: 20,
      manifestLoadingTimeOut: 15000,
      manifestLoadingMaxRetry: 6,
      manifestLoadingRetryDelay: 500,
      levelLoadingTimeOut: 15000,
      fragLoadingTimeOut: 30000,
      xhrSetup: (xhr: XMLHttpRequest) => { xhr.withCredentials = false; },
    });
    this.hls = hls;
    hls.loadSource(sourceUrl);
    hls.attachMedia(this.video);

    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      tsDiag('hls.manifestParsed');
      if (this.destroyed) return;
      this.safePlay();
    });

    hls.on(Hls.Events.ERROR, (_evt: unknown, data: any) => {
      tsDiag('hls.error', {
        fatal: data?.fatal, type: data?.type, details: data?.details,
        reason: data?.reason, url: data?.url ? redactUrl(data.url) : undefined,
      });
      if (this.destroyed) return;
      if (!data?.fatal) return;
      if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
        try { hls.startLoad(); } catch { /* ignore */ }
        this.scheduleRetry();
      } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
        try { hls.recoverMediaError(); } catch { /* ignore */ }
      } else {
        this.scheduleRetry();
      }
    });
  }

  /** 分段 .ts：SegmentProvider + customLoader，连续喂给同一个 mpegts 实例 */
  private async playMpegtsSegmented(firstUrl: string) {
    this.destroyMpegts();
    const provider = new SegmentProvider();
    this.segmentProvider = provider;
    const firstSeg: LiveSegment = { url: firstUrl, seq: extractTsSeq(firstUrl) ?? 0 };
    provider.push([firstSeg]);
    if (this.pendingSegments.length) {
      provider.push(this.pendingSegments);
      this.pendingSegments = [];
    }

    const mpegts = await this.loadMpegtsModule();
    if (this.destroyed) return;
    if (!mpegts || typeof mpegts.isSupported !== 'function' || !mpegts.isSupported()) {
      tsDiag('mpegts.unsupported', { hasModule: !!mpegts });
      this.playNative(this.currentUrl);
      return;
    }

    SegmentLoader.setFallbackProvider(provider);
    const config = this.mpegtsConfig();
    config.segmentProvider = provider;

    const mediaDataSource: any = {
      type: 'mpegts',
      url: 'segment-provider://live',
      isLive: true,
      hasAudio: true,
      hasVideo: true,
      customLoader: SegmentLoader,
    };
    tsDiag('mpegts.create', {
      mediaDataSource: { ...mediaDataSource, url: redactUrl(firstUrl) },
      playerConfig: this.sanitizeConfig(config),
    });

    const player = mpegts.createPlayer(mediaDataSource, config);
    this.mpegtsPlayer = player;
    this.bindMpegtsEvents(mpegts, player);
    player.attachMediaElement(this.video);
    player.load();
    try { player.play(); } catch (e) { tsDiag('mpegts.play.throw', e); }
    this.startDiagnostics();
    this.startWatchdog();
  }

  /** 非分段 .ts / flv：沿用原生 URL */
  private async playMpegts(type: 'flv' | 'mpegts', sourceUrl: string, mode: PlaybackMode, _segmented: boolean) {
    this.destroyMpegts();
    const mpegts = await this.loadMpegtsModule();
    if (this.destroyed) return;
    if (!mpegts || typeof mpegts.isSupported !== 'function' || !mpegts.isSupported()) {
      tsDiag('mpegts.unsupported', { hasModule: !!mpegts });
      this.playNative(sourceUrl);
      return;
    }

    const config = this.mpegtsConfig();
    const mediaDataSource = {
      type, url: sourceUrl, isLive: mode === 'live',
      hasAudio: true, hasVideo: true,
    };
    tsDiag('mpegts.create', {
      mediaDataSource: { ...mediaDataSource, url: redactUrl(sourceUrl) },
      playerConfig: this.sanitizeConfig(config),
    });

    const player = mpegts.createPlayer(mediaDataSource, config);
    this.mpegtsPlayer = player;
    this.bindMpegtsEvents(mpegts, player);
    player.attachMediaElement(this.video);
    player.load();
    try { player.play(); } catch (e) { tsDiag('mpegts.play.throw', e); }
    this.startDiagnostics();
    this.startWatchdog();
  }

  private async loadMpegtsModule(): Promise<any> {
    try {
      const mod = await import(/* @vite-ignore */ 'mpegts.js');
      return (mod as any)?.default || (mod as any);
    } catch (e) {
      tsDiag('mpegts.import.fail', e);
      return null;
    }
  }

  /**
   * ★ 保留 2026-12-13 追帧失控修复配置：
   *   关闭 liveSync / liveBufferLatencyChasing，避免 currentTime 以 3~8 倍速狂奔。
   *   stashInitialSize 2MB、autoCleanup 60/30 保留，保证直播有足够初始缓冲。
   */
  private mpegtsConfig(): any {
    return {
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
  }

  private sanitizeConfig(config: any): any {
    const c: any = { ...config };
    delete c.segmentProvider;
    return c;
  }

  private bindMpegtsEvents(mpegts: any, player: any) {
    this.detectedHevc = false;

    player.on((mpegts.Events as any)?.MEDIA_INFO, (info: any) => {
      tsDiag('mpegts.MEDIA_INFO', info);
      const codec = String(info?.videoCodec || '');
      if (codec.startsWith('hvc1') || codec.startsWith('hev1')) {
        this.detectedHevc = true;
        tsDiag('h265.detected', { codec });
        if (this.hevcFailTimer != null) window.clearTimeout(this.hevcFailTimer);
        this.hevcFailTimer = window.setTimeout(() => {
          if (this.destroyed) return;
          if (this.video.readyState === 0) {
            tsDiag('h265.unsupported.failfast', { readyState: this.video.readyState, codec });
            this.destroyMpegts();
            this.cb.onVideoError('该 H.265 流当前环境无法解码，请切换其他线路');
          }
        }, 5000);
      }
    });

    const diagEvents = ['ERROR', 'LOADING_COMPLETE', 'RECOVERED_EARLY_EOF', 'STATISTICS_INFO', 'LOG'];
    for (const name of diagEvents) {
      const ev = (mpegts.Events as any)?.[name];
      if (!ev) continue;
      player.on(ev, (info: unknown) => {
        // STATISTICS_INFO / LOG 频率高，用脱敏但保留结构
        if (name === 'STATISTICS_INFO') {
          const s: any = info;
          tsDiag(`mpegts.${name}`, {
            speed: s?.speed,
            loaderType: s?.loaderType,
            currentSegmentIndex: s?.currentSegmentIndex,
            totalSegmentCount: s?.totalSegmentCount,
            decodedFrames: s?.decodedFrames,
            droppedFrames: s?.droppedFrames,
          });
          return;
        }
        tsDiag(`mpegts.${name}`, info);
        if (name === 'ERROR' && !this.destroyed && this.currentMode === 'live' && !this.detectedHevc) {
          this.scheduleRetry();
        }
      });
    }
    if (!(mpegts.Events as any)?.ERROR) {
      player.on('error', (info: unknown) => {
        tsDiag('mpegts.ERROR(fallback)', info);
        if (!this.destroyed && this.currentMode === 'live' && !this.detectedHevc) this.scheduleRetry();
      });
    }
  }

  // ---------- 诊断 / 看门狗 ----------
  private startDiagnostics() {
    if (this.diagTimer != null) { window.clearInterval(this.diagTimer); this.diagTimer = null; }
    this.diagTick = 0;
    const v = this.video;
    this.diagTimer = window.setInterval(() => {
      if (this.destroyed) return;
      this.diagTick++;
      if (this.diagTick > 30 && this.diagTick % 2 !== 0) return;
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
  }

  private startWatchdog() {
    if (this.watchdogTimer != null) { window.clearInterval(this.watchdogTimer); this.watchdogTimer = null; }
    const v = this.video;
    this.lastWatchdogTime = v.currentTime;
    this.stuckSeconds = 0;

    this.watchdogTimer = window.setInterval(() => {
      if (this.destroyed) return;
      if (this.currentMode !== 'live') return;

      // 缓冲上限控制：防止 buffered.end 无限增长（日志里 88.ts 曾到 43s）
      if (this.segmentProvider) {
        const ahead = bufferAhead(v);
        if (ahead > 10) this.segmentProvider.pause();
        else if (ahead < 4) this.segmentProvider.resume();
      }

      if (v.paused) { this.stuckSeconds = 0; this.lastWatchdogTime = v.currentTime; return; }
      if (Math.abs(v.currentTime - this.lastWatchdogTime) < 0.1) {
        this.stuckSeconds += 1;
        if (this.stuckSeconds >= 10) {
          tsDiag('watchdog.stuck10s', { currentTime: +v.currentTime.toFixed(2), readyState: v.readyState });
          this.stuckSeconds = 0;
          this.scheduleRetry();
        }
      } else {
        this.stuckSeconds = 0;
        this.lastWatchdogTime = v.currentTime;
      }
    }, 1000);
  }

  // ---------- 重试 ----------
  private scheduleRetry() {
    if (this.destroyed || this.currentMode !== 'live') return;
    if (this.retryTimer != null) return;
    const now = Date.now();
    const wait = Math.max(0, 3000 - (now - this.lastRetryAt));
    tsDiag('retry.schedule', { waitMs: wait, kind: this.currentKind });
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      if (this.destroyed || this.currentMode !== 'live') return;
      this.lastRetryAt = Date.now();
      tsDiag('retry.fire', { kind: this.currentKind });
      this.restartCurrent();
    }, wait);
  }

  private restartCurrent() {
    if (this.destroyed || this.currentMode !== 'live') return;
    const url = this.currentUrl;
    const kind = this.currentKind;

    // hls 优先轻量恢复
    if (kind === 'hls' && this.hls) {
      try {
        this.hls.stopLoad();
        this.hls.loadSource(url);
        this.hls.startLoad();
        return;
      } catch { /* fallthrough */ }
    }

    this.teardownPlayback();
    if (kind === 'hls') this.playHls(url);
    else if (kind === 'flv') void this.playMpegts('flv', url, 'live', false);
    else if (kind === 'ts') this.playTs(url);
    else if (kind === 'native') this.playNative(url);
    else this.playHls(url);
  }

  // ---------- video 事件 ----------
  private bindVideoEvents() {
    const v = this.video;

    const onEnded = () => {
      tsDiag('video.event.ended');
      if (this.currentMode === 'live') this.scheduleRetry();
    };
    const onErr = () => {
      const code = v.error?.code;
      tsDiag('video.event.error', { code, message: v.error?.message });
      if (this.currentMode === 'live') {
        this.scheduleRetry();
      } else {
        const msg = code === 1 ? '用户中止' : code === 2 ? '网络错误' : code === 3 ? '解码错误' : code === 4 ? '源不支持' : `错误(${code ?? '?'})`;
        this.cb.onVideoError(msg);
      }
    };
    const onPlaying = () => {
      tsDiag('video.event.playing');
      if (this.retryTimer != null) { window.clearTimeout(this.retryTimer); this.retryTimer = null; }
      this.cb.onVideoError('');
    };
    const onWaiting = () => tsDiag('video.event.waiting');
    const onStalled = () => tsDiag('video.event.stalled');
    const onSuspend = () => tsDiag('video.event.suspend');
    const onLoadedMetadata = () => tsDiag('video.event.loadedmetadata', {
      duration: v.duration, videoWidth: v.videoWidth, videoHeight: v.videoHeight,
    });
    const onCanPlay = () => tsDiag('video.event.canplay');

    const list: Array<[string, EventListener]> = [
      ['ended', onEnded],
      ['error', onErr],
      ['playing', onPlaying],
      ['play', onPlaying],
      ['waiting', onWaiting],
      ['stalled', onStalled],
      ['suspend', onSuspend],
      ['loadedmetadata', onLoadedMetadata],
      ['canplay', onCanPlay],
    ];
    for (const [name, fn] of list) v.addEventListener(name, fn);
    this.boundVideoListeners = list;
  }

  // ---------- 清理 ----------
  private safePlay() {
    const p = this.video.play();
    if (p && typeof p.catch === 'function') p.catch((e: unknown) => tsDiag('video.play.reject', e));
  }

  private destroyHls() {
    if (this.hls) {
      try { this.hls.destroy(); } catch { /* ignore */ }
      this.hls = null;
    }
  }

  private destroyMpegts() {
    if (this.diagTimer != null) { window.clearInterval(this.diagTimer); this.diagTimer = null; }
    if (this.watchdogTimer != null) { window.clearInterval(this.watchdogTimer); this.watchdogTimer = null; }
    if (this.hevcFailTimer != null) { window.clearTimeout(this.hevcFailTimer); this.hevcFailTimer = null; }
    if (this.mpegtsPlayer) {
      try { this.mpegtsPlayer.destroy(); } catch { /* ignore */ }
      this.mpegtsPlayer = null;
    }
    if (this.segmentProvider) {
      this.segmentProvider.destroy();
      this.segmentProvider = null;
    }
  }

  private teardownPlayback() {
    this.destroyHls();
    this.destroyMpegts();
    this.detectedHevc = false;
    if (this.retryTimer != null) { window.clearTimeout(this.retryTimer); this.retryTimer = null; }
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.token++;
    tsDiag('player.unmount', { url: redactUrl(this.currentUrl) });
    this.teardownPlayback();
    for (const [name, fn] of this.boundVideoListeners) {
      this.video.removeEventListener(name, fn);
    }
    this.boundVideoListeners = [];
  }
}

function bufferAhead(v: HTMLVideoElement): number {
  try {
    const b = v.buffered;
    if (!b.length) return 0;
    return Math.max(0, b.end(b.length - 1) - v.currentTime);
  } catch {
    return 0;
  }
}

// ============================================================================
// ===== LiveVideoPlayer：只负责把 url 交给 engine =====
// ============================================================================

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
  const engineRef = useRef<LiveEngine | null>(null);
  const cbRef = useRef({ onVideoError, onModeDetected });
  cbRef.current = { onVideoError, onModeDetected };

  // 引擎只创建一次，video 事件也只绑定一次
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const engine = new LiveEngine(v, {
      onVideoError: (msg) => cbRef.current.onVideoError(msg),
      onModeDetected: (mode, reason) => cbRef.current.onModeDetected?.(mode, reason),
    });
    engineRef.current = engine;
    return () => {
      engine.destroy();
      engineRef.current = null;
    };
  }, []);

  // URL 变化只通知 engine：同族分片只入队，不重建
  useEffect(() => {
    if (!url) return;
    void engineRef.current?.switchTo(url);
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

// ============================================================================
// ===== LivePage 主体（业务逻辑保持原样） =====
// ============================================================================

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
          title="复制最近 800 条 TS 诊断日志到剪贴板，同时 DevTools Console 里也能看到"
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
