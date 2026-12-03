#!/usr/bin/env node

/**
 * ==============================================================================
 * ANIMEKU MULTI-PROVIDER TORRENT & STREAM RESOLVER (WITH LIVE FALLBACK)
 * ==============================================================================
 * Providers:
 * 1. NYAA.SI (Primary Indexer: Batch & High-Bitrate Fansubs)
 * 2. TOKYOTOSHO (Secondary Indexer: Classic Anime, Complete Batches & Mirrors)
 * 3. SUBSPLEASE (Simulcast API: Direct 1080p Web-Raws, Clean Timing & Verified Magnets)
 * ==============================================================================
 */

const {
  searchNyaaLocalOrCloud,
  parseNyaaRssXml,
  parseNyaaTitleMetadata,
  scoreNyaaItem,
  detectResolutionLadder,
} = require('./nyaa_finder');

/**
 * Mengubah Base32 info_hash (32-karakter) menjadi standard Hex (40-karakter)
 */
function parseHexFromMagnet(magnet) {
  if (!magnet || typeof magnet !== 'string') return null;
  const m = magnet.match(/xt=urn:btih:([a-zA-Z0-9]+)/i);
  if (!m) return null;
  const hash = m[1];
  if (hash.length === 40) return hash.toLowerCase();
  if (hash.length === 32) {
    const base32chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = '';
    for (let i = 0; i < hash.length; i++) {
      const val = base32chars.indexOf(hash[i].toUpperCase());
      if (val === -1) return null;
      bits += val.toString(2).padStart(5, '0');
    }
    let hex = '';
    for (let i = 0; i + 8 <= bits.length; i += 8) {
      hex += parseInt(bits.substr(i, 8), 2).toString(16).padStart(2, '0');
    }
    return hex.toLowerCase();
  }
  return hash.toLowerCase();
}

/**
 * Parser XML RSS Tokyo Toshokan
 */
function parseTokyoToshoRssXml(xml) {
  const items = [];
  const itemMatches = xml.match(/<item>([\s\S]*?)<\/item>/g) || [];

  for (const block of itemMatches) {
    const titleMatch = block.match(/<title><!\[CDATA\[(.*?)\]\]><\/title>/) || block.match(/<title>(.*?)<\/title>/);
    const linkMatch = block.match(/<link><!\[CDATA\[(.*?)\]\]><\/link>/) || block.match(/<link>(.*?)<\/link>/);
    const descMatch = block.match(/<description><!\[CDATA\[([\s\S]*?)\]\]><\/description>/) || block.match(/<description>([\s\S]*?)<\/description>/);
    const pubDateMatch = block.match(/<pubDate>(.*?)<\/pubDate>/);

    const title = titleMatch ? titleMatch[1].trim() : '';
    const torrentUrl = linkMatch ? linkMatch[1].trim() : '';
    const desc = descMatch ? descMatch[1] : '';

    // Ambil magnet link dari description jika ada
    const magnetMatch = desc.match(/href="(magnet:\?[^"]+)"/i) || desc.match(/(magnet:\?[^\s<]+)/i);
    const magnet = magnetMatch ? magnetMatch[1].replace(/&amp;/g, '&') : (torrentUrl.startsWith('magnet:') ? torrentUrl : null);

    // Ambil ukuran file jika ada di deskripsi: "Size: 1.4GB"
    const sizeMatch = desc.match(/Size:\s*([0-9.]+\s*[KMGT]?B)/i);
    const size = sizeMatch ? sizeMatch[1].trim() : 'Unknown';

    if (title && (magnet || torrentUrl)) {
      items.push({
        title,
        link: torrentUrl,
        magnet,
        size,
        seeders: 25, // TokyoTosho RSS tidak menyertakan seeders live, default 25
        leechers: 5,
        pubDate: pubDateMatch ? pubDateMatch[1] : null,
        provider: 'tokyotosho',
      });
    }
  }

  return items;
}

/**
 * Provider 2: Tokyo Toshokan Resolver
 */
