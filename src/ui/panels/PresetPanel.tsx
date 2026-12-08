import { useMemo, useState } from 'react';
import type { OrderParams } from '../../engine/types.ts';
import { loadUserPresets, saveUserPresets, type UserPreset } from '../../store/storage.ts';
import { BUILTIN_PRESETS, PRESET_TARGETS } from '../presetsData.ts';
import { allowedTargetsOf, fieldsOf, readValue, resolvePath } from '../presetFields.ts';
import { sanitizePatch } from '../../ai/params.ts';

interface Props {
  params: OrderParams;
  onChange: (path: string, value: unknown) => void;
  onClose: () => void;
  onToast: (msg: string) => void;
}

const TARGET_LABEL: Record<string, string> = {
  inner: '内页',
  liner: '衬纸',
  cover: '封面',
  back: '封底',
  gray: '灰板',
  misc: '线圈 / 装订 / 包装',
  waste: '固定杂费与损耗',
  profit: '利润与税',
};

type Filter = 'all' | 'mine' | 'builtin';

interface EditorState {
  mode: 'create' | 'edit';
  id?: string;
  name: string;
  group: string;
  desc: string;
  /** 选中的相对字段名 */
  picked: string[];
}

const fmtMm = (m: number) => String(Math.round(m * 1000));

