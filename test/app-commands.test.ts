import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { App, type ClientCtx, CommandError } from '../src/app.js';
import type { User } from '../src/auth.js';
import { loadConfig } from '../src/config.js';
import { ConnectionStore } from '../src/connection-store.js';
import { SimulatorAdapter } from '../src/mixer/simulator.js';
import { PresetStore } from '../src/preset-store.js';
import { SessionLog } from '../src/session-log.js';
import { StateStore } from '../src/state-store.js';

const dir = mkdtempSync(join(tmpdir(), 'copiloto-app-'));
let app: App;

const user = (role: User['role'], buses: number[]): User => ({ id: 1, username: role, role, buses, prefs: {}, createdAt: 0 });
const admin: ClientCtx = { user: user('admin', []), view: { bus: 7 } };
const operador: ClientCtx = { user: user('operador', [7]), view: { bus: 7 } };

async function until<T>(fn: () => T | undefined, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('tempo esgotado');
    await new Promise((r) => setTimeout(r, 50));
  }
}

beforeAll(async () => {
  const profile = () => ({ store: new StateStore(join(dir, `e-${Math.random()}.json`)), presets: new PresetStore(join(dir, `p-${Math.random()}.json`)) });
  app = new App(
    { ...loadConfig(), safeBuses: undefined }, // sem travas de risco: testa os comandos em si
    { kind: 'simulador', ip: 'simulador', create: () => new SimulatorAdapter(), profiles: { mesa: profile(), simulador: profile() }, dataDir: dir },
    new SessionLog(join(dir, 'sessoes'), 'teste'),
    new ConnectionStore(join(dir, 'conexao.json')),
  );
  await app.start();
  await until(() => app.snapshotFor(admin).connection === 'conectado' && app.snapshotFor(admin).bus);
});

