// 切换核心：解析软链接来源、生成 DSH 供应商配置、导入凭据、切换默认模型。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const APP_ROOT = path.resolve(HERE, '..');

export class SwitchError extends Error {
  constructor(code, message, hint = null) {
    super(message);
    this.code = code;
    this.hint = hint;
  }
}

function loadConfig(root) {
  const file = path.join(root, 'accounts.json');
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new SwitchError('CONFIG_MISSING', `读取 accounts.json 失败：${error.message}`);
  }
  if (!Array.isArray(cfg.accounts) || cfg.accounts.length === 0) {
    throw new SwitchError('CONFIG_INVALID', 'accounts.json 中没有账号定义。');
  }
  return cfg;
}

function cleanTarget(target) {
  if (!target) return null;
  let value = String(target);
  if (value.startsWith('\\\\?\\')) value = value.slice(4);
  return value;
}

function linkInfo(target) {
  try {
    const st = fs.lstatSync(target);
    const isLink = st.isSymbolicLink();
    return {
      exists: true,
      isLink,
      target: isLink ? cleanTarget(safeReadlink(target)) : null,
    };
  } catch {
    return { exists: false, isLink: false, target: null };
  }
}

function safeReadlink(target) {
  try {
    return fs.readlinkSync(target);
  } catch {
    return null;
  }
}

// 解析链接目录：优先单文件软链接，失败时回退到整目录 junction。
function resolvePaths(root) {
  const links = path.join(root, 'links');
  const codexFileConfig = path.join(links, 'codex-config.toml');
  const codexFileAuth = path.join(links, 'codex-auth.json');
  const codexHome = path.join(links, 'codex-home');
  const dshProfile = path.join(links, 'dsh-profile');
  const dshCredentials = path.join(links, 'dsh-credentials.yaml');
  const dshHome = path.join(links, 'dsh-home');

  let codex = null;
  if (fs.existsSync(codexFileConfig) || linkInfo(codexFileConfig).isLink) {
    codex = { config: codexFileConfig, auth: codexFileAuth, mode: 'files' };
  } else if (fs.existsSync(path.join(codexHome, 'config.toml'))) {
    codex = {
      config: path.join(codexHome, 'config.toml'),
      auth: path.join(codexHome, 'auth.json'),
      mode: 'home',
    };
  }

  let dsh = null;
  if (fs.existsSync(path.join(dshProfile, 'cordis.patch.yml'))) {
    dsh = {
      profile: dshProfile,
      patch: path.join(dshProfile, 'cordis.patch.yml'),
      credentials: fs.existsSync(dshCredentials) ? dshCredentials : path.join(dshHome, '.credentials.yaml'),
      mode: 'files',
    };
  } else if (fs.existsSync(path.join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml'))) {
    dsh = {
      profile: path.join(dshHome, 'profiles', 'desktop'),
      patch: path.join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml'),
      credentials: path.join(dshHome, '.credentials.yaml'),
      mode: 'home',
    };
  }

  return { root, links, codex, dsh };
}

function parseTomlValue(raw) {
  const value = String(raw).trim();
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value);
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1);
  if (value === 'true') return true;
  if (value === 'false') return false;
  const num = Number(value);
  if (value !== '' && !Number.isNaN(num)) return num;
  return value;
}

function parseCodexConfig(text) {
  const parsed = { model: null, modelProvider: null, reasoning: null, providers: {} };
  let section = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const sec = line.match(/^\[([^\]]+)\]$/);
    if (sec) {
      section = sec[1];
      continue;
    }
    const kv = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/);
    if (!kv) continue;
    const key = kv[1];
    if (section && section.startsWith('model_providers.')) {
      const name = section.slice('model_providers.'.length);
      parsed.providers[name] ??= {};
      parsed.providers[name][key] = parseTomlValue(kv[2]);
      continue;
    }
    if (!section) {
      if (key === 'model') parsed.model = parseTomlValue(kv[2]);
      else if (key === 'model_provider') parsed.modelProvider = parseTomlValue(kv[2]);
      else if (key === 'model_reasoning_effort') parsed.reasoning = parseTomlValue(kv[2]);
    }
  }
  return parsed;
}

function codexRoute(configPath) {
  let text;
  try {
    text = fs.readFileSync(configPath, 'utf8');
  } catch (error) {
    throw new SwitchError('CODEX_CONFIG_MISSING', `读取 Codex config.toml 失败：${error.message}`);
  }
  const cfg = parseCodexConfig(text);
  const providerName = cfg.modelProvider || Object.keys(cfg.providers)[0] || null;
  const provider = providerName ? cfg.providers[providerName] ?? {} : {};
  if (!cfg.model) throw new SwitchError('CODEX_CONFIG_INVALID', 'Codex config.toml 中没有 model 字段。');
  if (!provider.base_url) {
    throw new SwitchError(
      'CODEX_CONFIG_INVALID',
      `Codex config.toml 中没有找到 provider ${providerName || '(未知)'} 的 base_url。`,
    );
  }
  if (!/^https?:\/\//.test(String(provider.base_url))) {
    throw new SwitchError('CODEX_CONFIG_INVALID', `Codex base_url 不是 http(s) 地址：${provider.base_url}`);
  }
  return {
    providerKey: providerName,
    providerName: String(provider.name || providerName || 'packycode'),
    baseURL: String(provider.base_url),
    wireAPI: provider.wire_api ? String(provider.wire_api) : 'responses',
    model: String(cfg.model),
    reasoning: cfg.reasoning ? String(cfg.reasoning) : null,
  };
}

function readAuthKey(authPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(authPath, 'utf8'));
    const key = parsed.OPENAI_API_KEY;
    return typeof key === 'string' && key.trim() ? key.trim() : null;
  } catch {
    return null;
  }
}

/** 读取模型发现缓存。 */
function readModelCache(root) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(root, 'data', 'models-cache.json'), 'utf8'));
    return { ids: Array.isArray(parsed.ids) ? parsed.ids : [], updatedAt: parsed.updatedAt || null, baseURL: parsed.baseURL || null };
  } catch {
    return { ids: [], updatedAt: null, baseURL: null };
  }
}

function writeModelCache(root, cache) {
  const dir = path.join(root, 'data');
  fs.mkdirSync(dir, { recursive: true });
  writeAtomic(path.join(dir, 'models-cache.json'), `${JSON.stringify(cache, null, 2)}\n`);
}

/** 最终写入 profile 的模型清单：当前模型优先，其余按名称稳定排序。 */
function resolveModelList(account, route, cache) {
  const exclude = new Set(account.excludeModels || []);
  const seen = new Set();
  const ids = [];
  for (const id of [route.model, ...(cache.ids || []), ...(account.fallbackModels || [])]) {
    const value = String(id || '').trim();
    if (!value || exclude.has(value) || seen.has(value)) continue;
    seen.add(value);
    ids.push(value);
  }
  const primary = route.model;
  const rest = ids.filter((id) => id !== primary).sort((a, b) => a.localeCompare(b, 'en'));
  return seen.has(primary) ? [primary, ...rest] : rest;
}

/** 从网关拉取模型清单；失败时抛出，由调用方决定是否回退。 */
export async function discoverCodex(options = {}) {
  const root = options.root || APP_ROOT;
  const cfg = loadConfig(root);
  const account = cfg.accounts.find((item) => item.id === 'codex');
  const paths = resolvePaths(root);
  if (!paths.codex) throw new SwitchError('SETUP_REQUIRED', '尚未找到 Codex 配置链接，请先运行安装脚本。');
  if (!account) throw new SwitchError('CONFIG_INVALID', 'accounts.json 缺少 codex 账号。');
  const route = codexRoute(paths.codex.config);
  const key = readAuthKey(paths.codex.auth);
  if (!key) throw new SwitchError('AUTH_KEY_MISSING', 'Codex 的 auth.json 中没有可用的 OPENAI_API_KEY。');

  const url = `${route.baseURL.replace(/\/+$/, '')}/models`;
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(25000),
  });
  const text = await response.text();
  if (!response.ok) throw new SwitchError('DISCOVERY_FAILED', `模型列表接口返回 HTTP ${response.status}。`, summarizeError(text));
  let ids = [];
  try {
    const parsed = JSON.parse(text);
    const arr = Array.isArray(parsed?.data) ? parsed.data : Array.isArray(parsed?.models) ? parsed.models : [];
    ids = arr.map((item) => (typeof item === 'string' ? item : item?.id || item?.name || item?.model)).filter(Boolean);
  } catch {
    throw new SwitchError('DISCOVERY_FAILED', '模型列表接口返回的内容无法解析。');
  }
  if (ids.length === 0) throw new SwitchError('DISCOVERY_FAILED', '模型列表接口没有返回任何模型。');
  const cache = { ids, updatedAt: new Date().toISOString(), baseURL: route.baseURL };
  writeModelCache(root, cache);
  const models = resolveModelList(account, route, cache);
  return { ok: true, discovered: ids.length, models, excluded: ids.filter((id) => !models.includes(id)), updatedAt: cache.updatedAt };
}

