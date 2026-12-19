// 소설 검수실 - 화면(브라우저) 쪽 코드
import "./style.css";
import * as Y from "yjs";
import YProvider from "y-partyserver/provider";
import { Editor, Mark, Extension, getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import Collaboration from "@tiptap/extension-collaboration";
import CollaborationCaret from "@tiptap/extension-collaboration-caret";
import { TextStyle, Color, BackgroundColor, FontSize } from "@tiptap/extension-text-style";
import TextAlign from "@tiptap/extension-text-align";
import { ySyncPluginKey, absolutePositionToRelativePosition, relativePositionToAbsolutePosition, prosemirrorToYXmlFragment, yXmlFragmentToProseMirrorRootNode } from "@tiptap/y-tiptap";
import { Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { Slice, DOMSerializer } from "@tiptap/pm/model";
import { marked } from "marked";
import TurndownService from "turndown";

const $ = (s) => document.querySelector(s);
const PARTY = "novel-doc";
const PROTO = location.protocol === "https:" ? "wss" : "ws";
const USER_COLORS = ["#7c9cff", "#b18cff", "#ff7ab6", "#3fd0c9", "#ffb547", "#6fdc8c"];
const TEXT_COLORS = ["#111111", "#5f6368", "#d93025", "#e8710a", "#c99700", "#188038", "#1a73e8", "#7b1fa2", "#c2185b", "#ffffff"];
const BG_COLORS = ["#fff59d", "#ffd6a5", "#ffc9c9", "#c8f7c5", "#c5e4ff", "#e3d4ff", "#f1f3f4", "#ffe0f0"];

let me = JSON.parse(localStorage.getItem("nr_me") || "null");
let indexDoc, indexProvider, docsArr;
let cur = null; // 열려 있는 문서 { id, ydoc, provider, editor, comments }
let pendingImport = null; // { id, html }
let activeComment = null;

/* ───────── 공통 도구 ───────── */
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const fmt = (t) => {
  if (!t) return "";
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}.${p(d.getMonth() + 1)}.${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add("hidden"), 2200);
}
function showView(id) {
  document.querySelectorAll(".view").forEach((v) => v.classList.add("hidden"));
  $("#" + id).classList.remove("hidden");
}
function modal({ title, html = "", buttons = [] }) {
  return new Promise((resolve) => {
    const m = $("#modal");
    const box = m.querySelector(".modal-box");
    box.innerHTML = `<div class="modal-title">${esc(title)}</div><div class="modal-body">${html}</div><div class="modal-btns"></div>`;
    const btns = box.querySelector(".modal-btns");
    const close = (v) => { m.classList.add("hidden"); resolve(v); };
    buttons.forEach((b) => {
      const el = document.createElement("button");
      el.className = "btn " + (b.cls || "");
      el.textContent = b.label;
      el.onclick = () => close(b.value ? b.value(box) : b.ret);
      btns.appendChild(el);
    });
    m.onclick = (e) => { if (e.target === m) close(undefined); };
    m.classList.remove("hidden");
    const inp = box.querySelector("input");
    if (inp) { inp.focus(); inp.select(); inp.onkeydown = (e) => { if (e.key === "Enter") btns.lastChild.click(); }; }
  });
}
const askText = (title, value = "") =>
  modal({
    title,
    html: `<input class="modal-input" value="${esc(value)}" />`,
    buttons: [{ label: "취소", ret: null }, { label: "확인", cls: "primary", value: (b) => b.querySelector("input").value.trim() }],
  });
const confirmBox = (title, msg, okLabel = "확인") =>
  modal({ title, html: `<p>${msg}</p>`, buttons: [{ label: "취소", ret: false }, { label: okLabel, cls: "danger", ret: true }] });

/* ───────── 1) 입장 ───────── */
function initLogin() {
  let color = me?.color || USER_COLORS[0];
  const pick = $("#colorPick");
  pick.innerHTML = USER_COLORS.map((c) => `<button class="sw ${c === color ? "on" : ""}" data-c="${c}" style="background:${c}"></button>`).join("");
  pick.onclick = (e) => {
    const c = e.target.dataset.c;
    if (!c) return;
    color = c;
    pick.querySelectorAll(".sw").forEach((s) => s.classList.toggle("on", s.dataset.c === c));
  };
  $("#loginName").value = me?.name || "";
  const go = async () => {
    const name = $("#loginName").value.trim();
    const code = $("#loginCode").value.trim();
    if (!name) return ($("#loginErr").textContent = "이름을 적어 주세요.");
    try {
      const r = await fetch("/api/check?code=" + encodeURIComponent(code)).then((r) => r.json());
      if (!r.ok) return ($("#loginErr").textContent = "입장 코드가 맞지 않아요.");
    } catch {
      return ($("#loginErr").textContent = "서버에 연결하지 못했어요. 인터넷을 확인해 주세요.");
    }
    me = { name, code, color };
    localStorage.setItem("nr_me", JSON.stringify(me));
    $("#loginErr").textContent = "";
    start();
  };
  $("#loginBtn").onclick = go;
  $("#loginCode").onkeydown = (e) => { if (e.key === "Enter") go(); };
  $("#loginName").onkeydown = (e) => { if (e.key === "Enter") $("#loginCode").focus(); };
  showView("login");
}

function start() {
  connectIndex();
  window.onhashchange = route;
  route();
}

function route() {
  const m = location.hash.match(/^#\/doc\/([\w-]+)/);
  const a = location.hash.match(/^#\/all\/([\w-]+)/);
  if (!a) closeAll();
  if (m) openDoc(m[1]);
  else if (a) { closeDoc(); openAll(a[1]); }
  else { closeDoc(); renderHome(); showView("home"); }
}

/* ───────── 2) 문서 목록 ───────── */
function connectIndex() {
  if (indexProvider) return;
  indexDoc = new Y.Doc();
  indexProvider = new YProvider(location.host, "doc-index", indexDoc, { party: PARTY, protocol: PROTO, params: { code: me.code } });
  docsArr = indexDoc.getArray("docs");
  docsArr.observe(() => { renderHome(); if (cur) $("#docTitle").textContent = docInfo(cur.id)?.title || "원고"; });
  indexProvider.on("connection-close", (e) => { if (e?.code === 1006 || e?.code === 1008) checkCodeStillValid(); });
}
async function checkCodeStillValid() {
  try {
    const r = await fetch("/api/check?code=" + encodeURIComponent(me.code)).then((r) => r.json());
    if (!r.ok) { localStorage.removeItem("nr_me"); location.hash = ""; location.reload(); }
  } catch {}
}
const docInfo = (id) => docsArr?.toArray().find((d) => d.id === id);

function renderHome() {
  if (!me) return;
  $("#homeMe").innerHTML = `<i style="background:${me.color}"></i>${esc(me.name)}`;
  const all = (docsArr?.toArray() || []).slice().sort((a, b) => b.createdAt - a.createdAt);
  const nHidden = all.filter((d) => d.hidden).length;
  const list = all.filter((d) => showHidden || !d.hidden);
  $("#docList").innerHTML = (list.length
    ? list.map((d) => `
      <div class="doc-card glass ${d.hidden ? "is-hidden" : ""}" data-id="${d.id}">
        <div class="doc-icon">${d.type === "docx" ? "📘" : d.type === "md" ? "📝" : "📄"}</div>
        <div class="doc-meta"><div class="doc-name">${esc(d.title)}</div>
        ${d.cOpen != null ? `<div class="doc-cnt"><span class="cnt-open" title="열린 댓글">💬<span class="cl"> 열린 댓글</span> ${d.cOpen}</span><span class="cnt-done" title="완료">✓<span class="cl"> 완료</span> ${d.cDone}</span></div>` : ""}
        <div class="doc-sub">${d.splitFrom ? `✂️ ${esc(d.splitFrom)}에서 나눔${d.appliedAt ? ` · 📥 원본에 반영 ${fmt(d.appliedAt)}` : ""}` : d.merged ? "🧩 회차를 합친 원본" : isOriginal(d) ? "📖 누르면 회차 내용이 실시간으로 반영된 전체 화면" : `${esc(d.createdBy)} · ${fmt(d.createdAt)}`}</div></div>
        ${d.hidden ? `<button class="btn ghost sm" data-act="unhide">다시 보이기</button>` : ""}
        ${isOriginal(d) && !d.hidden ? `<button class="btn primary sm" data-act="merge" title="회차들을 댓글·기록과 함께 한 문서로 합치기">🧩 한 문서로 합치기</button>` : ""}
        ${isOriginal(d) ? `<button class="btn ghost sm" data-act="raw" title="나누기 전 원본 파일을 그대로 열기">옛 원본 열기</button>` : ""}
        <button class="btn ghost sm" data-act="rename">이름 바꾸기</button>
        <button class="btn ghost sm" data-act="del">목록에서 삭제</button>
      </div>`).join("")
    : `<div class="empty">아직 올린 원고가 없어요. 위에서 파일을 올려 보세요.</div>`)
    + (setTimeout(fillCounts, 300), "") + (nHidden ? `<button id="toggleHidden" class="btn ghost sm hidden-toggle">${showHidden ? "숨긴 문서 감추기" : `숨긴 문서 ${nHidden}개 보기 (합치기 전 회차·옛 원본)`}</button>` : "");
}
let showHidden = false;
// 목록에 보일 댓글 수 (열린 · 완료). 문서의 댓글이 바뀌면 목록 정보에 적어 둠
function countComments(cm) {
  let o = 0, r = 0;
  cm.forEach((c) => { const st = c.get("status"); if (st === "open") o++; else if (st === "resolved") r++; });
  return { cOpen: o, cDone: r };
}
function saveCounts(id, cm) {
  if (!docsArr) return;
  const { cOpen, cDone } = countComments(cm);
  const i = docsArr.toArray().findIndex((d) => d.id === id);
  if (i < 0) return;
  const d = docsArr.get(i);
  if (d.cOpen === cOpen && d.cDone === cDone) return;
  indexDoc.transact(() => { docsArr.delete(i, 1); docsArr.insert(i, [{ ...d, cOpen, cDone }]); });
}
// 아직 숫자가 없는 문서는 하나씩 열어서 세어 둠 (처음 한 번)
const countTried = new Set();
let countBusy = false;
async function fillCounts() {
  if (countBusy || !docsArr || !me) return;
  const todo = docsArr.toArray().find((d) => !d.hidden && d.cOpen == null && !countTried.has(d.id));
  if (!todo) return;
  countBusy = true; countTried.add(todo.id);
  try { const { yd, pv } = await loadYDoc(todo.id); saveCounts(todo.id, yd.getMap("comments")); pv.destroy(); yd.destroy(); } catch {}
  countBusy = false;
  setTimeout(fillCounts, 200);
}
$("#docList").onclick = async (e) => {
  if (e.target.id === "toggleHidden") { showHidden = !showHidden; return renderHome(); }
  const card = e.target.closest(".doc-card");
  if (!card) return;
  const id = card.dataset.id;
  const act = e.target.dataset.act;
  const i = docsArr.toArray().findIndex((d) => d.id === id);
  if (act === "rename") {
    const t = await askText("원고 이름 바꾸기", docsArr.get(i).title);
    if (t) indexDoc.transact(() => { const d = docsArr.get(i); docsArr.delete(i, 1); docsArr.insert(i, [{ ...d, title: t }]); });
  } else if (act === "del") {
    if (await confirmBox("목록에서 삭제", `「${esc(docsArr.get(i).title)}」을(를) 목록에서 지울까요?<br>함께 쓰는 사람의 목록에서도 사라져요.`, "삭제"))
      docsArr.delete(i, 1);
  } else if (act === "unhide") {
    indexDoc.transact(() => { const d = docsArr.get(i); docsArr.delete(i, 1); docsArr.insert(i, [{ ...d, hidden: false }]); });
  } else if (act === "merge") mergeChapters(id);
  else if (act === "raw") location.hash = "#/doc/" + id;
  else location.hash = (isOriginal(docInfo(id)) ? "#/all/" : "#/doc/") + id;
};

function addDoc(title, type, html) {
  const id = uid();
  docsArr.push([{ id, title, type, createdBy: me.name, createdAt: Date.now() }]);
  if (html != null) pendingImport = { id, html };
  location.hash = "#/doc/" + id;
}
async function importFile(file) {
  if (!file) return;
  const name = file.name.replace(/\.[^.]+$/, "");
  const ext = (file.name.split(".").pop() || "").toLowerCase();
  try {
    if (ext === "docx") {
      toast("워드 파일을 읽는 중…");
      const mammoth = (await import("mammoth/mammoth.browser.js")).default;
      const r = await mammoth.convertToHtml({ arrayBuffer: await file.arrayBuffer() });
      addDoc(name, "docx", r.value || "<p></p>");
    } else if (["md", "markdown", "txt"].includes(ext)) {
      const text = await file.text();
      addDoc(name, ext === "txt" ? "txt" : "md", ext === "txt" ? text.split(/\r?\n/).map((l) => `<p>${esc(l)}</p>`).join("") : marked.parse(text));
    } else if (ext === "doc") {
      toast("옛날 워드(.doc)는 못 읽어요. 워드에서 .docx로 저장해서 올려 주세요.");
    } else toast("MD, TXT, DOCX 파일만 올릴 수 있어요.");
  } catch (err) {
    console.error(err);
    toast("파일을 읽지 못했어요: " + err.message);
  }
}
$("#uploadBtn").onclick = () => $("#fileInput").click();
$("#fileInput").onchange = (e) => { importFile(e.target.files[0]); e.target.value = ""; };
$("#newBtn").onclick = async () => { const t = await askText("새 원고 이름", "새 원고"); if (t) addDoc(t, "new", null); };
const dz = $("#dropZone");
dz.ondragover = (e) => { e.preventDefault(); dz.classList.add("over"); };
dz.ondragleave = () => dz.classList.remove("over");
dz.ondrop = (e) => { e.preventDefault(); dz.classList.remove("over"); importFile(e.dataTransfer.files[0]); };
$("#logoutBtn").onclick = () => { localStorage.removeItem("nr_me"); location.hash = ""; location.reload(); };

/* ───────── 3) 편집기 확장: 댓글 표시 + Ctrl+Enter ───────── */
const CommentMark = Mark.create({
  name: "comment",
  excludes: "", // 여러 댓글이 같은 글자에 겹쳐도 됨
  inclusive: false,
  addAttributes() {
    return { commentId: { default: null, parseHTML: (el) => el.getAttribute("data-comment-id"), renderHTML: (a) => ({ "data-comment-id": a.commentId }) } };
  },
  parseHTML: () => [{ tag: "span[data-comment-id]" }],
  renderHTML: ({ HTMLAttributes }) => ["span", { ...HTMLAttributes, class: "cmark" }, 0],
});
const BookmarkMark = Mark.create({
  name: "bookmark",
  excludes: "",
  inclusive: false,
  addAttributes() {
    return { user: { default: null, parseHTML: (el) => el.getAttribute("data-bookmark"), renderHTML: (a) => ({ "data-bookmark": a.user }) } };
  },
  parseHTML: () => [{ tag: "span[data-bookmark]" }],
  renderHTML: ({ HTMLAttributes }) => ["span", HTMLAttributes, 0],
}); // ⚠ 예전 방식 책갈피(본문 표시)를 읽기 위해서만 남겨 둠. 새 책갈피는 본문 밖(Y.Map)에 저장.
const bmKey = new PluginKey("bookmarkDeco");
const BookmarkDeco = Extension.create({
  name: "bookmarkDeco",
  addProseMirrorPlugins() {
    return [new Plugin({ key: bmKey, props: { decorations: (state) => bookmarkDecos(state) } })];
  },
});
const CommentKey = Extension.create({
  name: "commentKey",
  priority: 1000, // 줄바꿈(Ctrl+Enter) 기본 동작보다 먼저
  addKeyboardShortcuts() {
    return { "Mod-Enter": () => { startComment(); return true; } };
  },
});

/* ───────── 4) 문서 열기 ───────── */
function closeDoc() {
  if (!cur) return;
  cur.editor.destroy();
  cur.provider.destroy();
  cur.ydoc.destroy();
  cur = null;
  activeComment = null;
}
function openDoc(id) {
  if (cur?.id === id) return showView("editorView");
  closeDoc();
  showView("editorView");
  $("#docTitle").textContent = docInfo(id)?.title || "원고";
  setupChapNav(id);
  const ydoc = new Y.Doc();
  const provider = new YProvider(location.host, id, ydoc, { party: PARTY, protocol: PROTO, params: { code: me.code } });
  const comments = ydoc.getMap("comments");
  const editor = new Editor({
    element: $("#editor"),
    extensions: [
      StarterKit.configure({ undoRedo: false, link: false }),
      Collaboration.configure({ document: ydoc }),
      CollaborationCaret.configure({ provider, user: { name: me.name, color: me.color } }),
      TextStyle, Color, BackgroundColor, FontSize,
      TextAlign.configure({ types: ["heading", "paragraph"] }),
      CommentMark, BookmarkMark, BookmarkDeco, CommentKey,
    ],
    editorProps: { attributes: { spellcheck: "false" } },
  });
  cur = { id, ydoc, provider, editor, comments };

  provider.on("synced", (ok) => {
    if (!ok || !cur || cur.id !== id) return;
    if (pendingImport?.id === id) {
      if (editor.isEmpty) editor.commands.setContent(pendingImport.html);
      pendingImport = null;
    }
    stripOldBookmarkMarks();
    convertPendingBookmarks();
    convertPendingDelPos();
    if (!cur.jumped) {
      cur.jumped = true;
      const pj = pendingJump?.id === id ? pendingJump : null; pendingJump = null;
      setTimeout(() => {
        if (cur?.id !== id) return;
        if (pj) return jumpToPara(pj.para, pj.comment, pj);
        if (bookmarkPos(me.name) != null) { goBookmark(me.name); toast("🔖 내 책갈피 위치부터 펼쳤어요."); }
      }, 400);
    }
    // 예전에 쓰다 만 내 댓글 초안 정리 (문서를 처음 열 때 한 번만, 지금 쓰고 있는 칸은 건드리지 않음)
    if (!cur.cleaned) {
      cur.cleaned = true;
      comments.forEach((c, cid) => { if (cid !== composingId && c.get("status") === "draft" && c.get("author") === me.name && Date.now() - c.get("createdAt") > 30 * 60000) dropDraft(cid); });
    }
  });
  provider.on("status", ({ status }) => {
    const d = $("#connDot");
    d.className = "conn " + status;
    d.title = status === "connected" ? "실시간 연결됨" : "연결 중…";
  });
  provider.awareness.on("change", renderPresence);
  comments.observeDeep(renderComments);
  comments.observeDeep(() => { clearTimeout(openDoc._c); openDoc._c = setTimeout(() => saveCounts(id, comments), 1500); });
  editor.on("transaction", updateToolbar);
  // 긴 원고에서 글자 칠 때마다 전체를 다시 세지 않도록, 손을 멈춘 뒤에 한 번만 계산
  editor.on("update", () => { clearTimeout(openDoc._s); openDoc._s = setTimeout(updateStats, 1200); clearTimeout(openDoc._t); openDoc._t = setTimeout(renderComments, 1500); });
  editor.view.dom.addEventListener("click", (e) => {
    const ids = [];
    let el = e.target.closest("[data-comment-id]");
    while (el) { ids.push(el.getAttribute("data-comment-id")); el = el.parentElement.closest("[data-comment-id]"); }
    const open = ids.find((cid) => comments.get(cid)?.get("status") === "open");
    if (open) focusComment(open, false);
  });
  editor.view.dom.addEventListener("contextmenu", openCtxMenu);
  ydoc.getMap("bookmarks").observe(() => { if (cur?.editor && !cur.editor.isDestroyed) cur.editor.view.dispatch(cur.editor.state.tr.setMeta(bmKey, "refresh")); });
  buildToolbar();
  renderComments();
  renderPresence();
  updateStats();
}

/* ───────── 5) 서식 도구 모음 ───────── */
function buildToolbar() {
  const sw = (list, kind) =>
    list.map((c) => `<button class="sw sm" data-${kind}="${c}" style="background:${c}" title="${c}"></button>`).join("") +
    `<button class="btn ghost sm" data-${kind}="none">없애기</button>`;
  $("#toolbar").innerHTML = `
    <button data-cmd="undo" title="실행 취소 (Ctrl+Z)">↶ 취소</button>
    <button data-cmd="redo" title="다시 실행 (Ctrl+Y)">↷ 다시</button>
    <span class="sep"></span>
    <select id="blockSel" title="문단 모양">
      <option value="p">본문</option><option value="1">제목 1</option><option value="2">제목 2</option><option value="3">제목 3</option>
    </select>
    <select id="sizeSel" title="글자 크기">
      <option value="">크기</option>${[12, 14, 16, 18, 20, 24, 28, 32].map((s) => `<option value="${s}px">${s}</option>`).join("")}
    </select>
    <span class="sep"></span>
    <button data-cmd="bold" title="굵게 (Ctrl+B)"><b>가</b></button>
    <button data-cmd="italic" title="기울임 (Ctrl+I)"><i>가</i></button>
    <button data-cmd="underline" title="밑줄 (Ctrl+U)"><u>가</u></button>
    <button data-cmd="strike" title="취소선"><s>가</s></button>
    <span class="menu-wrap"><button data-pop="fg" title="글자 색"><span class="a-fg">가</span>▾</button>
      <div class="menu pal glass hidden" id="pop-fg">${sw(TEXT_COLORS, "fg")}</div></span>
    <span class="menu-wrap"><button data-pop="bg" title="글자 바탕색"><span class="a-bg">가</span>▾</button>
      <div class="menu pal glass hidden" id="pop-bg">${sw(BG_COLORS, "bg")}</div></span>
    <span class="sep"></span>
    <button data-cmd="left" title="왼쪽 정렬">⯇</button>
    <button data-cmd="center" title="가운데 정렬">≡</button>
    <button data-cmd="right" title="오른쪽 정렬">⯈</button>
    <span class="sep"></span>
    <button data-cmd="bullet" title="글머리 목록">• 목록</button>
    <button data-cmd="ordered" title="번호 목록">1. 목록</button>
    <button data-cmd="quote" title="인용">❝</button>
    <button data-cmd="hr" title="구분선">―</button>
    <button data-cmd="clear" title="서식 지우기">서식 지우기</button>
    <span class="sep"></span>
    <button data-cmd="comment" class="cbtn" title="선택한 글에 댓글 (Ctrl+Enter)">💬 댓글 달기</button>`;
}
$("#toolbar").onmousedown = (e) => { if (e.target.closest("button")) e.preventDefault(); }; // 선택 영역 유지
$("#toolbar").onclick = (e) => {
  if (!cur) return;
  const b = e.target.closest("button");
  if (!b) return;
  const ch = () => cur.editor.chain().focus();
  if (b.dataset.pop) {
    const p = $("#pop-" + b.dataset.pop);
    const was = p.classList.contains("hidden");
    document.querySelectorAll(".pal").forEach((x) => x.classList.add("hidden"));
    if (was) p.classList.remove("hidden");
    return;
  }
  if (b.dataset.fg) { b.dataset.fg === "none" ? ch().unsetColor().run() : ch().setColor(b.dataset.fg).run(); return closePals(); }
  if (b.dataset.bg) { b.dataset.bg === "none" ? ch().unsetBackgroundColor().run() : ch().setBackgroundColor(b.dataset.bg).run(); return closePals(); }
  const map = {
    undo: () => ch().undo().run(), redo: () => ch().redo().run(),
    bold: () => ch().toggleBold().run(), italic: () => ch().toggleItalic().run(),
    underline: () => ch().toggleUnderline().run(), strike: () => ch().toggleStrike().run(),
    left: () => ch().setTextAlign("left").run(), center: () => ch().setTextAlign("center").run(), right: () => ch().setTextAlign("right").run(),
    bullet: () => ch().toggleBulletList().run(), ordered: () => ch().toggleOrderedList().run(),
    quote: () => ch().toggleBlockquote().run(), hr: () => ch().setHorizontalRule().run(),
    clear: () => ch().unsetMark("bold").unsetMark("italic").unsetMark("underline").unsetMark("strike").unsetMark("code").unsetMark("textStyle").unsetTextAlign().run(),
    comment: () => startComment(),
  };
  map[b.dataset.cmd]?.();
};

/* ───────── 5-1) 오른쪽 클릭 메뉴 ───────── */
const ctxEl = document.createElement("div");
ctxEl.id = "ctxMenu";
ctxEl.className = "ctx glass hidden";
document.body.appendChild(ctxEl);
function openCtxMenu(e) {
  if (!cur || e.shiftKey) return; // Shift + 오른쪽 클릭 = 브라우저 원래 메뉴
  e.preventDefault();
  const ed = cur.editor;
  const empty = ed.state.selection.empty;
  ctxEl._pos = ed.view.posAtCoords({ left: e.clientX, top: e.clientY })?.pos ?? ed.state.selection.from;
  const sw = (list, kind) => list.map((c) => `<button class="sw sm" data-${kind}="${c}" style="background:${c}" title="${c}"></button>`).join("") +
    `<button class="ctx-mini" data-${kind}="none">없애기</button>`;
  ctxEl.innerHTML = `
    <button class="ctx-item main" data-c="comment" ${empty ? "disabled" : ""}>💬 댓글 달기 <span class="k">Ctrl+Enter</span></button>
    <button class="ctx-item" data-c="bookmark">🔖 여기에 내 책갈피</button>
    ${empty ? '<div class="ctx-hint">글을 먼저 드래그해서 선택하세요</div>' : ""}
    <div class="ctx-sep"></div>
    <div class="ctx-row">
      <button data-c="bold" class="${ed.isActive("bold") ? "on" : ""}" title="굵게"><b>가</b></button>
      <button data-c="italic" class="${ed.isActive("italic") ? "on" : ""}" title="기울임"><i>가</i></button>
      <button data-c="underline" class="${ed.isActive("underline") ? "on" : ""}" title="밑줄"><u>가</u></button>
      <button data-c="strike" class="${ed.isActive("strike") ? "on" : ""}" title="취소선"><s>가</s></button>
    </div>
    <div class="ctx-label">글자 색</div><div class="ctx-row wrap">${sw(TEXT_COLORS, "fg")}</div>
    <div class="ctx-label">바탕색</div><div class="ctx-row wrap">${sw(BG_COLORS, "bg")}</div>
    <div class="ctx-label">글자 크기</div>
    <div class="ctx-row wrap">${["작게:14px", "보통:", "크게:20px", "아주 크게:28px"].map((x) => { const [l, v] = x.split(":"); return `<button class="ctx-mini" data-size="${v}">${l}</button>`; }).join("")}</div>
    <div class="ctx-sep"></div>
    <button class="ctx-item" data-c="clear">서식 지우기</button>
    <button class="ctx-item" data-c="copy" ${empty ? "disabled" : ""}>복사 <span class="k">Ctrl+C</span></button>
    <button class="ctx-item" data-c="cut" ${empty ? "disabled" : ""}>잘라내기 <span class="k">Ctrl+X</span></button>
    <div class="ctx-hint">브라우저 원래 메뉴: Shift + 오른쪽 클릭</div>`;
  ctxEl.classList.remove("hidden");
  ctxEl._openedAt = Date.now();
  const w = ctxEl.offsetWidth, h = ctxEl.offsetHeight;
  ctxEl.style.left = Math.max(8, Math.min(e.clientX, innerWidth - w - 8)) + "px";
  ctxEl.style.top = Math.max(8, Math.min(e.clientY, innerHeight - h - 8)) + "px";
}
const closeCtx = () => ctxEl.classList.add("hidden");
ctxEl.onmousedown = (e) => e.preventDefault(); // 선택 영역 유지
ctxEl.onclick = async (e) => {
  const b = e.target.closest("button");
  if (!b || b.disabled || !cur) return;
  const ch = () => cur.editor.chain().focus();
  const d = b.dataset;
  if (d.fg) d.fg === "none" ? ch().unsetColor().run() : ch().setColor(d.fg).run();
  else if (d.bg) d.bg === "none" ? ch().unsetBackgroundColor().run() : ch().setBackgroundColor(d.bg).run();
  else if (d.size !== undefined) d.size ? ch().setFontSize(d.size).run() : ch().unsetFontSize().run();
  else if (d.c === "comment") { closeCtx(); return startComment(); }
  else if (d.c === "bookmark") { closeCtx(); return setBookmark(ctxEl._pos); }
  else if (d.c === "bold") ch().toggleBold().run();
  else if (d.c === "italic") ch().toggleItalic().run();
  else if (d.c === "underline") ch().toggleUnderline().run();
  else if (d.c === "strike") ch().toggleStrike().run();
  else if (d.c === "clear") ch().unsetMark("bold").unsetMark("italic").unsetMark("underline").unsetMark("strike").unsetMark("code").unsetMark("textStyle").run();
  else if (d.c === "copy" || d.c === "cut") {
    const { from, to } = cur.editor.state.selection;
    try {
      await navigator.clipboard.writeText(cur.editor.state.doc.textBetween(from, to, "\n"));
      if (d.c === "cut") ch().deleteSelection().run();
      toast(d.c === "cut" ? "잘라냈어요." : "복사했어요.");
    } catch { toast("복사하지 못했어요. Ctrl+C 를 써 주세요."); }
  }
  closeCtx();
};
document.addEventListener("mousedown", (e) => { if (!e.target.closest("#ctxMenu")) closeCtx(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeCtx(); });
window.addEventListener("scroll", () => { if (Date.now() - (ctxEl._openedAt || 0) > 500) closeCtx(); }, true);
window.addEventListener("resize", closeCtx);

const closePals = () => document.querySelectorAll(".pal").forEach((x) => x.classList.add("hidden"));
document.addEventListener("click", (e) => {
  if (!e.target.closest(".menu-wrap")) { closePals(); $("#exportMenu").classList.add("hidden"); }
});
document.addEventListener("change", (e) => {
  if (!cur) return;
  if (e.target.id === "blockSel") {
    const v = e.target.value;
    v === "p" ? cur.editor.chain().focus().setParagraph().run() : cur.editor.chain().focus().setHeading({ level: +v }).run();
  }
  if (e.target.id === "sizeSel") {
    const v = e.target.value;
    v ? cur.editor.chain().focus().setFontSize(v).run() : cur.editor.chain().focus().unsetFontSize().run();
  }
});
function updateToolbar() {
  if (!cur) return;
  const ed = cur.editor;
  const on = { bold: "bold", italic: "italic", underline: "underline", strike: "strike", bullet: "bulletList", ordered: "orderedList", quote: "blockquote" };
  for (const [cmd, name] of Object.entries(on)) $(`#toolbar [data-cmd="${cmd}"]`)?.classList.toggle("on", ed.isActive(name));
  for (const a of ["left", "center", "right"]) $(`#toolbar [data-cmd="${a}"]`)?.classList.toggle("on", ed.isActive({ textAlign: a }));
  const bs = $("#blockSel");
  if (bs) bs.value = [1, 2, 3].find((l) => ed.isActive("heading", { level: l })) || "p";
  const ss = $("#sizeSel");
  if (ss) ss.value = ed.getAttributes("textStyle").fontSize || "";
  const cb = $("#toolbar .cbtn");
  if (cb) cb.disabled = ed.state.selection.empty;
}

/* ───────── 6) 댓글 ───────── */
function startComment() {
  if (!cur) return;
  const ed = cur.editor;
  const { from, to, empty } = ed.state.selection;
  if (empty) return toast("먼저 댓글 달 글을 드래그해서 선택하세요.");
  const quote = ed.state.doc.textBetween(from, to, " ").slice(0, 300);
  const id = uid();
  const c = new Y.Map();
  cur.ydoc.transact(() => {
    c.set("id", id); c.set("quote", quote); c.set("author", me.name); c.set("color", me.color);
    c.set("text", ""); c.set("createdAt", Date.now()); c.set("status", "draft"); c.set("replies", new Y.Array());
    cur.comments.set(id, c);
  });
  ed.chain().setMark("comment", { commentId: id }).run();
  showComposer(id, quote);
}
let composingId = null;
function showComposer(id, quote) {
  composingId = id;
  document.body.classList.add("panel-open");
  $("#composer").innerHTML = `
    <div class="ccard composing">
      <div class="quote">“${esc(quote)}”</div>
      <label class="fix-label">✏️ 수정 문장 <span>(적으면 [등록] 때 위 문장이 이걸로 바뀌어요 · 비우면 댓글만)</span></label>
      <textarea id="newFix" class="fix-input" placeholder="바꿀 문장 (선택)"></textarea>
      <div class="ai-box">
        <div class="ai-head">🤖 AI 추천 받기 <span class="hint">말투를 누르면 3개를 만들어 줘요</span></div>
        <div class="ai-tones">
          <button class="chip" data-tone="natural">자연스럽게</button><button class="chip" data-tone="concise">간결하게</button>
          <button class="chip" data-tone="emotive">감성적으로</button><button class="chip" data-tone="spell">맞춤법만</button>
        </div>
        <div id="aiList"></div>
      </div>
      <textarea id="newComment" placeholder="고칠 점이나 의견 (Ctrl+Enter로 등록)"></textarea>
      <div class="row"><button class="btn ghost sm" id="ccCancel">취소</button><button class="btn sm del-req" id="ccDel" title="이 구간을 본문에서 지우자고 요청 (상대가 동의하면 지워져요)">🗑 삭제 요청</button><button class="btn primary sm" id="ccOk">등록</button></div>
    </div>`;
  const ta = $("#newComment");
  const fx = $("#newFix");
  fx.focus();
  const ok = () => {
    const text = ta.value.trim();
    const fix = fx.value.replace(/\r?\n/g, " ").trim();
    if (!text && !fix) return toast("수정 문장이나 의견 중 하나는 적어 주세요.");
    const c = cur.comments.get(id);
    if (!c || !markRanges(id).length) return toast("쓰던 댓글 자리가 사라졌어요. 적은 내용을 복사해 두고, 글을 다시 드래그해서 달아 주세요.");
    if (fix && fix !== quote && !replaceMarked(id, fix)) return toast("본문에서 그 문장을 찾지 못했어요. 상대가 방금 지웠을 수 있어요.");
    cur.ydoc.transact(() => {
      c.set("text", text);
      if (fix && fix !== quote) { c.set("fix", fix); c.set("fixedBy", me.name); }
      c.set("status", "open"); c.set("createdAt", Date.now());
    });
    $("#composer").innerHTML = ""; composingId = null;
    focusComment(id, false);
    setTimeout(checkVersion, 2000);
    if (fix && fix !== quote) toast("본문을 수정 문장으로 바꿨어요.");
  };
  const keys = (e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); ok(); } if (e.key === "Escape") cancel(); };
  ta.onkeydown = keys;
  fx.onkeydown = keys;
  const cancel = () => { dropDraft(id); $("#composer").innerHTML = ""; composingId = null; };
  $("#ccOk").onclick = ok;
  $("#ccDel").onclick = () => {
    const c = cur.comments.get(id);
    if (!c || !markRanges(id).length) return toast("쓰던 댓글 자리가 사라졌어요. 글을 다시 드래그해서 달아 주세요.");
    cur.ydoc.transact(() => {
      c.set("kind", "delete"); c.set("text", ta.value.trim());
      c.set("status", "open"); c.set("createdAt", Date.now());
    });
    $("#composer").innerHTML = ""; composingId = null;
    focusComment(id, false);
    toast("🗑 삭제 요청을 올렸어요. 상대가 동의하면 본문에서 지워져요.");
    setTimeout(checkVersion, 2000);
  };
  $("#ccCancel").onclick = cancel;
  // AI 추천
  const box = $("#composer .ai-box");
  box.onclick = async (e) => {
    const tone = e.target.dataset.tone;
    if (tone) {
      box.querySelectorAll(".chip").forEach((c) => c.classList.toggle("on", c === e.target));
      $("#aiList").innerHTML = `<div class="ai-wait">AI가 문장을 다듬는 중… (5~15초)</div>`;
      const { before, after } = aroundText(id);
      try {
        const r = await fetch("/api/suggest", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: me.code, text: quote, tone, before, after }) });
        const j = await r.json().catch(() => ({}));
        if (!$("#aiList")) return;
        if (!r.ok || !j.suggestions?.length) { $("#aiList").innerHTML = `<div class="ai-err">${esc(j.error || "AI 추천을 받지 못했어요.")}</div>`; return; }
        $("#aiList").innerHTML = j.suggestions.map((t, i) => `
          <div class="ai-item"><button class="ai-pick" data-i="${i}" title="누르면 바로 본문이 바뀌어요">${esc(t)}</button>
          <button class="ai-edit" data-i="${i}" title="수정 문장 칸에 넣고 직접 손보기">✏️</button></div>`).join("") +
          `<div class="hint">문장을 누르면 바로 바뀌어요 · ✏️는 칸에 넣고 손본 뒤 [등록]</div>`;
        $("#aiList").dataset.items = JSON.stringify(j.suggestions);
      } catch { if ($("#aiList")) $("#aiList").innerHTML = `<div class="ai-err">인터넷 연결을 확인해 주세요.</div>`; }
      return;
    }
    const b = e.target.closest(".ai-pick, .ai-edit");
    if (!b) return;
    const t = JSON.parse($("#aiList").dataset.items || "[]")[+b.dataset.i];
    if (!t) return;
    fx.value = t;
    if (b.classList.contains("ai-pick")) ok();
    else fx.focus();
  };
}
function aroundText(id) {
  const r = markRanges(id);
  if (!r.length) return { before: "", after: "" };
  const doc = cur.editor.state.doc;
  const from = r[0].from, to = r[r.length - 1].to;
  return { before: doc.textBetween(Math.max(0, from - 200), from, "\n"), after: doc.textBetween(to, Math.min(doc.content.size, to + 200), "\n") };
}
// 댓글이 달린 구간의 글자를 새 글로 바꾼다 (첫 글자의 서식과 댓글 표시는 유지)
function replaceMarked(id, newText) {
  const ranges = markRanges(id);
  if (!ranges.length) return false;
  const from = ranges[0].from, to = ranges[ranges.length - 1].to;
  const first = cur.editor.state.doc.nodeAt(from);
  const marks = first?.marks || [ranges[0].mark];
  const tr = cur.editor.state.tr.replaceWith(from, to, cur.editor.schema.text(newText, marks));
  cur.editor.view.dispatch(tr);
  return true;
}
function quoteHtml(o) {
  if (o.kind === "delete") return `<div class="quote delq"><span class="del-tag">🗑 삭제 요청</span><span class="old">${esc(o.delText || o.quote)}</span></div>`;
  if (o.fix) return `<div class="quote fixq"><span class="old">${esc(o.quote)}</span><span class="arrow">→</span><span class="new">${esc(o.fix)}</span></div>`;
  return `<div class="quote">“${esc(o.quote)}”</div>`;
}
function markRanges(id) {
  const out = [];
  cur.editor.state.doc.descendants((node, pos) => {
    if (!node.isText) return;
    const m = node.marks.find((m) => m.type.name === "comment" && m.attrs.commentId === id);
    if (m) out.push({ from: pos, to: pos + node.nodeSize, mark: m });
  });
  return out;
}
function dropDraft(id) {
  if (!cur) return;
  const ranges = markRanges(id);
  if (ranges.length) {
    const tr = cur.editor.state.tr;
    ranges.forEach((r) => tr.removeMark(r.from, r.to, r.mark));
    cur.editor.view.dispatch(tr);
  }
  cur.comments.delete(id);
}
// 모든 댓글의 본문 첫 위치를 한 번에 찾기 (댓글마다 원고 전체를 훑지 않게)
function commentFirstPositions() {
  const m = new Map();
  cur.editor.state.doc.descendants((node, pos) => {
    if (!node.isText) return;
    for (const mk of node.marks) if (mk.type.name === "comment" && !m.has(mk.attrs.commentId)) m.set(mk.attrs.commentId, pos);
  });
  return m;
}
function firstPos(id) {
  let p = Infinity;
  cur.editor.state.doc.descendants((node, pos) => {
    if (p !== Infinity) return false;
    if (node.isText && node.marks.some((m) => m.type.name === "comment" && m.attrs.commentId === id)) p = pos;
  });
  return p;
}
function commentObj(c) {
  return {
    id: c.get("id"), quote: c.get("quote"), author: c.get("author"), color: c.get("color"), text: c.get("text"),
    createdAt: c.get("createdAt"), status: c.get("status"), fix: c.get("fix"), reverted: c.get("reverted"), resolvedBy: c.get("resolvedBy"), resolvedAt: c.get("resolvedAt"), editedAt: c.get("editedAt"), kind: c.get("kind"), deleted: c.get("deleted"), deletedBy: c.get("deletedBy"), deletedAt: c.get("deletedAt"), delText: c.get("delText"), rejected: c.get("rejected"), restoredBy: c.get("restoredBy"), restoredAt: c.get("restoredAt"),
    replies: c.get("replies")?.toArray() || [],
  };
}
function repliesHtml(o) {
  return o.replies.map((r) => `
    <div class="reply"><div class="who"><i style="background:${r.color}"></i>${esc(r.author)}<span class="time">${fmt(r.createdAt)}</span>
    ${r.author === me.name && o.status === "open" ? `<button class="x" data-del-reply="${r.id}" title="내 답글 지우기">✕</button>` : ""}</div>
    <div class="txt">${esc(r.text)}</div></div>`).join("");
}
function renderComments() {
  if (!cur) return;
  const all = [];
  cur.comments.forEach((c) => all.push(commentObj(c)));
  const firstAt = commentFirstPositions();
  const open = all.filter((o) => o.status === "open").map((o) => ({ ...o, pos: firstAt.get(o.id) ?? Infinity })).sort((a, b) => a.pos - b.pos);
  $("#openCount").textContent = open.length;
  $("#openCountM").textContent = open.length;
  // 본문 형광 표시: 열린 댓글과 내가 쓰는 중인 댓글만
  const css = all
    .filter((o) => o.status === "open" || (o.status === "draft" && o.author === me.name))
    .map((o) => o.kind === "delete" && o.status === "open"
      ? `.ProseMirror span[data-comment-id="${o.id}"]{background:${o.id === activeComment ? "rgba(220,60,50,.28)" : "rgba(220,60,50,.12)"};text-decoration:line-through 2px #c8403a;cursor:pointer}`
      : `.ProseMirror span[data-comment-id="${o.id}"]{background:${o.id === activeComment ? "rgba(255,196,0,.6)" : "rgba(255,214,0,.32)"};border-bottom:2px solid ${o.color || "#f5b400"};cursor:pointer}`)
    .join("\n");
  let st = $("#cstyle");
  if (!st) { st = document.createElement("style"); st.id = "cstyle"; document.head.appendChild(st); }
  st.textContent = css;

  const typing = document.activeElement?.closest?.(".ccard")?.dataset.id;
  const keep = {};
  document.querySelectorAll(".reply-input").forEach((t) => { if (t.value) keep[t.dataset.id] = t.value; });
  $("#commentList").innerHTML = open.length
    ? open.map((o) => `
      <div class="ccard ${o.id === activeComment ? "active" : ""} ${o.pos === Infinity ? "lost" : ""}" data-id="${o.id}">
        <div class="who"><i style="background:${o.color}"></i>${esc(o.author)}<span class="time">${fmt(o.createdAt)}${o.editedAt ? " · 고침" : ""}</span></div>
        ${quoteHtml(o)}${o.pos === Infinity ? '<span class="tag">본문에서 지워짐</span>' : ""}
        ${o.text ? `<div class="txt">${esc(o.text)}</div>` : ""}
        ${repliesHtml(o)}
        <textarea class="reply-input" data-id="${o.id}" placeholder="답글 달기 (Ctrl+Enter)"></textarea>
        <div class="row">
          ${o.kind === "delete" ? (o.author === me.name
            ? `<span class="hint">상대의 동의를 기다리는 중</span><button class="btn ghost sm" data-del="${o.id}">요청 취소</button><button class="btn sm" data-reply="${o.id}">답글</button>`
            : `<button class="btn sm" data-reply="${o.id}">답글</button><button class="btn ghost sm" data-reject="${o.id}">✕ 거절</button><button class="btn sm del-ok" data-agree="${o.id}">🗑 삭제 동의</button>`) : `
          ${o.fix && o.pos !== Infinity ? `<button class="btn ghost sm" data-revert="${o.id}" title="본문을 원래 문장으로 되돌림">↩ 원래대로</button>` : ""}
          ${o.author === me.name ? `<button class="btn ghost sm" data-edit="${o.id}" title="수정 문장·의견 고치기">✏️ 고치기</button><button class="btn ghost sm" data-del="${o.id}">삭제</button>` : ""}
          <button class="btn sm" data-reply="${o.id}">답글</button>
          <button class="btn primary sm" data-done="${o.id}">✓ 완료</button>`}
        </div>
      </div>`).join("")
    : `<div class="empty">열린 댓글이 없어요.<br>본문 글을 드래그하고 <b>Ctrl + Enter</b>를 눌러 보세요.</div>`;
  for (const [id, v] of Object.entries(keep)) { const t = document.querySelector(`.reply-input[data-id="${id}"]`); if (t) t.value = v; }
  if (typing) document.querySelector(`.reply-input[data-id="${typing}"]`)?.focus();
}
// 삭제 요청에 동의: 본문에서 그 구간을 지우고, 되살릴 수 있게 원래 내용과 자리를 기록
async function agreeDelete(id) {
  const c = cur.comments.get(id);
  if (!c) return;
  const ranges = markRanges(id);
  if (!ranges.length) return toast("본문에서 그 구간을 찾지 못했어요. 이미 지워졌을 수 있어요.");
  if (!(await confirmBox("삭제 동의", "이 구간을 본문에서 지울까요? (완료 기록에서 되살릴 수 있어요)", "지우기"))) return;
  const r2 = markRanges(id);
  if (!r2.length) return toast("본문에서 그 구간을 찾지 못했어요.");
  const ed = cur.editor, y = ysync();
  const from = r2[0].from, to = r2[r2.length - 1].to;
  const slice = ed.state.doc.slice(from, to);
  const delText = ed.state.doc.textBetween(from, to, "\n");
  let rel = null;
  try { if (y) rel = Y.relativePositionToJSON(absolutePositionToRelativePosition(to, y.type, y.binding.mapping)); } catch {}
  ed.view.dispatch(ed.state.tr.delete(from, to));
  cur.ydoc.transact(() => {
    c.set("deleted", true); c.set("deletedBy", me.name); c.set("deletedAt", Date.now());
    c.set("delText", delText); c.set("delSlice", JSON.stringify(slice.toJSON())); if (rel) c.set("delRel", rel);
    c.set("status", "resolved"); c.set("resolvedBy", me.name); c.set("resolvedAt", Date.now());
  });
  if (activeComment === id) activeComment = null;
  toast("🗑 본문에서 지웠어요. 「🗂 완료 기록」에 남아 있어요.");
}
// 지운 구간 되살리기 (지웠던 자리에 다시 넣음)
function restoreDeleted(id) {
  const c = cur.comments.get(id);
  if (!c || !c.get("deleted")) return false;
  const ed = cur.editor, y = ysync();
  let pos = null;
  try {
    const rel = c.get("delRel");
    if (rel && y) pos = relativePositionToAbsolutePosition(cur.ydoc, y.type, Y.createRelativePositionFromJSON(rel), y.binding.mapping);
  } catch {}
  if (pos == null) { toast("원래 자리를 찾지 못했어요. 기록의 글을 복사해서 직접 붙여 주세요."); return false; }
  pos = Math.max(0, Math.min(pos, ed.state.doc.content.size));
  try {
    const slice = Slice.fromJSON(ed.schema, JSON.parse(c.get("delSlice")));
    ed.view.dispatch(ed.state.tr.replace(pos, pos, slice));
  } catch {
    try { ed.view.dispatch(ed.state.tr.insertText(c.get("delText") || "", pos)); }
    catch { toast("되살리지 못했어요. 기록의 글을 복사해서 직접 붙여 주세요."); return false; }
  }
  cur.ydoc.transact(() => { c.set("deleted", false); c.set("restoredBy", me.name); c.set("restoredAt", Date.now()); });
  return true;
}
// 올린 댓글(완료 전) 다시 고치기: 수정 문장과 의견을 바꿀 수 있음
async function editComment(id) {
  const c = cur.comments.get(id);
  if (!c) return;
  const o = commentObj(c);
  const res = await modal({
    title: "✏️ 댓글 고치기",
    html: `<div class="edit-form">
      <div class="quote">원래 문장: “${esc(o.quote)}”</div>
      <label class="fix-label">✏️ 수정 문장 <span>(바꾸면 본문도 같이 바뀌어요 · 비우면 본문이 원래 문장으로 돌아가요)</span></label>
      <textarea id="editFix" class="fix-input" placeholder="바꿀 문장 (선택)">${esc(o.fix || "")}</textarea>
      <label class="fix-label plain">💬 의견</label>
      <textarea id="editText" placeholder="고칠 점이나 의견">${esc(o.text || "")}</textarea>
    </div>`,
    buttons: [{ label: "취소", cls: "ghost", ret: null }, { label: "저장", cls: "primary", value: (box) => ({ fix: box.querySelector("#editFix").value.replace(/\r?\n/g, " ").trim(), text: box.querySelector("#editText").value.trim() }) }],
  });
  if (!res) return;
  const c2 = cur.comments.get(id);
  if (!c2) return toast("그 사이 댓글이 지워졌어요.");
  const quote = c2.get("quote"), oldFix = c2.get("fix") || "";
  const fix = res.fix === quote ? "" : res.fix;
  if (!fix && !res.text) return toast("수정 문장이나 의견 중 하나는 남겨 주세요.");
  if (fix !== oldFix) {
    if (!markRanges(id).length) return toast("본문에서 그 구간을 찾지 못했어요. 본문이 지워졌을 수 있어요.");
    replaceMarked(id, fix || quote);
  }
  cur.ydoc.transact(() => {
    c2.set("text", res.text);
    if (fix) { c2.set("fix", fix); c2.set("fixedBy", me.name); } else { c2.delete("fix"); c2.delete("fixedBy"); }
    c2.set("editedAt", Date.now());
  });
  toast(fix !== oldFix ? (fix ? "고쳤어요. 본문도 새 문장으로 바꿨어요." : "고쳤어요. 본문은 원래 문장으로 돌려놨어요.") : "고쳤어요.");
}
function addReply(id) {
  const ta = document.querySelector(`.reply-input[data-id="${id}"]`);
  const text = ta?.value.trim();
  if (!text) return toast("답글 내용을 적어 주세요.");
  ta.value = "";
  cur.comments.get(id)?.get("replies").push([{ id: uid(), author: me.name, color: me.color, text, createdAt: Date.now() }]);
}
$("#commentList").onclick = async (e) => {
  const t = e.target;
  if (t.dataset.reply) return addReply(t.dataset.reply);
  if (t.dataset.revert) {
    const c = cur.comments.get(t.dataset.revert);
    if (!(await confirmBox("원래대로", "본문의 이 구간을 원래 문장으로 되돌릴까요?", "되돌리기"))) return;
    if (!replaceMarked(t.dataset.revert, c.get("quote"))) return toast("본문에서 그 구간을 찾지 못했어요.");
    cur.ydoc.transact(() => { c.delete("fix"); c.delete("fixedBy"); });
    return toast("원래 문장으로 되돌렸어요.");
  }
  if (t.dataset.edit) return editComment(t.dataset.edit);
  if (t.dataset.agree) return agreeDelete(t.dataset.agree);
  if (t.dataset.reject) {
    const c = cur.comments.get(t.dataset.reject);
    if (!c || !(await confirmBox("삭제 요청 거절", "이 구간은 지우지 않고 그대로 둘까요? (완료 기록에 '거절'로 남아요)", "거절"))) return;
    cur.ydoc.transact(() => { c.set("rejected", true); c.set("status", "resolved"); c.set("resolvedBy", me.name); c.set("resolvedAt", Date.now()); });
    if (activeComment === t.dataset.reject) activeComment = null;
    return toast("삭제 요청을 거절했어요. 본문은 그대로예요.");
  }
  if (t.dataset.done) {
    const c = cur.comments.get(t.dataset.done);
    cur.ydoc.transact(() => { c.set("status", "resolved"); c.set("resolvedBy", me.name); c.set("resolvedAt", Date.now()); });
    if (activeComment === t.dataset.done) activeComment = null;
    return toast("완료 처리했어요. 「🗂 완료 기록」에서 다시 볼 수 있어요.");
  }
  if (t.dataset.del) {
    if (await confirmBox("댓글 삭제", "이 댓글을 완전히 지울까요? (완료 기록에도 남지 않아요)", "삭제")) dropDraft(t.dataset.del);
    return;
  }
  if (t.dataset.delReply) {
    const card = t.closest(".ccard");
    const arr = cur.comments.get(card.dataset.id).get("replies");
    const i = arr.toArray().findIndex((r) => r.id === t.dataset.delReply);
    if (i >= 0) arr.delete(i, 1);
    return;
  }
  const card = t.closest(".ccard");
  if (card && !t.closest("textarea")) focusComment(card.dataset.id, true);
};
$("#commentList").onkeydown = (e) => {
  if (e.target.classList.contains("reply-input") && e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); addReply(e.target.dataset.id); }
};
function focusComment(id, scrollText) {
  activeComment = id;
  document.body.classList.add("panel-open");
  renderComments();
  scrollInside(document.querySelector(`.ccard[data-id="${id}"]`), "nearest");
  if (scrollText) scrollInside(document.querySelector(`.ProseMirror span[data-comment-id="${id}"]`), "center");
}

