"""Korean/English hierarchical geographic & camera query expansion for smart local search."""

from __future__ import annotations

import functools
import re
import unicodedata

# Parent/concept -> descendant & alias terms (case-insensitive substring + FTS expansion)
QUERY_EXPANSIONS: dict[str, tuple[str, ...]] = {
    # 일본 (Japan & major prefectures/cities/islands)
    "일본": (
        "일본", "japan",
        "도쿄", "tokyo", "신주쿠", "shinjuku", "시부야", "shibuya", "긴자", "아사쿠사",
        "오사카", "osaka", "교토", "kyoto", "고베", "kobe", "나라", "nara", "간사이", "kansai",
        "오키나와", "okinawa", "나하", "naha", "이시가키", "ishigaki", "미야코지마", "miyako",
        "후쿠오카", "fukuoka", "규슈", "큐슈", "kyushu", "유후인", "yufuin", "벳푸", "beppu", "나가사키", "구마모토",
        "삿포로", "sapporo", "홋카이도", "북해도", "hokkaido", "오타루", "otaru", "하코다테", "비에이", "후라노",
        "나고야", "nagoya", "요코하마", "yokohama", "하코네", "hakone", "가마쿠라", "닛코",
        "가나자와", "kanazawa", "히로시마", "hiroshima", "다카마쓰", "마쓰야마", "센다이", "아오모리", "후지산", "fuji",
    ),
    "japan": (
        "japan", "일본", "tokyo", "도쿄", "osaka", "오사카", "kyoto", "교토",
        "okinawa", "오키나와", "naha", "나하", "fukuoka", "후쿠오카",
        "sapporo", "삿포로", "hokkaido", "홋카이도", "otaru", "오타루",
        "nagoya", "나고야", "yokohama", "요코하마", "kobe", "고베", "nara", "나라", "hakone", "하코네",
    ),
    "오키나와": ("오키나와", "okinawa", "나하", "naha", "이시가키", "미야코지마", "츄라우미"),
    "okinawa": ("okinawa", "오키나와", "naha", "나하"),
    "도쿄": ("도쿄", "tokyo", "신주쿠", "shinjuku", "시부야", "shibuya", "긴자", "아사쿠사", "하라주쿠", "오다이바"),
    "오사카": ("오사카", "osaka", "도톤보리", "난바", "우메다", "유니버설"),
    "교토": ("교토", "kyoto", "아라시야마", "기온", "후시미"),
    "후쿠오카": ("후쿠오카", "fukuoka", "하카타", "텐진", "다자이후"),
    "홋카이도": ("홋카이도", "북해도", "hokkaido", "삿포로", "sapporo", "오타루", "otaru", "비에이", "후라노", "하코다테"),
    "북해도": ("북해도", "홋카이도", "hokkaido", "삿포로", "sapporo", "오타루", "otaru", "비에이", "후라노"),
    "규슈": ("규슈", "큐슈", "kyushu", "후쿠오카", "유후인", "벳푸", "나가사키", "구마모토", "가고시마"),

    # 대한민국 (South Korea & major regions)
    "한국": (
        "대한민국", "한국", "korea", "서울", "seoul", "부산", "busan", "제주", "jeju", "서귀포",
        "인천", "incheon", "대구", "대전", "광주", "울산", "세종", "경기", "강원", "강릉", "속초", "춘천", "양양",
        "충북", "충남", "전북", "전주", "전남", "여수", "순천", "경북", "경주", "포항", "안동", "경남", "통영", "거제", "남해",
    ),
    "국내": (
        "대한민국", "한국", "서울", "부산", "제주", "서귀포", "인천", "대구", "대전", "광주", "울산",
        "경기", "강원", "강릉", "속초", "전주", "여수", "경주", "통영", "거제", "남해",
    ),
    "대한민국": ("대한민국", "한국", "korea", "서울", "부산", "제주", "인천", "경기", "강원", "경주", "여수", "전주"),
    "서울": ("서울", "서울특별시", "seoul", "강남", "종로", "명동", "홍대", "마포", "성수", "이태원", "용산", "잠실", "송파", "여의도"),
    "부산": ("부산", "부산광역시", "busan", "해운대", "광안리", "서면", "남포동", "기장", "영도"),
    "제주": ("제주", "제주특별자치도", "제주시", "서귀포", "서귀포시", "jeju", "seogwipo", "한라산", "성산", "애월", "협재", "우도", "함덕"),
    "제주도": ("제주", "제주특별자치도", "제주시", "서귀포", "서귀포시", "jeju", "seogwipo", "한라산", "성산", "애월", "협재", "우도"),
    "강원": ("강원", "강원특별자치도", "강릉", "속초", "춘천", "양양", "평창", "원주", "삼척", "동해", "고성"),
    "강원도": ("강원", "강원특별자치도", "강릉", "속초", "춘천", "양양", "평창", "원주", "삼척", "동해"),

    # 미국 (USA)
    "미국": (
        "미국", "usa", "united states", "america",
        "뉴욕", "new york", "nyc", "맨해튼", "브루클린",
        "로스앤젤레스", "los angeles", "샌프란시스코", "san francisco", "캘리포니아", "california",
        "하와이", "hawaii", "호놀룰루", "honolulu", "마우이", "maui", "오아후", "와이키키",
        "시애틀", "seattle", "라스베이거스", "las vegas", "시카고", "chicago",
        "보스턴", "boston", "워싱턴", "샌디에이고", "요세미티", "그랜드캐니언", "알래스카",
    ),
    "하와이": ("하와이", "hawaii", "호놀룰루", "honolulu", "마우이", "maui", "오아후", "와이키키", "waikiki"),
    "뉴욕": ("뉴욕", "new york", "nyc", "맨해튼", "manhattan", "브루클린", "brooklyn"),

    # 유럽 (Europe)
    "유럽": (
        "유럽", "europe",
        "프랑스", "france", "파리", "paris", "니스", "nice", "리옹",
        "영국", "uk", "united kingdom", "런던", "london", "에든버러",
        "이탈리아", "italy", "로마", "rome", "피렌체", "florence", "베네치아", "베니스", "venice", "밀라노", "milan", "나폴리", "아말피", "돌로미티",
        "스페인", "spain", "바르셀로나", "barcelona", "마드리드", "madrid", "세비야", "그라나다",
        "독일", "germany", "베를린", "berlin", "뮌헨", "munich", "프랑크푸르트",
        "스위스", "switzerland", "취리히", "zurich", "인터라켄", "interlaken", "루체른", "lucerne", "체르마트", "그린델발트", "융프라우",
        "오스트리아", "austria", "비엔나", "vienna", "잘츠부르크", "할슈타트",
        "체코", "czech", "프라하", "prague",
        "네덜란드", "netherlands", "암스테르담", "amsterdam",
        "포르투갈", "portugal", "리스본", "lisbon", "포르투", "porto",
        "그리스", "greece", "산토리니", "santorini", "아테네",
        "크로아티아", "croatia", "두브로브니크", "헝가리", "부다페스트", "벨기에", "아이슬란드", "레이캬비크",
        "노르웨이", "스웨덴", "핀란드", "덴마크", "튀르키예", "터키", "이스탄불",
    ),
    "프랑스": ("프랑스", "france", "파리", "paris", "니스", "nice", "몽생미셸", "리옹", "프로방스"),
    "이탈리아": ("이탈리아", "italy", "로마", "rome", "피렌체", "florence", "베네치아", "베니스", "venice", "밀라노", "milan", "나폴리", "돌로미티"),
    "스위스": ("스위스", "switzerland", "취리히", "zurich", "인터라켄", "interlaken", "루체른", "lucerne", "체르마트", "융프라우", "그린델발트"),
    "스페인": ("스페인", "spain", "바르셀로나", "barcelona", "마드리드", "madrid", "세비야", "그라나다"),
    "영국": ("영국", "uk", "런던", "london", "에든버러", "edinburgh"),
    "독일": ("독일", "germany", "베를린", "berlin", "뮌헨", "munich", "프랑크푸르트"),

    # 동남아 / 아시아 / 오세아니아
    "동남아": (
        "베트남", "vietnam", "다낭", "하노이", "호찌민", "나트랑", "호이안", "푸꾸옥",
        "태국", "thailand", "방콕", "치앙마이", "푸켓", "파타야",
        "싱가포르", "singapore", "인도네시아", "발리", "bali",
        "필리핀", "세부", "cebu", "보라카이", "보홀",
        "말레이시아", "코타키나발루", "쿠알라룸푸르", "라오스", "캄보디아",
    ),
    "베트남": ("베트남", "vietnam", "다낭", "da nang", "하노이", "hanoi", "호찌민", "나트랑", "호이안", "푸꾸옥"),
    "태국": ("태국", "thailand", "방콕", "bangkok", "치앙마이", "chiang mai", "푸켓", "phuket"),
    "대만": ("대만", "타이완", "taiwan", "타이베이", "taipei", "가오슝", "지우펀", "단수이"),
    "홍콩": ("홍콩", "hong kong", "마카오", "macau", "침사추이"),
    "중국": ("중국", "china", "베이징", "beijing", "상하이", "shanghai", "청두", "칭다오", "장가계"),
    "호주": ("호주", "australia", "시드니", "sydney", "멜버른", "melbourne", "브리즈번", "골드코스트"),
    "뉴질랜드": ("뉴질랜드", "new zealand", "오클랜드", "auckland", "퀸스타운", "queenstown"),
    "캐나다": ("캐나다", "canada", "밴쿠버", "vancouver", "토론토", "toronto", "밴프", "banff", "퀘벡"),
    "발리": ("발리", "bali", "우붓", "ubud", "덴파사르", "denpasar", "인도네시아"),

    # 카메라 / 촬영 별칭
    "소니": ("소니", "sony", "ilce", "dsc-rx"),
    "캐논": ("캐논", "canon", "eos"),
    "니콘": ("니콘", "nikon", "nikkor"),
    "후지": ("후지", "fuji", "fujifilm"),
    "후지필름": ("후지", "fuji", "fujifilm"),
    "라이카": ("라이카", "leica"),
    "리코": ("리코", "ricoh", "gr iii", "gr ii"),
    "아이폰": ("아이폰", "iphone", "apple"),
    "필름": ("필름", "film", "scan", "스캔", "kodak", "portra", "fuji"),
    "스냅": ("스냅", "snap", "스냅사진"),
    "흑백": ("흑백", "bw", "b&w", "monochrome", "mono"),
}


