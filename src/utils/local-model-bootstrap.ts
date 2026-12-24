/**
 * 本地模型启动引导（v0.8.0 任务 3）
 *
 * 核心库能力、与 DSH 解耦：由宿主（DSH 插件 / 未来 UI 或其它平台）在初始化记忆系统时显式调用。
 * 行为：当配置指向**本地回环**的模型服务（如 http://127.0.0.1:11434/v1）且 LLM 模式开启时，
 * 先探测服务是否已在运行，不通则尝试拉起本机 Ollama 进程并轮询就绪；失败只降级不抛错。
 *
 * 设计要点：
 * - 只认回环地址（127.0.0.1 / localhost / ::1 / 0.0.0.0）；局域网/外部域名一律返回 not_local，不误启本机 Ollama
 * - 探测短（probe_timeout_ms 默认 1000），拉起后轮询长（ready_timeout_ms 默认 15000）
 * - 探测成功立即返回 already_running，不拉起（避免每次启动都折腾 Ollama）
 * - 预热默认关闭（prewarm），保留配置位
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface LocalModelBootstrapOptions {
  /** 模型服务 base_url（形如 http://127.0.0.1:11434/v1），用于判定本地与探测 */
  base_url: string;
  /** 总开关；false 时直接 no-op */
  enabled: boolean;
  /** 可执行文件，默认 'ollama' */
  executable?: string;
  /** 拉起命令参数，默认 ['serve'] */
  args?: string[];
  /** 探测已运行服务的超时（ms），默认 1000 */
  probe_timeout_ms?: number;
  /** 拉起后等待就绪的超时（ms），默认 15000 */
  ready_timeout_ms?: number;
  /** 轮询间隔（ms），默认 500 */
  poll_interval_ms?: number;
  /** 注入 launcher 用于测试；缺省用 child_process.spawn */
  launcher?: (executable: string, args: string[]) => Promise<void>;
  /** 是否拉起后预热模型（发一次轻量请求），默认 false */
  prewarm?: boolean;
  /** 预热用模型名（prewarm 为 true 时使用） */
  model_name?: string;
}

export type LocalModelBootstrapStatus =
  | 'disabled' // 总开关关闭
  | 'not_local' // base_url 不是本地回环
  | 'already_running' // 探测成功，服务已在跑
  | 'started' // 拉起成功且就绪
  | 'start_timeout' // 拉起后超时未就绪
  | 'launch_failed'; // 拉起命令本身失败

export interface LocalModelBootstrapResult {
  status: LocalModelBootstrapStatus;
  elapsed_ms: number;
  reason?: string;
}

/** 回环主机名集合（保守：只认这些，局域网/外网一律判 not_local） */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '0.0.0.0']);

/** 解析 base_url 的 origin（http://host:port）；非法 URL 返回 null */
function parseOrigin(baseUrl: string): { hostname: string; origin: string } | null {
  try {
    const u = new URL(baseUrl);
    if (!u.protocol || (u.protocol !== 'http:' && u.protocol !== 'https:')) return null;
    return { hostname: u.hostname, origin: u.origin };
  } catch {
    return null;
  }
}

/** 判断 hostname 是否为本地回环（含 IPv6 方括号形式） */
function isLoopbackHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return LOOPBACK_HOSTS.has(h);
}

/**
 * 探测模型服务是否可达（GET {origin}/api/tags）
 * 返回 true=可达（2xx），其余 false。绝不抛异常。
 */
