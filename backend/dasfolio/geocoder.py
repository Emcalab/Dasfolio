"""100% offline Korean-first hierarchical reverse geocoder (KR districts + global GeoNames)."""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any

import numpy as np
from scipy.spatial import cKDTree


@dataclass(frozen=True)
class PlaceResult:
    country: str
    admin1: str
    admin2: str
    locality: str
    display: str
    aliases_en: str


# Comprehensive South Korea administrative districts (시·도 / 시·군·구) with accurate centroids
# Format: (lat, lon, admin1_ko, admin2_ko, admin1_en, admin2_en)
KR_DISTRICTS: list[tuple[float, float, str, str, str, str]] = [
    # 서울특별시 (25개 자치구)
    (37.5730, 126.9794, "서울특별시", "종로구", "Seoul", "Jongno-gu"),
    (37.5636, 126.9975, "서울특별시", "중구", "Seoul", "Jung-gu"),
    (37.5326, 126.9905, "서울특별시", "용산구", "Seoul", "Yongsan-gu"),
    (37.5634, 127.0369, "서울특별시", "성동구", "Seoul", "Seongdong-gu"),
    (37.5385, 127.0823, "서울특별시", "광진구", "Seoul", "Gwangjin-gu"),
    (37.5744, 127.0396, "서울특별시", "동대문구", "Seoul", "Dongdaemun-gu"),
    (37.6066, 127.0927, "서울특별시", "중랑구", "Seoul", "Jungnang-gu"),
    (37.5894, 127.0167, "서울특별시", "성북구", "Seoul", "Seongbuk-gu"),
    (37.6396, 127.0257, "서울특별시", "강북구", "Seoul", "Gangbuk-gu"),
    (37.6688, 127.0471, "서울특별시", "도봉구", "Seoul", "Dobong-gu"),
    (37.6542, 127.0568, "서울특별시", "노원구", "Seoul", "Nowon-gu"),
    (37.6027, 126.9291, "서울특별시", "은평구", "Seoul", "Eunpyeong-gu"),
    (37.5791, 126.9368, "서울특별시", "서대문구", "Seoul", "Seodaemun-gu"),
    (37.5663, 126.9016, "서울특별시", "마포구", "Seoul", "Mapo-gu"),
    (37.5170, 126.8664, "서울특별시", "양천구", "Seoul", "Yangcheon-gu"),
    (37.5509, 126.8495, "서울특별시", "강서구", "Seoul", "Gangseo-gu"),
    (37.4954, 126.8874, "서울특별시", "구로구", "Seoul", "Guro-gu"),
    (37.4569, 126.8955, "서울특별시", "금천구", "Seoul", "Geumcheon-gu"),
    (37.5264, 126.8963, "서울특별시", "영등포구", "Seoul", "Yeongdeungpo-gu"),
    (37.5124, 126.9393, "서울특별시", "동작구", "Seoul", "Dongjak-gu"),
    (37.4784, 126.9516, "서울특별시", "관악구", "Seoul", "Gwanak-gu"),
    (37.4837, 127.0324, "서울특별시", "서초구", "Seoul", "Seocho-gu"),
    (37.5172, 127.0473, "서울특별시", "강남구", "Seoul", "Gangnam-gu"),
    (37.5145, 127.1059, "서울특별시", "송파구", "Seoul", "Songpa-gu"),
    (37.5301, 127.1238, "서울특별시", "강동구", "Seoul", "Gangdong-gu"),
    # 부산광역시
    (35.1066, 129.0323, "부산광역시", "중구", "Busan", "Jung-gu"),
    (35.0979, 129.0242, "부산광역시", "서구", "Busan", "Seo-gu"),
    (35.1293, 129.0454, "부산광역시", "동구", "Busan", "Dong-gu"),
    (35.0912, 129.0679, "부산광역시", "영도구", "Busan", "Yeongdo-gu"),
    (35.1631, 129.0532, "부산광역시", "부산진구", "Busan", "Busanjin-gu"),
    (35.2048, 129.0837, "부산광역시", "동래구", "Busan", "Dongnae-gu"),
    (35.1365, 129.0843, "부산광역시", "남구", "Busan", "Nam-gu"),
    (35.1972, 128.9903, "부산광역시", "북구", "Busan", "Buk-gu"),
    (35.1631, 129.1636, "부산광역시", "해운대구", "Busan", "Haeundae-gu"),
    (35.1045, 128.9748, "부산광역시", "사하구", "Busan", "Saha-gu"),
    (35.2429, 129.0922, "부산광역시", "금정구", "Busan", "Geumjeong-gu"),
    (35.2122, 128.9806, "부산광역시", "강서구", "Busan", "Gangseo-gu"),
    (35.1763, 129.0798, "부산광역시", "연제구", "Busan", "Yeonje-gu"),
    (35.1456, 129.1131, "부산광역시", "수영구", "Busan", "Suyeong-gu"),
    (35.1526, 128.9912, "부산광역시", "사상구", "Busan", "Sasang-gu"),
    (35.2446, 129.2222, "부산광역시", "기장군", "Busan", "Gijang-gun"),
    # 인천광역시
    (37.4738, 126.6216, "인천광역시", "중구", "Incheon", "Jung-gu"),
    (37.4563, 126.7052, "인천광역시", "남동구", "Incheon", "Namdong-gu"),
    (37.4102, 126.6782, "인천광역시", "연수구", "Incheon", "Yeonsu-gu"),
    (37.5070, 126.7219, "인천광역시", "부평구", "Incheon", "Bupyeong-gu"),
    (37.5455, 126.6760, "인천광역시", "서구", "Incheon", "Seo-gu"),
    (37.5374, 126.7377, "인천광역시", "계양구", "Incheon", "Gyeyang-gu"),
    (37.4636, 126.6503, "인천광역시", "미추홀구", "Incheon", "Michuhol-gu"),
    (37.7465, 126.4879, "인천광역시", "강화군", "Incheon", "Ganghwa-gun"),
    (37.4465, 126.6368, "인천광역시", "옹진군", "Incheon", "Ongjin-gun"),
    (37.4602, 126.4407, "인천광역시", "영종도(인천공항)", "Incheon", "Yeongjongdo Incheon Airport"),
    # 대구광역시
    (35.8693, 128.6062, "대구광역시", "중구", "Daegu", "Jung-gu"),
    (35.8868, 128.6355, "대구광역시", "동구", "Daegu", "Dong-gu"),
    (35.8719, 128.5592, "대구광역시", "서구", "Daegu", "Seo-gu"),
    (35.8460, 128.5977, "대구광역시", "남구", "Daegu", "Nam-gu"),
    (35.8858, 128.5829, "대구광역시", "북구", "Daegu", "Buk-gu"),
    (35.8582, 128.6306, "대구광역시", "수성구", "Daegu", "Suseong-gu"),
    (35.8299, 128.5326, "대구광역시", "달서구", "Daegu", "Dalseo-gu"),
    (35.7747, 128.4314, "대구광역시", "달성군", "Daegu", "Dalseong-gun"),
    # 대전광역시
    (36.3504, 127.3845, "대전광역시", "서구", "Daejeon", "Seo-gu"),
    (36.3622, 127.3561, "대전광역시", "유성구", "Daejeon", "Yuseong-gu"),
    (36.3256, 127.4214, "대전광역시", "중구", "Daejeon", "Jung-gu"),
    (36.3120, 127.4549, "대전광역시", "동구", "Daejeon", "Dong-gu"),
    (36.3467, 127.4157, "대전광역시", "대덕구", "Daejeon", "Daedeok-gu"),
    # 광주광역시
    (35.1461, 126.9231, "광주광역시", "동구", "Gwangju", "Dong-gu"),
    (35.1520, 126.8895, "광주광역시", "서구", "Gwangju", "Seo-gu"),
    (35.1329, 126.9025, "광주광역시", "남구", "Gwangju", "Nam-gu"),
    (35.1742, 126.9120, "광주광역시", "북구", "Gwangju", "Buk-gu"),
    (35.1395, 126.7936, "광주광역시", "광산구", "Gwangju", "Gwangsan-gu"),
    # 울산광역시 / 세종특별자치시
    (35.5384, 129.3114, "울산광역시", "남구", "Ulsan", "Nam-gu"),
    (35.5694, 129.3328, "울산광역시", "중구", "Ulsan", "Jung-gu"),
    (35.5047, 129.4165, "울산광역시", "동구", "Ulsan", "Dong-gu"),
    (35.5826, 129.3612, "울산광역시", "북구", "Ulsan", "Buk-gu"),
    (35.5219, 129.2426, "울산광역시", "울주군", "Ulsan", "Ulju-gun"),
    (36.4801, 127.2890, "세종특별자치시", "세종시", "Sejong", "Sejong"),
    # 경기도
    (37.2636, 127.0286, "경기도", "수원시", "Gyeonggi-do", "Suwon"),
    (37.4201, 127.1267, "경기도", "성남시", "Gyeonggi-do", "Seongnam"),
    (37.3827, 127.1189, "경기도", "성남시 분당구", "Gyeonggi-do", "Bundang Seongnam"),
    (37.6584, 126.8320, "경기도", "고양시", "Gyeonggi-do", "Goyang"),
    (37.2411, 127.1776, "경기도", "용인시", "Gyeonggi-do", "Yongin"),
    (37.5034, 126.7660, "경기도", "부천시", "Gyeonggi-do", "Bucheon"),
    (37.3219, 126.8309, "경기도", "안산시", "Gyeonggi-do", "Ansan"),
    (37.3943, 126.9568, "경기도", "안양시", "Gyeonggi-do", "Anyang"),
    (37.6360, 127.2165, "경기도", "남양주시", "Gyeonggi-do", "Namyangju"),
    (37.1995, 126.8312, "경기도", "화성시", "Gyeonggi-do", "Hwaseong"),
    (36.9921, 127.1129, "경기도", "평택시", "Gyeonggi-do", "Pyeongtaek"),
    (37.7381, 127.0337, "경기도", "의정부시", "Gyeonggi-do", "Uijeongbu"),
    (37.3800, 126.8030, "경기도", "시흥시", "Gyeonggi-do", "Siheung"),
    (37.7599, 126.7802, "경기도", "파주시", "Gyeonggi-do", "Paju"),
    (37.6152, 126.7156, "경기도", "김포시", "Gyeonggi-do", "Gimpo"),
    (37.4786, 126.8644, "경기도", "광명시", "Gyeonggi-do", "Gwangmyeong"),
    (37.4292, 127.2551, "경기도", "광주시", "Gyeonggi-do", "Gwangju-si"),
    (37.3616, 126.9352, "경기도", "군포시", "Gyeonggi-do", "Gunpo"),
    (37.5393, 127.2148, "경기도", "하남시", "Gyeonggi-do", "Hanam"),
    (37.1498, 127.0772, "경기도", "오산시", "Gyeonggi-do", "Osan"),
    (37.2723, 127.4350, "경기도", "이천시", "Gyeonggi-do", "Icheon"),
    (37.0079, 127.2797, "경기도", "안성시", "Gyeonggi-do", "Anseong"),
    (37.3449, 126.9683, "경기도", "의왕시", "Gyeonggi-do", "Uiwang"),
    (37.5943, 127.1296, "경기도", "구리시", "Gyeonggi-do", "Guri"),
    (37.8949, 127.2003, "경기도", "포천시", "Gyeonggi-do", "Pocheon"),
    (37.7853, 127.0458, "경기도", "양주시", "Gyeonggi-do", "Yangju"),
    (37.2983, 127.6373, "경기도", "여주시", "Gyeonggi-do", "Yeoju"),
    (37.4917, 127.4876, "경기도", "양평군", "Gyeonggi-do", "Yangpyeong"),
    (37.8315, 127.5096, "경기도", "가평군", "Gyeonggi-do", "Gapyeong"),
    (37.4292, 126.9877, "경기도", "과천시", "Gyeonggi-do", "Gwacheon"),
    (37.9036, 127.0605, "경기도", "동두천시", "Gyeonggi-do", "Dongducheon"),
    (38.0965, 127.0749, "경기도", "연천군", "Gyeonggi-do", "Yeoncheon"),
    # 강원특별자치도
    (37.8813, 127.7298, "강원특별자치도", "춘천시", "Gangwon", "Chuncheon"),
    (37.3422, 127.9202, "강원특별자치도", "원주시", "Gangwon", "Wonju"),
    (37.7519, 128.8761, "강원특별자치도", "강릉시", "Gangwon", "Gangneung"),
    (37.5247, 129.1143, "강원특별자치도", "동해시", "Gangwon", "Donghae"),
    (37.1641, 128.9856, "강원특별자치도", "태백시", "Gangwon", "Taebaek"),
    (38.2070, 128.5918, "강원특별자치도", "속초시", "Gangwon", "Sokcho"),
    (37.4499, 129.1653, "강원특별자치도", "삼척시", "Gangwon", "Samcheok"),
    (37.6970, 127.8887, "강원특별자치도", "홍천군", "Gangwon", "Hongcheon"),
    (37.4918, 127.9850, "강원특별자치도", "횡성군", "Gangwon", "Hoengseong"),
    (37.1836, 128.4618, "강원특별자치도", "영월군", "Gangwon", "Yeongwol"),
    (37.3705, 128.3902, "강원특별자치도", "평창군", "Gangwon", "Pyeongchang"),
    (37.3806, 128.6608, "강원특별자치도", "정선군", "Gangwon", "Jeongseon"),
    (38.1467, 127.3133, "강원특별자치도", "철원군", "Gangwon", "Cheorwon"),
    (38.1061, 127.7082, "강원특별자치도", "화천군", "Gangwon", "Hwacheon"),
    (38.1099, 127.9899, "강원특별자치도", "양구군", "Gangwon", "Yanggu"),
    (38.0697, 128.1704, "강원특별자치도", "인제군", "Gangwon", "Inje"),
    (38.3806, 128.4678, "강원특별자치도", "고성군", "Gangwon", "Goseong"),
    (38.0754, 128.6189, "강원특별자치도", "양양군", "Gangwon", "Yangyang"),
    # 충청북도 / 충청남도
    (36.6424, 127.4890, "충청북도", "청주시", "Chungbuk", "Cheongju"),
    (36.9910, 127.9259, "충청북도", "충주시", "Chungbuk", "Chungju"),
    (37.1326, 128.1910, "충청북도", "제천시", "Chungbuk", "Jecheon"),
    (36.9846, 128.3655, "충청북도", "단양군", "Chungbuk", "Danyang"),
    (36.8151, 127.1139, "충청남도", "천안시", "Chungnam", "Cheonan"),
    (36.4465, 127.1190, "충청남도", "공주시", "Chungnam", "Gongju"),
    (36.3335, 126.6129, "충청남도", "보령시", "Chungnam", "Boryeong"),
    (36.7898, 127.0018, "충청남도", "아산시", "Chungnam", "Asan"),
    (36.7845, 126.4503, "충청남도", "서산시", "Chungnam", "Seosan"),
    (36.1872, 127.0987, "충청남도", "논산시", "Chungnam", "Nonsan"),
    (36.8936, 126.6283, "충청남도", "당진시", "Chungnam", "Dangjin"),
    (36.7456, 126.2981, "충청남도", "태안군", "Chungnam", "Taean"),
    (36.2757, 126.9098, "충청남도", "부여군", "Chungnam", "Buyeo"),
    # 전북특별자치도 / 전라남도
    (35.8242, 127.1480, "전북특별자치도", "전주시", "Jeonbuk", "Jeonju"),
    (35.9677, 126.7366, "전북특별자치도", "군산시", "Jeonbuk", "Gunsan"),
    (35.9483, 126.9576, "전북특별자치도", "익산시", "Jeonbuk", "Iksan"),
    (35.5699, 126.8560, "전북특별자치도", "정읍시", "Jeonbuk", "Jeongeup"),
    (35.4164, 127.3905, "전북특별자치도", "남원시", "Jeonbuk", "Namwon"),
    (35.7317, 126.7332, "전북특별자치도", "부안군", "Jeonbuk", "Buan"),
    (36.0068, 127.6608, "전북특별자치도", "무주군", "Jeonbuk", "Muju"),
    (34.8118, 126.3922, "전라남도", "목포시", "Jeonnam", "Mokpo"),
    (34.7604, 127.6622, "전라남도", "여수시", "Jeonnam", "Yeosu"),
    (34.9507, 127.4872, "전라남도", "순천시", "Jeonnam", "Suncheon"),
    (35.0158, 126.7108, "전라남도", "나주시", "Jeonnam", "Naju"),
    (34.9407, 127.6959, "전라남도", "광양시", "Jeonnam", "Gwangyang"),
    (35.3212, 126.9882, "전라남도", "담양군", "Jeonnam", "Damyang"),
    (34.3110, 126.7550, "전라남도", "완도군", "Jeonnam", "Wando"),
    (34.4868, 126.2635, "전라남도", "진도군", "Jeonnam", "Jindo"),
    (34.8262, 126.1086, "전라남도", "신안군", "Jeonnam", "Sinan"),
    (34.7714, 127.0802, "전라남도", "보성군", "Jeonnam", "Boseong"),
    (34.5735, 126.5993, "전라남도", "해남군", "Jeonnam", "Haenam"),
    # 경상북도 / 경상남도
    (36.0190, 129.3435, "경상북도", "포항시", "Gyeongbuk", "Pohang"),
    (35.8562, 129.2247, "경상북도", "경주시", "Gyeongbuk", "Gyeongju"),
    (36.1398, 128.1136, "경상북도", "김천시", "Gyeongbuk", "Gimcheon"),
    (36.5684, 128.7294, "경상북도", "안동시", "Gyeongbuk", "Andong"),
    (36.1195, 128.3446, "경상북도", "구미시", "Gyeongbuk", "Gumi"),
    (36.8057, 128.6240, "경상북도", "영주시", "Gyeongbuk", "Yeongju"),
    (37.4844, 130.9057, "경상북도", "울릉군", "Gyeongbuk", "Ulleungdo"),
    (37.2414, 131.8669, "경상북도", "독도", "Gyeongbuk", "Dokdo"),
    (35.2280, 128.6811, "경상남도", "창원시", "Gyeongnam", "Changwon"),
    (35.1800, 128.1076, "경상남도", "진주시", "Gyeongnam", "Jinju"),
    (34.8544, 128.4332, "경상남도", "통영시", "Gyeongnam", "Tongyeong"),
    (35.0038, 128.0642, "경상남도", "사천시", "Gyeongnam", "Sacheon"),
    (35.2285, 128.8894, "경상남도", "김해시", "Gyeongnam", "Gimhae"),
    (34.8806, 128.6211, "경상남도", "거제시", "Gyeongnam", "Geoje"),
    (35.3350, 129.0372, "경상남도", "양산시", "Gyeongnam", "Yangsan"),
    (34.8377, 127.8924, "경상남도", "남해군", "Gyeongnam", "Namhae"),
    (35.0673, 127.7513, "경상남도", "하동군", "Gyeongnam", "Hadong"),
    # 제주특별자치도 (주요 권역 세분화)
    (33.4996, 126.5312, "제주특별자치도", "제주시", "Jeju", "Jeju-si"),
    (33.4622, 126.3114, "제주특별자치도", "제주시 애월읍", "Jeju", "Aewol Jeju"),
    (33.4126, 126.2649, "제주특별자치도", "제주시 한림읍", "Jeju", "Hallim Jeju"),
    (33.5425, 126.6693, "제주특별자치도", "제주시 조천읍", "Jeju", "Jocheon Jeju"),
    (33.5245, 126.8520, "제주특별자치도", "제주시 구좌읍", "Jeju", "Gujwa Jeju"),
    (33.5043, 126.9540, "제주특별자치도", "제주시 우도면", "Jeju", "Udo Jeju"),
    (33.2541, 126.5601, "제주특별자치도", "서귀포시", "Jeju", "Seogwipo"),
    (33.4581, 126.9425, "제주특별자치도", "서귀포시 성산읍", "Jeju", "Seongsan Jeju"),
    (33.2497, 126.4124, "제주특별자치도", "서귀포시 중문", "Jeju", "Jungmun Seogwipo"),
    (33.2266, 126.2508, "제주특별자치도", "서귀포시 대정읍", "Jeju", "Daejeong Seogwipo"),
    (33.3267, 126.8350, "제주특별자치도", "서귀포시 표선면", "Jeju", "Pyoseon Seogwipo"),
    (33.2797, 126.7196, "제주특별자치도", "서귀포시 남원읍", "Jeju", "Namwon Seogwipo"),
]

