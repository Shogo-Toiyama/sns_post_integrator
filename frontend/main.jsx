import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import facebookIcon from './icons/facebook.svg?no-inline';
import instagramIcon from './icons/instagram.svg?no-inline';
import linkedinIcon from './icons/linkedin.svg?no-inline';
import threadsIcon from './icons/threads.svg?no-inline';
import tiktokIcon from './icons/tiktok.svg?no-inline';
import truthSocialIcon from './icons/truthsocial.svg?no-inline';
import xIcon from './icons/x.svg?no-inline';
import youtubeIcon from './icons/youtube.svg?no-inline';
import './style.css';

const tokenKey = 'sns-link-book-token';
const dateFormat = new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium', timeStyle: 'short' });
const monthDayFormat = new Intl.DateTimeFormat('ja-JP', { month: 'long', day: 'numeric' });
const yearMonthDayFormat = new Intl.DateTimeFormat('ja-JP', { dateStyle: 'long' });
const emptySelection = { platform: [], topic: [] };
const emptyFilters = { q: '', ...emptySelection };
const platformIcons = new Map([
  ['Facebook', facebookIcon], ['Instagram', instagramIcon], ['LinkedIn', linkedinIcon],
  ['Threads', threadsIcon], ['TikTok', tiktokIcon], ['Truth Social', truthSocialIcon], ['X', xIcon], ['YouTube', youtubeIcon],
]);
const LONG_PRESS_MS = 450;
const SEARCH_PAUSE_MS = 500;
const MOVE_TOLERANCE = 10;

async function requestItems({ token, filters, offset = 0, count = false, signal }) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const params = new URLSearchParams({ q: filters.q, offset });
  for (const group of ['platform', 'topic']) {
    for (const value of filters[group]) params.append(group, value);
  }
  if (count) params.set('count', '1');
  let response;
  try {
    response = await fetch(`/api/items?${params}`, { headers, signal });
  } catch {
    throw new Error('接続できませんでした。時間をおいてもう一度お試しください。');
  }
  const data = await response.json().catch(() => null);
  if (response.status === 401) return null;
  if (!response.ok || !data) throw new Error(data?.error ?? '投稿を取得できませんでした。');
  return data;
}

const iconPaths = {
  search: <><circle cx="11" cy="11" r="6.5" /><path d="M16 16l4.5 4.5" /></>,
  refresh: <><path d="M20 10a8 8 0 0 0-13.5-4.3L4 8m0-4v4h4M4 14a8 8 0 0 0 13.5 4.3L20 16m-4 0h4v4" /></>,
  filter: <path d="M4 5h16l-6 7v6l-4 2v-8z" />,
  link: <path d="M10 13.5a4 4 0 0 0 5.7.3l3-3a4 4 0 0 0-5.7-5.7l-1.7 1.7m2.7 3.7a4 4 0 0 0-5.7-.3l-3 3a4 4 0 0 0 5.7 5.7l1.7-1.7" />,
  close: <path d="M6 6l12 12M18 6L6 18" />,
  check: <path d="M5 12.5l4.5 4.5L19 7" />,
  open: <path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />,
  copy: <><rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15V6a2 2 0 0 1 2-2h8" /></>,
  trash: <path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3" />,
  chevron: <path d="M9 6l6 6-6 6" />,
};

function Icon({ name }) {
  return <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">{iconPaths[name]}</svg>;
}

function PlatformIcon({ platform }) {
  const src = platformIcons.get(platform);
  return (
    <span className="platform-icon" data-platform={platform} aria-hidden="true">
      {src ? <img src={src} alt="" draggable={false} /> : <Icon name="link" />}
    </span>
  );
}

function Thumbnail({ src, className, loading }) {
  const [landscape, setLandscape] = useState(false);

  return (
    <img className={className} src={src} alt="" loading={loading} draggable={false}
      data-landscape={landscape || undefined}
      onLoad={({ currentTarget }) => setLandscape(currentTarget.naturalWidth > currentTarget.naturalHeight)}
      onError={() => setLandscape(false)} />
  );
}

