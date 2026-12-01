// 原生 Streamable HTTP MCP Server（對齊 Editroom /mcp 設計 · 24 個原子級剪輯與視覺 QA 工具）
// 支援 Antigravity / Claude Code / Codex 直接即時操作時間軸，並透過 SSE 驅動前端 AI 游標動畫！

import crypto from 'node:crypto';
import path from 'node:path';
import type http from 'node:http';
import type { AspectMode, FlashType, SubtitleKind } from './schema.ts';
import { BUILTIN_LOOKS } from './color.ts';
import type { ProjectStore } from './store.ts';
import {
  buildContactSheetJpeg,
  exportFcpxml,
  extractFrameJpeg,
  resolveAssetFile,
  runBroadcastExport,
} from './exporter.ts';

interface JsonRpcReq {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const TOOL_DEFS: ToolDef[] = [
  {
    name: 'get_project',
    description: '取得目前 MV 專案總覽：畫幅、FPS、總長、所有鏡頭(clips)、標記(markers)、出入點(in/out)、防重複與主題佔比健康度報告(telemetry)。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_media',
    description: '搜尋或列出媒體庫中的成對 9:16 / 16:9 素材清單，可依關鍵字或標籤篩選。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜尋關鍵字（ID、名稱或分鏡備註）' },
        tag: { type: 'string', description: '標籤篩選（例如 hero、video、image）' },
      },
    },
  },
  {
    name: 'get_beats',
    description: '取得歌曲 BPM、小節第一拍相位(barPhase)、拍點時間陣列與每拍能量強度（可指定起訖秒數區間）。',
    inputSchema: {
      type: 'object',
      properties: {
        start: { type: 'number' },
        end: { type: 'number' },
      },
    },
  },
  {
    name: 'look_at_media',
    description: '視覺檢視單一素材：回傳 4 欄帶時間戳的 JPEG 接觸表(Contact Sheet)，一次看懂整支鏡頭再精準決定 sourceStart。',
    inputSchema: {
      type: 'object',
      required: ['assetId'],
      properties: {
        assetId: { type: 'string', description: '素材 ID（例如 DEMO_01）' },
        frames: { type: 'number', description: '抽幀格數（2..12，預設 8）' },
        aspect: { type: 'string', enum: ['9:16', '16:9'] },
      },
    },
  },
  {
    name: 'get_frame',
    description: '擷取時間軸指定秒數處的實際畫面 JPEG，供 AI 視覺驗收構圖、鏡頭銜接與主體位置。',
    inputSchema: {
      type: 'object',
      required: ['time'],
      properties: {
        time: { type: 'number', description: '時間軸秒數' },
        aspect: { type: 'string', enum: ['9:16', '16:9'] },
      },
    },
  },
  {
    name: 'list_looks',
    description: '列出所有內建電影調色色票(Look)清單。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'add_clip',
    description: '在主視訊軌 V1 新增一個鏡頭片段。',
    inputSchema: {
      type: 'object',
      required: ['assetId', 'start', 'duration'],
      properties: {
        assetId: { type: 'string', description: '素材 ID 或 BLACK（純黑屏息）' },
        start: { type: 'number' },
        duration: { type: 'number' },
        sourceStart: { type: 'number' },
        look: { type: 'string' },
        flash: { type: 'string', enum: ['none', 'white', 'gold'] },
      },
    },
  },
  {
    name: 'update_clip',
    description: '編輯既有鏡頭：替換素材(assetId)、移動起點(start)、調整時長(duration)、微調入點(sourceStart)、倍率(speed)、緩推(zoom)、淡入淡出(fadeIn/fadeOut)、2 格重擊閃光(flash)。',
    inputSchema: {
      type: 'object',
      required: ['clipId'],
      properties: {
        clipId: { type: 'string' },
        assetId: { type: 'string' },
        start: { type: 'number' },
        duration: { type: 'number' },
        sourceStart: { type: 'number' },
        speed: { type: 'number' },
        zoom: { type: 'number' },
        fadeIn: { type: 'number' },
        fadeOut: { type: 'number' },
        flash: { type: 'string', enum: ['none', 'white', 'gold'] },
        label: { type: 'string' },
      },
    },
  },
  {
    name: 'split_clip',
    description: '於指定秒數將該處的鏡頭一分為二（自動延續右側 sourceStart）。',
    inputSchema: {
      type: 'object',
      required: ['time'],
      properties: {
        time: { type: 'number' },
        clipId: { type: 'string' },
      },
    },
  },
  {
    name: 'delete_clips',
    description: '刪除指定鏡頭（可選 ripple=true 波紋補齊後方間隙）。',
    inputSchema: {
      type: 'object',
      required: ['clipIds'],
      properties: {
        clipIds: { type: 'array', items: { type: 'string' } },
        ripple: { type: 'boolean' },
      },
    },
  },
  {
    name: 'set_grade',
    description: '調整鏡頭色彩：套用內建電影色票(look)與強度、曝光/對比/飽和/色溫/色調，以及暗部/中間調/亮部三色輪。',
    inputSchema: {
      type: 'object',
      required: ['clipId'],
      properties: {
        clipId: { type: 'string' },
        look: { type: 'string' },
        lookIntensity: { type: 'number' },
        exposure: { type: 'number' },
        contrast: { type: 'number' },
        saturation: { type: 'number' },
        temperature: { type: 'number' },
        tint: { type: 'number' },
        off: { type: 'boolean' },
      },
    },
  },
  {
    name: 'cut_to_beats',
    description: '對拍自動剪輯：依歌曲 BPM 與小節第一拍自動排鏡，可指定起訖區間、每幾拍切一刀(beatsPerCut)、候選素材池與重拍金閃。',
    inputSchema: {
      type: 'object',
      properties: {
        start: { type: 'number' },
        end: { type: 'number' },
        beatsPerCut: { type: 'number', description: '每幾拍切一刀（預設 4 = 1 小節）' },
        assetIds: { type: 'array', items: { type: 'string' } },
        look: { type: 'string' },
        flashOnDownbeat: { type: 'boolean' },
      },
    },
  },
  {
    name: 'set_marker',
    description: '新增或更新時間軸標記（例如核心對點 core_hit、段落標記 section）。',
    inputSchema: {
      type: 'object',
      required: ['time', 'label'],
      properties: {
        id: { type: 'string' },
        time: { type: 'number' },
        label: { type: 'string' },
        color: { type: 'string' },
        kind: { type: 'string', enum: ['core_hit', 'section', 'note'] },
      },
    },
  },
  {
    name: 'delete_marker',
    description: '刪除時間軸標記。',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string' } },
    },
  },
  {
    name: 'list_subtitles',
    description: '列出雙層與拼音字幕清單（可篩選起訖秒數）。',
    inputSchema: {
      type: 'object',
      properties: {
        start: { type: 'number' },
        end: { type: 'number' },
      },
    },
  },
  {
    name: 'upsert_subtitle',
    description: '新增或修改一句字幕（支援 zh 標準單層、tw 雙層＋拼音引導、classical 金色合唱、echo1/echo2 放大回聲）。',
    inputSchema: {
      type: 'object',
      required: ['start', 'end', 'kind', 'main'],
      properties: {
        id: { type: 'string' },
        start: { type: 'number' },
        end: { type: 'number' },
        kind: { type: 'string', enum: ['zh', 'tw', 'classical', 'echo1', 'echo2'] },
        main: { type: 'string' },
        sub: { type: 'string' },
        tailo: { type: 'string' },
      },
    },
  },
  {
    name: 'delete_subtitle',
    description: '刪除指定字幕。',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string' } },
    },
  },
  {
    name: 'set_aspect',
    description: '即時切換雙畫幅模式（9:16 直式 ↔ 16:9 寬銀幕，成對素材同步連動）。',
    inputSchema: {
      type: 'object',
      required: ['aspect'],
      properties: { aspect: { type: 'string', enum: ['9:16', '16:9'] } },
    },
  },
  {
    name: 'set_in_out',
    description: '設定時間軸 In/Out 區間（例如裁出 30s / 60s 宣傳短版範圍），傳 null 清除。',
    inputSchema: {
      type: 'object',
      properties: {
        inPoint: { type: ['number', 'null'] },
        outPoint: { type: ['number', 'null'] },
      },
    },
  },
  {
    name: 'seek',
    description: '將前端預覽視窗與時間軸播放頭跳至指定秒數。',
    inputSchema: {
      type: 'object',
      required: ['time'],
      properties: { time: { type: 'number' } },
    },
  },
  {
    name: 'undo',
    description: '還原上一步剪輯操作。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'redo',
    description: '重做剛還原的操作。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'export_video',
    description: '啟動非同步 FFmpeg 廣播級算圖（支援 9:16 或 16:9、全片或 In/Out 短版、雙層字幕與 -14 LUFS 響度），或輸出 FCPXML 1.10。',
    inputSchema: {
      type: 'object',
      properties: {
        format: { type: 'string', enum: ['mp4', 'fcpxml'], description: '預設 mp4' },
        aspect: { type: 'string', enum: ['9:16', '16:9'] },
        rangeMode: { type: 'string', enum: ['full', 'in_out'] },
        includeSubtitles: { type: 'boolean' },
        normalizeLoudness: { type: 'boolean' },
        filename: { type: 'string' },
      },
    },
  },
  {
    name: 'export_status',
    description: '查詢算圖進度與產出檔案路徑。',
    inputSchema: {
      type: 'object',
      properties: { jobId: { type: 'string' } },
    },
  },
];

