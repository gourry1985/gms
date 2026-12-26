/**
 * 本地模型启动引导测试（v0.8.0 任务 3）
 *
 * 分支覆盖：
 * 1. enabled:false → disabled，launcher 0 次
 * 2. 外部域名 base_url → not_local，launcher 0 次
 * 3. 局域网 IP → not_local（保守：只认回环），launcher 0 次
 * 4. 探测成功（/api/tags 200）→ already_running，launcher 0 次
 * 5. 探测失败 + launcher 成功 + 轮询成功 → started
 * 6. 探测失败 + launcher 抛错 → launch_failed，不抛到调用方
 * 7. 探测失败 + launcher 成功但轮询超时 → start_timeout（ready_timeout_ms 调小加速）
 * 8. base_url 非法字符串 → not_local，不崩
 * 9. prewarm:true 时 started 后会发一次 /api/chat（观察到预热请求）
 */
import assert from 'node:assert/strict';
import * as http from 'node:http';
import { ensureLocalModel } from '../local-model-bootstrap.js';
import type { LocalModelBootstrapOptions } from '../local-model-bootstrap.js';

interface MockServerHandle {
  baseUrl: string;
  /** 动态开启/关闭 /api/tags 返回 200 */
  setReady: (ready: boolean) => void;
  /** 预热线被调到的记录 */
  chatCalls: Array<string>;
  close: () => Promise<void>;
}