COUNTRY_KO: dict[str, str] = {
    "KR": "대한민국",
    "JP": "일본",
    "US": "미국",
    "CN": "중국",
    "TW": "대만",
    "HK": "홍콩",
    "MO": "마카오",
    "VN": "베트남",
    "TH": "태국",
    "SG": "싱가포르",
    "MY": "말레이시아",
    "ID": "인도네시아",
    "PH": "필리핀",
    "AU": "호주",
    "NZ": "뉴질랜드",
    "FR": "프랑스",
    "GB": "영국",
    "IT": "이탈리아",
    "ES": "스페인",
    "DE": "독일",
    "CH": "스위스",
    "AT": "오스트리아",
    "CZ": "체코",
    "NL": "네덜란드",
    "PT": "포르투갈",
    "GR": "그리스",
    "TR": "튀르키예",
    "CA": "캐나다",
    "MX": "멕시코",
    "AE": "아랍에미리트",
    "IS": "아이슬란드",
    "NO": "노르웨이",
    "SE": "스웨덴",
    "FI": "핀란드",
    "DK": "덴마크",
    "BE": "벨기에",
    "HU": "헝가리",
    "HR": "크로아티아",
    "PL": "폴란드",
    "IN": "인도",
    "MN": "몽골",
    "GU": "괌",
    "MP": "사이판",
    "VA": "바티칸",
    "LI": "리히텐슈타인",
    "LU": "룩셈부르크",
    "MC": "모나코",
    "AR": "아르헨티나",
    "BR": "브라질",
    "CL": "칠레",
    "PE": "페루",
    "EG": "이집트",
    "IE": "아일랜드",
    "SI": "슬로베니아",
    "SK": "슬로바키아",
}

