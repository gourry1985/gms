import assert from 'node:assert/strict';
import { SemanticExtractor } from '../semantic-extractor.ts';
import { DEFAULT_SEMANTIC_CONFIG } from '../config/semantic-extractor.default.ts';

// ===== 前置说明 =====
// 运行前请确保�?
// 1. 本地 Ollama 服务已启�?
// 2. 已执�?ollama pull qwen3.5:4b
// 运行命令：npx tsx src/utils/__tests__/semantic-extractor.test.ts

// ===== 测试1：基础连通性冒烟测�?=====
async function testConnectivity() {
  const extractor = new SemanticExtractor(DEFAULT_SEMANTIC_CONFIG);
  const result = await extractor.extractTags('用户对海鲜过敏，不能吃虾和螃�?);
  
  assert.ok(Array.isArray(result.entity_tags), '实体标签应为数组');
  assert.ok(Array.isArray(result.category_tags), '分类标签应为数组');
  assert.ok(Array.isArray(result.emotion_tags), '情绪标签应为数组');
  assert.ok(result.entity_tags.length > 0, '应提取到至少一个实体标�?);
  
  console.log('�?测试1通过：模型连通性正常，标签提取返回格式正确');
}

// ===== 测试2：标签提取准确性与格式校验 =====
async function testExtractTagsAccuracy() {
  const extractor = new SemanticExtractor(DEFAULT_SEMANTIC_CONFIG);
  const text = '用户下周三要去杭州出差，担心航班延误，有点焦�?;
  const result = await extractor.extractTags(text);

  // 字段数量约束
  assert.ok(result.entity_tags.length <= 5, `实体标签数量应≤5，实�?{result.entity_tags.length}`);
  assert.ok(result.category_tags.length <= 3, `分类标签数量应≤3，实�?{result.category_tags.length}`);

  // 情绪标签枚举校验
  const allValidEmotion = result.emotion_tags.every(tag => 
    DEFAULT_SEMANTIC_CONFIG.emotion_enum.includes(tag)
  );
  assert.equal(allValidEmotion, true, '情绪标签必须在预设枚举范围内');

  // 核心实体命中验证
  const hasHangzhou = result.entity_tags.some(tag => 
    tag.includes('杭州') || tag.includes('出差') || tag.includes('航班')
  );
  assert.equal(hasHangzhou, true, '应提取到核心实体：杭�?出差/航班');

  // 情绪命中验证
  const hasAnxious = result.emotion_tags.includes('anxious');
  assert.equal(hasAnxious, true, '应识别到焦虑情绪');

  console.log('�?测试2通过：标签提取准确，格式与枚举校验通过');
}

// ===== 测试3：初始标签合并（人工传入优先�?=====
async function testInitTagsMerge() {
  const extractor = new SemanticExtractor(DEFAULT_SEMANTIC_CONFIG);
  const initTags = {
    entity_tags: ['自定义实�?],
    category_tags: ['自定义分�?],
  };

  const result = await extractor.extractTags('用户对海鲜过�?, initTags);

  // 人工传入标签必须保留
  assert.ok(result.entity_tags.includes('自定义实�?), '人工传入的实体标签必须保�?);
  assert.ok(result.category_tags.includes('自定义分�?), '人工传入的分类标签必须保�?);
  // 模型提取结果作为补充
  assert.ok(result.entity_tags.length > 1, '模型提取结果应与初始标签合并');

  console.log('�?测试3通过：初始标签合并正确，人工传入优先');
}

// ===== 测试4：查询语义扩�?=====
async function testExpandQuery() {
  const extractor = new SemanticExtractor(DEFAULT_SEMANTIC_CONFIG);
  const result = await extractor.expandQuery('海鲜过敏不能吃什�?);

  assert.ok(Array.isArray(result.core_keywords), '核心关键词应为数�?);
  assert.ok(result.core_keywords.length >= 1, '至少�?个核心关键词');
  assert.ok(result.synonyms.length <= 3, '同义词数量应�?');
  assert.ok(result.related_entities.length <= 3, '关联实体数量应≤3');

  // 核心词命�?
  const hasCore = result.core_keywords.some(k => k.includes('海鲜') || k.includes('过敏'));
  assert.equal(hasCore, true, '核心关键词应包含海鲜/过敏');

  console.log('�?测试4通过：查询语义扩展正常，格式与数量约束符合要�?);
}

// ===== 测试5：空查询/极短查询兜底 =====
async function testEmptyQueryFallback() {
  const extractor = new SemanticExtractor(DEFAULT_SEMANTIC_CONFIG);
  
  // 空字符串
  const emptyResult = await extractor.expandQuery('   ');
  assert.deepEqual(emptyResult.core_keywords, [''], '空查询核心词应为空字符串');
  assert.deepEqual(emptyResult.synonyms, [], '空查询同义词应为�?);
  assert.deepEqual(emptyResult.related_entities, [], '空查询关联实体应为空');

  // 极短文本
  const shortResult = await extractor.expandQuery('�?);
  assert.ok(shortResult.core_keywords.includes('�?), '极短查询核心词应为原�?);

  console.log('�?测试5通过：空/极短查询兜底逻辑正常');
}

// ===== 测试6：超长文本跳过提�?=====
async function testLongTextSkip() {
  const extractor = new SemanticExtractor(DEFAULT_SEMANTIC_CONFIG);
  // 构造超�?00字的文本
  const longText = '测试内容'.repeat(200);
  assert.ok(longText.length > 700, '测试文本应超过最大处理长�?);

  const initTags = { entity_tags: ['测试标记'] };
  const result = await extractor.extractTags(longText, initTags);

  // 超长文本跳过提炼，直接返回初始标�?
  assert.deepEqual(result.entity_tags, ['测试标记'], '超长文本应跳过提炼，仅返回初始标�?);
  assert.deepEqual(result.category_tags, [], '超长文本跳过提炼时分类标签为�?);
  assert.deepEqual(result.emotion_tags, [], '超长文本跳过提炼时情绪标签为�?);

  console.log('�?测试6通过：超长文本自动跳过提炼，降级逻辑正常');
}

// ===== 测试7：全量提取（并行双任务） =====
async function testFullExtract() {
  const extractor = new SemanticExtractor(DEFAULT_SEMANTIC_CONFIG);
  const text = '用户周末想去迪士尼玩，想找性价比高的酒�?;
  const result = await extractor.extractFull(text);

  assert.ok(result.tags.entity_tags.length > 0, '标签提取部分应有结果');
  assert.ok(result.query.core_keywords.length > 0, '查询扩展部分应有结果');
  assert.ok(result.query.synonyms.length >= 0, '同义词字段存�?);
  assert.ok(result.query.related_entities.length >= 0, '关联实体字段存在');

  console.log('�?测试7通过：全量并行提取正常，双任务均返回结果');
}

// ===== 执行所有测�?=====
async function runAllTests() {
  console.log('\n========== 语义提取器测试开�?==========\n');
  
  try {
    await testConnectivity();
    await testExtractTagsAccuracy();
    await testInitTagsMerge();
    await testExpandQuery();
    await testEmptyQueryFallback();
    await testLongTextSkip();
    await testFullExtract();
    
    console.log('\n🎉 语义提取器全部测试通过�?项）');
    console.log('�?本地模型连通正�?);
    console.log('�?标签提取功能正常');
    console.log('�?查询扩展功能正常');
    console.log('�?降级兜底逻辑正常');
  } catch (err) {
    console.error('\n�?测试失败:', (err as Error).message);
    process.exit(1);
  }
}

runAllTests();


// 终端执行
// npx tsx src/utils/__tests__/semantic-extractor.test.ts