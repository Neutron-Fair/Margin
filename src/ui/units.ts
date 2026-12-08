/**
 * 尺寸显示单位（mm / cm / m）
 *
 * 关键约定：**底层数据永远是米（m）**。
 * `OrderParams`、草稿、方案库、自定义预设、`calcOrder` 全部用 m 存储与计算；
 * 这里只负责「显示/输入」与「米」之间的换算，切换单位不会动任何已存数据。
 */

export type LengthUnit = 'mm' | 'cm' | 'm';

const KEY = 'cbc.unit.v1';
const VALID: LengthUnit[] = ['mm', 'cm', 'm'];

function readUnit(): LengthUnit {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw === 'mm' || raw === 'cm' || raw === 'm') return raw;
  } catch {
    /* 无 localStorage（测试/隐私模式）时用默认值 */
  }
  // 默认毫米：业务上没人按「米」念尺寸，0.21 这种输入最容易少打/多打小数点
  return 'mm';
}

let unit: LengthUnit = readUnit();
const listeners = new Set<() => void>();

export function getLengthUnit(): LengthUnit {
  return unit;
}

export function setLengthUnit(next: LengthUnit) {
  if (!VALID.includes(next) || next === unit) return;
  unit = next;
  try {
    localStorage.setItem(KEY, next);
  } catch {
    /* 存不下只影响下次启动的默认值 */
  }
  for (const fn of listeners) fn();
}

export function subscribeLengthUnit(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** 1 米 = factor 个显示单位 */
export function factorOf(u: LengthUnit): number {
  switch (u) {
    case 'mm':
      return 1000;
    case 'cm':
      return 100;
    default:
      return 1;
  }
}

/** 米 → 显示值。按 1e-6 归整，避免 0.148*1000=148.00000000000003 这种噪声 */
export function toDisplay(valueM: number, u: LengthUnit = unit): number {
  if (!Number.isFinite(valueM)) return 0;
  return Number((valueM * factorOf(u)).toFixed(6));
}

/** 显示值 → 米 */
export function fromDisplay(value: number, u: LengthUnit = unit): number {
  if (!Number.isFinite(value)) return 0;
  return Number((value / factorOf(u)).toFixed(6));
}

export function unitLabel(u: LengthUnit = unit): string {
  return u;
}

/** 该单位下尺寸输入框建议的小数位与步进 */
export function numberHints(u: LengthUnit = unit): { digits: number; step: number } {
  switch (u) {
    case 'mm':
      return { digits: 1, step: 1 };
    case 'cm':
      return { digits: 2, step: 0.5 };
    default:
      return { digits: 4, step: 0.005 };
  }
}
