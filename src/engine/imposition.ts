/**
 * 机台走纸与拼版计算
 *
 * 口径（与 calc.ts 严格分工，别混）：
 * - 引擎里的 `len` / `wid` 始终是**单本成品尺寸（米）**，纸价按单本算，
 *   `imposition` 只影响印张数、印工费与烫金/UV 手数。
 * - 本模块只回答两件事：①这种成品尺寸在各机台上最多能拼几版、需要多大的上机纸；
 *   ②把拼版数改成一个具体值后，是否还能落在机台的 [最小走纸, 最大走纸] 区间里。
 * - **绝不回写 `len` / `wid`**：把成品尺寸换成上机大纸尺寸会让单本纸价放大 `imposition` 倍。
 *
 * 单位：对外一律用 cm（机台规格就是 cm），入参用 m（引擎口径）。
 */

export type PressId = '8k' | '4k' | '2k';

export interface PressMachine {
  id: PressId;
  name: string;
  /** 最大走纸 [长边, 短边]，cm */
  maxCm: [number, number];
  /** 最小走纸 [长边, 短边]，cm */
  minCm: [number, number];
  /** 默认咬口（叼口）留边，cm */
  defaultGripperCm: number;
}

/** 内置三条机台数据，内部统一按 [长边, 短边] 存（长边 >= 短边） */
export const PRESS_MACHINES: PressMachine[] = [
  { id: '8k', name: '八开机', maxCm: [52, 37], minCm: [18, 11], defaultGripperCm: 1 },
  { id: '4k', name: '四开机', maxCm: [75, 60], minCm: [42, 30], defaultGripperCm: 1 },
  { id: '2k', name: '对开机', maxCm: [105, 75], minCm: [52, 36], defaultGripperCm: 1 },
];

export const PRESS_BY_ID: Record<PressId, PressMachine> = Object.fromEntries(
  PRESS_MACHINES.map((m) => [m.id, m]),
) as Record<PressId, PressMachine>;

export interface FitOptions {
  /** 出血 / 刀口间距，cm；默认 0.3 */
  bleedCm?: number;
  /** 咬口留边，cm；默认取机台默认值，传 0 表示不计 */
  gripperCm?: number;
}

export interface PressFit {
  machine: PressMachine;
  /** 最大可拼版数；0 = 单件就超出最大走纸 */
  count: number;
  cols: number;
  rows: number;
  /** 拼位是否旋转 90° */
  rotated: boolean;
  /** 实际所需最小上机纸（cm，长边在前） */
  sheetLCm: number;
  sheetWCm: number;
  /** 低于机台最小走纸（单版太小，需要多拼才够开） */
  tooSmall: boolean;
  /** 超出机台最大走纸（单件放不下） */
  tooBig: boolean;
  /** 成品面积占上机纸面积的比例 */
  utilization: number;
  note: string;
}

export interface ImpositionCheck {
  ok: boolean;
  machine: PressMachine;
  /** 合格时的排法 */
  fit?: { cols: number; rows: number; rotated: boolean; sheetLCm: number; sheetWCm: number };
  /** 不合格时的原因 */
  reason?:
    | 'too-big'
    | 'too-small'
    | 'invalid';
  /** 一句话说明（可直接显示给用户） */
  message: string;
  /** 该尺寸下至少拼到多少版才够本机最小走纸 */
  minNeeded?: number;
  /** 该尺寸下最多能拼到多少版（再大就超最大走纸） */
  maxAllowed?: number;
}

const EPS = 1e-6;

/** 把引擎里的成品尺寸（m）归一化为 [长边cm, 短边cm] */
export function itemCm(lenM: number, widM: number): [number, number] {
  // 0.148 * 100 = 14.799999999999999，先按 0.01cm 归整，避免后面所有比较被浮点噪声干扰
  const round2 = (n: number) => Math.round(n * 100) / 100;
  const l = round2(Math.abs(Number(lenM)) * 100);
  const w = round2(Math.abs(Number(widM)) * 100);
  if (!Number.isFinite(l) || !Number.isFinite(w)) return [0, 0];
  return l >= w ? [l, w] : [w, l];
}

const round1 = (n: number) => Math.round(n * 10) / 10;

const fmt = (n: number) => {
  const r = round1(n);
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
};

