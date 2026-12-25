/**
 * 自动写入补 tags 测试（v0.8.0 任务 2）
 *
 * 覆盖：
 * 1. 注入 tagExtractor，写入前调 extractWriteTags，写入条目的 entity/category/emotion tags 非空
 * 2. tagExtractor 抛错 → 写入照常成功，tags 为空数组
 * 3. 未注入 tagExtractor → extractWriteTags 返回空标签，不调模型，写入照常
 * 4. pre_tags 透传到 DialogTurn → addMemory（三类标签都落库）
 * 5. DialogWriter.writeSingle 单独调用时，category_tags/emotion_tags 透传（向后兼容：不传时为空）
 * 6. estimateWriteTags 空文本 → 不调 extractor
 */
import assert from 'node:assert/strict';
import { GradientMemoryStore } from '../../permanent-memory/store/gradient-memory.store.js';
import { GradientMemoryService } from '../../permanent-memory/service/gradient-memory.service.js';
import { PermanentMemoryStore } from '../../permanent-memory/store/permanent-memory.store.js';
import { PermanentMemoryService } from '../../permanent-memory/service/permanent-memory.service.js';
import { MemorySchedulerService } from '../../permanent-memory/service/memory-scheduler.service.js';
import { ConfidenceAdapterService } from '../../permanent-memory/service/confidence-adapter.service.js';
import { DialogWriterService } from '../../permanent-memory/service/dialog-writer.service.js';
import { DialogRetrieverService } from '../../permanent-memory/service/dialog-retriever.service.js';
import { AutoMemoryService } from '../service/auto-memory.service.js';
import { DEFAULT_AUTO_MEMORY_CONFIG } from '../config/auto-memory.default.js';
import type { AutoMemoryConfig, AutoMemoryTagExtractor } from '../types/auto-memory.types.js';

function buildEnv(opts?: {
  tagExtractor?: AutoMemoryTagExtractor;
  customConfig?: Partial<AutoMemoryConfig>;
}) {
  const gStore = new GradientMemoryStore();
  const pStore = new PermanentMemoryStore();
  const gService = new GradientMemoryService(gStore);
  const pService = new PermanentMemoryService(pStore);
  const scheduler = new MemorySchedulerService(pService, gService);
  const adapter = new ConfidenceAdapterService(gService);
  const writer = new DialogWriterService(gService);
  const retriever = new DialogRetrieverService(gService, scheduler, adapter);
  const config: AutoMemoryConfig = { ...DEFAULT_AUTO_MEMORY_CONFIG, ...opts?.customConfig };
  const logs: string[] = [];
  const deps: ConstructorParameters<typeof AutoMemoryService>[0] = {
    gradientService: gService,
    dialogWriter: writer,
    dialogRetriever: retriever,
    config,
    logger: (msg) => logs.push(msg),
    onWriteSuccess: () => {},
  };
  if (opts?.tagExtractor) deps.tagExtractor = opts.tagExtractor;
  const service = new AutoMemoryService(deps);
  return { service, gService, writer, logs };
}

const OK_EXTRACTOR: AutoMemoryTagExtractor = {
  async extractTags() {
    return {
      entity_tags: ['张三', '杭州', '羽毛球'],
      category_tags: ['个人信息', '偏好'],
      emotion_tags: ['positive'],
    };
  },
};

const THROW_EXTRACTOR: AutoMemoryTagExtractor = {
  async extractTags() {
    throw new Error('mock tag extractor failure');
  },
};

