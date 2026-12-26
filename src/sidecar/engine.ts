import {
  CanFrameDto,
  ChannelItem,
  ConnectParams,
  ControlMode,
  DEFAULT_LIMITS,
  EngineCommand,
  EngineEvent,
  EngineState,
  ExciteConfig,
  LatencyStats,
  LatestSample,
  Limits,
  LoopConfig,
  MitCommand,
  ModelFit,
  RunAnalysisPayload,
  SafetyLimits,
  ScanEntry,
  ZERO_MIT,
} from '../shared/protocol';
import { percentile } from './analysis/math';
import { BaseRun, ExciteRun, LoopRun } from './analysis/runs';
import * as sysid from './analysis/sysid';
import { PCANBasic, PcanBus } from './bus/pcanBasic';
import { canablePorts, SlcanBus } from './bus/slcan';
import { SocketCanBus, socketcanInterfaces } from './bus/socketcan';
import { BusError, CanBus, createFrame, Frame, frameBits, nowSec, wireDlc } from './bus/types';
import { disableHighResTimer, enableHighResTimer } from './bus/winTimer';
import { Supervisor } from './control/safety';
import { Driver, Feedback, FrameTuple, maxTemp } from './drivers/base';
import { makeDriver } from './drivers/catalog';
import { guessModels } from './drivers/dji';
import { DmDriver, DM_MODELS } from './drivers/dm';
import { gdMotorFromStatus, GD_LIMITS, GD_MODEL, GD_MODELS, GdDriver, parseGdModelReply } from './drivers/gd';
import * as P from './drivers/dmProtocol';
import { DemoBus } from './sim/demo';

const LIMIT_RIDS = [0x15, 0x16, 0x17] as const;
const EMIT_HZ = 30;
const DM_IDLE_POLL_HZ = 50;
const CONFIG_COOLDOWN_SEC = 0.004;
const SAVE_TIMEOUT_SEC = 0.35;
const BLOCK_TIP = '电机使能中，请先失能';

interface ConfigReq {
  kind: 'read' | 'write' | 'save';
  rid: number;
  typ: P.RegType;
  frame: Uint8Array;
  tries: number;
  deadline: number;
  timeoutSec?: number;
  replyMasterIds?: number[];
  expectedMotorIds?: number[];
  abortGroup?: string;
  onSuccess?: (rep: P.ConfigReply) => void;
  onFail?: () => boolean | void;
}

interface ScanJob {
  phase: 'listen' | 'dm' | 'probe' | 'gd' | 'gdProbe';
  until: number;
  listen: number;
  dji: Map<number, { n: number; data: Uint8Array }>;
  ids: number[];
  i: number;
  cur: number | null;
  deadline: number;
  window: number;
  dm: Map<number, [number, Uint8Array]>;
  gd: Map<number, string>;
  gdProbeIds: number[];
  gdProbeId: number | null;
  identify: boolean;
  probe: Array<[number, number]>;
  pi: number;
  preq: Uint8Array | null;
  pres: Map<string, boolean>;
  stage: string;
  progCur: number;
  progTot: number;
}

interface RawPeriodicJob {
  canId: number;
  data: Uint8Array;
  period: number;
  next: number;
  extended: boolean;
  rtr: boolean;
  dlc: number | null;
}

export class Engine {
  bus: CanBus | null = null;
  driver: Driver | null = null;
  rateHz = 1000.0;
  sending = false;
  mode: ControlMode = 'current';
  reqTimeout = 0.1;
  reqRetries = 2;
  logEnabled = true;
  readonly safety = new Supervisor();
  pcanError = '';

  private targetOut = 0.0;
  private targetMit: MitCommand = { ...ZERO_MIT };
  private lastOut = Number.NaN;
  private swEn = false;
  private dmEn = false;
  private enableConfirmUntil = 0;
  private reqs: ConfigReq[] = [];
  private pending: ConfigReq | null = null;
  private disableConfirm: { until: number; nextRetry: number; retriesLeft: number; gotRx: boolean } | null = null;
  private limVals = new Map<number, number>();
  private scan: ScanJob | null = null;
  private rawPeriodic: RawPeriodicJob | null = null;
  private runObj: BaseRun | null = null;
  private exciteSuggestOpts = {
    pmDeg: 55.0,
    velBwHz: null as number | null,
    singlePosBwHz: null as number | null,
    startRatio: 0.5,
  };
  private lastExciteRun: ExciteRun | null = null;

  private running = false;
  private loopTimer: ReturnType<typeof setTimeout> | null = null;
  private timerEnabled = false;
  private nextTx = 0;
  private nextIdleTx = 0;
  private configQuietUntil = 0;
  private nextEmit = 0;
  private nextBusCheck = 0;
  private nextLiveSysid = 0;
  private rateT0 = 0;
  private rateN = 0;
  private txRate = 0;
  private busStatus = '未连接';
  private lastErrT = 0;
  private tripReported = false;
  private txT: number | null = null;

  readonly latencies: number[] = [];
  motorCode = -1;
  lastFb: Feedback | null = null;
  lastFbT = 0.0;
  private latestSample: LatestSample | null = null;
  private sampleFlatBuf: number[] = [];
  private frameBatch: CanFrameDto[] = [];
  private velHistory: Array<[number, number]> = [];
  private velLastPos: number | null = null;
  private velUnwrappedPos = 0.0;

  constructor(private readonly emit: (ev: EngineEvent) => void) {}

  get active(): boolean {
    const d = this.driver;
    if (!d) return false;
    if (d.caps.enableCmd) return this.dmEn;
    return this.swEn;
  }

  get limitsOk(): boolean {
    return this.driver !== null && this.driver.ready;
  }

  get lim(): Limits {
    if (this.driver instanceof DmDriver) return this.driver.lim;
    if (this.driver instanceof GdDriver) return GD_LIMITS;
    return P.DEFAULT_LIMITS;
  }

  private isDm(): boolean {
    return this.driver instanceof DmDriver;
  }

  private configBlocked(): boolean {
    return this.isDm() && this.dmEn;
  }

  private notice(level: 'info' | 'warning' | 'error' | 'success', area: string, text: string): void {
    this.emit({ type: 'notice', level, area, text });
  }

  private errThrottled(msg: string): void {
    const now = nowSec();
    if (now - this.lastErrT > 1.0) {
      this.lastErrT = now;
      this.notice('error', 'bus', msg);
    }
  }

  enumerateChannels(): ChannelItem[] {
    const items: ChannelItem[] = [];
    this.pcanError = '';

    for (const dev of canablePorts()) {
      items.push({
        id: `slcan:${dev.port}`,
        kind: 'slcan',
        channel: dev.port,
        label: `SLCAN (${dev.port})`,
        detail: dev.description,
      });
    }

    for (const iface of socketcanInterfaces()) {
      items.push({
        id: `socketcan:${iface}`,
        kind: 'socketcan',
        channel: iface,
        label: `SocketCAN ${iface}`,
        detail: '波特率由 Linux ip link 配置',
      });
    }

    if (process.platform === 'win32') {
      try {
        const pcan = new PCANBasic();
        for (const ch of pcan.attachedChannels()) {
          const short = ch.name.replace(/^PCAN_/, '');
          items.push({
            id: `pcan:${ch.handle}`,
            kind: 'pcan',
            channel: ch.handle,
            label: `PCAN (${short})`,
            detail: ch.description,
            occupied: ch.occupied,
          });
        }
      } catch (e) {
        this.pcanError = (e as Error).message;
      }
    }

    items.push({
      id: 'sim:0',
      kind: 'sim',
      channel: 0,
      label: '演示台（虚拟电机，无需硬件）',
      detail: 'HM9816G9 · DM-J8009P · M3508 · M2006 · GM6020 · RM 6623 · GD 5036/6036',
    });

    this.emit({ type: 'channels', channels: items, pcanError: this.pcanError });
    return items;
  }

  connectBus(bus: CanBus, channelLabel = bus.name): void {
    this.disconnectBus(true);
    bus.open();
    this.bus = bus;
    this.busStatus = 'OK';
    this.startLoop();
    this.notice('success', 'bus', `已连接 ${channelLabel}`);
    this.emitState(nowSec());
  }