def normalize_query_text(q: str) -> str:
    return unicodedata.normalize("NFC", q).strip()


def expand_search_token(token: str) -> list[str]:
    """Return deduplicated normalized search terms for a single user token."""
    clean = normalize_query_text(token).replace('"', "").strip()
    if not clean:
        return []
    key = clean.lower()
    expanded = QUERY_EXPANSIONS.get(key)
    if not expanded:
        return [clean]
    seen: set[str] = set()
    out: list[str] = []
    for term in (clean, *expanded):
        t = normalize_query_text(term)
        tl = t.lower()
        if tl and tl not in seen:
            seen.add(tl)
            out.append(t)
    return out


@functools.lru_cache(maxsize=256)
def _compile_terms_cached(
    terms_delimited: str,
) -> tuple[tuple[str, ...], tuple[re.Pattern[str], ...]]:
    substring_terms: list[str] = []
    word_patterns: list[re.Pattern[str]] = []
    for t in terms_delimited.split("\x1f"):
        if not t:
            continue
        # Short ASCII codes (<= 3 chars, e.g., 'uk', 'usa', 'nyc', 'eos', 'bw') require word boundaries
        # so they never accidentally match inside extensions like '.jpg' or unrelated words.
        if t.isascii() and len(t) <= 3:
            word_patterns.append(re.compile(rf"(?<![a-z0-9]){re.escape(t)}(?![a-z0-9])"))
        else:
            substring_terms.append(t)
    return tuple(substring_terms), tuple(word_patterns)