export class McpHandler {
  private sessions = new Map<string, { agentName: string; createdAt: number }>();
  private readonly store: ProjectStore;
  private readonly cacheDir: string;
  private readonly exportsDir: string;

  constructor(store: ProjectStore, cacheDir: string, exportsDir: string) {
    this.store = store;
    this.cacheDir = cacheDir;
    this.exportsDir = exportsDir;
  }

  public async handleHttp(req: http.IncomingMessage, res: http.ServerResponse, rawBody: string): Promise<void> {
    // 安全保護：只允許本機迴路存取（比照 Editroom MCPServer）
    const remote = req.socket.remoteAddress || '';
    const isLocal = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
    if (!isLocal) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'MCP 僅限本機迴路 (127.0.0.1) 連線' }));
      return;
    }

    if (req.method === 'DELETE') {
      const sid = String(req.headers['mcp-session-id'] || '');
      if (sid) this.sessions.delete(sid);
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '請以 POST JSON-RPC 2.0 呼叫 /mcp' }));
      return;
    }

    let rpc: JsonRpcReq;
    try {
      rpc = JSON.parse(rawBody) as JsonRpcReq;
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
      return;
    }

    const sessionId = String(req.headers['mcp-session-id'] || '');
    const session = sessionId ? this.sessions.get(sessionId) : undefined;
    const agentName = session?.agentName || 'AI 剪輯副導';

    // Notification（無 id）直接回 202
    if (rpc.id === undefined && rpc.method?.startsWith('notifications/')) {
      res.writeHead(202);
      res.end();
      return;
    }

    const reply = (result: unknown, extraHeaders: Record<string, string> = {}) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id ?? null, result }));
    };
    const replyErr = (code: number, message: string) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id ?? null, error: { code, message } }));
    };

    try {
      if (rpc.method === 'initialize') {
        const clientInfo = (rpc.params?.clientInfo as { name?: string } | undefined) ?? {};
        const sid = crypto.randomUUID();
        const name = clientInfo.name || 'AI 剪輯副導';
        this.sessions.set(sid, { agentName: name, createdAt: Date.now() });
        this.store.notifyAgent(name, '已連線至 MV Studio', this.store.getPlayhead());
        reply(
          {
            protocolVersion: '2025-03-26',
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'mv-studio-mcp', version: '1.0.0' },
          },
          { 'Mcp-Session-Id': sid }
        );
        return;
      }

      if (rpc.method === 'ping') {
        reply({});
        return;
      }

      if (rpc.method === 'tools/list') {
        reply({ tools: TOOL_DEFS });
        return;
      }

      if (rpc.method === 'tools/call') {
        const name = String(rpc.params?.name || '');
        const args = (rpc.params?.arguments as Record<string, unknown>) || {};
        const toolRes = await this.dispatchTool(name, args, agentName);
        reply(toolRes);
        return;
      }

      replyErr(-32601, `未知方法：${String(rpc.method)}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      replyErr(-32000, msg);
    }
  }

  private textResult(payload: unknown): { content: Array<{ type: 'text'; text: string }> } {
    return {
      content: [
        {
          type: 'text',
          text: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2),
        },
      ],
    };
  }

  private async dispatchTool(
    name: string,
    args: Record<string, unknown>,
    agentName: string
  ): Promise<{ content: Array<Record<string, unknown>>; isError?: boolean }> {
    const project = this.store.getProject();

    switch (name) {
      case 'get_project': {
        return this.textResult({
          id: project.id,
          name: project.name,
          aspect: project.aspect,
          fps: project.fps,
          duration: project.duration,
          bpm: project.musicAnalysis?.bpm ?? null,
          inPoint: project.inPoint,
          outPoint: project.outPoint,
          playhead: this.store.getPlayhead(),
          telemetry: this.store.getTelemetry(),
          markers: project.markers,
          clips: project.clips.map((c) => ({
            id: c.id,
            assetId: c.assetId,
            start: c.start,
            end: Number((c.start + c.duration).toFixed(3)),
            duration: c.duration,
            sourceStart: c.sourceStart,
            speed: c.speed,
            look: c.grade.look,
            flash: c.flash,
            label: c.label,
          })),
        });
      }

      case 'list_media': {
        const q = String(args.query || '').trim().toLowerCase();
        const tag = String(args.tag || '').trim().toLowerCase();
        const filtered = project.assets.filter((a) => {
          if (tag && !a.tags.map((t) => t.toLowerCase()).includes(tag)) return false;
          if (q) {
            const hay = `${a.id} ${a.name} ${a.note} ${a.tags.join(' ')}`.toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        });
        return this.textResult({
          total: filtered.length,
          assets: filtered.map((a) => ({
            id: a.id,
            name: a.name,
            kind: a.kind,
            duration: a.duration,
            tags: a.tags,
            note: a.note,
            has9x16: Boolean(a.path9x16),
            has16x9: Boolean(a.path16x9),
          })),
        });
      }

      case 'get_beats': {
        const m = project.musicAnalysis;
        if (!m) return this.textResult({ error: '尚未進行節拍分析' });
        const s = typeof args.start === 'number' ? args.start : 0;
        const e = typeof args.end === 'number' ? args.end : m.duration;
        const items: Array<{ index: number; time: number; isDownbeat: boolean; energy: number }> = [];
        for (let i = 0; i < m.beats.length; i++) {
          const t = m.beats[i];
          if (t >= s && t <= e) {
            items.push({
              index: i,
              time: t,
              isDownbeat: (i - m.barPhase + 4000) % 4 === 0,
              energy: m.energy[i] ?? 0,
            });
          }
        }
        return this.textResult({ bpm: m.bpm, barPhase: m.barPhase, totalBeats: items.length, beats: items });
      }

      case 'look_at_media': {
        const assetId = String(args.assetId || '');
        const asset = project.assets.find((a) => a.id === assetId);
        if (!asset) throw new Error(`找不到素材：${assetId}`);
        const aspect = (args.aspect === '16:9' || args.aspect === '9:16' ? args.aspect : project.aspect) as AspectMode;
        const frames = typeof args.frames === 'number' ? args.frames : 8;
        this.store.notifyAgent(agentName, `檢視接觸表 ${assetId}`, this.store.getPlayhead());
        const { jpeg, times } = await buildContactSheetJpeg(asset, aspect, frames);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ assetId: asset.id, name: asset.name, aspect, duration: asset.duration, times, note: asset.note }),
            },
            {
              type: 'image',
              data: jpeg.toString('base64'),
              mimeType: 'image/jpeg',
            },
          ],
        };
      }

      case 'get_frame': {
        const time = Number(args.time ?? 0);
        const aspect = (args.aspect === '16:9' || args.aspect === '9:16' ? args.aspect : project.aspect) as AspectMode;
        const clip = project.clips.find((c) => time >= c.start && time < c.start + c.duration);
        if (!clip || clip.isBlack || clip.assetId === 'BLACK') {
          return this.textResult({ time, clipId: clip?.id ?? null, note: '此時間點為純黑畫面或空白段' });
        }
        const asset = project.assets.find((a) => a.id === clip.assetId);
        if (!asset) throw new Error(`找不到素材 ${clip.assetId}`);
        const resolved = resolveAssetFile(asset, aspect);
        if (!resolved) throw new Error(`找不到檔案 ${clip.assetId}`);
        const localT = clip.sourceStart + (time - clip.start) * (clip.speed || 1);
        this.store.notifyAgent(agentName, `抽幀驗收 @${time.toFixed(2)}s`, time, clip.id);
        const jpeg = await extractFrameJpeg(resolved.file, Math.min(localT, Math.max(0, asset.duration - 0.1)), resolved.isImage, 640);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ time, clipId: clip.id, assetId: clip.assetId, aspect, look: clip.grade.look, label: clip.label }),
            },
            {
              type: 'image',
              data: jpeg.toString('base64'),
              mimeType: 'image/jpeg',
            },
          ],
        };
      }

      case 'list_looks': {
        return this.textResult(Object.values(BUILTIN_LOOKS).map((l) => ({ id: l.id, label: l.label })));
      }

      case 'add_clip': {
        const clip = this.store.addClip(
          {
            assetId: String(args.assetId),
            start: Number(args.start),
            duration: Number(args.duration),
            sourceStart: typeof args.sourceStart === 'number' ? args.sourceStart : 0,
            look: typeof args.look === 'string' ? args.look : 'none',
            flash: (args.flash === 'white' || args.flash === 'gold' ? args.flash : 'none') as FlashType,
          },
          agentName
        );
        return this.textResult({ ok: true, clip, telemetry: this.store.getTelemetry() });
      }

      case 'update_clip': {
        const clipId = String(args.clipId);
        const clip = this.store.updateClip(
          clipId,
          {
            assetId: typeof args.assetId === 'string' ? args.assetId : undefined,
            start: typeof args.start === 'number' ? args.start : undefined,
            duration: typeof args.duration === 'number' ? args.duration : undefined,
            sourceStart: typeof args.sourceStart === 'number' ? args.sourceStart : undefined,
            speed: typeof args.speed === 'number' ? args.speed : undefined,
            zoom: typeof args.zoom === 'number' ? args.zoom : undefined,
            fadeIn: typeof args.fadeIn === 'number' ? args.fadeIn : undefined,
            fadeOut: typeof args.fadeOut === 'number' ? args.fadeOut : undefined,
            flash:
              args.flash === 'none' || args.flash === 'white' || args.flash === 'gold'
                ? (args.flash as FlashType)
                : undefined,
            label: typeof args.label === 'string' ? args.label : undefined,
          },
          `更新鏡頭 ${clipId}`,
          agentName
        );
        return this.textResult({ ok: true, clip, telemetry: this.store.getTelemetry() });
      }

      case 'split_clip': {
        const res = this.store.splitClipAt(
          Number(args.time),
          typeof args.clipId === 'string' ? args.clipId : undefined,
          agentName
        );
        return this.textResult({ ok: true, ...res });
      }

      case 'delete_clips': {
        const ids = Array.isArray(args.clipIds) ? args.clipIds.map(String) : [];
        const removed = this.store.deleteClips(ids, Boolean(args.ripple), agentName);
        return this.textResult({ ok: true, removed, telemetry: this.store.getTelemetry() });
      }

      case 'set_grade': {
        const clipId = String(args.clipId);
        const clip = this.store.updateClip(
          clipId,
          {
            grade: {
              ...(typeof args.look === 'string' ? { look: args.look } : {}),
              ...(typeof args.lookIntensity === 'number' ? { lookIntensity: args.lookIntensity } : {}),
              ...(typeof args.exposure === 'number' ? { exposure: args.exposure } : {}),
              ...(typeof args.contrast === 'number' ? { contrast: args.contrast } : {}),
              ...(typeof args.saturation === 'number' ? { saturation: args.saturation } : {}),
              ...(typeof args.temperature === 'number' ? { temperature: args.temperature } : {}),
              ...(typeof args.tint === 'number' ? { tint: args.tint } : {}),
              ...(typeof args.off === 'boolean' ? { off: args.off } : {}),
            },
          },
          `調色 ${clipId} (${String(args.look || '自訂')})`,
          agentName
        );
        return this.textResult({ ok: true, clipId: clip.id, grade: clip.grade });
      }

      case 'cut_to_beats': {
        const res = this.store.cutToBeats(
          {
            start: typeof args.start === 'number' ? args.start : undefined,
            end: typeof args.end === 'number' ? args.end : undefined,
            beatsPerCut: typeof args.beatsPerCut === 'number' ? args.beatsPerCut : 4,
            assetIds: Array.isArray(args.assetIds) ? args.assetIds.map(String) : undefined,
            look: typeof args.look === 'string' ? args.look : undefined,
            flashOnDownbeat: Boolean(args.flashOnDownbeat),
          },
          agentName
        );
        return this.textResult({ ok: true, ...res, telemetry: this.store.getTelemetry() });
      }

      case 'set_marker': {
        const mk = this.store.setMarker(
          {
            id: typeof args.id === 'string' ? args.id : undefined,
            time: Number(args.time),
            label: String(args.label),
            color: typeof args.color === 'string' ? args.color : '#f5b942',
            kind:
              args.kind === 'core_hit' || args.kind === 'section' || args.kind === 'note'
                ? args.kind
                : 'note',
          },
          agentName
        );
        return this.textResult({ ok: true, marker: mk });
      }

      case 'delete_marker': {
        return this.textResult({ ok: this.store.deleteMarker(String(args.id), agentName) });
      }

      case 'list_subtitles': {
        const s = typeof args.start === 'number' ? args.start : 0;
        const e = typeof args.end === 'number' ? args.end : 1e9;
        const subs = project.subtitles.filter((c) => c.end >= s && c.start <= e);
        return this.textResult({ total: subs.length, subtitles: subs });
      }

      case 'upsert_subtitle': {
        const cue = this.store.upsertSubtitle(
          {
            id: typeof args.id === 'string' ? args.id : undefined,
            start: Number(args.start),
            end: Number(args.end),
            kind: String(args.kind || 'zh') as SubtitleKind,
            main: String(args.main || ''),
            sub: typeof args.sub === 'string' ? args.sub : '',
            tailo: typeof args.tailo === 'string' ? args.tailo : '',
          },
          agentName
        );
        return this.textResult({ ok: true, subtitle: cue, telemetry: this.store.getTelemetry() });
      }

      case 'delete_subtitle': {
        return this.textResult({ ok: this.store.deleteSubtitle(String(args.id), agentName) });
      }

      case 'set_aspect': {
        const aspect = (args.aspect === '16:9' ? '16:9' : '9:16') as AspectMode;
        this.store.setAspect(aspect, agentName);
        return this.textResult({ ok: true, aspect });
      }

      case 'set_in_out': {
        const inP = typeof args.inPoint === 'number' ? args.inPoint : null;
        const outP = typeof args.outPoint === 'number' ? args.outPoint : null;
        this.store.setInOut(inP, outP, agentName);
        return this.textResult({ ok: true, inPoint: inP, outPoint: outP });
      }

      case 'seek': {
        const t = Number(args.time ?? 0);
        this.store.setPlayhead(t, true, agentName);
        this.store.notifyAgent(agentName, `跳轉預覽 @${t.toFixed(2)}s`, t);
        return this.textResult({ ok: true, playhead: this.store.getPlayhead() });
      }

      case 'undo': {
        return this.textResult({ ok: this.store.undo(agentName), history: this.store.getHistorySummary() });
      }

      case 'redo': {
        return this.textResult({ ok: this.store.redo(agentName), history: this.store.getHistorySummary() });
      }

      case 'export_video': {
        const aspect = (args.aspect === '16:9' || args.aspect === '9:16' ? args.aspect : project.aspect) as AspectMode;
        if (args.format === 'fcpxml') {
          const fname = `${String(args.filename || `${project.id}_${aspect.replace(':', 'x')}`)}.fcpxml`;
          const out = exportFcpxml(project, aspect, path.join(this.exportsDir, fname));
          return this.textResult({ ok: true, format: 'fcpxml', outputPath: out });
        }

        const jobId = `exp_${crypto.randomBytes(4).toString('hex')}`;
        this.store.registerExportJob({
          id: jobId,
          status: 'running',
          progress: 1,
          message: '準備算圖...',
          startedAt: new Date().toISOString(),
        });
        this.store.notifyAgent(agentName, `開始算圖 ${aspect}`, this.store.getPlayhead());

        void runBroadcastExport(
          project,
          {
            aspect,
            rangeMode: args.rangeMode === 'in_out' ? 'in_out' : 'full',
            includeSubtitles: args.includeSubtitles !== false,
            normalizeLoudness: Boolean(args.normalizeLoudness),
            filename: typeof args.filename === 'string' ? args.filename : undefined,
          },
          this.cacheDir,
          this.exportsDir,
          (patch) => this.store.updateExportJob(jobId, patch)
        )
          .then((outPath) => {
            this.store.updateExportJob(jobId, {
              status: 'done',
              progress: 100,
              message: '算圖完成',
              outputPath: outPath,
              outputUrl: `/api/exports/${encodeURIComponent(path.basename(outPath))}`,
              finishedAt: new Date().toISOString(),
            });
          })
          .catch((err) => {
            this.store.updateExportJob(jobId, {
              status: 'error',
              message: err instanceof Error ? err.message : String(err),
              error: err instanceof Error ? err.message : String(err),
              finishedAt: new Date().toISOString(),
            });
          });

        return this.textResult({ ok: true, jobId, status: 'running' });
      }

      case 'export_status': {
        const jobId = typeof args.jobId === 'string' ? args.jobId : '';
        if (jobId) {
          return this.textResult(this.store.getExportJob(jobId) ?? { error: `找不到任務 ${jobId}` });
        }
        return this.textResult({ jobs: this.store.listExportJobs() });
      }

      default:
        throw new Error(`未知工具：${name}`);
    }
  }
}
