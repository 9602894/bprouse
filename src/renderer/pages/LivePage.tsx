// src/renderer/pages/LivePage.tsx
// ★ 2026-12-17（m3u8 参数探测 + 策略自适应版，酷9 兼容）
//   · 新增 M3U8Probe：mount 后先 fetch manifest + 首片，解析 TARGETDURATION / EXTINF / DISCONTINUITY / MAP / 是否含媒体。
//   · chooseHlsPolicy 按探测结果分 4 档策略：no-media / gap-prone / slow-first / normal。
//   · 策略决定 hls.js 参数、看门狗首片超时、startPosition、坏片升级阈值。
//   · 探测结果缓存到 hlsPolicies（按 origin+pathname），切回同源不重复探测。
//   · 探测失败（网络错/超时）回退到 old default 策略，不阻塞播放。
//   · 保留上一版：fragParsingError 不立刻重连、锚点清 0、restart 完整重建。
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
    return JSON.stringify(v, (_k, val) => (typeof val === 'function' ? `[Function ${val.name || 'anonymous'}]` : val));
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
  try { if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).catch(() => undefined); } catch { /* ignore */ }
  return text;
}

function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts.length >= 4) return `${u.origin}/${parts[0]}/***/***/${parts[parts.length - 1]}`;
    return `${u.origin}${u.pathname}`;
  } catch {
    return String(url).replace(/\/live\/[^/]+\/[^/]+\//, '/live/***/***/');
  }
}

function tsFamilyKey(url: string): string | null {
  try {
    const u = new URL(url);
    const m = u.pathname.match(/^(.*\/)\d+\.ts$/i);
    return m ? `${u.origin}${m[1]}#.ts` : null;
  } catch {
    const m = String(url).match(/^(.*\/)\d+\.ts(?:\?|#|$)/i);
    return m ? `${m[1]}#.ts` : null;
  }
}

// ============================================================================
// ===== m3u8 参数探测 =====
// ============================================================================
interface M3U8ProbeResult {
  ok: boolean;
  manifestMs: number;
  firstFragMs: number;
  targetDuration: number;
  segDurations: number[];
  segCount: number;
  isLive: boolean;
  hasDiscontinuity: boolean;
  hasMap: boolean;
  hasByteRange: boolean;
  fragHasMedia: boolean;
  codecHint: string;
  reason: string;
}

interface HlsPolicy {
  name: 'no-media' | 'gap-prone' | 'slow-first' | 'normal';
  fragLoadingTimeOut: number;
  fragLoadingMaxRetry: number;
  fragLoadingRetryDelay: number;
  maxBufferHole: number;
  nudgeMaxRetry: number;
  nudgeOffset: number;
  skipBufferHolePadding: number;
  maxBufferLength: number;
  maxMaxBufferLength: number;
  liveSyncDurationCount: number;
  liveMaxLatencyDurationCount: number;
  startPosition: number;         // -1 = 默认
  firstFragTimeoutMs: number;    // 看门狗首片超时
  fragParsingErrorLimit: number; // 坏片升级阈值
  enableLowLatency: boolean;
}

const hlsPolicyCache = new Map<string, { probe: M3U8ProbeResult; policy: HlsPolicy }>();

function hlsPolicyKey(url: string): string {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return url;
  }
}

function fetchWithTimeout(url: string, ms: number): Promise<Response> {
  const ctrl = new AbortController();
  const t = window.setTimeout(() => ctrl.abort(), ms);
  return fetch(url, { signal: ctrl.signal, mode: 'cors', credentials: 'omit' })
    .finally(() => window.clearTimeout(t));
}

function parseManifest(text: string): {
  targetDuration: number;
  segDurations: number[];
  segUrls: string[];
  isLive: boolean;
  hasDiscontinuity: boolean;
  hasMap: boolean;
  hasByteRange: boolean;
  codecHint: string;
} {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let targetDuration = 0;
  const segDurations: number[] = [];
  const segUrls: string[] = [];
  let isLive = true;
  let hasDiscontinuity = false;
  let hasMap = false;
  let hasByteRange = false;
  let codecHint = '';
  let pendingDur = -1;

  for (const line of lines) {
    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      const v = parseFloat(line.slice('#EXT-X-TARGETDURATION:'.length));
      if (Number.isFinite(v)) targetDuration = v;
    } else if (line.startsWith('#EXTINF:')) {
      const v = parseFloat(line.slice('#EXTINF:'.length));
      pendingDur = Number.isFinite(v) ? v : 0;
    } else if (line.startsWith('#EXT-X-ENDLIST')) {
      isLive = false;
    } else if (line.startsWith('#EXT-X-DISCONTINUITY')) {
      hasDiscontinuity = true;
    } else if (line.startsWith('#EXT-X-MAP:')) {
      hasMap = true;
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      hasByteRange = true;
    } else if (line.startsWith('#EXT-X-STREAM-INF:') && !codecHint) {
      const m = line.match(/CODECS="([^"]+)"/);
      if (m) codecHint = m[1];
    } else if (!line.startsWith('#') && pendingDur >= 0) {
      segDurations.push(pendingDur);
      segUrls.push(line);
      pendingDur = -1;
    }
  }
  return { targetDuration, segDurations, segUrls, isLive, hasDiscontinuity, hasMap, hasByteRange, codecHint };
}

function looksLikeMedia(buff: ArrayBuffer): boolean {
  const u8 = new Uint8Array(buff.slice(0, 4096));
  // TS sync byte 0x47 且间隔 188（粗判）
  let tsCount = 0;
  for (let i = 0; i < u8.length; i++) {
    if (u8[i] === 0x47 && (i + 188 < u8.length ? u8[i + 188] === 0x47 : true)) tsCount++;
  }
  if (tsCount >= 2) return true;
  // fMP4: 'ftyp' box 在开头 0..12
  for (let i = 0; i + 4 <= Math.min(u8.length, 64); i += 4) {
    if (u8[i] === 0x66 && u8[i + 1] === 0x74 && u8[i + 2] === 0x79 && u8[i + 3] === 0x70) return true;
  }
  return false;
}

