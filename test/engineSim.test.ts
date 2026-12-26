import { describe, expect, it } from 'vitest';
import { EngineEvent, ExciteConfig, ScanEntry } from '../src/shared/protocol';
import { CanBus, createFrame, Frame } from '../src/sidecar/bus/types';
import { Engine } from '../src/sidecar/engine';
import { makeDriver } from '../src/sidecar/drivers/catalog';
import { DemoBus, DjiSimMotor, DmSimMotor, GdSimMotor } from '../src/sidecar/sim/demo';

async function waitUntil(pred: () => boolean, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 8));
  }
  return pred();
}

describe('Engine integration with 2 kHz DemoBus', () => {
  it('reads HM limits, latches E-Stop until confirmation, and supports MIT mode', async () => {
    const events: EngineEvent[] = [];
    const regs: Array<{ kind: string; rid: number; value: unknown; error: string }> = [];
    const engine = new Engine((ev) => {
      events.push(ev);
      if (ev.type === 'regResult') {
        regs.push({ kind: ev.kind, rid: ev.rid, value: ev.value, error: ev.error });
      }
    });
    const bus = new DemoBus();
    try {
      engine.connectBus(bus, '演示台');
      engine.doSetDriver(makeDriver('dm', 'HM9816G9', 1, 0));

      expect(await waitUntil(() => engine.limitsOk && engine.lastFb !== null, 2000)).toBe(true);
      expect(Math.abs(engine.lim.pMax - Math.PI)).toBeLessThan(1e-5);

      engine.doReadReg(0x3c);
      engine.doReadReg(0x0a); // HM lacks CTRL_MODE -> timeout
      engine.doWriteReg(0x09, 0);
      engine.doWriteReg(0x14, 5.0); // read-only in software
      engine.doSaveRegs();

      expect(await waitUntil(() => regs.length >= 3 + 5, 2500)).toBe(true);
      const vbus = regs.find((r) => r.kind === 'read' && r.rid === 0x3c);
      expect(Number(vbus?.value)).toBeCloseTo(24.0, 0);
      const noCtrlMode = regs.find((r) => r.kind === 'read' && r.rid === 0x0a);
      expect(noCtrlMode?.error).toBeTruthy();
      const roErr = regs.find((r) => r.kind === 'write' && r.rid === 0x14);
      expect(roErr?.error).toContain('只读');
      const saved = regs.find((r) => r.kind === 'save');
      expect(saved?.value).toBe(true);

      // Pure torque + E-Stop latch without disabling motor
      const hmSim = bus.motor(DmSimMotor, 1);
      engine.handleCommand({ type: 'setTargetOut', value: 0.5 });
      engine.doEnable();
      expect(await waitUntil(() => engine.active, 800)).toBe(true);
      await new Promise((r) => setTimeout(r, 120));
      expect(Math.abs(hmSim.cmd.t - 0.5)).toBeLessThan(0.05);

      engine.doEstop('测试急停');
      await new Promise((r) => setTimeout(r, 100));
      expect(hmSim.enabled).toBe(true);
      expect(engine.safety.tripped).toBe(true);
      expect(Math.abs(hmSim.cmd.t)).toBeLessThan(0.05);

      // A latched E-Stop blocks later targets until the user explicitly confirms reset.
      engine.handleCommand({ type: 'setTargetOut', value: 0.5 });
      await new Promise((r) => setTimeout(r, 120));
      expect(Math.abs(hmSim.cmd.t)).toBeLessThan(0.05);
      engine.handleCommand({ type: 'resetSafety' });
      expect(engine.safety.tripped).toBe(false);
      engine.handleCommand({ type: 'setTargetOut', value: 0.5 });
      await new Promise((r) => setTimeout(r, 100));
      expect(Math.abs(hmSim.cmd.t - 0.5)).toBeLessThan(0.05);

      // MIT position mode
      engine.handleCommand({ type: 'setMode', mode: 'mit' });
      engine.handleCommand({ type: 'setTargetMit', cmd: { p: 0.4, v: 0, kp: 20, kd: 1, t: 0 } });
      expect(
        await waitUntil(() => engine.lastFb !== null && Math.abs(engine.lastFb.pos - 0.4) < 0.08, 2500),
      ).toBe(true);

      engine.doDisable();
      expect(await waitUntil(() => !hmSim.enabled, 800)).toBe(true);
    } finally {
      engine.shutdown();
    }
  });

  it('scans DemoBus DJI, Damiao/HM, and GD extended-frame motors', async () => {
    let scanResult: ScanEntry[] | null = null;
    const engine = new Engine((ev) => {
      if (ev.type === 'scanDone') scanResult = ev.entries;
    });
    const bus = new DemoBus();
    try {
      engine.connectBus(bus, '演示台');
      engine.doScan([1, 2, 3, 4, 5, 6, 7], 0.015, 0.25, true);
      expect(await waitUntil(() => scanResult !== null, 4500)).toBe(true);

      const dmHm = scanResult!.find((e) => e.protocol === 'dm' && e.motorId === 1);
      expect(dmHm?.model).toBe('HM9816G9');
      const dmJ8 = scanResult!.find((e) => e.protocol === 'dm' && e.motorId === 3);
      expect(dmJ8?.model).toBe('DM-J8009P');
      expect(dmJ8?.masterId).toBe(0x13);
      expect(dmJ8?.candidates.map(([m]) => m)).toContain('DM-J4310-2EC');
      expect(dmJ8?.candidates.map(([m]) => m)).toContain('DM-J4340-2EC');

      const djiFbIds = scanResult!.filter((e) => e.protocol === 'dji').map((e) => e.fbId).sort();
      expect(djiFbIds).toEqual([0x201, 0x202, 0x205, 0x206]);
      expect(scanResult!.filter((e) => e.protocol === 'gd').map((e) => [e.model, e.motorId])).toEqual([
        ['GD 5036（通用）', 6],
        ['GD 6036（通用）', 7],
      ]);
    } finally {
      engine.shutdown();
    }
  });

  it('controls DJI M3508 current with safety clamping', async () => {
    const engine = new Engine(() => {});
    const bus = new DemoBus();
    try {
      engine.connectBus(bus, '演示台');
      engine.doSetDriver(makeDriver('dji', 'M3508 (C620)', 1));
      const m = bus.motor(DjiSimMotor, 1);

      expect(await waitUntil(() => engine.lastFb !== null, 800)).toBe(true);
      engine.handleCommand({
        type: 'setSafetyLimits',
        limits: { ...engine.safety.limits, outEnabled: true, outMax: 1.0 },
      });
      engine.handleCommand({ type: 'setTargetOut', value: 2.0 });
      engine.doEnable();
      expect(await waitUntil(() => Math.abs(m.cur - 1.0) < 0.02, 600)).toBe(true); // clamped to +-1A default

      engine.handleCommand({
        type: 'setSafetyLimits',
        limits: {
          velMax: 100,
          posEnabled: false,
          posMin: -6,
          posMax: 6,
          outMax: 5.0,
          tempMax: 0,
          fbTimeout: 0.1,
          velEnabled: true,
          outEnabled: true,
        },
      });
      expect(await waitUntil(() => Math.abs(m.cur - 2.0) < 0.02 && engine.lastFb!.vel > 0.5, 1500)).toBe(true);

      engine.doDisable();
      expect(await waitUntil(() => m.cur === 0.0, 500)).toBe(true);
    } finally {
      engine.shutdown();
    }
  });

  it('records non-negative time and usable Bode points for the 5 s 1–30 Hz sweep shown in the UI', async () => {
    let result: Extract<EngineEvent, { type: 'runAnalysis' }>['payload'] | null = null;
    const progress: Extract<EngineEvent, { type: 'runAnalysis' }>['payload'][] = [];
    const engine = new Engine((event) => {
      if (event.type === 'runAnalysis' && event.payload.done) result = event.payload;
      if (event.type === 'runAnalysis' && !event.payload.done) progress.push(event.payload);
    });
    const bus = new DemoBus();
    const cfg: ExciteConfig = {
      kind: 'chirp', amp: 1.5, stepOn: 0.3, stepDelay: 0.05, stepTail: 0.5,
      f0: 1, f1: 30, nFreq: 20, cycles: 5, minSeg: 0.3, duration: 5,
      prbsDt: 0.01, seed: 1,
    };
    try {
      engine.connectBus(bus, '演示台');
      engine.doSetDriver(makeDriver('dji', 'GM6020 (电流模式)', 2));
      expect(await waitUntil(() => engine.lastFb !== null, 800)).toBe(true);
      engine.doEnable();
      engine.handleCommand({
        type: 'startExciteRun', cfg, pmDeg: 55, velBwHz: null, singlePosBwHz: null, startRatio: 0.5,
      });
      expect(await waitUntil(() => result !== null, 7500)).toBe(true);
      expect(result!.bode).not.toBeNull();
      expect(result!.bode!.f.length).toBeGreaterThanOrEqual(3);
      expect(result!.record.t.every((time) => time >= 0)).toBe(true);
      expect(result!.record.u.length).toBeGreaterThan(100);
      expect(result!.record.vel.length).toBe(result!.record.u.length);
      expect(progress.some((payload) => (payload.bode?.f.length ?? 0) >= 3)).toBe(true);
      expect(progress.filter((payload) => payload.record.t.length > 0).length).toBeGreaterThan(1);
      expect(progress.every((payload) => !payload.model && !payload.predicted && !payload.suggestion)).toBe(true);
      expect(result!.model).not.toBeNull();
      expect(result!.predicted!.f.length).toBeGreaterThan(1);
    } finally {
      engine.shutdown();
    }
  }, 10_000);

  it('runs the GD extended-frame torque driver on DemoBus with a zero-torque E-Stop', async () => {
    const sentFrames: Array<{ canId: number; dataHex: string }> = [];
    const engine = new Engine((ev) => {
      if (ev.type === 'frames') {
        for (const f of ev.frames) {
          if (f.tx) sentFrames.push({ canId: f.canId, dataHex: f.dataHex });
        }
      }
    });
    const bus = new DemoBus();
    try {
      engine.connectBus(bus, '演示台');
      engine.doSetDriver(makeDriver('gd', 'GD 5036-02-CNE', 6));
      const motor = bus.motor(GdSimMotor, 6);
      expect(await waitUntil(() => engine.lastFb !== null, 1000)).toBe(true);
      expect(engine.lastFb?.temp).toBe(Number.NaN);
      expect(engine.latencyStats()).not.toBeNull();

      engine.handleCommand({ type: 'setTargetOut', value: 0.5 });
      engine.doEnable();
      expect(await waitUntil(() => Math.abs(engine.lastFb!.out - 0.5) < 0.02, 1000)).toBe(true);
      expect(motor.directTorque).toBe(true);

      // E-Stop sends zero torque only (no freewheel 01 0E or brake 0x18)
      const beforeEstop = sentFrames.length;
      engine.doEstop('GD 演示台急停');
      expect(engine.safety.tripped).toBe(true);
      expect(await waitUntil(() => Math.abs(engine.lastFb!.out) < 0.02, 500)).toBe(true);
      expect(
        await waitUntil(() => sentFrames.slice(beforeEstop).some((f) => f.dataHex.startsWith('1B 0E 00 00')), 500),
      ).toBe(true);
      expect(sentFrames.slice(beforeEstop).some((f) => f.dataHex.startsWith('01 0E'))).toBe(false);

      // Explicit stop sends zero torque and freewheel 01 0E
      engine.handleCommand({ type: 'resetSafety' });
      const beforeDisable = sentFrames.length;
      engine.doDisable();
      expect(
        await waitUntil(() => sentFrames.slice(beforeDisable).some((f) => f.dataHex.startsWith('01 0E')), 500),
      ).toBe(true);

      // MIT mode reports torque feedback and wraps multi-turn position past +-3.2768 turns
      motor.plant.pos = 3.5 * 2 * Math.PI;
      engine.handleCommand({ type: 'setMode', mode: 'mit' });
      engine.handleCommand({ type: 'setTargetMit', cmd: { p: 3.5 * 2 * Math.PI, v: 0, kp: 10, kd: 0, t: 0.8 } });
      engine.doEnable();
      expect(await waitUntil(() => Math.abs(engine.lastFb!.out) > 0.2, 800)).toBe(true);
      const unwrapped = engine.lastFb!.pos;
      expect(Number.isFinite(unwrapped)).toBe(true);
      expect(Math.abs(unwrapped)).toBeLessThan(Math.PI * 7);
    } finally {
      engine.shutdown();
    }
  });

  it('updates driver limits on register write, changes DM motor/master IDs atomically, and deduplicates fault notices', async () => {
    const notices: string[] = [];
    const engine = new Engine((ev) => {
      if (ev.type === 'notice' && ev.level === 'error' && ev.area === 'control') {
        notices.push(ev.text);
      }
    });
    const bus = new DemoBus();
    try {
      engine.connectBus(bus, '演示台');
      engine.doSetDriver(makeDriver('dm', 'HM9816G9', 1, 0));
      expect(await waitUntil(() => engine.limitsOk && engine.lastFb !== null, 2000)).toBe(true);

      // Writing 0x15 (p_max) updates driver limits immediately without requiring manual reload
      engine.doWriteReg(0x15, 6.28);
      expect(await waitUntil(() => Math.abs(engine.lim.pMax - 6.28) < 1e-3, 1500)).toBe(true);

      // Change motor ID 1 -> 4 and master ID 0 -> 0x14, then save and verify feedback on new IDs
      engine.handleCommand({ type: 'changeMotorIds', newMotorId: 4, newMasterId: 0x14 });
      expect(
        await waitUntil(() => engine.driver?.motorId === 4 && engine.driver?.masterId === 0x14, 2000),
      ).toBe(true);
      engine.lastFb = null;
      expect(await waitUntil(() => engine.lastFb !== null, 1000)).toBe(true);

      // Inject fault and verify notice is emitted once per fault transition rather than every 1 kHz frame
      const sim = bus.motor(DmSimMotor, 4);
      sim.injectFault(0x0a);
      await new Promise((r) => setTimeout(r, 120));
      expect(engine.safety.tripped).toBe(true);
      expect(notices.length).toBe(1);
    } finally {
      engine.shutdown();
    }
  });

  it('allows DM-J6006-2EC to enable immediately with default limits and registers DM-J4310/J4340', () => {
    const j4310 = makeDriver('dm', 'DM-J4310-2EC', 1, 0);
    const j4340 = makeDriver('dm', 'DM-J4340-2EC', 2, 0);
    const j6006 = makeDriver('dm', 'DM-J6006-2EC', 3, 0);
    expect(j4310.caps.registers).toBe(true);
    expect(j4340.caps.registers).toBe(true);
    expect(j6006.caps.registers).toBe(false);
    expect(j6006.ready).toBe(true);

    const engine = new Engine(() => {});
    const bus = new DemoBus();
    try {
      engine.connectBus(bus, '演示台');
      engine.doSetDriver(j6006);
      expect(engine.limitsOk).toBe(true);
      expect(engine.buildState().queueCount).toBe(0);
    } finally {
      engine.shutdown();
    }
  });

  it('prevents RM 6623 velocity spikes when batched frames share microsecond-apart RX timestamps', () => {
    const frames: Frame[] = [];
    // Simulate 10 rad/s across the +-pi wrap, delivered in microsecond-apart bursts every 5 ms
    for (let k = 0; k < 6; k++) {
      const burstTime = 1.0 + k * 0.005;
      for (let sub = 0; sub < 2; sub++) {
        const realTime = burstTime + sub * 0.001;
        const pos = ((realTime - 1.0) * 10 + 3.1) % (2 * Math.PI);
        const ang = Math.round((pos / (2 * Math.PI)) * 8192) % 8192;
        const data = new Uint8Array([ang >> 8, ang & 0xff, 0, 20, 0, 0, 0, 0]);
        frames.push(createFrame(burstTime + sub * 5e-6, 0x205, data));
      }
    }
    const stubBus: CanBus = {
      name: 'stub',
      bitrate: 1_000_000,
      open() {},
      close() {},
      send() {},
      recvAll: () => frames.splice(0, frames.length),
      statusText: () => 'OK',
    };
    const engine = new Engine(() => {});
    try {
      engine.bus = stubBus;
      engine.doSetDriver(makeDriver('dji', 'RM 6623', 0));
      engine.stepOnce();
      expect(engine.lastFb).not.toBeNull();
      expect(Number.isFinite(engine.lastFb!.vel)).toBe(true);
      expect(engine.lastFb!.vel).toBeGreaterThan(5);
      expect(engine.lastFb!.vel).toBeLessThan(20);
    } finally {
      engine.bus = null;
    }
  });

  it('syncs direct 0x07/0x08 writes, handles new-ID ACK replies, and does not stall reads when enabled', async () => {
    const regEvents: Array<{ kind: string; rid: number; value: unknown; error: string }> = [];
    const engine = new Engine((ev) => {
      if (ev.type === 'regResult') {
        regEvents.push({ kind: ev.kind, rid: ev.rid, value: ev.value, error: ev.error });
      }
    });
    const bus = new DemoBus();
    try {
      engine.connectBus(bus, '演示台');
      engine.doSetDriver(makeDriver('dm', 'DM-J8009P', 3, 0x13));
      expect(await waitUntil(() => engine.limitsOk && engine.lastFb !== null, 2000)).toBe(true);

      // Direct register-table edits to 0x07 and 0x08 must update active IDs so subsequent read/save work
      engine.doWriteReg(0x07, 0x25);
      expect(await waitUntil(() => engine.driver?.masterId === 0x25, 1500)).toBe(true);

      engine.doWriteReg(0x08, 9);
      expect(await waitUntil(() => engine.driver?.motorId === 9, 1500)).toBe(true);

      regEvents.length = 0;
      engine.doReadReg(0x08);
      engine.doSaveRegs();
      expect(await waitUntil(() => regEvents.length >= 2, 1500)).toBe(true);
      expect(regEvents.find((e) => e.kind === 'read' && e.rid === 0x08)?.value).toBe(9);
      expect(regEvents.find((e) => e.kind === 'save')?.value).toBe(true);

      // Attempting doReadReg while enabled should emit an immediate error instead of silently wedging reqs
      engine.doEnable();
      expect(await waitUntil(() => engine.active, 1000)).toBe(true);
      regEvents.length = 0;
      engine.doReadReg(0x08);
      expect(regEvents).toHaveLength(1);
      expect(regEvents[0].error).toContain('使能中');
      expect(engine.buildState().queueCount).toBe(0);
      engine.doDisable();
      expect(await waitUntil(() => !engine.active, 1000)).toBe(true);
    } finally {
      engine.shutdown();
    }
  });

  it('accepts newMotorId in 0x08 ACK and avoids 0xCC idle frames between queued 0x7FF requests', () => {
    let motorId = 1;
    let masterId = 0;
    const txLog: Array<{ canId: number; data: number[] }> = [];
    const rxQueue: Frame[] = [];
    let t = 1.0;

    const stubBus: CanBus = {
      name: 'dm-echo-new-id',
      bitrate: 1_000_000,
      open() {},
      close() {},
      send(canId, data) {
        txLog.push({ canId, data: [...data] });
        if (canId !== 0x7ff || data.length !== 8) return;
        const targetId = data[0] | (data[1] << 8);
        if (targetId !== motorId) return;
        const cmd = data[2];
        const sub = data[3];
        if (cmd === 0x33) {
          const val = sub === 0x07 ? masterId : sub === 0x08 ? motorId : 10.0;
          const typ = sub === 0x07 || sub === 0x08 ? 'u' : 'f';
          const rep = new Uint8Array(8);
          rep.set([motorId & 0xff, (motorId >> 8) & 0xff, 0x33, sub], 0);
          const dv = new DataView(rep.buffer);
          if (typ === 'u') dv.setUint32(4, val, true);
          else dv.setFloat32(4, val, true);
          rxQueue.push(createFrame(t, masterId, rep));
        } else if (cmd === 0x55) {
          const val = new DataView(data.buffer, data.byteOffset + 4, 4).getUint32(0, true);
          if (sub === 0x07) masterId = val;
          if (sub === 0x08) motorId = val; // updates motorId BEFORE echoing D[0..1]
          const rep = new Uint8Array(8);
          rep.set([motorId & 0xff, (motorId >> 8) & 0xff, 0x55, sub], 0);
          rep.set(data.subarray(4, 8), 4);
          rxQueue.push(createFrame(t, masterId, rep));
        } else if (cmd === 0xaa && sub === 0x01) {
          const rep = new Uint8Array(8);
          rep.set([motorId & 0xff, (motorId >> 8) & 0xff, 0xaa, 0x01], 0);
          rxQueue.push(createFrame(t, masterId, rep));
        }
      },
      recvAll: () => rxQueue.splice(0, rxQueue.length),
      statusText: () => 'OK',
    };

    const engine = new Engine(() => {});
    try {
      engine.bus = stubBus;
      engine.doSetDriver(makeDriver('dm', 'DM-J8009P', 1, 0));
      for (let i = 0; i < 6; i++) {
        t += 0.002;
        engine.stepOnce();
      }
      expect(engine.limitsOk).toBe(true);
      txLog.length = 0;

      engine.handleCommand({ type: 'changeMotorIds', newMotorId: 6, newMasterId: 0x16 });
      for (let i = 0; i < 12; i++) {
        t += 0.002;
        engine.stepOnce();
      }

      expect(engine.driver?.motorId).toBe(6);
      expect(engine.driver?.masterId).toBe(0x16);
      // Verify no 0xCC state query was injected onto 0x7FF while queued config requests were running
      const cmds = txLog.filter((f) => f.canId === 0x7ff).map((f) => f.data[2]);
      expect(cmds).toEqual([0x55, 0x55, 0xaa, 0x33, 0x33, 0x33, 0x33, 0x33]);
    } finally {
      engine.bus = null;
    }
  });

  it('retries 0xFD disable when first disable frame is dropped and ignores stale ERR=1 feedback', () => {
    let enabled = false;
    let dropFirstDisable = true;
    let fdCount = 0;
    const rxQueue: Frame[] = [];
    let t = 1.0;

    const stubBus: CanBus = {
      name: 'slcan-busy',
      bitrate: 1_000_000,
      open() {},
      close() {},
      send(canId, data) {
        if (canId === 0x7ff && data[2] === 0x33) {
          const rep = new Uint8Array(8);
          rep.set([22, 0, 0x33, data[3]], 0);
          new DataView(rep.buffer).setFloat32(4, 10.0, true);
          rxQueue.push(createFrame(t, 0x26, rep));
          return;
        }
        if (canId === 22 && data[0] === 0xff && data[7] === 0xfc) {
          enabled = true;
          rxQueue.push(createFrame(t, 0x26, new Uint8Array([0x16, 0x80, 0, 0x80, 0, 0x80, 25, 25])));
        } else if (canId === 22 && data[0] === 0xff && data[7] === 0xfd) {
          fdCount += 1;
          if (dropFirstDisable) {
            dropFirstDisable = false;
            // Simulate stale ERR=1 frame still buffered on serial adapter
            rxQueue.push(createFrame(t, 0x26, new Uint8Array([0x16, 0x80, 0, 0x80, 0, 0x80, 25, 25])));
            return;
          }
          enabled = false;
          rxQueue.push(createFrame(t, 0x26, new Uint8Array([0x06, 0x80, 0, 0x80, 0, 0x80, 25, 25])));
        }
      },
      recvAll: () => rxQueue.splice(0, rxQueue.length),
      statusText: () => 'OK',
    };

    const engine = new Engine(() => {});
    try {
      engine.bus = stubBus;
      engine.doSetDriver(makeDriver('dm', 'DM-J8009P', 22, 0x26));
      for (let i = 0; i < 5; i++) {
        t += 0.002;
        engine.stepOnce();
      }
      engine.doEnable();
      t += 0.002;
      engine.stepOnce();
      expect(engine.active).toBe(true);
      expect(enabled).toBe(true);

      // Call doDisable while stale ERR=1 RX arrives and first 0xFD is lost
      engine.doDisable();
      expect(engine.active).toBe(false);
      // Wait for retry loop (> 25ms) without real sleep by inspecting serviceDisable timing via real stepOnce
      const end = Date.now() + 120;
      while (Date.now() < end && enabled) {
        engine.stepOnce();
      }
      expect(fdCount).toBeGreaterThanOrEqual(2);
      expect(enabled).toBe(false);
      expect(engine.active).toBe(false);
      expect(engine.buildState().blocked).toBe(false);
    } finally {
      engine.bus = null;
    }
  });

  it('keeps ERR=1 idle firmware in standby, unlocks registers, and handles 4-byte AA 01 save replies', async () => {
    let motorId = 17;
    let masterId = 0x21;
    const notices: Array<{ level: string; text: string }> = [];
    const rxQueue: Frame[] = [];

    const stubBus: CanBus = {
      name: 'dm-err1-idle',
      bitrate: 1_000_000,
      open() {},
      close() {},
      send(canId, data) {
        const now = performance.now() / 1000;
        if (canId === 0x7ff) {
          const targetId = data[0] | (data[1] << 8);
          if (targetId !== motorId) return;
          if (data[2] === 0xcc) {
            // Firmware reports ERR=1 even when idle/disabled
            rxQueue.push(createFrame(now, masterId, new Uint8Array([0x10 | (motorId & 0x0f), 0x80, 0, 0x80, 0, 0x80, 21, 17])));
          } else if (data[2] === 0x33) {
            const rep = new Uint8Array(8);
            rep.set([motorId & 0xff, 0, 0x33, data[3]], 0);
            const dv = new DataView(rep.buffer);
            if (data[3] === 0x07) dv.setUint32(4, masterId, true);
            else if (data[3] === 0x08) dv.setUint32(4, motorId, true);
            else dv.setFloat32(4, 10.0, true);
            rxQueue.push(createFrame(now, masterId, rep));
          } else if (data[2] === 0x55) {
            const v = new DataView(data.buffer, data.byteOffset + 4, 4).getUint32(0, true);
            if (data[3] === 0x07) masterId = v;
            if (data[3] === 0x08) motorId = v;
            const rep = new Uint8Array(8);
            rep.set([motorId & 0xff, 0, 0x55, data[3]], 0);
            rep.set(data.subarray(4, 8), 4);
            rxQueue.push(createFrame(now, masterId, rep));
          } else if (data[2] === 0xaa && data[3] === 0x01) {
            // 4-byte save reply just like real hardware!
            rxQueue.push(createFrame(now, masterId, new Uint8Array([motorId & 0xff, 0, 0xaa, 0x01])));
          }
        } else if (canId === motorId) {
          // 0xFC / 0xFD / MIT all return ERR=1 when healthy
          rxQueue.push(createFrame(now, masterId, new Uint8Array([0x10 | (motorId & 0x0f), 0x80, 0, 0x80, 0, 0x80, 21, 17])));
        }
      },
      recvAll: () => rxQueue.splice(0, rxQueue.length),
      statusText: () => 'OK',
    };

    const engine = new Engine((ev) => {
      if (ev.type === 'notice') notices.push({ level: ev.level, text: ev.text });
    });
    try {
      engine.bus = stubBus;
      engine.doSetDriver(makeDriver('dm', 'DM-J4340-2EC', 17, 0x21));
      for (let i = 0; i < 6; i++) {
        engine.stepOnce();
      }
      await new Promise((r) => setTimeout(r, 30));
      engine.stepOnce();
      engine.stepOnce();
      // Even though motor returns ERR=1 while idle, engine must stay standby & unblocked
      expect(engine.lastFb).not.toBeNull();
      expect(engine.active).toBe(false);
      expect(engine.buildState().blocked).toBe(false);
      expect(engine.buildState().codeText).toBe('待机');

      // Change ID 17 -> 23 and Master 0x21 -> 0x27 with 4-byte AA 01 save reply
      engine.handleCommand({ type: 'changeMotorIds', newMotorId: 23, newMasterId: 0x27 });
      for (let i = 0; i < 15; i++) {
        engine.stepOnce();
      }
      expect(engine.driver?.motorId).toBe(23);
      expect(engine.driver?.masterId).toBe(0x27);

      // Enable then disable must not emit a false disable-unconfirmed warning
      notices.length = 0;
      engine.doEnable();
      expect(engine.active).toBe(true);
      engine.doDisable();
      expect(engine.active).toBe(false);
      const end = Date.now() + 180;
      while (Date.now() < end) {
        engine.stepOnce();
      }
      expect(notices.some((n) => n.level === 'warning' && n.text.includes('失能指令'))).toBe(false);
    } finally {
      engine.bus = null;
    }
  });
});
