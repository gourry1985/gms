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
  /** 串行写队列，防止并发 saveData 交错 */
  private saveQueue: Promise<void> = Promise.resolve();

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

      // 清理旧配置中遗留的单字触发词（长度 ≤ 1），避免运行时几乎每句命中
      const legacyTriggerCleaned = this.sanitizeLegacyTriggerKeywords();

      // 6-2b：检测到旧版单字触发词 → 说明是旧配置；旧配置里的 enable_auto_trigger: false
      // 视为旧默认值，迁为当前默认 true（v0.7.0 6-2 的默认值升级对老用户生效）。
      // 无旧特征（新配置或用户改过触发词）→ 保留原值，视为用户显式设置。
      if (legacyTriggerCleaned && this.config.migration.enable_auto_trigger === false) {
        this.config.migration.enable_auto_trigger = true;
        console.warn(
          '[GradientMemory] 旧配置迁移: migration.enable_auto_trigger false → true（检测到旧版单字触发词，视为旧默认升级）'
        );
      }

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
   * 对层级与条目做基础校验与清洗：无效条目跳过并告警，重复 ID 保留首次出现
   */
  async loadData(): Promise<void> {
    try {
      const raw = await fs.readFile(this.dataFilePath, 'utf-8');
      const parsed: unknown = JSON.parse(raw);

      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('数据文件顶层结构必须为对象（layer_id → items[]）');
      }

      const seenIds = new Set<string>();
      const layerMap = parsed as Record<string, unknown>;

      for (const [layerId, rawItems] of Object.entries(layerMap)) {
        const store = this.layerStores.get(layerId);
        if (!store) {
          console.warn(`[GradientMemory] 数据包含未知层级「${layerId}」，已忽略`);
          continue;
        }
        if (!Array.isArray(rawItems)) {
          console.warn(`[GradientMemory] 层级「${layerId}」数据不是数组，已忽略`);
          continue;
        }

        const sanitized: GradientLayerItem[] = [];
        for (const candidate of rawItems) {
          const item = this.sanitizeLoadedItem(candidate, seenIds);
          if (item) sanitized.push(item);
        }

        store.replaceAll(sanitized);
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
   * 从已解析对象替换所有层级数据（记忆包导入用），复用加载清洗逻辑
   * 未在对象中出现的已配置层会被清空
   */
  replaceLayerData(parsed: unknown): void {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('层级数据顶层必须为对象');
    }
    const layerMap = parsed as Record<string, unknown>;
    const seenIds = new Set<string>();

    for (const [layerId, rawItems] of Object.entries(layerMap)) {
      const store = this.layerStores.get(layerId);
      if (!store) continue;
      if (!Array.isArray(rawItems)) continue;
      const sanitized: GradientLayerItem[] = [];
      for (const candidate of rawItems) {
        const item = this.sanitizeLoadedItem(candidate, seenIds);
        if (item) sanitized.push(item);
      }
      store.replaceAll(sanitized);
    }

    for (const [layerId, store] of this.layerStores) {
      if (!(layerId in layerMap)) store.clear();
    }
  }

  /**
   * 保存记忆数据到磁盘
   * 原子写（临时文件 + rename）并串行化，避免并发交错或中途崩溃写坏原文件
   */
  async saveData(): Promise<void> {
    const task = this.saveQueue.then(() => this.saveDataInternal());
    // 队列吸收失败，避免一次失败阻断后续写入；调用方仍会拿到本次 Promise 的拒绝
    this.saveQueue = task.catch(() => {});
    return task;
  }

  private async saveDataInternal(): Promise<void> {
    try {
      const dir = path.dirname(this.dataFilePath);
      await fs.mkdir(dir, { recursive: true });

      const data: Record<string, Readonly<GradientLayerItem[]>> = {};
      for (const [layerId, store] of this.layerStores) {
        data[layerId] = store.getList();
      }

      const tmpPath = `${this.dataFilePath}.tmp-${process.pid}-${Date.now()}-${Math.random()
        .toString(36)
        .slice(2, 8)}`;

      try {
        await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf-8');
        await fs.rename(tmpPath, this.dataFilePath);
      } catch (writeErr) {
        // 清理残留临时文件，避免堆积
        await fs.rm(tmpPath, { force: true }).catch(() => {});
        throw writeErr;
      }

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

  /**
   * 校验并清洗单条加载的记忆条目
   * 返回 null 表示该条无效或重复，需跳过
   */
  private sanitizeLoadedItem(candidate: unknown, seenIds: Set<string>): GradientLayerItem | null {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      console.warn('[GradientMemory] 加载跳过：条目不是对象');
      return null;
    }

    const raw = candidate as Record<string, unknown>;

    if (typeof raw.memory_id !== 'string' || !raw.memory_id.trim()) {
      console.warn('[GradientMemory] 加载跳过：缺少合法 memory_id');
      return null;
    }
    if (seenIds.has(raw.memory_id)) {
      console.warn(`[GradientMemory] 加载跳过：重复 memory_id「${raw.memory_id}」`);
      return null;
    }
    if (typeof raw.content !== 'string') {
      console.warn(`[GradientMemory] 加载跳过：${raw.memory_id} content 非字符串`);
      return null;
    }
    if (raw.role !== 'user' && raw.role !== 'assistant') {
      console.warn(`[GradientMemory] 加载跳过：${raw.memory_id} role 非法`);
      return null;
    }
    if (typeof raw.weight !== 'number' || Number.isNaN(raw.weight)) {
      console.warn(`[GradientMemory] 加载跳过：${raw.memory_id} weight 非数字`);
      return null;
    }

    const toStringArray = (v: unknown): string[] =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

    const createTime =
      typeof raw.create_time === 'number' && !Number.isNaN(raw.create_time)
        ? raw.create_time
        : Date.now();
    const updateTime =
      typeof raw.update_time === 'number' && !Number.isNaN(raw.update_time)
        ? raw.update_time
        : createTime;

    seenIds.add(raw.memory_id);

    const item: GradientLayerItem = {
      memory_id: raw.memory_id,
      content: raw.content,
      role: raw.role,
      entity_tags: toStringArray(raw.entity_tags),
      category_tags: toStringArray(raw.category_tags),
      emotion_tags: toStringArray(raw.emotion_tags),
      weight: Math.max(0, Math.min(100, raw.weight)),
      create_time: createTime,
      update_time: updateTime,
    };
    // Q1（v0.8.1）：保留用户遗忘/屏蔽状态（旧数据无此字段时省略）
    if (raw.suppressed === true) item.suppressed = true;
    // T-01（DfF-Spec，W15）：保留双时态字段；旧数据缺省时读作 null（不在加载时写回/迁移）
    if (typeof raw.valid_from === 'number' && !Number.isNaN(raw.valid_from)) {
      item.valid_from = raw.valid_from;
    } else {
      item.valid_from = null;
    }
    if (typeof raw.invalidated_at === 'number' && !Number.isNaN(raw.invalidated_at)) {
      item.invalidated_at = raw.invalidated_at;
    } else {
      item.invalidated_at = null;
    }
    return item;
  }

  /**
   * 清理旧配置中遗留的单字触发词（长度 ≤ 1）
   * 仅作用于 dialog_writer / dialog_retriever 的 trigger_keywords 6 个子数组
   * - 被移除时写 warn 日志
   * - 全部移除后保留空数组，不回退默认值
   * - 不修改磁盘文件，仅作用于内存配置
   */
  private sanitizeLegacyTriggerKeywords(): boolean {
    const removed: string[] = [];

    const cleanArray = (arr: string[] | undefined, label: string): string[] | undefined => {
      if (!Array.isArray(arr)) return arr;
      const kept: string[] = [];
      const removedItems: string[] = [];
      for (const item of arr) {
        if (typeof item === 'string' && item.trim().length > 1) {
          kept.push(item);
        } else {
          removedItems.push(String(item));
        }
      }
      if (removedItems.length > 0) {
        removed.push(`${label}: ${removedItems.join(', ')}`);
        return kept;
      }
      return arr;
    };

    const dw = this.config.dialog_writer?.trigger_keywords;
    if (dw) {
      const fact = cleanArray(dw.fact, 'dialog_writer.trigger_keywords.fact');
      if (fact !== undefined) dw.fact = fact;
      const event = cleanArray(dw.event, 'dialog_writer.trigger_keywords.event');
      if (event !== undefined) dw.event = event;
      const confirm = cleanArray(dw.confirm, 'dialog_writer.trigger_keywords.confirm');
      if (confirm !== undefined) dw.confirm = confirm;
    }

    const dr = this.config.dialog_retriever?.trigger_keywords;
    if (dr) {
      const question = cleanArray(dr.question, 'dialog_retriever.trigger_keywords.question');
      if (question !== undefined) dr.question = question;
      const recall = cleanArray(dr.recall, 'dialog_retriever.trigger_keywords.recall');
      if (recall !== undefined) dr.recall = recall;
      const confirm = cleanArray(dr.confirm, 'dialog_retriever.trigger_keywords.confirm');
      if (confirm !== undefined) dr.confirm = confirm;
    }

    if (removed.length > 0) {
      console.warn(`[GradientMemory] 已从旧配置中移除单字触发词: ${removed.join(' | ')}`);
      return true;
    }
    return false;
  }

  // ========== 通用层级访问（标准入口） ==========
  /**
   * 根据层级ID获取对应存储实例
   * @param layerId 层级ID
   */
  getLayerStore(layerId: string): GradientLayerStore | null {
    return this.layerStores.get(layerId) || null;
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
