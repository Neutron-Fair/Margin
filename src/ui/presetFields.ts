import { MODULES } from './schema.ts';

/**
 * 预设字段映射
 *
 * 预设（`UserPreset.values`）里存的 path 是**相对模块**的（`gram` / `len` / `laminate`），
 * 而写回参数要的是完整路径（`cover.gram`）。这里统一做这层映射，
 * 顺带回答「这个预设能套到哪些模块」——依据是 schema 里真实存在的字段交集，
 * 而不是手写 if-else（旧实现只认克重/吨价、烫金/UV 单价、装订三项，其它一律当万能预设）。
 */

export interface ModuleFieldRef {
  /** 相对路径（预设里存的就是它） */
  rel: string;
  /** 完整参数路径（如 cover.gram） */
  path: string;
  label: string;
}

const CACHE = new Map<string, ModuleFieldRef[]>();

const relOf = (path: string): string => path.slice(path.indexOf('.') + 1);

export function fieldsOf(moduleId: string): ModuleFieldRef[] {
  const hit = CACHE.get(moduleId);
  if (hit) return hit;
  const def = MODULES.find((m) => m.id === moduleId);
  if (!def) return [];
  const out: ModuleFieldRef[] = [];
  for (const f of def.fields) {
    out.push({ rel: relOf(f.path), path: f.path, label: f.label });
  }
  for (const p of def.process ?? []) {
    out.push({ rel: relOf(p.path), path: p.path, label: p.label });
    if (p.pricePath) {
      out.push({ rel: relOf(p.pricePath), path: p.pricePath, label: p.priceLabel ?? '单价' });
    }
  }
  CACHE.set(moduleId, out);
  return out;
}

/** 相对路径 → 该模块的完整路径；不存在返回 undefined */
export function resolvePath(moduleId: string, rel: string): string | undefined {
  return fieldsOf(moduleId).find((f) => f.rel === rel)?.path;
}

/** 一个预设的全部相对字段都能被哪些模块完整承接 */
export function allowedTargetsOf(rels: string[]): string[] {
  if (!rels.length) return [];
  return MODULES.map((m) => m.id).filter((id) => {
    const set = new Set(fieldsOf(id).map((f) => f.rel));
    return rels.every((r) => set.has(r));
  });
}

/** 该模块在「当前参数」里的值（用于从当前参数保存预设） */
export function readValue(params: unknown, path: string): unknown {
  const segs = path.split('.');
  let cur: unknown = params;
  for (const s of segs) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[s];
  }
  return cur;
}
