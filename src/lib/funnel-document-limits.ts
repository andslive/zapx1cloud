// Limite de upload do bloco DOCUMENTO do construtor de funis.
// Fonte única: UI ("Até 100MB"), validação no navegador e mensagens de erro leem daqui.
// Não vale para imagem, vídeo e áudio (continuam com o padrão do componente de upload).
export const FUNNEL_DOCUMENT_MAX_MB = 100;
export const FUNNEL_DOCUMENT_MAX_BYTES = FUNNEL_DOCUMENT_MAX_MB * 1024 * 1024;

/** Válido quando 0 < size <= limite (exatamente o limite é aceito). */
export function isWithinSizeLimit(size: number, maxMB: number): boolean {
  return Number.isFinite(size) && size > 0 && size <= maxMB * 1024 * 1024;
}

export function formatMB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(".", ",")} MB`;
}

export function fileTooLargeMessage(fileName: string, size: number, maxMB: number): string {
  return `Arquivo ${fileName} muito grande (${formatMB(size)}). Máximo ${maxMB}MB.`;
}