export function PresetPanel({ params, onChange, onClose, onToast }: Props) {
  const [target, setTarget] = useState('inner');
  const [filter, setFilter] = useState<Filter>('all');
  const [userPresets, setUserPresets] = useState<UserPreset[]>(() => loadUserPresets());
  const [editor, setEditor] = useState<EditorState | null>(null);

  const fields = fieldsOf(target);

  const groups = useMemo(() => {
    const list =
      filter === 'builtin' ? BUILTIN_PRESETS : filter === 'mine' ? userPresets : [...userPresets, ...BUILTIN_PRESETS];
    const map = new Map<string, UserPreset[]>();
    for (const p of list) {
      const arr = map.get(p.group) ?? [];
      arr.push(p);
      map.set(p.group, arr);
    }
    return Array.from(map.entries());
  }, [filter, userPresets]);

  /** 当前模块的字段概况，套用前让用户知道自己会改到什么 */
  const currentText = (() => {
    switch (target) {
      case 'inner':
      case 'liner':
      case 'cover':
      case 'back': {
        const m = params[target];
        const parts = [`${fmtMm(m.len)}×${fmtMm(m.wid)}mm`, `${m.gram}g`, `${m.sheets}张`, `${m.imposition}拼`];
        if (target === 'cover' || target === 'back') {
          const p = params[target];
          const procs = [p.laminate ? '覆膜' : '', p.foil ? '烫金' : '', p.uv ? 'UV' : ''].filter(Boolean);
          if (procs.length) parts.push(procs.join('/'));
        }
        return parts.join(' · ');
      }
      case 'gray':
        return `${fmtMm(params.gray.len)}×${fmtMm(params.gray.wid)}mm · ${params.gray.gram}g · ${params.gray.sheetsPerBook}块`;
      case 'misc':
        return `线圈 ${params.misc.coilPrice} 元/个 · 装订 ${params.misc.bindingFee} 元/本 · 包装 ${params.misc.packagingFee} 元/本`;
      default:
        return '';
    }
  })();

  const persist = (next: UserPreset[]): boolean => {
    try {
      saveUserPresets(next);
    } catch {
      onToast('保存失败：本机存储不可用或空间已满');
      return false;
    }
    setUserPresets(next);
    return true;
  };

  const apply = (preset: UserPreset) => {
    const rels = preset.values.map((v) => v.path);
    const targets = allowedTargetsOf(rels);
    if (!targets.includes(target)) {
      onToast(
        targets.length
          ? `该预设只适用于：${targets.map((t) => TARGET_LABEL[t] ?? t).join(' / ')}`
          : '该预设的字段与任何模块都不匹配',
      );
      return;
    }
    const patch: Record<string, unknown> = {};
    for (const v of preset.values) {
      const full = resolvePath(target, v.path);
      if (!full) continue;
      const segs = full.split('.');
      const head = segs[0];
      const tail = segs.slice(1).join('.');
      const box = (patch[head] ??= {}) as Record<string, unknown>;
      box[tail] = v.value;
    }
    // 套用前先过一遍合法性校验（越界值 / 非法类型一律丢弃，不会把报价拖进阻断态）
    const clean = sanitizePatch(patch);
    const keys = Object.keys(clean);
    if (!keys.length) {
      onToast('该预设的数值不在允许范围内，已忽略');
      return;
    }
    for (const k of keys) onChange(k, clean[k]);
    onToast(`已把「${preset.name}」应用到${TARGET_LABEL[target] ?? target}（${keys.length} 项）`);
  };

  const openCreate = () => {
    setEditor({
      mode: 'create',
      name: '',
      group: `${TARGET_LABEL[target] ?? target} · 自定义`,
      desc: '',
      picked: fields.map((f) => f.rel),
    });
  };

  const openEdit = (p: UserPreset) => {
    setEditor({
      mode: 'edit',
      id: p.id,
      name: p.name,
      group: p.group,
      desc: p.desc ?? '',
      picked: p.values.map((v) => v.path),
    });
  };

  const togglePick = (rel: string) => {
    setEditor((e) => {
      if (!e) return e;
      return { ...e, picked: e.picked.includes(rel) ? e.picked.filter((x) => x !== rel) : [...e.picked, rel] };
    });
  };

  const saveEditor = () => {
    if (!editor) return;
    const name = editor.name.trim();
    if (!name) {
      onToast('先给预设起个名字');
      return;
    }
    const avail = new Set(fields.map((f) => f.rel));
    const picked = editor.picked.filter((r) => avail.has(r));
    if (!picked.length) {
      onToast('至少勾选一个要保存的字段');
      return;
    }
    const old = editor.mode === 'edit' ? userPresets.find((p) => p.id === editor.id) : undefined;
    const values: UserPreset['values'] = [];
    for (const rel of picked) {
      let value: number | string | boolean | undefined;
      if (old) {
        // 编辑时沿用原值，避免「打开编辑就又抓一遍当前参数」
        value = old.values.find((v) => v.path === rel)?.value;
      } else {
        const full = fields.find((f) => f.rel === rel)?.path;
        if (!full) continue;
        const raw = readValue(params, full);
        if (typeof raw === 'number' || typeof raw === 'string' || typeof raw === 'boolean') value = raw;
      }
      if (value !== undefined) values.push({ path: rel, value });
    }
    if (!values.length) {
      onToast('没有取到可保存的值');
      return;
    }
    const group = editor.group.trim() || `${TARGET_LABEL[target] ?? target} · 自定义`;
    const desc = editor.desc.trim() || undefined;

    const next: UserPreset[] = old
      ? userPresets.map((p) => (p.id === old.id ? { ...p, name, group, desc, target, values } : p))
      : [{ id: `u-${Date.now().toString(36)}`, name, group, desc, target, values, builtin: false }, ...userPresets];

    if (!persist(next)) return;
    setEditor(null);
    onToast(old ? `预设「${name}」已更新` : `已保存预设「${name}」`);
  };

  const remove = (p: UserPreset) => {
    if (!window.confirm(`删除预设「${p.name}」？内置预设不受影响。`)) return;
    if (!persist(userPresets.filter((x) => x.id !== p.id))) return;
    onToast(`已删除「${p.name}」`);
  };

  const groupSuggestions = useMemo(() => {
    const set = new Set<string>([...userPresets, ...BUILTIN_PRESETS].map((p) => p.group));
    return Array.from(set);
  }, [userPresets]);

  return (
    <div className="overlay" onClick={onClose}>
      <div className="sheet" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="预设库">
        <div className="sheet-head">
          <span className="sheet-title">
            <span className="bracket">PRESETS</span>
            常用参数档位
          </span>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            ✕
          </button>
        </div>

        <div className="sheet-body">
          <div className="setting-row" style={{ borderBottom: '1px solid var(--hair)' }}>
            <span className="label">应用到</span>
            <div className="field">
              <div className="field-box">
                <select
                  value={target}
                  onChange={(e) => {
                    const next = e.target.value;
                    setTarget(next);
                    // 新建表单跟着目标模块换字段清单，避免勾了一堆不存在的字段
                    setEditor((ed) => (ed && ed.mode === 'create' ? { ...ed, picked: fieldsOf(next).map((f) => f.rel) } : ed));
                  }}
                >
                  {PRESET_TARGETS.map((t) => (
                    <option key={t.value} value={t.value}>
                      {t.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </div>

          <div className="btn-row" style={{ marginTop: 10, alignItems: 'center' }}>
            <button type="button" className="btn btn-accent" onClick={openCreate}>
              从当前参数保存为预设
            </button>
            <span className="chip" style={{ alignSelf: 'center' }}>
              {filter === 'mine' ? `${userPresets.length} 个自定义` : `${userPresets.length} 自定义 / ${BUILTIN_PRESETS.length} 内置`}
            </span>
            <div style={{ marginLeft: 'auto', display: 'flex', gap: 4 }}>
              {(
                [
                  ['all', '全部'],
                  ['mine', '我的'],
                  ['builtin', '内置'],
                ] as Array<[Filter, string]>
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={`btn${filter === key ? ' btn-solid' : ' btn-ghost'}`}
                  onClick={() => setFilter(key)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {editor && (
            <div style={{ border: '1px solid var(--hair)', padding: '12px 14px', marginTop: 12 }}>
              <div className="label" style={{ marginBottom: 6, color: 'var(--accent)' }}>
                {editor.mode === 'edit' ? `编辑预设 · ${TARGET_LABEL[target] ?? target}` : `从当前参数保存 · ${TARGET_LABEL[target] ?? target}`}
              </div>
              <div className="setting-row">
                <span className="label">名称</span>
                <div className="field">
                  <div className="field-box">
                    <input
                      type="text"
                      value={editor.name}
                      placeholder="例：双胶纸 80g 内页"
                      onChange={(e) => setEditor({ ...editor, name: e.target.value })}
                    />
                  </div>
                </div>
              </div>
              <div className="setting-row">
                <span className="label">分组</span>
                <div className="field">
                  <div className="field-box">
                    <input
                      type="text"
                      value={editor.group}
                      list="preset-groups"
                      placeholder="可选，留空自动归入本模块"
                      onChange={(e) => setEditor({ ...editor, group: e.target.value })}
                    />
                  </div>
                  <datalist id="preset-groups">
                    {groupSuggestions.map((g) => (
                      <option key={g} value={g} />
                    ))}
                  </datalist>
                </div>
              </div>
              <div className="setting-row">
                <span className="label">备注</span>
                <div className="field">
                  <div className="field-box">
                    <input
                      type="text"
                      value={editor.desc}
                      placeholder="可选，如「客户指定纸」"
                      onChange={(e) => setEditor({ ...editor, desc: e.target.value })}
                    />
                  </div>
                </div>
              </div>

              <div className="label" style={{ marginTop: 10, marginBottom: 4 }}>
                要保存的字段（{editor.picked.length}/{fields.length}）
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 4 }}>
                {fields.map((f) => (
                  <label className="check" key={f.rel}>
                    <input
                      type="checkbox"
                      checked={editor.picked.includes(f.rel)}
                      onChange={() => togglePick(f.rel)}
                    />
                    <span className="check-text">{f.label}</span>
                  </label>
                ))}
              </div>

              <div className="btn-row" style={{ marginTop: 10 }}>
                <button type="button" className="btn btn-solid" onClick={saveEditor}>
                  {editor.mode === 'edit' ? '保存修改' : '保存为预设'}
                </button>
                <button type="button" className="btn" onClick={() => setEditor(null)}>
                  取消
                </button>
              </div>
            </div>
          )}

          {groups.length === 0 && (
            <div className="empty" style={{ padding: '18px 0' }}>
              还没有自定义预设。点「从当前参数保存为预设」新建一个。
            </div>
          )}

          {groups.map(([group, list]) => (
            <div key={group} style={{ marginTop: 14 }}>
              <div className="label" style={{ marginBottom: 6 }}>
                {group}
              </div>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(170px, 1fr))',
                  gap: 8,
                }}
              >
                {list.map((p) => {
                  const allowed = allowedTargetsOf(p.values.map((v) => v.path));
                  const usable = allowed.includes(target);
                  return (
                    <div
                      key={p.id}
                      style={{
                        border: '1px solid var(--hair)',
                        padding: '8px 10px',
                        background: usable ? 'var(--field-bg)' : 'transparent',
                        opacity: usable ? 1 : 0.52,
                      }}
                    >
                      <button
                        type="button"
                        className="btn btn-ghost"
                        disabled={!usable}
                        onClick={() => apply(p)}
                        title={usable ? undefined : `该预设只适用于：${allowed.map((a) => TARGET_LABEL[a] ?? a).join(' / ') || '无匹配模块'}`}
                        style={{
                          width: '100%',
                          justifyContent: 'flex-start',
                          flexDirection: 'column',
                          alignItems: 'flex-start',
                          gap: 2,
                          padding: 0,
                          border: 0,
                          minHeight: 0,
                          textAlign: 'left',
                        }}
                      >
                        <span style={{ fontSize: 12.5, fontFamily: 'var(--serif)' }}>{p.name}</span>
                        {p.desc && <span style={{ fontSize: 10.5, color: 'var(--ink-3)' }}>{p.desc}</span>}
                        <span style={{ fontSize: 10, color: 'var(--ink-3)' }}>{p.values.length} 项 · 点击套用</span>
                      </button>
                      {!p.builtin && (
                        <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                          <button type="button" className="btn btn-ghost" style={{ padding: '2px 8px' }} onClick={() => openEdit(p)}>
                            编辑
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost is-danger"
                            style={{ padding: '2px 8px' }}
                            onClick={() => remove(p)}
                          >
                            删除
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}

          <div className="note" style={{ marginTop: 16 }}>
            <span className="note-mark" />
            <span>
              当前{TARGET_LABEL[target] ?? target}：{currentText}
              <br />
              套用只写本预设包含的字段，其余参数保持不动；所有写入都会先过合法性校验。自定义预设存在本机（随备份导入导出）。
            </span>
          </div>
        </div>

        <div className="sheet-foot">
          <button type="button" className="btn btn-solid" onClick={onClose}>
            完成
          </button>
        </div>
      </div>
    </div>
  );
}
