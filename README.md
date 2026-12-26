# GMS — Gradient Memory System

**DfF（Design-for-Forgetting，为遗忘而设计）的一个参考实现。**

它保证不会记错重要的事，也保证不会假装记得不重要的事。三条机制支撑这条约束：**容量有硬上限**（成本可证明）、**提纯只减不增**（不主动编造）、**记忆模糊时使用固定话术承认**（不冒充事实）；冲突不由本系统裁决，交由上层 AI。

**验证方式**：不使用英文基准分数作为主要依据，改用三项评测——成本–诚实三角、中文召回、遗忘可验证清单。数据集与脚本位于 `bench/`，验收条款见 `SPEC.md`。数据集 v1.0 已完成 30 段对话 / 240 道题并通过校验器；验收条款仍在草稿阶段（`v1.0-draft.3`）。成本–诚实三角已完成两个外部系统（Mem0 2.2.1、MindForge 6.9.26）在 240 题上的三档注入预算跑批，参考实现自身的分数仅完成首轮小样本，其余三份证据尚未开始。

优先适配 DSH（DeepSeek Shell），也可作为独立的 TypeScript 库嵌入其它 AI 应用。

> 版本标识：对外发布版 `0.8.1`｜代码最新 `0.8.2`（代码完成于 `7d8693d`，未发布、未打 tag）｜实验基线 tag `spec-ref-v0`（= `7d8693d`，为该分支上最后一个改动 `src/` 的提交）。三者含义不同：版本号与 tag 同步更新，`package.json` 的 `0.8.1` 表示最近一次发布，不表示代码状态。引用基线时使用 commit hash；`7d8693d` 之后的提交只涉及 `SPEC.md`、`bench/`、`README.md` 与 `.gitignore`，不改动 `src/`。

---

## 非目标

1. **不做大规模**：定位为单用户、数千条以内；超过该量级建议更换方案。
2. **不做多宿主**：仅适配 DSH，其他宿主通过 MCP 薄适配层接入。
3. **不做多模态**：图片 / 语音 / 视频不进入记忆体系。
4. **不做知识图谱**：使用标签与实体近似，不引入图数据库。
5. **不以英文基准为主要指标**：LoCoMo / LongMemEval 均为英文数据集，不覆盖中文场景，分数不反映中文使用体验。
6. **不做记忆条目管理界面**：治理通过对话完成，不提供单条管理 UI。

---

> **过渡说明**：以下正文仍为 v0.8.1 时期的工程说明（含旧表述），全文将在对外发布前统一改写为新定位；当前阶段以首屏定位为准。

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

### 模块分工

- `permanent-memory` 主体：**事件记忆与梯度迁移**（L1→L2→L3 衰减/迁移/提纯、事件/约定等）。
- **不可遗忘的锚点**由独立模块承担：人格/情感记忆（`src/persona/`）、技能记忆域等。
- `PermanentMemoryService.identity_config` 保留兼容；新人设优先使用 `persona` 模块，二者可共存。

## 特性