  disconnectBus(silent = false): void {
    this.stopLoopAndSafeMotors();
    if (this.bus) {
      try {
        this.bus.close();
      } catch {
        // ignore
      }
      this.bus = null;
    }
    this.driver = null;
    this.motorCode = -1;
    this.lastFb = null;
    this.latestSample = null;
    this.swEn = false;
    this.dmEn = false;
    this.enableConfirmUntil = 0;
    this.sending = false;
    this.reqs = [];
    this.pending = null;
    this.disableConfirm = null;
    this.scan = null;
    this.rawPeriodic = null;
    this.busStatus = '未连接';
    if (!silent) {
      this.notice('info', 'bus', '已断开总线连接');
    }
    this.emitState(nowSec());
  }

  handleCommand(cmd: EngineCommand): void {
    try {
      switch (cmd.type) {
        case 'listChannels':
          this.enumerateChannels();
          this.emitState(nowSec());
          break;
        case 'connect': {
          const p: ConnectParams = cmd.params;
          let bus: CanBus;
          if (p.kind === 'socketcan') {
            bus = new SocketCanBus(String(p.channel));
          } else if (p.kind === 'slcan') {
            bus = new SlcanBus(String(p.channel), p.bitrate);
          } else if (p.kind === 'sim') {
            bus = new DemoBus();
          } else {
            bus = new PcanBus(Number(p.channel), p.baud);
          }
          this.connectBus(bus, p.channelName);
          this.doScan(
            Array.from({ length: 40 }, (_, i) => i + 1),
            0.02,
            0.3,
            true,
          );
          break;
        }
        case 'disconnect':
          this.disconnectBus();
          break;
        case 'startScan':
          this.doScan(
            Array.from({ length: Math.max(1, Math.min(127, cmd.maxDmId)) }, (_, i) => i + 1),
            cmd.windowSec ?? 0.02,
            cmd.listenSec ?? 0.3,
            cmd.identify ?? true,
          );
          break;
        case 'stopScan':
          if (this.scan) this.finishScan();
          break;
        case 'selectMotor':
          if (cmd.spec === null) {
            this.doSetDriver(null);
          } else {
            const drv = makeDriver(cmd.spec.protocol, cmd.spec.model, cmd.spec.motorId, cmd.spec.masterId);
            this.doSetDriver(drv);
          }
          break;
        case 'setRateHz':
          this.rateHz = Math.max(10, Math.min(1000, cmd.rateHz));
          this.emitState(nowSec());
          break;
        case 'setSending':
          this.sending = Boolean(cmd.sending);
          if (!this.sending && this.active) {
            this.targetOut = 0;
            this.targetMit = { ...ZERO_MIT };
            this.sendAll(this.driver?.stopFrames() ?? []);
            this.notice('warning', 'control', '发送已关闭：目标已归零，电机仍处于使能状态');
          }
          this.emitState(nowSec());
          break;
        case 'setMode':
          if (cmd.mode === 'mit' && !(this.driver && this.driver.caps.mit)) {
            this.notice('warning', 'control', '当前电机不支持 MIT 模式');
            break;
          }
          if (cmd.mode !== this.mode) {
            this.abortRun('切换控制模式');
            this.mode = cmd.mode;
            this.emitState(nowSec());
          }
          break;
        case 'setTargetOut': {
          const nextOut = Number(cmd.value) || 0;
          if (this.safety.tripped && nextOut !== 0) {
            break;
          }
          this.targetOut = nextOut;
          this.emitState(nowSec());
          break;
        }
        case 'zeroOutput':
          this.targetOut = 0.0;
          if (this.driver && this.active) {
            this.sendAll(this.driver.stopFrames());
          }
          this.emitState(nowSec());
          break;
        case 'setTargetMit':
          if (this.safety.tripped && (cmd.cmd.kp !== 0 || cmd.cmd.kd !== 0 || cmd.cmd.t !== 0)) {
            break;
          }
          this.targetMit = { ...cmd.cmd };
          this.emitState(nowSec());
          break;
        case 'enable':
          this.doEnable();
          break;
        case 'disable':
          this.doDisable();
          break;
        case 'estop':
          this.doEstop(cmd.reason ?? '用户急停');
          break;
        case 'resetSafety':
          if (this.safety.reset()) {
            this.targetOut = 0;
            this.targetMit = { ...ZERO_MIT };
            this.tripReported = false;
            this.notice('success', 'safety', '已解除急停/超限锁存');
          } else {
            this.notice('error', 'safety', '不能解除：' + this.safety.reason);
          }
          this.emitState(nowSec());
          break;
        case 'setSafetyLimits':
          this.safety.limits = { ...cmd.limits };
          this.emitState(nowSec());
          break;
        case 'zeroSafetyPosition':
          this.safety.zeroPosition();
          this.emitState(nowSec());
          break;
        case 'clearError':
          if (this.driver) {
            const fr = this.driver.clearFrames();
            if (fr.length && this.sendAll(fr)) {
              this.notice('info', 'control', '已发送清错指令');
            }
          }
          break;
        case 'setZero':
          if (this.configBlocked()) {
            this.notice('warning', 'control', '不能设零点：' + BLOCK_TIP);
            break;
          }
          if (this.driver) {
            const fr = this.driver.zeroFrames();
            if (fr.length && this.sendAll(fr)) {
              this.notice('success', 'control', '已发送设零点指令');
            }
            this.safety.mt.reset();
          }
          break;
        case 'reloadLimits':
          this.doReloadLimits();
          break;
        case 'readReg':
          this.doReadReg(cmd.rid);
          break;
        case 'readAllRegs':
          for (const rid of cmd.rids) this.doReadReg(rid);
          break;
        case 'writeReg':
          this.doWriteReg(cmd.rid, cmd.value);
          break;
        case 'saveRegs':
          this.doSaveRegs();
          break;
        case 'changeMotorIds':
          this.doChangeMotorIds(cmd.newMotorId, cmd.newMasterId);
          break;
        case 'startExciteRun':
          this.exciteSuggestOpts = {
            pmDeg: cmd.pmDeg,
            velBwHz: cmd.velBwHz,
            singlePosBwHz: cmd.singlePosBwHz,
            startRatio: cmd.startRatio,
          };
          this.doStartRun(new ExciteRun(cmd.cfg));
          break;
        case 'recomputeSuggestion':
          this.exciteSuggestOpts = {
            pmDeg: cmd.pmDeg,
            velBwHz: cmd.velBwHz,
            singlePosBwHz: cmd.singlePosBwHz,
            startRatio: cmd.startRatio,
          };
          if (this.runObj instanceof ExciteRun) {
            this.emitExciteAnalysis(this.runObj, false);
          } else if (this.lastExciteRun) {
            this.emitExciteAnalysis(this.lastExciteRun, true);
          }
          break;
        case 'startLoopRun':
          this.doStartRun(new LoopRun(cmd.cfg));
          break;
        case 'stopRun':
          this.abortRun('用户停止');
          break;
        case 'sendRaw': {
          const data = cmd.rtr ? new Uint8Array(0) : this.parseHexBytes(cmd.dataHex);
          this.sendFrame(cmd.canId, data, cmd.extended, cmd.rtr, cmd.rtr ? cmd.dlc : data.length);
          break;
        }
        case 'startRawPeriodic': {
          const data = cmd.rtr ? new Uint8Array(0) : this.parseHexBytes(cmd.dataHex);
          this.doStartRawPeriodic(
            cmd.canId,
            data,
            cmd.frequency,
            cmd.extended,
            cmd.rtr,
            cmd.rtr ? cmd.dlc : data.length,
          );
          break;
        }
        case 'stopRawPeriodic':
          this.rawPeriodic = null;
          break;
        case 'setLogEnabled':
          this.logEnabled = Boolean(cmd.enabled);
          this.emitState(nowSec());
          break;
        case 'clearLatencies':
          this.latencies.length = 0;
          this.emit({ type: 'latencyValues', valuesMs: [], stats: null });
          break;
        case 'getLatencySnapshot':
          this.emit({
            type: 'latencyValues',
            valuesMs: this.latencies.map((s) => s * 1000),
            stats: this.latencyStats(),
          });
          break;
      }
    } catch (e) {
      this.notice('error', 'global', (e as Error).message);
    }
  }

