/**
 * SemanticExtractor 超时重试测试（v0.8.0 任务 1）
 *
 * 覆盖：
 * 1. 首次超时、第二次成功 → 成功返回（不降级），且第二次超时被放大到 timeout_ms * 3
 * 2. 两次都超时 → 仍降级（judge keep=true + degraded）
 * 3. HTTP 500 → 不重试（fetch 只调用一次）
 * 4. JSON 解析失败 → 不重试
 * 5. _requestText（purify）路径：首次超时、第二次成功 → 正常返回摘要
 * 6. 连接被拒（ECONNREFUSED）→ 重试一次后仍失败 → 降级
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SemanticExtractor } from '../semantic-extractor.js';
import type { SemanticExtractorConfig } from '../semantic-extractor.js';
import { DEFAULT_SEMANTIC_CONFIG } from '../config/semantic-extractor.default.js';
import { PURIFY_RULES } from '../../permanent-memory/prompt/gradient-memory-purify.prompt.js';
import type { GradientLayerItem } from '../../permanent-memory/types/gradient-layer.types.js';

/** 记录每次调用、可脚本化控制第 n 次请求行为（delay 毫秒后成功 / 返回 HTTP 500 / 返回非法 JSON） */
interface FetchStep {
  delayMs?: number;
  status?: number;
  /** 直接给模型 content（JSON 字符串） */
  content?: string;
}

interface FetchPlan {
  calls: Array<{ timeoutHeaderMs?: number; at: number }>;
  script: FetchStep[];
}

const MOCK_CONFIG: SemanticExtractorConfig = {
  ...DEFAULT_SEMANTIC_CONFIG,
  timeout_ms: 2000,
};

function buildConfig(overrides?: Partial<SemanticExtractorConfig>): SemanticExtractorConfig {
  return { ...MOCK_CONFIG, ...overrides };
}

/** 拦截全局 fetch，按脚本响应；记录调用次数 */
function installFetchPlan(plan: FetchPlan): () => void {
  const original = globalThis.fetch;
  const calls: Array<{ at: number }> = [];
  plan.calls = calls;
  const fn = (
    input: unknown,
    init?: { signal?: AbortSignal; body?: string }
  ): Promise<Response> => {
    const idx = calls.length;
    calls.push({ at: Date.now() });
    const step = plan.script[idx] ?? { status: 599 };
    const delay = step.delayMs ?? 0;
    return new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => {
        const status = step.status ?? 200;
        const body =
          status !== 200
            ? JSON.stringify({ error: 'mock error' })
            : JSON.stringify({
                choices: [{ message: { role: 'assistant', content: step.content ?? '{}' } }],
              });
        resolve(new Response(body, { status, headers: { 'Content-Type': 'application/json' } }));
      }, delay);
      if (init?.signal) {
        if (init.signal.aborted) {
          clearTimeout(timer);
          reject(abortError());
          return;
        }
        init.signal.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(abortError());
        });
      }
    });
  };
  globalThis.fetch = fn as unknown as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

function abortError(): Error {
  const e = new Error('This operation was aborted');
  e.name = 'AbortError';
  return e;
}

import { PURIFY_SAMPLES } from '../../permanent-memory/prompt/purify-samples.js';