/* ───────── 책갈피 (이용자마다 1개) ───────── */
function ysync(state) {
  const y = ySyncPluginKey.getState(state || cur.editor.state);
  return y?.binding?.mapping && y.type ? y : null;
}
// 책갈피 위치(본문 안 숫자 위치). 글이 고쳐져도 Yjs 상대 위치라 따라 움직임
// 회차로 나눌 때 옮겨진 책갈피는 "숫자 위치"로만 와 있으므로, 문서를 열면 제대로 된 위치로 바꿔 둠
function convertPendingBookmarks() {
  const y = ysync(), map = cur.ydoc.getMap("bookmarks");
  if (!y) return;
  const size = cur.editor.state.doc.content.size;
  map.forEach((b, name) => {
    if (b.rel || b.pos == null) return;
    try {
      const rel = absolutePositionToRelativePosition(Math.max(1, Math.min(b.pos, size - 1)), y.type, y.binding.mapping);
      map.set(name, { rel: Y.relativePositionToJSON(rel), at: b.at, color: b.color });
    } catch {}
  });
}
// 한 문서로 합칠 때 옮겨진 삭제 기록은 "숫자 위치"(delPos)로 와 있으므로, 열면 되살리기용 위치로 바꿔 둠
function convertPendingDelPos() {
  const y = ysync();
  if (!y) return;
  const size = cur.editor.state.doc.content.size;
  cur.comments.forEach((c) => {
    const p = c.get("delPos");
    if (p == null || c.get("delRel")) return;
    try {
      const rel = absolutePositionToRelativePosition(Math.max(0, Math.min(p, size)), y.type, y.binding.mapping);
      cur.ydoc.transact(() => { c.set("delRel", Y.relativePositionToJSON(rel)); c.delete("delPos"); });
    } catch {}
  });
}
function bookmarkPos(name, state) {
  if (!cur) return null;
  const b = cur.ydoc.getMap("bookmarks").get(name);
  const y = ysync(state);
  if (!b?.rel || !y) return null;
  try {
    const pos = relativePositionToAbsolutePosition(cur.ydoc, y.type, Y.createRelativePositionFromJSON(b.rel), y.binding.mapping);
    const size = (state || cur.editor.state).doc.content.size;
    return pos == null ? null : Math.max(0, Math.min(pos, size));
  } catch { return null; }
}
function bookmarkDecos(state) {
  if (!cur || !cur.ydoc) return null;
  const decos = [];
  cur.ydoc.getMap("bookmarks").forEach((b, name) => {
    const pos = bookmarkPos(name, state);
    if (pos == null) return;
    decos.push(Decoration.widget(pos, () => {
      const el = document.createElement("span");
      el.className = "bm-flag" + (name === me.name ? " mine" : "");
      el.setAttribute("data-bookmark", name);
      el.style.setProperty("--c", b.color || "#7c9cff");
      el.textContent = name === me.name ? "🔖" : "🔖 " + name;
      el.title = name === me.name ? "누르면 내 책갈피를 빼요" : name + " 님의 책갈피";
      el.contentEditable = "false";
      el.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (name === me.name) { clearBookmark(); toast("내 책갈피를 뺐어요."); }
        else toast(name + " 님의 책갈피예요. 내 것만 뺄 수 있어요.");
      });
      return el;
    }, { key: "bm-" + name + "-" + (b.at || 0), side: -1, ignoreSelection: true }));
  });
  return decos.length ? DecorationSet.create(state.doc, decos) : null;
}
function stripOldBookmarkMarks() {
  if (!cur) return;
  const tr = cur.editor.state.tr;
  let n = 0;
  cur.editor.state.doc.descendants((node, pos) => {
    if (!node.isText) return;
    for (const m of node.marks) if (m.type.name === "bookmark") { tr.removeMark(pos, pos + node.nodeSize, m); n++; }
  });
  if (n) cur.editor.view.dispatch(tr);
}
function setBookmark(pos) {
  const ed = cur.editor;
  const doc = ed.state.doc;
  const y = ysync();
  if (!y) return toast("아직 연결 중이에요. 잠시 뒤 다시 눌러 주세요.");
  pos = Math.max(1, Math.min(pos, doc.content.size - 1));
  const $p = doc.resolve(pos);
  if (!$p.parent.isTextblock) return toast("글자 위에서 눌러 주세요.");
  // 누른 단어의 "끝"(문장부호 포함)에 꽂기. 줄 끝을 누르면 문단 끝.
  const text = $p.parent.textContent;
  let i = Math.min(pos - $p.start(), text.length);
  while (i < text.length && !/\s/.test(text[i])) i++;
  const at = $p.start() + i;
  const rel = absolutePositionToRelativePosition(at, y.type, y.binding.mapping);
  cur.ydoc.getMap("bookmarks").set(me.name, { rel: Y.relativePositionToJSON(rel), at: Date.now(), color: me.color });
  toast("🔖 책갈피를 꽂았어요. 다음에 열면 여기서부터 보여요.");
}
function clearBookmark() {
  cur.ydoc.getMap("bookmarks").delete(me.name);
}
function goBookmark(name) {
  const pos = bookmarkPos(name);
  if (pos == null) return toast("책갈피 위치를 찾지 못했어요.");
  const el = [...document.querySelectorAll(".ProseMirror .bm-flag")].find((s) => s.getAttribute("data-bookmark") === name);
  if (el) {
    scrollInside(el, "center");
    el.classList.add("flash");
    setTimeout(() => el.classList.remove("flash"), 1600);
  } else {
    const dom = cur.editor.view.domAtPos(pos).node;
    scrollInside(dom.nodeType === 3 ? dom.parentElement : dom, "center");
  }
}
$("#bookmarkBtn").onclick = () => {
  if (!cur) return;
  const meta = cur.ydoc.getMap("bookmarks");
  const doc = cur.editor.state.doc;
  const total = doc.content.size || 1;
  const list = [];
  meta.forEach((b, user) => {
    const pos = bookmarkPos(user);
    if (pos == null) return;
    const $p = doc.resolve(Math.min(pos, doc.content.size));
    list.push({ user, pct: Math.round((pos / total) * 100), snippet: $p.parent.textContent.slice(0, 50), at: b.at, color: b.color || "#7c9cff" });
  });
  list.sort((a, b) => (a.user === me.name ? -1 : b.user === me.name ? 1 : a.pct - b.pct));
  const mine = list.some((b) => b.user === me.name);
  modal({
    title: "🔖 책갈피",
    html: `<div class="bm-list">${list.length ? list.map((b) => `
      <div class="bm-item"><div class="who"><i style="background:${b.color}"></i>${esc(b.user)}${b.user === me.name ? " (나)" : ""}<span class="time">${fmt(b.at)}</span></div>
      <div class="bm-bar"><span style="width:${b.pct}%"></span></div>
      <div class="bm-snip">전체의 ${b.pct}% 지점 · “${esc(b.snippet)}…”</div>
      <button class="btn sm primary" data-go="${esc(b.user)}">이 위치로 이동</button></div>`).join("")
      : `<p class="empty">아직 꽂은 책갈피가 없어요.<br>본문에서 마우스 오른쪽 버튼 → [🔖 여기에 내 책갈피]</p>`}</div>
      ${mine ? '<div class="bm-foot"><button class="btn ghost sm" data-clear="1">내 책갈피 빼기</button></div>' : ""}`,
    buttons: [{ label: "닫기" }],
  });
  $(".modal-box").onclick = (e) => {
    if (e.target.dataset.go) { const n = e.target.dataset.go; $("#modal").classList.add("hidden"); goBookmark(n); }
    if (e.target.dataset.clear) { clearBookmark(); $("#modal").classList.add("hidden"); toast("내 책갈피를 뺐어요."); }
  };
};