async function startMockOllama(): Promise<MockServerHandle> {
  let ready = true;
  const chatCalls: string[] = [];
  const server = http.createServer((req, res) => {
    if (req.url?.startsWith('/api/tags')) {
      if (ready) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: [] }));
      } else {
        res.writeHead(503);
        res.end('not ready');
      }
      return;
    }
    if (req.url?.startsWith('/api/chat')) {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        try {
          chatCalls.push(body);
        } catch {
          // ignore
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: { role: 'assistant', content: 'ok' } }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('mock server 地址解析失败');
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    setReady: (r: boolean) => {
      ready = r;
    },
    chatCalls,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function findUnusedPort(): Promise<number> {
  const srv = http.createServer();
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = srv.address();
  if (!addr || typeof addr === 'string') throw new Error('port 解析失败');
  const port = addr.port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

async function run(): Promise<void> {
  // ---------- 测试 1：enabled:false → disabled ----------
  {
    let launches = 0;
    const r = await ensureLocalModel({
      base_url: 'http://127.0.0.1:1/v1',
      enabled: false,
      launcher: async () => {
        launches++;
      },
    });
    assert.equal(r.status, 'disabled');
    assert.equal(launches, 0);
    console.log('✅ 引导测试1通过：enabled=false → disabled，不启动');
  }

  // ---------- 测试 2：外部域名 → not_local ----------
  {
    let launches = 0;
    const r = await ensureLocalModel({
      base_url: 'http://api.example.com/v1',
      enabled: true,
      launcher: async () => {
        launches++;
      },
    });
    assert.equal(r.status, 'not_local');
    assert.equal(launches, 0);
    console.log('✅ 引导测试2通过：外部域名 → not_local，不启动');
  }

  // ---------- 测试 3：局域网 IP → not_local（只认回环） ----------
  {
    let launches = 0;
    const r = await ensureLocalModel({
      base_url: 'http://192.168.1.10:11434/v1',
      enabled: true,
      launcher: async () => {
        launches++;
      },
    });
    assert.equal(r.status, 'not_local');
    assert.equal(launches, 0);
    console.log('✅ 引导测试3通过：局域网 192.168.x.x → not_local，不误启本机');
  }

  // ---------- 测试 4：探测成功 → already_running，不拉起 ----------
  {
    const mock = await startMockOllama();
    try {
      let launches = 0;
      const r = await ensureLocalModel({
        base_url: mock.baseUrl,
        enabled: true,
        launcher: async () => {
          launches++;
        },
      });
      assert.equal(r.status, 'already_running');
      assert.equal(launches, 0);
      console.log('✅ 引导测试4通过：探测成功 → already_running，不拉起');
    } finally {
      await mock.close();
    }
  }

  // ---------- 测试 5：探测失败 + launcher 成功 + 轮询成功 → started ----------
  {
    const mock = await startMockOllama();
    mock.setReady(false);
    try {
      let launches = 0;
      const r = await ensureLocalModel({
        base_url: mock.baseUrl,
        enabled: true,
        probe_timeout_ms: 200,
        ready_timeout_ms: 3000,
        poll_interval_ms: 50,
        launcher: async () => {
          launches++;
          // 拉起后稍等 150ms 再"就绪"，模拟真实启动
          setTimeout(() => mock.setReady(true), 150);
        },
      });
      assert.equal(r.status, 'started');
      assert.equal(launches, 1);
      assert.ok(mock.chatCalls.length === 0, 'prewarm 默认关闭不应发 /api/chat');
      console.log('✅ 引导测试5通过：探测失败 → 拉起 → 轮询成功 → started');
    } finally {
      await mock.close();
    }
  }

  // ---------- 测试 6：launcher 抛错 → launch_failed，不抛 ----------
  {
    const port = await findUnusedPort();
    const r = await ensureLocalModel({
      base_url: `http://127.0.0.1:${port}/v1`,
      enabled: true,
      probe_timeout_ms: 200,
      ready_timeout_ms: 500,
      poll_interval_ms: 50,
      launcher: async () => {
        throw new Error('mock spawn failure');
      },
    });
    assert.equal(r.status, 'launch_failed');
    assert.ok(r.reason?.includes('mock spawn failure'));
    console.log('✅ 引导测试6通过：launcher 抛错 → launch_failed，不抛到调用方');
  }

  // ---------- 测试 7：launcher 成功但轮询超时 → start_timeout ----------
  {
    const port = await findUnusedPort();
    let launches = 0;
    const r = await ensureLocalModel({
      base_url: `http://127.0.0.1:${port}/v1`,
      enabled: true,
      probe_timeout_ms: 100,
      ready_timeout_ms: 200,
      poll_interval_ms: 50,
      launcher: async () => {
        launches++;
      },
    });
    assert.equal(r.status, 'start_timeout');
    assert.equal(launches, 1);
    console.log('✅ 引导测试7通过：拉起后轮询超时 → start_timeout');
  }

  // ---------- 测试 8：base_url 非法字符串 → not_local，不崩 ----------
  {
    let launches = 0;
    const r = await ensureLocalModel({
      base_url: 'not a valid url',
      enabled: true,
      launcher: async () => {
        launches++;
      },
    });
    assert.equal(r.status, 'not_local');
    assert.equal(launches, 0);
    console.log('✅ 引导测试8通过：非法 base_url → not_local，不崩');
  }

  // ---------- 测试 9：prewarm:true → started 后发一次 /api/chat ----------
  {
    const mock = await startMockOllama();
    mock.setReady(false);
    try {
      const r = await ensureLocalModel({
        base_url: mock.baseUrl,
        enabled: true,
        probe_timeout_ms: 200,
        ready_timeout_ms: 3000,
        poll_interval_ms: 50,
        prewarm: true,
        model_name: 'qwen3.5:4b',
        launcher: async () => {
          setTimeout(() => mock.setReady(true), 100);
        },
      });
      assert.equal(r.status, 'started');
      assert.equal(mock.chatCalls.length, 1, 'prewarm:true 应发一次 /api/chat');
      assert.ok(mock.chatCalls[0]!.includes('qwen3.5:4b'));
      // E16：预热经统一 LLM 出口，请求体固定 think:false
      assert.equal(JSON.parse(mock.chatCalls[0]!).think, false, '预热请求必须带 think:false');
      console.log('✅ 引导测试9通过：prewarm:true 时启动后发一次预热请求（think:false）');
    } finally {
      await mock.close();
    }
  }

  // ---------- 测试 10：默认 executable（不显式指定）→ Windows 上优先 ollama app.exe，否则 ollama ----------
  {
    const mock = await startMockOllama();
    mock.setReady(false);
    try {
      let gotExe = '';
      let gotArgs: string[] = [];
      const r = await ensureLocalModel({
        base_url: mock.baseUrl,
        enabled: true,
        probe_timeout_ms: 200,
        ready_timeout_ms: 2000,
        poll_interval_ms: 50,
        launcher: async (executable, args) => {
          gotExe = executable;
          gotArgs = args;
          setTimeout(() => mock.setReady(true), 50);
        },
      });
      assert.equal(r.status, 'started');
      if (process.platform === 'win32') {
        // 本机有 ollama app.exe 时应优先用它（args 为空）；否则回退 ollama serve
        assert.ok(
          gotExe.endsWith('ollama app.exe') || gotExe === 'ollama',
          `Windows 上默认应为 ollama app.exe 或 ollama，实际: ${gotExe}`
        );
        if (gotExe.endsWith('ollama app.exe')) {
          assert.deepEqual(gotArgs, [], 'ollama app.exe 不应带 serve 参数');
        } else {
          assert.deepEqual(gotArgs, ['serve']);
        }
      } else {
        assert.equal(gotExe, 'ollama');
        assert.deepEqual(gotArgs, ['serve']);
      }
      console.log('✅ 引导测试10通过：未指定 executable 时优先 ollama app.exe / 回退 ollama serve');
    } finally {
      await mock.close();
    }
  }

  // ---------- 测试 11：显式 executable 被尊重（不覆盖为 ollama app.exe） ----------
  {
    const mock = await startMockOllama();
    mock.setReady(false);
    try {
      let gotExe = '';
      await ensureLocalModel({
        base_url: mock.baseUrl,
        enabled: true,
        probe_timeout_ms: 200,
        ready_timeout_ms: 2000,
        poll_interval_ms: 50,
        executable: 'my-custom-ollama',
        launcher: async (executable) => {
          gotExe = executable;
          setTimeout(() => mock.setReady(true), 50);
        },
      });
      assert.equal(gotExe, 'my-custom-ollama', '显式指定 executable 应被原样使用');
      console.log('✅ 引导测试11通过：显式 executable 被原样使用');
    } finally {
      await mock.close();
    }
  }

  console.log('\n🎉 本地模型启动引导测试全部通过（11项）');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
