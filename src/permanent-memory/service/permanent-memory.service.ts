import type { CoreEntity } from '../types/permanent-memory.types.js';
import { PermanentMemoryStore } from '../store/permanent-memory.store.js';

/**
 * 永久记忆业务逻辑层：负责写入校验、关键词检索、修改留痕
 * 所有业务规则在此实现，与底层存储解耦
 */
export class PermanentMemoryService {
  private store: PermanentMemoryStore;

  constructor(store: PermanentMemoryStore) {
    this.store = store;
  }

  /**
   * 关键词检索核心实体（纯代码实现，无AI调用）
   * 匹配范围：实体名称 + 实体内容，包含关键词即命中
   */
  searchEntities(keyword: string): Readonly<CoreEntity[]> {
    if (!keyword.trim()) return [];

    const lowerKeyword = keyword.toLowerCase();
    const allEntities = this.store.getEntityList();

    const matched = allEntities.filter((entity) => {
      return (
        entity.entity_name.toLowerCase().includes(lowerKeyword) ||
        entity.content.toLowerCase().includes(lowerKeyword)
      );
    });

    console.debug(`[PermanentMemory] 关键词检索: "${keyword}", 命中 ${matched.length} 条`);
    return matched;
  }

  /**
   * 新增核心实体
   * 严格校验：必须带有用户确认标记，否则拒绝入库
   */
  addEntity(entity: CoreEntity): void {
    const config = this.store.getModuleConfig();

    // 强制校验：严格模式下无确认标记直接拒绝
    if (config.strict_confirm_mode && !entity.source_confirm_flag) {
      console.error('[PermanentMemory] 实体缺少用户确认标记，禁止写入永久记忆');
      throw new Error('核心实体入库失败：未经用户显式确认的内容不得写入永久记忆');
    }

    // 必填字段校验
    const requiredFields: Array<keyof CoreEntity> = [
      'entity_id',
      'entity_type',
      'entity_name',
      'content',
      'source_confirm_flag',
      'confirm_context',
      'create_time',
      'update_time',
    ];
    const missing = requiredFields.filter(
      (field) => entity[field] === undefined || entity[field] === null
    );
    if (missing.length > 0) {
      throw new Error(`核心实体字段缺失: ${missing.join(', ')}`);
    }

    const list = [...this.store.getEntityList()];
    list.push(entity);
    this.store.setEntityList(list);
    console.info(`[PermanentMemory] 新增核心实体: ${entity.entity_name}`);
  }

  /**
   * 修改核心实体内容，自动留存历史版本
   */
  updateEntity(
    entityId: string,
    newContent: string,
    modifySource: 'manual' | 'dialog_confirm'
  ): void {
    const list = [...this.store.getEntityList()];
    const index = list.findIndex((e) => e.entity_id === entityId);

    if (index === -1) {
      throw new Error(`实体不存在: ${entityId}`);
    }

    const target = { ...list[index] } as CoreEntity;
    const config = this.store.getModuleConfig();

    // 历史留痕
    if (config.enable_history) {
      const history = target.history || [];
      target.history = [
        ...history,
        {
          version: history.length + 1,
          content_snapshot: target.content,
          update_time: target.update_time,
          modify_source: modifySource,
        },
      ];
    }

    target.content = newContent;
    target.update_time = Date.now();
    list[index] = target;
    this.store.setEntityList(list);
    console.info(`[PermanentMemory] 实体已更新: ${target.entity_name}`);
  }

  /**
   * 删除核心实体
   */
  deleteEntity(entityId: string): void {
    const list = this.store.getEntityList().filter((e) => e.entity_id !== entityId);
    this.store.setEntityList(list);
    console.info(`[PermanentMemory] 实体已删除: ${entityId}`);
  }

  /** 获取对话上下文所需的全量高优先级记忆（身份+生效规则+命中实体） */
  buildDialogContext(keyword?: string): {
    identity: string;
    rules: string[];
    matched_entities: string[];
  } {
    const identity = this.store.getIdentityConfig();
    const rules = this.store.getEffectiveRules().map((r) => r.rule_content);
    const entities = keyword ? this.searchEntities(keyword).map((e) => e.content) : [];

    return {
      identity: `${identity.core_personality} ${identity.speech_style} ${identity.interaction_principle}`,
      rules,
      matched_entities: entities,
    };
  }
  // 监控服务调用：对外暴露全部实体列表读取
  /**
   * 获取全部永久记忆实体列表
   */
  getAllEntities() {
    return this.store.getAllEntities();
  }
}