  private parseHexBytes(hex: string): Uint8Array {
    const cleaned = hex.replace(/[,;\s]+/g, '').trim();
    if (!cleaned) return new Uint8Array(0);
    if (cleaned.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(cleaned)) {
      throw new Error('十六进制报文格式无效');
    }
    const bytes = new Uint8Array(Buffer.from(cleaned, 'hex'));
    if (bytes.length > 8) {
      throw new Error('经典 CAN 数据最多 8 字节');
    }
    return bytes;
  }

  doSetDriver(driver: Driver | null): void {
    if (this.active) {
      this.notice('warning', 'motors', '请先失能/停止当前电机再切换');
      return;
    }
    const prevDriver = this.driver;
    this.rawPeriodic = null;
    this.abortRun('切换电机');
    this.driver = driver;
    this.motorCode = -1;
    this.lastFb = null;
    this.latestSample = null;
    this.swEn = false;
    this.dmEn = false;
    this.enableConfirmUntil = 0;
    this.lastOut = Number.NaN;
    this.targetOut = 0.0;
    this.targetMit = { ...ZERO_MIT };
    this.reqs = [];
    this.pending = null;
    this.disableConfirm = null;
    this.configQuietUntil = 0;
    this.nextIdleTx = 0;
    this.latencies.length = 0;
    this.velHistory = [];
    this.velLastPos = null;
    this.velUnwrappedPos = 0.0;
    this.safety.mt.reset();
    if (driver) {
      this.safety.setWrapSpan(driver.wrapSpan);
      if (!driver.caps.mit) {
        this.mode = 'current';
      }
      this.sending = true;
      if (driver instanceof DmDriver && driver.caps.registers) {
        if (
          prevDriver instanceof DmDriver &&
          prevDriver.canRegisters &&
          prevDriver.ready &&
          prevDriver.motorId === driver.motorId &&
          prevDriver.masterId === driver.masterId
        ) {
          driver.setLimits(prevDriver.lim.pMax, prevDriver.lim.vMax, prevDriver.lim.tMax);
          this.limVals.set(0x15, prevDriver.lim.pMax);
          this.limVals.set(0x16, prevDriver.lim.vMax);
          this.limVals.set(0x17, prevDriver.lim.tMax);
        } else {
          driver.invalidateLimits();
          this.queueLimitReads();
        }
      }
      this.notice('info', 'motors', `已选择电机：${driver.title()}`);
    } else {
      this.sending = false;
    }
    this.emitState(nowSec());
  }

  private queueLimitReads(): void {
    if (!this.driver || !this.driver.caps.registers) return;
    this.limVals.clear();
    this.reqs = this.reqs.filter((r) => !(LIMIT_RIDS as readonly number[]).includes(r.rid));
    for (const rid of LIMIT_RIDS) {
      this.reqs.push({
        kind: 'read',
        rid,
        typ: 'f',
        frame: P.readRegFrame(this.driver.motorId, rid),
        tries: 0,
        deadline: 0,
      });
    }
  }

  private doReloadLimits(): void {
    if (!(this.driver instanceof DmDriver)) return;
    if (!this.driver.caps.registers) {
      this.notice('info', 'regs', '当前型号不支持通过 CAN 读取量程，使用默认量程');
      return;
    }
    if (this.configBlocked()) {
      this.notice('warning', 'regs', '不能重读量程：' + BLOCK_TIP);
      return;
    }
    this.driver.invalidateLimits();
    this.queueLimitReads();
    this.emitState(nowSec());
  }

  private onLimitValue(rid: number, val: number): void {
    if (!(this.driver instanceof DmDriver)) return;
    if (!Number.isFinite(val) || val <= 0) {
      this.notice('error', 'regs', `量程寄存器 0x${rid.toString(16).toUpperCase().padStart(2, '0')} 值无效: ${val}`);
      return;
    }
    this.limVals.set(rid, val);
    if (LIMIT_RIDS.every((r) => this.limVals.has(r))) {
      const wasReady = this.driver.ready;
      this.driver.setLimits(
        this.limVals.get(0x15)!,
        this.limVals.get(0x16)!,
        this.limVals.get(0x17)!,
      );
      this.safety.setWrapSpan(this.driver.wrapSpan);
      if (!wasReady) {
        const L = this.driver.lim;
        this.notice(
          'success',
          'regs',
          `已读取量程: p±${Number(L.pMax.toPrecision(7))} v±${Number(L.vMax.toPrecision(7))} t±${Number(L.tMax.toPrecision(7))}`,
        );
      }
      this.emitState(nowSec());
    }
  }

  doEnable(): void {
    const d = this.driver;
    if (!d) {
      this.notice('warning', 'control', '未选择电机');
      return;
    }
    if (this.scan !== null) {
      this.notice('warning', 'control', '扫描中，不能使能');
      return;
    }
    if (!d.ready) {
      this.notice('error', 'control', '尚未从电机读到量程，禁止使能（可在参数页重读）');
      return;
    }
    if (this.safety.tripped) {
      this.notice('warning', 'safety', '急停/超限锁存中，请先确认解除');
      return;
    }
    if (!this.sending) {
      this.sending = true;
    }
    this.disableConfirm = null;
    if (d.caps.enableCmd) {
      this.dmEn = true;
      this.enableConfirmUntil = nowSec() + 0.08;
      if (this.sendAll(d.enableFrames())) {
        this.notice('success', 'control', '已发送使能指令 (FC)');
      }
    } else {
      this.swEn = true;
      this.notice('success', 'control', '已开始输出电流指令');
    }
    this.emitState(nowSec());
  }

  doDisable(): void {
    const d = this.driver;
    if (!d) return;
    this.abortRun('失能');
    this.targetOut = 0.0;
    this.targetMit = { ...ZERO_MIT };
    if (d.caps.enableCmd) {
      const now = nowSec();
      this.dmEn = false;
      this.enableConfirmUntil = 0;
      this.motorCode = P.CODE_DISABLED;
      this.disableConfirm = { until: now + 0.14, nextRetry: now + 0.025, retriesLeft: 3, gotRx: false };
      this.sendAll(d.disableFrames());
      this.notice('info', 'control', '已发送失能指令 (FD)');
    } else {
      this.swEn = false;
      this.sendAll(d.stopFrames());
      const disableFr = d.disableFrames();
      if (disableFr.length > 0) {
        this.sendAll(disableFr);
        this.notice('info', 'control', '已停止输出（已发零扭矩与自由停转）');
      } else {
        this.notice('info', 'control', `已停止输出（已发零${d.outName}）`);
      }
    }
    this.emitState(nowSec());
  }

  doEstop(reason = '用户急停'): void {
    this.abortRun(reason);
    this.targetOut = 0.0;
    this.targetMit = { ...ZERO_MIT };
    this.safety.trip(`已急停：${reason}`);
    this.tripReported = true;
    if (this.driver) {
      this.sendAll(this.driver.stopFrames());
    }
    this.notice('warning', 'safety', `已急停并锁存（${reason}）：输出已归零`);
    this.emitState(nowSec());
  }

  private onTrip(): void {
    this.targetOut = 0;
    this.targetMit = { ...ZERO_MIT };
    if (!this.tripReported) {
      this.tripReported = true;
      this.abortRun('安全限制');
      this.notice('error', 'safety', '安全限制触发零扭矩：' + this.safety.reason);
    }
  }

  doStartRun(run: BaseRun): void {
    let why = '';
    if (!this.active) {
      why = '请先使能电机';
    } else if (this.safety.tripped) {
      why = '安全超限保护中，请先恢复正常范围';
    }
    if (why) {
      this.notice('warning', 'run', why);
      run.finish(why);
      this.emitRunFinished(run);
      return;
    }
    this.abortRun('启动新测试');
    run.start(nowSec(), this.safety.pos, this.lastFb ? this.lastFb.vel : 0.0);
    this.runObj = run;
    this.nextLiveSysid = nowSec() + 0.35;
    if (run instanceof ExciteRun) this.emitExciteAnalysis(run, false);
    this.notice('info', 'run', `开始：${run.title}`);
    this.emitState(nowSec());
  }

