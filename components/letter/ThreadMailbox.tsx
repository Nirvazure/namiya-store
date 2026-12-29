"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft } from "@phosphor-icons/react/dist/csr/ArrowLeft";
import { EnvelopeSimple } from "@phosphor-icons/react/dist/csr/EnvelopeSimple";
import { Pause } from "@phosphor-icons/react/dist/csr/Pause";
import { Play } from "@phosphor-icons/react/dist/csr/Play";
import { appendThreadPage, updateThreadInList, type ThreadDetail, type ThreadListResponse, type ThreadMessage, type ThreadSummary } from "@/domain/threads";
import { ShopDialog } from "@/components/shops/ShopDialog";
import { api, errorMessage } from "@/services/api/client";
import { createThreadSync } from "@/services/letters/threadSync";
import { readLocalValue, writeLocalValue } from "@/services/storage/localStorageService";
import { useMusicStore } from "@/store/useMusicStore";
import "./mailbox.css";

const emptyPage: ThreadListResponse = { threads: [], nextCursor: null };
const firstPage = { box: "all", unreadOnly: false, cursor: null as string | null };

export function ThreadMailbox({ userId, initialThreadId, onClose, onRead }: { userId: string; initialThreadId?: string; onClose: () => void; onRead: () => void }) {
  const [page, setPage] = useState(emptyPage);
  const [request, setRequest] = useState(initialThreadId ? null : firstPage);
  const { box, unreadOnly } = request ?? firstPage;
  const currentFilter = useRef(unreadOnly);
  const [listError, setListError] = useState("");
  const tabs = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const position = useRef({ scroll: 0, index: -1 });
  const [selected, setSelected] = useState(initialThreadId);
  const [detail, setDetail] = useState<ThreadDetail>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const activeId = useRef(selected);
  const sync = useRef<ReturnType<typeof createThreadSync> | undefined>(undefined);
  const [retry, setRetry] = useState(0);
  const alive = useRef(true);
  const onReadRef = useRef(onRead);
  useEffect(() => { onReadRef.current = onRead; }, [onRead]);
  useEffect(() => { activeId.current = selected; }, [selected]);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  function loadList(next: typeof firstPage) {
    currentFilter.current = next.unreadOnly;
    if (!next.cursor) setPage(emptyPage);
    setLoading(true); setListError(""); setRequest({ ...next });
  }
  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    const params = new URLSearchParams({ box: request.box });
    if (request.unreadOnly) params.set("unread", "1");
    if (request.cursor) params.set("cursor", request.cursor);
    void api<ThreadListResponse>(`/api/threads?${params}`, { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) setPage(current => request.cursor ? appendThreadPage(current, result) : result);
    }).catch(error => {
      if (!controller.signal.aborted) setListError(errorMessage(error));
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [request]);

  useLayoutEffect(() => {
    const dialog = (back.current ?? tabs.current)?.closest<HTMLElement>(".shop-dialog");
    if (!dialog) return;
    if (selected) {
      dialog.scrollTop = 0;
      back.current?.focus({ preventScroll: true });
    } else if (position.current.index >= 0) {
      const rows = dialog.querySelectorAll<HTMLButtonElement>(".mail-thread");
      const target = rows[Math.min(rows.length - 1, position.current.index)] ?? tabs.current?.querySelector<HTMLButtonElement>("[aria-pressed=true]");
      target?.focus({ preventScroll: true });
      dialog.scrollTop = position.current.scroll;
    }
  }, [selected]);

  function openThread(thread: ThreadSummary, index: number) {
    position.current = { index, scroll: tabs.current?.closest(".shop-dialog")?.scrollTop ?? 0 };
    activeId.current = thread.id; setSelected(thread.id); setError("");
  }
  function returnToList() {
    activeId.current = undefined; setSelected(undefined); setDetail(undefined); setError("");
    if (!request) loadList(firstPage);
  }

  const showDetail = useCallback((value: ThreadDetail) => {
    if (!alive.current || activeId.current !== value.thread.id) return;
    sync.current?.accept(value, !document.hidden, next => {
      setDetail(next);
      setPage(current => updateThreadInList(current, next.thread, unreadOnly));
    }, summary => {
      const filter = currentFilter.current;
      if (alive.current) setPage(current => updateThreadInList(current, summary, filter));
      onReadRef.current();
    });
  }, [unreadOnly]);

  useEffect(() => {
    if (!selected) return;
    const controller = new AbortController();
    const session = createThreadSync(selected);
    sync.current = session;
    let loading = false;
    async function load(initial = false) {
      if (loading || (!initial && document.hidden)) return;
      loading = true;
      try {
        const value = await session.load(controller.signal);
        if (!controller.signal.aborted) showDetail(value);
      } catch (error) {
        if (initial && !controller.signal.aborted) setError(errorMessage(error));
      } finally { loading = false; }
    }
    void load(true);
    const timer = window.setInterval(() => void load(), 15_000);
    return () => { controller.abort(); window.clearInterval(timer); sync.current = undefined; };
  }, [selected, showDetail, retry]);

  const generate = useCallback(async (id: string) => {
    setBusy(true); setError("");
    try { showDetail(await api<ThreadDetail>(`/api/threads/${id}/generate`, { method: "POST", signal: AbortSignal.timeout(110_000) })); }
    catch (error) { if (alive.current && activeId.current === id) setError(errorMessage(error)); }
    finally { if (alive.current) setBusy(false); }
  }, [showDetail]);

  async function send(body: string, clientRequestId: string) {
    if (!selected) return;
    setBusy(true); setError("");
    try {
      const value = await api<ThreadDetail>(`/api/threads/${selected}/messages`, { method: "POST", body: JSON.stringify({ body, clientRequestId }), signal: AbortSignal.timeout(30_000) });
      showDetail(value);
      return true;
    } catch (error) { setError(errorMessage(error)); return false; }
    finally { if (alive.current) setBusy(false); }
  }
  async function toggleBlock() {
    if (!detail) return;
    setBusy(true); setError("");
    try { showDetail(await api<ThreadDetail>(`/api/threads/${detail.thread.id}/block`, { method: "POST", body: JSON.stringify({ blocked: !detail.thread.blocked }) })); }
    catch (error) { setError(errorMessage(error)); }
    finally { if (alive.current) setBusy(false); }
  }
  const visibleDetail = detail?.thread.id === selected ? detail : undefined;
  return <ShopDialog title={selected ? visibleDetail?.thread.title || "一段往来" : "自己的信箱"} eyebrow="一封一封，慢慢读" onClose={onClose} wide>
    {error && <p className="mail-error" role="alert">{error}<button type="button" onClick={() => { setError(""); setRetry(value => value + 1); }}>重新连接</button></p>}
    {selected ? <>
      <div className="mail-toolbar"><button ref={back} type="button" onClick={returnToList}><ArrowLeft size={16} />返回信箱</button><span>{visibleDetail?.thread.shopName} · {visibleDetail?.thread.signature || "匿名来信"}</span></div>
      {visibleDetail ? <>
        <div className="mail-messages">{visibleDetail.messages.map(message => <article className={`mail-message mail-message-${message.role}`} key={message.id}><header><strong>{message.role === "visitor" ? visibleDetail.thread.viewerRole === "visitor" ? "我的来信" : visibleDetail.thread.signature || "匿名来信" : message.source === "openai" ? "爷爷的 AI 回信" : "店主回信"}</strong><time dateTime={message.createdAt}>{new Date(message.createdAt).toLocaleString("zh-CN")}</time></header><p>{message.body}</p>{message.source === "openai" && <VoicePlayer key={message.id} message={message} />}</article>)}</div>
        {visibleDetail.thread.generationStatus !== "idle" && <div className="mail-wait" role="status"><p>{busy || visibleDetail.thread.generationStatus === "generating" || visibleDetail.thread.generationStatus === "pending" ? "爷爷正在灯下读信。你可以先收起信箱，去专注一会儿。" : "文字回信暂时没有完成，来信已经保存。"}</p><button type="button" disabled={busy || visibleDetail.thread.blocked || visibleDetail.thread.generationStatus === "generating" || visibleDetail.thread.generationStatus === "pending"} onClick={() => void generate(selected)}>重试回信</button></div>}
        {!visibleDetail.thread.isAi && visibleDetail.messages.at(-1)?.role === "visitor" && <p className="mail-note">信已经送达。真人店主会在有空时回信，不必一直等在这里。</p>}
        <ReplyComposer key={selected} userId={userId} detail={visibleDetail} busy={busy} onSend={send} />
        <div className="mail-block"><p>通信只对双方可见。屏蔽后双方都不能继续寄信。</p><button type="button" disabled={busy} onClick={() => void toggleBlock()}>{visibleDetail.thread.blocked ? "尝试解除我的屏蔽" : "屏蔽这段通信"}</button></div>
      </> : <p className="shop-empty" role="status">正在取出信件…</p>}
    </> : <>
      <div className="mail-tabs" ref={tabs} aria-label="筛选信箱">
        {[["all", "全部往来"], ["inbox", "店主收件箱"], ["sent", "我寄出的信"]].map(([value, label]) =>
          <button type="button" aria-pressed={box === value} onClick={() => loadList({ box: value, unreadOnly, cursor: null })} key={value}>{label}</button>)}
      </div>
      <div className="mail-filters">
        <label><input type="checkbox" checked={unreadOnly} onChange={event => loadList({ box, unreadOnly: event.target.checked, cursor: null })} />只看未读</label>
        <button type="button" disabled={loading} onClick={() => loadList({ box, unreadOnly, cursor: null })}>刷新信箱</button>
      </div>
      <div className="mail-list" aria-busy={loading}>
        {page.threads.map((thread, index) => <button type="button" className="mail-thread" key={thread.id} onClick={() => openThread(thread, index)}>
          <EnvelopeSimple size={23} />
          <span><strong>{thread.title || "一封没有标题的信"}{thread.unread && <i aria-label="未读" />}</strong>
          <small>{thread.shopName} · {thread.viewerRole === "owner" ? thread.signature || "匿名来信" : "我寄出的信"}{thread.blocked ? " · 已屏蔽" : ""}</small></span>
          <time>{new Date(thread.updatedAt).toLocaleDateString("zh-CN")}</time>
        </button>)}
      </div>
      {listError ? <p className="mail-error" role="alert">{listError}<button type="button" onClick={() => loadList(request ?? firstPage)}>重新加载</button></p>
        : loading ? <p className="shop-empty" role="status">正在翻找信件…</p>
        : page.nextCursor ? <button className="mail-more" type="button" onClick={() => loadList({ box, unreadOnly, cursor: page.nextCursor })}>加载更早的通信</button>
        : !page.threads.length && <p className="shop-empty" role="status">{unreadOnly ? "没有未读来信。" : "这里还没有信。去一家喜欢的小店，写下第一句话吧。"}</p>}
    </>}
  </ShopDialog>;
}

