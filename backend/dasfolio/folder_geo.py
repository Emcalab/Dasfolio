"""Tier-3 folder-based location resolver:
1) Same-folder / same-day EXIF GPS majority consensus propagation
2) Curated Korean + English folder-name place dictionary matching

Runs 100% offline with zero GPU cost BEFORE any pixel-based GeoCLIP estimation,
and NEVER overwrites real EXIF GPS (`exif`) or time-interpolated GPS (`inferred_time`).
"""

from __future__ import annotations

import re
import unicodedata
from collections import Counter
from dataclasses import dataclass
from statistics import median
from typing import Any

from .db import Database, utcnow_iso
from .geocoder import KR_DISTRICTS, PlaceResult, get_geocoder


@dataclass(frozen=True)
class FolderPlaceEntry:
    keywords: tuple[str, ...]  # Korean or English aliases
    lat: float
    lon: float
    place: PlaceResult
    specificity: int  # 3 = city/district/landmark, 2 = province/state, 1 = country
    strict_token: bool = False  # True for short/ambiguous tokens requiring exact token match


def _build_folder_place_entries() -> list[FolderPlaceEntry]:
    entries: list[FolderPlaceEntry] = []

    # 1) South Korea cities & famous districts from KR_DISTRICTS (high specificity = 3)
    # Use clean city/county names (avoid generic 구 names like 중구/서구/동구/남구/북구 that collide!)
    generic_gu = {"중구", "서구", "동구", "남구", "북구", "강서구", "고성군"}
    seen_kw: set[str] = set()
    for lat, lon, admin1, admin2, admin1_en, admin2_en in KR_DISTRICTS:
        if admin2 in generic_gu:
            continue
        # Strip trailing 시/군/구/읍/면 for natural folder names like "강릉여행", "수원_화성", "가평_아난티"
        base_short = admin2.split()[0]
        if len(base_short) >= 3 and base_short[-1] in ("시", "군", "구", "읍", "면"):
            stem = base_short[:-1]
        else:
            stem = base_short
        if len(stem) < 2 or stem in seen_kw or stem in ("광주", "강서", "고성"):
            # Skip ambiguous names handled explicitly below
            continue
        seen_kw.add(stem)
        kws = [admin2, stem]
        if " " in admin2:
            sub = admin2.split()[-1]
            if len(sub) >= 3 and sub[-1] in ("구", "읍", "면"):
                kws.append(sub[:-1])
            elif len(sub) >= 2:
                kws.append(sub)
        en_tok = admin2_en.split()[0].lower()
        if len(en_tok) >= 4:
            kws.append(en_tok)
        entries.append(
            FolderPlaceEntry(
                keywords=tuple(dict.fromkeys(kws)),
                lat=lat,
                lon=lon,
                place=PlaceResult(
                    country="대한민국",
                    admin1=admin1,
                    admin2=admin2,
                    locality="",
                    display=f"대한민국 > {admin1} > {admin2}",
                    aliases_en=f"South Korea {admin1_en} {admin2_en}",
                ),
                specificity=3,
            )
        )

    # 2) Major Korean provinces / metro cities & landmarks
    curated: list[tuple[tuple[str, ...], float, float, str, str, str, str, int, bool]] = [
        # (keywords, lat, lon, country, admin1, admin2, aliases_en, specificity, strict_token)
        # Korea
        (("서울", "서울시", "서울특별시", "seoul"), 37.5665, 126.9780, "대한민국", "서울특별시", "", "South Korea Seoul", 2, False),
        (("부산", "부산시", "부산광역시", "해운대", "광안리", "busan"), 35.1796, 129.0756, "대한민국", "부산광역시", "", "South Korea Busan", 2, False),
        (("제주", "제주도", "제주특별자치도", "jeju"), 33.4996, 126.5312, "대한민국", "제주특별자치도", "", "South Korea Jeju", 2, False),
        (("인천", "인천시", "인천공항", "영종도", "송도", "incheon"), 37.4563, 126.7052, "대한민국", "인천광역시", "", "South Korea Incheon", 2, False),
        (("대구", "대구시", "대구광역시", "daegu"), 35.8714, 128.6014, "대한민국", "대구광역시", "", "South Korea Daegu", 2, False),
        (("대전", "대전시", "대전광역시", "daejeon"), 36.3504, 127.3845, "대한민국", "대전광역시", "", "South Korea Daejeon", 2, False),
        (("광주광역시", "gwangju"), 35.1595, 126.8526, "대한민국", "광주광역시", "", "South Korea Gwangju", 2, False),
        (("울산", "울산시", "울산광역시", "ulsan"), 35.5384, 129.3114, "대한민국", "울산광역시", "", "South Korea Ulsan", 2, False),
        (("강원도", "강원특별자치도", "gangwon"), 37.8228, 128.1555, "대한민국", "강원특별자치도", "", "South Korea Gangwon", 2, False),
        (("경기도", "gyeonggi"), 37.4138, 127.5183, "대한민국", "경기도", "", "South Korea Gyeonggi", 2, False),
        (("분당", "판교", "bundang", "pangyo"), 37.3827, 127.1189, "대한민국", "경기도", "성남시 분당구", "South Korea Bundang Seongnam", 3, False),
        (("방화수류정", "장안문", "수원화성"), 37.2872, 127.0189, "대한민국", "경기도", "수원시", "South Korea Suwon", 3, False),
        (("에버랜드", "용인"), 37.2939, 127.2026, "대한민국", "경기도", "용인시", "South Korea Yongin", 3, False),
        (("남이섬", "아난티코드", "가평"), 37.8315, 127.5096, "대한민국", "경기도", "가평군", "South Korea Gapyeong", 3, False),
        (("경복궁", "북촌", "삼청동", "인사동", "광화문"), 37.5796, 126.9770, "대한민국", "서울특별시", "종로구", "South Korea Seoul Jongno", 3, False),
        (("남산", "명동", "을지로"), 37.5636, 126.9975, "대한민국", "서울특별시", "중구", "South Korea Seoul Jung", 3, False),
        (("이태원", "한남동", "용산"), 37.5326, 126.9905, "대한민국", "서울특별시", "용산구", "South Korea Seoul Yongsan", 3, False),
        (("성수동", "서울숲", "성수"), 37.5446, 127.0559, "대한민국", "서울특별시", "성동구", "South Korea Seoul Seongdong", 3, False),
        (("홍대", "연남동", "망원동", "합정"), 37.5563, 126.9220, "대한민국", "서울특별시", "마포구", "South Korea Seoul Mapo", 3, False),
        (("잠실", "롯데월드", "석촌호수", "올림픽공원"), 37.5145, 127.1059, "대한민국", "서울특별시", "송파구", "South Korea Seoul Songpa", 3, False),
        (("여의도", "더현대"), 37.5219, 126.9245, "대한민국", "서울특별시", "영등포구", "South Korea Seoul Yeongdeungpo", 3, False),
        # Japan
        (("오키나와", "만좌모", "추라우미", "츄라우미", "아메리칸빌리지", "나하", "okinawa", "naha"), 26.2124, 127.6809, "일본", "오키나와", "나하(오키나와)", "Japan Okinawa Naha", 3, False),
        (("마쓰야마", "마츠야마", "바이신지", "도고온천", "에히메", "matsuyama", "ehime"), 33.8392, 132.7657, "일본", "에히메", "마쓰야마", "Japan Ehime Matsuyama", 3, False),
        (("도쿄", "동경", "신주쿠", "시부야", "긴자", "아사쿠사", "오다이바", "디즈니랜드", "tokyo", "shinjuku", "shibuya"), 35.6762, 139.6503, "일본", "도쿄", "도쿄", "Japan Tokyo", 3, False),
        (("오사카", "도톤보리", "유니버셜", "난바", "우메다", "osaka"), 34.6937, 135.5023, "일본", "오사카", "오사카", "Japan Osaka", 3, False),
        (("교토", "아라시야마", "기온", "후시미이나리", "kyoto"), 35.0116, 135.7681, "일본", "교토", "교토", "Japan Kyoto", 3, False),
        (("후쿠오카", "하카타", "텐진", "유후인", "벳푸", "fukuoka", "yufuin"), 33.5902, 130.4017, "일본", "후쿠오카", "후쿠오카", "Japan Fukuoka", 3, False),
        (("삿포로", "홋카이도", "훗카이도", "오타루", "비에이", "후라노", "노보리베츠", "sapporo", "hokkaido", "otaru"), 43.0618, 141.3545, "일본", "홋카이도", "삿포로", "Japan Hokkaido Sapporo", 3, False),
        (("나고야", "다카야마", "시라카와고", "nagoya"), 35.1815, 136.9066, "일본", "아이치", "나고야", "Japan Nagoya", 3, False),
        (("고베", "kobe"), 34.6901, 135.1955, "일본", "효고", "고베", "Japan Kobe", 3, False),
        (("요코하마", "가마쿠라", "하코네", "yokohama", "hakone", "kamakura"), 35.4437, 139.6380, "일본", "가나가와", "요코하마", "Japan Yokohama", 3, False),
        (("구마모토", "아소", "나가사키", "kumamoto", "nagasaki"), 32.8032, 130.7079, "일본", "구마모토", "구마모토", "Japan Kumamoto", 3, False),
        (("가나자와", "다카마쓰", "다카마츠", "kanazawa", "takamatsu"), 36.5613, 136.6562, "일본", "이시카와", "가나자와", "Japan Kanazawa", 3, False),
        (("일본", "japan"), 35.6762, 139.6503, "일본", "", "", "Japan", 1, False),
        # Europe
        (("파리", "에펠탑", "루브르", "몽마르트", "베르사유", "paris"), 48.8566, 2.3522, "프랑스", "파리(일드프랑스)", "파리", "France Paris", 3, False),
        (("니스", "남프랑스", "마르세유", "리옹", "스트라스부르", "콜마르"), 43.7102, 7.2620, "프랑스", "프로방스", "니스", "France Nice", 3, False),
        (("프랑스", "france"), 48.8566, 2.3522, "프랑스", "", "", "France", 1, False),
        (("로마", "콜로세움", "트레비", "판테온", "rome", "roma"), 41.9028, 12.4964, "이탈리아", "로마(라치오)", "로마", "Italy Rome", 3, False),
        (("바티칸", "vatican"), 41.9029, 12.4534, "바티칸", "바티칸", "", "Vatican City", 3, False),
        (("피렌체", "플로렌스", "토스카나", "florence", "firenze"), 43.7696, 11.2558, "이탈리아", "토스카나", "피렌체", "Italy Florence", 3, False),
        (("베네치아", "베니스", "부라노", "venice", "venezia"), 45.4408, 12.3155, "이탈리아", "베네토", "베네치아", "Italy Venice", 3, False),
        (("밀라노", "milan", "milano"), 45.4642, 9.1900, "이탈리아", "롬바르디아", "밀라노", "Italy Milan", 3, False),
        (("나폴리", "포지타노", "아말피", "소렌토", "카프리", "폼페이", "naples", "positano", "amalfi"), 40.8518, 14.2681, "이탈리아", "나폴리·아말피", "나폴리", "Italy Naples Amalfi", 3, False),
        (("돌로미티", "친퀘테레", "이탈리아", "이태리", "italy"), 41.9028, 12.4964, "이탈리아", "", "", "Italy", 1, False),
        (("인터라켄", "융프라우", "그린델발트", "라우터브루넨", "interlaken", "jungfrau", "grindelwald"), 46.6863, 7.8632, "스위스", "베른", "인터라켄", "Switzerland Interlaken", 3, False),
        (("루체른", "리기산", "필라투스", "lucerne", "luzern"), 47.0502, 8.3093, "스위스", "루체른", "루체른", "Switzerland Lucerne", 3, False),
        (("취리히", "zurich"), 47.3769, 8.5417, "스위스", "취리히", "취리히", "Switzerland Zurich", 3, False),
        (("체르마트", "마터호른", "zermatt"), 46.0207, 7.7491, "스위스", "발레", "체르마트", "Switzerland Zermatt", 3, False),
        (("스위스", "switzerland", "swiss"), 46.8182, 8.2275, "스위스", "", "", "Switzerland", 1, False),
        (("바르셀로나", "가우디", "사그라다", "몬세라트", "barcelona"), 41.3874, 2.1686, "스페인", "바르셀로나(카탈루냐)", "바르셀로나", "Spain Barcelona", 3, False),
        (("마드리드", "톨레도", "세고비아", "madrid"), 40.4168, -3.7038, "스페인", "마드리드", "마드리드", "Spain Madrid", 3, False),
        (("세비야", "그라나다", "론다", "말라가", "안달루시아", "seville", "granada"), 37.3891, -5.9845, "스페인", "안달루시아", "세비야", "Spain Seville", 3, False),
        (("스페인", "spain"), 40.4168, -3.7038, "스페인", "", "", "Spain", 1, False),
        (("런던", "london"), 51.5074, -0.1278, "영국", "런던", "런던", "UK London", 3, False),
        (("에든버러", "에딘버러", "스코틀랜드", "영국", "england", "scotland"), 51.5074, -0.1278, "영국", "", "", "United Kingdom", 1, False),
        (("프라하", "체스키크룸로프", "체스키", "prague"), 50.0755, 14.4378, "체코", "프라하", "프라하", "Czechia Prague", 3, False),
        (("체코", "czech"), 50.0755, 14.4378, "체코", "", "", "Czechia", 1, False),
        (("비엔나", "잘츠부르크", "할슈타트", "오스트리아", "vienna", "salzburg", "hallstatt", "austria"), 48.2082, 16.3738, "오스트리아", "비엔나", "비엔나", "Austria Vienna", 2, False),
        (("뮌헨", "퓌센", "노이슈반슈타인", "munich"), 48.1351, 11.5820, "독일", "바이에른", "뮌헨", "Germany Munich", 3, False),
        (("베를린", "프랑크푸르트", "하이델베르크", "독일", "berlin", "frankfurt", "germany"), 52.5200, 13.4050, "독일", "", "", "Germany", 1, False),
        (("암스테르담", "네덜란드", "amsterdam", "netherlands"), 52.3676, 4.9041, "네덜란드", "암스테르담", "암스테르담", "Netherlands Amsterdam", 3, False),
        (("리스본", "포르투", "포르투갈", "lisbon", "porto", "portugal"), 38.7223, -9.1393, "포르투갈", "리스본", "리스본", "Portugal Lisbon", 2, False),
        (("부다페스트", "헝가리", "budapest", "hungary"), 47.4979, 19.0402, "헝가리", "부다페스트", "부다페스트", "Hungary Budapest", 3, False),
        (("두브로브니크", "스플리트", "플리트비체", "크로아티아", "dubrovnik", "croatia"), 42.6507, 18.0944, "크로아티아", "두브로브니크", "", "Croatia Dubrovnik", 2, False),
        (("산토리니", "아테네", "그리스", "santorini", "athens", "greece"), 37.9838, 23.7275, "그리스", "아테네", "", "Greece Athens", 2, False),
        (("이스탄불", "카파도키아", "튀르키예", "터키", "istanbul", "turkey"), 41.0082, 28.9784, "튀르키예", "이스탄불", "이스탄불", "Turkey Istanbul", 2, False),
        (("아이슬란드", "레이캬비크", "iceland"), 64.1466, -21.9426, "아이슬란드", "레이캬비크", "", "Iceland Reykjavik", 2, False),
        # Americas & Oceania
        (("뉴욕", "맨해튼", "브루클린", "new york", "nyc", "manhattan"), 40.7128, -74.0060, "미국", "뉴욕", "뉴욕", "USA New York", 3, False),
        (("로스앤젤레스", "할리우드", "산타모니카", "디즈니랜드", "los angeles"), 34.0522, -118.2437, "미국", "캘리포니아", "로스앤젤레스", "USA Los Angeles", 3, False),
        (("샌프란시스코", "요세미티", "나파밸리", "san francisco", "yosemite"), 37.7749, -122.4194, "미국", "캘리포니아", "샌프란시스코", "USA San Francisco", 3, False),
        (("샌디에이고", "샌디에고", "san diego"), 32.7157, -117.1611, "미국", "캘리포니아", "샌디에이고", "USA San Diego", 3, False),
        (("라스베이거스", "라스베가스", "그랜드캐년", "그랜드캐니언", "엔텔로프", "las vegas", "grand canyon"), 36.1699, -115.1398, "미국", "네바다", "라스베이거스", "USA Las Vegas", 3, False),
        (("하와이", "호놀룰루", "와이키키", "마우이", "오아후", "hawaii", "honolulu", "maui"), 21.3069, -157.8583, "미국", "하와이", "호놀룰루(하와이)", "USA Hawaii Honolulu", 3, False),
        (("시애틀", "seattle"), 47.6062, -122.3321, "미국", "워싱턴", "시애틀", "USA Seattle", 3, False),
        (("시카고", "보스턴", "워싱턴DC", "캘리포니아", "미서부", "미동부", "미국", "california", "chicago", "boston"), 37.0902, -95.7129, "미국", "", "", "United States", 1, False),
        (("괌", "투몬", "guam"), 13.4443, 144.7937, "괌", "괌", "", "Guam", 2, True),
        (("사이판", "saipan"), 15.1850, 145.7467, "사이판", "사이판", "", "Saipan", 2, False),
        (("밴쿠버", "휘슬러", "빅토리아", "vancouver"), 49.2827, -123.1207, "캐나다", "브리티시컬럼비아", "밴쿠버", "Canada Vancouver", 3, False),
        (("밴프", "로키", "재스퍼", "캘거리", "banff", "calgary"), 51.1784, -115.5708, "캐나다", "앨버타", "밴프", "Canada Banff", 3, False),
        (("토론토", "나이아가라", "퀘벡", "몬트리올", "캐나다", "toronto", "quebec", "canada"), 43.6532, -79.3832, "캐나다", "", "", "Canada", 1, False),
        (("시드니", "sydney"), -33.8688, 151.2093, "호주", "뉴사우스웨일스", "시드니", "Australia Sydney", 3, False),
        (("멜버른", "멜번", "브리즈번", "골드코스트", "케언즈", "호주", "melbourne", "brisbane", "australia"), -33.8688, 151.2093, "호주", "", "", "Australia", 1, False),
        (("오클랜드", "퀸스타운", "뉴질랜드", "auckland", "queenstown", "new zealand"), -36.8485, 174.7633, "뉴질랜드", "", "", "New Zealand", 1, False),
        # Asia
        (("타이베이", "타이페이", "가오슝", "지우펀", "대만", "타이완", "taipei", "taiwan"), 25.0330, 121.5654, "대만", "타이베이", "타이베이", "Taiwan Taipei", 2, False),
        (("홍콩", "침사추이", "hong kong", "hongkong"), 22.3193, 114.1694, "홍콩", "홍콩", "", "Hong Kong", 2, False),
        (("마카오", "macau", "macao"), 22.1987, 113.5439, "마카오", "마카오", "", "Macau", 2, False),
        (("싱가포르", "싱가폴", "센토사", "singapore"), 1.3521, 103.8198, "싱가포르", "싱가포르", "", "Singapore", 2, False),
        (("방콕", "파타야", "bangkok"), 13.7563, 100.5018, "태국", "방콕", "방콕", "Thailand Bangkok", 3, False),
        (("치앙마이", "푸켓", "푸껫", "끄라비", "태국", "chiang mai", "phuket", "thailand"), 13.7563, 100.5018, "태국", "", "", "Thailand", 1, False),
        (("다낭", "호이안", "바나힐", "da nang", "danang", "hoi an"), 16.0544, 108.2022, "베트남", "다낭", "다낭", "Vietnam Da Nang", 3, False),
        (("나트랑", "냐짱", "푸꾸옥", "하노이", "하롱베이", "호치민", "호찌민", "달랏", "베트남", "nha trang", "phu quoc", "hanoi", "vietnam"), 16.0544, 108.2022, "베트남", "", "", "Vietnam", 1, False),
        (("발리", "우붓", "인도네시아", "bali", "ubud"), -8.4095, 115.1889, "인도네시아", "발리", "발리", "Indonesia Bali", 3, False),
        (("세부", "보홀", "보라카이", "마닐라", "필리핀", "cebu", "bohol", "boracay", "philippines"), 10.3157, 123.8854, "필리핀", "세부", "세부", "Philippines Cebu", 2, False),
        (("코타키나발루", "쿠알라룸푸르", "말레이시아", "kota kinabalu", "malaysia"), 5.9804, 116.0735, "말레이시아", "사바", "코타키나발루", "Malaysia", 2, False),
        (("상하이", "상해", "베이징", "북경", "칭다오", "장가계", "중국", "shanghai", "beijing", "china"), 31.2304, 121.4737, "중국", "", "", "China", 1, False),
        (("두바이", "아부다비", "dubai"), 25.2048, 55.2708, "아랍에미리트", "두바이", "두바이", "UAE Dubai", 3, False),
    ]

    for kws, lat, lon, country, admin1, admin2, aliases_en, spec, strict in curated:
        parts = [p for p in (country, admin1, admin2) if p]
        # Avoid repeating identical admin1/admin2
        dedup_parts = [p for i, p in enumerate(parts) if i == 0 or p != parts[i - 1]]
        entries.append(
            FolderPlaceEntry(
                keywords=kws,
                lat=lat,
                lon=lon,
                place=PlaceResult(
                    country=country,
                    admin1=admin1,
                    admin2=admin2,
                    locality="",
                    display=" > ".join(dedup_parts),
                    aliases_en=aliases_en,
                ),
                specificity=spec,
                strict_token=strict,
            )
        )

    return entries


