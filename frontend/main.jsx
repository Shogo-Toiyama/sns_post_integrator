import { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';

const tokenKey = 'sns-link-book-token';
const dateFormat = new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium', timeStyle: 'short' });
const emptyFilters = { q: '', platform: '', topic: '' };
const LONG_PRESS_MS = 450;
const MOVE_TOLERANCE = 10;

async function requestItems({ token, filters, offset, signal }) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const params = new URLSearchParams({ ...filters, offset });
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
  more: <><circle cx="12" cy="12" r="9" /><path d="M8 12h.01M12 12h.01M16 12h.01" strokeWidth="2.6" /></>,
  close: <path d="M6 6l12 12M18 6L6 18" />,
  check: <path d="M5 12.5l4.5 4.5L19 7" />,
  open: <path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />,
  copy: <><rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15V6a2 2 0 0 1 2-2h8" /></>,
  trash: <path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3" />,
};

function Icon({ name }) {
  return <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">{iconPaths[name]}</svg>;
}

function PostTile({ item, onLongPress }) {
  const press = useRef(null);
  const suppressClick = useRef(false);
  const pending = item.processing_status === 'pending';
  const title = item.title ?? (pending ? '取得中…' : `${item.platform}のリンク`);

  const cancel = useCallback(() => {
    if (!press.current) return;
    clearTimeout(press.current.timer);
    press.current = null;
  }, []);
  useEffect(() => cancel, [cancel]);

  function start(event) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    cancel();
    suppressClick.current = false;
    press.current = {
      x: event.clientX,
      y: event.clientY,
      timer: setTimeout(() => {
        press.current = null;
        suppressClick.current = true;
        onLongPress(item);
      }, LONG_PRESS_MS),
    };
  }

  function move(event) {
    if (press.current && Math.hypot(event.clientX - press.current.x, event.clientY - press.current.y) > MOVE_TOLERANCE) cancel();
  }

  return (
    <a className="tile" href={item.url} target="_blank" rel="noopener noreferrer" draggable={false}
      onPointerDown={start} onPointerMove={move} onPointerUp={cancel} onPointerCancel={cancel} onPointerLeave={cancel}
      onClick={(event) => {
        if (!suppressClick.current) return;
        suppressClick.current = false;
        event.preventDefault();
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        cancel();
        suppressClick.current = true;
        onLongPress(item);
      }}>
      {item.thumbnail ? <img src={item.thumbnail} alt="" loading="lazy" draggable={false} />
        : <span className="tile-placeholder">{item.platform}</span>}
      <span className="tile-badge">{item.platform}</span>
      <span className="tile-caption"><span>{title}</span></span>
    </a>
  );
}

