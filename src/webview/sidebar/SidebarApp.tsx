import React, { useEffect, useRef, useState } from 'react';
import { tr } from '../../shared/i18n';
import {
  BAUDRATE_KEYS,
  BAUDRATE_PCAN,
  BaudRateKey,
  BITRATE_HZ,
  DEFAULT_SAFETY_LIMITS,
  formatHexId,
  MitCommand,
  parseIdInput,
  SafetyLimits,
  ScanEntry,
  ZERO_MIT,
} from '../../shared/protocol';
import { useClientStore } from '../shared/clientStore';
import { NoticeBanner, PillSwitch } from '../shared/NoticeBanner';
import { NumericInput } from '../shared/NumericInput';
import { loadSavedUiState, postEngine, postToHost, saveUiState } from '../shared/vscodeApi';
import { WriteCard } from '../shared/WriteCard';

declare const __APP_VERSION__: string | undefined;
const APP_VERSION = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.1.3';

function parseHexStrict(raw: string): number | null {
  const s = raw.trim().replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]+$/.test(s)) return null;
  return parseInt(s, 16);
}

const MANUAL_MODELS: Array<{ protocol: 'dm' | 'dji' | 'gd'; model: string; idMin: number; idMax: number }> = [
  { protocol: 'dm', model: 'HM9816G9', idMin: 1, idMax: 127 },
  { protocol: 'dm', model: 'DM-J8009P', idMin: 1, idMax: 127 },
  { protocol: 'dm', model: 'DM-J4340-2EC', idMin: 1, idMax: 127 },
  { protocol: 'dm', model: 'DM-J4310-2EC', idMin: 1, idMax: 127 },
  { protocol: 'dm', model: 'DM-J6006-2EC', idMin: 1, idMax: 127 },
  { protocol: 'dm', model: '达妙/HM 通用', idMin: 1, idMax: 127 },
  { protocol: 'dji', model: 'M3508 (C620)', idMin: 1, idMax: 8 },
  { protocol: 'dji', model: 'M2006 (C610)', idMin: 1, idMax: 8 },
  { protocol: 'dji', model: 'GM6020 (电流模式)', idMin: 1, idMax: 7 },
  { protocol: 'dji', model: 'RM 6623', idMin: 0, idMax: 7 },
  { protocol: 'gd', model: 'GD 5036-02-CNE', idMin: 1, idMax: 126 },
  { protocol: 'gd', model: 'GD 5036（通用）', idMin: 1, idMax: 126 },
  { protocol: 'gd', model: 'GD 6036（通用）', idMin: 1, idMax: 126 },
  { protocol: 'gd', model: '高擎 GD（经典 CAN）', idMin: 1, idMax: 126 },
];

