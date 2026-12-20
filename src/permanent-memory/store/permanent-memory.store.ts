import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type {
  PermanentMemoryData,
  PermanentMemoryConfig,
  CoreEntity,
} from '../types/permanent-memory.types.js';
import {
  DEFAULT_PERMANENT_MEMORY,
  DEFAULT_MODULE_CONFIG,
} from '../config/permanent-memory.default.js';

/**
 * 永久记忆数据层：负责内存数据持有、文件持久化
 * 主数据源为磁盘 JSON 文件，内置默认值仅用于首次启动自动生成初始文件
 */
export class PermanentMemoryStore {
  private data: PermanentMemoryData;
  private config: PermanentMemoryConfig;
  /** 串行写队列，防止并发 saveToFile 交错 */
  private saveQueue: Promise<void> = Promise.resolve();

  constructor(customConfig?: Partial<PermanentMemoryConfig>) {
    this.config = { ...DEFAULT_MODULE_CONFIG, ...customConfig };
    // 内存先预置默认值，loadFromFile 后会被磁盘数据覆盖
    this.data = structuredClone(DEFAULT_PERMANENT_MEMORY);
  }

  /**
   * 从磁盘加载持久化文件
   * - 文件存在且合法：校验清洗后加载
   * - 文件不存在：自动用默认值生成初始文件并加载
   * - 文件损坏或顶层结构非法：抛出错误，不覆盖原文件
   */
  async loadFromFile(): Promise<void> {
    const filePath = this.config.storage_file_path;

    try {
      const raw = await fs.readFile(filePath, 'utf-8');
      const parsed: unknown = JSON.parse(raw);
      this.data = this.sanitizeLoadedData(parsed);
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

      // 其他错误（格式错误、结构非法、权限问题等）：直接抛出，不自动覆盖
      console.error('[PermanentMemory] 持久化文件加载失败', error.message);
      throw new Error(`永久记忆配置文件加载失败: ${error.message}`);
    }
  }

  /**
   * 从已解析对象替换内存数据（记忆包导入用），复用加载清洗逻辑
   */
  replaceData(parsed: unknown): void {
    this.data = this.sanitizeLoadedData(parsed);
  }

  /**
   * 校验并清洗加载的数据
   * 顶层非法直接抛错；内部无效条目跳过并告警，重复 ID 保留首次出现
   */
  private sanitizeLoadedData(parsed: unknown): PermanentMemoryData {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('数据顶层结构必须为对象');
    }

    const raw = parsed as Record<string, unknown>;
    const defaultData = structuredClone(DEFAULT_PERMANENT_MEMORY);

    // identity_config：字段缺失时回退默认，存在的合法字段保留
    const rawIdentity =
      raw.identity_config &&
      typeof raw.identity_config === 'object' &&
      !Array.isArray(raw.identity_config)
        ? (raw.identity_config as Record<string, unknown>)
        : {};

    const identityConfig: PermanentMemoryData['identity_config'] = {
      config_id:
        typeof rawIdentity.config_id === 'string'
          ? rawIdentity.config_id
          : defaultData.identity_config.config_id,
      persona_name:
        typeof rawIdentity.persona_name === 'string'
          ? rawIdentity.persona_name
          : defaultData.identity_config.persona_name,
      core_personality:
        typeof rawIdentity.core_personality === 'string'
          ? rawIdentity.core_personality
          : defaultData.identity_config.core_personality,
      speech_style:
        typeof rawIdentity.speech_style === 'string'
          ? rawIdentity.speech_style
          : defaultData.identity_config.speech_style,
      interaction_principle:
        typeof rawIdentity.interaction_principle === 'string'
          ? rawIdentity.interaction_principle
          : defaultData.identity_config.interaction_principle,
      version:
        typeof rawIdentity.version === 'string'
          ? rawIdentity.version
          : defaultData.identity_config.version,
      update_time:
        typeof rawIdentity.update_time === 'number' && !Number.isNaN(rawIdentity.update_time)
          ? rawIdentity.update_time
          : defaultData.identity_config.update_time,
    };

    // core_entity_store 清洗
    const entities: CoreEntity[] = [];
    const seenEntityIds = new Set<string>();
    const rawEntities = Array.isArray(raw.core_entity_store) ? raw.core_entity_store : [];

    for (const candidate of rawEntities) {
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
        console.warn('[PermanentMemory] 加载跳过：实体不是对象');
        continue;
      }
      const c = candidate as Record<string, unknown>;
      if (typeof c.entity_id !== 'string' || !c.entity_id.trim()) {
        console.warn('[PermanentMemory] 加载跳过：实体缺少合法 entity_id');
        continue;
      }
      if (seenEntityIds.has(c.entity_id)) {
        console.warn(`[PermanentMemory] 加载跳过：重复实体 entity_id「${c.entity_id}」`);
        continue;
      }
      if (
        typeof c.entity_type !== 'string' ||
        typeof c.entity_name !== 'string' ||
        typeof c.content !== 'string'
      ) {
        console.warn(`[PermanentMemory] 加载跳过：实体「${c.entity_id}」缺少必要字符串字段`);
        continue;
      }

