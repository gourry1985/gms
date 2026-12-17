import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type {
  PermanentMemoryData,
  PermanentMemoryConfig,
} from '../types/permanent-memory.types.js';
import {
  DEFAULT_PERMANENT_MEMORY,
  DEFAULT_MODULE_CONFIG,
} from '../config/permanent-memory.default.js';
import type { CoreEntity } from '../types/permanent-memory.types.js';

/**
 * 永久记忆数据层：负责内存数据持有、文件持久化
 * 主数据源为磁盘JSON文件，内置默认值仅用于首次启动自动生成初始文件
 */
export class PermanentMemoryStore {
  private data: PermanentMemoryData;
  private config: PermanentMemoryConfig;

  constructor(customConfig?: Partial<PermanentMemoryConfig>) {
    this.config = { ...DEFAULT_MODULE_CONFIG, ...customConfig };
    // 内存先预置默认值，loadFromFile 后会被磁盘数据覆盖
    this.data = structuredClone(DEFAULT_PERMANENT_MEMORY);
  }

  /**
   * 从磁盘加载持久化文件
   * - 文件存在且合法：以磁盘文件为准加载
   * - 文件不存在：自动用默认值生成初始文件并加载
   * - 文件损坏：抛出错误，不覆盖原文件
   */
  async loadFromFile(): Promise<void> {
    const filePath = this.config.storage_file_path;

    try {
      const raw = await fs.readFile(filePath, 'utf-8');
      const parsed = JSON.parse(raw) as PermanentMemoryData;
      this.data = parsed;
      console.info('[PermanentMemory] 磁盘持久化文件加载成功');
    } catch (err) {
      const error = err as NodeJS.ErrnoException;

      // 文件不存在：自动生成默认配置文件
      if (error.code === 'ENOENT') {
        console.warn('[PermanentMemory] 持久化文件不存在，正在生成初始默认配置');
        await this.createDefaultFile();
        console.info('[PermanentMemory] 默认配置文件已生成并加载');
        return;
      }

      // 其他错误（格式错误、权限问题等）：直接抛出，不自动覆盖
      console.error('[PermanentMemory] 持久化文件加载失败', error.message);
      throw new Error(`永久记忆配置文件加载失败: ${error.message}`);
    }
  }

  /**
   * 生成默认配置文件到磁盘
   */
  private async createDefaultFile(): Promise<void> {
    const filePath = this.config.storage_file_path;
    const dir = path.dirname(filePath);

    // 强制递归创建目录，确保路径存在（兼容 Windows 多层目录）
    await fs.mkdir(dir, { recursive: true });
    // 写入格式化后的默认配置
    await fs.writeFile(filePath, JSON.stringify(DEFAULT_PERMANENT_MEMORY, null, 2), 'utf-8');
    // 同步加载到内存
    this.data = structuredClone(DEFAULT_PERMANENT_MEMORY);
  }

  /**
   * 将当前内存数据保存到磁盘文件
   */
  async saveToFile(): Promise<void> {
    try {
      const dir = path.dirname(this.config.storage_file_path);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        this.config.storage_file_path,
        JSON.stringify(this.data, null, 2),
        'utf-8'
      );
      console.debug('[PermanentMemory] 数据已持久化到磁盘');
    } catch (err) {
      console.error('[PermanentMemory] 持久化写入失败', (err as Error).message);
      throw new Error(`永久记忆持久化失败: ${(err as Error).message}`);
    }
  }

  /** 获取全量记忆数据（只读） */
  getData(): Readonly<PermanentMemoryData> {
    return this.data;
  }

  /** 获取身份设定 */
  getIdentityConfig(): Readonly<PermanentMemoryData['identity_config']> {
    return this.data.identity_config;
  }

  /** 获取元认知规则（仅生效中的） */
  getEffectiveRules(): Readonly<PermanentMemoryData['metacognition_rule_store']> {
    return this.data.metacognition_rule_store.filter((r) => r.effective_status);
  }

  /** 获取核心实体列表 */
  getEntityList(): Readonly<PermanentMemoryData['core_entity_store']> {
    return this.data.core_entity_store;
  }

  /** 全量替换实体列表（内部用，外部走service） */
  setEntityList(list: PermanentMemoryData['core_entity_store']): void {
    this.data.core_entity_store = list;
  }

  /** 更新身份设定 */
  updateIdentityConfig(config: Partial<PermanentMemoryData['identity_config']>): void {
    this.data.identity_config = {
      ...this.data.identity_config,
      ...config,
      update_time: Date.now(),
    };
  }

  /** 获取当前模块配置 */
  getModuleConfig(): Readonly<PermanentMemoryConfig> {
    return this.config;
  }

  // 监控服务调用：对外暴露全部永久实体列表
  /**
   * 获取全部核心实体列表
   */
  getAllEntities(): CoreEntity[] {
    return this.data.core_entity_store;
  }
}
