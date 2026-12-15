// 本地面板服务：只监听 127.0.0.1，提供状态查询、账号切换和 Codex 连通性测试。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  APP_ROOT,
  SwitchError,
  createAccount,
  deleteAccount,
  discoverAccountModels,
  discoverEndpoint,
  updateAccount,
  readStatus,
  runSwitch,
  syncCodexModels,
  testAccount,
} from './lib/switch-core.mjs';

const ROOT = process.env.DSH_SWITCH_ROOT ? path.resolve(process.env.DSH_SWITCH_ROOT) : APP_ROOT;
const WEB = path.join(ROOT, 'web');
const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'accounts.json'), 'utf8'));
const PORT = Number(process.env.PORT || config.port || 17877);
const HOST = '127.0.0.1';
const URL_BASE = `http://${HOST}:${PORT}/`;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

function sendJson(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  response.end(body);
}

function readBody(request, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    request.on('error', reject);
  });
}

function sendStatic(response, urlPath) {
  const decoded = decodeURIComponent(urlPath.split('?')[0]);
  const relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const target = path.resolve(WEB, relative);
  if (target !== WEB && !target.startsWith(WEB + path.sep)) {
    response.writeHead(403);
    response.end('Forbidden');
    return;
  }
  fs.readFile(target, (error, data) => {
    if (error) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('Not found');
      return;
    }
    response.writeHead(200, {
      'content-type': MIME[path.extname(target).toLowerCase()] || 'application/octet-stream',
      'cache-control': 'no-store',
    });
    response.end(data);
  });
}

function fail(response, error) {
  if (error instanceof SwitchError) {
    sendJson(response, 400, { ok: false, code: error.code, message: error.message, hint: error.hint });
    return;
  }
  sendJson(response, 500, { ok: false, code: 'INTERNAL', message: error.message });
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, URL_BASE);
  try {
    if (url.pathname === '/api/status' && request.method === 'GET') {
      return sendJson(response, 200, readStatus(ROOT));
    }
    if (url.pathname === '/api/switch' && request.method === 'POST') {
      const body = await readBody(request);
      if (!body.account) throw new SwitchError('BAD_REQUEST', '缺少 account 参数。');
      return sendJson(response, 200, runSwitch(body.account, { root: ROOT, model: body.model || null }));
    }
    if (url.pathname === '/api/sync' && request.method === 'POST') {
      return sendJson(response, 200, await syncCodexModels({ root: ROOT }));
    }
    if (url.pathname === '/api/accounts' && request.method === 'POST') {
      const body = await readBody(request);
      return sendJson(response, 200, await createAccount(body, { root: ROOT }));
    }
    if (url.pathname === '/api/accounts/update' && request.method === 'POST') {
      const body = await readBody(request);
      if (!body.id) throw new SwitchError('BAD_REQUEST', '缺少 id 参数。');
      return sendJson(response, 200, await updateAccount(body.id, body, { root: ROOT }));
    }
    if (url.pathname === '/api/accounts/delete' && request.method === 'POST') {
      const body = await readBody(request);
      if (!body.id) throw new SwitchError('BAD_REQUEST', '缺少 id 参数。');
      return sendJson(response, 200, deleteAccount(body.id, { root: ROOT, removeKey: body.removeKey === true }));
    }
    if (url.pathname === '/api/discover' && request.method === 'POST') {
      const body = await readBody(request);
      if (body.account) {
        return sendJson(response, 200, await discoverAccountModels(body.account, {
          root: ROOT,
          baseURL: body.baseURL,
          key: body.key,
        }));
      }
      return sendJson(response, 200, await discoverEndpoint({ baseURL: body.baseURL, key: body.key }));
    }
    if (url.pathname === '/api/test' && request.method === 'POST') {
      const body = await readBody(request);
      return sendJson(response, 200, await testAccount(body.account || 'codex', ROOT));
    }
    if (url.pathname.startsWith('/api/')) {
      return sendJson(response, 404, { ok: false, code: 'NOT_FOUND', message: '未知接口。' });
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405);
      response.end('Method not allowed');
      return;
    }
    return sendStatic(response, url.pathname);
  } catch (error) {
    return fail(response, error);
  }
});

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`端口 ${PORT} 已被占用：面板可能已经在运行。`);
    openBrowser();
    process.exit(0);
    return;
  }
  console.error(`服务启动失败：${error.message}`);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  DSH 账号切换面板已启动');
  console.log(`  地址：${URL_BASE}`);
  console.log('  关闭本窗口即可停止服务。');
  console.log('');
  if (!process.argv.includes('--no-open')) openBrowser();
});

function openBrowser() {
  const url = URL_BASE;
  const defaultExe = defaultBrowserExe();
  if (defaultExe && fs.existsSync(defaultExe)) {
    try {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      console.log(`  已在默认浏览器打开：${url}`);
      return;
    } catch {
      /* 继续尝试已知浏览器 */
    }
  }
  for (const candidate of browserCandidates()) {
    if (!fs.existsSync(candidate)) continue;
    try {
      spawn(candidate, [url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      console.log(`  已打开浏览器：${url}`);
      return;
    } catch {
      /* 尝试下一个 */
    }
  }
  console.log(`  未能自动打开浏览器，请手动访问：${url}`);
}

function defaultBrowserExe() {
  try {
    const output = execFileSync('reg', ['query', 'HKCR\\http\\shell\\open\\command', '/ve'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 4000,
    });
    const match = output.match(/"([^"]+?\.exe)"/i);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

function browserCandidates() {
  const programFiles = process.env['ProgramFiles'] || 'C:\\Program Files';
  const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const localAppData = process.env['LOCALAPPDATA'] || '';
  return [
    path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ].filter(Boolean);
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}