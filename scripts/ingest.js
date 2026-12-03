#!/usr/bin/env node

/**
 * ==============================================================================
 * ANIMEKU VIDEO & SUBTITLE INGESTION PIPELINE CLI (VAST.AI GPU / R2 / HETZNER)
 * ==============================================================================
 * Fitur Utama:
 * 1. Nyaa.si 4-Layer Smart Search (Prioritas Multi-Sub Indo -> Eng Sub, Single & Batch)
 * 2. Selective Batch Rolling Loop (aria2c --bt-metadata-only & --select-file=N)
 * 3. Subtitle Extractor (ffprobe/ffmpeg) + Animeku Smart Fansub Unlimited AI Translator
 * 4. Multi-Resolution HLS fMP4 Single-File Transcoder (GPU NVENC / CPU Fallback: 4K/1080p/720p/480p)
 * 5. Multi-Storage Adapter (STORAGE_DRIVER = r2 [Testing] | hetzner [Production])
 * 6. Vast.ai Worker Daemon (Auto-poll antrean ingestion_jobs & Auto-Stop saat selesai)
 * ==============================================================================
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const https = require('https');
const http = require('http');
const { execFileSync, spawnSync } = require('child_process');
let S3Client = null;
let PutObjectCommand = null;
try {
  const s3Module = require('@aws-sdk/client-s3');
  S3Client = s3Module.S3Client;
  PutObjectCommand = s3Module.PutObjectCommand;
} catch (_) {}
const {
  translateSubtitleContent,
  injectAnimekuSignatureToExistingAss,
} = require('./smart_translator');
const {
  searchNyaaLocalOrCloud,
} = require('./nyaa_finder');
const {
  searchAnimeMultiProvider,
} = require('./multi_provider_resolver');
const {
  searchWesternScene,
  WESTERN_ALIAS_REGISTRY,
} = require('./western_finder');
const {
  autoDiscoverNewSeries,
} = require('./discover_series');

// ==============================================================================
// KONFIGURASI MANDIRI VPS & BUNNY STREAM (ZERO CLOUDFLARE RUNTIME)
// ==============================================================================
const STORAGE_DRIVER = (process.env.STORAGE_DRIVER || 'bunny').toLowerCase(); // 'bunny' (Produksi Utama) | 'hetzner' | 'r2'
const WORKER_BASE_URL = (process.env.WORKER_BASE_URL || 'http://103.52.115.44').replace(/\/+$/, '');
const BUNNY_LIBRARY_ID = process.env.BUNNY_LIBRARY_ID || '824044';
const BUNNY_API_KEY = process.env.BUNNY_API_KEY || '';
if (STORAGE_DRIVER === 'bunny' && !BUNNY_API_KEY) {
  console.error('[CRITICAL] BUNNY_API_KEY wajib diset di environment variable untuk STORAGE_DRIVER=bunny.');
  process.exit(1);
}
const BUNNY_CDN_HOSTNAME = (process.env.BUNNY_CDN_HOSTNAME || 'vz-a43d21ad-647.b-cdn.net').replace(/\/+$/, '');

const MEDIA_BASE_URL = (
  process.env.MEDIA_BASE_URL ||
  (STORAGE_DRIVER === 'bunny'
    ? `https://${BUNNY_CDN_HOSTNAME}`
    : (STORAGE_DRIVER === 'hetzner' ? 'https://media.animeku.app' : `${WORKER_BASE_URL}/media`))
).replace(/\/+$/, '');

// Kredensial R2 / Hetzner S3 (Fallback)
const ACCOUNT_ID = process.env.CF_ACCOUNT_ID || '';
const DATABASE_ID = process.env.CF_DATABASE_ID || '';
const API_TOKEN = process.env.CF_API_TOKEN || '';
const R2_ACCESS_KEY = process.env.R2_ACCESS_KEY || '';
const R2_SECRET_KEY = process.env.R2_SECRET_KEY || '';
const BUCKET_NAME = process.env.R2_BUCKET_NAME || 'animekuapp-media';
const HETZNER_RCLONE_REMOTE = process.env.HETZNER_RCLONE_REMOTE || 'hetzner:/home/media';
const HETZNER_S3_ENDPOINT = process.env.HETZNER_S3_ENDPOINT || '';

const s3 = S3Client ? new S3Client({
  region: 'auto',
  endpoint: STORAGE_DRIVER === 'hetzner' && HETZNER_S3_ENDPOINT
    ? HETZNER_S3_ENDPOINT
    : (BUNNY_CDN_HOSTNAME ? `https://${BUNNY_CDN_HOSTNAME}` : undefined),
  credentials: {
    accessKeyId: process.env.HETZNER_ACCESS_KEY || R2_ACCESS_KEY,
    secretAccessKey: process.env.HETZNER_SECRET_KEY || R2_SECRET_KEY,
  },
  maxAttempts: 5,
}) : null;

// ==============================================================================
// HELPER DATABASE D1 & STORAGE ADAPTER
// ==============================================================================
async function executeD1Query(sql, params = []) {
  try {
    const res = await fetch(`${WORKER_BASE_URL}/api/v1/internal/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql, params }),
    });
    if (res.ok) {
      const data = await res.json();
      return data.results || [];
    }
  } catch (_) {}

  if (ACCOUNT_ID && DATABASE_ID && API_TOKEN) {
    try {
      const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/d1/database/${DATABASE_ID}/query`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${API_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ sql, params }),
      });
      const data = await res.json();
      if (data.success) {
        return data.result?.[0]?.results || [];
      }
    } catch (_) {}
  }
  return [];
}

async function reportJobProgress(jobId, { status, percent, log = null, streamUrl = null, subIndoUrl = null }) {
  if (!jobId) return;
  try {
    const updateBody = {
      status,
      progress_percent: percent,
    };
    if (log) updateBody.logs = log;
    if (streamUrl) updateBody.stream_url = streamUrl;
    if (subIndoUrl) updateBody.sub_indo_url = subIndoUrl;

    const res = await fetch(`${WORKER_BASE_URL}/api/v1/ingestion/jobs/${jobId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updateBody),
    });
    if (res.status === 409 && status !== 'failed') {
      const data = await res.json().catch(() => ({}));
      if (data.aborted) {
        const abortErr = new Error(`Job dihentikan oleh Admin (${data.status})`);
        abortErr.isAdminAborted = true;
        throw abortErr;
      }
    }
  } catch (err) {
    if (err.isAdminAborted) throw err;
    // Non-blocking report error
  }
}

async function getBufferFromPathOrUrl(source) {
  if (source.startsWith('http://') || source.startsWith('https://')) {
    console.log(`🌐 Mengunduh sumber dari remote: ${source}`);
    const res = await fetch(source);
    if (!res.ok) throw new Error(`HTTP Error ${res.status}: Gagal mengunduh ${source}`);
    const arrayBuffer = await res.arrayBuffer();
    return Buffer.from(arrayBuffer);
  } else {
    const resolvedPath = path.resolve(source);
    if (!fs.existsSync(resolvedPath)) {
      throw new Error(`File lokal tidak ditemukan: ${resolvedPath}`);
    }
    return fs.readFileSync(resolvedPath);
  }
}

function getContentTypeByExt(key) {
  if (key.endsWith('.m3u8')) return 'application/vnd.apple.mpegurl';
  if (key.endsWith('.m4s')) return 'video/iso.segment';
  if (key.endsWith('.ts')) return 'video/mp2t';
  if (key.endsWith('.mkv')) return 'video/x-matroska';
  if (key.endsWith('.webm')) return 'video/webm';
  if (key.endsWith('.ass')) return 'text/x-ssa; charset=utf-8';
  if (key.endsWith('.srt')) return 'text/plain; charset=utf-8';
  if (key.endsWith('.vtt')) return 'text/vtt; charset=utf-8';
  return 'video/mp4';
}

const bunnyCollectionCache = new Map();

/**
 * Cari atau buat Collection (folder) di Bunny Stream berdasarkan nama series
 */
async function ensureBunnyCollection(collectionName) {
  const cleanName = String(collectionName || '').trim();
  if (!cleanName) return null;

  const cacheKey = cleanName.toLowerCase();
  if (bunnyCollectionCache.has(cacheKey)) {
    return bunnyCollectionCache.get(cacheKey);
  }

  try {
    const searchRes = await fetch(
      `https://video.bunnycdn.com/library/${BUNNY_LIBRARY_ID}/collections?search=${encodeURIComponent(cleanName)}&itemsPerPage=100`,
      {
        method: 'GET',
        headers: {
          'AccessKey': BUNNY_API_KEY,
          'Accept': 'application/json',
        },
      }
    );

    if (searchRes.ok) {
      const searchJson = await searchRes.json();
      const existing = (searchJson.items || []).find(
        (c) => String(c.name || '').trim().toLowerCase() === cacheKey
      );
      if (existing?.guid) {
        bunnyCollectionCache.set(cacheKey, existing.guid);
        return existing.guid;
      }
    }

    const createRes = await fetch(
      `https://video.bunnycdn.com/library/${BUNNY_LIBRARY_ID}/collections`,
      {
        method: 'POST',
        headers: {
          'AccessKey': BUNNY_API_KEY,
          'Content-Type': 'application/json',
          'Accept': 'application/json',
        },
        body: JSON.stringify({ name: cleanName }),
      }
    );

    if (createRes.ok) {
      const created = await createRes.json();
      if (created?.guid) {
        console.log(`📁 [BUNNY STREAM] Collection baru dibuat: "${cleanName}" (${created.guid})`);
        bunnyCollectionCache.set(cacheKey, created.guid);
        return created.guid;
      }
    } else {
      const errText = await createRes.text();
      console.warn(`⚠️ [BUNNY STREAM] Gagal membuat collection "${cleanName}" (HTTP ${createRes.status}): ${errText}`);
    }
  } catch (err) {
    console.warn(`⚠️ [BUNNY STREAM] Error ensureBunnyCollection("${cleanName}"): ${err.message}`);
  }

  return null;
}

function deriveSeriesNameFromKeyOrTitle(key, title) {
  if (title && typeof title === 'string') {
    const m = title.match(/^(.+?)\s+-\s+(?:Season\s+\d+\s+)?Episode\s+\d+/i);
    if (m && m[1]) return m[1].trim();
  }
  const parts = String(key || '').split('/').filter(Boolean);
  if (parts.length >= 2) {
    return parts[1].replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  }
  return null;
}

/**
 * Upload Video ke Bunny Stream (Video Library ID & API Key)
 */
function uploadVideoToBunny(filePath, title, collectionName = null) {
  return new Promise(async (resolve, reject) => {
    try {
      const collectionId = collectionName ? await ensureBunnyCollection(collectionName) : null;
      console.log(`🐰 [BUNNY STREAM] Mendaftarkan video di Library ${BUNNY_LIBRARY_ID} (${title})${collectionId ? ` [Collection: ${collectionName}]` : ''}...`);
      const payload = { title };
      if (collectionId) payload.collectionId = collectionId;
      const createData = JSON.stringify(payload);
      const createRes = await fetch(`https://video.bunnycdn.com/library/${BUNNY_LIBRARY_ID}/videos`, {
        method: 'POST',
        headers: {
          'AccessKey': BUNNY_API_KEY,
          'Content-Type': 'application/json',
          'Accept': 'application/json',
        },
        body: createData,
      });

      if (!createRes.ok) {
        const errText = await createRes.text();
        return reject(new Error(`Bunny Create Video HTTP ${createRes.status}: ${errText}`));
      }

      const createJson = await createRes.json();
      const videoGuid = createJson.guid;
      const stat = fs.statSync(filePath);
      const sizeMb = (stat.size / (1024 * 1024)).toFixed(2);
      console.log(`🐰 [BUNNY STREAM] Video didaftarkan: ${videoGuid}. Mengunggah ${sizeMb} MB via HTTP stream...`);

      const req = https.request({
        hostname: 'video.bunnycdn.com',
        port: 443,
        path: `/library/${BUNNY_LIBRARY_ID}/videos/${videoGuid}`,
        method: 'PUT',
        headers: {
          'AccessKey': BUNNY_API_KEY,
          'Content-Type': 'application/octet-stream',
          'Content-Length': stat.size,
        },
      }, (res) => {
        let respBody = '';
        res.on('data', chunk => respBody += chunk);
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            const playlistUrl = `https://${BUNNY_CDN_HOSTNAME}/${videoGuid}/playlist.m3u8`;
            console.log(`🎉 [BUNNY STREAM] Unggah sukses! HLS Master: ${playlistUrl}`);
            resolve({ guid: videoGuid, playlistUrl });
          } else {
            reject(new Error(`Bunny Stream PUT failed HTTP ${res.statusCode}: ${respBody}`));
          }
        });
      });

      req.on('error', reject);
      const fileStream = fs.createReadStream(filePath);
      fileStream.pipe(req);
    } catch (err) {
      reject(err);
    }
  });
}

