import assert from 'node:assert/strict';
import * as http from 'node:http';
import { SemanticExtractor } from '../semantic-extractor.js';
import type { SemanticExtractorConfig } from '../semantic-extractor.js';
import { DEFAULT_SEMANTIC_CONFIG } from '../config/semantic-extractor.default.js';

/**
 * 测试辅助：启动一个临时的 OpenAI 兼容 mock 服务
 * 根据 system prompt 内容判断是标签提取还是查询扩展，返回固定 JSON
 * 不依赖本机 Ollama，本地与 CI 均可稳定运行
 */
async function startMockServer(): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || !req.url?.includes('/chat/completions')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }

    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      try {
        const parsed = JSON.parse(body) as {
          messages?: Array<{ role: string; content: string }>;
        };
        const systemPrompt = parsed.messages?.find((m) => m.role === 'system')?.content ?? '';
        const userContent = parsed.messages?.find((m) => m.role === 'user')?.content ?? '';

        let content: string;

        if (systemPrompt.includes('标签提取器')) {
          // 根据输入内容返回匹配的模拟标签
          if (userContent.includes('杭州')) {
            content = JSON.stringify({
              entity_tags: ['杭州', '出差', '航班'],
              category_tags: ['出行'],
              emotion_tags: ['anxious'],
            });
          } else if (userContent.includes('海鲜')) {
            content = JSON.stringify({
              entity_tags: ['海鲜过敏'],
              category_tags: ['饮食'],
              emotion_tags: ['neutral'],
            });
          } else if (userContent.includes('迪士尼')) {
            content = JSON.stringify({
              entity_tags: ['迪士尼', '酒店'],
              category_tags: ['旅行'],
              emotion_tags: ['positive'],
            });
          } else {
            content = JSON.stringify({
              entity_tags: ['测试实体'],
              category_tags: ['测试'],
              emotion_tags: ['neutral'],
            });
          }
        } else if (systemPrompt.includes('查询语义扩展器')) {
          content = JSON.stringify({
            core_keywords: ['海鲜过敏', '饮食禁忌'],
            synonyms: ['海鲜忌口', '过敏源'],
            related_entities: ['虾', '蟹'],
          });
        } else {
          content = JSON.stringify({});
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content } }],
          })
        );
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: (err as Error).message }));
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('mock server 地址解析失败');
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

/** 构造指向 mock 服务的测试配置 */
function buildMockConfig(baseUrl: string): SemanticExtractorConfig {
  return {
    ...DEFAULT_SEMANTIC_CONFIG,
    base_url: baseUrl,
    timeout_ms: 2000,
  };
}

// ===== 测试1：基础连通性与标签提取 =====
async function testConnectivity(extractor: SemanticExtractor) {
  const result = await extractor.extractTags('用户对海鲜过敏，不能吃虾和螃蟹');

  assert.ok(Array.isArray(result.entity_tags), '实体标签应为数组');
  assert.ok(Array.isArray(result.category_tags), '分类标签应为数组');
  assert.ok(Array.isArray(result.emotion_tags), '情绪标签应为数组');
  assert.ok(result.entity_tags.length > 0, '应提取到至少一个实体标签');

  console.log('✅ 测试1通过：模型连通性正常，标签提取返回格式正确');
}

// ===== 测试2：标签提取准确性与格式校验 =====
async function testExtractTagsAccuracy(extractor: SemanticExtractor) {
  const text = '用户下周三要去杭州出差，担心航班延误，有点焦虑';
  const result = await extractor.extractTags(text);

  assert.ok(result.entity_tags.length <= 5, `实体标签数量应≤5，实际${result.entity_tags.length}`);
  assert.ok(
    result.category_tags.length <= 3,
    `分类标签数量应≤3，实际${result.category_tags.length}`
  );

  const allValidEmotion = result.emotion_tags.every((tag) =>
    DEFAULT_SEMANTIC_CONFIG.emotion_enum.includes(tag)
  );
  assert.equal(allValidEmotion, true, '情绪标签必须在预设枚举范围内');

  const hasHangzhou = result.entity_tags.some(
    (tag) => tag.includes('杭州') || tag.includes('出差') || tag.includes('航班')
  );
  assert.equal(hasHangzhou, true, '应提取到核心实体：杭州/出差/航班');

  const hasAnxious = result.emotion_tags.includes('anxious');
  assert.equal(hasAnxious, true, '应识别到焦虑情绪');

  console.log('✅ 测试2通过：标签提取准确，格式与枚举校验通过');
}

// ===== 测试3：初始标签合并（人工传入优先） =====
async function testInitTagsMerge(extractor: SemanticExtractor) {
  const initTags = {
    entity_tags: ['自定义实体'],
    category_tags: ['自定义分类'],
  };

  const result = await extractor.extractTags('用户对海鲜过敏', initTags);

  assert.ok(result.entity_tags.includes('自定义实体'), '人工传入的实体标签必须保留');
  assert.ok(result.category_tags.includes('自定义分类'), '人工传入的分类标签必须保留');
  assert.ok(result.entity_tags.length > 1, '模型提取结果应与初始标签合并');

  console.log('✅ 测试3通过：初始标签合并正确，人工传入优先');
}