function PostTile({ item, onLongPress }) {
  const press = useRef(null);
  const lastPointerType = useRef('');
  const suppressClick = useRef(false);
  const pending = item.processing_status === 'pending';
  const title = item.title ?? (pending ? '取得中…' : `${item.platform}のリンク`);

  useEffect(() => () => {
    clearTimeout(press.current?.timer);
  }, []);

  function clearPress() {
    clearTimeout(press.current?.timer);
    press.current = null;
  }

  function start(event) {
    if (!event.isPrimary) return;
    lastPointerType.current = event.pointerType;
    if (event.button !== 0) return;
    clearPress();
    suppressClick.current = false;
    const gesture = {
      id: event.pointerId,
      type: event.pointerType,
      x: event.clientX,
      y: event.clientY,
      timer: setTimeout(() => {
        press.current = null;
        suppressClick.current = true;
        // Install the sheet's release listener before the browser can dispatch another gesture event.
        flushSync(() => onLongPress(item, { id: gesture.id, type: gesture.type }));
      }, LONG_PRESS_MS),
    };
    press.current = gesture;
  }

  function move(event) {
    const gesture = press.current;
    if (gesture?.id === event.pointerId && Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) > MOVE_TOLERANCE) {
      clearPress();
    }
  }

  function cancel(event) {
    if (press.current?.id === event.pointerId) clearPress();
  }

  return (
    <a className="tile" href={item.url} target="_blank" rel="noopener noreferrer" draggable={false}
      onPointerDown={start} onPointerMove={move} onPointerUp={cancel} onPointerCancel={cancel} onPointerLeave={cancel}
      onClick={(event) => {
        if (!suppressClick.current || (!event.detail && !event.nativeEvent.pointerType)) return;
        suppressClick.current = false;
        event.preventDefault();
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        const pointerType = lastPointerType.current || event.nativeEvent.pointerType;
        if (pointerType === 'touch' || pointerType === 'pen') return;
        clearPress();
        suppressClick.current = true;
        onLongPress(item);
      }}>
      {item.thumbnail ? <Thumbnail key={item.thumbnail} className="tile-image" src={item.thumbnail} loading="lazy" />
        : <span className="tile-placeholder">{item.platform}</span>}
      <span className="tile-badge" role="img" aria-label={item.platform}><PlatformIcon platform={item.platform} /></span>
      <span className="tile-caption"><span>{title}</span></span>
    </a>
  );
}