/**
 * Konversi subtitle (.ass/.srt -> .vtt) lalu unggah ke Bunny Stream Captions API
 */
async function uploadCaptionToBunny(videoGuid, subtitleFilePath, srclang = 'id', label = 'Bahasa Indonesia') {
  if (!videoGuid || !subtitleFilePath || !fs.existsSync(subtitleFilePath)) return null;

  let targetVttPath = subtitleFilePath;
  let tempVttCreated = false;
  try {
    if (!subtitleFilePath.toLowerCase().endsWith('.vtt')) {
      let cleanInputPath = subtitleFilePath;
      let tempCleanAss = null;
      if (subtitleFilePath.toLowerCase().endsWith('.ass') || subtitleFilePath.toLowerCase().endsWith('.ssa')) {
        const rawAss = fs.readFileSync(subtitleFilePath, 'utf8');
        const cleanedAss = rawAss
          .split(/\r?\n/)
          .filter((ln) => !(ln.startsWith('Dialogue:') && /\\p[1-9]/.test(ln)))
          .join('\n');
        tempCleanAss = path.join(os.tmpdir(), `bunny_clean_${videoGuid}_${srclang}_${Date.now()}.ass`);
        fs.writeFileSync(tempCleanAss, cleanedAss, 'utf8');
        cleanInputPath = tempCleanAss;
      }
      targetVttPath = path.join(os.tmpdir(), `bunny_cap_${videoGuid}_${srclang}_${Date.now()}.vtt`);
      try {
        execFileSync('ffmpeg', ['-y', '-i', cleanInputPath, targetVttPath], { stdio: 'pipe' });
        // Deduplikasi cue animasi/karaoke identik beruntun pada .vtt
        const rawVtt = fs.readFileSync(targetVttPath, 'utf8');
        const vttBlocks = rawVtt.split(/\r?\n\r?\n/);
        const dedupedBlocks = [];
        let prevBody = '';
        let prevStart = '';
        for (const blk of vttBlocks) {
          const lines = blk.split(/\r?\n/);
          const tIdx = lines.findIndex((l) => l.includes('-->'));
          if (tIdx === -1) {
            if (blk.trim()) dedupedBlocks.push(blk);
            continue;
          }
          const timeLine = lines[tIdx].trim();
          const body = lines.slice(tIdx + 1).join('\n').trim();
          if (!body || /^m\s+\d+\s+\d+\s+[lb]/i.test(body.replace(/<[^>]+>/g, ''))) continue;
          const startPrefix = timeLine.split('-->')[0].trim().slice(0, 8); // HH:MM:SS
          if (body === prevBody && startPrefix === prevStart) continue;
          prevBody = body;
          prevStart = startPrefix;
          dedupedBlocks.push(`${timeLine}\n${body}`);
        }
        fs.writeFileSync(targetVttPath, 'WEBVTT\n\n' + dedupedBlocks.filter((b) => !b.startsWith('WEBVTT')).join('\n\n') + '\n', 'utf8');
      } finally {
        if (tempCleanAss && fs.existsSync(tempCleanAss)) {
          try { fs.unlinkSync(tempCleanAss); } catch (_) {}
        }
      }
      tempVttCreated = true;
    }

    const captionsFile = fs.readFileSync(targetVttPath).toString('base64');
    const res = await fetch(
      `https://video.bunnycdn.com/library/${BUNNY_LIBRARY_ID}/videos/${videoGuid}/captions/${encodeURIComponent(srclang)}`,
      {
        method: 'POST',
        headers: {
          'AccessKey': BUNNY_API_KEY,
          'Content-Type': 'application/json',
          'Accept': 'application/json',
        },
        body: JSON.stringify({ srclang, label, captionsFile }),
      }
    );

    if (!res.ok) {
      const errText = await res.text();
      console.warn(`⚠️ [BUNNY CAPTION] Gagal upload caption ${srclang} untuk ${videoGuid} (HTTP ${res.status}): ${errText}`);
      return null;
    }

    const captionUrl = `https://${BUNNY_CDN_HOSTNAME}/${videoGuid}/captions/${srclang}.vtt`;
    console.log(`💬 [BUNNY CAPTION] Subtitle ${srclang} terpasang: ${captionUrl}`);
    return captionUrl;
  } catch (err) {
    console.warn(`⚠️ [BUNNY CAPTION] Error uploadCaptionToBunny(${srclang}): ${err.message}`);
    return null;
  } finally {
    if (tempVttCreated && fs.existsSync(targetVttPath)) {
      try { fs.unlinkSync(targetVttPath); } catch (_) {}
    }
  }
}

/**
 * Multi-Storage Upload Adapter (Mendukung Bunny Stream [Utama], Hetzner, & Cloudflare R2)
 */
