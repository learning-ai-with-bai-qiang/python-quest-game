/* python_quest 网页前端
 *
 * 这一层只做两件事：
 *   1. 把 `web/webview.py` 发来的画面事件（JSON）画成页面；
 *   2. 把玩家点了什么 / 敲了什么，回给引擎。
 *
 * 引擎本身（`engine/`）在 Pyodide 里跑，一行没改。事件载荷里只有数据，
 * 一句文案都没有——所有中文都在这个文件里（见 `界面规则.md` 第十节）。
 *
 * 载荷字段以 `web/webview.py` 为准：
 *   game_intro()                                    → {type}
 *   level_map(entries, title)                        → {entries:[{id,title,state,stars}], title}
 *   level_intro(level, total)                        → {level:{id,title,scene,intro,challenges}, total}
 *   challenge_start(ch, index, total, mode)          → {challenge:{...}, index, total, mode}
 *   challenge_pass(ch, expected_output)              → {challenge, expected_output}
 *   challenge_fail(ch, message, hint_available)      → {challenge, message, hint_available}
 *   hint_refused(fails, needed)                      → {fails, needed}
 *   hint_solution(solution)                          → {solution}
 *   combo(count)                                     → {count}
 *   challenge_progress(done, total)                  → {done, total}
 *   level_clear(level, stars)                        → {level, stars}
 *   wrong_book(items)                                → {items:[{level_id,level_title,challenge_id,prompt,hint}]}
 *   wrong_book_empty / _done / _cleared(ch) / _stay(ch)
 *   notice(text, kind)                               → {text, kind}
 *
 * 交互请求：
 *   进：{kind:"choice", prompt}  /  {kind:"code", challenge_id, index, total}
 *   出：JSON 文本（字符串），或 null 表示「不会再有人输入了」。
 *
 * 红线（`界面规则.md` 第九节）：`challenge_start` 的载荷里虽然带着
 * `expected_output`，但**不许画到答题页上**，只在判完之后才摆出来对照。
 */

const PQ_URL = window.PQ_PYODIDE_URL || "/vendor/pyodide/";
const PROJ = "/pq";                       // Pyodide 虚拟文件系统里的项目根
const STORAGE_KEY = "python_quest.progress.v1";
const FONT_KEY = "python_quest.font.v1";
const FONT_STEPS = [14, 16, 18, 20];      // 字号四挡，不是连续 ±1
const FONT_DEFAULT = 18;

/* ---------------- 存档到底存住了没有 ----------------
 *
 * 以前 `localStorage.setItem` 直接包在 try/catch 里忽略掉：无痕窗口、
 * 浏览器设了「关闭时清除站点数据」、禁用站点数据，这几种情况写不进去，
 * 页面上却一点动静都没有——玩家只会以为「怎么刷新就从头开始了」。
 * 现在改成：启动探一次，每次真正存档再核对一次读回来的内容，
 * 存不上就在顶栏亮红字，不再让人靠猜。
 */
const PROBE_KEY = "python_quest.probe.v1";
let storageBroken = false;

/** 能写、能读回来、能删掉，三件事都成才算存储可用。 */
function storageWorks() {
  try {
    localStorage.setItem(PROBE_KEY, "1");
    const ok = localStorage.getItem(PROBE_KEY) === "1";
    localStorage.removeItem(PROBE_KEY);
    return ok;
  } catch (e) {
    return false;
  }
}

function markStorage(broken) {
  storageBroken = broken;
  if (!hudSave) return;
  hudSave.textContent = broken ? "存档不可用" : "存档正常";
  hudSave.classList.toggle("bad", broken);
  hudSave.title = broken
    ? "浏览器不让这个页面存数据（无痕窗口／禁用了站点数据／关闭时自动清除）。"
      + "现在的进度刷新就没了。"
    : "进度存在本机浏览器里，刷新或关掉再开都能接着做。";
}

/* ---------------- 存档诊断（临时） ----------------
 *
 * 排查「刷新就从第一题开始」用的。把每次读存档 / 写存档 / 进到第几题
 * POST 到 `/_diag`，`web/serve.py` 追加进 `web/_diag.log`。
 * 这样不用让玩家开控制台，服务端就能看到浏览器那边的事实。
 * 定完位就连同 serve.py 的 do_POST 一起删掉。
 */
const DIAG_KEY = "python_quest.diag.loads";

function diag(obj) {
  try {
    const body = JSON.stringify(obj);
    if (navigator.sendBeacon) navigator.sendBeacon("/_diag", body);
    else fetch("/_diag", { method: "POST", body, keepalive: true }).catch(() => {});
  } catch (e) { /* 诊断本身绝不影响游戏 */ }
}

/** 收集一份「浏览器里现在到底是什么样」的快照。 */
function diagSnapshot(tag) {
  const snap = { tag, at: new Date().toISOString(), origin: location.origin };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    snap.stored = raw === null ? "null" : raw.slice(0, 400);
    snap.stored_len = raw === null ? -1 : raw.length;
  } catch (e) {
    snap.stored_error = String(e);
  }
  try {
    snap.loads = parseInt(localStorage.getItem(DIAG_KEY), 10) || 0;
  } catch (e) { /* 记不住就记不住 */ }
  snap.visible = document.visibilityState;
  return snap;
}

/* 要写进 Pyodide 虚拟盘的文件。新增关卡文件（quests/level02_*.py）时，
 * 除了在 quests/__init__.py 里登记，还得在这里补一行，否则网页里找不到。 */
const FILES = [
  "main.py",
  "engine/progress.py",
  "engine/models.py",
  "engine/judge.py",
  "engine/runner.py",
  "engine/view.py",
  "engine/feedback.py",
  "quests/__init__.py",
  "quests/overrides.py",
  "quests/overrides.json",
  "quests/level01_expressions.py",
  "web/__init__.py",
  "web/webview.py",
  "web/boot.py",
];

/* ---------------- DOM ---------------- */

const $ = (id) => document.getElementById(id);
const flashEl = $("pq-flash");
const bodyEl = $("pq-body");
const hudLv = $("hud-lv");
const hudTitle = $("hud-title");
const hudStars = $("hud-stars");
const hudSave = $("hud-save");
const fsCur = $("fs-cur");
const btnFsDown = $("btn-fs-down");
const btnFsUp = $("btn-fs-up");
const btnWipe = $("btn-wipe");
const olBody = $("ol-body");
const olQ = $("ol-q");
const olOutline = $("pq-outline");
const olScrim = $("ol-scrim");
const btnOutline = $("btn-outline");

/* ---------------- 状态 ---------------- */

let pending = null;      // 正等着玩家给的那一次输入：{kind, req, resolve}
let gate = null;         // 当前屏要玩家点一下才往下走："intro" / "level_intro" / "pass" / "clear" / "wb_empty"
let heldEv = [];         // gate 期间攒下的事件，开门后按原顺序补放
let earlyGateBtn = null; // start() 在装 Pyodide 之前先画开场时，「开始」按钮先禁用
let earlyGateNote = null; // 同一屏上那行「正在准备 Python 运行环境…」
let pyReady = false;     // Python 侧真的起来了（game_intro 到了）才置 true；验收脚本等这个
let screen = "boot";     // 当前画面名，只给调试/验收看
let currentLevel = null; // 当前这一节的 level 载荷
let editor = null;       // 当前题目的代码框
let submitBtn = null;
let hintBtn = null;
let feedbackSlot = null; // 错因 / 参考答案摆这里（就在代码框上方，一直看得见）
let passCombo = null;    // 判对那一屏留给连击条的位置（见 RENDER.combo）
let progressBar = null;
let progressTrack = null;
let curIndex = null;     // 当前这题在整关里的序号（1 起），错题本模式下为 null
let curTotal = null;     // 整关共几题
let curChId = null;      // 当前这题的 id（草稿按它分键存）
let curMode = null;      // "level" / "wrong_book" / "review"，决定按钮怎么说话
let curLevelId = null;   // 当前这题属于哪一节（错题本 / 复习时 currentLevel 是空的）
let EDIT = null;         // 改文案的服务端状态；null = 这台机器不允许改（见 probeEdit）
let olQuery = "";        // 目录搜索框里当前的词；空 = 显示正常的「章 → 节 → 题」
let olOpenHit = null;    // 搜索结果里正展开着理论的那一条（"01/c3"），清空搜索就复位
let PYODIDE = null;      // Pyodide 句柄，试跑例题时用

/* ---------------- 小工具 ---------------- */

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function showBody(...nodes) {
  clear(bodyEl);
  for (const n of nodes) if (n) bodyEl.appendChild(n);
}

function stars(filled, total = 3) {
  let s = "★".repeat(Math.max(0, Math.min(filled, total)));
  s += "☆".repeat(Math.max(0, total - filled));
  return s;
}

function section(zh, en, rightNode) {
  const row = el("div", "sec");
  row.appendChild(el("span", "zh", zh));
  if (en) row.appendChild(el("span", "en", en));
  if (rightNode) row.appendChild(rightNode);
  return row;
}

function codeBlock(text) {
  return el("pre", "code", text);
}