function localDayKey(date) {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

function groupPostsByDate(items) {
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  const todayKey = localDayKey(today);
  const yesterdayKey = localDayKey(yesterday);
  const groups = new Map();

  for (const item of items) {
    const date = new Date(item.created_at ?? NaN);
    const key = Number.isNaN(date.getTime()) ? null : localDayKey(date);
    if (!groups.has(key)) {
      let label = '日付不明';
      if (key === todayKey) label = '今日';
      else if (key === yesterdayKey) label = '昨日';
      else if (key !== null) {
        const format = date.getFullYear() === today.getFullYear() ? monthDayFormat : yearMonthDayFormat;
        label = format.format(date);
      }
      groups.set(key, { key, label, items: [] });
    }
    groups.get(key).items.push(item);
  }

  return [...groups.values()];
}

function PostGrid({ items, onLongPress }) {
  return (
    <ul className="tile-grid">
      {items.map((item) => <li key={item.id}><PostTile item={item} onLongPress={onLongPress} /></li>)}
    </ul>
  );
}

function useSheetDrag(onClose) {
  const [offset, setOffset] = useState(0);
  const [dragging, setDragging] = useState(false);
  const dragStart = useRef(null);

  const handle = (
    <div className="sheet-handle" aria-hidden="true"
      onPointerDown={(event) => {
        dragStart.current = event.clientY;
        setDragging(true);
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        if (dragStart.current !== null) setOffset(Math.max(0, event.clientY - dragStart.current));
      }}
      onPointerUp={(event) => {
        if (dragStart.current === null) return;
        const distance = event.clientY - dragStart.current;
        dragStart.current = null;
        setDragging(false);
        setOffset(0);
        if (distance > 90) onClose();
      }}
      onPointerCancel={() => {
        dragStart.current = null;
        setDragging(false);
        setOffset(0);
      }}>
      <span className="grabber" />
    </div>
  );
  return {
    handle,
    className: `sheet${dragging ? ' dragging' : ''}`,
    style: offset ? { transform: `translateY(${offset}px)` } : undefined,
  };
}

function DetailSheet({ item, openingPointer, onClose, onDelete }) {
  const { className, style, handle } = useSheetDrag(onClose);
  const [waitingForRelease, setWaitingForRelease] = useState(Boolean(openingPointer));
  const [selectionLocked, setSelectionLocked] = useState(Boolean(openingPointer));
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [copied, setCopied] = useState(false);
  const pointerStarted = useRef(false);
  const pending = item.processing_status === 'pending';
  const title = item.title ?? (pending ? '投稿情報を取得中…' : `${item.platform}のリンク`);

  useLayoutEffect(() => {
    if (!openingPointer) return undefined;
    window.getSelection()?.removeAllRanges();
    const listeners = new AbortController();
    const capture = { capture: true, signal: listeners.signal };
    const canVibrate = openingPointer.type === 'touch' && typeof navigator.vibrate === 'function';
    const vibrated = canVibrate && navigator.userActivation?.hasBeenActive !== false && navigator.vibrate(12);

    function unlock() {
      listeners.abort();
      setWaitingForRelease(false);
    }

    function finish(event) {
      if (event.pointerId !== openingPointer.id) return;
      // A first touch may grant the browser's vibration activation only on release.
      if (event.type === 'pointerup' && canVibrate && !vibrated) navigator.vibrate(12);
      unlock();
    }

    window.addEventListener('pointerup', finish, capture);
    window.addEventListener('pointercancel', finish, capture);
    window.addEventListener('blur', unlock, { signal: listeners.signal });
    return () => listeners.abort();
  }, [openingPointer]);

  useEffect(() => {
    const onKey = (event) => event.key === 'Escape' && onClose();
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    document.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = previous;
      document.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(item.url);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      window.prompt('リンクをコピーしてください', item.url);
    }
  }

  async function confirmDelete() {
    setBusy(true);
    setFailed(false);
    if (await onDelete(item)) onClose();
    else {
      setBusy(false);
      setFailed(true);
    }
  }

  return (
    <div className="sheet-backdrop" data-selection-locked={selectionLocked || undefined}
      onPointerDownCapture={(event) => {
        pointerStarted.current = !waitingForRelease;
        if (pointerStarted.current && event.target !== event.currentTarget) setSelectionLocked(false);
      }}
      onPointerCancelCapture={() => { pointerStarted.current = false; }}
      onContextMenuCapture={(event) => { if (waitingForRelease) event.preventDefault(); }}
      onClickCapture={(event) => {
        if (!waitingForRelease && !event.detail && !event.nativeEvent.pointerType) return;
        // A release may synthesize a click after the sheet has opened.
        if (waitingForRelease || !pointerStarted.current) {
          event.preventDefault();
          event.stopPropagation();
        }
        pointerStarted.current = false;
      }} onClick={onClose}>
      <section className={className} role="dialog" aria-modal="true" aria-label="投稿の詳細"
        inert={waitingForRelease} style={style} onClick={(event) => event.stopPropagation()}>
        {handle}
        <div className="sheet-body">
          <div className="sheet-summary">
            <div className="sheet-thumb">{item.thumbnail && <Thumbnail key={item.thumbnail} src={item.thumbnail} />}</div>
            <div className="sheet-text">
              <span className="platform">{item.platform}</span>
              <h2>{title}</h2>
              <time dateTime={item.created_at}>{dateFormat.format(new Date(item.created_at))}</time>
            </div>
          </div>
          {item.summary && <p className="sheet-description">{item.summary}</p>}
          {['unavailable', 'failed'].includes(item.processing_status) && !item.summary && (
            <p className="sheet-description">リンクを保存しました。プレビューは取得できませんでした。</p>
          )}

          {!confirming ? (
            <div className="action-group">
              <a className="action-row" href={item.url} target="_blank" rel="noopener noreferrer"><Icon name="open" />元の投稿を開く</a>
              <button type="button" className="action-row" onClick={copyLink}>
                <Icon name={copied ? 'check' : 'copy'} />{copied ? 'コピーしました' : 'リンクをコピー'}
              </button>
              <button type="button" className="action-row danger" onClick={() => setConfirming(true)}><Icon name="trash" />削除</button>
            </div>
          ) : (
            <div className="action-group">
              <p className="confirm-text">リンク帳から削除します。元の投稿は消えません。</p>
              <button type="button" className="action-row danger center" onClick={confirmDelete} disabled={busy}>
                {busy ? '削除中…' : '削除する'}
              </button>
              <button type="button" className="action-row center" onClick={() => setConfirming(false)} disabled={busy}>キャンセル</button>
            </div>
          )}
          {failed && <p className="sheet-error" role="status">削除できませんでした。時間をおいてもう一度お試しください。</p>}
          <VideoAnalysis item={item} />
        </div>
      </section>
    </div>
  );
}

// What the analyzer found (from the video, or from the images of a post without one): the topic groups (as in the filter), the detailed categories and the summary.
function VideoAnalysis({ item }) {
  const groups = item.topic_groups ?? [];
  const categories = item.topics ?? [];
  if (!item.video_summary && !groups.length) return null;
  return (
    <details className="analysis">
      <summary className="analysis-toggle">
        <span>{item.analysis_kind === 'images' ? '画像の内容' : '動画の内容'}</span><Icon name="chevron" />
      </summary>
      <div className="analysis-body">
        {groups.length > 0 && (
          <section>
            <h3>トピック</h3>
            <div className="analysis-topics">
              {groups.map((group) => <span key={group} className="topic-chip">{group}</span>)}
            </div>
            {categories.length > 0 && <p className="analysis-categories">{categories.join(' · ')}</p>}
          </section>
        )}
        {item.video_summary && (
          <section>
            <h3>サマリー</h3>
            <p className="analysis-summary">{item.video_summary}</p>
          </section>
        )}
      </div>
    </details>
  );
}

function FilterSheet({ filters, query, token, platforms, topics, onClose, onApply }) {
  const dialogRef = useRef(null);
  const { className, style, handle } = useSheetDrag(dismiss);
  const [draft, setDraft] = useState(() => ({ platform: filters.platform, topic: filters.topic }));
  const [preview, setPreview] = useState(null);
  const total = preview?.draft === draft && preview.query === query ? preview.total : null;

  useEffect(() => {
    const dialog = dialogRef.current;
    const previous = document.body.style.overflow;
    dialog.showModal();
    // The browser may focus the close button automatically when the sheet opens.
    if (dialog.contains(document.activeElement)) document.activeElement.blur();
    document.body.style.overflow = 'hidden';
    return () => {
      dialog.close();
      document.body.style.overflow = previous;
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const data = await requestItems({ token, filters: { q: query, ...draft }, count: true, signal: controller.signal });
        if (!controller.signal.aborted && Number.isInteger(data?.total)) setPreview({ draft, query, total: data.total });
      } catch {
        // A count preview is optional. The user can still apply the filters.
      }
    }, 200);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [draft, query, token]);

  const groups = [
    { key: 'platform', label: 'アプリ', options: platforms, empty: '投稿を保存すると、ここにアプリが表示されます。' },
    // Topic groups (the backend maps each post's detailed categories to these).
    { key: 'topic', label: 'トピック', options: topics, empty: '動画の解析が終わると、ここにトピックが表示されます。' },
  ];

  function dismiss() {
    dialogRef.current.close();
    onClose();
  }

  function toggle(group, option) {
    setDraft((previous) => {
      const values = previous[group];
      return { ...previous, [group]: values.includes(option) ? values.filter((value) => value !== option) : [...values, option] };
    });
  }

  return (
    <dialog ref={dialogRef} className={`${className} filter-sheet`} style={style} aria-labelledby="filter-title"
      onCancel={(event) => { event.preventDefault(); dismiss(); }}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        const { left, top, right, bottom } = event.currentTarget.getBoundingClientRect();
        if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) dismiss();
      }}>
      {handle}
      <header className="filter-header">
        <h2 id="filter-title">フィルター</h2>
        <button type="button" className="round-button" aria-label="フィルターを閉じる" onClick={dismiss}>
          <span className="round-icon"><Icon name="close" /></span>
        </button>
      </header>
      <div className="sheet-body filter-body">
        {groups.map(({ key, label, options, empty }) => {
          const values = [...new Set([...options, ...filters[key], ...draft[key]])];
          return (
            <fieldset key={key} className="filter-group">
              <legend>{label}</legend>
              {values.length ? (
                <div className="filter-options">
                  {values.map((option) => (
                    <button key={option} type="button" className="filter-option" aria-pressed={draft[key].includes(option)}
                      onClick={() => toggle(key, option)}>
                      {key === 'platform' && <PlatformIcon platform={option} />}
                      <span>{option}</span><Icon name="check" />
                    </button>
                  ))}
                </div>
              ) : <p className="filter-empty">{empty}</p>}
            </fieldset>
          );
        })}
      </div>
      <footer className="filter-footer">
        <button type="button" className="text-button" onClick={() => setDraft(emptySelection)}
          disabled={!draft.platform.length && !draft.topic.length}>リセット</button>
        <button type="button" className="primary" onClick={() => { dismiss(); onApply(draft); }}>
          {total === null ? '表示する' : `${total}件を表示`}
        </button>
      </footer>
    </dialog>
  );
}

