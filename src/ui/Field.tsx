import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { FieldDef } from './schema.ts';
import { fmtInput } from './utils.ts';
import { fromDisplay, getLengthUnit, numberHints, subscribeLengthUnit, toDisplay } from './units.ts';

interface FieldProps {
  def: FieldDef;
  value: unknown;
  onChange: (path: string, value: unknown) => void;
  onValidityChange?: (path: string, valid: boolean) => void;
}

export function Field({ def, value, onChange, onValidityChange }: FieldProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const unit = useSyncExternalStore(subscribeLengthUnit, getLengthUnit, getLengthUnit);

  /*
   * 只有「长度」字段（unit === 'm'）参与显示单位换算：
   * 底层 `value` 永远是米，输入框里显示什么由当前单位决定。
   */
  const isLength = def.unit === 'm';
  const hints = isLength ? numberHints(unit) : null;
  const digits = hints ? hints.digits : def.digits ?? 4;
  const step = hints ? hints.step : def.step ?? 1;

  const displayValue = isLength ? toDisplay(Number(value), unit) : Number(value);
  const [text, setText] = useState(() => fmtInput(Number.isFinite(displayValue) ? displayValue : 0, digits));
  const prevUnit = useRef(unit);

  // 外部改值（载入方案/预设/AI 填参/切单位）时同步显示；正在输入时不动，避免打断小数点
  useEffect(() => {
    const v = Number(value);
    if (!Number.isFinite(v)) return;
    const switched = prevUnit.current !== unit;
    prevUnit.current = unit;
    const dv = isLength ? toDisplay(v, unit) : v;
    const cur = Number.parseFloat(text);
    if (switched) {
      // 切单位必须立刻刷新，否则输入框还停在旧单位的数字上
      setText(fmtInput(dv, digits));
      return;
    }
    if (!Number.isFinite(cur) || Math.abs(cur - dv) > 1e-6) {
      if (document.activeElement !== inputRef.current) setText(fmtInput(dv, digits));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value, unit, digits, isLength]);

  if (def.kind === 'select') {
    const current = String(value ?? '');
    return (
      <div className={`field${def.span === 2 ? ' field-span2' : ''}`}>
        <span className="field-label">
          <span>{def.label}</span>
          {def.unit ? <span className="field-unit">{def.unit}</span> : null}
        </span>
        <div className="field-box">
          <select value={current} onChange={(e) => onChange(def.path, e.target.value)} data-field={def.path}>
            {(def.options ?? []).map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </div>
      </div>
    );
  }

  const unitShown = isLength ? unit : def.unit;
  const min = def.min ?? (def.path.endsWith('.imposition') ? 1 : 0);
  const integer = /\.(sheets|sheetsPerBook|imposition|wasteSheets|coilsPerBook)$/.test(def.path);

  return (
    <div className={`field${def.span === 2 ? ' field-span2' : ''}`}>
      <span className="field-label">
        <span>{def.label}</span>
        {unitShown ? <span className="field-unit">{unitShown}</span> : null}
      </span>
      <div className="field-box">
        <input
          ref={inputRef}
          type="text"
          inputMode="decimal"
          value={text}
          aria-label={def.label}
          data-field={def.path}
          onChange={(e) => {
            const raw = e.target.value;
            setText(raw);
            const trimmed = raw.trim();
            /*
             * 清空是「正在重输」的中间态：不提交新值，也不把报价锁死。
             *
             * 2026-11-23 修正：以前空字符串被判为无效输入 → 整页暂停报价，
             * 而且「清空 → 再填有效值」会触发回退提示，必须手动点「已核对数值」
             * 才能恢复。用户视角就是「我把一个数删掉，报价就卡住 / 算错了」。
             * 现在空的字段沿用上一个有效值继续算，失焦时再把显示归位。
             */
            if (trimmed === '') {
              onValidityChange?.(def.path, true);
              return;
            }
            const n = Number(trimmed);
            const valid =
              /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(trimmed) &&
              Number.isFinite(n) &&
              n >= min &&
              (!integer || Number.isSafeInteger(n));
            onValidityChange?.(def.path, valid);
            // 长度字段提交前换回米
            if (valid) onChange(def.path, isLength ? fromDisplay(n, unit) : n);
          }}
          onBlur={() => {
            const n = Number(value);
            const base = Number.isFinite(n) ? (isLength ? toDisplay(n, unit) : n) : 0;
            setText(fmtInput(base, digits));
            onValidityChange?.(def.path, true);
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
              e.preventDefault();
              const n = Number(value);
              const cur = Number.isFinite(n) ? (isLength ? toDisplay(n, unit) : n) : min;
              const next = Math.max(min, cur + (e.key === 'ArrowUp' ? step : -step));
              const rounded = Number(next.toFixed(digits));
              setText(fmtInput(rounded, digits));
              onValidityChange?.(def.path, true);
              onChange(def.path, isLength ? fromDisplay(rounded, unit) : rounded);
            }
          }}
        />
      </div>
    </div>
  );
}