CITY_KO: dict[str, str] = {
    "Tokyo": "도쿄",
    "Shinjuku": "신주쿠",
    "Shibuya": "시부야",
    "Osaka": "오사카",
    "Kyoto": "교토",
    "Fukuoka": "후쿠오카",
    "Sapporo": "삿포로",
    "Naha": "나하(오키나와)",
    "Okinawa": "오키나와",
    "Matsuyama": "마쓰야마",
    "Ehime": "에히메",
    "Nagoya": "나고야",
    "Yokohama": "요코하마",
    "Kobe": "고베",
    "Nara": "나라",
    "Hakone": "하코네",
    "Otaru": "오타루",
    "Taipei": "타이베이",
    "Kaohsiung": "가오슝",
    "Hong Kong": "홍콩",
    "Bangkok": "방콕",
    "Chiang Mai": "치앙마이",
    "Phuket": "푸켓",
    "Da Nang": "다낭",
    "Hanoi": "하노이",
    "Ho Chi Minh City": "호찌민",
    "Nha Trang": "나트랑",
    "Hoi An": "호이안",
    "Singapore": "싱가포르",
    "Paris": "파리",
    "Ile-de-France": "파리(일드프랑스)",
    "London": "런던",
    "Rome": "로마",
    "Latium": "로마(라치오)",
    "Vatican City": "바티칸",
    "Campania": "나폴리·아말피",
    "Naples": "나폴리",
    "Florence": "피렌체",
    "Venice": "베네치아",
    "Milan": "밀라노",
    "Barcelona": "바르셀로나",
    "Catalonia": "바르셀로나(카탈루냐)",
    "Madrid": "마드리드",
    "Lisbon": "리스본",
    "Zurich": "취리히",
    "Interlaken": "인터라켄",
    "Lucerne": "루체른",
    "Prague": "프라하",
    "Vienna": "비엔나",
    "Munich": "뮌헨",
    "Berlin": "베를린",
    "Amsterdam": "암스테르담",
    "New York City": "뉴욕",
    "New York": "뉴욕",
    "Los Angeles": "로스앤젤레스",
    "San Francisco": "샌프란시스코",
    "California": "캘리포니아",
    "Nevada": "네바다",
    "Las Vegas": "라스베이거스",
    "Honolulu": "호놀룰루(하와이)",
    "Hawaii": "하와이",
    "Seattle": "시애틀",
    "Chicago": "시카고",
    "Vancouver": "밴쿠버",
    "British Columbia": "브리티시컬럼비아",
    "Toronto": "토론토",
    "Sydney": "시드니",
    "Melbourne": "멜버른",
    "Auckland": "오클랜드",
    "Queenstown": "퀸스타운",
    "Dubai": "두바이",
    "Istanbul": "이스탄불",
    "Reykjavik": "레이캬비크",
    "Beijing": "베이징",
    "Shanghai": "상하이",
    "Cebu City": "세부",
    "Denpasar": "발리",
}