- **配置驱动多层级**：层级数量、容量、阈值、权重衰减、提纯规则全部在 `layers` 配置中定义，新增层级无需改代码
- **梯度迁移**：低权重先迁移，目标层按规则提纯，顶层超容自动淘汰；级联仅作用于梯度记忆 L1→L2→L3（同步 `migrateUp` 单步，异步 `triggerMigrationAsync` 级联）
- **三维度检索**：内容 / 实体 / 分类加权打分，支持扩展特征（核心词、同义词、关联实体）；内置小写缓存、dedup key 缓存与 TopK 选择
- **同源去重**：实体集合 + 内容指纹，同源只保留最高保真版本
- **永久 + 梯度双存储**：永久实体记忆与梯度记忆统一调度
- **技能记忆域**：支持 `general` / `skill` 双域独立存储与路由；按 `memory_id` 跨域自动查找操作
- **人格/情感记忆（v0.7.0）**：独立模块 `src/persona/`，多套 profile 并存、显式切换 active、独立持久化 `persona.json`；在上下文 Prompt 中以【人格设定】段输出（受 `max_persona_chars` 限制）
- **自动记忆（默认开启）**：`agent/pre-step` 中对 user 消息自动写入（沿用 DialogWriter 规则）并自动检索，命中则以 `<system-reminder><memory-context>` 注入到当前 user 消息之前；无命中不注入；可选附带人格段（`GMS_PERSONA_AUTO_INJECT=1`，默认关闭）
- **跨域记忆上下文编排**：`MemoryContextBuilder` 聚合永久基底 + 人格设定（如有）+ 通用域 + 技能域召回，按需输出记忆档案
- **短期上下文切片**：自动切分对话为话题切片，只保存原文、不改写；按需生成受控上下文窗口；默认内存存储，可选按会话原子落盘；安全截断替换默认关闭
- **任务级过程记忆**：临时工作台，记录多步任务过程（输入/观察/思考/动作/结果），任务结束销毁；纯内存、不落盘、不进入长期技能记忆
- **语义增强（可选）**：`SemanticExtractor` 可选接入 DSH，默认关闭；开启后为写入补全标签、为检索生成扩展特征，模型不可用时自动降级并冷却
- **LLM 参与类人记忆（v0.8.0，DSH 层默认开启）**：写入前 `judgeMemoryValue` 判定信息量；迁移时 `purifyMemory` 摘要提纯（校验失败降级原文）；检索前 `expandQuery` 生成语义特征；自动写入前 `extractTags` 补全标签；模型不可用自动降级并冷却；`GMS_LLM_MEMORY=0` 可整体关闭
- **本地模型启动引导（v0.8.0）**：`ensureLocalModel` 在本地回环 + LLM 开启时自动探测/拉起本机 Ollama；已运行不拉起；失败仅 warn 不阻塞启动
- **DSH 持久化闭环**：默认落盘到 `~/.dsh/gms-data`（可用 `GMS_DATA_DIR` 覆盖、`GMS_PERSIST=0/false/off` 关闭）；写入后 debounce 原子保存、退出 flush、加载失败的数据源禁用自动保存
- **文件级记忆治理**：导出 / 导入记忆包（可导入前备份）、清空记忆（需显式 `confirm: true`）
- **预留接口位（后续）**：向量召回 `VectorIndexAdapter`（默认 Noop，禁用）
- **可观测**：容量快照、操作指标、审计日志（可选）
- **ESM + TypeScript**：完整类型导出，Node.js >= 22.6

## 安装

本包**尚未发布到 npm**（`npm install @gourry1985/gms` 会返回 404）。当前使用方式为源码构建：

```bash
git clone https://github.com/gourry1985/gms.git
cd gms && npm install && npm run build
# 之后通过相对路径引入 lib/index.js
```

npm 首发计划在规范与证据发布窗口（W10–W13）一并完成。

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
> 说明：`GradientMemoryStore` 未调用 `setFilePaths` 时的默认路径为 `DEFAULT_CONFIG_PATH` / `DEFAULT_DATA_PATH`（`./data/gradient-memory.config.json` / `./data/gradient-memory.data.json`）；DSH 场景下插件会通过 `resolveDataDir()` 覆盖为 `~/.dsh/gms-data`（见下方「数据持久化与环境变量」）。**作为库嵌入其他应用时，建议显式 `setFilePaths` 到自己的数据目录，避免写进当前工作目录的 `data/`。**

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

## 人格/情感记忆（v0.7.0）

独立模块，不参与记忆评分与衰减；多套 profile 并存，显式切换 active；不按"工作/陪伴模式"硬编码。

```ts
import {
  PersonaStore,
  PersonaService,
  MemoryContextBuilder,
} from '@gourry1985/gms';

const personaService = new PersonaService(new PersonaStore());

const p = personaService.setPersona({
  name: '工程助手',
  role: '技术协作',
  traits: ['严谨', '简洁'],
  speech_style: '少寒暄，先给结论',
  opinion_style: '观点明确，附理由与风险',
  boundaries: ['不编造事实'],
});

personaService.switchPersona(p.persona_id);

// 接入上下文编排（可选第三参数）；有 active persona 时输出【人格设定】段
const builder = new MemoryContextBuilder(permanentService, gradientService, personaService);
const res = builder.build({ query: '项目A什么时候交付' });
console.log(res.prompt);
```