def dasfolio_contains_any(text: str | None, terms_delimited: str) -> int:
    """SQLite scalar UDF: NFC-normalizes text (fixing macOS NFD Korean) and checks match."""
    if not text or not terms_delimited:
        return 0
    hay = unicodedata.normalize("NFC", text).lower()
    sub_terms, word_patterns = _compile_terms_cached(terms_delimited)
    for term in sub_terms:
        if term in hay:
            return 1
    for pat in word_patterns:
        if pat.search(hay):
            return 1
    return 0


def build_smart_search_sql(q: str) -> tuple[str, list[str]]:
    """
    Build a SQL WHERE clause + params for smart multi-token search:
    - Each space-separated token MUST match (AND across tokens).
    - Within each token, expanded geographic/camera synonyms match via OR.
    - Combines FTS5 prefix lookup + NFC-normalized substring match across
      filename, dir_path, place_display, place_aliases_en, camera_model,
      lens_model, storage name/root path, and tags.
    """
    norm_q = normalize_query_text(q)
    raw_tokens = [t.replace('"', "").strip() for t in norm_q.split() if t.strip()]
    if not raw_tokens:
        return "", []

    token_clauses: list[str] = []
    params: list[str] = []

    for tok in raw_tokens:
        is_hashtag = tok.startswith("#")
        clean_tok = tok.lstrip("#").strip() if is_hashtag else tok
        if not clean_tok:
            continue
        terms = expand_search_token(clean_tok)
        if not terms:
            continue

        terms_delim = "\x1f".join(t.lower() for t in terms)
        if is_hashtag:
            token_clauses.append(
                "("
                "m.id IN ("
                "SELECT mt.media_id FROM media_tags mt JOIN tags tg ON tg.id = mt.tag_id "
                "WHERE dasfolio_contains_any(tg.name, ?) = 1"
                ")"
                ")"
            )
            params.append(terms_delim)
            continue

        fts_expr = " OR ".join(f'"{t}"*' for t in terms)

        token_clauses.append(
            "("
            "m.id IN (SELECT media_id FROM media_fts WHERE media_fts MATCH ?) OR "
            "dasfolio_contains_any("
            "COALESCE(m.filename, '') || ' ' || COALESCE(m.dir_path, '') || ' ' || "
            "COALESCE(m.place_display, '') || ' ' || COALESCE(m.place_aliases_en, '') || ' ' || "
            "COALESCE(m.camera_model, '') || ' ' || COALESCE(m.lens_model, ''), ?"
            ") = 1 OR "
            "m.storage_id IN ("
            "SELECT st.id FROM storages st "
            "WHERE dasfolio_contains_any(COALESCE(st.name, '') || ' ' || COALESCE(st.root_abs_path, ''), ?) = 1"
            ") OR "
            "m.id IN ("
            "SELECT mt.media_id FROM media_tags mt JOIN tags tg ON tg.id = mt.tag_id "
            "WHERE dasfolio_contains_any(tg.name, ?) = 1"
            ")"
            ")"
        )
        params.extend([fts_expr, terms_delim, terms_delim, terms_delim])

    if not token_clauses:
        return "", []
    return "(" + " AND ".join(token_clauses) + ")", params