function App() {
  const [token, setToken] = useState(() => localStorage.getItem(tokenKey) ?? '');
  const [mode, setMode] = useState('checking');
  const [mock, setMock] = useState(false);
  const [items, setItems] = useState([]);
  const [platforms, setPlatforms] = useState([]);
  const [topics, setTopics] = useState([]);
  const [nextOffset, setNextOffset] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [searching, setSearching] = useState(false);
  // The words being typed (query) are kept apart from the words last searched (searchKey = filters.q):
  // the search runs once the typing pauses for SEARCH_PAUSE_MS, not on every keystroke.
  const [query, setQuery] = useState('');
  const [composing, setComposing] = useState(false); // Japanese input not yet confirmed
  const [filters, setFilters] = useState(emptyFilters);
  const [filterOpen, setFilterOpen] = useState(false);
  const [selection, setSelection] = useState(null);
  const activeRequest = useRef(null);
  const expanded = useRef(false);
  const tokenInput = useRef(null);
  const searchInput = useRef(null);
  const typedKey = query.trim();
  const searchKey = filters.q;

  const load = useCallback(async (accessToken, selection, { offset = 0, background = false, refresh = false } = {}) => {
    if (background && activeRequest.current) return;
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    if (!background) {
      setLoading(true);
      setRefreshing(refresh);
      setError('');
    }

    try {
      const data = await requestItems({ token: accessToken, filters: selection, offset, signal: controller.signal });
      if (controller.signal.aborted) return;
      if (!data) {
        localStorage.removeItem(tokenKey);
        setToken('');
        setItems([]);
        setNextOffset(null);
        setFilterOpen(false);
        setMode('locked');
        if (accessToken) setError('アクセストークンを確認してください。');
        return;
      }
      setMode('ready');
      setMock(data.mock);
      setNextOffset(data.nextOffset);
      setPlatforms(data.platforms);
      setTopics(data.topics);
      expanded.current = offset > 0;
      setItems((previous) => {
        if (!offset) return data.items;
        const seen = new Set(previous.map((item) => item.id));
        return [...previous, ...data.items.filter((item) => !seen.has(item.id))];
      });
      setError('');
    } catch (failure) {
      if (controller.signal.aborted || background) return;
      setError(failure.message);
      setMode((previous) => previous === 'checking' ? 'unavailable' : previous);
    } finally {
      if (activeRequest.current === controller) {
        activeRequest.current = null;
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    load(localStorage.getItem(tokenKey) ?? '', emptyFilters);
    return () => activeRequest.current?.abort();
  }, [load]);

  useEffect(() => {
    if (mode !== 'ready') return;
    function refresh() {
      if (!document.hidden && !expanded.current) load(token, filters, { background: true });
    }
    const timer = mock || items.some((item) => item.processing_status === 'pending')
      ? window.setInterval(refresh, 4000) : undefined;
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [load, mode, token, filters, items, mock]);

  const applyFilters = useCallback((next) => {
    setFilters(next);
    setItems([]);
    setNextOffset(null);
    load(token, next);
  }, [load, token]);

  useEffect(() => {
    if (mode !== 'ready' || composing || typedKey === searchKey) return undefined;
    const timer = setTimeout(() => applyFilters({ ...filters, q: typedKey }), SEARCH_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [applyFilters, filters, mode, composing, typedKey, searchKey]);

  function unlock(event) {
    event.preventDefault();
    const entered = tokenInput.current.value.trim();
    if (!entered) return;
    localStorage.setItem(tokenKey, entered);
    tokenInput.current.value = '';
    setToken(entered);
    load(entered, filters);
  }

  function clearSearch() {
    setQuery('');
    if (searchKey) applyFilters({ ...filters, q: '' });
  }

  function refresh() {
    const next = typedKey === searchKey ? filters : { ...filters, q: typedKey };
    if (next !== filters) {
      setFilters(next);
      setItems([]);
      setNextOffset(null);
    }
    load(token, next, { refresh: true });
  }

  async function removeItem(item) {
    try {
      const response = await fetch(`/api/items/${encodeURIComponent(item.id)}`, {
        method: 'DELETE',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!response.ok && response.status !== 404) return false;
      setItems((previous) => previous.filter((entry) => entry.id !== item.id));
      return true;
    } catch {
      return false;
    }
  }

  function openDetail(item, openingPointer) {
    setSelection({ id: item.id, openingPointer });
  }

  const closeSheet = useCallback(() => setSelection(null), []);
  const selected = items.find((item) => item.id === selection?.id);
  const ready = mode === 'ready';
  const filterCount = filters.platform.length + filters.topic.length;
  const filtered = Boolean(filters.q || filterCount);

  return (
    <div className="app">
      <header className="top-bar" inert={Boolean(selected)}>
        <div className="title-row">
          <h1>リンク帳</h1>
          {ready && (
            <div className="bar-actions">
              <button type="button" className="round-button" aria-label="検索" aria-expanded={searching}
                aria-controls={searching ? 'post-search' : undefined} onClick={() => {
                  if (searching) searchInput.current?.focus();
                  else setSearching(true);
                }}>
                <span className={`round-icon${searching ? ' active' : ''}`}><Icon name="search" /></span>
              </button>
              <button type="button" className="round-button refresh-button" aria-label={refreshing ? '更新中' : '更新'}
                aria-busy={refreshing} disabled={refreshing} onClick={refresh}>
                <span className="round-icon"><Icon name="refresh" /></span>
              </button>
              <button type="button" className="round-button filter-button" aria-haspopup="dialog"
                aria-expanded={filterOpen} aria-label={filterCount ? `フィルター（${filterCount}個の条件を適用中）` : 'フィルター'}
                onClick={(event) => {
                  searchInput.current?.blur();
                  event.currentTarget.blur();
                  setFilterOpen(true);
                }}>
                <span className={`round-icon${filterCount ? ' active' : ''}`}><Icon name="filter" /></span>
                {filterCount > 0 && <span className="filter-count" aria-hidden="true">{filterCount}</span>}
              </button>
            </div>
          )}
        </div>
        {ready && searching && (
          <form id="post-search" className="search-form" role="search" onSubmit={(event) => {
            event.preventDefault();
            searchInput.current?.blur();
            if (typedKey !== searchKey) applyFilters({ ...filters, q: typedKey });
          }}>
            <div className="search-field">
              <Icon name="search" />
              <input ref={searchInput} type="text" inputMode="search" enterKeyHint="search" autoFocus autoCapitalize="none" autoCorrect="off"
                aria-label="投稿を検索" maxLength={200} value={query} onChange={(event) => setQuery(event.target.value)}
                onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
                placeholder={mock ? '例：蛇口の水を飲もうとする猫' : '検索'} />
              {query && (
                <button type="button" className="clear-button" aria-label="検索語を消す" onClick={() => {
                  clearSearch();
                  searchInput.current?.focus();
                }}><Icon name="close" /></button>
              )}
            </div>
            <button type="button" className="text-button" onClick={() => setSearching(false)}>閉じる</button>
          </form>
        )}
      </header>

      <main className="page" inert={Boolean(selected)}>
        {mode === 'checking' && <p className="empty" role="status">読み込み中…</p>}
        {mode === 'unavailable' && (
          <section className="panel">
            <p role="status">{error}</p>
            <button type="button" className="secondary" style={{ marginTop: 12 }} onClick={() => load(token, filters)} disabled={loading}>再試行</button>
          </section>
        )}
        {mode === 'locked' && (
          <section className="panel">
            <h2>リンク帳を開く</h2>
            <form onSubmit={unlock}>
              <label htmlFor="token">アクセストークン</label>
              <div className="form-row">
                <input id="token" ref={tokenInput} type="password" autoCapitalize="none" required />
                <button type="submit" className="primary" disabled={loading}>開く</button>
              </div>
              {error && <p className="message" role="status">{error}</p>}
            </form>
          </section>
        )}
        {ready && (
          <section aria-label={filtered ? '検索結果' : '保存した投稿'} aria-busy={loading}>
            {(filterCount > 0 || (!searching && searchKey)) && (
              <div className="chips">
                {!searching && searchKey && (
                  <button type="button" className="chip" aria-label={`検索語「${searchKey}」を解除`} onClick={clearSearch}>
                    <Icon name="search" /><span>{searchKey}</span><Icon name="close" />
                  </button>
                )}
                {['platform', 'topic'].flatMap((group) => filters[group].map((option) => (
                  <button key={`${group}:${option}`} type="button" className="chip" aria-label={`${option}の条件を解除`} onClick={() => {
                    applyFilters({ ...filters, q: typedKey, [group]: filters[group].filter((value) => value !== option) });
                  }}>
                    {group === 'platform' && <PlatformIcon platform={option} />}
                    <span>{option}</span><Icon name="close" />
                  </button>
                )))}
              </div>
            )}
            {mock && <p className="mock-note">テスト用の解析です。長押しで詳細、タップで元の投稿を開きます。</p>}
            {error && <p className="message" role="status">{error}</p>}
            {items.length > 0 && (filters.q ? (
              <PostGrid items={items} onLongPress={openDetail} />
            ) : (
              <div className="post-groups">
                {groupPostsByDate(items).map(({ key, label, items: posts }) => (
                  <section key={key ?? 'undated'}>
                    <h2 className="post-date">{key ? <time dateTime={key}>{label}</time> : label}</h2>
                    <PostGrid items={posts} onLongPress={openDetail} />
                  </section>
                ))}
              </div>
            ))}
            {!items.length && !error && (
              <div className="empty" role="status">
                {loading ? '読み込み中…' : filtered ? '条件に合う投稿がありません。' : 'SNSの共有メニューから投稿を保存すると、ここに表示されます。'}
              </div>
            )}
            {nextOffset !== null && (
              <button type="button" className="secondary more" onClick={() => load(token, filters, { offset: nextOffset })} disabled={loading}>さらに表示</button>
            )}
          </section>
        )}
      </main>

      {filterOpen && ready && (
        <FilterSheet filters={filters} query={typedKey} token={token} platforms={platforms} topics={topics}
          onClose={() => setFilterOpen(false)} onApply={(selection) => {
            const changed = ['platform', 'topic'].some((group) => selection[group].length !== filters[group].length
              || selection[group].some((value) => !filters[group].includes(value)));
            if (typedKey !== searchKey || changed) applyFilters({ q: typedKey, ...selection });
          }} />
      )}
      {selected && <DetailSheet key={selected.id} item={selected} openingPointer={selection.openingPointer} onClose={closeSheet} onDelete={removeItem} />}
    </div>
  );
}

createRoot(document.getElementById('root')).render(<App />);