- 持久化：独立文件 `<dataDir>/persona.json`，跟随 `GMS_PERSIST`；原子写 + 加载清洗；加载失败禁用其自动保存。
- 渲染预算：`max_persona_chars`（默认 1200），超限按 边界→观点→表达→特质→名称 顺序裁剪。
- 自动注入：默认**不**在自动记忆注入中附带人格段；`GMS_PERSONA_AUTO_INJECT=1/true` 开启后，人格段放在 `<system-reminder>` 内、`<memory-context>` 之前；若带人格超过 `max_inject_chars` 则回退为不带人格的注入文本。
- 模块关闭：`GMS_PERSONA=0/false/off`。

## 自动记忆（默认开启）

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
console.log(res.retrieve.inject_text);
console.log(res.write);
```

说明：

- 先检索后写入，当前消息不会自己命中自己；
- 自动检索为直接检索（`force`，不依赖触发词），无命中不注入；
- 自动写入沿用 `DialogWriter` 规则；`dialog_writer.trigger_keywords.fact` 已去掉单字 `是`、`在`；
- 注入文本超过 `max_inject_chars`（默认 4000）时跳过注入；
- 注入消息与 `<system-reminder>` 被护栏识别，后续切片记录与自动写入自动跳过；
- 日志前缀 `[gms][auto-memory]`。

### LLM 增强（v0.8.0，可选；DSH 层默认开启）

- **写入判定**：`AutoMemoryService.judgeWriteValue(text)` 调 `SemanticExtractor.judgeMemoryValue`；`keep=false` 时跳过写入（`reason=llm_filtered`）；模型失败/超时降级 `keep=true` 并冷却 60s
- **迁移提纯**：通过 `GradientMemoryService.setDefaultPurifyHook` 注入异步 `purify` 钩子；自动迁移 `triggerMigrationAsync` 走 async 路径 await 提纯；校验失败降级原文搬运 + 权重衰减；同步 `migrateUp()` 遇 async hook 警告并降级原文
- **检索扩展**：`AutoMemoryService.expandQueryForRetrieval(text)` 调 `SemanticExtractor.expandQuery` 生成 `MatchQueryFeatures`；透传给 `DialogRetrieverService.getContext({ force: true, features })` → `MemorySchedulerService.search(query, top_n, features)` → `gradientService.search`
- **标签补全**：自动写入前调 `SemanticExtractor.extractTags` 补全 entity/category/emotion tags；失败降级空数组不阻塞写入
- **超时重试**：`SemanticExtractor` 请求层首次超时/连接失败后自动重试一次（重试超时 ×3）；仅可重试错误重试
- **LLM 判定收口（v0.8.1）**：三段式 —— LLM 判 `keep=false` → `llm_filtered`（不走规则）；LLM **有效**判 `keep=true` → 绕过 `trigger_keywords`（保留 `exclude_keywords` 与 24h 去重）；LLM 不可用/降级/未开启 → 回退原完整规则。降级后的 `keep=true` 不绕过触发词。过滤原因细化：`trigger_filtered`（未命中触发词）/ `exclude_filtered`（命中排除词）/ `llm_filtered`（LLM 判否）。
- **外部 API（v0.8.1）**：`SemanticExtractorConfig` 增加可选 `api_key`（有值时请求头 `Authorization: Bearer <key>`）与 `extra_headers`；环境变量 `GMS_SEMANTIC_API_KEY` 可提供 key；无 key 时行为与本地 Ollama 完全一致。
- **提纯校验放宽（v0.8.1）**：`purifyMemory` 对模型输出放宽压缩比上限到 1.0（仅此层），保留最低压缩比、事实/新增内容校验；丢事实仍降级原文搬运。
- **LLM 可观测（v0.8.1）**：`getMetrics().operations` 新增可选 `llm_calls` / `llm_fallbacks` 及按类别的 `llm_write_judge_*` / `llm_migrate_purify_*` / `llm_search_expand_*`；`get_memory_metrics` 另输出 `auto_memory_stats`（今日写入/LLM 过滤/规则过滤，内存统计跨天归零）与 `service_metrics`（`service.getMetrics()`，v0.8.2 补）。
- **上下文切片优化（v0.8.2）**：`ContextSliceService.setSemanticFeatureProvider(provider)` 可选注入语义扩展（`semantic_features_enabled` 默认 false；DSH 侧复用 `GMS_LLM_MEMORY`）；`buildContextWindowAsync` 把 `expandQuery` 的 core_keywords/synonyms/related_entities 并入 query 指纹，失败降级字面。`merge_similar_slices`（默认 false）开启后，闭合切片指纹 jaccard ≥ 0.8 且时间差 ≤ `time_gap_threshold_ms` 时合并为逻辑窗口块（不删存储；`stats.merged_slice_ids` 记录原 id）。
- **本地模型引导**：`ensureLocalModel({ base_url, enabled, ... })`；只认回环（`127.0.0.1` / `localhost` / `::1` / `0.0.0.0`）；6 个状态枚举
- 开关：`GMS_LLM_MEMORY`（总）、`GMS_LLM_WRITE_JUDGE`、`GMS_LLM_MIGRATE_PURIFY`、`GMS_LLM_SEARCH_EXPAND`（子开关）、`GMS_LOCAL_MODEL_BOOTSTRAP`、`GMS_OLLAMA_EXECUTABLE`；**核心库默认关闭，DSH 层默认开启**

## 跨域记忆上下文

```ts
const builder = new MemoryContextBuilder(permanentService, service, personaService);