  private finishRun(run: BaseRun, reason = ''): void {
    if (this.runObj !== run) return;
    this.runObj = null;
    run.finish(reason);
    if (this.driver && this.active) {
      this.sendAll(this.driver.stopFrames());
      this.targetOut = 0.0;
    }
    this.notice(
      reason ? 'warning' : 'success',
      'run',
      `结束：${run.title}${reason ? `（${reason}）` : ''}，输出已归零`,
    );
    this.emitRunFinished(run);
    this.emitState(nowSec());
  }

  private abortRun(reason: string): void {
    if (this.runObj) {
      this.finishRun(this.runObj, reason);
    }
  }

  private emitExciteAnalysis(run: ExciteRun, done: boolean): void {
    const unit = this.driver?.outUnit ?? 'Nm';
    const latStats = this.latencyStats();
    const measLat = latStats ? latStats.p50 : 0.002;
    let bode = null;
    let model: ModelFit | null = null;
    if (run.cfg.kind === 'step') {
      if (done) model = sysid.stepModel(run.snapshotRecord(), unit);
    } else {
      bode = sysid.bodeFromRun(run);
      if (done && bode) model = sysid.fitModel(bode, unit);
    }
    const activeModel = model;
    const suggestion = activeModel
      ? sysid.suggest(activeModel, {
          latency: measLat,
          rateHz: this.rateHz,
          pmDeg: this.exciteSuggestOpts.pmDeg,
          velBwHz: this.exciteSuggestOpts.velBwHz,
          singlePosBwHz: this.exciteSuggestOpts.singlePosBwHz,
          startRatio: this.exciteSuggestOpts.startRatio,
        })
      : null;
    const predicted =
      activeModel && suggestion
        ? sysid.predictedClosedLoop(activeModel, suggestion, measLat, this.rateHz)
        : null;
    const rec = run.snapshotRecord();
    const payload: RunAnalysisPayload = {
      runKind: 'excite',
      title: run.title,
      reason: run.reason,
      done,
      exciteCfg: run.cfg,
      bode,
      model,
      suggestion,
      predicted,
      record: {
        t: rec.t,
        u: rec.u,
        ref: rec.ref,
        pos: rec.pos,
        vel: rec.vel,
        fbOut: rec.fbOut,
        pOut: rec.pOut,
        iOut: rec.iOut,
        dOut: rec.dOut,
      },
    };
    this.emit({ type: 'runAnalysis', payload });
  }

  private emitRunFinished(run: BaseRun): void {
    if (run instanceof ExciteRun) {
      this.lastExciteRun = run;
      this.emitExciteAnalysis(run, true);
    } else if (run instanceof LoopRun) {
      const rec = run.snapshotRecord();
      const stats = sysid.loopStats(rec, run.cfg.loop);
      this.emit({
        type: 'runAnalysis',
        payload: {
          runKind: 'loop',
          title: run.title,
          reason: run.reason,
          done: true,
          loopCfg: run.cfg,
          stepStats: stats,
          satRatio: run.satRatio,
          record: {
            t: rec.t,
            u: rec.u,
            ref: rec.ref,
            pos: rec.pos,
            vel: rec.vel,
            fbOut: rec.fbOut,
            pOut: rec.pOut,
            iOut: rec.iOut,
            dOut: rec.dOut,
          },
        },
      });
    }
  }

  private syncDmIds(newMotorId: number, newMasterId: number): DmDriver | null {
    if (!(this.driver instanceof DmDriver)) return null;
    const oldDrv = this.driver;
    const nextDrv = makeDriver('dm', oldDrv.model, newMotorId, newMasterId) as DmDriver;
    if (oldDrv.ready) {
      nextDrv.setLimits(oldDrv.lim.pMax, oldDrv.lim.vMax, oldDrv.lim.tMax);
    }
    this.driver = nextDrv;
    this.safety.setWrapSpan(nextDrv.wrapSpan);
    for (const r of this.reqs) {
      if (r.frame.length >= 2) {
        r.frame[0] = newMotorId & 0xff;
        r.frame[1] = (newMotorId >> 8) & 0xff;
      }
    }
    this.emitState(nowSec());
    return nextDrv;
  }

  doReadReg(rid: number): void {
    if (!this.isDm() || !this.driver || !this.driver.caps.registers) return;
    if (this.configBlocked()) {
      this.emit({ type: 'regResult', kind: 'read', rid, value: null, error: BLOCK_TIP });
      return;
    }
    if (this.reqs.some((r) => r.kind === 'read' && r.rid === rid)) return;
    const reg = P.REG_BY_RID.get(rid);
    this.reqs.push({
      kind: 'read',
      rid,
      typ: reg?.typ ?? 'u',
      frame: P.readRegFrame(this.driver.motorId, rid),
      tries: 0,
      deadline: 0,
    });
  }

  doWriteReg(rid: number, value: number): void {
    if (!this.isDm() || !this.driver || !this.driver.caps.registers) return;
    const reg = P.REG_BY_RID.get(rid);
    const typ = reg?.typ ?? 'u';
    if (reg?.ro) {
      this.emit({ type: 'regResult', kind: 'write', rid, value: null, error: '本软件中为只读寄存器' });
      return;
    }
    if (this.configBlocked()) {
      this.emit({ type: 'regResult', kind: 'write', rid, value: null, error: BLOCK_TIP });
      return;
    }
    const oldDrv = this.driver as DmDriver;
    const oldMotorId = oldDrv.motorId;
    const oldMasterId = oldDrv.masterId;
    if (rid === 0x07) {
      const nextMaster = Math.trunc(value);
      if (!Number.isFinite(value) || nextMaster < 0 || nextMaster > 0x7fe) {
        this.emit({ type: 'regResult', kind: 'write', rid, value: null, error: 'Master ID 范围应为 0x0 ~ 0x7FE' });
        return;
      }
      const frame = P.writeRegFrame(oldMotorId, 0x07, 'u', nextMaster);
      const masterChoices = oldMasterId === nextMaster ? [oldMasterId] : [oldMasterId, nextMaster];
      this.reqs.push({
        kind: 'write',
        rid,
        typ: 'u',
        frame,
        tries: 0,
        deadline: 0,
        replyMasterIds: masterChoices,
        onSuccess: () => {
          const curDrv = this.driver instanceof DmDriver ? this.driver : oldDrv;
          this.syncDmIds(curDrv.motorId, nextMaster);
          this.notice('success', 'regs', `已写入 Master ID = 0x${nextMaster.toString(16).toUpperCase()}`);
        },
      });
      return;
    }
    if (rid === 0x08) {
      const nextMotor = Math.trunc(value);
      if (!Number.isFinite(value) || nextMotor < 1 || nextMotor > 127) {
        this.emit({ type: 'regResult', kind: 'write', rid, value: null, error: '电机 CAN ID 范围应为 1 ~ 127' });
        return;
      }
      const frame = P.writeRegFrame(oldMotorId, 0x08, 'u', nextMotor);
      const motorChoices = oldMotorId === nextMotor ? [oldMotorId] : [oldMotorId, nextMotor];
      this.reqs.push({
        kind: 'write',
        rid,
        typ: 'u',
        frame,
        tries: 0,
        deadline: 0,
        expectedMotorIds: motorChoices,
        onSuccess: (rep) => {
          const curDrv = this.driver instanceof DmDriver ? this.driver : oldDrv;
          if (nextMotor === oldMotorId) return;
          if (rep.motorId === nextMotor) {
            this.syncDmIds(nextMotor, curDrv.masterId);
            this.notice('success', 'regs', `已写入电机 ID = ${nextMotor}（立即生效，请记得保存到 Flash）`);
            return;
          }
          // Some firmware versions echo the old ID in D[0..1] even after switching RAM ID;
          // probe 0x08 on nextMotor so subsequent reads/saves always target the live ID.
          this.reqs.unshift({
            kind: 'read',
            rid: 0x08,
            typ: 'u',
            frame: P.readRegFrame(nextMotor, 0x08),
            tries: 0,
            deadline: 0,
            onSuccess: () => {
              const latestDrv = this.driver instanceof DmDriver ? this.driver : curDrv;
              this.syncDmIds(nextMotor, latestDrv.masterId);
              this.notice('success', 'regs', `已写入电机 ID = ${nextMotor}（请记得保存到 Flash）`);
            },
            onFail: () => {
              this.notice('info', 'regs', `已写入电机 ID = ${nextMotor}，请点击「保存到 Flash」并断电重启后重扫`);
              return true;
            },
          });
        },
      });
      return;
    }
    try {
      const frame = P.writeRegFrame(this.driver.motorId, rid, typ, value);
      this.reqs.push({ kind: 'write', rid, typ, frame, tries: 0, deadline: 0 });
    } catch (e) {
      this.emit({ type: 'regResult', kind: 'write', rid, value: null, error: `数值无效: ${(e as Error).message}` });
    }
  }

