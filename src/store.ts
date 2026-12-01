// 專案狀態機：Undo/Redo 歷史堆疊、零重複與主題佔比即時監控、SSE 廣播與 AI 游標

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type http from 'node:http';
import type {
  AgentPresence,
  AspectMode,
  ColorGrade,
  FlashType,
  MediaAsset,
  Project,
  SubtitleCue,
  TelemetryReport,
  TimelineMarker,
  TransitionType,
  VideoClip,
} from './schema.ts';
import { defaultGrade } from './schema.ts';

interface HistoryEntry {
  label: string;
  timestamp: string;
  snapshot: Project;
}

export interface ExportJob {
  id: string;
  status: 'running' | 'done' | 'error';
  progress: number; // 0..100
  message: string;
  outputPath?: string;
  outputUrl?: string;
  startedAt: string;
  finishedAt?: string;
  error?: string;
}

function deepClone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

export function computeTelemetry(project: Project): TelemetryReport {
  const sorted = [...project.clips].sort((a, b) => a.start - b.start);
  const assetById = new Map<string, MediaAsset>(project.assets.map((a) => [a.id, a]));
  const adjacentDuplicates: TelemetryReport['adjacentDuplicates'] = [];
  const usedNonCallback = new Map<string, { clipIds: string[]; times: number[] }>();
  const uniqueAssets = new Set<string>();

  let totalDur = 0;
  let taggedDur = 0;

  for (let i = 0; i < sorted.length; i++) {
    const c = sorted[i];
    totalDur += c.duration;
    if (c.isBlack || c.assetId === 'BLACK') continue;

    uniqueAssets.add(c.assetId);

    if (i > 0) {
      const prev = sorted[i - 1];
      if (!prev.isBlack && prev.assetId === c.assetId) {
        adjacentDuplicates.push({
          index: i,
          clipId: c.id,
          assetId: c.assetId,
          time: Number(c.start.toFixed(2)),
        });
      }
    }

    const cb = project.callbackRange;
    const inCallback = cb ? c.start >= cb.start - 0.05 && c.start < cb.end + 0.05 : false;
    if (!inCallback) {
      const rec = usedNonCallback.get(c.assetId) ?? { clipIds: [], times: [] };
      rec.clipIds.push(c.id);
      rec.times.push(Number(c.start.toFixed(2)));
      usedNonCallback.set(c.assetId, rec);
    }

    const asset = assetById.get(c.assetId);
    if (asset && project.focusTag && asset.tags.includes(project.focusTag)) {
      taggedDur += c.duration;
    }
  }

  const nonCallbackRepeats: TelemetryReport['nonCallbackRepeats'] = [];
  for (const [assetId, rec] of usedNonCallback.entries()) {
    if (rec.clipIds.length > 1) {
      nonCallbackRepeats.push({ assetId, clipIds: rec.clipIds, times: rec.times });
    }
  }

  const forbiddenSubHits: TelemetryReport['forbiddenSubHits'] = [];
  for (const cue of project.subtitles) {
    const text = `${cue.main} ${cue.sub}`;
    for (const bad of project.forbiddenSubWords) {
      if (bad && text.includes(bad)) {
        forbiddenSubHits.push({ cueId: cue.id, badWord: bad, text: cue.main });
      }
    }
  }

  return {
    totalDuration: Number(Math.max(project.duration, totalDur).toFixed(2)),
    clipCount: sorted.length,
    uniqueAssetsUsed: uniqueAssets.size,
    adjacentDuplicates,
    nonCallbackRepeats,
    taggedRatioPct: totalDur > 0 ? Number(((taggedDur / totalDur) * 100).toFixed(1)) : 0,
    taggedLabel: project.focusTagLabel || project.focusTag || '主題鏡頭',
    forbiddenSubHits,
  };
}

export class ProjectStore {
  public readonly projectsDir: string;
  private project: Project;
  private undoStack: HistoryEntry[] = [];
  private redoStack: HistoryEntry[] = [];
  private sseClients = new Set<http.ServerResponse>();
  private agentPresence: AgentPresence | null = null;
  private exportJobs = new Map<string, ExportJob>();
  private playhead = 0;

  constructor(projectsDir: string, initialProject: Project) {
    this.projectsDir = projectsDir;
    fs.mkdirSync(projectsDir, { recursive: true });
    this.project = initialProject;
  }