/* 완료 기록 팝업 */
$("#logBtn").onclick = () => {
  if (!cur) return;
  const done = [];
  cur.comments.forEach((c) => { if (c.get("status") === "resolved") done.push(commentObj(c)); });
  done.sort((a, b) => b.resolvedAt - a.resolvedAt);
  modal({
    title: `🗂 완료 기록 (${done.length}개)`,
    html: done.length
      ? `<div class="log-list">${done.map((o) => `
        <div class="ccard log" data-id="${o.id}">
          <div class="who"><i style="background:${o.color}"></i>${esc(o.author)}<span class="time">${fmt(o.createdAt)}</span></div>
          ${quoteHtml(o)}
          ${o.text ? `<div class="txt">${esc(o.text)}</div>` : ""}
          ${repliesHtml({ ...o, status: "resolved" })}
          ${o.kind === "delete" && (o.deleted || o.restoredBy)
            ? `<div class="done-by del">🗑 ${esc(o.deletedBy)} 님이 동의해서 본문에서 지움 · ${fmt(o.deletedAt)}
               ${o.deleted ? `<button class="btn ghost sm" data-restore="${o.id}">↩ 되살리기</button>` : ""}</div>
               ${o.restoredBy ? `<div class="done-by">↩ ${esc(o.restoredBy)} 님이 되살림 · ${fmt(o.restoredAt)}</div>` : ""}`
            : `<div class="done-by">${o.rejected ? `✕ ${esc(o.resolvedBy)} 님이 삭제 요청 거절` : `✓ ${esc(o.resolvedBy)} 님이 완료`} · ${fmt(o.resolvedAt)}
          <button class="btn ghost sm" data-reopen="${o.id}">다시 열기</button></div>`}
        </div>`).join("")}</div>`
      : `<p class="empty">아직 완료한 댓글이 없어요.</p>`,
    buttons: [{ label: "닫기", cls: "primary" }],
  });
  $(".log-list")?.addEventListener("click", (e) => {
    if (e.target.dataset.restore) {
      if (restoreDeleted(e.target.dataset.restore)) { e.target.remove(); toast("↩ 지웠던 글을 원래 자리에 되살렸어요."); }
      return;
    }
    const id = e.target.dataset.reopen;
    if (!id) return;
    const c = cur.comments.get(id);
    cur.ydoc.transact(() => { c.set("status", "open"); c.delete("resolvedBy"); c.delete("resolvedAt"); c.delete("rejected"); });
    e.target.closest(".ccard").remove();
    toast("댓글을 다시 열었어요.");
  });
};