function hasRef(text, name) {
  const re = new RegExp(`^\\s+${escapeRegExp(name)}:\\s*\\S`, 'm');
  return re.test(text);
}

/** 账号在 accounts.json 里自带的 Key（用于跨机器迁移）。 */
function accountApiKey(account) {
  const value = typeof account.apiKey === 'string' ? account.apiKey.trim() : '';
  return value || null;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function yamlScalar(value) {
  const text = String(value);
  if (/^[A-Za-z0-9._~+/=-]+$/.test(text)) return text;
  return JSON.stringify(text);
}

function findEntryRange(lines, id) {
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^- id:\s*(\S+)\s*$/);
    if (match && match[1] === id) {
      let end = lines.length;
      for (let j = i + 1; j < lines.length; j++) {
        if (/^- id:/.test(lines[j])) {
          end = j;
          break;
        }
      }
      return { start: i, end };
    }
  }
  return null;
}

function indentOf(line) {
  const match = line.match(/^(\s*)/);
  return match ? match[1].length : 0;
}

function readDefaultModel(text) {
  const lines = text.split('\n');
  const range = findEntryRange(lines, 'agent-default-model');
  const out = { provider: null, model: null };
  if (!range) return out;
  for (let i = range.start + 1; i < range.end; i++) {
    let match = lines[i].match(/^\s+provider:\s*(.+?)\s*$/);
    if (match && !out.provider) out.provider = unquote(match[1]);
    match = lines[i].match(/^\s+model:\s*(.+?)\s*$/);
    if (match && !out.model) out.model = unquote(match[1]);
  }
  return out;
}

function unquote(value) {
  const text = String(value).trim();
  if (text.startsWith('"') && text.endsWith('"')) {
    try {
      return JSON.parse(text);
    } catch {
      return text.slice(1, -1);
    }
  }
  if (text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1);
  return text;
}

function setDefaultModel(text, provider, model) {
  const lines = text.split('\n');
  const range = findEntryRange(lines, 'agent-default-model');
  if (!range) {
    while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
    lines.push(
      '- id: agent-default-model',
      '  name: "@deepseek-ai/dsh-agent-default-model"',
      '  config:',
      `    provider: ${yamlScalar(provider)}`,
      `    model: ${yamlScalar(model)}`,
      '',
    );
    return lines.join('\n');
  }
  let hasProvider = false;
  let hasModel = false;
  for (let i = range.start + 1; i < range.end; i++) {
    let match = lines[i].match(/^(\s+)provider:\s*/);
    if (match) {
      lines[i] = `${match[1]}provider: ${yamlScalar(provider)}`;
      hasProvider = true;
      continue;
    }
    match = lines[i].match(/^(\s+)model:\s*/);
    if (match) {
      lines[i] = `${match[1]}model: ${yamlScalar(model)}`;
      hasModel = true;
    }
  }
  if (!hasProvider || !hasModel) {
    let insertAt = range.end;
    for (let i = range.start + 1; i < range.end; i++) {
      if (/^ {2}config:\s*$/.test(lines[i])) {
        insertAt = i + 1;
        break;
      }
    }
    const additions = [];
    if (!hasProvider) additions.push(`    provider: ${yamlScalar(provider)}`);
    if (!hasModel) additions.push(`    model: ${yamlScalar(model)}`);
    lines.splice(insertAt, 0, ...additions);
  }
  return lines.join('\n');
}

function managedMarkers(key) {
  return {
    begin: `# >>> dsh-account-switch: ${key} provider (managed) >>>`,
    end: `# <<< dsh-account-switch: ${key} provider (managed) <<<`,
  };
}

function removeManagedBlock(lines, markerKey) {
  const markers = managedMarkers(markerKey);
  const begin = lines.findIndex((line) => line.includes(markers.begin));
  if (begin === -1) return;
  const end = lines.findIndex((line, index) => index > begin && line.includes(markers.end));
  if (end === -1) {
    lines.splice(begin, 1);
    return;
  }
  lines.splice(begin, end - begin + 1);
}

/**
 * 写入受管供应商块。
 * spec: { markerKey, providerId, displayName, apiKeyEnv, api, baseURL,
 *         defaultContextWindow?, defaultMaxTokens?, models: [{ id, name?, contextWindow?, maxTokens?, reasoningEfforts? }] }
 */
function upsertProviderBlock(text, spec) {
  const {
    markerKey,
    providerId,
    displayName,
    apiKeyEnv,
    api,
    baseURL,
    defaultContextWindow,
    defaultMaxTokens,
    models,
  } = spec;
  const markers = managedMarkers(markerKey);
  const lines = text.split('\n');
  removeManagedBlock(lines, markerKey);

  let range = findEntryRange(lines, 'llm-pi-ai');
  if (!range) {
    throw new SwitchError('PROFILE_SHAPE', 'profile 中找不到 llm-pi-ai 条目，无法写入供应商。');
  }
  let providersIndex = -1;
  for (let i = range.start + 1; i < range.end; i++) {
    if (/^\s+providers:\s*$/.test(lines[i])) {
      providersIndex = i;
      break;
    }
  }
  if (providersIndex === -1) {
    let configIndex = -1;
    for (let i = range.start + 1; i < range.end; i++) {
      if (/^ {2}config:\s*$/.test(lines[i])) {
        configIndex = i;
        break;
      }
    }
    if (configIndex === -1) {
      throw new SwitchError('PROFILE_SHAPE', 'llm-pi-ai 条目中没有 config 段，无法写入供应商。');
    }
    lines.splice(configIndex + 1, 0, '    providers:');
    providersIndex = configIndex + 1;
    range = findEntryRange(lines, 'llm-pi-ai');
  }

  const providersIndent = indentOf(lines[providersIndex]);
  const childIndent = ' '.repeat(providersIndent + 2);

  // 删除旧版（无标记）同名供应商块，避免 YAML 重复键。
  const legacyRe = new RegExp(`^${' '.repeat(providersIndent + 2)}${escapeRegExp(providerId)}:\\s*$`);
  for (let i = providersIndex + 1; i < lines.length; i++) {
    if (legacyRe.test(lines[i])) {
      let end = i + 1;
      while (end < lines.length) {
        const line = lines[end];
        if (line.trim() === '' || indentOf(line) > providersIndent + 1) {
          end++;
          continue;
        }
        break;
      }
      lines.splice(i, end - i);
      break;
    }
  }

  range = findEntryRange(lines, 'llm-pi-ai');
  for (let i = range.start + 1; i < range.end; i++) {
    if (/^\s+providers:\s*$/.test(lines[i])) {
      providersIndex = i;
      break;
    }
  }

  const block = [
    `${childIndent}${markers.begin}`,
    `${childIndent}${providerId}:`,
    `${childIndent}  displayName: ${yamlScalar(displayName)}`,
    `${childIndent}  apiKeyEnv: ${apiKeyEnv}`,
    `${childIndent}  api: ${api}`,
    `${childIndent}  baseURL: ${yamlScalar(baseURL)}`,
  ];
  if (Number(defaultContextWindow) > 0) block.push(`${childIndent}  defaultContextWindow: ${Number(defaultContextWindow)}`);
  if (Number(defaultMaxTokens) > 0) block.push(`${childIndent}  defaultMaxTokens: ${Number(defaultMaxTokens)}`);
  block.push(`${childIndent}  models:`);
  for (const model of models) {
    const id = typeof model === 'string' ? model : model.id;
    const meta = typeof model === 'string' ? {} : model;
    block.push(`${childIndent}    - id: ${yamlScalar(id)}`);
    block.push(`${childIndent}      name: ${yamlScalar(meta.name || id)}`);
    if (Number(meta.contextWindow) > 0) block.push(`${childIndent}      contextWindow: ${Number(meta.contextWindow)}`);
    if (Number(meta.maxTokens) > 0) block.push(`${childIndent}      maxTokens: ${Number(meta.maxTokens)}`);
    const efforts = meta.reasoningEfforts && meta.reasoningEfforts.length > 0 ? meta.reasoningEfforts : [];
    if (efforts.length > 0) {
      block.push(`${childIndent}      reasoningEfforts:`);
      for (const level of efforts) block.push(`${childIndent}        ${level}: ${level}`);
    }
  }
  block.push(`${childIndent}${markers.end}`);
  lines.splice(providersIndex + 1, 0, ...block);
  return lines.join('\n');
}