async function searchTokyoTosho({ query, epNumber = null, season = 1, mode = 'any' }) {
  const targetSeason = season || 1;
  const queriesToTry = [];
  const paddedEp = epNumber !== null && epNumber !== undefined && !Number.isNaN(epNumber)
    ? String(epNumber).padStart(2, '0')
    : null;

  if (targetSeason > 1) {
    if (paddedEp && mode !== 'batch') {
      queriesToTry.push(`${query} Season ${targetSeason} ${paddedEp}`);
      queriesToTry.push(`${query} S${targetSeason} ${paddedEp}`);
    }
    queriesToTry.push(`${query} Season ${targetSeason}`);
    queriesToTry.push(`${query} S0${targetSeason}`);
    queriesToTry.push(`${query} S${targetSeason}`);
  } else {
    if (paddedEp && mode !== 'batch') {
      queriesToTry.push(`${query} ${paddedEp}`);
    }
    queriesToTry.push(query);
  }

  const results = [];
  const seenHashes = new Set();

  for (const q of queriesToTry.slice(0, 3)) {
    const url = `https://www.tokyotosho.info/rss.php?filter=1&terms=${encodeURIComponent(q)}`;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4000);
      const res = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko)',
          'Accept': 'application/rss+xml, application/xml, text/xml',
        },
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (!res.ok) continue;
      const xml = await res.text();
      const rawItems = parseTokyoToshoRssXml(xml);

      for (const item of rawItems) {
        const scored = scoreNyaaItem(item, { epNumber, mode, targetSeason });
        if (scored) {
          scored.provider = 'tokyotosho';
          scored.provider_label = 'Tokyo Toshokan';
          scored.score_breakdown = scored.score_breakdown || [];
          scored.score_breakdown.push('Tokyo Toshokan Fallback (+10)');
          scored.score += 10;

          const key = scored.info_hash || scored.magnet || scored.title;
          if (!seenHashes.has(key)) {
            seenHashes.add(key);
            results.push(scored);
          }
        }
      }

      if (results.length > 0) break;
    } catch (_) {
      // Continue next query
    }
  }

  return results;
}

/**
 * Provider 3: SubsPlease Official API Resolver
 */
async function searchSubsPlease({ query, epNumber = null, season = 1, mode = 'any' }) {
  const targetSeason = season || 1;
  const paddedEp = epNumber !== null && epNumber !== undefined && !Number.isNaN(epNumber)
    ? String(epNumber).padStart(2, '0')
    : null;

  const results = [];
  const url = `https://subsplease.org/api/?f=search&tz=Asia/Jakarta&s=${encodeURIComponent(query)}`;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (!res.ok) return results;
    const data = await res.json();
    if (!data || typeof data !== 'object') return results;

    for (const key of Object.keys(data)) {
      const item = data[key];
      const epStr = String(item.episode || '').trim();
      const isBatch = epStr.includes('-') || key.toLowerCase().includes('batch');

      if (mode === 'single' && isBatch) continue;
      if (mode === 'batch' && !isBatch) continue;

      // Cek episode number jika single
      if (paddedEp && !isBatch) {
        const parsedEp = parseInt(epStr, 10);
        if (parsedEp !== epNumber) continue;
      }

      // Ambil opsi resolusi 1080p prioritas, atau 720p
      const downloads = item.downloads || [];
      const dl1080 = downloads.find(d => String(d.res) === '1080') || downloads.find(d => String(d.res) === '720') || downloads[0];
      if (!dl1080 || !dl1080.magnet) continue;

      const title = `[SubsPlease] ${item.show || query} - ${epStr} (${dl1080.res || '1080'}p) [EngSub]`;
      const infoHash = parseHexFromMagnet(dl1080.magnet);

      const candidate = {
        title,
        link: `https://subsplease.org/shows/${item.page || ''}`,
        magnet: dl1080.magnet,
        info_hash: infoHash,
        seeders: 60,
        leechers: 10,
        size: isBatch ? 'Multi-GB' : '~1.4 GB',
        category: 'Anime - English-translated',
        resolution: `${dl1080.res || '1080'}p`,
        type: isBatch ? 'batch' : 'single',
        episode_range: isBatch ? epStr : null,
        sub_strategy: 'smart_translate',
        score: isBatch ? 190 : 175,
        score_breakdown: ['SubsPlease Official API Verified (+175)', `${dl1080.res || '1080'}p Clean`],
        provider: 'subsplease',
        provider_label: 'SubsPlease API',
      };

      results.push(candidate);
    }
  } catch (_) {
    // Continue
  }

  return results;
}

/**
 * Unified Multi-Provider Search & Live Fallback Orchestrator
 * Memeriksa Nyaa.si terlebih dahulu. Jika kosong/terblokir, otomatis meluncurkan TokyoTosho & SubsPlease.
 */
