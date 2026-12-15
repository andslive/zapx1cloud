// Upload ao Supabase Storage com progresso (XMLHttpRequest), usado só pelo bloco DOCUMENTO.
// Replica o formato do supabase-js (multipart: cacheControl + arquivo, x-upsert) para manter
// o mesmo cache-control (max-age=3600) dos objetos existentes. Não faz retry automático.
export interface ProgressUploadOptions {
  supabaseUrl: string;
  apiKey: string;
  accessToken: string;
  bucket: string;
  path: string;
  file: Blob;
  upsert?: boolean;
  cacheControl?: string;
  onProgress?: (percent: number) => void;
  signal?: AbortSignal;
  /** Sem atividade de rede por este tempo = falha (padrão 120 s). */
  timeoutMs?: number;
  xhrFactory?: () => XMLHttpRequest;
}

export function encodeStoragePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

export function uploadWithProgress(o: ProgressUploadOptions): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = o.xhrFactory ? o.xhrFactory() : new XMLHttpRequest();
    const url = `${o.supabaseUrl.replace(/\/$/, "")}/storage/v1/object/${encodeURIComponent(o.bucket)}/${encodeStoragePath(o.path)}`;
    const body = new FormData();
    body.append("cacheControl", o.cacheControl ?? "3600");
    body.append("", o.file);

    xhr.open("POST", url, true);
    xhr.setRequestHeader("Authorization", `Bearer ${o.accessToken}`);
    xhr.setRequestHeader("apikey", o.apiKey);
    xhr.setRequestHeader("x-upsert", String(o.upsert ?? false));
    xhr.timeout = o.timeoutMs ?? 120_000;

    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && o.onProgress) o.onProgress(Math.min(100, Math.round((e.loaded / e.total) * 100)));
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        o.onProgress?.(100);
        resolve();
        return;
      }
      let detail = "";
      try {
        const j = JSON.parse(xhr.responseText || "{}");
        detail = j.message || j.error || "";
      } catch { /* corpo não-JSON */ }
      reject(new Error(`Falha no armazenamento (HTTP ${xhr.status})${detail ? `: ${detail}` : ""}`));
    };
    xhr.onerror = () => reject(new Error("Falha de rede durante o envio do arquivo"));
    xhr.ontimeout = () => reject(new Error("Tempo esgotado durante o envio do arquivo"));
    xhr.onabort = () => reject(new Error("Envio cancelado"));

    if (o.signal) {
      if (o.signal.aborted) {
        reject(new Error("Envio cancelado"));
        return;
      }
      o.signal.addEventListener("abort", () => xhr.abort(), { once: true });
    }
    xhr.send(body);
  });
}
