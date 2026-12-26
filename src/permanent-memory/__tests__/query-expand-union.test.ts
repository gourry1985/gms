/**
 * W19（v0.8.5 / 查询扩展方案 A）测试：
 * - LLM core_keywords 与 tokenizeQuery(input) 取并集；LLM 词须 input.includes 过滤
 * - 过滤后为空只用切词结果；synonyms/related_entities 保留（不进 core_keywords）
 * - 并集规模统计（观测项）
 * - 提示词改进
 */
import assert from 'node:assert/strict';
import { buildRetrievalQueryFeatures } from '../service/query-feature-merge.js';
import { tokenizeQuery } from '../service/query-tokenizer.js';
import { DEFAULT_SEMANTIC_CONFIG } from '../../utils/config/semantic-extractor.default.js';

function testUnionKeepsTokensAndOnlyOriginalWords(): void {
  const input = '装修总预算是多少';
  const tokens = tokenizeQuery(input);
  const llm = ['总预算', '装修工期安排', '预算', '均价', '首付款'];
  const result = buildRetrievalQueryFeatures(input, {
    raw_keyword: input,
    core_keywords: llm,
    synonyms: ['费用', '开销'],
    related_entities: ['装修'],
  });
  // 全部切词 token 保留
  for (const t of tokens) {
    assert.ok(result.features.core_keywords!.includes(t), `切词 token ${t} 应保留`);
  }
  // input.includes 通过的才并入：总预算(在输入中), 预算
  assert.ok(result.features.core_keywords!.includes('总预算'));
  assert.ok(result.features.core_keywords!.includes('预算'));
  assert.equal(
    result.features.core_keywords!.includes('装修工期安排'),
    false,
    '原文没有的词被过滤'
  );
  assert.equal(result.features.core_keywords!.includes('均价'), false, '领域常识 均价 不入 core');
  assert.equal(
    result.features.core_keywords!.includes('首付款'),
    false,
    '领域常识 首付款 不入 core'
  );
  assert.equal(result.features.core_keywords!.includes('费用'), false, '同义词不进 core_keywords');
  assert.deepEqual(result.features.synonyms, ['费用', '开销'], 'synonyms 原样保留');
  assert.deepEqual(result.features.related_entities, ['装修'], 'related_entities 原样保留');
  assert.equal(result.features.raw_keyword, input, 'raw_keyword 保持原文');
  assert.equal(result.stats.requestedLlmCount, 5);
  assert.equal(result.stats.keptLlmCount, 2);
  assert.ok(result.stats.unionCount >= tokens.length);
  console.log('✅ 查询并集测试1通过：切词保留，LLM 词经 input.includes 过滤，同义词不进 core');
}

function testAllLlmFilteredFallsBackToTokens(): void {
  const input = '我家房子多大？';
  const tokens = tokenizeQuery(input);
  const result = buildRetrievalQueryFeatures(input, {
    raw_keyword: input,
    core_keywords: ['购房预算规划', '首付款比例', '均价行情'],
    synonyms: ['住宅'],
    related_entities: [],
  });
  assert.deepEqual(result.features.core_keywords, tokens, 'LLM 词全部被过滤 → 只用 tokenizeQuery');
  assert.equal(result.stats.keptLlmCount, 0);
  assert.equal(result.stats.growthRatio, 0);
  console.log('✅ 查询并集测试2通过：LLM 词全被过滤时只用切词结果');
}

function testNoFeaturesUnchanged(): void {
  const input = '我家房子多大？';
  const result = buildRetrievalQueryFeatures(input);
  assert.deepEqual(result.features.core_keywords, tokenizeQuery(input));
  assert.deepEqual(result.features.synonyms, []);
  assert.equal(result.stats.requestedLlmCount, 0);
  console.log('✅ 查询并集测试3通过：无 features 时与 W18 行为一致');
}

function testGrowthStats(): void {
  const input = '装修总预算';
  const tokens = tokenizeQuery(input);
  const result = buildRetrievalQueryFeatures(input, {
    raw_keyword: input,
    core_keywords: ['总预算'],
    synonyms: [],
    related_entities: [],
  });
  // 总预算 是 input 子串但不是 2-gram token → union 增加 1
  assert.equal(tokens.includes('总预算'), false);
  assert.equal(result.stats.tokenCount, tokens.length);
  assert.equal(result.stats.keptLlmCount, 1);
  assert.equal(result.stats.unionCount, tokens.length + 1);
  const expect = 1 / tokens.length;
  assert.ok(Math.abs(result.stats.growthRatio - expect) < 1e-9, 'growthRatio 计算正确');
  console.log('✅ 查询并集测试4通过：并集规模增长统计正确（观测项）');
}

function testPromptImprovement(): void {
  const prompt = DEFAULT_SEMANTIC_CONFIG.expand_query_prompt;
  assert.ok(prompt.includes('3~5'), '提示词要求 core_keywords 3~5 个');
  assert.ok(prompt.includes('字面出现'), '提示词要求输出词能在原问题字面出现');
  assert.ok(prompt.includes('synonyms') && prompt.includes('同义'), '同义表达只放 synonyms');
  console.log('✅ 查询并集测试5通过：expand_query_prompt 已放宽到 3~5 个并强调原话字面出现');
}

function run(): void {
  testUnionKeepsTokensAndOnlyOriginalWords();
  testAllLlmFilteredFallsBackToTokens();
  testNoFeaturesUnchanged();
  testGrowthStats();
  testPromptImprovement();
  console.log('\n🎉 查询扩展并集测试全部通过（5项）');
}

run();
