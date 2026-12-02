# -*- coding: utf-8 -*-
"""lecture_cut.py — 用 MV Studio 剪「長錄影精華版」（上課錄影、講座、會議、螢幕錄影）。

MV Studio 原本是做音樂 MV 的：整片只有「一條獨立音軌」，鏡頭本身不帶聲音。
剪講話類影片時要先把每段原聲串成一條音軌，再讓每支鏡頭的 sourceStart 對回原錄影同一秒，畫面和聲音才會對齊。
本腳本把這件事一次做完：串音軌 → 建案 → 排鏡 → 章節字幕 → 設 16:9。算圖另外呼叫 export。

用法：
  python lecture_cut.py segments.json 錄影.mp4 [--name 專案名] [--api http://127.0.0.1:47920] [--aspect 16:9]

segments.json（秒數＝原錄影的秒數；title 有寫才會出章節字幕）：
  [
    {"s": 1040, "e": 1122.4, "title": "第 0 關｜試玩"},
    {"s": 2038, "e": 2140, "title": "第 1 關結果"},
    {"s": 2876, "e": 3002}
  ]

只需要 Python 3 標準庫＋系統 PATH 上的 ffmpeg；MV Studio 要先啟動（node mvctl.mjs ensure）。
"""
import argparse, json, os, subprocess, sys, tempfile, urllib.request

FADE = 0.12  # 每個接點的音訊淡入淡出（秒），避免接點爆音
# 章節字幕放左下角最底一條。MV Studio 預設字幕在下方偏上，螢幕錄影常會蓋到投影片底部的數字。
TITLE_POS = {'16:9': r'{\an1\pos(36,1068)\fs38}', '9:16': r'{\an1\pos(36,1880)\fs44}'}


def post(api, path, body):
    req = urllib.request.Request(api + path, data=json.dumps(body).encode('utf-8'),
                                 headers={'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=900) as r:
            return json.loads(r.read().decode('utf-8'))
    except urllib.error.HTTPError as e:
        sys.exit(f'MV Studio {path} 失敗：HTTP {e.code} {e.read().decode("utf-8", "replace")[:300]}')


def build_audio(src, segs, out):
    parts, labels = [], []
    for i, s in enumerate(segs):
        d = s['e'] - s['s']
        parts.append(f"[0:a]atrim={s['s']}:{s['e']},asetpts=PTS-STARTPTS,"
                     f"afade=t=in:d={FADE},afade=t=out:st={max(0, d - FADE):.3f}:d={FADE}[a{i}]")
        labels.append(f'[a{i}]')
    fc = ';'.join(parts) + ';' + ''.join(labels) + f'concat=n={len(segs)}:v=0:a=1[out]'
    with tempfile.NamedTemporaryFile('w', suffix='.txt', delete=False, encoding='utf-8') as f:
        f.write(fc)
        fc_file = f.name
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', src, '-filter_complex_script', fc_file,
                    '-map', '[out]', '-ac', '2', '-ar', '48000', out], check=True)
    os.unlink(fc_file)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('segments')
    ap.add_argument('recording')
    ap.add_argument('--name', default='錄影精華版')
    ap.add_argument('--api', default=os.environ.get('MV_API', 'http://127.0.0.1:47920'))
    ap.add_argument('--aspect', default='16:9', choices=['16:9', '9:16'])
    a = ap.parse_args()

    segs = json.load(open(a.segments, encoding='utf-8'))
    src = os.path.abspath(a.recording)
    work = os.path.dirname(os.path.abspath(a.segments))
    audio = os.path.join(work, f'{a.name}_串接音軌.wav')

    if not os.path.isfile(src):
        sys.exit(f'找不到錄影檔：{src}')
    bad = [s for s in segs if s['e'] <= s['s']]
    if bad:
        sys.exit(f'片段起訖錯誤：{bad}')
    print(f'1/3 串接音軌：{len(segs)} 段，共 {sum(s["e"] - s["s"] for s in segs):.1f} 秒', flush=True)
    build_audio(src, segs, audio)

    # 2) 建案：素材夾給一個空資料夾（避免把同資料夾其他影片也匯進來），再單獨加入錄影（只引用路徑、不複製）
    empty = tempfile.mkdtemp(prefix='mv_empty_')
    print('2/3 建案（會做一次節拍分析，長音軌需要一點時間）', flush=True)
    post(a.api, '/api/project/new', {'name': a.name, 'audioPath': audio, 'mediaDir9x16': empty, 'beatsPerCut': 4})
    asset = post(a.api, '/api/media/add-uploaded', {'filePath': src, 'aspect': '16:9'})['asset']['id']
    st = post(a.api, '/api/aspect', {'aspect': a.aspect})
    old = [c['id'] for c in st['project']['clips']]
    if old:
        post(a.api, '/api/clip/delete', {'clipIds': old, 'ripple': False})

    print('3/3 排鏡＋章節字幕', flush=True)
    t = 0.0
    for s in segs:
        d = round(s['e'] - s['s'], 3)
        r = post(a.api, '/api/clip/add', {'assetId': asset, 'start': round(t, 3), 'duration': d,
                                          'sourceStart': s['s'], 'look': 'none'})
        post(a.api, '/api/clip/update', {'clipId': r['clip']['id'], 'label': '設定鏡頭',
                                         'patch': {'zoom': 0, 'speed': 1.0, 'fadeOut': 0,
                                                   'fadeIn': 0.15 if s.get('title') else 0}})
        if s.get('title'):
            post(a.api, '/api/subtitle/upsert', {'start': round(t + 0.2, 2), 'end': round(t + min(4.0, d - 0.2), 2),
                                                 'kind': 'zh', 'main': TITLE_POS[a.aspect] + s['title']})
        t += d
    print(json.dumps({'project': st['project']['id'], 'asset': asset, 'duration': round(t, 2), 'clips': len(segs)},
                     ensure_ascii=False))
    print('下一步：node mvctl.mjs export --aspect 16:9 --range full --lufs --out <成片.mp4>')


if __name__ == '__main__':
    main()
