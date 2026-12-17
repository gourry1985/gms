// [2026-12-10 AI 新增] Day11 任务二：基础监控仪表服务
// 轻量化实现，统一聚合存储与操作核心指标，提供基线数据读取接口
import type { GradientMemoryService } from './gradient-memory.service.js';
import type { PermanentMemoryService } from './permanent-memory.service.js';

export interface MonitorMetrics {
  storage: {
    permanent_count: number;
    l1_count: number;
    l2_count: number;
    total_gradient_count: number;
    l1_usage_rate: number;
    l2_usage_rate: number;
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
   * 阶段一验收基线数据统一从该接口读取
   */
  getMetrics(): MonitorMetrics {
    const usage = this.gradientService.getUsage();
    const permanentList = this.permanentService.getAllEntities();

    const l1 = usage.layers['l1'];
    const l2 = usage.layers['l2'];

    return {
      storage: {
        permanent_count: permanentList.length,
        l1_count: l1?.count ?? 0,
        l2_count: l2?.count ?? 0,
        total_gradient_count: usage.total_count,
        l1_usage_rate: l1?.usage_ratio ?? 0,
        l2_usage_rate: l2?.usage_ratio ?? 0,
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
    console.log(`L1记忆: ${metrics.storage.l1_count} 条 (使用率 ${(metrics.storage.l1_usage_rate * 100).toFixed(1)}%)`);
    console.log(`L2记忆: ${metrics.storage.l2_count} 条 (使用率 ${(metrics.storage.l2_usage_rate * 100).toFixed(1)}%)`);
    console.log(`梯度记忆总计: ${metrics.storage.total_gradient_count} 条`);
    console.log('--- 操作类 ---');
    console.log(`累计写入: ${metrics.operation.total_write_count} 次`);
    console.log(`累计检索: ${metrics.operation.total_search_count} 次`);
    console.log(`累计迁移: ${metrics.operation.total_migrate_count} 次\n`);
  }
}
