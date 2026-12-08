import test from 'node:test';
import assert from 'node:assert/strict';
import { applyPatch, parseOrderText, sanitizePatch } from '../src/ai/params.ts';
import { cloneDefaultParams } from '../src/engine/defaults.ts';

test('本地文字仅更新已识别项，保留用户修改的其他参数', () => {
  const p = cloneDefaultParams();
  p.inner.ton = 8888; p.back.foil = true;
  const changes: Record<string, unknown> = {};
  const count = applyPatch(parseOrderText('2000本'), p, (path, value) => { changes[path] = value; });
  assert.equal(count, 1);
  assert.deepEqual(changes, { orderQty: 2000 });
});

test('否定工艺不会误启用，且不隐式修改封底', () => {
  const patch = parseOrderText('封面不覆膜，不烫金，无UV');
  assert.equal(patch['cover.laminate'], false);
  assert.equal(patch['cover.foil'], false);
  assert.equal(patch['cover.uv'], false);
  assert.equal(patch['back.laminate'], undefined);
  assert.equal(parseOrderText('封底无需覆膜')['back.laminate'], false);
  assert.equal(parseOrderText('封面覆膜')['cover.laminate'], true);
});

test('仅接受合法白名单路径、类型和范围', () => {
  const patch = sanitizePatch(JSON.parse('{"orderQty":1200,"shippingFee":20,"inner":{"gram":80,"imposition":0,"printSide":"double","len":-1,"unknown":4},"cover":{"laminate":"false","foil":false},"__proto__":{"polluted":true},"bad":{"foo":12}}'));
  assert.deepEqual({ ...patch }, { orderQty: 1200, shippingFee: 20, 'inner.gram': 80, 'inner.printSide': 'double', 'cover.foil': false });
  assert.deepEqual({ ...sanitizePatch({ orderQty: Infinity, inner: { gram: NaN }, misc: { wasteRate: 101 } }) }, {});
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test('尺寸会联动衬纸 / 封面 / 封底 / 灰板，封面封底按常规余量放大', () => {
  const patch = parseOrderText('A5 80页');
  assert.equal(patch['inner.len'], 0.21);
  assert.equal(patch['inner.wid'], 0.148);
  assert.equal(patch['inner.sheets'], 40);
  // 衬纸跟内页同尺寸
  assert.equal(patch['liner.len'], 0.21);
  assert.equal(patch['liner.wid'], 0.148);
  // 封面 / 封底 / 灰板：长 +10mm、宽 +7mm
  assert.equal(patch['cover.len'], 0.22);
  assert.equal(patch['cover.wid'], 0.155);
  assert.equal(patch['back.len'], 0.22);
  assert.equal(patch['gray.len'], 0.22);
  assert.equal(patch['gray.wid'], 0.155);
});

test('A4 与中文开本都能识别并联动', () => {
  const a4 = parseOrderText('A4 80页');
  assert.equal(a4['inner.len'], 0.297);
  assert.equal(a4['inner.wid'], 0.21);
  assert.equal(a4['cover.len'], 0.307);

  assert.equal(parseOrderText('大16开')['inner.len'], 0.285);
  assert.equal(parseOrderText('16开')['inner.len'], 0.26);
  assert.equal(parseOrderText('32开')['inner.len'], 0.185);
  assert.equal(parseOrderText('大32开')['inner.len'], 0.203);
  assert.equal(parseOrderText('B5')['inner.len'], 0.25);
});

test('部位显式尺寸优先于联动，未提到的部件仍按封面带', () => {
  const patch = parseOrderText('A5 订单，封面 220×155mm');
  assert.equal(patch['inner.len'], 0.21);
  assert.equal(patch['cover.len'], 0.22);
  assert.equal(patch['cover.wid'], 0.155);
  // 没单独说封底/灰板 → 跟随封面
  assert.equal(patch['back.len'], 0.22);
  assert.equal(patch['gray.len'], 0.22);

  const back = parseOrderText('内页 210×148mm，封底 230×160mm');
  assert.equal(back['inner.len'], 0.21);
  assert.equal(back['back.len'], 0.23);
  // 封面没说明 → 按内页 +10mm
  assert.equal(back['cover.len'], 0.22);
});
