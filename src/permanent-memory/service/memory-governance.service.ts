import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { GradientMemoryStore } from '../store/gradient-memory.store.js';
import type { PermanentMemoryStore } from '../store/permanent-memory.store.js';
import type { ContextSliceStore } from '../../context-slice/context-slice.store.js';
import type { GradientLayerItem } from '../types/gradient-layer.types.js';
import type { PermanentMemoryData } from '../types/permanent-memory.types.js';
import type { ContextSlice } from '../../context-slice/context-slice.types.js';

export interface MemoryBundle {
  format: 'gms-memory-bundle';
  version: 1;
  exported_at: number;
  gradient: Record<string, GradientLayerItem[]>;
  skill: Record<string, GradientLayerItem[]> | null;
  permanent: PermanentMemoryData | null;
  context_slices: ContextSlice[] | null;
}

export interface MemoryGovernanceDeps {
  gradientStore: GradientMemoryStore;
  skillStore?: GradientMemoryStore | null;
  permanentStore?: PermanentMemoryStore | null;
  contextSliceStore?: ContextSliceStore | null;
  /** 数据变更后的回调，由调用方调度持久化保存 */
  onChanged?: () => void;
}

export interface ImportMemoryBundleResult {
  imported_gradient_items: number;
  imported_skill_items: number;
  imported_permanent: boolean;
  imported_context_slices: number;
}

export interface ImportMemoryBundleOptions {
  /** 导入前备份当前数据到该文件路径（可选） */
  backupFilePath?: string;
}

export interface ClearMemoryOptions {
  /** 必须显式传 true，防止误操作 */
  confirm: boolean;
  /** 是否清空永久记忆中的实体与能力（身份设定与元认知规则保留），默认 false */
  include_permanent?: boolean;
  /** 是否清空上下文切片，默认 true */
  include_context_slices?: boolean;
}

export interface ClearMemoryResult {
  cleared_gradient_items: number;
  cleared_skill_items: number;
  cleared_permanent_entities: number;
  cleared_context_slices: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 文件级记忆治理 API
 * 负责导出 / 导入记忆包与清空记忆；只操作内存数据和指定文件，不依赖 DSH 工具。
 */
export class MemoryGovernanceService {
  constructor(private readonly deps: MemoryGovernanceDeps) {}

  /** 导出当前全部内存数据为记忆包对象 */
  exportMemoryBundle(): MemoryBundle {
    const gradient = this.exportStoreLayers(this.deps.gradientStore);
    const skill = this.deps.skillStore ? this.exportStoreLayers(this.deps.skillStore) : null;
    const permanent = this.deps.permanentStore
      ? (structuredClone(this.deps.permanentStore.getData()) as PermanentMemoryData)
      : null;
    const contextSlices = this.deps.contextSliceStore
      ? structuredClone(this.deps.contextSliceStore.getAllSlices())
      : null;

    return {
      format: 'gms-memory-bundle',
      version: 1,
      exported_at: Date.now(),
      gradient,
      skill,
      permanent,
      context_slices: contextSlices,
    };
  }