export const fmtCmPair = (l: number, w: number) => `${fmt(l)}×${fmt(w)}cm`;

interface Layout {
  cols: number;
  rows: number;
  rotated: boolean;
  /** 归一化后的上机纸长边 / 短边 */
  sheetL: number;
  sheetW: number;
}

interface Placement {
  /** 可用于排版的长度（沿纸长边） */
  availL: number;
  /** 可用于排版的宽度（沿纸短边） */
  availW: number;
  /** 纸长边方向额外占用的留边 */
  edgeL: number;
  /** 纸短边方向额外占用的留边（通常就是咬口） */
  edgeW: number;
}

/**
 * 咬口可能扣在短边（常规走纸）也可能扣在长边，两种都算一遍取更划算的那个。
 * 这里只生成两个候选区域，具体排法由 layoutFor 决定。
 */
function placements(machine: PressMachine, gripperCm: number, bleedCm: number): Placement[] {
  const [maxL, maxW] = machine.maxCm;
  const g = Math.max(0, gripperCm);
  const out: Placement[] = [];
  const push = (availL: number, availW: number, edgeL: number, edgeW: number) => {
    // 出血/刀口是四周留边，因此可用区域整体再各扣半份 bleed
    const l = availL;
    const w = availW;
    if (l - bleedCm > 0 && w - bleedCm > 0) out.push({ availL: l, availW: w, edgeL, edgeW });
  };
  push(maxL, maxW - g, 0, g);
  if (maxL - g > 0) push(maxL - g, maxW, g, 0);
  return out;
}

/** 在给定区域内、用给定拼位尺寸，求最大的 cols × rows（含旋转对比） */
function bestInArea(
  availL: number,
  availW: number,
  unitL: number,
  unitW: number,
): { cols: number; rows: number; rotated: boolean; count: number } {
  const fits = (l: number, w: number) =>
    Math.floor((availL + EPS) / l) >= 1 && Math.floor((availW + EPS) / w) >= 1;
  const cands: Array<{ cols: number; rows: number; rotated: boolean }> = [];
  for (const rotated of [false, true]) {
    const l = rotated ? unitW : unitL;
    const w = rotated ? unitL : unitW;
    if (!fits(l, w)) continue;
    cands.push({
      cols: Math.floor((availL + EPS) / l),
      rows: Math.floor((availW + EPS) / w),
      rotated,
    });
  }
  let best = { cols: 0, rows: 0, rotated: false, count: 0 };
  for (const c of cands) {
    const count = c.cols * c.rows;
    if (count > best.count) best = { ...c, count };
  }
  return best;
}

/** 给定拼版数 n 时，枚举所有 (cols × rows = n) 组合，返回落在机台区间内的最优排法 */
function layoutsFor(
  machine: PressMachine,
  unitL: number,
  unitW: number,
  gripperCm: number,
  bleedCm: number,
  n: number,
): Layout[] {
  if (!Number.isSafeInteger(n) || n < 1) return [];
  const out: Layout[] = [];
  const areas = placements(machine, gripperCm, bleedCm);
  for (let cols = 1; cols * cols <= n; cols++) {
    if (n % cols !== 0) continue;
    const rows = n / cols;
    for (const [c, r] of [
      [cols, rows],
      [rows, cols],
    ] as Array<[number, number]>) {
      if (!Number.isSafeInteger(c) || !Number.isSafeInteger(r) || c < 1 || r < 1) continue;
      for (const rotated of [false, true]) {
        const w = c * (rotated ? unitW : unitL);
        const h = r * (rotated ? unitL : unitW);
        // cols === rows 时「旋转」与顺排完全等价，标成旋转只会让人困惑
        const mark = c === r ? false : rotated;
        for (const a of areas) {
          const sheetL = Math.max(w + a.edgeL, h + a.edgeW);
          const sheetW = Math.min(w + a.edgeL, h + a.edgeW);
          if (sheetL > machine.maxCm[0] + EPS || sheetW > machine.maxCm[1] + EPS) continue;
          if (out.some((x) => x.cols === c && x.rows === r && x.rotated === mark)) continue;
          out.push({ cols: c, rows: r, rotated: mark, sheetL, sheetW });
        }
      }
    }
  }
  // 面积小的优先（同一拼数下用纸越省越好）
  return out.sort((a, b) => a.sheetL * a.sheetW - b.sheetL * b.sheetW);
}

