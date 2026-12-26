/**
 * E16 测试：本地 LLM 调用统一出口
 * - OpenAI 兼容路径固定 reasoning_effort:'none'，不出现 think / chat_template_kwargs
 * - 原生 /api/chat 路径固定 think:false，不出现 reasoning_effort
 * - 空答案保护：content 空/finish_reason=length 时抛带 finish_reason 与长度的错误
 * - 调用方无法覆盖固定字段
 */
import assert from 'node:assert/strict';
import { openAiCompatibleChat, ollamaNativeChat, EmptyAnswerError } from '../local-llm-client.js';
import { SemanticExtractor } from '../semantic-extractor.js';
import { DEFAULT_SEMANTIC_CONFIG } from '../config/semantic-extractor.default.js';

interface Captured {
  url: string;
  body: Record<string, any>;
}
function mockFetch(payload: unknown, captured?: Captured[]): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: { body?: string }) => {
    if (captured) {
      captured.push({
        url: String(input),
        body: JSON.parse(init?.body ?? '{}'),
      });
    }
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

async function run(): Promise<void> {
  // 1) OpenAI 兼容：固定 reasoning_effort:none，无 think/chat_template_kwargs
  {
    const cap: Captured[] = [];
    const restore = mockFetch(
      {
        choices: [
          { message: { role: 'assistant', content: '{"keep":true}' }, finish_reason: 'stop' },
        ],
      },
      cap
    );
    try {
      const r = await openAiCompatibleChat({
        baseUrl: 'http://127.0.0.1:11434/v1',
        model: 'qwen3.5:4b',
        messages: [{ role: 'user', content: 'hello' }],
        timeoutMs: 1000,
      });
      assert.equal(r.content, '{"keep":true}');
      assert.equal(cap[0]!.url, 'http://127.0.0.1:11434/v1/chat/completions');
      assert.equal(cap[0]!.body.reasoning_effort, 'none');
      assert.equal('think' in cap[0]!.body, false, 'OpenAI 路径不得出现 think 字段');
      assert.equal('chat_template_kwargs' in cap[0]!.body, false);
      console.log('✅ E16 测试1通过：OpenAI 兼容请求固定 reasoning_effort:none，无 think 字段');
    } finally {
      restore();
    }
  }

  // 2) 原生 /api/chat：固定 think:false，无 reasoning_effort/chat_template_kwargs
  {
    const cap: Captured[] = [];
    const restore = mockFetch(
      { message: { role: 'assistant', content: 'pong' }, done_reason: 'stop', done: true },
      cap
    );
    try {
      const r = await ollamaNativeChat({
        origin: 'http://127.0.0.1:11434',
        model: 'qwen3.5:4b',
        messages: [{ role: 'user', content: 'ping' }],
        timeoutMs: 1000,
      });
      assert.equal(r.content, 'pong');
      assert.equal(cap[0]!.url, 'http://127.0.0.1:11434/api/chat');
      assert.equal(cap[0]!.body.think, false);
      assert.equal('reasoning_effort' in cap[0]!.body, false);
      assert.equal('chat_template_kwargs' in cap[0]!.body, false);
      console.log(
        '✅ E16 测试2通过：原生请求固定 think:false，无 reasoning_effort/template_kwargs'
      );
    } finally {
      restore();
    }
  }

  // 3) 调用方尝试覆盖固定字段无效（白名单）
  {
    const cap: Captured[] = [];
    const restore = mockFetch(
      { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] },
      cap
    );
    try {
      await openAiCompatibleChat({
        baseUrl: 'http://127.0.0.1:11434/v1',
        model: 'm',
        messages: [{ role: 'user', content: 'hi' }],
        timeoutMs: 1000,
        // 注入非法字段：必须被忽略
        ...({
          reasoning_effort: 'high',
          think: true,
          chat_template_kwargs: { custom_flag: true },
        } as any),
      });
      assert.equal(cap[0]!.body.reasoning_effort, 'none', '调用方不能覆盖 reasoning_effort');
      assert.equal(cap[0]!.body.think, undefined);
      assert.equal(cap[0]!.body.chat_template_kwargs, undefined);
      console.log('✅ E16 测试3通过：调用方无法覆盖固定字段（白名单过滤）');
    } finally {
      restore();
    }
  }

  // 4) 空答案保护：content 空 + finish_reason=length → EmptyAnswerError 带 finishReason/长度
  {
    const restore = mockFetch({
      choices: [{ message: { content: '' }, finish_reason: 'length' }],
    });
    try {
      await assert.rejects(
        () =>
          openAiCompatibleChat({
            baseUrl: 'http://127.0.0.1:11434/v1',
            model: 'm',
            messages: [{ role: 'user', content: 'hi' }],
            timeoutMs: 1000,
          }),
        (e: unknown) => {
          assert.ok(e instanceof EmptyAnswerError);
          assert.equal(e.finishReason, 'length');
          assert.equal(e.contentLength, 0);
          assert.ok(e.message.includes('finish_reason=length'));
          assert.ok(e.message.includes('content_length=0'));
          return true;
        }
      );
      console.log('✅ E16 测试4通过：OpenAI 空答案抛 EmptyAnswerError（带 finish_reason 与长度）');
    } finally {
      restore();
    }
  }

  // 5) 原生空答案保护
  {
    const restore = mockFetch({ message: { content: '' }, done_reason: 'length' });
    try {
      await assert.rejects(
        () =>
          ollamaNativeChat({
            origin: 'http://127.0.0.1:11434',
            model: 'm',
            messages: [{ role: 'user', content: 'ping' }],
            timeoutMs: 1000,
          }),
        (e: unknown) => {
          assert.ok(e instanceof EmptyAnswerError);
          assert.equal(e.finishReason, 'length');
          return true;
        }
      );
      console.log('✅ E16 测试5通过：原生空答案抛 EmptyAnswerError');
    } finally {
      restore();
    }
  }

  // 6) SemanticExtractor 实际走统一出口（body 有 reasoning_effort none，无 think）
  {
    const cap: Captured[] = [];
    const restore = mockFetch(
      {
        choices: [
          {
            message: { role: 'assistant', content: '{"keep":true,"reason":"ok"}' },
            finish_reason: 'stop',
          },
        ],
      },
      cap
    );
    try {
      const ex = new SemanticExtractor({
        ...DEFAULT_SEMANTIC_CONFIG,
        base_url: 'http://127.0.0.1:11434/v1',
        timeout_ms: 1000,
      });
      const r = await ex.judgeMemoryValue('我叫张三');
      assert.equal(r.keep, true);
      assert.equal(cap[0]!.body.reasoning_effort, 'none');
      assert.equal('think' in cap[0]!.body, false);
      assert.equal('chat_template_kwargs' in cap[0]!.body, false);
      console.log('✅ E16 测试6通过：SemanticExtractor 经统一出口，请求体无 think 相关字段');
    } finally {
      restore();
    }
  }

  console.log('\n🎉 E16 本地 LLM 统一出口测试全部通过（6项）');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
