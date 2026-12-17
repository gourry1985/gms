import type {
  SearchResult,
  MemoryDomain,
} from '../types/gradient-memory.types.js';
import type { MatchQueryFeatures } from '../types/gradient-layer.types.js';
import type { GradientMemoryService } from './gradient-memory.service.js';

/**
 * [2026-12-16 AI 新增] 永久记忆上下文提供者接口
 * PermanentMemoryService 天然满足（已有 buildDialogContext 方法）
 * 用最小接口依赖，便于测试与未来扩展
 */
export interface PermanentContextProvider {
  buildDialogContext(keyword?: string): {
    identity: string;
    rules: string[];
    matched_entities: string[];
  };
}

/**
 * [2026-12-16 AI 新增] 全局记忆上下文输入
 */
export interface GlobalMemoryContextInput {
  query: string;
  /** AI 显式指定域（缺省走 routeDomain 关键词兜底） */
  domain?: MemoryDomain;
  /** 梯度/技能域召回上限 */
  top_n?: number;
  /** 角色过滤 */
  filter_role?: 'user' | 'assistant';
  /** 语义扩展特征（来自 semantic-extractor） */
  features?: MatchQueryFeatures;
}

/**
 * [2026-12-16 AI 新增] 全局记忆上下文输出
 */
export interface GlobalMemoryContextResult {
  /** 永久记忆：基底恒定，永远最前 */
  permanent: {
    identity: string;
    rules: string[];
    matched_entities: string[];
  };
  /** 梯度/技能域召回结果（按域路由） */
  recalled: SearchResult;
  /** 组装完成的上下文 Prompt（永久 → 梯度/技能 三段式） */
  prompt: string;
  /** 元信息 */
  meta: {
    domain: MemoryDomain;
    permanent_entity_count: number;
    recalled_count: number;
  };
}

/**
 * [2026-12-16 AI 新增] 跨域记忆上下文编排器
 *
 * 职责：把「永久记忆（基底恒定）」与「梯度/技能记忆（按需召回）」按优先级拼装成统一 Prompt。
 *
 * 优先级规则：
 *   1. 永久记忆永远最前（identity + 生效规则，即使 query 无命中也要出现，这是「基底恒定」）
 *   2. 永久记忆的命中实体紧随其后
 *   3. 梯度/技能域召回结果（按域路由，由 GradientMemoryService.searchByDomain 提供）
 *
 * 遵循底层原则：
 *   - 分区隔离：三域独立读取，不交叉覆盖（永久记忆由 PermanentContextProvider 提供，梯度/技能由 GradientMemoryService 提供）
 *   - 配置与逻辑分离：本编排器不含任何业务判断，仅做优先级拼装
 *   - 无状态：纯函数式，入参出参明确，无内部状态
 *   - 统一收口：跨域拼装仅此一处实现，DSH 对话入口、tool 调用、手动测试均走同一条链路
 */
export class MemoryContextBuilder {
  constructor(
    private permanent: PermanentContextProvider,
    private gradient: GradientMemoryService
  ) {}

  /**
   * 构建全局记忆上下文
   */
  build(input: GlobalMemoryContextInput): GlobalMemoryContextResult {
    // 1. 永久记忆（基底恒定）：始终读取，不依赖 query 命中
    const permanent = this.permanent.buildDialogContext(input.query);

    // 2. 梯度 / 技能域：按域路由召回
    // [修复] exactOptionalPropertyTypes 下不能显式传 undefined，条件构造 options
    const searchOptions: {
      top_n?: number;
      filter_role?: 'user' | 'assistant';
      features?: MatchQueryFeatures;
      domain?: MemoryDomain;
    } = {};
    if (input.top_n !== undefined) searchOptions.top_n = input.top_n;
    if (input.filter_role !== undefined) searchOptions.filter_role = input.filter_role;
    if (input.features !== undefined) searchOptions.features = input.features;
    if (input.domain !== undefined) searchOptions.domain = input.domain;

    const recalled = this.gradient.searchByDomain(input.query, searchOptions);

    // 3. 组装 Prompt（永久 → 梯度/技能 三段式）
    const prompt = this.composePrompt(permanent, recalled);

    // 4. 元信息：域路由结果（AI 显式指定优先，未指定走关键词兜底）
    const domain: MemoryDomain =
      input.domain ?? this.gradient.routeDomain(input.query);

    return {
      permanent,
      recalled,
      prompt,
      meta: {
        domain,
        permanent_entity_count: permanent.matched_entities.length,
        recalled_count: recalled.total,
      },
    };
  }

  /**
   * 组装三段式 Prompt
   * - 段一：永久记忆（基底恒定，最高优先级，永远存在）
   * - 段二：梯度/技能记忆（按需召回，带保真前缀，无命中则省略）
   */
  private composePrompt(
    permanent: { identity: string; rules: string[]; matched_entities: string[] },
    recalled: SearchResult
  ): string {
    const sections: string[] = [];

    // 段一：永久记忆 · 基底恒定
    const permLines: string[] = ['【永久记忆 · 基底恒定（最高优先级）】'];

    if (permanent.identity) {
      permLines.push(`身份设定：${permanent.identity}`);
    }
    if (permanent.rules.length > 0) {
      permLines.push('生效规则：');
      for (const r of permanent.rules) {
        permLines.push(`- ${r}`);
      }
    }
    if (permanent.matched_entities.length > 0) {
      permLines.push('匹配实体：');
      for (const e of permanent.matched_entities) {
        permLines.push(`- ${e}`);
      }
    }
    sections.push(permLines.join('\n'));

    // 段二：梯度/技能记忆 · 按需召回
    if (recalled.items.length > 0) {
      const recalledText = this.gradient.formatMemoriesForPrompt(recalled.items);
      if (recalledText) sections.push(recalledText);
    }

    return sections.join('\n\n');
  }
}