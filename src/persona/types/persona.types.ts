// 人格/情感记忆：类型定义
// 独立模块；与 permanent-memory（事件记忆/梯度迁移）分离，不参与记忆评分与衰减

export interface PersonaProfile {
  persona_id: string;
  name: string;
  role?: string;
  traits: string[];
  speech_style?: string;
  opinion_style?: string;
  boundaries: string[];
  create_time: number;
  update_time: number;
  enabled: boolean;
}

export interface PersonaConfig {
  /** 模块总开关；默认 true（无 active profile 时仍不输出） */
  enabled: boolean;
  /** 人格段渲染字符上限；默认 1200 */
  max_persona_chars: number;
  /** 是否在自动记忆注入中附带人格段；默认 false */
  auto_inject: boolean;
  /** 持久化开关；默认 false（由 dsh-plugin 按 GMS_PERSIST 传入） */
  persist_enabled: boolean;
  /** 持久化目录；默认 './data/persona' */
  persist_dir: string;
}

/** 用于 Prompt 渲染的上下文（与 MemoryContextBuilder.PermanentPersonaContext 结构一致） */
export interface PersonaContext {
  name?: string;
  traits?: string[];
  speech_style?: string;
  opinion_style?: string;
  boundaries?: string[];
}

export interface SetPersonaParams {
  persona_id?: string;
  name: string;
  role?: string;
  traits?: string[];
  speech_style?: string;
  opinion_style?: string;
  boundaries?: string[];
}

export interface PersonaStatus {
  enabled: boolean;
  active_persona_id: string | null;
  profile_count: number;
  auto_inject: boolean;
}
