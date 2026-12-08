const { app, ipcMain } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { spawn, spawnSync } = require('node:child_process');

const UA = 'CoilBookCost-Updater';
const DEFAULT_OWNER = 'Neutron-Fair';
const DEFAULT_REPO = 'Margin';

/**
 * 出网通道怎么选：优先 Chromium 网络栈（electron.net），失败再退回 node:https。
 *
 * 为什么（2026-11-22 实测）：api.github.com 的证书链在 Node 内置 CA bundle 里缺中间证书，
 * `https.request` 报 `unable to verify the first certificate`（提示 --use-system-ca），
 * 而 `net.request` 用的是 Windows 系统证书库，同一时刻返回 200。
 * 客户端用户机器不会装 Node 的额外 CA，所以必须走系统证书库，不能关校验。
 *
 * 单测里 electron 是替身（没有 net），这里惰性取，取不到就自动只用 https。
 */
function electronNet() {
  try {
    return require('electron').net;
  } catch {
    return undefined;
  }
}

/** 把底层网络错误翻译成用户能看懂的话（不要把裸 Node 报错丢到界面） */
function friendlyNetError(e) {
  const msg = String((e && e.message) || e || '');
  if (/unable to verify the first certificate|unable to get local issuer|self.signed|CERT_|ERR_CERT/i.test(msg)) {
    return 'TLS 证书校验失败（证书链不完整）';
  }
  if (/timeout|ETIMEDOUT/i.test(msg)) return '请求超时';
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(msg)) return '域名解析失败';
  if (/ECONNREFUSED/i.test(msg)) return '连接被拒绝';
  if (/ECONNRESET|EPIPE|socket hang up/i.test(msg)) return '连接被中断';
  return msg || '未知网络错误';
}

/** 只接受来自 app://bundle 主框架的调用，与 secrets 桥同口径 */
function isTrusted(event) {
  try {
    const u = new URL(event.senderFrame.url);
    return u.protocol === 'app:' && u.hostname === 'bundle' && event.senderFrame === event.sender.mainFrame;
  } catch {
    return false;
  }
}

function assertTrusted(event) {
  if (!isTrusted(event)) throw new Error('不可信的更新请求');
}

/** 1.2.0 > 1.1.1；允许前缀 v 与预发布后缀（后缀只比较数字段，够用） */
function compareVersions(a, b) {
  const norm = (v) =>
    String(v || '')
      .trim()
      .replace(/^v/i, '')
      .split(/[-+]/)[0]
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0);
  const pa = norm(a);
  const pb = norm(b);
  for (let i = 0; i < 3; i += 1) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x - y;
  }
  return 0;
}

const NET_TIMEOUT_MS = 25000;
const DOWNLOAD_IDLE_TIMEOUT_MS = 120000;

/**
 * Chromium 网络栈发 GET（走系统证书库与系统代理）。
 * 结果与 https 版同构：{status, json, text}；真正的网络错误才 reject。
 */
function requestJsonViaNet(net, url, token) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    let req;
    const timer = setTimeout(() => {
      try {
        req?.abort();
      } catch {
        /* ignore */
      }
      finish(reject, new Error('请求超时'));
    }, NET_TIMEOUT_MS);

    try {
      req = net.request({ url, method: 'GET', redirect: 'follow' });
    } catch (e) {
      clearTimeout(timer);
      return reject(e);
    }
    req.setHeader('User-Agent', UA);
    req.setHeader('Accept', 'application/vnd.github+json');
    if (token) req.setHeader('Authorization', `token ${token}`);
    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          /* 非 JSON 响应交给上层按状态码处理 */
        }
        finish(resolve, { status: res.statusCode, json, text });
      });
      res.on('error', (e) => finish(reject, e));
    });
    req.on('error', (e) => finish(reject, e));
    req.end();
  });
}