export const SidebarApp: React.FC = () => {
  const { lang, state, channels, pcanError, scanEntries, notices } = useClientStore();
  const saved = loadSavedUiState({ selectedChannelId: '', baudKey: '1M', maxDmId: 40 });

  const [selectedChannelId, setSelectedChannelId] = useState<string>(String(saved.selectedChannelId || ''));
  const [baudKey, setBaudKey] = useState<BaudRateKey>((saved.baudKey as BaudRateKey) || '1M');
  const [maxDmId, setMaxDmId] = useState<number>(Number(saved.maxDmId) || 40);
  const [candChoices, setCandChoices] = useState<Record<number, number>>({});
  const [showManualAdd, setShowManualAdd] = useState(false);
  const [manualModelIdx, setManualModelIdx] = useState(0);
  const [manualMotorIdInput, setManualMotorIdInput] = useState('0x01');
  const [manualMasterId, setManualMasterId] = useState('0x00');

  // Target write state
  const [editOut, setEditOut] = useState(0);
  const [editMit, setEditMit] = useState<MitCommand>({ ...ZERO_MIT });

  // Safety limits local state synced with backend
  const [safetyLim, setSafetyLim] = useState<SafetyLimits>({ ...DEFAULT_SAFETY_LIMITS });

  useEffect(() => {
    if (channels.length > 0 && !channels.some((c) => c.id === selectedChannelId)) {
      const real = channels.find((c) => c.kind !== 'sim');
      const pick = (real ?? channels[channels.length - 1]).id;
      setSelectedChannelId(pick);
      saveUiState({ selectedChannelId: pick });
    }
  }, [channels, selectedChannelId]);

  useEffect(() => {
    if (state?.safetyLimits) {
      setSafetyLim(state.safetyLimits);
    }
  }, [state?.safetyLimits]);

  useEffect(() => {
    setEditOut(0);
    setEditMit({ ...ZERO_MIT });
  }, [state?.driver?.title]);

  const appliedOut = state?.targetOut ?? 0;
  const appliedMit = state?.targetMit ?? ZERO_MIT;

  const connected = Boolean(state?.connected);
  const drv = state?.driver ?? null;
  const active = Boolean(state?.active);
  const tripped = Boolean(state?.tripped);
  const smp = state?.latestSample ?? null;
  const selectedChannel = channels.find((c) => c.id === selectedChannelId) ?? channels[0];

  const prevActiveRef = useRef(active);
  const prevTrippedRef = useRef(tripped);
  useEffect(() => {
    if ((prevActiveRef.current && !active) || (!prevTrippedRef.current && tripped)) {
      setEditOut(0);
      setEditMit({ ...ZERO_MIT });
    }
    prevActiveRef.current = active;
    prevTrippedRef.current = tripped;
  }, [active, tripped]);

  const handleConnectToggle = (): void => {
    if (connected) {
      postEngine({ type: 'disconnect' });
      return;
    }
    if (!selectedChannel) return;
    postEngine({
      type: 'connect',
      params: {
        kind: selectedChannel.kind,
        channel: selectedChannel.channel,
        channelName: selectedChannel.label,
        baudKey,
        baud: BAUDRATE_PCAN[baudKey],
        bitrate: BITRATE_HZ[baudKey],
      },
    });
  };

  const selectScanEntry = (entry: ScanEntry, idx: number): void => {
    const choiceIdx = candChoices[idx] ?? 0;
    const [model, motorId] = entry.candidates[choiceIdx] ?? [entry.model, entry.motorId];
    setEditOut(0);
    setEditMit({ ...ZERO_MIT });
    postEngine({
      type: 'selectMotor',
      spec: {
        protocol: entry.protocol,
        model,
        motorId,
        masterId: entry.masterId ?? 0,
      },
    });
  };

  const pushSafety = (patch: Partial<SafetyLimits>): void => {
    const next = { ...safetyLim, ...patch };
    setSafetyLim(next);
    postEngine({ type: 'setSafetyLimits', limits: next });
  };

  const outLimitMax =
    drv && safetyLim.outEnabled && safetyLim.outMax > 0
      ? Math.min(drv.outMax, safetyLim.outMax)
      : drv?.outMax ?? 10;

  const dotClass = tripped || state?.isFault
    ? 'err'
    : state?.scanning || state?.running
      ? 'busy'
      : connected
        ? 'on'
        : '';

  return (
    <div className="sb-root">
      {/* Top Brand Toolbar (EmberProbe Style) */}
      <div className="sb-sticky-top">
        <div className="sb-toolbar">
          <div className="sb-mark">MP</div>
          <strong>MotorProbe</strong>
          <span className="sb-version">v{APP_VERSION}</span>
          <button
            type="button"
            className="sb-lang"
            onClick={() => postToHost({ type: 'setLang', lang: lang === 'zh' ? 'en' : 'zh' })}
            title="切换语言 / Switch Language"
          >
            {lang === 'zh' ? '中' : 'EN'}
          </button>
          {connected && (
            <button
              type="button"
              className="ep-btn ghost mini compact-pill"
              onClick={handleConnectToggle}
              title="断开当前 CAN 总线连接"
            >
              断开总线
            </button>
          )}
          <span className={`status-dot ${dotClass}`} title={connected ? state?.busName : '未连接'} />
        </div>

        {/* Single-Slot Priority Notice Area */}
        {notices[0] && (
          <div style={{ padding: '4px 9px 4px' }}>
            <NoticeBanner
              notice={notices[0]}
              actionLabel={tripped && notices[0].area === 'safety' ? tr(lang, 'sb.unlock') : undefined}
              onAction={tripped ? () => postEngine({ type: 'resetSafety' }) : undefined}
            />
          </div>
        )}
      </div>

      {/* 1. Bus Connection Accordion */}
      <details className="sb-section" open>
        <summary>
          <span>{tr(lang, 'sb.busConn')}</span>
          <span className="sb-summary-meta">
            {connected ? `${state?.busName} · ${baudKey}` : selectedChannel?.label ?? '—'}
          </span>
        </summary>
        <div className="sb-body">
          <div className="channel-connect-block">
            <div className="channel-connect-status">
              <span className={`status-dot ${connected ? 'on' : ''}`} />
              <span>
                <strong>{connected ? '总线已连接' : '当前选择'}</strong>
                <small>{connected ? state?.busName : selectedChannel?.label ?? '请选择通道'}</small>
              </span>
            </div>
            <button
              type="button"
              className={`ep-btn channel-connect-action ${connected ? 'secondary' : ''}`}
              disabled={!connected && !selectedChannel}
              onClick={handleConnectToggle}
            >
              {connected ? '断开总线连接' : '连接所选通道'}
            </button>
          </div>

          {!connected &&
            channels.map((ch) => (
              <button
                key={ch.id}
                type="button"
                className={`channel-card ${ch.id === selectedChannel?.id ? 'selected' : ''}`}
                onClick={() => {
                  setSelectedChannelId(ch.id);
                  saveUiState({ selectedChannelId: ch.id });
                }}
              >
                <span className={`status-dot ${ch.occupied ? 'busy' : ch.kind !== 'sim' ? 'on' : ''}`} />
                <span className="channel-copy">
                  <strong>{ch.label}</strong>
                  <small>{ch.detail}</small>
                </span>
                <span className={`ep-tag ${ch.kind !== 'sim' ? 'accent' : ''}`}>
                  {ch.kind.toUpperCase()}
                </span>
              </button>
            ))}

          <div style={{ display: 'flex', gap: 6, marginTop: 8, alignItems: 'center' }}>
            <select
              className="ep-select"
              disabled={connected || selectedChannel?.kind === 'socketcan'}
              value={baudKey}
              onChange={(e) => {
                const next = e.target.value as BaudRateKey;
                setBaudKey(next);
                saveUiState({ baudKey: next });
              }}
              style={{ width: 82 }}
            >
              {BAUDRATE_KEYS.map((k) => (
                <option key={k} value={k}>
                  {k}bps
                </option>
              ))}
            </select>
            <button
              type="button"
              className="ep-btn secondary"
              disabled={connected}
              onClick={() => postEngine({ type: 'listChannels' })}
              title="重新枚举硬件接口"
            >
              刷新
            </button>
          </div>
        </div>
      </details>

      {/* Hero Motor Operation & Emergency Stop Card (.flash-debug-card) */}
      <div className="hero-action-card">
        <button
          type="button"
          className="ep-btn danger hero-estop-btn"
          disabled={!connected || !drv}
          onClick={() => postEngine({ type: 'estop', reason: '侧边栏急停' })}
          title="立即发送零扭矩/零电流并归零目标指令，不触发失能猛刹"
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path
              d="M5.2 1.5h5.6l3.7 3.7v5.6l-3.7 3.7H5.2L1.5 10.8V5.2l3.7-3.7z"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinejoin="round"
            />
            <rect x="5.7" y="5.7" width="4.6" height="4.6" rx="0.8" fill="currentColor" />
          </svg>
          {tr(lang, 'sb.estop')}
        </button>

        {tripped && (
          <div className="ep-notice error" style={{ margin: 0 }}>
            <div className="ep-notice-head">
              <span className="ep-notice-text">已锁存：{state?.tripReason}</span>
              <button
                type="button"
                className="ep-btn secondary mini"
                onClick={() => postEngine({ type: 'resetSafety' })}
              >
                {tr(lang, 'sb.unlock')}
              </button>
            </div>
          </div>
        )}

        <div className="hero-grid-2">
          <button
            type="button"
            className={`ep-btn ${active ? 'secondary' : ''}`}
            disabled={!connected || !drv}
            onClick={() => postEngine({ type: 'enable' })}
          >
            {drv?.caps.enableCmd ? tr(lang, 'sb.enable') : tr(lang, 'sb.startOut')}
          </button>
          <button
            type="button"
            className={`ep-btn ${active ? '' : 'secondary'}`}
            disabled={!connected || !drv}
            onClick={() => postEngine({ type: 'disable' })}
          >
            {drv?.caps.enableCmd ? tr(lang, 'sb.disable') : tr(lang, 'sb.stopOut')}
          </button>
        </div>

        {(drv?.caps.clear || drv?.caps.zero) && (
          <div style={{ display: 'flex', gap: 6 }}>
            {drv?.caps.clear && (
              <button
                type="button"
                className="ep-btn ghost mini"
                style={{ flex: 1 }}
                disabled={!connected}
                onClick={() => postEngine({ type: 'clearError' })}
              >
                {tr(lang, 'sb.clearErr')}
              </button>
            )}
            {drv?.caps.zero && (
              <button
                type="button"
                className="ep-btn ghost mini"
                style={{ flex: 1 }}
                disabled={!connected || active}
                onClick={() => postEngine({ type: 'setZero' })}
              >
                {tr(lang, 'sb.setZero')}
              </button>
            )}
          </div>
        )}

        <button
          type="button"
          className="ep-btn secondary hero-scope-btn"
          onClick={() => postToHost({ type: 'openWorkbench', mode: 'scope' })}
        >
          {tr(lang, 'sb.openScope')}
        </button>

        <div className="hero-status-strip">
          <span className={`status-dot ${active ? 'on' : tripped ? 'err' : ''}`} />
          <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {!connected
              ? '等待连接 CAN 总线'
              : !drv
                ? '请在下方扫描或选择电机'
                : active
                  ? `输出中 (${state?.mode === 'mit' ? 'MIT' : drv.outName})`
                  : state?.codeText || '待机'}
          </span>
          <span className="mono-num">
            {connected && state?.sending ? `${state.txRate.toFixed(0)} Hz` : `${state?.rateHz ?? 1000} Hz`}
          </span>
        </div>
      </div>

      {/* 2. Bus Motors Section */}
      <details className="sb-section" open>
        <summary>
          <span>{tr(lang, 'sb.motors')}</span>
          <span className="sb-summary-meta">{drv ? `${drv.model} #${drv.motorId}` : `${scanEntries.length} 台`}</span>
        </summary>
        <div className="sb-body">
          <div style={{ display: 'flex', gap: 5, alignItems: 'center', marginBottom: 6 }}>
            <button
              type="button"
              className="ep-btn secondary mini"
              style={{ flex: 1 }}
              disabled={!connected || active || Boolean(state?.scanning)}
              onClick={() => postEngine({ type: 'startScan', maxDmId })}
            >
              {state?.scanning ? `${state.scanStage} (${state.scanCurrent}/${state.scanTotal})` : tr(lang, 'sb.scan')}
            </button>
            <span style={{ fontSize: 10.5, color: 'var(--vscode-descriptionForeground)' }}>ID≤</span>
            <NumericInput
              className="ep-input mono-num"
              style={{ width: 48 }}
              min={1}
              max={127}
              step={1}
              integer
              value={maxDmId}
              onValueChange={(next) => {
                setMaxDmId(next);
                saveUiState({ maxDmId: next });
              }}
            />
            <button
              type="button"
              className="ep-btn ghost mini"
              disabled={!connected || active}
              onClick={() => setShowManualAdd(!showManualAdd)}
              title="手动指定电机型号与 ID"
            >
              +
            </button>
          </div>

          {showManualAdd && (
            <div className="manual-add-card">
              <select
                className="ep-select"
                value={manualModelIdx}
                onChange={(e) => {
                  const idx = Number(e.target.value);
                  setManualModelIdx(idx);
                  const def = MANUAL_MODELS[idx];
                  if (def) {
                    const parsed = parseIdInput(manualMotorIdInput) ?? def.idMin;
                    const clamped = Math.max(def.idMin, Math.min(def.idMax, parsed));
                    setManualMotorIdInput(def.protocol === 'dm' ? formatHexId(clamped) : String(clamped));
                  }
                }}
              >
                {MANUAL_MODELS.map((m, idx) => (
                  <option key={m.model} value={idx}>
                    {m.protocol === 'dm' ? '达妙/HM' : m.protocol === 'dji' ? '大疆' : '高擎 GD'} · {m.model}
                  </option>
                ))}
              </select>
              <div style={{ display: 'flex', gap: 5, alignItems: 'center' }}>
                <span style={{ fontSize: 10.5 }}>ID</span>
                <input
                  type="text"
                  className="ep-input mono-num"
                  style={{ width: 56 }}
                  placeholder="0x01/1"
                  value={manualMotorIdInput}
                  onChange={(e) => setManualMotorIdInput(e.target.value)}
                />
                {MANUAL_MODELS[manualModelIdx]?.protocol === 'dm' && (
                  <>
                    <span style={{ fontSize: 10.5 }}>Master(hex)</span>
                    <input
                      type="text"
                      className="ep-input mono-num"
                      style={{ width: 54 }}
                      value={manualMasterId}
                      onChange={(e) => setManualMasterId(e.target.value)}
                    />
                  </>
                )}
                <button
                  type="button"
                  className="ep-btn mini"
                  style={{ marginLeft: 'auto' }}
                  onClick={() => {
                    const m = MANUAL_MODELS[manualModelIdx];
                    const mst = m.protocol === 'dm' ? (parseHexStrict(manualMasterId) ?? 0) : 0;
                    const parsedId = parseIdInput(manualMotorIdInput) ?? m.idMin;
                    const clampedId = Math.max(m.idMin, Math.min(m.idMax, parsedId));
                    postEngine({
                      type: 'selectMotor',
                      spec: {
                        protocol: m.protocol,
                        model: m.model,
                        motorId: clampedId,
                        masterId: mst,
                      },
                    });
                    setShowManualAdd(false);
                  }}
                >
                  绑定
                </button>
              </div>
            </div>
          )}

          {scanEntries.map((e, idx) => {
            const isSelected =
              drv?.protocol === e.protocol &&
              drv?.motorId === e.motorId &&
              (e.protocol !== 'dm' || drv?.masterId === (e.masterId ?? 0));
            const drvMatchIdx = isSelected && drv ? e.candidates.findIndex(([cm]) => cm === drv.model) : -1;
            const cIdx = drvMatchIdx >= 0 ? drvMatchIdx : candChoices[idx] ?? 0;
            const [curModel, curId] = e.candidates[cIdx] ?? [e.model, e.motorId];
            return (
              <div
                key={`${e.protocol}-${e.fbId}-${e.motorId}`}
                className={`channel-card ${isSelected ? 'selected' : ''}`}
                style={{ cursor: 'pointer' }}
                onClick={() => selectScanEntry(e, idx)}
                title={active ? '电机使能中，切换前需先失能' : '点击切换到此电机'}
              >
                <span className={`status-dot ${isSelected ? 'on' : ''}`} />
                <div className="channel-copy">
                  {e.candidates.length > 1 ? (
                    <select
                      className="ep-select"
                      style={{ fontSize: 11, padding: '1px 4px', marginBottom: 2 }}
                      aria-label="切换同协议型号名称"
                      disabled={active}
                      value={cIdx}
                      onClick={(ev) => ev.stopPropagation()}
                      onChange={(ev) => {
                        const nextIdx = Number(ev.target.value);
                        setCandChoices((p) => ({ ...p, [idx]: nextIdx }));
                        const [nextModel, nextId] = e.candidates[nextIdx] ?? [e.model, e.motorId];
                        if (isSelected && !active) {
                          postEngine({
                            type: 'selectMotor',
                            spec: {
                              protocol: e.protocol,
                              model: nextModel,
                              motorId: nextId,
                              masterId: e.masterId ?? 0,
                            },
                          });
                        }
                      }}
                    >
                      {e.candidates.map(([cm, cid], ci) => (
                        <option key={`${cm}-${cid}`} value={ci}>
                          {cm} (ID {cid} / {formatHexId(cid)})
                        </option>
                      ))}
                    </select>
                  ) : (
                    <strong>
                      {curModel} · ID {curId} ({formatHexId(curId)})
                    </strong>
                  )}
                  <small>{e.evidence}</small>
                </div>
                <span className={`ep-tag mono-num ${isSelected ? 'accent' : ''}`}>
                  0x{e.fbId.toString(16).toUpperCase()}
                </span>
              </div>
            );
          })}

          {drv && (() => {
            const heroModels = MANUAL_MODELS.filter(
              (m) => m.protocol === drv.protocol && drv.motorId >= m.idMin && drv.motorId <= m.idMax,
            ).map((m) => m.model);
            if (!heroModels.includes(drv.model)) {
              heroModels.unshift(drv.model);
            }
            return (
            <div className="motor-hero">
              <div className="motor-hero-banner">
                <div>
                  {heroModels.length > 1 ? (
                    <select
                      className="ep-select motor-hero-select"
                      aria-label="切换当前电机型号名称"
                      disabled={active}
                      title={active ? '请先失能再切换型号名称' : '切换同协议组电机型号名称'}
                      value={drv.model}
                      onChange={(ev) => {
                        const nextModel = ev.target.value;
                        const matchIdx = scanEntries.findIndex(
                          (e) =>
                            e.protocol === drv.protocol &&
                            e.motorId === drv.motorId &&
                            (e.protocol !== 'dm' || (e.masterId ?? 0) === drv.masterId),
                        );
                        if (matchIdx >= 0) {
                          const ci = scanEntries[matchIdx].candidates.findIndex(([cm]) => cm === nextModel);
                          if (ci >= 0) {
                            setCandChoices((p) => ({ ...p, [matchIdx]: ci }));
                          }
                        }
                        postEngine({
                          type: 'selectMotor',
                          spec: {
                            protocol: drv.protocol,
                            model: nextModel,
                            motorId: drv.motorId,
                            masterId: drv.masterId,
                          },
                        });
                      }}
                    >
                      {heroModels.map((mName) => (
                        <option key={mName} value={mName}>
                          {mName}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <div className="motor-hero-title">{drv.model}</div>
                  )}
                  <div className="motor-hero-sub">
                    {drv.protocol === 'dm'
                      ? `ID ${drv.motorId} (${formatHexId(drv.motorId)}) · Master ${formatHexId(drv.masterId)} (${drv.masterId})`
                      : `ID ${drv.motorId} · ${drv.protocol === 'gd' ? '扩展帧 FB' : 'FB'} 0x${drv.fbId.toString(16).toUpperCase()}`}
                  </div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 4, flex: 'none' }}>
                  <span className="ep-tag accent">
                    {drv.protocol === 'gd'
                      ? '协议量程'
                      : !drv.caps.registers
                        ? drv.protocol === 'dm'
                          ? '默认量程'
                          : '固定量程'
                        : state?.limitsOk
                          ? '量程就绪'
                          : '读量程中'}
                  </span>
                  <button
                    type="button"
                    className="ep-btn ghost mini compact-pill"
                    onClick={() => postEngine({ type: 'selectMotor', spec: null })}
                    title={active ? '请先失能再断开当前电机' : '取消绑定当前电机，方便切换到其它电机'}
                  >
                    断开
                  </button>
                </div>
              </div>
              <div className="chip-stats">
                <div className="chip-stat">
                  <span className="chip-k">{drv.outName}上限</span>
                  <span className="chip-v mono-num">
                    ±{Number(drv.outMax.toPrecision(7))} {drv.outUnit}
                  </span>
                </div>
                <div className="chip-stat">
                  <span className="chip-k">往返延迟 P50</span>
                  <span className="chip-v mono-num">
                    {state?.latency ? `${(state.latency.p50 * 1000).toFixed(2)} ms` : '广播模式'}
                  </span>
                </div>
              </div>
            </div>
            );
          })()}
        </div>
      </details>

      {/* 3. Live Read / Write Section (EmberProbe Signature Cards) */}
      <details className="sb-section" open>
        <summary>
          <span>{tr(lang, 'sb.liveRw')}</span>
          <span className="sb-summary-meta">{state?.mode === 'mit' ? 'MIT' : '电流/扭矩'}</span>
        </summary>
        <div className="sb-body">
          <div className="sub-heading">
            <span>{tr(lang, 'sb.watchList')}</span>
            <span className="count-pill">4</span>
          </div>
          <div className="value-grid">
            <div className="value-row">
              <div className="value-label-wrap">
                <span className="value-name">多圈位置</span>
                <span className="unit-pill">rad</span>
              </div>
              <span className="value-number mono-num">
                {smp && Number.isFinite(smp.posMt) ? smp.posMt.toFixed(4) : '—'}
              </span>
            </div>
            <div className="value-row">
              <div className="value-label-wrap">
                <span className="value-name">输出轴速度</span>
                <span className="unit-pill">rad/s</span>
              </div>
              <span className="value-number mono-num">
                {smp && Number.isFinite(smp.vel) ? smp.vel.toFixed(3) : '—'}
              </span>
            </div>
            <div className="value-row">
              <div className="value-label-wrap">
                <span className="value-name">反馈{drv?.outName ?? '输出'}</span>
                <span className="unit-pill">{drv?.outUnit ?? 'Nm'}</span>
              </div>
              <span className="value-number mono-num">
                {smp && Number.isFinite(smp.outFb) ? smp.outFb.toFixed(3) : '—'}
              </span>
            </div>
            <div className="value-row">
              <div className="value-label-wrap">
                <span className="value-name">温度</span>
                <span className="unit-pill">℃</span>
              </div>
              <span className="value-number mono-num">
                {smp && Number.isFinite(smp.temp) ? smp.temp.toFixed(0) : '—'}
              </span>
            </div>
          </div>

          <div className="sub-heading" style={{ marginTop: 10 }}>
            <span>{tr(lang, 'sb.writeList')}</span>
            {drv?.caps.mit && (
              <div style={{ marginLeft: 'auto', display: 'flex', gap: 3 }}>
                <button
                  type="button"
                  className={`ep-btn ghost mini ${state?.mode !== 'mit' ? 'active' : ''}`}
                  onClick={() => postEngine({ type: 'setMode', mode: 'current' })}
                >
                  扭矩
                </button>
                <button
                  type="button"
                  className={`ep-btn ghost mini ${state?.mode === 'mit' ? 'active' : ''}`}
                  onClick={() => postEngine({ type: 'setMode', mode: 'mit' })}
                >
                  MIT
                </button>
              </div>
            )}
          </div>

          {state?.mode === 'mit' && drv?.caps.mit ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <WriteCard
                label="目标位置 p"
                unit="rad"
                min={state.limits.pMin}
                max={state.limits.pMax}
                step={0.05}
                decimals={4}
                value={editMit.p}
                appliedValue={appliedMit.p}
                disabled={!drv}
                canApply={active}
                onChange={(p) => setEditMit((m) => ({ ...m, p }))}
                onApply={(p) => postEngine({ type: 'setTargetMit', cmd: { ...editMit, p } })}
                onZero={() => {
                  const next = { ...editMit, p: 0 };
                  setEditMit(next);
                  if (active) {
                    postEngine({ type: 'setTargetMit', cmd: next });
                  }
                }}
              />
              <WriteCard
                label="目标速度 v"
                unit="rad/s"
                min={state.limits.vMin}
                max={state.limits.vMax}
                step={0.2}
                decimals={3}
                value={editMit.v}
                appliedValue={appliedMit.v}
                disabled={!drv}
                canApply={active}
                onChange={(v) => setEditMit((m) => ({ ...m, v }))}
                onApply={(v) => postEngine({ type: 'setTargetMit', cmd: { ...editMit, v } })}
                onZero={() => {
                  const next = { ...editMit, v: 0 };
                  setEditMit(next);
                  if (active) {
                    postEngine({ type: 'setTargetMit', cmd: next });
                  }
                }}
              />
              <WriteCard
                label="刚度 Kp"
                min={state.limits.kpMin}
                max={state.limits.kpMax}
                step={state.limits.kpMax - state.limits.kpMin > 800 ? 5 : 1}
                decimals={2}
                value={editMit.kp}
                appliedValue={appliedMit.kp}
                disabled={!drv}
                canApply={active}
                onChange={(kp) => setEditMit((m) => ({ ...m, kp }))}
                onApply={(kp) => postEngine({ type: 'setTargetMit', cmd: { ...editMit, kp } })}
                onZero={() => {
                  const next = { ...editMit, kp: 0 };
                  setEditMit(next);
                  if (active) {
                    postEngine({ type: 'setTargetMit', cmd: next });
                  }
                }}
              />
              <WriteCard
                label="阻尼 Kd"
                min={state.limits.kdMin}
                max={state.limits.kdMax}
                step={state.limits.kdMax - state.limits.kdMin > 50 ? 0.5 : 0.05}
                decimals={3}
                value={editMit.kd}
                appliedValue={appliedMit.kd}
                disabled={!drv}
                canApply={active}
                onChange={(kd) => setEditMit((m) => ({ ...m, kd }))}
                onApply={(kd) => postEngine({ type: 'setTargetMit', cmd: { ...editMit, kd } })}
                onZero={() => {
                  const next = { ...editMit, kd: 0 };
                  setEditMit(next);
                  if (active) {
                    postEngine({ type: 'setTargetMit', cmd: next });
                  }
                }}
              />
              <WriteCard
                label="前馈扭矩 t"
                unit={drv.outUnit}
                min={-outLimitMax}
                max={outLimitMax}
                step={0.1}
                decimals={3}
                value={editMit.t}
                appliedValue={appliedMit.t}
                disabled={!drv}
                canApply={active}
                onChange={(t) => setEditMit((m) => ({ ...m, t }))}
                onApply={(t) => postEngine({ type: 'setTargetMit', cmd: { ...editMit, t } })}
                onZero={() => {
                  const next = { ...editMit, t: 0 };
                  setEditMit(next);
                  if (active) {
                    postEngine({ type: 'setTargetMit', cmd: next });
                  }
                }}
              />
              <button
                type="button"
                className="ep-btn"
                disabled={!active}
                onClick={() => postEngine({ type: 'setTargetMit', cmd: editMit })}
              >
                {tr(lang, 'sb.apply')} (MIT)
              </button>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <WriteCard
                label={`目标${drv?.outName ?? '输出'}`}
                unit={drv?.outUnit ?? 'Nm'}
                min={-outLimitMax}
                max={outLimitMax}
                step={0.05}
                decimals={3}
                value={editOut}
                appliedValue={appliedOut}
                disabled={!drv}
                canApply={active}
                canZeroImmediate={active}
                onChange={setEditOut}
                onApply={(val) => postEngine({ type: 'setTargetOut', value: val })}
                onZero={() => {
                  setEditOut(0);
                  postEngine({ type: 'zeroOutput' });
                }}
              />
              <button
                type="button"
                className="ep-btn"
                disabled={!active}
                onClick={() => postEngine({ type: 'setTargetOut', value: editOut })}
              >
                {tr(lang, 'sb.apply')}
              </button>
            </div>
          )}
        </div>
      </details>

      {/* 4. Safety Limits Section */}
      <details className="sb-section">
        <summary>
          <span>{tr(lang, 'sb.safety')}</span>
          <span className="sb-summary-meta">±{safetyLim.outMax}{drv?.outUnit ?? ''}</span>
        </summary>
        <div className="sb-body" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
            <PillSwitch
              checked={safetyLim.velEnabled}
              onChange={(velEnabled) => pushSafety({ velEnabled })}
            />
            <span style={{ flex: 1, fontSize: 11.5 }}>速度上限 (±rad/s)</span>
            <NumericInput
              className="ep-input mono-num"
              style={{ width: 68 }}
              min={0}
              step="any"
              data-wheel-step={0.5}
              value={safetyLim.velMax}
              onValueChange={(velMax) => pushSafety({ velMax })}
            />
          </div>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
            <PillSwitch
              checked={safetyLim.outEnabled}
              onChange={(outEnabled) => pushSafety({ outEnabled })}
            />
            <span style={{ flex: 1, fontSize: 11.5 }}>{drv?.outName ?? '输出'}限幅 (±{drv?.outUnit ?? 'Nm'})</span>
            <NumericInput
              className="ep-input mono-num"
              style={{ width: 68 }}
              min={0}
              step="any"
              data-wheel-step={0.2}
              value={safetyLim.outMax}
              onValueChange={(outMax) => pushSafety({ outMax })}
            />
          </div>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
            <PillSwitch
              checked={safetyLim.posEnabled}
              onChange={(posEnabled) => pushSafety({ posEnabled })}
            />
            <span style={{ flex: 1, fontSize: 11.5 }}>多圈位置窗口 (rad)</span>
            <button
              type="button"
              className="ep-btn ghost mini"
              onClick={() => postEngine({ type: 'zeroSafetyPosition' })}
            >
              设零基准
            </button>
          </div>
          {safetyLim.posEnabled && (
            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <span style={{ fontSize: 10.5 }}>Min</span>
              <NumericInput
                className="ep-input mono-num"
                style={{ flex: 1 }}
                step="any"
                data-wheel-step={0.5}
                value={safetyLim.posMin}
                onValueChange={(posMin) => pushSafety({ posMin })}
              />
              <span style={{ fontSize: 10.5 }}>Max</span>
              <NumericInput
                className="ep-input mono-num"
                style={{ flex: 1 }}
                step="any"
                data-wheel-step={0.5}
                value={safetyLim.posMax}
                onValueChange={(posMax) => pushSafety({ posMax })}
              />
            </div>
          )}

          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <span style={{ flex: 1, fontSize: 11.5 }}>温度上限 (℃，0=关闭)</span>
            <NumericInput
              className="ep-input mono-num"
              style={{ width: 62 }}
              min={0}
              step={5}
              value={safetyLim.tempMax}
              onValueChange={(tempMax) => pushSafety({ tempMax })}
            />
            <span style={{ fontSize: 11.5 }}>超时(ms，0=关闭)</span>
            <NumericInput
              className="ep-input mono-num"
              style={{ width: 56 }}
              min={0}
              step={10}
              integer
              value={Math.round(safetyLim.fbTimeout * 1000)}
              onValueChange={(ms) => pushSafety({ fbTimeout: ms / 1000 })}
            />
          </div>
        </div>
      </details>

      {/* 5. Quick Navigation Links */}
      <details className="sb-section" open>
        <summary>
          <span>{tr(lang, 'sb.shortcuts')}</span>
        </summary>
        <div className="sb-body">
          <div className="quick-nav-grid">
            <button
              type="button"
              className="quick-nav-btn"
              onClick={() => postToHost({ type: 'openWorkbench', mode: 'sysid' })}
            >
              <span>频响辨识</span>
              <span className="ep-tag">Bode</span>
            </button>
            <button
              type="button"
              className="quick-nav-btn"
              onClick={() => postToHost({ type: 'openWorkbench', mode: 'loop' })}
            >
              <span>闭环测试</span>
              <span className="ep-tag">PID</span>
            </button>
            <button
              type="button"
              className="quick-nav-btn"
              onClick={() => postToHost({ type: 'openWorkbench', mode: 'regs' })}
            >
              <span>寄存器表</span>
              <span className="ep-tag">0x00</span>
            </button>
            <button
              type="button"
              className="quick-nav-btn"
              onClick={() => postToHost({ type: 'openBusMonitor' })}
            >
              <span>CAN 报文</span>
              <span className="ep-tag">总线</span>
            </button>
          </div>
        </div>
      </details>
    </div>
  );
};