  public getProject(): Project {
    return this.project;
  }

  public getPlayhead(): number {
    return this.playhead;
  }

  public setPlayhead(t: number, broadcast = false, source = 'user'): void {
    this.playhead = Math.max(0, Math.min(this.project.duration || 600, t));
    if (broadcast) {
      this.emit('seek', { time: this.playhead, source });
    }
  }

  public getTelemetry(): TelemetryReport {
    return computeTelemetry(this.project);
  }

  public getAgentPresence(): AgentPresence | null {
    if (this.agentPresence && Date.now() - this.agentPresence.updatedAt > 15000) {
      this.agentPresence = null;
    }
    return this.agentPresence;
  }

  public notifyAgent(agentName: string, action: string, time: number, clipId?: string): void {
    this.agentPresence = {
      agentName,
      action,
      time: Number(Math.max(0, time).toFixed(2)),
      clipId,
      updatedAt: Date.now(),
    };
    this.emit('agent_cursor', this.agentPresence);
  }

  public getHistorySummary(): { canUndo: boolean; canRedo: boolean; undoLabels: string[]; redoLabels: string[] } {
    return {
      canUndo: this.undoStack.length > 0,
      canRedo: this.redoStack.length > 0,
      undoLabels: this.undoStack.slice(-15).map((h) => h.label),
      redoLabels: this.redoStack.slice(-15).map((h) => h.label),
    };
  }

  public getStateEnvelope(): Record<string, unknown> {
    return {
      project: this.project,
      telemetry: this.getTelemetry(),
      history: this.getHistorySummary(),
      agentPresence: this.getAgentPresence(),
      playhead: this.playhead,
      projects: this.listSavedProjects(),
    };
  }

  public addSseClient(res: http.ServerResponse): void {
    this.sseClients.add(res);
    res.on('close', () => {
      this.sseClients.delete(res);
    });
  }

