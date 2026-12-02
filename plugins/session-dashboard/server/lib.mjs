// ダッシュボードの状態計算（副作用のない部分）。テストから直接読み込む。
import path from 'node:path';

export const STALL_MS = 3 * 60 * 1000; // 作業中なのにこの時間動きがなければ「止まっている」
export const ENDED_KEEP_MS = 60 * 60 * 1000; // 終了したセッションを表示し続ける時間
export const INACTIVE_HIDE_MS = 24 * 60 * 60 * 1000; // これより古いセッションは表示しない

/**
 * transcript (jsonl) の本文を読み、人が入力した発言と、Claude の最後の発言（テキスト）を取り出す
 * @returns {{ messages: {text:string, at:string|null}[], lastAssistantText: string|null }}
 */
export function parseTranscript(jsonlText) {
  const messages = [];
  let lastAssistantText = null;
  for (const line of jsonlText.split('\n')) {
    const isUser = line.includes('"type":"user"');
    const isAssistant = line.includes('"type":"assistant"');
    if (!isUser && !isAssistant) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row.isSidechain) continue;
    if (row.type === 'assistant') {
      const text = messageText(row.message?.content);
      if (text) lastAssistantText = text;
      continue;
    }
    if (row.type !== 'user' || row.isMeta) continue;
    if (row.origin && row.origin.kind !== 'human') continue;
    const text = messageText(row.message?.content);
    if (!text) continue;
    // スラッシュコマンドの実行結果などは除く
    if (text.startsWith('<local-command') || text.startsWith('<command-')) continue;
    messages.push({ text, at: row.timestamp ?? null });
    // 人が新しく発言したら、それより前の Claude の発言は「最後の発言」ではない
    lastAssistantText = null;
  }
  return { messages, lastAssistantText };
}

/** transcript (jsonl) の本文から、人が入力した発言だけを取り出す */
export function extractUserMessages(jsonlText) {
  return parseTranscript(jsonlText).messages;
}

// 末尾がこれらで終わっていれば、Claude がこちらに返事・判断を求めているとみなす
const ASKING_PATTERNS = [
  /[?？]/,
  /(ますか|でしょうか|ませんか|どうしますか|いかがですか|よろしいですか)/,
  /(ください|お願いします|教えて|選んで|決めて|確認して)/,
  /(進めてよい|進めていい|してよい|していい)/,
];

/**
 * Claude の最後の発言が、こちらに返事を求めているか
 * 発言全体ではなく末尾（最後の数行）だけを見る。途中の「〜ですか？」の引用などで誤判定しないため。
 */