// 单域路由（默认，向后兼容）
const single = builder.build({ query: '项目A交付' });

// 聚合通用域 + 技能域，永久基底与人格设定在最前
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

```ts
import { ContextSliceStore, ContextSliceService } from '@gourry1985/gms';

const sliceStore = new ContextSliceStore({
  persist_enabled: false,
  // persist_dir: './data/context-slices',
});
const sliceService = new ContextSliceService(sliceStore);

sliceService.recordMessage('session_1', {
  role: 'user',
  content: '项目A原定下周五交付',
  timestamp: Date.now(),
});

console.log(sliceService.getSessionSnapshot('session_1'));
const window = sliceService.buildContextWindow('session_1');
```

### DSH 中的上下文切片

- 只读诊断工具 `inspect_context_slices`。
- `agent/pre-step` 适配默认 `enable_replace: false`（只记录切片，不替换发给模型的消息）。
- 安全截断替换：显式开启（`enable_replace: true` 或 `GMS_ENABLE_CONTEXT_REPLACE=1`）后，仅在无 tool 链且对话超窗口字符预算时，原地截断 `decision.messages` 中的历史对话消息；否则安全跳过。**这是超预算时的保护性截断，不是常规路径**——对话消息未超窗口字符预算时（大多数短会话）会安全跳过不替换。

### 本地阅读切片文件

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

const bundle = governance.exportMemoryBundle();
await governance.exportMemoryBundleToFile('./backups/gms-bundle.json');
await governance.importMemoryBundleFromFile('./backups/gms-bundle.json', {
  backupFilePath: './backups/gms-before-import.json',
});
governance.clearMemoryData({ confirm: true });
```

## 示例

仓库自带六个可运行示例：

```bash
# 最小用法：写入 → 检索 → 容量 → 记忆档案
npx tsx examples/basic-usage.ts

# 端到端记忆生命周期：写入 → 迁移提纯 → 统一检索 → 置信度分级 → 修正 → 遗忘 → 无匹配兜底
npx tsx examples/full-lifecycle.ts

# 上下文切片：自动切分 → 延续/切换 → 窗口生成 → 诊断快照
npx tsx examples/context-slice-demo.ts

# 多域记忆闭环：通用域/技能域、跨域按 ID 操作、跨域上下文、导出/清空/导入
npx tsx examples/multi-domain-persistence.ts

# 任务级过程记忆：start → step → get → end → list
npx tsx examples/task-memory-demo.ts

# 人格/情感记忆：多 profile、切换、Prompt 段渲染
npx tsx examples/persona-demo.ts

