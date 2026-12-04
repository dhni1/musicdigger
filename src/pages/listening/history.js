const PERIOD_UNITS = ['year', 'month', 'week'];
const TRACK_URI = /^spotify:track:[A-Za-z0-9]{22}$/;
const UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

function trackNameKey(title, artist) {
  return JSON.stringify([title, artist].map(value => (
    value.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase()
  )));
}

function readHistoryFile(text) {
  const rows = JSON.parse(text.replace(/^\uFEFF/, ''));
  if (!Array.isArray(rows)) {
    throw new TypeError('Expected a Spotify history array');
  }

  const events = [];
  for (const row of rows) {
    const title = row?.master_metadata_track_name;
    const artist = row?.master_metadata_album_artist_name;
    const playedMs = row?.ms_played;
    if (typeof title !== 'string' || !title.trim() || typeof artist !== 'string' || !artist.trim() ||
        !Number.isInteger(playedMs) || playedMs <= 0 ||
        typeof row.ts !== 'string' || !UTC_TIMESTAMP.test(row.ts)) {
      continue;
    }

    const timestamp = Date.parse(row.ts);
    if (!Number.isFinite(timestamp)) {
      continue;
    }

    const nameKey = trackNameKey(title, artist);
    const uri = row.spotify_track_uri;
    const trackKey = typeof uri === 'string' && TRACK_URI.test(uri) ? uri : nameKey;
    events.push({ title: title.trim(), artist: artist.trim(), nameKey, trackKey, timestamp, playedMs });
  }

  return events;
}

function getPeriodStart(timestamp, unit) {
  const date = new Date(timestamp);
  if (unit === 'week') {
    const daysSinceMonday = (date.getDay() + 6) % 7;
    date.setDate(date.getDate() - daysSinceMonday);
  } else {
    date.setDate(1);
    if (unit === 'year') {
      date.setMonth(0);
    }
  }
  return date.setHours(0, 0, 0, 0);
}

function addToHistory(history, events) {
  for (const event of events) {
    const key = JSON.stringify([event.timestamp, event.trackKey, event.playedMs]);
    history.set(key, event);
  }
}

function groupHistory(events) {
  const periods = Object.fromEntries(PERIOD_UNITS.map(unit => [unit, new Map()]));
  let latest = -Infinity;
  for (const event of events) {
    latest = Math.max(latest, event.timestamp);
    for (const unit of PERIOD_UNITS) {
      const start = getPeriodStart(event.timestamp, unit);
      const groups = periods[unit];
      if (!groups.has(start)) {
        groups.set(start, { events: [], latest: event.timestamp });
      }
      const group = groups.get(start);
      group.events.push(event);
      group.latest = Math.max(group.latest, event.timestamp);
    }
  }

  return { periods, latest };
}

function indexCatalogGenres(catalog) {
  const genresByTrack = new Map();
  for (const genre of catalog) {
    for (const { title, artist } of genre.tracks ?? []) {
      if (!title || !artist) {
        continue;
      }
      const key = trackNameKey(title, artist);
      if (!genresByTrack.has(key)) {
        genresByTrack.set(key, new Map());
      }
      genresByTrack.get(key).set(genre.id, genre.name);
    }
  }
  return genresByTrack;
}

function countPlayback(totals, key, title, artist, playedMs) {
  if (!totals.has(key)) {
    totals.set(key, { title, artist, playedMs: 0, plays: 0 });
  }
  const item = totals.get(key);
  item.playedMs += playedMs;
  item.plays += 1;
}

function rankByTime(totals) {
  return [...totals.values()].sort((a, b) => (
    b.playedMs - a.playedMs || b.plays - a.plays || a.title.localeCompare(b.title, 'ko')
  )).slice(0, 10);
}

function summarizeHistory(events, genresByTrack) {
  const tracks = new Map();
  const genres = new Map();
  let totalMs = 0;
  let matchedMs = 0;
  for (const event of events) {
    const { trackKey, nameKey, title, artist, playedMs } = event;
    totalMs += playedMs;
    countPlayback(tracks, trackKey, title, artist, playedMs);
    const trackGenres = genresByTrack.get(nameKey);
    if (trackGenres?.size) {
      matchedMs += playedMs;
      for (const [id, name] of trackGenres) {
        countPlayback(genres, id, name, null, playedMs);
      }
    }
  }

  return { tracks: rankByTime(tracks), genres: rankByTime(genres), totalMs, matchedMs };
}

export { addToHistory, getPeriodStart, groupHistory, indexCatalogGenres, readHistoryFile, summarizeHistory };
