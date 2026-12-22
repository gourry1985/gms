# GMS — Gradient Memory System

类人梯度记忆系统：配置驱动的多层级记忆存储、压缩、迁移与检索，附带自动记忆写入/检索注入、短期上下文切片、跨域上下文编排、任务级过程记忆与文件级记忆治理。

优先适配 DSH（DeepSeek Shell），也可作为独立的 TypeScript 库嵌入其它 AI 应用。

> **灰度公测版（0.6.x）**：类人记忆第一次正式上线自用测试——默认自动写入、自动检索并注入记忆上下文；文件结构与公开契约已冻结，后续扩展只新增平级模块，不做已有目录搬家（2.0.0 除外）。

## 设计定位

### 记忆系统 = 无状态历史记录员

GMS 只记录**发生过什么**：谁在什么时候说了什么、有哪些实体和分类标签、权重如何变化。它不推断动机、不做因果归因、不自动"理解"用户，也不内置任何 LLM 依赖。

- 写入由显式调用或规则触发（自动记忆默认开启：触发词/排除词/24h 去重；可配置触发词）
- 检索是配置化的字面 + 标签三维打分，不依赖外部模型即可工作
- 提纯（purify）是压缩摘要，刚性规则为「只减不增」，不是再创作
- 迁移与淘汰是容量和权重策略，不代表对"记忆重要性"的最终裁决

### 冲突仲裁由外部 AI 负责

GMS 只做**证据整理**，不做**事实裁决**：

| 能力 | GMS 负责 | 外部 AI / 业务层负责 |
| --- | --- | --- |
| 记录 | 写入、截断、重复窗口、触发词过滤、自动写入 | 决定是否额外调用写入 |
| 压缩 | 提纯钩子注入、压缩比校验、摘要落层 | 实际执行 LLM 提纯 |
| 冲突 | 矛盾词启发式降权、相似合并、保真排序 | 真假判断、最终事实选择 |
| 回复 | 按时间线格式化记忆档案、自动检索并注入上下文 | 组织回复策略、决定采信哪条 |

GMS 不会替调用方回答"哪条记忆是对的"。冲突如何裁决、如何回复用户，由外部 AI 或上层业务决定。

## 特性

- **配置驱动多层级**：层级数量、容量、阈值、权重衰减、提纯规则全部在 `layers` 配置中定义，新增层级无需改代码
- **梯度迁移**：低权重先迁移，目标层按规则提纯，顶层超容自动淘汰；级联仅作用于梯度记忆 L1→L2→L3（同步 `migrateUp` 单步，异步 `triggerMigrationAsync` 级联）
- **三维度检索**：内容 / 实体 / 分类加权打分，支持扩展特征（核心词、同义词、关联实体）；内置小写缓存、dedup key 缓存与 TopK 选择
- **同源去重**：实体集合 + 内容指纹，同源只保留最高保真版本
- **永久 + 梯度双存储**：永久实体记忆与梯度记忆统一调度
- **技能记忆域**：支持 `general` / `skill` 双域独立存储与路由；按 `memory_id` 跨域自动查找操作
- **自动记忆（默认开启）**：`agent/pre-step` 中对 user 消息自动写入（沿用 DialogWriter 规则）并自动检索，命中则以 `<system-reminder><memory-context>` 注入到当前 user 消息之前；无命中不注入；全程有 `[gms][auto-memory]` 日志可观察
- **跨域记忆上下文编排**：`MemoryContextBuilder` 聚合永久基底 + 通用域 + 技能域召回，按需输出记忆档案
- **短期上下文切片**：自动切分对话为话题切片，只保存原文、不改写；按需生成受控上下文窗口；默认内存存储，可选按会话原子落盘；安全截断替换默认关闭
- **任务级过程记忆**：临时工作台，记录多步任务过程（输入/观察/思考/动作/结果），任务结束销毁；纯内存、不落盘、不进入长期技能记忆
- **语义增强（可选）**：`SemanticExtractor` 可选接入 DSH，默认关闭；开启后为写入补全标签、为检索生成扩展特征，模型不可用时自动降级并冷却
- **DSH 持久化闭环**：默认落盘到 `~/.dsh/gms-data`（可用 `GMS_DATA_DIR` 覆盖、`GMS_PERSIST=0/false/off` 关闭）；写入后 debounce 原子保存、退出 flush、加载失败的数据源禁用自动保存
- **文件级记忆治理**：导出 / 导入记忆包（可导入前备份）、清空记忆（需显式 `confirm: true`）
- **预留接口位（阶段3）**：向量召回 `VectorIndexAdapter`（默认 Noop，禁用）；人格/情感记忆在上下文 Prompt 预留【人格设定】段位
- **可观测**：容量快照、操作指标、审计日志（可选）
- **ESM + TypeScript**：完整类型导出，Node.js >= 22.6