  doSaveRegs(): void {
    if (!this.isDm() || !this.driver || !this.driver.caps.registers) return;
    if (this.configBlocked()) {
      this.emit({
        type: 'regResult',
        kind: 'save',
        rid: 0,
        value: null,
        error: '保存参数只在失能模式下生效：' + BLOCK_TIP,
      });
      return;
    }
    this.reqs.push({
      kind: 'save',
      rid: 0,
      typ: 'u',
      frame: P.saveFrame(this.driver.motorId),
      tries: 0,
      deadline: 0,
      timeoutSec: SAVE_TIMEOUT_SEC,
    });
  }

  doChangeMotorIds(newMotorId: number, newMasterId: number): void {
    if (!this.isDm() || !this.driver || !this.driver.caps.registers) return;
    if (this.configBlocked()) {
      this.notice('warning', 'regs', '修改 ID 仅在失能模式下可用：' + BLOCK_TIP);
      return;
    }
    const oldDrv = this.driver as DmDriver;
    const oldMotorId = oldDrv.motorId;
    const oldMasterId = oldDrv.masterId;
    const masterChoices = oldMasterId === newMasterId ? [oldMasterId] : [oldMasterId, newMasterId];
    const motorChoices = oldMotorId === newMotorId ? [oldMotorId] : [oldMotorId, newMotorId];
    const group = `changeIds:${Date.now()}`;
    let liveMasterId = oldMasterId;
    let ackedNewMotorId = newMotorId === oldMotorId;

    const completeIdChange = (finalMotorId: number): void => {
      const nextDrv = makeDriver('dm', oldDrv.model, finalMotorId, newMasterId) as DmDriver;
      if (oldDrv.ready) {
        nextDrv.setLimits(oldDrv.lim.pMax, oldDrv.lim.vMax, oldDrv.lim.tMax);
      }
      this.doSetDriver(nextDrv);
      this.doReadReg(0x07);
      this.doReadReg(0x08);
      if (finalMotorId === newMotorId) {
        this.notice(
          'success',
          'regs',
          `已写入新 ID=${newMotorId}、Master=0x${newMasterId.toString(16).toUpperCase()} 并保存到 Flash`,
        );
      } else {
        this.notice(
          'success',
          'regs',
          `已写入新 ID=${newMotorId}、Master=0x${newMasterId.toString(16).toUpperCase()} 并保存到 Flash（需断电重启后新 ID 生效）`,
        );
      }
    };

    if (newMasterId !== oldMasterId) {
      this.reqs.push({
        kind: 'write',
        rid: 0x07,
        typ: 'u',
        frame: P.writeRegFrame(oldMotorId, 0x07, 'u', newMasterId),
        tries: 0,
        deadline: 0,
        replyMasterIds: masterChoices,
        abortGroup: group,
        onSuccess: () => {
          liveMasterId = newMasterId;
        },
        onFail: () => {
          this.notice('error', 'regs', '写入 Master ID (0x07) 失败，已中止修改 ID');
        },
      });
    }

    if (newMotorId !== oldMotorId) {
      this.reqs.push({
        kind: 'write',
        rid: 0x08,
        typ: 'u',
        frame: P.writeRegFrame(oldMotorId, 0x08, 'u', newMotorId),
        tries: 0,
        deadline: 0,
        replyMasterIds: masterChoices,
        expectedMotorIds: motorChoices,
        abortGroup: group,
        onSuccess: (rep) => {
          if (rep.motorId === newMotorId) {
            ackedNewMotorId = true;
          }
        },
        onFail: () => {
          if (liveMasterId !== oldMasterId) {
            this.syncDmIds(oldMotorId, liveMasterId);
          }
          this.notice('error', 'regs', '写入电机 ID (0x08) 失败，已中止保存');
        },
      });
    }

    this.reqs.push({
      kind: 'save',
      rid: 0,
      typ: 'u',
      frame: P.saveFrame(newMotorId),
      tries: 0,
      deadline: 0,
      timeoutSec: SAVE_TIMEOUT_SEC,
      replyMasterIds: masterChoices,
      abortGroup: group,
      onSuccess: () => completeIdChange(newMotorId),
      onFail: () => {
        // If firmware keeps oldMotorId active until power cycle, retry save once on oldMotorId.
        if (!ackedNewMotorId && newMotorId !== oldMotorId) {
          this.reqs.unshift({
            kind: 'save',
            rid: 0,
            typ: 'u',
            frame: P.saveFrame(oldMotorId),
            tries: 0,
            deadline: 0,
            timeoutSec: SAVE_TIMEOUT_SEC,
            replyMasterIds: masterChoices,
            onSuccess: () => completeIdChange(oldMotorId),
            onFail: () => {
              this.syncDmIds(oldMotorId, liveMasterId);
              this.notice('error', 'regs', '新 ID 已写入 RAM，但保存到 Flash (AA 01) 失败，请手动重试保存');
            },
          });
          return true;
        }
        this.syncDmIds(ackedNewMotorId ? newMotorId : oldMotorId, liveMasterId);
        this.notice('error', 'regs', '新 ID 已写入 RAM，但保存到 Flash (AA 01) 超时无应答，请手动点击「保存到 Flash」');
        return false;
      },
    });
  }

  private finishReq(d: Uint8Array): void {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    this.configQuietUntil = nowSec() + CONFIG_COOLDOWN_SEC;
    const rep = P.parseConfigReply(d);
    if (!rep) return;
    const val = p.kind === 'save' ? true : P.decodeValue(p.typ, rep.raw4);
    if ((p.kind === 'read' || p.kind === 'write') && (LIMIT_RIDS as readonly number[]).includes(p.rid) && typeof val === 'number') {
      this.onLimitValue(p.rid, val);
    }
    this.emit({ type: 'regResult', kind: p.kind, rid: p.rid, value: val, error: '' });
    p.onSuccess?.(rep);
  }

  private serviceConfig(now: number): void {
    const p = this.pending;
    if (p !== null) {
      if (now >= p.deadline) {
        const timeout = p.timeoutSec ?? this.reqTimeout;
        if (p.tries <= this.reqRetries) {
          p.tries += 1;
          p.deadline = now + timeout;
          this.sendFrame(P.CONFIG_ID, p.frame);
        } else {
          this.pending = null;
          this.configQuietUntil = now + CONFIG_COOLDOWN_SEC;
          const suppressError = p.onFail?.() === true;
          if (p.abortGroup) {
            this.reqs = this.reqs.filter((r) => r.abortGroup !== p.abortGroup);
          }
          if (!suppressError) {
            if (p.kind === 'read' && (LIMIT_RIDS as readonly number[]).includes(p.rid)) {
              this.notice(
                'error',
                'regs',
                `量程寄存器 0x${p.rid.toString(16).toUpperCase().padStart(2, '0')} 读取超时，禁止使能（可在参数页重读）`,
              );
            }
            this.emit({ type: 'regResult', kind: p.kind, rid: p.rid, value: null, error: '超时无应答' });
          }
        }
      }
      return;
    }
    if (this.reqs.length > 0 && this.scan === null && !this.configBlocked() && this.disableConfirm === null) {
      const next = this.reqs.shift()!;
      const timeout = next.timeoutSec ?? this.reqTimeout;
      next.tries = 1;
      next.deadline = now + timeout;
      this.pending = next;
      this.sendFrame(P.CONFIG_ID, next.frame);
    }
  }