async function run(): Promise<void> {
  // ---------- 测试 1：正常补 tags ----------
  {
    const { service, gService } = buildEnv({ tagExtractor: OK_EXTRACTOR });
    const text = '我叫张三，住在杭州，喜欢打羽毛球';
    const tags = await service.extractWriteTags(text);
    assert.deepEqual(tags.entity_tags, ['张三', '杭州', '羽毛球']);
    assert.deepEqual(tags.category_tags, ['个人信息', '偏好']);
    assert.deepEqual(tags.emotion_tags, ['positive']);

    const res = service.processUserMessage({
      session_id: 's1',
      content: text,
      pre_tags: tags,
    });
    assert.equal(res.write.written, true, '应写入成功');
    const id = res.write.memory_id!;
    const item = gService.getMemoryById(id)!;
    assert.ok(item, '应能按 ID 取到新写入的条目');
    assert.deepEqual(item.entity_tags, ['张三', '杭州', '羽毛球'], 'entity_tags 应落库');
    assert.deepEqual(item.category_tags, ['个人信息', '偏好'], 'category_tags 应落库');
    assert.deepEqual(item.emotion_tags, ['positive'], 'emotion_tags 应落库');
    assert.ok(
      res.log_lines.some((l) => l.includes('tags=entity:3/category:2/emotion:1')),
      'write ok 日志应含 tags 数量'
    );
    console.log('✅ 标签测试1通过：自动写入前提取 tags，三类标签落库且日志含 tags 数量');
  }

  // ---------- 测试 2：extractor 抛错 → 写入照常成功、tags 空 ----------
  {
    const { service, gService } = buildEnv({ tagExtractor: THROW_EXTRACTOR });
    const tags = await service.extractWriteTags('我叫张三');
    assert.deepEqual(tags, { entity_tags: [], category_tags: [], emotion_tags: [] });
    const res = service.processUserMessage({
      session_id: 's1',
      content: '我叫张三',
      pre_tags: tags,
    });
    assert.equal(res.write.written, true, 'extractor 抛错不应阻塞写入');
    const item = gService.getMemoryById(res.write.memory_id!)!;
    // W18：LLM tagExtractor 失败/为空时，DialogWriter 用切词生成的粗标签补位（entity 加 kw: 前缀）
    assert.ok(item.entity_tags.length > 0, 'W18：空标签由粗标签补位（entity kw: 前缀）');
    assert.ok(
      item.entity_tags.every((t) => t.startsWith('kw:')),
      'entity_tags 为 kw: 前缀粗标签'
    );
    assert.ok(item.category_tags.length > 0, 'W18：空标签由粗标签补位（category_tags）');
    assert.deepEqual(item.emotion_tags, []);
    console.log('✅ 标签测试2通过：extractor 抛错降级空 tags，由粗标签补位，写入照常成功');
  }

  // ---------- 测试 3：未注入 tagExtractor → 返回空、不调模型 ----------
  {
    const { service } = buildEnv();
    const tags = await service.extractWriteTags('我叫张三');
    assert.deepEqual(tags, { entity_tags: [], category_tags: [], emotion_tags: [] });
    const res = service.processUserMessage({ session_id: 's1', content: '我叫张三' });
    assert.equal(res.write.written, true);
    console.log('✅ 标签测试3通过：未注入 tagExtractor 时返回空标签，写入照常');
  }

  // ---------- 测试 4：DialogWriter 直接调用透传 category_tags/emotion_tags ----------
  {
    const gStore = new GradientMemoryStore();
    const gService = new GradientMemoryService(gStore);
    const writer = new DialogWriterService(gService);
    const r = writer.writeSingle({
      content: '我喜欢周末去爬山',
      role: 'user',
      entity_tags: ['爬山'],
      category_tags: ['运动'],
      emotion_tags: ['positive'],
    });
    assert.equal(r.success, true);
    const item = gService.getMemoryById(r.memory_id!)!;
    assert.deepEqual(item.entity_tags, ['爬山']);
    assert.deepEqual(item.category_tags, ['运动']);
    assert.deepEqual(item.emotion_tags, ['positive']);

    // W18：不传 category_tags 时由切词粗标签补位；emotion_tags 仍为空数组
    const r2 = writer.writeSingle({ content: '我喜欢合租生活', role: 'user', entity_tags: [] });
    assert.equal(r2.success, true);
    const item2 = gService.getMemoryById(r2.memory_id!)!;
    assert.deepEqual(item2.category_tags, ['我喜', '喜欢', '欢合', '合租', '租生', '生活']);
    assert.ok(item2.entity_tags.every((t) => t.startsWith('kw:')));
    assert.deepEqual(item2.emotion_tags, []);
    console.log('✅ 标签测试4通过：DialogWriter 透传已给标签；缺省由 W18 粗标签补位');
  }

  // ---------- 测试 5：空文本不调用 extractor ----------
  {
    let called = 0;
    const spy: AutoMemoryTagExtractor = {
      async extractTags() {
        called++;
        return { entity_tags: ['x'], category_tags: [], emotion_tags: [] };
      },
    };
    const { service } = buildEnv({ tagExtractor: spy });
    const tags = await service.extractWriteTags('   ');
    assert.deepEqual(tags, { entity_tags: [], category_tags: [], emotion_tags: [] });
    assert.equal(called, 0, '空文本不应调用 tagExtractor');
    console.log('✅ 标签测试5通过：空文本不调用 tagExtractor');
  }

  console.log('\n🎉 自动写入补 tags 测试全部通过（5项）');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
