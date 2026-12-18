# GMS — Gradient Memory System

类人梯度记忆系统：配置驱动的多层级记忆存储、压缩、迁移与检索。

优先适配 DSH（DeepSeek Shell），也可作为独立的 TypeScript 库嵌入其它 AI 应用。

> **早期预览版（0.2.x）**：核心功能可用，目录结构与 API 仍可能调整。

## 设计定位

### 记忆系统 = 无状态历史记录员

GMS 只记录**发生过什么**：谁在什么时候说了什么、有哪些实体和分类标签、权重如何变化。它不推断动机、不做因果归因、不自动"理解"用户，也不内置任何 LLM 依赖。

- 写入由显式调用或规则触发（关键词、去重窗口、矛盾词降权）
- 检索是配置化的字面 + 标签三维打分，不依赖外部模型即可工作
- 提纯（purify）是压缩摘要，刚性规则为「只减不增」，不是再创作
- 迁移与淘汰是容量和权重策略，不代表对"记忆重要性"的最终裁决

### 冲突仲裁由外部 AI 负责

GMS 只做**证据整理**，不做**事实裁决**：

| 能力 | GMS 负责 | 外部 AI / 业务层负责 |
| --- | --- | --- |
| 记录 | 写入、截断、重复窗口、触发词过滤 | 决定是否调用写入 |
| 压缩 | 提纯钩子注入、压缩比校验、摘要落层 | 实际执行 LLM 提纯 |
| 冲突 | 矛盾词启发式降权、相似合并、保真排序 | 真假判断、最终事实选择 |
| 回复 | 按时间线格式化记忆档案 | 组织回复策略、决定采信哪条 |

GMS 不会替调用方回答"哪条记忆是对的"。冲突如何裁决、如何回复用户，由外部 AI 或上层业务决定。
> 更详细的模块职责与外部 AI 协作契约见 [docs/boundaries.md](./docs/boundaries.md)。

## 特性

- **配置驱动多层级**：层级数量、容量、阈值、权重衰减、提纯规则全部在 `layers` 配置中定义，新增层级无需改代码
- **梯度迁移**：低权重先迁移，目标层按规则提纯，顶层超容自动淘汰
- **三维度检索**：内容 / 实体 / 分类加权打分，支持扩展特征（核心词、同义词、关联实体）
- **同源去重**：实体集合 + 内容指纹，同源只保留最高保真版本
- **永久 + 梯度双存储**：永久实体记忆与梯度记忆统一调度
- **技能记忆域**：支持 `general` / `skill` 双域独立存储与路由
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

## 示例

仓库自带最小可运行示例：

```bash
# 最小用法：写入 → 检索 → 容量 → 记忆档案
npx tsx examples/basic-usage.ts

# 端到端生命周期：写入 → 迁移提纯 → 统一检索 → 置信度分级 → 修正 → 遗忘 → 无匹配兜底
npx tsx examples/full-lifecycle.ts
```
`basic-usage.ts` 展示最小接入；`full-lifecycle.ts` 展示永久 + 梯度统一调度、迁移映射与对话式修正/遗忘闭环，纯内存运行，不依赖本地模型。

## 在 DSH 中使用

仓库自带 `cordis.patch.yml`，DSH 从构建产物 `lib/dsh-plugin.js` 加载插件：

```yaml
- insert:
    - id: gms
      name: './lib/dsh-plugin.js'
      config:
        greeting: 'GMS 梯度记忆系统已加载。'
        version: '0.1.0'
```

本地开发：`npm run build` 后重启 DSH。

## 核心概念

- **梯度层（layer）**：由 `GradientLayerConfig` 描述，包含容量、迁移阈值、保真等级、权重衰减、提纯规则、排序优先级
- **保真等级（fidelity_level）**：数字越小保真越高；层级固有属性，不在单条记忆上重复存储
- **永久记忆**：`PermanentMemoryStore` 管理的核心实体，检索优先级高于梯度记忆
- **提纯**：向高层迁移时按目标层规则压缩，刚性原则为只减不增

## 配置

默认配置位于 `src/permanent-memory/config/gradient-memory.default.ts`，通过 `DEFAULT_GRADIENT_CONFIG` 导出。主要配置块：

- `layers`：层级数组（新增层级只改这里）
- `recall_top_n` / `min_relevance_score`：召回数量与最低相关度
- `weight`：初始权重公式、确认加固、三档调整值
- `conflict_detection`：矛盾词与重复相似度阈值
- `migration` / `merge_enhance`：迁移与异步合并增强
- `scheduler` / `dialog_writer` / `dialog_retriever`：调度与对话读写规则
- `confidence` / `correction`：话术与纠正意图配置
- `audit_log`：审计日志开关

## 顶层导出

`@gourry1985/gms` 当前导出：

- `GradientMemoryStore` / `GradientMemoryService`
- `PermanentMemoryStore` / `PermanentMemoryService`
- `DEFAULT_GRADIENT_CONFIG`、`DEFAULT_PERMANENT_MEMORY`、`DEFAULT_MODULE_CONFIG`
- `DEFAULT_CONFIG_PATH`、`DEFAULT_DATA_PATH`
- 全部公开类型（`GradientLayerConfig`、`GradientLayerItem`、`GradientMemoryConfig` 等）

`GradientMemoryService` 主要方法：`addMemory`、`addMemoryWithDeduplication`、`addMemoryOptimistic`、`search`、`getUsage`、`migrateUp`、`updateMemory`、`adjustMemory`、`mergeMemories`、`boostMemory`、`forgetMemory`、`formatMemoriesForPrompt`、`getMetrics`、技能域相关方法。

## 仓库结构

```text
examples/
  basic-usage.ts                # 最小可运行示例
  full-lifecycle.ts             # 端到端生命周期示例
src/
  dsh-plugin.ts                 # DSH 插件入口
  index.ts                      # 库入口
  permanent-memory/
    config/                     # 默认配置
    service/                    # 梯度/永久/调度/对话读写等服务
    store/                      # 分层存储
    types/                      # 类型定义
    prompt/                     # 提纯 Prompt 与校验
    extensions/                 # 提醒与主题上下文扩展
    __tests__/                  # 测试
  utils/
    semantic-extractor.ts       # 语义特征提取
```

## 开发

```bash
npm install
npm run build       # 清理 lib 后编译（tsconfig.build.json，排除测试）
npm run typecheck   # 全量类型检查
npm test            # 运行测试
```

## 许可证

MIT