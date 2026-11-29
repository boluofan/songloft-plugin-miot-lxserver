# 用户歌单同步

[English](en/lxserver-playlist-sync.md)

把 lxserver 账号里的歌单搬进宿主曲库，并且**不是一次性导入**：开启后按配置周期持续对齐，源端新增的歌会自动补进宿主歌单。

实现位于 `src/lxserver/playlist_sync.ts`（`PlaylistSyncService`），配置读写与生命周期分别在 `src/handlers/config.ts`、`src/main.ts`。

## 同步范围

| 源端 | 是否同步 | 说明 |
| --- | --- | --- |
| 我的收藏（`loveList`） | ✅ | 系统内置，用户主动收藏的歌 |
| 自建歌单（`userList[]`） | ✅ | 用户手动创建、命名的歌单 |
| 试听列表（`defaultList`） | ❌ | 系统内置、随播放变化的临时列表，同步进去只会产生噪音 |

歌单内没有曲目时跳过（不建空歌单）；曲目缺曲名或缺平台主 ID 时丢弃——没有 id 就构造不出可重取的引用。

## 接口契约

源端只有一条接口，一次返回全部歌单，没有分页：

- `GET /api/user/list`，请求头带 `x-user-name` + `x-user-token`（与搜索同一套鉴权）。
- 响应中 `loveList` 是收藏曲目数组，`userList[]` 每项含 `id` / `name` / `list`（该歌单的曲目数组）。
- 老格式兼容：既无 `loveList` 也无 `userList` 时，把 `defaultList` / `list` / 裸数组当作收藏处理。
- 曲目条目的 `meta` 是完整 songInfo，直链解析要原样回传，因此整条保留进引用；收藏条目的顶层 `id` 常带平台前缀（如 `tx_xxx`），不能当平台主 ID 用，需以 meta 内的 id 为准。

宿主侧用到四条接口：

| 用途 | 接口 | 备注 |
| --- | --- | --- |
| 批量入库 | `POST /api/v1/songs/remote` | 返回与入参对应的歌曲（含宿主 id） |
| 建歌单 | `POST /api/v1/playlists` | 同名 409 时重拉列表再匹配 |
| 查歌单已有歌曲 | `GET /api/v1/playlists/{id}/song-ids` | 宿主 ≥ 2.10.0；老宿主 404 时降级到 `getSongs` |
| 追加歌曲 | `POST /api/v1/playlists/{id}/songs` | 只追加，不调用任何删除接口 |

## 落库形态

一个源歌单 → 一个宿主歌单，名字是 `[lx] 源歌单名`。前缀既方便一眼分辨来源，也避免覆盖用户手动建的同名歌单。

曲目以**解析型引用**入库：

- `url` 留空，`plugin_entry_path = miot`，`source_data` 存「平台 + 曲目标识」（`buildSongRef`）。
- 播放时宿主回调插件的 `POST /api/music/url` 现取直链，签名过期不会烂库。
- `dedup_key = lxserver:<平台>:<曲目标识>`，同一首跨轮、跨歌单只占一行。

## 只增不删

每轮对每个歌单执行同一套流程：

1. 按名字找宿主歌单，找不到就建（409 同名冲突时重拉列表再找）。
2. 批量 `POST /songs/remote` 入库，拿到宿主歌曲 id。
3. `GET /playlists/{id}/song-ids` 取歌单已有 id 集合（无此接口时用 `getSongs` 降级）。
4. 只把「不在集合里」的 id 追加进歌单。

因为第 3 步是「以宿主现状为准」的比对，而不是「以源端为准的镜像」，所以：

- 源端删歌不会导致宿主删歌；
- 用户在宿主侧手动加进 `[lx] ...` 歌单的歌不会被抹掉。

## 心跳与生命周期

- **首轮延迟 3 秒**：错开插件初始化（索引、鉴权），避免与启动抢宿主接口。
- **周期**：`setInterval`，间隔取 `playlist_sync_interval_minutes`（1 ~ 1440，默认 60）。
- **互斥**：`inFlight` 置位期间下一拍直接跳过，上一轮跑得久也不会叠加。
- **配置联动**：保存配置后调 `syncFromConfig()`——关闭即停；开关/周期变化才重启；周期没变时不动定时器（否则保存音量、TTS 等无关配置会把首轮 3 秒延迟反复重置，用户连续改设置就永远等不到首轮）。
- **清理**：`onDeinit` 调 `stop()`，同时清掉首轮 `setTimeout` 与周期 `setInterval`。

## 配置

| 字段 | 默认 | 范围 | 说明 |
| --- | --- | --- | --- |
| `lxserver.playlist_sync_enabled` | `false` | — | 同步开关；还需 `enabled` 与 `host` 同时就绪 |
| `lxserver.playlist_sync_interval_minutes` | `60` | 1 ~ 1440 | 心跳周期（分钟） |

Token 留空时 `userPlaylists()` 直接返回空数组，这一轮视为「用户歌单为空」跳过，不会打服务端。

## 排查

日志前缀统一是 `[LxPlaylistSync]`：

- `heartbeat started, every N min`：心跳已启动。
- `round done: playlists=N added=N errors=N`：一轮汇总；`added` 是净新增曲目数。
- `round finished with errors: ...`：逐歌单的失败原因（建单失败 / 入库失败 / 写入失败 / 异常）。
- `song-ids unavailable, fallback to getSongs`：老宿主降级路径。
- `lxserver 未启用或未配置地址` / `拉取用户歌单失败` / `用户歌单为空或 token 无效`：整轮直接结束的三种原因。

## 验证

`tests/lxserver_playlist_sync.test.mjs` 覆盖：收藏 + 自建解析、跳过试听列表、匿名不请求、老格式回退、一单一歌单的入库形态（`url` 为空 + `plugin_entry_path` + `source_data`）、只增不删（断言不出现删除请求）、定时器注册与清理、开关关闭不启动、周期未变不重置心跳。
