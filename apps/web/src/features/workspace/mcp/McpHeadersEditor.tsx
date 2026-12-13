import { MCP_LIMITS, validMcpHeaders } from "@parallax/shared";
import { MaskedSecretInput } from "../shared/MaskedSecretInput.tsx";
import { OaButton, OaInput } from "../shared/Primitives.tsx";

type Header = { id: number; name: string; value: string };
// null preserves the saved set, [] explicitly clears it. No placeholder is a value.
export type HeaderDraft = Header[] | null;
export function headerValues(rows: HeaderDraft) {
  return rows && Object.fromEntries(rows.map(row => [row.name.trim(), row.value]));
}
export function validHeaders(rows: HeaderDraft) {
  const values = headerValues(rows);
  return !rows || (!!values && Object.keys(values).length === rows.length && validMcpHeaders(values));
}

export function McpHeadersEditor({ saved, rows, change, allocate, error }: {
  saved: readonly string[]; rows: HeaderDraft; change: (next: HeaderDraft) => void;
  allocate: () => number; error: string | null;
}) {
  const update = (id: number, patch: Partial<Header>) => change((rows ?? []).map(row => row.id === id ? { ...row, ...patch } : row));
  return (
    <section className="space-y-3" aria-label="自定义请求头">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-oa-meta">自定义请求头（可选 · 最多 {MCP_LIMITS.headers} 项）</span>
        <div className="flex flex-wrap gap-2">
          {saved.length > 0 && rows === null ? (
            <OaButton size="sm" variant="ghost" data-testid="mcp-clear-headers" onClick={() => change([])}>清空已存请求头</OaButton>
          ) : null}
          {rows !== null ? <OaButton size="sm" variant="ghost" onClick={() => change(null)}>取消更改</OaButton> : null}
          <OaButton size="sm" variant="secondary" data-testid="mcp-add-header" disabled={rows?.length === MCP_LIMITS.headers}
            onClick={() => change([...(rows ?? []), { id: allocate(), name: "", value: "" }])}>添加请求头</OaButton>
        </div>
      </div>
      {saved.length > 0 ? <p className="break-all text-oa-micro text-[var(--oa-ink-3)]">
        已保存：{saved.join("、")}。{rows === null ? "值已隐藏。编辑时须重新填写全部请求头。" : rows.length ? "保存后将替换全部请求头。" : "保存后将清空全部请求头。"}
      </p> : null}
      {rows?.map((row, i) => (
        <div key={row.id} className="grid items-end gap-2 sm:grid-cols-[1fr_1fr_auto]">
          <OaInput aria-label="请求头名称" data-testid={`mcp-header-key-${i}`} placeholder="例如 x-api-key" value={row.name}
            autoComplete="off" spellCheck={false} onChange={e => update(row.id, { name: e.target.value })} />
          <MaskedSecretInput label="请求头值" testId={`mcp-header-value-${i}`} value={row.value} onChange={value => update(row.id, { value })} />
          <OaButton variant="ghost" size="sm" onClick={() => change(rows.filter(r => r.id !== row.id))}>移除</OaButton>
        </div>
      ))}
      {error ? <p role="alert" className="text-oa-micro text-[var(--oa-danger)]">{error}</p> : null}
    </section>
  );
}