  doScan(ids: number[], windowSec: number, listenSec: number, identify: boolean): void {
    if (!this.bus) return;
    if (this.active) {
      this.notice('warning', 'motors', '不能扫描：请先失能当前电机');
      this.emit({ type: 'scanDone', entries: [] });
      return;
    }
    this.abortRun('扫描');
    this.scan = {
      phase: 'listen',
      until: nowSec() + listenSec,
      listen: listenSec,
      dji: new Map(),
      gd: new Map(),
      gdProbeIds: [],
      gdProbeId: null,
      ids,
      i: -1,
      cur: null,
      deadline: 0,
      window: windowSec,
      dm: new Map(),
      identify,
      probe: [],
      pi: -1,
      preq: null,
      pres: new Map(),
      stage: '监听大疆反馈',
      progCur: 0,
      progTot: 1,
    };
    this.emitState(nowSec());
  }

  private scanRx(f: Frame): void {
    const s = this.scan;
    if (!s) return;
    const d = f.data;
    if (s.phase === 'listen') {
      if (f.canId >= 0x201 && f.canId <= 0x20b && d.length >= 7) {
        const cur = s.dji.get(f.canId) ?? { n: 0, data: d };
        cur.n += 1;
        cur.data = d;
        s.dji.set(f.canId, cur);
      }
    } else if (s.phase === 'dm') {
      const cur = s.cur;
      if (
        cur !== null &&
        !s.dm.has(cur) &&
        !f.extended &&
        d.length === 8 &&
        f.canId !== P.CONFIG_ID &&
        !(f.canId >= 0x201 && f.canId <= 0x20b) &&
        !P.CONFIG_CMDS.includes(d[2]) &&
        (d[0] & 0x0f) === (cur & 0x0f)
      ) {
        s.dm.set(cur, [f.canId, new Uint8Array(d)]);
      }
    } else if (s.phase === 'gd' && f.extended) {
      const motorId = gdMotorFromStatus(f.canId, d);
      if (motorId !== null && !s.gd.has(motorId)) s.gd.set(motorId, GD_MODEL);
    } else if (s.phase === 'gdProbe' && f.extended && s.gdProbeId !== null) {
      if (f.canId === (0x10000 | (s.gdProbeId << 8))) {
        const model = parseGdModelReply(d);
        if (model) {
          s.gd.set(s.gdProbeId, model);
          s.deadline = 0;
        }
      }
    } else if (s.phase === 'probe' && s.preq !== null) {
      if (P.matchesRequest(d, s.preq)) {
        const [mid, rid] = s.probe[s.pi];
        s.pres.set(`${mid}:${rid}`, true);
        s.deadline = 0;
      }
    }
  }

  private serviceScan(now: number): void {
    const s = this.scan;
    if (!s || this.pending !== null) return;
    if (s.phase === 'listen') {
      if (now < s.until) return;
      s.phase = 'dm';
    }
    if (s.phase === 'dm') {
      if (now < s.deadline) return;
      s.i += 1;
      if (s.i < s.ids.length) {
        const cur = s.ids[s.i];
        s.cur = cur;
        s.deadline = now + s.window;
        this.sendFrame(P.CONFIG_ID, P.queryStateFrame(cur));
        s.stage = '查询达妙/HM';
        s.progCur = s.i + 1;
        s.progTot = s.ids.length;
        return;
      }
      s.cur = null;
      s.phase = 'probe';
      if (s.identify) {
        const dmIds = [...s.dm.keys()].sort((a, b) => a - b);
        for (const mid of dmIds) {
          s.probe.push([mid, 0x0a], [mid, 0x3c]);
        }
      }
      s.deadline = 0;
    }
    if (s.phase === 'probe') {
      if (now < s.deadline) return;
      s.pi += 1;
      if (s.pi < s.probe.length) {
        const [mid, rid] = s.probe[s.pi];
        s.preq = P.readRegFrame(mid, rid);
        s.deadline = now + 0.06;
        this.sendFrame(P.CONFIG_ID, s.preq);
        s.stage = '识别型号';
        s.progCur = s.pi + 1;
        s.progTot = s.probe.length;
        return;
      }
      s.phase = 'gd';
      s.i = -1;
      s.deadline = 0;
    }
    if (s.phase === 'gd') {
      if (now < s.deadline) return;
      s.i += 1;
      if (s.i < s.ids.length) {
        const motorId = s.ids[s.i];
        s.deadline = now + s.window;
        this.sendFrame(0x18000 | motorId, new Uint8Array([0x00, 0x0e]), true);
        s.stage = '查询高擎 GD';
        s.progCur = s.i + 1;
        s.progTot = s.ids.length;
        return;
      }
      if (s.identify && s.gd.size > 0) {
        s.phase = 'gdProbe';
        s.gdProbeIds = [...s.gd.keys()].sort((a, b) => a - b);
        s.gdProbeId = null;
        s.i = -1;
        s.deadline = 0;
      } else {
        this.finishScan();
      }
    }
    if (s.phase === 'gdProbe') {
      if (now < s.deadline) return;
      s.i += 1;
      if (s.i < s.gdProbeIds.length) {
        const motorId = s.gdProbeIds[s.i];
        s.gdProbeId = motorId;
        s.deadline = now + Math.max(s.window, 0.06);
        this.sendFrame(0x18000 | motorId, new Uint8Array([0x00, 0x07]), true);
        s.stage = '识别 GD 型号';
        s.progCur = s.i + 1;
        s.progTot = s.gdProbeIds.length;
        return;
      }
      this.finishScan();
    }
  }

  private finishScan(): void {
    const s = this.scan;
    if (!s) return;
    this.scan = null;
    const found: ScanEntry[] = [];
    const minN = Math.max(5, Math.trunc(s.listen * 200));

    for (const fbId of [...s.dji.keys()].sort((a, b) => a - b)) {
      const e = s.dji.get(fbId)!;
      const cands = guessModels(fbId, e.data);
      if (e.n < minN || cands.length === 0) continue;
      const rate = e.n / s.listen;
      found.push({
        protocol: 'dji',
        model: cands[0][0],
        motorId: cands[0][1],
        masterId: null,
        fbId,
        candidates: cands,
        evidence:
          `反馈 0x${fbId.toString(16).toUpperCase().padStart(3, '0')} 广播约 ${rate.toFixed(0)} Hz` +
          (cands.length > 1 ? '；与其它型号 ID 重叠，请确认' : ''),
      });
    }

    const dmModelOrder = Object.keys(DM_MODELS);
    for (const mid of [...s.dm.keys()].sort((a, b) => a - b)) {
      const [cid, d] = s.dm.get(mid)!;
      const hasMode = s.pres.get(`${mid}:10`) ?? false; // 0x0A
      const hasVbus = s.pres.get(`${mid}:60`) ?? false; // 0x3C
      let model = '达妙/HM 通用';
      let ev = '特征不足';
      let order: string[] = ['达妙/HM 通用', ...dmModelOrder.filter((m) => m !== '达妙/HM 通用')];
      if (!s.identify) {
        ev = '0xCC 有应答';
      } else if (hasMode) {
        model = 'DM-J8009P';
        ev = '有 CTRL_MODE(0x0A) → 达妙（可下拉改具体型号）';
        order = ['DM-J8009P', ...dmModelOrder.filter((m) => m !== 'DM-J8009P')];
      } else if (hasVbus) {
        model = 'HM9816G9';
        ev = '有 v_bus(0x3C)、无 CTRL_MODE → HM';
        order = ['HM9816G9', '达妙/HM 通用', ...dmModelOrder.filter((m) => m !== 'HM9816G9' && m !== '达妙/HM 通用')];
      }
      found.push({
        protocol: 'dm',
        model,
        motorId: mid,
        masterId: cid,
        fbId: cid,
        candidates: order.map((m) => [m, mid] as [string, number]),
        evidence: `0xCC 应答 ID 0x${cid.toString(16).toUpperCase()}；${ev}`,
        code: d[0] >> 4,
      });
    }

    for (const motorId of [...s.gd.keys()].sort((a, b) => a - b)) {
      const detected = s.gd.get(motorId) ?? GD_MODEL;
      const gdOrder = [detected, ...GD_MODELS.filter((m) => m !== detected)];
      found.push({
        protocol: 'gd',
        model: detected,
        motorId,
        masterId: null,
        fbId: 0x10000 | (motorId << 8),
        candidates: gdOrder.map((m) => [m, motorId] as [string, number]),
        evidence: `扩展帧 0x${(0x10000 | (motorId << 8)).toString(16).toUpperCase()} 应答 0x0E 状态`,
      });
    }

    this.emit({ type: 'scanDone', entries: found });
    this.emitState(nowSec());
  }

