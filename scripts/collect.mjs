// 내 자산 뉴스 브리핑 (무료 버전) — 뉴스 수집 스크립트
// AI 없이 RSS와 공개 시세 데이터만 사용합니다. Node 20 이상, 외부 패키지 없음.
// 선택 환경변수: SLOT(08:00|10:00|12:00|16:00), FORCE=1, NOW(테스트용 ISO 시각)

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'data');
const SLOTS = ['08:00', '10:00', '13:00', '17:00'];
// 각 브리핑을 만들기 시작하는 시각(한국시간). 이 시각이 지나면 해당 브리핑을 만들고, 이미 있으면 건너뜁니다.
const OPEN = { '08:00': 7 * 60 + 45, '10:00': 9 * 60 + 45, '13:00': 12 * 60 + 45, '17:00': 16 * 60 + 45 };
const PER_SECTION = 12, PER_INTEREST = 6;
const UA = 'Mozilla/5.0 (compatible; news-briefing-bot/1.0; +https://github.com)';

const readJSON = async (p, fb) => { try { return JSON.parse(await readFile(p, 'utf8')); } catch { return fb; } };
const writeJSON = async (p, v) => { await mkdir(path.dirname(p), { recursive: true }); await writeFile(p, JSON.stringify(v) + '\n'); };

// ---------- 시간 (KST) ----------
const NOW = process.env.NOW ? new Date(process.env.NOW) : new Date();
const kst = new Date(NOW.getTime() + 9 * 3600e3);
const today = kst.toISOString().slice(0, 10);
const hm = kst.getUTCHours() * 60 + kst.getUTCMinutes();
const dow = kst.getUTCDay();
function pickSlot() {
  const s = (process.env.SLOT || '').trim();
  if (SLOTS.includes(s)) return s;
  let cur = null;
  for (const x of SLOTS) if (hm >= OPEN[x]) cur = x;
  return cur;
}
const slot = pickSlot();
if (!slot) { console.log('아직 첫 브리핑(08:00) 준비 시각 전 — 건너뜀'); process.exit(0); }
const id = `${today}-${slot.replace(':', '')}`;
const month = today.slice(0, 7);