## 安装

```bash
npm install @gourry1985/gms
```

首次发布前可用本地构建：`npm run build` 后通过相对路径引入 `lib/index.js`。

## 快速开始

```ts
import {
  GradientMemoryStore,
  GradientMemoryService,
} from '@gourry1985/gms';

// 1. 创建存储与服务（默认配置：L1/L2/L3 三层梯度）
const store = new GradientMemoryStore();
const service = new GradientMemoryService(store);

// 2. 写入一条记忆到最底层（活跃入口层）
const id = service.addMemory({
  content: '用户对海鲜类食物过敏，不能吃虾蟹',
  role: 'user',
  entity_tags: ['海鲜过敏', '饮食禁忌'],
  emotion_tags: ['neutral'],
});

// 3. 检索
const result = service.search('海鲜过敏');
console.log(result.total, result.items[0]?.content);

// 4. 查看各层容量
console.log(service.getUsage());

// 5. 容量达到阈值后向上一层迁移（可注入提纯钩子）
service.migrateUp();

// 6. 把检索结果格式化为带时间线的记忆档案，交给外部 AI
const archive = service.formatMemoriesForPrompt(result.items);
console.log(archive);
```

持久化用法：

```ts
const store = new GradientMemoryStore();
store.setFilePaths('./data/config.json', './data/memory.json');
await store.loadConfig(); // 不存在时自动生成默认配置
await store.loadData();   // 不存在时初始化为空
// ... 写入 / 检索
await store.saveData();
```

### 提纯钩子（压缩由外部提供）

`migrateUp` 支持注入 `purify` 钩子，模型调用由调用方负责，GMS 只负责把规则传进去并承接结果：

```ts
service.migrateUp({
  purify: (item, rules) => ({
    content: '核心事件：……；关键实体：……；情绪标签：neutral',
    weight: item.weight,
  }),
});
```

## 自动记忆（v0.6.0 主线，默认开启）

对单条 user 消息自动完成：**检索 → 注入 → 写入**（非 DSH 平台可直接用 `AutoMemoryService`）：

```ts
import {
  AutoMemoryService,
  DEFAULT_AUTO_MEMORY_CONFIG,
  DialogWriterService,
  DialogRetrieverService,
  GradientMemoryStore,
  GradientMemoryService,
  PermanentMemoryStore,
  PermanentMemoryService,
  MemorySchedulerService,
  ConfidenceAdapterService,
} from '@gourry1985/gms';

const gService = new GradientMemoryService(new GradientMemoryStore());
const pService = new PermanentMemoryService(new PermanentMemoryStore());
const scheduler = new MemorySchedulerService(pService, gService);
const confidenceAdapter = new ConfidenceAdapterService(gService);
const dialogWriter = new DialogWriterService(gService);
const dialogRetriever = new DialogRetrieverService(gService, scheduler, confidenceAdapter);

const autoMemory = new AutoMemoryService({
  gradientService: gService,
  dialogWriter,
  dialogRetriever,
  config: { ...DEFAULT_AUTO_MEMORY_CONFIG },
  logger: (msg) => console.debug(msg),
  onWriteSuccess: () => { /* 调度落盘 */ },
});

const res = autoMemory.processUserMessage({
  session_id: 'session_1',
  content: '项目A什么时候交付',
});
console.log(res.retrieve.inject_text); // <system-reminder><memory-context>…</memory-context></system-reminder>
console.log(res.write);                // { written, memory_id? }
```

