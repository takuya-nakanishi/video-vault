#!/usr/bin/env node
// Wiki と backlog の [[...]] の書き方を 1 つに決める(llm-wiki skill「リンク」)。
//
//   [[名前]]          リポジトリの .md の中で名前が 1 つだけのとき
//   [[親/名前]]       同じ名前の .md がほかにもあるとき。後ろから見て 1 つに決まる、いちばん短い形
//   [[raw/files/x]]   .md でない原本(PDF・xlsx など)だけは llm-wiki からのパス(Foam・Obsidian は .md だけを名前で探す)
//
// 数え方は VS Code の拡張 Foam の識別子と同じ(.md だけ・大文字小文字を区別しない・フォルダ全体)。補完が入れる形がそのまま正しい形になる。
//
//   node scripts/wiki/links.mjs         正しい形でないリンクを出す(あれば終了コード 1)
//   node scripts/wiki/links.mjs --fix   正しい形へ書き換える(行き先が 1 つに決まらないものは書き換えずに出す)
//
// 見るのは llm-wiki/ の .md のうち raw/ の外。原本は書き換えない。コードブロックとインラインコードの中は見ない。
// agent-base の templates/wiki/ から配ったもの。このリポジトリで直さない(config.mjs の頭を見る)。

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// llm-wiki/wiki.config.json の linkIgnore … 同じ名前を数えるときに外すディレクトリ(配る雛形など。リポジトリからのパスで「/」終わり)
function linkIgnore(root) {
  const f = path.join(root, 'llm-wiki/wiki.config.json');
  return fs.existsSync(f) ? (JSON.parse(fs.readFileSync(f, 'utf8')).linkIgnore ?? []) : [];
}

