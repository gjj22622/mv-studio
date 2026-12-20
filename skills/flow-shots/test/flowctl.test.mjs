// node --test skills/flow-shots/test/flowctl.test.mjs   （需要 ffmpeg／ffprobe）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'flowctl.mjs');
const OK = 'NO black letterbox bars, NO text, NO subtitles, NO watermarks';

function setup(shots, budget = { maxCredits: 25, minIntervalSec: 0 }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowctl-'));
  fs.writeFileSync(path.join(dir, 'flow-shots.json'), JSON.stringify({
    project: 'T', budget,
    defaults: { mode: 'frame', model: 'M', aspect: '16:9', resolution: '720p', durationSec: 2, credits: 10, silent: true },
    lint: { mustInclude: OK.split(', '), mustNotInclude: ['proposal document'] },
    shots,
  }));
  const run = (...args) => {
    const r = spawnSync('node', [CLI, ...args, '--dir', dir], { encoding: 'utf8' });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  const state = () => JSON.parse(fs.readFileSync(path.join(dir, 'flow-state.json'), 'utf8'));
  const clip = (name, src = 'testsrc', vf = 'null', audio = false) => {
    const f = path.join(dir, name);
    const a = ['-v', 'error', '-y', '-f', 'lavfi', '-i', `${src}=s=1280x720:r=24:d=2`];
    if (audio) a.push('-f', 'lavfi', '-i', 'sine=d=2');
    a.push('-vf', vf, '-pix_fmt', 'yuv420p', f);
    execFileSync('ffmpeg', a);
    return f;
  };
  return { dir, run, state, clip };
}
const three = () => [1, 2, 3].map((n) => ({ id: `S0${n}`, prompt: `shot ${n}. ${OK}` }));

test('lint 抓缺字句、禁用字句、缺開始影格', () => {
  const t = setup([
    { id: 'A', prompt: 'a hero walks' },
    { id: 'B', prompt: `a proposal document on desk. ${OK}` },
    { id: 'C', prompt: `ok. ${OK}`, startFrame: 'keyframes/none.png' },
    { id: 'D', prompt: `ok. ${OK}` },
  ]);
  const r = t.run('lint', '--json');
  assert.equal(r.code, 1);
  const j = JSON.parse(r.out);
  assert.deepEqual(j.result.map((x) => x.problems.length > 0), [true, true, true, false]);
});

test('完整流程：首支閘門、防重送、預算、入庫驗收、裁決', () => {
  const t = setup(three());
  assert.equal(t.run('submit', 'S01', '--dry-run').code, 0);
  assert.equal(fs.existsSync(path.join(t.dir, 'flow-state.json')), false, '預演不留紀錄');
  assert.equal(t.run('submit', 'S01', '--balance', '100').code, 0);
  assert.match(t.run('submit', 'S01').out, /重複扣點/);
  assert.match(t.run('submit', 'S02').out, /首支試打/);
  assert.equal(t.run('ingest', 'S01', t.clip('dl1.mp4'), '--balance', '90').code, 0);
  assert.equal(fs.existsSync(path.join(t.dir, 'dl1.mp4')), false, '下載檔已搬走');
  assert.equal(t.state().shots.S01.status, 'downloaded');
  assert.match(t.run('submit', 'S02').out, /首支試打/, '入庫但未裁決仍擋');
  assert.equal(t.run('review', 'S01', 'pass').code, 0);
  assert.equal(t.run('submit', 'S02').code, 0);
  assert.match(t.run('submit', 'S03').out, /超過點數預算/);
  assert.equal(t.run('sheet').code, 0);
  assert.equal(JSON.parse(t.run('status', '--json').out).summary.creditsUsed, 20);
});

test('入庫擋下：拿錯檔、黑邊、有聲、點數不符', () => {
  const t = setup(three(), { maxCredits: 100, minIntervalSec: 0 });
  t.run('submit', 'S01', '--balance', '100');
  const good = t.clip('a.mp4');
  assert.match(t.run('ingest', 'S01', good, '--keep', '--balance', '58').out, /不一致/);
  t.run('review', 'S01', 'pass');
  t.run('submit', 'S02');
  assert.match(t.run('ingest', 'S02', good).out, /一模一樣/);
  assert.equal(t.state().shots.S02.status, 'submitted');
  const bars = t.clip('bars.mp4', 'testsrc', 'scale=1280:540,pad=1280:720:0:90');
  const r = t.run('ingest', 'S02', bars);
  assert.equal(r.code, 1);
  assert.match(r.out, /黑邊/);
  assert.match(t.run('review', 'S02', 'pass').out, /--force/);
  t.run('review', 'S02', 'reject');
  t.run('submit', 'S02', '--retry');
  const oneSide = t.clip('side.mp4', 'testsrc', 'scale=1000:720,pad=1280:720:280:0');
  assert.equal(t.run('ingest', 'S02', oneSide).code, 0, '單側留暗不算黑邊');
  t.run('submit', 'S03');
  assert.match(t.run('ingest', 'S03', t.clip('aud.mp4', 'testsrc2', 'null', true)).out, /音軌/);
});

test('結果不明不可重送；退件重生不覆蓋舊版且點數累計', () => {
  const t = setup(three(), { maxCredits: 100, minIntervalSec: 0 });
  t.run('submit', 'S01');
  t.run('resolve', 'S01', 'unknown');
  assert.match(t.run('submit', 'S01', '--retry').out, /結果不明/);
  t.run('resolve', 'S01', 'not-sent');
  assert.equal(t.state().shots.S01.status, 'planned');
  assert.equal(JSON.parse(t.run('status', '--json').out).summary.creditsUsed, 0);
  t.run('submit', 'S01');
  t.run('ingest', 'S01', t.clip('v1.mp4'));
  t.run('review', 'S01', 'reject', '--note', '臉變了');
  assert.match(t.run('submit', 'S01').out, /--retry/);
  assert.equal(t.run('submit', 'S01', '--retry').code, 0);
  assert.equal(t.run('ingest', 'S01', t.clip('v2.mp4', 'testsrc2')).code, 0);
  assert.deepEqual(fs.readdirSync(path.join(t.dir, 'flow_clips')).sort(), ['S01.mp4', 'S01_v2.mp4']);
  assert.equal(JSON.parse(t.run('status', '--json').out).summary.creditsUsed, 20);
});

test('送出間隔', () => {
  const t = setup(three(), { maxCredits: 100, minIntervalSec: 600 });
  t.run('submit', 'S01'); t.run('ingest', 'S01', t.clip('a.mp4')); t.run('review', 'S01', 'pass');
  assert.match(t.run('submit', 'S02').out, /至少間隔 600 秒/);
});