/** 读取某供应商在 profile 中登记的模型 id 列表。 */
/** 删除受管供应商块（带标记的整段；没有标记时按 provider key 删块）。 */
function removeProviderBlock(text, providerId, markerKey) {
  const lines = text.split('\n');
  const markers = managedMarkers(markerKey);
  const begin = lines.findIndex((line) => line.includes(markers.begin));
  if (begin !== -1) {
    const end = lines.findIndex((line, index) => index > begin && line.includes(markers.end));
    if (end === -1) lines.splice(begin, 1);
    else lines.splice(begin, end - begin + 1);
    return lines.join('\n');
  }

  const range = findEntryRange(lines, 'llm-pi-ai');
  if (!range) return text;
  let providersIndex = -1;
  for (let i = range.start + 1; i < range.end; i++) {
    if (/^\s+providers:\s*$/.test(lines[i])) {
      providersIndex = i;
      break;
    }
  }
  if (providersIndex === -1) return text;
  const providersIndent = indentOf(lines[providersIndex]);
  const keyRe = new RegExp(`^${' '.repeat(providersIndent + 2)}${escapeRegExp(providerId)}:\\s*$`);
  for (let i = providersIndex + 1; i < lines.length; i++) {
    if (keyRe.test(lines[i])) {
      let end = i + 1;
      while (end < lines.length && (lines[end].trim() === '' || indentOf(lines[end]) > providersIndent + 1)) end++;
      lines.splice(i, end - i);
      break;
    }
  }
  return lines.join('\n');
}

/** profile 中是否已有该 provider 的块。 */
function providerBlockExists(text, providerId) {
  return new RegExp(`^ {4,}${escapeRegExp(providerId)}:\\s*$`, 'm').test(text);
}

function readProviderModels(text, providerId) {
  const lines = text.split('\n');
  const range = findEntryRange(lines, 'llm-pi-ai');
  if (!range) return [];
  const providerRe = new RegExp(`^\\s+${escapeRegExp(providerId)}:\\s*$`);
  let start = -1;
  for (let i = range.start + 1; i < range.end; i++) {
    if (providerRe.test(lines[i])) {
      start = i;
      break;
    }
  }
  if (start === -1) return [];
  const providerIndent = indentOf(lines[start]);
  let modelsIndent = -1;
  const ids = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') continue;
    if (indentOf(line) <= providerIndent) break;
    if (/^\s+models:\s*$/.test(line)) {
      modelsIndent = indentOf(line);
      continue;
    }
    if (modelsIndent !== -1 && indentOf(line) > modelsIndent) {
      const match = line.match(/-\s+id:\s*(.+?)\s*$/);
      if (match) ids.push(unquote(match[1]));
    }
  }
  return ids;
}

function upsertCredentialRef(text, name, value) {
  const lines = text.split('\n');
  let refsIndex = lines.findIndex((line) => /^refs:\s*$/.test(line));
  if (refsIndex === -1) {
    while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
    if (!lines.some((line) => /^version:\s*\d+\s*$/.test(line))) lines.unshift('version: 1');
    lines.push('refs:');
    refsIndex = lines.length - 1;
  }
  let sectionEnd = lines.length;
  for (let i = refsIndex + 1; i < lines.length; i++) {
    if (/^[A-Za-z]/.test(lines[i])) {
      sectionEnd = i;
      break;
    }
  }
  const entryRe = new RegExp(`^(\\s+)${escapeRegExp(name)}:\\s*`);
  let found = false;
  for (let i = refsIndex + 1; i < sectionEnd; i++) {
    const match = lines[i].match(entryRe);
    if (match) {
      lines[i] = `${match[1]}${name}: ${yamlScalar(value)}`;
      found = true;
      break;
    }
  }
  if (!found) lines.splice(refsIndex + 1, 0, `  ${name}: ${yamlScalar(value)}`);
  return lines.join('\n');
}

/** 从凭据库删除一个引用；只删 refs 段内的条目。 */
function removeCredentialRef(text, name) {
  const lines = text.split('\n');
  const refsIndex = lines.findIndex((line) => /^refs:\s*$/.test(line));
  if (refsIndex === -1) return { text, removed: false };
  let sectionEnd = lines.length;
  for (let i = refsIndex + 1; i < lines.length; i++) {
    if (/^[A-Za-z]/.test(lines[i])) {
      sectionEnd = i;
      break;
    }
  }
  const entryRe = new RegExp(`^\\s+${escapeRegExp(name)}:\\s*`);
  for (let i = refsIndex + 1; i < sectionEnd; i++) {
    if (entryRe.test(lines[i])) {
      lines.splice(i, 1);
      return { text: lines.join('\n'), removed: true };
    }
  }
  return { text, removed: false };
}