说明：

- 先检索后写入，当前消息不会自己命中自己；
- 自动检索为直接检索（`force`，不依赖触发词），无命中不注入，不返回「未检索到」兜底，避免每轮噪声；
- 自动写入沿用 `DialogWriter` 规则（触发词 / 排除词 / 24h 去重）；`dialog_writer.trigger_keywords.fact` 已去掉单字 `是`、`在`，保留短语；可按需在配置里调整触发/排除词；
- 注入文本超过 `max_inject_chars`（默认 4000）时跳过注入；
- 注入消息与 `<system-reminder>` 会被护栏识别，后续切片记录与自动写入自动跳过；
- 日志统一前缀 `[gms][auto-memory]`：`retrieve:`、`write ok:` / `write skipped:`、`guard:`。

## 跨域记忆上下文

```ts
import {
  PermanentMemoryService,
  PermanentMemoryStore,
  MemoryContextBuilder,
} from '@gourry1985/gms';

const permanentService = new PermanentMemoryService(new PermanentMemoryStore());
const builder = new MemoryContextBuilder(permanentService, service);

// 单域路由（默认，向后兼容）
const single = builder.build({ query: '项目A交付' });

// 聚合通用域 + 技能域，永久基底始终在最前
const all = builder.build({ query: '项目A 部署', include_all_domains: true });
console.log(all.prompt);
```

## 任务级过程记忆（临时工作台）

```ts
import { TaskMemoryStore, TaskMemoryService } from '@gourry1985/gms';

const taskService = new TaskMemoryService(new TaskMemoryStore());

const { task_id } = taskService.startTask({ title: '部署服务' });
taskService.recordStep({
  task_id,
  step_type: 'action',
  content: '执行 npm run build',
});
console.log(taskService.getTaskContext(task_id));

// 任务结束即销毁，不落盘、不进入长期技能记忆
taskService.endTask(task_id, 'completed');
```

## 上下文切片（短期上下文窗口）

上下文切片是与长期记忆平行的独立模块，用于在长对话中保持单话题连贯、控制 token 成本，不写入记忆库，也不修改 DSH 的对话历史（默认只记录）。

```ts
import { ContextSliceStore, ContextSliceService } from '@gourry1985/gms';

// 默认纯内存；需要重启后可读时开启落盘
const sliceStore = new ContextSliceStore({
  persist_enabled: false,          // 默认关闭
  // persist_dir: './data/context-slices',
});
const sliceService = new ContextSliceService(sliceStore);

sliceService.recordMessage('session_1', {
  role: 'user',
  content: '项目A原定下周五交付',
  timestamp: Date.now(),
});

// 查看切片诊断快照（只读）
console.log(sliceService.getSessionSnapshot('session_1'));

// 生成受控上下文窗口
const window = sliceService.buildContextWindow('session_1');
```

### DSH 中的上下文切片

- 只读诊断工具 `inspect_context_slices`：查看当前会话切片与窗口结果。
- `agent/pre-step` 适配默认 `enable_replace: false`（只记录切片，不替换发给模型的消息）。
- 安全截断替换：显式开启（代码 `enable_replace: true` 或环境变量 `GMS_ENABLE_CONTEXT_REPLACE=1`）后，仅在无 tool 链且对话消息超出窗口字符预算时，原地截断 `decision.messages` 中的历史对话消息；否则安全跳过。

### 本地阅读切片文件

当 `persist_enabled: true` 时，每个会话保存为一个 JSON 文件到 `persist_dir`（默认 `./data/context-slices`）。可用脚本以人类可读格式查看：

```bash
npx tsx scripts/read-context-slices.ts
npx tsx scripts/read-context-slices.ts data/context-slices
npx tsx scripts/read-context-slices.ts --session agent_xxx
```

## 文件级记忆治理