const key = (s) => s.normalize('NFC').toLowerCase();
const LINK = /\[\[([^\]|\\#\n]+)(#[^\]|\\\n]*)?((?:\\?\|)[^\]\n]*)?\]\]/g;
/** コードの中を同じ長さの空白で潰す(位置を変えない) */
const mask = (t) => t.replace(/^(```|~~~)[\s\S]*?^\1[^\n]*$/gm, (s) => s.replace(/[^\n]/g, ' ')).replace(/`[^`\n]*`/g, (s) => ' '.repeat(s.length));

/** リポジトリのリンクの表。root はリポジトリの絶対パス */
export function linkTable(root) {
  const ignore = linkIgnore(root);
  const out = execFileSync('git', ['-C', root, 'ls-files', '-z', '-co', '--exclude-standard', '--', '*.md'], { encoding: 'utf8', maxBuffer: 1 << 28 });
  const files = [...new Set(out.split('\0'))].filter((f) => f && !ignore.some((d) => f.startsWith(d)) && fs.existsSync(path.join(root, f)));
  const byName = new Map();
  for (const f of files) {
    const k = key(path.posix.basename(f, '.md'));
    byName.set(k, [...(byName.get(k) ?? []), f]);
  }
  /** 後ろからのパス(.md は無し)に当たる .md */
  const match = (t) => {
    const k = key(t);
    return (byName.get(key(path.posix.basename(t))) ?? []).filter((f) => { const p = key(f.slice(0, -3)); return p === k || p.endsWith(`/${k}`); });
  };
  /** .md(リポジトリからのパス)を指す正しい書き方。1 つに決まらなければ null */
  const canonical = (file) => {
    const parts = file.replace(/\.md$/, '').split('/');
    for (let n = 1; n <= parts.length; n++) {
      const t = parts.slice(-n).join('/');
      if (match(t).length === 1) return t;
    }
    return null;
  };
  /** 拡張子を省いた raw/ の .md でない原本 */
  const rawFile = (t) => {
    if (!t.startsWith('raw/')) return null;
    const dir = path.join(root, 'llm-wiki', path.posix.dirname(t));
    if (!fs.existsSync(dir)) return null;
    const base = path.posix.basename(t);
    const hit = fs.readdirSync(dir, { withFileTypes: true }).find((e) => e.isFile() && !e.name.endsWith('.md') && (e.name === base || e.name.replace(/\.[^.]+$/, '') === base));
    return hit ? path.posix.join('llm-wiki', path.posix.dirname(t), hit.name) : null;
  };
  /** [[t]] の行き先。{ file, want } か { many: [...] } か null(無い) */
  const resolve = (t) => {
    const full = `llm-wiki/${t.replace(/\.md$/, '')}.md`;
    const exact = files.find((f) => f === full); // llm-wiki からのパスは、同じ名前があっても行き先が決まる
    const hits = exact ? [exact] : match(t.replace(/\.md$/, ''));
    if (hits.length === 1) return { file: hits[0], want: canonical(hits[0]) };
    if (hits.length > 1) return { many: hits };
    const raw = rawFile(t);
    return raw ? { file: raw, want: t } : null;
  };
  return { files, canonical, resolve };
}

/** 本文のリンクを順に返す。{ index, whole, target, heading, alias } */
export function* linksIn(text) {
  for (const m of mask(text).matchAll(LINK)) {
    const whole = text.slice(m.index, m.index + m[0].length);
    yield { index: m.index, whole, target: m[1].trim(), heading: m[2] ?? '', alias: m[3] ?? '' };
  }
}

/** 正しい形に直した本文と、直せなかったもの。choose(リンク, 候補) は、行き先が 1 つに決まらないときに選ぶ関数 */
export function fixText(text, table, choose = () => null) {
  const problems = [];
  let out = '';
  let at = 0;
  let changed = 0;
  for (const l of linksIn(text)) {
    let r = table.resolve(l.target);
    if (r?.many) { const f = choose(l, r.many); if (f) r = { file: f, want: table.canonical(f) }; }
    if (!r) { problems.push(`切れたリンク [[${l.target}]]`); continue; }
    if (r.many) { problems.push(`行き先が決まらないリンク [[${l.target}]](${r.many.join('・')})`); continue; }
    if (!r.want) { problems.push(`1 つに決まる書き方が無い [[${l.target}]](${r.file})`); continue; }
    if (r.want === l.target) continue;
    out += `${text.slice(at, l.index)}[[${r.want}${l.heading}${l.alias}]]`;
    at = l.index + l.whole.length;
    changed++;
  }
  return { text: out + text.slice(at), changed, problems };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const fix = process.argv.includes('--fix');
  const table = linkTable(root);
  let links = 0; let pages = 0; let bad = 0;
  // 同じ名前のファイルを足すと、前からある [[名前]] の行き先が決まらなくなる。直前のコミットにも同じリンクがあり、候補のうち
  // 直前のコミットにあったファイルが 1 つだけなら、そのファイルを指していたと分かる
  const git = (...a) => { try { return execFileSync('git', ['-C', root, ...a], { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return ''; } };
  let atHead;
  const chooser = (f) => (l, many) => {
    atHead ??= new Set(git('ls-tree', '-r', '-z', '--name-only', 'HEAD').split('\0'));
    const old = many.filter((x) => atHead.has(x));
    return old.length === 1 && git('show', `HEAD:${f}`).includes(l.whole) ? old[0] : null;
  };
  for (const f of table.files.filter((p) => p.startsWith('llm-wiki/') && !p.startsWith('llm-wiki/raw/'))) {
    const abs = path.join(root, f);
    const now = fs.readFileSync(abs, 'utf8');
    const r = fixText(now, table, chooser(f));
    for (const p of r.problems) { console.log(`エラー\t${f}: ${p}`); bad++; }
    if (!r.changed) continue;
    links += r.changed; pages++;
    if (fix) fs.writeFileSync(abs, r.text); else console.log(`形\t${f}: ${r.changed} 個`);
  }
  console.log(`${fix ? '書き換えた' : '正しい形でない'}リンク ${links}(${pages} ファイル)/ 直せないもの ${bad}`);
  process.exit(bad || (links && !fix) ? 1 : 0);
}
