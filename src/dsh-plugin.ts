// GMS 插件入口
// 职责：初始化记忆服务、上下文切片、任务过程记忆、人格记忆、语义增强、自动记忆、数据持久化；注册 DSH 工具
import type { Context } from '@deepseek-ai/cordis';
import { defineTool } from '@deepseek-ai/dsh-tools';
import * as path from 'node:path';
import { GradientMemoryStore } from './permanent-memory/store/gradient-memory.store.js';
import { GradientMemoryService } from './permanent-memory/service/gradient-memory.service.js';
import { PermanentMemoryStore } from './permanent-memory/store/permanent-memory.store.js';
import { PermanentMemoryService } from './permanent-memory/service/permanent-memory.service.js';
import { MemorySchedulerService } from './permanent-memory/service/memory-scheduler.service.js';
import { ConfidenceAdapterService } from './permanent-memory/service/confidence-adapter.service.js';
import { MemoryCorrectionService } from './permanent-memory/service/memory-correction.service.js';
import { MonitorService } from './permanent-memory/service/monitor.service.js';
import { DialogWriterService } from './permanent-memory/service/dialog-writer.service.js';
import { DialogRetrieverService } from './permanent-memory/service/dialog-retriever.service.js';
import { MemoryContextBuilder } from './permanent-memory/service/memory-context.builder.js';
import type { GlobalMemoryContextInput } from './permanent-memory/service/memory-context.builder.js';
import { TaskMemoryStore, TaskMemoryService } from './task-memory/index.js';
import { SemanticEnhancer } from './permanent-memory/service/semantic-enhance.helper.js';
import type { MatchQueryFeatures } from './permanent-memory/types/gradient-layer.types.js';
import type { PurifyHook } from './permanent-memory/types/gradient-memory.types.js';
import { DEFAULT_SKILL_CONFIG } from './permanent-memory/config/skill-memory.default.js';
import { resolveDataDir } from './permanent-memory/config/data-dir.js';
import { MemorySaveCoordinator } from './permanent-memory/service/save-coordinator.js';
import type { SaveTask } from './permanent-memory/service/save-coordinator.js';
import { loadSafe } from './permanent-memory/service/load-safe.js';
import { SemanticExtractor } from './utils/semantic-extractor.js';
import type { ExtractTagsResult } from './utils/semantic-extractor.js';
import { resolveSemanticExtractorConfig } from './utils/config/semantic-env.js';
import { resolveLlmMemoryConfig } from './utils/config/llm-memory-env.js';
import { ensureLocalModel } from './utils/local-model-bootstrap.js';
import { ContextSliceStore } from './context-slice/context-slice.store.js';
import { ContextSliceService } from './context-slice/context-slice.service.js';
import { attachContextSliceToDsh } from './context-slice/context-slice.dsh-adapter.js';
import { AutoMemoryService } from './auto-memory/service/auto-memory.service.js';
import type { AutoMemoryServiceDeps } from './auto-memory/types/auto-memory.types.js';
import { resolveAutoMemoryConfig } from './auto-memory/config/auto-memory.env.js';
import { PersonaStore, PersonaService, resolvePersonaEnvConfig } from './persona/index.js';
import type { SetPersonaParams } from './persona/index.js';

export const name = 'gms';
export const inject = ['tools'];

/** 供宿主或外部显式 flush 的模块级句柄（不是 DSH 工具） */
let activeCoordinator: MemorySaveCoordinator | null = null;

/**
 * 显式触发一次落盘：供测试或宿主在退出前调用
 * 若持久化未启用则 no-op
 */
export async function flushGmsNow(): Promise<void> {
  if (activeCoordinator) {
    await activeCoordinator.flush();
  }
}

