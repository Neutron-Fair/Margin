// 交互级验收：单位切换 / 拼版助手 / 自定义预设 / 手机端阻断恢复
//
//   node tools/check-features.mjs
//
// 需要先 `npm run build`（serve.mjs 从 dist 提供页面）。
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.CHECK_PORT || 5311);
const CDP_PORT = Number(process.env.CHECK_CDP || 9444);
const BASE = `http://127.0.0.1:${PORT}`;
const EDGE =
  process.env.CHECK_EDGE || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
function check(name, cond, detail = '') {
  const ok = Boolean(cond);
  if (!ok) failures++;
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${detail ? `  — ${detail}` : ''}`);
}

async function waitPort(timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/index.html`);
      if (res.ok) return true;
    } catch {
      /* retry */
    }
    await sleep(150);
  }
  return false;
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const pending = new Map();
    ws.addEventListener('open', () => {
      resolve({
        send(method, params = {}) {
          const mid = ++id;
          ws.send(JSON.stringify({ id: mid, method, params }));
          return new Promise((res, rej) => pending.set(mid, { res, rej }));
        },
        close() {
          ws.close();
        },
      });
    });
    ws.addEventListener('error', reject);
    ws.addEventListener('message', (e) => {
      const msg = JSON.parse(typeof e.data === 'string' ? e.data : e.data.toString());
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(`${msg.error.message} (${msg.error.code})`));
        else res(msg.result);
      }
    });
  });
}

async function getTarget() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
      const list = await res.json();
      const page = list.find((t) => t.type === 'page');
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch {
      /* 还没起来 */
    }
    await sleep(150);
  }
  throw new Error('CDP target 不可用');
}