# LLM 参与类人记忆：写入判定 → 迁移提纯 → 检索扩展 → 本地模型引导
npx tsx examples/llm-memory-demo.ts
```

七个示例均纯内存运行，不依赖本地模型或外部服务。

## 在 DSH 中使用

仓库自带 `cordis.patch.yml`，DSH 从构建产物 `lib/dsh-plugin.js` 加载插件：

```yaml
- insert:
    - id: gms
      name: './lib/dsh-plugin.js'
      config:
        greeting: 'GMS 梯度记忆系统已加载。'
        version: '0.8.1'
```

本地开发：`npm run build` 后重启 DSH。

### 注册的 12 个工具

- `search_memory`：按域路由检索记忆
- `add_memory`：写入新记忆（按域路由）
- `adjust_memory`：调整记忆（按 `memory_id` 自动在通用域与技能域查找）
- `boost_memory`：加固记忆（跨域按 ID）
- `forget_memory`：删除记忆（跨域按 ID）
- `inspect_context_slices`：只读诊断当前会话上下文切片
- `get_memory_context`：按需获取跨域记忆上下文 Prompt（永久基底 + 人格设定（如有）+ 通用 + 技能）
- `dialog_write`：按对话写入规则判定并写入
- `dialog_retrieve`：按对话检索规则判定并返回记忆上下文
- `get_memory_metrics`：只读监控快照（各层容量/使用率/操作计数）。`total_write_count` 含 DSH 工具调用路径（`add_memory` / `adjust_memory` / `boost_memory` / `forget_memory` / `dialog_write`）+ 自动记忆 `onWriteSuccess`（v0.7.0 6-1 补）；`total_search_count` 含 `search_memory` / `get_memory_context` / `dialog_retrieve`；`total_migrate_count` 为 `triggerMigrationAsync()` 入口调用次数（`enable_auto_trigger=true` 下每次 `addMemory` 都可能计入，锁占用时走 `migrate_skipped`），实际迁移数看 `getMetrics().operations.migrate_migrated_count` / `usage`
- `task_memory`：任务级过程记忆（action: start / step / get / end / list）
- `persona`：人格/情感记忆（action: get / set / switch / list / remove / disable）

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
| `GMS_PERSONA` | `0` / `false` / `off` 关闭人格/情感记忆模块 | 开启 |
| `GMS_PERSONA_AUTO_INJECT` | `1` / `true` 在自动记忆注入中附带人格段 | 关闭 |
| `GMS_ENABLE_CONTEXT_REPLACE` | `1` / `true` 开启上下文切片安全截断替换 | 关闭 |
| `GMS_SEMANTIC_EXTRACT` | `1` / `true` 开启语义提取增强（可选，本地模型） | 关闭 |
| `GMS_SEMANTIC_BASE_URL` | 覆盖语义模型服务地址 | `http://127.0.0.1:11434/v1` |
| `GMS_SEMANTIC_MODEL` | 覆盖语义模型名 | `qwen3.5:4b` |
| `GMS_SEMANTIC_TIMEOUT_MS` | 覆盖语义模型超时毫秒 | `6000` |
| `GMS_SEMANTIC_API_KEY` | 外部 LLM API 密钥（有值时请求头加 `Authorization: Bearer`；本地 Ollama 无需设置） | 无 |
| `GMS_LOCAL_MODEL_BOOTSTRAP` | `0` / `false` / `off` 关闭本地模型启动引导；不设时跟随 `GMS_LLM_MEMORY`（DSH 层 LLM 记忆增强开启时自动生效） | 跟随 LLM 增强 |
| `GMS_OLLAMA_EXECUTABLE` | 覆盖本地模型引导使用的 Ollama 可执行文件路径 | `ollama` |
| `GMS_LLM_MEMORY` | `0` / `false` / `off` 关闭 LLM 记忆增强总开关（同时关写入判定/迁移提纯/检索扩展/自动写入标签） | DSH 层开启 |
| `GMS_LLM_WRITE_JUDGE` | `0` / `false` / `off` 单独关闭写入前 LLM 判定 | 开启 |
| `GMS_LLM_MIGRATE_PURIFY` | `0` / `false` / `off` 单独关闭迁移时 LLM 提纯 | 开启 |
| `GMS_LLM_SEARCH_EXPAND` | `0` / `false` / `off` 单独关闭检索前语义扩展 + 自动写入标签补全 | 开启 |


