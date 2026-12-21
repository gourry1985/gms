import type { VectorIndexAdapter, VectorSearchHit } from '../types/vector-search.types.js';
import type { GradientLayerItem, MatchQueryFeatures } from '../types/gradient-layer.types.js';

/**
 * 向量索引适配器的默认空实现（阶段3 前始终使用）
 * - isAvailable() 恒为 false
 * - index / remove 为空操作
 * - search 恒返回空数组
 * 不引入任何依赖，不影响现有召回路径。
 */
export class NoopVectorIndexAdapter implements VectorIndexAdapter {
  isAvailable(): boolean {
    return false;
  }

  async index(_item: GradientLayerItem, _layerId: string): Promise<void> {
    // no-op
  }

  async remove(_memoryId: string): Promise<void> {
    // no-op
  }

  async search(
    _features: MatchQueryFeatures,
    _options: { top_n: number; layer_ids?: string[] }
  ): Promise<VectorSearchHit[]> {
    return [];
  }
}