```ts
import { MemoryGovernanceService } from '@gourry1985/gms';

const governance = new MemoryGovernanceService({
  gradientStore: gStore,
  skillStore: sStore,
  permanentStore: pStore,
  contextSliceStore: sliceStore,
});

// 导出记忆包（对象或文件，原子写）
const bundle = governance.exportMemoryBundle();
await governance.exportMemoryBundleToFile('./backups/gms-bundle.json');

// 从文件导入（可选导入前备份当前数据）
await governance.importMemoryBundleFromFile('./backups/gms-bundle.json', {
  backupFilePath: './backups/gms-before-import.json',
});

// 清空记忆：必须显式 confirm: true；默认清梯度/技能/上下文切片
// include_permanent: true 时清空永久实体与能力，保留身份设定与元认知规则
governance.clearMemoryData({ confirm: true });
```

## 示例

仓库自带五个可运行示例：

```bash
# 最小用法：写入 → 检索 → 容量 → 记忆档案
npx tsx examples/basic-usage.ts

# 端到端记忆生命周期：写入 → 迁移提纯 → 统一检索 → 置信度分级 → 修正 → 遗忘 → 无匹配兜底
npx tsx examples/full-lifecycle.ts

# 上下文切片：自动切分 → 延续/切换 → 窗口生成 → 诊断快照
npx tsx examples/context-slice-demo.ts

# 多域记忆闭环：通用域/技能域、跨域按 ID 操作、跨域上下文、导出/清空/导入
npx tsx examples/multi-domain-persistence.ts

# 任务级过程记忆：start → step → get → end → list，演示与长期记忆隔离
npx tsx examples/task-memory-demo.ts
```

五个示例均纯内存运行，不依赖本地模型或外部服务。

## 在 DSH 中使用

仓库自带 `cordis.patch.yml`，DSH 从构建产物 `lib/dsh-plugin.js` 加载插件：

```yaml
- insert:
    - id: gms
      name: './lib/dsh-plugin.js'
      config:
        greeting: 'GMS 梯度记忆系统已加载。'
        version: '0.6.0'
```

本地开发：`npm run build` 后重启 DSH。

### 注册的 11 个工具

- `search_memory`：按域路由检索记忆
- `add_memory`：写入新记忆（按域路由）
- `adjust_memory`：调整记忆（按 `memory_id` 自动在通用域与技能域查找）
- `boost_memory`：加固记忆（跨域按 ID）
- `forget_memory`：删除记忆（跨域按 ID）
- `inspect_context_slices`：只读诊断当前会话上下文切片
- `get_memory_context`：按需获取跨域记忆上下文 Prompt（永久基底 + 通用 + 技能）
- `dialog_write`：按对话写入规则判定并写入（触发词/排除词/去重窗口）
- `dialog_retrieve`：按对话检索规则判定并返回记忆上下文
- `get_memory_metrics`：只读监控快照（各层容量/使用率/操作计数；`total_write_count` / `total_search_count` 已接入 DSH 工具调用路径，`total_migrate_count` 当前 DSH 侧无迁移触发入口，为预留不计数）
- `task_memory`：任务级过程记忆（action: start / step / get / end / list）

> 自动记忆（写入 + 检索注入）在 `agent/pre-step` 中自动执行，不依赖 AI 调用上述工具。

### 数据持久化与环境变量

| 变量 | 作用 | 默认 |
| --- | --- | --- |
| `GMS_DATA_DIR` | 覆盖数据目录 | `~/.dsh/gms-data` |
| `GMS_PERSIST` | `0` / `false` / `off` 关闭持久化，回退纯内存 | 开启 |
| `GMS_AUTO_MEMORY` | `0` / `false` / `off` 关闭自动记忆总开关（同时关写入与检索注入） | 开启 |
| `GMS_AUTO_MEMORY_WRITE` | `0` / `false` / `off` 单独关闭自动写入 | 开启 |
| `GMS_AUTO_MEMORY_RETRIEVE` | `0` / `false` / `off` 单独关闭自动检索注入 | 开启 |
| `GMS_AUTO_MEMORY_MAX_INJECT_CHARS` | 注入文本字符上限 | `4000` |
| `GMS_ENABLE_CONTEXT_REPLACE` | `1` / `true` 开启上下文切片安全截断替换 | 关闭 |
| `GMS_SEMANTIC_EXTRACT` | `1` / `true` 开启语义提取增强（可选，本地模型） | 关闭 |
| `GMS_SEMANTIC_BASE_URL` | 覆盖语义模型服务地址 | `http://127.0.0.1:11434/v1` |
| `GMS_SEMANTIC_MODEL` | 覆盖语义模型名 | `qwen3.5:4b` |
| `GMS_SEMANTIC_TIMEOUT_MS` | 覆盖语义模型超时毫秒 | `6000` |

