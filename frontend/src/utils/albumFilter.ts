export interface AlbumFilterResult<T extends { name: string }> {
  items: T[]
  regexError: string | null
}

/**
 * Filter albums by either case-insensitive substring (default) or JavaScript RegExp (case-insensitive).
 * Invalid/incomplete regex patterns never throw; instead they return `regexError` and keep `items` empty.
 */
export function filterAlbumsByQuery<T extends { name: string }>(
  albums: T[],
  rawQuery: string,
  useRegex: boolean,
): AlbumFilterResult<T> {
  const q = rawQuery.trim()
  if (!q) return { items: albums, regexError: null }
  if (!useRegex) {
    const lower = q.toLowerCase()
    return {
      items: albums.filter((a) => a.name.toLowerCase().includes(lower)),
      regexError: null,
    }
  }
  try {
    const re = new RegExp(q, 'i')
    return {
      items: albums.filter((a) => re.test(a.name)),
      regexError: null,
    }
  } catch (err) {
    return {
      items: [],
      regexError: err instanceof Error ? err.message : '올바른 정규식이 아닙니다.',
    }
  }
}