export function isAskingUser(text) {
  if (!text) return false;
  const lines = text.trim().split('\n').map((l) => l.trim()).filter(Boolean);
  // コードブロックの閉じ記号などは除いて、最後の 3 行を見る
  const tail = lines.filter((l) => !/^(```|---|\|)/.test(l)).slice(-3).join('\n');
  return ASKING_PATTERNS.some((re) => re.test(tail));
}

function messageText(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  // tool_result を含む行はツールの返り値なので人の発言ではない
  if (content.some((c) => c?.type === 'tool_result')) return '';
  return content
    .filter((c) => c?.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('\n')
    .trim();
}

/** 要約用プロンプト: 最初の 1 件と直近 11 件 */
export function buildSummaryPrompt(messages) {
  const picked = messages.length <= 12 ? messages : [messages[0], ...messages.slice(-11)];
  const body = picked.map((m, i) => `[${i + 1}] ${m.text.slice(0, 800)}`).join('\n\n');
  return [
    '以下は、ある Claude Code セッションでユーザーが送った発言です（最初の1件と直近の発言）。',
    'このセッションが「いま何の作業をしているか」を、日本語で40文字以内の1文にしてください。',
    '前置きや引用符は付けず、その1文だけを出力してください。',
    '',
    body,
  ].join('\n');
}

/**
 * 表示用の状態を決める
 * - waiting: 返事待ち。実行許可・選択肢の質問、または Claude の最後の発言がこちらに何か聞いている
 * - done:    完了。ターンを終えただけで、特に聞かれていない（次の指示待ち）
 * - working: 作業中
 * - stalled: 応答なし。作業中のはずなのに一定時間動きがない（Esc で中断した場合など）
 * - idle:    起動直後など、まだ何もしていない
 * - ended:   セッション終了
 * @returns {'waiting'|'done'|'working'|'stalled'|'idle'|'ended'}
 */
export function displayStatus(state, lastActivityMs, now = Date.now(), lastAssistantText = null) {
  if (state.status === 'ended') return 'ended';
  if (state.status === 'waiting') {
    if (state.waitingReason === 'permission' || state.waitingReason === 'question') return 'waiting';
    if (state.waitingReason === 'idle') return 'idle';
    return isAskingUser(lastAssistantText) ? 'waiting' : 'done';
  }
  if (state.status === 'working') return now - lastActivityMs > STALL_MS ? 'stalled' : 'working';
  return 'idle';
}

/** 一覧に出すかどうか */
export function isVisible(state, now = Date.now()) {
  const last = Date.parse(state.lastEventAt ?? 0);
  if (state.status === 'ended') return now - Date.parse(state.endedAt ?? state.lastEventAt) < ENDED_KEEP_MS;
  return now - last < INACTIVE_HIDE_MS;
}

/**
 * 「閉じてよい」判定: 完了（何も聞かれていない）か待機中で、
 * コミットしていない変更がないこと。終了済みのセッションも閉じてよい。
 */
export function isClosable(status, git) {
  if (status === 'ended') return true;
  if (status !== 'done' && status !== 'idle') return false;
  if (!git) return true; // git 管理外
  return git.dirty === 0;
}

const ORDER = { waiting: 0, stalled: 1, done: 2, working: 3, idle: 4, ended: 5 };

/** 並び順: 返事待ち（古い順）→ 応答なし → 完了 → 作業中 → その他 */
export function sortSessions(list) {
  return [...list].sort((a, b) => {
    const d = ORDER[a.status] - ORDER[b.status];
    if (d !== 0) return d;
    if (a.status === 'waiting' || a.status === 'done') return Date.parse(a.statusSince) - Date.parse(b.statusSince);
    return Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt);
  });
}

export function projectName(cwd) {
  if (!cwd) return '(不明)';
  // .claude/worktrees/<name> 配下はリポジトリ名 + worktree 名で表示する
  const m = cwd.match(/([^/]+)\/\.claude\/worktrees\/([^/]+)/);
  if (m) return `${m[1]} / ${m[2]}`;
  return path.basename(cwd);
}

// ---- PR -------------------------------------------------------------------
// PR を作らない（作業の土台になる）ブランチ
const TRUNK_BRANCHES = new Set(['main', 'master', 'develop', 'HEAD']);

export function isTrunkBranch(branch) {
  return TRUNK_BRANCHES.has(branch);
}

/**
 * `gh pr list --json number,url,state,isDraft,title` の出力から、カードに出す PR を取り出す
 * @returns {{number:number, url:string, state:'OPEN'|'DRAFT'|'MERGED'|'CLOSED', title:string} | null}
 */
export function parsePrList(stdout) {
  let list;
  try {
    list = JSON.parse(stdout);
  } catch {
    return null;
  }
  const pr = Array.isArray(list) ? list[0] : null;
  if (!pr?.url) return null;
  const state = pr.state === 'OPEN' && pr.isDraft ? 'DRAFT' : pr.state;
  return { number: pr.number, url: pr.url, state, title: pr.title ?? '' };
}

/**
 * PR 情報を取り直すまでの間隔
 * まだ PR が無いブランチは、作られたらすぐ出したいので短めに見る。
 * マージ・クローズ済みはもう変わらないので長めにする。
 */
export function prCacheTtl(pr) {
  if (!pr) return 30 * 1000;
  if (pr.state === 'MERGED' || pr.state === 'CLOSED') return 10 * 60 * 1000;
  return 2 * 60 * 1000;
}

// ---- チケット（Notion） ----------------------------------------------------------
const NOTION_URL_RE = /https:\/\/(?:www\.)?notion\.(?:so|site)\/[^\s"'<>()（）`\]]+/g;

/** Notion の URL からページ（または DB）の ID を取り出す。ID はパスの末尾の 32 桁の 16 進数 */
export function notionIdFromUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  // DB からページをプレビューで開いた URL（?p=<ページ ID>）はそのページを指す
  const peek = u.searchParams.get('p');
  if (peek && /^[0-9a-f]{32}$/i.test(peek)) return peek.toLowerCase();
  const last = u.pathname.split('/').filter(Boolean).pop() ?? '';
  const m = last.replace(/-/g, '').match(/([0-9a-f]{32})$/i);
  return m ? m[1].toLowerCase() : null;
}

