import { canUseBus, type User } from './auth.js';
import type { AppConfig } from './config.js';
import type { BypassState, ConnectionStore, MixerAccess } from './connection-store.js';
import { ConnectionHealth, type HealthSnapshot, isValidHost } from './health.js';
import { AuxLeveler, type ChannelSnapshot, type Mode, type RescueNotice, type SendAction } from './leveler/aux-leveler.js';
import { FxFollower, type FxSnapshot } from './leveler/fx-follower.js';
import { FX_OFFSETS, type FxOffset, FxLink, type FxSendAction, type LiveSend } from './leveler/fx-link.js';
import { resolve } from 'node:path';
import { type AdvancedSettings, type AnalysisSnapshot, AnalysisEngine, DEFAULT_ADVANCED } from './analysis/engine.js';
import type { EqAdvice } from './analysis/eq-advice.js';
import { isLeadVoiceName, SOURCE_LABEL, type SourceType, TYPE_OFFSET_DB, typeFromName } from './analysis/identify.js';
import type { ChannelRole, Moment } from './analysis/moment.js';
import { type EqState, eqFromRaw, eqParamToRaw, isEqParam } from './mixer/eq.js';
import { type MixerMirror, saveMirror } from './mixer/mirror.js';
import { type AudioSource, detectUsbAudio, UsbAudioCapture, type UsbDetection } from './levels/usb-audio.js';
import { SimulatedAudio } from './mixer/sim-audio.js';
import { SimulatorAdapter, type Scene } from './mixer/simulator.js';
import { ObsClient, type ObsStatus } from './obs.js';
import { BalanceTracker, ChannelStats, computeTips, type Tip, TipHold } from './tips.js';
import type { UpdateStatus, Updater } from './updater.js';
import {
  type BusInfo,
  type ChannelVu,
  type ConnectionState,
  type MixerAdapter,
  type MixerInfo,
  type Unsubscribe,
  type WriteTest,
  MASTER_BUS,
  busLabel,
  primaryBus,
} from './mixer/types.js';
import type { Preset, PresetStore } from './preset-store.js';
import type { SessionLog } from './session-log.js';
import type { PersistedState, StateStore } from './state-store.js';
import { FLOOR_DB, round1 } from './util/db.js';
import { TrafficMeter, healthKeysIn, type TrafficSnapshot } from './traffic.js';
import { INTENSITY_LABEL, type Intensity, isIntensity } from './leveler/intensity.js';

export type SourceKind = 'mesa' | 'simulador';

/** Mesa real e simulador guardam alvos, saídas e presets separados. */
export interface Profile {
  store: StateStore;
  presets: PresetStore;
}

export interface MixerTarget {
  kind: SourceKind;
  /** IP da mesa real (guardado mesmo quando está no simulador) */
  ip: string;
  create: (kind: SourceKind, ip: string) => MixerAdapter;
  profiles: Record<SourceKind, Profile>;
  /** pasta de dados (gravações vão em <dataDir>/gravacoes) */
  dataDir: string;
}

/** O que cada pessoa conectada está olhando (cada uma vê a sua saída). */
export interface ClientView {
  bus?: number;
  /** camada vista no lugar de uma saída: "gain" (ganho das entradas) ou "f1".."f4" (envios para o efeito) */
  layer?: string;
  /** canal aberto no painel do canal */
  detail?: string;
}

/** Janela "Saúde da mesa". */
export interface MixerHealthInfo {
  /** comandos que o Copiloto mandou para a mesa (cada mexida = 1), com o total por tipo */
  writes: TrafficSnapshot & { byKind: { kind: string; label: string; count: number }[] };
  /** mensagens de alteração (SETD) que saíram de fato pela rede para a mesa real (um par estéreo conta 2) */
  sent?: TrafficSnapshot;
  /** dados de saúde que a mesa mandar (temperatura, CPU…); a Ui24R hoje não manda nenhum */
  keys: { key: string; value: string; t: number }[];
}

/** Nome de cada tipo de comando na janela "Saúde da mesa". */
const WRITE_KIND_LABEL: Record<string, string> = {
  setSendDB: 'faders e envios',
  setSendMute: 'mute',
  setFxSendDB: 'envios para efeitos',
  setBusMasterDB: 'master das saídas',
  setGainDB: 'ganho',
  setPhantom: 'phantom 48V',
  setEqRaw: 'equalizador',
  testWrite: 'teste de comando',
};

/** Faders que não são de uma saída: ganho das entradas ou envios para um efeito. */
export interface LayerView {
  id: string;
  kind: 'gain' | 'fx';
  label: string;
  /** pode mexer (admin ou quem tem o master; nos efeitos, canEditFx) */
  allowed: boolean;
  /** pode ligar/desligar o phantom (só admin) */
  phantomAllowed: boolean;
  channels: { key: string; name: string; levelDB?: number; db: number | null; phantom?: boolean }[];
  /** retorno do efeito no master (salão), no canto direito */
  ret?: { key: string; name: string; db: number | null; muted: boolean; allowed: boolean };
}

export interface ClientCtx {
  user: User;
  view: ClientView;
}

export interface EventEntry {
  t: number;
  text: string;
  /** eventos com a mesma chave em sequência são agrupados (ex.: arrastar um fader) */
  mergeKey?: string;
}

export interface BusChoice {
  id: number;
  label: string;
  name: string;
  stereo: boolean;
  mode: Mode;
  /** força do ajuste automático (quando o modo é "automatico") */
  intensity: Intensity;
}

export interface ViewedBus {
  bus: number;
  label: string;
  name: string;
  stereo: boolean;
  mode: Mode;
  outDB?: number;
  /** tempo de análise do ajuste automático desta saída (s) */
  averagingSec: number;
  /** força do ajuste automático: suave, moderado ou agressivo */
  intensity: Intensity;
  /** 6 cenas (atalhos de preset) desta saída; null = vazia */
  scenes: ({ id: string; name: string } | null)[];
  masterDB?: number;
  channels: ChannelSnapshot[];
  fx: FxSnapshot[];
  /** tipo de som de cada canal (voz, bumbo…): cor da etiqueta na tela */
  types: Record<string, SourceType>;
}

/** Painel do canal: todos os volumes daquele canal. */
export interface ChannelDetail {
  key: string;
  name: string;
  /** fader do canal no master (som do salão) */
  master: { db: number | null; allowed: boolean };
  /** envio do canal para a saída que a pessoa está vendo (se for um aux) */
  busSend?: { bus: number; label: string; db: number | null };
  fx: { key: string; name: string; db: number | null; inRoom: boolean; allowed: boolean }[];
  /** outros auxes liberados para a pessoa */
  otherAuxes: { bus: number; label: string; name: string; db: number | null }[];
  levelDB?: number;
  enabled: boolean;
  targetDB?: number;
  status: string;
  /** pré-amplificador (só entradas): ganho -6..57 dB e phantom 48V */
  preamp?: { gainDB: number; phantom: boolean; gainAllowed: boolean; phantomAllowed: boolean };
  /** espectro em bandas de 1/3 de oitava (só no modo Áudio USB) */
  rta?: number[];
  /** envio mutado na saída que a pessoa está vendo */
  muted: boolean;
  /** que som é o canal: pelo áudio (modo USB) ou pelo nome */
  identified?: ChannelIdentity;
  /** marcado na tela: true = é voz, false = não é voz, undefined = automático (nome/áudio) */
  voiceMark?: boolean;
  /** pode marcar se é voz (quem tem a live, o master ou admin) */
  voiceAllowed: boolean;
  /** equalizador do canal (só entradas). Valores convertidos da escala 0..1 da mesa (aproximados). */
  eq?: EqState & { allowed: boolean };
  /** sugestões de EQ pelo espectro médio (modo Áudio USB) */
  eqAdvice?: EqAdvice[];
}

export interface ChannelIdentity {
  type: SourceType;
  label: string;
  confidence: number;
  by: 'audio' | 'nome' | 'marcado';
}

export interface FxLinkInfo {
  /** saída da live (referência) */
  liveBus?: number;
  liveLabel?: string;
  /** pode mudar as diferenças (mexe no envio para os efeitos: salão e live) */
  allowed: boolean;
  fx: { key: string; name: string; inRoom: boolean; offset: FxOffset | null; ref: number | null; refLabel: string }[];
  ignore: string[];
  offsets: readonly number[];
  /** saídas que podem servir de referência (master + auxes; matrizes ficam de fora) */
  refs: { bus: number; label: string }[];
}

/** Recursos avançados (modo Áudio USB): configuração visível no painel (sem a senha do OBS). */
export interface AdvancedInfo {
  active: boolean;
  settings: Omit<AdvancedSettings, 'obs'> & { obs: Omit<AdvancedSettings['obs'], 'password'> & { hasPassword: boolean } };
  analysis?: AnalysisSnapshot;
  obs: ObsStatus;
  channels: { key: string; name: string }[];
  /** presets de cada saída que a pessoa pode usar (para a troca automática fala × música) */
  presetsByBus: { bus: number; label: string; presets: { id: string; name: string }[] }[];
}

/**
 * Situação da senha da mesa:
 * - confere: a senha cadastrada é a mesma que a mesa informa
 * - nao-confere: a mesa informa outra senha
 * - nao-informado: a mesa não mostra a senha pela conexão de controle (normal em alguns firmwares)
 * - mesa-tem-senha: a mesa informa uma senha, mas a opção "a mesa tem senha" está desligada
 */
export type AccessCheck = 'confere' | 'nao-confere' | 'nao-informado' | 'mesa-tem-senha';

export interface AccessInfo {
  enabled: boolean;
  hasPassword: boolean;
  check?: AccessCheck;
  writeTest?: WriteTest & { at: number };
  writeTesting: boolean;
}

export interface LevelSourceInfo {
  kind: 'vu' | 'usb';
  device?: string;
  channels: number;
  usbState?: string;
  usbError?: string;
  usbAgeMs?: number;
  detection?: UsbDetection;
}

export interface AppSnapshot {
  connection: ConnectionState;
  connectionDetail?: string;
  mixer?: MixerInfo;
  source: { kind: SourceKind; ip: string };
  user: { username: string; role: string };
  deadbandDB: number;
  buses: BusChoice[];
  bus?: ViewedBus;
  /** camada vista no lugar da saída (ganho ou envios para um efeito) */
  layer?: LayerView;
  /** camadas que esta pessoa pode ver (ganho e FX1..FX4: admin ou quem tem o master) */
  layers: { id: string; label: string }[];
  detail?: ChannelDetail;
  presets: { id: string; name: string; savedAt: number }[];
  activePresetId?: string;
  events: EventEntry[];
  sim?: { scene: Scene; offsets: Record<string, number> };
  health: HealthSnapshot;
  levelSource: LevelSourceInfo;
  /** acesso pela rede (celulares/tablets): ligado quando o painel escuta a rede local */
  web: { lan: boolean; port: number };
  /** senha da mesa (Settings › Access) e teste de comando; a senha em si nunca vai para a tela */
  access: AccessInfo;
  /** saídas já testadas (sem aviso) e o que esta pessoa liberou com risco */
  safety: { safeBuses: number[] | null; safeLabels: string[]; acks: { scope: string; until: number }[] };
  /** "efeito acompanha a live" (envio de cada canal para o FX segue o envio para a live) */
  fxLink: FxLinkInfo;
  /** versão nova no GitHub (aviso no topo; atualizar é só do admin) */
  update?: UpdateStatus & { allowed: boolean };
  /** janela "Saúde da mesa": quanto o Copiloto manda para a mesa e o que a mesa informa */
  mixerHealth: MixerHealthInfo;
  /** botão de pânico: ligado = o Copiloto não manda nada para a mesa, só monitora */
  bypass: BypassState & { blocked: number; allowLabels: string[] };
  tips: Tip[];
  advanced: AdvancedInfo;
  /** canais com phantom 48V ligado (etiqueta na faixa) */
  phantom: string[];
}

/** dB vindo do painel: null representa -∞ (JSON não tem -Infinity). */
type WireDB = number | null;

export type Command =
  | { type: 'view'; bus?: number; layer?: string | null; detail?: string | null }
  | { type: 'setMode'; bus: number; mode: Mode; intensity?: Intensity }
  | { type: 'capture'; bus: number }
  | { type: 'restore'; bus: number }
  | { type: 'setEnabled'; bus: number; key: string; enabled: boolean }
  | { type: 'nudgeTarget'; bus: number; key: string; delta: number }
  | { type: 'clearTarget'; bus: number; key: string }
  | { type: 'setSend'; bus: number; key: string; db: WireDB }
  | { type: 'setBusMaster'; bus: number; db: WireDB }
  | { type: 'setFxSend'; fx: string; key: string; db: WireDB }
  | { type: 'setFxFollow'; bus: number; key: string; follow: boolean }
  | { type: 'setMute'; bus: number; key: string; muted: boolean }
  | { type: 'setEq'; key: string; param: string; value: number }
  | { type: 'eq.apply'; key: string; adviceId: string }
  | { type: 'suggestTargets'; bus: number }
  | { type: 'preset.save'; bus: number; name: string; id?: string }
  | { type: 'preset.load'; bus: number; id: string }
  | { type: 'preset.delete'; id: string }
  | { type: 'scene.save'; bus: number; slot: number; name?: string }
  | { type: 'scene.clear'; bus: number; slot: number }
  | { type: 'scene.rename'; bus: number; slot: number; name: string }
  | { type: 'sim.scene'; scene: Scene }
  | { type: 'sim.source'; key: string; delta: number }
  | { type: 'sim.reset' }
  | { type: 'conn.test'; ip: string }
  | { type: 'conn.setIp'; ip: string }
  | { type: 'conn.useSim' }
  | { type: 'conn.reconnect' }
  | { type: 'conn.access'; enabled: boolean; password?: string | null }
  | { type: 'conn.writeTest' }
  | { type: 'bypass'; on: boolean }
  | { type: 'bypass.allow'; bus: number | null }
  | { type: 'risk.ack'; scope: string; minutes?: number }
  | { type: 'fxlink.set'; fx: string; offset: FxOffset | null; align?: boolean }
  | { type: 'fxlink.ignore'; key: string; ignored: boolean }
  | { type: 'fxlink.ref'; fx: string; bus: number; align?: boolean }
  | { type: 'channel.voice'; key: string; voice: boolean | null }
  | { type: 'setAveraging'; bus: number; sec: number }
  | { type: 'update.check' }
  | { type: 'update.apply' }
  | { type: 'risk.release'; scope?: string }
  | { type: 'level.detect' }
  | { type: 'level.useVu' }
  | { type: 'level.useUsb'; device: string; channels: number }
  | { type: 'setGain'; key: string; db: number }
  | { type: 'setPhantom'; key: string; on: boolean }
  | { type: 'adv.set'; patch: Partial<AdvancedSettings> }
  | { type: 'adv.role'; key: string; role: ChannelRole }
  | { type: 'adv.auto'; bus: number; enabled: boolean; fala?: string | null; musica?: string | null }
  | { type: 'rec.start' }
  | { type: 'rec.stop' }
  | { type: 'loud.reset' }
  | { type: 'obs.filter'; filter: string; enabled: boolean }
  | { type: 'obs.refresh' }
  | { type: 'sim.inject'; key: string; kind: 'microfonia' | 'zumbido' }
  | { type: 'sim.clearInject'; key?: string };