async function probeTags(origin: string, timeoutMs: number): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${origin}/api/tags`, {
        method: 'GET',
        signal: controller.signal,
      });
      return res.ok;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return false;
  }
}

/**
 * 解析「未显式指定 executable 时」应使用的启动方式：
 * 优先用 Ollama 的桌面托盘应用（ollama app.exe）——它拉起服务更干净（不反复派生 gpu-discover 子进程），
 * 找不到再回退到 `ollama serve`。
 * 返回 { executable, args }；显式提供 executable 时直接用它 + options.args。
 */
function resolveLaunchTarget(
  executable: string | undefined,
  args: string[] | undefined
): { executable: string; args: string[] } {
  if (executable) {
    return { executable, args: args ?? ['serve'] };
  }
  if (process.platform === 'win32') {
    const candidates: string[] = [];
    if (process.env.LOCALAPPDATA) {
      candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Ollama', 'ollama app.exe'));
    }
    candidates.push(
      path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Ollama', 'ollama app.exe')
    );
    for (const candidate of candidates) {
      try {
        if (fs.existsSync(candidate)) {
          return { executable: candidate, args: args ?? [] };
        }
      } catch {
        // ignore
      }
    }
  }
  return { executable: 'ollama', args: args ?? ['serve'] };
}

/** 默认 launcher：separate 进程拉起，stdio ignore + unref，不阻塞宿主 */
function defaultLauncher(executable: string, args: string[]): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    try {
      const child = spawn(executable, args, { detached: true, stdio: 'ignore' });
      child.once('error', (err) => reject(err));
      child.once('spawn', () => {
        child.unref();
        resolve();
      });
    } catch (err) {
      reject(err);
    }
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 启动引导主入口（核心库 API）。
 * 调用方：宿主在初始化记忆系统时显式调用；核心库本身无自动执行入口。
 */
export async function ensureLocalModel(
  options: LocalModelBootstrapOptions
): Promise<LocalModelBootstrapResult> {
  const startedAt = Date.now();

  if (!options.enabled) {
    return { status: 'disabled', elapsed_ms: Date.now() - startedAt };
  }

  const parsed = parseOrigin(options.base_url);
  if (!parsed || !isLoopbackHost(parsed.hostname)) {
    return {
      status: 'not_local',
      elapsed_ms: Date.now() - startedAt,
      reason: `base_url 非本地回环: ${options.base_url}`,
    };
  }

  const probeTimeout = options.probe_timeout_ms ?? 1000;
  const readyTimeout = options.ready_timeout_ms ?? 15000;
  const pollInterval = options.poll_interval_ms ?? 500;
  const launch = resolveLaunchTarget(options.executable, options.args);
  const executable = launch.executable;
  const args = launch.args;

  // 阶段 1：探测是否已在运行（短超时）
  const already = await probeTags(parsed.origin, probeTimeout);
  if (already) {
    return { status: 'already_running', elapsed_ms: Date.now() - startedAt };
  }

  // 阶段 2：拉起进程
  const launcher = options.launcher ?? defaultLauncher;
  try {
    await launcher(executable, args);
  } catch (err) {
    return {
      status: 'launch_failed',
      elapsed_ms: Date.now() - startedAt,
      reason: (err as Error).message,
    };
  }

  // 阶段 3：轮询就绪（长超时）
  const deadline = Date.now() + readyTimeout;
  // 至少探测一次；用较短的探测超时，避免单次探测吃掉整个预算
  while (true) {
    const remaining = deadline - Date.now();
    const probeMs = Math.max(100, Math.min(probeTimeout, remaining));
    if (await probeTags(parsed.origin, probeMs)) {
      // 可选：预热模型（发一次轻量 chat 请求触发加载）；默认关闭
      if (options.prewarm && options.model_name) {
        await prewarmModel(parsed.origin, options.model_name, Math.max(1000, readyTimeout));
      }
      return { status: 'started', elapsed_ms: Date.now() - startedAt };
    }
    if (Date.now() >= deadline) {
      return {
        status: 'start_timeout',
        elapsed_ms: Date.now() - startedAt,
        reason: `等待服务就绪超时(${readyTimeout}ms)`,
      };
    }
    await sleep(Math.min(pollInterval, Math.max(0, deadline - Date.now())));
  }
}

/** 预热：发一次最小化 /api/chat 请求触发模型加载；失败静默（不影响 started 结论） */
async function prewarmModel(origin: string, modelName: string, timeoutMs: number): Promise<void> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      await fetch(`${origin}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: modelName,
          messages: [{ role: 'user', content: 'ping' }],
          stream: false,
        }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // 预热失败静默；不影响主流程
  }
}
