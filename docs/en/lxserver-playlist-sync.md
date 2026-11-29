# User playlist sync

[中文](../lxserver-playlist-sync.md)

Moves the playlists of an lxserver account into the host library — and it is **not a one-shot import**: once enabled, the plugin keeps re-aligning on a schedule, so tracks added on the source side are picked up automatically.

Implementation lives in `src/lxserver/playlist_sync.ts` (`PlaylistSyncService`); configuration and lifecycle wiring are in `src/handlers/config.ts` and `src/main.ts`.

## Scope

| Source | Synced | Notes |
| --- | --- | --- |
| Favourites (`loveList`) | ✅ | Built-in list of tracks the user favourited |
| Custom playlists (`userList[]`) | ✅ | Playlists the user created and named |
| Preview list (`defaultList`) | ❌ | Built-in temporary list driven by playback; syncing it would only add noise |

Playlists with no tracks are skipped (no empty playlists are created); tracks missing a title or a platform track id are dropped — without an id no resolvable reference can be built.

## API contracts

The source exposes a single endpoint that returns every playlist at once, with no pagination:

- `GET /api/user/list`, with `x-user-name` + `x-user-token` headers (same auth as search).
- `loveList` is the favourites array; each `userList[]` entry has `id` / `name` / `list` (that playlist's tracks).
- Legacy shapes: when neither `loveList` nor `userList` exists, `defaultList` / `list` / a bare array is treated as favourites.
- A track entry's `meta` is the full songInfo and must be passed through unchanged for URL resolution, so it is preserved inside the reference. Top-level `id` values in favourites often carry a platform prefix (e.g. `tx_xxx`) and must not be used as the platform track id — the id inside `meta` wins.

Four host endpoints are used:

| Purpose | Endpoint | Notes |
| --- | --- | --- |
| Batch import | `POST /api/v1/songs/remote` | Returns the imported songs, including host ids |
| Create playlist | `POST /api/v1/playlists` | On a 409 name clash, re-list and match again |
| Existing song ids | `GET /api/v1/playlists/{id}/song-ids` | Host ≥ 2.10.0; falls back to `getSongs` on 404 |
| Append songs | `POST /api/v1/playlists/{id}/songs` | Append only; no delete endpoint is ever called |

## Import shape

One source playlist → one host playlist named `[lx] <source name>`. The prefix makes the origin obvious and keeps the sync from overwriting a same-named playlist you created by hand.

Tracks are imported as **references**:

- Empty `url`, `plugin_entry_path = miot`, and `source_data` holding `platform + track identity` (via `buildSongRef`).
- At playback time the host calls back into the plugin's `POST /api/music/url` for a fresh URL, so expired signatures never rot the library.
- `dedup_key = lxserver:<platform>:<track id>`, so a track occupies a single row across rounds and playlists.

## Append-only

Every round runs the same steps per playlist:

1. Find the host playlist by name; create it if missing (on a 409 clash, re-list and match again).
2. Batch `POST /songs/remote`, collecting host song ids.
3. `GET /playlists/{id}/song-ids` for the ids already in the playlist (falling back to `getSongs`).
4. Append only the ids that are not already present.

Because step 3 compares against the **host's current state** rather than mirroring the source, removing a track on the source side never deletes it on the host, and songs you added manually to a `[lx] ...` playlist survive every round.

## Heartbeat and lifecycle

- **First round delayed 3 seconds**, to stay clear of plugin initialization (indexing, auth) and avoid contending for host APIs at startup.
- **Interval**: `setInterval` using `playlist_sync_interval_minutes` (1–1440, default 60).
- **Mutex**: while `inFlight` is set the next tick is skipped, so a long round never stacks up.
- **Config coupling**: after a save, `syncFromConfig()` runs — off stops the heartbeat; a change of switch or interval restarts it; an unchanged interval leaves the timer alone (otherwise saving volume or TTS settings would keep resetting the 3-second first-round delay and the first round would never run).
- **Cleanup**: `onDeinit` calls `stop()`, clearing both the first-round `setTimeout` and the periodic `setInterval`.

## Configuration

| Field | Default | Range | Notes |
| --- | --- | --- | --- |
| `lxserver.playlist_sync_enabled` | `false` | — | Sync switch; `enabled` and `host` must also be set |
| `lxserver.playlist_sync_interval_minutes` | `60` | 1–1440 | Heartbeat interval in minutes |

With an empty token, `userPlaylists()` returns an empty array immediately, so the round is treated as "no user playlists" and no request is made.

## Troubleshooting

All log lines use the `[LxPlaylistSync]` prefix:

- `heartbeat started, every N min` — heartbeat started.
- `round done: playlists=N added=N errors=N` — round summary; `added` is the net number of new tracks.
- `round finished with errors: ...` — per-playlist failures (create / import / append / exception).
- `song-ids unavailable, fallback to getSongs` — legacy host fallback.
- `lxserver 未启用或未配置地址` / `拉取用户歌单失败` / `用户歌单为空或 token 无效` — the three reasons a round ends early.

## Verification

`tests/lxserver_playlist_sync.test.mjs` covers: favourites + custom parsing, preview list skipped, no request when anonymous, legacy shape fallback, one-host-playlist-per-source import shape (empty `url` + `plugin_entry_path` + `source_data`), append-only behaviour (asserting no delete request), timer registration and cleanup, no heartbeat when the switch is off, and no heartbeat reset when the interval is unchanged.
