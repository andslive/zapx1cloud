/**
 * Identificação de chip em nome de campanha e vínculo explícito instância ↔ código publicitário.
 * Códigos são literais ("01" ≠ "1"): CHIP01-CO e CHIP1-ALMIRO são chips diferentes.
 */
export interface NameCodes {
  codes: string[];
  /** "CHIP17new", "CHIP26novo": número colado a letras. Nunca é vinculado automaticamente. */
  suspicious: string[];
}

export function campaignCodes(name: string): NameCodes {
  const codes = new Set<string>();
  const suspicious = new Set<string>();
  const re = /(?<![A-Za-z0-9])CHIP[ _-]?(\d+)([A-Za-z]*)/gi;
  for (const m of String(name ?? "").matchAll(re)) {
    if (m[2]) suspicious.add(`${m[1]}${m[2]}`);
    else codes.add(m[1]);
  }
  return { codes: [...codes], suspicious: [...suspicious] };
}

/** Só uma SUGESTÃO para revisão humana; nada é pausado sem o código confirmado. */
export function suggestInstanceCode(name: string): { code: string; certain: boolean } | null {
  const m = /^(chip|canal+)[ _-]?(\d+)(.*)$/i.exec(String(name ?? "").trim());
  if (!m) return null;
  const certain = m[1].toLowerCase() === "chip" && (m[3] === "" || m[3].startsWith("-"));
  return { code: m[2], certain };
}

export interface InstanceRef {
  id: string;
  name: string;
  phone_number: string | null;
  archived_at: string | null;
  last_real_whatsapp_state: string | null;
}

export interface ChipCode {
  connection_id: string;
  ad_code: string;
  status: "confirmed" | "suggested" | "blocked";
}

export type Mapping = { ok: true; code: string } | { ok: false; reason: string };

export function resolveMapping(
  connectionId: string,
  codes: ChipCode[],
  instances: InstanceRef[],
  /** conectadas segundo as observações do próprio guard (o cadastro erra em respostas inconclusivas) */
  connectedByGuard: Set<string> = new Set(),
): Mapping {
  const self = instances.find((i) => i.id === connectionId);
  if (!self || self.archived_at) return { ok: false, reason: "instance_archived_or_missing" };
  const own = codes.find((c) => c.connection_id === connectionId);
  if (!own || own.status !== "confirmed") return { ok: false, reason: "no_confirmed_code" };
  if (codes.some((c) => c.connection_id !== connectionId && c.status === "confirmed" && c.ad_code === own.ad_code)) {
    return { ok: false, reason: "code_shared_by_instances" };
  }
  const connected = instances.filter((i) =>
    i.id !== connectionId && !i.archived_at && (i.last_real_whatsapp_state === "CONNECTED" || connectedByGuard.has(i.id))
  );
  if (self.phone_number && connected.some((i) => i.phone_number === self.phone_number)) {
    return { ok: false, reason: "same_phone_connected" };
  }
  // outra instância conectada que "parece" ser o mesmo chip e ainda não foi revisada
  const lookalike = connected.some((i) => {
    const reviewed = codes.find((c) => c.connection_id === i.id);
    if (reviewed) return reviewed.status !== "confirmed" && reviewed.ad_code === own.ad_code;
    return suggestInstanceCode(i.name)?.code === own.ad_code;
  });
  if (lookalike) return { ok: false, reason: "lookalike_instance_connected" };
  return { ok: true, code: own.ad_code };
}
