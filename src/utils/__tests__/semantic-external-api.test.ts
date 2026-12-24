/**
 * v0.8.1 Step 1：外部 LLM API 支持测试
 *
 * - 有 api_key 时请求头带 Authorization: Bearer <key>
 * - 无 api_key 时请求头不含 Authorization（本地 Ollama 兼容）
 * - extra_headers 合并（且不覆盖 api_key 生成的 Authorization）
 * - _requestText（purify）路径同样带鉴权头
 */
import assert from 'node:assert/strict';
import { SemanticExtractor } from '../semantic-extractor.js';
import { DEFAULT_SEMANTIC_CONFIG } from '../config/semantic-extractor.default.js';
import { PURIFY_RULES } from '../../permanent-memory/prompt/gradient-memory-purify.prompt.js';
import { PURIFY_SAMPLES } from '../../permanent-memory/prompt/purify-samples.js';
import type { GradientLayerItem } from '../../permanent-memory/types/gradient-layer.types.js';

interface Captured {
  url: string;
  headers: Record<string, string>;
  body: string;
}

/** 拦截全局 fetch，记录每次请求的头/体，并返回一个合法 JSON 响应 */
function captureFetch(content: string): { calls: Captured[]; restore: () => void } {
  const calls: Captured[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (
    input: unknown,
    init?: { headers?: Record<string, string>; body?: string }
  ) => {
    calls.push({
      url: String(input),
      headers: init?.headers ?? {},
      body: init?.body ?? '',
    });
    return new Response(
      JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as unknown as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

const PURIFY_OK = [
  '核心事件：您对海鲜类的食物过敏，虾和螃蟹吃了会起疹子，推荐餐厅要避开海鲜；下周三 12 月 10 日带家里人一起去杭州玩两天，下午出发',
  '关键实体：海鲜、虾、螃蟹、12 月 10 日、杭州、家里人',
  '情绪标签：neutral',
].join('\n');

function buildPurifyItem(): GradientLayerItem {
  const sample = PURIFY_SAMPLES[0]!;
  return {
    memory_id: 'test_ext_purify',
    content: sample.original,
    role: 'user',
    entity_tags: ['海鲜过敏'],
    category_tags: [],
    emotion_tags: ['neutral'],
    weight: 60,
    create_time: 1700000000000,
    update_time: 1700000000000,
  };
}

async function run(): Promise<void> {
  // ---------- 测试 1：有 api_key → Authorization: Bearer ----------
  {
    const cap = captureFetch(JSON.stringify({ keep: true, reason: 'ok' }));
    try {
      const ex = new SemanticExtractor({
        ...DEFAULT_SEMANTIC_CONFIG,
        base_url: 'https://api.example.com/v1',
        timeout_ms: 2000,
        api_key: 'sk-secret-1',
      });
      await ex.judgeMemoryValue('我叫张三');
      assert.equal(cap.calls.length, 1);
      assert.equal(cap.calls[0]!.headers['Authorization'], 'Bearer sk-secret-1');
      assert.equal(cap.calls[0]!.headers['Content-Type'], 'application/json');
      console.log('✅ 外部API测试1通过：有 api_key 时请求头带 Authorization: Bearer');
    } finally {
      cap.restore();
    }
  }

  // ---------- 测试 2：无 api_key → 不含 Authorization ----------
  {
    const cap = captureFetch(JSON.stringify({ keep: true, reason: 'ok' }));
    try {
      const ex = new SemanticExtractor({
        ...DEFAULT_SEMANTIC_CONFIG,
        base_url: 'http://127.0.0.1:11434/v1',
        timeout_ms: 2000,
      });
      await ex.judgeMemoryValue('我叫张三');
      assert.equal(cap.calls.length, 1);
      assert.equal(
        cap.calls[0]!.headers['Authorization'],
        undefined,
        '无 api_key 不应带 Authorization'
      );
      console.log('✅ 外部API测试2通过：无 api_key 时请求头与本地 Ollama 一致（无 Authorization）');
    } finally {
      cap.restore();
    }
  }

  // ---------- 测试 3：extra_headers 合并 ----------
  {
    const cap = captureFetch(JSON.stringify({ keep: true, reason: 'ok' }));
    try {
      const ex = new SemanticExtractor({
        ...DEFAULT_SEMANTIC_CONFIG,
        base_url: 'https://api.example.com/v1',
        timeout_ms: 2000,
        api_key: 'sk-2',
        extra_headers: { 'X-Tenant': 'gms', 'X-Trace': 'abc' },
      });
      await ex.judgeMemoryValue('我叫张三');
      assert.equal(cap.calls[0]!.headers['X-Tenant'], 'gms');
      assert.equal(cap.calls[0]!.headers['X-Trace'], 'abc');
      assert.equal(cap.calls[0]!.headers['Authorization'], 'Bearer sk-2');
      console.log('✅ 外部API测试3通过：extra_headers 合并且不覆盖 Authorization');
    } finally {
      cap.restore();
    }
  }

  // ---------- 测试 4：purify（_requestText）路径也带鉴权头 ----------
  {
    const cap = captureFetch(PURIFY_OK);
    try {
      const ex = new SemanticExtractor({
        ...DEFAULT_SEMANTIC_CONFIG,
        base_url: 'https://api.example.com/v1',
        timeout_ms: 2000,
        api_key: 'sk-purify',
      });
      const r = await ex.purifyMemory(buildPurifyItem(), PURIFY_RULES.l1_to_l2);
      assert.ok(r, 'purify 应返回结果');
      assert.equal(cap.calls.length, 1);
      assert.equal(cap.calls[0]!.headers['Authorization'], 'Bearer sk-purify');
      console.log('✅ 外部API测试4通过：purify 的文本请求路径同样带 Authorization');
    } finally {
      cap.restore();
    }
  }

  // ---------- 测试 5：extra_headers 提供 Authorization 时，api_key 未设则保留调用方头 ----------
  {
    const cap = captureFetch(JSON.stringify({ keep: true, reason: 'ok' }));
    try {
      const ex = new SemanticExtractor({
        ...DEFAULT_SEMANTIC_CONFIG,
        base_url: 'https://api.example.com/v1',
        timeout_ms: 2000,
        extra_headers: { Authorization: 'Custom xyz' },
      });
      await ex.judgeMemoryValue('我叫张三');
      assert.equal(
        cap.calls[0]!.headers['Authorization'],
        'Custom xyz',
        '调用方自定义 Authorization 应保留'
      );
      console.log('✅ 外部API测试5通过：无 api_key 时 extra_headers 的 Authorization 原样保留');
    } finally {
      cap.restore();
    }
  }

  console.log('\n🎉 外部 LLM API 支持测试全部通过（5项）');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