/* ───────── 7) 접속자 · 글자 수 · 내려받기 ───────── */
function renderPresence() {
  if (!cur) return;
  const seen = new Map();
  cur.provider.awareness.getStates().forEach((s) => { if (s.user?.name) seen.set(s.user.name, s.user.color); });
  $("#presence").innerHTML = [...seen].map(([n, c]) => `<span class="pchip" style="--c:${c}"><i></i>${esc(n)}</span>`).join("");
}
function updateStats() {
  if (!cur) return;
  const t = cur.editor.getText();
  const all = t.replace(/\n/g, "").length;
  const noSp = t.replace(/\s/g, "").length;
  $("#statusBar").textContent = `글자 수 ${all.toLocaleString()}자 (공백 제외 ${noSp.toLocaleString()}자) · 원고지 약 ${Math.ceil(all / 200).toLocaleString()}매`;
}
$("#exportBtn").onclick = () => $("#exportMenu").classList.toggle("hidden");
$("#exportMenu").onclick = (e) => {
  const kind = e.target.dataset.export;
  if (!kind || !cur) return;
  $("#exportMenu").classList.add("hidden");
  if (kind === "split") return splitChapters();
  const title = docInfo(cur.id)?.title || "원고";
  const holder = document.createElement("div");
  holder.innerHTML = cur.editor.getHTML();
  holder.querySelectorAll("span[data-comment-id], span[data-bookmark]").forEach((s) => s.replaceWith(...s.childNodes)); // 댓글 표시는 빼고 내보내기
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
  let blob, fname;
  if (kind === "md") {
    const td = new TurndownService({ headingStyle: "atx", bulletListMarker: "-" });
    blob = new Blob([td.turndown(holder.innerHTML)], { type: "text/markdown;charset=utf-8" });
    fname = `${stamp}_${title}.md`;
  } else {
    const html = `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word"><head><meta charset="utf-8"><title>${esc(title)}</title>
      <style>body{font-family:'맑은 고딕',sans-serif;font-size:11pt;line-height:1.7}</style></head><body>${holder.innerHTML}</body></html>`;
    blob = new Blob(["﻿", html], { type: "application/msword" });
    fname = `${stamp}_${title}.doc`;
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = fname;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
};
$("#backBtn").onclick = () => (location.hash = "");
$("#panelToggle").onclick = () => document.body.classList.toggle("panel-open");

/* ───────── 상단 메뉴 고정: 본문·댓글 칸 안에서만 스크롤 ───────── */
function scrollInside(el, mode) {
  if (!el) return;
  const box = el.closest(".paper-scroll, .comment-list, .modal-body");
  if (!box) return;
  const r = el.getBoundingClientRect(), b = box.getBoundingClientRect();
  let delta;
  if (mode === "top") delta = r.top - b.top - 8;
  else if (mode === "nearest") { if (r.top < b.top) delta = r.top - b.top - 8; else if (r.bottom > b.bottom) delta = r.bottom - b.bottom + 8; else return; }
  else delta = r.top - b.top - (b.height - r.height) / 2;
  box.scrollBy({ top: delta, behavior: "smooth" });
}
// 브라우저가 화면 전체를 밀어 올리면 즉시 원위치 (메뉴가 위로 사라지지 않게)
const LOCKED = () => [document.documentElement, document.body, ...document.querySelectorAll(".view, .workspace")];
document.addEventListener("scroll", (e) => {
  const t = e.target === document ? document.documentElement : e.target;
  if (LOCKED().includes(t) && t.scrollTop) t.scrollTop = 0;
  if (t === document.documentElement && window.scrollY) window.scrollTo(0, 0);
}, true);

/* ───────── 회차 이동 · 전체 보기 ───────── */
let pendingJump = null; // { id, para, comment } 전체 보기에서 눌러서 들어올 때 이동할 곳
const ORIG_SUFFIX = " (나누기 전 원본)";
const baseTitle = (d) => (d.title || "").replace(ORIG_SUFFIX, "");
// 원본(나누기 전) 문서인지: 그 이름에서 나뉜 회차 문서가 있으면 원본
const isOriginal = (d) => !!d && !d.splitFrom && !d.merged && (d.splitGroup ? true : docsArr.toArray().some((x) => x.splitFrom && !x.splitGroup && x.splitFrom === baseTitle(d)));
const chaptersOf = (id) => {
  const d = docInfo(id);
  if (!d) return [];
  const all = docsArr.toArray();
  const list = d.splitGroup
    ? all.filter((x) => x.splitFrom && x.splitGroup === d.splitGroup)
    : all.filter((x) => x.splitFrom && !x.splitGroup && x.splitFrom === (d.splitFrom || (isOriginal(d) ? baseTitle(d) : null)));
  return list.sort((a, b) => b.createdAt - a.createdAt);
};
function setupChapNav(id) {
  const list = docInfo(id)?.splitFrom ? chaptersOf(id) : [];
  $("#chapNav").classList.toggle("hidden", !list.length);
  $("#docTitle").classList.toggle("hidden", !!list.length);
  if (!list.length) return;
  $("#chapSel").innerHTML = list.map((d) => `<option value="${d.id}" ${d.id === id ? "selected" : ""}>${esc(d.title)}</option>`).join("");
  const i = list.findIndex((d) => d.id === id);
  $("#chapPrev").disabled = i <= 0;
  $("#chapNext").disabled = i >= list.length - 1;
  $("#chapPrev").onclick = () => { if (i > 0) location.hash = "#/doc/" + list[i - 1].id; };
  $("#chapNext").onclick = () => { if (i < list.length - 1) location.hash = "#/doc/" + list[i + 1].id; };
  $("#chapSel").onchange = (e) => { location.hash = "#/doc/" + e.target.value; };
  $("#applyBtn").onclick = applyChapter;
  $("#allBtn").onclick = () => { allReturn = { id, para: topVisiblePara() }; location.hash = "#/all/" + id; };
}
// 편집 화면에서 지금 보고 있는 맨 위 문단 번호
function topVisiblePara() {
  const box = $(".paper-scroll")?.getBoundingClientRect();
  const kids = [...($("#editor .ProseMirror")?.children || [])];
  const i = kids.findIndex((el) => el.getBoundingClientRect().bottom > (box?.top || 0) + 10);
  return Math.max(0, i);
}
function jumpToPara(para, commentId, pj = {}) {
  const el = $("#editor .ProseMirror")?.children[para];
  if (el) { scrollInside(el, "center"); el.classList.add("flash-p"); setTimeout(() => el.classList.remove("flash-p"), 1600); }
  if (pj.action === "comment" && pj.end > pj.start) {
    // 전체 보기에서 드래그한 곳을 그대로 골라서 댓글 창 열기
    const doc = cur.editor.state.doc;
    if (para < doc.childCount) {
      let base = 0; for (let i = 0; i < para; i++) base += doc.child(i).nodeSize;
      const size = doc.child(para).content.size;
      const from = base + 1 + Math.min(pj.start, size), to = base + 1 + Math.min(pj.end, size);
      cur.editor.view.dispatch(cur.editor.state.tr.setSelection(TextSelection.create(doc, from, to)));
      startComment();
    }
    return;
  }
  if (pj.action === "restore") { if (restoreDeleted(commentId)) toast("↩ 지웠던 글을 원래 자리에 되살렸어요."); return; }
  if (commentId && cur.comments.get(commentId)?.get("status") === "open") {
    focusComment(commentId, false);
    const sel = { agree: "data-agree", revert: "data-revert", edit: "data-edit" }[pj.action];
    if (sel) setTimeout(() => document.querySelector(`#commentList [${sel}="${commentId}"]`)?.click(), 300);
  }
}
let allSchema = null, allReturn = null, allLoadId = 0;
let allConns = []; // 실시간 연결 (전체 보기 화면을 떠나면 끊음)
let allChaps = new Map(); // 회차 id → { d, yd, idx }
let allActive = null;
function closeAll() {
  allLoadId++;
  allConns.forEach(({ pv, yd }) => { try { pv.destroy(); yd.destroy(); } catch {} });
  allConns = [];
  allChaps = new Map();
  $("#allCmt")?.classList.add("hidden");
}
async function openAll(fromId) {
  closeAll();
  showView("allView");
  const list = chaptersOf(fromId);
  if (!list.length) { location.hash = "#/doc/" + fromId; return; }
  const myLoad = allLoadId;
  const fromOrig = isOriginal(docInfo(fromId));
  const startId = fromOrig ? (allReturn?.id && list.some((d) => d.id === allReturn.id) ? allReturn.id : list[0].id) : fromId;
  $("#allTitle").textContent = "📖 " + (list[0].splitFrom || "전체 보기");
  $("#allJump").innerHTML = list.map((d) => `<option value="${d.id}">${esc(d.title)}</option>`).join("");
  $("#allJump").value = startId;
  $("#allJump").onchange = (e) => scrollInside($(`#allBody section[data-id="${e.target.value}"]`), "top");
  $("#allBack").onclick = () => (location.hash = "");
  $("#allReload").onclick = () => openAll(fromId);
  if (!allSchema) allSchema = getSchema([StarterKit.configure({ undoRedo: false, link: false }), TextStyle, Color, BackgroundColor, FontSize, TextAlign.configure({ types: ["heading", "paragraph"] }), CommentMark, BookmarkMark]);
  const ser = DOMSerializer.fromSchema(allSchema);
  const body = $("#allBody"), scroller = $("#allScroll");
  body.innerHTML = list.map((d) => `<section class="all-ch" data-id="${d.id}"><div class="all-wait">${esc(d.title)} 불러오는 중…</div></section>`).join("");
  const cssBy = new Map();
  const applyCss = () => { let st = $("#allcss"); if (!st) { st = document.createElement("style"); st.id = "allcss"; document.head.appendChild(st); } st.textContent = [...cssBy.values()].join("\n"); };
  let loaded = 0;
  const setStatus = () => ($("#allStatus").textContent = loaded < list.length ? `불러오는 중… ${loaded} / ${list.length}` : `🟢 실시간 반영 중 · 회차 ${list.length}개 · 글을 누르면 그 회차의 그 자리로 가서 고칠 수 있어요`);
  // 화면 위쪽 내용이 바뀌어도 보고 있던 글이 밀리지 않게
  const keepView = (fn) => {
    const top = scroller.getBoundingClientRect().top;
    const anchor = [...body.querySelectorAll("section > *")].find((el) => el.getBoundingClientRect().bottom > top);
    const before = anchor?.getBoundingClientRect().top;
    fn();
    if (anchor && anchor.isConnected && before != null) scroller.scrollTop += anchor.getBoundingClientRect().top - before;
  };
  const render = (d, yd) => {
    const sec = body.querySelector(`section[data-id="${d.id}"]`);
    if (!sec) return;
    try {
      const node = yXmlFragmentToProseMirrorRootNode(yd.getXmlFragment("default"), allSchema);
      const frag = ser.serializeFragment(node.content);
      keepView(() => { sec.replaceChildren(frag); [...sec.children].forEach((el, i) => (el.dataset.para = i)); });
      const css = [];
      yd.getMap("comments").forEach((c, cid) => {
        if (c.get("status") !== "open") return;
        css.push(c.get("kind") === "delete"
          ? `.all-body span[data-comment-id="${cid}"]{background:rgba(220,60,50,.12);text-decoration:line-through 2px #c8403a}`
          : `.all-body span[data-comment-id="${cid}"]{background:rgba(255,214,0,.32);border-bottom:2px solid ${c.get("color") || "#f5b400"}}`);
      });
      cssBy.set(d.id, css.join("\n")); applyCss();
      scheduleAllPanel();
    } catch (err) { console.error(err); sec.innerHTML = `<div class="all-wait">${esc(d.title)}: 불러오지 못했어요 (↻ 다시 불러오기)</div>`; }
  };
  const loadOne = async (d) => {
    const yd = new Y.Doc();
    const pv = new YProvider(location.host, d.id, yd, { party: PARTY, protocol: PROTO, params: { code: me.code } });
    if (myLoad !== allLoadId) { pv.destroy(); yd.destroy(); return; }
    allConns.push({ pv, yd });
    allChaps.set(d.id, { d, yd, idx: list.indexOf(d) });
    await new Promise((res) => { const t = setTimeout(res, 15000); pv.on("synced", (ok) => { if (ok) { clearTimeout(t); res(); } }); });
    if (myLoad !== allLoadId) return;
    render(d, yd);
    loaded++; setStatus();
    // 회차에서 고치면 바로 다시 그림 (실시간)
    let t = null;
    yd.on("update", () => { clearTimeout(t); t = setTimeout(() => { if (myLoad === allLoadId) render(d, yd); }, 700); });
    yd.getMap("comments").observeDeep(() => scheduleAllPanel());
  };
  // 돌아온 회차를 먼저 불러와서 보던 자리로
  await loadOne(list.find((d) => d.id === startId));
  if (myLoad !== allLoadId) return;
  const back = allReturn && allReturn.id === startId ? allReturn : null; allReturn = null;
  const sec = body.querySelector(`section[data-id="${startId}"]`);
  const target = back ? sec?.children[back.para] || sec : sec;
  if (target && !(fromOrig && !back && startId === list[0].id)) { target.scrollIntoView({ block: "start" }); scroller.scrollTop -= 20; }
  const rest = list.filter((d) => d.id !== startId);
  for (let i = 0; i < rest.length; i += 4) {
    await Promise.all(rest.slice(i, i + 4).map((d) => new Promise((res) => keepView(() => res(loadOne(d))))));
    if (myLoad !== allLoadId) return;
  }
}
/* 전체 보기의 댓글 창: 모든 회차의 열린 댓글을 한곳에서 */
let allPanelT = null;
function scheduleAllPanel() { clearTimeout(allPanelT); allPanelT = setTimeout(renderAllPanel, 250); }
function allComment(ch, id) { return allChaps.get(ch)?.yd.getMap("comments").get(id); }
function renderAllPanel() {
  if ($("#allView").classList.contains("hidden")) return;
  const order = new Map();
  $("#allBody").querySelectorAll("span[data-comment-id]").forEach((s, i) => { if (!order.has(s.dataset.commentId)) order.set(s.dataset.commentId, i); });
  const open = [];
  allChaps.forEach(({ d, yd, idx }) => yd.getMap("comments").forEach((c) => {
    if (c.get("status") !== "open") return;
    const o = commentObj(c);
    open.push({ ...o, ch: d.id, chTitle: d.title, idx, ord: order.get(o.id) ?? 1e9 });
  }));
  open.sort((a, b) => a.idx - b.idx || a.ord - b.ord);
  $("#allCount").textContent = open.length; $("#allCountM").textContent = open.length;
  const keep = {}; let typing = null;
  document.querySelectorAll(".a-reply").forEach((t) => { if (t.value) keep[t.dataset.id] = t.value; if (t === document.activeElement) typing = t.dataset.id; });
  $("#allList").innerHTML = open.length ? open.map((o) => {
    const at = `data-ch="${o.ch}" data-cid="${o.id}"`;
    const btns = o.kind === "delete"
      ? (o.author === me.name
        ? `<span class="hint">상대의 동의를 기다리는 중</span><button class="btn ghost sm" data-a="del" ${at}>요청 취소</button><button class="btn sm" data-a="reply" ${at}>답글</button>`
        : `<button class="btn sm" data-a="reply" ${at}>답글</button><button class="btn ghost sm" data-a="reject" ${at}>✕ 거절</button><button class="btn sm del-ok" data-a="agree" ${at} title="본문을 지우는 일이라 그 회차로 가서 처리해요">🗑 삭제 동의 ↗</button>`)
      : `${o.fix ? `<button class="btn ghost sm" data-a="revert" ${at} title="그 회차로 가서 되돌려요">↩ 원래대로 ↗</button>` : ""}
         ${o.author === me.name ? `<button class="btn ghost sm" data-a="edit" ${at}>✏️ 고치기</button><button class="btn ghost sm" data-a="del" ${at}>삭제</button>` : ""}
         <button class="btn sm" data-a="reply" ${at}>답글</button><button class="btn primary sm" data-a="done" ${at}>✓ 완료</button>`;
    return `<div class="ccard ${o.id === allActive ? "active" : ""}" ${at}>
      <div class="ch-tag">${esc(o.chTitle)}</div>
      <div class="who"><i style="background:${o.color}"></i>${esc(o.author)}<span class="time">${fmt(o.createdAt)}${o.editedAt ? " · 고침" : ""}</span></div>
      ${quoteHtml(o)}
      ${o.text ? `<div class="txt">${esc(o.text)}</div>` : ""}
      ${o.replies.map((r) => `<div class="reply"><div class="who"><i style="background:${r.color}"></i>${esc(r.author)}<span class="time">${fmt(r.createdAt)}</span>
        ${r.author === me.name ? `<button class="x" data-a="delreply" data-rid="${r.id}" ${at} title="내 답글 지우기">✕</button>` : ""}</div><div class="txt">${esc(r.text)}</div></div>`).join("")}
      <textarea class="a-reply" data-id="${o.id}" ${at} placeholder="답글 달기 (Ctrl+Enter)"></textarea>
      <div class="row">${btns}</div>
    </div>`;
  }).join("") : `<div class="empty">열린 댓글이 없어요.<br>본문을 드래그하고 [💬 여기에 댓글 달기]를 눌러 보세요.</div>`;
  for (const [id, v] of Object.entries(keep)) { const t = document.querySelector(`.a-reply[data-id="${id}"]`); if (t) t.value = v; }
  if (typing) document.querySelector(`.a-reply[data-id="${typing}"]`)?.focus();
}
function allJump(ch, cid, action) {
  const span = $("#allBody").querySelector(`span[data-comment-id="${cid}"]`);
  const sec = $("#allBody").querySelector(`section[data-id="${ch}"]`);
  let el = span; while (el && el.parentElement !== sec) el = el.parentElement;
  allReturn = null;
  pendingJump = { id: ch, para: +(el?.dataset.para || 0), comment: cid, action };
  location.hash = "#/doc/" + ch;
}
function allAddReply(ch, cid) {
  const ta = document.querySelector(`.a-reply[data-id="${cid}"]`);
  const text = ta?.value.trim();
  if (!text) return toast("답글 내용을 적어 주세요.");
  ta.value = "";
  allComment(ch, cid)?.get("replies").push([{ id: uid(), author: me.name, color: me.color, text, createdAt: Date.now() }]);
}
$("#allList").onclick = async (e) => {
  const t = e.target.closest("[data-a]");
  const card = e.target.closest(".ccard");
  if (!t) {
    if (!card || e.target.closest("textarea")) return;
    allActive = card.dataset.cid; renderAllPanel();
    const span = $("#allBody").querySelector(`span[data-comment-id="${card.dataset.cid}"]`);
    if (span) { scrollInside(span, "center"); span.classList.add("flash-p"); setTimeout(() => span.classList.remove("flash-p"), 1600); }
    return;
  }
  const { ch, cid } = t.dataset, a = t.dataset.a, c = allComment(ch, cid), yd = allChaps.get(ch)?.yd;
  if (!c || !yd) return;
  if (a === "reply") return allAddReply(ch, cid);
  if (a === "done") { yd.transact(() => { c.set("status", "resolved"); c.set("resolvedBy", me.name); c.set("resolvedAt", Date.now()); }); return toast("완료 처리했어요. 「🗂 완료 기록」에서 다시 볼 수 있어요."); }
  if (a === "reject") {
    if (!(await confirmBox("삭제 요청 거절", "이 구간은 지우지 않고 그대로 둘까요? (완료 기록에 '거절'로 남아요)", "거절"))) return;
    yd.transact(() => { c.set("rejected", true); c.set("status", "resolved"); c.set("resolvedBy", me.name); c.set("resolvedAt", Date.now()); });
    return toast("삭제 요청을 거절했어요. 본문은 그대로예요.");
  }
  if (a === "del") {
    if (!(await confirmBox("댓글 삭제", "이 댓글을 완전히 지울까요? (완료 기록에도 남지 않아요)", "삭제"))) return;
    yd.getMap("comments").delete(cid); return;
  }
  if (a === "delreply") { const arr = c.get("replies"); const i = arr.toArray().findIndex((r) => r.id === t.dataset.rid); if (i >= 0) arr.delete(i, 1); return; }
  if (a === "edit") {
    const o = commentObj(c);
    const res = await modal({
      title: "✏️ 댓글 고치기",
      html: `<div class="edit-form"><div class="quote">“${esc(o.quote)}”</div>
        ${o.fix ? `<div class="hint">수정 문장은 본문을 바꾸는 일이라 [그 회차에서 고치기]로 해 주세요.</div>` : ""}
        <label class="fix-label plain">💬 의견</label><textarea id="editText">${esc(o.text || "")}</textarea></div>`,
      buttons: [{ label: "취소", cls: "ghost", ret: null }, { label: "그 회차에서 고치기 ↗", ret: "go" }, { label: "저장", cls: "primary", value: (box) => ({ text: box.querySelector("#editText").value.trim() }) }],
    });
    if (res === "go") return allJump(ch, cid, "edit");
    if (!res) return;
    if (!res.text && !o.fix) return toast("의견을 적어 주세요.");
    yd.transact(() => { c.set("text", res.text); c.set("editedAt", Date.now()); });
    return toast("고쳤어요.");
  }
  if (a === "agree" || a === "revert") return allJump(ch, cid, a);
};
$("#allList").onkeydown = (e) => {
  if (e.target.classList.contains("a-reply") && e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); allAddReply(e.target.dataset.ch, e.target.dataset.cid); }
};
$("#allPanelToggle").onclick = () => document.body.classList.toggle("panel-open");
// 전체 보기에서 글을 드래그하면 [댓글 달기] 버튼 → 그 회차 같은 자리로 가서 댓글 창 열기
function allSelInfo() {
  const sel = getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const r = sel.getRangeAt(0);
  const body = $("#allBody");
  if (!body.contains(r.startContainer)) return null;
  let el = r.startContainer.nodeType === 3 ? r.startContainer.parentElement : r.startContainer;
  while (el && el.parentElement && !el.parentElement.classList?.contains("all-ch")) el = el.parentElement;
  if (!el?.parentElement) return null;
  const sec = el.parentElement;
  const pre = document.createRange(); pre.setStart(el, 0); pre.setEnd(r.startContainer, r.startOffset);
  const start = pre.toString().length;
  const end = el.contains(r.endContainer) ? (() => { const q = document.createRange(); q.setStart(el, 0); q.setEnd(r.endContainer, r.endOffset); return q.toString().length; })() : el.textContent.length;
  return { id: sec.dataset.id, para: +el.dataset.para, start, end };
}
document.addEventListener("selectionchange", () => {
  if ($("#allView").classList.contains("hidden")) return;
  $("#allCmt").classList.toggle("hidden", !allSelInfo());
});
$("#allCmt").onmousedown = (e) => e.preventDefault();
$("#allCmt").onclick = () => {
  const info = allSelInfo();
  if (!info) return;
  pendingJump = { ...info, action: "comment" };
  location.hash = "#/doc/" + info.id;
};
$("#allLogBtn").onclick = () => {
  const done = [];
  allChaps.forEach(({ d, yd, idx }) => yd.getMap("comments").forEach((c) => { if (c.get("status") === "resolved") done.push({ ...commentObj(c), ch: d.id, chTitle: d.title, idx }); }));
  done.sort((a, b) => b.resolvedAt - a.resolvedAt);
  modal({
    title: `🗂 완료 기록 · 전체 회차 (${done.length}개)`,
    html: done.length ? `<div class="log-list">${done.map((o) => {
      const at = `data-ch="${o.ch}" data-cid="${o.id}"`;
      return `<div class="ccard log"><div class="ch-tag">${esc(o.chTitle)}</div>
        <div class="who"><i style="background:${o.color}"></i>${esc(o.author)}<span class="time">${fmt(o.createdAt)}</span></div>
        ${quoteHtml(o)}${o.text ? `<div class="txt">${esc(o.text)}</div>` : ""}
        ${o.replies.map((r) => `<div class="reply"><div class="who"><i style="background:${r.color}"></i>${esc(r.author)}<span class="time">${fmt(r.createdAt)}</span></div><div class="txt">${esc(r.text)}</div></div>`).join("")}
        ${o.kind === "delete" && (o.deleted || o.restoredBy)
          ? `<div class="done-by del">🗑 ${esc(o.deletedBy)} 님이 동의해서 본문에서 지움 · ${fmt(o.deletedAt)}${o.deleted ? ` <button class="btn ghost sm" data-l="restore" ${at}>↩ 되살리기 ↗</button>` : ""}</div>${o.restoredBy ? `<div class="done-by">↩ ${esc(o.restoredBy)} 님이 되살림 · ${fmt(o.restoredAt)}</div>` : ""}`
          : `<div class="done-by">${o.rejected ? `✕ ${esc(o.resolvedBy)} 님이 삭제 요청 거절` : `✓ ${esc(o.resolvedBy)} 님이 완료`} · ${fmt(o.resolvedAt)} <button class="btn ghost sm" data-l="reopen" ${at}>다시 열기</button></div>`}
      </div>`; }).join("")}</div>` : `<p class="empty">아직 완료한 댓글이 없어요.</p>`,
    buttons: [{ label: "닫기", cls: "primary" }],
  });
  $(".log-list")?.addEventListener("click", (e) => {
    const t = e.target.closest("[data-l]"); if (!t) return;
    const { ch, cid } = t.dataset, c = allComment(ch, cid), yd = allChaps.get(ch)?.yd;
    if (!c) return;
    if (t.dataset.l === "reopen") {
      yd.transact(() => { c.set("status", "open"); c.delete("resolvedBy"); c.delete("resolvedAt"); c.delete("rejected"); });
      t.closest(".ccard").remove(); toast("댓글을 다시 열었어요.");
    } else if (t.dataset.l === "restore") { $("#modal").classList.add("hidden"); allJump(ch, cid, "restore"); }
  });
};
$("#allBody").onclick = (e) => {
  if (!getSelection().isCollapsed) return; // 드래그 중엔 이동하지 않음
  const sec = e.target.closest("section.all-ch");
  if (!sec) return;
  let el = e.target; while (el && el.parentElement !== sec) el = el.parentElement;
  const cm = e.target.closest("span[data-comment-id]");
  pendingJump = { id: sec.dataset.id, para: +(el?.dataset.para || 0), comment: cm?.dataset.commentId };
  location.hash = "#/doc/" + sec.dataset.id;
};