function ReplyComposer({ userId, detail, busy, onSend }: { userId: string; detail: ThreadDetail; busy: boolean; onSend: (body: string, id: string) => Promise<boolean | undefined> }) {
  const key = `namiya.continuation:${userId}:${detail.thread.id}`;
  const [saved] = useState(() => readLocalValue<{ body?: string; id?: string }>(key, {}));
  const [body, setBody] = useState(typeof saved.body === "string" ? saved.body : "");
  const requestId = useRef(typeof saved.id === "string" ? saved.id : "");
  const disabled = busy || detail.thread.blocked || (detail.thread.isAi && detail.thread.generationStatus !== "idle");
  return <form className="mail-composer" onSubmit={event => { event.preventDefault(); if (disabled || !body.trim()) return; requestId.current ||= crypto.randomUUID(); writeLocalValue(key, { body, id: requestId.current }); void onSend(body.trim(), requestId.current).then(ok => { if (ok) { setBody(""); requestId.current = ""; writeLocalValue(key, {}); } }); }}>
    <label htmlFor="mail-continuation">{detail.thread.viewerRole === "owner" ? "给来信的人回一封信" : "再写几句"}</label><textarea id="mail-continuation" maxLength={10000} value={body} disabled={disabled} onChange={event => { setBody(event.target.value); requestId.current = ""; writeLocalValue(key, { body: event.target.value, id: "" }); }} placeholder={detail.thread.blocked ? "这段通信已被屏蔽" : "不用急，想到什么就写什么。"} /><button className="shop-primary" type="submit" disabled={disabled || !body.trim()}>{busy ? "信正在路上…" : "寄出这封信"}</button>
  </form>;
}

