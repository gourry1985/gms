import type { GradientLayerConfig } from '../types/gradient-layer.types.js';

/**
 * 梯度层级配置合法性校验
 * 非法配置启动即抛错（fail-fast），不做自动修复
 */
export function validateLayerConfig(layers: GradientLayerConfig[]): void {
  if (!layers || layers.length === 0) {
    throw new Error('[配置错误] 梯度层级配置为空，至少需要定义一个层级');
  }

  // 1. layer_id 唯一且合法
  const layerIds = new Set<string>();
  for (const layer of layers) {
    if (!layer.layer_id || typeof layer.layer_id !== 'string') {
      throw new Error('[配置错误] 层级缺少合法的 layer_id');
    }
    if (layerIds.has(layer.layer_id)) {
      throw new Error(`[配置错误] 存在重复的 layer_id：${layer.layer_id}`);
    }
    layerIds.add(layer.layer_id);
  }

  // 2. 唯一最高层
  const topLayers = layers.filter((l) => l.upper_layer === null);
  if (topLayers.length !== 1) {
    const ids = topLayers.map((l) => l.layer_id).join('、');
    throw new Error(
      `[配置错误] 存在 ${topLayers.length} 个最高层级（upper_layer 为 null）：${ids}；有且仅有一个层级可以作为最高层`
    );
  }

  // 3. 唯一最底层
  const bottomLayers = layers.filter((l) => l.lower_layer === null);
  if (bottomLayers.length !== 1) {
    const ids = bottomLayers.map((l) => l.layer_id).join('、');
    throw new Error(
      `[配置错误] 存在 ${bottomLayers.length} 个最底层级（lower_layer 为 null）：${ids}；有且仅有一个层级可以作为最底层`
    );
  }

  // 4. 每层字段基础校验
  for (const layer of layers) {
    const id = layer.layer_id;

    if (!Number.isInteger(layer.max_count) || layer.max_count <= 0) {
      throw new Error(`[配置错误] 层级「${id}」的 max_count 必须为正整数`);
    }

    if (
      !(
        layer.stop_threshold > 0 &&
        layer.stop_threshold < layer.trigger_threshold &&
        layer.trigger_threshold <= 1
      )
    ) {
      throw new Error(
        `[配置错误] 层级「${id}」的阈值须满足 0 < stop_threshold < trigger_threshold <= 1`
      );
    }

    if (!(layer.weight_decay_rate > 0 && layer.weight_decay_rate <= 1)) {
      throw new Error(`[配置错误] 层级「${id}」的 weight_decay_rate 须在 (0, 1] 范围内`);
    }

    if (!Number.isInteger(layer.fidelity_level) || layer.fidelity_level < 1) {
      throw new Error(`[配置错误] 层级「${id}」的 fidelity_level 必须为正整数`);
    }

    if (!(layer.match_threshold >= 0 && layer.match_threshold <= 1)) {
      throw new Error(`[配置错误] 层级「${id}」的 match_threshold 须在 [0, 1] 范围内`);
    }

    const w = layer.match_dim_weights;
    if (
      !w ||
      w.content < 0 ||
      w.entity < 0 ||
      w.category < 0 ||
      Math.abs(w.content + w.entity + w.category - 1) > 1e-6
    ) {
      throw new Error(
        `[配置错误] 层级「${id}」的 match_dim_weights 三项须非负且和为 1`
      );
    }

    if (!layer.id_prefix || typeof layer.id_prefix !== 'string') {
      throw new Error(`[配置错误] 层级「${id}」缺少合法的 id_prefix`);
    }

    const p = layer.purify_rules;
    if (
      !p ||
      !(p.min_ratio > 0 && p.max_ratio <= 1 && p.min_ratio <= p.max_ratio)
    ) {
      throw new Error(
        `[配置错误] 层级「${id}」的 purify_rules 压缩比须满足 0 < min_ratio <= max_ratio <= 1`
      );
    }
    if (!(p.min_clause_coverage >= 0 && p.min_clause_coverage <= 1)) {
      throw new Error(
        `[配置错误] 层级「${id}」的 min_clause_coverage 须在 [0, 1] 范围内`
      );
    }

    const sp = layer.sort_priority;
    if (!sp || !(sp.score > 0 && sp.fidelity > 0 && sp.weight > 0)) {
      throw new Error(`[配置错误] 层级「${id}」的 sort_priority 三项必须为正数`);
    }

    if (typeof layer.match_dedup_enable !== 'boolean') {
      throw new Error(`[配置错误] 层级「${id}」的 match_dedup_enable 必须为布尔值`);
    }
  }

  // 5. 引用合法性与上下层互指一致
  for (const layer of layers) {
    if (layer.upper_layer !== null) {
      const upper = layers.find((l) => l.layer_id === layer.upper_layer);
      if (!upper) {
        throw new Error(
          `[配置错误] 层级「${layer.layer_id}」的 upper_layer 指向不存在的层级：${layer.upper_layer}`
        );
      }
      if (upper.lower_layer !== layer.layer_id) {
        throw new Error(
          `[配置错误] 层级「${layer.layer_id}」与「${upper.layer_id}」的上下层关系不一致`
        );
      }
    }

    if (layer.lower_layer !== null) {
      const lower = layers.find((l) => l.layer_id === layer.lower_layer);
      if (!lower) {
        throw new Error(
          `[配置错误] 层级「${layer.layer_id}」的 lower_layer 指向不存在的层级：${layer.lower_layer}`
        );
      }
      if (lower.upper_layer !== layer.layer_id) {
        throw new Error(
          `[配置错误] 层级「${layer.layer_id}」与「${lower.layer_id}」的上下层关系不一致`
        );
      }
    }
  }

  // 6. 从最底层沿 upper_layer 遍历：无环且覆盖全部层
  const visited = new Set<string>();
  let cursor: GradientLayerConfig | undefined = bottomLayers[0];
  while (cursor) {
    if (visited.has(cursor.layer_id)) {
      throw new Error(`[配置错误] 层级配置存在环：${cursor.layer_id}`);
    }
    visited.add(cursor.layer_id);
    if (cursor.upper_layer === null) break;
    const next = layers.find((l) => l.layer_id === cursor!.upper_layer);
    if (!next) {
      throw new Error(
        `[配置错误] 层级「${cursor.layer_id}」的 upper_layer 指向不存在的层级：${cursor.upper_layer}`
      );
    }
    cursor = next;
  }
  if (visited.size !== layers.length) {
    const unreachable = layers
      .filter((l) => !visited.has(l.layer_id))
      .map((l) => l.layer_id);
    throw new Error(
      `[配置错误] 存在无法从最底层到达的层级：${unreachable.join('、')}`
    );
  }

  // 7. 全局排序/去重开关一致性（当前实现取 layers[0]）
  const baseSort = JSON.stringify(layers[0]!.sort_priority);
  const baseDedup = layers[0]!.match_dedup_enable;
  for (const layer of layers) {
    if (JSON.stringify(layer.sort_priority) !== baseSort) {
      throw new Error(
        '[配置错误] 当前实现按统一 sort_priority 排序，所有层的 sort_priority 必须一致'
      );
    }
    if (layer.match_dedup_enable !== baseDedup) {
      throw new Error(
        '[配置错误] 当前实现按统一 match_dedup_enable 去重，所有层的 match_dedup_enable 必须一致'
      );
    }
  }
}