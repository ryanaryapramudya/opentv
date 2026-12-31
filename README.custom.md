# OpenTV Pro Editor Fork (`custom/pro-editor`)

Fork kustom dari [`nexu-io/opentv`](https://github.com/nexu-io/opentv) yang difokuskan pada **otomasi video editing non-destruktif**, **audio mastering**, **sinkronisasi TTS berbasis kecepatan**, **analisis audio lokal**, **deteksi bukaan bibir visual**, dan **transkripsi kata-per-kata (karaoke)** tanpa biaya kredit tambahan.

> **Upstream:** `https://github.com/nexu-io/opentv` (`upstream/main` di commit `4fc94d8`)  
> **Branch kustom:** `custom/pro-editor`  
> **Catatan kompatibilitas:** Semua field baru pada `EditorTimelineClip`, `EditorOverlayItem`, `EditorSubtitleItem`, dan `EditorTimelineState` bersifat opsional (backward-compatible dengan proyek OpenTV lama).

---

## Ringkasan Fitur Tambahan

### 1. Audio Mastering & Timing (Fase 1)
- **Audio/TTS `speed` dengan Keep Pitch (`atempo` 0.5×–2.0×)** — mempercepat stem VO tanpa membuat nada melengking; tersedia kontrol preset (`1x`, `1.2x`, `1.3x`, `1.4x`) & slider di `EditorInspector`.
- **Perbaikan `alignSequentialAudioTracks()`** — menghitung `clip.speed`, `track.speed`, dan `freezeEndSec` saat menyusun urutan `startSec`.
- **Auto-trim silence (`detectAudioActiveRange`)** — memakai FFmpeg `silencedetect` untuk memangkas hening awal dan akhir (termasuk `silence_end` tepat di EOF).
- **Audio fade-in/out (`afade`)**, **BGM auto-ducking (`sidechaincompress` + `apad` sidechain)** agar BGM tetap lanjut setelah VO terakhir selesai, dan **loudness normalization (`loudnorm=I=-14:TP=-1.5:LRA=11`)**.
- **Bahasa subtitle dinamis** — menghapus hardcode `language=zho` pada muxing `mov_text` (default `und`, map otomatis `id → ind`, `en → eng`, `zh → zho`, `ja → jpn`, `ko → kor`).
- **Live CSS zoom/crop preview** di `EditorPreviewMonitor` yang match 1:1 dengan rumus `scale + crop` FFmpeg.

### 2. Visual Dynamics, Karaoke & MCP Non-Destruktif (Fase 2)
- **Dynamic Zoom Keyframe (`zoomEnd`)** — smooth push-in/pull-out pada video maupun gambar diam via FFmpeg `zoompan`, lengkap dengan live preview dan preset (`Static`, `Push +15%`, `Pull -15%`).
- **Graphics & PiP Overlays (`overlays[]`)** — composite gambar/video (logo, watermark, CTA card PNG, B-roll PiP) dengan `startSec`, `durationSec`, `x`, `y`, `scale`, `opacity`.
- **Subtitle Karaoke Pop-in (`style: 'karaoke'`)**:
  - Jalur `libass` (`editor-captions.ts`): `Style: karaoke` + tag sweep `{\kf<cs>}`.
  - Jalur macOS tanpa `libass` (`appkit-captions.ts`): highlight per kata kuning `#ffdc32` via `NSMutableAttributedString` (JXA/AppKit).

### 3. Template Plug-and-Play & Kontrol Presisi (Fase 3A)
- **`preservePitch` eksplisit** — `true` (default, `atempo`), `false` (`asetrate`), plus `el.preservesPitch` eksplisit di preview browser.
- **`zoomKeyframes[]` + `zoomEasing`** (`linear`, `easeInOut`, `easeOut`) — ubah zoom & titik fokus di tengah klip panjang tanpa split manual.
- **`freezeEndSec`** — tahan frame terakhir (`tpad=stop_mode=clone`) hingga 10 detik untuk ending.
- **`duckOptions`** (`threshold`, `ratio`, `attackMs`, `releaseMs`, `makeup`), **`highpassHz`**, dan **`volumeKeyframes[]`**.
- **Render tes rentang parsial** (`rangeStartSec`, `rangeEndSec`) di `opentv_stitch_video`.
- **`analyzeAudioActivity()`** — analisis energi RMS PCM `16 kHz` lokal untuk membaca `firstOnsetSec`, `lastSpeechEndSec`, dan `speechWindows[]`.
- **`syncFromNodes` & `dryRun`** di `opentv_editor_update_timeline` (dengan `silenceNoiseDb`, `minSilenceSec`, `silencePaddingSec` + laporan `changes: { syncedNodes, trimmed, aligned }`).
- **Preset lintas proyek bebas path** (`opentv_editor_export_preset` & `opentv_editor_apply_preset`).

### 4. Polish FFmpeg LGPL (Fase 3A.5)
- **`trimEndSec`** pada `audioPaths` di `opentv_stitch_video`.
- **`denoise`** (`afftdn=nf=-25`) & **`vocalEq`** (`equalizer` mid-presence `3 kHz +3 dB`, cut `250 Hz -2 dB`).
- **`muteRanges[]`** (mute potongan detik tertentu di tengah 1 klip) & **`speedSegments[]`** (multi-speed dalam 1 klip video tanpa split).
- **Animated overlay** (`fadeInSec`, `fadeOutSec`, `slideFrom: 'none' | 'left' | 'right' | 'top' | 'bottom'`).
- **`autoColorMatch`** (`signalstats`) & **`audioCrossfadeSec`** (fade halus sync-safe di potongan antar klip).
- **Fix FFmpeg LGPL bawaan OpenTV** — mengganti filter GPL `eq` (tidak ada di FFmpeg bawaan OpenTV macOS) dengan filter LGPL **`lutyuv` + `hue`**, memperbaiki preset warna (`noir`, `cinema`, `vivid`), slider brightness/contrast/saturation, dan `autoColorMatch`.

### 5. Persepsi Lokal: Bibir Visual & Word-Level Whisper (Fase 3B)
- **`scripts/editor-ai/analyze_lip_activity.py`** — MediaPipe Tasks API (`FaceLandmarker`, model `~3.6 MB`), mendeteksi `speakingWindows[]` (*Mouth Aspect Ratio* + delta bibir) dan `suggestedCrop` (`cropX`, `cropY`).
- **`scripts/editor-ai/transcribe_words.py`** — `faster-whisper` (`CPU int8`, `vad_filter=True`, `word_timestamps=True`). Audio di-decode lewat FFmpeg bawaan OpenTV ke array `float32` sehingga bebas konflik `PyAV`.

- **Persepsi & Polish Tambahan (Fase 3C):** `fitToWindows` otomatis di `opentv_editor_update_timeline` (set `startSec` + `speed` Keep Pitch ke target window dalam batas aman `minSpeed`/`maxSpeed` + laporan `overflowSec`/warning), generator ambience prosedural `opentv_editor_generate_ambience` (tanpa download model), dan dukungan **3D LUT `.cube` / `.3dl`** (`lutPath` via FFmpeg `lut3d`).

- **Fix akurasi audio/QA/DP (dari render produksi 70,3 detik `V2 Final Stitch`):**
  - `server/media/ffmpeg.ts` & `server/media/timeline-inputs.ts`: meneruskan `trimEndSec` dan memprioritaskan `trimEndSec - trimStartSec` (atau `durationSec * speed` bila `trimEndSec` kosong) pada `atrim` sebelum `atempo`, sehingga ekor kalimat VO yang dipercepat (`speed > 1.0`) tidak pernah terpotong.
  - `server/media/editor-qa.ts`: `voOverlaps` menghitung durasi tayang efektif `(trimEndSec - trimStartSec) / speed` agar bebas false-positive overlap; ditambah `gapNoiseFloorDb` (deteksi ambience/BGM hampir mati `< -42 dB`), `voLevelFlags` (deteksi VO timpang `> 5 dB` dari median + saran `recommendedVolume`), `tempoFlags` (`speed > 1.30x` atau `> 3.6 wps`), proxy audio ringan mono `48k .m4a` (`extractAudioPreview`), dan opsional `verifyTranscript`.
  - `server/media/ffmpeg.ts` (`generateAmbienceAudio`): default loudness dinaikkan + `alimiter` sehingga saat dipasang `volume: 0.25–0.35` tidak tenggelam di `-56 dB`.
  - `server/mcp/tools.ts` (`autoBalanceVo` & `unconnectedAudioNodes`) + `server/mcp/canvas-validate.ts` (`orphan_audio_node` warning): keseimbangan level VO otomatis ke target `-18 dB` dan deteksi node audio yatim yang belum tersambung ke editor.
  - `server/media/editor-ai.ts`: `tokenSimilarity` menggabungkan F1 + Jaccard dengan penalti mismatch kata/digit angka (mencegah frasa mirip seperti *"delapan menit"* tertukar dengan *"enam puluh delapan menit"*).
- **Ekstrak Frame Cerdas & Auto-Wire Lanjut Shot (Canvas):**
  - `server/media/extract-frame.ts`: opsi `pickSharpestTail` (memindai `tailWindowSec` terakhir via FFmpeg `signalstats` + `blurdetect` untuk menghindari frame blur/gelap).
  - `server/projects/extract-frame.ts` (`opentv_extract_video_frame` + REST): tambah `connectToNodeId` (`connectTargetHandle: 'first_frame' | 'last_frame' | 'ref_image'`) dan `createNextVideoNode` (`nextVideoPrompt`) agar langsung menyambung frame terakhir Video 1 ke Video 2 di canvas yang sama.
  - `web/src/components/canvas/extractFrame.ts`: tombol UI *Continue video from last frame* (`last_continue_video`) otomatis memakai `pickSharpestTail: true` dan menyalin referensi *Master Anchor* (`ref_image`).
- **Paket A — Kontinuitas Video Panjang (`>15s`):**
  - `server/projects/extract-frame.ts` & `web/src/components/canvas/extractFrame.ts`: `createNextVideoNode` menyediakan `copyMasterRefs` (default **`false`** karena provider video *openai-compatible* melarang mencampur `first_frame` + `ref_image` pada 1 node; aktifkan `copyMasterRefs: true` hanya untuk provider yang mendukung input campuran).
  - `server/mcp/canvas-validate.ts`: warning non-blocking `last_frame_drift_risk` saat rantai `last_frame` mencapai `≥ 3` hop beruntun.
  - `server/media/editor-qa.ts`: `seamIssues[]` mengukur lompatan terang/warna (`ΔYAVG`, `chromaDelta`) di setiap titik potong antar klip video (membedakan cut dalam scene vs ganti `sceneGroup`).
  - `shared/types.ts`, `server/media/timeline-inputs.ts`, `server/media/ffmpeg.ts`: `sceneGroup` untuk `autoColorMatch` per adegan + `detectFrozenVideoEnds()` (`autoTrimFrozenEnds` di `update_timeline` & `auto_edit`).
- **Paket B — Consistency Bible, First-Frame Gate, Grain & J-Cut (`B1–B4`):**
  - **B1** `shared/continuity-bible.ts` + perluasan `ConsistencyLock` (`lightingLock`, `wardrobeLock`, `cameraLock`, `negativeLock`) + tool **`opentv_canvas_set_continuity_lock`**; otomatis diterapkan ke node `image`/`video` baru & `createNextVideoNode`.
  - **B2** `checkImageConsistency()` + tool **`opentv_check_frame_consistency`** (cek `ΔY`, `chromaDelta`, `satRatio` gambar *First Frame* terhadap *Master Plate* sebelum bayar kredit video).
  - **B3** `grainStrength` (`0–15`, FFmpeg LGPL `noise=alls=G:allf=t+u`) di `stitchClips`, `EditorTimelineState`, preset, dan `timelinePreflight`.
  - **B4** `jCutSec` (`0–1.5s`) di `opentv_editor_update_timeline` & `opentv_editor_auto_edit` (menggeser dialog `audio-vo` masuk lebih awal tepat sebelum cut video tanpa menabrak VO sebelumnya).
- **Paket C (`C1–C3`) — Production Blueprint Library, Shot Planner (`8s`/`10s`), & Auto-Extract Hook:**
  - **C1** `server/projects/production-blueprints.ts` + tool **`opentv_preset_save`**, **`opentv_preset_list`**, **`opentv_preset_apply`**, **`opentv_preset_delete`** (menyimpan `modelPolicy`, `consistencyLock`, `pipelineRules`, dan `editorRecipe` lokal di `<configDir>/production-blueprints/`).
  - **C2** `shared/shot-planner.ts` + tool **`opentv_plan_shots`** (memecah naskah sesuai batas Veo `8s` / Omni `10s` / Wan `5s`, word-budget natural, buffer kepala/ekor, dan reset otomatis setelah `maxLastFrameHops = 2`) + warning `duration_exceeds_model_limit` & `dialogue_density_too_high` di `opentv_validate_canvas`.
  - **C3** hook otomatis di `server/workflows/executor.ts` (`autoExtractFromNodeId`, default `autoRunNext: false`, 0 kredit) + 1-call builder **`opentv_chain_video_shots`** (pasang *Master Anchor* di semua shot + `autoExtractLastFrame` pada shot `same_action`).

### 6. Automasi Penuh & UI Parity (`#1–#9`)
- **#1 Script-aware `opentv_editor_auto_match`** — transkripsi video 1× via Whisper + *monotonic DP alignment* (`alignExpectedTextsToWindows`) memakai `expectedText`, sehingga 1 bunyi noise/napas tidak menggeser stem berikutnya; fallback aman ke urutan multi-speaker lip/RMS.
- **#2 Centroid Face Tracker (`analyze_lip_activity.py`)** — melacak wajah lintas frame berdasarkan jarak centroid (`trackId: speaker-0, ...`) dan mengeluarkan `facePath[]` (`{ t, trackId, cropX, cropY }`).
- **#3 Closed-Loop `opentv_editor_auto_edit`** — 1 perintah (`syncFromNodes` → `autoTrimSilence` → opsional `autoJumpCut` → `fitToWindows` → `autoAlignAudio` → render → `runEditorQaCheck` → auto-remediasi `loudnorm` 1× bila LUFS/peak meleset). Dilengkapi guard otomatis: `syncFromNodes` melewati `sourceNodeId` yang dipakai bersama (`shared_source_node`) maupun file custom non-node (`custom_asset_override`, override lewat `forceSyncNodes: true`), dan `autoJumpCut` melewati shot B-roll hening yang akan terbuang >`70%` (`maxJumpCutRemoveRatio`) atau menyisakan stub `<0.5s`.
- **#4 Panel UI `AI Assistant Tools`** (`EditorInspector.tsx` + `POST /api/projects/:id/editor/ai-action`) — tombol langsung untuk `Check QA`, `Detect Beats`, `Detect Lips`, `Transcribe Karaoke`, `Add Breeze Ambience`, dan `Rollback`.
- **#5 Beat / BPM Detection (`analyzeBeatGrid` + `opentv_editor_detect_beats`)** — ekstraksi PCM `16 kHz` onset flux + autokorelasi BPM & `beatTimes[]`.
- **#6 Auto Jump-Cut & Auto-Reframe 16:9 → 9:16** — opsi `autoJumpCut` di `opentv_editor_update_timeline` memangkas dead-air di dalam klip video; `opentv_editor_auto_reframe` mengubah `facePath[]` menjadi `zoomKeyframes[]` halus.
- **#7 Smart Subtitle Chunking & Reels/TikTok Safe-Zone** — `maxWordsPerCue` pada `opentv_editor_transcribe_words` memecah cue panjang jadi potongan pendek; `subtitleSafeZone: 'default' | 'reels'` (`8%` vs `18%` bawah, `6%` vs `10%` samping) pada ASS, macOS AppKit, preview CSS, preset, dan UI.
- **#8 Optimasi Pass Intermediate** — `overlaid.mp4` dan `burnSubtitleVideo` otomatis memakai `intermediateVideoEncoderArgs` saat masih diikuti pass burn/trim.
- **#9 Live BGM Ducking Preview** — `EditorPreviewMonitor` menurunkan volume `audio-bgm` secara real-time saat `duckBgm` aktif dan trek `audio-vo` sedang berbicara.

---

## Tool MCP Editor

| Tool | Fungsi |
|---|---|
| `opentv_editor_get_timeline` | Baca state timeline editor + daftar aset media proyek |
| `opentv_editor_update_timeline` | Edit timeline non-destruktif (`syncFromNodes`, `autoTrimSilence`, `autoJumpCut`, `autoAlignAudio`, `subtitleSafeZone`, `dryRun`) |
| `opentv_editor_auto_edit` | Orchestrator 1-klik closed-loop (`update` → render → `qa_check` → auto `loudnorm` 1×) |
| `opentv_editor_analyze_audio` | Profil energi RMS PCM lokal (onset, jeda, `speechWindows`) |
| `opentv_editor_detect_beats` | Deteksi BPM & `beatTimes[]` (onset flux + autokorelasi PCM `16 kHz`) |
| `opentv_editor_detect_lips` | Deteksi bukaan bibir visual, `trackId` centroid tracker, & `facePath[]` (MediaPipe) |
| `opentv_editor_auto_reframe` | Hasilkan `zoomKeyframes[]` pengikut wajah dari `facePath[]` (16:9 → 9:16) |
| `opentv_editor_transcribe_words` | Transkripsi per kata + `maxWordsPerCue` karaoke chunking (faster-whisper) |
| `opentv_editor_generate_ambience` | Buat bed ambience stereo WAV loopable (`outdoor-breeze`, `city-distant`, `room-tone`) |
| `opentv_editor_export_preset` | Ekspor resep timeline bebas path file |
| `opentv_editor_apply_preset` | Terapkan resep timeline ke canvas/proyek cabang (mendukung `dryRun`) |
| `opentv_editor_rollback` | Daftar / pulihkan hingga 10 snapshot timeline terakhir (`.opentv/editor-history/`) |
| `opentv_editor_qa_check` | QA otomatis MP4 final (`blackdetect`, `freezedetect`, `ebur128`, clipping, VO overlap, contact sheet 4×3) |
| `opentv_editor_auto_match` | Cocokkan daftar stem VO ke speaking window video (DP `expectedText` Whisper + multi-speaker lip + fallback RMS) |
| `opentv_stitch_video` | Render MP4 final / tes parsial dengan seluruh opsi Fase 1–3C + `subtitleSafeZone` + pass intermediate cepat |

---

## Menjalankan Lokal (Terisolasi dari Data OpenTV Asli)

```bash
OPENTV_SKIP_YTDLP_DOWNLOAD=1 npm ci --include=optional

DEV_DATA="<path-ke-folder-dev-data>"
mkdir -p "$DEV_DATA/config" "$DEV_DATA/projects" "$DEV_DATA/cache" "$DEV_DATA/openskydive"

OPENTV_PORT=4319 \
OPENTV_CONFIG_DIR="$DEV_DATA/config" \
OPENTV_CONFIG_PATH="$DEV_DATA/config/config.json" \
OPENTV_PROJECTS_DIR="$DEV_DATA/projects" \
OPENTV_TEMPLATE_CACHE_DIR="$DEV_DATA/cache" \
OPENTV_OPENSKYDIVE_HOME="$DEV_DATA/openskydive" \
FFMPEG_PATH="/Applications/OpenTV.app/Contents/Resources/app-server/media/ffmpeg" \
FFPROBE_PATH="/Applications/OpenTV.app/Contents/Resources/app-server/media/ffprobe" \
npm run dev
```

*(Jangan membuka `OpenTV.app` asli bersamaan jika `OPENTV_PROJECTS_DIR` diarahkan ke folder proyek yang sama.)*

### Setup Opsional Fase 3B (Python 3.12, tanpa PyTorch)

```bash
uv venv --python 3.12 ../editor-ai-venv
uv pip install --python ../editor-ai-venv/bin/python mediapipe faster-whisper
```

Model `face_landmarker.task` (`~3.6 MB`) diunduh otomatis saat pertama kali dipakai (atau override Python path lewat `OPENTV_EDITOR_AI_PYTHON`).

---

## Sinkronisasi dengan Upstream (`nexu-io/opentv`)

```bash
git remote add upstream https://github.com/nexu-io/opentv.git   # sekali saja
git fetch upstream
git checkout main && git merge --ff-only upstream/main
git checkout custom/pro-editor && git rebase upstream/main
```
