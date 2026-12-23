import type { GradientMemoryService } from '../../permanent-memory/service/gradient-memory.service.js';
import type { DialogWriterService } from '../../permanent-memory/service/dialog-writer.service.js';
import type { DialogRetrieverService } from '../../permanent-memory/service/dialog-retriever.service.js';

export interface AutoMemoryConfig {
  /** 自动记忆总开关；默认 true */
  enabled: boolean;
  /** 自动写入开关；默认 true */
  write_enabled: boolean;
  /** 自动检索注入开关；默认 true */
  retrieve_enabled: boolean;
  /** 注入文本字符上限，超过则跳过注入；默认 4000 */
  max_inject_chars: number;
}

export type AutoMemoryWriteReason = 'disabled' | 'filtered' | 'duplicate' | 'error' | 'guard';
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

/** 与 PersonaService.getActivePersonaContext() 返回值结构兼容的最小接口 */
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

export interface AutoMemoryServiceDeps {
  gradientService: GradientMemoryService;
  dialogWriter: DialogWriterService;
  dialogRetriever: DialogRetrieverService;
  config: AutoMemoryConfig;
  /** 日志输出函数；默认 console.debug */
  logger?: (msg: string) => void;
  /** 写入成功后回调（用于调度落盘） */
  onWriteSuccess?: () => void;
  /** 可选：人格上下文提供者；仅在 persona_auto_inject 为 true 时使用 */
  personaProvider?: AutoMemoryPersonaProvider;
  /** 是否在注入文本前附加人格段；默认 false */
  persona_auto_inject?: boolean;
}
