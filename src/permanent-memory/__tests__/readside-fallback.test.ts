/**
 * eval 读取侧 §2.4：force 与 fallback 解耦测试
 * - { force:true } 默认无命中仍返回空 formatted_text（老调用方行为不变）
 * - { force:true, fallback:true } 无命中返回 GMS 自己 formatContext 的兜底文本（含使用规则）
 */
import assert from 'node:assert/strict';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';
import { GradientMemoryService } from '../service/gradient-memory.service.js';
import { MemorySchedulerService } from '../service/memory-scheduler.service.js';
import { PermanentMemoryStore } from '../store/permanent-memory.store.js';
import { PermanentMemoryService } from '../service/permanent-memory.service.js';
import { DialogRetrieverService } from '../service/dialog-retriever.service.js';
import { ConfidenceAdapterService } from '../service/confidence-adapter.service.js';

function buildEmptyRetriever() {
  const store = new GradientMemoryStore();
  const cfg = store.getConfig();
  cfg.migration.enable_auto_trigger = false;
  const gService = new GradientMemoryService(store);
  const pService = new PermanentMemoryService(new PermanentMemoryStore());
  const scheduler = new MemorySchedulerService(pService, gService);
  const adapter = new ConfidenceAdapterService(gService);
  const retriever = new DialogRetrieverService(gService, scheduler, adapter);
  return { retriever };
}

function testForceOnlyStillEmpty(): void {
  const { retriever } = buildEmptyRetriever();
  const res = retriever.getContext('完全不存在的主题词', { force: true });
  assert.equal(res.triggered, true);
  assert.equal(res.total, 0);
  assert.equal(res.formatted_text, '', 'force:true 默认 (fallback 未传/false) 无命中仍返回空文本');
  console.log('✅ §2.4 测试1通过：{force:true} 无命中仍返回空文本（默认向后兼容）');
}

function testForceWithFallbackReturnsSystemTemplate(): void {
  const { retriever } = buildEmptyRetriever();
  const res = retriever.getContext('完全不存在的主题词', { force: true, fallback: true });
  assert.equal(res.triggered, true);
  assert.equal(res.total, 0);
  assert.ok(res.formatted_text.includes('【记忆参考】'), '应含【记忆参考】块');
  assert.ok(res.formatted_text.includes('未检索到相关记忆内容'), '应含系统兜底话术');
  assert.ok(res.formatted_text.includes('【记忆使用规则】'), '应含使用规则');
  assert.ok(res.formatted_text.includes('禁止编造'), '应含禁止编造提示');
  console.log('✅ §2.4 测试2通过：{force:true, fallback:true} 无命中返回系统兜底文本');
}

function testFallbackTrueDoesNotAlterHit(): void {
  const { retriever } = buildEmptyRetriever();
  // 空库时任何 query 都无命中；用真实内存栈验证 fallback 只影响无命中的 force 分支不影响命中文案
  const store = new GradientMemoryStore();
  const cfg = store.getConfig();
  cfg.migration.enable_auto_trigger = false;
  const g = new GradientMemoryService(store);
  g.addMemory({ content: '我喜欢喝咖啡', role: 'user', weight: 70 });
  const p = new PermanentMemoryService(new PermanentMemoryStore());
  const sch = new MemorySchedulerService(p, g);
  const ad = new ConfidenceAdapterService(g);
  const r = new DialogRetrieverService(g, sch, ad);
  const plain = r.getContext('咖啡', { force: true });
  const withFallback = r.getContext('咖啡', { force: true, fallback: true });
  assert.ok(plain.total > 0, '有命中');
  assert.equal(plain.formatted_text, withFallback.formatted_text, '有命中时 fallback 参数不改文案');
  console.log('✅ §2.4 测试3通过：有命中时 fallback:true 不改变正常注入文本');
}

function run(): void {
  testForceOnlyStillEmpty();
  testForceWithFallbackReturnsSystemTemplate();
  testFallbackTrueDoesNotAlterHit();
  console.log('\n🎉 §2.4 force/fallback 解耦测试全部通过（3项）');
}

run();