function requestJsonViaHttps(url, token, redirects = 0) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        method: 'GET',
        headers: {
          'User-Agent': UA,
          Accept: 'application/vnd.github+json',
          ...(token ? { Authorization: `token ${token}` } : {}),
        },
        timeout: 20000,
      },
      (res) => {
        const loc = res.headers.location;
        if (res.statusCode >= 300 && res.statusCode < 400 && loc && redirects < 3) {
          res.resume();
          return resolve(requestJsonViaHttps(loc, token, redirects + 1));
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            /* 非 JSON 响应交给上层按状态码处理 */
          }
          resolve({ status: res.statusCode, json, text });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    req.end();
  });
}

/** 查 Release：先走系统证书库（net），失败再退回 Node 自带通道 */
async function requestJson(url, token) {
  const net = electronNet();
  if (net) {
    try {
      return await requestJsonViaNet(net, url, token);
    } catch {
      /* 落到 https 再试一次 */
    }
  }
  return requestJsonViaHttps(url, token);
}

/** Chromium 网络栈下载（断点/进度同 https 版） */
function downloadViaNet(net, url, destPath, { token, onProgress } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let received = 0;
    let timer = null;
    const clear = () => {
      if (timer) clearTimeout(timer);
      timer = null;
    };
    const fail = (e) => {
      if (settled) return;
      settled = true;
      clear();
      // 已收到数据的失败不重试（重下代价太大）
      if (e && typeof e === 'object') e.received = received;
      reject(e);
    };
    const idle = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        try {
          req.abort();
        } catch {
          /* ignore */
        }
        fail(new Error('下载超时'));
      }, DOWNLOAD_IDLE_TIMEOUT_MS);
    };

    let req;
    try {
      req = net.request({ url, method: 'GET', redirect: 'follow' });
    } catch (e) {
      return fail(e);
    }
    req.setHeader('User-Agent', UA);
    req.setHeader('Accept', 'application/octet-stream');
    // 跨域重定向时 Chromium 会自行剥掉 Authorization，等价于旧实现「302 后丢弃 token」
    if (token) req.setHeader('Authorization', `token ${token}`);
    idle();

    req.on('response', (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return fail(new Error(`下载失败（HTTP ${res.statusCode}）`));
      }
      const total = Number(res.headers['content-length'] || 0);
      const out = fs.createWriteStream(destPath);
      res.on('data', (c) => {
        received += c.length;
        idle();
        onProgress?.(received, total);
      });
      res.on('error', fail);
      out.on('error', fail);
      res.pipe(out);
      out.on('finish', () => {
        out.close(() => {
          if (settled) return;
          settled = true;
          clear();
          resolve({ size: received, total });
        });
      });
    });
    req.on('error', fail);
    req.end();
  });
}

function downloadViaHttps(url, destPath, { token, onProgress, redirects = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        method: 'GET',
        headers: {
          'User-Agent': UA,
          Accept: 'application/octet-stream',
          ...(token ? { Authorization: `token ${token}` } : {}),
        },
        timeout: 30000,
      },
      (res) => {
        const loc = res.headers.location;
        if (res.statusCode >= 300 && res.statusCode < 400 && loc && redirects < 5) {
          res.resume();
          // 对象存储的签名直链自带凭据，继续带 token 会被拒绝
          return resolve(downloadViaHttps(loc, destPath, { token: '', onProgress, redirects: redirects + 1 }));
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`下载失败（HTTP ${res.statusCode}）`));
        }
        const total = Number(res.headers['content-length'] || 0);
        let received = 0;
        const out = fs.createWriteStream(destPath);
        res.on('data', (c) => {
          received += c.length;
          onProgress?.(received, total);
        });
        res.pipe(out);
        out.on('finish', () => out.close(() => resolve({ size: received, total })));
        out.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('下载超时')));
    req.on('error', reject);
    req.end();
  });
}

/** 下载安装包：同样优先系统证书库；net 在连接阶段就失败时退回 https */
async function downloadFile(url, destPath, opts = {}) {
  const net = electronNet();
  if (net) {
    try {
      return await downloadViaNet(net, url, destPath, opts);
    } catch (e) {
      const partial = Number(e && e.received) || 0;
      fs.rmSync(destPath, { force: true });
      if (partial > 0) throw e;
      return downloadViaHttps(url, destPath, opts);
    }
  }
  return downloadViaHttps(url, destPath, opts);
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const rs = fs.createReadStream(filePath);
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('end', () => resolve(hash.digest('hex')));
    rs.on('error', reject);
  });
}