function banner(kind, mark, text) {
  const b = el("div", "banner" + (kind ? " " + kind : ""));
  if (mark) b.appendChild(el("span", "mark", mark));
  if (text) b.appendChild(document.createTextNode(text));
  return b;
}

/* 反馈条：只留最近两条，免得一路下来堆成一面墙 */
function pushFlash(node) {
  flashEl.appendChild(node);
  while (flashEl.children.length > 2) flashEl.removeChild(flashEl.firstChild);
}

function clearFlash() {
  clear(flashEl);
}

function addFeedback(node) {
  if (!feedbackSlot) return;
  clear(feedbackSlot);
  feedbackSlot.appendChild(node);
}

/** 把答题页滚回最顶上（理论精讲那一行）。
 *
 *  新题要按「理论 → 例题 → 练习」从上往下读，所以换题一律回顶部；
 *  只有判错之后才往下找代码框（那次由 challenge_fail 自己 focus）。
 */
function scrollTopStart() {
  const stage = $("stage");
  if (stage) stage.scrollTop = 0;
}

/* ---------------- 左栏目录 ----------------
 *
 * 数据只来自 `level_map` 那一条事件：每节的 id / 标题 / 状态 / 星数，加上
 * 本节的题号和一句题面摘要（`passed` 表示这题过没过）。引擎只给这三样，
 * 答案一个字都不带——`runner.show_map` 那边有人盯着这条线。
 *
 * 点一道题 = 交回 "01 c3" 这种字符串，主循环的 `_parse_review` 认它，走
 * `practice_challenge`：题面照看、代码照跑、对错照判，**进度一个字不动**。
 * 所以目录不能拿来跳着刷关——那条通道不写 stage / passed / cleared，
 * 也不会因为从最后一题开始就白送星星。
 */

let outlineData = null;          // 最近一次 level_map 的 entries
let outlineNow = null;           // 此刻正对着哪道题 {levelId, chId}
const olCollapsed = new Set();   // 收起来的关卡 id（只活这一次会话，不落盘）

/** 底部一句轻提示。禁用的按钮什么都不说，这里把「为什么点不动」讲清楚。 */
let toastTimer = 0;
function toast(text) {
  let t = $("pq-toast");
  if (!t) {
    t = el("div");
    t.id = "pq-toast";
    t.setAttribute("role", "status");
    document.body.appendChild(t);
  }
  t.textContent = text;
  t.classList.add("on");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("on"), 3600);
}

function openOutline() {
  if (olOutline) olOutline.classList.add("open");
  if (olScrim) olScrim.classList.add("on");
}

function closeOutline() {
  if (olOutline) olOutline.classList.remove("open");
  if (olScrim) olScrim.classList.remove("on");
}

function setOutline(entries) {
  outlineData = entries || [];
  renderOutline();
}

/** 点目录里的一道题：只在「引擎正等着选关」的时候才敢交，别的时候给一句话。 */
function startReview(levelId, chId) {
  if (gate || !pending) {
    toast("先把手头这一屏走完，再挑要复习的题。");
    return;
  }
  if (pending.kind !== "choice") {
    toast("正在做题：先点「退出本关」，再挑要复习的题。");
    return;
  }
  closeOutline();
  deliver(levelId + " " + chId);
}

function renderOutline() {
  if (!olBody) return;
  clear(olBody);
  const entries = outlineData || [];
  if (!entries.length) {
    olBody.appendChild(el("p", "ol-empty", "还没有关卡信息，等地图出现就有了。"));
    return;
  }

  // 搜索框里有字：整块换成结果列表；清空就回到「章 → 节 → 题」。
  if (olQuery.trim()) {
    olBody.appendChild(renderSearch(entries));
    return;
  }

  // 三层：章 → 节 → 题。章的顺序就是条目出现的顺序（引擎按上课顺序发），
  // 同一个 chapter 的条目攒到一起，就成了一段。
  for (const group of groupByChapter(entries)) {
    const sec = el("section", "ol-ch");
    if (group.title || group.id) {
      const head = el("div", "ol-chname");
      head.appendChild(el("span", null, group.title || ("第 " + group.id + " 章")));
      // 进度：本章已铺几节 / 计划共几节。total 为 0 说明没配，就不显示分母。
      if (group.covered) {
        head.appendChild(el("span", "ol-chcount",
          group.total ? group.covered + "/" + group.total + " 节" : group.covered + " 节"));
      }
      sec.appendChild(head);
    }
    for (const it of group.entries) sec.appendChild(renderOutlineLevel(it));
    olBody.appendChild(sec);
  }
}

/** 条目按 chapter 分组，保持原顺序；没有 chapter 的归到一个空章里（照样显示）。 */
function groupByChapter(entries) {
  const groups = [];
  for (const it of entries) {
    const key = it.chapter || "";
    let g = groups.length ? groups[groups.length - 1] : null;
    if (!g || g.key !== key) {
      g = { key: key, id: it.chapter || "", title: it.chapter_title || "",
            total: it.chapter_total || 0, covered: 0, entries: [] };
      groups.push(g);
    }
    g.covered += 1;
    g.entries.push(it);
  }
  return groups;
}

/** 一节的题：节名一行 + 下面这节的题（目录面板和地图卡片共用同一套分组）。 */
function renderOutlineLevel(it) {
  const locked = it.state === "locked";
  const folded = olCollapsed.has(it.id);
  const lv = el("div", "ol-lv" + (locked ? " locked" : "") + (folded ? " collapsed" : ""));

  const head = el("button", "ol-lvname");
  head.type = "button";
  head.title = folded ? "展开这一节" : "收起这一节";
  head.setAttribute("aria-expanded", folded ? "false" : "true");
  head.appendChild(el("span", "ol-no", it.id));
  // 节名原样显示，不再在「·」处截断——前半截是主题、后半截是练什么，缺一半就看不懂
  head.appendChild(el("span", "ol-name", String(it.title || "")));
  if (it.stars) head.appendChild(el("span", "ol-stars", stars(it.stars)));
  head.addEventListener("click", () => {
    if (folded) olCollapsed.delete(it.id);
    else olCollapsed.add(it.id);
    renderOutline();
  });
  lv.appendChild(head);

  if (locked) lv.appendChild(el("div", "ol-lock", "通关上一节才解锁"));

  const list = el("ol", "ol-chs");
  (it.challenges || []).forEach((c, i) => {
    const now = outlineNow && outlineNow.levelId === it.id && outlineNow.chId === c.id;
    const b = el("button", [c.passed ? "passed" : "", now ? "now" : ""].filter(Boolean).join(" "));
    b.type = "button";
    b.appendChild(el("span", "ol-idx", c.passed ? "✓" : String(i + 1)));
    b.appendChild(el("span", "ol-name", c.name || c.id));
    if (locked) {
      b.classList.add("locked");
      b.title = "第 " + it.id + " 节还没解锁";
      b.addEventListener("click", () => {
        toast("第 " + it.id + " 节还没解锁：先通关上一节，再回来练这里。");
      });
    } else {
      b.title = "复习这道题：题面照看、代码照跑，进度和星数都不会变";
      b.addEventListener("click", () => startReview(it.id, c.id));
    }
    const li = el("li");
    li.appendChild(b);
    list.appendChild(li);
  });
  lv.appendChild(list);
  return lv;
}

// ---------- 目录搜索：忘了某个函数时，找它在哪一节 ----------
// 索引只收教学材料：标题、知识点、理论、别名。
// 题面（prompt）和答案（solution）不进索引——锁着的关不能被搜出题面来，
// 这个面板又是常驻的，答案进去就等于随时可抄。

/** 把搜索框里的话切成词：空格分隔、全小写、去空。多个词是「并且」不是「或者」。 */
function olTerms(q) {
  return String(q || "").toLowerCase().split(/\s+/).filter(Boolean);
}

/** 纯符号的查询（"//"、"%"、"**"）：正文里符号满地都是，只去标题和别名里找。 */
function olSymbolOnly(terms) {
  return terms.length > 0 && terms.every((t) => !/[\p{L}\p{N}]/u.test(t));
}

/** 一条命中的分数：标题 > 别名 > 知识点 > 理论。有一个词没中就整条不算（返回 0）。 */
function olScore(item, terms, symbolOnly) {
  const name = item.name.toLowerCase();
  const keys = item.keywords.join(" ").toLowerCase();
  // 纯符号查询连知识点和理论都不扫：那儿到处是 × + / % 这类符号，
  // 扫进去就是一片噪音，搜「%」能命中半个题库。只认标题和别名。
  const know = symbolOnly ? "" : item.knowledge.toLowerCase();
  const theo = symbolOnly ? "" : item.theory.toLowerCase();
  let score = 0;
  for (const t of terms) {
    if (name.indexOf(t) >= 0) score += 8;
    else if (keys.indexOf(t) >= 0) score += 5;
    else if (know.indexOf(t) >= 0) score += 3;
    else if (theo.indexOf(t) >= 0) score += 1;
    else return 0;
  }
  return score;
}