afterAll(async () => {
  await app.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe('comandos novos: mute, EQ e volume ideal pelo tipo', () => {
  it('mute na saída vista aparece na faixa e pode ser desfeito', async () => {
    app.handle({ type: 'setMute', bus: 7, key: 'i3', muted: true }, operador);
    await until(() => app.snapshotFor(operador).bus?.channels.find((c) => c.key === 'i3')?.muted);
    app.handle({ type: 'setMute', bus: 7, key: 'i3', muted: false }, operador);
    await until(() => app.snapshotFor(operador).bus?.channels.find((c) => c.key === 'i3')?.muted === false || undefined);
  });

  it('EQ: operador sem master não mexe; admin mexe e a janela do canal mostra o valor', async () => {
    expect(() => app.handle({ type: 'setEq', key: 'i1', param: 'b2.gain', value: 6 }, operador)).toThrow(CommandError);
    app.handle({ type: 'setEq', key: 'i1', param: 'b2.gain', value: 6 }, admin);
    app.handle({ type: 'view', detail: 'i1' }, admin);
    const eq = await until(() => {
      const d = app.snapshotFor(admin).detail;
      return d?.eq && Math.abs(d.eq.bands[1].gainDB - 6) < 0.2 ? d.eq : undefined;
    });
    expect(eq.allowed).toBe(true);
    expect(app.snapshotFor(admin).detail?.identified?.type).toBe('voz'); // "Pastor", pelo nome
    expect(() => app.handle({ type: 'setEq', key: 'i1', param: 'b9.gain', value: 1 }, admin)).toThrow(CommandError);
  });

  it('volume ideal pelo tipo: voz principal é a referência e o bumbo fica 6 dB abaixo', async () => {
    app.handle({ type: 'sim.scene', scene: 'louvor' }, admin);
    const chans = await until(() => {
      const c = app.snapshotFor(operador).bus?.channels ?? [];
      const ready = ['i2', 'i9'].every((k) => c.find((x) => x.key === k)?.contributionDB !== undefined);
      return ready ? c : undefined;
    });
    expect(chans.length).toBeGreaterThan(0);
    app.handle({ type: 'suggestTargets', bus: 7 }, operador);
    const after = app.snapshotFor(operador).bus!.channels;
    const ministro = after.find((c) => c.key === 'i2')!; // "Ministro" = voz principal
    const bumbo = after.find((c) => c.key === 'i9')!;
    expect(ministro.targetDB).toBeDefined();
    expect(bumbo.targetDB).toBeCloseTo(ministro.targetDB! - 6, 1);
  });
});

describe('saídas testadas (safeBuses): o resto fica travado com aviso de risco', () => {
  const dir2 = mkdtempSync(join(tmpdir(), 'copiloto-risco-'));
  let app2: App;
  const ctx = (): ClientCtx => ({ user: user('admin', []), view: { bus: 7 } });

  beforeAll(async () => {
    const profile = () => ({ store: new StateStore(join(dir2, `e-${Math.random()}.json`)), presets: new PresetStore(join(dir2, `p-${Math.random()}.json`)) });
    app2 = new App(
      { ...loadConfig(), streamAuxes: [8], safeBuses: [8, 9] }, // "8" = o par 7+8 inteiro
      { kind: 'simulador', ip: 'simulador', create: () => new SimulatorAdapter(), profiles: { mesa: profile(), simulador: profile() }, dataDir: dir2 },
      new SessionLog(join(dir2, 'sessoes'), 'teste'),
      new ConnectionStore(join(dir2, 'conexao.json')),
    );
    await app2.start();
    const c = ctx();
    await until(() => app2.snapshotFor(c).connection === 'conectado' && app2.snapshotFor(c).bus);
  });

  afterAll(async () => {
    await app2.stop();
    rmSync(dir2, { recursive: true, force: true });
  });

  it('live e fone liberados; outro aux, master, EQ e ganho travados até liberar em Configurações (por pessoa)', () => {
    const a = ctx();
    app2.handle({ type: 'setSend', bus: 7, key: 'i1', db: -5 }, a); // live: ok
    app2.handle({ type: 'setMute', bus: 9, key: 'i1', muted: false }, a); // fone: ok
    expect(() => app2.handle({ type: 'setSend', bus: 1, key: 'i1', db: -5 }, a)).toThrow(/Travas de segurança/);
    expect(() => app2.handle({ type: 'setSend', bus: 0, key: 'i1', db: -5 }, a)).toThrow(/Travas de segurança/);
    expect(() => app2.handle({ type: 'setMode', bus: 1, mode: 'automatico' }, a)).toThrow(/Travas de segurança/);
    app2.handle({ type: 'setMode', bus: 1, mode: 'observar' }, a); // só sugerir não mexe: liberado
    expect(() => app2.handle({ type: 'setGain', key: 'i1', db: 30 }, a)).toThrow(/canal inteiro/);
    expect(app2.snapshotFor(a).safety.safeLabels).toEqual(['AUX 7+8', 'AUX 9']);
    expect(app2.snapshotFor(a).safety.safeBuses).toEqual([7, 9]);

    // liberou na tela Configurações (outra conexão da MESMA pessoa): vale também na mixagem
    const config = ctx();
    app2.handle({ type: 'risk.ack', scope: 'bus:1', minutes: 60 }, config);
    app2.handle({ type: 'setSend', bus: 1, key: 'i1', db: -5 }, a);
    const ack = app2.snapshotFor(a).safety.acks;
    expect(ack.map((x) => x.scope)).toEqual(['bus:1']);
    expect(ack[0].until - Date.now()).toBeGreaterThan(59 * 60_000); // 1 hora
    const b: ClientCtx = { user: { ...user('admin', []), id: 2, username: 'outra' }, view: { bus: 7 } };
    expect(() => app2.handle({ type: 'setSend', bus: 1, key: 'i1', db: -5 }, b)).toThrow(/Travas de segurança/); // outra pessoa
    app2.handle({ type: 'risk.release' }, a);
    expect(() => app2.handle({ type: 'setSend', bus: 1, key: 'i1', db: -5 }, a)).toThrow(/Travas de segurança/);
  });

  it('camadas: ganho das entradas e envios para um efeito (só admin/master)', async () => {
    const a = ctx();
    expect(app2.snapshotFor(a).layers.map((l) => l.id)).toEqual(['gain', 'f1', 'f2', 'f3', 'f4']);
    app2.handle({ type: 'view', layer: 'gain' }, a);
    await until(() => (app2.snapshotFor(a).layer?.channels.length ?? 0) > 0);
    const gain = app2.snapshotFor(a).layer!;
    expect(gain.kind).toBe('gain');
    expect(gain.channels.every((c) => c.key.startsWith('i') && typeof c.db === 'number')).toBe(true);
    app2.handle({ type: 'view', layer: 'f2' }, a);
    const fx = app2.snapshotFor(a).layer!;
    expect(fx.kind).toBe('fx');
    expect(fx.ret?.key).toBe('f2');
    app2.handle({ type: 'view', bus: 7 }, a); // voltar para uma saída tira a camada
    expect(app2.snapshotFor(a).layer).toBeUndefined();
    const op: ClientCtx = { user: { ...user('operador', [7]), id: 3, username: 'op' }, view: { bus: 7 } };
    expect(app2.snapshotFor(op).layers).toEqual([]);
    expect(() => app2.handle({ type: 'view', layer: 'gain' }, op)).toThrow(/só o admin/);
  });
});

describe('efeito acompanha a live + tempo de análise (programa inteiro, simulador)', () => {
  const dir3 = mkdtempSync(join(tmpdir(), 'copiloto-fxlink-'));
  let app3: App;
  const adm = (detail?: string): ClientCtx => ({ user: user('admin', []), view: { bus: 7, detail } });
  const fxOf = (key: string, fx: string) => app3.snapshotFor(adm(key)).detail?.fx.find((f) => f.key === fx)?.db;

  beforeAll(async () => {
    const profile = () => ({ store: new StateStore(join(dir3, `e-${Math.random()}.json`)), presets: new PresetStore(join(dir3, `p-${Math.random()}.json`)) });
    app3 = new App(
      { ...loadConfig(), streamAuxes: [7], safeBuses: undefined },
      { kind: 'simulador', ip: 'simulador', create: () => new SimulatorAdapter(), profiles: { mesa: profile(), simulador: profile() }, dataDir: dir3 },
      new SessionLog(join(dir3, 'sessoes'), 'teste'),
      new ConnectionStore(join(dir3, 'conexao.json')),
    );
    await app3.start();
    await until(() => app3.snapshotFor(adm()).connection === 'conectado' && app3.snapshotFor(adm()).bus);
  });

  afterAll(async () => {
    await app3.stop();
    rmSync(dir3, { recursive: true, force: true });
  });

  it('FX2 a −8 dB da live: alinha, acompanha cada mexida e respeita o botão de ignorar', async () => {
    const a = adm();
    expect(app3.snapshotFor(a).fxLink.liveLabel).toBe('AUX 7+8');
    app3.handle({ type: 'setSend', bus: 7, key: 'i1', db: -12 }, a);
    await until(() => app3.snapshotFor(a).bus?.channels.find((c) => c.key === 'i1')?.sendDB === -12);
    app3.handle({ type: 'fxlink.set', fx: 'f2', offset: -8, align: true }, a);
    await until(() => fxOf('i1', 'f2') === -20);
    // o "ACOMP." antigo do FX2 na live foi desligado para não brigar
    expect(app3.snapshotFor(a).bus?.fx.find((f) => f.key === 'f2')?.follow).toBe(false);

    app3.handle({ type: 'setSend', bus: 7, key: 'i1', db: -6 }, a); // sobe na live
    await until(() => fxOf('i1', 'f2') === -14);

    app3.handle({ type: 'fxlink.ignore', key: 'i2', ignored: true }, a);
    const before = fxOf('i2', 'f2');
    app3.handle({ type: 'setSend', bus: 7, key: 'i2', db: -3 }, a);
    await new Promise((r) => setTimeout(r, 300));
    expect(fxOf('i2', 'f2')).toBe(before);
    expect(app3.snapshotFor(a).fxLink.ignore).toEqual(['i2']);
    expect(app3.snapshotFor(a).fxLink.fx.find((f) => f.key === 'f2')?.offset).toBe(-8);

    // bypass: nada vai para a mesa
    app3.handle({ type: 'bypass', on: true }, a);
    app3.handle({ type: 'bypass', on: false }, a);
  });

  it('tempo de análise por saída: 5/10/20/30/60 s', () => {
    const a = adm();
    expect(app3.snapshotFor(a).bus?.averagingSec).toBe(10);
    app3.handle({ type: 'setAveraging', bus: 7, sec: 30 }, a);
    expect(app3.snapshotFor(a).bus?.averagingSec).toBe(30);
    expect(() => app3.handle({ type: 'setAveraging', bus: 7, sec: 7 }, a)).toThrow(/inválido/);
  });

  it('cenas: 6 atalhos por saída que gravam e carregam a mixagem daquele auxiliar', async () => {
    const a = adm();
    const scenes = () => app3.snapshotFor(a).bus!.scenes;
    expect(scenes()).toHaveLength(6);
    expect(scenes().every((x) => x === null)).toBe(true);
    // grava a cena 2 com o VIOLÃO em -10
    app3.handle({ type: 'setSend', bus: 7, key: 'i1', db: -10 }, a);
    await until(() => app3.snapshotFor(a).bus?.channels.find((c) => c.key === 'i1')?.sendDB === -10);
    app3.handle({ type: 'scene.save', bus: 7, slot: 1, name: 'Louvor' }, a);
    const cena = scenes()[1]!;
    expect(cena.name).toBe('Louvor');
    // mexe e carrega a cena: volta para -10 (com fade)
    app3.handle({ type: 'setSend', bus: 7, key: 'i1', db: -25 }, a);
    await until(() => app3.snapshotFor(a).bus?.channels.find((c) => c.key === 'i1')?.sendDB === -25);
    app3.handle({ type: 'preset.load', bus: 7, id: cena.id }, a);
    await until(() => app3.snapshotFor(a).bus?.channels.find((c) => c.key === 'i1')?.sendDB === -10, 8000);
    // regravar mantém o nome e o mesmo preset
    app3.handle({ type: 'scene.save', bus: 7, slot: 1 }, a);
    expect(scenes()[1]).toEqual(cena);
    // trocar o nome depois de gravada: só o nome muda
    app3.handle({ type: 'scene.rename', bus: 7, slot: 1, name: 'Ministração' }, a);
    expect(scenes()[1]).toEqual({ id: cena.id, name: 'Ministração' });
    expect(() => app3.handle({ type: 'scene.rename', bus: 7, slot: 3, name: 'X' }, a)).toThrow(/ainda não foi gravada/);
    expect(() => app3.handle({ type: 'scene.rename', bus: 7, slot: 1, name: '  ' }, a)).toThrow(/Dê um nome/);
    // apagar a cena apaga o preset
    app3.handle({ type: 'scene.clear', bus: 7, slot: 1 }, a);
    expect(scenes()[1]).toBeNull();
    expect(app3.snapshotFor(a).presets.some((x) => x.id === cena.id)).toBe(false);
    expect(() => app3.handle({ type: 'scene.save', bus: 7, slot: 6 }, a)).toThrow(/Cena inválida/);
  });
});