  public emit(event: string, payload: unknown): void {
    const data = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of this.sseClients) {
      try {
        res.write(data);
      } catch {
        this.sseClients.delete(res);
      }
    }
  }

  public saveToDisk(): string {
    fs.mkdirSync(this.projectsDir, { recursive: true });
    const safeId = this.project.id.replace(/[^a-zA-Z0-9_-]/g, '_');
    const file = path.join(this.projectsDir, `${safeId}.mvproj.json`);
    this.project.updatedAt = new Date().toISOString();
    fs.writeFileSync(file, JSON.stringify(this.project, null, 2), 'utf8');
    return file;
  }

  public listSavedProjects(): Array<{ id: string; name: string; file: string; updatedAt: string }> {
    if (!fs.existsSync(this.projectsDir)) return [];
    const files = fs.readdirSync(this.projectsDir).filter((f) => f.endsWith('.mvproj.json'));
    const list: Array<{ id: string; name: string; file: string; updatedAt: string }> = [];
    for (const f of files) {
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(this.projectsDir, f), 'utf8')) as Partial<Project>;
        list.push({
          id: raw.id || f.replace('.mvproj.json', ''),
          name: raw.name || f,
          file: f,
          updatedAt: raw.updatedAt || '',
        });
      } catch {
        // skip corrupted file
      }
    }
    return list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  public loadProjectById(id: string): Project {
    const safeId = id.replace(/[^a-zA-Z0-9_-]/g, '_');
    const file = path.join(this.projectsDir, `${safeId}.mvproj.json`);
    if (!fs.existsSync(file)) throw new Error(`找不到專案檔：${safeId}`);
    const loaded = JSON.parse(fs.readFileSync(file, 'utf8')) as Project;
    this.project = loaded;
    this.undoStack = [];
    this.redoStack = [];
    this.playhead = 0;
    this.emit('state_changed', { reason: 'load_project', state: this.getStateEnvelope() });
    return this.project;
  }

  public setProject(proj: Project, save = true): void {
    this.project = proj;
    this.undoStack = [];
    this.redoStack = [];
    this.playhead = 0;
    if (save) this.saveToDisk();
    this.emit('state_changed', { reason: 'set_project', state: this.getStateEnvelope() });
  }

  /** 包裝所有可還原的剪輯修改 */
  public mutate<T>(label: string, fn: (p: Project) => T, agentMeta?: { name: string; time?: number; clipId?: string }): T {
    const before = deepClone(this.project);
    const result = fn(this.project);
    this.project.clips.sort((a, b) => a.start - b.start);
    this.project.subtitles.sort((a, b) => a.start - b.start);
    this.project.markers.sort((a, b) => a.time - b.time);

    // 重新計算總長度（至少保留音檔長度）
    const maxClipEnd = this.project.clips.reduce((mx, c) => Math.max(mx, c.start + c.duration), 0);
    const audioDur = this.project.musicAnalysis?.duration ?? 0;
    this.project.duration = Number(Math.max(audioDur, maxClipEnd, 1).toFixed(3));
    this.project.updatedAt = new Date().toISOString();

    this.undoStack.push({ label, timestamp: new Date().toISOString(), snapshot: before });
    if (this.undoStack.length > 100) this.undoStack.shift();
    this.redoStack = [];

    this.saveToDisk();
    if (agentMeta) {
      this.notifyAgent(agentMeta.name, label, agentMeta.time ?? this.playhead, agentMeta.clipId);
    }
    this.emit('state_changed', { reason: label, state: this.getStateEnvelope() });
    return result;
  }

  public undo(agentName?: string): boolean {
    const entry = this.undoStack.pop();
    if (!entry) return false;
    this.redoStack.push({
      label: entry.label,
      timestamp: new Date().toISOString(),
      snapshot: deepClone(this.project),
    });
    this.project = entry.snapshot;
    this.saveToDisk();
    if (agentName) this.notifyAgent(agentName, `復原：${entry.label}`, this.playhead);
    this.emit('state_changed', { reason: `undo:${entry.label}`, state: this.getStateEnvelope() });
    return true;
  }

  public redo(agentName?: string): boolean {
    const entry = this.redoStack.pop();
    if (!entry) return false;
    this.undoStack.push({
      label: entry.label,
      timestamp: new Date().toISOString(),
      snapshot: deepClone(this.project),
    });
    this.project = entry.snapshot;
    this.saveToDisk();
    if (agentName) this.notifyAgent(agentName, `重做：${entry.label}`, this.playhead);
    this.emit('state_changed', { reason: `redo:${entry.label}`, state: this.getStateEnvelope() });
    return true;
  }

  // ===== 高階原子剪輯指令（UI REST API 與 MCP 工具共用）=====

  public setAspect(aspect: AspectMode, agentName?: string): void {
    this.mutate(`切換畫幅 ${aspect}`, (p) => {
      p.aspect = aspect;
    }, agentName ? { name: agentName } : undefined);
  }

  public addAsset(asset: MediaAsset, agentName?: string): MediaAsset {
    return this.mutate(
      `匯入素材 ${asset.id}`,
      (p) => {
        const existing = p.assets.find((a) => a.id === asset.id);
        if (existing) {
          Object.assign(existing, asset);
          return existing;
        }
        p.assets.push(asset);
        return asset;
      },
      agentName ? { name: agentName } : undefined
    );
  }

  public setAudioTrack(audioPath: string, musicAnalysis?: Project['musicAnalysis']): void {
    this.mutate('更新歌曲音軌', (p) => {
      p.audioPath = audioPath;
      p.musicAnalysis = musicAnalysis;
      if (musicAnalysis?.duration) {
        p.duration = Math.max(p.duration, musicAnalysis.duration);
      }
    });
  }

  public setInOut(inPoint: number | null, outPoint: number | null, agentName?: string): void {
    this.mutate('設定進出點 (In/Out)', (p) => {
      p.inPoint = inPoint !== null ? Math.max(0, Number(inPoint.toFixed(3))) : null;
      p.outPoint = outPoint !== null ? Math.max(0, Number(outPoint.toFixed(3))) : null;
    }, agentName ? { name: agentName, time: inPoint ?? outPoint ?? 0 } : undefined);
  }

  public addClip(
    params: {
      assetId: string;
      start: number;
      duration: number;
      sourceStart?: number;
      look?: string;
      flash?: FlashType;
      isBlack?: boolean;
    },
    agentName?: string
  ): VideoClip {
    const id = `clip_${crypto.randomBytes(4).toString('hex')}`;
    return this.mutate(
      `新增鏡頭 ${params.assetId}`,
      (p) => {
        const clip: VideoClip = {
          id,
          assetId: params.assetId,
          trackId: 'V1',
          start: Math.max(0, Number(params.start.toFixed(3))),
          duration: Math.max(0.08, Number(params.duration.toFixed(3))),
          sourceStart: Math.max(0, Number((params.sourceStart ?? 0).toFixed(3))),
          speed: 1.0,
          zoom: 0.05,
          isBlack: params.isBlack || params.assetId === 'BLACK',
          flash: params.flash ?? 'none',
          fadeIn: 0,
          fadeOut: 0,
          transitionIn: 'none',
          transitionDuration: 0.3,
          grade: defaultGrade(params.look ?? 'none'),
        };
        p.clips.push(clip);
        return clip;
      },
      agentName ? { name: agentName, time: params.start, clipId: id } : undefined
    );
  }

  public updateClip(
    clipId: string,
    patch: Partial<{
      assetId: string;
      start: number;
      duration: number;
      sourceStart: number;
      speed: number;
      zoom: number;
      slow: boolean;
      isBlack: boolean;
      flash: FlashType;
      fadeIn: number;
      fadeOut: number;
      transitionIn: TransitionType;
      transitionDuration: number;
      grade: Partial<ColorGrade>;
      label: string;
    }>,
    label = '更新鏡頭屬性',
    agentName?: string
  ): VideoClip {
    let targetTime = 0;
    const updated = this.mutate(
      label,
      (p) => {
        const clip = p.clips.find((c) => c.id === clipId);
        if (!clip) throw new Error(`找不到鏡頭 ${clipId}`);
        if (patch.assetId !== undefined) {
          clip.assetId = patch.assetId;
          clip.isBlack = patch.assetId === 'BLACK';
        }
        if (patch.start !== undefined) clip.start = Math.max(0, Number(patch.start.toFixed(3)));
        if (patch.duration !== undefined) clip.duration = Math.max(0.04, Number(patch.duration.toFixed(3)));
        if (patch.sourceStart !== undefined) clip.sourceStart = Math.max(0, Number(patch.sourceStart.toFixed(3)));
        if (patch.speed !== undefined) clip.speed = Math.max(0.25, Math.min(4.0, Number(patch.speed.toFixed(3))));
        if (patch.zoom !== undefined) clip.zoom = Math.max(0, Math.min(0.2, Number(patch.zoom.toFixed(3))));
        if (patch.slow !== undefined) clip.slow = patch.slow;
        if (patch.isBlack !== undefined) clip.isBlack = patch.isBlack;
        if (patch.flash !== undefined) clip.flash = patch.flash;
        if (patch.fadeIn !== undefined) clip.fadeIn = Math.max(0, Number(patch.fadeIn.toFixed(3)));
        if (patch.fadeOut !== undefined) clip.fadeOut = Math.max(0, Number(patch.fadeOut.toFixed(3)));
        if (patch.transitionIn !== undefined) clip.transitionIn = patch.transitionIn;
        if (patch.transitionDuration !== undefined) {
          clip.transitionDuration = Math.max(0.08, Math.min(2.0, Number(patch.transitionDuration.toFixed(3))));
        }
        if (patch.label !== undefined) clip.label = patch.label;
        if (patch.grade) {
          clip.grade = {
            ...clip.grade,
            ...patch.grade,
            shadows: patch.grade.shadows ? { ...clip.grade.shadows, ...patch.grade.shadows } : clip.grade.shadows,
            midtones: patch.grade.midtones ? { ...clip.grade.midtones, ...patch.grade.midtones } : clip.grade.midtones,
            highlights: patch.grade.highlights
              ? { ...clip.grade.highlights, ...patch.grade.highlights }
              : clip.grade.highlights,
          };
        }
        targetTime = clip.start;
        return deepClone(clip);
      },
      agentName ? { name: agentName, time: targetTime, clipId } : undefined
    );
    return updated;
  }

  public splitClipAt(timeSec: number, clipId?: string, agentName?: string): { left: VideoClip; right: VideoClip } {
    return this.mutate(
      `於 ${timeSec.toFixed(2)}s 切分鏡頭`,
      (p) => {
        const clip = clipId
          ? p.clips.find((c) => c.id === clipId)
          : p.clips.find((c) => timeSec > c.start + 0.08 && timeSec < c.start + c.duration - 0.08);
        if (!clip) throw new Error(`於 ${timeSec.toFixed(2)}s 找不到可切分的鏡頭`);
        const offset = timeSec - clip.start;
        if (offset < 0.08 || clip.duration - offset < 0.08) {
          throw new Error('切分點過於靠近鏡頭邊界');
        }
        const origDur = clip.duration;
        clip.duration = Number(offset.toFixed(3));
        const right: VideoClip = {
          ...deepClone(clip),
          id: `clip_${crypto.randomBytes(4).toString('hex')}`,
          start: Number(timeSec.toFixed(3)),
          duration: Number((origDur - offset).toFixed(3)),
          sourceStart: Number((clip.sourceStart + offset * clip.speed).toFixed(3)),
          flash: 'none',
          fadeIn: 0,
        };
        clip.fadeOut = 0;
        p.clips.push(right);
        return { left: deepClone(clip), right: deepClone(right) };
      },
      agentName ? { name: agentName, time: timeSec, clipId } : undefined
    );
  }

  public deleteClips(clipIds: string[], ripple = false, agentName?: string): number {
    const idSet = new Set(clipIds);
    return this.mutate(
      ripple ? `波紋刪除 ${clipIds.length} 個鏡頭` : `刪除 ${clipIds.length} 個鏡頭`,
      (p) => {
        const removed = p.clips.filter((c) => idSet.has(c.id)).sort((a, b) => a.start - b.start);
        if (removed.length === 0) return 0;
        p.clips = p.clips.filter((c) => !idSet.has(c.id));
        if (ripple) {
          for (const r of [...removed].reverse()) {
            for (const c of p.clips) {
              if (c.start >= r.start + r.duration - 0.001) {
                c.start = Number(Math.max(0, c.start - r.duration).toFixed(3));
              }
            }
          }
        }
        return removed.length;
      },
      agentName ? { name: agentName, time: this.playhead } : undefined
    );
  }

  /** 對拍自動剪輯（支援指定區間與每幾拍切一刀，自動迴避相鄰重複鏡頭） */
  public cutToBeats(
    opts: {
      start?: number;
      end?: number;
      beatsPerCut?: number;
      assetIds?: string[];
      look?: string;
      flashOnDownbeat?: boolean;
    },
    agentName?: string
  ): { createdCount: number; bpm: number } {
    const analysis = this.project.musicAnalysis;
    if (!analysis || analysis.beats.length < 2) {
      throw new Error('目前專案尚未完成節拍分析，請先分析音軌');
    }
    const beatsPerCut = Math.max(1, Math.min(16, Math.round(opts.beatsPerCut ?? 4)));
    const startSec = opts.start ?? this.project.inPoint ?? 0;
    const endSec = opts.end ?? this.project.outPoint ?? analysis.duration;

    const pool = (
      opts.assetIds && opts.assetIds.length > 0
        ? opts.assetIds
        : this.project.assets.filter((a) => a.kind !== 'audio').map((a) => a.id)
    ).filter((id) => id !== 'BLACK');
    if (pool.length === 0) throw new Error('沒有可用的影像素材');

    // 從小節相位對齊的拍點挑選切點
    const grid: number[] = [];
    for (let i = analysis.barPhase; i < analysis.beats.length; i += beatsPerCut) {
      const bt = analysis.beats[i];
      if (bt >= startSec - 0.02 && bt <= endSec + 0.02) {
        grid.push(Number(bt.toFixed(3)));
      }
    }
    if (grid.length === 0 || grid[0] > startSec + 0.25) grid.unshift(Number(startSec.toFixed(3)));
    if (grid[grid.length - 1] < endSec - 0.25) grid.push(Number(endSec.toFixed(3)));

    let createdCount = 0;
    this.mutate(
      `對拍快剪 (${startSec.toFixed(1)}s-${endSec.toFixed(1)}s · 每 ${beatsPerCut} 拍)`,
      (p) => {
        // 移除與此區間完全重疊的舊鏡頭
        p.clips = p.clips.filter((c) => c.start + c.duration <= startSec + 0.05 || c.start >= endSec - 0.05);
        let prevAsset = '';
        for (let i = 0; i < grid.length - 1; i++) {
          const s = grid[i];
          const e = grid[i + 1];
          const dur = Number((e - s).toFixed(3));
          if (dur < 0.2) continue;
          let assetId = pool[i % pool.length];
          if (assetId === prevAsset && pool.length > 1) {
            assetId = pool[(i + 1) % pool.length];
          }
          prevAsset = assetId;
          p.clips.push({
            id: `clip_${crypto.randomBytes(4).toString('hex')}`,
            assetId,
            trackId: 'V1',
            start: s,
            duration: dur,
            sourceStart: 0,
            speed: 1.0,
            zoom: 0.05,
            flash: opts.flashOnDownbeat && i % 4 === 0 ? 'gold' : 'none',
            fadeIn: 0,
            fadeOut: 0,
            transitionIn: 'none',
            transitionDuration: 0.3,
            grade: defaultGrade(opts.look ?? 'none'),
          });
          createdCount++;
        }
      },
      agentName ? { name: agentName, time: startSec } : undefined
    );

    return { createdCount, bpm: analysis.bpm };
  }

  public upsertSubtitle(cue: Omit<SubtitleCue, 'id'> & { id?: string }, agentName?: string): SubtitleCue {
    const id = cue.id || `sub_${crypto.randomBytes(4).toString('hex')}`;
    return this.mutate(
      `編輯字幕「${cue.main.slice(0, 12)}」`,
      (p) => {
        const existing = p.subtitles.find((s) => s.id === id);
        const next: SubtitleCue = {
          id,
          start: Math.max(0, Number(cue.start.toFixed(3))),
          end: Math.max(cue.start + 0.15, Number(cue.end.toFixed(3))),
          kind: cue.kind,
          main: cue.main,
          sub: cue.sub || '',
          tailo: cue.tailo || '',
        };
        if (existing) {
          Object.assign(existing, next);
        } else {
          p.subtitles.push(next);
        }
        return next;
      },
      agentName ? { name: agentName, time: cue.start } : undefined
    );
  }

  public deleteSubtitle(id: string, agentName?: string): boolean {
    let removed = false;
    this.mutate(
      '刪除字幕',
      (p) => {
        const before = p.subtitles.length;
        p.subtitles = p.subtitles.filter((s) => s.id !== id);
        removed = p.subtitles.length < before;
      },
      agentName ? { name: agentName, time: this.playhead } : undefined
    );
    return removed;
  }

  public setMarker(marker: Omit<TimelineMarker, 'id'> & { id?: string }, agentName?: string): TimelineMarker {
    const id = marker.id || `mk_${crypto.randomBytes(4).toString('hex')}`;
    return this.mutate(
      `標記「${marker.label}」@${marker.time.toFixed(2)}s`,
      (p) => {
        const existing = p.markers.find((m) => m.id === id);
        const next: TimelineMarker = {
          id,
          time: Math.max(0, Number(marker.time.toFixed(3))),
          label: marker.label,
          color: marker.color || '#f5b942',
          kind: marker.kind || 'note',
        };
        if (existing) Object.assign(existing, next);
        else p.markers.push(next);
        return next;
      },
      agentName ? { name: agentName, time: marker.time } : undefined
    );
  }

  public deleteMarker(id: string, agentName?: string): boolean {
    let ok = false;
    this.mutate(
      '刪除標記',
      (p) => {
        const before = p.markers.length;
        p.markers = p.markers.filter((m) => m.id !== id);
        ok = p.markers.length < before;
      },
      agentName ? { name: agentName, time: this.playhead } : undefined
    );
    return ok;
  }

  // ===== 算圖任務追蹤 =====

  public registerExportJob(job: ExportJob): void {
    this.exportJobs.set(job.id, job);
    this.emit('export_progress', job);
  }

  public updateExportJob(id: string, patch: Partial<ExportJob>): void {
    const job = this.exportJobs.get(id);
    if (!job) return;
    Object.assign(job, patch);
    this.emit('export_progress', job);
  }

  public getExportJob(id: string): ExportJob | undefined {
    return this.exportJobs.get(id);
  }

  public listExportJobs(): ExportJob[] {
    return [...this.exportJobs.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }
}