/* ───────── 회차로 나누기 (긴 원고를 "제N화"마다 따로 문서로. 댓글·답글·완료 기록·책갈피도 같이 옮김) ───────── */
const CH_RE = /^\s*제\s*\d+\s*화/;
function findChapters(doc) {
  const n = doc.childCount, hits = [];
  for (let i = 0; i < n; i++) if (CH_RE.test(doc.child(i).textContent)) hits.push(i);
  // 목차처럼 제목만 줄줄이 있는 줄은 회차 시작으로 치지 않음 (다음 회차 제목까지 본문이 2문단 이상 있어야 진짜 회차)
  const starts = hits.filter((i, k) => (k + 1 < hits.length ? hits[k + 1] : n) - i >= 3);
  const parts = [];
  if (!starts.length) return parts;
  if (starts[0] > 0) parts.push({ from: 0, to: starts[0], title: "머리말·목차" });
  starts.forEach((st, k) => parts.push({ from: st, to: k + 1 < starts.length ? starts[k + 1] : n, title: doc.child(st).textContent.trim().slice(0, 40) }));
  return parts;
}
async function splitChapters() {
  const src = cur, doc = src.editor.state.doc;
  const parts = findChapters(doc);
  if (parts.length < 2) return toast("「제1화」처럼 시작하는 회차 제목을 찾지 못했어요.");
  // 문단 번호 → 문서 안 위치
  const offs = [0]; for (let i = 0; i < doc.childCount; i++) offs.push(offs[i] + doc.child(i).nodeSize);
  const partOf = (pos) => { if (pos == null || !isFinite(pos)) return -1; for (let k = parts.length - 1; k >= 0; k--) if (pos >= offs[parts[k].from]) return k; return 0; };
  // 댓글이 어느 회차에 있는지
  const firstAt = commentFirstPositions(), y = ysync();
  const where = new Map();
  src.comments.forEach((c, id) => {
    let pos = firstAt.get(id);
    if (pos == null && c.get("delRel") && y) { try { pos = relativePositionToAbsolutePosition(src.ydoc, y.type, Y.createRelativePositionFromJSON(c.get("delRel")), y.binding.mapping); } catch {} }
    if (c.get("status") === "draft") return;
    where.set(id, pos == null ? 0 : partOf(pos));
  });
  const bms = [];
  src.ydoc.getMap("bookmarks").forEach((b, name) => { const pos = bookmarkPos(name); if (pos != null) bms.push({ name, b, k: partOf(pos), pos }); });
  parts.forEach((p, k) => { p.nComments = [...where.values()].filter((v) => v === k).length; });
  const origTitle = docInfo(src.id)?.title || "원고";
  const ok = await confirmBox("✂️ 회차로 나누기",
    `「${esc(origTitle)}」을(를) <b>${parts.length}개</b> 문서로 나눌게요. 댓글·답글·완료 기록·책갈피도 각 회차로 옮겨요.<br>원래 원고는 지우지 않고 「(나누기 전 원본)」으로 이름만 바꿔 남겨 둬요.
    <div class="split-list">${parts.map((p) => `<div>${esc(p.title)} <span class="hint">문단 ${p.to - p.from}개 · 댓글 ${p.nComments}개</span></div>`).join("")}</div>`, "나누기");
  if (!ok) return;
  const status = (t) => { $("#statusBar").textContent = t; toast(t); };
  const base = Date.now(), made = [], gid = uid();
  try {
    for (let k = 0; k < parts.length; k++) {
      const p = parts[k];
      status(`✂️ 나누는 중… ${k + 1} / ${parts.length}  (창을 닫지 마세요)`);
      const nodes = []; for (let i = p.from; i < p.to; i++) nodes.push(doc.child(i));
      const pmDoc = doc.type.create(null, nodes);
      const nd = new Y.Doc();
      const id = uid();
      nd.transact(() => {
        prosemirrorToYXmlFragment(pmDoc, nd.getXmlFragment("default"));
        const cm = nd.getMap("comments");
        src.comments.forEach((c, cid) => {
          if (where.get(cid) !== k) return;
          const m = new Y.Map();
          c.forEach((v, key) => { if (key === "replies") { const a = new Y.Array(); a.push(v.toArray()); m.set("replies", a); } else if (key !== "delRel") m.set(key, v); });
          cm.set(cid, m);
        });
        const bm = nd.getMap("bookmarks");
        bms.filter((x) => x.k === k).forEach((x) => bm.set(x.name, { pos: x.pos - offs[p.from], at: x.b.at, color: x.b.color }));
      });
      await pushDoc(id, nd, nodes.length, nd.getMap("comments").size);
      made.push({ id, title: p.title, type: docInfo(src.id)?.type || "md", createdBy: me.name, createdAt: base - k, splitFrom: origTitle, splitGroup: gid });
    }
  } catch (err) {
    console.error(err);
    return status("나누기가 중간에 멈췄어요: " + err.message + " · 원래 원고는 그대로예요. 다시 해 보거나 Claude에게 알려 주세요.");
  }
  indexDoc.transact(() => {
    docsArr.push(made);
    const i = docsArr.toArray().findIndex((d) => d.id === src.id);
    if (i >= 0) { const d = docsArr.get(i); docsArr.delete(i, 1); docsArr.insert(i, [{ ...d, title: d.title + ORIG_SUFFIX, createdAt: base + 1, splitGroup: gid }]); }
  });
  toast(`✂️ ${made.length}개 회차로 나눴어요. 목록에서 회차를 골라 여세요.`);
  location.hash = "";
}
/* ───────── 한 문서로 합치기 (회차로 나눈 것을 댓글·기록과 함께 다시 한 문서로) ───────── */
function loadYDoc(id) {
  return new Promise((res, rej) => {
    const yd = new Y.Doc();
    const pv = new YProvider(location.host, id, yd, { party: PARTY, protocol: PROTO, params: { code: me.code } });
    const t = setTimeout(() => { pv.destroy(); rej(new Error("서버 응답이 없어요")); }, 30000);
    pv.on("synced", (ok) => { if (ok) { clearTimeout(t); res({ yd, pv }); } });
  });
}
// Yjs 상대 위치 → 이 회차 안의 숫자 위치 (문단 바로 안의 글자만. 못 찾으면 null)
function relToPm(yd, relJson, root) {
  try {
    const abs = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(relJson), yd);
    if (!abs) return null;
    const frag = yd.getXmlFragment("default");
    const tops = frag.toArray();
    const before = (k) => { let p = 0; for (let i = 0; i < k; i++) p += root.child(i).nodeSize; return p; };
    const len = (c) => (c instanceof Y.XmlText ? c.length : 1);
    if (abs.type === frag) return before(abs.index);
    let el = abs.type, inner = 0;
    if (abs.type instanceof Y.XmlText) { el = abs.type._item?.parent; const kids = el?.toArray() || []; for (const c of kids) { if (c === abs.type) break; inner += len(c); } inner += abs.index; }
    else { const kids = abs.type.toArray(); for (let i = 0; i < abs.index; i++) inner += len(kids[i]); }
    const k = tops.indexOf(el);
    return k < 0 ? null : before(k) + 1 + inner;
  } catch { return null; }
}
async function mergeChapters(origId, opts = {}) {
  const orig = docInfo(origId), list = chaptersOf(origId);
  if (!orig || !list.length) return toast("합칠 회차를 찾지 못했어요.");
  const title = baseTitle(orig);
  const ok = opts.skipConfirm || await confirmBox("🧩 한 문서로 합치기",
    `「${esc(title)}」의 회차 <b>${list.length}개</b>를 순서대로 한 문서로 합칠게요. 댓글·답글·완료 기록·삭제 기록·책갈피도 같이 옮겨요.<br>
    회차 문서는 그대로 두고, 옛 원본만 목록에서 <b>숨겨요</b>(맨 아래 「숨긴 문서 보기」로 다시 볼 수 있어요).<br>
    합친 뒤 회차에서 고친 건 회차 화면의 <b>[📥 반영]</b>을 눌러야 합친 원본에 들어가요.<br>
    ⚠ 합치는 동안(1~2분) 함께 쓰는 사람은 회차를 고치지 말아 주세요.
    <div class="split-list">${list.map((d) => `<div>${esc(d.title)}</div>`).join("")}</div>`, "합치기");
  if (!ok) return;
  const status = (t) => { $("#statusBar").textContent = t; toast(t); };
  if (!allSchema) allSchema = getSchema([StarterKit.configure({ undoRedo: false, link: false }), TextStyle, Color, BackgroundColor, FontSize, TextAlign.configure({ types: ["heading", "paragraph"] }), CommentMark, BookmarkMark]);
  const nodes = [], nd = new Y.Doc(), cm = [], bms = [];
  let lostDel = 0;
  try {
    for (let k = 0; k < list.length; k++) {
      status(`🧩 합치는 중… ${k + 1} / ${list.length}  (창을 닫지 마세요)`);
      const { yd, pv } = await loadYDoc(list[k].id);
      try {
        const root = yXmlFragmentToProseMirrorRootNode(yd.getXmlFragment("default"), allSchema);
        const base = nodes.reduce((a, n) => a + n.nodeSize, 0);
        const sameShape = yd.getXmlFragment("default").length === root.childCount;
        root.forEach((n) => nodes.push(n));
        yd.getMap("comments").forEach((c, cid) => {
          if (c.get("status") === "draft") return;
          const o = {};
          c.forEach((v, key) => { o[key] = key === "replies" ? v.toArray() : v; });
          if (o.delRel || o.delPos != null) {
            const p = o.delPos != null ? o.delPos : sameShape ? relToPm(yd, o.delRel, root) : null;
            delete o.delRel; delete o.delPos;
            if (p != null) o.delPos = base + p; else if (o.deleted) lostDel++;
          }
          cm.push([cid, o]);
        });
        yd.getMap("bookmarks").forEach((b, name) => {
          const p = b.pos != null ? b.pos : b.rel && sameShape ? relToPm(yd, b.rel, root) : null;
          if (p != null) bms.push([name, { pos: base + p, at: b.at, color: b.color }]);
        });
      } finally { pv.destroy(); yd.destroy(); }
    }
    status("🧩 새 문서로 올리는 중…");
    nd.transact(() => {
      prosemirrorToYXmlFragment(allSchema.topNodeType.create(null, nodes), nd.getXmlFragment("default"));
      const m = nd.getMap("comments");
      cm.forEach(([cid, o]) => {
        const ym = new Y.Map();
        Object.entries(o).forEach(([key, v]) => { if (key === "replies") { const a = new Y.Array(); a.push(v); ym.set("replies", a); } else ym.set(key, v); });
        m.set(cid, ym);
      });
      const bm = nd.getMap("bookmarks");
      bms.forEach(([name, b]) => bm.set(name, b));
    });
    const id = uid();
    await pushDoc(id, nd, nodes.length, cm.length);
    const hideIds = new Set([origId]);
    indexDoc.transact(() => {
      const arr = docsArr.toArray();
      for (let i = arr.length - 1; i >= 0; i--) if (hideIds.has(arr[i].id)) { docsArr.delete(i, 1); docsArr.insert(i, [{ ...arr[i], hidden: true }]); }
      docsArr.push([{ id, title, type: orig.type || "md", createdBy: me.name, createdAt: Date.now(), merged: true, mergeKey: orig.splitGroup || title }]);
    });
    toast(`🧩 한 문서로 합쳤어요 (댓글 ${cm.length}개).${lostDel ? ` 예전 삭제 기록 ${lostDel}개는 되살리기 위치를 못 찾았어요.` : ""}`);
    if (!opts.stay) location.hash = "#/doc/" + id;
  } catch (err) {
    console.error(err);
    status("합치기가 중간에 멈췄어요: " + err.message + " · 회차와 원본은 그대로예요. 다시 해 보거나 Claude에게 알려 주세요.");
  }
}
/* ───────── 회차 하나를 합친 원본에 반영 (원본의 그 회차 부분을 지금 회차 내용으로 바꿈) ───────── */
const mergedOf = (key) => docsArr.toArray().find((x) => x.merged && !x.hidden && x.mergeKey === key);
const originalOf = (ch) => docsArr.toArray().find((x) => isOriginal(x) && (ch.splitGroup ? x.splitGroup === ch.splitGroup : !x.splitGroup && baseTitle(x) === ch.splitFrom));
// 숫자 위치 → Yjs 상대 위치 (문단 바로 안의 글자 기준)
function pmToRel(yd, pos, root) {
  const frag = yd.getXmlFragment("default");
  let cum = 0;
  for (let k = 0; k < root.childCount; k++) {
    const size = root.child(k).nodeSize;
    if (pos <= cum) return Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(frag, k));
    if (pos < cum + size) {
      const el = frag.get(k);
      let inner = pos - cum - 1, idx = 0;
      for (const c of el.toArray()) {
        const l = c instanceof Y.XmlText ? c.length : 1;
        if (c instanceof Y.XmlText && inner <= l) return Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(c, inner));
        inner -= l; idx++;
      }
      return Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(el, idx));
    }
    cum += size;
  }
  return Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(frag, root.childCount));
}
async function applyChapter() {
  const ch = docInfo(cur?.id);
  if (!ch?.splitFrom) return;
  const tgt = mergedOf(ch.splitGroup || ch.splitFrom);
  if (!tgt) {
    const o = originalOf(ch);
    if (!o) return toast("이 회차의 원본을 찾지 못했어요.");
    if (!(await confirmBox("📥 원본에 반영", `아직 합친 원본이 없어요.<br>먼저 회차 ${chaptersOf(o.id).length}개를 모두 한 문서로 합칠게요. 지금 이 회차 내용도 그대로 들어가요.<br>⚠ 1~2분 걸려요. 그동안 함께 쓰는 사람은 회차를 고치지 말아 주세요.`, "합치기"))) return;
    return mergeChapters(o.id, { skipConfirm: true, stay: true });
  }
  const src = cur, doc = src.editor.state.doc, y = ysync();
  const num = (t) => (String(t).match(/제\s*(\d+)\s*화/) || [])[1];
  const chNum = CH_RE.test(doc.firstChild?.textContent || "") ? num(doc.firstChild.textContent) : null;
  const ok = await confirmBox("📥 원본에 반영",
    `「${esc(ch.title)}」을(를) 합친 원본 「${esc(tgt.title)}」에 반영할게요.<br>원본의 이 회차 부분을 지금 회차의 글·댓글·답글·기록으로 <b>바꿔요</b>.<br>⚠ 원본에서 이 회차 부분을 따로 고친 내용은 사라져요.`, "반영하기");
  if (!ok) return;
  const status = (t) => { $("#statusBar").textContent = t; toast(t); };
  status("📥 원본에 반영하는 중… (창을 닫지 마세요)");
  if (!allSchema) allSchema = getSchema([StarterKit.configure({ undoRedo: false, link: false }), TextStyle, Color, BackgroundColor, FontSize, TextAlign.configure({ types: ["heading", "paragraph"] }), CommentMark, BookmarkMark]);
  // 지금 회차의 댓글·책갈피 (위치는 숫자로)
  const cms = [];
  src.comments.forEach((c, cid) => {
    if (c.get("status") === "draft") return;
    const o = {};
    c.forEach((v, key) => { o[key] = key === "replies" ? v.toArray() : v; });
    let p = o.delPos ?? null;
    if (o.delRel && y) { try { p = relativePositionToAbsolutePosition(src.ydoc, y.type, Y.createRelativePositionFromJSON(o.delRel), y.binding.mapping); } catch {} }
    delete o.delRel; delete o.delPos;
    cms.push([cid, o, p]);
  });
  const bms = [];
  src.ydoc.getMap("bookmarks").forEach((b, name) => { const p = bookmarkPos(name); if (p != null) bms.push([name, b, p]); });
  let yd, pv;
  try {
    ({ yd, pv } = await loadYDoc(tgt.id));
    const frag = yd.getXmlFragment("default");
    const root = yXmlFragmentToProseMirrorRootNode(frag, allSchema);
    if (frag.length !== root.childCount) throw new Error("원본 문서 구조를 읽지 못했어요");
    const parts = findChapters(root);
    const part = chNum == null ? parts.find((x) => x.title === "머리말·목차") : parts.find((x) => x.title !== "머리말·목차" && num(x.title) === chNum);
    if (!part) throw new Error(`원본에서 「${ch.title}」 부분을 찾지 못했어요 (회차 제목 「제N화」가 바뀌었을 수 있어요)`);
    let start = 0; for (let i = 0; i < part.from; i++) start += root.child(i).nodeSize;
    const tmp = new Y.Doc();
    prosemirrorToYXmlFragment(doc, tmp.getXmlFragment("default"));
    const els = tmp.getXmlFragment("default").toArray().map((e) => e.clone());
    const expect = root.childCount - (part.to - part.from) + els.length;
    yd.transact(() => {
      frag.delete(part.from, part.to - part.from);
      frag.insert(part.from, els);
    });
    tmp.destroy();
    const root2 = yXmlFragmentToProseMirrorRootNode(frag, allSchema);
    yd.transact(() => {
      const m = yd.getMap("comments");
      cms.forEach(([cid, o, p]) => {
        const ym = new Y.Map();
        Object.entries(o).forEach(([key, v]) => { if (key === "replies") { const a = new Y.Array(); a.push(v); ym.set("replies", a); } else ym.set(key, v); });
        if (p != null) { try { ym.set("delRel", pmToRel(yd, start + p, root2)); } catch {} }
        m.set(cid, ym);
      });
      const bm = yd.getMap("bookmarks");
      bms.forEach(([name, b, p]) => {
        const old = bm.get(name);
        if (old && (old.at || 0) > (b.at || 0)) return; // 원본에 더 최근에 꽂은 책갈피는 그대로
        try { bm.set(name, { rel: pmToRel(yd, start + p, root2), at: b.at, color: b.color }); } catch {}
      });
    });
    await new Promise((r) => setTimeout(r, 1500));
    pv.destroy(); yd.destroy(); pv = null;
    const chk = await loadYDoc(tgt.id);
    const okLen = chk.yd.getXmlFragment("default").length === expect;
    chk.pv.destroy(); chk.yd.destroy();
    if (!okLen) throw new Error("서버에 반영된 것을 확인하지 못했어요");
    indexDoc.transact(() => { const i = docsArr.toArray().findIndex((d) => d.id === ch.id); if (i >= 0) { const d = docsArr.get(i); docsArr.delete(i, 1); docsArr.insert(i, [{ ...d, appliedAt: Date.now() }]); } });
    status(`📥 「${ch.title}」을(를) 원본에 반영했어요. (댓글 ${cms.length}개)`);
  } catch (err) {
    console.error(err);
    status("반영하지 못했어요: " + err.message + " · 회차는 그대로예요.");
  } finally { try { pv?.destroy(); yd?.destroy(); } catch {} }
}
// 새 문서를 서버에 올리고, 다시 받아 와서 제대로 들어갔는지 확인
function pushDoc(id, nd, nBlocks, nComments) {
  const connect = (ydoc) => new Promise((res, rej) => {
    const pv = new YProvider(location.host, id, ydoc, { party: PARTY, protocol: PROTO, params: { code: me.code } });
    const t = setTimeout(() => { pv.destroy(); rej(new Error("서버 응답이 없어요")); }, 20000);
    pv.on("synced", (ok) => { if (ok) { clearTimeout(t); res(pv); } });
  });
  return (async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const pv = await connect(nd);
      await new Promise((r) => setTimeout(r, 1500 + attempt * 1500));
      pv.destroy();
      const check = new Y.Doc();
      const pv2 = await connect(check);
      const okBlocks = check.getXmlFragment("default").length === nBlocks, okC = check.getMap("comments").size === nComments;
      pv2.destroy(); check.destroy();
      if (okBlocks && okC) { nd.destroy(); return; }
    }
    throw new Error("서버에 저장된 것을 확인하지 못했어요");
  })();
}

