import { getSpotifyTrackId, makeTrackKey } from '../../shared/utils.js?v=20260716-1';

function collectRepresentativeArtists(tracks, catalogue) {
  const artists = new Map();
  const seenTracks = new Set();

  for (const track of tracks) {
    if (!track?.title) {
      continue;
    }

    const trackId = getSpotifyTrackId(track);
    const artistId = catalogue?.tracks?.[trackId] || track.artistId;
    const hasProfile = /^[a-zA-Z0-9]{22}$/.test(artistId ?? '');
    const profile = hasProfile ? catalogue?.artists?.[artistId] : null;
    const name = String(profile?.name || track.artist || '').trim();
    if (!name || name === 'Unknown Artist') {
      continue;
    }

    const trackKey = makeTrackKey(track);
    if (seenTracks.has(trackKey)) {
      continue;
    }
    seenTracks.add(trackKey);

    const key = hasProfile ? `spotify:${artistId}` : `name:${name.normalize('NFC').toLowerCase()}`;
    if (!artists.has(key)) {
      const href = hasProfile
        ? profile?.url || `https://open.spotify.com/artist/${artistId}`
        : `https://open.spotify.com/search/${encodeURIComponent(name)}`;
      artists.set(key, { name, href, hasProfile, image: profile?.image, tracks: [] });
    }
    artists.get(key).tracks.push(track);
  }

  return [...artists.values()].sort((left, right) => right.tracks.length - left.tracks.length);
}

export { collectRepresentativeArtists };