/**
 * 把若干分片按顺序拼成一个文件，并按期望大小/哈希校验。
 * 抽成独立函数便于单测（拼接与校验是这条链路最容易出错的地方）。
 */
async function mergeParts(partPaths, outPath, { expectedSize = 0, expectedSha256 = '' } = {}) {
  fs.rmSync(outPath, { force: true });
  const ws = fs.createWriteStream(outPath);
  try {
    for (const p of partPaths) {
      await pipeline(fs.createReadStream(p), ws, { end: false });
    }
  } finally {
    await new Promise((resolve) => ws.end(resolve));
  }

  const st = fs.statSync(outPath);
  if (expectedSize > 0 && st.size !== expectedSize) {
    fs.rmSync(outPath, { force: true });
    throw new Error(`合并后大小不符（${st.size} ≠ ${expectedSize}），请重试`);
  }
  if (st.size < 1024) {
    fs.rmSync(outPath, { force: true });
    throw new Error('合并后的安装包不完整');
  }
  if (/^[a-f0-9]{64}$/.test(expectedSha256)) {
    const actual = await sha256File(outPath);
    if (actual !== expectedSha256) {
      fs.rmSync(outPath, { force: true });
      throw new Error('安装包校验失败（SHA-256 不一致），请重试');
    }
  }
  return { ok: true, path: outPath, size: st.size };
}