/** Erro de comando: vira mensagem para quem pediu. */
export class CommandError extends Error {}

interface BusController {
  bus: number;
  leveler: AuxLeveler;
  follower: FxFollower;
  unsubs: Unsubscribe[];
  masterDB?: number;
  mode: Mode;
}

interface Fade {
  bus: number;
  key: string;
  fromDB: number;
  toDB: number;
  start: number;
  durationMs: number;
}

const MAX_EVENTS = 80;
const EVENT_MERGE_MS = 4000;
const LEVEL_LOG_EVERY_MS = 2000;
const CONNECT_TIMEOUT_MS = 10000;
const RETRY_MS = 5000;
const FADE_STEP_MS = 100;
const ACTOR_MEMORY_MS = 3000;
const USB_STALE_MS = 500;
/** Retorno de efeito acima disso no master = o efeito toca no salão. */
const IN_ROOM_THRESHOLD_DB = -60;
const MODES: Mode[] = ['desligado', 'observar', 'automatico'];

/** Liga a mesa (real ou simulada), os niveladores de TODAS as saídas, efeitos, presets, permissões e o log. */
export class App {
  private readonly controllers = new Map<number, BusController>();
  private persisted: PersistedState = { auxes: {} };
  private connection: ConnectionState = 'conectando';
  private connectionDetail?: string;
  private mixer?: MixerInfo;
  private readonly events: EventEntry[] = [];
  private readonly fades = new Map<string, Fade>();
  /** `${fxKey}:${channelKey}` -> dB */
  private readonly fxSends = new Map<string, number>();
  private readonly fxInRoom = new Map<string, boolean>();
  /** quem mexeu num fader pelo painel há pouco (para o log dizer quem foi) */
  private readonly actors = new Map<string, { name: string; t: number }>();
  private outLevels = new Map<number, number>();
  private wired = false;
  private dirty = false;
  private lastLevelLog = 0;
  /** últimos envios para os efeitos gravados no registro (só grava de novo quando mudam) */
  private lastFxSendsLog = '';
  private timers: NodeJS.Timeout[] = [];
  private stopped = false;
  private adapter: MixerAdapter;
  private kind: SourceKind;
  private ip: string;
  private store: StateStore;
  private presets: PresetStore;
  /** muda a cada troca de mesa; laços de conexão antigos param sozinhos */
  private generation = 0;
  private readonly health: ConnectionHealth;
  private levelSource: { kind: 'vu' | 'usb'; device?: string; channels: number } = { kind: 'vu', channels: 24 };
  private usbCapture?: AudioSource;
  private usbLevels?: number[];
  private usbDetection?: UsbDetection;
  /** ganho/phantom de cada entrada */
  private readonly preamps = new Map<string, { gainDB: number; phantom: boolean }>();
  /** "efeito acompanha a live" e o último envio de cada canal para a live */
  private fxLink = new FxLink();
  /** atualização pelo GitHub (main.ts liga) e o que fazer depois de atualizar (reiniciar) */
  private updater?: Updater;
  onRestart?: () => void;
  /** último fader de cada canal em cada saída (bus → canal → envio): referência do "efeito acompanha" */
  private readonly busSends = new Map<number, Map<string, LiveSend>>();
  /** liberações de risco por pessoa (nome de usuário): escopo ("bus:N" ou "canal") → até quando (ms) */
  private readonly riskAcks = new Map<string, Record<string, number>>();
  /** saúde da mesa: comandos do Copiloto (chamadas), mensagens SETD enviadas (mesa real) e dados de saúde que a mesa mandar */
  private readonly writeMeter = new TrafficMeter();
  private readonly writeKinds = new Map<string, number>();
  private readonly sentMeter = new TrafficMeter();
  private readonly healthKeys = new Map<string, { value: string; t: number }>();
  /** EQ de cada entrada, como a mesa guarda (0..1) */
  private readonly eqRaw = new Map<string, Record<string, number>>();
  /** senha da mesa (só para conferência) e último teste de comando */
  private access: MixerAccess;
  private writeTest?: WriteTest & { at: number };
  private writeTesting = false;
  /** botão de pânico (ver BypassState) e quantos envios foram barrados desde que ligou */
  private bypass: BypassState;
  private blockedWrites = 0;
  /** histórico curto do nível de cada canal, para as dicas */
  private readonly stats = new Map<string, ChannelStats>();
  private advanced: AdvancedSettings = structuredClone(DEFAULT_ADVANCED);
  private engine?: AnalysisEngine;
  private loudCapture?: UsbAudioCapture;
  private readonly obs = new ObsClient();

  constructor(
    private readonly cfg: AppConfig,
    private readonly target: MixerTarget,
    private readonly log: SessionLog,
    private readonly connStore: ConnectionStore,
  ) {
    this.kind = target.kind;
    this.ip = target.ip;
    this.store = target.profiles[this.kind].store;
    this.presets = target.profiles[this.kind].presets;
    this.health = new ConnectionHealth({ kind: this.kind, ip: this.ip });
    this.adapter = this.attach(target.create(this.kind, this.ip));
    this.access = connStore.loadAccess();
    this.bypass = connStore.loadBypass();
  }

  // ---------- ciclo de vida e conexão ----------