// ---------- 네트워크 ----------
async function get(url, type = 'text') {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 20000);
  try {
    const r = await fetch(url, { headers: { 'user-agent': UA, accept: '*/*' }, signal: ctl.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    if (type === 'json') return await r.json();
    const buf = Buffer.from(await r.arrayBuffer());
    const head = buf.subarray(0, 200).toString('latin1');
    const enc = /encoding=["'](euc-kr|ks_c_5601-1987)/i.test(head) ? 'euc-kr' : 'utf-8';
    return new TextDecoder(enc).decode(buf);
  } finally { clearTimeout(t); }
}

// ---------- RSS 파싱 ----------
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', middot: '·', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”' };
const decode = s => s.replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e) => e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : +e.slice(1)) : (ENT[e] ?? m));
const unCdata = s => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
const tag = (x, n) => { const m = x.match(new RegExp(`<${n}(?:\\s[^>]*)?>([\\s\\S]*?)</${n}>`, 'i')); return m ? unCdata(m[1]).trim() : ''; };
const text = s => decode(decode(s).replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

function parseRSS(xml, fallbackSource) {
  const out = [];
  for (const m of xml.matchAll(/<item[\s>][\s\S]*?<\/item>/gi)) {
    const it = m[0];
    let t = text(tag(it, 'title'));
    let s = text(tag(it, 'source')) || fallbackSource;
    if (fallbackSource === '구글뉴스') { const k = t.lastIndexOf(' - '); if (k > 0) { s = text(tag(it, 'source')) || t.slice(k + 3); t = t.slice(0, k); } }
    const u = text(tag(it, 'link')) || (it.match(/<link[^>]*href="([^"]+)"/i) || [])[1] || '';
    const pd = tag(it, 'pubDate') || tag(it, 'dc:date') || tag(it, 'published');
    const p = pd ? new Date(pd) : null;
    let d = fallbackSource === '구글뉴스' ? '' : text(tag(it, 'description'));
    if (d.length > 140) d = d.slice(0, 138) + '…';
    if (!t || !u.startsWith('http')) continue;
    out.push({ t, u: u.replace(/^http:/, 'https:'), s, d, p: p && !isNaN(p) ? p.toISOString() : null });
  }
  return out;
}

// ---------- 시세 (공개 데이터) ----------
const SYMBOLS = [
  { k: 'kospi', label: '코스피', sym: '^KS11', dp: 2 },
  { k: 'kosdaq', label: '코스닥', sym: '^KQ11', dp: 2 },
  { k: 'usdkrw', label: '원/달러', sym: 'KRW=X', dp: 1, unit: '원' },
  { k: 'spx', label: 'S&P500', sym: '^GSPC', dp: 2 },
  { k: 'ndx', label: '나스닥', sym: '^IXIC', dp: 2 },
  { k: 'dji', label: '다우', sym: '^DJI', dp: 2 },
  { k: 'sox', label: '필라델피아 반도체', sym: '^SOX', dp: 2 },
  { k: 'us10y', label: '미 10년물 금리', sym: '^TNX', dp: 3, unit: '%' },
  { k: 'wti', label: 'WTI', sym: 'CL=F', dp: 2, pre: '$' },
  { k: 'gold', label: '금', sym: 'GC=F', dp: 1, pre: '$' },
];
async function quote(sym) {
  for (const host of ['query1', 'query2']) {
    try {
      const j = await get(`https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=5d&interval=1d`, 'json');
      const m = j?.chart?.result?.[0]?.meta;
      if (m && typeof m.regularMarketPrice === 'number') {
        const closes = (j.chart.result[0].indicators?.quote?.[0]?.close || []).filter(x => typeof x === 'number');
        const prev = (typeof m.previousClose === 'number' ? m.previousClose : null) ?? (closes.length > 1 ? closes[closes.length - 2] : m.chartPreviousClose);
        return { price: m.regularMarketPrice, prev, time: m.regularMarketTime ? new Date(m.regularMarketTime * 1000).toISOString() : null };
      }
    } catch (e) { /* 다음 호스트 시도 */ }
  }
  return null;
}
const fmt = (v, dp) => v.toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
async function market() {
  const res = await Promise.all(SYMBOLS.map(async s => {
    const q = await quote(s.sym);
    if (!q || !q.prev) { console.warn(`시세 실패: ${s.label}`); return null; }
    const chg = q.price - q.prev, pct = chg / q.prev * 100;
    return {
      k: s.k, label: s.label, price: q.price, prev: q.prev, pct: +pct.toFixed(2), time: q.time,
      value: `${s.pre || ''}${fmt(q.price, s.dp)}${s.unit || ''}`,
      change: s.k === 'usdkrw' ? `${chg >= 0 ? '+' : ''}${chg.toFixed(1)}원` : s.k === 'us10y' ? `${chg >= 0 ? '+' : ''}${(chg * 100).toFixed(0)}bp` : `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`,
      dir: Math.abs(pct) < 0.05 ? 'flat' : pct > 0 ? 'up' : 'down',
    };
  }));
  return res.filter(Boolean);
}

// ---------- 규칙 기반 참고 신호 (AI 아님, 예측 아님) ----------
const M = (mk, k) => mk.find(x => x.k === k);
function nightSignals(mk) {
  const lines = []; let score = 0;
  const sox = M(mk, 'sox'), ndx = M(mk, 'ndx'), fx = M(mk, 'usdkrw'), wti = M(mk, 'wti'), y = M(mk, 'us10y');
  if (sox) { if (sox.pct <= -2) { score -= 2; lines.push(`미국 반도체지수 ${sox.change} — 국내 반도체 대형주 약세 출발 가능성`); } else if (sox.pct >= 2) { score += 2; lines.push(`미국 반도체지수 ${sox.change} — 국내 반도체 대형주 강세 출발 가능성`); } else lines.push(`미국 반도체지수 ${sox.change} — 큰 영향은 제한적`); }
  if (ndx) { if (ndx.pct <= -1) { score -= 1; lines.push(`나스닥 ${ndx.change} — 기술주 투자심리 위축`); } else if (ndx.pct >= 1) { score += 1; lines.push(`나스닥 ${ndx.change} — 기술주 투자심리 개선`); } }
  if (fx) { const d = fx.price - fx.prev; if (d >= 10) { score -= 1; lines.push(`원/달러 ${fx.change} — 원화 약세, 외국인 매도 압력 요인`); } else if (d <= -10) { score += 1; lines.push(`원/달러 ${fx.change} — 원화 강세, 외국인 매수 우호 요인`); } }
  if (y && (y.price - y.prev) >= 0.08) { score -= 1; lines.push(`미 10년물 금리 ${y.change} — 금리 부담 확대`); }
  if (wti && Math.abs(wti.pct) >= 3) lines.push(`WTI ${wti.change} — ${wti.pct < 0 ? '항공·운송 등 유가 민감 업종 우호' : '정유 우호, 항공·화학 부담'}`);
  return { score, lines };
}
const leanOf = s => s >= 2 ? 'up' : s <= -2 ? 'down' : 'flat';
const LEAN = { up: '상승 우위', down: '하락 우위', flat: '중립·혼조' };
const moveDir = pct => pct >= 0.3 ? 'up' : pct <= -0.3 ? 'down' : 'flat';
function verdict(lean, actual) { if (lean === actual) return '신호 일치'; if (lean === 'flat' || actual === 'flat') return '부분 일치'; return '신호 불일치'; }

function flowsFrom(items) {
  const re = /(외국인|기관|개인)[^0-9조억]{0,12}?([0-9][0-9,.]*\s*조\s*[0-9,]*\s*억|[0-9][0-9,.]*\s*(?:조|억))\s*원?\s*(?:어치\s*)?(순매수|순매도|매수|매도)/g;
  const out = [], seen = new Set();
  for (const it of items) for (const m of (it.t + ' ' + it.d).matchAll(re)) {
    const key = m[1] + m[3]; if (seen.has(key)) continue; seen.add(key);
    out.push({ investor: m[1], amount: m[2].replace(/\s+/g, ''), side: /매수/.test(m[3]) ? '순매수' : '순매도', t: it.t, u: it.u });
  }
  return out.slice(0, 6);
}

function buildPanel(mk, prevDocs, sections) {
  const k = M(mk, 'kospi'), q = M(mk, 'kosdaq');
  const todays = prevDocs.filter(b => b.date === today);
  const find = s => todays.find(b => b.slot === s);
  const lineK = k ? `코스피 ${k.value} (전일 대비 ${k.change})` : '코스피 시세를 가져오지 못했어요';
  const lineQ = q ? `코스닥 ${q.value} (${q.change})` : '';
  if (slot === '08:00') {
    const sg = nightSignals(mk); const lean = leanOf(sg.score);
    return { type: 'night', title: '밤사이 해외시장과 오늘 장 참고 신호', lean, leanText: LEAN[lean], lines: sg.lines, keys: ['spx', 'ndx', 'dji', 'sox', 'us10y', 'usdkrw', 'wti', 'gold'] };
  }
  if (slot === '10:00') {
    const sg = nightSignals(find('08:00')?.market || mk);
    let s = sg.score; if (k) s += k.pct >= 0.5 ? 1 : k.pct <= -0.5 ? -1 : 0;
    const lean = leanOf(s);
    return { type: 'open', title: '장 초반 흐름과 오전장 참고 신호', lean, leanText: LEAN[lean], lines: [lineK, lineQ, `밤사이 해외 신호 점수 ${sg.score >= 0 ? '+' : ''}${sg.score}, 장 초반 흐름 반영`].filter(Boolean), base: k ? k.price : null, keys: ['kospi', 'kosdaq', 'usdkrw'] };
  }
  if (slot === '13:00') {
    const b10 = find('10:00'); const base = b10?.panel?.base; let review = null, mom = 0;
    if (k && base) {
      const mv = (k.price - base) / base * 100; const act = moveDir(mv); mom = act === 'up' ? 1 : act === 'down' ? -1 : 0;
      review = { target: '10:00 오전장 참고 신호', verdict: verdict(b10.panel.lean, act), text: `10:00 신호는 '${LEAN[b10.panel.lean]}'였고, 10:00 이후 코스피는 ${mv >= 0 ? '+' : ''}${mv.toFixed(2)}% 움직였어요 (${fmt(base, 2)} → ${k.value}).` };
    }
    const fx = M(mk, 'usdkrw'); let s = mom * 2 + (k ? (k.pct >= 0.5 ? 1 : k.pct <= -0.5 ? -1 : 0) : 0);
    if (fx && fx.price - fx.prev >= 7) s -= 1;
    const lean = leanOf(s);
    return { type: 'midday', title: '오전장 결과와 오후장 참고 신호', review, lean, leanText: LEAN[lean], lines: [lineK, lineQ, '오후장 신호는 오전 흐름(추세)과 환율 움직임으로 계산해요'].filter(Boolean), base: k ? k.price : null, keys: ['kospi', 'kosdaq', 'usdkrw'] };
  }
  const b12 = find('13:00'); const base = b12?.panel?.base; let review = null;
  if (k && base) {
    const mv = (k.price - base) / base * 100;
    review = { target: '13:00 오후장 참고 신호', verdict: verdict(b12.panel.lean, moveDir(mv)), text: `12:00 신호는 '${LEAN[b12.panel.lean]}'였고, 오후에 코스피는 ${mv >= 0 ? '+' : ''}${mv.toFixed(2)}% 움직였어요 (${fmt(base, 2)} → ${k.value}).` };
  }
  const flowItems = (sections.find(s => s.name === '수급·투자자 동향')?.items || []).concat(sections.find(s => s.name === '국내 증시')?.items || []);
  return { type: 'close', title: '마감 정리와 외국인·기관 동향', review, lines: [lineK, lineQ].filter(Boolean), flows: flowsFrom(flowItems), keys: ['kospi', 'kosdaq', 'usdkrw'] };
}

// ---------- 분류 ----------
const norm = t => t.replace(/\[[^\]]*\]|\([^)]*\)|[^가-힣a-zA-Z0-9]/g, '').toLowerCase();
const score = (it, kws) => kws.reduce((n, k) => n + (it.t.includes(k) ? 3 : 0) + (it.d.includes(k) ? 1 : 0), 0);