FOLDER_PLACE_ENTRIES: list[FolderPlaceEntry] = _build_folder_place_entries()

_TOKEN_SPLIT_RE = re.compile(r"[/\\_\-\s\(\)\[\]\{\},.~!@#&+=0-9]+")


def match_folder_place(dir_path: str | None, storage_name: str | None = None) -> FolderPlaceEntry | None:
    """Match the most specific place encoded in a folder's path hierarchy.

    Scans path segments from deepest (closest to the photo) upward so subfolder names
    like `202510_오키나와/만좌모` override broader parent folders like `여행`.
    """
    raw_segments: list[str] = []
    if dir_path:
        norm = unicodedata.normalize("NFC", dir_path)
        raw_segments.extend(seg for seg in norm.replace("\\", "/").split("/") if seg.strip())
    if storage_name:
        norm_st = unicodedata.normalize("NFC", storage_name).strip()
        if norm_st:
            raw_segments.insert(0, norm_st)

    if not raw_segments:
        return None

    # Score candidates by (depth_idx, specificity, keyword_length) so deeper & more specific wins
    best_entry: FolderPlaceEntry | None = None
    best_score: tuple[int, int, int] = (-1, -1, -1)

    for depth_idx, seg in enumerate(raw_segments):
        seg_low = seg.lower()
        tokens = [t for t in _TOKEN_SPLIT_RE.split(seg_low) if t]
        token_set = set(tokens)

        for entry in FOLDER_PLACE_ENTRIES:
            for kw in entry.keywords:
                kw_norm = unicodedata.normalize("NFC", kw).lower()
                is_ascii = kw_norm.isascii()
                matched = False
                if entry.strict_token or (is_ascii and len(kw_norm) <= 4):
                    matched = kw_norm in token_set
                elif is_ascii:
                    # ASCII word boundary match (handles multi-word like "new york")
                    matched = bool(re.search(rf"(?<![a-z]){re.escape(kw_norm)}(?![a-z])", seg_low))
                else:
                    # Korean keyword (>=2 chars): exact token or natural compound (e.g. 강릉여행, 오키나와2박)
                    if kw_norm in token_set:
                        matched = True
                    elif len(kw_norm) >= 2:
                        for tok in tokens:
                            if kw_norm in tok:
                                # Guard against matching inside a completely unrelated longer Korean word
                                # Allow if token starts/ends with kw or kw is >= 3 chars
                                if tok.startswith(kw_norm) or tok.endswith(kw_norm) or len(kw_norm) >= 3:
                                    matched = True
                                    break
                if matched:
                    score = (depth_idx, entry.specificity, len(kw_norm))
                    if score > best_score:
                        best_score = score
                        best_entry = entry

    return best_entry