// ===== 测试4：查询语义扩展 =====
async function testExpandQuery(extractor: SemanticExtractor) {
  const result = await extractor.expandQuery('海鲜过敏不能吃什么');

  assert.ok(Array.isArray(result.core_keywords), '核心关键词应为数组');
  assert.ok(result.core_keywords.length >= 1, '至少有1个核心关键词');
  assert.ok(result.synonyms.length <= 3, '同义词数量应≤3');
  assert.ok(result.related_entities.length <= 3, '关联实体数量应≤3');

  const hasCore = result.core_keywords.some((k) => k.includes('海鲜') || k.includes('过敏'));
  assert.equal(hasCore, true, '核心关键词应包含海鲜/过敏');

  console.log('✅ 测试4通过：查询语义扩展正常，格式与数量约束符合要求');
}

// ===== 测试5：空查询/极短查询兜底 =====
async function testEmptyQueryFallback(extractor: SemanticExtractor) {
  const emptyResult = await extractor.expandQuery('   ');
  assert.deepEqual(emptyResult.core_keywords, [''], '空查询核心词应为空字符串');
  assert.deepEqual(emptyResult.synonyms, [], '空查询同义词应为空');
  assert.deepEqual(emptyResult.related_entities, [], '空查询关联实体应为空');

  const shortResult = await extractor.expandQuery('虾');
  assert.ok(shortResult.core_keywords.includes('虾'), '极短查询核心词应为原词');

  console.log('✅ 测试5通过：空/极短查询兜底逻辑正常');
}

// ===== 测试6：超长文本跳过提炼 =====
async function testLongTextSkip(extractor: SemanticExtractor) {
  const longText = '测试内容'.repeat(200);
  assert.ok(longText.length > 700, '测试文本应超过最大处理长度');

  const initTags = { entity_tags: ['测试标记'] };
  const result = await extractor.extractTags(longText, initTags);

  assert.deepEqual(result.entity_tags, ['测试标记'], '超长文本应跳过提炼，仅返回初始标签');
  assert.deepEqual(result.category_tags, [], '超长文本跳过提炼时分类标签为空');
  assert.deepEqual(result.emotion_tags, [], '超长文本跳过提炼时情绪标签为空');

  console.log('✅ 测试6通过：超长文本自动跳过提炼，降级逻辑正常');
}

// ===== 测试7：全量提取（并行双任务） =====
async function testFullExtract(extractor: SemanticExtractor) {
  const text = '用户周末想去迪士尼玩，想找性价比高的酒店';
  const result = await extractor.extractFull(text);

  assert.ok(result.tags.entity_tags.length > 0, '标签提取部分应有结果');
  assert.ok(result.query.core_keywords.length > 0, '查询扩展部分应有结果');
  assert.ok(result.query.synonyms.length >= 0, '同义词字段存在');
  assert.ok(result.query.related_entities.length >= 0, '关联实体字段存在');

  console.log('✅ 测试7通过：全量并行提取正常，双任务均返回结果');
}

// ===== 测试8：服务不可用时的降级逻辑 =====
async function testServiceUnavailableFallback() {
  // 启动并立刻关闭一个临时服务，确保该端口拒绝连接
  const dead = await startMockServer();
  await dead.close();

  const offlineExtractor = new SemanticExtractor(buildMockConfig(dead.baseUrl));

  // 模型不可用时，extractTags 应降级返回初始标签，不抛异常
  const tags = await offlineExtractor.extractTags('用户对海鲜过敏', {
    entity_tags: ['原始实体'],
  });
  assert.deepEqual(tags.entity_tags, ['原始实体'], '服务不可用时降级保留初始实体标签');
  assert.deepEqual(tags.category_tags, [], '服务不可用时分类标签为空');
  assert.deepEqual(tags.emotion_tags, [], '服务不可用时情绪标签为空');

  // expandQuery 应降级为原始查询词
  const expanded = await offlineExtractor.expandQuery('海鲜过敏');
  assert.deepEqual(expanded.core_keywords, ['海鲜过敏'], '服务不可用时降级使用原始查询');
  assert.deepEqual(expanded.synonyms, [], '服务不可用时同义词为空');
  assert.deepEqual(expanded.related_entities, [], '服务不可用时关联实体为空');

  console.log('✅ 测试8通过：服务不可用时自动降级，不阻塞主流程');
}

// ===== 执行所有测试 =====
async function runAllTests() {
  console.log('\n========== 语义提取器测试开始 ==========\n');

  const mock = await startMockServer();
  try {
    const extractor = new SemanticExtractor(buildMockConfig(mock.baseUrl));

    await testConnectivity(extractor);
    await testExtractTagsAccuracy(extractor);
    await testInitTagsMerge(extractor);
    await testExpandQuery(extractor);
    await testEmptyQueryFallback(extractor);
    await testLongTextSkip(extractor);
    await testFullExtract(extractor);
    await testServiceUnavailableFallback();

    console.log('\n🎉 语义提取器全部测试通过（8项）');
  } catch (err) {
    console.error('\n❌ 测试失败:', (err as Error).message);
    process.exitCode = 1;
  } finally {
    await mock.close();
  }
}

await runAllTests();

// 终端执行
// npx tsx src/utils/__tests__/semantic-extractor.test.ts
