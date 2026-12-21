import {
  BACKEND_REQUEST_TIMEOUT_MS,
  BUILTIN_GENRES,
  DEFAULT_VISIBLE_GENRES,
  elements,
  state,
} from '../../shared/context.js';
import {
  clearChildren,
  createElement,
  createEmptyState,
  sanitizeHttpUrl,
  createTextBlock,
} from '../../shared/dom.js';
import {
  getOptimizedSpotifyImageUrls,
  getSpotifyTrackId,
  hashString,
  makeTrackKey,
  slugify,
} from '../../shared/utils.js?v=20260716-1';
import { collectRepresentativeArtists } from './artists.js?v=20261221-6';

function createHomePage({ likeTrack, renderGenreMap, renderMapSelection, setActiveNav, showView }) {
  const GENRE_CATALOG_VERSION = '20261221-7';
  const GENRE_DETAIL_RETRY_MS = 60_000;
  const COVER_IMAGE_RETRY_DELAY_MS = 750;
  const genreDetailRequests = new Map();
  const spotifyOembedCoverRequests = new Map();
  let browseScope = 'all';
  let artistCatalogue;
  let artistCatalogueRequest;

  async function loadGenres() {
    let bootstrapGenres;
    try {
      bootstrapGenres = await fetchLocalGenres();
    } catch {
      bootstrapGenres = BUILTIN_GENRES;
    }
    commitGenreCatalog(bootstrapGenres, { usingBackendGenres: false });

    void refreshGenresFromBackend();
    return bootstrapGenres;
  }

  async function fetchLocalGenres() {
    const [baseGenres, expandedGenres] = await Promise.all([
      fetchGenreFile('/data/genres.json'),
      fetchGenreFile('/data/genre-expansion.json').catch(() => []),
    ]);
    return cloneGenres(attachParentGenres([...baseGenres, ...expandedGenres]));
  }

  async function fetchGenreFile(path) {
    const response = await fetch(`${path}?v=${GENRE_CATALOG_VERSION}`, {
      cache: 'force-cache',
    });
    if (!response.ok) {
      throw new Error(`${path} unavailable`);
    }
    const data = await response.json();
    return data.genres ?? [];
  }

  function attachParentGenres(genres) {
    const byId = new Map(genres.map(genre => [genre.id, genre]));
    genres.forEach(genre => {
      const parent = byId.get(genre.parent);
      if (!parent) {
        return;
      }
      parent.subgenres = [...new Set([...(parent.subgenres ?? []), genre.id])];
    });
    return genres;
  }

  function cloneGenres(genres) {
    return genres.map(genre => ({
      ...genre,
      subgenres: [...(genre.subgenres ?? [])],
      similar: [...(genre.similar ?? [])],
      fusion: [...(genre.fusion ?? [])],
      aliases: [...(genre.aliases ?? [])],
      spotifySeedGenres: [...(genre.spotifySeedGenres ?? [])],
      spotifySearchTerms: [...(genre.spotifySearchTerms ?? [])],
      relatedNames: [...(genre.relatedNames ?? [])],
      tracks: (genre.tracks ?? []).map(track => ({
        ...track,
        albumImages: [...(track.albumImages ?? [])],
      })),
    }));
  }

  function commitGenreCatalog(genres, options = {}) {
    const { usingBackendGenres = false } = options;
    const existingGenres = new Map(state.genres.map(genre => [genre.id, genre]));
    let nextGenres = cloneGenres(genres);

    if (usingBackendGenres) {
      nextGenres.forEach(genre => {
        const existing = existingGenres.get(genre.id);
        if (existing) {
          genre.koreanName = genre.koreanName || existing.koreanName;
          genre.tracks = mergeTrackDetails(existing.tracks, genre.tracks);
        }
      });

      const incomingIds = new Set(nextGenres.map(genre => genre.id));
      const localOnlyGenres = [...existingGenres.values()]
        .filter(genre => !incomingIds.has(genre.id))
        .map(genre => ({ ...genre, spotifyBacked: true }));
      nextGenres = attachParentGenres([...nextGenres, ...cloneGenres(localOnlyGenres)]);
    }

    state.genres = nextGenres;
    state.usingBackendGenres = usingBackendGenres;
    applySearch(state.searchQuery);
  }

  async function refreshGenresFromBackend() {
    try {
      const backendGenres = await fetchBackendGenres();
      commitGenreCatalog(backendGenres, { usingBackendGenres: true });

      if (state.currentGenreId) {
        void showGenre(state.currentGenreId);
      }
    } catch {
      // Keep the local catalogue available when the backend cannot respond.
    }
  }

  async function fetchBackendGenres() {
    const response = await fetchWithTimeout(
      `${window.APP_CONFIG.backendBaseUrl}/api/genres`,
      BACKEND_REQUEST_TIMEOUT_MS,
    );

    if (!response.ok) {
      throw new Error('backend unavailable');
    }

    const data = await response.json();
    return data.genres ?? [];
  }

  async function fetchGenreDetails(genreId) {
    const response = await fetchWithTimeout(
      `${window.APP_CONFIG.backendBaseUrl}/api/genre-details?genre=${encodeURIComponent(genreId)}`,
      BACKEND_REQUEST_TIMEOUT_MS,
    );

    if (!response.ok) {
      throw new Error('genre details unavailable');
    }

    const data = await response.json();
    return data.genre;
  }

  function requestGenreDetails(genreId) {
    const existingRequest = genreDetailRequests.get(genreId);

    if (existingRequest) {
      return existingRequest;
    }

    const request = fetchGenreDetails(genreId).finally(() => {
      if (genreDetailRequests.get(genreId) === request) {
        genreDetailRequests.delete(genreId);
      }
    });
    genreDetailRequests.set(genreId, request);
    return request;
  }

  function applySearch(query) {
    state.searchQuery = query;
    const keyword = buildSearchToken(query);

    if (!keyword.normalized) {
      state.filteredGenres = [...state.genres];
    } else {
      state.filteredGenres = state.genres
        .map((genre, index) => ({
          genre,
          index,
          score: getGenreSearchScore(genre, keyword),
        }))
        .filter(item => item.score > 0)
        .sort((left, right) => right.score - left.score || left.index - right.index)
        .map(item => item.genre);
    }

    state.genreListPage = 0;

    if (state.currentGenreId) {
      ensureGenreVisibleInPage(state.currentGenreId);
    }

    renderGenreList();
    renderGenreMap();

    const candidates = state.currentView === 'map' ? state.filteredGenres : getBrowseGenres();
    if (candidates.length === 0) {
      renderEmptyGenre();
      return;
    }

    const bestMatch = candidates[0];
    const exactMatch = keyword.normalized && getGenreNames(bestMatch).some(
      value => compactSearchText(normalizeSearchText(value)) === keyword.compact,
    );
    if (
      !candidates.some(genre => genre.id === state.currentGenreId) ||
      (exactMatch && bestMatch.id !== state.currentGenreId)
    ) {
      void showGenre(bestMatch.id);
    }
  }

  function setBrowseScope(scope) {
    if (scope === browseScope) {
      return;
    }

    browseScope = scope;
    elements.browseAll.setAttribute('aria-pressed', String(scope === 'all'));
    elements.browseKorean.setAttribute('aria-pressed', String(scope === 'korean'));

    const previousGenre = state.currentGenreId;
    applySearch(state.searchQuery);
    if (previousGenre === state.currentGenreId) {
      renderTracksForCurrentGenre();
    }
  }

  function getGenreNames(genre) {
    return [genre.name, genre.id, genre.koreanName, ...(genre.aliases ?? [])];
  }

  function getGenreSearchScore(genre, keyword) {
    const secondaryTerms = [
      genre.description,
      ...(genre.spotifySeedGenres ?? []),
      ...(genre.spotifySearchTerms ?? []),
      ...(genre.subgenres ?? []).map(resolveGenreSearchLabel),
      ...(genre.similar ?? []).map(resolveGenreSearchLabel),
      ...(genre.fusion ?? []).map(resolveGenreSearchLabel),
      ...(genre.relatedNames ?? []),
    ];

    let score = 0;

    getGenreNames(genre).forEach(value => {
      score = Math.max(score, scoreSearchValue(value, keyword, 120, 90, 70));
    });

    secondaryTerms.forEach(value => {
      score = Math.max(score, scoreSearchValue(value, keyword, 45, 30, 15));
    });

    return score;
  }

  function resolveGenreSearchLabel(value) {
    const normalizedValue = normalizeSearchText(value);
    const relatedGenre = state.genres.find(genre => {
      return (
        normalizeSearchText(genre.id) === normalizedValue ||
        normalizeSearchText(genre.name) === normalizedValue
      );
    });

    return relatedGenre?.name ?? value;
  }

  function scoreSearchValue(value, keyword, exactScore, prefixScore, includeScore) {
    const normalizedValue = normalizeSearchText(value);
    if (!normalizedValue) {
      return 0;
    }

    const compactValue = compactSearchText(normalizedValue);

    if (normalizedValue === keyword.normalized || compactValue === keyword.compact) {
      return exactScore;
    }

    if (
      normalizedValue.startsWith(keyword.normalized) ||
      compactValue.startsWith(keyword.compact)
    ) {
      return prefixScore;
    }

    if (
      normalizedValue.includes(keyword.normalized) ||
      compactValue.includes(keyword.compact)
    ) {
      return includeScore;
    }

    return 0;
  }

  function buildSearchToken(value) {
    const normalized = normalizeSearchText(value);
    return {
      normalized,
      compact: compactSearchText(normalized),
    };
  }

  function normalizeSearchText(value) {
    return String(value ?? '')
      .normalize('NFC')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
  }

  function compactSearchText(value) {
    return value.replace(/\s+/g, '');
  }

  function getBrowseGenres() {
    return browseScope === 'korean'
      ? state.filteredGenres.filter(genre => genre.koreanName)
      : state.filteredGenres;
  }

  function getBrowseGenreName(genre) {
    return browseScope === 'korean' && genre.koreanName ? genre.koreanName : genre.name;
  }

  function getVisibleGenres() {
    clampGenreListPage();
    const pageSize = getBrowsePageSize();
    const start = state.genreListPage * pageSize;
    return getBrowseGenres().slice(start, start + pageSize);
  }

  function getBrowsePageSize() {
    return browseScope === 'korean'
      ? Math.max(getBrowseGenres().length, DEFAULT_VISIBLE_GENRES)
      : DEFAULT_VISIBLE_GENRES;
  }

  function getGenrePageCount() {
    return Math.max(1, Math.ceil(getBrowseGenres().length / getBrowsePageSize()));
  }

  function clampGenreListPage() {
    state.genreListPage = Math.min(Math.max(state.genreListPage, 0), getGenrePageCount() - 1);
  }

  function ensureGenreVisibleInPage(genreId) {
    const genreIndex = getBrowseGenres().findIndex(genre => genre.id === genreId);

    if (genreIndex >= 0) {
      state.genreListPage = Math.floor(genreIndex / getBrowsePageSize());
    }
  }

  function updateGenrePagination() {
    if (!elements.genrePagePrev || !elements.genrePageNext || !elements.genrePageInfo) {
      return;
    }

    clampGenreListPage();
    const pageCount = getGenrePageCount();
    const shouldShow = pageCount > 1;

    elements.genrePageInfo.parentElement.hidden = !shouldShow;
    elements.genrePagePrev.disabled = !shouldShow || state.genreListPage === 0;
    elements.genrePageNext.disabled = !shouldShow || state.genreListPage >= pageCount - 1;
    elements.genrePageInfo.textContent = `${state.genreListPage + 1} / ${pageCount}`;
  }

  function changeGenreListPage(delta) {
    const nextPage = state.genreListPage + delta;
    state.genreListPage = Math.min(Math.max(nextPage, 0), getGenrePageCount() - 1);
    renderGenreList();
  }

  function renderGenreList() {
    clearChildren(elements.genreList);
    clampGenreListPage();
    const count = getBrowseGenres().length;
    elements.genreCount.textContent = String(count);
    updateGenrePagination();

    if (!count) {
      elements.genreList.appendChild(
        createEmptyState(browseScope === 'korean'
          ? '조건에 맞는 한국 장르가 없습니다.'
          : '검색된 장르가 없습니다. 다른 장르 이름으로 다시 찾아보세요.'),
      );
      return;
    }

    getVisibleGenres().forEach(genre => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'genre-card';
      const isActive = genre.id === state.currentGenreId;

      button.setAttribute('aria-pressed', String(isActive));

      if (isActive) {
        button.classList.add('is-active');
      }

      button.appendChild(createTextBlock('strong', getBrowseGenreName(genre), 'genre-card-title'));
      button.appendChild(
        createTextBlock(
          'span',
          genre.description ?? 'Spotify 장르 데이터를 불러오는 중입니다.',
          'genre-card-description',
        ),
      );

      button.addEventListener('click', event => activateGenre(genre.id, event));
      elements.genreList.appendChild(button);
    });
  }

  function activateGenre(genreId, event) {
    showView('home');
    setActiveNav(elements.navHome);
    void showGenre(genreId);
    if (event.detail === 0) {
      elements.genreTitle.focus({ preventScroll: true });
    }
  }

  async function showGenre(id, prefetchedDetailRequest = null) {
    const genre = state.genres.find(item => item.id === id);

    if (!genre) {
      return;
    }

    state.currentGenreId = genre.id;
    ensureGenreVisibleInPage(genre.id);

    const shouldLoadDetails =
      genre.spotifyBacked &&
      (!genre.detailsLoaded || genre.detailsComplete === false) &&
      !genre.detailsLoading &&
      Date.now() >= (genre.detailsRetryAt ?? 0) &&
      state.usingBackendGenres;

    if (shouldLoadDetails) {
      genre.detailsLoading = true;
      if (
        !genre.description ||
        genre.description.startsWith('Spotify genre seed') ||
        genre.description.startsWith('Spotify 추천 장르 seed')
      ) {
        genre.description = `${genre.name} 관련 Spotify 데이터를 불러오는 중입니다.`;
      }
    }

    applyGenreToUI(genre);
    renderGenreList();

    if (!shouldLoadDetails) {
      return;
    }

    try {
      const detail = await (prefetchedDetailRequest ?? requestGenreDetails(genre.id));
      if (!detail) {
        throw new Error('genre details unavailable');
      }
      if (detail.id && slugify(detail.id) !== slugify(genre.id)) {
        throw new Error('mismatched genre details');
      }
      const detailsComplete = detail.tracksComplete !== false;
      const mergedTracks = mergeTrackDetails(genre.tracks, detail.tracks);
      const preservedMetadata = {
        name: genre.name || detail.name,
        koreanName: genre.koreanName || detail.koreanName,
        description: genre.description || detail.description || '',
        parent: genre.parent || detail.parent || '',
        subgenres: mergeUniqueValues(genre.subgenres, detail.subgenres),
        similar: mergeUniqueValues(genre.similar, detail.similar),
        fusion: mergeUniqueValues(genre.fusion, detail.fusion),
        aliases: mergeUniqueValues(genre.aliases, detail.aliases),
        spotifySeedGenres: mergeUniqueValues(
          genre.spotifySeedGenres,
          detail.spotifySeedGenres,
        ),
        spotifySearchTerms: mergeUniqueValues(
          genre.spotifySearchTerms,
          detail.spotifySearchTerms,
        ),
      };
      Object.assign(genre, detail, {
        ...preservedMetadata,
        tracks: mergedTracks,
        detailsLoaded: true,
        detailsComplete,
        detailsLoading: false,
        detailsRetryAt: detailsComplete ? 0 : Date.now() + GENRE_DETAIL_RETRY_MS,
      });

      if (detail.relatedNames?.length) {
        genre.similar = mergeUniqueValues(
          genre.similar,
          detail.relatedNames.map(name => ensureGenreStub(name)),
        ).slice(0, 8);
      }
    } catch {
      genre.detailsLoading = false;
      genre.detailsRetryAt = Date.now() + GENRE_DETAIL_RETRY_MS;
      if (!genre.description) {
        genre.description = `${genre.name} 장르 상세 정보를 불러오지 못했습니다.`;
      }
    }

    if (state.currentGenreId === genre.id) {
      applyGenreToUI(genre);
      renderGenreList();
    }
  }

  function mergeTrackDetails(existingTracks = [], incomingTracks = []) {
    if (!existingTracks.length) {
      return incomingTracks.map(track => ({
        ...track,
        albumImages: [...(track.albumImages ?? [])],
      }));
    }

    const incomingByIdentity = new Map();
    incomingTracks.forEach(track => {
      incomingByIdentity.set(makeTrackKey(track), track);
      incomingByIdentity.set(makeDisplayTrackKey(track), track);
    });

    return existingTracks.map(existing => {
      const existingSpotifyTrackId = getSpotifyTrackId(existing);
      const incoming =
        incomingByIdentity.get(makeTrackKey(existing)) ??
        (!existingSpotifyTrackId
          ? incomingByIdentity.get(makeDisplayTrackKey(existing))
          : null);

      if (!incoming) {
        return {
          ...existing,
          albumImages: [...(existing.albumImages ?? [])],
        };
      }

      const albumImages = mergeUniqueValues(
        incoming.albumImages,
        incoming.albumImage ? [incoming.albumImage] : [],
        existing.albumImages,
        existing.albumImage ? [existing.albumImage] : [],
      );
      return {
        ...existing,
        album: existing.album || incoming.album || '',
        albumId: incoming.albumId || existing.albumId,
        albumUrl: incoming.albumUrl || existing.albumUrl,
        albumImage: incoming.albumImage || existing.albumImage,
        albumImages,
        durationMs: existing.durationMs ?? incoming.durationMs,
        spotifyTrackId: incoming.spotifyTrackId || existing.spotifyTrackId,
        spotifyUri: incoming.spotifyUri || existing.spotifyUri,
        spotifyUrl: incoming.spotifyUrl || existing.spotifyUrl,
        isrc: incoming.isrc || existing.isrc,
      };
    });
  }

  function makeDisplayTrackKey(track) {
    return `${track?.title ?? ''}::${track?.artist ?? ''}`
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim();
  }

  function mergeUniqueValues(...groups) {
    return [...new Set(groups.flatMap(group => group ?? []).filter(Boolean))];
  }

  function applyGenreToUI(genre) {
    const tracks = genre.tracks ?? [];

    elements.genreTitle.textContent = getBrowseGenreName(genre);
    elements.genreDesc.textContent = genre.description ?? '';
    elements.currentGenreChip.textContent = getBrowseGenreName(genre);
    elements.trackCount.textContent = String(tracks.length);
    elements.homeTracksLink.hidden = !tracks.length && !genre.detailsLoading;
    if (genre.detailsLoading && !tracks.length) {
      renderTrackLoading();
    } else {
      renderTracks(tracks);
    }
    if (!elements.artistsPanel.hidden) {
      renderArtists(tracks, genre.detailsLoading);
    }
    syncRecommendationScroll();

    renderGenreConnections(genre);
    renderMapSelection(genre);
    renderGenreMap();
  }

  function renderTrackLoading() {
    elements.trackList.dataset.renderSignature = `loading:${state.currentGenreId ?? ''}`;
    clearChildren(elements.trackList);
    elements.trackList.appendChild(
      createEmptyState('Spotify에서 대표 트랙을 불러오는 중입니다.', {
        tagName: 'li',
      }),
    );
  }

  function bindRecommendationTabs() {
    const tabs = [elements.tracksTab, elements.artistsTab];
    tabs.forEach((tab, index) => {
      tab.addEventListener('click', () => selectRecommendationTab(tab));
      tab.addEventListener('keydown', event => {
        const nextIndex = {
          ArrowLeft: (index - 1 + tabs.length) % tabs.length,
          ArrowRight: (index + 1) % tabs.length,
          Home: 0,
          End: tabs.length - 1,
        }[event.key];
        if (nextIndex === undefined) {
          return;
        }

        event.preventDefault();
        selectRecommendationTab(tabs[nextIndex]);
        tabs[nextIndex].focus();
      });
    });
    elements.homeTracksLink.addEventListener('click', () => selectRecommendationTab(elements.tracksTab));
  }

  function selectRecommendationTab(tab) {
    for (const button of [elements.tracksTab, elements.artistsTab]) {
      const active = button === tab;
      button.setAttribute('aria-selected', String(active));
      button.tabIndex = active ? 0 : -1;
    }

    const showArtists = tab === elements.artistsTab;
    elements.tracksPanel.hidden = showArtists;
    elements.trackCountLabel.hidden = showArtists;
    elements.artistsPanel.hidden = !showArtists;
    syncRecommendationScroll();
    if (!showArtists) {
      return;
    }

    renderCurrentGenreArtists();
    if (!artistCatalogueRequest) {
      artistCatalogueRequest = fetchWithTimeout(
        `/data/spotify-artists.json?v=${GENRE_CATALOG_VERSION}`,
        BACKEND_REQUEST_TIMEOUT_MS,
      )
        .then(response => {
          if (!response.ok) {
            throw new Error('Artist catalogue unavailable');
          }
          return response.json();
        })
        .then(data => {
          artistCatalogue = data;
          if (!elements.artistsPanel.hidden) {
            renderCurrentGenreArtists();
          }
        })
        .catch(() => {
          artistCatalogueRequest = null;
        });
    }
  }

  function syncRecommendationScroll() {
    const panel = elements.artistsPanel.hidden ? elements.tracksPanel : elements.artistsPanel;
    const genreId = state.currentGenreId ?? '';
    if (panel.dataset.scrollGenre !== genreId) {
      panel.scrollTop = 0;
      panel.dataset.scrollGenre = genreId;
    }
  }

  function renderCurrentGenreArtists() {
    const genre = state.genres.find(item => item.id === state.currentGenreId);
    renderArtists(genre?.tracks ?? [], genre?.detailsLoading);
  }

  function renderArtists(tracks, loading = false) {
    const artists = collectRepresentativeArtists(tracks, artistCatalogue);
    const signature = JSON.stringify([loading, artists]);
    if (elements.artistList.dataset.renderSignature === signature) {
      return;
    }
    elements.artistList.dataset.renderSignature = signature;
    if (elements.artistList.contains(document.activeElement)) {
      elements.artistsPanel.focus({ preventScroll: true });
    }
    clearChildren(elements.artistList);

    if (!artists.length) {
      elements.artistList.appendChild(createEmptyState(
        loading ? '대표 아티스트를 찾고 있습니다.' : '소개할 아티스트가 아직 없습니다.',
        { tagName: 'li' },
      ));
      return;
    }

    artists.forEach(artist => {
      const card = createElement('li', { className: 'artist-card' });
      const portrait = createElement('div', {
        className: 'artist-portrait',
        text: getTrackMonogram(artist.name),
        attributes: { 'aria-hidden': 'true' },
      });
      const imageUrl = sanitizeHttpUrl(artist.image);
      if (imageUrl) {
        const image = createElement('img', {
          attributes: { alt: '', loading: 'lazy', decoding: 'async' },
        });
        image.addEventListener('load', () => image.classList.add('is-ready'), { once: true });
        image.addEventListener('error', () => image.remove(), { once: true });
        image.src = imageUrl;
        portrait.appendChild(image);
      }

      const info = createElement('div', { className: 'artist-card-info' });
      const action = artist.hasProfile ? '프로필 열기' : '검색';
      const profileLink = createElement('a', {
        className: 'artist-name',
        text: artist.name,
        attributes: {
          href: artist.href,
          target: '_blank',
          rel: 'noopener noreferrer',
          'aria-label': `${artist.name} Spotify에서 ${action} (새 탭)`,
        },
      });
      profileLink.appendChild(createElement('span', {
        className: 'artist-external',
        text: '↗',
        attributes: { 'aria-hidden': 'true' },
      }));
      info.appendChild(profileLink);

      const songs = createElement('ul', {
        className: 'artist-tracks',
        attributes: { 'aria-label': '추천곡' },
      });
      artist.tracks.slice(0, 2).forEach(track => {
        const song = createElement('li');
        const spotifyUrl = getSpotifyTrackUrl(track);
        song.appendChild(spotifyUrl ? createElement('a', {
          text: track.title,
          attributes: { href: spotifyUrl, target: '_blank', rel: 'noopener noreferrer' },
        }) : createTextBlock('span', track.title));
        songs.appendChild(song);
      });
      info.appendChild(songs);
      card.append(portrait, info);
      elements.artistList.appendChild(card);
    });
  }

  async function fetchWithTimeout(url, timeoutMs) {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);

    try {
      return await fetch(url, { signal: controller.signal });
    } finally {
      window.clearTimeout(timer);
    }
  }

  function renderTracks(tracks) {
    const renderSignature = tracks.map(track => [
      makeTrackKey(track),
      track.title,
      track.artist,
      track.album,
      track.durationMs,
      getTrackImageUrls(track, 'small')[0] ?? '',
      state.spotify.likedTrackKeys.has(makeTrackKey(track)) ? 'liked' : 'unliked',
    ].join('\u0001')).join('\u0002');

    if (
      elements.trackList.dataset.renderSignature === renderSignature &&
      elements.trackList.childElementCount > 0
    ) {
      return;
    }

    elements.trackList.dataset.renderSignature = renderSignature;
    clearChildren(elements.trackList);

    if (!tracks.length) {
      elements.trackList.appendChild(
        createEmptyState('대표 트랙이 아직 등록되지 않았습니다.', {
          tagName: 'li',
        }),
      );
      return;
    }

    tracks.forEach((track, index) => {
      const saved = state.spotify.likedTrackKeys.has(makeTrackKey(track));
      const item = document.createElement('li');
      const info = createElement('div', { className: 'track-info' });
      const secondaryText = formatTrackSecondary(track);
      const spotifyUrl = getSpotifyTrackUrl(track);
      const title = createTextBlock(spotifyUrl ? 'a' : 'span', track.title, 'track-title');
      if (spotifyUrl) {
        title.href = spotifyUrl;
        title.target = '_blank';
        title.rel = 'noopener noreferrer';
        title.setAttribute('aria-label', `${track.title} 곡을 Spotify에서 열기 (새 탭)`);
      }
      const actionButton = createElement('button', {
        className: `track-action${saved ? ' is-saved' : ''}`,
        text: saved ? 'Liked' : 'Like',
        attributes: {
          'aria-label': saved ? `${track.title} 좋아요 완료` : `${track.title} 좋아요`,
          title: saved ? 'Liked' : 'Like on Spotify',
        },
      });
      actionButton.type = 'button';

      item.appendChild(createTrackCover(track, index));
      info.appendChild(title);
      info.appendChild(createTextBlock('span', secondaryText, 'track-artist'));
      item.appendChild(info);
      item.appendChild(createTextBlock('span', formatDuration(track.durationMs), 'track-duration'));
      item.appendChild(actionButton);

      actionButton.addEventListener('click', () => {
        void likeTrack(track, actionButton);
      });

      elements.trackList.appendChild(item);
    });
  }

  function createTrackCover(track, index) {
    const cover = createElement('div', {
      className: 'track-cover',
      attributes: { 'aria-hidden': 'true' },
    });
    const imageUrls = index === 0
      ? getTrackImageUrls(track, 'medium')
      : getTrackImageUrls(track, 'small');
    const recoverImageUrl = getSpotifyCoverRecovery(track);

    applyFallbackTrackCover(cover, track);

    if (!imageUrls.length && !recoverImageUrl) {
      return cover;
    }

    const image = createElement('img', {
      attributes: {
        alt: '',
        loading: index < 8 ? 'eager' : 'lazy',
        decoding: 'async',
        fetchpriority: index === 0 ? 'high' : 'auto',
      },
    });
    cover.appendChild(image);

    loadImageWithFallback(image, imageUrls, {
      recoverImageUrl,
      onReady: () => {
        if (image.parentElement !== cover) {
          return;
        }
        cover.classList.add('has-image');
        image.classList.add('is-ready');
      },
      onError: () => {
        image.remove();
      },
    });
    return cover;
  }

  function getTrackImageUrls(track, preferredSize) {
    const imageUrls = [...new Set([
      track?.albumImage,
      ...(track?.albumImages ?? []),
      track?.imageUrl,
      track?.image,
    ].map(sanitizeHttpUrl).filter(Boolean))];
    return getOptimizedSpotifyImageUrls(imageUrls, preferredSize);
  }

  function getSpotifyTrackUrl(track) {
    const spotifyTrackId = getSpotifyTrackId(track);
    const spotifyUrl = sanitizeHttpUrl(
      spotifyTrackId
        ? `https://open.spotify.com/track/${spotifyTrackId}`
        : track?.spotifyUrl,
    );
    return spotifyUrl && isSpotifyTrackUrl(spotifyUrl) ? spotifyUrl : null;
  }

  function getSpotifyCoverRecovery(track) {
    const spotifyUrl = getSpotifyTrackUrl(track);
    return spotifyUrl ? () => fetchSpotifyOembedCover(spotifyUrl) : null;
  }

  function isSpotifyTrackUrl(value) {
    try {
      const url = new URL(value);
      const parts = url.pathname.split('/').filter(Boolean);
      const trackIndex = parts.indexOf('track');
      return (
        url.protocol === 'https:' &&
        url.hostname === 'open.spotify.com' &&
        trackIndex >= 0 &&
        /^[a-zA-Z0-9]{22}$/.test(parts[trackIndex + 1] ?? '')
      );
    } catch {
      return false;
    }
  }

  function fetchSpotifyOembedCover(spotifyUrl) {
    if (!spotifyOembedCoverRequests.has(spotifyUrl)) {
      const request = fetchWithTimeout(
        `https://open.spotify.com/oembed?url=${encodeURIComponent(spotifyUrl)}`,
        5000,
      )
        .then(response => (response.ok ? response.json() : null))
        .then(data => sanitizeHttpUrl(data?.thumbnail_url))
        .catch(() => null);
      spotifyOembedCoverRequests.set(spotifyUrl, request);
      void request.then(coverUrl => {
        if (!coverUrl && spotifyOembedCoverRequests.get(spotifyUrl) === request) {
          spotifyOembedCoverRequests.delete(spotifyUrl);
        }
      });
    }
    return spotifyOembedCoverRequests.get(spotifyUrl);
  }

  function loadImageWithFallback(
    image,
    initialImageUrls,
    { recoverImageUrl, onReady, onError },
  ) {
    const imageUrls = [...initialImageUrls];
    let imageIndex = 0;
    let recoveryAttempted = false;
    let retryAttempted = false;
    let requestVersion = 0;

    const loadNextImage = async () => {
      if (imageIndex >= imageUrls.length) {
        if (!recoveryAttempted && recoverImageUrl) {
          recoveryAttempted = true;
          const recoveredUrl = sanitizeHttpUrl(await recoverImageUrl());
          if (recoveredUrl && !imageUrls.includes(recoveredUrl)) {
            imageUrls.push(recoveredUrl);
          }
        }
      }

      if (imageIndex >= imageUrls.length) {
        if (!retryAttempted && imageUrls.length) {
          retryAttempted = true;
          imageIndex = 0;
          window.setTimeout(() => {
            if (image.isConnected) {
              void loadNextImage();
            }
          }, COVER_IMAGE_RETRY_DELAY_MS);
          return;
        }
        onError();
        return;
      }

      const requestId = ++requestVersion;
      image.onload = async () => {
        if (requestId !== requestVersion || !image.isConnected) {
          return;
        }
        try {
          if (typeof image.decode === 'function') {
            await image.decode();
          }
        } catch {
          // The load event already confirmed that pixels are available.
        }
        if (requestId !== requestVersion || !image.isConnected) {
          return;
        }
        onReady();
      };
      image.onerror = () => {
        if (requestId !== requestVersion) {
          return;
        }
        imageIndex += 1;
        void loadNextImage();
      };
      image.src = imageUrls[imageIndex];
    };

    void loadNextImage();
  }

  function applyFallbackTrackCover(cover, track) {
    const hue = hashString(`${track.title}::${track.artist}`) % 360;
    const monogram = getTrackMonogram(track.title);
    cover.classList.remove('has-image');
    cover.classList.add('is-fallback');
    cover.style.setProperty('--cover-hue', String(hue));
    cover.appendChild(createTextBlock('span', monogram, 'track-cover-mark'));
  }

  function getTrackMonogram(title) {
    const words = String(title ?? '')
      .replace(/[^a-zA-Z0-9가-힣]+/g, ' ')
      .trim()
      .split(/\s+/)
      .filter(Boolean);

    return words.slice(0, 2).map(word => word[0]).join('').toUpperCase() || 'MD';
  }

  function renderGenreConnections(genre) {
    const count =
      renderButtons(elements.subgenres, genre?.subgenres ?? []) +
      renderButtons(elements.similar, genre?.similar ?? []) +
      renderButtons(elements.fusion, genre?.fusion ?? []);

    elements.relationCount.textContent = String(count);
    elements.connectionsEmpty.hidden = count > 0;
  }

  function renderButtons(container, ids) {
    clearChildren(container);

    ids.forEach(id => {
      const genre = state.genres.find(item => item.id === id);

      if (!genre) {
        return;
      }

      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'pill-btn';
      button.textContent = getBrowseGenreName(genre);
      button.addEventListener('click', event => activateGenre(genre.id, event));
      container.appendChild(button);
    });
    const count = container.childElementCount;
    container.parentElement.hidden = count === 0;
    return count;
  }

  function renderEmptyGenre() {
    state.currentGenreId = null;
    elements.genreTitle.textContent = '검색된 장르가 없습니다';
    elements.genreDesc.textContent = '다른 장르 이름이나 스타일 키워드로 다시 찾아보세요.';
    elements.homeTracksLink.hidden = true;
    elements.currentGenreChip.textContent = '';
    elements.trackCount.textContent = '0';
    delete elements.trackList.dataset.renderSignature;
    clearChildren(elements.trackList);
    elements.trackList.appendChild(
      createEmptyState('표시할 트랙이 없습니다.', {
        tagName: 'li',
      }),
    );
    if (!elements.artistsPanel.hidden) {
      renderArtists([]);
    }
    syncRecommendationScroll();
    renderGenreConnections(null);
    renderMapSelection(null);
    renderGenreMap();
  }

  async function showRandomGenre() {
    const choices = getBrowseGenres();
    if (choices.length === 0) {
      return;
    }

    const randomGenre = choices[Math.floor(Math.random() * choices.length)];

    showView('home');
    setActiveNav(elements.navHome);
    await showGenre(randomGenre.id);
  }

  function focusHome(options = {}) {
    showView('home', options);
    setActiveNav(elements.navHome);

    const firstGenre = getBrowseGenres()[0];
    if (!state.currentGenreId && firstGenre) {
      void showGenre(firstGenre.id);
    }
  }

  function renderTracksForCurrentGenre() {
    if (!state.currentGenreId) {
      return;
    }

    const genre = state.genres.find(item => item.id === state.currentGenreId);
    if (genre) {
      applyGenreToUI(genre);
    }
  }

  function ensureGenreStub(name) {
    const id = slugify(name);
    const existing = state.genres.find(item => item.id === id);

    if (existing) {
      return existing.id;
    }

    const genre = {
      id,
      name,
      description: `${name} 관련 Spotify 장르입니다.`,
      subgenres: [],
      similar: [],
      fusion: [],
      tracks: [],
      spotifyBacked: true,
    };

    state.genres.push(genre);
    return genre.id;
  }

  function formatDuration(durationMs) {
    const totalSeconds = Math.round(Number(durationMs) / 1000);

    if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) {
      return '--:--';
    }

    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}:${String(seconds).padStart(2, '0')}`;
  }

  function formatTrackSecondary(track) {
    const artist = track?.artist || 'Unknown Artist';
    return track?.album ? `${artist} · ${track.album}` : artist;
  }

  function getCurrentGenreName() {
    const genre = state.genres.find(item => item.id === state.currentGenreId);
    return genre?.name ?? 'No Genre';
  }

  bindRecommendationTabs();

  return {
    applySearch,
    changeGenreListPage,
    focusHome,
    getCurrentGenreName,
    loadGenres,
    renderTracksForCurrentGenre,
    setBrowseScope,
    showGenre,
    showRandomGenre,
  };
}

export { createHomePage };