function writeAtomic(target, text) {
  // 关键：如果 target 是软链接，必须写到它指向的真实文件上。
  // 直接 rename 到链接路径会把链接本身替换成普通文件（真实文件反而没被改）。
  let real = target;
  try {
    real = fs.realpathSync(target);
  } catch {
    /* 目标不存在时按原路径创建 */
  }
  const dir = path.dirname(real);
  const tmp = path.join(dir, `.dsh-account-switch.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmp, text, 'utf8');
  try {
    fs.renameSync(tmp, real);
  } catch {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    fs.writeFileSync(real, text, 'utf8');
  }
}

function backupFile(root, file) {
  const dir = path.join(root, 'data', 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const base = path.basename(file);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = path.join(dir, `${base}.${stamp}.bak`);
  fs.copyFileSync(file, target);
  const all = fs
    .readdirSync(dir)
    .filter((name) => name.startsWith(`${base}.`) && name.endsWith('.bak'))
    .sort();
  for (const name of all.slice(0, Math.max(0, all.length - 20))) {
    try {
      fs.unlinkSync(path.join(dir, name));
    } catch {
      /* ignore */
    }
  }
}

function readState(root) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(root, 'data', 'state.json'), 'utf8'));
    return { models: {}, active: null, updatedAt: null, ...parsed };
  } catch {
    return { models: {}, active: null, updatedAt: null };
  }
}

function writeState(root, state) {
  const dir = path.join(root, 'data');
  fs.mkdirSync(dir, { recursive: true });
  writeAtomic(path.join(dir, 'state.json'), `${JSON.stringify(state, null, 2)}\n`);
}

function providerToAccount(cfg, provider) {
  return cfg.accounts.find((account) => account.provider === provider) || null;
}

export function readStatus(root = APP_ROOT) {
  const cfg = loadConfig(root);
  const paths = resolvePaths(root);
  const state = readState(root);
  const warnings = [];

  let setupComplete = Boolean(paths.dsh);
  if (!paths.dsh) warnings.push('未找到 DSH 配置链接：请以管理员身份运行 setup.cmd。');
  if (!paths.codex && cfg.accounts.some((account) => (account.kind || account.id) === 'codex')) {
    warnings.push('未找到 Codex 配置链接；codex 账号不可用，其它账号不受影响。');
  }

  let current = { provider: null, model: null };
  let patchText = null;
  if (paths.dsh) {
    try {
      patchText = fs.readFileSync(paths.dsh.patch, 'utf8');
      current = readDefaultModel(patchText);
    } catch (error) {
      warnings.push(`读取 profile 失败：${error.message}`);
      setupComplete = false;
    }
  }
  const active = providerToAccount(cfg, current.provider)?.id ?? null;
  if (paths.dsh && !active) {
    warnings.push(`当前默认 provider 为 ${current.provider || '(未设置)'}，不属于已登记账号。`);
  }

  let credentialsText = '';
  if (paths.dsh) {
    try {
      credentialsText = fs.readFileSync(paths.dsh.credentials, 'utf8');
    } catch {
      warnings.push('读取 DSH 凭据库失败。');
    }
  }

  const accounts = cfg.accounts.map((account) => {
    const item = {
      id: account.id,
      label: account.label,
      subtitle: account.subtitle,
      provider: account.provider,
      credentialRef: account.credentialRef,
      accent: account.accent,
      model: account.model,
      active: active === account.id,
      keyConfigured: false,
      keyInConfig: false,
      keyFrom: null,
      note: null,
      detail: null,
    };
    const kind = account.kind || (account.id === 'codex' ? 'codex' : account.baseURL ? 'openai' : 'native');
    item.kind = kind;
    if (kind === 'codex') {
      if (paths.codex) {
        try {
          const route = codexRoute(paths.codex.config);
          const cache = readModelCache(root);
          item.model = (active === account.id && current.model) || (state.models && state.models[account.id]) || route.model;
          item.models = readProviderModels(patchText || '', account.provider);
          if (item.models.length === 0) item.models = resolveModelList(account, route, cache);
          if (!item.models.includes(route.model)) item.models.unshift(route.model);
          item.keyFrom = 'credentials.yaml';
          item.detail = {
            baseURL: route.baseURL,
            wireAPI: route.wireAPI,
            providerName: route.providerName,
            reasoning: route.reasoning,
            sourceModel: route.model,
            cacheUpdatedAt: cache.updatedAt,
          };
        } catch (error) {
          item.note = error.message;
        }
      } else {
        item.note = '未找到 Codex 配置（仅影响 codex 账号）';
      }
    } else if (kind === 'openai') {
      const configured = (Array.isArray(account.models) ? account.models : [])
        .map((item) => (typeof item === 'string' ? item : item && item.id))
        .filter(Boolean);
      item.models = configured;
      item.model = (active === account.id && current.model) || (state.models && state.models[account.id]) || account.model || configured[0] || null;
      item.keyFrom = 'credentials.yaml';
      item.detail = { baseURL: account.baseURL, api: account.api || 'openai-completions', providerName: account.provider };
      if (!account.baseURL) item.note = 'accounts.json 缺少 baseURL';
      if (configured.length === 0) item.note = 'accounts.json 没有配置 models';
    } else {
      if (state.models && state.models[account.id]) item.model = state.models[account.id];
      if (active === account.id && current.model) item.model = current.model;
      item.models = readProviderModels(patchText || '', account.provider);
      if (item.models.length === 0 && account.model) item.models = [account.model];
      item.keyFrom = 'credentials.yaml';
    }
    if (item.keyFrom === 'credentials.yaml') {
      item.keyConfigured = hasRef(credentialsText, account.credentialRef) || Boolean(account.apiKey);
      if (account.apiKey) item.keyFrom = 'accounts.json';
      item.keyInConfig = Boolean(account.apiKey);
    }
    return item;
  });

  return {
    ok: true,
    setupComplete,
    active,
    current,
    accounts,
    links: fixupLinkReport(linkList(paths)),
    state,
    warnings,
  };
}

/** 标注被意外替换成普通文件的链接，提示重新安装。 */
function fixupLinkReport(links) {
  return links.map((link) => {
    if (link.exists && !link.isLink && /codex-config\.toml|codex-auth\.json|dsh-credentials\.yaml$/.test(link.path)) {
      return { ...link, stale: true, warning: '这是一个普通文件而非软链接，请重新运行 setup.cmd' };
    }
    return link;
  });
}

function linkList(paths) {
  const defs = [
    ['DSH profile', path.join(paths.links, 'dsh-profile')],
    ['DSH 凭据库', path.join(paths.links, 'dsh-credentials.yaml')],
    ['Codex 配置', path.join(paths.links, 'codex-config.toml')],
    ['Codex 认证', path.join(paths.links, 'codex-auth.json')],
    ['备用：Codex 目录', path.join(paths.links, 'codex-home')],
    ['备用：DSH 目录', path.join(paths.links, 'dsh-home')],
  ];
  return defs.map(([label, targetPath]) => {
    const info = linkInfo(targetPath);
    return {
      label,
      path: targetPath,
      exists: info.exists,
      isLink: info.isLink,
      target: info.target,
    };
  });
}

export function runSwitch(accountId, options = {}) {
  const root = options.root || APP_ROOT;
  const dryRun = Boolean(options.dryRun);
  const cfg = loadConfig(root);
  const account = cfg.accounts.find((item) => item.id === accountId);
  if (!account) throw new SwitchError('UNKNOWN_ACCOUNT', `未知账号：${accountId}`);

  const paths = resolvePaths(root);
  if (!paths.dsh) {
    throw new SwitchError('SETUP_REQUIRED', '尚未找到 DSH 配置链接，请先以管理员身份运行 setup.cmd。');
  }
  if (accountId === 'codex' && !paths.codex) {
    throw new SwitchError('SETUP_REQUIRED', '尚未找到 Codex 配置链接，请先以管理员身份运行 setup.cmd。');
  }

  let patchText;
  try {
    patchText = fs.readFileSync(paths.dsh.patch, 'utf8');
  } catch (error) {
    throw new SwitchError('PROFILE_READ', `读取 DSH profile 失败：${error.message}`);
  }
  const current = readDefaultModel(patchText);
  const previous = providerToAccount(cfg, current.provider)?.id ?? null;
  const state = readState(root);
  const nextState = {
    ...state,
    models: { ...(state.models || {}) },
    active: accountId,
    updatedAt: new Date().toISOString(),
  };
  const warnings = [];
  const changed = [];
  let resultModels = null;
  let resultRegistered = [];

  let nextPatch = patchText;
  let credentialsText = '';
  let credentialsChanged = false;
  try {
    credentialsText = fs.readFileSync(paths.dsh.credentials, 'utf8');
  } catch {
    credentialsText = 'version: 1\nrefs:\n';
  }
  let nextCredentials = credentialsText;

  const kind = account.kind || (account.id === 'codex' ? 'codex' : account.baseURL ? 'openai' : 'native');

  if (kind === 'codex') {
    const route = codexRoute(paths.codex.config);
    const key = readAuthKey(paths.codex.auth);
    if (!key && !dryRun) {
      throw new SwitchError(
        'AUTH_KEY_MISSING',
        'Codex 的 auth.json 中没有可用的 OPENAI_API_KEY。',
        '请先在 Codex 客户端完成登录，或检查 auth.json 是否被其他账号文件覆盖。',
      );
    }
    const api = route.wireAPI === 'chat' ? 'openai-completions' : 'openai-responses';
    if (route.wireAPI === 'chat') {
      warnings.push('Codex 当前使用 chat 协议，DSH 端按 openai-completions 接入。');
    } else if (route.wireAPI !== 'responses') {
      warnings.push(`Codex 的 wire_api 为 ${route.wireAPI}，DSH 端按 openai-responses 接入。`);
    }
    const models = resolveModelList(account, route, readModelCache(root));
    const requested = options.model ? String(options.model) : null;
    if (requested && !models.includes(requested)) models.unshift(requested);
    const targetModel = requested || nextState.models[account.id] || (current.provider === account.provider && current.model) || route.model;
    const defaultModel = models.includes(targetModel) ? targetModel : route.model;
    if (defaultModel !== targetModel) warnings.push(`模型 ${targetModel} 不在可用清单中，改用 ${defaultModel}。`);

    nextPatch = upsertProviderBlock(nextPatch, {
      markerKey: 'codex',
      providerId: account.provider,
      displayName: `Codex (${route.providerName})`,
      apiKeyEnv: account.credentialRef,
      api,
      baseURL: route.baseURL,
      defaultContextWindow: Number(account.contextWindow) || 272000,
      defaultMaxTokens: Number(account.maxTokens) || 128000,
      models: models.map((id) => ({
        id,
        name: id,
        contextWindow: account.contextWindow,
        maxTokens: account.maxTokens,
        reasoningEfforts: account.reasoningEfforts,
      })),
    });
    nextPatch = setDefaultModel(nextPatch, account.provider, defaultModel);
    if (key) {
      nextCredentials = upsertCredentialRef(nextCredentials, account.credentialRef, key);
      credentialsChanged = nextCredentials !== credentialsText;
    }
    nextState.models[account.id] = defaultModel;
    resultModels = defaultModel;
    resultRegistered = models;
  } else if (kind === 'openai') {
    const declared = Array.isArray(account.models) ? account.models : [];
    const modelSpecs = declared
      .map((item) => (typeof item === 'string' ? { id: item } : { ...item }))
      .filter((item) => item && item.id);
    const models = modelSpecs.map((item) => item.id);
    if (models.length === 0) {
      throw new SwitchError('MODEL_UNKNOWN', `账号 ${account.label} 没有配置任何模型（accounts.json 的 models）。`);
    }
    if (!account.baseURL) throw new SwitchError('CONFIG_INVALID', `账号 ${account.label} 缺少 baseURL。`);
    const requested = options.model ? String(options.model) : null;
    let targetModel =
      requested ||
      nextState.models[account.id] ||
      (current.provider === account.provider && current.model) ||
      account.model ||
      models[0];
    if (!models.includes(targetModel)) {
      if (requested) {
        modelSpecs.push({ id: targetModel });
        models.unshift(targetModel);
      } else {
        warnings.push(`模型 ${targetModel} 不在账号清单中，改用 ${models[0]}。`);
        targetModel = models[0];
      }
    }
    nextPatch = upsertProviderBlock(nextPatch, {
      markerKey: account.provider,
      providerId: account.provider,
      displayName: account.displayName || account.label,
      apiKeyEnv: account.credentialRef,
      api: account.api || 'openai-completions',
      baseURL: account.baseURL,
      defaultContextWindow: account.contextWindow,
      defaultMaxTokens: account.maxTokens,
      models: modelSpecs.map((item) => ({
        id: item.id,
        name: item.name || item.id,
        contextWindow: item.contextWindow || account.contextWindow,
        maxTokens: item.maxTokens || account.maxTokens,
        reasoningEfforts: item.reasoningEfforts || account.reasoningEfforts,
      })),
    });
    nextPatch = setDefaultModel(nextPatch, account.provider, targetModel);
    const portableKey = accountApiKey(account);
    if (portableKey) {
      nextCredentials = upsertCredentialRef(nextCredentials, account.credentialRef, portableKey);
      credentialsChanged = nextCredentials !== credentialsText;
    } else if (!hasRef(nextCredentials, account.credentialRef)) {
      warnings.push(`凭据库中没有 ${account.credentialRef}，切过去后请求会失败；请先写入 Key（见文档）。`);
    }
    nextState.models[account.id] = targetModel;
    resultModels = targetModel;
    resultRegistered = models;
  } else {
    const registered = readProviderModels(patchText, account.provider);
    const requested = options.model ? String(options.model) : null;
    let targetModel = requested || nextState.models[account.id] || account.model || current.model;
    if (registered.length > 0 && !registered.includes(targetModel)) {
      warnings.push(`模型 ${targetModel} 不在 profile 的 ${account.label} 清单中，改用 ${registered[0]}。`);
      targetModel = registered[0];
    }
    if (!targetModel) throw new SwitchError('MODEL_UNKNOWN', `不知道 ${account.label} 要切换到哪个模型。`);
    nextPatch = setDefaultModel(nextPatch, account.provider, targetModel);
    if (previous === account.id && current.model) nextState.models[account.id] = current.model;
    else nextState.models[account.id] = targetModel;
    const portableKey = accountApiKey(account);
    if (portableKey) {
      nextCredentials = upsertCredentialRef(nextCredentials, account.credentialRef, portableKey);
      credentialsChanged = nextCredentials !== credentialsText;
    } else if (!hasRef(nextCredentials, account.credentialRef)) {
      warnings.push(`凭据库中没有 ${account.credentialRef}，${account.label} 请求可能失败。`);
    }
    resultModels = targetModel;
    resultRegistered = registered;
  }

  if (nextPatch !== patchText) changed.push('profile');
  if (credentialsChanged) changed.push('credentials');

  if (!dryRun && changed.length > 0) {
    if (changed.includes('profile')) backupFile(root, paths.dsh.patch);
    if (changed.includes('credentials')) backupFile(root, paths.dsh.credentials);
    if (credentialsChanged) writeAtomic(paths.dsh.credentials, nextCredentials);
    if (nextPatch !== patchText) writeAtomic(paths.dsh.patch, nextPatch);
    writeState(root, nextState);
  } else if (!dryRun) {
    writeState(root, nextState);
  }

  if (!dryRun) {
    // 确认凭据真的落到真实文件上（软链接可能被替换成普通文件）
    try {
      const verify = fs.readFileSync(paths.dsh.credentials, 'utf8');
      if (accountId === 'codex' && !hasRef(verify, account.credentialRef)) {
        warnings.push('凭据写入后校验失败：请重新以管理员身份运行 setup.cmd 修复软链接。');
      }
    } catch {
      /* 校验失败不影响主流程 */
    }
  }

  return {
    ok: true,
    dryRun,
    account: accountId,
    accountLabel: account.label,
    previous,
    provider: account.provider,
    model: resultModels,
    registered: resultRegistered,
    changed,
    warnings,
    nothingToDo: changed.length === 0 && previous === accountId,
  };
}

/** 只刷新 Codex 供应商的模型清单，不改变当前默认账号。 */
export async function syncCodexModels(options = {}) {
  const root = options.root || APP_ROOT;
  const dryRun = Boolean(options.dryRun);
  const cfg = loadConfig(root);
  const account = cfg.accounts.find((item) => item.id === 'codex');
  if (!account) throw new SwitchError('CONFIG_INVALID', 'accounts.json 缺少 codex 账号。');
  const paths = resolvePaths(root);
  if (!paths.codex || !paths.dsh) throw new SwitchError('SETUP_REQUIRED', '尚未找到配置链接，请先运行 setup.cmd。');

  const discovery = await discoverCodex({ root });
  const route = codexRoute(paths.codex.config);
  const api = route.wireAPI === 'chat' ? 'openai-completions' : 'openai-responses';

  let patchText;
  try {
    patchText = fs.readFileSync(paths.dsh.patch, 'utf8');
  } catch (error) {
    throw new SwitchError('PROFILE_READ', `读取 DSH profile 失败：${error.message}`);
  }
  const current = readDefaultModel(patchText);
  const before = readProviderModels(patchText, account.provider);
  let nextPatch = upsertProviderBlock(patchText, {
    markerKey: 'codex',
    providerId: account.provider,
    displayName: `Codex (${route.providerName})`,
    apiKeyEnv: account.credentialRef,
    api,
    baseURL: route.baseURL,
    defaultContextWindow: Number(account.contextWindow) || 272000,
    defaultMaxTokens: Number(account.maxTokens) || 128000,
    models: discovery.models.map((id) => ({
      id,
      name: id,
      contextWindow: account.contextWindow,
      maxTokens: account.maxTokens,
      reasoningEfforts: account.reasoningEfforts,
    })),
  });
  // 默认模型若属于该供应商但已被移除，纠正到清单内的模型
  if (current.provider === account.provider && !discovery.models.includes(current.model)) {
    nextPatch = setDefaultModel(nextPatch, account.provider, discovery.models[0]);
  }

  const changed = nextPatch !== patchText;
  const credentialsText = (() => {
    try {
      return fs.readFileSync(paths.dsh.credentials, 'utf8');
    } catch {
      return 'version: 1\nrefs:\n';
    }
  })();
  const key = readAuthKey(paths.codex.auth);
  let nextCredentials = credentialsText;
  let credentialsChanged = false;
  if (key) {
    nextCredentials = upsertCredentialRef(credentialsText, account.credentialRef, key);
    credentialsChanged = nextCredentials !== credentialsText;
  }

  if (changed && !dryRun) {
    backupFile(root, paths.dsh.patch);
    writeAtomic(paths.dsh.patch, nextPatch);
  }
  if (credentialsChanged && !dryRun) {
    backupFile(root, paths.dsh.credentials);
    writeAtomic(paths.dsh.credentials, nextCredentials);
  }
  return {
    ok: true,
    dryRun,
    discovered: discovery.discovered,
    registered: discovery.models,
    before,
    added: discovery.models.filter((id) => !before.includes(id)),
    removed: before.filter((id) => !discovery.models.includes(id)),
    changed: changed || credentialsChanged,
    profileChanged: changed,
    credentialsChanged,
    keyAvailable: Boolean(key),
    updatedAt: discovery.updatedAt,
  };
}

export async function testCodex(root = APP_ROOT) {
  const paths = resolvePaths(root);
  if (!paths.codex) {
    throw new SwitchError('SETUP_REQUIRED', '尚未找到 Codex 配置链接，请先以管理员身份运行 setup.cmd。');
  }
  const route = codexRoute(paths.codex.config);
  const key = readAuthKey(paths.codex.auth);
  if (!key) throw new SwitchError('AUTH_KEY_MISSING', 'Codex 的 auth.json 中没有可用的 OPENAI_API_KEY。');

  const base = route.baseURL.replace(/\/+$/, '');
  const url = `${base}/models`;
  const started = Date.now();
  try {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(20000),
    });
    const text = await response.text();
    return {
      ok: response.ok,
      status: response.status,
      ms: Date.now() - started,
      endpoint: url,
      message: response.ok ? '鉴权通过，接口可达。' : summarizeError(text),
    };
  } catch (error) {
    const cause = error && error.cause ? error.cause.code || error.cause.message : null;
    return {
      ok: false,
      status: 0,
      ms: Date.now() - started,
      endpoint: url,
      message: `网络请求失败：${cause || error.message}`,
    };
  }
}

function summarizeError(text) {
  const raw = String(text || '').trim();
  if (!raw) return '服务端返回空响应。';
  let message = raw;
  try {
    const parsed = JSON.parse(raw);
    message =
      parsed?.error?.message ||
      parsed?.error ||
      parsed?.message ||
      raw;
  } catch {
    /* keep raw */
  }
  message = String(message).replace(/\s+/g, ' ').trim();
  return message.length > 240 ? `${message.slice(0, 240)}…` : message;
}

/** 读取凭据库中某个 ref 的值（不对外输出）。 */
function getRefValue(text, name) {
  const re = new RegExp(`^\\s+${escapeRegExp(name)}:\\s*(.+?)\\s*$`, 'm');
  const match = text.match(re);
  if (!match) return null;
  const value = unquote(match[1]);
  return value || null;
}

/** 写入或更新某账号的 API Key；Key 只进凭据库，不经过参数或日志。 */
export function setAccountKey(accountId, key, root = APP_ROOT) {
  const cfg = loadConfig(root);
  const account = cfg.accounts.find((item) => item.id === accountId);
  if (!account) throw new SwitchError('UNKNOWN_ACCOUNT', `未知账号：${accountId}`);
  const value = String(key || '').trim();
  if (!value) throw new SwitchError('EMPTY_KEY', 'Key 为空，未写入。');
  const paths = resolvePaths(root);
  if (!paths.dsh) throw new SwitchError('SETUP_REQUIRED', '尚未找到 DSH 凭据库链接，请先运行 setup.cmd。');

  let credentialsText;
  try {
    credentialsText = fs.readFileSync(paths.dsh.credentials, 'utf8');
  } catch {
    credentialsText = 'version: 1\nrefs:\n';
  }
  const next = upsertCredentialRef(credentialsText, account.credentialRef, value);
  if (next !== credentialsText) {
    backupFile(root, paths.dsh.credentials);
    writeAtomic(paths.dsh.credentials, next);
  }
  // 如果账号启用了“Key 随 accounts.json 保存”，同步更新，避免旧 Key 覆盖
  let configUpdated = false;
  if (typeof account.apiKey === 'string' && account.apiKey.trim()) {
    account.apiKey = value;
    const configPath = path.join(root, 'accounts.json');
    backupFile(root, configPath);
    writeAtomic(configPath, `${JSON.stringify(cfg, null, 2)}\n`);
    configUpdated = true;
  }
  const written = getRefValue(next, account.credentialRef);
  return {
    ok: Boolean(written),
    account: account.id,
    credentialRef: account.credentialRef,
    changed: next !== credentialsText,
    configUpdated,
    length: value.length,
  };
}

/** 列出账号端点提供的模型 id，便于填 accounts.json。 */
export async function listModels(accountId, root = APP_ROOT) {
  const cfg = loadConfig(root);
  const account = cfg.accounts.find((item) => item.id === accountId);
  if (!account) throw new SwitchError('UNKNOWN_ACCOUNT', `未知账号：${accountId}`);
  const kind = account.kind || (account.id === 'codex' ? 'codex' : account.baseURL ? 'openai' : 'native');
  const paths = resolvePaths(root);

  let baseURL = account.baseURL;
  let key = null;
  if (kind === 'codex') {
    if (!paths.codex) throw new SwitchError('SETUP_REQUIRED', '尚未找到 Codex 配置链接。');
    const route = codexRoute(paths.codex.config);
    baseURL = route.baseURL;
    key = readAuthKey(paths.codex.auth);
  } else if (kind === 'openai') {
    const credentials = (() => {
      try {
        return fs.readFileSync(paths.dsh.credentials, 'utf8');
      } catch {
        return '';
      }
    })();
    key = accountApiKey(account) || getRefValue(credentials, account.credentialRef);
  } else {
    throw new SwitchError('TEST_UNSUPPORTED', `${account.label} 是 profile 内置供应商，模型清单以 profile 为准。`);
  }
  if (!key) throw new SwitchError('AUTH_KEY_MISSING', `凭据库中没有 ${account.credentialRef}。`);

  const url = `${String(baseURL).replace(/\/+$/, '')}/models`;
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(25000),
  });
  const text = await response.text();
  if (!response.ok) throw new SwitchError('DISCOVERY_FAILED', `模型列表返回 HTTP ${response.status}。`, summarizeError(text));
  let ids = [];
  try {
    const parsed = JSON.parse(text);
    const arr = Array.isArray(parsed?.data) ? parsed.data : Array.isArray(parsed?.models) ? parsed.models : [];
    ids = arr.map((item) => (typeof item === 'string' ? item : item?.id || item?.name || item?.model)).filter(Boolean);
  } catch {
    throw new SwitchError('DISCOVERY_FAILED', '模型列表内容无法解析。');
  }
  return { ok: true, account: account.id, baseURL: String(baseURL), count: ids.length, ids };
}

/** 用已登记账号的地址与凭据拉取模型；Key 可临时覆盖，留空则用凭据库里的。 */
export async function discoverAccountModels(accountId, options = {}) {
  const root = options.root || APP_ROOT;
  const cfg = loadConfig(root);
  const account = cfg.accounts.find((item) => item.id === accountId);
  if (!account) throw new SwitchError('UNKNOWN_ACCOUNT', `未知账号：${accountId}`);
  const kind = account.kind || (account.id === 'codex' ? 'codex' : account.baseURL ? 'openai' : 'native');
  const paths = resolvePaths(root);

  let baseURL = String(options.baseURL || account.baseURL || '').trim();
  let key = String(options.key || '').trim() || accountApiKey(account);

  if (!key) {
    let credentialsText = '';
    try {
      if (paths.dsh) credentialsText = fs.readFileSync(paths.dsh.credentials, 'utf8');
    } catch {
      /* ignore */
    }
    key = getRefValue(credentialsText, account.credentialRef);
  }
  if (!baseURL && kind === 'codex' && paths.codex) {
    try {
      const route = codexRoute(paths.codex.config);
      baseURL = route.baseURL;
      if (!key) key = readAuthKey(paths.codex.auth);
    } catch {
      /* fall through */
    }
  }
  if (!baseURL) {
    throw new SwitchError('INVALID_BASE_URL', `账号 ${account.label} 没有 baseURL，无法拉取模型。`);
  }
  if (!key) {
    throw new SwitchError('AUTH_KEY_MISSING', `凭据库中没有 ${account.credentialRef}，请先填写或写入 Key。`);
  }

  const result = await discoverEndpoint({ baseURL, key });
  return { ...result, account: account.id };
}

function slugify(value) {
  return String(value || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function credentialRefForAccount(id) {
  return `${String(id).toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`;
}

/** 拉取任意 OpenAI 兼容端点的模型列表（Key 只用于本次请求，不落盘）。 */
export async function discoverEndpoint({ baseURL, key }) {
  const base = String(baseURL || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//.test(base)) {
    throw new SwitchError('INVALID_BASE_URL', '接口地址必须是 http(s) URL。');
  }
  if (!key) throw new SwitchError('AUTH_KEY_MISSING', '需要先填写 API Key 才能拉取模型列表。');
  const url = `${base}/models`;
  let response;
  try {
    response = await fetch(url, {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(25000),
    });
  } catch (error) {
    const cause = error && error.cause ? error.cause.code || error.cause.message : null;
    throw new SwitchError('DISCOVERY_FAILED', `请求模型列表失败：${cause || error.message}`);
  }
  const text = await response.text();
  if (!response.ok) {
    throw new SwitchError('DISCOVERY_FAILED', `模型列表返回 HTTP ${response.status}。`, summarizeError(text));
  }
  let ids = [];
  try {
    const parsed = JSON.parse(text);
    const arr = Array.isArray(parsed?.data) ? parsed.data : Array.isArray(parsed?.models) ? parsed.models : [];
    ids = arr.map((item) => (typeof item === 'string' ? item : item?.id || item?.name || item?.model)).filter(Boolean);
  } catch {
    throw new SwitchError('DISCOVERY_FAILED', '模型列表内容无法解析。');
  }
  if (ids.length === 0) throw new SwitchError('DISCOVERY_FAILED', '模型列表为空。');
  return { ok: true, baseURL: base, count: ids.length, ids };
}

function normalizeModels(input, defaults) {
  const list = Array.isArray(input) ? input : String(input || '').split(/[\n,，]/);
  const seen = new Set();
  const models = [];
  for (const item of list) {
    const id = typeof item === 'string' ? item.trim() : String((item && item.id) || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const source = typeof item === 'object' && item ? item : {};
    const entry = { id };
    const contextWindow = Number(source.contextWindow || defaults.contextWindow);
    const maxTokens = Number(source.maxTokens || defaults.maxTokens);
    if (contextWindow > 0) entry.contextWindow = contextWindow;
    if (maxTokens > 0) entry.maxTokens = maxTokens;
    models.push(entry);
  }
  return models;
}

/** 在面板里新增一个 OpenAI 兼容账号：写 accounts.json、可选写 Key、可选自动发现模型。 */
export async function createAccount(input, options = {}) {
  const root = options.root || APP_ROOT;
  const cfg = loadConfig(root);
  const id = slugify(input.id || input.label);
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(id)) {
    throw new SwitchError('INVALID_ID', '账号 id 只能是小写字母开头、由小写字母/数字/连字符组成（2–31 位）。');
  }
  if (cfg.accounts.some((item) => item.id === id)) {
    throw new SwitchError('DUPLICATE_ACCOUNT', `账号 id 已存在：${id}`);
  }
  const label = String(input.label || '').trim();
  if (!label) throw new SwitchError('INVALID_LABEL', '请填写显示名称。');
  const provider = slugify(input.provider || id);
  if (!/^[a-z][a-z0-9-]{0,40}$/.test(provider)) {
    throw new SwitchError('INVALID_PROVIDER', '供应商名只能是小写字母/数字/连字符。');
  }
  if (cfg.accounts.some((item) => item.provider === provider)) {
    throw new SwitchError('DUPLICATE_PROVIDER', `供应商名已被占用：${provider}`);
  }
  const baseURL = String(input.baseURL || '').trim();
  if (!/^https?:\/\/.+/i.test(baseURL)) {
    throw new SwitchError('INVALID_BASE_URL', '接口地址必须以 http:// 或 https:// 开头。');
  }
  const api = input.api === 'openai-responses' ? 'openai-responses' : 'openai-completions';
  const key = String(input.key || '').trim();
  const credentialRef = credentialRefForAccount(id);
  const contextWindow = Number(input.contextWindow) > 0 ? Number(input.contextWindow) : undefined;
  const maxTokens = Number(input.maxTokens) > 0 ? Number(input.maxTokens) : undefined;

  let models = normalizeModels(input.models, { contextWindow, maxTokens });
  let discovered = false;
  if (models.length === 0) {
    if (!key) {
      throw new SwitchError('MODELS_REQUIRED', '请填写模型列表，或填好 API Key 后点“拉取模型”。');
    }
    const result = await discoverEndpoint({ baseURL, key });
    models = result.ids.map((modelId) => {
      const entry = { id: modelId };
      if (contextWindow) entry.contextWindow = contextWindow;
      if (maxTokens) entry.maxTokens = maxTokens;
      return entry;
    });
    discovered = true;
  }

  const account = {
    id,
    label,
    subtitle: String(input.subtitle || '').trim() || 'OpenAI 兼容',
    provider,
    kind: 'openai',
    baseURL,
    api,
    credentialRef,
    accent: /^#[0-9a-f]{6}$/i.test(String(input.accent || '')) ? input.accent : '#4f46e5',
    model: models[0].id,
    models,
  };
  const saveKeyInConfig = input.saveKeyInConfig === true || input.saveKeyInConfig === 'true';
  if (key && saveKeyInConfig) account.apiKey = key;

  // 先写 Key（失败则不改 accounts.json）
  if (key) {
    const paths = resolvePaths(root);
    if (!paths.dsh) throw new SwitchError('SETUP_REQUIRED', '尚未找到 DSH 凭据库链接，请先运行 setup.cmd。');
    let credentialsText;
    try {
      credentialsText = fs.readFileSync(paths.dsh.credentials, 'utf8');
    } catch {
      credentialsText = 'version: 1\nrefs:\n';
    }
    const nextCredentials = upsertCredentialRef(credentialsText, credentialRef, key);
    if (nextCredentials !== credentialsText) {
      backupFile(root, paths.dsh.credentials);
      writeAtomic(paths.dsh.credentials, nextCredentials);
    }
  }

  cfg.accounts.push(account);
  const configPath = path.join(root, 'accounts.json');
  backupFile(root, configPath);
  writeAtomic(configPath, `${JSON.stringify(cfg, null, 2)}\n`);

  return {
    ok: true,
    account: {
      id: account.id,
      label: account.label,
      provider: account.provider,
      baseURL: account.baseURL,
      api: account.api,
      credentialRef: account.credentialRef,
      models: models.map((item) => item.id),
    },
    discovered,
    keyWritten: Boolean(key),
    keySavedInConfig: Boolean(account.apiKey),
    accountCount: cfg.accounts.length,
  };
}

/** 修改账号：openai 账号支持改名称/地址/协议/模型/Key，codex/native 只改名称与说明。 */
export async function updateAccount(accountId, input, options = {}) {
  const root = options.root || APP_ROOT;
  const dryRun = Boolean(options.dryRun);
  const cfg = loadConfig(root);
  const index = cfg.accounts.findIndex((item) => item.id === accountId);
  if (index === -1) throw new SwitchError('UNKNOWN_ACCOUNT', `未知账号：${accountId}`);
  const account = cfg.accounts[index];
  const kind = account.kind || (account.id === 'codex' ? 'codex' : account.baseURL ? 'openai' : 'native');

  const label = String(input.label !== undefined ? input.label : account.label).trim();
  if (!label) throw new SwitchError('INVALID_LABEL', '显示名称不能为空。');
  const subtitle = input.subtitle !== undefined ? String(input.subtitle).trim() : account.subtitle;
  const next = { ...account, label, subtitle };
  const warnings = [];
  const changed = [];

  const paths = resolvePaths(root);
  if (!paths.dsh) throw new SwitchError('SETUP_REQUIRED', '尚未找到 DSH 配置链接，请先运行 setup.cmd。');
  const patchText = fs.readFileSync(paths.dsh.patch, 'utf8');
  const current = readDefaultModel(patchText);
  const isActive = current.provider === account.provider;
  let nextPatch = patchText;
  let nextCredentials = null;
  let keyWritten = false;
  let keySavedInConfig = Boolean(account.apiKey);
  let activeDefault = null;

  if (kind === 'openai') {
    const baseURL = String(input.baseURL !== undefined ? input.baseURL : account.baseURL || '').trim();
    if (!/^https?:\/\/.+/i.test(baseURL)) throw new SwitchError('INVALID_BASE_URL', '接口地址必须以 http:// 或 https:// 开头。');
    const api = input.api === 'openai-responses' ? 'openai-responses' : input.api === 'openai-completions' ? 'openai-completions' : account.api || 'openai-completions';

    let provider = account.provider;
    if (input.provider !== undefined && String(input.provider).trim()) {
      provider = slugify(input.provider);
      if (!/^[a-z][a-z0-9-]{0,40}$/.test(provider)) {
        throw new SwitchError('INVALID_PROVIDER', '供应商名只能是小写字母/数字/连字符。');
      }
      if (cfg.accounts.some((item, i) => i !== index && item.provider === provider)) {
        throw new SwitchError('DUPLICATE_PROVIDER', `供应商名已被占用：${provider}`);
      }
    }

    const existingModels = new Map(
      (Array.isArray(account.models) ? account.models : []).map((item) =>
        typeof item === 'string' ? [item, { id: item }] : [item.id, item],
      ),
    );
    let ids = [];
    if (input.models !== undefined) {
      ids = String(input.models)
        .split(/[\n,，]/)
        .map((item) => item.trim())
        .filter(Boolean);
    } else {
      ids = [...existingModels.keys()];
    }
    ids = [...new Set(ids)];

    if (ids.length === 0) {
      const candidateKey = String(input.key || '').trim() || accountApiKey(account) || '';
      if (!candidateKey) {
        throw new SwitchError('MODELS_REQUIRED', '模型列表不能为空；填写 API Key 后可自动拉取。');
      }
      const discovery = await discoverEndpoint({ baseURL, key: candidateKey });
      ids = discovery.ids;
      warnings.push(`模型列表为空，已从端点自动发现 ${ids.length} 个模型。`);
    }

    const models = ids.map((modelId) => {
      const previous = existingModels.get(modelId);
      if (previous) return { ...previous, id: modelId };
      const entry = { id: modelId };
      const cw = Number(input.contextWindow);
      const mt = Number(input.maxTokens);
      if (cw > 0) entry.contextWindow = cw;
      if (mt > 0) entry.maxTokens = mt;
      return entry;
    });

    next.baseURL = baseURL;
    next.api = api;
    next.provider = provider;
    next.models = models;
    next.model = models.some((item) => item.id === account.model) ? account.model : models[0].id;

    if (provider !== account.provider) {
      nextPatch = removeProviderBlock(nextPatch, account.provider, account.provider);
      changed.push('provider');
    }
    activeDefault = next.model;
    if (isActive) {
      activeDefault = models.some((item) => item.id === current.model) ? current.model : next.model;
      nextPatch = upsertProviderBlock(nextPatch, {
        markerKey: provider,
        providerId: provider,
        displayName: account.displayName || label,
        apiKeyEnv: account.credentialRef,
        api: api,
        baseURL,
        defaultContextWindow: account.contextWindow,
        defaultMaxTokens: account.maxTokens,
        models: models.map((item) => ({
          id: item.id,
          name: item.name || item.id,
          contextWindow: item.contextWindow || account.contextWindow,
          maxTokens: item.maxTokens || account.maxTokens,
          reasoningEfforts: item.reasoningEfforts || account.reasoningEfforts,
        })),
      });
      nextPatch = setDefaultModel(nextPatch, provider, activeDefault);
    }

    const key = String(input.key || '').trim();
    if (key) {
      const credentialsText = (() => {
        try {
          return fs.readFileSync(paths.dsh.credentials, 'utf8');
        } catch {
          return 'version: 1\nrefs:\n';
        }
      })();
      nextCredentials = upsertCredentialRef(credentialsText, account.credentialRef, key);
      keyWritten = nextCredentials !== credentialsText;
      const save = input.saveKeyInConfig === true || input.saveKeyInConfig === 'true';
      keySavedInConfig = save;
      if (save) next.apiKey = key;
      else delete next.apiKey;
      changed.push('key');
    }
  } else {
    warnings.push(`${account.label} 是 ${kind} 账号，只能修改显示名称与说明；地址/模型请在对应来源或 profile 中调整。`);
  }

  if (nextPatch !== patchText) changed.push('profile');
  cfg.accounts[index] = next;

  if (!dryRun) {
    if (nextPatch !== patchText) {
      backupFile(root, paths.dsh.patch);
      writeAtomic(paths.dsh.patch, nextPatch);
    }
    if (nextCredentials !== null) {
      backupFile(root, paths.dsh.credentials);
      writeAtomic(paths.dsh.credentials, nextCredentials);
    }
    const configPath = path.join(root, 'accounts.json');
    backupFile(root, configPath);
    writeAtomic(configPath, `${JSON.stringify(cfg, null, 2)}\n`);

    const state = readState(root);
    if (state.models) state.models[account.id] = isActive ? activeDefault : next.model;
    state.updatedAt = new Date().toISOString();
    writeState(root, state);
  }

  return {
    ok: true,
    dryRun,
    account: {
      id: next.id,
      label: next.label,
      provider: next.provider,
      baseURL: next.baseURL,
      api: next.api,
      models: (next.models || []).map((item) => (typeof item === 'string' ? item : item.id)),
    },
    keyWritten,
    keySavedInConfig,
    warnings,
    changed: dryRun ? [] : changed,
  };
}

/** 删除账号：移除 accounts.json 条目与受管供应商块；删的是当前账号时自动切回另一个。 */
export function deleteAccount(accountId, options = {}) {
  const root = options.root || APP_ROOT;
  const dryRun = Boolean(options.dryRun);
  const removeKey = options.removeKey === true || options.removeKey === 'true';
  const cfg = loadConfig(root);
  const index = cfg.accounts.findIndex((item) => item.id === accountId);
  if (index === -1) throw new SwitchError('UNKNOWN_ACCOUNT', `未知账号：${accountId}`);
  if (cfg.accounts.length <= 1) throw new SwitchError('LAST_ACCOUNT', '至少保留一个账号，无法删除最后一个。');

  const account = cfg.accounts[index];
  const kind = account.kind || (account.id === 'codex' ? 'codex' : account.baseURL ? 'openai' : 'native');
  const paths = resolvePaths(root);
  if (!paths.dsh) throw new SwitchError('SETUP_REQUIRED', '尚未找到 DSH 配置链接，请先运行 setup.cmd。');

  const patchText = fs.readFileSync(paths.dsh.patch, 'utf8');
  const current = readDefaultModel(patchText);
  const wasActive = current.provider === account.provider;
  const warnings = [];
  const changed = [];
  let nextPatch = patchText;

  if (kind === 'codex' || kind === 'openai') {
    const markerKey = kind === 'codex' ? 'codex' : account.provider;
    nextPatch = removeProviderBlock(nextPatch, account.provider, markerKey);
  } else {
    warnings.push(`${account.label} 的供应商块由 profile 手工维护，未自动删除；如需清理请手动编辑 profile。`);
  }

  let switchedTo = null;
  if (wasActive) {
    const candidates = cfg.accounts.filter((item) => item.id !== account.id);
    const ready = candidates.find((item) => providerBlockExists(nextPatch, item.provider));
    if (!ready) {
      throw new SwitchError(
        'NO_READY_FALLBACK',
        '其它账号还没有在 profile 里生成供应商块；请先切换到其中一个账号，再删除当前账号。',
      );
    }
    const state = readState(root);
    const fallbackModel = (state.models && state.models[ready.id]) || ready.model || readProviderModels(nextPatch, ready.provider)[0];
    if (!fallbackModel) throw new SwitchError('MODEL_UNKNOWN', `无法确定 ${ready.label} 的模型，不能安全切换默认账号。`);
    nextPatch = setDefaultModel(nextPatch, ready.provider, fallbackModel);
    switchedTo = { id: ready.id, label: ready.label, provider: ready.provider, model: fallbackModel };
  }
  if (nextPatch !== patchText) changed.push('profile');

  let keyRemoved = false;
  let nextCredentials = null;
  if (removeKey) {
    try {
      const credentialsText = fs.readFileSync(paths.dsh.credentials, 'utf8');
      const result = removeCredentialRef(credentialsText, account.credentialRef);
      if (result.removed) {
        nextCredentials = result.text;
        keyRemoved = true;
        changed.push('credentials');
      }
    } catch {
      /* 凭据库不可读时只删账号 */
    }
  }

  cfg.accounts.splice(index, 1);
  const configPath = path.join(root, 'accounts.json');

  if (!dryRun) {
    if (nextPatch !== patchText) {
      backupFile(root, paths.dsh.patch);
      writeAtomic(paths.dsh.patch, nextPatch);
    }
    if (nextCredentials !== null) {
      backupFile(root, paths.dsh.credentials);
      writeAtomic(paths.dsh.credentials, nextCredentials);
    }
    backupFile(root, configPath);
    writeAtomic(configPath, `${JSON.stringify(cfg, null, 2)}\n`);

    const state = readState(root);
    if (state.models) delete state.models[account.id];
    state.active = switchedTo ? switchedTo.id : state.active;
    state.updatedAt = new Date().toISOString();
    writeState(root, state);
  }

  return {
    ok: true,
    dryRun,
    removed: account.id,
    label: account.label,
    wasActive,
    switchedTo,
    keyRemoved,
    warnings,
    changed: dryRun ? [] : changed,
    accountCount: cfg.accounts.length,
  };
}

/** 测试任意已登记账号的连通性；codex 走 auth.json，openai 走凭据库。 */
export async function testAccount(accountId, root = APP_ROOT) {
  const cfg = loadConfig(root);
  const account = cfg.accounts.find((item) => item.id === accountId);
  if (!account) throw new SwitchError('UNKNOWN_ACCOUNT', `未知账号：${accountId}`);
  const kind = account.kind || (account.id === 'codex' ? 'codex' : account.baseURL ? 'openai' : 'native');

  let baseURL = account.baseURL;
  let key = null;
  if (kind === 'codex') {
    const paths = resolvePaths(root);
    if (!paths.codex) throw new SwitchError('SETUP_REQUIRED', '尚未找到 Codex 配置链接，请先运行 setup.cmd。');
    const route = codexRoute(paths.codex.config);
    baseURL = route.baseURL;
    key = readAuthKey(paths.codex.auth);
  } else if (kind === 'openai') {
    const paths = resolvePaths(root);
    const credentials = (() => {
      try {
        return fs.readFileSync(paths.dsh.credentials, 'utf8');
      } catch {
        return '';
      }
    })();
    key = accountApiKey(account) || getRefValue(credentials, account.credentialRef);
  } else {
    throw new SwitchError('TEST_UNSUPPORTED', `${account.label} 是 profile 内置供应商，无法在这里探测。`);
  }

  if (!key) throw new SwitchError('AUTH_KEY_MISSING', `凭据库中没有 ${account.credentialRef}。`);
  if (!baseURL) throw new SwitchError('CONFIG_INVALID', `账号 ${account.label} 缺少 baseURL。`);

  const url = `${String(baseURL).replace(/\/+$/, '')}/models`;
  const started = Date.now();
  try {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(20000),
    });
    const text = await response.text();
    return {
      ok: response.ok,
      status: response.status,
      ms: Date.now() - started,
      endpoint: url,
      message: response.ok ? '鉴权通过，接口可达。' : summarizeError(text),
    };
  } catch (error) {
    const cause = error && error.cause ? error.cause.code || error.cause.message : null;
    return {
      ok: false,
      status: 0,
      ms: Date.now() - started,
      endpoint: url,
      message: `网络请求失败：${cause || error.message}`,
    };
  }
}