/** 在整份目录里筛一遍，返回按相关度排好的结果（同一分数保持上课顺序）。 */
function olSearch(entries, terms) {
  if (!terms.length) return [];
  const symbolOnly = olSymbolOnly(terms);
  const hits = [];
  for (const lv of entries) {
    for (const ch of lv.challenges || []) {
      const item = {
        levelId: lv.id,
        levelTitle: lv.title || "",
        chapterTitle: lv.chapter_title || "",
        chId: ch.id,
        name: ch.name || "",
        knowledge: ch.knowledge || "",
        theory: ch.theory || "",
        keywords: ch.keywords || [],
        passed: !!ch.passed,
        locked: lv.state === "locked",
      };
      const score = olScore(item, terms, symbolOnly);
      if (score > 0) hits.push({ item: item, score: score });
    }
  }
  hits.sort((a, b) => b.score - a.score);
  return hits.map((h) => h.item);
}

/** 把命中的词套上 <mark>。全程走 textContent，不拼 HTML，题目里有尖括号也不会坏。 */
function paint(text, terms) {
  const frag = document.createDocumentFragment();
  const src = String(text || "");
  if (!src) return frag;
  const lower = src.toLowerCase();
  const spans = [];
  for (const t of terms) {
    let from = 0;
    while (t) {
      const at = lower.indexOf(t, from);
      if (at < 0) break;
      spans.push([at, at + t.length]);
      from = at + t.length;
    }
  }
  spans.sort((a, b) => a[0] - b[0]);
  let pos = 0;
  for (const span of spans) {
    const start = Math.max(span[0], pos);
    const end = Math.max(span[1], pos);
    if (end <= start) continue;
    if (start > pos) frag.appendChild(document.createTextNode(src.slice(pos, start)));
    const mark = document.createElement("mark");
    mark.textContent = src.slice(start, end);
    frag.appendChild(mark);
    pos = end;
  }
  if (pos < src.length) frag.appendChild(document.createTextNode(src.slice(pos)));
  return frag;
}

/** 一条搜索结果：先写「哪一章 / 哪一节」，再写题目名和知识点；点一下摊开理论。 */
function renderHit(item, terms) {
  const key = item.levelId + "/" + item.chId;
  const open = olOpenHit === key;
  const hit = el("div", "ol-hit");

  const nameBtn = el("button", "ol-hitname");
  nameBtn.type = "button";
  nameBtn.setAttribute("aria-expanded", open ? "true" : "false");
  const path = el("span", "ol-path");
  path.textContent = [item.chapterTitle, item.levelId + " " + item.levelTitle]
    .filter(Boolean).join(" / ");
  nameBtn.appendChild(path);
  const nameEl = el("span", null);
  nameEl.appendChild(paint(item.name, terms));
  nameBtn.appendChild(nameEl);
  if (item.knowledge) {
    const know = el("span", "ol-know");
    know.appendChild(paint(item.knowledge, terms));
    nameBtn.appendChild(know);
  }
  // 命中的其实是别名（标题、知识点里都没这几个字）时，得把那个词显出来。
  // 否则搜「取整」会看见一条只写着「除法的三种样子」的结果，人以为搜错了。
  const keyHits = item.keywords.filter((k) =>
    terms.some((t) => String(k).toLowerCase().indexOf(t) >= 0));
  const inName = terms.every((t) => item.name.toLowerCase().indexOf(t) >= 0);
  const inKnow = terms.every((t) => item.knowledge.toLowerCase().indexOf(t) >= 0);
  if (keyHits.length && !inName && !inKnow) {
    const keys = el("span", "ol-hitkey");
    keys.appendChild(document.createTextNode("命中别名："));
    keyHits.slice(0, 4).forEach((k, i) => {
      if (i) keys.appendChild(document.createTextNode("、"));
      keys.appendChild(paint(k, terms));
    });
    nameBtn.appendChild(keys);
  }
  nameBtn.addEventListener("click", () => {
    olOpenHit = open ? null : key;
    renderOutline();
  });
  hit.appendChild(nameBtn);

  if (open) {
    const theo = el("div", "ol-theory");
    theo.textContent = item.theory || "这一节还没写理论段落，直接去做题就行。";
    hit.appendChild(theo);
    const go = el("button", "ol-go", item.locked ? "第 " + item.levelId + " 节还没解锁" : "去做这道题 →");
    go.type = "button";
    if (item.locked) {
      go.disabled = true;
    } else {
      go.addEventListener("click", () => startReview(item.levelId, item.chId));
    }
    hit.appendChild(go);
  }
  return hit;
}

/** 搜索结果整块。没命中时说清楚为什么，别只丢一个空框。 */
function renderSearch(entries) {
  const terms = olTerms(olQuery);
  const hits = olSearch(entries, terms);
  const box = el("div", "ol-hits");
  box.appendChild(el("div", "ol-hitsum",
    hits.length ? "找到 " + hits.length + " 处" : "没搜到「" + olQuery.trim() + "」"));
  if (!hits.length) {
    const total = entries.reduce((n, lv) => n + (lv.challenges || []).length, 0);
    // 符号查询有额外一条规矩，说清楚，免得人以为搜索坏了
    const tip = olSymbolOnly(terms)
      ? "纯符号只在题目名和别名里找——符号在正文里到处都是，扫进去全是噪音。"
      : "题库现在一共 " + total + " 道题，还没铺到的章节搜不出来。";
    box.appendChild(el("p", "ol-empty", tip));
  }
  for (const item of hits) box.appendChild(renderHit(item, terms));
  return box;
}

/** 地图上的一节：一张可点的卡片。按章分组时每组一个 .map 容器。 */
function renderMapGroup(entries) {
  const map = el("div", "map");
  for (const it of entries) {
    const locked = it.state === "locked";
    const btn = el("button", "lvcard" + (locked ? " locked" : it.state === "cleared" ? " cleared" : " open"));
    btn.type = "button";
    btn.appendChild(el("span", "num", it.id));
    const box = el("div", "body");
    box.appendChild(el("div", "name", it.title || ""));
    box.appendChild(el("div", "state",
      locked ? "先过上一节" : it.state === "cleared" ? "已通关 · 可以再练一遍" : "可以进入"));
    btn.appendChild(box);
    btn.appendChild(el("span", "star", stars(it.stars || 0)));
    if (locked) {
      btn.disabled = true;
    } else {
      btn.addEventListener("click", () => deliver(it.id));
    }
    map.appendChild(btn);
  }
  return map;
}

btnOutline.addEventListener("click", () => {
  if (olOutline && olOutline.classList.contains("open")) closeOutline();
  else openOutline();
});
olScrim.addEventListener("click", closeOutline);

/* 目录搜索框：敲一下就重筛（12 道题的索引在内存里，够快，不用防抖）。
   回车 = 展开第一条；Esc = 先清词，词已经空了才关抽屉。 */
olQ.addEventListener("input", () => {
  olQuery = olQ.value || "";
  olOpenHit = null;
  renderOutline();
});
olQ.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    const first = olBody.querySelector(".ol-hitname");
    if (first) { e.preventDefault(); first.click(); }
  } else if (e.key === "Escape" && olQuery) {
    e.preventDefault();
    e.stopPropagation();   // 别让下面那个全局 Esc 顺手把抽屉也关了
    olQ.value = "";
    olQuery = "";
    olOpenHit = null;
    renderOutline();
  }
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeOutline();
});

/* ---------------- 改文案：只有本机 `serve.py --edit` 下才存在 ----------------
 *
 * 判据是「服务端让不让改」，不是一个写死在仓库里的开关：
 *   GET /_overrides 200 且 edit: true  => 这台机器允许改，画出入口；
 *   edit: false / 连不上（静态发布、没带 --edit）=> EDIT 一直是 null，DOM 里什么都不会多。
 * 另外只在本机（127.0.0.1 / localhost）才去问这一句，静态站根本不会发这个请求。
 *
 * 前端只管「画不画」，真正拦人的在 serve.py：默认不开、只收本机、字段白名单。
 * 改的是 theory / example / example_note / example_expected 四段文字，
 * 落在 quests/overrides.json；levelXX_*.py 永远是原文，删掉覆盖就退回去。
 */

const EDIT_LABELS = {
  theory: "理论精讲",
  example: "例题代码",
  example_note: "例题说明（一行，比如 `5 / 3 / 42`）",
  example_expected: "例题运行结果（一行一条，和 print 的换行对应）",
};

async function probeEdit() {
  // 只在「本机」问这一句：发布出去的静态站根本不发这个请求，
  // 别人打开控制台也就不会看到一行 404。
  const host = location.hostname;
  if (host !== "127.0.0.1" && host !== "localhost") return;
  try {
    const res = await fetch("/_overrides", { cache: "no-store" });
    if (!res.ok) return;                       // 静态发布或没开 --edit：到此为止
    const data = await res.json();
    if (data && data.ok && data.edit) EDIT = data;   // 服务端说不能改就真不改
  } catch (e) {
    /* 页面被当静态文件打开时连不上，属于正常，不用吭声 */
  }
}

function editOverridesOf(levelId, chId) {
  const lv = (EDIT && EDIT.overrides) || {};
  return (lv[levelId] || {})[chId] || {};
}