  private doStartRawPeriodic(
    canId: number,
    data: Uint8Array,
    frequency: number,
    extended: boolean,
    rtr: boolean,
    dlc: number | null,
  ): void {
    if (frequency <= 0) {
      this.rawPeriodic = null;
      return;
    }
    this.rawPeriodic = {
      canId,
      data,
      period: 1.0 / frequency,
      next: nowSec(),
      extended,
      rtr,
      dlc,
    };
  }

  private serviceRawPeriodic(now: number): void {
    const task = this.rawPeriodic;
    if (!task || now < task.next) return;
    task.next = now + task.period;
    this.sendFrame(task.canId, task.data, task.extended, task.rtr, task.dlc);
  }

  private sendFrame(
    canId: number,
    data: Uint8Array,
    extended = false,
    rtr = false,
    dlc: number | null = null,
  ): boolean {
    if (!this.bus) return false;
    try {
      this.bus.send(canId, data, extended, rtr, dlc);
    } catch (e) {
      if (e instanceof BusError) {
        this.errThrottled(e.message);
      } else {
        this.errThrottled((e as Error).message);
      }
      return false;
    }
    if (this.logEnabled) {
      const f = createFrame(nowSec(), canId, data, { tx: true, extended, rtr, dlc });
      this.pushFrameDto(f);
    }
    return true;
  }

  private sendAll(frames: FrameTuple[]): boolean {
    let ok = true;
    for (const [cid, d] of frames) {
      ok = this.sendFrame(cid, d, this.driver?.extended ?? false) && ok;
    }
    return ok;
  }

  private pushFrameDto(f: Frame): void {
    if (this.frameBatch.length >= 600) return;
    this.frameBatch.push({
      t: f.t,
      canId: f.canId,
      dataHex: f.rtr ? '' : P.hexdata(f.data),
      tx: f.tx,
      extended: f.extended,
      rtr: f.rtr,
      dlc: wireDlc(f),
      note: this.driver ? this.driver.describe(f.canId, f.data, f.tx) : '',
      bits: frameBits(f),
    });
  }

  /**
   * Estimates velocity via a 20 ms linear regression window (requiring >= 4 ms span)
   * for encoders without an RPM field (e.g. RM 6623) so batched RX frames cannot spike.
   */
  private estimateVelocity(t: number, pos: number, span: number): number {
    if (this.velLastPos === null) {
      this.velUnwrappedPos = pos;
    } else {
      let delta = pos - this.velLastPos;
      if (delta > span / 2) delta -= span;
      else if (delta < -span / 2) delta += span;
      this.velUnwrappedPos += delta;
    }
    this.velLastPos = pos;

    if (this.velHistory.length > 0 && t <= this.velHistory[this.velHistory.length - 1][0]) {
      return Number.NaN;
    }
    this.velHistory.push([t, this.velUnwrappedPos]);
    while (this.velHistory.length > 2 && t - this.velHistory[0][0] > 0.05) {
      this.velHistory.shift();
    }

    const older = this.velHistory.filter(([pt]) => t - pt >= 0.004);
    if (older.length === 0) return Number.NaN;
    const t0 = older[older.length - 1][0];
    const points = this.velHistory.filter(([pt]) => pt <= t0 && t - pt <= 0.02);
    if (points.length < 2) return Number.NaN;

    let sumT = 0;
    let sumP = 0;
    for (const [pt, pp] of points) {
      sumT += pt;
      sumP += pp;
    }
    const meanT = sumT / points.length;
    const meanP = sumP / points.length;
    let den = 0;
    let num = 0;
    for (const [pt, pp] of points) {
      const dt = pt - meanT;
      den += dt * dt;
      num += dt * (pp - meanP);
    }
    if (den <= 1e-12) return Number.NaN;
    const vel = num / den;
    return Number.isFinite(vel) ? vel : Number.NaN;
  }

  private onRx(f: Frame): void {
    const d = f.data;
    const p = this.pending;
    if (
      p &&
      this.isDm() &&
      this.driver &&
      (p.replyMasterIds ? p.replyMasterIds.includes(f.canId) : f.canId === this.driver.masterId) &&
      P.matchesRequest(d, p.frame, p.expectedMotorIds)
    ) {
      this.finishReq(d);
      return;
    }
    if (this.scan !== null) {
      this.scanRx(f);
      if (this.scan.phase !== 'listen') return;
    }
    const drv = this.driver;
    if (!drv || f.extended !== drv.extended || !drv.accepts(f.canId, d)) return;
    const fb = drv.parse(f.canId, d, f.t);
    if (!fb) return;
    if (Number.isNaN(fb.vel)) {
      fb.vel = this.estimateVelocity(f.t, fb.pos, Math.max(drv.wrapSpan, 1e-9));
    }

    if (this.txT !== null && drv.protocol !== 'dji') {
      const lat = f.t - this.txT;
      if (lat >= 0) {
        if (this.latencies.length >= 5000) this.latencies.shift();
        this.latencies.push(lat);
      }
      this.txT = null;
    }
    if (drv.caps.statusCode) {
      if (this.motorCode !== -1 && drv.isFault(fb.code)) {
        this.dmEn = false;
        this.safety.trip(`电机报告 ${drv.codeText(fb.code)}`);
        if (this.motorCode !== fb.code) {
          this.notice('error', 'control', `电机报告 ${drv.codeText(fb.code)}`);
        }
      }
      if (fb.enabled === false && this.dmEn && f.t >= this.enableConfirmUntil) {
        this.dmEn = false;
        if (this.runObj !== null) {
          this.abortRun('电机已退出使能');
        }
      }
      if (this.disableConfirm !== null) {
        this.disableConfirm.gotRx = true;
        if (fb.code !== P.CODE_ENABLED) {
          this.disableConfirm = null;
          this.motorCode = fb.code;
        } else {
          // Ignore stale ERR=1 or ERR=1 healthy idle code while awaiting 0xFD confirmation
          this.motorCode = P.CODE_DISABLED;
        }
      } else {
        this.motorCode = fb.code;
      }
    }
    this.lastFb = fb;
    this.lastFbT = f.t;
    this.safety.onFeedback(f.t, fb.pos, fb.vel, maxTemp(fb));
    if (this.safety.tripped && this.active) {
      this.onTrip();
    } else if (!this.safety.tripped) {
      this.tripReported = false;
    }

    const run = this.runObj;
    let pOut = Number.NaN;
    let iOut = Number.NaN;
    let dOut = Number.NaN;
    if (run) {
      run.record(f.t, this.lastOut, fb, this.safety.pos);
      if (run instanceof LoopRun) {
        [pOut, iOut, dOut] = run.components();
      }
    }

    const act = this.active;
    const outCmd = act ? this.lastOut : Number.NaN;
    const refVal = run ? run.ref : Number.NaN;

    this.latestSample = {
      t: f.t,
      posRaw: fb.pos,
      posMt: this.safety.pos,
      vel: fb.vel,
      outCmd,
      outFb: fb.out,
      ref: refVal,
      temp: fb.temp,
      temp2: fb.temp2,
      code: fb.code,
      active: act,
    };

    this.sampleFlatBuf.push(
      f.t,
      fb.pos,
      this.safety.pos,
      fb.vel,
      outCmd,
      fb.out,
      refVal,
      fb.temp,
      fb.temp2,
      fb.code,
      act ? 1.0 : 0.0,
      pOut,
      iOut,
      dOut,
    );
  }

  private serviceDisable(now: number): void {
    const dc = this.disableConfirm;
    const d = this.driver;
    if (!dc || !d || !d.caps.enableCmd) {
      this.disableConfirm = null;
      return;
    }
    if (now >= dc.until || dc.retriesLeft <= 0) {
      const gotRx = dc.gotRx;
      this.disableConfirm = null;
      if (!gotRx) {
        this.notice('warning', 'control', '失能指令未收到应答，请检查 CAN 连接');
      }
      this.emitState(now);
      return;
    }
    if (now >= dc.nextRetry) {
      dc.retriesLeft -= 1;
      dc.nextRetry = now + 0.025;
      this.sendAll(d.disableFrames());
    }
  }