def _haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(min(1.0, math.sqrt(a)))


class OfflineGeocoder:
    """Offline hierarchical reverse geocoder prioritizing Korean administrative tags."""

    def __init__(self) -> None:
        coords = np.array([[d[0], d[1]] for d in KR_DISTRICTS], dtype=np.float64)
        self._kr_tree = cKDTree(coords)
        self._rg: Any = None

    def _get_rg(self) -> Any:
        if self._rg is None:
            import reverse_geocoder as rg

            self._rg = rg
        return self._rg

    def lookup(self, lat: float, lon: float) -> PlaceResult | None:
        if not (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0):
            return None
        if abs(lat) < 1e-6 and abs(lon) < 1e-6:
            return None

        # Check South Korea high-precision administrative tree first
        if 33.0 <= lat <= 38.7 and 124.5 <= lon <= 132.0:
            _, idx = self._kr_tree.query([lat, lon])
            d = KR_DISTRICTS[int(idx)]
            dist_km = _haversine_km(lat, lon, d[0], d[1])
            if dist_km <= 55.0:
                display = f"대한민국 > {d[2]} > {d[3]}"
                aliases = f"South Korea {d[4]} {d[5]}"
                return PlaceResult(
                    country="대한민국",
                    admin1=d[2],
                    admin2=d[3],
                    locality="",
                    display=display,
                    aliases_en=aliases,
                )

        # Fallback to global offline GeoNames via reverse_geocoder
        try:
            rg = self._get_rg()
            res = rg.search([(lat, lon)], mode=1)[0]
            cc = str(res.get("cc") or "").upper()
            name_en = str(res.get("name") or "")
            admin1_en = str(res.get("admin1") or "")
            admin2_en = str(res.get("admin2") or "")

            # Correct reverse_geocoder centroid leak: Vatican City is only 0.44 km² inside Rome.
            # Coordinates in central Rome outside Vatican walls should resolve to Italy > Rome.
            if cc == "VA" and not (41.8995 <= lat <= 41.9080 and 12.4450 <= lon <= 12.4590):
                cc = "IT"
                admin1_en = "Latium"
                name_en = "Rome"

            country_ko = COUNTRY_KO.get(cc, cc or "해외")
            city_ko = CITY_KO.get(name_en, name_en)
            admin1_ko = CITY_KO.get(admin1_en, admin1_en)

            parts = [p for p in [country_ko, admin1_ko or city_ko, city_ko if city_ko != admin1_ko else ""] if p]
            display = " > ".join(parts)
            aliases = " ".join(p for p in [cc, admin1_en, admin2_en, name_en] if p)
            return PlaceResult(
                country=country_ko,
                admin1=admin1_ko or city_ko,
                admin2=city_ko if city_ko != admin1_ko else "",
                locality=name_en,
                display=display,
                aliases_en=aliases,
            )
        except Exception:
            return None


_GEOCODER_SINGLETON: OfflineGeocoder | None = None


def get_geocoder() -> OfflineGeocoder:
    global _GEOCODER_SINGLETON
    if _GEOCODER_SINGLETON is None:
        _GEOCODER_SINGLETON = OfflineGeocoder()
    return _GEOCODER_SINGLETON