function DetailSheet({ item, onClose, onDelete }) {
  const [offset, setOffset] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [copied, setCopied] = useState(false);
  const dragStart = useRef(null);
  const openedAt = useRef(Date.now());
  const pending = item.processing_status === 'pending';
  const title = item.title ?? (pending ? '投稿情報を取得中…' : `${item.platform}のリンク`);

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
    <div className="sheet-backdrop" onClick={() => {
      // Ignore the click that follows the finger lifting after the long press.
      if (Date.now() - openedAt.current > 400) onClose();
    }}>
      <section className={`sheet${dragging ? ' dragging' : ''}`} role="dialog" aria-modal="true" aria-label="投稿の詳細"
        style={offset ? { transform: `translateY(${offset}px)` } : undefined} onClick={(event) => event.stopPropagation()}>
        <div className="sheet-handle"
          onPointerDown={(event) => {
            dragStart.current = event.clientY;
            setDragging(true);
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={(event) => {
            if (dragStart.current !== null) setOffset(Math.max(0, event.clientY - dragStart.current));
          }}
          onPointerUp={() => {
            dragStart.current = null;
            setDragging(false);
            if (offset > 90) onClose();
            else setOffset(0);
          }}
          onPointerCancel={() => {
            dragStart.current = null;
            setDragging(false);
            setOffset(0);
          }}>
          <span className="grabber" />
        </div>
        <div className="sheet-body">
          <div className="sheet-summary">
            <div className="sheet-thumb">{item.thumbnail && <img src={item.thumbnail} alt="" />}</div>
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
        </div>
      </section>
    </div>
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
  const [searching, setSearching] = useState(false);
  const [searchText, setSearchText] = useState('');
  const [filters, setFilters] = useState(emptyFilters);
  const [menuOpen, setMenuOpen] = useState(false);
  const [selectedId, setSelectedId] = useState(null);
  const activeRequest = useRef(null);
  const expanded = useRef(false);
  const tokenInput = useRef(null);
  const filtersRef = useRef(filters);
  filtersRef.current = filters;

  const load = useCallback(async (accessToken, selection, { offset = 0, background = false } = {}) => {
    if (background && activeRequest.current) return;
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    if (!background) {
      setLoading(true);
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

  function applyFilters(next) {
    setFilters(next);
    setItems([]);
    setNextOffset(null);
    load(token, next);
  }

  // Search as you type, like the system search field.
  useEffect(() => {
    if (!searching) return undefined;
    const q = searchText.trim();
    if (q === filtersRef.current.q) return undefined;
    const timer = setTimeout(() => applyFilters({ ...filtersRef.current, q }), 350);
    return () => clearTimeout(timer);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchText, searching]);

  function unlock(event) {
    event.preventDefault();
    const entered = tokenInput.current.value.trim();
    if (!entered) return;
    localStorage.setItem(tokenKey, entered);
    tokenInput.current.value = '';
    setToken(entered);
    load(entered, filters);
  }

  function cancelSearch() {
    setSearching(false);
    setSearchText('');
    if (filters.q) applyFilters({ ...filters, q: '' });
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

  const closeSheet = useCallback(() => setSelectedId(null), []);
  const selected = items.find((item) => item.id === selectedId);
  const ready = mode === 'ready';
  const filtered = Boolean(filters.q || filters.platform || filters.topic);

  return (
    <div className="app">
      <header className="top-bar">
        {ready && searching ? (
          <form className="search-form" role="search" onSubmit={(event) => {
            event.preventDefault();
            document.activeElement?.blur();
            applyFilters({ ...filters, q: searchText.trim() });
          }}>
            <div className="search-field">
              <Icon name="search" />
              <input type="text" inputMode="search" enterKeyHint="search" autoFocus autoCapitalize="none" autoCorrect="off"
                aria-label="投稿を検索" maxLength={200} value={searchText} onChange={(event) => setSearchText(event.target.value)}
                placeholder={mock ? '例：蛇口の水を飲もうとする猫' : '検索'} />
              {searchText && (
                <button type="button" className="clear-button" aria-label="入力を消す" onClick={() => setSearchText('')}><Icon name="close" /></button>
              )}
            </div>
            <button type="button" className="text-button" onClick={cancelSearch}>キャンセル</button>
          </form>
        ) : (
          <>
            <h1>リンク帳</h1>
            {ready && (
              <div className="bar-actions">
                <button type="button" className="round-button" aria-label="メニュー" aria-haspopup="menu" aria-expanded={menuOpen}
                  onClick={() => setMenuOpen((open) => !open)}><span className="round-icon"><Icon name="more" /></span></button>
                <button type="button" className="round-button" aria-label="検索" onClick={() => setSearching(true)}>
                  <span className="round-icon"><Icon name="search" /></span>
                </button>
              </div>
            )}
          </>
        )}
      </header>

      {menuOpen && ready && (
        <>
          <div className="menu-scrim" onClick={() => setMenuOpen(false)} />
          <div className="menu" role="menu">
            <button type="button" role="menuitem" disabled={loading} onClick={() => {
              setMenuOpen(false);
              load(token, filters);
            }}>更新</button>
            <hr />
            <p className="menu-label">アプリ</p>
            {['', ...platforms].map((platform) => (
              <button key={platform || 'all'} type="button" role="menuitemradio" aria-checked={filters.platform === platform}
                onClick={() => {
                  setMenuOpen(false);
                  applyFilters({ ...filters, platform });
                }}>
                {platform || 'すべて'}{filters.platform === platform && <Icon name="check" />}
              </button>
            ))}
            {mock && (
              <>
                <hr />
                <p className="menu-label">トピック</p>
                {['', ...topics].map((topic) => (
                  <button key={topic || 'all'} type="button" role="menuitemradio" aria-checked={filters.topic === topic}
                    onClick={() => {
                      setMenuOpen(false);
                      applyFilters({ ...filters, topic });
                    }}>
                    {topic || 'すべて'}{filters.topic === topic && <Icon name="check" />}
                  </button>
                ))}
              </>
            )}
          </div>
        </>
      )}

      <main className="page">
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
          <section aria-labelledby="list-title" aria-busy={loading}>
            <h2 id="list-title" className="visually-hidden">{filtered ? '検索結果' : '保存した投稿'}</h2>
            {(filters.platform || filters.topic) && (
              <div className="chips">
                {filters.platform && (
                  <button type="button" className="chip" onClick={() => applyFilters({ ...filters, platform: '' })}>
                    {filters.platform}<Icon name="close" />
                  </button>
                )}
                {filters.topic && (
                  <button type="button" className="chip" onClick={() => applyFilters({ ...filters, topic: '' })}>
                    {filters.topic}<Icon name="close" />
                  </button>
                )}
              </div>
            )}
            {mock && <p className="mock-note">テスト用の解析です。長押しで詳細、タップで元の投稿を開きます。</p>}
            {error && <p className="message" role="status">{error}</p>}
            {items.length > 0 && (
              <ul className="tile-grid">
                {items.map((item) => <li key={item.id}><PostTile item={item} onLongPress={(chosen) => setSelectedId(chosen.id)} /></li>)}
              </ul>
            )}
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

      {selected && <DetailSheet key={selected.id} item={selected} onClose={closeSheet} onDelete={removeItem} />}
    </div>
  );
}

createRoot(document.getElementById('root')).render(<App />);