/** 表示用に ?pvs=4 や ?source=copy_link などの付属パラメータを落とす（DB ビューの ?v= は残す） */
export function cleanNotionUrl(url) {
  try {
    const u = new URL(url);
    const keep = new URLSearchParams();
    for (const k of ['v', 'p']) if (u.searchParams.get(k)) keep.set(k, u.searchParams.get(k));
    u.search = keep.toString() ? `?${keep}` : '';
    u.hash = '';
    return u.toString();
  } catch {
    return url;
  }
}

/**
 * 人の発言から Notion の URL を、最初に出てきた順・ページ単位で重複を除いて取り出す
 * @returns {{id:string, url:string}[]}
 */
export function extractTicketUrls(messages, max = 3) {
  const out = [];
  const seen = new Set();
  for (const m of messages) {
    for (const raw of m.text.match(NOTION_URL_RE) ?? []) {
      const url = raw.replace(/[.,、。]+$/, '');
      const id = notionIdFromUrl(url);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({ id, url: cleanNotionUrl(url) });
      if (out.length >= max) return out;
    }
  }
  return out;
}

/** Notion API（pages / databases）のレスポンスからタイトルを取り出す */
export function notionTitle(json) {
  const plain = (arr) => (Array.isArray(arr) ? arr.map((t) => t.plain_text ?? '').join('').trim() : '');
  if (json?.object === 'database' || json?.object === 'data_source') return plain(json.title) || null;
  const props = json?.properties ?? {};
  for (const p of Object.values(props)) {
    if (p?.type === 'title') return plain(p.title) || null;
  }
  return null;
}

// ---- 作業メモ・TODO ----------------------------------------------------------
// notes.json の形:
// {
//   todos: [{ id, text, done, createdAt, doneAt, sessionId, project }],  // sessionId が null なら全体の TODO
//   sessionMemos: { [sessionId]: { text, project, updatedAt } },
//   ticketNotes: { [Notion のページ ID]: { text, ball, status, title, updatedAt, history } },
//     // チケットの今の状況。ball は 'me'（自分）/ 'them'（相手）/ null、status は書いたときのチケットのステータス
//     // history は前の状況（[{ text, ball, status, at }]、古い順）。ステータスかボールが変わったときに積む
// }
export const TODO_MAX_LEN = 500;
export const MEMO_MAX_LEN = 20000;
const SESSION_ID_RE = /^[\w-]{1,100}$/;
export const TICKET_NOTE_MAX_LEN = 500;
const TICKET_ID_RE = /^[0-9a-f]{32}$/;
// ボールを持っている人: 自分 / 相手（レビュアー・受け入れ担当・QA など）
export const BALLS = ['me', 'them'];
export const TICKET_HISTORY_MAX = 20;

export function emptyNotes() {
  return { todos: [], sessionMemos: {}, ticketNotes: {} };
}

/** ファイルから読んだ値を、欠けた項目を補った形にそろえる */
export function normalizeNotes(raw) {
  const n = emptyNotes();
  if (!raw || typeof raw !== 'object') return n;
  if (Array.isArray(raw.todos)) {
    n.todos = raw.todos
      .filter((t) => t && typeof t.id === 'string' && typeof t.text === 'string')
      .map((t) => ({
        id: t.id,
        text: t.text,
        done: Boolean(t.done),
        createdAt: t.createdAt ?? null,
        doneAt: t.done ? (t.doneAt ?? null) : null,
        sessionId: typeof t.sessionId === 'string' ? t.sessionId : null,
        project: typeof t.project === 'string' ? t.project : null,
      }));
  }
  if (raw.sessionMemos && typeof raw.sessionMemos === 'object') n.sessionMemos = { ...raw.sessionMemos };
  if (raw.ticketNotes && typeof raw.ticketNotes === 'object') n.ticketNotes = { ...raw.ticketNotes };
  return n;
}

const str = (v) => (typeof v === 'string' ? v : '');

/**
 * 画面からの操作を notes に当てる（元の notes は書き換えない）
 * @returns {{ notes: object, error: string|null }}
 */