function editOriginal(levelId, chId, field) {
  const lv = (EDIT && EDIT.pristine) || {};
  return ((lv[levelId] || {})[chId] || {})[field] || "";
}

function editIsChanged(levelId, chId, field) {
  return Object.prototype.hasOwnProperty.call(editOverridesOf(levelId, chId), field);
}

/** 「已改」小标签：三个月后回头看见陌生句子，靠它认得出是自己改的。 */
function editBadge(levelId, chId, field) {
  if (!EDIT || !levelId || !chId || !editIsChanged(levelId, chId, field)) return null;
  const b = el("span", "edited", "已改");
  b.title = "这段文字改过，原话在 levelXX_*.py 里，点「改文案」可以还原";
  return b;
}

/** 例题试跑：把真实运行结果填进「运行结果」，省得手算。
 *
 *  走引擎自己的 `judge.run_code`（StringIO 接住 print），和判分用的是同一套执行环境，
 *  免得「编辑器里跑得通、判分时跑不通」这种两套解释器才有的怪事。
 */
function tryRunExample(code, btn, outBox, status) {
  if (!PYODIDE) {
    status.textContent = "Pyodide 还没起来，等页面加载完再试。";
    return;
  }
  btn.disabled = true;
  status.textContent = "跑例题中…";
  try {
    const script = "import json as _pq_json\n"
      + "from engine.judge import run_code as _pq_run\n"
      + "_pq_ns, _pq_out, _pq_exc = _pq_run(_pq_json.loads(" + JSON.stringify(JSON.stringify(code)) + "))\n"
      + "_pq_json.dumps({'output': _pq_out, 'error': None if _pq_exc is None else "
      + "type(_pq_exc).__name__ + ': ' + str(_pq_exc)}, ensure_ascii=False)";
    const data = JSON.parse(PYODIDE.runPython(script));
    if (data.error) {
      status.textContent = "例题本身跑报错了：" + data.error + "（这题改坏了，先修代码）";
      return;
    }
    outBox.value = String(data.output || "").replace(/\n+$/, "");
    status.textContent = data.output
      ? "已填进运行结果。核对一下「例题说明」那一行还对不对。"
      : "这段例题什么都没打印，运行结果留空了。";
  } catch (e) {
    status.textContent = "试跑失败：" + e;
  } finally {
    btn.disabled = false;
  }
}

function openEditor(levelId, chId) {
  const mask = el("div", "pq-mask");
  const panel = el("div", "pq-panel");

  const head = el("div", "pq-panel-head");
  head.appendChild(el("b", null, "改文案 · " + levelId + " / " + chId));
  head.appendChild(el("span", "grey", "保存后要刷新页面才看得到新内容；终端版下次启动自动生效"));
  panel.appendChild(head);

  const form = {};
  const status = el("div", "pq-status");

  for (const [field, boxRows] of [["theory", 8], ["example", 5],
    ["example_note", 2], ["example_expected", 4]]) {
    const wrap = el("div", "pq-field");
    const lab = el("div", "pq-field-lab");
    lab.appendChild(el("span", null, EDIT_LABELS[field]));
    if (editIsChanged(levelId, chId, field)) lab.appendChild(el("span", "edited", "已改"));
    wrap.appendChild(lab);

    const box = el("textarea", "pq-input");
    box.rows = boxRows;
    box.spellcheck = false;
    box.value = editIsChanged(levelId, chId, field)
      ? editOverridesOf(levelId, chId)[field]
      : editOriginal(levelId, chId, field);
    form[field] = box;
    wrap.appendChild(box);

    const act = el("div", "btnrow");
    const back = el("button", "btn mini", "用原文");
    back.type = "button";
    back.addEventListener("click", () => {
      box.value = editOriginal(levelId, chId, field);
      status.textContent = "已填回原文，点「保存」才真的退回。";
    });
    act.appendChild(back);

    if (field === "example") {
      const runBtn = el("button", "btn mini", "试跑，回填运行结果");
      runBtn.type = "button";
      runBtn.addEventListener("click", () => tryRunExample(box.value, runBtn, form.example_expected, status));
      act.appendChild(runBtn);
    }
    wrap.appendChild(act);
    panel.appendChild(wrap);
  }

  panel.appendChild(status);

  const foot = el("div", "btnrow");
  const saveBtn = el("button", "btn primary", "保存");
  saveBtn.type = "button";
  const closeBtn = el("button", "btn", "关掉");
  closeBtn.type = "button";

  const dirty = () => Object.keys(form).some((f) => {
    const now = form[f].value;
    const was = editIsChanged(levelId, chId, f)
      ? editOverridesOf(levelId, chId)[f]
      : editOriginal(levelId, chId, f);
    return now !== was;
  });

  closeBtn.addEventListener("click", () => {
    if (dirty() && !confirm("还有没保存的改动，确定关掉？")) return;
    mask.remove();
  });
  mask.addEventListener("click", (e) => { if (e.target === mask) closeBtn.click(); });

  saveBtn.addEventListener("click", async () => {
    // 和原文一模一样的字段发 null = 删掉那条覆盖，不留「改成一样的值」这种假记录
    const set = {};
    for (const f of Object.keys(form)) {
      const v = form[f].value;
      set[f] = v === editOriginal(levelId, chId, f) ? null : v;
    }
    saveBtn.disabled = true;
    status.textContent = "保存中…";
    try {
      const res = await fetch("/_overrides", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ level: levelId, challenge: chId, set }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        status.textContent = "没存上：" + ((data && data.error) || ("HTTP " + res.status));
        return;
      }
      EDIT = data;                              // 服务端回的是保存后的全量状态
      clear(status);
      status.appendChild(document.createTextNode(
        "已保存" + (data.backup ? "，上一版备份：" + data.backup : "") + "。"));
      const reload = el("button", "btn mini", "刷新页面看效果");
      reload.type = "button";
      reload.addEventListener("click", () => location.reload());
      status.appendChild(reload);
      // 面板里的「已改」标记跟着变，不用重开
      for (const f of Object.keys(form)) {
        const lab = form[f].previousSibling;
        if (editIsChanged(levelId, chId, f) && !lab.querySelector(".edited")) {
          lab.appendChild(el("span", "edited", "已改"));
        } else if (!editIsChanged(levelId, chId, f)) {
          const badge = lab.querySelector(".edited");
          if (badge) badge.remove();
        }
      }
    } catch (e) {
      status.textContent = "请求失败：" + e;
    } finally {
      saveBtn.disabled = false;
    }
  });

  foot.appendChild(saveBtn);
  foot.appendChild(closeBtn);
  panel.appendChild(foot);
  mask.appendChild(panel);
  document.body.appendChild(mask);
  form.theory.focus();
}

/* ---------------- 字号：四挡 ---------------- */

function currentFs() {
  const raw = getComputedStyle(document.documentElement).getPropertyValue("--fs");
  return parseInt(raw, 10) || FONT_DEFAULT;
}

function applyFont(px) {
  px = Math.min(FONT_STEPS[FONT_STEPS.length - 1], Math.max(FONT_STEPS[0], px));
  document.documentElement.style.setProperty("--fs", px + "px");
  fsCur.textContent = px + "px";
  btnFsDown.disabled = px <= FONT_STEPS[0];
  btnFsUp.disabled = px >= FONT_STEPS[FONT_STEPS.length - 1];
  try { localStorage.setItem(FONT_KEY, String(px)); } catch (e) { /* 隐私模式下写不进去，忽略 */ }
}

function stepFont(dir) {
  const cur = currentFs();
  const cands = FONT_STEPS.filter((s) => (dir < 0 ? s < cur : s > cur));
  if (!cands.length) return;
  applyFont(dir < 0 ? Math.max(...cands) : Math.min(...cands));
}

btnFsDown.addEventListener("click", () => stepFont(-1));
btnFsUp.addEventListener("click", () => stepFont(+1));

btnWipe.addEventListener("click", () => {
  if (!confirm("清空本机存档？已通关的记录、错题本，还有各题没提交的代码草稿都会没了，从第一节重新开始。")) return;
  try { localStorage.removeItem(STORAGE_KEY); } catch (e) { /* 忽略 */ }
  // 草稿也得一起清：只清进度的话，点完再进关，上次没提交的代码会照原样回填，
  // 看着就像「没清干净」。DRAFT_KEY 在下面「草稿」那节声明，这里是点击时才执行，
  // 那时它早已初始化，不存在暂时性死区。
  try { localStorage.removeItem(DRAFT_KEY); } catch (e) { /* 忽略 */ }
  location.reload();
});

/* ---------------- 草稿：边敲边存 ----------------
 *
 * 代码框里的字只有前端看得见，引擎拿不到（`ask_code` 只在提交时收一次），
 * 所以草稿单独存一个键，跟引擎的进度存档（`python_quest.progress.v1`）互不干扰：
 * 键是「关卡 id/题目 id」，值是那段代码。
 *
 * 落盘时机：停手 300ms 就存一次，不用等提交；提交、退出、点提示之前再强制存一次。
 * 这题判过就删掉它的草稿，下次进来是干净的。
 */

