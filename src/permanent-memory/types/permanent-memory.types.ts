// 身份设定库
export interface IdentityConfig {
  config_id: string;
  persona_name: string;
  core_personality: string;
  speech_style: string;
  interaction_principle: string;
  version: string;
  update_time: number;
}

// 核心实体库条目
export interface CoreEntity {
  entity_id: string;
  entity_type: string;
  entity_name: string;
  content: string;
  source_confirm_flag: boolean;
  confirm_context: string;
  create_time: number;
  update_time: number;
  // 可选：历史版本留痕，修改时自动追加
  history?: Array<{
    version: number;
    content_snapshot: string;
    update_time: number;
    modify_source: 'manual' | 'dialog_confirm';
  }>;
}

// 核心能力库条目
export interface CoreAbility {
  ability_id: string;
  ability_name: string;
  ability_scope: string;
  ability_limit: string;
  enable_status: boolean;
  update_time: number;
}

// 元认知规则库条目
export interface MetacognitionRule {
  rule_id: string;
  rule_category: string;
  rule_content: string;
  rule_priority: number;
  effective_status: boolean;
  update_time: number;
}

// 永久记忆整体结构
export interface PermanentMemoryData {
  identity_config: IdentityConfig;
  core_entity_store: CoreEntity[];
  core_ability_store: CoreAbility[];
  metacognition_rule_store: MetacognitionRule[];
}

// 模块配置项
export interface PermanentMemoryConfig {
  strict_confirm_mode: boolean; // 严格模式：强制校验实体确认标记
  enable_history: boolean;      // 是否启用修改历史留痕
  storage_file_path: string;    // 持久化文件路径
}
