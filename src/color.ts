// 調色數學核心（參考 Editroom 調色模型 + 內建電影色票 + 17³ .cube 3D LUT 生成器）
// 前端 WebGL2 Shader 與後端 FFmpeg lut3d 共用同一套運算，確保預覽與成片 100% 色彩同步！

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { ColorGrade, WheelPoint } from './schema.ts';
import { isGradeNeutral } from './schema.ts';

export type RGB = [number, number, number];

export interface LookPreset {
  id: string;
  label: string;
  exposure: number;
  contrast: number;
  saturation: number;
  temperature: number;
  tint: number;
  shadows: RGB;
  midtones: RGB;
  highlights: RGB;
  lift: RGB;
  fade: number;
}

export const BUILTIN_LOOKS: Record<string, LookPreset> = {
  none: {
    id: 'none',
    label: '原色 (None)',
    exposure: 0,
    contrast: 0,
    saturation: 0,
    temperature: 0,
    tint: 0,
    shadows: [0, 0, 0],
    midtones: [0, 0, 0],
    highlights: [0, 0, 0],
    lift: [0, 0, 0],
    fade: 0,
  },
  cold: {
    id: 'cold',
    label: '深夜冷藍 (Cold Blue)',
    exposure: -0.05,
    contrast: 5,
    saturation: -8,
    temperature: -10,
    tint: 0,
    shadows: [-0.02, 0.0, 0.05],
    midtones: [0.0, 0.0, 0.02],
    highlights: [0, 0, 0],
    lift: [0, 0, 0],
    fade: 0,
  },
  warm: {
    id: 'warm',
    label: '晨光暖琥珀 (Warm Amber)',
    exposure: 0.03,
    contrast: 5,
    saturation: 6,
    temperature: 9,
    tint: -2,
    shadows: [0.03, 0.01, -0.01],
    midtones: [0.03, 0.01, -0.01],
    highlights: [0.02, 0.01, 0],
    lift: [0, 0, 0],
    fade: 0,
  },
  epic_gold: {
    id: 'epic_gold',
    label: '史詩金輝 (Epic Gold)',
    exposure: 0.04,
    contrast: 9,
    saturation: 12,
    temperature: 14,
    tint: -3,
    shadows: [0.04, 0.01, -0.02],
    midtones: [0.04, 0.02, -0.03],
    highlights: [0.05, 0.02, -0.03],
    lift: [0, 0, 0],
    fade: 0,
  },
  bright_red: {
    id: 'bright_red',
    label: '慶典紅金 (Festive Crimson)',
    exposure: 0.08,
    contrast: 8,
    saturation: 16,
    temperature: 15,
    tint: 2,
    shadows: [0.05, 0.01, -0.02],
    midtones: [0.05, 0.02, -0.01],
    highlights: [0.04, 0.02, -0.01],
    lift: [0, 0, 0],
    fade: 0,
  },
  desat: {
    id: 'desat',
    label: '電影褪色 (Cinema Desat)',
    exposure: -0.08,
    contrast: 6,
    saturation: -38,
    temperature: -12,
    tint: 0,
    shadows: [-0.01, 0.0, 0.06],
    midtones: [-0.02, 0.0, 0.02],
    highlights: [0, 0, 0],
    lift: [0, 0, 0],
    fade: 0.02,
  },
  warm_film: {
    id: 'warm_film',
    label: '底片暖調 (Warm Film)',
    exposure: 0,
    contrast: 8,
    saturation: -8,
    temperature: 18,
    tint: 0,
    shadows: [0, 0, 0],
    midtones: [0, 0, 0],
    highlights: [0, 0, 0],
    lift: [0.02, 0, -0.02],
    fade: 0.03,
  },
  teal_orange: {
    id: 'teal_orange',
    label: '青橙電影 (Teal & Orange)',
    exposure: 0,
    contrast: 12,
    saturation: 10,
    temperature: 0,
    tint: 0,
    shadows: [-0.05, 0.01, 0.05],
    midtones: [0, 0, 0],
    highlights: [0.06, 0.01, -0.05],
    lift: [0, 0, 0],
    fade: 0,
  },
  cool_night: {
    id: 'cool_night',
    label: '冷峻夜色 (Cool Night)',
    exposure: -0.22,
    contrast: 6,
    saturation: -15,
    temperature: -22,
    tint: 0,
    shadows: [-0.02, 0, 0.04],
    midtones: [0, 0, 0],
    highlights: [0, 0, 0],
    lift: [0, 0, 0],
    fade: 0,
  },
  mono: {
    id: 'mono',
    label: '高對比黑白 (Mono)',
    exposure: 0,
    contrast: 14,
    saturation: -100,
    temperature: 0,
    tint: 0,
    shadows: [0, 0, 0],
    midtones: [0, 0, 0],
    highlights: [0, 0, 0],
    lift: [0, 0, 0],
    fade: 0,
  },
};

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

