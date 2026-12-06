# 목소리 스튜디오 PWA — 공통 명세 (계약서)

휴대폰(iOS/Android)·맥·PC 어디서나 설치해서 쓰는 한국어 TTS 웹앱(PWA). GitHub Pages(새 공개 저장소)에 정적 파일로 배포한다.
서버 없음. 모든 처리는 기기 안에서(온라인 복제만 예외).

## 사용자 요구 (반드시 충족)
1. **정해진 음성은 인터넷 없이** 사용 — 처음 한 번 모델을 받으면 이후 비행기 모드에서도 합성·재생·저장 가능.
2. **추가 음성 등록** — 마이크 녹음 또는 음성 파일 업로드로 사람 목소리 복제.
   - 오프라인 복제: Chatterbox 다국어(한국어 지원) 를 브라우저(WebGPU)에서 실행. 맥·PC 권장(약 1.5GB 1회 다운로드).
   - 온라인 복제: ElevenLabs Instant Voice Clone (사용자 본인 API 키, 인터넷 필요). 휴대폰에서도 가능.
   - 등록 전 "본인 목소리이거나 당사자 동의를 받았습니다" 체크 필수.
3. **여러 명의 목소리가 한 대화방에서** — 카톡 같은 말풍선 대화방. 인물마다 다른 목소리, 이어 재생, 현재 말하는 말풍선 강조, 한 파일(WAV/MP3)로 저장.

