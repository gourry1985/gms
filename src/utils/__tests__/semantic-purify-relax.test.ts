/**
 * v0.8.1 Step 4：purifyMemory 提纯校验放宽
 *
 * - 模型输出压缩比 0.917（原 max_ratio 0.5 会被判失败）→ 放宽后通过校验，返回摘要
 * - 丢失关键事实（missing_facts 非空）→ 仍判失败返回 null
 */
import assert from 'node:assert/strict';
import { SemanticExtractor } from '../semantic-extractor.js';
import { DEFAULT_SEMANTIC_CONFIG } from '../config/semantic-extractor.default.js';
import { PURIFY_RULES } from '../../permanent-memory/prompt/gradient-memory-purify.prompt.js';
import type { GradientLayerItem } from '../../permanent-memory/types/gradient-layer.types.js';

function captureFetch(content: string): { restore: () => void } {
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch;
  return {
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

function buildItem(content: string): GradientLayerItem {
  return {
    memory_id: 'test_relax',
    content,
    role: 'user',
    entity_tags: [],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 60,
    create_time: 1,
    update_time: 1,
  };
}

async function run(): Promise<void> {
  // 测试1：压缩比约 0.917（内容几乎等长）→ 原规则拒绝、放宽后通过
  {
    const original = '用户对海鲜类食物过敏，不能吃虾蟹，下周三12月10日带家人去杭州玩两天。';
    const raw = [
      '核心事件：用户对海鲜类食物过敏，不能吃虾蟹，下周三12月10日带家人去杭州玩两天',
      '关键实体：海鲜、虾蟹、12月10日、杭州',
      '情绪标签：neutral',
    ].join('\n');
    const cap = captureFetch(raw);
    try {
      const ex = new SemanticExtractor({
        ...DEFAULT_SEMANTIC_CONFIG,
        base_url: 'http://127.0.0.1:11434/v1',
        timeout_ms: 2000,
      });
      const r = await ex.purifyMemory(buildItem(original), PURIFY_RULES.l1_to_l2);
      assert.ok(r, '宽松压缩比上限后应通过校验并返回摘要');
      assert.ok(r!.content.includes('海鲜'));
      console.log('✅ Step4 提纯放宽测试1通过：压缩比略高不再被一律判失败');
    } finally {
      cap.restore();
    }
  }

  // 测试2：丢失事实 → 仍判失败
  {
    const raw = ['核心事件：用户过敏', '关键实体：过敏', '情绪标签：neutral'].join('\n');
    const cap = captureFetch(raw);
    try {
      const ex = new SemanticExtractor({
        ...DEFAULT_SEMANTIC_CONFIG,
        base_url: 'http://127.0.0.1:11434/v1',
        timeout_ms: 2000,
      });
      const r = await ex.purifyMemory(
        buildItem('用户对海鲜类食物过敏，不能吃虾蟹，下周三12月10日去杭州。'),
        PURIFY_RULES.l1_to_l2
      );
      assert.equal(r, null, '丢失事实应仍判失败返回 null');
      console.log('✅ Step4 提纯放宽测试2通过：丢失关键事实仍判失败（保留事实校验）');
    } finally {
      cap.restore();
    }
  }

  console.log('\n🎉 Step4 提纯校验放宽测试全部通过（2项）');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
