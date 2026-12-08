import { useEffect, useMemo, useState } from 'react';
import type { OrderParams } from '../engine/types.ts';
import {
  PRESS_MACHINES,
  checkImposition,
  fitPress,
  fmtCmPair,
  itemCm,
  type PressId,
} from '../engine/imposition.ts';

interface Props {
  moduleId: 'inner' | 'liner' | 'cover' | 'back';
  moduleName: string;
  params: OrderParams;
  onChange: (path: string, value: unknown) => void;
  onClose: () => void;
  onToast: (msg: string) => void;
}

const fmtMm = (cm: number) => {
  const mm = Math.round(cm * 10);
  return String(mm);
};

/**
 * 拼版助手：只回答「这台机最多拼几版、要多大的纸、现在填的版数能不能上机」。
 * 它**只回填 `imposition`**，绝不改 `len` / `wid`（改了会让单本纸价翻好几倍）。
 */
export function ImpositionModal({ moduleId, moduleName, params, onChange, onClose, onToast }: Props) {
  const module = params[moduleId];
  const [bleedMm, setBleedMm] = useState('3');
  const [gripperMm, setGripperMm] = useState('10');

  const bleedCm = Math.max(0, Number(bleedMm) || 0) / 10;
  const gripperCm = Math.max(0, Number(gripperMm) || 0) / 10;

  const [lenCm, widCm] = itemCm(module.len, module.wid);
  const fits = useMemo(
    () => PRESS_MACHINES.map((m) => fitPress(m.id, module.len, module.wid, { bleedCm, gripperCm })),
    [module.len, module.wid, bleedCm, gripperCm],
  );
  const checks = useMemo(
    () =>
      Object.fromEntries(
        PRESS_MACHINES.map((m) => [
          m.id,
          checkImposition(m.id, module.len, module.wid, module.imposition, { bleedCm, gripperCm }),
        ]),
      ) as Record<PressId, ReturnType<typeof checkImposition>>,
    [module.len, module.wid, module.imposition, bleedCm, gripperCm],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const apply = (count: number) => {
    if (count < 1) return;
    onChange(`${moduleId}.imposition`, count);
    onToast(`已把${moduleName}拼版数设为 ${count}（成品尺寸未改动）`);
  };

  return (
    <div className="overlay" onClick={onClose}>
      <div className="sheet" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="机台拼版">
        <div className="sheet-head">
          <span className="sheet-title">
            <span className="bracket">IMPOSITION</span>
            机台拼版 · {moduleName}
          </span>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            ✕
          </button>
        </div>

        <div className="sheet-body">
          <div className="note note-info">
            <span className="note-mark" />
            <span>
              成品 <b>
                {fmtMm(lenCm)} × {fmtMm(widCm)} mm
              </b>
              （{fmtCmPair(lenCm, widCm)}）· 当前拼版 <b>{module.imposition}</b> 版。
              只回填拼版数，不会改动成品尺寸——纸价仍按单本尺寸计算。
            </span>
          </div>

          <div className="setting-row">
            <span className="label">出血 / 刀距</span>
            <div className="field">
              <div className="field-box">
                <input
                  type="text"
                  inputMode="decimal"
                  value={bleedMm}
                  onChange={(e) => setBleedMm(e.target.value)}
                  aria-label="出血刀距"
                />
                <span className="affix">mm</span>
              </div>
            </div>
          </div>
          <div className="setting-row">
            <span className="label">咬口留边</span>
            <div className="field">
              <div className="field-box">
                <input
                  type="text"
                  inputMode="decimal"
                  value={gripperMm}
                  onChange={(e) => setGripperMm(e.target.value)}
                  aria-label="咬口留边"
                />
                <span className="affix">mm</span>
              </div>
            </div>
          </div>

          {fits.map((f) => {
            const check = checks[f.machine.id];
            const tag = f.tooBig
              ? { text: '超出最大走纸', color: 'var(--neg)' }
              : f.tooSmall
                ? { text: '低于最小走纸', color: 'var(--warn, #b8860b)' }
                : { text: '可上机', color: 'var(--pos)' };
            return (
              <div
                key={f.machine.id}
                style={{
                  border: '1px solid var(--hair)',
                  padding: '12px 14px',
                  marginTop: 12,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
                  <span style={{ fontFamily: 'var(--serif)', fontSize: 15 }}>{f.machine.name}</span>
                  <span className="label" style={{ color: 'var(--ink-3)' }}>
                    走纸 {fmtCmPair(f.machine.minCm[0], f.machine.minCm[1])} –{' '}
                    {fmtCmPair(f.machine.maxCm[0], f.machine.maxCm[1])}
                  </span>
                  <span className="label" style={{ marginLeft: 'auto', color: tag.color }}>
                    {tag.text}
                  </span>
                </div>

                <div style={{ display: 'flex', gap: 18, marginTop: 8, flexWrap: 'wrap' }}>
                  <div>
                    <span className="label">最多可拼</span>
                    <div className="num" style={{ fontSize: 22 }}>
                      {f.count > 0 ? `${f.count} 版` : '—'}
                    </div>
                  </div>
                  <div>
                    <span className="label">排法</span>
                    <div className="num" style={{ fontSize: 14, paddingTop: 6 }}>
                      {f.count > 0 ? `${f.cols} × ${f.rows}${f.rotated ? ' · 旋转' : ''}` : '—'}
                    </div>
                  </div>
                  <div>
                    <span className="label">上机纸</span>
                    <div className="num" style={{ fontSize: 14, paddingTop: 6 }}>
                      {f.count > 0 ? fmtCmPair(f.sheetLCm, f.sheetWCm) : '—'}
                    </div>
                  </div>
                  <div>
                    <span className="label">纸张利用率</span>
                    <div className="num" style={{ fontSize: 14, paddingTop: 6 }}>
                      {f.count > 0 ? `${(f.utilization * 100).toFixed(1)}%` : '—'}
                    </div>
                  </div>
                </div>

                <div className="label" style={{ marginTop: 8, color: 'var(--ink-2)' }}>
                  {f.note}
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 10, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn"
                    disabled={f.count < 1}
                    onClick={() => apply(f.count)}
                  >
                    {f.count > 0 ? `填入 ${f.count} 版` : '不可用'}
                  </button>
                  <span
                    className="label"
                    style={{ color: check.ok ? 'var(--pos)' : 'var(--ink-2)' }}
                  >
                    当前 {module.imposition} 版：{check.message}
                  </span>
                </div>
              </div>
            );
          })}

          <div className="note" style={{ marginTop: 14 }}>
            <span className="note-mark" />
            <span>
              拼版数只影响印张数、印工费与烫金/UV 手数；纸价按单本成品尺寸计算。改拼版前请确认
              上机纸没有越界，否则要换更大机台或调整拼数。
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