async function probeM3U8(url: string, timeoutMs = 8000): Promise<M3U8ProbeResult> {
  const base: M3U8ProbeResult = {
    ok: false, manifestMs: 0, firstFragMs: 0, targetDuration: 0, segDurations: [], segCount: 0,
    isLive: true, hasDiscontinuity: false, hasMap: false, hasByteRange: false,
    fragHasMedia: false, codecHint: '', reason: '',
  };
  const t0 = Date.now();
  let text = '';
  try {
    const res = await fetchWithTimeout(url, timeoutMs);
    base.manifestMs = Date.now() - t0;
    if (!res.ok) { base.reason = `manifest http ${res.status}`; return base; }
    text = await res.text();
  } catch (e) {
    base.reason = `manifest fetch fail: ${(e as Error)?.message || e}`;
    return base;
  }
  if (!text.trim().startsWith('#EXTM3U')) { base.reason = 'not m3u8'; return base; }

  const p = parseManifest(text);
  base.targetDuration = p.targetDuration;
  base.segDurations = p.segDurations;
  base.segCount = p.segUrls.length;
  base.isLive = p.isLive;
  base.hasDiscontinuity = p.hasDiscontinuity;
  base.hasMap = p.hasMap;
  base.hasByteRange = p.hasByteRange;
  base.codecHint = p.codecHint;

  // 探测首片（取窗口内第一个分片，相对 URL 解析）
  const firstSegRel = p.segUrls[0];
  if (!firstSegRel) { base.reason = 'no seg in manifest'; base.ok = true; return base; }

  let firstSegAbs = firstSegRel;
  try { firstSegAbs = new URL(firstSegRel, url).toString(); } catch { /* keep */ }
  const t1 = Date.now();
  try {
    const res = await fetchWithTimeout(firstSegAbs, timeoutMs);
    base.firstFragMs = Date.now() - t1;
    if (res.ok) {
      const buf = await res.arrayBuffer();
      base.fragHasMedia = buf.byteLength > 0 && looksLikeMedia(buf);
      if (!base.fragHasMedia) base.reason = 'first frag has no media';
    } else {
      base.reason = `first frag http ${res.status}`;
    }
  } catch (e) {
    base.firstFragMs = Date.now() - t1;
    base.reason = `first frag fetch fail: ${(e as Error)?.message || e}`;
  }
  base.ok = true;
  return base;
}

function chooseHlsPolicy(probe: M3U8ProbeResult): HlsPolicy {
  const targetDur = probe.targetDuration || 0;
  const slow = probe.firstFragMs > 6000 || targetDur >= 6;

  // 段时长方差：有 ≤1s 或 ≥2×target 的段 → gap-prone
  let gapProne = probe.hasDiscontinuity || probe.hasByteRange;
  if (!gapProne && probe.segDurations.length >= 2 && targetDur > 0) {
    const minD = Math.min(...probe.segDurations);
    const maxD = Math.max(...probe.segDurations);
    if (minD <= 1 || maxD >= targetDur * 2) gapProne = true;
  }

  const noMedia = probe.ok && !probe.fragHasMedia;

  const base: HlsPolicy = {
    name: 'normal',
    fragLoadingTimeOut: 15000,
    fragLoadingMaxRetry: 6,
    fragLoadingRetryDelay: 1000,
    maxBufferHole: 0.5,
    nudgeMaxRetry: 20,
    nudgeOffset: 0.2,
    skipBufferHolePadding: 0.15,
    maxBufferLength: 60,
    maxMaxBufferLength: 90,
    liveSyncDurationCount: 3,
    liveMaxLatencyDurationCount: 6,
    startPosition: -1,
    firstFragTimeoutMs: 18000,
    fragParsingErrorLimit: 8,
    enableLowLatency: false,
  };

  if (noMedia) {
    return {
      ...base, name: 'no-media',
      fragLoadingTimeOut: 12000, fragLoadingMaxRetry: 4, fragLoadingRetryDelay: 800,
      fragParsingErrorLimit: 3,
      startPosition: 1,                       // 跳过坏的首片
      firstFragTimeoutMs: 16000,
      maxBufferHole: 0.6, nudgeMaxRetry: 22, nudgeOffset: 0.2, skipBufferHolePadding: 0.18,
    };
  }
  if (gapProne) {
    return {
      ...base, name: 'gap-prone',
      maxBufferHole: 0.8, nudgeMaxRetry: 25, nudgeOffset: 0.25, skipBufferHolePadding: 0.2,
      liveMaxLatencyDurationCount: 8,
      fragLoadingTimeOut: 16000, fragLoadingMaxRetry: 6, fragLoadingRetryDelay: 1000,
      firstFragTimeoutMs: 20000,
      fragParsingErrorLimit: 6,
      maxBufferLength: 80, maxMaxBufferLength: 120,
    };
  }
  if (slow) {
    return {
      ...base, name: 'slow-first',
      fragLoadingTimeOut: 20000, fragLoadingMaxRetry: 5, fragLoadingRetryDelay: 1200,
      firstFragTimeoutMs: 25000,
      maxBufferHole: 0.5, nudgeMaxRetry: 20, nudgeOffset: 0.2, skipBufferHolePadding: 0.15,
      fragParsingErrorLimit: 8,
    };
  }
  return base;
}

async function getM3U8Policy(url: string): Promise<{ probe: M3U8ProbeResult; policy: HlsPolicy }> {
  const key = hlsPolicyKey(url);
  const hit = hlsPolicyCache.get(key);
  if (hit) {
    tsDiag('m3u8.policy.reuse', { key, policy: hit.policy.name, probe: { targetDuration: hit.probe.targetDuration, firstFragMs: hit.probe.firstFragMs, fragHasMedia: hit.probe.fragHasMedia, hasDiscontinuity: hit.probe.hasDiscontinuity } });
    return hit;
  }
  tsDiag('m3u8.probe.start', { key });
  const probe = await probeM3U8(url);
  const policy = chooseHlsPolicy(probe);
  hlsPolicyCache.set(key, { probe, policy });
  tsDiag('m3u8.probe.result', {
    key, ok: probe.ok, reason: probe.reason,
    manifestMs: probe.manifestMs, firstFragMs: probe.firstFragMs,
    targetDuration: probe.targetDuration, segCount: probe.segCount,
    segDurations: probe.segDurations.slice(0, 8),
    isLive: probe.isLive, hasDiscontinuity: probe.hasDiscontinuity,
    hasMap: probe.hasMap, hasByteRange: probe.hasByteRange,
    fragHasMedia: probe.fragHasMedia, codecHint: probe.codecHint,
    policy: policy.name,
  });
  return { probe, policy };
}

// ============================================================================
// ===== HLS 源自适应 Profile（保留，作为策略的叠加层）=====
// ============================================================================
interface HlsSourceProfile {
  typicalFirstFragMs: number;
  samples: number;
  failCount: number;
}
const hlsProfiles = new Map<string, HlsSourceProfile>();

function getHlsProfile(url: string): HlsSourceProfile {
  const key = hlsPolicyKey(url);
  let p = hlsProfiles.get(key);
  if (!p) {
    p = { typicalFirstFragMs: 0, samples: 0, failCount: 0 };
    hlsProfiles.set(key, p);
  }
  return p;
}

function recordHlsFirstFrag(url: string, ms: number): void {
  if (!Number.isFinite(ms) || ms <= 0) return;
  const p = getHlsProfile(url);
  p.typicalFirstFragMs = p.samples === 0 ? ms : p.typicalFirstFragMs * 0.7 + ms * 0.3;
  p.samples += 1;
  p.failCount = 0;
  tsDiag('hls.profile.record', { key: hlsPolicyKey(url), ms: Math.round(ms), typical: Math.round(p.typicalFirstFragMs), samples: p.samples });
}

