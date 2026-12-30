/** H53-04: only verified option widgets; no Muse ids, paths, state or executable payload leave main. */
export interface MuseChoice { options: string[] }
/** Read-only summary of non-option interactive widgets (e.g. approval/permission prompts) so API/MCP agents detect them. */
export interface MusePendingWidget { kind: string; title?: string; count: number }
export function publicMuseText(text: string): string { return text.replace(/\[\[hatch_widget:[^\]\n]+\]\]/g, "").trim(); }
export function readMuseChoices(raw: unknown): MuseChoice[] {
  if (!Array.isArray(raw)) return [];
  const out: MuseChoice[] = [];
  for (const w of raw.slice(0, 20)) {
    if (!w || typeof w !== "object" || w.kind !== "option" || !w.data || !Array.isArray(w.data.options)) continue;
    const opts: unknown[] = w.data.options;
    if (!opts.length || opts.length > 20 || opts.some(x => typeof x !== "string" || !x.trim() || x.length > 2000)) continue;
    out.push({ options: [...new Set(opts as string[])] });
  }
  return out;
}
const WIDGET_KIND_RE = /^[a-zA-Z0-9_.:-]{1,50}$/;
// eslint-disable-next-line no-control-regex
const CTRL_RE = /[\u0000-\u001f\u007f]+/g;
function widgetTitle(w: Record<string, unknown>): string | undefined {
  const data = w.data && typeof w.data === "object" && !Array.isArray(w.data) ? (w.data as Record<string, unknown>) : null;
  for (const cand of [w.title, w.label, data?.title, data?.label, data?.prompt, data?.message]) {
    if (typeof cand === "string") {
      const clean = cand.replace(CTRL_RE, " ").replace(/\s+/g, " ").trim().slice(0, 200);
      if (clean) return clean;
    }
  }
  return undefined;
}
/** Extracts sanitized non-option widget summaries without exposing internal Muse ids, paths or executable payloads. */
export function readPendingWidgets(raw: unknown): MusePendingWidget[] {
  if (!Array.isArray(raw)) return [];
  const byKey = new Map<string, MusePendingWidget>();
  for (const w of raw.slice(0, 20)) {
    if (!w || typeof w !== "object" || Array.isArray(w)) continue;
    const rec = w as Record<string, unknown>;
    if (typeof rec.kind !== "string" || rec.kind === "option" || !WIDGET_KIND_RE.test(rec.kind)) continue;
    const title = widgetTitle(rec);
    const key = `${rec.kind}\0${title ?? ""}`;
    const prev = byKey.get(key);
    if (prev) prev.count++;
    else byKey.set(key, title ? { kind: rec.kind, title, count: 1 } : { kind: rec.kind, count: 1 });
  }
  return [...byKey.values()];
}