export async function apply(ctx: Context) {
  // 1. 解析数据目录
  const resolved = resolveDataDir();
  const persistEnabled = resolved.persistEnabled;
  const dataDir = resolved.dataDir;

  // 2. 初始化 Store
  const gStore = new GradientMemoryStore();
  const sStore = new GradientMemoryStore(structuredClone(DEFAULT_SKILL_CONFIG));
  const pStore = new PermanentMemoryStore({
    storage_file_path: path.join(dataDir, 'permanent-memory.json'),
  });

  if (persistEnabled) {
    gStore.setFilePaths(
      path.join(dataDir, 'gradient-memory.config.json'),
      path.join(dataDir, 'gradient-memory.data.json')
    );
    sStore.setFilePaths(
      path.join(dataDir, 'skill-memory.config.json'),
      path.join(dataDir, 'skill-memory.data.json')
    );
  }

  // 3. 启动加载（失败降级为内存，且该数据源禁用后续自动保存）
  let gradientLoadOk = true;
  let skillLoadOk = true;
  let permanentLoadOk = true;

  if (persistEnabled) {
    const [gRes, sRes, pRes] = await Promise.all([
      loadSafe('梯度记忆', async () => {
        await gStore.loadConfig();
        await gStore.loadData();
      }),
      loadSafe('技能记忆', async () => {
        await sStore.loadConfig();
        await sStore.loadData();
      }),
      loadSafe('永久记忆', async () => {
        await pStore.loadFromFile();
      }),
    ]);
    gradientLoadOk = gRes.ok;
    skillLoadOk = sRes.ok;
    permanentLoadOk = pRes.ok;
  }

  // 3.5 初始化人格/情感记忆（独立模块）
  const personaResolved = resolvePersonaEnvConfig();
  const personaStore = new PersonaStore({
    enabled: personaResolved.enabled,
    auto_inject: personaResolved.auto_inject,
    persist_enabled: persistEnabled,
    persist_dir: dataDir,
  });
  let personaLoadOk = true;
  if (persistEnabled) {
    const prRes = await loadSafe('人格记忆', () => personaStore.loadFromDisk());
    personaLoadOk = prRes.ok;
    if (!personaLoadOk) {
      personaStore.disablePersistence();
      console.warn('[gms] 人格记忆加载失败，已禁用其自动保存');
    }
  }
  const personaService = new PersonaService(personaStore);

  // 4. 初始化 Service
  const service = new GradientMemoryService(gStore, sStore);
  const permanentService = new PermanentMemoryService(pStore);
  const scheduler = new MemorySchedulerService(permanentService, service);
  const confidenceAdapter = new ConfidenceAdapterService(service);
  const correctionService = new MemoryCorrectionService(service);
  const monitor = new MonitorService(service, permanentService);
  const dialogWriter = new DialogWriterService(service);
  const dialogRetriever = new DialogRetrieverService(service, scheduler, confidenceAdapter);
  const contextBuilder = new MemoryContextBuilder(permanentService, service, personaService);
  void correctionService;

  // 任务级过程记忆（纯内存、临时工作台、不落盘）
  const taskMemoryStore = new TaskMemoryStore();
  const taskMemoryService = new TaskMemoryService(taskMemoryStore);

  // 语义增强（默认关闭；GMS_SEMANTIC_EXTRACT=1 开启）
  const semanticResolved = resolveSemanticExtractorConfig();
  const semanticExtractor = semanticResolved.enabled
    ? new SemanticExtractor(semanticResolved.config)
    : null;
  const semanticEnhancer = new SemanticEnhancer({
    enabled: semanticResolved.enabled,
    extractor: semanticExtractor,
  });

  // LLM 记忆增强（v0.8.0）：DSH 层默认开启，可用 GMS_LLM_MEMORY=0 关闭
  const llmMemory = resolveLlmMemoryConfig();
  const llmExtractor = llmMemory.enabled ? new SemanticExtractor(semanticResolved.config) : null;

  // 迁移提纯：自动迁移使用 LLM 提纯（异步 hook）；未启用时保持原文搬运
  if (llmMemory.enabled && llmMemory.migratePurify && llmExtractor) {
    const purifyHook: PurifyHook = async (item, rules) => {
      if (!rules) return null;
      try {
        const res = await llmExtractor.purifyMemory(item, rules);
        // v0.8.1：记录一次 migrate_purify 调用；null=降级（原文搬运）
        service.recordLlmMetric('migrate_purify', res !== null);
        return res ?? null;
      } catch (e) {
        service.recordLlmMetric('migrate_purify', false);
        throw e;
      }
    };
    service.setDefaultPurifyHook(purifyHook);
  }

  // 本地模型启动引导（v0.8.0 任务 3）：仅当 LLM 记忆增强开启时调用
  // 解耦：核心库 ensureLocalModel 是显式函数，DSH 只作为调用者；不新增 DSH 工具
  // GMS_LOCAL_MODEL_BOOTSTRAP 可单独关闭（0/false/off）；不设时跟随 GMS_LLM_MEMORY
  if (llmMemory.enabled && llmExtractor) {
    const bootstrapFlag = process.env.GMS_LOCAL_MODEL_BOOTSTRAP;
    const bootstrapDisabled =
      bootstrapFlag === '0' || bootstrapFlag === 'false' || bootstrapFlag === 'off';
    if (!bootstrapDisabled) {
      try {
        const bootstrapResult = await ensureLocalModel({
          base_url: semanticResolved.config.base_url,
          enabled: true,
          executable: process.env.GMS_OLLAMA_EXECUTABLE || 'ollama',
          probe_timeout_ms: 1000,
          ready_timeout_ms: 15000,
          prewarm: false,
          model_name: semanticResolved.config.model_name,
        });
        console.debug(
          `[gms] 本地模型引导: status=${bootstrapResult.status} elapsed=${bootstrapResult.elapsed_ms}ms` +
            (bootstrapResult.reason ? ` reason=${bootstrapResult.reason}` : '')
        );
      } catch (err) {
        console.warn('[gms] 本地模型引导异常（已忽略，不阻塞启动）:', (err as Error).message);
      }
    } else {
      console.debug('[gms] 本地模型引导: disabled by GMS_LOCAL_MODEL_BOOTSTRAP');
    }
  }

  // 5. 上下文切片
  const contextSliceStore = new ContextSliceStore({
    persist_enabled: persistEnabled,
    persist_dir: path.join(dataDir, 'context-slices'),
    // v0.8.2：语义特征注入复用 GMS_LLM_MEMORY 总开关（不新增环境变量）
    semantic_features_enabled: llmMemory.enabled,
  });
  const contextSliceService = new ContextSliceService(contextSliceStore);
  // v0.8.2：LLM 增强开启时把 llmExtractor 作为语义特征提供者注入（p. buildContextWindowAsync 使用）
  if (llmMemory.enabled && llmExtractor) {
    contextSliceService.setSemanticFeatureProvider(llmExtractor);
  }
  if (persistEnabled) {
    const csRes = await loadSafe('上下文切片', () => contextSliceStore.loadFromDisk());
    if (!csRes.ok) {
      // Q4（v0.8.1）：加载失败不仅只警告，还要真正禁用切片 store 的持久化，
      // 否则它仍会按自身配置调度保存，内存空数据可能覆盖磁盘上的原文件。
      contextSliceStore.disablePersistence();
      console.warn('[gms] 上下文切片目录加载失败，本次运行禁用切片落盘');
    }
  }

  // 6. 保存协调器：仅加入加载成功的数据源
  const saveTasks: SaveTask[] = [];
  if (persistEnabled) {
    if (gradientLoadOk) saveTasks.push({ name: '梯度记忆', save: () => gStore.saveData() });
    if (skillLoadOk) saveTasks.push({ name: '技能记忆', save: () => sStore.saveData() });
    if (permanentLoadOk) saveTasks.push({ name: '永久记忆', save: () => pStore.saveToFile() });
    if (personaLoadOk) saveTasks.push({ name: '人格记忆', save: () => personaStore.flush() });
    if (saveTasks.length === 0) {
      console.warn('[gms] 所有数据源加载失败，本次运行完全降级为内存模式，不自动落盘');
    } else if (saveTasks.length < 4) {
      console.warn(
        `[gms] 部分数据源加载失败，已禁用对应自动保存；当前可保存源: ${saveTasks
          .map((t) => t.name)
          .join('、')}`
      );
    }
  }
  const saveCoordinator = new MemorySaveCoordinator(persistEnabled, saveTasks, 1000);
  activeCoordinator = saveCoordinator;

  // 自动记忆（默认开启；可用 GMS_AUTO_MEMORY=0 / GMS_AUTO_MEMORY_WRITE=0 / GMS_AUTO_MEMORY_RETRIEVE=0 控制）
  const autoMemoryResolved = resolveAutoMemoryConfig();
  const autoMemoryConfig = {
    ...autoMemoryResolved.config,
    llm_judge_enabled: llmMemory.enabled && llmMemory.writeJudge,
    query_expand_enabled: llmMemory.enabled && llmMemory.searchExpand,
  };
  const autoMemoryDeps: AutoMemoryServiceDeps = {
    gradientService: service,
    dialogWriter,
    dialogRetriever,
    config: autoMemoryConfig,
    logger: (msg) => console.debug(msg),
    onWriteSuccess: () => {
      monitor.recordWrite();
      saveCoordinator.schedule();
    },
    personaProvider: personaService,
    persona_auto_inject: personaResolved.enabled && personaResolved.auto_inject,
  };
  if (llmExtractor && llmMemory.enabled && llmMemory.writeJudge) {
    autoMemoryDeps.valueJudge = llmExtractor;
  }
  if (llmExtractor && llmMemory.enabled && llmMemory.searchExpand) {
    autoMemoryDeps.queryExpander = llmExtractor;
  }
  // 自动写入标签提取（v0.8.0 任务 2）：复用 searchExpand 开关（少一个环境变量），复用同一 llmExtractor 实例
  if (llmExtractor && llmMemory.enabled && llmMemory.searchExpand) {
    autoMemoryDeps.tagExtractor = llmExtractor;
  }
  const autoMemoryService = new AutoMemoryService(autoMemoryDeps);

  // 上下文切片 + 自动记忆统一挂载到 agent/pre-step
  const contextSliceHandle = attachContextSliceToDsh(ctx, contextSliceService, {
    enable_replace: false,
    debug: true,
    auto_memory: autoMemoryService,
  });

  // 7. 退出 flush
  const anyCtx = ctx as any;
  if (typeof anyCtx.on === 'function') {
    try {
      anyCtx.on('dispose', async () => {
        try {
          await saveCoordinator.flush();
          console.debug('[gms] dispose 时已完成落盘 flush');
        } catch (err) {
          console.warn('[gms] dispose flush 失败:', (err as Error).message);
        } finally {
          saveCoordinator.dispose();
          if (activeCoordinator === saveCoordinator) activeCoordinator = null;
        }
      });
    } catch {
      // ignore
    }
  }

  const splitTags = (s?: string): string[] =>
    s
      ? s
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean)
      : [];

  // ---------- 1. search_memory ----------
  ctx.tools.register(
    defineTool({
      name: 'search_memory',
      description:
        '搜索用户的记忆库。当用户提及过去的对话、偏好、事实、身份、约定等信息时使用。返回按相关度排序的记忆列表，每条带 memory_id（后续更新/删除用）、内容、保真前缀与时间线。',
      parameters: {
        query: { type: 'string', required: true, description: '搜索关键词或问句' },
        domain: {
          type: 'string',
          description: '可选记忆域：general（日常对话，默认）或 skill（操作/技能）',
        },
        top_n: { type: 'number', description: '返回条数上限，默认 5' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value as string }],
      },
      async execute(args) {
        const options: {
          domain?: 'general' | 'skill';
          top_n?: number;
          features?: MatchQueryFeatures;
        } = {};
        if (args.domain === 'general' || args.domain === 'skill') {
          options.domain = args.domain;
        }
        if (typeof args.top_n === 'number') {
          options.top_n = args.top_n;
        }
        const features = await semanticEnhancer.enhanceSearchFeatures(args.query);
        if (features) options.features = features;

        monitor.recordSearch();
        const res = service.searchByDomain(args.query, options);
        if (res.total === 0) return '没有找到相关记忆。';
        const prompt = service.formatMemoriesForPrompt(res.items);
        return `共找到 ${res.total} 条记忆（ID 在每条前缀里，可传给 adjust_memory / boost_memory / forget_memory）：\n${prompt}`;
      },
    })
  );

  // ---------- 2. add_memory ----------
  ctx.tools.register(
    defineTool({
      name: 'add_memory',
      description:
        '保存一条新记忆。当用户明确要求记住某事，或对话中出现重要的个人信息、偏好、约定时使用。新记忆会写入对应域的活跃层（默认通用域）。',
      parameters: {
        content: {
          type: 'string',
          required: true,
          description: '记忆正文，建议保留用户原话的完整表述',
        },
        role: {
          type: 'string',
          required: true,
          description: '记忆归属角色：user（用户说的）或 assistant（AI 说的）',
        },
        domain: { type: 'string', description: '可选记忆域：general（默认）或 skill' },
        entity_tags: { type: 'string', description: '实体标签，逗号分隔，可选' },
        category_tags: { type: 'string', description: '分类标签，逗号分隔，可选' },
        emotion_tags: { type: 'string', description: '情绪标签，逗号分隔，可选' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value as string }],
      },
      async execute(args) {
        const initTags: Partial<ExtractTagsResult> = {
          entity_tags: splitTags(args.entity_tags),
          category_tags: splitTags(args.category_tags),
          emotion_tags: splitTags(args.emotion_tags),
        };
        const enhanced = await semanticEnhancer.enhanceTags(args.content, initTags);

        const id = service.addMemoryByDomain(
          {
            content: args.content,
            role: args.role as 'user' | 'assistant',
            entity_tags: enhanced.entity_tags,
            category_tags: enhanced.category_tags,
            emotion_tags: enhanced.emotion_tags,
          },
          args.domain as 'general' | 'skill' | undefined
        );
        if (!id) return '记忆写入失败（内容无效或配置异常）。';
        monitor.recordWrite();
        saveCoordinator.schedule();
        return `记忆已保存，ID: ${id}`;
      },
    })
  );

  // ---------- 3. adjust_memory ----------
  ctx.tools.register(
    defineTool({
      name: 'adjust_memory',
      description:
        '调整一条已有记忆。当用户纠正之前说过的话、或指出你记错了时使用。可追加新内容（追加到原内容末尾，; 分隔）和/或调整权重（只能 +10 / -10 / 0 三档）。传 old_content 会做数据一致性校验；校验失败时新内容自动降级为低权重记忆写入。支持按 memory_id 自动在通用域与技能域查找，无需传 domain。',
      parameters: {
        memory_id: {
          type: 'string',
          required: true,
          description: '要调整的记忆 ID（从 search_memory 结果中获得）',
        },
        old_content: {
          type: 'string',
          description: '原内容（从检索结果原样复制，传了会做一致性校验）',
        },
        new_content: { type: 'string', description: '要追加的新内容' },
        weight_delta: { type: 'number', description: '权重增量，可选 +10 / -10 / 0' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value as string }],
      },
      async execute(args) {
        const params: {
          memory_id: string;
          old_content?: string;
          new_content?: string;
          weight_delta?: number;
        } = { memory_id: args.memory_id };
        if (typeof args.old_content === 'string') params.old_content = args.old_content;
        if (typeof args.new_content === 'string') params.new_content = args.new_content;
        if (typeof args.weight_delta === 'number') params.weight_delta = args.weight_delta;

        const res = service.adjustMemory(params);
        if (res.status === 'success') {
          monitor.recordWrite();
          saveCoordinator.schedule();
          return `记忆 ${args.memory_id} 已更新。`;
        }
        if (res.status === 'failed_fallback_added') {
          monitor.recordWrite();
          saveCoordinator.schedule();
          return `原记忆未找到或内容不匹配，新内容已作为低权重记忆写入，ID: ${res.new_memory_id}（原因: ${res.reason}）`;
        }
        return `更新失败（原因: ${res.reason}）。`;
      },
    })
  );

  // ---------- 4. boost_memory ----------
  ctx.tools.register(
    defineTool({
      name: 'boost_memory',
      description:
        '加固一条记忆：在新层写入加固后的版本（权重 +10、内容拼接），并合并删除旧记忆。当用户明确确认某条记忆正确、或强调某事非常重要时使用。支持按 memory_id 自动在通用域与技能域查找，无需传 domain。',
      parameters: {
        memory_id: { type: 'string', required: true, description: '要加固的记忆 ID' },
        new_content: {
          type: 'string',
          required: true,
          description: '用户本轮新说出的内容（必填，用于拼接）',
        },
        entity_tags: { type: 'string', description: '实体标签，逗号分隔，可选' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value as string }],
      },
      async execute(args) {
        const res = service.boostMemory({
          memory_id: args.memory_id,
          new_content: args.new_content,
          entity_tags: splitTags(args.entity_tags),
        });
        if (res.status === 'success') {
          monitor.recordWrite();
          saveCoordinator.schedule();
          return `记忆已加固，新 ID: ${res.new_memory_id}（旧 ID ${res.old_memory_id} 已合并删除）。`;
        }
        return `加固失败（原因: ${res.reason}）。`;
      },
    })
  );

  // ---------- 5. forget_memory ----------
  ctx.tools.register(
    defineTool({
      name: 'forget_memory',
      description:
        '删除一条记忆。当用户明确要求忘记某事、或要求删除某条错误记忆时使用。删除是物理删除、全层级清除，不可恢复。支持按 memory_id 自动在通用域与技能域查找，无需传 domain。',
      parameters: {
        memory_id: { type: 'string', required: true, description: '要删除的记忆 ID' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value as string }],
      },
      async execute(args) {
        const ok = service.forgetMemory(args.memory_id);
        if (ok) {
          monitor.recordWrite();
          saveCoordinator.schedule();
        }
        return ok ? `记忆 ${args.memory_id} 已删除。` : `记忆 ${args.memory_id} 不存在或已删除。`;
      },
    })
  );

  // ---------- 6. inspect_context_slices（只读诊断） ----------
  ctx.tools.register(
    defineTool({
      name: 'inspect_context_slices',
      description:
        '只读诊断工具：查看当前会话的上下文切片与窗口生成结果（切片列表、每个切片的消息预览、当前窗口包含哪些切片/消息、是否截断）。不会修改切片或对话，也不影响发送给模型的内容。',
      parameters: {
        session_id: {
          type: 'string',
          description: '可选：指定会话 ID；不传则查看最近一次记录的会话',
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value as string }],
      },
      async execute(args) {
        const sid =
          (typeof args.session_id === 'string' && args.session_id) ||
          contextSliceHandle.last_session_id;
        if (!sid) return '尚未记录任何上下文切片（请先进行对话）。';
        const snapshot = contextSliceService.getSessionSnapshot(sid);
        if (snapshot.slices.length === 0) return `会话 ${sid} 暂无上下文切片。`;
        return JSON.stringify(snapshot, null, 2);
      },
    })
  );

  // ---------- 7. get_memory_context（跨域记忆上下文，按需调用） ----------
  ctx.tools.register(
    defineTool({
      name: 'get_memory_context',
      description:
        '按需获取跨域记忆上下文：永久记忆基底（身份/规则/匹配实体）+ 人格设定（如有）+ 通用域召回 + 技能域召回，返回统一格式的记忆档案文本。不会修改模型请求、不自动注入；仅在需要时调用。',
      parameters: {
        query: { type: 'string', required: true, description: '查询关键词或问句' },
        include_skill: {
          type: 'boolean',
          description: '是否同时召回技能域记忆（默认 true）',
        },
        top_n: {
          type: 'number',
          description: '单域召回上限（默认 5）',
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value as string }],
      },
      async execute(args) {
        const includeSkill = args.include_skill !== false;
        const input: GlobalMemoryContextInput = {
          query: args.query,
          include_all_domains: includeSkill,
        };
        if (typeof args.top_n === 'number') input.top_n = args.top_n;
        monitor.recordSearch();
        const res = contextBuilder.build(input);
        if (!res.prompt.trim()) {
          return '未检索到任何相关记忆上下文。';
        }
        return res.prompt;
      },
    })
  );

  // ---------- 8. dialog_write（对话式自动写入判定） ----------
  ctx.tools.register(
    defineTool({
      name: 'dialog_write',
      description:
        '按对话写入规则判定一条对话是否应写入记忆：命中触发词、未命中排除词、24h 内相同内容去重。返回是否写入、原因与 memory_id。不会绕过规则强制写入；如需强制保存请用 add_memory。',
      parameters: {
        content: { type: 'string', required: true, description: '对话内容' },
        role: {
          type: 'string',
          required: true,
          description: '归属角色：user 或 assistant',
        },
        entity_tags: { type: 'string', description: '实体标签，逗号分隔，可选' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value as string }],
      },
      async execute(args) {
        const role = args.role === 'assistant' ? 'assistant' : args.role === 'user' ? 'user' : null;
        if (!role) return 'role 必须为 user 或 assistant。';
        const result = dialogWriter.writeSingle({
          content: args.content,
          role,
          entity_tags: splitTags(args.entity_tags),
        });
        if (result.success) {
          monitor.recordWrite();
          saveCoordinator.schedule();
          return `已写入记忆，ID: ${result.memory_id}。`;
        }
        return `未写入（原因: ${result.reason ?? 'unknown'}）。`;
      },
    })
  );

  // ---------- 9. dialog_retrieve（对话自动检索判定） ----------
  ctx.tools.register(
    defineTool({
      name: 'dialog_retrieve',
      description:
        '按对话检索规则判定一句输入是否应触发记忆检索：命中提问/回溯/确认触发词且未命中排除词时，返回格式化后的记忆上下文；否则返回未触发。',
      parameters: {
        query: { type: 'string', required: true, description: '用户输入或问句' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value as string }],
      },
      async execute(args) {
        monitor.recordSearch();
        const res = dialogRetriever.getContext(args.query);
        if (!res.triggered) {
          return '未触发检索（命中排除词或未命中触发词）。';
        }
        if (res.total === 0) {
          return res.formatted_text || '已触发检索，但未检索到相关记忆。';
        }
        return res.formatted_text;
      },
    })
  );

  // ---------- 10. get_memory_metrics（只读监控快照） ----------
  ctx.tools.register(
    defineTool({
      name: 'get_memory_metrics',
      description:
        '只读监控快照：返回当前各记忆层容量与使用率、永久实体数、梯度/技能记忆总计、全局容量快照与操作计数。用于排查容量、确认迁移状态与监控基线。',
      parameters: {},
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value as string }],
      },
      async execute() {
        const metrics = monitor.getMetrics();
        const usage = service.getUsage();
        const skillUsage = service.getSkillUsage();
        // v0.8.1：附带自动记忆今日轻量统计（供 0.9.0 UI 今日动态面板）
        const autoMemoryStats = autoMemoryService.getStats();
        // v0.8.2：补 service.getMetrics()（含 v0.8.1 的 llm_* 指标），之前工具输出里看不到
        const serviceMetrics = service.getMetrics();
        return JSON.stringify(
          {
            metrics,
            usage,
            skill_usage: skillUsage,
            auto_memory_stats: autoMemoryStats,
            service_metrics: serviceMetrics,
          },
          null,
          2
        );
      },
    })
  );

  // ---------- 11. task_memory（任务级过程记忆，临时工作台） ----------
  ctx.tools.register(
    defineTool({
      name: 'task_memory',
      description:
        '任务级过程记忆（临时工作台）：用于多步任务中记录过程（输入/观察/思考/动作/结果），任务结束即销毁；不落盘、不进入长期技能记忆。支持 action: start/step/get/end/list。',
      parameters: {
        action: {
          type: 'string',
          required: true,
          description:
            '操作类型：start（新建任务）/ step（记录一步）/ get（查看任务）/ end（结束任务）/ list（列活跃任务）',
        },
        task_id: {
          type: 'string',
          description: '任务 ID（step/get/end 必填；start 时可选，不传自动生成）',
        },
        title: {
          type: 'string',
          description: '任务标题（start 必填）',
        },
        description: {
          type: 'string',
          description: '任务描述（start 可选）',
        },
        step_type: {
          type: 'string',
          description:
            '步骤类型：input/observation/thought/action/result（step 可选，默认 observation）',
        },
        content: {
          type: 'string',
          description: '步骤内容（step 必填）',
        },
        status: {
          type: 'string',
          description: '结束状态：completed/cancelled（end 可选，默认 completed）',
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value as string }],
      },
      async execute(args) {
        const action = String(args.action || '').toLowerCase();
        try {
          if (action === 'start') {
            if (!args.title) return 'start 需要 title。';
            const startParams: { task_id?: string; title: string; description?: string } = {
              title: args.title,
            };
            if (args.task_id) startParams.task_id = args.task_id;
            if (args.description) startParams.description = args.description;
            const res = taskMemoryService.startTask(startParams);
            return JSON.stringify(res, null, 2);
          }
          if (action === 'step') {
            if (!args.task_id || !args.content) return 'step 需要 task_id 和 content。';
            const stepParams: {
              task_id: string;
              content: string;
              step_type?: 'input' | 'observation' | 'thought' | 'action' | 'result';
            } = { task_id: args.task_id, content: args.content };
            if (args.step_type) stepParams.step_type = args.step_type as never;
            const res = taskMemoryService.recordStep(stepParams);
            if (!res) return `任务 ${args.task_id} 不存在或已结束。`;
            return JSON.stringify(res, null, 2);
          }
          if (action === 'get') {
            if (!args.task_id) return 'get 需要 task_id。';
            const ctxTask = taskMemoryService.getTaskContext(args.task_id);
            if (!ctxTask) return `任务 ${args.task_id} 不存在或已结束。`;
            return JSON.stringify(ctxTask, null, 2);
          }
          if (action === 'end') {
            if (!args.task_id) return 'end 需要 task_id。';
            const status = args.status === 'cancelled' ? 'cancelled' : 'completed';
            const ok = taskMemoryService.endTask(args.task_id, status);
            return ok
              ? `任务 ${args.task_id} 已结束并销毁（${status}）。`
              : `任务 ${args.task_id} 不存在或已结束。`;
          }
          if (action === 'list') {
            const list = taskMemoryService.listActiveTasks();
            if (list.length === 0) return '当前无活跃任务。';
            return JSON.stringify(list, null, 2);
          }
          return `未知 action: ${args.action}（支持 start/step/get/end/list）。`;
        } catch (e) {
          return `task_memory 执行失败: ${(e as Error).message}`;
        }
      },
    })
  );

  // ---------- 12. persona（人格/情感记忆） ----------
  ctx.tools.register(
    defineTool({
      name: 'persona',
      description:
        '人格/情感记忆配置：管理 AI 的人格设定（名称、性格特质、表达风格、观点表达、边界与禁忌）。支持多套人格 profile 并存，切换 active profile。不配置时不影响默认对话行为。',
      parameters: {
        action: {
          type: 'string',
          required: true,
          description: '操作类型：get / set / switch / list / remove / disable',
        },
        persona_id: {
          type: 'string',
          description: 'profile ID（get/switch/remove/set 更新时使用）',
        },
        name: { type: 'string', description: '人格名称（set 必填）' },
        role: { type: 'string', description: '角色定位（set 可选）' },
        traits: { type: 'string', description: '性格特质，逗号分隔（set 可选）' },
        speech_style: { type: 'string', description: '表达风格（set 可选）' },
        opinion_style: { type: 'string', description: '观点表达方式（set 可选）' },
        boundaries: { type: 'string', description: '边界与禁忌，逗号分隔（set 可选）' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value as string }],
      },
      async execute(args) {
        if (!personaResolved.enabled) {
          return '人格/情感记忆模块已关闭（GMS_PERSONA=0）。';
        }
        const action = String(args.action || '').toLowerCase();
        try {
          if (action === 'get') {
            if (args.persona_id) {
              const p = personaService.getPersonaById(args.persona_id);
              if (!p) return `未找到人格 profile: ${args.persona_id}`;
              return JSON.stringify(p, null, 2);
            }
            const active = personaService.getActivePersona();
            if (!active) return '当前没有激活的人格 profile。';
            return JSON.stringify(active, null, 2);
          }
          if (action === 'set') {
            if (!args.name) return 'set 需要 name。';
            const traits = splitTags(args.traits);
            const boundaries = splitTags(args.boundaries);
            const params: SetPersonaParams = { name: args.name };
            if (args.persona_id) params.persona_id = args.persona_id;
            if (args.role) params.role = args.role;
            if (traits.length > 0) params.traits = traits;
            if (args.speech_style) params.speech_style = args.speech_style;
            if (args.opinion_style) params.opinion_style = args.opinion_style;
            if (boundaries.length > 0) params.boundaries = boundaries;
            const profile = personaService.setPersona(params);
            return `人格 profile 已保存，ID: ${profile.persona_id}`;
          }
          if (action === 'switch') {
            if (!args.persona_id) return 'switch 需要 persona_id。';
            const ok = personaService.switchPersona(args.persona_id);
            return ok
              ? `已切换到人格 profile: ${args.persona_id}`
              : `切换失败：未找到 profile ${args.persona_id}`;
          }
          if (action === 'list') {
            const list = personaService.listPersonas();
            if (list.length === 0) return '当前没有任何人格 profile。';
            return JSON.stringify(list, null, 2);
          }
          if (action === 'remove') {
            if (!args.persona_id) return 'remove 需要 persona_id。';
            const ok = personaService.removePersona(args.persona_id);
            return ok
              ? `已删除人格 profile: ${args.persona_id}`
              : `未找到 profile: ${args.persona_id}`;
          }
          if (action === 'disable') {
            personaService.disablePersona();
            return '已清除激活的人格 profile。';
          }
          return `未知 action: ${args.action}（支持 get/set/switch/list/remove/disable）。`;
        } catch (e) {
          return `persona 执行失败: ${(e as Error).message}`;
        }
      },
    })
  );

  const semanticStatus = semanticResolved.enabled
    ? `开启（${semanticResolved.config.model_name} @ ${semanticResolved.config.base_url}）`
    : '关闭';
  const autoMemoryStatus = autoMemoryResolved.config.enabled
    ? `开启（写入=${autoMemoryResolved.config.write_enabled ? '开' : '关'}，检索注入=${
        autoMemoryResolved.config.retrieve_enabled ? '开' : '关'
      }，max_chars=${autoMemoryResolved.config.max_inject_chars}）`
    : '关闭';
  const personaStatus = personaResolved.enabled
    ? `开启（auto_inject=${personaResolved.auto_inject ? '开' : '关'}，persist=${
        persistEnabled && personaLoadOk ? '开' : '关'
      }）`
    : '关闭';
  const llmStatus = llmMemory.enabled
    ? `开启（writeJudge=${llmMemory.writeJudge ? '开' : '关'}，migratePurify=${
        llmMemory.migratePurify ? '开' : '关'
      }，searchExpand=${llmMemory.searchExpand ? '开' : '关'}）`
    : '关闭';
  console.log(
    `[gms] 插件已加载（数据目录: ${dataDir}，持久化: ${persistEnabled ? '开启' : '关闭'}，语义增强: ${semanticStatus}，LLM 记忆增强: ${llmStatus}，自动记忆: ${autoMemoryStatus}，人格记忆: ${personaStatus}，可保存数据源: ${
      saveTasks.length > 0 ? saveTasks.map((t) => t.name).join('、') : '无'
    }），注册 12 个工具：search_memory / add_memory / adjust_memory / boost_memory / forget_memory / inspect_context_slices / get_memory_context / dialog_write / dialog_retrieve / get_memory_metrics / task_memory / persona`
  );
}