  /** 导出记忆包到文件（原子写） */
  async exportMemoryBundleToFile(filePath: string): Promise<MemoryBundle> {
    const bundle = this.exportMemoryBundle();
    const dir = path.dirname(filePath);
    await fs.mkdir(dir, { recursive: true });
    const content = JSON.stringify(bundle, null, 2);
    const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 8)}`;

    try {
      await fs.writeFile(tmpPath, content, 'utf-8');
      await fs.rename(tmpPath, filePath);
    } catch (err) {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
      throw new Error(`导出记忆包失败: ${(err as Error).message}`);
    }
    return bundle;
  }

  /** 从记忆包对象导入（校验后替换内存数据） */
  importMemoryBundle(raw: unknown): ImportMemoryBundleResult {
    const bundle = this.validateBundle(raw);

    this.deps.gradientStore.replaceLayerData(bundle.gradient);
    let importedGradient = this.countLayerItems(this.deps.gradientStore);

    let importedSkill = 0;
    if (this.deps.skillStore && bundle.skill) {
      this.deps.skillStore.replaceLayerData(bundle.skill);
      importedSkill = this.countLayerItems(this.deps.skillStore);
    }

    let importedPermanent = false;
    if (this.deps.permanentStore && bundle.permanent) {
      this.deps.permanentStore.replaceData(bundle.permanent);
      importedPermanent = true;
    }

    let importedSlices = 0;
    if (this.deps.contextSliceStore && bundle.context_slices) {
      const sliceStore = this.deps.contextSliceStore;
      const oldSessions = new Set(sliceStore.getAllSlices().map((s) => s.session_id));
      sliceStore.replaceAllSlices(bundle.context_slices);
      const newSlices = sliceStore.getAllSlices();
      importedSlices = newSlices.length;
      const newSessions = new Set(newSlices.map((s) => s.session_id));

      for (const sid of oldSessions) {
        if (!newSessions.has(sid)) sliceStore.deleteSessionFile(sid);
      }
      for (const sid of newSessions) {
        sliceStore.schedulePersistSession(sid);
      }
    }

    this.deps.onChanged?.();

    return {
      imported_gradient_items: importedGradient,
      imported_skill_items: importedSkill,
      imported_permanent: importedPermanent,
      imported_context_slices: importedSlices,
    };
  }

  /** 从文件读取记忆包并导入；可选导入前备份 */
  async importMemoryBundleFromFile(
    filePath: string,
    options?: ImportMemoryBundleOptions
  ): Promise<ImportMemoryBundleResult> {
    const rawText = await fs.readFile(filePath, 'utf-8');
    let raw: unknown;
    try {
      raw = JSON.parse(rawText);
    } catch (err) {
      throw new Error(`记忆包 JSON 解析失败: ${(err as Error).message}`);
    }

    // 先校验再备份，非法包不触发备份
    const bundle = this.validateBundle(raw);

    if (options?.backupFilePath) {
      await this.exportMemoryBundleToFile(options.backupFilePath);
    }

    return this.importMemoryBundle(bundle);
  }

  /**
   * 清空记忆（需 confirm: true）
   * 默认清梯度/技能/上下文切片；永久记忆需显式 include_permanent: true，且只清实体与能力，保留身份与规则。
   */
  clearMemoryData(options: ClearMemoryOptions): ClearMemoryResult {
    if (!options || options.confirm !== true) {
      throw new Error('清空记忆需要显式 confirm: true');
    }

    const result: ClearMemoryResult = {
      cleared_gradient_items: 0,
      cleared_skill_items: 0,
      cleared_permanent_entities: 0,
      cleared_context_slices: 0,
    };

    result.cleared_gradient_items = this.countLayerItems(this.deps.gradientStore);
    this.deps.gradientStore.clearAll();

    if (this.deps.skillStore) {
      result.cleared_skill_items = this.countLayerItems(this.deps.skillStore);
      this.deps.skillStore.clearAll();
    }

    if (options.include_permanent && this.deps.permanentStore) {
      const pStore = this.deps.permanentStore;
      const current = structuredClone(pStore.getData()) as PermanentMemoryData;
      result.cleared_permanent_entities = current.core_entity_store.length;
      current.core_entity_store = [];
      current.core_ability_store = [];
      pStore.replaceData(current);
    }

    if (options.include_context_slices !== false && this.deps.contextSliceStore) {
      const cStore = this.deps.contextSliceStore;
      const slices = cStore.getAllSlices();
      result.cleared_context_slices = slices.length;
      const sessions = new Set(slices.map((s) => s.session_id));
      cStore.clear();
      for (const sid of sessions) {
        cStore.deleteSessionFile(sid);
      }
    }

    this.deps.onChanged?.();
    return result;
  }

  private exportStoreLayers(store: GradientMemoryStore): Record<string, GradientLayerItem[]> {
    const layers: Record<string, GradientLayerItem[]> = {};
    for (const layerConfig of store.getConfig().layers) {
      const layerStore = store.getLayerStore(layerConfig.layer_id);
      layers[layerConfig.layer_id] = layerStore
        ? structuredClone(layerStore.getList() as GradientLayerItem[])
        : [];
    }
    return layers;
  }

  private countLayerItems(store: GradientMemoryStore): number {
    let total = 0;
    for (const layerConfig of store.getConfig().layers) {
      const layerStore = store.getLayerStore(layerConfig.layer_id);
      if (layerStore) total += layerStore.getList().length;
    }
    return total;
  }

  private validateBundle(raw: unknown): MemoryBundle {
    if (!isRecord(raw)) {
      throw new Error('记忆包格式非法：顶层必须为对象');
    }
    if (raw.format !== 'gms-memory-bundle') {
      throw new Error('记忆包格式非法：format 不匹配');
    }
    if (raw.version !== 1) {
      throw new Error(`记忆包版本不受支持：${String(raw.version)}`);
    }
    if (!isRecord(raw.gradient)) {
      throw new Error('记忆包格式非法：gradient 必须为对象');
    }
    for (const [layerId, items] of Object.entries(raw.gradient)) {
      if (!Array.isArray(items)) {
        throw new Error(`记忆包格式非法：gradient.${layerId} 必须为数组`);
      }
    }

    let skill: Record<string, GradientLayerItem[]> | null = null;
    if (raw.skill !== null && raw.skill !== undefined) {
      if (!isRecord(raw.skill)) {
        throw new Error('记忆包格式非法：skill 必须为对象或 null');
      }
      for (const [layerId, items] of Object.entries(raw.skill)) {
        if (!Array.isArray(items)) {
          throw new Error(`记忆包格式非法：skill.${layerId} 必须为数组`);
        }
      }
      skill = raw.skill as Record<string, GradientLayerItem[]>;
    }

    let permanent: PermanentMemoryData | null = null;
    if (raw.permanent !== null && raw.permanent !== undefined) {
      if (!isRecord(raw.permanent)) {
        throw new Error('记忆包格式非法：permanent 必须为对象或 null');
      }
      permanent = raw.permanent as unknown as PermanentMemoryData;
    }

    let contextSlices: ContextSlice[] | null = null;
    if (raw.context_slices !== null && raw.context_slices !== undefined) {
      if (!Array.isArray(raw.context_slices)) {
        throw new Error('记忆包格式非法：context_slices 必须为数组或 null');
      }
      contextSlices = raw.context_slices as ContextSlice[];
    }

    return {
      format: 'gms-memory-bundle',
      version: 1,
      exported_at:
        typeof raw.exported_at === 'number' && !Number.isNaN(raw.exported_at)
          ? raw.exported_at
          : Date.now(),
      gradient: raw.gradient as Record<string, GradientLayerItem[]>,
      skill,
      permanent,
      context_slices: contextSlices,
    };
  }
}