  /**
   * Trava de segurança do bypass, na própria conexão com a mesa: com o bypass ligado, qualquer
   * escrita (envio, mute, EQ, ganho, phantom, master, teste de comando) é descartada aqui,
   * mesmo que algum caminho do programa tente mandar.
   */
  private guard(adapter: MixerAdapter): MixerAdapter {
    return new Proxy(adapter, {
      get: (target, prop) => {
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== 'function') return value;
        const fn = value as (...args: unknown[]) => unknown;
        if (typeof prop === 'string' && MIXER_WRITES.has(prop)) {
          return (...args: unknown[]) => {
            // exceção do bypass: só envios/mute/master de um aux liberado (nunca EQ, ganho, phantom, FX ou o salão)
            const busScoped = prop === 'setSendDB' || prop === 'setSendMute' || prop === 'setBusMasterDB';
            if (!this.bypass.on || (busScoped && this.bypassAllows(args[0] as number))) {
              this.countWrite(prop);
              return fn.apply(target, args);
            }
            this.blockedWrites++;
            return prop === 'testWrite' ? Promise.resolve({ detail: 'bypass ligado: nada é enviado para a mesa' }) : undefined;
          };
        }
        return fn.bind(target);
      },
    });
  }

  /** Com o bypass ligado, esta saída está na exceção (o Copiloto pode mexer nos envios dela)? */
  private bypassAllows(bus: number): boolean {
    if (!this.bypass.on) return true;
    return bus !== MASTER_BUS && (this.bypass.allow ?? []).includes(bus);
  }

  private attach(raw: MixerAdapter): MixerAdapter {
    const adapter = this.guard(raw);
    raw.onStatus((state, detail) => {
      if (adapter !== this.adapter) return; // adaptador antigo (mesa trocada)
      if (state !== this.connection) this.event(`Mesa: ${state}${detail ? ` (${detail})` : ''}`);
      this.connection = state;
      this.connectionDetail = detail;
      this.health.onState(state, detail);
    });
    raw.onRawMessage(() => {
      if (adapter === this.adapter) this.health.onMessage();
    });
    this.healthKeys.clear();
    raw.onTraffic?.((dir, msg) => {
      if (adapter !== this.adapter) return;
      const now = Date.now();
      if (dir === 'out') {
        const sets = msg.match(/SET[DS]\^/g)?.length ?? 0;
        if (sets) this.sentMeter.add(now, sets);
      } else {
        for (const [key, value] of healthKeysIn(msg)) this.healthKeys.set(key, { value, t: now });
      }
    });
    return adapter;
  }

  /** Comando do Copiloto que chegou à mesa (não conta o que o bypass barrou). */
  private countWrite(kind: string): void {
    this.writeMeter.add(Date.now());
    this.writeKinds.set(kind, (this.writeKinds.get(kind) ?? 0) + 1);
  }

  private mixerHealthInfo(now: number): MixerHealthInfo {
    const total = (k: string) => this.writeKinds.get(k) ?? 0;
    return {
      writes: {
        ...this.writeMeter.snapshot(now),
        byKind: Object.entries(WRITE_KIND_LABEL)
          .map(([kind, label]) => ({ kind, label, count: total(kind) }))
          .filter((k) => k.count > 0),
      },
      sent: this.kind === 'mesa' ? this.sentMeter.snapshot(now) : undefined,
      keys: [...this.healthKeys].map(([key, v]) => ({ key, value: v.value, t: v.t })),
    };
  }

  async start(): Promise<void> {
    this.log.write('inicio', { leveler: this.cfg.leveler });
    this.timers.push(setInterval(() => this.tick(), this.cfg.leveler.tickMs));
    this.timers.push(setInterval(() => this.runFades(), FADE_STEP_MS));
    this.timers.push(setInterval(() => this.persistIfDirty(), 5000));
    this.health.start();
    void this.connectLoop(this.generation);
  }

  /** Mesa real ou simulador (o atalho do Windows pergunta pelo /api/ping). */
  get sourceKind(): SourceKind {
    return this.kind;
  }

  setUpdater(updater: Updater): void {
    this.updater = updater;
  }

  /** Desligamento pelo painel: avisa no log de eventos e no log do culto. */
  announceShutdown(who: string): void {
    this.event(`⏻ ${who}: desligou o Copiloto pelo painel (os envios da mesa ficam como estão)`);
    this.log.write('desligar', { quem: who });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.timers.forEach(clearInterval);
    this.health.stop();
    this.stopAdvanced();
    this.usbCapture?.stop();
    this.persistIfDirty();
    this.log.write('fim', {});
    await safeDisconnect(this.adapter);
    await this.log.close();
  }

  private async connectLoop(gen: number): Promise<void> {
    while (!this.stopped && gen === this.generation) {
      try {
        this.setConnection('conectando');
        const info = await withTimeout(this.adapter.connect(), CONNECT_TIMEOUT_MS);
        if (gen !== this.generation) return;
        this.mixer = info;
        this.setConnection('conectado');
        this.event(`Conectado: ${info.model} em ${info.address} (firmware ${info.firmware})`);
        this.log.write('mesa', { ...info });
        this.wire();
        if (this.kind === 'mesa') this.scheduleMirror(gen);
        // mesa real: confere logo de cara se ela aceita comandos (mudança inaudível, ver WriteTest)
        // (com o bypass ligado nem o teste é feito: nada vai para a mesa)
        if (this.kind === 'mesa' && !this.bypass.on) {
          setTimeout(() => gen === this.generation && !this.bypass.on && void this.runWriteTest('ao conectar'), 3000);
        }
        return;
      } catch (err) {
        if (gen !== this.generation) return;
        const detail = err instanceof Error ? err.message : String(err);
        this.setConnection('erro', detail);
        this.event(`Não consegui conectar na mesa real em ${this.ip} (${detail}). Tentando de novo em 5 s…`);
        await safeDisconnect(this.adapter);
        await sleep(RETRY_MS);
      }
    }
  }

  private setConnection(state: ConnectionState, detail?: string): void {
    this.connection = state;
    this.connectionDetail = detail;
    this.health.onState(state, detail);
  }

  /** Troca de mesa (outro IP, ou mesa real ↔ simulador): desliga tudo da antiga e conecta na nova. */
  private async switchMixer(kind: SourceKind, ip: string): Promise<void> {
    this.persistIfDirty();
    this.generation++;
    for (const c of this.controllers.values()) c.unsubs.forEach((u) => u());
    this.controllers.clear();
    this.fades.clear();
    this.fxSends.clear();
    this.fxInRoom.clear();
    this.preamps.clear();
    this.eqRaw.clear();
    this.writeTest = undefined;
    this.stats.clear();
    this.stopAdvanced();
    this.usbCapture?.stop();
    this.usbCapture = undefined;
    this.usbLevels = undefined;
    this.levelSource = { kind: 'vu', channels: this.levelSource.channels };
    this.outLevels = new Map();
    this.wired = false;
    this.mixer = undefined;
    const old = this.adapter;
    this.kind = kind;
    this.ip = ip;
    this.store = this.target.profiles[kind].store;
    this.presets = this.target.profiles[kind].presets;
    this.adapter = this.attach(this.target.create(kind, ip));
    this.health.setTarget({ kind, ip });
    this.log.write('fonte', { kind, ip });
    void this.connectLoop(this.generation);
    // Desligar uma conexão que está tentando reconectar pode nunca terminar: não esperamos por ela.
    await safeDisconnect(old);
  }

  /** Assinaturas globais e um controlador para CADA saída (master + auxes). */
  private wire(): void {
    if (this.wired) return;
    this.wired = true;
    this.persisted = this.store.load();
    this.fxLink = new FxLink(this.persisted.fxLink);
    this.fxLink.setDefaultRef(this.liveBus());
    this.busSends.clear();
    const channels = this.adapter.listChannels();

    for (const fx of this.adapter.listFxReturns()) {
      for (const ch of channels) {
        this.adapter.watchFxSend(fx.number, ch.key, (db) => {
          this.fxSends.set(`${fx.key}:${ch.key}`, db);
          for (const c of this.controllers.values()) c.follower.onFxSend(fx.key, ch.key, db);
          this.fxLink.onFxSend(fx.key, ch.key, db, this.sendsOf(this.fxLink.ref(fx.key)).get(ch.key), Date.now());
        });
      }
      this.adapter.watchSend(MASTER_BUS, fx.key, (info) =>
        this.fxInRoom.set(fx.key, !info.muted && Number.isFinite(info.db) && info.db > IN_ROOM_THRESHOLD_DB),
      );
    }

    for (const ch of channels) {
      if (ch.kind !== 'i') continue;
      this.adapter.watchPreamp(ch.key, (p) => this.preamps.set(ch.key, p));
      // só mostra o EQ quando a mesa informou os valores (senão a tela mostraria um EQ inventado)
      this.adapter.watchEq(ch.key, (raw) => (Object.keys(raw).length ? this.eqRaw.set(ch.key, raw) : this.eqRaw.delete(ch.key)));
    }
    this.advanced = mergeAdvanced(this.persisted.advanced);

    const adapter = this.adapter;
    adapter.onChannelName((key, name) => {
      if (adapter !== this.adapter) return;
      for (const c of this.controllers.values()) {
        c.leveler.setName(key, name);
        c.follower.setName(key, name);
      }
      this.engine?.setNames(this.inputNames());
    });

    adapter.onVu((frame) => {
      if (adapter !== this.adapter) return;
      this.health.onVu();
      this.outLevels = frame.busOut;
      const channelsVu = this.levelsFromSource(frame.channels);
      for (const [key, vu] of channelsVu) {
        if (key.startsWith('f')) continue;
        let st = this.stats.get(key);
        if (!st) this.stats.set(key, (st = new ChannelStats()));
        st.push(vu.pre, frame.t);
      }
      for (const c of this.controllers.values()) {
        for (const [key, vu] of channelsVu) {
          if (key.startsWith('f')) c.follower.onVu(key, vu.post);
          else c.leveler.onVu(key, vu, frame.t);
        }
        c.leveler.outDB = frame.busOut.get(c.bus);
      }
    });

    for (const bus of this.allBuses()) this.addController(bus.id);

    const saved = this.persisted.levelSource;
    if (saved?.kind === 'usb' && (saved.device || this.kind === 'simulador')) {
      this.startUsb(saved.device ?? 'USB simulado', saved.channels ?? 24, false);
    }
  }

  private inputNames(): string[] {
    return this.adapter
      .listChannels()
      .filter((c) => c.kind === 'i')
      .map((c) => this.controllers.get(MASTER_BUS)?.leveler.channelName(c.key) ?? c.name);
  }

  /** Saídas controláveis: master + auxes (par estéreo conta uma vez; matriz fica de fora). */
  private allBuses(): BusInfo[] {
    return this.adapter.listBuses().filter((b) => !b.isMatrix && primaryBus(b) === b.id);
  }

  private addController(bus: number): void {
    let mode =
      this.persisted.modes?.[String(bus)] ?? (this.inList(this.cfg.streamAuxes, bus) ? this.cfg.initialMode : 'desligado');
    // a tela não tem mais "Só sugerir" (o usuário pediu Desligado / Suave / Moderado / Agressivo):
    // quem estava nele volta como Desligado
    if (mode === 'observar') mode = 'desligado';
    // saída ainda não testada nunca começa corrigindo sozinha (precisa liberar com aviso de risco)
    if (mode === 'automatico' && !this.isSafeBus(bus)) {
      mode = 'desligado';
      this.event(`⚠ ${this.labelOf(bus)} estava corrigindo sozinha mas não está entre as saídas testadas: voltou para "Desligado"`);
    }
    const leveler = new AuxLeveler(bus, this.cfg.leveler);
    const follower = new FxFollower(bus, this.cfg.leveler);
    const intensity = this.persisted.intensity?.[String(bus)];
    if (isIntensity(intensity)) leveler.setIntensity(intensity);
    leveler.setMode(mode);
    follower.setMode(mode);
    const c: BusController = { bus, leveler, follower, unsubs: [], mode };
    this.controllers.set(bus, c);

    const saved = this.persisted.auxes[String(bus)] ?? {};

    for (const ch of this.adapter.listChannels()) {
      leveler.ensureChannel(ch.key, ch.name, saved[ch.key]);
      c.unsubs.push(
        this.adapter.watchSend(bus, ch.key, (info) => {
          const change = leveler.onSend(ch.key, info, Date.now());
          if (change) this.operatorMoved(bus, ch.key, leveler.channelName(ch.key), change);
          this.onBusSend(bus, ch.key, info);
        }),
      );
    }
    for (const fx of this.adapter.listFxReturns()) {
      // o retorno do efeito em cada saída não se mexe sozinho (o usuário pediu: o "efeito acompanha"
      // é só o envio canal → efeito); o antigo "ACOMP." fica sempre desligado
      follower.ensureReturn(fx.key, fx.name, false);
      for (const ch of this.adapter.listChannels()) {
        const db = this.fxSends.get(`${fx.key}:${ch.key}`);
        if (db !== undefined) follower.onFxSend(fx.key, ch.key, db);
      }
      c.unsubs.push(
        this.adapter.watchSend(bus, fx.key, (info) => {
          const change = follower.onSend(fx.key, info, Date.now());
          if (change) this.operatorMoved(bus, fx.key, fx.name, change);
        }),
      );
    }
    c.unsubs.push(this.adapter.watchBusMaster(bus, (db) => (c.masterDB = db)));
    const avg = this.persisted.averaging?.[String(bus)];
    if (avg) leveler.setAveragingSec(avg);
    // efeito que acompanha a live: o "ACOMP." antigo (retorno do efeito) fica desligado na live
    if (bus === this.liveBus()) for (const fx of this.adapter.listFxReturns()) if (this.fxLink.offset(fx.key) !== undefined) follower.setFollow(fx.key, false);
  }

  /** Saída da live (referência do "efeito acompanha"): a primeira de streamAuxes. */
  private liveBus(): number | undefined {
    return this.allBuses().find((b) => b.id !== MASTER_BUS && this.inList(this.cfg.streamAuxes, b.id))?.id;
  }

  /** Faders dos canais numa saída (no master: o fader do canal). */
  private sendsOf(bus: number | undefined): Map<string, LiveSend> {
    if (bus === undefined) return new Map();
    let m = this.busSends.get(bus);
    if (!m) this.busSends.set(bus, (m = new Map()));
    return m;
  }

  /** O fader de um canal numa saída mudou (mesa, painel ou ajuste automático): os efeitos que copiam essa saída acompanham. */
  private onBusSend(bus: number, key: string, info: { db: number; muted: boolean }): void {
    const sends = this.sendsOf(bus);
    const prev = sends.get(key);
    const now: LiveSend = { db: info.db, muted: info.muted };
    sends.set(key, now);
    // a 1ª leitura (ao conectar) só registra; e repetições do mesmo valor não contam
    if (!prev || (prev.muted === now.muted && (prev.db === now.db || Math.abs(prev.db - now.db) < 0.05))) return;
    if (!this.fxLink.active()) return;
    this.applyFx(this.fxLink.onSend(bus, key, now, this.fxSends, Date.now()));
  }

  /** Nome curto da saída de referência ("a live", "o master", "o AUX 1"). */
  private refLabel(bus: number | undefined): string {
    if (bus === undefined || bus === this.liveBus()) return 'a live';
    return bus === MASTER_BUS ? 'o master' : `o ${this.labelOf(bus)}`;
  }

  /** "da live", "do master", "do AUX 1". */
  private refFrom(bus: number | undefined): string {
    return this.refLabel(bus).replace(/^a /, 'da ').replace(/^o /, 'do ');
  }

  private applyFx(actions: FxSendAction[]): void {
    for (const a of actions) {
      this.adapter.setFxSendDB(Number(a.fx.slice(1)), a.key, a.db);
      const ref = this.fxLink.ref(a.fx);
      const refDb = this.sendsOf(ref).get(a.key)?.db;
      this.log.write('efeito-acompanha', {
        fx: a.fx,
        key: a.key,
        db: Number.isFinite(a.db) ? a.db : null,
        ref: ref ?? null,
        refDb: refDb !== undefined && Number.isFinite(refDb) ? refDb : null,
      });
      const fxName = this.adapter.listFxReturns().find((f) => f.key === a.fx)?.name ?? a.fx.toUpperCase();
      this.event(`FX acompanha ${this.refLabel(ref)}: ${this.channelName(a.key)} → FX${a.fx.slice(1)} (${fxName}) ${fmt(a.db)} dB`, `fxlink:${a.fx}:${a.key}`);
    }
  }

  private fxLinkInfo(user: User): FxLinkInfo {
    const live = this.liveBus();
    return {
      liveBus: live,
      liveLabel: live === undefined ? undefined : this.labelOf(live),
      allowed: this.adapter.listFxReturns().every((fx) => this.canEditFx(user, fx.key)),
      fx: this.adapter.listFxReturns().map((fx) => ({
        key: fx.key,
        name: fx.name,
        inRoom: this.fxInRoom.get(fx.key) ?? false,
        offset: this.fxLink.offset(fx.key) ?? null,
        ref: this.fxLink.ref(fx.key) ?? null,
        refLabel: this.refLabel(this.fxLink.ref(fx.key)),
      })),
      ignore: this.fxLink.export().ignore,
      offsets: FX_OFFSETS,
      refs: this.allBuses().map((b) => ({
        bus: b.id,
        label: b.id === MASTER_BUS ? 'MASTER · salão' : `${busLabel(b, b.id)} · ${this.adapter.busName(b.id)}`,
      })),
    };
  }

  private labelOf(bus: number): string {
    return busLabel(this.adapter.listBuses().find((b) => b.id === bus), bus);
  }

  // ---------- fonte de nível: VU (rede) ou áudio USB (físico) ----------

  /** Com a fonte USB ativa e recente, o nível das entradas vem do áudio USB; o resto continua do VU. */
  private levelsFromSource(vu: Map<string, ChannelVu>): Map<string, ChannelVu> {
    const usb = this.usbLevels;
    const fresh = usb && this.usbCapture?.lastLevelsAt !== undefined && Date.now() - this.usbCapture.lastLevelsAt < USB_STALE_MS;
    if (this.levelSource.kind !== 'usb' || !fresh) return vu;
    const out = new Map(vu);
    const master = this.controllers.get(MASTER_BUS);
    const masterSends = new Map(master?.leveler.snapshot(Date.now()).map((s) => [s.key, s.sendDB]) ?? []);
    usb.forEach((db, idx) => {
      const key = `i${idx + 1}`;
      const fader = masterSends.get(key);
      const postFader = fader === undefined ? FLOOR_DB : Math.max(FLOOR_DB, Math.min(0, db + fader));
      out.set(key, { pre: db, post: db, postFader });
    });
    return out;
  }

  private startUsb(device: string, channels: number, announce = true): void {
    this.usbCapture?.stop();
    this.stopAdvanced();
    this.usbLevels = undefined;
    this.levelSource = { kind: 'usb', device, channels };
    const engine = new AnalysisEngine(this.advanced, channels);
    engine.setNames(this.inputNames());
    engine.onMomentChange = (m) => this.onMoment(m);
    this.engine = engine;
    const onLevels = (levels: number[]) => (this.usbLevels = levels);
    const onBlock = (block: Buffer, ch: number) => this.engine?.feed(block, ch);
    const sim = this.sim();
    this.usbCapture = sim ? new SimulatedAudio(sim, channels, onLevels, onBlock) : new UsbAudioCapture({ device, channels }, onLevels, onBlock);
    this.usbCapture.start();
    this.startAdvancedExtras();
    if (announce) {
      this.event(
        sim
          ? `Nível pelo ÁUDIO USB SIMULADO (${channels} canais): recursos avançados ligados.`
          : `Nível pelo ÁUDIO USB: "${device}" (${channels} canais). Controle continua pela rede. Recursos avançados ligados.`,
      );
    }
    this.persisted.levelSource = { kind: 'usb', device: sim ? undefined : device, channels };
    this.dirty = true;
  }

  private useVu(): void {
    this.stopAdvanced();
    this.usbCapture?.stop();
    this.usbCapture = undefined;
    this.usbLevels = undefined;
    this.levelSource = { kind: 'vu', channels: this.levelSource.channels };
    this.persisted.levelSource = { kind: 'vu' };
    this.dirty = true;
    this.event('Nível pelo VU da mesa (rede). Recursos avançados (USB) desligados.');
  }

  /** Loudness por dispositivo separado e OBS: só existem no modo Áudio USB. */
  private startAdvancedExtras(): void {
    this.loudCapture?.stop();
    this.loudCapture = undefined;
    const l = this.advanced.loudness;
    if (this.engine && l.enabled && l.source === 'device' && l.device && !this.sim()) {
      this.loudCapture = new UsbAudioCapture({ device: l.device, channels: 2 }, () => undefined, (b, ch) =>
        this.engine?.feedLoudnessDevice(b, ch),
      );
      this.loudCapture.start();
    }
    if (this.engine && this.advanced.obs.enabled) this.obs.start(this.advanced.obs);
    else this.obs.stop();
  }

  private stopAdvanced(): void {
    const rec = this.engine?.stopRecording();
    if (rec) this.event(`Gravação encerrada: ${rec.dir}`);
    this.engine?.stop();
    this.engine = undefined;
    this.loudCapture?.stop();
    this.loudCapture = undefined;
    this.obs.stop();
  }

  /** Mudou o momento (fala/música): troca o preset das saídas que pediram isso. */
  private onMoment(m: Moment): void {
    const label = m === 'fala' ? 'FALA (pregação/avisos)' : 'MÚSICA (louvor)';
    this.event(`Momento detectado: ${label}`);
    this.log.write('momento', { momento: m });
    if (m === 'silencio') return;
    for (const [busKey, cfg] of Object.entries(this.advanced.moment.auto)) {
      const presetId = cfg[m];
      const c = this.controllers.get(Number(busKey));
      if (!cfg.enabled || !presetId || !c) continue;
      try {
        this.loadPreset(c, presetId, 'automático (fala × música)');
      } catch (err) {
        this.event(`Troca automática em ${this.labelOf(c.bus)} falhou: ${err instanceof Error ? err.message : err}`);
      }
    }
  }

  // ---------- ciclo de controle ----------

  private operatorMoved(bus: number, key: string, name: string, change: { fromDB: number; toDB: number }): void {
    this.dirty = true;
    this.fades.delete(`${bus}:${key}`); // o operador manda: cancela fade em andamento
    const actor = this.actors.get(`${bus}:${key}`);
    const who = actor && Date.now() - actor.t < ACTOR_MEMORY_MS ? actor.name : 'Na mesa';
    this.event(`${who}: ${name} → ${this.labelOf(bus)} ${fmt(change.toDB)} dB`, `op:${bus}:${key}`);
    this.log.write('operador', { bus, key, quem: who, ...change });
  }

  /** dicas de equilíbrio: média longa por canal e só depois de 20 s persistente */
  private readonly balance = new BalanceTracker();
  private readonly tipHold = new TipHold();

  private tick(): void {
    if (!this.wired) return;
    const now = Date.now();
    // voz sumida: só na live (nos fones dos músicos a pessoa pode querer uma voz baixa)
    const live = this.liveBus();
    const voices = live === undefined ? [] : this.voiceKeys(now);
    for (const c of this.controllers.values()) {
      if (c.bus !== MASTER_BUS) this.balance.update(c.bus, c.leveler.snapshot(now), now);
      c.leveler.setVoices(c.bus === live ? voices : []);
      this.apply(c.leveler.tick(now));
      for (const n of c.leveler.takeRescueNotices()) this.voiceRescued(c, n);
      this.apply(c.follower.tick(now, c.leveler.offsets(now)));
    }

    if (now - this.lastLevelLog >= LEVEL_LOG_EVERY_MS) {
      this.lastLevelLog = now;
      for (const c of this.controllers.values()) {
        if (c.mode === 'desligado') continue;
        const active = c.leveler
          .snapshot(now)
          .filter((s) => s.status !== 'silencio' && s.status !== 'sem-envio' && s.status !== 'desabilitado')
          .map((s) => [s.key, s.levelDB, s.sendDB, s.targetDB, s.status]);
        const fx = c.follower.snapshot().map((f) => [f.key, f.sendDB, f.followDeltaDB, f.status]);
        this.log.write('niveis', { bus: c.bus, mode: c.mode, out: c.leveler.outDB, ch: active, fx });
      }
      // envio de cada canal para cada efeito (vale para salão e live): para o relatório do culto
      const fxSends: Record<string, Record<string, number | null>> = {};
      for (const [id, db] of this.fxSends) {
        const [fxKey, key] = id.split(':');
        (fxSends[fxKey] ??= {})[key] = Number.isFinite(db) ? round1(db) : null;
      }
      const sig = JSON.stringify(fxSends);
      if (sig !== this.lastFxSendsLog && Object.keys(fxSends).length) {
        this.lastFxSendsLog = sig;
        this.log.write('envios-fx', { fx: fxSends });
      }
    }
  }

  /** Canais que são voz (marcados, pelo áudio ou pelo nome); recalculado junto com as dicas (1×/s). */
  private voiceKeys(now: number): string[] {
    const types = this.soundInfo(now).types ?? {};
    return Object.keys(types).filter((k) => types[k] === 'voz');
  }

  private voiceRescued(c: BusController, n: RescueNotice): void {
    this.dirty = true;
    const action = c.mode === 'automatico' ? 'subindo aos poucos' : 'ligue "Ajustando" ou suba o envio';
    this.event(
      `⚠ ${n.name} estava ${Math.round(n.belowDB)} dB abaixo de ${n.refName} em ${this.labelOf(c.bus)}: volume ideal ${n.fromTargetDB === undefined ? '' : `${fmt(n.fromTargetDB)} → `}${fmt(n.toTargetDB)} (${action})`,
      `resgate:${c.bus}:${n.key}`,
    );
    this.log.write('voz-sumida', { bus: c.bus, mode: c.mode, ...n });
  }

  /** Manda envios para a mesa marcando-os como nossos (para o eco não parecer o operador). */
  private apply(actions: SendAction[]): void {
    const now = Date.now();
    for (const a of actions) {
      // pânico: só monitora (as sugestões continuam na tela), exceto nas saídas liberadas
      if (!this.bypassAllows(a.bus)) continue;
      const c = this.controllers.get(a.bus);
      if (!c) continue;
      if (a.key.startsWith('f')) c.follower.markCommanded(a.key, a.toDB, now);
      else c.leveler.markCommanded(a.key, a.toDB, now);
      this.adapter.setSendDB(a.bus, a.key, a.toDB);
      if (a.reason !== 'preset') this.log.write('envio', { ...a });
    }
  }

  private runFades(): void {
    if (this.fades.size === 0) return;
    if (this.bypass.on) {
      for (const [id, f] of this.fades) if (!this.bypassAllows(f.bus)) this.fades.delete(id);
      if (this.fades.size === 0) return;
    }
    const now = Date.now();
    const actions: SendAction[] = [];
    for (const [id, f] of this.fades) {
      const progress = Math.min(1, (now - f.start) / f.durationMs);
      let db: number;
      if (progress >= 1) db = f.toDB;
      else if (!Number.isFinite(f.fromDB) || !Number.isFinite(f.toDB)) continue; // abre/fecha no fim do fade
      else db = round1(f.fromDB + (f.toDB - f.fromDB) * easeInOut(progress));
      actions.push({ bus: f.bus, key: f.key, fromDB: f.fromDB, toDB: db, reason: 'preset' });
      if (progress >= 1) this.fades.delete(id);
    }
    this.apply(actions);
  }

  // ---------- permissões ----------

  private requireBus(ctx: ClientCtx, bus: number): BusController {
    const c = this.controllers.get(bus);
    if (!c) throw new CommandError('Essa saída não existe (ou a mesa ainda não conectou).');
    if (!canUseBus(ctx.user, bus)) throw new CommandError(`Você não tem acesso a ${this.labelOf(bus)}. Peça ao admin.`);
    return c;
  }

  private requireAdmin(ctx: ClientCtx): void {
    if (ctx.user.role !== 'admin') throw new CommandError('Só o admin pode fazer isso.');
  }

  /**
   * Envio canal → efeito vale para salão E para todas as saídas que tocam aquele efeito.
   * Pode mexer: admin, quem tem o master, ou — se o efeito NÃO toca no salão — quem tem
   * acesso a alguma saída onde o retorno desse efeito está aberto.
   */
  private canEditFx(user: User, fxKey: string): boolean {
    if (user.role === 'admin' || canUseBus(user, MASTER_BUS)) return true;
    if (this.fxInRoom.get(fxKey)) return false;
    return [...this.controllers.values()].some(
      (c) => c.bus !== MASTER_BUS && canUseBus(user, c.bus) && c.follower.snapshot().some((f) => f.key === fxKey && f.sendDB !== undefined && !f.muted),
    );
  }

  /** EQ muda o canal em TODAS as saídas (salão, auxes, gravação): admin ou quem tem o master. */
  private canEditEq(user: User): boolean {
    return user.role === 'admin' || canUseBus(user, MASTER_BUS);
  }

  private requireEq(ctx: ClientCtx, key: string): void {
    if (!this.canEditEq(ctx.user)) throw new CommandError('O EQ muda o salão e todas as saídas: só o admin ou quem tem o master pode mexer.');
    if (!/^i\d{1,2}$/.test(key)) throw new CommandError('Só canais de entrada têm equalizador.');
    if (!this.eqRaw.has(key)) throw new CommandError('A mesa ainda não informou o EQ deste canal.');
  }

  private eqState(key: string): EqState | undefined {
    const raw = this.eqRaw.get(key);
    return raw ? eqFromRaw(raw) : undefined;
  }

  /** Marcar se um canal é voz: quem tem a live, o master ou admin. */
  private canMarkVoice(user: User): boolean {
    const live = this.liveBus();
    return user.role === 'admin' || canUseBus(user, MASTER_BUS) || (live !== undefined && canUseBus(user, live));
  }

  /** Que som é o canal: marcado na tela, pelo áudio USB (quando já deu para ouvir) ou pelo nome. */
  identityOf(key: string): ChannelIdentity | undefined {
    const mark = this.persisted.voices?.[key];
    if (mark === true) return { type: 'voz', label: SOURCE_LABEL.voz, confidence: 1, by: 'marcado' };
    const id = this.identityAuto(key);
    // marcado "não é voz": o nome/áudio não transforma em voz
    if (mark === false && id?.type === 'voz') return undefined;
    return id;
  }

  private identityAuto(key: string): ChannelIdentity | undefined {
    const byAudio = key.startsWith('i') ? this.engine?.identification(key) : undefined;
    if (byAudio) return { type: byAudio.type, label: SOURCE_LABEL[byAudio.type], confidence: Math.round(byAudio.confidence * 100) / 100, by: 'audio' };
    const type = typeFromName(this.channelName(key));
    return type === 'desconhecido' ? undefined : { type, label: SOURCE_LABEL[type], confidence: 0.5, by: 'nome' };
  }

  /**
   * Volume ideal sugerido pelo tipo de som: a voz principal é a referência e cada tipo fica
   * alguns dB abaixo dela (TYPE_OFFSET_DB). Só canais tocando agora, ligados e sem mute.
   */
  private suggestTargets(c: BusController, now: number): { count: number; lead: string } {
    const chans = c.leveler
      .snapshot(now)
      .filter((ch) => ch.enabled && !ch.muted && ch.contributionDB !== undefined && !ch.key.startsWith('f'))
      .map((ch) => ({ ch, id: this.identityOf(ch.key) }));
    const voices = chans.filter((x) => x.id?.type === 'voz');
    if (!voices.length) throw new CommandError('Nenhuma voz tocando agora para servir de referência. Use com a banda e a voz principal tocando.');
    const named = voices.filter((x) => isLeadVoiceName(x.ch.name));
    const pool = named.length ? named : voices;
    const lead = pool.reduce((a, b) => ((b.ch.contributionDB ?? -100) > (a.ch.contributionDB ?? -100) ? b : a));
    const ref = lead.ch.targetDB ?? lead.ch.contributionDB!;
    let count = 0;
    for (const { ch, id } of chans) {
      if (!id || id.type === 'desconhecido') continue;
      const offset = ch.key === lead.ch.key ? 0 : TYPE_OFFSET_DB[id.type];
      c.leveler.setTarget(ch.key, ref + offset);
      count++;
    }
    return { count, lead: lead.ch.name };
  }

  private remember(ctx: ClientCtx, bus: number, key: string): void {
    this.actors.set(`${bus}:${key}`, { name: ctx.user.username, t: Date.now() });
  }

  // ---------- comandos do painel ----------

  /** Executa um comando de uma pessoa. Lança CommandError com a explicação quando não pode. */
  handle(cmd: Command, ctx: ClientCtx): void {
    const now = Date.now();
    const who = ctx.user.username;
    const scopedBus = 'bus' in cmd && BUS_SCOPED_COMMANDS.has(cmd.type) ? (cmd as { bus: number }).bus : undefined;
    if (this.bypass.on && WRITE_COMMANDS.has(cmd.type) && !(scopedBus !== undefined && this.bypassAllows(scopedBus))) {
      throw new CommandError('BYPASS ligado: o Copiloto não mexe na mesa, só monitora. Desligue o bypass (botão vermelho no topo) para mexer.');
    }
    this.checkRisk(cmd, ctx, now);

    switch (cmd.type) {
      case 'view': {
        if (cmd.bus !== undefined) {
          if (!this.controllers.has(cmd.bus) || !canUseBus(ctx.user, cmd.bus)) throw new CommandError('Saída indisponível para você.');
          if (ctx.view.bus !== cmd.bus || ctx.view.layer) ctx.view.detail = undefined;
          ctx.view.bus = cmd.bus;
          ctx.view.layer = undefined;
        }
        if (cmd.layer !== undefined) {
          if (cmd.layer !== null && !this.layerChoices(ctx.user).some((l) => l.id === cmd.layer)) {
            throw new CommandError('Ganho e envios para efeitos: só o admin ou quem tem o master.');
          }
          if (ctx.view.layer !== (cmd.layer ?? undefined)) ctx.view.detail = undefined;
          ctx.view.layer = cmd.layer ?? undefined;
        }
        if (cmd.detail !== undefined) ctx.view.detail = cmd.detail && /^[ilp]\d{1,2}$/.test(cmd.detail) ? cmd.detail : undefined;
        return;
      }
      case 'setMode': {
        const c = this.requireBus(ctx, cmd.bus);
        if (!MODES.includes(cmd.mode)) throw new CommandError('Modo inválido.');
        if (cmd.intensity !== undefined && !isIntensity(cmd.intensity)) throw new CommandError('Intensidade inválida.');
        c.mode = cmd.mode;
        c.leveler.setMode(cmd.mode);
        c.follower.setMode(cmd.mode);
        if (cmd.intensity) {
          c.leveler.setIntensity(cmd.intensity);
          (this.persisted.intensity ??= {})[String(cmd.bus)] = cmd.intensity;
        }
        (this.persisted.modes ??= {})[String(cmd.bus)] = cmd.mode;
        this.dirty = true;
        const what = cmd.mode === 'automatico' ? `ajuste automático ${INTENSITY_LABEL[c.leveler.intensity].toUpperCase()}` : `modo ${cmd.mode}`;
        this.event(`${who}: ${this.labelOf(cmd.bus)} em ${what}`);
        this.log.write('modo', { bus: cmd.bus, mode: cmd.mode, intensidade: c.leveler.intensity, quem: who });
        return;
      }
      case 'capture': {
        const c = this.requireBus(ctx, cmd.bus);
        const n = c.leveler.captureTargets(now);
        c.follower.resetReferences();
        this.dirty = true;
        this.event(`${who}: mixagem atual de ${this.labelOf(c.bus)} gravada como alvo (${n} canais)`);
        this.log.write('captura', { bus: c.bus, canais: n, quem: who, alvos: c.leveler.exportPersisted() });
        return;
      }
      case 'restore': {
        const c = this.requireBus(ctx, cmd.bus);
        const actions = c.leveler.restoreBase();
        this.apply(actions);
        this.event(`${who}: ${this.labelOf(c.bus)} voltou para a mixagem original (${actions.length} canais)`);
        return;
      }
      case 'setEnabled':
        this.requireBus(ctx, cmd.bus).leveler.setEnabled(cmd.key, cmd.enabled);
        this.dirty = true;
        return;
      case 'nudgeTarget':
        this.requireBus(ctx, cmd.bus).leveler.nudgeTarget(cmd.key, clampDelta(cmd.delta));
        this.dirty = true;
        return;
      case 'clearTarget':
        this.requireBus(ctx, cmd.bus).leveler.setTarget(cmd.key, undefined);
        this.dirty = true;
        return;
      case 'setSend':
        // Fader do painel = operador mexendo: NÃO marcamos como nosso, então o nivelador
        // trata como intervenção (pausa o canal e aprende o novo alvo).
        this.requireBus(ctx, cmd.bus);
        if (!/^[ilpf]\d{1,2}$/.test(cmd.key)) throw new CommandError('Canal inválido.');
        this.remember(ctx, cmd.bus, cmd.key);
        this.adapter.setSendDB(cmd.bus, cmd.key, fromWire(cmd.db));
        return;
      case 'setMute': {
        this.requireBus(ctx, cmd.bus);
        if (!/^[ilpf]\d{1,2}$/.test(cmd.key)) throw new CommandError('Canal inválido.');
        this.remember(ctx, cmd.bus, cmd.key);
        this.adapter.setSendMute(cmd.bus, cmd.key, Boolean(cmd.muted));
        const onde = cmd.bus === MASTER_BUS ? 'no salão' : `em ${this.labelOf(cmd.bus)}`;
        this.event(`${who}: ${this.channelName(cmd.key)} ${cmd.muted ? 'MUTADO' : 'sem mute'} ${onde}`, `mute:${cmd.bus}:${cmd.key}`);
        this.log.write('mute', { bus: cmd.bus, key: cmd.key, muted: Boolean(cmd.muted), quem: who });
        return;
      }
      case 'setEq': {
        this.requireEq(ctx, cmd.key);
        if (!isEqParam(cmd.param)) throw new CommandError('Parâmetro de EQ inválido.');
        const value = Number(cmd.value);
        if (!Number.isFinite(value)) throw new CommandError('Valor de EQ inválido.');
        this.adapter.setEqRaw(cmd.key, cmd.param, eqParamToRaw(cmd.param, value));
        this.event(`${who}: EQ de ${this.channelName(cmd.key)} (${eqParamLabel(cmd.param)} → ${eqValueLabel(cmd.param, value)})`, `eq:${cmd.key}:${cmd.param}`);
        this.log.write('eq', { key: cmd.key, param: cmd.param, value, quem: who });
        return;
      }
      case 'eq.apply': {
        this.requireEq(ctx, cmd.key);
        const eq = this.eqState(cmd.key);
        const advice = this.engine?.eqAdviceFor(cmd.key, eq).find((a) => a.id === cmd.adviceId);
        if (!advice) throw new CommandError('Essa sugestão não vale mais (o som do canal mudou).');
        if (eq?.bypass) this.adapter.setEqRaw(cmd.key, 'bypass', 0);
        for (const ch of advice.changes) this.adapter.setEqRaw(cmd.key, ch.param, eqParamToRaw(ch.param, ch.value));
        this.event(`${who}: sugestão de EQ aplicada em ${this.channelName(cmd.key)} — ${advice.text}`);
        this.log.write('eq', { key: cmd.key, sugestao: advice.id, mudancas: advice.changes, quem: who });
        return;
      }
      case 'suggestTargets': {
        const c = this.requireBus(ctx, cmd.bus);
        const r = this.suggestTargets(c, now);
        this.dirty = true;
        this.event(`${who}: volumes ideais de ${this.labelOf(c.bus)} sugeridos pelo tipo de som (${r.count} canais, referência: ${r.lead})`);
        this.log.write('alvos-por-tipo', { bus: c.bus, canais: r.count, referencia: r.lead, quem: who, alvos: c.leveler.exportPersisted() });
        return;
      }
      case 'setBusMaster':
        this.requireBus(ctx, cmd.bus);
        this.adapter.setBusMasterDB(cmd.bus, fromWire(cmd.db));
        this.event(`${who}: volume geral de ${this.labelOf(cmd.bus)} → ${fmt(fromWire(cmd.db))} dB`, `master:${cmd.bus}`);
        return;
      case 'setFxSend': {
        const fx = this.adapter.listFxReturns().find((f) => f.key === cmd.fx);
        const ch = this.adapter.listChannels().find((x) => x.key === cmd.key);
        if (!fx || !ch) throw new CommandError('Efeito ou canal inválido.');
        if (!this.canEditFx(ctx.user, fx.key)) {
          throw new CommandError(`${fx.name} também toca no salão/em outras saídas: só o admin ou quem tem o master pode mexer.`);
        }
        const db = fromWire(cmd.db);
        this.adapter.setFxSendDB(fx.number, ch.key, db);
        this.event(`${who}: ${ch.name} → ${fx.name} ${fmt(db)} dB`, `fx:${fx.key}:${ch.key}`);
        this.log.write('efeito', { fx: fx.key, key: ch.key, db: Number.isFinite(db) ? db : null, quem: who });
        return;
      }
      case 'setFxFollow':
        this.requireBus(ctx, cmd.bus).follower.setFollow(cmd.key, cmd.follow);
        this.dirty = true;
        return;
      case 'preset.save':
        this.savePreset(this.requireBus(ctx, cmd.bus), cmd.name, cmd.id, who);
        return;
      case 'preset.load':
        this.loadPreset(this.requireBus(ctx, cmd.bus), cmd.id, who);
        return;
      case 'scene.save': {
        const c = this.requireBus(ctx, cmd.bus);
        const slot = Number(cmd.slot);
        if (!Number.isInteger(slot) || slot < 0 || slot >= SCENE_SLOTS) throw new CommandError('Cena inválida.');
        const scenes = this.scenesOf(c.bus);
        const current = scenes[slot] ? this.presets.get(scenes[slot]!) : undefined;
        const name = String(cmd.name ?? '').trim() || current?.name || `Cena ${slot + 1}`;
        const preset = this.savePreset(c, name, current?.id, who);
        scenes[slot] = preset.id;
        this.dirty = true;
        return;
      }
      case 'scene.rename': {
        const c = this.requireBus(ctx, cmd.bus);
        const slot = Number(cmd.slot);
        if (!Number.isInteger(slot) || slot < 0 || slot >= SCENE_SLOTS) throw new CommandError('Cena inválida.');
        const id = this.scenesOf(c.bus)[slot];
        const p = id ? this.presets.get(id) : undefined;
        if (!p) throw new CommandError('Essa cena ainda não foi gravada.');
        const name = String(cmd.name ?? '').trim().slice(0, 40);
        if (!name) throw new CommandError('Dê um nome à cena.');
        // só o nome muda: os níveis gravados ficam como estão
        this.presets.save({ ...p, name });
        this.dirty = true;
        this.event(`${who}: cena ${slot + 1} de ${this.labelOf(c.bus)} renomeada: "${p.name}" → "${name}"`);
        return;
      }
      case 'scene.clear': {
        const c = this.requireBus(ctx, cmd.bus);
        const slot = Number(cmd.slot);
        if (!Number.isInteger(slot) || slot < 0 || slot >= SCENE_SLOTS) throw new CommandError('Cena inválida.');
        const scenes = this.scenesOf(c.bus);
        const id = scenes[slot];
        scenes[slot] = null;
        const p = id ? this.presets.get(id) : undefined;
        // a cena é um preset só desta saída: apagar a cena apaga o preset
        if (p && Object.keys(p.auxes).every((b) => b === String(c.bus))) {
          this.presets.delete(p.id);
          if (this.persisted.activePresets?.[String(c.bus)] === p.id) delete this.persisted.activePresets[String(c.bus)];
        }
        this.dirty = true;
        this.event(`${who}: cena ${slot + 1} de ${this.labelOf(c.bus)} apagada${p ? ` ("${p.name}")` : ''}`);
        return;
      }
      case 'preset.delete': {
        const p = this.presets.get(cmd.id);
        if (!p) throw new CommandError('Preset não encontrado.');
        const buses = Object.keys(p.auxes).map(Number);
        if (!buses.every((b) => canUseBus(ctx.user, b))) throw new CommandError('Esse preset inclui saídas que você não tem acesso.');
        this.presets.delete(cmd.id);
        for (const [bus, id] of Object.entries(this.persisted.activePresets ?? {})) {
          if (id === cmd.id) delete this.persisted.activePresets![bus];
        }
        for (const list of Object.values(this.persisted.scenes ?? {})) {
          for (let i = 0; i < list.length; i++) if (list[i] === cmd.id) list[i] = null;
        }
        this.dirty = true;
        this.event(`${who}: preset "${p.name}" apagado`);
        return;
      }
      case 'sim.scene':
        this.sim()?.setScene(cmd.scene);
        this.event(`[simulador] Momento: ${{ louvor: 'música', pregacao: 'fala', avisos: 'avisos' }[cmd.scene] ?? cmd.scene}`);
        return;
      case 'sim.source':
        this.sim()?.changeSource(cmd.key, clampDelta(cmd.delta));
        this.event(`[simulador] ${cmd.key}: fonte ${cmd.delta > 0 ? '+' : ''}${cmd.delta} dB`);
        return;
      case 'sim.reset':
        this.sim()?.resetSources();
        return;
      case 'conn.test': {
        this.requireAdmin(ctx);
        const ip = String(cmd.ip ?? '').trim();
        if (!isValidHost(ip)) throw new CommandError(`Endereço inválido: "${ip}"`);
        void this.health.test(ip); // funciona mesmo estando no simulador
        return;
      }
      case 'conn.setIp': {
        this.requireAdmin(ctx);
        const ip = String(cmd.ip ?? '').trim();
        if (!isValidHost(ip)) throw new CommandError(`Endereço inválido: "${ip}"`);
        this.connStore.saveIp(ip);
        this.event(`${who}: usando a MESA REAL em ${ip}. Conectando…`);
        void this.switchMixer('mesa', ip);
        return;
      }
      case 'conn.useSim':
        this.requireAdmin(ctx);
        if (this.kind === 'simulador') return;
        this.usbCapture?.stop();
        this.event(`${who}: usando o SIMULADOR (mesa falsa). Nada é enviado para a Ui24R.`);
        void this.switchMixer('simulador', this.ip);
        return;
      case 'conn.reconnect':
        this.requireAdmin(ctx);
        this.event(this.kind === 'mesa' ? `Reconectando na mesa real em ${this.ip}…` : 'Reiniciando o simulador…');
        void this.switchMixer(this.kind, this.ip);
        return;
      case 'conn.access': {
        this.requireAdmin(ctx);
        const enabled = Boolean(cmd.enabled);
        // senha: string nova; null = apagar; ausente = manter a atual
        let password = this.access.password;
        if (cmd.password === null) password = undefined;
        else if (typeof cmd.password === 'string' && cmd.password !== '') {
          if (cmd.password.length > 64) throw new CommandError('Senha muito longa.');
          password = cmd.password;
        }
        this.access = { enabled, password: enabled ? password : undefined };
        this.connStore.saveAccess(this.access);
        this.event(`${who}: mesa ${enabled ? 'COM senha (Access)' : 'sem senha'} registrada`);
        return;
      }
      case 'bypass': {
        // qualquer pessoa logada pode LIGAR (pânico); desligar pede confirmação na tela
        const on = Boolean(cmd.on);
        if (on === this.bypass.on) return;
        this.bypass = on ? { on: true, by: who, at: now, allow: [] } : { on: false };
        this.blockedWrites = 0;
        if (on) this.fades.clear();
        this.connStore.saveBypass(this.bypass);
        this.event(
          on
            ? `⛔ ${who}: BYPASS LIGADO — o Copiloto parou de mexer na mesa (só monitora)`
            : `${who}: bypass desligado — o Copiloto volta a mexer conforme o modo de cada saída`,
        );
        this.log.write('bypass', { on, quem: who });
        return;
      }
      case 'risk.ack': {
        const scope = String(cmd.scope ?? '');
        const m = /^bus:(\d{1,2})$/.exec(scope);
        if (m) this.requireBus(ctx, Number(m[1]));
        else if (scope !== 'canal') throw new CommandError('Liberação inválida.');
        const minutes = RISK_ACK_MINUTES.includes(Number(cmd.minutes)) ? Number(cmd.minutes) : RISK_ACK_MINUTES[0];
        this.acksOf(ctx.user)[scope] = now + minutes * 60_000;
        const what = m ? this.labelOf(Number(m[1])) : 'ganho, phantom, EQ e efeitos (canal inteiro)';
        this.event(`⚠ ${who}: liberou ${what} por ${minutes >= 60 ? `${minutes / 60} h` : `${minutes} min`} (fora do que já foi testado)`);
        this.log.write('risco', { scope, minutos: minutes, quem: who });
        return;
      }
      case 'fxlink.set': {
        const fx = this.adapter.listFxReturns().find((f) => f.key === cmd.fx);
        if (!fx) throw new CommandError('Efeito inválido.');
        const offset = cmd.offset;
        if (offset !== null && offset !== 'manter' && !(FX_OFFSETS as readonly number[]).includes(offset)) throw new CommandError('Diferença inválida.');
        if (!this.canEditFx(ctx.user, fx.key)) {
          throw new CommandError(`${fx.name} toca no salão: só o admin ou quem tem o master pode ligar o "efeito acompanha".`);
        }
        const live = this.liveBus();
        const ref = this.fxLink.ref(fx.key);
        if (ref === undefined || live === undefined) throw new CommandError('Não achei a saída da live (streamAuxes no config).');
        const actions = this.fxLink.setOffset(fx.key, offset, this.sendsOf(ref), this.fxSends, Boolean(cmd.align), now);
        if (offset !== null) {
          // o "ACOMP." antigo (ajuste do retorno do efeito) brigaria com este: desliga na live
          const c = this.controllers.get(live);
          c?.follower.setFollow(fx.key, false);
          if (c) this.persistController(c);
        }
        this.persisted.fxLink = this.fxLink.export();
        this.dirty = true;
        const what = offset === null ? 'desligado' : offset === 'manter' ? 'mantendo a diferença de cada canal' : offset === 0 ? `mesmo volume ${this.refFrom(ref)}` : `${offset} dB ${this.refFrom(ref)}`;
        this.event(`${who}: FX${fx.number} (${fx.name}) acompanha ${this.refLabel(ref)}: ${what}${actions.length ? ` (${actions.length} canais alinhados)` : ''}`);
        this.log.write('fx-acompanha', { fx: fx.key, offset, ref, alinhar: Boolean(cmd.align), canais: actions.length, quem: who });
        this.applyFx(actions);
        return;
      }
      case 'fxlink.ref': {
        const fx = this.adapter.listFxReturns().find((f) => f.key === cmd.fx);
        if (!fx) throw new CommandError('Efeito inválido.');
        if (!this.canEditFx(ctx.user, fx.key)) {
          throw new CommandError(`${fx.name} toca no salão: só o admin ou quem tem o master pode escolher o fader que ele copia.`);
        }
        const bus = Number(cmd.bus);
        if (!this.allBuses().some((b) => b.id === bus)) throw new CommandError('Saída inválida para referência.');
        this.fxLink.setRef(fx.key, bus);
        const offset = this.fxLink.offset(fx.key);
        // ligado: recalcula o "manter" pela nova referência e, se pedido, alinha os canais já
        const actions = offset === undefined ? [] : this.fxLink.setOffset(fx.key, offset, this.sendsOf(bus), this.fxSends, Boolean(cmd.align), now);
        this.persisted.fxLink = this.fxLink.export();
        this.dirty = true;
        this.event(`${who}: FX${fx.number} (${fx.name}) agora copia o fader ${this.refFrom(bus)}${actions.length ? ` (${actions.length} canais alinhados)` : ''}`);
        this.log.write('fx-referencia', { fx: fx.key, ref: bus, alinhar: Boolean(cmd.align), canais: actions.length, quem: who });
        this.applyFx(actions);
        return;
      }
      case 'fxlink.ignore': {
        const live = this.liveBus();
        if (live === undefined) throw new CommandError('Não achei a saída da live.');
        this.requireBus(ctx, live);
        if (!/^[ilp]\d{1,2}$/.test(cmd.key)) throw new CommandError('Canal inválido.');
        this.fxLink.setIgnored(cmd.key, Boolean(cmd.ignored));
        this.persisted.fxLink = this.fxLink.export();
        this.dirty = true;
        this.event(`${who}: ${this.channelName(cmd.key)} ${cmd.ignored ? 'NÃO acompanha' : 'volta a acompanhar'} os efeitos da live`, `fxign:${cmd.key}`);
        return;
      }
      case 'channel.voice': {
        if (!this.canMarkVoice(ctx.user)) throw new CommandError('Só quem tem a live, o master ou o admin pode marcar as vozes.');
        if (!this.adapter.listChannels().some((ch) => ch.key === cmd.key)) throw new CommandError('Canal inválido.');
        const marks = (this.persisted.voices ??= {});
        if (cmd.voice === null) delete marks[cmd.key];
        else marks[cmd.key] = Boolean(cmd.voice);
        this.soundCache = undefined;
        this.dirty = true;
        const what = cmd.voice === null ? 'volta ao automático (pelo nome)' : cmd.voice ? 'marcado como VOZ (não deixa sumir na live)' : 'marcado como NÃO é voz';
        this.event(`${who}: ${this.channelName(cmd.key)} ${what}`, `voz:${cmd.key}`);
        this.log.write('voz-marcada', { key: cmd.key, voz: cmd.voice, quem: who });
        return;
      }
      case 'setAveraging': {
        const c = this.requireBus(ctx, cmd.bus);
        if (!AVERAGING_OPTIONS.includes(cmd.sec)) throw new CommandError('Tempo inválido.');
        c.leveler.setAveragingSec(cmd.sec);
        (this.persisted.averaging ??= {})[String(c.bus)] = cmd.sec;
        this.dirty = true;
        this.event(`${who}: ${this.labelOf(c.bus)} analisa os últimos ${cmd.sec} s para o ajuste automático`, `avg:${c.bus}`);
        return;
      }
      case 'update.check':
        this.requireAdmin(ctx);
        if (!this.updater) throw new CommandError('Atualização automática indisponível nesta instalação.');
        void this.updater.check().then((st) =>
          this.event(st.available ? `Versão nova disponível: ${st.latest?.message ?? ''}` : st.detail ? `Atualização: ${st.detail}` : 'O Copiloto já está na versão mais nova.'),
        );
        return;
      case 'update.apply': {
        this.requireAdmin(ctx);
        const updater = this.updater;
        if (!updater) throw new CommandError('Atualização automática indisponível nesta instalação.');
        this.event(`⬆ ${who}: atualizando o Copiloto… (ele reinicia sozinho; os envios da mesa ficam como estão)`);
        this.log.write('atualizacao', { quem: who, de: updater.status().current });
        void updater
          .apply((text) => this.event(`⬆ ${text}`, 'update'))
          .then((latest) => {
            this.event(`⬆ Atualizado para "${latest.message}". Reiniciando…`);
            this.log.write('atualizacao', { para: latest.sha, ok: true });
            setTimeout(() => this.onRestart?.(), 1500);
          })
          .catch((err) => {
            this.event(`⬆ A atualização falhou: ${err instanceof Error ? err.message : err}. O Copiloto continua na versão atual.`);
            this.log.write('atualizacao', { ok: false, erro: String(err) });
          });
        return;
      }
      case 'risk.release':
        if (cmd.scope) delete this.acksOf(ctx.user)[cmd.scope];
        else this.riskAcks.delete(ctx.user.username);
        return;
      case 'bypass.allow': {
        // exceção do bypass: liberar UMA saída (aux) para o Copiloto mexer nos envios dela
        if (!this.bypass.on) throw new CommandError('O bypass está desligado: o Copiloto já pode mexer conforme o modo de cada saída.');
        if (cmd.bus === null) {
          this.bypass = { ...this.bypass, allow: [] };
          this.event(`⛔ ${who}: bypass sem exceção — o Copiloto não mexe em nenhuma saída`);
        } else {
          const bus = Number(cmd.bus);
          if (bus === MASTER_BUS) throw new CommandError('O master (salão) nunca entra na exceção do bypass.');
          this.requireBus(ctx, bus);
          this.bypass = { ...this.bypass, allow: [bus] };
          this.event(`⛔ ${who}: bypass ligado, EXCETO ${this.labelOf(bus)}: o Copiloto só mexe nos envios dessa saída`);
        }
        this.fades.clear();
        this.connStore.saveBypass(this.bypass);
        this.log.write('bypass', { on: true, allow: this.bypass.allow, quem: who });
        return;
      }
      case 'conn.writeTest':
        this.requireAdmin(ctx);
        void this.runWriteTest(who);
        return;
      case 'level.detect':
        this.requireAdmin(ctx);
        void detectUsbAudio().then((d) => {
          this.usbDetection = d;
          this.event(
            d.ui24Devices.length
              ? `USB: encontrei ${d.ui24Devices.map((x) => x.name).join(', ')}`
              : 'USB: nenhuma Ui24R encontrada no USB',
          );
        });
        return;
      case 'level.useVu':
        this.requireAdmin(ctx);
        this.useVu();
        return;
      case 'level.useUsb': {
        this.requireAdmin(ctx);
        if (this.sim()) {
          this.startUsb('USB simulado', 24); // no simulador, o "USB" gera áudio de teste
          return;
        }
        const device = String(cmd.device ?? '').trim();
        const channels = Math.round(Number(cmd.channels));
        if (!validDevice(device)) throw new CommandError('Escolha um dispositivo de áudio.');
        if (!(channels >= 2 && channels <= 32)) throw new CommandError('Número de canais entre 2 e 32.');
        this.startUsb(device, channels);
        return;
      }
      case 'setGain': {
        // o ganho vale para TUDO (salão, auxes, gravação): admin ou quem tem o master
        if (ctx.user.role !== 'admin' && !canUseBus(ctx.user, MASTER_BUS)) {
          throw new CommandError('O ganho muda o salão e todas as saídas: só o admin ou quem tem o master pode mexer.');
        }
        if (!/^i\d{1,2}$/.test(cmd.key) || !this.preamps.has(cmd.key)) throw new CommandError('Só canais de entrada têm ganho.');
        const db = Math.round(Math.max(-6, Math.min(57, Number(cmd.db))) * 2) / 2;
        if (!Number.isFinite(db)) throw new CommandError('Ganho inválido.');
        this.adapter.setGainDB(cmd.key, db);
        this.event(`${who}: ganho de ${this.channelName(cmd.key)} → ${db.toFixed(1)} dB`, `gain:${cmd.key}`);
        this.log.write('ganho', { key: cmd.key, db, quem: who });
        return;
      }
      case 'setPhantom': {
        this.requireAdmin(ctx);
        if (!this.preamps.has(cmd.key)) throw new CommandError('Só canais de entrada têm phantom.');
        this.adapter.setPhantom(cmd.key, Boolean(cmd.on));
        this.event(`${who}: phantom 48V de ${this.channelName(cmd.key)} ${cmd.on ? 'LIGADO' : 'desligado'}`);
        this.log.write('phantom', { key: cmd.key, on: Boolean(cmd.on), quem: who });
        return;
      }
      case 'adv.set': {
        this.requireAdmin(ctx);
        const next = mergeAdvanced(sanitizeAdvancedPatch(cmd.patch ?? {}, this.advanced));
        if (next.loudness.device !== undefined && next.loudness.device !== '' && !validDevice(next.loudness.device)) {
          throw new CommandError('Dispositivo de loudness inválido.');
        }
        this.advanced = next;
        this.persisted.advanced = next;
        this.dirty = true;
        this.engine?.configure(next);
        if (this.engine) this.startAdvancedExtras();
        this.event(`${who}: configuração dos recursos avançados atualizada`, 'adv');
        return;
      }
      case 'adv.role': {
        this.requireAdmin(ctx);
        if (!/^i\d{1,2}$/.test(cmd.key) || !['auto', 'fala', 'canto', 'instrumento', 'ignorar'].includes(cmd.role)) {
          throw new CommandError('Papel inválido.');
        }
        this.advanced.moment.roles[cmd.key] = cmd.role;
        this.persisted.advanced = this.advanced;
        this.dirty = true;
        this.engine?.configure(this.advanced);
        return;
      }
      case 'adv.auto': {
        this.requireBus(ctx, cmd.bus);
        const presets = this.presets.list();
        const check = (id: string | null | undefined) => {
          if (!id) return undefined;
          if (!presets.some((p) => p.id === id && p.auxes[String(cmd.bus)])) throw new CommandError('Preset inválido para esta saída.');
          return id;
        };
        this.advanced.moment.auto[String(cmd.bus)] = { enabled: Boolean(cmd.enabled), fala: check(cmd.fala), musica: check(cmd.musica) };
        this.persisted.advanced = this.advanced;
        this.dirty = true;
        this.event(`${who}: troca automática de preset em ${this.labelOf(cmd.bus)} ${cmd.enabled ? 'ligada' : 'desligada'}`);
        return;
      }
      case 'rec.start': {
        this.requireAdmin(ctx);
        if (!this.engine) throw new CommandError('A gravação usa o áudio USB: ligue o modo Áudio USB primeiro.');
        const info = this.engine.startRecording(resolve(this.target.dataDir, 'gravacoes'));
        this.event(`${who}: gravação multipista iniciada em ${info.dir}`);
        return;
      }
      case 'rec.stop': {
        this.requireAdmin(ctx);
        const info = this.engine?.stopRecording();
        if (info) this.event(`${who}: gravação encerrada (${(info.bytes / 1e6).toFixed(0)} MB) em ${info.dir}`);
        return;
      }
      case 'loud.reset':
        this.requireAdmin(ctx);
        this.engine?.resetLoudness();
        this.event(`${who}: loudness integrado zerado`);
        return;
      case 'obs.filter':
        this.requireAdmin(ctx);
        void this.obs
          .setFilterEnabled(String(cmd.filter), Boolean(cmd.enabled))
          .then(() => this.event(`${who}: filtro "${cmd.filter}" do OBS ${cmd.enabled ? 'ligado' : 'desligado'}`))
          .catch((err) => this.event(`OBS: ${err instanceof Error ? err.message : err}`));
        return;
      case 'obs.refresh':
        this.requireAdmin(ctx);
        void this.obs.refresh();
        return;
      case 'sim.inject': {
        const audio = this.usbCapture instanceof SimulatedAudio ? this.usbCapture : undefined;
        if (!audio) throw new CommandError('Ligue o "USB simulado" (tela Conexão) para simular microfonia/zumbido.');
        audio.inject(cmd.key, cmd.kind === 'zumbido' ? 'zumbido' : 'microfonia');
        this.event(`[simulador] ${cmd.kind} injetado em ${this.channelName(cmd.key)}`);
        return;
      }
      case 'sim.clearInject':
        if (this.usbCapture instanceof SimulatedAudio) this.usbCapture.clearInjections(cmd.key);
        return;
    }
  }

  /**
   * A saída está na lista do config? Par estéreo conta pelos dois números: "5" ou "6" são a
   * mesma LIVE 5+6 (o Copiloto controla o par pelo número menor e a mesa repete no outro lado).
   */
  private inList(list: number[] | undefined, bus: number): boolean {
    if (!list) return false;
    const partner = this.adapter.listBuses().find((b) => b.id === bus)?.linkedWith;
    return list.includes(bus) || (partner !== undefined && list.includes(partner));
  }

  /** Saídas testadas como a tela as vê: um número por saída (o menor do par estéreo), sem repetir. */
  private safeOutputs(): number[] | null {
    const safe = this.cfg.safeBuses;
    if (!safe) return null;
    const buses = this.adapter.listBuses();
    const ids = safe.map((n) => {
      const info = buses.find((b) => b.id === n);
      return info ? primaryBus(info) : n;
    });
    return [...new Set(ids)].sort((x, y) => x - y);
  }

  /** Saída já testada com o Copiloto (sem aviso de risco)? Sem `safeBuses` no config, todas são. */
  private isSafeBus(bus: number): boolean {
    const safe = this.cfg.safeBuses;
    return !safe || this.inList(safe, bus);
  }

  /** Escopo de risco de um comando: a saída que ele mexe ("bus:N") ou o canal inteiro ("canal"). */
  private riskScope(cmd: Command): string | undefined {
    if (CHANNEL_WIDE_COMMANDS.has(cmd.type)) return this.cfg.safeBuses ? 'canal' : undefined;
    const writesBus = BUS_SCOPED_COMMANDS.has(cmd.type) || (cmd.type === 'setMode' && cmd.mode === 'automatico');
    if (!writesBus || !('bus' in cmd)) return undefined;
    const bus = (cmd as { bus: number }).bus;
    return this.isSafeBus(bus) ? undefined : `bus:${bus}`;
  }

  /** Fora das saídas testadas: só passa se a pessoa liberou (com aviso) nos últimos 10 min. */
  private checkRisk(cmd: Command, ctx: ClientCtx, now: number): void {
    const scope = this.riskScope(cmd);
    if (!scope || (this.acksOf(ctx.user)[scope] ?? 0) > now) return;
    const what = scope === 'canal' ? 'mexe no canal inteiro (salão, live e todos os fones)' : `mexe em ${this.labelOf(Number(scope.slice(4)))}`;
    throw new CommandError(`⚠ Travado: este comando ${what}, que ainda não foi testado com o Copiloto. Para liberar: Configurações › Travas de segurança.`);
  }

  /** Liberações de risco desta pessoa (valem em todas as telas dela). */
  private acksOf(user: User): Record<string, number> {
    let acks = this.riskAcks.get(user.username);
    if (!acks) this.riskAcks.set(user.username, (acks = {}));
    return acks;
  }

  /** Grava o "espelho" da mesa real (nomes, saídas, envios) para o simulador ficar igual. */
  private scheduleMirror(gen: number): void {
    const save = () => {
      if (gen !== this.generation || this.kind !== 'mesa' || this.connection !== 'conectado') return;
      try {
        saveMirror(resolve(this.target.dataDir, 'mesa-espelho.json'), this.buildMirror());
      } catch (err) {
        this.log.write('erro', { onde: 'espelho', detalhe: String(err) });
      }
    };
    setTimeout(save, 8000);
    const timer = setInterval(() => (gen === this.generation ? save() : clearInterval(timer)), 5 * 60_000);
    this.timers.push(timer);
  }

  private buildMirror(): MixerMirror {
    const now = Date.now();
    const sends: MixerMirror['sends'] = {};
    for (const c of this.controllers.values()) {
      const row: Record<string, number | null> = {};
      for (const ch of c.leveler.snapshot(now)) row[ch.key] = ch.sendDB ?? null;
      sends[String(c.bus)] = row;
      const info = this.adapter.listBuses().find((b) => b.id === c.bus);
      if (info?.linkedWith !== undefined) sends[String(info.linkedWith)] = row;
    }
    return {
      savedAt: now,
      address: this.ip,
      firmware: this.mixer?.firmware ?? '?',
      channels: this.adapter.listChannels().map((c) => ({ key: c.key, name: this.channelName(c.key) })),
      buses: this.adapter.listBuses().filter((b) => b.id !== MASTER_BUS).map((b) => ({ id: b.id, name: b.name, linkedWith: b.linkedWith, isMatrix: b.isMatrix })),
      sends,
    };
  }

  /** Teste de comando (mudança inaudível conferida por uma segunda conexão). */
  private async runWriteTest(who: string): Promise<void> {
    if (this.writeTesting || this.connection !== 'conectado') return;
    this.writeTesting = true;
    const gen = this.generation;
    try {
      const result = await this.adapter.testWrite();
      if (gen !== this.generation) return;
      this.writeTest = { ...result, at: Date.now() };
      const txt = result.ok ? `OK (${result.ms} ms)` : result.ok === false ? 'FALHOU' : 'não deu para testar';
      this.event(`Teste de comando ${who === 'ao conectar' ? 'ao conectar' : `(${who})`}: ${txt}: ${result.detail}`);
      this.log.write('teste-comando', { ok: result.ok, ms: result.ms, detalhe: result.detail, quem: who });
    } finally {
      this.writeTesting = false;
    }
  }

  private accessInfo(): AccessInfo {
    let check: AccessCheck | undefined;
    if (this.kind === 'mesa' && this.connection === 'conectado') {
      const st = this.adapter.accessState();
      if (!this.access.enabled) check = st.passwords.length ? 'mesa-tem-senha' : undefined;
      else if (!st.passwords.length) check = 'nao-informado';
      else check = this.access.password && st.passwords.includes(this.access.password) ? 'confere' : 'nao-confere';
    }
    return {
      enabled: this.access.enabled,
      hasPassword: Boolean(this.access.password),
      check,
      writeTest: this.writeTest,
      writeTesting: this.writeTesting,
    };
  }

  private channelName(key: string): string {
    return this.controllers.get(MASTER_BUS)?.leveler.channelName(key) ?? key;
  }

  // ---------- presets (por saída) ----------

  private savePreset(c: BusController, name: string, id: string | undefined, who: string): Preset {
    const cleanName = String(name ?? '').trim().slice(0, 40);
    if (!cleanName) throw new CommandError('Dê um nome ao preset.');
    const existing = id ? this.presets.get(id) : undefined;
    if (id && !existing) throw new CommandError('Preset não encontrado.');
    const auxes = { ...(existing?.auxes ?? {}) };
    auxes[String(c.bus)] = { channels: c.leveler.exportPreset(), fx: c.follower.exportSends() };
    // a mixagem salva vira a referência dos efeitos (eles param de compensar a partir daqui)
    c.leveler.resetReferences();
    c.follower.resetReferences();
    const preset = this.presets.save({ id, name: cleanName, savedAt: Date.now(), auxes });
    (this.persisted.activePresets ??= {})[String(c.bus)] = preset.id;
    this.dirty = true;
    this.event(`${who}: preset "${preset.name}" ${id ? 'atualizado' : 'salvo'} (${this.labelOf(c.bus)})`);
    this.log.write('preset-salvo', { id: preset.id, name: preset.name, bus: c.bus, quem: who });
    return preset;
  }

  /** Cenas (6 atalhos por saída): cada botão aponta para um preset daquela saída. */
  private scenesOf(bus: number): (string | null)[] {
    const all = (this.persisted.scenes ??= {});
    const list = (all[String(bus)] ??= []);
    while (list.length < SCENE_SLOTS) list.push(null);
    return list;
  }

  private sceneView(bus: number): ({ id: string; name: string } | null)[] {
    return this.scenesOf(bus).map((id) => {
      const p = id ? this.presets.get(id) : undefined;
      return p && p.auxes[String(bus)] ? { id: p.id, name: p.name } : null;
    });
  }

  private loadPreset(c: BusController, id: string, who: string): void {
    const preset = this.presets.get(id);
    const data = preset?.auxes[String(c.bus)];
    if (!preset || !data) throw new CommandError('Esse preset não tem dados para esta saída.');
    const now = Date.now();
    const durationMs = Math.max(0, this.cfg.leveler.presetFadeSec * 1000);
    const until = now + durationMs + 1500;
    const current = new Map(c.leveler.snapshot(now).map((s) => [s.key, s.sendDB ?? Number.NEGATIVE_INFINITY]));
    const currentFx = new Map(c.follower.snapshot().map((f) => [f.key, f.sendDB ?? Number.NEGATIVE_INFINITY]));
    for (const [key, p] of Object.entries(data.channels)) {
      c.leveler.holdForTransition(key, until);
      this.startFade(c.bus, key, current.get(key), p.sendDB, now, durationMs);
    }
    for (const [key, db] of Object.entries(data.fx)) {
      c.follower.holdForTransition(key, until);
      this.startFade(c.bus, key, currentFx.get(key), db, now, durationMs);
    }
    c.leveler.applyPreset(data.channels);
    c.follower.resetReferences(data.fx);
    (this.persisted.activePresets ??= {})[String(c.bus)] = preset.id;
    this.dirty = true;
    this.event(`${who}: preset "${preset.name}" carregado em ${this.labelOf(c.bus)} (fade de ${this.cfg.leveler.presetFadeSec} s)`);
    this.log.write('preset', { id: preset.id, name: preset.name, bus: c.bus, quem: who });
  }

  private startFade(bus: number, key: string, from: number | undefined, to: number | null, now: number, durationMs: number): void {
    const fromDB = from ?? Number.NEGATIVE_INFINITY;
    const toDB = to ?? Number.NEGATIVE_INFINITY;
    if (fromDB === toDB || (Number.isFinite(fromDB) && Number.isFinite(toDB) && Math.abs(fromDB - toDB) < 0.05)) return;
    this.fades.set(`${bus}:${key}`, { bus, key, fromDB, toDB, start: now, durationMs: Math.max(1, durationMs) });
  }

  // ---------- estado para o painel (por pessoa) ----------

  /** Saídas que esta pessoa pode usar (para o seletor e para o admin escolher permissões). */
  busChoices(user?: User): BusChoice[] {
    if (!this.wired) return [];
    return this.allBuses()
      .filter((b) => !user || canUseBus(user, b.id))
      .map((b) => ({
        id: b.id,
        label: busLabel(b, b.id),
        name: b.name,
        stereo: b.linkedWith !== undefined,
        mode: this.controllers.get(b.id)?.mode ?? 'desligado',
        intensity: this.controllers.get(b.id)?.leveler.intensity ?? 'suave',
      }));
  }

  /** Saída que a pessoa vê quando ainda não escolheu: a da live (config), senão a primeira liberada. */
  private defaultBus(user: User): number | undefined {
    const allowed = this.busChoices(user).map((b) => b.id);
    return allowed.find((b) => b !== MASTER_BUS && this.inList(this.cfg.streamAuxes, b)) ?? allowed.find((b) => b !== MASTER_BUS) ?? allowed[0];
  }

  /** Camadas além das saídas: ganho das entradas e envios para cada efeito (mexem no canal inteiro). */
  private layerChoices(user: User): { id: string; label: string }[] {
    if (user.role !== 'admin' && !canUseBus(user, MASTER_BUS)) return [];
    return [
      { id: 'gain', label: 'ENTRADA · ganho' },
      ...this.adapter.listFxReturns().map((fx) => ({ id: fx.key, label: `FX${fx.number} · ${fx.name}` })),
    ];
  }

  private layerView(user: User, id: string): LayerView | undefined {
    const choice = this.layerChoices(user).find((l) => l.id === id);
    if (!choice) return undefined;
    const now = Date.now();
    // nível de cada canal (o mesmo em qualquer saída): o do nivelador do master
    const levels = new Map((this.controllers.get(MASTER_BUS)?.leveler.snapshot(now) ?? []).map((c) => [c.key, c.rawDB]));
    const dbOrNull = (db: number | undefined) => (db === undefined || !Number.isFinite(db) ? null : round1(db));
    if (id === 'gain') {
      return {
        id,
        kind: 'gain',
        label: choice.label,
        allowed: true,
        phantomAllowed: user.role === 'admin',
        channels: this.adapter
          .listChannels()
          .filter((ch) => ch.kind === 'i' && this.preamps.has(ch.key))
          .map((ch) => {
            const p = this.preamps.get(ch.key)!;
            return { key: ch.key, name: this.channelName(ch.key), levelDB: levels.get(ch.key), db: p.gainDB, phantom: p.phantom };
          }),
      };
    }
    const fx = this.adapter.listFxReturns().find((f) => f.key === id)!;
    const ret = this.controllers.get(MASTER_BUS)?.follower.snapshot().find((f) => f.key === fx.key);
    return {
      id,
      kind: 'fx',
      label: choice.label,
      allowed: this.canEditFx(user, fx.key),
      phantomAllowed: false,
      channels: this.adapter.listChannels().map((ch) => ({
        key: ch.key,
        name: this.channelName(ch.key),
        levelDB: levels.get(ch.key),
        db: dbOrNull(this.fxSends.get(`${fx.key}:${ch.key}`)),
      })),
      ret: { key: fx.key, name: fx.name, db: dbOrNull(ret?.sendDB), muted: Boolean(ret?.muted), allowed: canUseBus(user, MASTER_BUS) },
    };
  }

  snapshotFor(ctx: ClientCtx): AppSnapshot {
    const now = Date.now();
    const user = ctx.user;
    const buses = this.busChoices(user);
    if (ctx.view.bus === undefined || !buses.some((b) => b.id === ctx.view.bus)) ctx.view.bus = this.defaultBus(user);
    const c = ctx.view.bus === undefined ? undefined : this.controllers.get(ctx.view.bus);
    const info = c ? this.adapter.listBuses().find((b) => b.id === c.bus) : undefined;

    let bus: ViewedBus | undefined;
    if (c) {
      const out = this.outLevels.get(c.bus);
      bus = {
        bus: c.bus,
        label: busLabel(info, c.bus),
        name: this.adapter.busName(c.bus),
        stereo: info?.linkedWith !== undefined,
        mode: c.mode,
        averagingSec: c.leveler.averagingSec,
        intensity: c.leveler.intensity,
        scenes: this.sceneView(c.bus),
        outDB: out === undefined ? undefined : round1(out),
        masterDB: c.masterDB === undefined || !Number.isFinite(c.masterDB) ? undefined : round1(c.masterDB),
        channels: c.leveler.snapshot(now),
        fx: c.follower.snapshot().map((f) => ({ ...f, inRoom: this.fxInRoom.get(f.key) ?? false })),
        types: this.soundInfo(now).types ?? {},
      };
    }

    const presets = this.presets
      .list()
      .filter((p) => c && p.auxes[String(c.bus)])
      .map((p) => ({ id: p.id, name: p.name, savedAt: p.savedAt }));

    return {
      connection: this.connection,
      connectionDetail: this.connectionDetail,
      mixer: this.mixer,
      source: { kind: this.kind, ip: this.ip },
      user: { username: user.username, role: user.role },
      deadbandDB: this.cfg.leveler.deadbandDB,
      buses,
      bus,
      layer: ctx.view.layer ? this.layerView(user, ctx.view.layer) : undefined,
      layers: this.layerChoices(user),
      detail: c && ctx.view.detail ? this.channelDetail(ctx, c, ctx.view.detail, now) : undefined,
      presets,
      activePresetId: c ? this.persisted.activePresets?.[String(c.bus)] : undefined,
      events: this.events.slice(-MAX_EVENTS).reverse(),
      sim: this.sim()?.simState(),
      health: this.health.snapshot(),
      levelSource: {
        kind: this.levelSource.kind,
        device: this.levelSource.device,
        channels: this.levelSource.channels,
        usbState: this.usbCapture?.state,
        usbError: this.usbCapture?.lastError,
        usbAgeMs: this.usbCapture?.lastLevelsAt === undefined ? undefined : now - this.usbCapture.lastLevelsAt,
        detection: this.usbDetection,
      },
      access: this.accessInfo(),
      web: { lan: this.cfg.server.host === '0.0.0.0' || this.cfg.server.host === '::', port: this.cfg.server.port },
      fxLink: this.fxLinkInfo(user),
      update: this.updater ? { ...this.updater.status(), allowed: user.role === 'admin' } : undefined,
      mixerHealth: this.mixerHealthInfo(now),
      safety: {
        safeBuses: this.safeOutputs(),
        safeLabels: (this.safeOutputs() ?? []).map((b) => this.labelOf(b)),
        acks: Object.entries(this.acksOf(user))
          .filter(([, until]) => until > now)
          .map(([scope, until]) => ({ scope, until })),
      },
      bypass: {
        ...this.bypass,
        blocked: this.blockedWrites,
        allowLabels: (this.bypass.allow ?? []).map((b) => this.labelOf(b)),
      },
      tips: this.tipsFor(user, bus, now),
      phantom: [...this.preamps].filter(([, p]) => p.phantom).map(([k]) => k),
      advanced: this.advancedInfo(user, ctx.view.detail),
    };
  }

  /** Resumo dos canais (para as dicas), recalculado no máximo 1×/s para todas as pessoas. */
  private summaryCache?: { t: number; list: { key: string; name: string; summary: ReturnType<ChannelStats['summary']> }[] };
  private analysisCache?: { t: number; snap: AnalysisSnapshot };

  private channelSummaries(now: number) {
    if (this.summaryCache && now - this.summaryCache.t < 1000) return this.summaryCache.list;
    const list = [...this.stats.entries()].map(([key, st]) => ({ key, name: this.channelName(key), summary: st.summary(now) }));
    this.summaryCache = { t: now, list };
    return list;
  }

  private analysisSnapshot(now: number): AnalysisSnapshot | undefined {
    if (!this.engine) return undefined;
    if (this.analysisCache && now - this.analysisCache.t < 200) return this.analysisCache.snap;
    const snap = this.engine.snapshot(this.engine.wantRta);
    this.analysisCache = { t: now, snap };
    return snap;
  }

  private tipsFor(user: User, bus: ViewedBus | undefined, now: number): Tip[] {
    const tips = computeTips({
      now,
      channels: this.channelSummaries(now),
      bus: bus && { bus: bus.bus, label: bus.label, mode: bus.mode, outDB: bus.outDB, channels: this.balance.view(bus.bus, bus.channels, now) },
      analysis: this.analysisSnapshot(now),
      obs: this.engine && this.advanced.obs.enabled ? this.obs.status : undefined,
      ...this.soundInfo(now),
    });
    return this.tipHold.filter(tips, now).filter((t) => t.bus === undefined || canUseBus(user, t.bus));
  }

  /** Tipos de som, vozes principais e sugestões de EQ (para as dicas), recalculados 1×/s. */
  private soundCache?: { t: number; info: Pick<Parameters<typeof computeTips>[0], 'types' | 'leadVoices' | 'eqAdvice'> };

  private soundInfo(now: number) {
    if (this.soundCache && now - this.soundCache.t < 1000) return this.soundCache.info;
    const types: Record<string, SourceType> = {};
    const leadVoices = new Set<string>();
    const eqAdvice: { key: string; name: string; advice: EqAdvice[] }[] = [];
    for (const ch of this.adapter.listChannels()) {
      const name = this.channelName(ch.key);
      const id = this.identityOf(ch.key);
      if (id) types[ch.key] = id.type;
      if (isLeadVoiceName(name)) leadVoices.add(ch.key);
      if (this.engine && ch.kind === 'i') {
        const advice = this.engine.eqAdviceFor(ch.key, this.eqState(ch.key));
        if (advice.length) eqAdvice.push({ key: ch.key, name, advice });
      }
    }
    const info = { types, leadVoices, eqAdvice };
    this.soundCache = { t: now, info };
    return info;
  }

  /** Pedidos de espectro (painel do canal aberto): a análise só calcula o RTA de quem está sendo visto. */
  private readonly rtaRequests = new Map<string, number>();

  private advancedInfo(user: User, detail: string | undefined): AdvancedInfo {
    const now = Date.now();
    if (detail && this.engine) {
      this.rtaRequests.set(detail, now);
      for (const [k, t] of this.rtaRequests) if (now - t > 3000) this.rtaRequests.delete(k);
      this.engine.wantRta.clear();
      for (const k of this.rtaRequests.keys()) this.engine.wantRta.add(k);
    }
    const { password, ...obs } = this.advanced.obs;
    return {
      active: Boolean(this.engine),
      settings: { ...this.advanced, obs: { ...obs, hasPassword: Boolean(password) } },
      analysis: this.analysisSnapshot(now),
      obs: this.obs.status,
      channels: this.adapter.listChannels().filter((c) => c.kind === 'i').map((c) => ({ key: c.key, name: this.channelName(c.key) })),
      presetsByBus: this.busChoices(user).map((b) => ({
        bus: b.id,
        label: b.id === MASTER_BUS ? 'MASTER' : `${b.label} · ${b.name}`,
        presets: this.presets
          .list()
          .filter((p) => p.auxes[String(b.id)])
          .map((p) => ({ id: p.id, name: p.name })),
      })),
    };
  }

  private channelDetail(ctx: ClientCtx, c: BusController, key: string, now: number): ChannelDetail | undefined {
    const ch = c.leveler.snapshot(now).find((s) => s.key === key);
    if (!ch) return undefined;
    const sendOf = (bus: number) => {
      const s = this.controllers.get(bus)?.leveler.snapshot(now).find((x) => x.key === key);
      return s?.sendDB ?? null;
    };
    const otherAuxes = this.busChoices(ctx.user)
      .filter((b) => b.id !== MASTER_BUS && b.id !== c.bus)
      .map((b) => ({ bus: b.id, label: b.label, name: b.name, db: sendOf(b.id) }));
    return {
      key,
      name: ch.name,
      master: { db: sendOf(MASTER_BUS), allowed: canUseBus(ctx.user, MASTER_BUS) },
      busSend: c.bus === MASTER_BUS ? undefined : { bus: c.bus, label: this.labelOf(c.bus), db: ch.sendDB ?? null },
      fx: this.adapter.listFxReturns().map((fx) => {
        const db = this.fxSends.get(`${fx.key}:${key}`);
        return {
          key: fx.key,
          name: fx.name,
          db: db === undefined || !Number.isFinite(db) ? null : round1(db),
          inRoom: this.fxInRoom.get(fx.key) ?? false,
          allowed: this.canEditFx(ctx.user, fx.key),
        };
      }),
      otherAuxes,
      levelDB: ch.rawDB,
      enabled: ch.enabled,
      targetDB: ch.targetDB,
      status: ch.status,
      preamp: this.preamps.has(key)
        ? {
            ...this.preamps.get(key)!,
            gainAllowed: ctx.user.role === 'admin' || canUseBus(ctx.user, MASTER_BUS),
            phantomAllowed: ctx.user.role === 'admin',
          }
        : undefined,
      rta: this.analysisSnapshot(now)?.rta[key],
      muted: ch.muted,
      identified: this.identityOf(key),
      voiceMark: this.persisted.voices?.[key],
      voiceAllowed: this.canMarkVoice(ctx.user),
      eq: this.eqRaw.has(key) ? { ...this.eqState(key)!, allowed: this.canEditEq(ctx.user) } : undefined,
      eqAdvice: this.engine?.eqAdviceFor(key, this.eqState(key)),
    };
  }

  // ---------- internos ----------

  private sim(): SimulatorAdapter | undefined {
    return this.adapter instanceof SimulatorAdapter ? this.adapter : undefined;
  }

  private event(text: string, mergeKey?: string): void {
    const now = Date.now();
    const last = this.events[this.events.length - 1];
    if (mergeKey && last?.mergeKey === mergeKey && now - last.t < EVENT_MERGE_MS) {
      last.t = now;
      last.text = text;
      return;
    }
    this.events.push({ t: now, text, mergeKey });
    if (this.events.length > MAX_EVENTS * 2) this.events.splice(0, MAX_EVENTS);
    console.log(`[${new Date(now).toLocaleTimeString('pt-BR')}] ${text}`);
  }

  private persistController(c: BusController): void {
    this.persisted.auxes[String(c.bus)] = c.leveler.exportPersisted();
    (this.persisted.fxFollow ??= {})[String(c.bus)] = c.follower.exportFollow();
    (this.persisted.modes ??= {})[String(c.bus)] = c.mode;
  }

  private persistIfDirty(): void {
    if (!this.dirty || !this.wired) return;
    this.dirty = false;
    for (const c of this.controllers.values()) this.persistController(c);
    this.store.save(this.persisted);
  }
}

