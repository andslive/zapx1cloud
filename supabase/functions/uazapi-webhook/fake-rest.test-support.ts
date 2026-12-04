// Banco em memória (subconjunto do PostgREST) para os testes de atendimento após reconexão. Só para testes.
export type Row = Record<string, any>;

const read = (row: Row, column: string): unknown => {
  const [head, ...rest] = column.split(/->>|->/);
  return rest.reduce((v: any, k) => v?.[k.replace(/'/g, "")], row[head]);
};
function matches(row: Row, column: string, expr: string): boolean {
  const [op, ...tail] = expr.split(".");
  const value = tail.join(".").replace(/^"|"$/g, "");
  const actual = read(row, column);
  if (op === "not") return !matches(row, column, tail.join("."));
  if (op === "eq") return String(actual ?? "") === value;
  if (op === "neq") return String(actual ?? "") !== value;
  if (op === "is") return value === "null" ? actual == null : String(actual) === value;
  if (op === "in") return value.replace(/^\(|\)$/g, "").split(",").map((v) => v.replace(/^"|"$/g, "")).includes(String(actual));
  if (op === "gt" || op === "gte") return String(actual ?? "") >= value;
  if (op === "lt" || op === "lte") return String(actual ?? "") <= value;
  return true; // cs/like/ilike: irrelevantes para o roteiro
}

export function rest(tables: Record<string, Row[]>, req: Request, url: URL, body: any): Response {
  const [, , , name, rpc] = url.pathname.split("/");
  if (name === "rpc") {
    if (rpc === "evolution_state_clock") return Response.json(new Date().toISOString());
    if (rpc.startsWith("try_acquire") || rpc.startsWith("acquire")) return Response.json(rpc.endsWith("lease") ? crypto.randomUUID() : true);
    return Response.json(null);
  }
  const rows = tables[name] ??= [];
  const filters = [...url.searchParams].filter(([k]) => !["select", "order", "limit", "offset", "on_conflict", "or", "and", "columns"].includes(k));
  let found = rows.filter((row) => filters.every(([k, v]) => matches(row, k, v)));
  if (req.method === "POST") {
    found = (Array.isArray(body) ? body : [body]).map((item: Row) => {
      const row: Row = { id: crypto.randomUUID(), created_at: new Date().toISOString(), ...item };
      // colunas que o banco real preenche por gatilho
      if (name === "webchat_conversations") row.visitor_phone_normalized ??= row.visitor_phone;
      if (name === "leads") row.phone_normalized ??= row.phone;
      rows.push(row);
      return row;
    });
  } else if (req.method === "PATCH") {
    found.forEach((row) => Object.assign(row, body));
  } else if (req.method === "DELETE") {
    tables[name] = rows.filter((row) => !found.includes(row));
  } else {
    const [column, direction] = (url.searchParams.get("order") ?? "").split(".");
    if (column) found = [...found].sort((a, b) => String(a[column]).localeCompare(String(b[column])) * (direction === "desc" ? -1 : 1));
    const limit = Number(url.searchParams.get("limit"));
    if (limit) found = found.slice(0, limit);
  }
  const headers = { "content-range": `0-${found.length}/${found.length}` };
  if (req.method === "HEAD") return new Response(null, { headers });
  if (req.headers.get("accept")?.includes("vnd.pgrst.object")) {
    return found.length === 1
      ? Response.json(found[0])
      : Response.json({ code: "PGRST116", details: "Results contain 0 rows", message: "no rows" }, { status: 406 });
  }
  return Response.json(found, { status: req.method === "POST" ? 201 : 200, headers });
}

