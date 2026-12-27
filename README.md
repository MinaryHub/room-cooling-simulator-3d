# 3D 공간 냉방 시뮬레이터 (Room Cooling Simulator 3D)

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2FMinaryHub%2Froom-cooling-simulator-3d)
[![GitHub Release](https://img.shields.io/github/v/release/MinaryHub/room-cooling-simulator-3d?label=Download%20%28Win%20%7C%20Linux%20%7C%20Android%29)](https://github.com/MinaryHub/room-cooling-simulator-3d/releases/latest)

방의 **가로·세로·천장 층고(1.8m~8.0m)** 및 **구역별 단내림 천장**, **실내외 온도·습도·지붕 복사열·창문·열린 문·환기구** 등 환경 조건을 설정하고, **칸막이·가구 장애물**과 **삼성·LG·캐리어·파세코·센추리 국내 시판 상용 에어컨 38종 실모델(품번 기준)** 및 사용자 커스텀 모델을 자유 배치하여 실시간 3D 기류와 열전달을 시뮬레이션하는 멀티 플랫폼(Web / Windows / Linux / Android) 애플리케이션입니다.

## 다운로드 (Windows · Linux · Android 릴리스)

[**GitHub Releases 최신 릴리스 페이지**](https://github.com/MinaryHub/room-cooling-simulator-3d/releases/latest)에서 플랫폼별 설치 파일을 바로 내려받을 수 있습니다.

| 운영체제 | 파일 형식 | 설명 |
| :--- | :--- | :--- |
| **Windows (x64)** | `RoomCoolingSim3D-*-windows-x64-setup.exe` | 한국어·영어 지원 설치 프로그램 (바탕화면 바로가기 생성) |
| **Windows 포터블** | `RoomCoolingSim3D-*-windows-x64.zip` | 무설치 압축 해제 즉시 실행 버전 |
| **Linux (x86_64)** | `RoomCoolingSim3D-*-linux-x86_64.AppImage` | 모든 배포판 범용 단일 실행 파일 (`chmod +x` 후 실행) |
| **Linux (Ubuntu/Debian)** | `RoomCoolingSim3D-*-linux-amd64.deb` | `sudo apt install ./RoomCoolingSim3D-*.deb` 패키지 |
| **Android (모바일·태블릿)** | `RoomCoolingSim3D-*-android.apk` | 안드로이드 스마트폰·태블릿 터치 최적화 설치 패키지 |

## 스크린샷 & 스토어 에셋 (`screenshots/`)

![3D 공간 냉방 시뮬레이터 대표 배너](./screenshots/store-feature-graphic-1024x500.png)

| 12평 거실+주방 3D 냉방 메인 · 구역 온도 · 바람 과녁 · 진단 | 국내 시판 상용 에어컨 38종 실모델 비교·선택 |
| :---: | :---: |
| ![3D 냉방 메인 화면](./screenshots/store-desktop-01-main-3d-cooling-1920x1080.png) | ![상용 에어컨 38종 선택기](./screenshots/store-desktop-02-commercial-ac-38models-1920x1080.png) |
| **4.6m 고층고 카페 · 천장 360 카세트 & 현수형 · 창문/외기 환경** | **ㄱ자형 오피스 칸막이 그리기 & 세로 열화상 단면 (`✂️`)** |
| ![고층고 360 원형 및 환경 시뮬레이션](./screenshots/store-desktop-03-high-ceiling-360-1920x1080.png) | ![ㄱ자형 오피스 세로 열화상 단면](./screenshots/store-desktop-04-thermal-slices-1920x1080.png) |

> 스토어 등록용 아이콘(`512×512`, `1024×1024`), 그래픽 이미지(`1024×500`), 데스크톱 가로형(`1920×1080`), 스마트폰 세로형(`1080×1920`) 전체 목록은 [`screenshots/README.md`](./screenshots/README.md)에서 확인할 수 있습니다.

## 주요 기능

### 1. 누구나 바로 이해하고 조작하는 직관적 3D 냉방 UX (v1.1)
- **기다리지 않는 공간 온도 확인**:
  - **3D 바닥 구역별 온도 숫자 배지**: 화면을 열자마자 바닥 구역마다 `22.5°C 시원` / `30.8°C 더움` 숫자가 즉시 표시됩니다.
  - **마우스 호버 무클릭 온도·바람 툴팁**: 바닥 어디든 마우스만 올리면 커서 옆에 실시간 온도와 체감 바람 세기가 바로 표시됩니다.
  - **`⚡ 10분 후 결과` 원클릭 점프**: 기다릴 필요 없이 10분간 냉방된 후의 실내 온도 분포와 막힌 사각지대를 즉시 계산합니다.
  - **쉬운 4버튼 보기 모드**: `🌡️ 온도 색상·숫자` · `💨 바람 흐름` · `🔥 안 시원한 곳 찾기` · `✂️ 세로 단면` 일상어 모드로 단순화했습니다.
- **3D 화면 직접 조작 & 자동 추천**:
  - **`🎯 바람 과녁` 드래그 조준**: 바닥의 파란 과녁을 원하는 위치로 끌면 에어컨 좌우 회전과 상하 풍향 각도가 자동 조준됩니다.
  - **`✏️ 칸막이 그리기`**: 3D 바닥에서 시작점→끝점으로 드래그해 원하는 길이와 대각선 각도의 가벽·유리·루버 칸막이를 바로 세웁니다.
  - **플로팅 에어컨 미니 리모컨 & `Ctrl+Z` 실행 취소**: 선택 즉시 전원·희망온도(`−`/`+`)·바람세기·모델 교체를 조작하고 언제든 되돌릴 수 있습니다.
  - **평수 1초 설정 & `✨ 자동 추천` 배치**: `5평`~`35평` 원클릭 방 크기 변경 및 공간 열부하·사각지대 맞춤 상용 모델 자동 배치를 지원합니다.
  - **쉬운 한줄 냉방 진단 카드**: 바람이 덜 닿는 구역과 해결 방법을 일상적인 한국어로 안내합니다.

### 2. 국내 시판 상용 에어컨 38종 실모델 직접 선택 및 즉시 교체
- **제조사별 실모델(품번·정격 용량·풍량·소비전력·실측 외형 치수) 내장**:
  - **삼성전자 (15종)**: 비스포크 무풍 벽걸이(`AR06D9150HZT`, `AR07D9150HZT`, `AR11D9150HZT`, `AR15D9180HZT`), 윈도우핏(`AW06C7155WWA`), Q9000(`AF16DX734WFRT`), 비스포크 무풍갤러리(`AF18DX838WSRT`, `AF20DX838WSRT`, `AF25DX934WART`), 무풍 시스템 1-Way/4-Way(`AC023RN1PBH1`~`AC100RN4PBH1`), **시스템에어컨 360 원형(`AC090RN4PKG1`, `AC145RN4PKG1`)**
  - **LG전자 (15종)**: 휘센 듀얼인버터·오브제컬렉션 벽걸이(`SQ06EZ1WBE`~`SQ13EZ1WAE`), 오브제 창문형(`WQ06EDWDS`), 이동식 포터블(`PQ08EDWDS`), 오브제 뷰·타워 II 스탠드(`FQ17ET1EA2`, `FQ18ET2EA1`, `FQ20ET2EA1`, `FQ25EN9BE2`), 시스템 1-Way/2-Way/4-Way/슬림 덕트(`RPUW032S2S`, `RNW0600T2S`, `RNW1000A2S`, `RNW1450A2S`, `RNW0480D2S`)
  - **캐리어 · 파세코 · 센추리 (8종)**: 에어로 18단 벽걸이(`OARB-0071FAWSD`), 디오퍼스 스탠드(`ESCA181PAWWSD`), 고층고 노출 천장 현수형(`CPV-Q1101X`), 상업용 36평/50평 중대형 스탠드(`CPV-Q1351A`, `CPV-Q2001A`), 파세코 창문형(`PWA-3500WG`, `PWA-M3300W`), 센추리 정밀 항온항습기(`CTH-085E2`)
- **상용 모델 검색·비교 모달 & 인스펙터 즉시 교체**: 품번/제품명 검색, 제조사·설치형태·평형대 필터, **현재 방 권장 용량 맞춤 추천 필터**, 그리고 이미 배치된 에어컨을 동일 위치에서 다른 상용 모델로 즉시 교체 비교하는 기능을 제공합니다.

### 3. 데스크톱 · 안드로이드 터치 반응형 UI 최적화
- **데스크톱 와이드 3D 모드**: 좌·우 사이드바 접기/펼치기 토글, 세부 옵션 접기, 플로팅 에어컨 미니 리모컨을 제공합니다.
- **모바일·안드로이드 바텀시트 UI**: 3D 터치 회전·줌과 간섭 없는 전체화면 캔버스 및 하단 5탭 슬라이드업 드로어 구조를 적용했습니다.

### 4. 치수 기반 3D 방 구조 · 천장 높이(1.8~8.0m) · 환경 요소 설계
- 직사각형 / ㄱ자형 평면, 빠른 층고 프리셋 및 **부분 단내림 천장 / 천장 들보** 배치
- 초기 실내외 온도, **상대 습도(`25~90%` 잠열 제습 부하)**, 지붕 열환경(중간층 / 최상층 복사열 / 샌드위치 지붕), 환기율(`ACH`), 채광 유리창·열린 방문·환기 디퓨저·조리 열원 다중 배치
- 회전 경계 상자(OBB) 기반 칸막이 기류 차단 및 비압축성 압력-포아송 3D 열유체 시뮬레이션

## 로컬 실행 및 플랫폼별 빌드 명령어

```bash
npm install
npm start             # 웹 서버 실행 (http://localhost:8080)
npm run build         # 정적 웹 번들 생성 (./dist)
npm run dist:win      # Windows x64 설치형(.exe) 및 포터블(.zip) 빌드
npm run dist:linux    # Linux x86_64 (.AppImage, .deb) 빌드
npm run android:apk   # Android 설치 패키지(.apk) 빌드
```
