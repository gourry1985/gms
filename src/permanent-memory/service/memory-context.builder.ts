import type { SearchResult, MemoryDomain } from '../types/gradient-memory.types.js';
import type { MatchQueryFeatures } from '../types/gradient-layer.types.js';
import type { GradientMemoryService } from './gradient-memory.service.js';

/**
 * 人格设定上下文（阶段3 情感/人格记忆）
 * 结构上与 PersonaService.getActivePersonaContext() 返回的 PersonaContext 兼容。
 */
export interface PermanentPersonaContext {
  name?: string;
  traits?: string[];
  speech_style?: string;
  opinion_style?: string;
  boundaries?: string[];
}

/**
 * 人格上下文提供者接口（可选接入 MemoryContextBuilder）
 * 实现方：PersonaService（getActivePersonaContext() 返回已按 max_persona_chars 截断的上下文或 null）
 */
export interface PersonaContextProvider {
  getActivePersonaContext(): PermanentPersonaContext | null;
}

/**
 * 永久记忆上下文提供者接口
 * PermanentMemoryService 天然满足（已有 buildDialogContext 方法）
 */
export interface PermanentContextProvider {
  buildDialogContext(keyword?: string): {
    identity: string;
    rules: string[];
    matched_entities: string[];
    /** 阶段3 人格设定（情感记忆），返回空则 Prompt 中省略该段 */
    persona?: PermanentPersonaContext;
  };
}

/**
 * 全局记忆上下文输入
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
  /**
   * 为 true 时同时聚合通用域与技能域召回；
   * 默认 false，保持原单域路由行为不变（向后兼容）
   */
  include_all_domains?: boolean;
}

/**
 * 全局记忆上下文输出
 */
export interface GlobalMemoryContextResult {
  /** 永久记忆：基底恒定，永远最前 */
  permanent: {
    identity: string;
    rules: string[];
    matched_entities: string[];
    persona?: PermanentPersonaContext;
  };
  /** 梯度/技能域召回结果（单域路由时为该域结果；include_all_domains 时为两域合并结果） */
  recalled: SearchResult;
  /** 当 include_all_domains 为 true 时，按域拆分的召回明细 */
  recalled_by_domain?: {
    general: SearchResult;
    skill: SearchResult | null;
  };
  /** 组装完成的上下文 Prompt（永久 → 人格设定 → 通用/技能 分段） */
  prompt: string;
  /** 元信息 */
  meta: {
    domain: MemoryDomain;
    permanent_entity_count: number;
    recalled_count: number;
  };
}

/**
 * 跨域记忆上下文编排器
 * 优先级规则：
 * 1. 永久记忆永远最前（identity + 生效规则 + 匹配实体）
 * 2. 人格设定（有内容时出现在永久基底之后；来源优先级：permanent.persona > personaProvider）
 * 3. 通用域 / 技能域召回结果分段落展示（保留各自时间线与保真前缀）
 */
export class MemoryContextBuilder {
  constructor(
    private permanent: PermanentContextProvider,
    private gradient: GradientMemoryService,
    private personaProvider?: PersonaContextProvider
  ) {}

  build(input: GlobalMemoryContextInput): GlobalMemoryContextResult {
    // 1. 永久记忆（基底恒定）：始终读取，不依赖 query 命中
    const permanentRaw = this.permanent.buildDialogContext(input.query);
    let permanent = permanentRaw;

    // 人格设定填充：permanent.persona 为空时尝试从 personaProvider 获取
    // PersonaService.getActivePersonaContext() 已按 max_persona_chars 截断；此处不再重复截断
    if (!permanentRaw.persona && this.personaProvider) {
      try {
        const provided = this.personaProvider.getActivePersonaContext();
        if (provided && this.hasPersonaContent(provided)) {
          permanent = { ...permanentRaw, persona: provided };
        }
      } catch {
        // provider 异常时忽略，不影响记忆上下文构建
      }
    }

    // 2. 构造基础搜索 options（exactOptionalPropertyTypes：条件构造）
    const baseOptions: {
      top_n?: number;
      filter_role?: 'user' | 'assistant';
      features?: MatchQueryFeatures;
    } = {};
    if (input.top_n !== undefined) baseOptions.top_n = input.top_n;
    if (input.filter_role !== undefined) baseOptions.filter_role = input.filter_role;
    if (input.features !== undefined) baseOptions.features = input.features;

    let recalled: SearchResult;
    let recalledByDomain: { general: SearchResult; skill: SearchResult | null } | undefined;

    if (input.include_all_domains) {
      const generalResult = this.gradient.searchByDomain(input.query, {
        ...baseOptions,
        domain: 'general',
      });
      const skillService = this.gradient.getSkillService();
      const skillResult = skillService
        ? this.gradient.searchByDomain(input.query, {
            ...baseOptions,
            domain: 'skill',
          })
        : null;
      recalledByDomain = { general: generalResult, skill: skillResult };
      recalled = this.mergeSearchResults(generalResult, skillResult);
    } else {
      const searchOptions: typeof baseOptions & { domain?: MemoryDomain } = {
        ...baseOptions,
      };
      if (input.domain !== undefined) searchOptions.domain = input.domain;
      recalled = this.gradient.searchByDomain(input.query, searchOptions);
    }

    // 3. 组装 Prompt
    const prompt = this.composePrompt(permanent, recalled, recalledByDomain);

    // 4. 元信息
    const domain: MemoryDomain = input.domain ?? this.gradient.routeDomain(input.query);

    return {
      permanent,
      recalled,
      ...(recalledByDomain ? { recalled_by_domain: recalledByDomain } : {}),
      prompt,
      meta: {
        domain,
        permanent_entity_count: permanent.matched_entities.length,
        recalled_count: recalled.total,
      },
    };
  }