async function uploadToStorage(key, bufferOrFilePath, customContentType = null, customTitle = null, customCollectionName = null) {
  const contentType = customContentType || getContentTypeByExt(key);
  const isFilePath = typeof bufferOrFilePath === 'string';

  let fileSizeStr = '';
  if (isFilePath) {
    const stat = fs.statSync(bufferOrFilePath);
    fileSizeStr = `${(stat.size / (1024 * 1024)).toFixed(2)} MB`;
  } else {
    fileSizeStr = `${(bufferOrFilePath.length / 1024).toFixed(1)} KB`;
  }

  console.log(`☁️  [${STORAGE_DRIVER.toUpperCase()}] Mengunggah -> ${key} (${fileSizeStr})...`);

  // 1. DRIVER BUNNY STREAM (Default Production Video Engine)
  if (STORAGE_DRIVER === 'bunny') {
    if (key.endsWith('.mp4') || key.endsWith('.mkv') || key.endsWith('.webm') || key.endsWith('.ts')) {
      let localVideoPath = isFilePath ? bufferOrFilePath : null;
      let tempCreated = false;
      if (!isFilePath) {
        localVideoPath = path.join(os.tmpdir(), `bunny_upload_${Date.now()}_${path.basename(key)}`);
        fs.writeFileSync(localVideoPath, bufferOrFilePath);
        tempCreated = true;
      }
      try {
        let videoTitle = customTitle || null;
        if (!videoTitle) {
          // Parse dari key (cth: anime/solo-leveling/ep-1/video.mkv -> "Solo Leveling - Episode 1")
          const parts = key.split('/');
          if (parts.length >= 3 && /^ep-?\d+/i.test(parts[2])) {
            const animeName = parts[1].replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
            const epNum = parts[2].replace(/^ep-?/i, '');
            videoTitle = `${animeName} - Episode ${epNum}`;
          } else {
            videoTitle = path.basename(key);
          }
        }
        const targetCollection = customCollectionName || deriveSeriesNameFromKeyOrTitle(key, videoTitle);
        const result = await uploadVideoToBunny(localVideoPath, videoTitle, targetCollection);
        return result.playlistUrl;
      } finally {
        if (tempCreated && fs.existsSync(localVideoPath)) fs.unlinkSync(localVideoPath);
      }
    } else {
      // Subtitle atau file pendukung non-video (di-serve via VPS / Media Endpoint)
      const subTargetUrl = `${WORKER_BASE_URL}/media/${key}`;
      console.log(`ℹ️ [BUNNY] Subtitle didaftarkan: ${subTargetUrl}`);
      return subTargetUrl;
    }
  }

  // 2. DRIVER HETZNER STORAGE BOX (RCLONE)
  if (STORAGE_DRIVER === 'hetzner' && !HETZNER_S3_ENDPOINT) {
    let tmpFile = isFilePath ? bufferOrFilePath : null;
    if (!tmpFile) {
      tmpFile = path.join(os.tmpdir(), `animeku_upload_${Date.now()}_${path.basename(key)}`);
      fs.writeFileSync(tmpFile, bufferOrFilePath);
    }
    try {
      execFileSync('rclone', ['copyto', tmpFile, `${HETZNER_RCLONE_REMOTE}/${key}`], { stdio: 'inherit' });
    } finally {
      if (!isFilePath && tmpFile && fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    }
    const publicUrl = `${MEDIA_BASE_URL}/${key}`;
    console.log(`✅ Berhasil diunggah: ${publicUrl}`);
    return publicUrl;
  }

  // 3. DRIVER S3 OBJECT STORAGE (R2 / HETZNER S3)
  if (STORAGE_DRIVER === 'r2' && (!R2_ACCESS_KEY || !R2_SECRET_KEY)) {
    throw new Error('Kredensial Cloudflare R2 belum diset! Harap gunakan STORAGE_DRIVER=bunny.');
  }

  const bodyBuffer = isFilePath ? fs.readFileSync(bufferOrFilePath) : bufferOrFilePath;
  const putParams = {
    Bucket: BUCKET_NAME,
    Key: key,
    Body: bodyBuffer,
    ContentType: contentType,
  };

  let attempts = 0;
  while (attempts < 5) {
    try {
      attempts++;
      await s3.send(new PutObjectCommand(putParams));
      break;
    } catch (err) {
      console.warn(`⚠️ Gagal unggah ${key} (Percobaan ${attempts}/5): ${err.message}`);
      if (attempts >= 5) throw err;
      await new Promise(r => setTimeout(r, 2000 * attempts));
    }
  }

  const publicUrl = `${MEDIA_BASE_URL}/${key}`;
  console.log(`✅ Berhasil diunggah: ${publicUrl}`);
  return publicUrl;
}

// ==============================================================================
// DETEKSI TOOLS EKSTERNAL (FFMPEG, FFPROBE, ARIA2C, GPU NVENC)
// ==============================================================================
function hasCommand(cmd) {
  let res = spawnSync('which', [cmd], { encoding: 'utf8' });
  if (res.status === 0) return true;

  // Auto-install ffmpeg & ffprobe jika di Linux runner (GitHub Actions / Vast.ai)
  if ((cmd === 'ffmpeg' || cmd === 'ffprobe') && process.platform === 'linux') {
    try {
      console.log(`📦 [AUTO-INSTALL] ${cmd} tidak ditemukan, memasang via apt-get...`);
      execFileSync('sudo', ['apt-get', 'update', '-qq'], { stdio: 'inherit' });
      execFileSync('sudo', ['apt-get', 'install', '-y', '-qq', 'ffmpeg'], { stdio: 'inherit' });
      res = spawnSync('which', [cmd], { encoding: 'utf8' });
      return res.status === 0;
    } catch (_) {
      return false;
    }
  }
  return false;
}

let cachedNvencAvailable = null;
function hasNvidiaNvenc() {
  if (cachedNvencAvailable !== null) return cachedNvencAvailable;
  if (!hasCommand('ffmpeg') || !hasCommand('nvidia-smi')) {
    cachedNvencAvailable = false;
    return false;
  }
  const smi = spawnSync('nvidia-smi', [], { encoding: 'utf8' });
  if (smi.status !== 0) {
    cachedNvencAvailable = false;
    return false;
  }
  const enc = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' });
  cachedNvencAvailable = Boolean(enc.stdout && enc.stdout.includes('h264_nvenc'));
  return cachedNvencAvailable;
}

// ==============================================================================
// EKSTRAKSI SUBTITLE (.MKV) + ANIMEKU SMART FANSUB AUTO-TRANSLATE
// ==============================================================================
async function extractAndProcessSubtitleFromVideo(videoFilePath, {
  category = 'anime',
  animeSlug,
  animeTitle,
  genres = [],
  epNumber,
  workDir,
}) {
  if (!hasCommand('ffprobe') || !hasCommand('ffmpeg')) {
    console.log('⚠️  ffprobe/ffmpeg tidak terdeteksi di sistem, melewati ekstraksi subtitle internal.');
    return { hasSubIndo: true, subType: 'embedded', subIndoPath: null, subEngPath: null };
  }

  console.log('🔍 Memindai track subtitle di dalam video dengan ffprobe...');
  let streams = [];
  try {
    const out = execFileSync('ffprobe', [
      '-v', 'quiet',
      '-print_format', 'json',
      '-show_streams',
      '-select_streams', 's',
      videoFilePath,
    ], { encoding: 'utf8' });
    const parsed = JSON.parse(out);
    streams = parsed.streams || [];
  } catch (e) {
    console.warn(`⚠️  Gagal membaca stream subtitle: ${e.message}`);
  }

  if (streams.length === 0) {
    console.log('ℹ️  Video tidak memiliki embedded subtitle track.');
    // Cek apakah Faster-Whisper / Whisper CLI tersedia (di Vast.ai GPU Server) untuk transkripsi otomatis dari Audio
    const whisperBin = hasCommand('faster-whisper') ? 'faster-whisper' : (hasCommand('whisper') ? 'whisper' : null);
    if (whisperBin) {
      console.log(`🎙️  Menjalankan AI Audio Transcription (${whisperBin} GPU) untuk menghasilkan subtitle dari audio...`);
      const outSrtPath = path.join(workDir, `ep-${epNumber}.en.srt`);
      const outIndoPath = path.join(workDir, `ep-${epNumber}.id.ass`);
      try {
        execFileSync(whisperBin, [
          videoFilePath,
          '--task', 'translate',
          '--model', process.env.WHISPER_MODEL || 'large-v3-turbo',
          '--output_format', 'srt',
          '--output_dir', workDir,
        ], { stdio: 'inherit' });
        const generatedSrt = fs.readdirSync(workDir).find(f => f.endsWith('.srt'));
        if (generatedSrt) {
          const fullSrt = path.join(workDir, generatedSrt);
          fs.renameSync(fullSrt, outSrtPath);
          const rawSrt = fs.readFileSync(outSrtPath, 'utf8');
          const translated = await translateSubtitleContent(rawSrt, {
            format: 'srt',
            category,
            genres,
            animeTitle: animeTitle || animeSlug,
          });
          fs.writeFileSync(outIndoPath, translated.content, 'utf8');
          return {
            hasSubIndo: true,
            subType: 'external',
            subIndoPath: outIndoPath,
            subEngPath: outSrtPath,
            strategyUsed: 'whisper_gpu_transcribed_and_translated',
          };
        }
      } catch (wErr) {
        console.warn(`⚠️  Whisper transcription dilewati: ${wErr.message}`);
      }
    }
    return { hasSubIndo: false, subType: 'embedded', subIndoPath: null, subEngPath: null };
  }

  // Cari track terbaik Bahasa Indonesia & Bahasa Inggris (Hindari "Signs & Songs" / "Forced" jika ada "Full Subtitles")
  const scoreSubStream = (s) => {
    const title = (s.tags?.title || '').toLowerCase();
    const codec = (s.codec_name || '').toLowerCase();
    let score = 0;
    if (codec === 'ass' || codec === 'ssa' || codec === 'subrip' || codec === 'srt' || codec === 'webvtt') score += 20;
    if (codec.includes('pgs') || codec.includes('dvd') || codec.includes('bitmap')) score -= 200;
    if (/\b(signs?|songs?|s&s|karaoke|forced|commentary|lyrics?)\b/i.test(title)) score -= 100;
    if (/\b(full|dialogue|dialog|complete|main|subtitles?)\b/i.test(title) && !/\b(signs?|songs?|forced)\b/i.test(title)) score += 50;
    if (s.disposition?.default === 1 && !/\b(signs?|songs?|forced)\b/i.test(title)) score += 10;
    return score;
  };

  const indoCandidates = streams
    .filter((s) => {
      const lang = (s.tags?.language || '').toLowerCase();
      const title = (s.tags?.title || '').toLowerCase();
      return lang === 'ind' || lang === 'id' || lang === 'may' || title.includes('indonesi') || title.includes('indo');
    })
    .sort((a, b) => scoreSubStream(b) - scoreSubStream(a));

  const engCandidates = streams
    .filter((s) => {
      const lang = (s.tags?.language || '').toLowerCase();
      const title = (s.tags?.title || '').toLowerCase();
      return lang === 'eng' || lang === 'en' || title.includes('english');
    })
    .sort((a, b) => scoreSubStream(b) - scoreSubStream(a));

  const indoStream = indoCandidates[0] || null;
  let engStream = engCandidates[0] || null;

  if (!engStream && !indoStream) {
    engStream = [...streams].sort((a, b) => scoreSubStream(b) - scoreSubStream(a))[0];
  }

  const outIndoPath = path.join(workDir, `ep-${epNumber}.id.ass`);
  const outEngPath = path.join(workDir, `ep-${epNumber}.en.ass`);

  // KASUS A: Sudah ada Track Sub Indo Bawaan (Misal Erai-raws Multi-Sub)
  if (indoStream) {
    console.log(`✅ Ditemukan Track Subtitle Indonesia Bawaan (Stream #${indoStream.index}, Codec: ${indoStream.codec_name})`);
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', videoFilePath, '-map', `0:${indoStream.index}`, outIndoPath]);

    // Suntikkan Signature Opening Credit Animeku Studio
    const rawIndo = fs.readFileSync(outIndoPath, 'utf8');
    fs.writeFileSync(outIndoPath, injectAnimekuSignatureToExistingAss(rawIndo), 'utf8');

    // Ikut ekstrak track Inggris sebagai cadangan arsip jika ada
    if (engStream) {
      try {
        execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', videoFilePath, '-map', `0:${engStream.index}`, outEngPath]);
      } catch {
        // Ignore
      }
    }

    return {
      hasSubIndo: true,
      subType: 'external',
      subIndoPath: outIndoPath,
      subEngPath: fs.existsSync(outEngPath) ? outEngPath : null,
      strategyUsed: 'extracted_native_indo',
    };
  }

  // KASUS B: Tidak ada Sub Indo -> Ekstrak Sub Inggris lalu Jalankan Animeku Smart Fansub Engine!
  console.log(`🌐 Track Sub Indo tidak ditemukan. Mengekstrak Track Inggris (Stream #${engStream.index}) untuk Smart Translate...`);
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', videoFilePath, '-map', `0:${engStream.index}`, outEngPath]);

  const rawEngAss = fs.readFileSync(outEngPath, 'utf8');
  console.log(`🎭 Menjalankan Animeku Smart Fansub Engine (.en.ass -> .id.ass)...`);
  const translated = await translateSubtitleContent(rawEngAss, {
    format: 'ass',
    category,
    genres,
    animeTitle: animeTitle || animeSlug,
  });

  fs.writeFileSync(outIndoPath, translated.content, 'utf8');
  console.log(`✨ Smart Translate Selesai! (${translated.stats.total_lines_translated} dialog, ${translated.stats.tl_notes_injected} TL Notes, Engine: ${translated.stats.engine_used})`);

  return {
    hasSubIndo: true,
    subType: 'external',
    subIndoPath: outIndoPath,
    subEngPath: outEngPath,
    strategyUsed: `smart_translated_${translated.stats.engine_used}`,
  };
}

/**
 * Jika video memiliki Dual/Multi-Audio (misal EMBER: English Dub + Japanese),
 * remux lossless (-c copy) dalam ~2-5 detik agar hanya track Audio Jepang (jpn) yang dipakai.
 */
function ensureJapanesePrimaryAudio(videoFilePath, workDir) {
  if (!hasCommand('ffprobe') || !hasCommand('ffmpeg')) return videoFilePath;

  try {
    const out = execFileSync('ffprobe', [
      '-v', 'quiet',
      '-print_format', 'json',
      '-show_streams',
      '-select_streams', 'a',
      videoFilePath,
    ], { encoding: 'utf8' });
    const parsed = JSON.parse(out);
    const audioStreams = parsed.streams || [];

    if (audioStreams.length <= 1) return videoFilePath;

    const jpnStream = audioStreams.find((s) => {
      const lang = (s.tags?.language || '').toLowerCase();
      const title = (s.tags?.title || '').toLowerCase();
      return (
        lang === 'jpn' ||
        lang === 'ja' ||
        lang === 'jap' ||
        title.includes('japan') ||
        title.includes('jpn') ||
        title.includes('orig')
      );
    });

    if (!jpnStream) {
      console.log(`🔊 Terdeteksi ${audioStreams.length} track audio, namun track Japanese tidak bertag eksplisit. Mempertahankan file asli.`);
      return videoFilePath;
    }

    const remuxPath = path.join(workDir, `jpn_audio_${path.basename(videoFilePath, path.extname(videoFilePath))}.mkv`);
    console.log(`🔊 [DUAL-AUDIO DETECTED] Memilih track Audio Jepang (Stream #${jpnStream.index}, Codec: ${jpnStream.codec_name}) via lossless remux...`);
    execFileSync('ffmpeg', [
      '-y', '-v', 'error',
      '-i', videoFilePath,
      '-map', '0:v:0',
      '-map', `0:${jpnStream.index}`,
      '-c', 'copy',
      '-disposition:a:0', 'default',
      remuxPath,
    ], { stdio: 'inherit' });

    if (fs.existsSync(remuxPath) && fs.statSync(remuxPath).size > 5 * 1024 * 1024) {
      const origMb = (fs.statSync(videoFilePath).size / (1024 * 1024)).toFixed(1);
      const newMb = (fs.statSync(remuxPath).size / (1024 * 1024)).toFixed(1);
      console.log(`✅ [DUAL-AUDIO] Remux audio Jepang selesai (${origMb} MB -> ${newMb} MB, 0% quality loss).`);
      return remuxPath;
    }
  } catch (err) {
    console.warn(`⚠️ [DUAL-AUDIO] Gagal remux audio Jepang (${err.message}). Menggunakan file asli.`);
  }

  return videoFilePath;
}

// ==============================================================================
// TRANSCODER MULTI-RESOLUTION HLS fMP4 SINGLE-FILE (4K / 1080p / 720p / 480p)
// ==============================================================================
function getVideoHeight(videoFilePath) {
  if (!hasCommand('ffprobe')) return 1080;
  try {
    const out = execFileSync('ffprobe', [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=height',
      '-of', 'csv=p=0',
      videoFilePath,
    ], { encoding: 'utf8' }).trim();
    const h = parseInt(out, 10);
    return Number.isNaN(h) || h <= 0 ? 1080 : h;
  } catch {
    return 1080;
  }
}

function buildMultiResHlsFmp4(videoFilePath, outputDir) {
  fs.mkdirSync(outputDir, { recursive: true });
  const sourceHeight = getVideoHeight(videoFilePath);
  const useGpu = hasNvidiaNvenc();

  // Aturan No-Upscale Resolution Ladder
  const allTiers = [
    { name: '2160p', width: 3840, height: 2160, bitrate: '12000k', maxrate: '14000k', bufsize: '20000k', bandwidth: 13500000 },
    { name: '1080p', width: 1920, height: 1080, bitrate: '4200k',  maxrate: '5000k',  bufsize: '7500k',  bandwidth: 4800000 },
    { name: '720p',  width: 1280, height: 720,  bitrate: '2200k',  maxrate: '2600k',  bufsize: '4000k',  bandwidth: 2500000 },
    { name: '480p',  width: 854,  height: 480,  bitrate: '1050k',  maxrate: '1300k',  bufsize: '2000k',  bandwidth: 1200000 },
  ];

  let activeTiers = allTiers.filter(t => t.height <= sourceHeight + 120);
  if (activeTiers.length === 0) {
    activeTiers = [allTiers[allTiers.length - 1]];
  }

  console.log(`🎬 Memulai Konversi Multi-Resolution HLS fMP4 Single-File (${useGpu ? 'GPU NVIDIA NVENC' : 'CPU libx264'})`);
  console.log(`   Resolusi Sumber: ${sourceHeight}p -> Output Ladder: [${activeTiers.map(t => t.name).join(', ')}]`);

  const absVideoPath = path.resolve(videoFilePath);

  for (const tier of activeTiers) {
    const playlistName = `${tier.name}.m3u8`;
    const segmentFileName = `${tier.name}.m4s`;

    const vCodecArgs = useGpu
      ? ['-c:v', 'h264_nvenc', '-preset', 'p4', '-rc', 'vbr', '-cq', '23']
      : ['-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'fastdecode', '-crf', '23', '-threads', '0'];

    const args = [
      '-y', '-v', 'warning',
      '-i', absVideoPath,
      '-map', '0:v:0',
      '-map', '0:a:0?',
      '-vf', `scale=-2:${tier.height}`,
      ...vCodecArgs,
      '-b:v', tier.bitrate,
      '-maxrate', tier.maxrate,
      '-bufsize', tier.bufsize,
      '-pix_fmt', 'yuv420p',
      '-g', '48',
      '-keyint_min', '48',
      '-sc_threshold', '0',
      '-c:a', 'aac',
      '-b:a', '128k',
      '-ac', '2',
      '-af', 'aresample=async=1:first_pts=0',
      '-max_muxing_queue_size', '2048',
      '-f', 'hls',
      '-hls_time', '6',
      '-hls_list_size', '0',
      '-hls_segment_type', 'fmp4',
      '-hls_flags', 'single_file',
      '-hls_fmp4_init_filename', segmentFileName,
      '-hls_segment_filename', segmentFileName,
      playlistName,
    ];

    console.log(`   ⚙️  Merender stream ${tier.name} (${segmentFileName})...`);
    execFileSync('ffmpeg', args, { cwd: outputDir, stdio: 'inherit' });
  }

  // Bangun Master Playlist (master.m3u8)
  const masterLines = ['#EXTM3U', '#EXT-X-VERSION:7'];
  for (const tier of activeTiers) {
    masterLines.push(
      `#EXT-X-STREAM-INF:BANDWIDTH=${tier.bandwidth},RESOLUTION=${tier.width}x${tier.height},NAME="${tier.name}"`,
      `${tier.name}.m3u8`
    );
  }

  const masterPath = path.join(outputDir, 'master.m3u8');
  fs.writeFileSync(masterPath, masterLines.join('\n') + '\n', 'utf8');
  console.log(`✅ Master HLS Playlist siap: ${masterPath}`);

  const outputFiles = fs.readdirSync(outputDir).map(f => path.join(outputDir, f));
  console.log(`📋 File HLS yang dihasilkan (${outputFiles.length} file):`);
  outputFiles.forEach(f => {
    const s = fs.statSync(f);
    console.log(`   • ${path.basename(f)} (${(s.size / (1024 * 1024)).toFixed(2)} MB)`);
  });

  return {
    masterPath,
    tiers: activeTiers.map(t => t.name),
    files: outputFiles,
  };
}

// ==============================================================================
// SELECTIVE BATCH & SINGLE TORRENT DOWNLOADER (ARIA2C)
// ==============================================================================
function extractSeasonFromPath(filePath) {
  const sxe = String(filePath).match(/\bS0*(\d+)E\d+/i);
  if (sxe) return parseInt(sxe[1], 10);
  const seasonWord = String(filePath).match(/(?:^|[\/\\._\-\s\[(])Season\s*0*(\d+)(?:$|[\/\\._\-\s\]\)])/i);
  if (seasonWord) return parseInt(seasonWord[1], 10);
  const ordSeason = String(filePath).match(/(?:^|[\/\\._\-\s\[(])0*(\d+)(?:nd|rd|th)\s+Season/i);
  if (ordSeason) return parseInt(ordSeason[1], 10);
  const folderS = String(filePath).match(/[\/\\]S0*(\d+)[\/\\]/i);
  if (folderS) return parseInt(folderS[1], 10);
  return null;
}

function buildEpRegexes(targetEpNumber, targetSeasonNumber = 1) {
  const padded = String(targetEpNumber).padStart(2, '0');
  return [
    new RegExp(`\\bS0*${targetSeasonNumber}E0*${targetEpNumber}(?:v\\d)?\\b`, 'i'),
    new RegExp(`\\bS\\d+E0*${targetEpNumber}(?:v\\d)?\\b`, 'i'),
    new RegExp(`\\b(?:ep|episode)\\.?\\s*0*${targetEpNumber}(?:v\\d)?\\b`, 'i'),
    new RegExp(`(?<!S\\d{0,2})(?:-\\s*|\\s+)0*${targetEpNumber}(?:v\\d)?(?=\\s*[\\[\\(._]|$)`, 'i'),
    new RegExp(`(?<![a-zA-Z0-9])0*${padded}(?:v\\d)?(?![a-zA-Z0-9])`),
  ];
}

function selectEpisodeFileIndexFromTorrent(torrentFilePath, targetEpNumber, targetSeasonNumber = 1) {
  const out = execFileSync('aria2c', ['--show-files', torrentFilePath], { encoding: 'utf8' });
  const lines = out.split('\n');
  const candidates = [];

  for (const line of lines) {
    // Format aria2c --show-files: "  1|./[Erai-raws] Solo Leveling - 01 [1080p].mkv"
    const m = line.match(/^\s*(\d+)\|(.+\.(?:mkv|mp4|webm))$/i);
    if (!m) continue;
    const fileIndex = parseInt(m[1], 10);
    const filePath = m[2].trim();
    const baseName = path.basename(filePath);

    if (/\b(ncop|nced|pv|preview|cm|menu|ova|special|recap)\b/i.test(baseName)) continue;

    candidates.push({
      fileIndex,
      filePath,
      baseName,
      detectedSeason: extractSeasonFromPath(filePath),
    });
  }

  const seasonsFound = new Set(candidates.map(c => c.detectedSeason).filter(Boolean));
  let pool = candidates;

  if (seasonsFound.has(targetSeasonNumber)) {
    pool = candidates.filter(c => c.detectedSeason === targetSeasonNumber);
  } else if (targetSeasonNumber > 1 && seasonsFound.size > 0) {
    // Torrent memiliki tag season eksplisit (mis. hanya Season 1), tapi Season target tidak ada
    return null;
  }

  const epRegexes = buildEpRegexes(targetEpNumber, targetSeasonNumber);

  for (const reg of epRegexes) {
    const found = pool.find(c => reg.test(c.baseName));
    if (found) return found;
  }

  // Fallback berdasarkan urutan dalam pool season yang sesuai
  if (targetEpNumber >= 1 && targetEpNumber <= pool.length) {
    return pool[targetEpNumber - 1];
  }
  return pool[0] || null;
}

async function ensureTorrentFile(magnetOrUrl, metaDir) {
  fs.mkdirSync(metaDir, { recursive: true });
  const existing = fs.readdirSync(metaDir).find(f => f.endsWith('.torrent'));
  if (existing) {
    return path.join(metaDir, existing);
  }

  if (/^https?:\/\//i.test(magnetOrUrl)) {
    console.log(`⚡ Mengunduh file .torrent metadata secara langsung via HTTP...`);
    const res = await fetch(magnetOrUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; AnimeKuIngest/1.0)' },
    });
    if (!res.ok) {
      throw new Error(`Gagal mengunduh file .torrent (HTTP ${res.status})`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 50 || buf[0] !== 0x64) {
      throw new Error(`File .torrent tidak valid (${buf.length} bytes)`);
    }
    const outPath = path.join(metaDir, 'source.torrent');
    fs.writeFileSync(outPath, buf);
    console.log(`✅ File .torrent valid didapatkan (${(buf.length / 1024).toFixed(1)} KB)!`);
    return outPath;
  }

  console.log(`📦 Mengambil metadata magnet via aria2c (--bt-metadata-only)...`);
  execFileSync('aria2c', [
    '-d', metaDir,
    '--disable-ipv6=true',
    '--bt-metadata-only=true',
    '--bt-save-metadata=true',
    '--bt-stop-timeout=180',
    '--seed-time=0',
    '--enable-dht=true',
    magnetOrUrl,
  ], { stdio: 'inherit' });

  const torrentFile = fs.readdirSync(metaDir).find(f => f.endsWith('.torrent'));
  if (!torrentFile) {
    throw new Error('Gagal mendapatkan file metadata .torrent dari magnet Batch.');
  }
  return path.join(metaDir, torrentFile);
}

function findVideosRecursive(dir) {
  if (!fs.existsSync(dir)) return [];
  let results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory() && entry.name !== '_meta') {
      results = results.concat(findVideosRecursive(full));
    } else if (/\.(mkv|mp4|webm)$/i.test(entry.name)) {
      results.push({ path: full, size: fs.statSync(full).size });
    }
  }
  return results;
}

function pickMatchingVideoFile(videos, targetEpNumber, expectedFileName = null, targetSeasonNumber = 1) {
  if (!videos || videos.length === 0) return null;

  if (expectedFileName) {
    const exactMatch = videos.find(v => path.basename(v.path) === expectedFileName);
    if (exactMatch && exactMatch.size > 5 * 1024 * 1024) {
      console.log(`🎯 [EXACT MATCH] Memilih file: "${path.basename(exactMatch.path)}" (${(exactMatch.size / (1024 * 1024)).toFixed(2)} MB)`);
      return exactMatch.path;
    }
  }

  const withSeason = videos.map(v => ({ ...v, detectedSeason: extractSeasonFromPath(v.path) }));
  const seasonsFound = new Set(withSeason.map(v => v.detectedSeason).filter(Boolean));
  let pool = withSeason;
  if (seasonsFound.has(targetSeasonNumber)) {
    pool = withSeason.filter(v => v.detectedSeason === targetSeasonNumber);
  } else if (targetSeasonNumber > 1 && seasonsFound.size > 0) {
    return null;
  }

  const epRegexes = buildEpRegexes(targetEpNumber, targetSeasonNumber);

  for (const reg of epRegexes) {
    const matched = pool.find(v => reg.test(path.basename(v.path)) && v.size > 5 * 1024 * 1024);
    if (matched) {
      console.log(`🎯 [EPISODE MATCH] Memilih file sesuai S${targetSeasonNumber} Ep ${targetEpNumber}: "${path.basename(matched.path)}" (${(matched.size / (1024 * 1024)).toFixed(2)} MB)`);
      return matched.path;
    }
  }

  return null;
}

async function downloadFromNyaaWithAria2(magnetOrUrl, { isBatch = false, targetEpNumber = 1, targetSeasonNumber = 1, downloadDir, torrentFilePath = null }) {
  fs.mkdirSync(downloadDir, { recursive: true });
  let expectedFileName = null;

  // JALUR KHUSUS DONGHUA TENCENT VIDEO / WETV SVIP (yt-dlp)
  if (/v\.qq\.com|wetv\.vip|bilibili\.com/i.test(magnetOrUrl)) {
    if (!hasCommand('yt-dlp')) {
      throw new Error('Tool "yt-dlp" belum terinstal untuk ekstraksi Tencent Video SVIP. Jalankan: pip install yt-dlp');
    }
    console.log(`🇨🇳 Mengekstrak sumber Donghua langsung dari Tencent/WeTV via yt-dlp...`);
    const cookiesFile = process.env.TENCENT_COOKIES_PATH || path.join(__dirname, '..', 'tencent_cookies.txt');
    const ytArgs = [
      '-f', 'bestvideo+bestaudio/best',
      '--merge-output-format', 'mkv',
      '--write-subs',
      '--sub-langs', 'id,en,zh.*',
      '--embed-subs',
      '-o', path.join(downloadDir, `ep-${targetEpNumber}.%(ext)s`),
    ];
    if (fs.existsSync(cookiesFile)) {
      console.log(`🍪 Menggunakan file cookies SVIP: ${cookiesFile}`);
      ytArgs.push('--cookies', cookiesFile);
    }
    ytArgs.push(magnetOrUrl);
    execFileSync('yt-dlp', ytArgs, { stdio: 'inherit' });
  } else {
    if (!hasCommand('aria2c')) {
      throw new Error('Tool "aria2c" belum terinstal. Jalankan: brew install aria2 (macOS) atau apt-get install -y aria2 (Ubuntu/Vast.ai)');
    }

    if (!isBatch) {
      console.log(`⬇️  Mengunduh Single Episode via aria2c (16-thread + tracker opt)...`);
      execFileSync('aria2c', [
        '-d', downloadDir,
        '-x', '16',
        '-s', '16',
        '-j', '16',
        '--disable-ipv6=true',
        '--seed-time=0',
        '--summary-interval=5',
        '--bt-stop-timeout=300',
        '--bt-tracker-connect-timeout=10',
        '--bt-tracker-timeout=15',
        '--enable-dht=true',
        '--dht-listen-port=6881',
        magnetOrUrl,
      ], { stdio: 'inherit' });
    } else {
      // BATCH DOWNLOAD-ONCE CACHE: Unduh seluruh batch 1x saja, lalu proses 1-per-1 episode!
      const batchKey = crypto.createHash('sha1').update(String(magnetOrUrl)).digest('hex').slice(0, 12);
      const batchCacheRoot = path.join(os.tmpdir(), 'animeku_batch_cache');
      const batchDir = path.join(batchCacheRoot, batchKey);
      const batchMetaDir = path.join(batchDir, '_meta');
      const batchFilesDir = path.join(batchDir, 'files');
      const batchMarker = path.join(batchDir, '.batch_complete');

      const fullTorrentPath = (torrentFilePath && fs.existsSync(torrentFilePath))
        ? torrentFilePath
        : await ensureTorrentFile(magnetOrUrl, batchMetaDir);

      const selected = selectEpisodeFileIndexFromTorrent(fullTorrentPath, targetEpNumber, targetSeasonNumber);
      if (!selected) {
        throw new Error(`Tidak ditemukan file video untuk Season ${targetSeasonNumber} Episode ${targetEpNumber} di dalam paket Batch.`);
      }
      expectedFileName = selected.baseName;

      if (!fs.existsSync(batchMarker)) {
        // Bersihkan cache batch anime lain yang lebih lama agar disk runner tetap lega
        if (fs.existsSync(batchCacheRoot)) {
          for (const entry of fs.readdirSync(batchCacheRoot, { withFileTypes: true })) {
            if (entry.isDirectory() && entry.name !== batchKey) {
              try {
                fs.rmSync(path.join(batchCacheRoot, entry.name), { recursive: true, force: true });
                console.log(`🧹 [BATCH CACHE] Membersihkan cache batch lama: ${entry.name}`);
              } catch (_) {}
            }
          }
        }

        fs.mkdirSync(batchFilesDir, { recursive: true });
        console.log(`📦 [BATCH CACHE] Mengunduh seluruh paket batch SEKALI SAJA ke cache lokal (${batchKey})...`);
        console.log(`   Selanjutnya Episode 1..N akan langsung diproses 1-per-1 dari cache tanpa download ulang!`);
        execFileSync('aria2c', [
          '-d', batchFilesDir,
          '-x', '16',
          '-s', '16',
          '-j', '16',
          '--disable-ipv6=true',
          '--file-allocation=none',
          '--seed-time=0',
          '--summary-interval=5',
          '--bt-stop-timeout=300',
          '--bt-tracker-connect-timeout=10',
          '--bt-tracker-timeout=15',
          '--enable-dht=true',
          fullTorrentPath,
        ], { stdio: 'inherit' });
        fs.writeFileSync(batchMarker, new Date().toISOString(), 'utf8');
        console.log(`✅ [BATCH CACHE] Seluruh file batch selesai diunduh ke cache lokal!`);
      } else {
        console.log(`⚡ [BATCH CACHE HIT] Menggunakan paket batch yang sudah terunduh (${batchKey}) — 0 detik download!`);
      }

      const cachedVideos = findVideosRecursive(batchFilesDir);
      const cachedMatch = pickMatchingVideoFile(cachedVideos, targetEpNumber, expectedFileName, targetSeasonNumber);
      if (cachedMatch) {
        return { filePath: cachedMatch, fromBatchCache: true };
      }

      // Fallback jika file episode ini sudah terhapus dari cache sebelumnya (misal re-ingest episode lama)
      console.log(`🎯 File Ep ${targetEpNumber} tidak ada di cache (mungkin sudah diproses & dibersihkan). Mengunduh selektif File Index #${selected.fileIndex} -> "${selected.baseName}"`);
      execFileSync('aria2c', [
        '-d', downloadDir,
        '-x', '16',
        '-s', '16',
        '-j', '16',
        '--disable-ipv6=true',
        '--file-allocation=none',
        '--seed-time=0',
        '--summary-interval=5',
        '--bt-stop-timeout=300',
        `--select-file=${selected.fileIndex}`,
        fullTorrentPath,
      ], { stdio: 'inherit' });
    }
  }

  const videos = findVideosRecursive(downloadDir);
  if (videos.length === 0) {
    throw new Error('File video (.mkv/.mp4) tidak ditemukan setelah proses download selesai.');
  }

  const picked = pickMatchingVideoFile(videos, targetEpNumber, expectedFileName, targetSeasonNumber);
  if (picked) {
    return { filePath: picked, fromBatchCache: false };
  }

  const validVideos = videos.filter(v => v.size > 20 * 1024 * 1024).sort((a, b) => b.size - a.size);
  const fallbackPath = validVideos.length > 0 ? validVideos[0].path : videos.sort((a, b) => b.size - a.size)[0].path;
  return { filePath: fallbackPath, fromBatchCache: false };
}

// ==============================================================================
// COMMAND 1: SEARCH NYAA.SI (4-LAYER SMART FINDER)
// ==============================================================================
async function handleSearchNyaa(options) {
  const animeSlug = options.anime || options.slug || options.q;
  const ep = options.ep || options.episode || '';
  const epNumber = ep !== '' ? parseInt(ep, 10) : null;
  const mode = options.mode || 'any';

  if (!animeSlug) {
    console.error('❌ Parameter --anime <slug/judul> wajib diisi! Contoh: --anime solo-leveling --ep 1');
    process.exit(1);
  }

  console.log(`\n🔍 Mencari di Nyaa.si (4-Layer Smart Search + DoH 1.1.1.1): "${animeSlug}" ${ep ? `Episode ${ep}` : ''} [Mode: ${mode}]...`);

  // Cari data alias anime di D1 terlebih dahulu
  const slugKey = String(animeSlug).toLowerCase().trim();
  const rows = await executeD1Query(
    'SELECT id, title, title_japanese, slug, category FROM animes WHERE slug = ? OR id = ? OR LOWER(title) = ?',
    [slugKey, slugKey, slugKey]
  ).catch(() => []);

  const animeRow = rows[0] || null;
  const isWestern =
    options.category === 'western' ||
    animeRow?.category === 'western' ||
    Boolean(WESTERN_ALIAS_REGISTRY[slugKey]);

  const targetSeason = options.season ? parseInt(options.season, 10) : 1;
  const providerPref = (options.provider || 'all').toLowerCase();
  const d = isWestern
    ? await searchWesternScene({
        queryOrSlug: animeSlug,
        animeRow,
        season: targetSeason,
        epNumber,
        mode,
      })
    : await searchAnimeMultiProvider(null, {
        queryOrSlug: animeSlug,
        epNumber,
        season: targetSeason,
        mode,
        providerPreference: providerPref,
      });
  console.log('----------------------------------------------------------------------');
  console.log(`Anime          : ${d.anime_title} (${(d.category || 'anime').toUpperCase()})`);
  console.log(`Provider Aktif : ${(d.providers_responded || []).join(', ').toUpperCase() || 'MULTI-PROVIDER'}`);
  console.log(`Total Kandidat : ${d.total_found} torrent aktif`);
  console.log('----------------------------------------------------------------------');

  if (d.recommended) {
    const r = d.recommended;
    console.log(`\n🥇 REKOMENDASI #1 TERBAIK (SKOR: ${r.score} POIN):`);
    console.log(`   Judul Rilis  : ${r.title}`);
    console.log(`   Grup & Tipe  : [${r.release_group}] • ${r.type.toUpperCase()} ${r.batch_range ? `(Ep ${r.batch_range.start}-${r.batch_range.end})` : ''}`);
    console.log(`   Resolusi     : ${r.resolution} -> Output HLS Ladder: [${r.output_resolutions.join(', ')}]`);
    console.log(`   Strategi Sub : ${r.has_sub_indo ? '✅ ADA SUB INDO BAWAAN (Extract Indo)' : '🎭 ENGLISH SUB -> ANIMEKU SMART FANSUB TRANSLATE'}`);
    console.log(`   Ukuran & Seed: ${r.size} • ${r.seeders} Seeders`);
    console.log(`   Rincian Skor : ${r.score_breakdown.join(' | ')}`);
  } else {
    console.log('\n⚠️  Tidak ditemukan torrent yang memenuhi syarat.');
  }

  if (d.single_candidates?.length > 1) {
    console.log(`\n📋 Kandidat Single Lainnya (${d.single_candidates.length}):`);
    for (const c of d.single_candidates.slice(0, 5)) {
      console.log(`   • [${c.score} pts] ${c.title} (${c.size}, ⬆️ ${c.seeders})`);
    }
  }
  if (d.batch_candidates?.length > 0) {
    console.log(`\n📦 Kandidat Paket Batch (${d.batch_candidates.length}):`);
    for (const c of d.batch_candidates.slice(0, 4)) {
      console.log(`   • [${c.score} pts] ${c.title} (${c.size}, ⬆️ ${c.seeders})`);
    }
  }
  console.log('');
  return d;
}

// ==============================================================================
// COMMAND 2: AUTO-INGEST 1 EPISODE DARI NYAA.SI (SINGLE ATAU SELECTIVE BATCH)
// ==============================================================================
async function handleAutoIngestNyaa(options) {
  const animeSlug = options.anime || options.slug;
  const epNumber = parseInt(options.ep || options.episode || '1', 10);
  const seasonNumber = options.season ? parseInt(options.season, 10) : 1;
  const mode = (options.mode || 'hls').toLowerCase(); // 'hls' | 'direct'
  const isDryRun = !!options['dry-run'];
  const jobId = options['job-id'] || options.jobId || process.env.JOB_ID || null;

  if (!animeSlug) {
    console.error('❌ Parameter --anime <slug> wajib diisi! Contoh: node backend/scripts/ingest.js auto-ingest --anime solo-leveling --ep 1');
    process.exit(1);
  }

  // 1. Cari anime di D1
  let anime = null;
  const animes = await executeD1Query('SELECT id, title, title_japanese, slug, category, genres, poster_url, banner_url FROM animes WHERE slug = ? OR id = ?', [animeSlug, animeSlug]).catch(() => []);
  if (animes && animes.length) {
    anime = animes[0];
  } else {
    try {
      const res = await fetch(`${WORKER_BASE_URL}/api/v1/anime/${encodeURIComponent(animeSlug)}`);
      if (res.ok) {
        const json = await res.json();
        if (json.data) anime = json.data;
      }
    } catch (_) {}
  }
  if (!anime) {
    anime = {
      id: animeSlug,
      title: animeSlug.replace(/-/g, ' ').replace(/\b\w/g, l => l.toUpperCase()),
      slug: animeSlug,
      category: 'anime',
      genres: '[]',
    };
  }
  const genres = (() => {
    try { return JSON.parse(anime.genres || '[]'); } catch { return []; }
  })();

  await reportJobProgress(jobId, { status: 'downloading', percent: 10, log: `Memulai download episode ${epNumber} (Season ${seasonNumber}) untuk ${anime.title}` });

  // 2. Cari kandidat terbaik di Nyaa.si jika magnet tidak diberikan langsung
  let candidate = null;
  if (options.magnet || options.url) {
    candidate = {
      title: options.title || `${anime.title} - ${seasonNumber > 1 ? `Season ${seasonNumber} ` : ''}Episode ${epNumber}`,
      magnet: options.magnet || options.url,
      type: options.batch ? 'batch' : 'single',
      resolution: '1080p',
      output_resolutions: ['1080p', '720p', '480p'],
      sub_strategy: 'extract_indo',
    };
  } else {
    const searchData = await handleSearchNyaa({
      anime: anime.slug,
      ep: epNumber,
      season: seasonNumber,
      mode: options.batch ? 'batch' : (options.mode || 'any'),
    });
    candidate = searchData.recommended;
    if (!candidate) {
      await reportJobProgress(jobId, { status: 'failed', percent: 0, log: `Tidak ditemukan sumber di Nyaa.si untuk ${anime.title} Episode ${epNumber}` });
      throw new Error(`Tidak ditemukan sumber di Nyaa.si untuk ${anime.title} Episode ${epNumber}`);
    }
  }

  if (isDryRun) {
    console.log(`✅ [DRY-RUN] Kandidat terpilih siap diproses ke [${STORAGE_DRIVER.toUpperCase()}] dalam mode [${mode.toUpperCase()}].`);
    return;
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `animeku_${anime.slug}_ep${epNumber}_`));
  try {
    await reportJobProgress(jobId, { status: 'downloading', percent: 25, log: `Mengunduh video via aria2c: ${candidate.title}` });

    // 3. Download Video via aria2c (Single atau Batch Cache 1x Download)
    const dlResult = await downloadFromNyaaWithAria2(candidate.magnet, {
      isBatch: candidate.type === 'batch',
      targetEpNumber: epNumber,
      targetSeasonNumber: seasonNumber,
      downloadDir: path.join(workDir, 'dl'),
      torrentFilePath: options.torrentFilePath || null,
    });
    const videoFilePath = typeof dlResult === 'string' ? dlResult : dlResult.filePath;
    const fromBatchCache = typeof dlResult === 'object' && !!dlResult.fromBatchCache;
    console.log(`✅ Video siap diproses: ${videoFilePath}`);

    await reportJobProgress(jobId, { status: 'extracting_sub', percent: 50, log: `Video berhasil diunduh. Mengekstrak subtitle & audio stream...` });

    // 4. Ekstrak Subtitle Indo / Smart Translate jika hanya Sub Inggris
    const subResult = await extractAndProcessSubtitleFromVideo(videoFilePath, {
      category: anime.category,
      animeSlug: anime.slug,
      animeTitle: anime.title,
      genres,
      epNumber,
      workDir,
    });

    await reportJobProgress(jobId, { status: 'uploading', percent: 65, log: `Mengunggah subtitle ke ${STORAGE_DRIVER.toUpperCase()}...` });

    const basePrefix = seasonNumber > 1
      ? `${anime.category}/${anime.slug}/s${seasonNumber}-ep-${epNumber}`
      : `${anime.category}/${anime.slug}/ep-${epNumber}`;
    let subIndoUrl = null;
    const availableSubs = ['id'];

    await reportJobProgress(jobId, { status: mode === 'hls' ? 'transcoding' : 'uploading', percent: 75, log: `Memproses encoding video (${mode.toUpperCase()})...` });

    // 5. Konversi Multi-Resolution HLS fMP4 Single-File atau Direct Upload (Dengan Circuit-Breaker Fallback)
    const uploadVideoPath = ensureJapanesePrimaryAudio(videoFilePath, workDir);
    let streamUrl = '';
    const properTitle = seasonNumber > 1
      ? `${anime.title || anime.slug} - Season ${seasonNumber} Episode ${epNumber}`
      : `${anime.title || anime.slug} - Episode ${epNumber}`;

    if (mode === 'hls' && hasCommand('ffmpeg')) {
      try {
        const hlsDir = path.join(workDir, 'hls');
        const hlsBuild = buildMultiResHlsFmp4(uploadVideoPath, hlsDir);

        for (const fileFullPath of hlsBuild.files) {
          const fileName = path.basename(fileFullPath);
          await uploadToStorage(`${basePrefix}/${fileName}`, fileFullPath);
        }
        streamUrl = `${MEDIA_BASE_URL}/${basePrefix}/master.m3u8`;
      } catch (hlsErr) {
        console.warn(`⚠️ HLS transcoding gagal (${hlsErr.message}). Mengaktifkan circuit-breaker fallback ke Direct MKV/MP4...`);
        const ext = path.extname(uploadVideoPath).replace('.', '') || 'mkv';
        const videoKey = `${basePrefix}/video.${ext}`;
        streamUrl = await uploadToStorage(videoKey, uploadVideoPath, null, properTitle, anime.title || anime.slug);
      }
    } else {
      const ext = path.extname(uploadVideoPath).replace('.', '') || 'mkv';
      const videoKey = `${basePrefix}/video.${ext}`;
      streamUrl = await uploadToStorage(videoKey, uploadVideoPath, null, properTitle, anime.title || anime.slug);
    }

    // 6. Upload Subtitle (.id.ass & .en.ass) ke Bunny Stream Captions API atau Storage
    await reportJobProgress(jobId, { status: 'uploading', percent: 85, log: `Mengunggah subtitle ke ${STORAGE_DRIVER.toUpperCase()}...` });
    const bunnyVideoGuid = STORAGE_DRIVER === 'bunny'
      ? (streamUrl.match(/\.b-cdn\.net\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i)?.[1] || null)
      : null;

    if (subResult.subIndoPath && fs.existsSync(subResult.subIndoPath)) {
      if (bunnyVideoGuid) {
        subIndoUrl = await uploadCaptionToBunny(bunnyVideoGuid, subResult.subIndoPath, 'id', 'Bahasa Indonesia');
      } else {
        const subIndoKey = `${basePrefix}/sub.id.ass`;
        subIndoUrl = await uploadToStorage(subIndoKey, subResult.subIndoPath);
      }
    }
    if (subResult.subEngPath && fs.existsSync(subResult.subEngPath)) {
      if (bunnyVideoGuid) {
        await uploadCaptionToBunny(bunnyVideoGuid, subResult.subEngPath, 'en', 'English');
      } else {
        const subEngKey = `${basePrefix}/sub.en.ass`;
        await uploadToStorage(subEngKey, subResult.subEngPath);
      }
      availableSubs.push('en');
    }

    await reportJobProgress(jobId, { status: 'uploading', percent: 90, log: `Mendaftarkan episode ke database Cloudflare D1...` });

    // 7. Registrasi ke Database D1 via Webhook /api/v1/internal/ingest
    const webhookRes = await fetch(`${WORKER_BASE_URL}/api/v1/internal/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        anime_slug: anime.slug,
        season_number: seasonNumber,
        episode_number: epNumber,
        title: seasonNumber > 1 ? `Season ${seasonNumber} - Episode ${epNumber}` : `Episode ${epNumber}`,
        server_r2_url: streamUrl,
        sub_url: subIndoUrl,
        sub_type: subIndoUrl ? 'external' : 'embedded',
        available_subs: availableSubs,
        provider: 'nyaa',
        job_id: options.job_id || null,
      }),
    });
    const webhookJson = await webhookRes.json();
    console.log(`\n🎉 AUTO-INGEST SELESAI: ${anime.title} ${seasonNumber > 1 ? `Season ${seasonNumber} ` : ''}Episode ${epNumber}`);
    console.log(`   • Stream URL : ${streamUrl}`);
    console.log(`   • Sub Indo   : ${subIndoUrl || 'Embedded'}`);
    console.log(`   • Status D1  : ${webhookJson.message}\n`);

    await reportJobProgress(jobId, {
      status: 'completed',
      percent: 100,
      log: `Ingestion selesai! Stream URL: ${streamUrl}`,
      streamUrl,
      subIndoUrl
    });

    if (fromBatchCache && videoFilePath && fs.existsSync(videoFilePath)) {
      try {
        fs.rmSync(videoFilePath, { force: true });
        console.log(`🧹 [BATCH CACHE] File episode selesai diunggah & dibersihkan dari cache: ${path.basename(videoFilePath)}`);
      } catch (_) {}
    }
  } catch (err) {
    await reportJobProgress(jobId, {
      status: 'failed',
      percent: 0,
      log: `Error eksekusi pipeline: ${err.message}`
    });
    throw err;
  } finally {
    // 8. Bersihkan disk sementara (Penting untuk Rolling Loop di Vast.ai / GitHub Actions / Google Colab!)
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
      console.log(`🧹 [CLEANUP] Disk storage episode lokal dibersihkan: ${workDir}`);
    } catch (cleanErr) {
      console.warn(`⚠️ Gagal membersihkan folder temporary ${workDir}: ${cleanErr.message}`);
    }
  }
}

// ==============================================================================
// COMMAND 3A: PROSES 1 PAKET TORRENT BATCH (5GB - 30GB ROLLING FILE SELECTION)
// Digunakan ketika terdapat 1 file/magnet torrent Batch yang memuat banyak episode
// ==============================================================================
async function handleBatchSeasonRolling(options) {
  const animeSlug = options.anime || options.slug;
  const seasonNumber = options.season ? parseInt(options.season, 10) : 1;
  const rangeStr = (options.range || '').trim();
  const isAll = !rangeStr || rangeStr.toLowerCase() === 'all';
  const mode = options.mode || 'direct';
  const isDryRun = !!options['dry-run'];
  const skipExisting = options['skip-existing'] || options.skipExisting || false;
  let customMagnet = options.magnet || options.url || null;

  if (!animeSlug) {
    console.error('❌ Parameter --anime <slug> wajib diisi! Contoh: --anime solo-leveling');
    process.exit(1);
  }

  let startEp = null;
  let endEp = null;
  if (!isAll && rangeStr.includes('-')) {
    const parts = rangeStr.split('-').map(n => parseInt(n.trim(), 10));
    startEp = isNaN(parts[0]) ? null : parts[0];
    endEp = isNaN(parts[1]) ? null : parts[1];
  }

  let batchCandidate = null;
  if (customMagnet) {
    batchCandidate = {
      title: `${animeSlug} Season ${seasonNumber} Batch (Manual Input)`,
      magnet: customMagnet,
      type: 'batch',
      resolution: '1080p',
    };
  } else {
    const searchData = await handleSearchNyaa({ anime: animeSlug, season: seasonNumber, mode: 'batch' });
    batchCandidate = searchData.recommended || searchData.batch_candidates?.[0];
  }

  if (!batchCandidate) {
    if (options.strategy === 'batch') {
      console.error(`❌ Tidak ditemukan paket torrent Batch di Nyaa.si untuk "${animeSlug}" Season ${seasonNumber}.`);
      process.exit(1);
    }
    console.log(`\nℹ️ Tidak ditemukan paket torrent Batch tunggal (5GB+) untuk "${animeSlug}" Season ${seasonNumber}.`);
    console.log(`🔄 Mengalihkan otomatis ke mode MULTI-SELECT (Mencari dan memproses episode ${startEp || 1} s/d ${endEp || 12} secara individual)...\n`);
    return await handleMultiSelectEpisodic(options);
  }

  let firstEp = startEp || batchCandidate.batch_range?.start || 1;
  let lastEp = endEp || batchCandidate.batch_range?.end || 12;

  // 1. Cek episode yang sudah ada jika skip-existing aktif (sesuai season)
  const existingEpisodes = new Set();
  if (skipExisting) {
    try {
      const checkRes = await fetch(`${WORKER_BASE_URL}/api/v1/anime/${encodeURIComponent(animeSlug)}`);
      if (checkRes.ok) {
        const checkJson = await checkRes.json();
        if (checkJson.data && Array.isArray(checkJson.data.episodes)) {
          for (const ep of checkJson.data.episodes) {
            const epSeason = ep.season_number || 1;
            if (epSeason === seasonNumber) {
              existingEpisodes.add(ep.episode_number);
            }
          }
          console.log(`ℹ️ [SKIP-EXISTING] Terdeteksi ${existingEpisodes.size} episode Season ${seasonNumber} sudah terdaftar di database D1.`);
        }
      }
    } catch (checkErr) {
      console.warn(`⚠️ Gagal memeriksa episode existing (${checkErr.message}), proses tetap lanjut.`);
    }
  }

  // 2. Siapkan folder cache metadata batch agar unduh .torrent hanya 1 KALI saja untuk seluruh season
  const batchMetaDir = fs.mkdtempSync(path.join(os.tmpdir(), `animeku_batch_meta_${animeSlug}_`));
  let cachedTorrentPath = null;

  try {
    console.log(`\n======================================================================`);
    console.log(`📦 MEMULAI ROLLING BATCH INGEST: ${animeSlug} (Episode ${firstEp} s/d ${lastEp})`);
    console.log(`   Torrent Batch: ${batchCandidate.title}`);
    console.log(`   Storage      : ${STORAGE_DRIVER.toUpperCase()} (${MEDIA_BASE_URL})`);
    console.log(`   Mode         : ${mode.toUpperCase()} (Direct Single-File Fast Ingest)`);
    console.log(`   Skip Existing: ${skipExisting ? 'AKTIF (Otomatis lewati episode yang sudah terbit)' : 'NONAKTIF'}`);
    console.log(`======================================================================\n`);

    // Pra-unduh metadata torrent batch 1 kali di awal
    if (!isDryRun && hasCommand('aria2c') && !/v\.qq\.com|wetv\.vip/i.test(batchCandidate.magnet)) {
      console.log(`⏳ Mengambil metadata .torrent batch sekali di awal (Hemat waktu & bandwidth)...`);
      try {
        cachedTorrentPath = await ensureTorrentFile(batchCandidate.magnet, batchMetaDir);
        if (cachedTorrentPath) {
          console.log(`✅ Metadata .torrent berhasil disimpan di cache: ${path.basename(cachedTorrentPath)}\n`);

          if (isAll) {
            try {
              const fileListOut = execFileSync('aria2c', ['--show-files', cachedTorrentPath], { encoding: 'utf8' });
              const vids = fileListOut.split('\n').filter(l => /\.(mkv|mp4|webm)$/i.test(l) && !/\b(ncop|nced|pv|preview|cm|menu)\b/i.test(l));
              if (vids.length > 0) {
                lastEp = vids.length;
                console.log(`🔍 [AUTO-DETECT BATCH] Terdeteksi total ${lastEp} file episode video di dalam paket batch.`);
              }
            } catch (_) {}
          }
        }
      } catch (metaErr) {
        console.warn(`⚠️ Pra-unduh metadata batch gagal/timeout (${metaErr.message}). Fallback ke unduh per episode.`);
      }
    }

    for (let ep = firstEp; ep <= lastEp; ep++) {
      if (existingEpisodes.has(ep)) {
        console.log(`⏩ [SKIP-EXISTING] Episode ${ep} sudah aktif dan tersimpan di database. Melewati download.`);
        continue;
      }

      console.log(`\n▶️  [ROLLING LOOP ${ep}/${lastEp}] Memproses Season ${seasonNumber} Episode ${ep}...`);
      await handleAutoIngestNyaa({
        anime: animeSlug,
        ep: String(ep),
        season: String(seasonNumber),
        magnet: batchCandidate.magnet,
        batch: true,
        mode,
        torrentFilePath: cachedTorrentPath,
        'dry-run': isDryRun,
      });
      console.log(`🧹 [CLEANUP] Disk storage episode ${ep} berhasil dibersihkan dari runner.`);
    }

    console.log(`\n🏆 SELURUH SEASON ${seasonNumber} (${firstEp} - ${lastEp}) BERHASIL DIPROSES & DIUNGGAH!`);
  } finally {
    // 3. Pastikan metadata batch dihapus dari runner storage
    try {
      fs.rmSync(batchMetaDir, { recursive: true, force: true });
      console.log(`🧹 [CLEANUP] Cache metadata torrent batch telah dihapus: ${batchMetaDir}`);
    } catch (_) {}

    // Tampilkan sisa ruang penyimpanan di sistem Linux/Colab/GitHub runner
    if (os.platform() !== 'win32') {
      try {
        console.log(`\n📊 Status Kapasitas Ruang Disk Saat Ini:`);
        const dfOut = execFileSync('df', ['-h', '/tmp'], { encoding: 'utf8' });
        console.log(dfOut);
      } catch (_) {}
    }
  }
}

// ==============================================================================
// COMMAND 3B: MULTI-SELECT EPISODIK (CARI & INGEST EPISODE 1-12/1-24 INDIVIDUAL)
// Digunakan ketika uploader merilis per episode secara terpisah (single torrents)
// ==============================================================================
async function handleMultiSelectEpisodic(options) {
  const animeSlug = options.anime || options.slug;
  const seasonNumber = options.season ? parseInt(options.season, 10) : 1;
  const rangeStr = options.range || '1-12';
  const mode = options.mode || 'direct';
  const isDryRun = !!options['dry-run'];
  const skipExisting = options['skip-existing'] || options.skipExisting || false;

  if (!animeSlug) {
    console.error('❌ Parameter --anime <slug> wajib diisi! Contoh: --anime solo-leveling --range 1-12');
    process.exit(1);
  }

  // Parse episode target: mendukung "1-12", "1-24", atau "1,2,3,4"
  let targetEpisodes = [];
  if (rangeStr.includes('-')) {
    const [startEp, endEp] = rangeStr.split('-').map(n => parseInt(n.trim(), 10));
    const s = Math.min(startEp || 1, endEp || 12);
    const e = Math.max(startEp || 1, endEp || 12);
    for (let i = s; i <= e; i++) targetEpisodes.push(i);
  } else if (rangeStr.includes(',')) {
    targetEpisodes = rangeStr.split(',').map(n => parseInt(n.trim(), 10)).filter(n => !isNaN(n));
  } else {
    targetEpisodes = [parseInt(rangeStr.trim(), 10) || 1];
  }

  console.log(`\n======================================================================`);
  console.log(`🔍 MEMULAI MULTI-SELECT EPISODIK INGEST: ${animeSlug} (Season ${seasonNumber})`);
  console.log(`   Daftar Episode Target : Ep ${targetEpisodes[0]} s/d Ep ${targetEpisodes[targetEpisodes.length - 1]} (Total ${targetEpisodes.length} episode)`);
  console.log(`   Metode                : Cari rilis single individual per episode di Nyaa.si`);
  console.log(`   Storage               : ${STORAGE_DRIVER.toUpperCase()} (${MEDIA_BASE_URL})`);
  console.log(`   Mode Video            : ${mode.toUpperCase()} (Direct Single-File Fast Ingest)`);
  console.log(`   Skip Existing         : ${skipExisting ? 'AKTIF (Otomatis lewati episode yang sudah terbit)' : 'NONAKTIF'}`);
  console.log(`======================================================================\n`);

  // Cek episode yang sudah ada jika skip-existing aktif (sesuai season)
  const existingEpisodes = new Set();
  if (skipExisting) {
    try {
      const checkRes = await fetch(`${WORKER_BASE_URL}/api/v1/anime/${encodeURIComponent(animeSlug)}`);
      if (checkRes.ok) {
        const checkJson = await checkRes.json();
        if (checkJson.data && Array.isArray(checkJson.data.episodes)) {
          for (const ep of checkJson.data.episodes) {
            const epSeason = ep.season_number || 1;
            if (epSeason === seasonNumber) {
              existingEpisodes.add(ep.episode_number);
            }
          }
          console.log(`ℹ️ [SKIP-EXISTING] Terdeteksi ${existingEpisodes.size} episode Season ${seasonNumber} sudah terdaftar di database D1.`);
        }
      }
    } catch (checkErr) {
      console.warn(`⚠️ Gagal memeriksa episode existing (${checkErr.message}), proses tetap lanjut.`);
    }
  }

  let successCount = 0;
  let skippedCount = 0;
  let failedCount = 0;

  for (const ep of targetEpisodes) {
    if (existingEpisodes.has(ep)) {
      console.log(`⏩ [SKIP-EXISTING] Episode ${ep} (Season ${seasonNumber}) sudah aktif di database D1. Melewati download.`);
      skippedCount++;
      continue;
    }

    console.log(`\n▶️  [MULTI-SELECT EPISODE ${ep}/${targetEpisodes[targetEpisodes.length - 1]}] Mencari rilis single Season ${seasonNumber} & memproses Episode ${ep}...`);
    try {
      // Auto-ingest per episode akan mencari single torrent khusus episode ini (mode: 'single')!
      await handleAutoIngestNyaa({
        anime: animeSlug,
        ep: String(ep),
        season: String(seasonNumber),
        batch: false, // SINGLE TORRENT PER EPISODE
        mode,
        'dry-run': isDryRun,
      });
      console.log(`🧹 [CLEANUP] Disk storage episode ${ep} berhasil dibersihkan dari runner.`);
      successCount++;
    } catch (epErr) {
      console.error(`⚠️ Gagal memproses Episode ${ep}: ${epErr.message}`);
      failedCount++;
    }
  }

  console.log(`\n🏆 MULTI-SELECT SELESAI: ${successCount} episode sukses, ${skippedCount} dilewati, ${failedCount} gagal.`);
  if (os.platform() !== 'win32') {
    try {
      console.log(`\n📊 Status Kapasitas Ruang Disk Saat Ini:`);
      const dfOut = execFileSync('df', ['-h', '/tmp'], { encoding: 'utf8' });
      console.log(dfOut);
    } catch (_) {}
  }
}

// ==============================================================================
// COMMAND 4: VAST.AI WORKER DAEMON (AMBIL ANTREAN DARI ingestion_jobs)
// Siklus Hidup Cerdas (Smart Lifecycle):
// 1. Ambil antrean berikutnya via GET /api/v1/ingestion/jobs/next.
// 2. Jika ada job baru yang ditambahkan Admin saat job lain sedang diproses,
//    worker langsung mengambil job tersebut pada putaran loop berikutnya tanpa jeda.
// 3. Jika antrean kosong (0 queued):
//    - Memulai Grace Period / Idle Cooldown (Default: 300 detik / 5 menit).
//    - Jika admin memasukkan job dalam 5 menit ini, timer reset ke 0 & job diproses.
//    - Jika sampai 5 menit tidak ada job baru, worker otomatis mematikan instance Vast.ai.
// ==============================================================================
async function handleWorkerDaemon(options) {
  const runOnce = !!options.once;
  const mode = options.mode || 'hls';
  const workerName = options.worker || process.env.WORKER_NODE || 'vastai-gpu';
  const isColabWorker = workerName === 'google-colab' || Boolean(process.env.COLAB_RELEASE_TAG);
  const defaultAutoStop = isColabWorker ? 'false' : 'true';
  const autoStopEnabled = (process.env.VASTAI_AUTO_STOP || defaultAutoStop).toLowerCase() === 'true';
  const idleTimeoutSeconds = parseInt(process.env.VASTAI_IDLE_TIMEOUT_SECONDS || '300', 10);
  const pollIntervalSeconds = 15;
  let accumulatedIdleSeconds = 0;

  console.log(`\n======================================================================`);
  console.log(`🤖 CLOUD INGESTION WORKER DAEMON BERJALAN (${workerName})`);
  console.log(`   Storage Driver  : ${STORAGE_DRIVER.toUpperCase()} (${MEDIA_BASE_URL})`);
  console.log(`   Default Mode    : ${mode.toUpperCase()}${mode === 'direct' ? ' (Direct Single-File Fast Streaming)' : ' (fMP4 Single-File Byte-Range)'}`);
  console.log(`   Auto-Stop Policy: ${autoStopEnabled ? `AKTIF (${idleTimeoutSeconds}s / ${(idleTimeoutSeconds / 60).toFixed(1)} menit Cooldown)` : 'STANDBY (Non-stop)'}`);
  console.log(`======================================================================\n`);

  while (true) {
    let nextJobData = null;
    try {
      const res = await fetch(`${WORKER_BASE_URL}/api/v1/ingestion/jobs/next?worker=${encodeURIComponent(workerName)}`);
      const json = await res.json();
      nextJobData = json.data;
    } catch (fetchErr) {
      console.warn(`⚠️ Gagal menghubungi API server (${fetchErr.message}). Mencoba lagi dalam ${pollIntervalSeconds} detik...`);
    }

    if (!nextJobData) {
      if (runOnce) {
        console.log('🛑 [RUN-ONCE] Antrean kosong. Menghentikan worker.');
        break;
      }

      accumulatedIdleSeconds += pollIntervalSeconds;
      const remainingSeconds = Math.max(0, idleTimeoutSeconds - accumulatedIdleSeconds);

      if (autoStopEnabled) {
        console.log(`⏳ Antrean kosong (0 queued). Cooldown aktif: ${accumulatedIdleSeconds}/${idleTimeoutSeconds}s (Sisa ${(remainingSeconds / 60).toFixed(1)}m sebelum Auto-Stop)...`);

        if (accumulatedIdleSeconds >= idleTimeoutSeconds) {
          console.log(`\n🛑 IDLE TIMEOUT REACHED (${idleTimeoutSeconds}s tanpa job baru).`);
          console.log('⚡ Menjalankan prosedur penghentian mesin Vast.ai untuk memutus biaya sewa...');

          // 1. Hentikan instance via API Vast.ai jika kredensial tersedia
          const vastApiKey = process.env.VASTAI_API_KEY;
          const vastInstanceId = process.env.VASTAI_INSTANCE_ID;
          if (vastApiKey && vastInstanceId) {
            try {
              console.log(`📡 Memanggil Vast.ai API untuk menghentikan instance #${vastInstanceId}...`);
              const stopRes = await fetch(`https://cloud.vast.ai/api/v0/instances/${vastInstanceId}/stop/`, {
                method: 'PUT',
                headers: { 'Authorization': `Bearer ${vastApiKey}`, 'Content-Type': 'application/json' },
              });
              const stopJson = await stopRes.json();
              console.log('✅ Status Vast.ai Stop Response:', stopJson);
            } catch (apiErr) {
              console.warn(`⚠️ Vast.ai API stop error: ${apiErr.message}`);
            }
          }

          // 2. Coba shutdown sistem lokal VM/Container jika diizinkan
          try {
            console.log('🔌 Mengirim sinyal shutdown / poweroff ke sistem...');
            spawnSync('poweroff', [], { stdio: 'ignore' });
          } catch (_) {}

          console.log('👋 Worker daemon selesai.');
          break;
        }
      } else {
        console.log(`ℹ️  Antrean kosong. Menunggu ${pollIntervalSeconds} detik untuk job baru...`);
      }

      await new Promise(r => setTimeout(r, pollIntervalSeconds * 1000));
      continue;
    }

    // JIKA MENEMUKAN JOB: Reset counter idle kembali ke 0 seketika!
    accumulatedIdleSeconds = 0;
    const job = nextJobData;
    const jobSeason = job.season_number || 1;

    console.log(`\n⚡ MENERIMA JOB [${job.id}]: ${job.anime_title || job.anime_slug} - ${jobSeason > 1 ? `Season ${jobSeason} ` : ''}Episode ${job.episode_number}`);
    console.log(`   Sumber: [${job.source_provider || 'nyaa'}] ${job.source_title || '-'}`);
    console.log(`   Status: Mengunci job dan memulai pemrosesan video + subtitle...`);

    try {
      await handleAutoIngestNyaa({
        anime: job.anime_slug,
        ep: String(job.episode_number),
        season: String(jobSeason),
        magnet: job.magnet_or_url,
        batch: job.source_type === 'batch',
        mode,
        job_id: job.id,
      });
      console.log(`✅ Job [${job.id}] SELESAI DENGAN SUKSES! Memeriksa apakah ada antrean baru yang ditambahkan...`);
    } catch (err) {
      if (err.isAdminAborted) {
        console.log(`⏹️ Job [${job.id}] dihentikan sesuai status Admin (${err.message}).`);
      } else {
        console.error(`❌ Job [${job.id}] GAGAL:`, err.message);
        try {
          await fetch(`${WORKER_BASE_URL}/api/v1/ingestion/jobs/${job.id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              status: 'failed',
              error_message: err.message,
            }),
          });
        } catch (_) {}
      }
    }

    if (runOnce) break;
    // Loop kembali ke atas secara instan untuk memeriksa apakah admin menambahkan job baru saat job sebelumnya sedang berjalan!
  }
}

// ==============================================================================
// FUNGSI LEGACY (EPISODE MANUAL, SUBTITLE INJECT, CATALOG STATUS, BATCH SYNC)
// ==============================================================================
async function handleIngestEpisode(options) {
  const animeSlug = options.anime || options.slug;
  const epNumber = parseInt(options.ep || options.episode || '1', 10);
  const videoSource = options.video;
  const subSource = options.sub || options.subtitle;
  const customTitle = options.title || `Episode ${epNumber}`;
  const customThumb = options.thumb;
  const customFallback = options.fallback;
  const isDryRun = !!options['dry-run'];

  if (!animeSlug) {
    console.error('❌ Parameter --anime <slug> wajib disertakan! Contoh: --anime solo-leveling');
    process.exit(1);
  }

  console.log('\n======================================================');
  console.log(`🚀 MEMULAI PIPELINE INGESTION: ${animeSlug} - Episode ${epNumber}`);
  console.log('======================================================');

  const animes = await executeD1Query('SELECT id, title, slug, category, poster_url FROM animes WHERE slug = ? OR id = ?', [animeSlug, animeSlug]);
  if (!animes.length) {
    console.error(`❌ Anime dengan slug/id "${animeSlug}" tidak ditemukan di database D1!`);
    process.exit(1);
  }

  const anime = animes[0];
  const category = options.category || anime.category || 'anime';
  console.log(`📦 Anime: ${anime.title} (Kategori: ${category.toUpperCase()})`);

  let r2VideoUrl = '';
  let ext = 'mp4';

  if (videoSource) {
    if (videoSource.endsWith('.mkv')) ext = 'mkv';
    else if (videoSource.endsWith('.webm')) ext = 'webm';
    const basePrefix = `${category}/${anime.slug}/ep-${epNumber}`;
    const videoKey = `${basePrefix}/video.${ext}`;

    if (isDryRun) {
      console.log(`[DRY-RUN] Akan mengunggah video ke Storage key: ${videoKey}`);
      r2VideoUrl = `${MEDIA_BASE_URL}/${videoKey}`;
    } else {
      const videoBuffer = await getBufferFromPathOrUrl(videoSource);
      const properTitle = `${anime.title || anime.slug} - Episode ${epNumber}`;
      r2VideoUrl = await uploadToStorage(videoKey, videoBuffer, null, properTitle, anime.title || anime.slug);
    }
  } else {
    const basePrefix = `${category}/${anime.slug}/ep-${epNumber}`;
    const videoKey = `${basePrefix}/video.${ext}`;
    r2VideoUrl = `${MEDIA_BASE_URL}/${videoKey}`;
    console.log(`ℹ️  Menggunakan path standar Storage: ${r2VideoUrl}`);
  }

  let r2SubUrl = null;
  let subType = 'embedded';

  if (subSource) {
    const subExt = subSource.endsWith('.srt') ? 'srt' : 'ass';
    const basePrefix = `${category}/${anime.slug}/ep-${epNumber}`;
    const subKey = `${basePrefix}/sub.id.${subExt}`;

    if (isDryRun) {
      console.log(`[DRY-RUN] Akan mengunggah subtitle ke Storage key: ${subKey}`);
      r2SubUrl = `${MEDIA_BASE_URL}/${subKey}`;
      subType = 'external';
    } else {
      const subBuffer = await getBufferFromPathOrUrl(subSource);
      r2SubUrl = await uploadToStorage(subKey, subBuffer);
      subType = 'external';
    }
  }

  const episodeId = `${anime.id}-ep-${epNumber}`;
  const thumbnailUrl = customThumb || anime.poster_url;
  const fallbackUrl = customFallback || `https://stream.animeku.app/${anime.slug}-ep-${epNumber}/master.m3u8`;

  if (!isDryRun) {
    const existingEp = await executeD1Query('SELECT id FROM episodes WHERE id = ?', [episodeId]);

    if (existingEp.length > 0) {
      await executeD1Query(`
        UPDATE episodes SET
          title = ?, thumbnail_url = ?, server_r2_url = ?, server_fallback_url = ?,
          has_sub_indo = 1, sub_indo_type = ?, sub_indo_url = ?, available_subs = '["id", "en"]'
        WHERE id = ?
      `, [customTitle, thumbnailUrl, r2VideoUrl, fallbackUrl, subType, r2SubUrl, episodeId]);
      console.log(`🔄 Episode ${epNumber} berhasil DIPERBARUI di D1!`);
    } else {
      await executeD1Query(`
        INSERT INTO episodes (
          id, anime_id, episode_number, title, thumbnail_url,
          server_r2_url, server_fallback_url, has_sub_indo,
          sub_indo_type, sub_indo_url, available_subs, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, '["id", "en"]', datetime('now'))
      `, [episodeId, anime.id, epNumber, customTitle, thumbnailUrl, r2VideoUrl, fallbackUrl, subType, r2SubUrl]);
      console.log(`✨ Episode ${epNumber} baru berhasil DIDAFTARKAN di D1!`);
    }

    const countRes = await executeD1Query('SELECT COUNT(*) as total FROM episodes WHERE anime_id = ?', [anime.id]);
    const totalEps = countRes[0]?.total || epNumber;
    await executeD1Query("UPDATE animes SET total_episodes = MAX(total_episodes, ?), updated_at = datetime('now') WHERE id = ?", [totalEps, anime.id]);
  }
}

async function handleInjectSubtitle(options) {
  const animeSlug = options.anime || options.slug;
  const epNumber = parseInt(options.ep || options.episode || '1', 10);
  const subSource = options.sub || options.subtitle;
  const shouldTranslate = !!options.translate;

  if (!animeSlug || !subSource) {
    console.error('❌ Parameter --anime <slug> dan --sub <file/url> wajib disertakan!');
    process.exit(1);
  }

  const animes = await executeD1Query('SELECT id, title, slug, category, genres FROM animes WHERE slug = ? OR id = ?', [animeSlug, animeSlug]);
  if (!animes.length) {
    console.error(`❌ Anime "${animeSlug}" tidak ditemukan di D1!`);
    process.exit(1);
  }

  const anime = animes[0];
  const category = anime.category || 'anime';
  let subBuffer = await getBufferFromPathOrUrl(subSource);

  if (shouldTranslate) {
    console.log('🎭 Menerjemahkan subtitle dengan Animeku Smart Fansub Engine...');
    const genres = (() => { try { return JSON.parse(anime.genres || '[]'); } catch { return []; } })();
    const translated = await translateSubtitleContent(subBuffer.toString('utf8'), {
      format: subSource.endsWith('.srt') ? 'srt' : 'ass',
      category,
      genres,
      animeTitle: anime.title,
    });
    subBuffer = Buffer.from(translated.content, 'utf8');
  }

  const basePrefix = `${category}/${anime.slug}/ep-${epNumber}`;
  const subKey = `${basePrefix}/sub.id.ass`;
  const r2SubUrl = await uploadToStorage(subKey, subBuffer);

  const episodeId = `${anime.id}-ep-${epNumber}`;
  await executeD1Query(`
    UPDATE episodes SET has_sub_indo = 1, sub_indo_type = 'external', sub_indo_url = ?
    WHERE id = ? OR (anime_id = ? AND episode_number = ?)
  `, [r2SubUrl, episodeId, anime.id, epNumber]);

  console.log(`✅ Subtitle eksternal berhasil diinjeksi dan diupdate di D1: ${r2SubUrl}\n`);
}

async function handleCatalogStatus() {
  console.log('\n📊 MEMERIKSA STATUS KATALOG, EPISODE & ANTREAN INGESTION DI D1...');

  const totalAnimes = await executeD1Query('SELECT COUNT(*) as count FROM animes');
  const totalEpisodes = await executeD1Query('SELECT COUNT(*) as count FROM episodes');
  const activeR2 = await executeD1Query("SELECT COUNT(*) as count FROM episodes WHERE server_r2_url IS NOT NULL AND server_r2_url != ''");
  const subIndoAvailable = await executeD1Query('SELECT COUNT(*) as count FROM episodes WHERE has_sub_indo = 1');
  const queuedJobs = await executeD1Query("SELECT COUNT(*) as count FROM ingestion_jobs WHERE status = 'queued'");

  console.log('------------------------------------------------------');
  console.log(`Driver Storage Aktif            : ${STORAGE_DRIVER.toUpperCase()} (${MEDIA_BASE_URL})`);
  console.log(`Total Judul Anime/Donghua/Barat : ${totalAnimes[0]?.count || 0}`);
  console.log(`Total Episode Terdaftar         : ${totalEpisodes[0]?.count || 0}`);
  console.log(`Episode dengan Stream Utama     : ${activeR2[0]?.count || 0}`);
  console.log(`Episode dengan Sub Indo Aktif   : ${subIndoAvailable[0]?.count || 0}`);
  console.log(`Antrean Job Menunggu (Queued)   : ${queuedJobs[0]?.count || 0}`);
  console.log('------------------------------------------------------\n');
}

async function handleBatchSyncR2() {
  console.log('\n🔄 MEMULAI BATCH SINKRONISASI PATH STORAGE UNTUK EPISODE EMPTY...');
  const episodes = await executeD1Query(`
    SELECT e.id, e.anime_id, e.episode_number, a.slug, a.category
    FROM episodes e
    JOIN animes a ON e.anime_id = a.id
    WHERE e.server_r2_url IS NULL OR e.server_r2_url = ''
  `);

  for (const ep of episodes) {
    const category = ep.category || 'anime';
    const slug = ep.slug || ep.anime_id;
    const streamUrl = `${MEDIA_BASE_URL}/${category}/${slug}/ep-${ep.episode_number}.mp4`;
    await executeD1Query('UPDATE episodes SET server_r2_url = ? WHERE id = ?', [streamUrl, ep.id]);
  }
  console.log(`✅ Berhasil mensinkronkan ${episodes.length} episode ke ${MEDIA_BASE_URL}!\n`);
}

function parseArgs() {
  const args = process.argv.slice(2);
  const command = args[0];
  const options = {};

  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      const key = arg.replace(/^--/, '');
      const nextArg = args[i + 1];
      if (nextArg && !nextArg.startsWith('--')) {
        options[key] = nextArg;
        i++;
      } else {
        options[key] = true;
      }
    }
  }
  return { command, options };
}

async function main() {
  const { command, options } = parseArgs();

  switch (command) {
    case 'search':
    case 'nyaa':
      await handleSearchNyaa(options);
      break;

    case 'auto-ingest':
    case 'pull':
      await handleAutoIngestNyaa(options);
      break;

    case 'batch-season':
    case 'batch':
      await handleBatchSeasonRolling(options);
      break;

    case 'multi-select':
    case 'multi':
    case 'multi-episodes':
      await handleMultiSelectEpisodic(options);
      break;

    case 'worker-daemon':
    case 'worker':
      await handleWorkerDaemon(options);
      break;

    case 'discover-series':
    case 'discover':
      await autoDiscoverNewSeries({
        executeD1Query,
        category: options.category || 'anime',
        limit: parseInt(options.limit || '4', 10),
        dryRun: !!options['dry-run'],
      });
      break;

    case 'translate-sub': {
      const inFile = options.in || options.sub;
      const outFile = options.out || (inFile ? inFile.replace(/(\.en)?\.(ass|srt)$/i, '.id.ass') : null);
      const cat = options.category || 'anime';
      if (!inFile || !fs.existsSync(inFile)) {
        console.error('❌ File input --in <path.en.ass> wajib ada!');
        process.exit(1);
      }
      const raw = fs.readFileSync(inFile, 'utf8');
      const res = await translateSubtitleContent(raw, {
        format: inFile.endsWith('.srt') ? 'srt' : 'ass',
        category: cat,
      });
      fs.writeFileSync(outFile, res.content, 'utf8');
      console.log(`✅ Smart Translate selesai -> ${outFile}`, res.stats);
      break;
    }

    case 'episode':
    case 'ingest':
      await handleIngestEpisode(options);
      break;

    case 'subtitle':
    case 'sub':
      await handleInjectSubtitle(options);
      break;

    case 'status':
    case 'catalog':
      await handleCatalogStatus();
      break;

    case 'sync-r2':
    case 'batch-sync':
      await handleBatchSyncR2();
      break;

    default:
      console.log(`
AnimeKU Multi-Storage & Smart Fansub Ingestion Pipeline CLI (Vast.ai / R2 / Hetzner)

PENGGUNAAN:
  node backend/scripts/ingest.js <command> [options]

COMMANDS BARU (NYAA.SI & VAST.AI PIPELINE):
  search         Cari torrent terbaik di Nyaa.si (4-Layer Smart Search & Scoring)
  auto-ingest    Download dari Nyaa.si (Single/Batch) -> Ekstrak/Smart Translate Sub -> Multi-Res HLS -> Upload
  batch-season   Rolling Loop 1 Season penuh dari torrent Batch (--range 1-12)
  translate-sub  Terjemahkan subtitle .en.ass/.srt ke .id.ass dengan Animeku Smart Fansub Engine
  worker-daemon  Jalankan daemon pekerja di Vast.ai untuk memproses antrean ingestion_jobs

COMMANDS STANDAR:
  episode        Upload file video/subtitle lokal atau URL ke Storage (R2/Hetzner) & D1
  subtitle       Injeksi file subtitle (.ass/.srt) ke episode (+ opsi --translate)
  status         Cek statistik katalog, storage driver aktif, dan antrean ingestion_jobs

CONTOH:
  # 1. Cari sumber terbaik di Nyaa.si (Prioritas Sub Indo)
  node backend/scripts/ingest.js search --anime solo-leveling --ep 1

  # 2. Auto-ingest 1 episode dari Nyaa.si ke Multi-Res HLS (1080p/720p/480p) + Smart Sub Indo
  node backend/scripts/ingest.js auto-ingest --anime solo-leveling --ep 1 --mode hls

  # 3. Rolling ingest 1 season penuh dari paket Batch
  node backend/scripts/ingest.js batch-season --anime solo-leveling --range 1-12 --mode hls

  # 4. Tes Smart Fansub Translator pada file subtitle Inggris
  node backend/scripts/ingest.js translate-sub --in ./ep1.en.ass --out ./ep1.id.ass --category donghua
      `);
      break;
  }
}

if (require.main === module) {
  main().catch(err => {
    console.error('\n❌ Fatal CLI Error:', err.message || err);
    process.exit(1);
  });
}

module.exports = {
  uploadToStorage,
  extractAndProcessSubtitleFromVideo,
  buildMultiResHlsFmp4,
  handleSearchNyaa,
  handleAutoIngestNyaa,
  handleBatchSeasonRolling,
  handleMultiSelectEpisodic,
  handleWorkerDaemon,
};
