import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PRESS_MACHINES,
  PRESS_BY_ID,
  checkImposition,
  fitPress,
  fmtCmPair,
  itemCm,
  recommendPresses,
  type PressId,
} from '../src/engine/imposition.ts';

const near = (a: number, b: number, tol = 0.05) => Math.abs(a - b) <= tol;

test('机台数据按 [长边, 短边] 归一化且长边不小于短边', () => {
  assert.equal(PRESS_MACHINES.length, 3);
  for (const m of PRESS_MACHINES) {
    assert.ok(m.maxCm[0] >= m.maxCm[1], `${m.name} 最大走纸长边应不小于短边`);
    assert.ok(m.minCm[0] >= m.minCm[1], `${m.name} 最小走纸长边应不小于短边`);
    assert.ok(m.maxCm[0] > m.minCm[0] && m.maxCm[1] > m.minCm[1]);
    assert.ok(m.defaultGripperCm > 0);
  }
  assert.deepEqual(PRESS_BY_ID['8k'].maxCm, [52, 37]);
  assert.deepEqual(PRESS_BY_ID['4k'].minCm, [42, 30]);
  assert.deepEqual(PRESS_BY_ID['2k'].maxCm, [105, 75]);
});

test('成品尺寸换算：米进、长短边 cm 出', () => {
  assert.deepEqual(itemCm(0.21, 0.148), [21, 14.8]);
  assert.deepEqual(itemCm(0.148, 0.21), [21, 14.8]);
  assert.deepEqual(itemCm(0, 0.148), [14.8, 0]);
});

test('A5 成品在三台机上的推荐拼数（出血 3mm、咬口 1cm）', () => {
  const fits = recommendPresses(0.21, 0.148);
  const byId = Object.fromEntries(fits.map((f) => [f.machine.id, f])) as Record<PressId, (typeof fits)[number]>;

  assert.equal(byId['8k'].count, 4);
  assert.equal(byId['4k'].count, 9);
  assert.equal(byId['2k'].count, 18);

  for (const f of fits) {
    assert.equal(f.tooBig, false);
    assert.equal(f.tooSmall, false);
    // 上机纸必须落在机台区间内，且长边在前
    assert.ok(f.sheetLCm >= f.sheetWCm);
    assert.ok(f.sheetLCm <= f.machine.maxCm[0] + 1e-6);
    assert.ok(f.sheetWCm <= f.machine.maxCm[1] + 1e-6);
    assert.ok(f.sheetLCm >= f.machine.minCm[0] - 1e-6);
    assert.ok(f.sheetWCm >= f.machine.minCm[1] - 1e-6);
    assert.ok(f.utilization > 0.5 && f.utilization <= 1, '纸张利用率应在合理区间');
  }
});

test('横竖旋转自动取更优排法', () => {
  // 30×10cm 在八开：顺排 1×3=3，转 90° 排 5×1=5
  const f = fitPress('8k', 0.3, 0.1, { bleedCm: 0, gripperCm: 0 });
  assert.equal(f.count, 5);
  assert.equal(f.rotated, true);
  assert.ok(near(f.sheetLCm, 50) && near(f.sheetWCm, 30), `实际 ${fmtCmPair(f.sheetLCm, f.sheetWCm)}`);
});

test('单件过大时任何拼数都上不了机', () => {
  const f = fitPress('8k', 0.8, 0.6, { bleedCm: 0.3, gripperCm: 1 });
  assert.equal(f.count, 0);
  assert.equal(f.tooBig, true);
  assert.match(f.note, /超出/);

  const check = checkImposition('8k', 0.8, 0.6, 1);
  assert.equal(check.ok, false);
  assert.equal(check.reason, 'too-big');
  assert.equal(check.maxAllowed, 0);
});

test('小尺寸单拼低于最小走纸会被拦下，并给出至少拼到几版', () => {
  // 10×8cm 在八开机单拼 → 上机纸约 10×9cm，小于最小走纸 18×11cm
  const check = checkImposition('8k', 0.1, 0.08, 1);
  assert.equal(check.ok, false);
  assert.equal(check.reason, 'too-small');
  assert.ok(check.minNeeded && check.minNeeded > 1, '应给出最小可用拼数');
  assert.match(check.message, /最小走纸/);

  // 按提示拼够版数后就应通过
  const retry = checkImposition('8k', 0.1, 0.08, check.minNeeded!);
  assert.equal(retry.ok, true);
  assert.ok(retry.fit);
  assert.ok(retry.fit!.sheetLCm >= PRESS_BY_ID['8k'].minCm[0] - 1e-6);
  assert.ok(retry.fit!.sheetWCm >= PRESS_BY_ID['8k'].minCm[1] - 1e-6);
});

test('拼版数超出最大走纸时给出上限', () => {
  // A5 在八开最多 4 版，填 20 版必然超最大走纸
  const check = checkImposition('8k', 0.21, 0.148, 20);
  assert.equal(check.ok, false);
  assert.equal(check.reason, 'too-big');
  assert.equal(check.maxAllowed, 4);
  assert.match(check.message, /最多拼 4 版/);
});

test('A5 默认 4 拼在八开 / 四开上都能上机', () => {
  const k8 = checkImposition('8k', 0.21, 0.148, 4);
  assert.equal(k8.ok, true);
  assert.ok(k8.fit!.sheetLCm <= 52 && k8.fit!.sheetWCm <= 37);
  const k4 = checkImposition('4k', 0.21, 0.148, 4);
  assert.equal(k4.ok, true);
});

test('咬口为零时拼数不会变少（单调性）', () => {
  for (const id of ['8k', '4k', '2k'] as PressId[]) {
    const withGrip = fitPress(id, 0.21, 0.148, { gripperCm: 1 });
    const noGrip = fitPress(id, 0.21, 0.148, { gripperCm: 0 });
    assert.ok(noGrip.count >= withGrip.count, `${id} 不收咬口时拼数不应减少`);
  }
});

test('计算函数是纯函数，不会改写传入的成品尺寸', () => {
  const lenM = 0.21;
  const widM = 0.148;
  const f = fitPress('4k', lenM, widM);
  checkImposition('4k', lenM, widM, 8);
  recommendPresses(lenM, widM);
  assert.equal(lenM, 0.21);
  assert.equal(widM, 0.148);
  assert.ok(f.count > 0);
  // 严禁把成品尺寸换成上机大纸尺寸——这里断言返回值里没有回写能力
  assert.equal(Object.prototype.hasOwnProperty.call(f, 'len'), false);
});

test('非法拼版数被判为无效而不是崩掉', () => {
  for (const n of [0, -3, 1.5, Number.NaN]) {
    const c = checkImposition('8k', 0.21, 0.148, n);
    assert.equal(c.ok, false);
    assert.equal(c.reason, 'invalid');
  }
  const zero = fitPress('8k', 0, 0);
  assert.equal(zero.count, 0);
  assert.match(zero.note, /尺寸无效/);
});