const srv = spawn('node', [path.join(root, 'tools', 'serve.mjs')], {
  cwd: root,
  stdio: 'ignore',
  env: { ...process.env, PORT: String(PORT) },
});
const profile = mkdtempSync(path.join(tmpdir(), 'cbc-check-'));
const browser = spawn(
  EDGE,
  [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${profile}`,
    'about:blank',
  ],
  { stdio: 'ignore' },
);

let ws;
try {
  if (!(await waitPort())) throw new Error('静态服务未就绪');
  ws = await connect(await getTarget());
  await ws.send('Page.enable');
  await ws.send('Runtime.enable');
  await ws.send('Emulation.setDeviceMetricsOverride', {
    width: 1410,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });

  const evalIn = async (expr) => {
    const r = await ws.send('Runtime.evaluate', {
      expression: expr,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails.exception?.description || r.exceptionDetails.text;
      throw new Error(`EVAL: ${d}`);
    }
    return r.result?.value;
  };

  const waitFor = async (expr, timeout = 6000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await evalIn(expr)) return true;
      await sleep(120);
    }
    return false;
  };

  const installSetter = () =>
    evalIn(`window.__setVal = (sel, v) => {
      const el = document.querySelector(sel);
      if (!el) return 'no-el:' + sel;
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set;
      setter.call(el, v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return el.value;
    };`);

  await ws.send('Page.navigate', { url: BASE });
  if (!(await waitFor(`!!document.querySelector('.module-head')`))) throw new Error('页面未渲染');
  await sleep(500);
  await installSetter();

  const LEN = '[data-field="inner.len"]';

  console.log('\n▸ 尺寸单位切换（底层始终是米）');
  check('默认按毫米显示', (await evalIn(`document.querySelector('${LEN}').value`)) === '210', await evalIn(`document.querySelector('${LEN}').value`));
  await evalIn(`[...document.querySelectorAll('.unit-btn')].find((b) => b.textContent === 'cm').click()`);
  await sleep(150);
  check('切到 cm 显示 21', (await evalIn(`document.querySelector('${LEN}').value`)) === '21', await evalIn(`document.querySelector('${LEN}').value`));
  await evalIn(`[...document.querySelectorAll('.unit-btn')].find((b) => b.textContent === 'mm').click()`);
  await sleep(150);
  check('切回 mm 显示 210', (await evalIn(`document.querySelector('${LEN}').value`)) === '210', await evalIn(`document.querySelector('${LEN}').value`));

  const priceBefore = (await evalIn(`document.querySelector('.result-amount').textContent`)).trim();
  await evalIn(`window.__setVal('${LEN}', '200')`);
  await sleep(250);
  const priceAfter = (await evalIn(`document.querySelector('.result-amount').textContent`)).trim();
  check('输入 200 毫米真正写进计算', priceBefore !== priceAfter, `${priceBefore} → ${priceAfter}`);
  await evalIn(`window.__setVal('${LEN}', '210')`);
  await sleep(250);

  console.log('\n▸ 机台拼版助手');
  await evalIn(`[...document.querySelectorAll('#module-inner button')].find((b) => b.textContent.includes('机台拼版')).click()`);
  check('弹窗打开', await waitFor(`!!document.querySelector('.sheet[aria-label="机台拼版"]')`));
  await sleep(200);
  const modalText = await evalIn(`document.querySelector('.sheet[aria-label="机台拼版"]').innerText`);
  check('三台机台都在', ['八开机', '四开机', '对开机'].every((k) => modalText.includes(k)));
  check('A5 在八开显示 4 版', /八开机[\s\S]{0,160}?4 版/.test(modalText));
  const sizeBefore = await evalIn(`document.querySelector('${LEN}').value`);
  await evalIn(`(() => {
    const b = [...document.querySelectorAll('.sheet[aria-label="机台拼版"] button')].find((x) => x.textContent.trim() === '填入 4 版');
    b?.click();
    return !!b;
  })()`);
  await sleep(250);
  check('一键回填拼版数 = 4', (await evalIn(`document.querySelector('[data-field="inner.imposition"]').value`)) === '4');
  check('回填后成品尺寸没被改写', (await evalIn(`document.querySelector('${LEN}').value`)) === sizeBefore);
  await evalIn(`[...document.querySelectorAll('.sheet[aria-label="机台拼版"] button')].find((b) => b.textContent.trim() === '完成').click()`);
  await sleep(350);

  console.log('\n▸ 自定义预设库');
  await evalIn(`[...document.querySelectorAll('.header-actions .btn')].find((b) => b.textContent.trim() === '预设库').click()`);
  check('预设库打开', await waitFor(`!!document.querySelector('.sheet[aria-label="预设库"]')`));
  await sleep(200);
  await evalIn(`[...document.querySelectorAll('.sheet[aria-label="预设库"] button')].find((b) => b.textContent.includes('从当前参数保存为预设')).click()`);
  await sleep(200);
  await evalIn(`window.__setVal('.sheet[aria-label="预设库"] input[placeholder^="例：双胶纸"]', '测试预设A')`);
  await evalIn(`[...document.querySelectorAll('.sheet[aria-label="预设库"] button')].find((b) => b.textContent.trim() === '保存为预设').click()`);
  await sleep(300);
  const stored = await evalIn(`localStorage.getItem('cbc.presets.v1')`);
  check('预设已落到本机存储', typeof stored === 'string' && stored.includes('测试预设A'));
  const panelText = await evalIn(`document.querySelector('.sheet[aria-label="预设库"]').innerText`);
  check('自定义卡片已出现', panelText.includes('测试预设A'));
  await evalIn(`(() => {
    const b = [...document.querySelectorAll('.sheet[aria-label="预设库"] button')].find((x) => x.textContent.includes('测试预设A'));
    b?.click();
    return !!b;
  })()`);
  await sleep(250);
  check('套用后给出提示', (await evalIn(`document.body.innerText.includes('已把「测试预设A」应用')`)) === true);

  // 编辑自定义预设
  await evalIn(`[...document.querySelectorAll('.sheet[aria-label="预设库"] button')].find((b) => b.textContent.trim() === '编辑').click()`);
  await sleep(200);
  await evalIn(`window.__setVal('.sheet[aria-label="预设库"] input[placeholder^="例：双胶纸"]', '测试预设B')`);
  await evalIn(`[...document.querySelectorAll('.sheet[aria-label="预设库"] button')].find((b) => b.textContent.trim() === '保存修改').click()`);
  await sleep(300);
  check('编辑后名称更新', (await evalIn(`document.querySelector('.sheet[aria-label="预设库"]').innerText`)).includes('测试预设B'));

  // 删除自定义预设（headless 下把 confirm 替换成直接确认）
  await evalIn(`window.confirm = () => true`);
  await evalIn(`[...document.querySelectorAll('.sheet[aria-label="预设库"] button')].find((b) => b.textContent.trim() === '删除').click()`);
  await sleep(300);
  const storedAfter = await evalIn(`localStorage.getItem('cbc.presets.v1')`);
  check('删除自定义预设', !String(storedAfter).includes('测试预设B'));

  await evalIn(`[...document.querySelectorAll('.sheet[aria-label="预设库"] button')].find((b) => b.textContent.trim() === '完成').click()`);
  await sleep(350);

  console.log('\n▸ 手机端阻断不再死锁');
  await ws.send('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    mobile: false,
  });
  await evalIn(`location.reload()`);
  if (!(await waitFor(`!!document.querySelector('.mobile-dock')`, 8000))) throw new Error('手机端未渲染');
  await sleep(400);
  await installSetter();

  await evalIn(`window.__setVal('${LEN}', 'abc')`);
  await sleep(300);
  const barVisible = await evalIn(`(() => {
    const el = document.querySelector('.blocked-bar');
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  })()`);
  check('阻断提示在手机端可见', barVisible);
  check('价格条保留并提示暂停', (await evalIn(`document.querySelector('.mobile-dock').innerText`)).includes('已暂停报价'));

  await evalIn(`window.__setVal('${LEN}', '210')`);
  await sleep(350);
  check('改回合法值后出现「已核对数值」', (await evalIn(`document.querySelector('.blocked-bar')?.innerText ?? ''`)).includes('已核对数值'));
  await evalIn(`[...document.querySelectorAll('.blocked-bar button')].find((b) => b.textContent.includes('已核对数值'))?.click()`);
  await sleep(400);
  check(
    '点击后恢复报价',
    (await evalIn(`!document.querySelector('.blocked-bar') && !!document.querySelector('.result-amount')`)) === true,
  );

  console.log('\n▸ 体检条目可定位');
  // 先制造一个「带字段定位」的问题：内页纸张损耗 50% 远超常见上限 8%
  await evalIn(`window.__setVal('[data-field="inner.paperWaste"]', '50')`);
  await sleep(300);
  await evalIn(`[...document.querySelectorAll('.mobile-dock .dock-tab')].find((b) => b.textContent.includes('更多')).click()`);
  await sleep(350);
  await evalIn(`[...document.querySelectorAll('.sheet[aria-label="更多"] button')].find((b) => b.textContent.includes('参数自检')).click()`);
  check('体检面板打开', await waitFor(`!!document.querySelector('.sheet[aria-label="成本体检"]')`));
  await sleep(250);
  const clickable = await evalIn(`document.querySelectorAll('.sheet[aria-label="成本体检"] .issue.is-clickable').length`);
  check('问题条目可点击（有定位字段）', clickable > 0, `clickable=${clickable}`);

  console.log('────────────────────────────────────────');
  if (failures) {
    console.log(`✗ 失败 ${failures} 项`);
    process.exitCode = 1;
  } else {
    console.log('✓ 交互验收全部通过');
  }
} catch (e) {
  console.error('✗ 探针异常：', e instanceof Error ? e.message : e);
  process.exitCode = 1;
} finally {
  try {
    ws?.close();
  } catch {
    /* ignore */
  }
  browser.kill();
  srv.kill();
}