      const createTime =
        typeof c.create_time === 'number' && !Number.isNaN(c.create_time)
          ? c.create_time
          : Date.now();
      const updateTime =
        typeof c.update_time === 'number' && !Number.isNaN(c.update_time)
          ? c.update_time
          : createTime;

      const entity: CoreEntity = {
        entity_id: c.entity_id,
        entity_type: c.entity_type,
        entity_name: c.entity_name,
        content: c.content,
        source_confirm_flag:
          typeof c.source_confirm_flag === 'boolean' ? c.source_confirm_flag : false,
        confirm_context: typeof c.confirm_context === 'string' ? c.confirm_context : '',
        create_time: createTime,
        update_time: updateTime,
      };

      if (Array.isArray(c.history)) {
        entity.history = c.history as NonNullable<CoreEntity['history']>;
      }

      seenEntityIds.add(c.entity_id);
      entities.push(entity);
    }

    // metacognition_rule_store 清洗
    const rules: PermanentMemoryData['metacognition_rule_store'] = [];
    const seenRuleIds = new Set<string>();
    const rawRules = Array.isArray(raw.metacognition_rule_store)
      ? raw.metacognition_rule_store
      : defaultData.metacognition_rule_store;

    for (const candidate of rawRules) {
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
        console.warn('[PermanentMemory] 加载跳过：规则不是对象');
        continue;
      }
      const c = candidate as Record<string, unknown>;
      if (typeof c.rule_id !== 'string' || !c.rule_id.trim()) {
        console.warn('[PermanentMemory] 加载跳过：规则缺少合法 rule_id');
        continue;
      }
      if (seenRuleIds.has(c.rule_id)) {
        console.warn(`[PermanentMemory] 加载跳过：重复规则 rule_id「${c.rule_id}」`);
        continue;
      }
      if (typeof c.rule_content !== 'string') {
        console.warn(`[PermanentMemory] 加载跳过：规则「${c.rule_id}」缺少 rule_content`);
        continue;
      }

      const rule: PermanentMemoryData['metacognition_rule_store'][number] = {
        rule_id: c.rule_id,
        rule_category: typeof c.rule_category === 'string' ? c.rule_category : 'general',
        rule_content: c.rule_content,
        rule_priority:
          typeof c.rule_priority === 'number' && !Number.isNaN(c.rule_priority)
            ? c.rule_priority
            : 0,
        effective_status: typeof c.effective_status === 'boolean' ? c.effective_status : true,
        update_time:
          typeof c.update_time === 'number' && !Number.isNaN(c.update_time)
            ? c.update_time
            : Date.now(),
      };

      seenRuleIds.add(c.rule_id);
      rules.push(rule);
    }

    // core_ability_store 保留合法数组，否则回退默认
    const abilities = Array.isArray(raw.core_ability_store)
      ? (raw.core_ability_store as PermanentMemoryData['core_ability_store'])
      : defaultData.core_ability_store;

    return {
      identity_config: identityConfig,
      core_entity_store: entities,
      core_ability_store: abilities,
      metacognition_rule_store: rules,
    };
  }

  /**
   * 原子写：写入同目录临时文件后 rename 覆盖，失败清理临时文件
   */
  private async writeAtomic(filePath: string, content: string): Promise<void> {
    const dir = path.dirname(filePath);
    await fs.mkdir(dir, { recursive: true });

    const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 8)}`;

    try {
      await fs.writeFile(tmpPath, content, 'utf-8');
      await fs.rename(tmpPath, filePath);
    } catch (err) {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
  }

  /**
   * 生成默认配置文件到磁盘
   */
  private async createDefaultFile(): Promise<void> {
    const filePath = this.config.storage_file_path;
    await this.writeAtomic(filePath, JSON.stringify(DEFAULT_PERMANENT_MEMORY, null, 2));
    this.data = structuredClone(DEFAULT_PERMANENT_MEMORY);
  }

  /**
   * 将当前内存数据保存到磁盘文件
   * 原子写 + 串行队列，避免并发交错或中途崩溃写坏原文件
   */
  async saveToFile(): Promise<void> {
    const task = this.saveQueue.then(() => this.saveToFileInternal());
    this.saveQueue = task.catch(() => {});
    return task;
  }

  private async saveToFileInternal(): Promise<void> {
    try {
      await this.writeAtomic(this.config.storage_file_path, JSON.stringify(this.data, null, 2));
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

  /** 全量替换实体列表（内部用，外部走 service） */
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

  /**
   * 获取全部核心实体列表
   */
  getAllEntities(): CoreEntity[] {
    return this.data.core_entity_store;
  }
}
