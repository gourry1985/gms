import * as os from 'node:os';
import * as path from 'node:path';

export interface ResolvedDataDir {
  /** 是否启用持久化（默认 true；GMS_PERSIST=0/false/off 关闭） */
  persistEnabled: boolean;
  /** 数据目录绝对路径 */
  dataDir: string;
  /** 目录来源：环境变量覆盖或默认 */
  source: 'env' | 'default';
}

export interface ResolveDataDirOptions {
  env?: Record<string, string | undefined>;
  homeDir?: string;
}

/**
 * 解析 DSH 记忆数据目录
 * 默认：<home>/.dsh/gms-data
 * 环境变量：GMS_DATA_DIR 覆盖目录；GMS_PERSIST=0/false/off 关闭持久化
 */
export function resolveDataDir(options?: ResolveDataDirOptions): ResolvedDataDir {
  const env = options?.env ?? process.env;
  const homeDir = options?.homeDir ?? os.homedir();

  const flag = env.GMS_PERSIST;
  const persistEnabled = !(flag === '0' || flag === 'false' || flag === 'off');

  const explicit = env.GMS_DATA_DIR;
  if (explicit && explicit.trim()) {
    return {
      persistEnabled,
      dataDir: explicit.trim(),
      source: 'env',
    };
  }

  return {
    persistEnabled,
    dataDir: path.join(homeDir, '.dsh', 'gms-data'),
    source: 'default',
  };
}