function fromWire(db: WireDB): number {
  return typeof db === 'number' && Number.isFinite(db) ? Math.max(-80, Math.min(10, db)) : Number.NEGATIVE_INFINITY;
}

function fmt(db: number): string {
  return Number.isFinite(db) ? db.toFixed(1) : '-∞';
}

/** Métodos do MixerAdapter que escrevem na mesa (barrados com o bypass ligado). */
const MIXER_WRITES = new Set(['setSendDB', 'setSendMute', 'setEqRaw', 'setFxSendDB', 'setGainDB', 'setPhantom', 'setBusMasterDB', 'testWrite']);

/** Tempos de análise oferecidos na tela (s). */
const AVERAGING_OPTIONS = [5, 10, 20, 30, 60];

/** Liberação de risco vale por 10 minutos. */
/** Quantas cenas (atalhos de preset) cada saída tem. */
const SCENE_SLOTS = 6;

/** Por quanto tempo uma liberação de risco vale (minutos; o 1º é o padrão). */
const RISK_ACK_MINUTES = [10, 60, 180];

/** Comandos que mexem no canal inteiro (salão, live e fones juntos). */
const CHANNEL_WIDE_COMMANDS = new Set<Command['type']>(['setEq', 'eq.apply', 'setGain', 'setPhantom', 'setFxSend']);