/**
 * 单台机台的最大拼版能力。
 * 注意 `bleedCm` 只加在「拼位之间」——首版与纸边不需要出血，因此 unit 只加一份 bleed。
 */
export function fitPress(
  machineId: PressId,
  itemLenM: number,
  itemWidM: number,
  opts: FitOptions = {},
): PressFit {
  const machine = PRESS_BY_ID[machineId];
  const bleedCm = Math.max(0, opts.bleedCm ?? 0.3);
  const gripperCm = Math.max(0, opts.gripperCm ?? machine.defaultGripperCm);
  const [lenCm, widCm] = itemCm(itemLenM, itemWidM);

  const base: PressFit = {
    machine,
    count: 0,
    cols: 0,
    rows: 0,
    rotated: false,
    sheetLCm: 0,
    sheetWCm: 0,
    tooSmall: false,
    tooBig: true,
    utilization: 0,
    note: '',
  };
  if (lenCm <= 0 || widCm <= 0) {
    return { ...base, tooBig: false, note: '尺寸无效，无法判断' };
  }

  const unitL = lenCm + bleedCm;
  const unitW = widCm + bleedCm;
  let best: Layout | null = null;
  let bestCount = 0;

  for (const a of placements(machine, gripperCm, bleedCm)) {
    const b = bestInArea(a.availL, a.availW, unitL, unitW);
    if (b.count === 0) continue;
    const w = b.cols * (b.rotated ? unitW : unitL);
    const h = b.rows * (b.rotated ? unitL : unitW);
    const sheetL = Math.max(w + a.edgeL, h + a.edgeW);
    const sheetW = Math.min(w + a.edgeL, h + a.edgeW);
    const area = sheetL * sheetW;
    const bestArea = best ? best.sheetL * best.sheetW : Infinity;
    if (b.count > bestCount || (b.count === bestCount && area < bestArea)) {
      bestCount = b.count;
      best = {
        cols: b.cols,
        rows: b.rows,
        rotated: b.cols === b.rows ? false : b.rotated,
        sheetL,
        sheetW,
      };
    }
  }

  if (!best || bestCount === 0) {
    return {
      ...base,
      note: `单件 ${fmtCmPair(lenCm, widCm)} 超出${machine.name}最大走纸 ${fmtCmPair(
        machine.maxCm[0],
        machine.maxCm[1],
      )}，开不了本机`,
    };
  }

  const tooSmall = best.sheetL < machine.minCm[0] - EPS || best.sheetW < machine.minCm[1] - EPS;
  const utilization = (lenCm * widCm * bestCount) / (best.sheetL * best.sheetW);
  const way = `${best.cols}×${best.rows}${best.rotated ? '（旋转排）' : ''}`;
  const note = tooSmall
    ? `最多可拼 ${bestCount} 版（${way}），但单版纸 ${fmtCmPair(best.sheetL, best.sheetW)} 小于最小走纸 ${fmtCmPair(
        machine.minCm[0],
        machine.minCm[1],
      )}，需要拼更多版才够开`
    : `可拼 ${bestCount} 版（${way}），上机纸 ${fmtCmPair(best.sheetL, best.sheetW)}`;

  return {
    machine,
    count: bestCount,
    cols: best.cols,
    rows: best.rows,
    rotated: best.rotated,
    sheetLCm: best.sheetL,
    sheetWCm: best.sheetW,
    tooSmall,
    tooBig: false,
    utilization,
    note,
  };
}

/** 三台机台一次性对比，便于用户挑机 */
export function recommendPresses(itemLenM: number, itemWidM: number, opts: FitOptions = {}): PressFit[] {
  return PRESS_MACHINES.map((m) => fitPress(m.id, itemLenM, itemWidM, opts));
}

/**
 * 校验「把拼版数改成 n」之后还能不能上这台机。
 * 不合格时给出 minNeeded（要多拼到几版才够最小走纸）或 maxAllowed（最多能拼到几版）。
 */