- 数据文件：`gradient-memory.config.json` / `gradient-memory.data.json`、`skill-memory.config.json` / `skill-memory.data.json`、`permanent-memory.json`、`context-slices/`（按会话一个文件）。
- 写入后 debounce 约 1s 原子保存；退出/重载时 flush；加载失败的数据源禁用自动保存并告警，避免空数据覆盖原文件。
- 自动记忆日志前缀 `[gms][auto-memory]`，可在 DSH 日志中观察写入与注入情况，非 DSH 平台也可通过传入的 `logger` 观察。
- 语义增强开启后若模型不可用，首次失败会进入 60s 冷却，期间直接走原字面/标签检索，不阻塞对话。

## 性能基线（v0.6.0）

饱和查询场景（10k 条记忆均含共同关键词）下，`scripts/bench-baseline.ts --sizes=1000,5000,10000`：

| 规模 | 写入 avg | 检索 avg（v0.5.0 → v0.6.0） | 保存 | 加载 |
| --- | --- | --- | --- | --- |
| 1,000 | 0.0117ms | 1.85ms → 0.71ms | 5.56ms / 405KB | 6.88ms |
| 5,000 | 0.0090ms | 9.09ms → 4.20ms | 10.12ms / 2.03MB | 17.02ms |
| 10,000 | 0.0078ms | 17.18ms → 7.07ms | 21.91ms / 4.06MB | 31.38ms |

- 优化手段：条目级小写内容/标签缓存 + dedup key 缓存 + 跨层内层跳过排序 + 空层快速跳过 + TopK 选择替代全排序；
- 检索耗时相对 0.5.0 降低约 54%~62%；以上为饱和查询极端场景，真实查询命中率下耗时更低；
- 写入、保存、加载保持线性且量级可接受；不引入外部依赖。

## 核心概念

- **梯度层（layer）**：由 `GradientLayerConfig` 描述，包含容量、迁移阈值、保真等级、权重衰减、提纯规则、排序优先级
- **保真等级（fidelity_level）**：数字越小保真越高；层级固有属性，不在单条记忆上重复存储
- **永久记忆**：`PermanentMemoryStore` 管理的核心实体，检索优先级高于梯度记忆
- **提纯**：向高层迁移时按目标层规则压缩，刚性原则为只减不增
- **自动记忆**：对 user 消息自动检索注入 + 自动写入；默认开启，可用环境变量或配置关闭/调参
- **上下文切片**：把连续对话按规则切成话题切片，只保存原文，用于生成受控上下文窗口；与长期记忆平行、互不耦合
- **任务级过程记忆**：单次任务的工作台，纯内存、任务结束销毁；与长期技能记忆隔离
- **记忆治理**：导出/导入/清空为文件级操作，不做单条记忆管理 UI

## 配置

默认配置位于 `src/permanent-memory/config/gradient-memory.default.ts`，通过 `DEFAULT_GRADIENT_CONFIG` 导出。上下文切片默认配置位于 `src/context-slice/context-slice.default.ts`，通过 `DEFAULT_CONTEXT_SLICE_CONFIG` 导出；自动记忆默认配置位于 `src/auto-memory/config/auto-memory.default.ts`。主要配置块：