const DRAFT_KEY = "python_quest.draft.v1";
const DRAFT_DELAY = 300;      // 毫秒。打字很快时不至于每敲一下都写一次存储
let draftTimer = 0;

function draftMap() {
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    const obj = raw ? JSON.parse(raw) : {};
    return obj && typeof obj === "object" ? obj : {};
  } catch (e) {
    return {};   // 隐私模式写不进去，或者存了脏数据，一律当没有
  }
}

function draftKeyOf(chId) {
  // 优先用事件带来的关卡号：错题本和复习都不经过 level_intro，
  // 那时 currentLevel 是空的，只靠它会所有题都挤到 "w/" 下面互相覆盖。
  const lv = curLevelId || (currentLevel && currentLevel.id) || "w";
  return lv + "/" + (chId || "");
}

function writeDraft(chId, code) {
  if (chId == null) return;
  try {
    const map = draftMap();
    if (code) map[draftKeyOf(chId)] = code;
    else delete map[draftKeyOf(chId)];
    localStorage.setItem(DRAFT_KEY, JSON.stringify(map));
  } catch (e) { /* 存不进去也不能影响做题 */ }
}

function readDraft(chId) {
  const code = draftMap()[draftKeyOf(chId)];
  return typeof code === "string" ? code : "";
}

/** 立刻把代码框里的字落盘。提交、退出、点提示之前都先调一次。 */
function flushDraft() {
  if (draftTimer) {
    clearTimeout(draftTimer);
    draftTimer = 0;
  }
  if (editor && curChId != null) writeDraft(curChId, editor.value);
}

/** 这一关通关了：把它的草稿全扫掉，重进是从头重练，不该再蹦出旧代码。 */
function dropLevelDrafts() {
  const lv = (currentLevel && currentLevel.id) || "w";
  try {
    const map = draftMap();
    Object.keys(map).forEach((k) => {
      if (k.indexOf(lv + "/") === 0) delete map[k];
    });
    localStorage.setItem(DRAFT_KEY, JSON.stringify(map));
  } catch (e) { /* 忽略 */ }
}

/* ---------------- 和 Pyodide 之间的两个通道 ---------------- */

/** Python 侧每一次 `view.xxx(...)` 都会调到这里，参数是一整条事件的 JSON 文本。 */
function emitEvent(jsonText) {
  let ev;
  try {
    ev = JSON.parse(jsonText);
  } catch (e) {
    console.error("事件解析失败", jsonText, e);
    return;
  }
  // start() 在装 Pyodide 之前已经把开场屏画出来了（按钮先禁用）。这时候
  // Python 侧的 game_intro 再过来，只当「装好了」的信号用：放开按钮，别重画。
  if (earlyGateBtn && ev.type === "game_intro") {
    pyReady = true;
    PERF_T.ready = performance.now();
    perfShow();
    earlyGateBtn.disabled = false;
    if (earlyGateNote && earlyGateNote.parentNode) {
      earlyGateNote.parentNode.removeChild(earlyGateNote);
    }
    earlyGateBtn = null;
    earlyGateNote = null;
    return;
  }
  // 连击条不排队：它是挂在「判对那一屏」上的装饰，得和判对同时出现。
  // 排队的话要等玩家点「下一题」才画出来，那时候人已经在下一题了，等于没播。
  if (gate && ev.type !== "combo") { heldEv.push(ev); return; }
  draw(ev);
}

/** Python 侧每一次 `ask_choice` / `ask_code` 都调到这里，返回一个 Promise。 */
function askInput(jsonText) {
  let req;
  try {
    req = JSON.parse(jsonText);
  } catch (e) {
    req = { kind: "choice" };
  }
  return new Promise((resolve) => {
    pending = { kind: req.kind, req, resolve };
    if (req.kind === "code") armCodeControls();
  });
}

/** 把玩家的答案交回引擎。value 为 null 表示输入通道断了（等于终端里的 Ctrl+D）。 */
function deliver(value) {
  if (!pending) return;
  // 交代码之前先把框里的字落一次盘：提交、退出、点提示都走这里，
  // 漏了这一步，「刚打完字 0.2 秒就退出」那一下的字就丢了
  if (pending.kind === "code") flushDraft();
  const resolve = pending.resolve;
  pending = null;
  if (submitBtn) submitBtn.disabled = true;
  resolve(value == null ? null : JSON.stringify(value));
}

/** 引擎在等代码：放开按钮、把焦点丢进代码框。
 *
 *  `preventScroll` 是必须的：换题时刚把页面滚回顶部，`focus()` 默认会把
 *  浏览器又拽到底部的编辑器，玩家的眼睛就落在「练习」那一段，看不到题面。
 */
function armCodeControls() {
  if (submitBtn) submitBtn.disabled = false;
  if (editor) editor.focus({ preventScroll: true });
}

/** 当前屏要玩家点一下才继续：开门后把攒下的事件按原顺序补画。
 *
 *  **补画途中如果又画出一个需要点击的屏（如 level_clear 设 gate="clear"），
 *  剩下的必须重新攒回去。** 否则那一屏刚画完就被后面的事件（level_map）盖掉——
 *  实测症状：最后一题点「看这一关的成绩」，通关画面一闪而过，直接落地图。
 */
function openGate() {
  gate = null;
  const q = heldEv;
  heldEv = [];
  for (let i = 0; i < q.length; i++) {
    draw(q[i]);
    if (gate) {
      heldEv = q.slice(i + 1);
      return;
    }
  }
}

/* ---------------- 事件分发 ---------------- */

function draw(ev) {
  const fn = RENDER[ev.type];
  if (!fn) {
    console.warn("不认识的画面事件：", ev.type, ev);
    return;
  }
  fn(ev);
}