export function applyNoteOp(notes, op, now = new Date().toISOString(), newId = () => Math.random().toString(36).slice(2, 10)) {
  const fail = (error) => ({ notes, error });
  if (!op || typeof op !== 'object') return fail('invalid op');
  const next = { todos: [...notes.todos], sessionMemos: { ...notes.sessionMemos }, ticketNotes: { ...notes.ticketNotes } };
  const project = str(op.project).slice(0, 200) || null;

  switch (op.type) {
    case 'addTodo': {
      const text = str(op.text).trim();
      if (!text || text.length > TODO_MAX_LEN) return fail('invalid text');
      const sessionId = op.sessionId == null ? null : str(op.sessionId);
      if (sessionId !== null && !SESSION_ID_RE.test(sessionId)) return fail('invalid sessionId');
      next.todos.push({ id: newId(), text, done: false, createdAt: now, doneAt: null, sessionId, project: sessionId ? project : null });
      return { notes: next, error: null };
    }
    case 'updateTodo': {
      const i = next.todos.findIndex((t) => t.id === op.id);
      if (i < 0) return fail('not found');
      const t = { ...next.todos[i] };
      if ('done' in op) {
        const done = Boolean(op.done);
        if (done !== t.done) t.doneAt = done ? now : null;
        t.done = done;
      }
      if ('text' in op) {
        const text = str(op.text).trim();
        if (!text || text.length > TODO_MAX_LEN) return fail('invalid text');
        t.text = text;
      }
      next.todos[i] = t;
      return { notes: next, error: null };
    }
    case 'deleteTodo': {
      const before = next.todos.length;
      next.todos = next.todos.filter((t) => t.id !== op.id);
      return next.todos.length === before ? fail('not found') : { notes: next, error: null };
    }
    case 'setSessionMemo': {
      const sessionId = str(op.sessionId);
      if (!SESSION_ID_RE.test(sessionId)) return fail('invalid sessionId');
      const text = str(op.text);
      if (text.length > MEMO_MAX_LEN) return fail('too long');
      if (text.trim()) next.sessionMemos[sessionId] = { text, project, updatedAt: now };
      else delete next.sessionMemos[sessionId];
      return { notes: next, error: null };
    }
    case 'setTicketNote': {
      const ticketId = str(op.ticketId);
      if (!TICKET_ID_RE.test(ticketId)) return fail('invalid ticketId');
      const text = str(op.text);
      if (text.length > TICKET_NOTE_MAX_LEN) return fail('too long');
      const ball = BALLS.includes(op.ball) ? op.ball : null;
      const status = str(op.status).slice(0, 40) || null;
      const prev = next.ticketNotes[ticketId];
      let history = Array.isArray(prev?.history) ? [...prev.history] : [];
      // ステータスかボールが変わったら、前の状況を履歴に残す（同じ状況のうちの書き直しは上書き）
      if (prev && (prev.text?.trim() || prev.ball) && (prev.status !== status || prev.ball !== ball)) {
        history.push({ text: prev.text ?? '', ball: prev.ball ?? null, status: prev.status ?? null, at: prev.updatedAt ?? null });
        history = history.slice(-TICKET_HISTORY_MAX);
      }
      if (text.trim() || ball || history.length) {
        next.ticketNotes[ticketId] = { text, ball, status, title: str(op.title).slice(0, 300) || prev?.title || null, updatedAt: now, history };
      } else {
        delete next.ticketNotes[ticketId];
      }
      return { notes: next, error: null };
    }
    default:
      return fail('unknown op');
  }
}

/**
 * 書き込み API を他のサイトから叩かれないための確認
 * - Host が loopback であること（DNS リバインディング対策）
 * - Origin があるならこのサーバー自身であること
 * - JSON で送られていること（他サイトからは CORS のプリフライトが必要になり、応答しないので送れない）
 */
