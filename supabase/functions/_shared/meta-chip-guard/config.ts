/** Configuração do guard. Desligado e em simulação por padrão: só o valor exato libera. */
export interface GuardConfig {
  enabled: boolean;
  dryRun: boolean;
  /** respostas explícitas consecutivas de desconexão (anti-oscilação, ANTES da confirmação). Nunca menos de 4. */
  confirmations: number;
  /** apenas ALERTA de queda em massa: nunca bloqueia pausa */
  massThreshold: number;
  massWindowMs: number;
  /** o executor só age se o heartbeat observou a conexão neste intervalo */
  maxEvidenceAgeMs: number;
  /** intervalo mínimo entre rondas de proteção da mesma intenção */
  enforceIntervalMs: number;
  /** re-pausas na janela que disparam o alerta crítico (a proteção continua) */
  conflictCount: number;
  conflictWindowMs: number;
  /** orçamento de tempo de uma execução; o restante segue na próxima */
  runBudgetMs: number;
  graphVersion: string;
  notifyInDryRun: boolean;
}

export function loadGuardConfig(env: (name: string) => string | undefined): GuardConfig {
  const num = (name: string, fallback: number, min: number) => {
    const v = Number(env(name));
    return Number.isInteger(v) && v >= min ? v : fallback;
  };
  const version = env("META_CHIP_GUARD_GRAPH_VERSION") ?? "";
  return {
    enabled: env("META_CHIP_GUARD_ENABLED") === "true",
    dryRun: env("META_CHIP_GUARD_DRY_RUN") !== "false",
    confirmations: num("META_CHIP_GUARD_CONFIRMATIONS", 4, 4),
    massThreshold: num("META_CHIP_GUARD_MASS_DISCONNECT_THRESHOLD", 4, 2),
    massWindowMs: num("META_CHIP_GUARD_MASS_DISCONNECT_WINDOW_MINUTES", 10, 1) * 60_000,
    maxEvidenceAgeMs: 10 * 60_000,
    enforceIntervalMs: 30_000,
    conflictCount: 3,
    conflictWindowMs: 60 * 60_000,
    runBudgetMs: 60_000,
    graphVersion: /^v\d+\.\d+$/.test(version) ? version : "v27.0",
    notifyInDryRun: env("META_CHIP_GUARD_NOTIFY_IN_DRY_RUN") === "true",
  };
}