- `layers`：层级数组（新增层级只改这里）
- `recall_top_n` / `min_relevance_score`：召回数量与最低相关度
- `weight`：初始权重公式、确认加固、三档调整值
- `conflict_detection`：矛盾词与重复相似度阈值
- `migration` / `merge_enhance`：迁移与异步合并增强
- `scheduler` / `dialog_writer` / `dialog_retriever`：调度与对话读写规则（自动记忆沿用这里的触发词/排除词/去重窗口；可按需调整）
- `confidence` / `correction`：话术与纠正意图配置
- `audit_log`：审计日志开关
- `vector_search`：向量召回预留配置（**阶段3 预留；默认 `enabled: false`，当前不生效、不参与检索**）
- 上下文切片：`max_slice_turns`、`max_slice_chars`、`max_active_slices`、`max_total_slices`、`slice_ttl_ms`、`time_gap_threshold_ms`、`switch_keywords`、`similarity_threshold`、`max_recall_slices`、`max_window_chars`、`persist_enabled`、`persist_dir`、`integration_mode`

## 顶层导出

`@gourry1985/gms` 当前导出：

- `GradientMemoryStore` / `GradientMemoryService` / `GradientLayerStore`
- `PermanentMemoryStore` / `PermanentMemoryService`
- `MemorySchedulerService` / `ConfidenceAdapterService` / `MemoryCorrectionService`
- `DialogWriterService` / `DialogRetrieverService` / `MonitorService` / `MemoryMetrics`
- `MemorySaveCoordinator` / `MemoryAuditLogger`
- `MemoryContextBuilder` / `MemoryGovernanceService`
- `TaskMemoryStore` / `TaskMemoryService`
- `AutoMemoryService` / `wrapMemoryContext` / `DEFAULT_AUTO_MEMORY_CONFIG` / `resolveAutoMemoryConfig`
- `ContextSliceStore` / `ContextSliceService` / `formatSessionTranscript` / `attachContextSliceToDsh`
- `SemanticExtractor` / `SemanticEnhancer` / `resolveSemanticExtractorConfig`
- `NoopVectorIndexAdapter`
- `DEFAULT_GRADIENT_CONFIG`、`DEFAULT_PERMANENT_MEMORY`、`DEFAULT_MODULE_CONFIG`、`DEFAULT_SKILL_CONFIG`、`DEFAULT_CONTEXT_SLICE_CONFIG`、`DEFAULT_TASK_MEMORY_CONFIG`、`DEFAULT_SEMANTIC_CONFIG`
- `DEFAULT_CONFIG_PATH`、`DEFAULT_DATA_PATH`
- 全部公开类型（`GradientLayerConfig`、`GradientLayerItem`、`GradientMemoryConfig`、`ContextSliceConfig`、`TaskMemoryConfig`、`AutoMemoryConfig` 等）

## 仓库结构（v0.6.0 冻结）

```text
examples/
  basic-usage.ts                # 最小可运行示例
  full-lifecycle.ts             # 端到端生命周期示例
  context-slice-demo.ts         # 上下文切片示例
  multi-domain-persistence.ts   # 多域闭环与治理示例
  task-memory-demo.ts           # 任务级过程记忆示例
scripts/
  read-context-slices.ts        # 上下文切片文件可读渲染工具
  bench-baseline.ts             # 性能/容量基线测量脚本
src/
  dsh-plugin.ts                 # DSH 插件入口
  index.ts                      # 库入口
  permanent-memory/             # 长期记忆：梯度/永久/技能域、检索、迁移、治理、上下文编排
  context-slice/                # 短期上下文切片
  task-memory/                  # 任务级过程记忆（独立模块）
  auto-memory/                  # 自动记忆编排（写入 + 检索注入）
  utils/                        # 语义提取等通用工具
  extensions/                   # 扩展占位（小闹钟，阶段3）
```

冻结承诺：0.6.0 之后只允许新增平级模块目录或模块内文件，不迁移/改名已有顶层目录与公开导出（2.0.0 除外）。

## 开发

```bash
npm install
npm run build       # 清理 lib 后编译（tsconfig.build.json，排除测试）
npm run typecheck   # 全量类型检查
npm test            # 运行测试
```

## 许可证

MIT