import { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';

const tokenKey = 'sns-link-book-token';
const dateFormat = new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium', timeStyle: 'short' });
const emptyFilters = { q: '', platform: '', topic: '' };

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

function PostCard({ item, onDelete, deleting }) {
  const pending = item.processing_status === 'pending';
  const title = item.title ?? (pending ? '投稿情報を取得中…' : `${item.platform}のリンク`);
  return (
    <li>
      <a className="post-card" href={item.url} target="_blank" rel="noopener noreferrer">
        <div className="thumbnail">
          {item.thumbnail && <img src={item.thumbnail} alt="" loading="lazy" />}
          {!item.thumbnail && <span>{item.platform}</span>}
        </div>
        <div className="card-content">
          <div className="tags">
            <span className="platform">{item.platform}</span>
            {item.topic && <span className="topic">{item.topic}</span>}
          </div>
          <h3>{title}</h3>
          {item.summary && <p className="summary">{item.summary}</p>}
          {['unavailable', 'failed'].includes(item.processing_status) && <p className="summary">リンクを保存しました。プレビューは取得できませんでした。</p>}
          <time dateTime={item.created_at}>{dateFormat.format(new Date(item.created_at))}</time>
        </div>
      </a>
      <button type="button" className="delete-button" onClick={() => onDelete(item)} disabled={deleting}
        aria-label="この投稿を削除">{deleting ? '削除中…' : '削除'}</button>
    </li>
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
  const [searchText, setSearchText] = useState('');
  const [filters, setFilters] = useState(emptyFilters);
  const [deletingId, setDeletingId] = useState(null);
  const activeRequest = useRef(null);
  const expanded = useRef(false);
  const tokenInput = useRef(null);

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

  function unlock(event) {
    event.preventDefault();
    const entered = tokenInput.current.value.trim();
    if (!entered) return;
    localStorage.setItem(tokenKey, entered);
    tokenInput.current.value = '';
    setToken(entered);
    load(entered, filters);
  }

  async function removeItem(item) {
    if (!window.confirm('この投稿をリンク帳から削除しますか？（元の投稿は消えません）')) return;
    setDeletingId(item.id);
    setError('');
    try {
      const response = await fetch(`/api/items/${encodeURIComponent(item.id)}`, {
        method: 'DELETE',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!response.ok && response.status !== 404) throw new Error();
      setItems((previous) => previous.filter((entry) => entry.id !== item.id));
    } catch {
      setError('削除できませんでした。時間をおいてもう一度お試しください。');
    } finally {
      setDeletingId(null);
    }
  }

  function applyFilters(next) {
    setFilters(next);
    setItems([]);
    setNextOffset(null);
    load(token, next);
  }

  const filtered = Boolean(filters.q || filters.platform || filters.topic);
  return (
    <main className="page">
      <header className="page-header">
        <div className="brand-mark" aria-hidden="true" />
        <h1>SNSリンク帳</h1>
        {mock && mode === 'ready' && <span className="demo-tag">モック解析</span>}
      </header>

      {mode === 'checking' && <p role="status">読み込み中…</p>}
      {mode === 'unavailable' && (
        <section className="panel">
          <p role="status">{error}</p>
          <button className="secondary" onClick={() => load(token, filters)} disabled={loading}>再試行</button>
        </section>
      )}
      {mode === 'locked' && (
        <section className="panel">
          <h2>リンク帳を開く</h2>
          <form onSubmit={unlock}>
            <label htmlFor="token">アクセストークン</label>
            <div className="form-row">
              <input id="token" ref={tokenInput} type="password" autoCapitalize="none" required />
              <button type="submit" disabled={loading}>開く</button>
            </div>
            {error && <p className="message" role="status">{error}</p>}
          </form>
        </section>
      )}
      {mode === 'ready' && (
        <>
          <section className="panel search-panel" aria-labelledby="search-heading">
            <h2 id="search-heading">保存した投稿を探す</h2>
            <form onSubmit={(event) => {
              event.preventDefault();
              applyFilters({ ...filters, q: searchText.trim() });
            }} role="search">
              <label className="visually-hidden" htmlFor="post-search">投稿を検索</label>
              <div className="form-row">
                <input id="post-search" type="search" placeholder={mock ? '例：蛇口の水を飲もうとする猫' : 'タイトルや説明文で検索'}
                  maxLength={200} value={searchText} onChange={(event) => setSearchText(event.target.value)} />
                <button type="submit">検索</button>
              </div>
            </form>
            <div className="filters">
              <label>アプリ
                <select value={filters.platform} onChange={(event) => applyFilters({ ...filters, platform: event.target.value })}>
                  <option value="">すべて</option>
                  {platforms.map((platform) => <option key={platform}>{platform}</option>)}
                </select>
              </label>
              {mock && <label>トピック
                <select value={filters.topic} onChange={(event) => applyFilters({ ...filters, topic: event.target.value })}>
                  <option value="">すべて</option>
                  {topics.map((topic) => <option key={topic}>{topic}</option>)}
                </select>
              </label>}
              {filtered && (
                <button type="button" className="secondary" onClick={() => {
                  setSearchText('');
                  applyFilters(emptyFilters);
                }}>クリア</button>
              )}
            </div>
          </section>

          <section className="saved-section" aria-labelledby="list-title" aria-busy={loading}>
            <div className="section-header">
              <h2 id="list-title">{filtered ? '検索結果' : '最近保存した投稿'}</h2>
              <button type="button" className="secondary" onClick={() => load(token, filters)} disabled={loading}>更新</button>
            </div>
            {mock && <p className="mock-note">画像・タイトル・トピックはテスト用です。カードをタップすると共有した元の投稿が開きます。</p>}
            {error && <p className="message" role="status">{error}</p>}
            {items.length > 0 && <ul className="post-list">{items.map((item) => <PostCard key={item.id} item={item} onDelete={removeItem} deleting={deletingId === item.id} />)}</ul>}
            {!items.length && !error && (
              <div className="empty" role="status">
                {loading ? '読み込み中…' : filtered ? '条件に合う投稿がありません。' : 'SNSの共有メニューから投稿を保存すると、ここに表示されます。'}
              </div>
            )}
            {nextOffset !== null && (
              <button type="button" className="secondary more" onClick={() => load(token, filters, { offset: nextOffset })} disabled={loading}>さらに表示</button>
            )}
          </section>
        </>
      )}
    </main>
  );
}

createRoot(document.getElementById('root')).render(<App />);