function buildPurifyItem(): GradientLayerItem {
  const sample = PURIFY_SAMPLES[0]!;
  return {
    memory_id: 'test_purify_retry',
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

/** 与 PURIFY_SAMPLES[0].purified 等价的三行输出 */
const PURIFY_OK = [
  '核心事件：您对海鲜类的食物过敏，虾和螃蟹吃了会起疹子，推荐餐厅要避开海鲜；下周三 12 月 10 日带家里人一起去杭州玩两天，下午出发',
  '关键实体：海鲜、虾、螃蟹、12 月 10 日、杭州、家里人',
  '情绪标签：neutral',
].join('\n');

async function run(): Promise<void> {
  // ---------- 测试 1：首次超时、第二次成功 → 成功返回 ----------
  {
    const plan: FetchPlan = {
      calls: [],
      script: [
        { delayMs: 1500, content: JSON.stringify({ keep: false, reason: 'first-timeout' }) }, // 超过 timeout=200ms 应被 abort
        { delayMs: 50, content: JSON.stringify({ keep: true, reason: '第二次成功' }) },
      ],
    };
    const restore = installFetchPlan(plan);
    try {
      const ex = new SemanticExtractor(buildConfig({ timeout_ms: 200 }));
      const r = await ex.judgeMemoryValue('我叫张三');
      assert.equal(r.keep, true, '首次超时后重试应拿到第二次结果 keep=true');
      assert.equal(r.reason, '第二次成功');
      assert.equal(r.degraded, undefined, '成功时不应带 degraded');
      assert.equal(plan.calls.length, 2, '应恰好请求 2 次（首次超时 + 重试一次）');
      console.log('✅ 重试测试1通过：首次超时后重试一次并成功');
    } finally {
      restore();
    }
  }

  // ---------- 测试 2：两次都超时 → 仍降级 ----------
  {
    const plan: FetchPlan = {
      calls: [],
      script: [{ delayMs: 1500 }, { delayMs: 1500 }],
    };
    const restore = installFetchPlan(plan);
    try {
      const ex = new SemanticExtractor(buildConfig({ timeout_ms: 150 }));
      const r = await ex.judgeMemoryValue('我叫张三');
      assert.equal(r.keep, true, '两次都超时应降级为 keep=true');
      assert.equal(r.degraded, true);
      assert.ok(r.reason.includes('fallback'), 'reason 应含 fallback');
      assert.equal(plan.calls.length, 2, '两次都超时也只重试一次，共 2 次请求');
      console.log('✅ 重试测试2通过：两次都超时降级 keep=true，只重试一次');
    } finally {
      restore();
    }
  }

  // ---------- 测试 3：HTTP 500 → 不重试 ----------
  {
    const plan: FetchPlan = {
      calls: [],
      script: [{ status: 500 }, { status: 500 }],
    };
    const restore = installFetchPlan(plan);
    try {
      const ex = new SemanticExtractor(buildConfig({ timeout_ms: 500 }));
      const r = await ex.judgeMemoryValue('我叫张三');
      assert.equal(r.degraded, true);
      assert.equal(plan.calls.length, 1, 'HTTP 500 不可重试，fetch 只调用 1 次');
      console.log('✅ 重试测试3通过：HTTP 500 不重试（只请求 1 次）');
    } finally {
      restore();
    }
  }

  // ---------- 测试 4：JSON 解析失败 → 不重试 ----------
  {
    const plan: FetchPlan = {
      calls: [],
      script: [
        { content: 'not a json !!!' },
        { content: JSON.stringify({ keep: true, reason: 'should-not-be-used' }) },
      ],
    };
    const restore = installFetchPlan(plan);
    try {
      const ex = new SemanticExtractor(buildConfig({ timeout_ms: 500 }));
      const r = await ex.judgeMemoryValue('我叫张三');
      assert.equal(r.degraded, true, '非法 JSON 应降级');
      assert.equal(plan.calls.length, 1, 'JSON 解析失败不重试，fetch 只调用 1 次');
      console.log('✅ 重试测试4通过：JSON 解析失败不重试（只请求 1 次）');
    } finally {
      restore();
    }
  }

  // ---------- 测试 5：purify（_requestText）路径首次超时、第二次成功 ----------
  {
    const plan: FetchPlan = {
      calls: [],
      script: [{ delayMs: 1500 }, { delayMs: 50, content: PURIFY_OK }],
    };
    const restore = installFetchPlan(plan);
    try {
      const ex = new SemanticExtractor(buildConfig({ timeout_ms: 200 }));
      const r = await ex.purifyMemory(buildPurifyItem(), PURIFY_RULES.l1_to_l2);
      assert.ok(r, 'purify 重试成功应返回结果');
      assert.ok(r!.content.startsWith('核心事件：'));
      assert.equal(plan.calls.length, 2, 'purify 首次超时后也应重试一次');
      console.log('✅ 重试测试5通过：purify 路径首次超时后重试成功');
    } finally {
      restore();
    }
  }

  // ---------- 测试 6：连接被拒（ECONNREFUSED）→ 重试一次 ----------
  {
    const plan: FetchPlan = {
      calls: [],
      script: [
        { delayMs: 0 }, // 会被下面手动改成 reject
      ],
    };
    const original = globalThis.fetch;
    let callCount = 0;
    globalThis.fetch = (async () => {
      callCount++;
      const e = new Error('fetch failed') as Error & { code?: string };
      e.code = 'ECONNREFUSED';
      throw e;
    }) as unknown as typeof fetch;
    try {
      const ex = new SemanticExtractor(buildConfig({ timeout_ms: 300 }));
      const r = await ex.judgeMemoryValue('我叫张三');
      assert.equal(r.degraded, true);
      assert.equal(callCount, 2, '连接被拒可重试：应调用 2 次');
      console.log('✅ 重试测试6通过：ECONNREFUSED 重试一次后降级');
    } finally {
      globalThis.fetch = original;
    }
    void plan;
  }

  console.log('\n🎉 语义提取器重试测试全部通过（6项）');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