  private mergeSearchResults(a: SearchResult, b: SearchResult | null): SearchResult {
    if (!b) return a;
    const items = [...a.items, ...b.items];
    const layerCounts: Record<string, number> = {};
    for (const [k, v] of Object.entries(a.layer_counts)) {
      layerCounts[k] = (layerCounts[k] ?? 0) + v;
    }
    for (const [k, v] of Object.entries(b.layer_counts)) {
      layerCounts[k] = (layerCounts[k] ?? 0) + v;
    }
    return {
      total: items.length,
      items,
      layer_counts: layerCounts,
    };
  }

  private hasPersonaContent(persona: PermanentPersonaContext): boolean {
    return (
      (persona.name && persona.name.trim().length > 0) ||
      (Array.isArray(persona.traits) && persona.traits.length > 0) ||
      (persona.speech_style && persona.speech_style.trim().length > 0) ||
      (persona.opinion_style && persona.opinion_style.trim().length > 0) ||
      (Array.isArray(persona.boundaries) && persona.boundaries.length > 0)
    );
  }

  private buildPersonaSection(persona: PermanentPersonaContext): string {
    const lines: string[] = ['【人格设定】'];
    if (persona.name) lines.push(`名称：${persona.name}`);
    if (persona.traits && persona.traits.length > 0) {
      lines.push(`性格特质：${persona.traits.join('、')}`);
    }
    if (persona.speech_style) lines.push(`表达风格：${persona.speech_style}`);
    if (persona.opinion_style) lines.push(`观点表达：${persona.opinion_style}`);
    if (persona.boundaries && persona.boundaries.length > 0) {
      lines.push('边界与禁忌：');
      for (const b of persona.boundaries) lines.push(`- ${b}`);
    }
    return lines.join('\n');
  }

  private composePrompt(
    permanent: {
      identity: string;
      rules: string[];
      matched_entities: string[];
      persona?: PermanentPersonaContext;
    },
    recalled: SearchResult,
    recalledByDomain?: { general: SearchResult; skill: SearchResult | null }
  ): string {
    const sections: string[] = [];

    // 段一：永久记忆 · 基底恒定
    const permLines: string[] = ['【永久记忆 · 基底恒定（最高优先级）】'];
    if (permanent.identity) permLines.push(`身份设定：${permanent.identity}`);
    if (permanent.rules.length > 0) {
      permLines.push('生效规则：');
      for (const r of permanent.rules) permLines.push(`- ${r}`);
    }
    if (permanent.matched_entities.length > 0) {
      permLines.push('匹配实体：');
      for (const e of permanent.matched_entities) permLines.push(`- ${e}`);
    }
    sections.push(permLines.join('\n'));

    // 段二：人格设定（有内容才输出）
    if (permanent.persona && this.hasPersonaContent(permanent.persona)) {
      sections.push(this.buildPersonaSection(permanent.persona));
    }

    if (recalledByDomain) {
      if (recalledByDomain.general.items.length > 0) {
        const genText = this.gradient.formatMemoriesForPrompt(recalledByDomain.general.items);
        if (genText) sections.push(`【通用记忆】\n${genText}`);
      }
      if (recalledByDomain.skill && recalledByDomain.skill.items.length > 0) {
        const skillText = this.gradient.formatMemoriesForPrompt(recalledByDomain.skill.items);
        if (skillText) sections.push(`【技能记忆】\n${skillText}`);
      }
    } else if (recalled.items.length > 0) {
      const recalledText = this.gradient.formatMemoriesForPrompt(recalled.items);
      if (recalledText) sections.push(recalledText);
    }

    return sections.join('\n\n');
  }
}