/** Comandos que mexem só numa saída: passam se a saída estiver na exceção do bypass. */
const BUS_SCOPED_COMMANDS = new Set<Command['type']>(['setSend', 'setMute', 'setBusMaster', 'restore', 'preset.load']);

/** Comandos do painel que mexeriam na mesa (recusados com o bypass ligado). */
const WRITE_COMMANDS = new Set<Command['type']>([
  'setSend',
  'setMute',
  'setEq',
  'eq.apply',
  'setBusMaster',
  'setFxSend',
  'setGain',
  'setPhantom',
  'preset.load',
  'restore',
  'conn.writeTest',
]);

const EQ_BAND_NAME: Record<string, string> = { b1: 'banda 1', b2: 'banda 2', b3: 'banda 3', b4: 'banda 4' };

function eqParamLabel(param: string): string {
  if (param === 'bypass') return 'bypass';
  if (param === 'hpf.freq') return 'passa-altas';
  const [band, what] = param.split('.');
  return `${EQ_BAND_NAME[band] ?? band} ${what === 'freq' ? 'frequência' : what === 'gain' ? 'ganho' : 'Q'}`;
}

function eqValueLabel(param: string, value: number): string {
  if (param === 'bypass') return value ? 'ligado (EQ desligado)' : 'desligado (EQ ligado)';
  if (param.endsWith('.gain')) return `${value > 0 ? '+' : ''}${value.toFixed(1)} dB`;
  if (param.endsWith('.q')) return value.toFixed(2);
  return value >= 1000 ? `${(value / 1000).toFixed(1)} kHz` : `${Math.round(value)} Hz`;
}