export function isTrustedWrite(headers, port) {
  const allowed = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  if (!allowed.has(headers.host)) return false;
  if (headers.origin && !allowed.has(headers.origin.replace(/^http:\/\//, ''))) return false;
  return /^application\/json\b/i.test(headers['content-type'] ?? '');
}

// ---- 今日のプラン（daily-work-message スキルが書き出す daily.json） ----------------------
// daily.json の形:
// {
//   date: 'YYYY-MM-DD',              // どの日のプランか（ローカル日付）
//   generatedAt: ISO 文字列,
//   mtgHours: 2.5,                   // その日の MTG の合計時間
//   baselinePt: 1.38,                // 「普通の働き」の基準（baselinePt() で計算）
//   actualPt: 1.5,                   // 終業時に書く、その日に進めた分の見積もり合計（無ければ null）
//   plan: [{ title, url, status, pt, action }],   // 今日やること。action は朝会で話す 1 文
//   yesterday: [{ title, url, result }],          // 昨日やったこと。result は朝会で話す 1 文
//   standup: { yesterday: string, today: string }, // 朝会でそのまま読めるテキスト
// }
export const DAILY_TEXT_MAX_LEN = 4000;
const DAILY_ITEM_MAX = 30;

const clip = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
// リンクにするのは https の URL だけ（javascript: などを通さない）
const httpsUrl = (v) => (typeof v === 'string' && /^https:\/\//.test(v) ? v.slice(0, 500) : null);
const ptValue = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100 ? v : null);

// Notion の select の色名。ラベルの背景色に使う
export const NOTION_COLORS = ['default', 'gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red'];
// 色が渡されなかったときの、開発チケット DB のステータスの色
const STATUS_COLORS = {
  未着手: 'default',
  対応中: 'purple',
  レビュー中: 'brown',
  dev1反映済み: 'gray',
  QA中: 'blue',
  QA待ち: 'yellow',
  受け入れ中: 'green',
  リリース待ち: 'yellow',
  完了: 'pink',
  保留中: 'red',
  要検定義: 'red',
  対応なし: 'orange',
  未対応: 'pink',
};

/** ラベルの色。Notion の色名ならそれを、無ければステータス名から決める */
export function statusColor(color, status) {
  if (NOTION_COLORS.includes(color)) return color;
  return STATUS_COLORS[status] ?? 'default';
}

// status.json の形（daily-work-message スキルが Notion の MCP で取って書く。サーバーは Notion を呼ばない）:
// { at: ISO 文字列, byId: { [Notion のページ ID]: { status, color } } }
/** status.json を表示に使う形にそろえる。使えなければ空 */
export function normalizeStatusFile(raw) {
  const out = { at: null, byId: {} };
  if (!raw || typeof raw !== 'object') return out;
  out.at = typeof raw.at === 'string' && !Number.isNaN(Date.parse(raw.at)) ? raw.at : null;
  if (raw.byId && typeof raw.byId === 'object') {
    for (const [id, v] of Object.entries(raw.byId).slice(0, 200)) {
      if (!/^[0-9a-f]{32}$/.test(id) || typeof v?.status !== 'string' || !v.status) continue;
      out.byId[id] = { status: v.status.slice(0, 40), color: statusColor(v.color, v.status) };
    }
  }
  return out;
}

/** スキルが書いたファイルを、表示に使う項目だけの形にそろえる。使えなければ null */
export function normalizeDaily(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw.date)) return null;
  const items = (list, map) => (Array.isArray(list) ? list.filter((x) => x && typeof x === 'object').slice(0, DAILY_ITEM_MAX).map(map) : []);
  return {
    date: raw.date,
    generatedAt: typeof raw.generatedAt === 'string' ? raw.generatedAt : null,
    mtgHours: typeof raw.mtgHours === 'number' && raw.mtgHours >= 0 && raw.mtgHours <= 24 ? raw.mtgHours : null,
    baselinePt: ptValue(raw.baselinePt) ?? baselinePt(typeof raw.mtgHours === 'number' ? raw.mtgHours : 0),
    actualPt: ptValue(raw.actualPt),
    plan: items(raw.plan, (p) => ({
      // チケットの状況メモ（notes.json の ticketNotes）と結びつけるためのページ ID
      id: httpsUrl(p.url) ? notionIdFromUrl(p.url) : null,
      title: clip(p.title, 300),
      url: httpsUrl(p.url),
      status: clip(p.status, 40),
      statusColor: statusColor(p.statusColor, p.status),
      pt: ptValue(p.pt),
      action: clip(p.action, 500),
    })),
    yesterday: items(raw.yesterday, (y) => ({
      title: clip(y.title, 300),
      url: httpsUrl(y.url),
      result: clip(y.result, 500),
    })),
    standup: {
      yesterday: clip(raw.standup?.yesterday, DAILY_TEXT_MAX_LEN),
      today: clip(raw.standup?.today, DAILY_TEXT_MAX_LEN),
    },
  };
}

export const PT_PER_DAY = 2; // 1 人日 = 2pt
export const WORK_HOURS = 8; // 所定労働時間

/** 「普通の働き」の基準 pt。MTG に使った時間の割合だけ 1 人日分から減らす（小数第 2 位まで） */
export function baselinePt(mtgHours, ptPerDay = PT_PER_DAY, workHours = WORK_HOURS) {
  const h = Math.min(Math.max(Number(mtgHours) || 0, 0), workHours);
  return Math.round(ptPerDay * ((workHours - h) / workHours) * 100) / 100;
}

/** ローカル日付の YYYY-MM-DD */
export function localDayKey(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 見積もりの合計（見積もりの無い項目は数えない） */
export function sumPt(plan) {
  return plan.reduce((acc, p) => acc + (p.pt ?? 0), 0);
}