  private tick(now: number): boolean {
    const d = this.driver;
    if (!d) return false;
    if (this.disableConfirm !== null) return false;
    if (!this.active) {
      this.lastOut = Number.NaN;
      if (this.scan === null && this.pending === null && this.reqs.length === 0) {
        if (d.protocol === 'dm') {
          if (now < this.configQuietUntil || now < this.nextIdleTx) {
            return false;
          }
          this.nextIdleTx = now + 1.0 / DM_IDLE_POLL_HZ;
        }
        const fr = d.idleFrames();
        if (fr.length && this.sendAll(fr)) {
          this.txT = now;
          return true;
        }
      }
      return false;
    }

    let fr: FrameTuple[];
    let out = 0.0;
    if (this.safety.tripped || !d.ready) {
      fr = d.stopFrames();
      out = 0.0;
    } else {
      const run = this.runObj;
      if (run !== null) {
        let u = run.output(now, this.lastFb, this.safety.pos);
        if (u === null) {
          this.finishRun(run);
          u = 0.0;
        }
        out = this.safety.filterOutput(now, u);
        if (run instanceof LoopRun) {
          let actual = out;
          if (d.outMax > 0) {
            actual = Math.max(-d.outMax, Math.min(d.outMax, actual));
          }
          run.trackOutput(actual);
        }
        fr = d.outputFrames(out);
      } else if (this.mode === 'mit' && d.caps.mit) {
        const cmd = this.targetMit;
        const hasCommand = cmd.kp !== 0 || cmd.kd !== 0 || cmd.t !== 0;
        const tFiltered = this.safety.filterOutput(now, cmd.t, hasCommand);
        const L = this.lim;
        const mit: MitCommand = {
          p: P.clamp(cmd.p, L.pMin, L.pMax),
          v: P.clamp(cmd.v, L.vMin, L.vMax),
          kp: P.clamp(cmd.kp, L.kpMin, L.kpMax),
          kd: P.clamp(cmd.kd, L.kdMin, L.kdMax),
          t: P.clamp(tFiltered, L.tMin, L.tMax),
        };
        out = mit.t;
        fr = d.mitFrames(mit);
      } else {
        out = this.safety.filterOutput(now, this.targetOut);
        fr = d.outputFrames(out);
      }

      if (this.safety.tripped) {
        this.onTrip();
        fr = d.stopFrames();
        out = 0.0;
      }
    }

    if (this.sendAll(fr)) {
      this.lastOut = out;
      this.txT = now;
      return true;
    }
    return false;
  }

  latencyStats(): LatencyStats | null {
    if (this.latencies.length === 0) return null;
    const sorted = [...this.latencies].sort((a, b) => a - b);
    return {
      n: sorted.length,
      p50: percentile(sorted, 50),
      p95: percentile(sorted, 95),
      p99: percentile(sorted, 99),
      max: sorted[sorted.length - 1],
    };
  }

  private startLoop(): void {
    if (this.running) return;
    this.timerEnabled = enableHighResTimer();
    this.running = true;
    const now = nowSec();
    this.nextTx = now;
    this.nextIdleTx = now;
    this.configQuietUntil = 0;
    this.nextEmit = now;
    this.nextBusCheck = now + 1.0;
    this.rateT0 = now;
    this.rateN = 0;
    this.txRate = 0;
    this.scheduleIteration();
  }

  private scheduleIteration(): void {
    if (!this.running) return;
    const step = (): void => {
      this.loopTimer = null;
      if (!this.running) return;
      this.stepOnce();
      if (!this.running) return;
      this.loopTimer = setTimeout(step, 0);
    };
    this.loopTimer = setTimeout(step, 0);
  }

  stepOnce(): void {
    if (!this.bus) return;
    try {
      const rx = this.bus.recvAll();
      for (const f of rx) {
        if (this.logEnabled) this.pushFrameDto(f);
        this.onRx(f);
      }
    } catch (e) {
      this.errThrottled(`接收失败: ${(e as Error).message}`);
    }

    const now = nowSec();
    this.serviceDisable(now);
    this.serviceRawPeriodic(now);
    this.serviceConfig(now);
    this.serviceScan(now);

    if (this.sending) {
      if (now >= this.nextTx) {
        const period = 1.0 / Math.max(1.0, this.rateHz);
        this.nextTx += period;
        if (this.nextTx < now) {
          this.nextTx = now + period;
        }
        if (this.tick(now)) {
          this.rateN += 1;
        }
      }
    } else {
      this.nextTx = now;
      this.lastOut = Number.NaN;
    }

    if (now >= this.nextBusCheck) {
      this.nextBusCheck = now + 1.0;
      try {
        this.busStatus = this.bus.statusText();
      } catch (e) {
        this.busStatus = (e as Error).message;
      }
      this.txRate = this.rateN / Math.max(1e-6, now - this.rateT0);
      this.rateT0 = now;
      this.rateN = 0;
    }

    if (this.runObj instanceof ExciteRun && now >= this.nextLiveSysid) {
      this.nextLiveSysid = now + 0.4;
      this.emitExciteAnalysis(this.runObj, false);
    }

    if (now >= this.nextEmit) {
      this.nextEmit = now + 1.0 / EMIT_HZ;
      if (this.sampleFlatBuf.length > 0) {
        const flat = this.sampleFlatBuf;
        this.sampleFlatBuf = [];
        this.emit({ type: 'samples', flat, count: flat.length / 14 });
      }
      if (this.frameBatch.length > 0) {
        const frames = this.frameBatch;
        this.frameBatch = [];
        this.emit({ type: 'frames', frames });
      }
      this.emitState(now);
    }
  }

  private stopLoopAndSafeMotors(): void {
    this.rawPeriodic = null;
    this.abortRun('断开');
    if (this.bus && this.driver && this.active) {
      this.sendAll(this.driver.stopFrames());
    }
    this.running = false;
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }
    if (this.timerEnabled) {
      disableHighResTimer();
      this.timerEnabled = false;
    }
  }

  shutdown(): void {
    this.disconnectBus(true);
  }

  buildState(now = nowSec()): EngineState {
    const d = this.driver;
    const linkOk = this.lastFb !== null && now - this.lastFbT < 0.2;
    const code = linkOk ? this.motorCode : -1;
    let runKind: '' | 'excite' | 'loop' = '';
    let runLoopTarget: '' | 'vel' | 'pos' | 'pos_single' = '';
    if (this.runObj instanceof ExciteRun) {
      runKind = 'excite';
    } else if (this.runObj instanceof LoopRun) {
      runKind = 'loop';
      runLoopTarget = this.runObj.cfg.loop;
    }

    return {
      connected: this.bus !== null,
      busName: this.bus?.name ?? '',
      busStatus: this.bus ? this.busStatus : '未连接',
      bitrate: this.bus?.bitrate ?? null,
      pcanError: this.pcanError,
      driver: d ? d.summary() : null,
      code,
      codeText:
        d && d.caps.statusCode
          ? !this.active && code === P.CODE_ENABLED
            ? '待机'
            : d.codeText(code)
          : '',
      isFault: d !== null && d.caps.statusCode && code >= 0 && d.isFault(code),
      enabled: this.active,
      active: this.active,
      sending: this.sending,
      rateHz: this.rateHz,
      txRate: this.sending ? this.txRate : 0.0,
      mode: this.mode,
      linkOk,
      running: this.runObj !== null,
      runKind,
      runLoopTarget,
      runTitle: this.runObj?.title ?? '',
      scanning: this.scan !== null,
      scanStage: this.scan?.stage ?? '',
      scanCurrent: this.scan?.progCur ?? 0,
      scanTotal: this.scan?.progTot ?? 1,
      queueCount: this.reqs.length + (this.pending ? 1 : 0),
      limits: { ...this.lim },
      limitsOk: this.limitsOk,
      blocked: this.configBlocked(),
      tripped: this.safety.tripped,
      tripReason: this.safety.reason,
      safetyLimits: { ...this.safety.limits },
      targetOut: this.targetOut,
      targetMit: { ...this.targetMit },
      posMt: this.safety.pos,
      latency: this.latencyStats(),
      rawPeriodicActive: this.rawPeriodic !== null,
      logEnabled: this.logEnabled,
      latestSample: this.latestSample,
    };
  }

  private emitState(now: number): void {
    this.emit({ type: 'state', state: this.buildState(now) });
  }
}
