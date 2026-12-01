// MV Studio 核心專案資料模型（零外部依賴 · Node 24 原生 TypeScript）

export type AspectMode = '9:16' | '16:9';

export type MediaKind = 'video' | 'image' | 'audio';

export type FlashType = 'none' | 'white' | 'gold';

export type TransitionType = 'none' | 'cross_dissolve' | 'dip_black';

export type SubtitleKind = 'zh' | 'tw' | 'classical' | 'echo1' | 'echo2';

export interface WheelPoint {
  x: number; // -1..1
  y: number; // -1..1
}

export interface ColorGrade {
  /** 內建色票名稱：none / cold / warm / epic_gold / bright_red / desat / warm_film / teal_orange / cool_night / mono */
  look: string;
  lookIntensity: number; // 0..1
  exposure: number;      // -2..2 stops
  contrast: number;      // -50..50
  saturation: number;    // -100..100
  temperature: number;   // -50..50
  tint: number;          // -50..50
  shadows: WheelPoint;
  midtones: WheelPoint;
  highlights: WheelPoint;
  off: boolean;
}

export interface MediaAsset {
  id: string;
  name: string;
  kind: MediaKind;
  /** 主畫幅 9:16 路徑（或音樂檔路徑） */
  path9x16?: string;
  /** 成對原生 16:9 路徑 */
  path16x9?: string;
  /** 靜態關鍵幀參考路徑（供強制推鏡靜態圖卡或無影片檔時使用） */
  still9x16?: string;
  still16x9?: string;
  /** 是否強制使用靜態圖緩推（例如主標題卡、QR 片尾卡） */
  forceStill?: boolean;
  duration: number;
  width?: number;
  height?: number;
  fps?: number;
  tags: string[];
  note: string;
}

export interface ClipOverlay {
  file9x16?: string;
  file16x9?: string;
  inOffset: number;
  outOffset: number;
}

export interface VideoClip {
  id: string;
  /** 對應 MediaAsset.id，或 'BLACK' 表示純黑屏息段 */
  assetId: string;
  /** 畫面軌道（預設 'V1'） */
  trackId: string;
  /** 時間軸起點（秒） */
  start: number;
  /** 時間軸時長（秒） */
  duration: number;
  /** 素材入點（秒） */
  sourceStart: number;
  /** 播放倍率（1.0 = 正常，0.65 = 慢動作） */
  speed: number;
  /** 緩推縮放量（0..0.15） */
  zoom: number;
  /** 是否為純黑屏息段 */
  isBlack?: boolean;
  /** 是否慢動作優先 */
  slow?: boolean;
  /** 重擊 2 格瞬閃 */
  flash: FlashType;
  fadeIn: number;
  fadeOut: number;
  transitionIn: TransitionType;
  transitionDuration: number;
  grade: ColorGrade;
  overlay?: ClipOverlay;
  label?: string;
}

export interface SubtitleCue {
  id: string;
  start: number;
  end: number;
  kind: SubtitleKind;
  main: string;
  sub: string;
  tailo: string;
}

export interface TimelineMarker {
  id: string;
  time: number;
  label: string;
  color: string;
  kind: 'core_hit' | 'section' | 'note';
}

export interface MusicAnalysis {
  audioPath: string;
  duration: number;
  bpm: number;
  barPhase: number;
  beats: number[];
  energy: number[];
  /** 波形峰値（0..1），約每 0.05s 一點供 Canvas 瞬間繪製 */
  peaks: number[];
  peaksPerSec: number;
}

export interface TelemetryReport {
  totalDuration: number;
  clipCount: number;
  uniqueAssetsUsed: number;
  adjacentDuplicates: Array<{ index: number; clipId: string; assetId: string; time: number }>;
  nonCallbackRepeats: Array<{ assetId: string; clipIds: string[]; times: number[] }>;
  taggedRatioPct: number;
  taggedLabel: string;
  forbiddenSubHits: Array<{ cueId: string; badWord: string; text: string }>;
}

export interface Project {
  id: string;
  name: string;
  version: number;
  aspect: AspectMode;
  fps: number;
  duration: number;
  audioPath: string;
  /** 主題佔比計算用標籤（如 'hero' 計算主打鏡頭佔比） */
  focusTag: string;
  focusTagLabel: string;
  /** 允許快速回放蒙太奇重複區間（選填） */
  callbackRange?: { start: number; end: number };
  /** 字幕禁用字防呆清單（選填，匯出時自動攔截錯字） */
  forbiddenSubWords: string[];
  /** 金色高亮關鍵詞 */
  goldHighlights: string[];
  inPoint: number | null;
  outPoint: number | null;
  assets: MediaAsset[];
  clips: VideoClip[];
  subtitles: SubtitleCue[];
  markers: TimelineMarker[];
  musicAnalysis?: MusicAnalysis;
  updatedAt: string;
}

export interface AgentPresence {
  agentName: string;
  action: string;
  time: number;
  clipId?: string;
  updatedAt: number;
}

export function defaultGrade(look = 'none'): ColorGrade {
  return {
    look,
    lookIntensity: 1.0,
    exposure: 0,
    contrast: 0,
    saturation: 0,
    temperature: 0,
    tint: 0,
    shadows: { x: 0, y: 0 },
    midtones: { x: 0, y: 0 },
    highlights: { x: 0, y: 0 },
    off: false,
  };
}

export function isGradeNeutral(g: ColorGrade): boolean {
  if (g.off) return true;
  return (
    (!g.look || g.look === 'none') &&
    Math.abs(g.exposure) < 1e-4 &&
    Math.abs(g.contrast) < 1e-4 &&
    Math.abs(g.saturation) < 1e-4 &&
    Math.abs(g.temperature) < 1e-4 &&
    Math.abs(g.tint) < 1e-4 &&
    Math.abs(g.shadows.x) < 1e-4 &&
    Math.abs(g.shadows.y) < 1e-4 &&
    Math.abs(g.midtones.x) < 1e-4 &&
    Math.abs(g.midtones.y) < 1e-4 &&
    Math.abs(g.highlights.x) < 1e-4 &&
    Math.abs(g.highlights.y) < 1e-4
  );
}