export function checkImposition(
  machineId: PressId,
  itemLenM: number,
  itemWidM: number,
  imposition: number,
  opts: FitOptions = {},
): ImpositionCheck {
  const machine = PRESS_BY_ID[machineId];
  const bleedCm = Math.max(0, opts.bleedCm ?? 0.3);
  const gripperCm = Math.max(0, opts.gripperCm ?? machine.defaultGripperCm);
  const n = Number(imposition);
  const [lenCm, widCm] = itemCm(itemLenM, itemWidM);
  const head = {
    machine,
    minNeeded: undefined as number | undefined,
    maxAllowed: undefined as number | undefined,
  };

  if (lenCm <= 0 || widCm <= 0) {
    return { ...head, ok: false, reason: 'invalid', message: '尺寸无效，无法判断拼版是否可上机' };
  }
  if (!Number.isSafeInteger(n) || n < 1) {
    return { ...head, ok: false, reason: 'invalid', message: '拼版数必须是正整数' };
  }

  const unitL = lenCm + bleedCm;
  const unitW = widCm + bleedCm;

  /** 拼 n 版时「既不超过最大走纸、也不低于最小走纸」的排法 */
  const okLayouts = (k: number) =>
    layoutsFor(machine, unitL, unitW, gripperCm, bleedCm, k).filter(
      (l) => l.sheetL + EPS >= machine.minCm[0] && l.sheetW + EPS >= machine.minCm[1],
    );

  // 单件是否根本放不下（只看最大走纸）
  const single = layoutsFor(machine, unitL, unitW, gripperCm, bleedCm, 1);
  const maxAllowed = (() => {
    for (let k = 400; k >= 1; k--) if (okLayouts(k).length) return k;
    return 0;
  })();
  if (!single.length && maxAllowed === 0) {
    return {
      ...head,
      ok: false,
      reason: 'too-big',
      maxAllowed: 0,
      message: `单件 ${fmtCmPair(lenCm, widCm)} 超出${machine.name}最大走纸 ${fmtCmPair(
        machine.maxCm[0],
        machine.maxCm[1],
      )}，任何拼版数都上不了本机`,
    };
  }

  const lays = okLayouts(n);
  if (lays.length) {
    const best = lays[0];
    return {
      ...head,
      ok: true,
      maxAllowed,
      fit: {
        cols: best.cols,
        rows: best.rows,
        rotated: best.rotated,
        sheetLCm: best.sheetL,
        sheetWCm: best.sheetW,
      },
      message: `${n} 版可上${machine.name}：${best.cols}×${best.rows}${
        best.rotated ? '（旋转排）' : ''
      }，上机纸 ${fmtCmPair(best.sheetL, best.sheetW)}`,
    };
  }

  // 找最小可用拼数（往大找）
  let minNeeded: number | undefined;
  for (let k = n + 1; k <= Math.max(n + 200, 400); k++) {
    if (okLayouts(k).length) {
      minNeeded = k;
      break;
    }
  }
  const smaller = maxAllowed > 0 ? maxAllowed : 0;

  if (minNeeded !== undefined) {
    return {
      ...head,
      ok: false,
      reason: 'too-small',
      minNeeded,
      maxAllowed,
      message: `${n} 版的上机纸小于${machine.name}最小走纸 ${fmtCmPair(
        machine.minCm[0],
        machine.minCm[1],
      )}，至少拼到 ${minNeeded} 版才够开`,
    };
  }
  return {
    ...head,
    ok: false,
    reason: 'too-big',
    maxAllowed: smaller,
    message: `${n} 版超出${machine.name}最大走纸 ${fmtCmPair(
      machine.maxCm[0],
      machine.maxCm[1],
    )}，最多拼 ${smaller} 版`,
  };
}

/** 常规开本参考尺寸（mm），供拼版助手直接选 */
export const COMMON_SIZES_MM: Array<{ label: string; lenMm: number; widMm: number }> = [
  { label: 'A4 210×297', lenMm: 297, widMm: 210 },
  { label: 'A5 148×210', lenMm: 210, widMm: 148 },
  { label: 'A6 105×148', lenMm: 148, widMm: 105 },
  { label: 'B5 176×250', lenMm: 250, widMm: 176 },
  { label: '16开 185×260', lenMm: 260, widMm: 185 },
  { label: '大16开 210×285', lenMm: 285, widMm: 210 },
  { label: '32开 130×185', lenMm: 185, widMm: 130 },
];
