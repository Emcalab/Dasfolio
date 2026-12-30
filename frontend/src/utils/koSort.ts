const koNameCollator = new Intl.Collator('ko-KR', { sensitivity: 'base', numeric: true })

function getSortGroup(name: string): number {
  const ch = name.normalize('NFC').trim().charAt(0)
  if (!ch) return 3
  if (/[\uAC00-\uD7A3\u3131-\u318E]/.test(ch)) return 0 // 한글 (ㄱㄴㄷ)
  if (/[A-Za-z]/.test(ch)) return 1 // 영문 (ABC)
  if (/[0-9]/.test(ch)) return 2 // 숫자
  return 3
}

/**
 * Consistent Korean-first natural sort across People, Albums, Folders, and dropdowns:
 * Korean (ㄱㄴㄷ) -> English (ABC) -> Numbers (natural order) -> Symbols.
 */
export function compareKoreanNames(a: string, b: string): number {
  const ga = getSortGroup(a)
  const gb = getSortGroup(b)
  if (ga !== gb) return ga - gb
  return koNameCollator.compare(a, b)
}