- 数据文件：`gradient-memory.config.json` / `gradient-memory.data.json`、`skill-memory.config.json` / `skill-memory.data.json`、`permanent-memory.json`、`persona.json`、`context-slices/`（按会话一个文件）。
- 写入后 debounce 约 1s 原子保存；退出/重载时 flush；加载失败的数据源禁用自动保存并告警，避免空数据覆盖原文件。
- 自动记忆日志前缀 `[gms][auto-memory]`；语义增强开启后模型不可用会进入 60s 冷却。

## 性能基线（v0.6.0）

饱和查询场景（10k 条记忆均含共同关键词）下，`scripts/bench-baseline.ts --sizes=1000,5000,10000`：

| 规模 | 写入 avg | 检索 avg（v0.5.0 → v0.6.0） | 保存 | 加载 |
| --- | --- | --- | --- | --- |
| 1,000 | 0.0117ms | 1.85ms → 0.71ms | 5.56ms / 405KB | 6.88ms |
| 5,000 | 0.0090ms | 9.09ms → 4.20ms | 10.12ms / 2.03MB | 17.02ms |
| 10,000 | 0.0078ms | 17.18ms → 7.07ms | 21.91ms / 4.06MB | 31.38ms |

- 优化手段：条目级小写内容/标签缓存 + dedup key 缓存 + 跨层内层跳过排序 + 空层快速跳过 + TopK 选择替代全排序；
- 写入、保存、加载保持线性且量级可接受；不引入外部依赖。

## 核心概念

- **梯度层（layer）**：由 `GradientLayerConfig` 描述，包含容量、迁移阈值、保真等级、权重衰减、提纯规则、排序优先级
- **保真等级（fidelity_level）**：数字越小保真越高；层级固有属性，不在单条记忆上重复存储
- **永久记忆**：`PermanentMemoryStore` 管理的核心实体，检索优先级高于梯度记忆
- **人格/情感记忆**：独立模块 `src/persona/`，用户显式配置与切换；不参与记忆评分与衰减
- **提纯**：向高层迁移时按目标层规则压缩，刚性原则为只减不增
- **自动记忆**：对 user 消息自动检索注入 + 自动写入；默认开启，可用环境变量或配置关闭/调参
- **上下文切片**：把连续对话按规则切成话题切片，只保存原文，用于生成受控上下文窗口；与长期记忆平行、互不耦合
- **任务级过程记忆**：单次任务的工作台，纯内存、任务结束销毁；与长期技能记忆隔离
- **记忆治理**：导出/导入/清空为文件级操作，不做单条记忆管理 UI

## 配置

默认配置位于 `src/permanent-memory/config/gradient-memory.default.ts`，通过 `DEFAULT_GRADIENT_CONFIG` 导出。上下文切片默认配置位于 `src/context-slice/context-slice.default.ts`；自动记忆默认配置位于 `src/auto-memory/config/auto-memory.default.ts`；人格默认配置位于 `src/persona/config/persona.default.ts`。主要配置块：

- `layers`：层级数组（新增层级只改这里）
- `recall_top_n` / `min_relevance_score`：召回数量与最低相关度
- `weight`：初始权重公式、确认加固、三档调整值
- `conflict_detection`：矛盾词与重复相似度阈值
- `migration` / `merge_enhance`：迁移与异步合并增强
- `scheduler` / `dialog_writer` / `dialog_retriever`：调度与对话读写规则
- `confidence` / `correction`：话术与纠正意图配置
- `audit_log`：审计日志开关
- `vector_search`：**阶段3 预留；默认 `enabled: false`，当前不生效、不参与检索**
- 上下文切片：`max_slice_turns`、`max_slice_chars`、`max_active_slices`、`max_total_slices`、`slice_ttl_ms`、`time_gap_threshold_ms`、`switch_keywords`、`similarity_threshold`、`max_recall_slices`、`max_window_chars`、`persist_enabled`、`persist_dir`、`integration_mode`；可选（v0.8.2，默认关闭）：`semantic_features_enabled`（语义特征注入，DSH 侧复用 `GMS_LLM_MEMORY`）、`merge_similar_slices`、`merge_similarity_threshold`（默认 0.8）、`merge_time_gap_ms`（默认取 `time_gap_threshold_ms`）
- 人格：`enabled`、`max_persona_chars`、`auto_inject`、`persist_enabled`、`persist_dir`