function clampDelta(delta: number): number {
  return Number.isFinite(delta) ? Math.max(-12, Math.min(12, delta)) : 0;
}

function easeInOut(x: number): number {
  return x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`sem resposta em ${ms / 1000} s`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/** Desliga um adaptador sem travar o programa se a mesa não responder. */
function safeDisconnect(adapter: MixerAdapter): Promise<void> {
  return withTimeout(adapter.disconnect(), 3000).catch(() => undefined);
}

/** Nome de dispositivo de áudio aceitável para passar ao ffmpeg. */
function validDevice(device: string): boolean {
  return device.length > 0 && device.length <= 200 && !/["\r\n]/.test(device);
}

/** Configuração completa a partir do que foi salvo (campos novos ganham o valor padrão). */
export function mergeAdvanced(saved?: Partial<AdvancedSettings>): AdvancedSettings {
  const d = structuredClone(DEFAULT_ADVANCED);
  if (!saved) return d;
  return {
    feedback: saved.feedback ?? d.feedback,
    noise: saved.noise ?? d.noise,
    rta: saved.rta ?? d.rta,
    moment: { ...d.moment, ...saved.moment, roles: { ...saved.moment?.roles }, auto: { ...saved.moment?.auto } },
    loudness: { ...d.loudness, ...saved.loudness },
    obs: { ...d.obs, ...saved.obs },
  };
}

/** Aplica só os campos válidos de uma alteração vinda do painel. Senha do OBS vazia = mantém a atual. */
export function sanitizeAdvancedPatch(patch: Partial<AdvancedSettings>, current: AdvancedSettings): AdvancedSettings {
  const next = structuredClone(current);
  if (typeof patch.feedback === 'boolean') next.feedback = patch.feedback;
  if (typeof patch.noise === 'boolean') next.noise = patch.noise;
  if (typeof patch.rta === 'boolean') next.rta = patch.rta;
  if (patch.moment && typeof patch.moment.enabled === 'boolean') next.moment.enabled = patch.moment.enabled;
  const l = patch.loudness;
  if (l) {
    if (typeof l.enabled === 'boolean') next.loudness.enabled = l.enabled;
    if (l.source === 'usb' || l.source === 'device') next.loudness.source = l.source;
    if (Number.isInteger(l.left) && l.left >= 1 && l.left <= 32) next.loudness.left = l.left;
    if (Number.isInteger(l.right) && l.right >= 1 && l.right <= 32) next.loudness.right = l.right;
    if (typeof l.device === 'string') next.loudness.device = l.device.trim();
    if (Number.isFinite(l.target) && l.target >= -30 && l.target <= -5) next.loudness.target = l.target;
  }
  const o = patch.obs;
  if (o) {
    if (typeof o.enabled === 'boolean') next.obs.enabled = o.enabled;
    if (typeof o.host === 'string' && /^[A-Za-z0-9.-]{1,253}$/.test(o.host.trim())) next.obs.host = o.host.trim();
    if (Number.isInteger(o.port) && o.port > 0 && o.port < 65536) next.obs.port = o.port;
    if (typeof o.password === 'string' && o.password !== '') next.obs.password = o.password.slice(0, 200);
    if (typeof o.input === 'string') next.obs.input = o.input.slice(0, 200);
  }
  return next;
}