const RENDER = {
  /* 画面 1：开场 */
  game_intro(ev) {
    screen = "intro";
    clearFlash();
    // 还没进任何一节，顶栏的章节名 / 称号 / 星数都留空，等选关时再填
    hudLv.textContent = "";
    hudTitle.textContent = "";
    hudStars.textContent = "";

    const card = el("div", "card");
    card.appendChild(el("h2", null, "python_quest"));
    card.appendChild(el("div", "sub", "边敲边学 Python · 第一章 01 表达式 · 02 字符串"));

    const prose = el("div", "prose");
    prose.textContent =
      "每一题都是三段：先读「理论精讲」，再看「例题」，最后自己在下面的框里写代码。" +
      "\n\n" +
      "写完按 Ctrl + Enter 提交，当场判分：对了进下一题；错了告诉你错在哪，改完再交。" +
      "\n\n" +
      "连着错 3 次会亮出「提示」，看过参考答案这一节最多拿 1 星。" +
      "\n\n" +
      "练习要自己一个字符一个字符敲进去——抄一遍的手感就是这一关要练的东西。";
    card.appendChild(prose);

    // 存档用不了就写在开场卡片里，别等做到第二题刷新了才发现
    if (storageBroken) {
      card.appendChild(banner("bad", "存档不可用：",
        "浏览器不让这个页面存数据（无痕窗口／禁用了站点数据／关闭时自动清除）。"
        + "现在做多少、刷新一下都会从第一节重新开始。"));
    }

    const row = el("div", "btnrow");
    const go = el("button", "btn primary", "开始");
    go.type = "button";
    go.addEventListener("click", () => openGate());
    row.appendChild(go);
    card.appendChild(row);

    if (ev && ev.early) {
      // start() 在装 Pyodide 之前先画的那一次：Python 还没装好，「开始」先按不动，
      // 等 Python 侧的 game_intro 真到了再放开（见 emitEvent）。
      go.disabled = true;
      earlyGateBtn = go;
      earlyGateNote = el("div", "sub",
        "正在准备 Python 运行环境…（这台机器要十几秒，准备好后「开始」就能点）");
      card.appendChild(earlyGateNote);
    } else {
      earlyGateBtn = null;
      earlyGateNote = null;
      pyReady = true;
    }

    gate = "intro";
    showBody(card);
  },

  /* 画面 2：选关 */
  level_map(ev) {
    screen = "map";
    currentLevel = null;
    editor = null;
    submitBtn = null;
    hintBtn = null;
    feedbackSlot = null;
    passCombo = null;
    progressBar = null;
    progressTrack = null;
    clearFlash();

    hudTitle.textContent = ev.title || "";
    const entries = ev.entries || [];
    const cleared = entries.filter((it) => it.state === "cleared");
    hudStars.textContent = stars(cleared.length ? Math.max(...cleared.map((it) => it.stars || 0)) : 0);

    // 左栏目录跟着地图一起刷新：过没过、几颗星、哪些关解锁了，都以这条事件为准
    outlineNow = null;
    setOutline(entries);

    const card = el("div", "card");
    card.appendChild(el("h2", null, "选关"));
    // 这句以前写死成「第一章一共五节，现在铺到 02 节」，加一章必错。
    // 现在由 CHAPTERS 推出来的 chapter / chapter_total 现算，章和节都跟着数据走。
    const groups = groupByChapter(entries);
    const coveredAll = groups.reduce((n, g) => n + g.covered, 0);
    const totalAll = groups.reduce((n, g) => n + g.total, 0);
    card.appendChild(el("div", "sub", totalAll
      ? "共 " + groups.length + " 章 " + totalAll + " 节，现在铺到 " + coveredAll + " 节。"
      : "现在铺到 " + coveredAll + " 节。"));

    for (const group of groups) {
      if (group.title || group.id) {
        const head = el("div", "map-ch");
        head.appendChild(el("span", "map-chname", group.title || ("第 " + group.id + " 章")));
        if (group.total) {
          head.appendChild(el("span", "map-chcount", group.covered + "/" + group.total + " 节"));
        }
        card.appendChild(head);
      }
      card.appendChild(renderMapGroup(group.entries));
    }

    const row = el("div", "btnrow");
    const wb = el("button", "btn", "错题本");
    wb.type = "button";
    wb.addEventListener("click", () => deliver("w"));
    row.appendChild(wb);

    const quit = el("button", "btn", "退出");
    quit.type = "button";
    quit.addEventListener("click", () => deliver("q"));
    row.appendChild(quit);
    card.appendChild(row);

    showBody(card);
  },

  /* 画面 3：本节介绍 */
  level_intro(ev) {
    screen = "level_intro";
    const lv = ev.level || {};
    currentLevel = lv;
    editor = null;
    submitBtn = null;
    hintBtn = null;
    feedbackSlot = null;
    passCombo = null;
    progressBar = null;
    progressTrack = null;

    hudLv.textContent = "第 " + lv.id + " 节 · " + String(lv.title || "");
    hudStars.textContent = stars(0);

    const card = el("div", "card");
    card.appendChild(el("div", "sub", lv.scene || ""));
    card.appendChild(el("h2", null, lv.title || ""));
    const prose = el("div", "prose");
    prose.textContent = lv.intro || "";
    card.appendChild(prose);
    card.appendChild(el("div", "out", "本关共 " + (ev.total || 0) + " 道题，每题一次提交、一次判分。"));

    const row = el("div", "btnrow");
    const go = el("button", "btn primary", "进入本节");
    go.type = "button";
    go.addEventListener("click", () => openGate());
    row.appendChild(go);
    card.appendChild(row);

    gate = "level_intro";
    showBody(card);
  },

  /* 画面 4：答题页（单栏：理论精讲 → 例题 → 练习 → 代码框） */
  challenge_start(ev) {
    screen = "challenge";
    const ch = ev.challenge || {};
    const inWB = ev.mode === "wrong_book";
    const inReview = ev.mode === "review";
    curMode = ev.mode || "level";
    // 关卡号跟着事件走：错题本 / 复习都不经过 level_intro，currentLevel 是空的
    curLevelId = ev.level_id || (currentLevel && currentLevel.id) || null;
    outlineNow = curLevelId && ch.id ? { levelId: curLevelId, chId: ch.id } : null;
    renderOutline();

    // 诊断：引擎从存档里接上了第几题。这是「刷新后到底有没有接上」的铁证。
    diag({ ev: "challenge", id: ch.id, index: ev.index, total: ev.total,
           mode: ev.mode || "" });

    const card = el("div", "card");
    const levelId = (currentLevel && currentLevel.id) || null;
    const head = section("理论精讲", "THEORY");
    if (inReview) {
      // 复习不记进度：得当场说清楚，否则做完一题还以为自己推进了
      head.appendChild(el("span", "right",
        "复习 · 不记进度" + (ev.index && ev.total ? " · 第 " + ev.index + "/" + ev.total + " 题" : "")));
    } else if (!inWB && ev.index && ev.total) {
      head.appendChild(el("span", "right", "第 " + ev.index + " / " + ev.total + " 题"));
    }
    if (EDIT && levelId && !inWB) {
      // 只有本机开了 --edit 才有这个按钮；没有接口时 EDIT 是 null，这里整个不成立
      const badge = editBadge(levelId, ch.id, "theory");
      if (badge) head.appendChild(badge);
      const ed = el("button", "btn mini", "改文案");
      ed.type = "button";
      ed.title = "只在 python web/serve.py --edit 下出现；改的是讲解和例题，不动判分";
      ed.addEventListener("click", () => openEditor(levelId, ch.id));
      head.appendChild(ed);
    }
    card.appendChild(head);

    const theory = el("div", "prose");
    theory.textContent = ch.theory || "";
    card.appendChild(theory);

    if (ch.example) {
      const ex = section("例题", "EXAMPLE");
      ex.appendChild(el("span", "grey", "仅供参考，不用提交"));
      if (EDIT && levelId) {
        const badge = editBadge(levelId, ch.id, "example");
        if (badge) ex.appendChild(badge);
      }
      card.appendChild(ex);
      card.appendChild(codeBlock(ch.example));
      if (ch.example_expected) {
        const out = el("div", "out");
        out.textContent = "运行结果：" + String(ch.example_expected).replace(/\n/g, "　");
        card.appendChild(out);
      }
    }

    card.appendChild(section("练习", "PRACTICE"));
    const ask = el("div", "prose");
    ask.textContent = ch.prompt || "";
    card.appendChild(ask);

    /* 写代码的框：跟着内容往下排，不做固定底栏 */
    const area = el("div");
    area.id = "code-area";

    feedbackSlot = el("div");
    feedbackSlot.id = "pq-fb";
    area.appendChild(feedbackSlot);
    passCombo = null;        // 新题进来：上一题的连击条已经随那一屏一起没了

    editor = el("textarea");
    editor.id = "editor";
    editor.spellcheck = false;
    editor.rows = 3;
    editor.placeholder = "在这里写代码，Ctrl + Enter 提交";

    // 上次退出时框里写到一半的字，原样填回来——这就是「任意时刻退出都不白写」
    const draft = readDraft(ch.id);
    if (draft) {
      editor.value = draft;
      editor.style.height = "auto";
      editor.style.height = Math.max(editor.scrollHeight, 60) + "px";
    }

    editor.addEventListener("input", () => {
      editor.style.height = "auto";
      editor.style.height = Math.max(editor.scrollHeight, 60) + "px";
      // 边敲边存：停手 300ms 就落盘，不用等提交
      if (draftTimer) clearTimeout(draftTimer);
      draftTimer = setTimeout(() => {
        draftTimer = 0;
        writeDraft(curChId, editor.value);
      }, DRAFT_DELAY);
    });
    editor.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        submitCode();
      }
    });
    area.appendChild(editor);

    const row = el("div", "btnrow");
    submitBtn = el("button", "btn primary", "提交");
    submitBtn.type = "button";
    submitBtn.addEventListener("click", submitCode);
    row.appendChild(submitBtn);

    hintBtn = el("button", "btn", "提示");
    hintBtn.type = "button";
    hintBtn.classList.add("hidden");
    hintBtn.addEventListener("click", () => deliver("提示"));
    row.appendChild(hintBtn);

    const quit = el("button", "btn", inWB ? "放弃这题" : inReview ? "退出复习" : "退出本关");
    quit.type = "button";
    quit.addEventListener("click", () => deliver("q"));
    row.appendChild(quit);

    row.appendChild(el("span", "hintkeys", "Ctrl + Enter 提交"));
    area.appendChild(row);

    const track = el("div", "track hidden");
    progressBar = el("i");
    progressBar.style.width = "0%";
    track.appendChild(progressBar);
    area.appendChild(track);
    progressTrack = track;

    card.appendChild(area);
    showBody(card);

    // 记住这一题在整关里的位置，「下一题」按钮要靠它判断是不是最后一题；
    // curChId 给草稿分键用（错题本模式下 index/total 是 null，ch.id 照样有）
    curIndex = ev.index || null;
    curTotal = ev.total || null;
    curChId = ch.id || null;

    if (pending && pending.kind === "code") armCodeControls();
    scrollTopStart();
  },

  challenge_pass(ev) {
    // 判对的结果摆在这道题自己的卡片里（代码框上方），和判错同一个槽——
    // 不再走 pushFlash。走顶部闪存区的话，玩家滚在下面看不见，而且下一题的
    // challenge_start 会把 #pq-body 整块换掉，结果就「跑到下一题上面」去了。
    const ok = banner("ok", "通过了", "");
    if (ev.expected_output) {
      ok.appendChild(el("div", "out", "运行结果是："));
      ok.appendChild(codeBlock(ev.expected_output));
    }
    addFeedback(ok);
    if (hintBtn) hintBtn.classList.add("hidden");
    if (submitBtn) submitBtn.disabled = true;
    // 这题过了：草稿没用处了，删掉，下次（比如通关后重练）进来是空框
    if (curChId != null) writeDraft(curChId, "");

    // 目录里当场给它打个勾。复习过了不算「这一节做过这题」，所以跳过。
    // 真正的状态以存档为准，下次 level_map 会把整栏重画一遍。
    if (curMode !== "review" && curLevelId && curChId && outlineData) {
      for (const it of outlineData) {
        if (it.id !== curLevelId) continue;
        for (const c of it.challenges || []) if (c.id === curChId) c.passed = true;
      }
      renderOutline();
    }

    // 连击条的位置：就在这张绿框里、按钮上方。判完之后玩家的眼睛正在这儿，
    // 顶栏又远又小（旧版画在顶栏，字号比正文还小一档，几乎没人看得见）。
    passCombo = el("div", "comboline");
    ok.appendChild(passCombo);

    // 停在这一屏：引擎判完立刻往下发 challenge_start，这里拦一下，
    // 让玩家先看清结果，点按钮再翻页（和 level_clear 的 gate 同一套机制）。
    // 错题本模式下翻页其实是「回错题本列表」；复习判完引擎就直接返回了，
    // 下一屏是主循环重新发的 level_map，所以这里是「回到关卡列表」。
    const inWB = curMode === "wrong_book";
    const inReview = curMode === "review";
    const isLast = !inWB && !inReview && curIndex != null && curTotal != null
      && curIndex >= curTotal;
    const label = inWB ? "回到错题本" : inReview ? "回到关卡列表"
      : (isLast ? "看这一关的成绩" : "下一题");

    const row = el("div", "btnrow");
    const next = el("button", "btn primary", label);
    next.type = "button";
    next.id = "btn-next";
    next.addEventListener("click", () => openGate());
    row.appendChild(next);
    ok.appendChild(row);

    gate = "pass";
    if (editor) editor.blur();
  },

  challenge_fail(ev) {
    const bad = banner("bad", "没过：", ev.message || "");
    if (ev.hint_available && hintBtn) {
      hintBtn.classList.remove("hidden");
      bad.appendChild(el("div", "out",
        "连错 3 次了，可以点「提示」看参考答案（看过这一节最多 1 星）。"));
    }
    addFeedback(bad);
    if (submitBtn) submitBtn.disabled = false;
    if (editor) {
      editor.focus();
      editor.setSelectionRange(editor.value.length, editor.value.length);
    }
  },

  hint_refused(ev) {
    const left = Math.max(0, (ev.needed || 3) - (ev.fails || 0));
    addFeedback(banner("warn", "还不能看提示：",
      "已经错了 " + (ev.fails || 0) + " 次，再错 " + left + " 次才会亮出参考答案。先自己想想。"));
    if (submitBtn) submitBtn.disabled = false;
  },

  hint_solution(ev) {
    const box = banner("warn", "参考答案", "（看过提示，这一节最多 1 星）");
    if (ev.solution) box.appendChild(codeBlock(ev.solution));
    addFeedback(box);
    if (hintBtn) hintBtn.classList.add("hidden");
    if (submitBtn) submitBtn.disabled = false;
    if (editor) editor.focus();
  },

  combo(ev) {
    // 只在判对那一屏画（`passCombo` 在、而且还挂在文档上才算）。
    // 别的画面上没有连击条的位置，直接忽略——连击是当次手感，
    // 不值得为它单独占一屏。
    if (!passCombo || !passCombo.isConnected) return;
    passCombo.textContent = "★ 连击 x" + ev.count + " · 一提交就过，手感来了！";
  },

  challenge_progress(ev) {
    if (!progressBar) return;
    const pct = ev.total ? Math.round((ev.done / ev.total) * 100) : 0;
    progressBar.style.width = pct + "%";
    if (progressTrack) progressTrack.classList.toggle("hidden", pct <= 0);
  },

  /* 画面 5：通关 */
  level_clear(ev) {
    screen = "clear";
    const lv = ev.level || currentLevel || {};
    const n = ev.stars || 0;
    clearFlash();
    hudStars.textContent = stars(n);
    editor = null;
    submitBtn = null;
    hintBtn = null;
    feedbackSlot = null;
    passCombo = null;
    progressBar = null;
    progressTrack = null;
    dropLevelDrafts();   // 通关了，这一关的草稿全清，重进从头重练

    const card = el("div", "card");
    card.appendChild(el("div", "sub", "第 " + (lv.id || "") + " 节 · 通关"));
    card.appendChild(el("h2", null, lv.title || "本节通关"));

    const st = el("div", "clearstars");
    for (let i = 0; i < 3; i++) {
      const s = el("i", i < n ? "on" : "", i < n ? "★" : "☆");
      st.appendChild(s);
    }
    card.appendChild(st);

    const why = n >= 3 ? "三颗星：没用提示 + 每一题都一次写对。"
      : n === 2 ? "两颗星：没用提示，中途改对过。"
        : "一颗星：看过参考答案，本轮封顶 1 星。再练一遍可以刷回三颗星。";
    card.appendChild(el("div", "prose", why));
    card.appendChild(el("div", "out", "下一节练字符串：type()、拼接、len()，还有 f-string。"));

    const row = el("div", "btnrow");
    const back = el("button", "btn primary", "回到关卡列表");
    back.type = "button";
    back.addEventListener("click", () => openGate());
    row.appendChild(back);
    card.appendChild(row);

    gate = "clear";
    showBody(card);
  },

  /* 错题本 */
  wrong_book(ev) {
    screen = "wrong_book";
    editor = null;
    submitBtn = null;
    hintBtn = null;
    feedbackSlot = null;
    passCombo = null;
    progressBar = null;
    progressTrack = null;

    const items = ev.items || [];
    const card = el("div", "card");
    card.appendChild(el("h2", null, "错题本"));
    card.appendChild(el("div", "sub", "做错过的题都在这里，做对一道划掉一道。"));

    items.forEach((it, i) => {
      const btn = el("button", "miss");
      btn.type = "button";
      btn.appendChild(el("div", "head",
        (i + 1) + "　" + (it.level_title || it.level_id || "") + " · [" + it.challenge_id + "]"));
      btn.appendChild(el("div", "ask", it.prompt || ""));
      if (it.hint) btn.appendChild(el("div", "out", "点拨：" + it.hint));
      btn.addEventListener("click", () => deliver(it.challenge_id));
      card.appendChild(btn);
    });

    const row = el("div", "btnrow");
    const quit = el("button", "btn", "退出错题本");
    quit.type = "button";
    quit.addEventListener("click", () => deliver("q"));
    row.appendChild(quit);
    card.appendChild(row);

    showBody(card);
  },

  /* 错题本是空的：必须占满整屏 + 门闩。
   *
   * 原来只 pushFlash 往顶部闪存区塞一行——玩家点的是地图页**底部**的「错题本」
   * 按钮，提示画在屏幕外，观感就是「点了没反应」。
   * 换整屏卡片也不能只换：引擎发完这个事件就 return，主循环紧接着发 level_map，
   * 不拦一下这张卡片会被地图立刻盖掉。所以和 level_clear 一样设 gate。
   */
  wrong_book_empty() {
    screen = "wrong_book";
    clearFlash();
    editor = null;
    submitBtn = null;
    hintBtn = null;
    feedbackSlot = null;
    passCombo = null;

    const card = el("div", "card");
    card.appendChild(el("h2", null, "错题本是空的"));
    card.appendChild(el("div", "sub", "还没有做错过的题。"));
    card.appendChild(el("div", "prose",
      "错题本专门收集你做错过的题，做对一道划掉一道。现在里面是空的，" +
      "接着往下练就好——做错了会自动进来，不用手动添加。"));

    const row = el("div", "btnrow");
    const back = el("button", "btn primary", "回到关卡列表");
    back.type = "button";
    back.addEventListener("click", () => openGate());
    row.appendChild(back);
    card.appendChild(row);

    gate = "wb_empty";
    showBody(card);
    scrollTopStart();
  },

  /* 错题本全清了：同上，整屏 + 门闩，否则会被紧随其后的 level_map 盖掉。 */
  wrong_book_done() {
    screen = "wrong_book";
    clearFlash();
    editor = null;
    submitBtn = null;
    hintBtn = null;
    feedbackSlot = null;
    passCombo = null;

    const card = el("div", "card");
    card.appendChild(el("h2", null, "错题本全清了"));
    card.appendChild(el("div", "prose", "做错过的题都重新做对了，列表已清空。"));

    const row = el("div", "btnrow");
    const back = el("button", "btn primary", "回到关卡列表");
    back.type = "button";
    back.addEventListener("click", () => openGate());
    row.appendChild(back);
    card.appendChild(row);

    gate = "wb_empty";
    showBody(card);
    scrollTopStart();
  },

  wrong_book_cleared(ev) {
    const ch = ev.challenge || {};
    pushFlash(banner("ok", "练对了：", "[" + (ch.id || "") + "] 已从错题本划掉。"));
  },

  wrong_book_stay(ev) {
    const ch = ev.challenge || {};
    pushFlash(banner("bad", "还没过：", "[" + (ch.id || "") + "] 先留在错题本里，下次再来。"));
  },

  notice(ev) {
    const text = String(ev.text || "").trim();
    if (!text) return;
    const kind = ev.kind === "warn" ? "warn" : ev.kind === "bye" ? "note" : "note";
    pushFlash(banner(kind, "", text));
  },
};