async function searchAnimeMultiProvider(env, {
  queryOrSlug,
  epNumber = null,
  season = 1,
  mode = 'any',
  providerPreference = 'all', // 'all' | 'nyaa' | 'tokyotosho' | 'subsplease'
}) {
  const targetSeason = season || 1;

  // 1. Jalankan Nyaa.si Search
  let nyaaResult = null;
  if (providerPreference === 'all' || providerPreference === 'nyaa') {
    try {
      nyaaResult = await searchNyaaLocalOrCloud({
        queryOrSlug,
        epNumber,
        mode,
        season: targetSeason,
      });
    } catch (_) {}
  }

  const allCandidates = [];
  const providersFound = new Set();

  if (nyaaResult && Array.isArray(nyaaResult.single_candidates)) {
    for (const c of nyaaResult.single_candidates) {
      c.provider = c.provider || 'nyaa';
      c.provider_label = 'Nyaa.si';
      allCandidates.push(c);
      providersFound.add('nyaa');
    }
  }
  if (nyaaResult && Array.isArray(nyaaResult.batch_candidates)) {
    for (const c of nyaaResult.batch_candidates) {
      c.provider = c.provider || 'nyaa';
      c.provider_label = 'Nyaa.si';
      allCandidates.push(c);
      providersFound.add('nyaa');
    }
  }

  // 2. Fallback jika Nyaa kosong, atau jika mode providerPreference = 'all'
  // Jika Nyaa tidak menemukan apa-apa ATAU user ingin agregasi fallback
  const needsFallback = allCandidates.length === 0 || providerPreference === 'all';

  if (needsFallback) {
    const rawCleaned = queryOrSlug.replace(/-/g, ' ');
    const aliases = [rawCleaned];
    if (nyaaResult && nyaaResult.anime_title && !aliases.includes(nyaaResult.anime_title)) {
      aliases.unshift(nyaaResult.anime_title);
    }

    // Tokyo Toshokan
    if (providerPreference === 'all' || providerPreference === 'tokyotosho') {
      try {
        for (const alias of aliases.slice(0, 2)) {
          const ttList = await searchTokyoTosho({ query: alias, epNumber, season: targetSeason, mode });
          for (const item of ttList) {
            if (!allCandidates.some(c => (c.info_hash && c.info_hash === item.info_hash) || c.title === item.title)) {
              allCandidates.push(item);
              providersFound.add('tokyotosho');
            }
          }
          if (ttList.length > 0) break;
        }
      } catch (_) {}
    }

    // SubsPlease API
    if (providerPreference === 'all' || providerPreference === 'subsplease') {
      try {
        for (const alias of aliases.slice(0, 2)) {
          const spList = await searchSubsPlease({ query: alias, epNumber, season: targetSeason, mode });
          for (const item of spList) {
            if (!allCandidates.some(c => (c.info_hash && c.info_hash === item.info_hash) || c.title === item.title)) {
              allCandidates.push(item);
              providersFound.add('subsplease');
            }
          }
          if (spList.length > 0) break;
        }
      } catch (_) {}
    }
  }

  // 3. Urutkan seluruh kandidat gabungan berdasarkan skor & seeder
  allCandidates.sort((a, b) => {
    if ((b.score || 0) !== (a.score || 0)) return (b.score || 0) - (a.score || 0);
    return (b.seeders || 0) - (a.seeders || 0);
  });

  const singleCandidates = allCandidates.filter(c => c.type === 'single');
  const batchCandidates = allCandidates.filter(c => c.type === 'batch');

  // Pisahkan menurut kategori provider
  const byProvider = {
    nyaa: allCandidates.filter(c => c.provider === 'nyaa'),
    tokyotosho: allCandidates.filter(c => c.provider === 'tokyotosho'),
    subsplease: allCandidates.filter(c => c.provider === 'subsplease'),
  };

  return {
    query: queryOrSlug,
    season: targetSeason,
    anime_title: nyaaResult?.anime_title || queryOrSlug.replace(/-/g, ' '),
    target_episode: epNumber,
    mode,
    active_provider: allCandidates[0]?.provider || 'nyaa',
    providers_responded: Array.from(providersFound),
    total_found: allCandidates.length,
    recommended: allCandidates[0] || null,
    single_candidates: singleCandidates.slice(0, 15),
    batch_candidates: batchCandidates.slice(0, 10),
    by_provider: byProvider,
  };
}

module.exports = {
  searchAnimeMultiProvider,
  searchTokyoTosho,
  searchSubsPlease,
  parseTokyoToshoRssXml,
  parseHexFromMagnet,
};
