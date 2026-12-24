import assert from 'node:assert/strict';
import { resolveSemanticExtractorConfig } from '../config/semantic-env.js';

function testDefaultDisabled(): void {
  const r = resolveSemanticExtractorConfig({});
  assert.equal(r.enabled, false);
  assert.equal(r.config.model_name, 'qwen3.5:4b');
  console.log('✅ 语义环境测试1通过：默认关闭');
}

function testEnabledFlag(): void {
  const r = resolveSemanticExtractorConfig({ GMS_SEMANTIC_EXTRACT: '1' });
  assert.equal(r.enabled, true);
  const r2 = resolveSemanticExtractorConfig({ GMS_SEMANTIC_EXTRACT: 'true' });
  assert.equal(r2.enabled, true);
  const r3 = resolveSemanticExtractorConfig({ GMS_SEMANTIC_EXTRACT: '0' });
  assert.equal(r3.enabled, false);
  console.log('✅ 语义环境测试2通过：GMS_SEMANTIC_EXTRACT 开关解析正确');
}

function testOverrides(): void {
  const r = resolveSemanticExtractorConfig({
    GMS_SEMANTIC_EXTRACT: '1',
    GMS_SEMANTIC_BASE_URL: 'http://127.0.0.1:12345/v1',
    GMS_SEMANTIC_MODEL: 'qwen2.5:3b',
    GMS_SEMANTIC_TIMEOUT_MS: '2500',
  });
  assert.equal(r.enabled, true);
  assert.equal(r.config.base_url, 'http://127.0.0.1:12345/v1');
  assert.equal(r.config.model_name, 'qwen2.5:3b');
  assert.equal(r.config.timeout_ms, 2500);
  console.log('✅ 语义环境测试3通过：环境变量覆盖地址/模型/超时');
}

function testInvalidTimeoutIgnored(): void {
  const r = resolveSemanticExtractorConfig({
    GMS_SEMANTIC_EXTRACT: '1',
    GMS_SEMANTIC_TIMEOUT_MS: 'abc',
  });
  assert.equal(r.config.timeout_ms, 6000);
  console.log('✅ 语义环境测试4通过：非法超时回退默认值');
}

function testApiKeyFromEnv(): void {
  const r = resolveSemanticExtractorConfig({
    GMS_SEMANTIC_EXTRACT: '1',
    GMS_SEMANTIC_API_KEY: 'sk-test-123',
  });
  assert.equal(r.config.api_key, 'sk-test-123', 'GMS_SEMANTIC_API_KEY 应解析为 config.api_key');
  const r2 = resolveSemanticExtractorConfig({
    GMS_SEMANTIC_EXTRACT: '1',
    GMS_SEMANTIC_API_KEY: '   ',
  });
  assert.equal(r2.config.api_key, undefined, '空白 api_key 不应设置');
  console.log('✅ 语义环境测试5通过：GMS_SEMANTIC_API_KEY 解析（空白忽略）');
}

function runSemanticEnvTests(): void {
  testDefaultDisabled();
  testEnabledFlag();
  testOverrides();
  testInvalidTimeoutIgnored();
  testApiKeyFromEnv();
  console.log('\n🎉 语义环境解析测试全部通过（5项）');
}

runSemanticEnvTests();
