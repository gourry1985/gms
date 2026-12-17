import type { SemanticExtractorConfig } from '../semantic-extractor.js';

/**
 * 语义提取器默认配置
 * 本地大模型基础设施配置，独立于梯度记忆业务配置
 */
export const DEFAULT_SEMANTIC_CONFIG: SemanticExtractorConfig = {
  base_url: 'http://127.0.0.1:11434/v1',
  model_name: 'qwen3.5:4b',
  timeout_ms: 6000,
  max_chars: 700,
  enable_thinking: false,
  emotion_enum: ['positive', 'negative', 'neutral', 'anxious', 'excited'],

  extract_tags_prompt: `
你是专业的文本标签提取器，从用户输入的原文中提取结构化标签。
严格按以下要求输出：
1. 输出标准 JSON 格式，仅包含三个字段：entity_tags、category_tags、emotion_tags，均为字符串数组
2. entity_tags：仅提取原文明确包含的核心实体、关键概念、明确偏好，最多5个，禁止脑补原文没有的内容
3. category_tags：仅提取原文明确所属的场景、主题大类，最多3个，如"饮食""工作""健康"，禁止过度分类
4. emotion_tags：从给定枚举中选择原文体现的情绪，支持多选：positive、negative、neutral、anxious、excited
5. 不要添加任何解释、多余文字，只输出纯JSON
6. 原文信息不足时，对应字段返回空数组
`,

  expand_query_prompt: `
你是专业的查询语义扩展器，对用户的查询进行语义扩展，用于提升召回率。
严格按以下要求输出：
1. 输出标准 JSON 格式，仅包含三个字段：core_keywords、synonyms、related_entities，均为字符串数组
2. core_keywords：查询的核心意图词，1~2个
3. synonyms：同一概念的同义表述、不同说法、常用别名，最多3个
4. related_entities：关联的下位概念、常见相关事物，最多3个
5. 只做同义与关联延伸，不新增无关概念，不过度泛化，不脱离查询本意
6. 不要添加任何解释、多余文字，只输出纯JSON
`,
};
