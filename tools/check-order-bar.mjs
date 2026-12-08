// 订单条回归：真实 Chromium 几何检查 + 输入/单位/运费交互。
// 先 npm run build，再 node tools/check-order-bar.mjs。
// 可用 ORDER_REPORT_DIR 把 JSON 与截图保存到项目外；只使用隔离浏览器配置。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.ORDER_PORT || 5321);
const cdpPort = Number(process.env.ORDER_CDP || 9454);
const base = `http://127.0.0.1:${port}`;
const edge = process.env.CHECK_EDGE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const reportDir = process.env.ORDER_REPORT_DIR;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cbc-order-'));
const checks = [];
const measurements = [];
const runtimeErrors = [];
const failedRequests = [];
const classifiedNoise = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let server;
let browser;
let client;

function check(name, pass, detail = '') {
  checks.push({ name, pass: Boolean(pass), detail });
  console.log(`${pass ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
}

async function waitUntil(fn, label, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await sleep(100);
  }
  throw new Error(`等待超时：${label}`);
}

async function connect(url) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  let id = 0;
  const pending = new Map();
  const rejectAll = (error) => {
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(error);
    }
    pending.clear();
  };
  ws.addEventListener('close', () => rejectAll(new Error('CDP 连接已关闭')));
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(String(event.data));
    if (msg.id && pending.has(msg.id)) {
      const item = pending.get(msg.id);
      clearTimeout(item.timer);
      pending.delete(msg.id);
      if (msg.error) item.reject(new Error(msg.error.message));
      else item.resolve(msg.result);
    }
    if (msg.method === 'Runtime.exceptionThrown') runtimeErrors.push(msg.params.exceptionDetails);
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      runtimeErrors.push({ console: msg.params.args.map(arg => arg.value || arg.description) });
    }
    if (msg.method === 'Network.loadingFailed' && !msg.params.canceled) {
      failedRequests.push({ requestId: msg.params.requestId, error: msg.params.errorText });
    }
    if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
      // 既有静态页未配置 favicon：记录为已分类噪声，而不是掩盖应用错误。
      if (msg.params.entry.url === `${base}/favicon.ico`) classifiedNoise.push(msg.params.entry);
      else runtimeErrors.push(msg.params.entry);
    }
    if (msg.method === 'Network.responseReceived' && msg.params.response.status >= 400) {
      const response = { url: msg.params.response.url, status: msg.params.response.status };
      if (response.url === `${base}/favicon.ico` && response.status === 404) classifiedNoise.push(response);
      else failedRequests.push(response);
    }
  });
  return {
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const next = ++id;
        const timer = setTimeout(() => {
          pending.delete(next);
          reject(new Error(`CDP 超时：${method}`));
        }, 10000);
        pending.set(next, { resolve, reject, timer });
        ws.send(JSON.stringify({ id: next, method, params }));
      });
    },
    close() { ws.close(); },
  };
}

async function evaluate(expression) {
  const r = await client.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result?.value;
}

async function setViewport(width, height) {
  await client.send('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: 1, mobile: false,
  });
  await evaluate(`window.scrollTo(0, 0)`);
  await evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
}

async function measure() {
  return evaluate(`(() => {
    const bar = document.querySelector('.order-bar');
    const rect = el => {
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom };
    };
    const qty = bar.querySelector('.order-qty');
    const shipping = bar.querySelector('.chip-shipping');
    const unit = bar.querySelector('.unit-switch');
    const metrics = [...bar.querySelectorAll('.chip:not(.chip-shipping)')];
    const label = el => rect(el.querySelector('.cell-label, .field-label'));
    const values = [qty.querySelector('.field-box'), unit.querySelector('.unit-btns'),
      shipping.querySelector('.field-box'), ...metrics.map(el => el.querySelector('b'))];
    const inputs = [...bar.querySelectorAll('input')];
    const valueTextFits = metrics.every(el => {
      const value = el.querySelector('b');
      return value.scrollWidth <= value.clientWidth + 1;
    });
    const inside = (a, b) => a.x >= b.x - 1 && a.y >= b.y - 1 &&
      a.right <= b.right + 1 && a.bottom <= b.bottom + 1;
    return {
      width: innerWidth, bar: rect(bar), qty: rect(qty), unit: rect(unit), shipping: rect(shipping),
      qtyLabel: label(qty), unitLabel: label(unit), shippingLabel: label(shipping),
      labels: [qty, unit, shipping, ...metrics].map(label), values: values.map(rect),
      metricLabels: metrics.map(label), metricValues: metrics.map(el => rect(el.querySelector('b'))),
      buttons: [...unit.querySelectorAll('button')].map(rect),
      childrenInside: [...bar.children, ...bar.querySelector('.order-summary').children]
        .filter(el => getComputedStyle(el).display !== 'contents')
        .every(el => inside(rect(el), rect(bar))),
      leavesInside: [qty, unit, shipping, ...metrics].every(cell =>
        [...cell.querySelectorAll('.cell-label, .field-label, .field-box, .unit-btns, button, b')]
          .every(el => inside(rect(el), rect(cell)))),
      inputInside: inputs.every(el => inside(rect(el), rect(el.parentElement))),
      inputs: inputs.map(el => ({ rect: rect(el), parent: rect(el.parentElement), value: el.value })),
      valueTextFits,
      inputTextFits: inputs.every(el => el.scrollWidth <= el.clientWidth + 1),
      noOverflow: document.documentElement.scrollWidth <= innerWidth + 1 &&
        bar.scrollWidth <= bar.clientWidth + 1,
      controlsVisible: inputs.every(el => rect(el).width >= 50 && rect(el).height >= 40),
      resultVisible: getComputedStyle(document.querySelector('.result-col')).display !== 'none',
    };
  })()`);
}

async function screenshot(name, fullPage = false) {
  if (!reportDir) return;
  const m = await measure();
  const clip = fullPage ? undefined : {
    x: Math.max(0, m.bar.x - 8), y: Math.max(0, m.bar.y - 8),
    width: Math.min(m.width - Math.max(0, m.bar.x - 8), m.bar.width + 16),
    height: m.bar.height + 16, scale: 1,
  };
  const shot = await client.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: !fullPage, ...(clip ? { clip } : {}) });
  fs.writeFileSync(path.join(reportDir, `${name}.png`), Buffer.from(shot.data, 'base64'));
}

async function setInput(selector, value) {
  await evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    el.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
}

async function click(selector) {
  const box = await evaluate(`(() => {
    const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  await client.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...box });
  await client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...box });
  await evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
}