def _write_inferred_folder_place(
    db: Database,
    conn: Any,
    mid: int,
    lat: float,
    lon: float,
    conf: float,
    place: PlaceResult,
    now: str,
) -> None:
    conn.execute(
        """
        UPDATE media_items SET
            gps_lat = ?, gps_lon = ?, gps_source = 'inferred_folder',
            gps_confidence = ?,
            place_country = ?, place_admin1 = ?, place_admin2 = ?,
            place_locality = ?, place_display = ?, place_aliases_en = ?,
            updated_at = ?
        WHERE id = ? AND (gps_lat IS NULL OR gps_source = 'inferred_folder')
        """,
        (
            round(lat, 5),
            round(lon, 5),
            round(conf, 3),
            place.country or None,
            place.admin1 or None,
            place.admin2 or None,
            place.locality or None,
            place.display or None,
            place.aliases_en or None,
            now,
            mid,
        ),
    )
    conn.execute(
        "DELETE FROM media_tags WHERE media_id = ? AND source = 'inferred_folder'",
        (mid,),
    )
    if place.country:
        c_id = db.attach_tag(conn, mid, place.country, "place", "inferred_folder", conf)
        if place.admin1:
            a1_id = db.attach_tag(
                conn, mid, place.admin1, "place", "inferred_folder", conf, parent_id=c_id
            )
            if place.admin2:
                db.attach_tag(
                    conn, mid, place.admin2, "place", "inferred_folder", conf, parent_id=a1_id
                )
    db.refresh_fts_for_media(conn, mid)


