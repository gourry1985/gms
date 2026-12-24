import type { GradientMemoryService } from '../../permanent-memory/service/gradient-memory.service.js';
import type { DialogWriterService } from '../../permanent-memory/service/dialog-writer.service.js';
import type { DialogRetrieverService } from '../../permanent-memory/service/dialog-retriever.service.js';
import type { MatchQueryFeatures } from '../../permanent-memory/types/gradient-layer.types.js';

export interface AutoMemoryConfig {
  /** 自动记忆总开关；默认 true */
  enabled: boolean;
  /** 自动写入开关；默认 true */
  write_enabled: boolean;
  /** 自动检索注入开关；默认 true */
  retrieve_enabled: boolean;
  /** 注入文本字符上限，超过则跳过注入；默认 4000 */
  max_inject_chars: number;
  /** 写入前 LLM 判定开关（v0.8.0）；默认 false */
  llm_judge_enabled?: boolean;
  /** LLM 判定失败/降级后的冷却时间（毫秒）；默认 60000 */
  llm_judge_cooldown_ms?: number;
  /** 检索前 LLM 语义扩展开关（v0.8.0）；默认 false */
  query_expand_enabled?: boolean;
  /** 检索前语义扩展失败/降级后的冷却时间（毫秒）；默认 60000 */
  query_expand_cooldown_ms?: number;
}

export type AutoMemoryWriteReason =
  | 'disabled'
  | 'filtered'
  | 'trigger_filtered'
  | 'exclude_filtered'
  | 'duplicate'
  | 'error'
  | 'guard'
  | 'llm_filtered';

export type AutoMemoryRetrieveReason = 'disabled' | 'no_hit' | 'too_long' | 'error' | 'guard';

export interface AutoMemoryWriteResult {
  written: boolean;
  memory_id?: string;
  reason?: AutoMemoryWriteReason;
}

export interface AutoMemoryRetrieveResult {
  hit: boolean;
  total: number;
  inject_text: string;
  skipped_reason?: AutoMemoryRetrieveReason;
}

export interface AutoMemoryResult {
  write: AutoMemoryWriteResult;
  retrieve: AutoMemoryRetrieveResult;
  log_lines: string[];
}

export interface PersonaContextLike {
  name?: string;
  traits?: string[];
  speech_style?: string;
  opinion_style?: string;
  boundaries?: string[];
}

export interface AutoMemoryPersonaProvider {
  getActivePersonaContext(): PersonaContextLike | null;
}

export interface AutoMemoryValueJudgeResult {
  keep: boolean;
  reason: string;
  degraded?: boolean;
}

export interface AutoMemoryValueJudge {
  judgeMemoryValue(text: string): Promise<AutoMemoryValueJudgeResult>;
}

/** 语义扩展结果（与 SemanticExtractor.ExpandQueryResult 兼容） */
export interface AutoMemoryQueryExpanderResult {
  core_keywords: string[];
  synonyms: string[];
  related_entities: string[];
  degraded?: boolean;
}

/** 与 SemanticExtractor 兼容的最小接口 */
export interface AutoMemoryQueryExpander {
  expandQuery(text: string): Promise<AutoMemoryQueryExpanderResult>;
}

/** 自动写入时提取出的标签（与 SemanticExtractor.extractTags 结果结构一致） */
export interface AutoMemoryTagExtractResult {
  entity_tags: string[];
  category_tags: string[];
  emotion_tags: string[];
}

/** LLM 标签提取器（SemanticExtractor 实现 extractTags） */
export interface AutoMemoryTagExtractor {
  extractTags(
    text: string,
    init?: Partial<AutoMemoryTagExtractResult>
  ): Promise<AutoMemoryTagExtractResult>;
}

export interface AutoMemoryServiceDeps {
  gradientService: GradientMemoryService;
  dialogWriter: DialogWriterService;
  dialogRetriever: DialogRetrieverService;
  config: AutoMemoryConfig;
  logger?: (msg: string) => void;
  onWriteSuccess?: () => void;
  personaProvider?: AutoMemoryPersonaProvider;
  persona_auto_inject?: boolean;
  /** LLM 写入判定器（SemanticExtractor 实现 judgeMemoryValue） */
  valueJudge?: AutoMemoryValueJudge;
  /** LLM 检索语义扩展器（SemanticExtractor 实现 expandQuery） */
  queryExpander?: AutoMemoryQueryExpander;
  /** LLM 标签提取器（SemanticExtractor 实现 extractTags）；缺省时自动写入 tags 为空数组 */
  tagExtractor?: AutoMemoryTagExtractor;
}