/* ---------------- 提交代码 ---------------- */

function submitCode() {
  if (!pending || pending.kind !== "code" || !editor) return;
  const code = editor.value;
  if (!code.trim()) {
    // 空代码交给引擎判定（它会回一条「代码不能为空」），界面不自己拦
    deliver(code);
    return;
  }
  deliver(code);
}

/* ---------------- 临时计时浮层（2026-12-21 排查线上慢，量完就删） ----------------
 *
 * 把「导航开始 → 开场屏 / 下载 wasm 用了多少字节、是否命中缓存 / loadPyodide() 初始化 /
 * 到 Python 就绪」四段直接画在页面右下角，不用开控制台就能看。
 * 纯测量，不参与游戏逻辑；pointer-events:none 不挡点击。
 */
const PERF_T = { mod: performance.now(), early: null, imp: null, load: null, ready: null };

function perfText() {
  const nav = performance.getEntriesByType("navigation")[0] || {};
  const res = performance.getEntriesByType("resource").filter(
    (e) => /pyodide|npmmirror/.test(e.name));
  const f = (n) => (n == null ? "—" : Math.round(n) + "ms");
  const lines = [];
  lines.push("⏱ 计时（临时） " + new Date().toLocaleTimeString());
  lines.push("导航→脚本开始  " + f(PERF_T.mod));
  lines.push("导航→开场屏    " + f(PERF_T.early));
  lines.push("import mjs     " + f(PERF_T.imp));
  lines.push("loadPyodide()  " + f(PERF_T.load));
  lines.push("导航→pyReady   " + f(PERF_T.ready));
  lines.push("DOMContentLoaded " + f(nav.domContentLoadedEventEnd));
  for (const e of res) {
    lines.push(e.name.split("/").pop() + "  " + Math.round(e.duration) + "ms  xfer="
      + e.transferSize + " enc=" + e.encodedBodySize
      + (e.transferSize === 0 ? "  缓存命中" : "  重新下载"));
  }
  if (PERF_T.ready == null) lines.push("（还在等 Python 就绪…）");
  return lines.join("\n");
}