## 폴더 구조 (voice-pwa/ = 저장소 루트 = 사이트 루트)
```
index.html                 # UI (Antigravity)
manifest.webmanifest       # (메인)
sw.js                      # 서비스워커: 앱 셸 + vendor 오프라인 캐시, 모델 캐시 서빙 (엔진 담당)
icons/                     # 앱 아이콘 (메인/Codex)
css/app.css                # UI
js/app.js, js/ui/*.js      # UI (Antigravity)
js/engine/index.js         # 엔진 공개 API (엔진 담당)
js/engine/effects.js       # Web Audio 후처리 (엔진)
js/engine/audio-utils.js   # WAV/MP3 인코딩, 이어붙이기, 리샘플 (엔진)
js/engine/store.js         # IndexedDB: voices / stories / chats / settings (엔진)
js/engine/models.js        # 모델 다운로드·캐시·삭제·용량 (엔진)
js/engine/backends/supertonic.js (+ worker)   # 오프라인 기본 TTS (엔진)
js/engine/backends/device.js                  # 기기 내장 speechSynthesis (선택, 가벼운 모드) (엔진)
js/engine/backends/clone-local.js (+ worker)  # Chatterbox 오프라인 복제 (복제 담당)
js/engine/backends/eleven.js                  # ElevenLabs 온라인 복제 (복제 담당)
js/engine/recorder.js                         # 마이크 녹음·파일 → 기준 음성 WAV (복제 담당)
vendor/                    # onnxruntime-web, transformers.js, lamejs 등 (CDN 의존 금지: 오프라인)
models/supertonic3/        # 경량화한 onnx + tts.json + unicode_indexer.json + voice_styles/*.json + LICENSE (OpenRAIL-M 고지)
data/templates.json        # 목소리 템플릿 (Codex)
data/demo-chats.json       # 데모 대화방 (Codex)
data/base-voices.json      # Supertonic 기본 10개 목소리 측정치 (엔진 담당이 생성)
```
- GitHub Pages: 파일 하나 100MB 미만 (Git LFS 파일은 Pages 에서 서빙 안 됨 → LFS 금지). 사이트 전체 1GB 미만.
- GitHub Pages 는 COOP/COEP 헤더를 못 준다. 멀티스레드 WASM 이 필요하면 sw.js 에서 처리하되, 안 되는 기기(특히 iOS Safari)에서도 단일 스레드/WebGPU 로 동작해야 한다.
- 모든 경로는 상대 경로 (저장소 이름이 URL 경로에 들어감: https://<user>.github.io/<repo>/).

## 엔진 공개 API — `js/engine/index.js`
```js
import { engine } from './engine/index.js';

await engine.init();                 // 설정/저장소 열기. 다운로드는 하지 않음
engine.status()                      // 현재 상태 객체 (아래)
engine.on('status', (s) => {})       // 상태 바뀔 때마다
engine.capabilities()                // { webgpu, wasmThreads, deviceTTS, mediaRecorder, isMobile, persistentStorage }

// 모델 관리
await engine.models.download('supertonic' | 'clone-local', (p) => {/* {loaded, total, file} */})
await engine.models.remove('supertonic' | 'clone-local')
await engine.models.estimate()       // { usage, quota, persisted } (navigator.storage)
await engine.models.persist()        // navigator.storage.persist() 요청

// 합성
const r = await engine.synthesize({ text, voice: VoiceRef, spec: VoiceSpec }, { signal })
//   → { blob /* audio/wav */, url /* objectURL */, durationMs, sampleRate }
const c = await engine.renderConversation({ cast, lines }, (p) => {/* {done,total,lineId} */}, { signal })
//   cast: [{ id, name, voice: VoiceRef, spec: VoiceSpec }], lines: [{ id, castId, text, pauseAfterMs }]
//   → { blob, url, durationMs, segments: [{ lineId, castId, startMs, endMs, url }] }
const mp3 = await engine.toMp3(blob)  // Blob audio/mpeg (오프라인 인코더)

// 내 목소리 (복제)
const ref = await engine.recorder.fromFile(file)             // { blob: wav 24k mono, durationMs, warnings: [] }
const rec = engine.recorder.start()                          // 마이크; rec.level(cb) 입력 레벨, await rec.stop() → 위와 같은 ref
const v1 = await engine.clone.createLocal({ name, ref, meta })   // → CustomVoice (engine:'clone-local')
const v2 = await engine.clone.createEleven({ name, ref, meta })  // → CustomVoice (engine:'eleven') — 설정의 키 사용
await engine.voices.list()  / engine.voices.get(id) / engine.voices.save(v) / engine.voices.remove(id)

// 이야기·대화방·설정 (IndexedDB)
await engine.store.list('chats'|'stories') / get(kind,id) / put(kind,obj) / remove(kind,id)
await engine.settings.get() / engine.settings.set({ elevenApiKey, defaultQuality, ... })   // 키는 기기에만 저장
```

### status()
```js
{
  supertonic: { state: 'none'|'downloading'|'ready'|'error', progress: 0..1, bytes, error? },
  cloneLocal: { state: 'unsupported'|'none'|'downloading'|'ready'|'error', progress, bytes, reason? }, // WebGPU 없으면 unsupported
  eleven:     { state: 'no-key'|'ready', online: navigator.onLine },
  device:     { state: 'unavailable'|'ready', koreanVoices: n },
  busy: false
}
```

### VoiceRef
```js
{ engine: 'supertonic', style: 'F1' }        // F1..F5, M1..M5
{ engine: 'device', name: 'Yuna' }           // speechSynthesis 음성 이름(없으면 아무 ko-KR) — 녹음/저장 불가, 재생만
{ engine: 'clone-local', id: 'v_xxx' }       // engine.voices 에 저장된 복제 목소리
{ engine: 'eleven', id: 'v_xxx' }
```

### VoiceSpec (빠진 값은 기본값)
```js
{
  speed: 1.0,        // 0.7~1.5  (Supertonic speed 인자 / 다른 엔진은 재생 속도)
  pitch: 0,          // 반음 -8~+8 (리샘플로 음색까지 이동 → 아이/거인 느낌, 길이는 speed 로 보정)
  volume: 1.0,       // 0.3~2.0
  quality: 'normal', // 'fast'|'normal'|'high' → Supertonic 디노이징 스텝 수
  effects: { warmth:0, brightness:0, vibrato:0, tremolo:0, reverb:0, echo:0, chorus:0,
             telephone:false, radio:false, robot:false, whisper:false }   // 범위는 이전과 같음(warmth/brightness -6~+8 dB, 나머지 0~1)
}
```

### CustomVoice (IndexedDB 'voices')
```js
{ id:'v_xxx', name, engine:'clone-local'|'eleven', gender, age, emoji, color, description,
  createdAt, refAudio: Blob /* 기준 음성 보관(재생성용) */, data: { /* 엔진별: clone-local=조건 임베딩 등, eleven={voiceId} */ },
  spec: VoiceSpec }
```

### 백엔드 인터페이스 (엔진 ↔ 각 백엔드)
```js
export default {
  id: 'supertonic',
  async status() {...}, async download(onProgress) {...}, async remove() {...},
  // 원음 PCM 을 돌려주면 engine 이 pitch/effects/volume 을 공통 처리
  async synthesize(text, voiceRecordOrRef, { speed, quality, signal }) → { pcm: Float32Array, sampleRate }
}
```
긴 문장은 engine 이 문장 단위로 나눠 백엔드에 보내고 이어 붙인다(문장 사이 짧은 쉼). 추론은 Web Worker 에서 (UI 멈춤 금지).

## 데이터 형식
- `data/templates.json`: 이전 버전과 같은 구조(categories, ages, templates[]) 이되 각 템플릿의 `voice` 는 VoiceRef(supertonic), `spec` 은 VoiceSpec. 성별(male/female/neutral) × 나이대(child, teen, 20s, 30s, 40s, 50s, 60s) 마다 5개 이상, 9개 카테고리.
- `data/demo-chats.json`: `{ chats: [ Chat ] }`
```js
Chat = { id:'chat_x', title, cast:[{ id:'p_x', name, emoji, color, templateId?, voice: VoiceRef, spec: VoiceSpec }],
         lines:[{ id:'m_x', castId, text, pauseAfterMs }], updatedAt }
```

## 화면 (UI)
기존 데스크톱 버전 UI(../public/)의 디자인·구성을 바탕으로, 모바일 우선으로 다시 짠다. 탭 5개 (모바일은 하단 탭바, 데스크톱은 상단):
1. **💬 대화방** (첫 화면) — 카톡형 말풍선. 상단에 출연진 아바타 줄(+ 추가). 입력창 왼쪽에서 "누가 말할지" 아바타를 고르고 대사 입력 → 말풍선 추가(바로 듣기 옵션). 말풍선 탭: 듣기/수정/삭제/화자 바꾸기/순서 이동. [▶ 전체 재생] 시 현재 말풍선 강조·자동 스크롤. [저장] WAV/MP3. 대본 붙여넣기(`이름: 대사`) 로 출연진 자동 생성. 대화방 여러 개 저장·목록. 데모 대화 불러오기.
2. **🎧 바로 읽기** — 템플릿 갤러리(검색, 성별/나이/카테고리 필터, ▶ 샘플) + 대본 읽기 + 저장.
3. **🎙️ 내 목소리** — 녹음(레벨 미터, 타이머, 10~30초 권장 안내 + 읽을 예문 제공) 또는 파일 업로드 → 미리 듣기 → 동의 체크 → [오프라인으로 만들기(이 기기)] / [온라인으로 만들기(ElevenLabs)] → 시험 문장으로 확인 → 저장. 저장된 내 목소리 목록. 목소리 조절(VoiceSpec 슬라이더·프리셋)도 이 탭 또는 시트에서.
4. **📚 보관함** — 저장한 대화방·읽기 결과·내 목소리.
5. **⚙️ 설정** — 오프라인 준비 상태(모델별 다운로드/삭제/용량, "인터넷 없이 사용 가능" 배지), 저장공간 유지 요청, ElevenLabs API 키, 품질, 기기별 설치 방법 안내(iPhone: 공유 → 홈 화면에 추가 / Android·PC Chrome: 설치 / Mac Safari: Dock에 추가).
- 첫 실행: "오프라인 음성 준비하기 (약 N MB)" 안내 카드 — 와이파이 권장. 다운로드 중에도 앱 사용 가능.
- 오프라인일 때 상단에 "오프라인 모드" 표시, 온라인 기능(ElevenLabs)은 비활성 + 이유 표시.
- 접근성: 44px 터치 영역, 16px 이상 입력 글꼴(iOS 확대 방지), 안전 영역(env(safe-area-inset-*)), 다크 모드.
- 모든 사용자 텍스트는 이스케이프(textContent).

## 배포 (확정)
- 새 공개 저장소 **`voice-studio`** (기존 `phone-bridge`, `bitgeul-led`, `ai-study-journal` 과 겹치지 않음). 주소: `https://leehayoonhalee-stack.github.io/voice-studio/`
- 사용자 사이트 저장소(`<user>.github.io`)는 만들지 않는다. 기존 저장소·페이지는 건드리지 않는다.

## 온라인 AI 연결 (인터넷 있을 때만, 사용자 본인 키 — 기기에만 저장)
설정 탭 "AI 연결"에서 키 입력·연결 테스트·연결 해제. 오프라인이거나 키가 없으면 해당 버튼 비활성 + 이유 표시.
- **ElevenLabs** (`elevenApiKey`): ① 목소리 복제(IVC) ② 설명으로 목소리 만들기(Voice Design: 설명 → 미리듣기 3개 → 골라서 저장) ③ AI 고품질 읽기(ElevenLabs 기본 목소리 목록에서 선택, 다국어 모델) ④ 내 목소리 삭제 시 ElevenLabs 쪽 목소리도 함께 삭제(선택).
- **Claude** (`anthropicApiKey`): **AI 대본 쓰기** — 주제·분위기·출연진(이름+성격)·대사 수를 주면 대화방 대사를 만들어 줌. 출연진이 없으면 인물까지 제안(이름·성별·나이·성격 → 템플릿 자동 매칭). 기존 대화 이어 쓰기도 지원.
  - 브라우저에서 공식 SDK `@anthropic-ai/sdk` (vendor/ 에 ESM 번들로 포함, `dangerouslyAllowBrowser: true`) 사용. 모델 `claude-opus-5-5`, `client.beta.messages.stream(...).finalMessage()`, `betas: ["server-side-fallback-2026-07-01"]`, `fallbacks: "default"`, `output_config: { effort: "medium", format: <JSON schema> }` 로 구조화 출력. `stop_reason === "refusal"` 처리. thinking 파라미터는 생략.

```js
await engine.ai.status()                        // { online, eleven: bool, claude: bool }
await engine.ai.testKey('eleven'|'claude')      // 연결 테스트
const lines = await engine.ai.writeScript({ topic, mood, cast:[{id,name,persona}], count, continueFrom? }, { signal })
//   → { cast: [{name, gender, age, persona}] (제안 시), lines: [{ castName, text }] }
const previews = await engine.ai.designVoice({ description, sampleText })  // → [{ id, audioUrl, durationMs }]
const v = await engine.ai.saveDesignedVoice({ previewId, name, description, meta })  // → CustomVoice(engine:'eleven')
const list = await engine.ai.onlineVoices()     // ElevenLabs 기본 목소리 → [{ voiceId, name, labels, previewUrl }]
// VoiceRef 추가: { engine: 'eleven-stock', voiceId }
```

## 내 목소리 관리 (등록·수정·삭제)
- 등록 경로 4가지: 마이크 녹음 / 파일 업로드 (→ 오프라인 복제 또는 온라인 복제), 설명으로 만들기(AI), 슬라이더로 조합(템플릿 기반 프리셋).
- 목록에서 이름·이모지·색·성별·나이 수정, 시험 듣기, 삭제(되돌리기 토스트 5초). 오프라인 복제 목소리는 기기에서만 삭제, ElevenLabs 목소리는 "ElevenLabs에서도 삭제" 체크 시 원격 삭제.
- `engine.voices.remove(id, { remote: true|false })`
