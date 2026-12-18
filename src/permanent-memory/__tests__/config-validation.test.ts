import assert from 'node:assert/strict';
import { GradientMemoryStore } from '../store/gradient-memory.store.js';
import { DEFAULT_GRADIENT_CONFIG } from '../config/gradient-memory.default.js';
import type { GradientLayerConfig } from '../types/gradient-layer.types.js';

function cloneLayers(): GradientLayerConfig[] {
  return structuredClone(DEFAULT_GRADIENT_CONFIG.layers);
}

function expectInvalid(layers: GradientLayerConfig[], pattern: RegExp) {
  assert.throws(() => {
    new GradientMemoryStore({ layers });
  }, pattern);
}

function testValidDefaultConfig() {
  assert.doesNotThrow(() => new GradientMemoryStore());
  console.log('✅ 配置校验测试1通过：默认配置合法');
}

function testEmptyLayers() {
  expectInvalid([], /梯度层级配置为空/);
  console.log('✅ 配置校验测试2通过：空层级配置被拒绝');
}

function testDuplicateLayerId() {
  const layers = cloneLayers();
  layers.push(structuredClone(layers[1]!));
  expectInvalid(layers, /重复的 layer_id/);
  console.log('✅ 配置校验测试3通过：重复 layer_id 被拒绝');
}

function testMultipleTopLayers() {
  const layers = cloneLayers();
  layers[1]!.upper_layer = null;
  expectInvalid(layers, /最高层级/);
  console.log('✅ 配置校验测试4通过：多个最高层被拒绝');
}

function testMultipleBottomLayers() {
  const layers = cloneLayers();
  layers[1]!.lower_layer = null;
  expectInvalid(layers, /最底层级/);
  console.log('✅ 配置校验测试5通过：多个最底层被拒绝');
}

function testInvalidThresholdOrder() {
  const layers = cloneLayers();
  layers[0]!.stop_threshold = 0.85;
  layers[0]!.trigger_threshold = 0.8;
  expectInvalid(layers, /0 < stop_threshold < trigger_threshold <= 1/);
  console.log('✅ 配置校验测试6通过：阈值顺序非法被拒绝');
}

function testInvalidDimWeights() {
  const layers = cloneLayers();
  layers[0]!.match_dim_weights = { content: 0.6, entity: 0.3, category: 0.2 };
  expectInvalid(layers, /match_dim_weights 三项须非负且和为 1/);
  console.log('✅ 配置校验测试7通过：三维权重和不等于1被拒绝');
}

function testInvalidPurifyRatio() {
  const layers = cloneLayers();
  layers[0]!.purify_rules.min_ratio = 0.6;
  layers[0]!.purify_rules.max_ratio = 0.5;
  expectInvalid(layers, /min_ratio <= max_ratio <= 1/);
  console.log('✅ 配置校验测试8通过：提纯压缩比倒置被拒绝');
}

function testMismatchedLink() {
  const layers = cloneLayers();
  // l2 的 upper 指向 l3，但把 l3 的 lower 改掉，形成上下层关系不一致
  layers[2]!.lower_layer = null;
  expectInvalid(layers, /最底层级|上下层关系不一致/);
  console.log('✅ 配置校验测试9通过：上下层关系不一致被拒绝');
}

function testSortPriorityInconsistent() {
  const layers = cloneLayers();
  layers[1]!.sort_priority = { score: 1, fidelity: 2, weight: 4 };
  expectInvalid(layers, /sort_priority 必须一致/);
  console.log('✅ 配置校验测试10通过：各层 sort_priority 不一致被拒绝');
}

function testDedupEnableInconsistent() {
  const layers = cloneLayers();
  layers[1]!.match_dedup_enable = false;
  expectInvalid(layers, /match_dedup_enable 必须一致/);
  console.log('✅ 配置校验测试11通过：各层 match_dedup_enable 不一致被拒绝');
}

function runConfigValidationTests() {
  testValidDefaultConfig();
  testEmptyLayers();
  testDuplicateLayerId();
  testMultipleTopLayers();
  testMultipleBottomLayers();
  testInvalidThresholdOrder();
  testInvalidDimWeights();
  testInvalidPurifyRatio();
  testMismatchedLink();
  testSortPriorityInconsistent();
  testDedupEnableInconsistent();
  console.log('\n🎉 配置合法性校验测试全部通过（11项）');
}

runConfigValidationTests();

// 终端执行
// npx tsx src/permanent-memory/__tests__/config-validation.test.ts