function registerUpdater() {
  ipcMain.handle('updater:current', async (event) => {
    assertTrusted(event);
    return { version: app.getVersion(), platform: process.platform };
  });

  ipcMain.handle('updater:check', async (event, opts = {}) => {
    assertTrusted(event);
    const owner = String(opts.owner || DEFAULT_OWNER).trim();
    const repo = String(opts.repo || DEFAULT_REPO).trim();
    const token = typeof opts.token === 'string' ? opts.token.trim() : '';
    const current = app.getVersion();
    if (!/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(repo)) return { ok: false, reason: 'bad-source', current };

    const url = `https://api.github.com/repos/${owner}/${repo}/releases/latest`;
    let res;
    try {
      res = await requestJson(url, token);
    } catch (e) {
      /*
       * 不把裸 Node 错误抛给渲染层：旧版 UI（1.2.2/1.2.3）没有 catch，
       * 会直接把「Error invoking remote method 'updater:check' …」弹到界面上。
       * 统一转成结构化结果 + 人话 detail，使渲染层可以退 Gitee 或提示原因。
       */
      return { ok: false, reason: 'network', current, detail: friendlyNetError(e) };
    }
    if (res.status === 401 || res.status === 403) return { ok: false, reason: 'auth', current };
    if (res.status === 404) return { ok: false, reason: 'not-found', current };
    if (res.status !== 200 || !res.json) return { ok: false, reason: `http-${res.status}`, current };

    const rel = res.json;
    const latest = String(rel.tag_name || '').replace(/^v/i, '');
    const assets = Array.isArray(rel.assets)
      ? rel.assets.map((a) => ({
          id: a.id,
          name: a.name,
          size: a.size,
          apiUrl: a.url,
          downloadUrl: a.browser_download_url,
        }))
      : [];
    return {
      ok: true,
      current,
      latest,
      hasUpdate: compareVersions(latest, current) > 0,
      tag: rel.tag_name,
      name: rel.name || rel.tag_name,
      notes: rel.body || '',
      publishedAt: rel.published_at || '',
      htmlUrl: rel.html_url || '',
      assets,
    };
  });

  ipcMain.handle('updater:download', async (event, opts = {}) => {
    assertTrusted(event);
    const { apiUrl, name } = opts;
    const token = typeof opts.token === 'string' ? opts.token.trim() : '';
    if (typeof apiUrl !== 'string' || !/^https:\/\/api\.github\.com\//.test(apiUrl)) throw new Error('无效的下载地址');
    if (typeof name !== 'string' || !/^[\w.\- ]+\.(exe|zip)$/i.test(name)) throw new Error('无效的文件名');

    const dir = path.join(app.getPath('temp'), 'coilbook-update');
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, name.replace(/[^\w.\- ]+/g, '_'));

    const sender = event.sender;
    let result;
    try {
      result = await downloadFile(apiUrl, dest, {
        token,
        onProgress: (received, total) => {
          if (!sender.isDestroyed()) sender.send('updater:progress', { received, total });
        },
      });
    } catch (e) {
      throw new Error(friendlyNetError(e));
    }

    const stat = fs.statSync(dest);
    if (stat.size < 1024) throw new Error('下载的安装包不完整');
    return { ok: true, path: dest, size: stat.size, expected: result.total };
  });

  /*
   * 分片下载（Gitee 的产物）：GitHub Release 的单附件没有大小限制，
   * 而 Gitee 发行版附件单文件上限 100MB，所以 142MB 的安装包在那里被切成
   * `<名称>.exe.part1/.part2`。这里按顺序下载、拼接、按清单校验后返回路径。
   */
  ipcMain.handle('updater:download-parts', async (event, opts = {}) => {
    assertTrusted(event);
    const urls = Array.isArray(opts.urls) ? opts.urls : [];
    const name = typeof opts.name === 'string' ? opts.name : '';
    const expectedSize = Number(opts.expectedSize) || 0;
    const expectedSha256 = typeof opts.expectedSha256 === 'string' ? opts.expectedSha256.trim().toLowerCase() : '';

    if (urls.length === 0 || urls.length > 8) throw new Error('无效的分片列表');
    for (const u of urls) {
      if (
        typeof u !== 'string' ||
        !/^https:\/\/(gitee\.com|github\.com|api\.github\.com|objects\.githubusercontent\.com)\//.test(u)
      ) {
        throw new Error('无效的下载地址');
      }
    }
    if (!/^[\w.\- ]+\.exe$/i.test(name)) throw new Error('无效的文件名');

    const dir = path.join(app.getPath('temp'), 'coilbook-update');
    fs.mkdirSync(dir, { recursive: true });
    const safe = name.replace(/[^\w.\- ]+/g, '_');
    const sender = event.sender;
    const total = expectedSize > 0 ? expectedSize : 0;
    let received = 0;
    const partPaths = [];

    for (let i = 0; i < urls.length; i += 1) {
      const dest = path.join(dir, `${safe}.part${i + 1}`);
      const base = received;
      try {
        await downloadFile(urls[i], dest, {
          token: '',
          onProgress: (n) => {
            if (!sender.isDestroyed()) sender.send('updater:progress', { received: base + n, total });
          },
        });
      } catch (e) {
        throw new Error(`第 ${i + 1} 个分片：${friendlyNetError(e)}`);
      }
      const st = fs.statSync(dest);
      if (st.size < 1024) throw new Error(`第 ${i + 1} 个分片下载不完整`);
      received = base + st.size;
      partPaths.push(dest);
    }

    const out = path.join(dir, safe);
    const merged = await mergeParts(partPaths, out, { expectedSize: total, expectedSha256 });
    for (const p of partPaths) fs.rmSync(p, { force: true });
    return merged;
  });

  /*
   * 安装目录能不能由当前用户直接写。
   *
   * 为什么需要（2026-12-08 实测）：用户把 1.2.5 装在 C:\Program Files\CoilBookCost
   * （allUsers 安装、卸载项写在 HKLM），该目录 ACL 只给 Administrators 完全控制，
   * 普通用户只有读+执行。此时应用内更新 spawn 的是一个**普通权限**的 cmd 去跑
   * 「静默卸载 → rmdir → 静默安装」，三步全要管理员：卸载器返回非 0、rmdir 拒绝访问、
   * 安装器检测到 allUsers 实例又要求提权 —— 而那个 UAC 是在主程序退出之后才弹的，
   * 用户看不到也没法配合，结果就是「安装包下好了、程序关了、版本没变」。
   * 用写探针文件判断，比 fs.access(W_OK) 在 Windows 上可靠。
   */
  function canWriteDir(dir) {
    const probe = path.join(dir, `.cbc-write-${process.pid}-${Date.now()}`);
    try {
      fs.writeFileSync(probe, 'x');
      fs.rmSync(probe, { force: true });
      return true;
    } catch {
      return false;
    }
  }

  ipcMain.handle('updater:install', async (event, filePath) => {
    assertTrusted(event);
    if (typeof filePath !== 'string') throw new Error('无效的安装包路径');
    const resolved = path.resolve(filePath);
    const tempRoot = path.resolve(app.getPath('temp'));
    if (!resolved.startsWith(tempRoot + path.sep)) throw new Error('安装包不在临时目录内');
    if (!/\.exe$/i.test(resolved)) throw new Error('不是可执行的安装包');
    if (!fs.existsSync(resolved)) throw new Error('安装包不存在，请重新下载');

    /*
     * 升级必须走「先退出、再卸载、最后全新安装」。
     *
     * 实测（2026-11-21）：直接静默覆盖安装，NSIS 会在升级流程里把整个安装目录
     * 改名成 $PLUGINSDIR\old-install，本机必然 rename 失败并 Abort（退出码 2），
     * 装完版本号不变、文件时间戳不变 —— 等于什么也没装上。
     * 而「全新安装」和「先静默卸载再安装」都是退出码 0。
     *
     * 顺序：等本进程退出 → 清残留 → 静默卸载 → 等 8 秒 → 兜底清目录 → 静默安装。
     * 数据在 %APPDATA%\CoilBookCost（userData），卸载不会删，草稿与方案都还在。
     */
    const exeDir = path.dirname(process.execPath);
    const uninstaller = path.join(exeDir, 'Uninstall CoilBookCost.exe');
    const needAdmin = !canWriteDir(exeDir);

    const steps = [
      'timeout /t 4 /nobreak >nul',
      'taskkill /F /IM CoilBookCost.exe /T >nul 2>&1',
      'timeout /t 1 /nobreak >nul',
    ];
    if (fs.existsSync(uninstaller)) {
      steps.push(`"${uninstaller}" /S`);
      steps.push('timeout /t 8 /nobreak >nul');
      steps.push(`rmdir /s /q "${exeDir}"`);
      steps.push('timeout /t 2 /nobreak >nul');
    }
    steps.push(`"${resolved}" /S`);

    if (!needAdmin) {
      /* user 目录（%LOCALAPPDATA%\Programs）：普通权限够用，不打扰用户 */
      const child = spawn('cmd.exe', ['/c', steps.join(' & ')], { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
      setTimeout(() => app.exit(0), 300);
      return { ok: true, elevated: false };
    }

    /*
     * 装在 Program Files（allUsers）：整条链必须提权。
     *
     * 先把步骤写成 .cmd，再用 PowerShell `Start-Process -Verb RunAs` 启动它 ——
     * 关键是**在应用还活着的时候**弹 UAC，用户能看见并点「是」。
     * UAC 被拒绝时 Start-Process 抛错（退出码非 0）→ 抛给渲染层，主程序**不退出**，
     * 用户可以重试；只有提权已受理才退出去让脚本接管。
     */
    const script = path.join(app.getPath('temp'), `coilbook-upgrade-${Date.now()}.cmd`);
    try {
      fs.writeFileSync(script, ['@echo off', ...steps, 'del "%~f0"'].join('\r\n'), 'utf8');
    } catch (e) {
      throw new Error(`无法写入升级脚本：${e.message}`);
    }
    const r = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        `Start-Process -FilePath cmd.exe -ArgumentList '/c', '${script}' -Verb RunAs -WindowStyle Hidden -ErrorAction Stop`,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 120000 },
    );
    if (r.status !== 0) {
      throw new Error(
        '安装需要管理员权限（当前装在 Program Files）。请重试，并在「用户账户控制」窗口里点「是」。',
      );
    }
    setTimeout(() => app.exit(0), 500);
    return { ok: true, elevated: true };
  });
}

module.exports = {
  registerUpdater,
  compareVersions,
  mergeParts,
  sha256File,
  friendlyNetError,
  // 仅用于诊断脚本（tools/probe-*.cjs）：验证证书链与下载链路，不参与业务
  _internals: { requestJson, downloadFile, electronNet },
};
