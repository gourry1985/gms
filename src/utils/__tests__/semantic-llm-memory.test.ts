import assert from 'node:assert/strict';
import * as http from 'node:http';
import { SemanticExtractor } from '../semantic-extractor.js';
import type { SemanticExtractorConfig } from '../semantic-extractor.js';
import { DEFAULT_SEMANTIC_CONFIG } from '../config/semantic-extractor.default.js';
import { PURIFY_RULES } from '../../permanent-memory/prompt/gradient-memory-purify.prompt.js';
import { PURIFY_SAMPLES } from '../../permanent-memory/prompt/purify-samples.js';
import type { GradientLayerItem } from '../../permanent-memory/types/gradient-layer.types.js';

interface MockOptions {
  forceError?: boolean;
  purifyRaw?: string;
}

/** 与 PURIFY_SAMPLES[0].purified 等价的 三行格式输出 */
const MOCK_PURIFY_RAW = [
  '核心事件：您对海鲜类的食物过敏，虾和螃蟹吃了会起疹子，推荐餐厅要避开海鲜；下周三 12 月 10 日带家里人一起去杭州玩两天，下午出发',
  '关键实体：海鲜、虾、螃蟹、12 月 10 日、杭州、家里人',
  '情绪标签：neutral',
].join('\n');

async function startMockServer(opts: MockOptions = {}): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || !req.url?.includes('/chat/completions')) {
      res.writeHead(404);
      res.end();
      return;
    }
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      try {
        if (opts.forceError) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'mock error' }));
          return;
        }

        const parsed = JSON.parse(body) as {
          messages?: Array<{ role: string; content: string }>;
        };
        const systemPrompt = parsed.messages?.find((m) => m.role === 'system')?.content ?? '';
        const userContent = parsed.messages?.find((m) => m.role === 'user')?.content ?? '';

        let content: string;
        if (systemPrompt.includes('记忆价值判断器')) {
          if (userContent.includes('非法')) {
            content = JSON.stringify({ keep: 'yes', reason: 'bad format' });
          } else if (userContent.includes('产品经理')) {
            content = JSON.stringify({ keep: true, reason: '包含事实信息' });
          } else {
            content = JSON.stringify({ keep: false, reason: '无信息量' });
          }
        } else if (systemPrompt.includes('对话记忆提纯器')) {
          content = opts.purifyRaw ?? MOCK_PURIFY_RAW;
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
  if (!address || typeof address === 'string') throw new Error('mock server 地址解析失败');
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function buildMockConfig(baseUrl: string): SemanticExtractorConfig {
  return { ...DEFAULT_SEMANTIC_CONFIG, base_url: baseUrl, timeout_ms: 2000 };
}

function buildPurifyItem(): GradientLayerItem {
  const sample = PURIFY_SAMPLES[0]!;
  return {
    memory_id: 'test_purify_1',
    content: sample.original,
    role: 'user',
    entity_tags: ['海鲜过敏', '杭州'],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 60,
    create_time: 1700000000000,
    update_time: 1700000000000,
  };
}

async function runTests(): Promise<void> {
  const mock = await startMockServer();

  try {
    const extractor = new SemanticExtractor(buildMockConfig(mock.baseUrl));

    // 测试 1：写入判定 keep=true
    {
      const r = await extractor.judgeMemoryValue('用户是产品经理');
      assert.equal(r.keep, true);
      assert.ok(r.reason.length > 0);
      assert.equal(r.degraded, undefined);
      console.log('✅ LLM 记忆测试1通过：judgeMemoryValue 正常 keep=true');
    }

    // 测试 2：写入判定 keep=false
    {
      const r = await extractor.judgeMemoryValue('好的');
      assert.equal(r.keep, false);
      assert.ok(r.reason.length > 0);
      console.log('✅ LLM 记忆测试2通过：judgeMemoryValue 正常 keep=false');
    }

    // 测试 3：空文本 → keep=false，不调模型
    {
      const r = await extractor.judgeMemoryValue('   ');
      assert.equal(r.keep, false);
      assert.equal(r.reason, 'empty_text');
      console.log('✅ LLM 记忆测试3通过：空文本直接 keep=false');
    }

    // 测试 4：超长文本 → 跳过判定 keep=true
    {
      const longText = '测试内容'.repeat(300); // 1200 字 > max_chars 700
      const r = await extractor.judgeMemoryValue(longText);
      assert.equal(r.keep, true);
      assert.equal(r.reason, 'too_long_skip_judge');
      console.log('✅ LLM 记忆测试4通过：超长文本跳过判定，keep=true');
    }

    // 测试 5：模型返回非法 keep → degraded
    {
      const r = await extractor.judgeMemoryValue('非法格式测试');
      assert.equal(r.keep, true, '降级为 keep=true');
      assert.equal(r.degraded, true);
      console.log('✅ LLM 记忆测试5通过：keep 非 boolean 时降级 keep=true 并标 degraded');
    }

    // 测试 6：迁移提纯正常
    {
      const item = buildPurifyItem();
      const r = await extractor.purifyMemory(item, PURIFY_RULES.l1_to_l2);
      assert.ok(r, '应返回提纯结果');
      assert.ok(r!.content.startsWith('核心事件：'));
      assert.ok(r!.content.includes('海鲜'));
      assert.ok(r!.content.includes('12 月 10 日'));
      console.log('✅ LLM 记忆测试6通过：purifyMemory 正常返回摘要');
    }

    // 测试 7：purify 校验不通过 → null
    {
      const mockBad = await startMockServer({
        purifyRaw: [
          '核心事件：用户对海鲜过敏，去杭州',
          '关键实体：海鲜、杭州',
          '情绪标签：neutral',
        ].join('\n'),
      });
      try {
        const exBad = new SemanticExtractor(buildMockConfig(mockBad.baseUrl));
        const item = buildPurifyItem();
        const r = await exBad.purifyMemory(item, PURIFY_RULES.l1_to_l2);
        assert.equal(r, null, '校验不通过应返回 null');
        console.log('✅ LLM 记忆测试7通过：提纯校验不通过降级 null');
      } finally {
        await mockBad.close();
      }
    }
  } finally {
    await mock.close();
  }

  // 测试 8：模型不可用 → judge 降级 + purify 返回 null
  {
    const dead = await startMockServer();
    await dead.close();
    const offline = new SemanticExtractor(buildMockConfig(dead.baseUrl));

    const j = await offline.judgeMemoryValue('产品经理测试');
    assert.equal(j.keep, true, '模型不可用降级 keep=true');
    assert.equal(j.degraded, true);

    const item = buildPurifyItem();
    const p = await offline.purifyMemory(item, PURIFY_RULES.l1_to_l2);
    assert.equal(p, null, '模型不可用提纯降级 null');

    console.log('✅ LLM 记忆测试8通过：模型不可用时 judge 降级 / purify 返回 null');
  }

  console.log('\n🎉 LLM 记忆增强测试全部通过（8项）');
}

runTests().catch((err) => {
  console.error(err);
  throw err;
});