async function main() {
  const months = await readJSON(path.join(DATA, 'months.json'), []);
  const monthList = await readJSON(path.join(DATA, `${month}.json`), []);
  if (monthList.some(b => b.id === id) && process.env.FORCE !== '1') { console.log(`${id} 이미 있음 — 건너뜀`); return; }
  if ((dow === 0 || dow === 6) && slot !== '08:00' && process.env.FORCE !== '1') { console.log('주말: 장중 브리핑 건너뜀'); return; }

  // 최근 브리핑 (중복 제거·비교용)
  const prevDocs = [];
  for (const m of [...months].sort().reverse().slice(0, 2)) prevDocs.push(...await readJSON(path.join(DATA, `${m}.json`), []));
  prevDocs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const seen = new Set();
  for (const b of prevDocs.slice(0, 12)) for (const s of [...(b.sections || []), ...(b.picks || [])]) for (const it of s.items || []) { seen.add(it.u); seen.add(norm(it.t)); }
  const last = prevDocs.find(b => b.id !== id);
  const since = Math.max(last?.runAt ? Date.parse(last.runAt) - 15 * 60e3 : 0, NOW.getTime() - 20 * 3600e3);

  const sources = await readJSON(path.join(ROOT, 'config', 'sources.json'), { feeds: [] });
  const sections = (await readJSON(path.join(ROOT, 'config', 'sections.json'), { sections: [] })).sections;
  const interests = ((await readJSON(path.join(ROOT, 'config', 'interests.json'), { categories: [] })).categories || []).filter(c => c && c.name);

  const gnews = q => `https://news.google.com/rss/search?q=${encodeURIComponent(q + ' when:1d')}&hl=ko&gl=KR&ceid=KR:ko`;
  const jobs = [
    ...sources.feeds.map(f => ({ name: f.name, url: f.url, src: f.name.split(' ')[0] })),
    ...(sources.googleNews ? sections.filter(s => s.query).map(s => ({ name: `구글뉴스:${s.name}`, url: gnews(s.query), src: '구글뉴스', sec: s.name })) : []),
    ...(sources.googleNews ? interests.filter(c => (c.keywords || []).length).map(c => ({ name: `구글뉴스:${c.name}`, url: gnews(c.keywords.slice(0, 8).map(k => k.includes(' ') ? `"${k}"` : k).join(' OR ')), src: '구글뉴스', int: c.name })) : []),
  ];
  const fetched = await Promise.all(jobs.map(async j => {
    try { const items = parseRSS(await get(j.url), j.src); return items.map(x => ({ ...x, sec: j.sec, int: j.int })); }
    catch (e) { console.warn(`피드 실패: ${j.name} (${e.message})`); return []; }
  }));
  const ok = fetched.filter(a => a.length).length;
  console.log(`피드 ${jobs.length}개 중 ${ok}개 수집`);

  // 시간 창 + 중복 제거
  const pool = [], keys = new Set();
  for (const it of fetched.flat()) {
    const tm = it.p ? Date.parse(it.p) : NOW.getTime();
    if (tm < since || tm > NOW.getTime() + 3600e3) continue;
    const nk = norm(it.t); if (!nk || keys.has(nk) || seen.has(it.u) || seen.has(nk)) { const ex = pool.find(p => norm(p.t) === nk); if (ex) { ex.sec ||= it.sec; ex.int ||= it.int; } continue; }
    keys.add(nk); pool.push(it);
  }
  pool.sort((a, b) => (b.p || '').localeCompare(a.p || ''));

  // 분야 분류
  const outSec = sections.map(s => ({ name: s.name, items: [] }));
  for (const it of pool) {
    let best = null, bs = 0;
    sections.forEach((s, i) => { const sc = score(it, s.keywords || []) + (it.sec === s.name ? 4 : 0); if (sc > bs) { bs = sc; best = i; } });
    if (best !== null && outSec[best].items.length < PER_SECTION) outSec[best].items.push(it);
  }
  // 관심 뉴스
  const picks = interests.map(c => ({ interest: c.name, items: pool.filter(it => it.int === c.name || score(it, c.keywords || []) >= 3).slice(0, PER_INTEREST) }));

  const mk = await market();
  const panel = buildPanel(mk, prevDocs, outSec);
  const strip = it => ({ t: it.t, u: it.u, s: it.s, d: it.d, p: it.p });
  const doc = {
    id, date: today, slot, createdAt: `${today}T${slot}:00+09:00`, runAt: NOW.toISOString(),
    market: mk.map(({ k, label, value, change, dir, pct, price, prev }) => ({ k, label, value, change, dir, pct, price, prev })),
    panel,
    sections: outSec.map(s => ({ name: s.name, items: s.items.map(strip) })).filter(s => s.items.length),
    picks: picks.map(p => ({ interest: p.interest, items: p.items.map(strip) })).filter(p => p.items.length),
    count: pool.length,
  };
  const next = [...monthList.filter(b => b.id !== id), doc].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  await writeJSON(path.join(DATA, `${month}.json`), next);
  if (!months.includes(month)) await writeJSON(path.join(DATA, 'months.json'), [...months, month].sort().reverse());
  console.log(`저장 완료: ${id} — 기사 ${pool.length}건, 시세 ${mk.length}개`);
}

main().catch(e => { console.error(e); process.exit(1); });