/* ───────── 새 버전 자동 새로고침 (예전 화면이 남아 글을 망가뜨리지 않도록) ───────── */
const MY_BUNDLE = ([...document.scripts].find((x) => x.type === "module")?.src || "").replace(location.origin, "");
async function checkVersion() {
  try {
    const html = await fetch("/", { cache: "no-store" }).then((r) => r.text());
    const m = html.match(/\/assets\/index-[\w-]+\.js/);
    if (m && MY_BUNDLE && MY_BUNDLE !== m[0]) {
      // 댓글·답글을 쓰는 중이면 다 쓸 때까지 미룸 (쓰던 글이 날아가지 않게)
      const writing = $("#composer")?.innerHTML.trim() || [...document.querySelectorAll(".reply-input, .a-reply, .modal-input, .modal-box textarea")].some((t) => t.value.trim());
      if (writing) { if (!checkVersion.told) { checkVersion.told = true; toast("새 버전이 나왔어요. 쓰던 댓글을 등록하면 새로고침할게요."); } return; }
      toast("새 버전이 나와서 새로고침할게요…");
      setTimeout(() => location.reload(), 1500);
    }
  } catch {}
}
setInterval(checkVersion, 60000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) checkVersion(); });
checkVersion();

/* ───────── 시작 ───────── */
if (me?.name && me?.code !== undefined) {
  fetch("/api/check?code=" + encodeURIComponent(me.code))
    .then((r) => r.json())
    .then((r) => (r.ok ? start() : initLogin()))
    .catch(() => start());
} else initLogin();