function recordHlsFailure(url: string): void {
  const p = getHlsProfile(url);
  p.failCount += 1;
  tsDiag('hls.profile.fail', { key: hlsPolicyKey(url), failCount: p.failCount, typical: Math.round(p.typicalFirstFragMs), samples: p.samples });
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
interface LiveSubChangedPayload { updated: boolean; updatedIds: string[]; failedIds: string[]; reason: 'startup' | 'manual' | 'crud' }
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

interface DetectedSource { kind: MediaKind; mode: PlaybackMode; reason: string }

async function detectPlaybackSource(url: string): Promise<DetectedSource> {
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
// ===== LiveEngine =====
// ============================================================================

interface EngineCallbacks {
  onVideoError: (msg: string) => void;
  onModeDetected?: (mode: PlaybackMode, reason: string) => void;
  onBadSegment?: (info: { readyState: number; decodedFrames: number; speed: number }) => void;
}

// TS 阈值
const FIRST_FRAME_GRACE_SECONDS = 15;
const MIDSTREAM_STUCK_SECONDS = 8;
const HEVC_MIDSTREAM_STUCK_SECONDS = 11;
const RETRY_INTERVAL_MS = 2000;
const SLOW_SPEED_THRESHOLD = 150;
const SLOW_SPEED_DURATION = 8;

// HLS 阈值（部分被 Policy 覆盖）
const HLS_FIRST_FRAME_GRACE_SECONDS = 60;
const HLS_APPEND_STUCK_SECONDS = 30;
const HLS_NO_METADATA_SECONDS = 45;
const HLS_MIDSTREAM_STUCK_SECONDS = 30;
const HLS_RETRY_INTERVAL_MS = 6000;
const HLS_EDGE_WAIT_SECONDS = 10;
const HLS_NO_FRAG_START_SECONDS = 25;
const HLS_FRAG_PARSE_ERR_WINDOW_MS = 25000;

class LiveEngine {
  private video: HTMLVideoElement;
  private cb: EngineCallbacks;
  private destroyed = false;

  private hls: any = null;
  private mpegtsPlayer: any = null;

  private retryTimer: number | null = null;
  private lastRetryAt = 0;
  private diagTimer: number | null = null;
  private watchdogTimer: number | null = null;
  private hevcFailTimer: number | null = null;

  private currentUrl = '';
  private currentFamily = '';
  private currentKind: MediaKind = 'unknown';
  private currentMode: PlaybackMode = 'live';
  private currentPolicy: HlsPolicy | null = null;
  private detectedHevc = false;

  private detectedByFamily = new Map<string, DetectedSource>();

  private lastWatchdogTime = 0;
  private stuckSeconds = 0;
  private diagTick = 0;
  private firstCanPlaySeen = false;
  private hlsHasPlayedOnce = false;

  private lastDecodedFrames = 0;
  private lastSpeed = 0;
  private lastBufferedEnd = 0;
  private slowSpeedSeconds = 0;
  private badSegmentMarked = false;
  private lastRateLogged = 1;
  private lastBenignDiagAt = 0;
  private fragParsingErrors = 0;
  private fragLoadingStarted = 0;
  private fragLoadedCount = 0;
  private hlsManifestAt = 0;
  private fragLoadingFirstAt = 0;
  private firstFragLoadedRecorded = false;
  private lastGoodFragAt = 0;

  private boundVideoListeners: Array<[string, EventListener]> = [];

  constructor(video: HTMLVideoElement, cb: EngineCallbacks) {
    this.video = video;
    this.cb = cb;
    this.bindVideoEvents();
  }

  async switchTo(url: string): Promise<void> {
    if (this.destroyed || !url) return;
    this.badSegmentMarked = false;
    this.currentUrl = url;
    this.currentFamily = tsFamilyKey(url) ?? url;
    this.teardown();
    tsDiag('player.mount', { url: redactUrl(url) });

    let detected = this.detectedByFamily.get(this.currentFamily);
    if (!detected) {
      detected = await detectPlaybackSource(url);
      if (this.destroyed) return;
      this.detectedByFamily.set(this.currentFamily, detected);
    } else {
      tsDiag('probe.reuse', { family: this.currentFamily, kind: detected.kind, mode: detected.mode });
    }

    this.currentKind = detected.kind;
    this.currentMode = detected.mode;
    this.cb.onModeDetected?.(detected.mode, detected.reason);

    if (detected.kind === 'hls') {
      // ★ 先探测 m3u8 参数，再按策略播放
      await this.prepareHlsPolicy(url);
      if (this.destroyed) return;
      this.playHls(url);
    }
    else if (detected.kind === 'flv') void this.playMpegts('flv', url, detected.mode);
    else if (detected.kind === 'ts') void this.playMpegts('mpegts', url, detected.mode);
    else if (detected.kind === 'native') this.playNative(url);
    else {
      await this.prepareHlsPolicy(url);
      if (this.destroyed) return;
      this.playHls(url);
    }
  }

  private async prepareHlsPolicy(url: string): Promise<void> {
    try {
      const { probe, policy } = await getM3U8Policy(url);
      this.currentPolicy = policy;
      this.cb.onModeDetected?.(this.currentMode, `hls:${policy.name}${probe.fragHasMedia ? '' : ':noMedia'}`);
    } catch (e) {
      tsDiag('m3u8.probe.throw', e);
      this.currentPolicy = chooseHlsPolicy({
        ok: false, manifestMs: 0, firstFragMs: 0, targetDuration: 0, segDurations: [],
        segCount: 0, isLive: true, hasDiscontinuity: false, hasMap: false, hasByteRange: false,
        fragHasMedia: true, codecHint: '', reason: 'probe throw',
      });
    }
  }

  private safePlay() {
    const p = this.video.play();
    if (p && typeof p.catch === 'function') {
      p.catch((e: any) => {
        if (e?.name === 'AbortError') {
          tsDiag('video.play.abort', { message: e?.message });
          return;
        }
        tsDiag('video.play.reject', e);
      });
    }
  }

  private playNative(url: string) {
    tsDiag('native.play', { url: redactUrl(url) });
    if (this.video.src !== url) { this.video.src = url; try { this.video.load(); } catch { /* ignore */ } }
    this.safePlay();
  }

  // ---------- HLS：按策略 ----------
  private playHls(sourceUrl: string) {
    this.destroyHls();
    if (!Hls.isSupported()) { tsDiag('hls.unsupported'); this.playNative(sourceUrl); return; }

    const policy = this.currentPolicy ?? chooseHlsPolicy({
      ok: false, manifestMs: 0, firstFragMs: 0, targetDuration: 0, segDurations: [],
      segCount: 0, isLive: true, hasDiscontinuity: false, hasMap: false, hasByteRange: false,
      fragHasMedia: true, codecHint: '', reason: 'no policy',
    });

    tsDiag('hls.create', {
      sourceUrl: redactUrl(sourceUrl),
      policy: policy.name,
      profile: getHlsProfile(sourceUrl),
      params: {
        fragLoadingTimeOut: policy.fragLoadingTimeOut,
        fragLoadingMaxRetry: policy.fragLoadingMaxRetry,
        fragLoadingRetryDelay: policy.fragLoadingRetryDelay,
        maxBufferHole: policy.maxBufferHole,
        nudgeMaxRetry: policy.nudgeMaxRetry,
        nudgeOffset: policy.nudgeOffset,
        skipBufferHolePadding: policy.skipBufferHolePadding,
        liveSyncDurationCount: policy.liveSyncDurationCount,
        liveMaxLatencyDurationCount: policy.liveMaxLatencyDurationCount,
        startPosition: policy.startPosition,
        firstFragTimeoutMs: policy.firstFragTimeoutMs,
        fragParsingErrorLimit: policy.fragParsingErrorLimit,
      },
    });

    const hls = new Hls({
      enableWorker: true,
      lowLatencyMode: policy.enableLowLatency,
      useNativeHLS: false,
      backBufferLength: 30,

      maxBufferLength: policy.maxBufferLength,
      maxMaxBufferLength: policy.maxMaxBufferLength,
      maxBufferSize: 60 * 1000 * 1000,

      maxBufferHole: policy.maxBufferHole,
      nudgeOffset: policy.nudgeOffset,
      nudgeMaxRetry: policy.nudgeMaxRetry,
      skipBufferHolePadding: policy.skipBufferHolePadding,

      detectStallWithCurrentTimeMs: 2500,
      highBufferWatchdogPeriod: 3,

      liveSyncDurationCount: policy.liveSyncDurationCount,
      liveMaxLatencyDurationCount: policy.liveMaxLatencyDurationCount,
      liveDurationInfinity: true,

      fragLoadingMaxRetry: policy.fragLoadingMaxRetry,
      fragLoadingRetryDelay: policy.fragLoadingRetryDelay,
      fragLoadingTimeOut: policy.fragLoadingTimeOut,

      manifestLoadingTimeOut: 20000,
      manifestLoadingMaxRetry: 8,
      manifestLoadingRetryDelay: 500,
      levelLoadingTimeOut: 20000,
      appendErrorMaxRetry: 12,

      startPosition: policy.startPosition,

      xhrSetup: (xhr: XMLHttpRequest) => { xhr.withCredentials = false; },
    });
    this.hls = hls;
    hls.loadSource(sourceUrl);
    hls.attachMedia(this.video);

    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      tsDiag('hls.manifestParsed', { policy: policy.name });
      this.hlsManifestAt = Date.now();
      if (this.destroyed) return;
      this.safePlay();
    });

    hls.on(Hls.Events.FRAG_LOADING, () => {
      this.fragLoadingStarted += 1;
      if (this.fragLoadingStarted === 1) {
        this.fragLoadingFirstAt = Date.now();
        tsDiag('hls.fragLoading.first', {
          sinceManifestMs: this.hlsManifestAt ? Date.now() - this.hlsManifestAt : -1,
          sinceRestartMs: this.lastRetryAt ? Date.now() - this.lastRetryAt : -1,
        });
      }
    });

    hls.on(Hls.Events.FRAG_LOADED, () => {
      this.fragLoadedCount += 1;
      this.lastGoodFragAt = Date.now();
      if (this.fragLoadedCount === 1) {
        const sinceFrag = this.fragLoadingFirstAt ? Date.now() - this.fragLoadingFirstAt : 0;
        tsDiag('hls.fragLoaded.first', { sinceFragLoadingMs: sinceFrag });
        if (sinceFrag > 0 && !this.firstFragLoadedRecorded) {
          this.firstFragLoadedRecorded = true;
          recordHlsFirstFrag(this.currentUrl, sinceFrag);
        }
      }
      if (this.fragParsingErrors > 0) {
        tsDiag('hls.fragParsingError.recovered', { totalLoaded: this.fragLoadedCount });
        this.fragParsingErrors = 0;
      }
    });

    hls.on(Hls.Events.ERROR, (_evt: unknown, data: any) => {
      const details = String(data?.details || '');

      if (details === 'fragParsingError') {
        this.fragParsingErrors += 1;
        tsDiag('hls.fragParsingError', {
          count: this.fragParsingErrors,
          reason: data?.reason,
          url: data?.url ? redactUrl(data.url) : undefined,
        });
        const anchor = this.lastGoodFragAt || this.fragLoadingFirstAt || Date.now();
        const sinceLastGoodFrag = Date.now() - anchor;
        if (this.fragParsingErrors >= policy.fragParsingErrorLimit
          && sinceLastGoodFrag > HLS_FRAG_PARSE_ERR_WINDOW_MS
          && !this.destroyed) {
          tsDiag('hls.source.noMedia.persistent', { count: this.fragParsingErrors, policy: policy.name });
          recordHlsFailure(this.currentUrl);
          this.cb.onVideoError('该线路分片异常，尝试重连…');
          this.scheduleRetry();
        }
        return;
      }

      const BENIGN = new Set(['bufferStalledError', 'bufferSeekOverHole', 'bufferNudgeOnStall', 'bufferAppendNoProgress']);
      if (!data?.fatal && BENIGN.has(details)) {
        const now = Date.now();
        if (now - this.lastBenignDiagAt > 30000) {
          this.lastBenignDiagAt = now;
          tsDiag('hls.error.benign', { details, reason: data?.reason });
        }
        return;
      }

      tsDiag('hls.error', {
        fatal: data?.fatal, type: data?.type, details,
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

    this.startDiagnostics();
    this.startHlsWatchdog();
  }

  private destroyHls() {
    if (this.hls) { try { this.hls.destroy(); } catch { /* ignore */ } this.hls = null; }
  }

  // ---------- HLS 看门狗 ----------
  private startHlsWatchdog() {
    if (this.watchdogTimer != null) { window.clearInterval(this.watchdogTimer); this.watchdogTimer = null; }
    const v = this.video;
    const policy = this.currentPolicy;
    const firstFragTimeoutMs = policy?.firstFragTimeoutMs ?? 18000;

    this.lastWatchdogTime = v.currentTime;
    this.stuckSeconds = 0;
    this.firstCanPlaySeen = false;
    this.hlsHasPlayedOnce = false;
    let firstFrameStartAt = Date.now();
    let stuckNotified = false;
    let edgeWaitSeconds = 0;

    this.watchdogTimer = window.setInterval(() => {
      if (this.destroyed) return;
      if (this.currentMode !== 'live') return;

      if (v.currentTime > 0.1) this.hlsHasPlayedOnce = true;

      if (!this.hlsHasPlayedOnce) {
        const elapsed = (Date.now() - firstFrameStartAt) / 1000;
        const buf = v.buffered;
        const hasBuffer = buf.length > 0 && buf.end(buf.length - 1) > buf.start(buf.length - 1);

        const anchorAt = this.fragLoadingFirstAt || firstFrameStartAt;
        const sinceFragStart = (Date.now() - anchorAt) / 1000;

        if (sinceFragStart * 1000 >= firstFragTimeoutMs
          && v.readyState <= 1
          && !hasBuffer
          && this.fragLoadedCount === 0) {
          tsDiag('hls.watchdog.firstFragTimeout', {
            sinceFragStart: Math.round(sinceFragStart),
            firstFragTimeoutMs,
            policy: policy?.name,
            fragLoadingStarted: this.fragLoadingStarted,
            fragLoadedCount: this.fragLoadedCount,
            readyState: v.readyState,
            buffered: bufferSnapshot(v),
          });
          recordHlsFailure(this.currentUrl);
          this.cb.onVideoError('首片加载超时，尝试重连…');
          this.scheduleRetry();
          firstFrameStartAt = Date.now();
          this.fragLoadingFirstAt = 0;
          stuckNotified = false;
          return;
        }

        const sinceManifest = this.hlsManifestAt ? (Date.now() - this.hlsManifestAt) / 1000 : 0;
        if (sinceManifest >= HLS_NO_FRAG_START_SECONDS && v.readyState === 0 && !hasBuffer && this.fragLoadingStarted === 0) {
          tsDiag('hls.watchdog.noFragStart', {
            sinceManifest: Math.round(sinceManifest),
            fragLoadingStarted: this.fragLoadingStarted,
            fragLoadedCount: this.fragLoadedCount,
            readyState: v.readyState,
            buffered: bufferSnapshot(v),
          });
          recordHlsFailure(this.currentUrl);
          this.cb.onVideoError('该线路无响应，尝试重连…');
          this.scheduleRetry();
          firstFrameStartAt = Date.now();
          stuckNotified = false;
          return;
        }

        if (elapsed >= HLS_APPEND_STUCK_SECONDS && v.readyState >= 1 && !hasBuffer && !stuckNotified) {
          stuckNotified = true;
          tsDiag('hls.watchdog.appendStuck', { elapsed: Math.round(elapsed), readyState: v.readyState, currentTime: +v.currentTime.toFixed(2), buffered: bufferSnapshot(v) });
          this.cb.onVideoError('该线路加载缓慢，请稍候或切换其他线路');
        }

        if (elapsed >= HLS_NO_METADATA_SECONDS && v.readyState === 0 && !stuckNotified) {
          stuckNotified = true;
          tsDiag('hls.watchdog.noMetadata', { elapsed: Math.round(elapsed) });
          this.cb.onVideoError('该线路无法加载，建议切换其他线路');
        }

        if (elapsed >= HLS_FIRST_FRAME_GRACE_SECONDS) {
          tsDiag('hls.watchdog.firstFrameTimeout', { elapsed: Math.round(elapsed), readyState: v.readyState, currentTime: +v.currentTime.toFixed(2), buffered: bufferSnapshot(v) });
          recordHlsFailure(this.currentUrl);
          this.scheduleRetry();
          firstFrameStartAt = Date.now();
          stuckNotified = false;
        }
        return;
      }

      if (v.paused) { this.stuckSeconds = 0; edgeWaitSeconds = 0; this.lastWatchdogTime = v.currentTime; return; }

      let atEdge = false;
      try {
        const b = v.buffered;
        if (b.length) {
          const end = b.end(b.length - 1);
          atEdge = (end - v.currentTime) < 0.5;
        }
      } catch { /* ignore */ }

      if (Math.abs(v.currentTime - this.lastWatchdogTime) < 0.1) {
        this.stuckSeconds += 1;

        if (atEdge) {
          edgeWaitSeconds += 1;
          if (edgeWaitSeconds >= HLS_EDGE_WAIT_SECONDS) {
            tsDiag('hls.watchdog.edgeStuck', { currentTime: +v.currentTime.toFixed(2), edgeWaitSeconds, buffered: bufferSnapshot(v) });
            edgeWaitSeconds = 0;
            this.stuckSeconds = 0;
            this.scheduleRetry();
          }
          return;
        } else {
          edgeWaitSeconds = 0;
        }

        if (this.stuckSeconds === 10) {
          tsDiag('hls.watchdog.suspect10s', { readyState: v.readyState, currentTime: +v.currentTime.toFixed(2), buffered: bufferSnapshot(v) });
        }
        if (this.stuckSeconds >= HLS_MIDSTREAM_STUCK_SECONDS) {
          tsDiag('hls.watchdog.stuck30s', { readyState: v.readyState, currentTime: +v.currentTime.toFixed(2), buffered: bufferSnapshot(v) });
          this.stuckSeconds = 0;
          this.scheduleRetry();
        }
      } else {
        this.stuckSeconds = 0;
        edgeWaitSeconds = 0;
        this.lastWatchdogTime = v.currentTime;
      }
    }, 1000);
  }

  // ---------- TS ----------
  private async playMpegts(type: 'flv' | 'mpegts', sourceUrl: string, mode: PlaybackMode) {
    this.destroyMpegts();
    this.firstCanPlaySeen = false;
    this.lastDecodedFrames = 0;
    this.lastSpeed = 0;
    this.lastBufferedEnd = 0;
    this.slowSpeedSeconds = 0;
    try {
      const mod = await import(/* @vite-ignore */ 'mpegts.js').catch((e: unknown) => {
        tsDiag('mpegts.import.fail', e);
        return null;
      });
      if (this.destroyed) return;
      const mpegts: any = (mod as any)?.default || (mod as any);
      if (!mpegts || typeof mpegts.isSupported !== 'function' || !mpegts.isSupported()) {
        tsDiag('mpegts.unsupported', { hasModule: !!mpegts });
        this.playNative(sourceUrl);
        return;
      }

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
        autoCleanupMaxBackwardDuration: 30,
        autoCleanupMinBackwardDuration: 10,
        deferLoadAfterSourceOpen: true,
        fixAudioTimestampGap: true,
        reuseRedirectedURL: true,
      };

      const mediaDataSource = { type, url: sourceUrl, isLive: mode === 'live', hasAudio: true, hasVideo: true };
      tsDiag('mpegts.create', { mediaDataSource: { ...mediaDataSource, url: redactUrl(sourceUrl) }, playerConfig });

      const player = mpegts.createPlayer(mediaDataSource, playerConfig);
      this.mpegtsPlayer = player;
      player.attachMediaElement(this.video);
      player.load();
      try { player.play(); } catch (e) { tsDiag('mpegts.play.throw', e); }

      this.detectedHevc = false;
      player.on((mpegts.Events as any)?.MEDIA_INFO, (info: any) => {
        tsDiag('mpegts.MEDIA_INFO', info);
        const codec = String(info?.videoCodec || '');
        if (codec.startsWith('hvc1') || codec.startsWith('hev1')) {
          this.detectedHevc = true;
          tsDiag('h265.detected', { codec });
          this.clearHevcTimer();
          this.hevcFailTimer = window.setTimeout(() => {
            if (this.destroyed) return;
            if (this.video.readyState === 0) {
              tsDiag('h265.unsupported.warn', { readyState: this.video.readyState, codec });
              this.cb.onVideoError('该 H.265 流可能无法解码，若黑屏请切换其他线路');
            }
          }, 5000);
        }
      });

      const diagEvents = ['ERROR', 'LOADING_COMPLETE', 'RECOVERED_EARLY_EOF', 'STATISTICS_INFO', 'LOG'];
      for (const name of diagEvents) {
        const ev = (mpegts.Events as any)?.[name];
        if (!ev) continue;
        player.on(ev, (info: unknown) => {
          if (name === 'STATISTICS_INFO') {
            const s: any = info;
            this.lastSpeed = Number(s?.speed ?? 0);
            this.lastDecodedFrames = Number(s?.decodedFrames ?? 0);
            tsDiag(`mpegts.${name}`, {
              speed: s?.speed, loaderType: s?.loaderType,
              currentSegmentIndex: s?.currentSegmentIndex, totalSegmentCount: s?.totalSegmentCount,
              decodedFrames: s?.decodedFrames, droppedFrames: s?.droppedFrames,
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

      this.startDiagnostics();
      this.startTsWatchdog();
    } catch (e) {
      tsDiag('mpegts.playMpegts.throw', e);
      this.playNative(sourceUrl);
    }
  }

  private clearHevcTimer() {
    if (this.hevcFailTimer != null) { window.clearTimeout(this.hevcFailTimer); this.hevcFailTimer = null; }
  }

  private startDiagnostics() {
    if (this.diagTimer != null) { window.clearInterval(this.diagTimer); this.diagTimer = null; }
    this.diagTick = 0;
    const v = this.video;
    this.diagTimer = window.setInterval(() => {
      if (this.destroyed) return;
      this.diagTick++;
      tsDiag('video.state', {
        readyState: v.readyState, networkState: v.networkState, paused: v.paused,
        currentTime: +v.currentTime.toFixed(2), buffered: bufferSnapshot(v),
        playbackRate: +v.playbackRate.toFixed(2),
        error: v.error ? { code: v.error.code, message: v.error.message } : null,
      });
    }, 2000);
  }

  private updatePlaybackRate(stuckSeconds: number, ahead: number) {
    const v = this.video;
    const speed = this.lastSpeed;
    let target = 1.0;

    if (stuckSeconds >= 4 && speed > 0 && speed < 100 && ahead < 3) target = 0.9;
    else if (stuckSeconds >= 2 && speed > 0 && speed < 200 && ahead < 4) target = 0.95;
    else if (ahead > 30 && speed > 500) target = 1.15;
    else if (ahead > 15 && speed > 300) target = 1.10;
    else if (ahead > 8 && speed > 200) target = 1.05;

    if (Math.abs(v.playbackRate - target) > 0.01) {
      v.playbackRate = target;
      if (Math.abs(this.lastRateLogged - target) > 0.01) {
        this.lastRateLogged = target;
        tsDiag('rate.change', { to: target, ahead: +ahead.toFixed(2), stuck: stuckSeconds, speed: +speed.toFixed(0) });
      }
    }
  }

  private startTsWatchdog() {
    if (this.watchdogTimer != null) { window.clearInterval(this.watchdogTimer); this.watchdogTimer = null; }
    const v = this.video;
    this.lastWatchdogTime = v.currentTime;
    this.stuckSeconds = 0;

    this.watchdogTimer = window.setInterval(() => {
      if (this.destroyed || this.badSegmentMarked) return;
      if (this.currentMode !== 'live') return;

      let ahead = 0;
      try {
        const b = v.buffered;
        if (b.length) ahead = Math.max(0, b.end(b.length - 1) - v.currentTime);
      } catch { /* ignore */ }

      this.updatePlaybackRate(this.stuckSeconds, ahead);

      if (this.lastSpeed > 0 && this.lastSpeed < SLOW_SPEED_THRESHOLD) {
        this.slowSpeedSeconds += 1;
        if (this.slowSpeedSeconds === SLOW_SPEED_DURATION) {
          tsDiag('network.slow', { speed: this.lastSpeed, seconds: SLOW_SPEED_DURATION });
          this.cb.onVideoError('当前线路速度慢，如持续卡顿建议切换其他线路');
        }
      } else {
        this.slowSpeedSeconds = 0;
      }

      if (v.paused) { this.stuckSeconds = 0; this.lastWatchdogTime = v.currentTime; return; }

      if (Math.abs(v.currentTime - this.lastWatchdogTime) < 0.1) {
        this.stuckSeconds += 1;
        if (this.stuckSeconds === 3) {
          tsDiag('watchdog.suspect3s', { readyState: v.readyState, speed: this.lastSpeed, decodedFrames: this.lastDecodedFrames, ahead: +ahead.toFixed(2) });
        }
        if (this.stuckSeconds === 6 && this.detectedHevc) {
          tsDiag('watchdog.warn6s', { readyState: v.readyState, speed: this.lastSpeed, decodedFrames: this.lastDecodedFrames });
          this.cb.onVideoError('H.265 解码吃力，如持续卡顿请切换其他线路');
        }

        const threshold = !this.firstCanPlaySeen
          ? FIRST_FRAME_GRACE_SECONDS
          : (this.detectedHevc ? HEVC_MIDSTREAM_STUCK_SECONDS : MIDSTREAM_STUCK_SECONDS);

        if (this.stuckSeconds >= threshold) {
          const bufferedEnd = v.buffered.length ? v.buffered.end(v.buffered.length - 1) : 0;
          const bufferedDelta = bufferedEnd - this.lastBufferedEnd;
          this.lastBufferedEnd = bufferedEnd;

          if (!this.firstCanPlaySeen) {
            tsDiag('watchdog.firstFrameTimeout', { seconds: threshold, speed: this.lastSpeed, decodedFrames: this.lastDecodedFrames });
            this.stuckSeconds = 0;
            this.scheduleRetry();
            return;
          }

          if (this.lastSpeed === 0 && bufferedDelta < 0.3) {
            tsDiag('watchdog.noData', { seconds: threshold, speed: this.lastSpeed, bufferedDelta: +bufferedDelta.toFixed(2) });
            this.stuckSeconds = 0;
            this.scheduleRetry();
          } else {
            tsDiag('segment.bad.detected', {
              seconds: threshold, readyState: v.readyState,
              decodedFrames: this.lastDecodedFrames, speed: this.lastSpeed,
              currentTime: +v.currentTime.toFixed(2), ahead: +ahead.toFixed(2),
            });
            this.markBadSegment();
          }
        }
      } else {
        this.stuckSeconds = 0;
        this.lastWatchdogTime = v.currentTime;
      }
    }, 1000);
  }

  private markBadSegment() {
    if (this.badSegmentMarked) return;
    this.badSegmentMarked = true;
    if (this.retryTimer != null) { window.clearTimeout(this.retryTimer); this.retryTimer = null; }
    tsDiag('segment.bad.marked', { url: redactUrl(this.currentUrl) });
    const snapshot = { readyState: this.video.readyState, decodedFrames: this.lastDecodedFrames, speed: this.lastSpeed };
    this.destroyHls();
    this.destroyMpegts();
    this.cb.onBadSegment?.(snapshot);
  }

  private scheduleRetry() {
    if (this.destroyed || this.currentMode !== 'live' || this.badSegmentMarked) return;
    if (this.retryTimer != null) return;
    const wait = this.currentKind === 'hls' ? HLS_RETRY_INTERVAL_MS : RETRY_INTERVAL_MS;
    tsDiag('retry.schedule', { waitMs: wait, kind: this.currentKind });
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      if (this.destroyed || this.currentMode !== 'live' || this.badSegmentMarked) return;
      this.lastRetryAt = Date.now();
      tsDiag('retry.fire', { kind: this.currentKind });
      this.restartCurrent();
    }, wait);
  }

  private restartCurrent() {
    if (this.destroyed || this.currentMode !== 'live') return;
    const url = this.currentUrl;
    const kind = this.currentKind;

    this.fragLoadingFirstAt = 0;
    this.fragLoadedCount = 0;
    this.fragLoadingStarted = 0;
    this.firstFragLoadedRecorded = false;
    this.fragParsingErrors = 0;
    this.lastGoodFragAt = 0;

    if (kind === 'hls') {
      this.destroyHls();
      this.playHls(url);   // 复用 currentPolicy（同源策略一致）
      return;
    }

    this.teardown();
    if (kind === 'flv') void this.playMpegts('flv', url, 'live');
    else if (kind === 'ts') void this.playMpegts('mpegts', url, 'live');
    else if (kind === 'native') this.playNative(url);
    else this.playHls(url);
  }

  private bindVideoEvents() {
    const v = this.video;
    const onEnded = () => { tsDiag('video.event.ended'); if (this.currentMode === 'live') this.scheduleRetry(); };
    const onErr = () => {
      const code = v.error?.code;
      tsDiag('video.event.error', { code, message: v.error?.message });
      if (this.currentMode === 'live') this.scheduleRetry();
      else this.cb.onVideoError(code === 1 ? '用户中止' : code === 2 ? '网络错误' : code === 3 ? '解码错误' : code === 4 ? '源不支持' : `错误(${code ?? '?'})`);
    };
    const onPlaying = () => {
      tsDiag('video.event.playing');
      if (this.retryTimer != null) { window.clearTimeout(this.retryTimer); this.retryTimer = null; }
      this.cb.onVideoError('');
    };
    const onWaiting = () => tsDiag('video.event.waiting');
    const onStalled = () => tsDiag('video.event.stalled');
    const onSuspend = () => tsDiag('video.event.suspend');
    const onLoadedMetadata = () => tsDiag('video.event.loadedmetadata', { duration: v.duration, videoWidth: v.videoWidth, videoHeight: v.videoHeight });
    const onCanPlay = () => { this.firstCanPlaySeen = true; tsDiag('video.event.canplay'); };

    const list: Array<[string, EventListener]> = [
      ['ended', onEnded], ['error', onErr], ['playing', onPlaying], ['play', onPlaying],
      ['waiting', onWaiting], ['stalled', onStalled], ['suspend', onSuspend],
      ['loadedmetadata', onLoadedMetadata], ['canplay', onCanPlay],
    ];
    for (const [name, fn] of list) v.addEventListener(name, fn);
    this.boundVideoListeners = list;
  }

  private destroyMpegts() {
    if (this.diagTimer != null) { window.clearInterval(this.diagTimer); this.diagTimer = null; }
    if (this.watchdogTimer != null) { window.clearInterval(this.watchdogTimer); this.watchdogTimer = null; }
    this.clearHevcTimer();
    if (this.mpegtsPlayer) { try { this.mpegtsPlayer.destroy(); } catch { /* ignore */ } this.mpegtsPlayer = null; }
    try { this.video.playbackRate = 1; } catch { /* ignore */ }
  }

  private teardown() {
    this.destroyHls();
    this.destroyMpegts();
    this.detectedHevc = false;
    this.stuckSeconds = 0;
    this.lastWatchdogTime = 0;
    this.lastDecodedFrames = 0;
    this.lastSpeed = 0;
    this.lastBufferedEnd = 0;
    this.slowSpeedSeconds = 0;
    this.firstCanPlaySeen = false;
    this.hlsHasPlayedOnce = false;
    this.lastBenignDiagAt = 0;
    this.fragParsingErrors = 0;
    this.fragLoadingStarted = 0;
    this.fragLoadedCount = 0;
    this.hlsManifestAt = 0;
    this.fragLoadingFirstAt = 0;
    this.firstFragLoadedRecorded = false;
    this.lastGoodFragAt = 0;
    this.currentPolicy = null;
    if (this.retryTimer != null) { window.clearTimeout(this.retryTimer); this.retryTimer = null; }
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    tsDiag('player.unmount', { url: redactUrl(this.currentUrl) });
    this.teardown();
    for (const [n, fn] of this.boundVideoListeners) this.video.removeEventListener(n, fn);
    this.boundVideoListeners = [];
  }
}

function bufferSnapshot(v: HTMLVideoElement): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = [];
  try { for (let i = 0; i < v.buffered.length; i++) out.push({ start: +v.buffered.start(i).toFixed(2), end: +v.buffered.end(i).toFixed(2) }); } catch { /* ignore */ }
  return out;
}

// ============================================================================
// ===== LiveVideoPlayer =====
// ============================================================================

function LiveVideoPlayer({
  url, onVideoError, onModeDetected, onBadSegment,
}: {
  url: string;
  onVideoError: (msg: string) => void;
  onModeDetected?: (mode: PlaybackMode, reason: string) => void;
  onBadSegment?: (info: { readyState: number; decodedFrames: number; speed: number }) => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const engineRef = useRef<LiveEngine | null>(null);
  const cbRef = useRef({ onVideoError, onModeDetected, onBadSegment });
  cbRef.current = { onVideoError, onModeDetected, onBadSegment };

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const engine = new LiveEngine(v, {
      onVideoError: (msg) => cbRef.current.onVideoError(msg),
      onModeDetected: (mode, reason) => cbRef.current.onModeDetected?.(mode, reason),
      onBadSegment: (info) => cbRef.current.onBadSegment?.(info),
    });
    engineRef.current = engine;
    return () => { engine.destroy(); engineRef.current = null; };
  }, []);

  useEffect(() => { if (url) void engineRef.current?.switchTo(url); }, [url]);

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
// ===== LivePage 主体（与上一版一致，仅 UI 文案保留）=====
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
  useEffect(() => { playStateRef.current = { liveIdx, groupName, channelName, lineIdx, playUrl }; }, [liveIdx, groupName, channelName, lineIdx, playUrl]);

  useEffect(() => {
    if (!playUrl) { setPlaybackUrl(''); return; }
    setPlaybackUrl(playUrl);
    setReconnectMsg('');
  }, [playUrl]);

  const handleVideoError = useCallback((msg: string) => { if (msg) setReconnectMsg(msg); }, []);
  const handleBadSegment = useCallback((info: { readyState: number; decodedFrames: number; speed: number }) => {
    console.warn('[Live] 坏分片', info);
    setReconnectMsg('当前分片异常，等待下一分片…');
  }, []);

  const reloadLives = useCallback(async () => {
    try {
      const m = await client.liveMeta();
      setLives(m);
      const idx = liveIdx < m.length ? liveIdx : 0;
      setLiveIdx(idx);
      if (m.length && idx !== liveIdx) await loadLiveInternal(idx, m);
    } catch (e) { console.warn('[Live] reload lives 失败：', e); }
  }, [liveIdx]);

  async function loadLiveInternal(index: number, meta?: LiveBean[], forceRefresh = false) {
    const m = meta ?? lives;
    if (!m.length) return;
    setLoading(true); setErr('');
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
        if (group.channels.length && ch) pickChannelInternal(group, ch.name, fromMem ? (mem.lineIdx || 0) : 0, r.groups, index);
      } else {
        setGroups([]); setGroupName(''); setChannelName(''); setPlayUrl('');
      }
    } catch (e) { setErr((e as Error).message); }
    finally { setLoading(false); }
  }

  function pickLive(index: number, meta?: LiveBean[]) {
    const m = meta ?? lives;
    if (!m.length) return;
    setLiveIdx(index);
    client.cfgSetActiveLive(index).catch(() => undefined);
    void loadLiveInternal(index, m);
  }

  function pickChannelInternal(g: LiveGroup, name: string, li: number, all = groups, idx = liveIdx) {
    setGroupName(g.group); setChannelName(name); setLineIdx(li);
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
      } catch (e) { if (!cancelled) setErr((e as Error).message); }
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
    } catch (e) { console.warn('[Live] 处理订阅更新失败：', e); }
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
        } catch (e) { console.warn('[Live] live:changed 处理后失败：', e); }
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
    } catch (e) { setEpg({}); setEpgStatus('error'); console.warn('[EPG] 加载失败：', e); }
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
    return () => { if (epgTimer.current != null) { window.clearTimeout(epgTimer.current); epgTimer.current = null; } };
  }, [epg, groupName, channelName, liveIdx]);

  async function openPrograms(channel: { name: string; 'tvg-id'?: string; 'tvg-name'?: string }) {
    const name = (channel.name || '').trim();
    if (!name) return;
    const groupList = groups.map((g) => ({
      group: String(g.group || '').trim(),
      channels: g.channels.map((c) => ({
        name: String(c.name || '').trim(),
        tvgId: String(c['tvg-id'] || '').trim(),
        tvgName: String(c['tvg-name'] || '').trim(),
      })).filter((c) => !!c.name),
    })).filter((g) => !!g.group && g.channels.length > 0);
    try {
      await ipcInvoke('epg:openWindow', {
        channelName: name,
        tvgId: (channel['tvg-id'] || '').trim(),
        tvgName: (channel['tvg-name'] || '').trim(),
        groups: groupList, currentGroup: groupName,
      });
    } catch (e) { console.warn('[EPG] 打开节目单窗口失败', e); }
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
        <span className="status" style={{ marginLeft: 'auto' }}>{loading ? '加载中…' : `${groups.length} 组`}</span>
        <span className="status" style={{ marginLeft: 12, fontSize: 12, opacity: 0.7 }}>订阅 {subEnabled}/{subCount}</span>
        <span className="status" style={{ marginLeft: 12, fontSize: 12, opacity: 0.7 }}>EPG：{epgStatusText}</span>
        <span className="status" style={{ marginLeft: 12, fontSize: 12, opacity: 0.7 }}>
          播放方式：{playMode === 'vod' ? '点播' : '直播'}{playModeReason ? `（${playModeReason}）` : ''}
        </span>
        <button type="button" onClick={handleCopyDiag}
          title="复制最近 800 条 TS 诊断日志到剪贴板"
          style={{ marginLeft: 12, padding: '2px 10px', borderRadius: 4, border: '1px solid #555', background: diagCopied ? '#2e7d32' : '#333', color: '#fff', fontSize: 12, cursor: 'pointer' }}>
          {diagCopied ? '✓ 已复制' : '📋 复制 TS 诊断日志'}
        </button>
      </div>

      <div className="layout-2 content" style={{ padding: 12 }}>
        <div className="left">
          {groups.map((g) => (
            <div key={g.group} className={`nav-item ${g.group === groupName ? 'active' : ''}`}
              onClick={() => { setGroupName(g.group); if (g.channels.length) pickChannel(g, g.channels[0].name, 0, groups); }}>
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
                  <span key={c.name} className={`tag ${c.name === channelName ? 'active' : ''}`}
                    onClick={() => pickChannel(curGroup, c.name, 0, groups)}
                    onDoubleClick={() => openPrograms(c)}
                    title="双击查看完整节目单">{c.name}</span>
                ))}
              </div>
              {lines.length > 1 && (
                <div className="row" style={{ marginBottom: 8 }}>
                  <span className="muted">线路：</span>
                  {lines.map((l) => (
                    <span key={l.index} className={`tag ${l.index - 1 === lineIdx ? 'active' : ''}`}
                      onClick={() => { setLineIdx(l.index - 1); setPlayUrl(l.url); saveLiveMem({ liveIdx, groupName, channelName, lineIdx: l.index - 1 }); }}>
                      {l.name}
                    </span>
                  ))}
                </div>
              )}
              {curEpg && (curEpg.current || curEpg.next) && curChannel && (
                <div className="live-epg" onClick={() => openPrograms(curChannel)} style={{ cursor: 'pointer' }} title="点击查看完整节目单">
                  {curEpg.current && <span className="live-epg-now"><b>正在播</b> {curEpg.current.start}~{curEpg.current.end} {curEpg.current.title || '（无标题）'}</span>}
                  {curEpg.next && <span className="muted"><b>下一档</b> {curEpg.next.start} {curEpg.next.title || '（无标题）'}</span>}
                  <span className="muted" style={{ marginLeft: 8, fontSize: 12 }}>📺</span>
                </div>
              )}
              {playUrl ? (
                <div className="live-player" style={{ position: 'relative' }}>
                  {playbackUrl ? (
                    <LiveVideoPlayer url={playbackUrl} onVideoError={handleVideoError} onBadSegment={handleBadSegment}
                      onModeDetected={(mode, reason) => { setPlayMode(mode); setPlayModeReason(reason); }} />
                  ) : (
                    <div className="empty" style={{ width: '100%', height: '100%' }}>加载中…</div>
                  )}
                  {reconnectMsg && (
                    <div style={{ position: 'absolute', top: 12, left: 12, padding: '6px 12px', borderRadius: 6, background: 'rgba(0,0,0,0.7)', color: '#ffb74d', fontSize: 13, pointerEvents: 'none', zIndex: 20 }}>{reconnectMsg}</div>
                  )}
                </div>
              ) : (<div className="empty">无播放地址</div>)}
            </>
          ) : (<div className="empty">{groups.length ? '选择左侧分组' : '无直播（请先导入含 lives 的配置）'}</div>)}
        </div>
      </div>
    </>
  );
}
