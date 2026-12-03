/**
 * Configuração da pausa automática por chip desconectado.
 * Padrão seguro: desligada e, quando ligada, em simulação até alguém definir DRY_RUN="false".
 */
export interface GuardConfig {
  enabled: boolean;
  dryRun: boolean;
  confirmations: number;
  massThreshold: number;
  massWindowMs: number;
  /** Idade máxima da última confirmação de queda para permitir escrita na Meta. */
  maxEvidenceAgeMs: number;
  enforceIntervalMs: number;
  conflictCount: number;
  conflictWindowMs: number;
  maxAttempts: number;
  maxWritesPerRun: number;
  graphVersion: string;
  notifyInDryRun: boolean;
}

export type EnvGet = (name: string) => string | undefined;

const MIN = 60_000;

function int(v: string | undefined, fallback: number, min: number): number {
  const n = Number(v);
  return v && Number.isInteger(n) && n >= min ? n : fallback;
}

export function loadGuardConfig(env: EnvGet): GuardConfig {
  const version = env("META_CHIP_GUARD_GRAPH_VERSION") ?? "";
  return {
    enabled: env("META_CHIP_GUARD_ENABLED") === "true",
    // só o texto exato "false" desliga a simulação
    dryRun: env("META_CHIP_GUARD_DRY_RUN") !== "false",
    // menos que 4 nunca é aceito
    confirmations: int(env("META_CHIP_GUARD_CONFIRMATIONS"), 4, 4),
    massThreshold: int(env("META_CHIP_GUARD_MASS_DISCONNECT_THRESHOLD"), 4, 2),
    massWindowMs: int(env("META_CHIP_GUARD_MASS_DISCONNECT_WINDOW_MINUTES"), 10, 1) * MIN,
    maxEvidenceAgeMs: 5 * MIN,
    enforceIntervalMs: 5 * MIN,
    conflictCount: 3,
    conflictWindowMs: 60 * MIN,
    maxAttempts: 5,
    maxWritesPerRun: int(env("META_CHIP_GUARD_MAX_WRITES_PER_RUN"), 15, 1),
    graphVersion: /^v\d{2}\.\d$/.test(version) ? version : "v27.0",
    notifyInDryRun: env("META_CHIP_GUARD_DRY_RUN_NOTIFY") === "true",
  };
}
// META_CHIP_GUARD_AUTO_REACTIVATE não é lido de propósito: reativação automática não existe neste código.
