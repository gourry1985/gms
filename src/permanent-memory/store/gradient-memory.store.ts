import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { GradientMemoryConfig } from '../types/gradient-memory.types.js';
import type { GradientLayerItem } from '../types/gradient-layer.types.js';
import { GradientLayerStore } from './gradient-layer.store.js';
import {
  DEFAULT_GRADIENT_CONFIG,
  DEFAULT_CONFIG_PATH,
  DEFAULT_DATA_PATH,
} from '../config/gradient-memory.default.js';
import { validateLayerConfig } from '../config/validate-layer-config.js';

/**
 * 梯度记忆数据层：配置驱动的多层级存储管理、配置与数据的磁盘持久化
 * 不包含业务逻辑，仅做数据读写与层级实例管理
 * 所有层级由配置数组自动生成，代码无硬编码层级名称
 */
export class GradientMemoryStore {
  private config: GradientMemoryConfig;
  /** 所有层级存储实例，按 layer_id 索引 */
  private layerStores: Map<string, GradientLayerStore>;
  private configFilePath: string;
  private dataFilePath: string;

  constructor(customConfig?: Partial<GradientMemoryConfig>) {
    this.config = { ...DEFAULT_GRADIENT_CONFIG, ...customConfig };

    // 配置合法性强校验
    validateLayerConfig(this.config.layers);

    // 循环配置自动实例化所有层级，有多少层加载多少层
    this.layerStores = new Map();
    for (const layerConfig of this.config.layers) {
      const store = new GradientLayerStore(layerConfig);
      this.layerStores.set(layerConfig.layer_id, store);
    }

    this.configFilePath = DEFAULT_CONFIG_PATH;
    this.dataFilePath = DEFAULT_DATA_PATH;
  }

  /**
   * 加载模块配置文件，不存在则自动生成默认配置
   */
  async loadConfig(): Promise<void> {
    try {
      const raw = await fs.readFile(this.configFilePath, 'utf-8');
      const parsed = JSON.parse(raw) as GradientMemoryConfig;
      this.config = { ...DEFAULT_GRADIENT_CONFIG, ...parsed };

      // 加载外部配置后重新校验
      validateLayerConfig(this.config.layers);

      // 配置更新后，循环重建所有层级实例
      this.layerStores.clear();
      for (const layerConfig of this.config.layers) {
        const store = new GradientLayerStore(layerConfig);
        this.layerStores.set(layerConfig.layer_id, store);
      }

      console.info('[GradientMemory] 配置文件加载成功');
    } catch (err) {
      const error = err as NodeJS.ErrnoException;
      if (error.code === 'ENOENT') {
        console.warn('[GradientMemory] 配置文件不存在，正在生成默认配置');
        await this.createDefaultConfig();
        console.info('[GradientMemory] 默认配置文件已生成并加载');
        return;
      }
      console.error('[GradientMemory] 配置文件加载失败', error.message);
      throw new Error(`梯度记忆配置加载失败: ${error.message}`);
    }
  }

  /**
   * 加载记忆数据文件，不存在则初始化为空
   */
  async loadData(): Promise<void> {
    try {
      const raw = await fs.readFile(this.dataFilePath, 'utf-8');
      const parsed = JSON.parse(raw) as Record<string, GradientLayerItem[]>;

      // 循环加载所有层级数据，按 layer_id 对应
      for (const [layerId, items] of Object.entries(parsed)) {
        const store = this.layerStores.get(layerId);
        if (store) {
          store.replaceAll(items || []);
        }
      }

      console.info('[GradientMemory] 记忆数据文件加载成功');
    } catch (err) {
      const error = err as NodeJS.ErrnoException;
      if (error.code === 'ENOENT') {
        console.warn('[GradientMemory] 记忆数据文件不存在，已初始化为空');
        this.clearAll();
        return;
      }
      console.error('[GradientMemory] 记忆数据加载失败', error.message);
      throw new Error(`梯度记忆数据加载失败: ${error.message}`);
    }
  }

  /**
   * 保存记忆数据到磁盘
   */
  async saveData(): Promise<void> {
    try {
      const dir = path.dirname(this.dataFilePath);
      await fs.mkdir(dir, { recursive: true });

      // 循环序列化所有层级数据
      const data: Record<string, Readonly<GradientLayerItem[]>> = {};
      for (const [layerId, store] of this.layerStores) {
        data[layerId] = store.getList();
      }

      await fs.writeFile(this.dataFilePath, JSON.stringify(data, null, 2), 'utf-8');
      console.debug('[GradientMemory] 记忆数据已持久化到磁盘');
    } catch (err) {
      console.error('[GradientMemory] 数据持久化失败', (err as Error).message);
      throw new Error(`梯度记忆持久化失败: ${(err as Error).message}`);
    }
  }

  private async createDefaultConfig(): Promise<void> {
    const dir = path.dirname(this.configFilePath);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      this.configFilePath,
      JSON.stringify(DEFAULT_GRADIENT_CONFIG, null, 2),
      'utf-8'
    );
    this.config = structuredClone(DEFAULT_GRADIENT_CONFIG);
  }

  // ========== 通用层级访问（标准入口） ==========
  /**
   * 根据层级ID获取对应存储实例
   * @param layerId 层级ID
   */
  getLayerStore(layerId: string): GradientLayerStore | null {
    return this.layerStores.get(layerId) || null;
  }

  // ========== 分层兼容方法（过渡用，后续服务层重构后移除） ==========
  getL1List(): Readonly<GradientLayerItem[]> {
    return this.getLayerStore('l1')?.getList() || [];
  }

  addL1Item(
    item: Omit<GradientLayerItem, 'create_time' | 'update_time' | 'memory_id'> & {
      memory_id?: string;
    }
  ): void {
    this.getLayerStore('l1')?.addItem(item);
  }

  removeL1Item(memoryId: string): void {
    this.getLayerStore('l1')?.removeItem(memoryId);
  }

  getL2List(): Readonly<GradientLayerItem[]> {
    return this.getLayerStore('l2')?.getList() || [];
  }

  addL2Item(
    item: Omit<GradientLayerItem, 'create_time' | 'update_time' | 'memory_id'> & {
      memory_id?: string;
    }
  ): void {
    this.getLayerStore('l2')?.addItem(item);
  }

  removeL2Item(memoryId: string): void {
    this.getLayerStore('l2')?.removeItem(memoryId);
  }

  // ========== 公共操作 ==========
  getConfig(): Readonly<GradientMemoryConfig> {
    return this.config;
  }

  // 供测试自定义路径
  setFilePaths(configPath: string, dataPath: string): void {
    this.configFilePath = configPath;
    this.dataFilePath = dataPath;
  }

  /**
   * 清空全部梯度记忆数据，仅用于测试场景重置状态
   */
  clearAll(): void {
    for (const store of this.layerStores.values()) {
      store.clear();
    }
    console.debug('[GradientMemoryStore] 已清空全部梯度记忆数据');
  }
}
