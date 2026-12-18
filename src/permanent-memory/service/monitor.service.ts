// 基础监控仪表服务
// 轻量化实现，统一聚合存储与操作核心指标，提供基线数据读取接口
import type { GradientMemoryService } from './gradient-memory.service.js';
import type { PermanentMemoryService } from './permanent-memory.service.js';

/** 单个梯度层的监控指标 */
export interface MonitorLayerMetrics {
  count: number;
  capacity: number;
  usage_ratio: number;
}

export interface MonitorMetrics {
  storage: {
    permanent_count: number;
    total_gradient_count: number;
    total_gradient_capacity: number;
    layers: Record<string, MonitorLayerMetrics>;
  };
  operation: {
    total_write_count: number;
    total_search_count: number;
    total_migrate_count: number;
  };
}

export class MonitorService {
  private gradientService: GradientMemoryService;
  private permanentService: PermanentMemoryService;

  // 操作类计数器
  private writeCount = 0;
  private searchCount = 0;
  private migrateCount = 0;

  constructor(gradientService: GradientMemoryService, permanentService: PermanentMemoryService) {
    this.gradientService = gradientService;
    this.permanentService = permanentService;
  }

  /** 记录一次写入操作 */
  recordWrite() {
    this.writeCount++;
  }

  /** 记录一次检索操作 */
  recordSearch() {
    this.searchCount++;
  }

  /** 记录一次迁移操作 */
  recordMigrate() {
    this.migrateCount++;
  }

  /**
   * 获取全量监控指标
   * 层级统计完全由配置驱动，不绑定具体层级数量与名称
   */
  getMetrics(): MonitorMetrics {
    const usage = this.gradientService.getUsage();
    const permanentList = this.permanentService.getAllEntities();

    const layers: Record<string, MonitorLayerMetrics> = {};
    for (const [layerId, layer] of Object.entries(usage.layers)) {
      layers[layerId] = {
        count: layer.count,
        capacity: layer.capacity,
        usage_ratio: layer.usage_ratio,
      };
    }

    return {
      storage: {
        permanent_count: permanentList.length,
        total_gradient_count: usage.total_count,
        total_gradient_capacity: usage.total_capacity,
        layers,
      },
      operation: {
        total_write_count: this.writeCount,
        total_search_count: this.searchCount,
        total_migrate_count: this.migrateCount,
      },
    };
  }

  /**
   * 输出格式化的控制台报表，用于快速查看状态
   */
  printReport(): void {
    const metrics = this.getMetrics();
    console.log('\n📊 记忆系统监控基线报表');
    console.log('--- 存储类 ---');
    console.log(`永久实体: ${metrics.storage.permanent_count} 条`);
    for (const [layerId, layer] of Object.entries(metrics.storage.layers)) {
      console.log(
        `${layerId} 层记忆: ${layer.count} 条 (容量 ${layer.capacity}，使用率 ${(layer.usage_ratio * 100).toFixed(1)}%)`
      );
    }
    console.log(
      `梯度记忆总计: ${metrics.storage.total_gradient_count} / ${metrics.storage.total_gradient_capacity} 条`
    );
    console.log('--- 操作类 ---');
    console.log(`累计写入: ${metrics.operation.total_write_count} 次`);
    console.log(`累计检索: ${metrics.operation.total_search_count} 次`);
    console.log(`累计迁移: ${metrics.operation.total_migrate_count} 次\n`);
  }
}
