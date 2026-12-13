// src/renderer/pages/PlayerPage.tsx
// 独立播放器窗口页面（hash 路由 #/player）。
// 由主窗口 DetailPage「播放」触发引入（player:open），播放数据经 IPC 推送。
// 主窗口换集时会收到 player:switchEp → 本页切换解析并播放对应集。
import { useCallback, useEffect, useRef, useState } from 'react';
import VideoPlayer from '../components/VideoPlayer';
import TitleBar from '../components/TitleBar';
import { client } from '../api/client';
import { uiMem, recordWatch, saveUiMemory, markHistoryOnlyWriter, historyGroupKey } from '../lib/uiMemory';
import { formatEpisodeLabel } from '../lib/epName';
import { playerWindowTitle } from '../lib/videoResolution';
import { makeStaleGuard, acceptInitSeq } from '../lib/staleGuard';
import { restoreHistorySource } from '../lib/historySource';
import type { PlayResult } from '../../shared/types';
import DriveBindModal from '../components/DriveBindModal';
import { playbackResultError } from '../../shared/playbackResult';

/**
 * ★ 2026-09-26：本页只在**独立播放器窗口**运行（主窗口无 /player 路由）。
 *   该窗口与主窗口共享同一份 localStorage，但自己持有一份启动时的 uiMem 快照 ——
 *   若整份写盘就会把主窗口已清掉的「上次搜索态」等旧值复活（用户症状：不在搜索页进的资源，
 *   返回列表却回到了上一次的搜索页）。这里声明「只写历史与进度」。
 */
markHistoryOnlyWriter();

export interface PlayerInitData {
  key: string;
  flag: string;
  episodes: { name: string; url: string }[];
  epIndex: number;
  title: string;
  subtitleTitle?: string;
  lastUrl: string;
  lastName: string;
  meta?: { pic?: string; remarks?: string; sourceName?: string; vodId?: string; fromKey?: string; id?: string; profileId?: string };
  /** ★ 历史续播：上次播放进度（秒），交给播放器自动 seek（详情页正常播放不传） */
  startTime?: number;
  /**
   * ★ 2026-09-28：主进程给每次 `player:init` 打的**单调序号**（见 PlayerWindow.pushInit）。
   * 渲染层只接受序号更大的那次，丢弃旧解析晚到的 init（否则会把正在播放的新内容顶掉）。
   */
  initSeq?: number;
}

