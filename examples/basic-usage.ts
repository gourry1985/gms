// 最小可运行示例：写入 → 检索 → 格式化记忆档案
// 运行方式：npx tsx examples/basic-usage.ts
import { GradientMemoryStore, GradientMemoryService } from '../src/index.js';

async function main() {
  // 1. 创建存储与服务（默认配置：L1/L2/L3 三层梯度）
  const store = new GradientMemoryStore();
  const service = new GradientMemoryService(store);

  // 2. 写入记忆（自动落到最底层/活跃入口层）
  const id1 = service.addMemory({
    content: '用户对海鲜类食物过敏，不能吃虾蟹',
    role: 'user',
    entity_tags: ['海鲜过敏', '饮食禁忌'],
    emotion_tags: ['neutral'],
  });

  const id2 = service.addMemory({
    content: '项目A计划下周三交付',
    role: 'user',
    entity_tags: ['项目A', '交付'],
    emotion_tags: ['neutral'],
  });

  console.log('已写入记忆:', { id1, id2 });

  // 3. 检索
  const result = service.search('海鲜过敏');
  console.log('检索命中数:', result.total);
  console.log(
    '命中内容:',
    result.items.map((i) => i.content)
  );

  // 4. 查看容量状态
  console.log('各层容量:', service.getUsage().layers);

  // 5. 格式化为带时间线的记忆档案，供外部 AI 使用
  const archive = service.formatMemoriesForPrompt(result.items);
  console.log('\n给外部 AI 的记忆档案:\n' + archive);
}

main().catch((err) => {
  console.error(err);
  throw err;
});
