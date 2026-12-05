// 语音搜索的精确索引：把「歌名 / 歌手+歌名」规范化键直接映射到候选，
// 让常见点歌跳过全曲库逐首打分。只服务单曲搜索，歌手队列仍走原有并集链路。

/** 参与精确索引的最小歌曲字段；字段名沿用 IndexedSong 的归一化键。 */
export interface VoiceTrack {
  id: number;
  title: string;
  artist: string;
  titleLower: string;
  artistLower: string;
  albumLower?: string;
  titlePinyin?: string;
  artistPinyin?: string;
}

export interface VoiceIndexEntry {
  key: string;
  track: VoiceTrack;
  order: number;
  positions?: Map<number, number>;
}

function trackKey(track: VoiceTrack): string {
  return `${track.titleLower.length}:${track.titleLower}${track.artistLower}`;
}

function exactKeys(entry: VoiceIndexEntry): string[] {
  const keys = [entry.track.titleLower];
  if (entry.track.artistLower) {
    keys.push(entry.track.titleLower + entry.track.artistLower);
    keys.push(entry.track.artistLower + entry.track.titleLower);
  }
  return keys;
}

/**
 * 每首歌按「id + 元数据快照」保留一份条目；歌单里的同一首歌另建条目，
 * 通过 positions 记住歌单位置。曲库元数据变化时旧快照会被删除，避免陈旧标题遮挡新结果。
 */
export class VoiceSongIndex {
  private readonly byId = new Map<number, Map<string, VoiceIndexEntry>>();
  private readonly byExactKey = new Map<string, Set<VoiceIndexEntry>>();
  readonly entries = new Set<VoiceIndexEntry>();

  find(track: VoiceTrack): VoiceIndexEntry | undefined {
    return this.byId.get(track.id)?.get(trackKey(track));
  }

  forSong(id: number): Iterable<VoiceIndexEntry> {
    return this.byId.get(id)?.values() ?? [];
  }

  hasEquivalent(entry: VoiceIndexEntry): boolean {
    return this.byId.get(entry.track.id)?.has(entry.key) ?? false;
  }

  add(track: VoiceTrack, order = 0): VoiceIndexEntry {
    const key = trackKey(track);
    let variants = this.byId.get(track.id);
    if (!variants) {
      variants = new Map();
      this.byId.set(track.id, variants);
    }
    const existing = variants.get(key);
    if (existing) return existing;

    const entry: VoiceIndexEntry = { key, track, order };
    variants.set(key, entry);
    this.entries.add(entry);
    for (const value of exactKeys(entry)) {
      let matches = this.byExactKey.get(value);
      if (!matches) {
        matches = new Set();
        this.byExactKey.set(value, matches);
      }
      matches.add(entry);
    }
    return entry;
  }

  delete(entry: VoiceIndexEntry): void {
    const variants = this.byId.get(entry.track.id);
    variants?.delete(entry.key);
    if (!variants?.size) this.byId.delete(entry.track.id);
    this.entries.delete(entry);
    for (const value of exactKeys(entry)) {
      const matches = this.byExactKey.get(value);
      matches?.delete(entry);
      if (!matches?.size) this.byExactKey.delete(value);
    }
  }

  *findExact(keys: Iterable<string>): Iterable<VoiceIndexEntry> {
    for (const key of keys) {
      yield* this.byExactKey.get(key) ?? [];
    }
  }
}