export default function PlayerPage() {
  const [init, setInit] = useState<PlayerInitData | null>(null);
  const [epIndex, setEpIndex] = useState(0);
  const [activeUrl, setActiveUrl] = useState('');
  const [curName, setCurName] = useState('');
  const [resolution, setResolution] = useState('');
  const windowTitle = playerWindowTitle(curName, resolution);
  const [resolving, setResolving] = useState(false);
  // ★ 网盘资源未绑定 cookie（主进程 play 检出）→ 传给播放器提示去配置页绑定
  const [driveBind, setDriveBind] = useState<string | null>(null);
  // 小窗口模式（主进程改窗口尺寸后广播同步）
  const [mini, setMini] = useState(false);
  /**
   * ★ 2026-10-08（用户要求「把置顶按钮从播放器下方取消，做到上方最小化按钮旁边，播放器下方的功能区太拥挤了」）：
   *   置顶态上提到本页 —— 标题栏（最小化旁）与 mini 条共用同一份状态（按发起窗口生效，见 win:setAlwaysOnTop）。
   */
  const [pinTop, setPinTop] = useState(false);
  useEffect(() => {
    let alive = true;
    void client.winIsAlwaysOnTop().then((v) => { if (alive) setPinTop(!!v); }).catch(() => undefined);
    return () => { alive = false; };
  }, []);
  const togglePinTop = useCallback(() => {
    void client.winSetAlwaysOnTop(!pinTop).then((v) => setPinTop(!!v)).catch(() => undefined);
  }, [pinTop]);
  /** ★ 2026-09-24：parse=1 且自动解析失败时的原因提示（上屏，替代原来的静默黑屏） */
  const [parseMsg, setParseMsg] = useState('');
  const loadingRef = useRef(false);
  /** ★ 2026-09-28：解析代数 —— 换集/换源后旧的 client.play 晚到必须作废（不覆盖新集的地址） */
  const resolveGen = useRef(makeStaleGuard());
  /** 已应用过的 init 序号（只接受更新的那次） */
  const initSeqRef = useRef(0);
  /**
   * ★ 2026-12-13（用户要求「播放出错时自动刷新当前集并更新播放历史」）：
   *   播放器回调 onError 时的自动重试计数（防止坏源无限循环）；切集/手动重试时归零。
   */
  const retryRef = useRef(0);

  /**
   * 解析并播放指定集。
   * ★ 2026-11-10：新增 `keepPlayer` —— 换集/重试传 true 时不清空 activeUrl，
   *   <VideoPlayer> 保持挂载，只靠 url prop 切换视频源，全屏 DOM 不被移除。
   * ★ 2026-12-13：把「写历史」抽成内部 writeHistory()，**成功 / 解析失败 / 抛异常** 都调用，
   *   保证历史里的集数始终是「当前正在尝试播放的这一集」，而不是停留在上一次成功的那集。
   */
  const resolve = useCallback(async (d: PlayerInitData, idx: number, preparedUrl = '', keepPlayer = false) => {
    const eps = d.episodes;
    if (!eps || idx < 0 || idx >= eps.length) return;
    const target = eps[idx];
    const gen = resolveGen.current.next(); // ★ 开一代：晚到的旧结果直接丢弃
    // ★ 剧名副名优先用 subtitleTitle（详情页主标题）；回退 title；再回退 resourceName 首段
    //   ★ 2026-09-24：集名统一归一（网盘源文件名 → 「第N集 · 体积」），标题/历史都好看
    const mainTitle = (d.subtitleTitle || d.title || '').trim();
    const label = formatEpisodeLabel(target.name, idx);
    const display = mainTitle ? `${mainTitle} - ${label}` : label;
    setEpIndex(idx);
    setCurName(display);
    setResolution('');
    setResolving(true);
    // ★ 2026-11-10：换集/重试时保留当前播放器实例（否则卸载会丢全屏）
    if (!keepPlayer) setActiveUrl('');
    setParseMsg('');
    setDriveBind(null);

    /**
     * ★ 2026-12-13 新增：统一写历史。
     *   原先 recordWatch 只写在 try 末尾 —— 解析失败/抛异常时提前 return，
     *   历史就停在上一集（用户症状）。现在改成局部函数，成功/失败都走它。
     *   · 所属档案在初始化时固定，进度回写不能读取后来已切换的当前订阅；
     *   · 用 d.startTime 而非 uiMem.playTime，避免历史 time 被上一次的错乱值污染。
     */
    const writeHistory = () => {
      if (d.meta?.fromKey || d.meta?.id) {
        uiMem.playSource = { fromKey: d.meta?.fromKey || '', id: d.meta?.id || '', name: display };
      }
      recordWatch({
        url: target.url,
        rawUrl: target.url,
        flag: d.flag,
        name: display,
        pic: d.meta?.pic,
        remarks: label,
        sourceName: d.meta?.sourceName,
        sourceKey: d.meta?.fromKey,
        profileId: d.meta?.profileId,
        vodId: d.meta?.vodId ?? d.meta?.id,
        time: d.startTime || 0,
      });
      // ★ 立即落盘：历史由本（播放器）窗口写入，主窗口靠读 localStorage 同步
      saveUiMemory();
    };

    try {
      // 播放器打开后主窗口可能再次切订阅；换集/重试也恢复同一份订阅。
      if (!preparedUrl && d.meta?.profileId) {
        await restoreHistorySource(client, { profileId: d.meta.profileId, sourceKey: d.key, sourceName: d.meta.sourceName });
        if (!resolveGen.current.isCurrent(gen)) return;
      }
      const r: PlayResult = preparedUrl ? { url: preparedUrl, parse: 0, flag: d.flag, playUrl: '' } : await client.play({ key: d.key, flag: d.flag, id: target.url });
      if (!resolveGen.current.isCurrent(gen)) return; // 过期结果：不 setActiveUrl、不记历史
      setDriveBind(r.needDriveCookieBind || null);
      if (r.needDriveCookieBind) return;
      const playError = playbackResultError(r);
      if (playError) {
        setParseMsg(playError);
        writeHistory(); // ★ 2026-12-13：解析失败 → 历史照样落到当前集
        return;
      }
      setParseMsg('');
      setActiveUrl(r.url);
      writeHistory(); // ★ 2026-12-13：解析成功 → 历史落到当前集
    } catch (e) {
      if (!resolveGen.current.isCurrent(gen)) return; // 过期失败：不要用旧集的原始地址顶掉新集
      setParseMsg(e instanceof Error ? e.message : String(e));
      writeHistory(); // ★ 2026-12-13：异常 → 历史照样落到当前集
      return;
    } finally {
      if (resolveGen.current.isCurrent(gen)) setResolving(false);
    }
  }, []);

  // 收到初始化数据 → 重置并播放
  const applyInit = useCallback(
    async (d: PlayerInitData) => {
      retryRef.current = 0; // ★ 2026-12-13：新片/新集 → 重试计数归零
      // 历史记录仅保存当前集；重新取同片详情以恢复上下集，而不是永远只有一集。
      const hydrateGen = resolveGen.current.next();
      setResolving(true);
      setActiveUrl('');
      if (d.key && d.meta?.profileId) {
        try {
          await restoreHistorySource(client, { profileId: d.meta.profileId, sourceKey: d.key, sourceName: d.meta.sourceName });
          if (!resolveGen.current.isCurrent(hydrateGen)) return;
        } catch (e) {
          if (!resolveGen.current.isCurrent(hydrateGen)) return;
          setParseMsg(e instanceof Error ? e.message : String(e));
          setResolving(false);
          return;
        }
      } else if (d.key) {
        try {
          const cfg = await client.cfgGet();
          if (!resolveGen.current.isCurrent(hydrateGen)) return;
          d = { ...d, meta: { ...d.meta, profileId: cfg.activeProfileId } };
        } catch { /* 兼容不提供档案信息的旧初始化调用 */ }
      }
      if (d.episodes?.length === 1 && d.meta?.vodId && d.key) {
        try {
          const detail = await client.detail({ key: d.key, ids: [d.meta.vodId] });
          if (!resolveGen.current.isCurrent(hydrateGen)) return;
          const eps = detail?.episodes[d.flag] || [];
          const idx = eps.findIndex((ep) => ep.url === d.episodes[0].url);
          if (idx >= 0) d = { ...d, episodes: eps, epIndex: idx };
        } catch { /* 详情失效：仍可按历史原始地址续播 */ }
      }
      if (!resolveGen.current.isCurrent(hydrateGen)) return;
      setInit(d);
      setActiveUrl('');
      const idx = Math.max(0, Math.min(d.epIndex || 0, (d.episodes?.length || 1) - 1));
      void resolve(d, idx, d.lastUrl);
    },
    [resolve],
  );

  // 主窗口换集 → 本页切换到对应集
  const applySwitch = useCallback(
    (idx: number) => {
      if (init && Number.isInteger(idx) && idx >= 0 && idx < init.episodes.length) {
        retryRef.current = 0; // ★ 2026-12-13：换集 → 重试计数归零
        const next = { ...init, startTime: 0, lastUrl: '' };
        next.epIndex = idx;
        setInit(next);
        void resolve(next, idx, '', true);
      }
    },
    [init, resolve],
  );

  useEffect(() => {
    const offInit = client.playerOnInit((d) => {
      const incoming = d as PlayerInitData | undefined;
      if (!acceptInitSeq(initSeqRef.current, incoming?.initSeq)) return;
      initSeqRef.current = Math.max(initSeqRef.current, Number(incoming?.initSeq) || 0);
      loadingRef.current = false;
      void applyInit(d as PlayerInitData);
    });
    const offSwitch = client.playerOnSwitchEp((idx) => {
      loadingRef.current = false;
      applySwitch(idx);
    });
    const offMini = client.playerOnMini((m) => setMini(m));
    void client.playerReady().catch(() => undefined);
    return () => {
      offInit();
      offSwitch();
      offMini();
    };
  }, [applyInit, applySwitch]);

  // 订阅 effect 会因 init/换集重跑，不能在那里删除正在使用的网盘文件。
  useEffect(() => () => {
    resolveGen.current.next();
    void client.quarkCleanup().catch(() => undefined);
  }, []);

  // 播放器内换集
  const goEp = useCallback(
    (idx: number) => {
      if (init && Number.isInteger(idx) && idx >= 0 && idx < init.episodes.length) {
        retryRef.current = 0; // ★ 2026-12-13：换集 → 重试计数归零
        const next = { ...init, startTime: 0, lastUrl: '' };
        next.epIndex = idx;
        setInit(next);
        void resolve(next, idx, '', true);
      }
    },
    [init, resolve],
  );

  /**
   * ★ 2026-12-13 新增：播放器内视频出错（加载/解码/源失效）时的自动刷新。
   *   · 先重置 startTime=0 → resolve 内部 writeHistory 会把历史落到「当前集 · 起点」；
   *   · 自动重新解析当前集（client.play 拿新直链），最多 3 次，避免坏源无限循环；
   *   · 超过 3 次就上屏提示，交给用户手动重试/换集。
   *   keepPlayer=true：不卸载 <VideoPlayer>，全屏状态自然保持。
   */
  const handlePlayerError = useCallback(() => {
    if (!init || !init.episodes[epIndex]) return;
    if (retryRef.current < 3) {
      retryRef.current += 1;
      // resolve 内部会 setResolving(true) → UI 显示「正在解析本集…」作为重试反馈
      void resolve({ ...init, startTime: 0 }, epIndex, '', true);
    } else {
      setParseMsg('当前集多次播放失败，请手动重试或切换集数');
    }
  }, [init, epIndex, resolve]);

  const eps = init?.episodes || [];
  const canPrev = !!init && epIndex > 0;
  const canNext = !!init && epIndex < eps.length - 1;

  // ★★ 进度回写历史（与 PlayPage 对称）：读「播放直链」的 playTime，写到「原始 episode url」历史键。
  //   历史键与直链键不同源 —— 只有这里定时回写，历史的 time 才会推进，下次续播才能 seek 新进度。
  const liveRef = useRef<{ raw: string; url: string; name: string; flag?: string; meta?: PlayerInitData['meta'] }>({ raw: '', url: '', name: '' });
  useEffect(() => {
    liveRef.current = { raw: init?.episodes?.[epIndex]?.url || '', url: activeUrl, name: curName || init?.lastName || '', flag: init?.flag, meta: init?.meta };
  }, [init, epIndex, activeUrl, curName]);
  useEffect(() => {
    const raw = init?.episodes?.[epIndex]?.url || '';
    if (!raw || !activeUrl) return;
    const hist = {
      flag: init?.flag,
      sourceName: init?.meta?.sourceName,
      sourceKey: init?.meta?.fromKey,
      profileId: init?.meta?.profileId,
      vodId: init?.meta?.vodId ?? init?.meta?.id,
      pic: init?.meta?.pic,
    };
    const t = setInterval(() => {
      const sec = uiMem.playTime.get(activeUrl) || 0;
      if (sec > 0) {
        recordWatch({
          url: raw,
          rawUrl: raw,
          ...hist,
          name: curName || init?.lastName || '',
          remarks: init?.episodes?.[epIndex]?.name,
          time: sec,
        });
        saveUiMemory();
      }
    }, 5000);
    return () => clearInterval(t);
  }, [init, epIndex, activeUrl, curName]);
  // ★ 卸载兜底：关窗口瞬间把「最新进度」写回历史
  useEffect(() => {
    return () => {
      const c = liveRef.current;
      if (c.raw && c.url) {
        const sec = uiMem.playTime.get(c.url) || 0;
        if (sec > 0) {
          recordWatch({
            url: c.raw,
            rawUrl: c.raw,
            flag: c.flag,
            sourceName: c.meta?.sourceName,
            sourceKey: c.meta?.fromKey,
            profileId: c.meta?.profileId,
            vodId: c.meta?.vodId ?? c.meta?.id,
            pic: c.meta?.pic,
            name: c.name,
            time: sec,
          });
          saveUiMemory();
        }
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <>
      {mini ? (
        <div className="mini-strip" onDoubleClick={() => void client.playerSetMini(false)}>
          <span className="mini-strip-title" title={windowTitle}>{windowTitle}</span>
          <div className="mini-strip-btns">
            <button
              className="mini-btn"
              style={pinTop ? { color: 'var(--accent)' } : undefined}
              title={pinTop ? '置顶：开（点击取消）' : '置顶：关（点击把窗口固定在最上层）'}
              aria-pressed={pinTop}
              onClick={togglePinTop}
            >
              {pinTop ? (
                <svg width="11" height="11" viewBox="0 0 24 24" aria-hidden="true">
                  <path fill="currentColor" d="M9.6 3h4.8l.7 6.1 3.1 3.1V14H5.8v-1.8l3.1-3.1L9.6 3Z" />
                  <path d="M12 14v6.6" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
                </svg>
              ) : (
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M9.6 3h4.8l.7 6.1 3.1 3.1V14H5.8v-1.8l3.1-3.1L9.6 3Z" />
                  <path d="M12 14v6.6" />
                </svg>
              )}
            </button>
            <button className="mini-btn" title="恢复原窗口" onClick={() => void client.playerSetMini(false)}>
              <svg width="11" height="11" viewBox="0 0 16 16" aria-hidden="true">
                <rect x="2.5" y="2.5" width="11" height="11" rx="1.2" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
                <path d="M6.5 9.5V6.5h3" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                <path d="M6.5 6.5l3.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
            <button className="mini-btn mini-strip-close" title="关闭" onClick={() => void client.winClose()}>
              <svg width="11" height="11" viewBox="0 0 16 16" aria-hidden="true">
                <line x1="4" y1="4" x2="12" y2="12" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                <line x1="12" y1="4" x2="4" y2="12" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
              </svg>
            </button>
          </div>
        </div>
      ) : (
        <TitleBar
          title={windowTitle}
          showMini
          mini={mini}
          onMiniToggle={() => void client.playerSetMini(!mini)}
          showPin
          pinTop={pinTop}
          onPinToggle={togglePinTop}
        />
      )}
      <div className="pwin-body">
        {driveBind && (
          <DriveBindModal
            siteName={curName || '当前播放源'}
            initialProvider={driveBind}
            onClose={() => setDriveBind(null)}
            onSaved={() => {
              setDriveBind(null);
              retryRef.current = 0; // ★ 绑定成功重解析也算一次"重启"，计数归零
              if (init) void resolve(init, epIndex, '', true);
            }}
          />
        )}
        {parseMsg && (
          <div className="err" style={{ margin: '8px 12px 0', fontSize: 12 }} title={parseMsg}>
            {parseMsg}
          </div>
        )}
        <div className="pwin-stage">
          {activeUrl && !loadingRef.current ? (
            <VideoPlayer
              url={activeUrl}
              resourceName={curName}
              onResolutionChange={setResolution}
              danmakuTitle={((init?.subtitleTitle || init?.title) || '').trim()}
              driveBindProvider={driveBind}
              onDriveBound={() => {
                setDriveBind(null);
                retryRef.current = 0; // ★ 绑定成功重解析也算一次"重启"，计数归零
                if (init) void resolve(init, epIndex, '', true);
              }}
              startTime={init?.startTime || 0}
              canPrev={canPrev}
              canNext={canNext}
              onPrev={() => goEp(epIndex - 1)}
              onNext={() => goEp(epIndex + 1)}
              mini={mini}
              allowMpv
              epIndex={epIndex}
              epTotal={eps.length}
              cover={init?.meta?.pic}
              skipResourceKey={historyGroupKey({
                sourceKey: init?.key,
                vodId: init?.meta?.vodId ?? init?.meta?.id,
                name: curName,
                url: eps[epIndex]?.url,
              })}
              skipEpisodeKey={eps[epIndex]?.url || `#${epIndex}`}
              skipEpisodeLabel={eps[epIndex]?.name || curName}
              // ★ 2026-12-13 新增：视频出错回调 → 自动刷新当前集 + 更新历史
              onError={handlePlayerError}
            />
          ) : (
             <div className="empty">{resolving ? '正在解析本集…' : parseMsg ? '播放失败，可重试或切换集数' : '等待播放…'}
               {!resolving && init && <div style={{ marginTop: 12, display: 'flex', gap: 12, justifyContent: 'center' }}>
                 <button disabled={!canPrev} onClick={() => goEp(epIndex - 1)}>上一集</button>
                 {/* ★ 2026-12-13：手动重试先归零计数 */}
                 <button onClick={() => { retryRef.current = 0; void resolve(init, epIndex, '', true); }}>重试</button>
                 <button disabled={!canNext} onClick={() => goEp(epIndex + 1)}>下一集</button>
               </div>}
             </div>
          )}
        </div>
      </div>
    </>
  );
}