def run_folder_location_inference(
    db: Database,
    storage_id: int | None = None,
    min_majority_ratio: float = 0.60,
    match_storage_name: bool = True,
) -> dict[str, int]:
    """Infer locations for GPS-less photos using:
    1) Same-folder / same-day EXIF GPS majority consensus (`conf = 0.95`)
    2) Folder-name place dictionary matching (`conf = 0.90`)

    Strictly preserves `exif` and `inferred_time` GPS records.
    """
    where_st = " AND m.storage_id = ?" if storage_id is not None else ""
    params: list[Any] = [storage_id] if storage_id is not None else []

    with db.read() as conn:
        st_rows = conn.execute("SELECT id, name FROM storages").fetchall()
        storage_names = {int(r["id"]): str(r["name"] or "") for r in st_rows}

        exif_rows = conn.execute(
            f"""
            SELECT m.storage_id, m.dir_path, m.capture_year, m.capture_month, m.capture_day,
                   m.gps_lat, m.gps_lon, m.place_country, m.place_admin1
            FROM media_items m
            WHERE m.is_missing = 0 AND m.hidden = 0
              AND m.gps_source = 'exif'
              AND m.gps_lat IS NOT NULL AND m.gps_lon IS NOT NULL
              AND m.place_country IS NOT NULL
              {where_st}
            """,
            params,
        ).fetchall()

        target_rows = conn.execute(
            f"""
            SELECT m.id, m.storage_id, m.dir_path, m.capture_year, m.capture_month, m.capture_day
            FROM media_items m
            WHERE m.is_missing = 0 AND m.hidden = 0
              AND m.index_stage = 'geocoded' AND m.index_error IS NULL
              AND m.gps_lat IS NULL
              {where_st}
            """,
            params,
        ).fetchall()

    if not target_rows:
        return {"scanned": 0, "by_folder_consensus": 0, "by_folder_name": 0, "total_inferred": 0}

    # Build consensus maps:
    # 1) (storage_id, dir_path, year, month, day) -> [(country, admin1, lat, lon)]
    # 2) (storage_id, dir_path) -> [(country, admin1, lat, lon)]
    by_folder_day: dict[tuple[int, str, int, int, int], list[tuple[str, str, float, float]]] = {}
    by_folder: dict[tuple[int, str], list[tuple[str, str, float, float]]] = {}

    for r in exif_rows:
        sid = int(r["storage_id"])
        dp = str(r["dir_path"] or "")
        entry = (
            str(r["place_country"]),
            str(r["place_admin1"] or ""),
            float(r["gps_lat"]),
            float(r["gps_lon"]),
        )
        by_folder.setdefault((sid, dp), []).append(entry)
        if r["capture_year"] and r["capture_month"] and r["capture_day"]:
            dkey = (sid, dp, int(r["capture_year"]), int(r["capture_month"]), int(r["capture_day"]))
            by_folder_day.setdefault(dkey, []).append(entry)

    geocoder = get_geocoder()

    def _compute_consensus(
        samples: list[tuple[str, str, float, float]],
    ) -> tuple[float, float, PlaceResult] | None:
        if not samples:
            return None
        counts = Counter((s[0], s[1]) for s in samples)
        top_key, top_cnt = counts.most_common(1)[0]
        if (top_cnt / len(samples)) < min_majority_ratio:
            return None
        matching = [s for s in samples if (s[0], s[1]) == top_key]
        med_lat = float(median(s[2] for s in matching))
        med_lon = float(median(s[3] for s in matching))
        pl = geocoder.lookup(med_lat, med_lon)
        if pl is None:
            return None
        return med_lat, med_lon, pl

    day_consensus_cache: dict[tuple[int, str, int, int, int], tuple[float, float, PlaceResult] | None] = {}
    folder_consensus_cache: dict[tuple[int, str], tuple[float, float, PlaceResult] | None] = {}
    folder_name_cache: dict[tuple[int, str], FolderPlaceEntry | None] = {}

    updates: list[tuple[int, float, float, float, PlaceResult, str]] = []
    for r in target_rows:
        mid = int(r["id"])
        sid = int(r["storage_id"])
        dp = str(r["dir_path"] or "")

        # 3A-1: Same folder + same capture day EXIF consensus
        chosen: tuple[float, float, PlaceResult] | None = None
        if r["capture_year"] and r["capture_month"] and r["capture_day"]:
            dkey = (sid, dp, int(r["capture_year"]), int(r["capture_month"]), int(r["capture_day"]))
            if dkey not in day_consensus_cache:
                day_consensus_cache[dkey] = _compute_consensus(by_folder_day.get(dkey, []))
            chosen = day_consensus_cache[dkey]

        # 3A-2: Same folder overall EXIF consensus
        if chosen is None:
            fkey = (sid, dp)
            if fkey not in folder_consensus_cache:
                folder_consensus_cache[fkey] = _compute_consensus(by_folder.get(fkey, []))
            chosen = folder_consensus_cache[fkey]

        if chosen is not None:
            lat, lon, pl = chosen
            updates.append((mid, lat, lon, 0.95, pl, "consensus"))
            continue

        # 3B: Folder-name place dictionary
        fkey = (sid, dp)
        if fkey not in folder_name_cache:
            folder_name_cache[fkey] = match_folder_place(
                dp, storage_names.get(sid) if match_storage_name else None
            )
        matched_entry = folder_name_cache[fkey]
        if matched_entry is not None:
            updates.append((mid, matched_entry.lat, matched_entry.lon, 0.90, matched_entry.place, "name"))

    by_consensus = 0
    by_name = 0
    if updates:
        now = utcnow_iso()
        with db.write() as conn:
            for mid, lat, lon, conf, pl, kind in updates:
                _write_inferred_folder_place(db, conn, mid, lat, lon, conf, pl, now)
                if kind == "consensus":
                    by_consensus += 1
                else:
                    by_name += 1

    return {
        "scanned": len(target_rows),
        "by_folder_consensus": by_consensus,
        "by_folder_name": by_name,
        "total_inferred": by_consensus + by_name,
    }