const near = (a, b) => Math.abs(a - b) <= 1;
try {
  if (reportDir) fs.mkdirSync(reportDir, { recursive: true });
  // 拒绝复用可能属于用户的服务/调试端口，以免测试污染非测试页面。
  for (const p of [port, cdpPort]) {
    const busy = await fetch(`http://127.0.0.1:${p}/`).then(() => true, () => false);
    if (busy) throw new Error(`测试端口 ${p} 已占用，请指定 ORDER_PORT / ORDER_CDP`);
  }
  server = spawn(process.execPath, [path.join(root, 'tools/serve.mjs')], {
    cwd: root, env: { ...process.env, PORT: String(port) }, stdio: 'ignore',
  });
  server.on('error', error => runtimeErrors.push({ message: error.message }));
  await waitUntil(() => fetch(base).then(r => r.ok, () => false), '静态服务');
  browser = spawn(edge, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
    `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  browser.on('error', error => runtimeErrors.push({ message: error.message }));
  let target;
  await waitUntil(async () => {
    const list = await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then(r => r.json(), () => []);
    target = list.find(t => t.type === 'page');
    return Boolean(target?.webSocketDebuggerUrl);
  }, '浏览器 CDP');
  client = await connect(target.webSocketDebuggerUrl);
  await Promise.all(['Page.enable', 'Runtime.enable', 'Log.enable', 'Network.enable'].map(m => client.send(m)));
  await client.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await client.send('Page.bringToFront');
  await setViewport(1280, 900);
  await client.send('Page.navigate', { url: base });
  await waitUntil(() => evaluate(`!!document.querySelector('.order-bar')`), '订单条');
  await evaluate('document.fonts.ready.then(() => true)');

  const cases = [[320, 740], [360, 800], [390, 844], [768, 1024], [900, 900],
    [901, 900], [1024, 768], [1080, 900], [1100, 900], [1239, 900], [1240, 900],
    [1280, 720], [1440, 900], [1920, 1080]];
  for (const [width, height] of cases) {
    await setViewport(width, height);
    const m = await measure();
    measurements.push(m);
    check(`${width}: 无页面或订单条横向溢出`, m.noOverflow);
    check(`${width}: 子单元未超出订单条`, m.childrenInside);
    check(`${width}: 标签和控件未跨出所属列`, m.leavesInside);
    check(`${width}: 指标数字不截断`, m.valueTextFits);
    check(`${width}: 输入元素完整落在边框内`, m.inputInside);
    check(`${width}: 输入框可用且可读`, m.controlsVisible);
    check(`${width}: 桌面/手机模式正确`, m.resultVisible === (width > 900));
    if (width <= 900) {
      check(`${width}: 数量标签与输入框保持横排`, near(m.qtyLabel.y + m.qtyLabel.height / 2, m.values[0].y + m.values[0].height / 2));
      check(`${width}: 单位与运费标签左边对齐`, near(m.unitLabel.x, m.shippingLabel.x) && near(m.unitLabel.x, m.bar.x));
      check(`${width}: 数量与运费输入框右边对齐`, near(m.values[0].right, m.values[2].right));
      check(`${width}: 三个指标标签/数值各自齐平`, m.metricLabels.every(r => near(r.y, m.metricLabels[0].y)) && m.metricValues.every(r => near(r.y, m.metricValues[0].y)));
      check(`${width}: 单位按钮触控高度不低于44px`, m.buttons.every(r => r.height >= 44));
    } else if (width >= 1240) {
      check(`${width}: 六列标签齐平`, m.labels.every(r => near(r.y, m.labels[0].y)));
      check(`${width}: 六列数值行顶底对齐`, m.values.every(r => near(r.y, m.values[0].y) && near(r.bottom, m.values[0].bottom)));
    } else {
      check(`${width}: 窄桌面三项控件同排对齐`, m.labels.slice(0, 3).every(r => near(r.y, m.labels[0].y)) && m.values.slice(0, 3).every(r => near(r.y, m.values[0].y) && near(r.bottom, m.values[0].bottom)));
      check(`${width}: 窄桌面指标行无错位`, m.metricLabels.every(r => near(r.y, m.metricLabels[0].y)) && m.metricValues.every(r => near(r.y, m.metricValues[0].y)));
    }
    if ([390, 768, 901, 1280, 1440].includes(width)) await screenshot(`order-${width}`, width <= 768);
  }

  // 模拟200%浏览器缩放下的可用CSS宽度，验证响应式重排及减少动态效果偏好。
  await setViewport(640, 450);
  await client.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  const zoomed = await measure();
  check('200%缩放等效宽度: 无溢出且控件可用', zoomed.noOverflow && zoomed.inputInside && zoomed.controlsVisible);
  await setViewport(1280, 900);

  const qty = '.order-qty input';
  const shipping = '[data-field="shippingFee"]';
  const initialPrice = await evaluate(`document.querySelector('.result-amount').textContent`);
  await setInput(qty, '');
  check('数量清空不锁死报价', await evaluate(`!document.querySelector('.blocked-bar') && document.querySelector('.result-amount').textContent === ${JSON.stringify(initialPrice)}`));
  await evaluate(`document.activeElement.blur()`);
  await waitUntil(() => evaluate(`document.querySelector('${qty}').value === '1000'`), '数量失焦归位');
  check('数量清空后失焦恢复1000', await evaluate(`document.querySelector('${qty}').value === '1000'`));
  await setInput(qty, '2000');
  check('数量修改参与计算', await evaluate(`document.querySelector('.result-amount').textContent !== ${JSON.stringify(initialPrice)}`));
  await setInput(qty, '1000');

  await setInput(shipping, '100');
  check('运费100元: 单本含运价增加0.1元', await evaluate(`document.querySelector('.result-landed').textContent.includes('3.765')`));
  await setInput(shipping, '');
  check('运费清空不阻断且沿用旧值', await evaluate(`!document.querySelector('.blocked-bar') && document.querySelector('.result-landed').textContent.includes('3.765')`));
  await evaluate(`document.activeElement.blur()`);
  await setInput(shipping, '0');
  await click('.unit-btn:nth-child(2)');
  check('cm按钮可点击: 210mm变21cm', await evaluate(`document.querySelector('[data-field="inner.len"]').value === '21'`));
  await click('.unit-btn:first-child');
  check('mm按钮可点击: 恢复210且报价不变', await evaluate(`document.querySelector('[data-field="inner.len"]').value === '210' && document.querySelector('.result-amount').textContent === ${JSON.stringify(initialPrice)}`));

  // 真正的键盘焦点：不是只检查DOM里存在按钮。
  await click(qty);
  await client.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
  await client.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
  check('键盘Tab能到单位按钮且焦点可见', await evaluate(`(() => {
    const el = document.activeElement;
    return el.matches('.unit-btn') && getComputedStyle(el).outlineStyle !== 'none';
  })()`));

  await setViewport(390, 844);
  await setInput(shipping, 'abc');
  check('手机端非法运费可见暂停提示', await evaluate(`!!document.querySelector('.blocked-bar') && document.querySelector('.mobile-dock').textContent.includes('已暂停报价')`));
  await setInput(shipping, '0');
  await evaluate(`document.querySelector('.blocked-bar button')?.click()`);
  await waitUntil(() => evaluate(`!document.querySelector('.blocked-bar')`), '恢复报价');
  check('手机端修正运费后恢复报价', await evaluate(`!!document.querySelector('.result-amount') && !document.querySelector('.blocked-bar')`));

  // 大值检验不能只靠 body overflow-x:hidden（内部控件可能已经被裁切）。
  await setInput(qty, '1000000');
  await evaluate(`document.activeElement.blur()`);
  await setInput(shipping, '123456.78');
  await evaluate(`document.activeElement.blur()`);
  for (const width of [320, 390, 901, 1280]) {
    await setViewport(width, 900);
    const m = await measure();
    check(`${width}: 大数量/运费不撑破布局`, m.noOverflow && m.childrenInside && m.leavesInside && m.inputInside && m.valueTextFits);
    check(`${width}: 100万本/六位运费完整可读`, m.inputTextFits);
  }
  // A4 Ctrl+P 不能因移动端断点隐藏结果；不调用真实打印机。
  for (const width of [794, 1280]) {
    await setViewport(width, 1123);
    await client.send('Emulation.setEmulatedMedia', { media: 'print' });
    const print = await evaluate(`(() => {
      const result = document.querySelector('.result-col');
      const workspace = document.querySelector('.workspace');
      return { visible: getComputedStyle(result).display !== 'none',
        fullWidth: result.getBoundingClientRect().width >= workspace.getBoundingClientRect().width - 2,
        paramsHidden: getComputedStyle(document.querySelector('.params-col')).display === 'none' };
    })()`);
    check(`${width}: 打印结果可见且占满内容宽度`, print.visible && print.fullWidth && print.paramsHidden);
    await client.send('Emulation.setEmulatedMedia', { media: 'screen' });
  }
  check('没有页面运行异常', runtimeErrors.length === 0, `errors=${runtimeErrors.length}`);
  check('没有失败的页面资源', failedRequests.length === 0, JSON.stringify(failedRequests));
} catch (error) {
  check('验收脚本完成', false, String(error.stack || error));
} finally {
  if (reportDir) {
    try {
      fs.writeFileSync(path.join(reportDir, 'order-report.json'), JSON.stringify({ checks, measurements, runtimeErrors, failedRequests, classifiedNoise }, null, 2));
    } catch (error) {
      check('写入验收报告', false, error.message);
    }
  }
  if (browser) {
    try { await client?.send('Browser.close'); } catch { /* 关闭时连接可能先结束 */ }
    browser.kill();
    if (browser.exitCode === null) {
      await Promise.race([new Promise(resolve => browser.once('exit', resolve)), sleep(2000)]);
    }
  }
  client?.close();
  server?.kill();
  if (path.dirname(profile) === path.resolve(os.tmpdir()) && path.basename(profile).startsWith('cbc-order-')) {
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (error) {
      console.warn(`临时浏览器配置未能清理：${profile}（${error.message}）`);
    }
  }
}
const failed = checks.filter(c => !c.pass);
console.log(`\n订单条验收：${checks.length - failed.length}/${checks.length} 通过`);
if (failed.length) process.exitCode = 1;