function perfShow() {
  let box = document.getElementById("pq-perf");
  if (!box) {
    box = document.createElement("div");
    box.id = "pq-perf";
    box.style.cssText = "position:fixed;right:8px;bottom:8px;z-index:9999;max-width:48vw;"
      + "background:rgba(8,14,24,.92);color:#9fe8ff;border:1px solid #2b5f73;border-radius:8px;"
      + "padding:8px 10px;font:12px/1.5 Consolas,monospace;white-space:pre-wrap;pointer-events:none;";
    document.body.appendChild(box);
  }
  box.textContent = perfText();
}

/* ---------------- 启动 ---------------- */

function fatal(msg) {
  clear(bodyEl);
  const card = el("div", "card");
  card.appendChild(el("h2", null, "起不来了"));
  card.appendChild(el("div", "prose", msg));
  bodyEl.appendChild(card);
}

async function start() {
  // 存档能不能用，先探一次。探不通就当场警告，别等玩家做到第二题才发现。
  markStorage(!storageWorks());
  if (storageBroken) {
    pushFlash(banner("bad", "存档不可用：",
      "浏览器不让这个页面存数据（无痕窗口／禁用了站点数据／关闭时自动清除）。"
      + "现在刷新页面会从第一节重新开始。"));
  }

  // 诊断：记下这是本机第几次打开这个页面，并带上当时存档的原文。
  // 「次数一直不涨」= 存储根本没留住；「次数在涨但存档是 null」= 被清掉了。
  try {
    const n = (parseInt(localStorage.getItem(DIAG_KEY), 10) || 0) + 1;
    localStorage.setItem(DIAG_KEY, String(n));
  } catch (e) { /* 存不住就只报一次 */ }
  diag(Object.assign({ ev: "boot", storage_ok: !storageBroken,
                      ua: navigator.userAgent }, diagSnapshot("boot")));

  let savedFont = FONT_DEFAULT;
  try { savedFont = parseInt(localStorage.getItem(FONT_KEY), 10) || FONT_DEFAULT; }
  catch (e) { /* 读不到就用默认字号，不能因为这一个读失败让整局起不来 */ }
  applyFont(savedFont);

  // 先出画面：Pyodide 装起来要十几秒（每次打开、每次刷新都得从头来一遍），
  // 别让人对着「正在载入」那行字干等。开场卡片上的字全是写死的，先画出来；
  // 「开始」按钮先禁用，等 Python 侧的 game_intro 到了再放开（见 emitEvent）。
  RENDER.game_intro({ early: true });
  PERF_T.early = performance.now();
  perfShow();

  let loadPyodide;
  const tImp = performance.now();
  try {
    ({ loadPyodide } = await import(PQ_URL + "pyodide.mjs"));
  } catch (e) {
    fatal("找不到 Pyodide（" + PQ_URL + "pyodide.mjs）。本地请用 `python web/serve.py` 起服务再打开页面，"
      + "直接双击 index.html 是打不开的。\n\n" + e);
    return;
  }
  PERF_T.imp = performance.now() - tImp;

  const tLoad = performance.now();
  const py = await loadPyodide({ indexURL: PQ_URL });
  PERF_T.load = performance.now() - tLoad;
  perfShow();
  PYODIDE = py;

  // 顺便问一句「这台机器能不能改文案」。服务端回 edit: false（没 --edit）就保持 null，
  // 界面上不会多出任何入口——发布出去的静态页连这个请求都发不出去。
  await probeEdit();

  // 把项目源码写进虚拟盘：这一步之后 Python 侧就是一个普通项目目录
  const dirs = new Set();
  for (const rel of FILES) {
    const parts = rel.split("/");
    if (parts.length > 1) dirs.add(parts.slice(0, -1).join("/"));
  }
  py.FS.mkdirTree(PROJ);
  for (const d of dirs) py.FS.mkdirTree(PROJ + "/" + d);

  // 成品网页包（tools/build_site.py 生成的 dist/）里，这些文件在 files.bundle.js 的
  // window.__PQ_BUNDLE__ 里，是 base64 的 UTF-8 文本；本地开发没有它，照旧 fetch。
  const bundle = window.__PQ_BUNDLE__ || null;
  const fromB64 = (s) => new TextDecoder().decode(
    Uint8Array.from(atob(s), (c) => c.charCodeAt(0)));

  for (const rel of FILES) {
    let text;
    if (bundle && typeof bundle[rel] === "string") {
      text = fromB64(bundle[rel]);
    } else {
      // 页面在 /web/ 下，项目根是它上一级；open 在 / 时也正好指到根
      const res = await fetch("../" + rel, { cache: "no-store" });
      if (!res.ok) throw new Error("取不到 " + rel + "（HTTP " + res.status + "）");
      text = await res.text();
    }
    py.FS.writeFile(PROJ + "/" + rel, text, { encoding: "utf8" });
  }

  py.globals.set("_pq_emit", emitEvent);
  py.globals.set("_pq_read", askInput);
  py.globals.set("_pq_storage", {
    get: () => {
      let raw = null;
      try { raw = localStorage.getItem(STORAGE_KEY); } catch (e) { raw = null; }
      diag({ ev: "load", engine_saw: raw === null ? "null"
        : raw.slice(0, 400), engine_saw_len: raw === null ? -1 : raw.length });
      return raw;
    },
    set: (text) => {
      // 写完立刻读回来核对：写得进去、读得一致，才算真存住了。
      // 存不住（无痕窗口、关页面自动清、配额满）不再装作没事，顶栏亮红字。
      let ok = false;
      try {
        localStorage.setItem(STORAGE_KEY, text);
        ok = localStorage.getItem(STORAGE_KEY) === text;
        if (!ok) markStorage(true);
        else if (storageBroken) markStorage(false);
      } catch (e) {
        markStorage(true);
      }
      diag({ ev: "save", ok, wrote_len: text.length,
             stored_len: (() => {
               try {
                 const v = localStorage.getItem(STORAGE_KEY);
                 return v === null ? -1 : v.length;
               } catch (e) { return -2; }
             })() });
    },
  });

  // 引擎一直跑到玩家退出才返回，所以这里不 await 结束就没人能交互——只 await 报错
  const running = py.runPythonAsync(`
import sys
if "${PROJ}" not in sys.path:
    sys.path.insert(0, "${PROJ}")
from web.boot import boot
await boot(_pq_emit, _pq_read, _pq_storage)
`);
  running.catch((e) => fatal("引擎跑挂了：\n" + (e && e.stack ? e.stack : e)));
}

/* 给无头验收脚本用：看状态、按上面板上的按钮。正式玩用不到。 */
window.__PQ__ = {
  get screen() { return screen; },
  get pendingKind() { return pending ? pending.kind : null; },
  get gate() { return gate; },
  get heldCount() { return heldEv.length; },
  get pyReady() { return pyReady; },   // 开场屏先画出来了，但 Python 装好了没有看这个
  get perf() { return perfText(); },    // 临时计时浮层的原文（排查线上慢用）
  deliver,
  openGate,
};

// 诊断：页面被关掉 / 刷新的那一刻，存档还在不在。刷新前后各一条就能对上账。
window.addEventListener("pagehide", () => diag(Object.assign({ ev: "hide" }, diagSnapshot("hide"))));

start().catch((e) => fatal(String(e && e.stack ? e.stack : e)));