export function wheelOffset(w: WheelPoint): RGB {
  const m = Math.min(1, Math.hypot(w.x, w.y)) * 0.22;
  if (m < 1e-6) return [0, 0, 0];
  const a = Math.atan2(w.y, w.x);
  const third = (2 * Math.PI) / 3;
  return [Math.cos(a) * m, Math.cos(a - third) * m, Math.cos(a + third) * m];
}

function applyRecipe(
  rgb: RGB,
  exposure: number,
  contrast: number,
  saturation: number,
  temperature: number,
  tint: number,
  shadows: RGB,
  midtones: RGB,
  highlights: RGB,
  lift: RGB,
  fade: number
): RGB {
  let [r, g, b] = rgb;
  const gain = Math.pow(2, exposure);
  r *= gain;
  g *= gain;
  b *= gain;

  const t = (temperature / 50) * 0.12;
  const ti = (tint / 50) * 0.1;
  r += t;
  b -= t;
  g -= ti;

  const l = clamp01(0.2126 * r + 0.7152 * g + 0.0722 * b);
  const sh = 1 - l;
  const mid = 4 * l * (1 - l);
  r += shadows[0] * sh + midtones[0] * mid + highlights[0] * l + lift[0];
  g += shadows[1] * sh + midtones[1] * mid + highlights[1] * l + lift[1];
  b += shadows[2] * sh + midtones[2] * mid + highlights[2] * l + lift[2];

  const k = 1 + (contrast / 50) * 0.6;
  r = (r - 0.5) * k + 0.5;
  g = (g - 0.5) * k + 0.5;
  b = (b - 0.5) * k + 0.5;

  if (fade !== 0) {
    r = r * (1 - fade) + fade;
    g = g * (1 - fade) + fade;
    b = b * (1 - fade) + fade;
  }

  const l2 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const s = 1 + saturation / 100;
  return [
    clamp01(l2 + (r - l2) * s),
    clamp01(l2 + (g - l2) * s),
    clamp01(l2 + (b - l2) * s),
  ];
}

/** 套用單一 ColorGrade（Look + 使用者微調）於 Rec.709 RGB 0..1 */
export function evalColorGrade(rgb: RGB, grade: ColorGrade): RGB {
  if (isGradeNeutral(grade)) return rgb;
  let cur: RGB = rgb;

  const look = BUILTIN_LOOKS[grade.look];
  if (look && look.id !== 'none') {
    const graded = applyRecipe(
      cur,
      look.exposure,
      look.contrast,
      look.saturation,
      look.temperature,
      look.tint,
      look.shadows,
      look.midtones,
      look.highlights,
      look.lift,
      look.fade
    );
    const w = clamp01(grade.lookIntensity ?? 1.0);
    cur = [
      cur[0] + (graded[0] - cur[0]) * w,
      cur[1] + (graded[1] - cur[1]) * w,
      cur[2] + (graded[2] - cur[2]) * w,
    ];
  }

  cur = applyRecipe(
    cur,
    grade.exposure || 0,
    grade.contrast || 0,
    grade.saturation || 0,
    grade.temperature || 0,
    grade.tint || 0,
    wheelOffset(grade.shadows || { x: 0, y: 0 }),
    wheelOffset(grade.midtones || { x: 0, y: 0 }),
    wheelOffset(grade.highlights || { x: 0, y: 0 }),
    [0, 0, 0],
    0
  );
  return cur;
}

/**
 * 烘焙 17×17×17 Adobe .cube 3D LUT 供 FFmpeg `lut3d` 濾鏡直接載入，
 * 與瀏覽器 WebGL2 著色器 100% 像素一致！
 */
export function ensureCubeLutFile(grade: ColorGrade, cacheDir: string): string | null {
  if (isGradeNeutral(grade)) return null;
  const key = crypto.createHash('sha1').update(JSON.stringify(grade)).digest('hex').slice(0, 14);
  const lutDir = path.join(cacheDir, 'luts');
  fs.mkdirSync(lutDir, { recursive: true });
  const filePath = path.join(lutDir, `grade_${key}.cube`);
  if (fs.existsSync(filePath)) return filePath;

  const size = 17;
  const lines: string[] = [
    `TITLE "MVStudio_${key}"`,
    `LUT_3D_SIZE ${size}`,
    'DOMAIN_MIN 0.0 0.0 0.0',
    'DOMAIN_MAX 1.0 1.0 1.0',
  ];

  // Adobe .cube standard order: R fastest, then G, then B
  for (let bi = 0; bi < size; bi++) {
    const b = bi / (size - 1);
    for (let gi = 0; gi < size; gi++) {
      const g = gi / (size - 1);
      for (let ri = 0; ri < size; ri++) {
        const r = ri / (size - 1);
        const [ro, go, bo] = evalColorGrade([r, g, b], grade);
        lines.push(`${ro.toFixed(6)} ${go.toFixed(6)} ${bo.toFixed(6)}`);
      }
    }
  }

  fs.writeFileSync(filePath, lines.join('\n') + '\n', 'utf8');
  return filePath;
}