function VoicePlayer({ message }: { message: ThreadMessage }) {
  const audio = useRef<HTMLAudioElement | null>(null);
  const objectUrl = useRef<string | null>(null);
  const alive = useRef(true);
  const [playing, setPlaying] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const stop = useCallback(() => { setPlaying(false); useMusicStore.getState().setDucked(false, message.id); }, [message.id]);
  useEffect(() => { alive.current = true; return () => { alive.current = false; audio.current?.pause(); audio.current = null; if (objectUrl.current) URL.revokeObjectURL(objectUrl.current); useMusicStore.getState().setDucked(false, message.id); }; }, [message.id]);
  async function toggle() {
    if (loading) return;
    if (playing) { audio.current?.pause(); stop(); return; }
    setLoading(true); setError("");
    try {
      if (!audio.current) {
        const response = await fetch(`/api/messages/${message.id}/audio`, { method: "POST", signal: AbortSignal.timeout(110_000), cache: "no-store" });
        if (!response.ok) { const failure = await response.json().catch(() => null); throw new Error(failure?.error || "朗读暂时没有准备好，请稍后重试。"); }
        const blob = await response.blob();
        if (!alive.current) return;
        objectUrl.current = URL.createObjectURL(blob);
        audio.current = new Audio(objectUrl.current);
        audio.current.onended = stop;
        audio.current.onpause = stop;
        audio.current.onerror = () => { stop(); setError("声音暂时无法播放，请重试。"); };
      }
      if (!alive.current) return;
      // Only one letter is read aloud at a time.
      document.dispatchEvent(new CustomEvent("namiya:voice", { detail: message.id }));
      useMusicStore.getState().setDucked(true, message.id);
      await audio.current.play();
      if (alive.current) setPlaying(true);
    } catch (error) { if (alive.current) { stop(); setError(errorMessage(error)); } }
    finally { if (alive.current) setLoading(false); }
  }
  useEffect(() => {
    function otherVoice(event: Event) { if ((event as CustomEvent).detail !== message.id) audio.current?.pause(); }
    document.addEventListener("namiya:voice", otherVoice);
    return () => document.removeEventListener("namiya:voice", otherVoice);
  }, [message.id]);
  return <div className="mail-voice"><button type="button" disabled={loading} onClick={() => void toggle()}>{playing ? <Pause size={16} /> : <Play size={16} />}{loading ? "正在准备声音…" : playing ? "暂停朗读" : "听爷爷读信"}</button><small>AI 合成语音</small>{error && <p role="alert">{error}</p>}</div>;
}