## 顶层导出

`@gourry1985/gms` 当前导出：

- `ensureLocalModel`（v0.8.0）/ `resolveLlmMemoryConfig`（v0.8.0）/ `SemanticExtractor.judgeMemoryValue` / `purifyMemory` / `expandQuery`
- `GradientMemoryStore` / `GradientMemoryService` / `GradientLayerStore`
- `PermanentMemoryStore` / `PermanentMemoryService`
- `MemorySchedulerService` / `ConfidenceAdapterService` / `MemoryCorrectionService`
- `DialogWriterService` / `DialogRetrieverService` / `MonitorService` / `MemoryMetrics`
- `MemorySaveCoordinator` / `MemoryAuditLogger`
- `MemoryContextBuilder` / `MemoryGovernanceService`
- `TaskMemoryStore` / `TaskMemoryService`
- `AutoMemoryService` / `wrapMemoryContext` / `DEFAULT_AUTO_MEMORY_CONFIG` / `resolveAutoMemoryConfig`
- `PersonaStore` / `PersonaService` / `DEFAULT_PERSONA_CONFIG` / `resolvePersonaEnvConfig`
- `ContextSliceStore` / `ContextSliceService` / `formatSessionTranscript` / `attachContextSliceToDsh`
- `SemanticExtractor` / `SemanticEnhancer` / `resolveSemanticExtractorConfig`
- `NoopVectorIndexAdapter`
- `DEFAULT_GRADIENT_CONFIG`、`DEFAULT_PERMANENT_MEMORY`、`DEFAULT_MODULE_CONFIG`、`DEFAULT_SKILL_CONFIG`、`DEFAULT_CONTEXT_SLICE_CONFIG`、`DEFAULT_TASK_MEMORY_CONFIG`、`DEFAULT_SEMANTIC_CONFIG`
- `DEFAULT_CONFIG_PATH`、`DEFAULT_DATA_PATH`
- 全部公开类型（含 `PersonaConfig`、`PersonaProfile`、`PersonaContext`、`AutoMemoryConfig`、`ContextSliceConfig`、`TaskMemoryConfig` 等）

## 仓库结构（结构冻结）

```text
examples/
  basic-usage.ts                # 最小可运行示例
  full-lifecycle.ts             # 端到端生命周期示例
  context-slice-demo.ts         # 上下文切片示例
  multi-domain-persistence.ts   # 多域闭环与治理示例
  task-memory-demo.ts           # 任务级过程记忆示例
  persona-demo.ts               # 人格/情感记忆示例
scripts/
  read-context-slices.ts        # 上下文切片文件可读渲染工具
  bench-baseline.ts             # 性能/容量基线测量脚本
src/
  dsh-plugin.ts                 # DSH 插件入口
  index.ts                      # 库入口
  permanent-memory/             # 长期记忆：事件记忆与梯度迁移、检索、治理、上下文编排
  context-slice/                # 短期上下文切片
  task-memory/                  # 任务级过程记忆（独立模块）
  auto-memory/                  # 自动记忆编排（写入 + 检索注入）
  persona/                      # 人格/情感记忆（独立模块）
  utils/                        # 语义提取等通用工具
  extensions/                   # 扩展占位（小闹钟，后续）
```

冻结承诺：已有目录、公开导出、配置 schema、已有 DSH 工具不改名、不删除、不改语义；后续扩展只新增平级模块目录或模块内文件（2.0.0 除外）。

## 开发

```bash
npm install
npm run build       # 清理 lib 后编译（tsconfig.build.json，排除测试）
npm run typecheck   # 全量类型检查
npm test            # 运行测试
```

## 许可证

MIT