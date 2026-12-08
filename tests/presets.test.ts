import test from 'node:test';
import assert from 'node:assert/strict';
import { allowedTargetsOf, fieldsOf, readValue, resolvePath } from '../src/ui/presetFields.ts';
import { BUILTIN_PRESETS } from '../src/ui/presetsData.ts';
import { importAll, loadUserPresets, saveUserPresets, type UserPreset } from '../src/store/storage.ts';
import { sanitizePatch } from '../src/ai/params.ts';

class MemoryStorage {
  data = new Map<string, string>();
  getItem(k: string) {
    return this.data.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.data.set(k, v);
  }
  removeItem(k: string) {
    this.data.delete(k);
  }
}
function setup() {
  const m = new MemoryStorage();
  Object.defineProperty(globalThis, 'localStorage', { value: m, configurable: true });
  return m;
}

test('预设可应用的模块由 schema 字段交集决定', () => {
  // 克重 + 吨价：五个纸模块都有
  assert.deepEqual(allowedTargetsOf(['gram', 'ton']), ['inner', 'liner', 'cover', 'back', 'gray']);
  // 覆膜开关只在封面 / 封底
  assert.deepEqual(allowedTargetsOf(['laminate']), ['cover', 'back']);
  // 拼版 + 上机费：四个印刷模块（灰板没有拼版）
  assert.deepEqual(allowedTargetsOf(['imposition', 'setupFee']), ['inner', 'liner', 'cover', 'back']);
  // 装订费只在 misc
  assert.deepEqual(allowedTargetsOf(['coilPrice']), ['misc']);
  // 不存在的字段谁都不匹配
  assert.deepEqual(allowedTargetsOf(['noSuchField']), []);
  // 空字段集合不产生可用模块
  assert.deepEqual(allowedTargetsOf([]), []);
});

test('相对路径能映射到目标模块的真实参数路径', () => {
  assert.equal(resolvePath('cover', 'gram'), 'cover.gram');
  assert.equal(resolvePath('cover', 'foilPrice'), 'cover.foilPrice');
  assert.equal(resolvePath('misc', 'bindingFee'), 'misc.bindingFee');
  assert.equal(resolvePath('gray', 'sheetsPerBook'), 'gray.sheetsPerBook');
  // 内页没有覆膜
  assert.equal(resolvePath('inner', 'laminate'), undefined);
});

test('字段清单包含后工艺开关与单价', () => {
  const rels = fieldsOf('cover').map((f) => f.rel);
  for (const r of ['len', 'wid', 'gram', 'ton', 'sheets', 'imposition', 'setupFee', 'laminate', 'foil', 'foilPrice', 'uv', 'uvPrice']) {
    assert.ok(rels.includes(r), `封面字段应包含 ${r}`);
  }
});

test('所有内置预设的字段都能被至少一个模块承接', () => {
  for (const p of BUILTIN_PRESETS) {
    const targets = allowedTargetsOf(p.values.map((v) => v.path));
    assert.ok(targets.length > 0, `内置预设「${p.name}」没有任何可应用模块`);
  }
});

test('自定义预设（含 boolean）可以保存、导出并原样导入', () => {
  const m = setup();
  const preset: UserPreset = {
    id: 'u-test',
    group: '工艺 · 自定义',
    name: '覆膜开 + 250g',
    target: 'cover',
    values: [
      { path: 'laminate', value: true },
      { path: 'gram', value: 250 },
    ],
    builtin: false,
  };
  saveUserPresets([preset]);
  assert.deepEqual(loadUserPresets(), [preset]);

  const res = importAll({ version: 1, presets: [preset] });
  assert.equal(res.ok, true);
  const back = JSON.parse(m.getItem('cbc.presets.v1')!) as UserPreset[];
  assert.deepEqual(back[0].values, preset.values);
  assert.equal(back[0].values[0].value, true);
});

test('老备份（只有 number / string）仍可导入，格式错误的预设被拒绝', () => {
  setup();
  const legacy = {
    version: 1,
    presets: [{ id: 'u-old', group: '纸张', name: '旧预设', target: 'inner', values: [{ path: 'ton', value: 5500 }] }],
  };
  assert.equal(importAll(legacy).ok, true);

  const bad = { version: 1, presets: [{ id: 'u-bad', group: 'g', name: 'n', target: 'inner', values: [{ path: 'gram', value: { evil: 1 } }] }] };
  assert.equal(importAll(bad).ok, false);
});

test('套用预设前会按白名单过滤越界值与非法类型', () => {
  // 正常值保留
  const ok = sanitizePatch({ cover: { gram: 250, laminate: true, foil: false, printSide: 'single' } });
  assert.deepEqual({ ...ok }, { 'cover.gram': 250, 'cover.laminate': true, 'cover.foil': false, 'cover.printSide': 'single' });

  // 克重为 0（低于下限 1）、吨价为负、未知字段全部丢弃
  const bad = sanitizePatch({ cover: { gram: 0, ton: -5, unknownField: 1 }, inner: { foobar: 2 } });
  assert.deepEqual({ ...bad }, {});
});

test('从当前参数读取值时不会越界访问', () => {
  const params = { inner: { gram: 80 }, cover: { laminate: true } };
  assert.equal(readValue(params, 'inner.gram'), 80);
  assert.equal(readValue(params, 'cover.laminate'), true);
  assert.equal(readValue(params, 'cover.missing'), undefined);
  assert.equal(readValue(params, 'nope.deep.path'), undefined);
});
