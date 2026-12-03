/**
 * ==============================================================================
 * ANIMEKU SMART SUBTITLE LOCALIZATION ENGINE v2 — MASTER RULES & GLOSSARY
 * ==============================================================================
 * Rujukan Standar:
 * - Netflix Indonesian Timed Text Style Guide (42 CPL, max 2 baris, anti-singkatan)
 * - BBC Subtitle Guidelines (160-180 WPM / ~17 CPS)
 * - KBBI & Etika Lokalisasi Indonesia (Tuhan vs Dewa vs Imortal; Iblis vs Setan vs Siluman vs Arwah)
 * - Konvensi Lokalisasi Anime (Kami/Mazoku/Akuma/Youkai/Oni) & Donghua (Xian/Shen/Mo/Yao/Gui)
 * ==============================================================================
 */

const SUB_PERSONAS = {
  anime_system_dark: {
    id: 'anime_system_dark',
    label: 'Anime: Action / System / Dark Fantasy',
    category: 'anime',
  },
  anime_isekai_medieval: {
    id: 'anime_isekai_medieval',
    label: 'Anime: Isekai / Kerajaan / Pedang & Sihir',
    category: 'anime',
  },
  anime_shinto_yokai: {
    id: 'anime_shinto_yokai',
    label: 'Anime: Mitologi Shinto / Yokai / Supranatural',
    category: 'anime',
  },
  anime_slice_comedy: {
    id: 'anime_slice_comedy',
    label: 'Anime: Slice of Life / Comedy / Romance',
    category: 'anime',
  },
  anime_scifi_military: {
    id: 'anime_scifi_military',
    label: 'Anime: Sci-Fi / Mecha / Militer',
    category: 'anime',
  },
  donghua_xianxia: {
    id: 'donghua_xianxia',
    label: 'Donghua: Xianxia (Kultivasi / Imortal / Sekte)',
    category: 'donghua',
  },
  donghua_wuxia: {
    id: 'donghua_wuxia',
    label: 'Donghua: Wuxia (Persilatan / Kekaisaran)',
    category: 'donghua',
  },
  donghua_modern_cultivation: {
    id: 'donghua_modern_cultivation',
    label: 'Donghua: Urban Cultivation / Modern',
    category: 'donghua',
  },
  western_myth_fantasy: {
    id: 'western_myth_fantasy',
    label: 'Western: Mitologi / Superhero / Epik',
    category: 'western',
  },
  western_modern_drama: {
    id: 'western_modern_drama',
    label: 'Western: Modern / Drama / Komedi / Sci-Fi',
    category: 'western',
  },
};

/**
 * Lapis 1 (Metadata) + Lapis 2 (Lexical Scanner pada sample dialog)
 */
function detectSubPersona(category = 'anime', genres = [], sampleDialogues = []) {
  const cat = String(category || 'anime').toLowerCase();
  const genreStr = (Array.isArray(genres) ? genres.join(' ') : String(genres || '')).toLowerCase();
  const sampleText = (Array.isArray(sampleDialogues) ? sampleDialogues.slice(0, 200).join(' ') : String(sampleDialogues || '')).toLowerCase();

  // 1. DONGHUA
  if (cat === 'donghua' || /\b(cultivation|xianxia|wuxia|xuanhuan)\b/i.test(genreStr)) {
    if (/\b(phone|police|company|ceo|hospital|university|modern|city|apartment)\b/i.test(sampleText)) {
      return 'donghua_modern_cultivation';
    }
    if (/\b(qi|dantian|nascent soul|golden core|immortal|tribulation|dao|spirit stone|pill|sect)\b/i.test(sampleText)) {
      return 'donghua_xianxia';
    }
    if (/\b(jianghu|martial|emperor|dynasty|palace|general|imperial|swordsmanship)\b/i.test(sampleText)) {
      return 'donghua_wuxia';
    }
    return 'donghua_xianxia';
  }

  // 2. WESTERN
  if (cat === 'western') {
    if (/\b(thor|odin|olympus|zeus|realm|prophecy|kingdom|magic|dragon|myth|asgard)\b/i.test(sampleText) || /fantasy|myth/i.test(genreStr)) {
      return 'western_myth_fantasy';
    }
    return 'western_modern_drama';
  }

  // 3. ANIME
  if (/\b(yokai|youkai|shrine|shinto|kitsune|oni|tengu|exorcist|curse|shikigami)\b/i.test(sampleText)) {
    return 'anime_shinto_yokai';
  }
  if (/\b(dungeon|hunter|rank|guild|mana|level up|status window|shadow monarch|arise|system)\b/i.test(sampleText)) {
    return 'anime_system_dark';
  }
  if (/\b(mecha|gundam|mobile suit|colony|spaceship|federation|android|cyber)\b/i.test(sampleText) || /mecha|sci-fi/i.test(genreStr)) {
    return 'anime_scifi_military';
  }
  if (/\b(demon lord|hero|kingdom|princess|duke|noble|knight|adventurer|isekai)\b/i.test(sampleText)) {
    return 'anime_isekai_medieval';
  }
  if (/comedy|slice of life|romance|school|music/i.test(genreStr) && !/action|dark|horror|thriller/i.test(genreStr)) {
    return 'anime_slice_comedy';
  }
  return 'anime_system_dark';
}

function getSubPersonaInstruction(subPersona) {
  const baseRules = `ATURAN WAJIB LOKALISASI ANIMEKU (NETFLIX ID + KBBI):
1. Maksimal 42 karakter per baris, maksimal 2 baris per dialog. DILARANG singkatan informal (dgn, yg, tdk, spt, krn, mrk).
2. TUHAN vs DEWA vs IMORTAL:
   - Gunakan "Dewa / Para Dewa" untuk entitas mitologi, fantasi, kultivasi, atau sistem kekuatan (Kami, Shen, Gods). JANGAN pernah pakai "Tuhan" untuk dewa fantasi!
   - Gunakan "Imortal / Makhluk Abadi" untuk Xian (仙) di Donghua, jangan dicampur dengan Dewa (Shen).
   - "My Lord" = "Tuanku / Yang Mulia" (JANGAN "Tuhanku"). "Good Heavens!" = "Demi Langit! / Astaga!" (JANGAN "Surga yang baik").
3. IBLIS vs SETAN vs SILUMAN vs ARWAH:
   - "Demon / Mazoku / Mo" (ras kegelapan / sekte hitam) = "Iblis / Ras Iblis".
   - "Yokai / Yao / Fox Demon / Beast Spirit" = "Siluman / Roh Binatang" (BUKAN Iblis).
   - "Ghost / Gui / Wraith" = "Arwah / Roh Penasaran".
   - "Devil / Akuma" = "Iblis" (entitas) atau "Setan" (umpatan).`;

  const specifics = {
    donghua_xianxia: `PERSONA: Donghua Xianxia/Kultivasi. Gunakan diksi epik berwibawa: "Tetua" (Elder), "Sekte" (Sect), "Ranah" (Realm), "Rekan Daois" (Fellow Daoist), "Kakak Senior/Adik Junior", "Leluhur" (Ancestor), "Api Langit" (Heavenly Flame), "Kesengsaraan Langit" (Tribulation), "Cari mati kau!" (Courting death). Gunakan "Aku/Kau" untuk musuh/sebaya.`,
    donghua_wuxia: `PERSONA: Donghua Wuxia/Kekaisaran. Gunakan diksi persilatan klasik: "Dunia Persilatan" (Jianghu), "Yang Mulia" (Your Majesty), "Jenderal", "Sekte", "Pendekar", "Hamba/Murid ini".`,
    donghua_modern_cultivation: `PERSONA: Donghua Urban Cultivation. Gabungkan bahasa modern natural ("aku/kamu", istilah kota) dengan istilah kultivasi tetap ("Qi", "Ranah", "Sekte", "Tetua").`,
    anime_system_dark: `PERSONA: Anime Action/System/Dark Fantasy. Pertahankan istilah ikonik: Dungeon, Hunter, Guild, Mana, Rank-S, Level Up, Shadow Monarch, Domain Expansion. Terjemahkan "Arise" menjadi "Bangkitlah!". Gunakan "Aku/Kau" saat bertarung agar intens.`,
    anime_isekai_medieval: `PERSONA: Anime Isekai/Kerajaan. Gunakan "Raja Iblis" (Demon Lord), "Pahlawan" (Hero), "Petualang" (Adventurer), "Tuanku/Yang Mulia" (My Lord), "Dewi" (Goddess).`,
    anime_shinto_yokai: `PERSONA: Anime Mitologi/Yokai. Gunakan "Siluman" untuk Yokai, "Dewa/Roh Penjaga" untuk Kami, "Kuil" untuk Shrine, "Pengusir Roh" untuk Exorcist.`,
    anime_slice_comedy: `PERSONA: Anime Comedy/Slice of Life. Gunakan bahasa lisan Indonesia yang santai dan natural ("aku/kamu", partikel "kok, sih, deh, dong, lho", "Astaga!", "Yang bener aja?!").`,
    anime_scifi_military: `PERSONA: Anime Sci-Fi/Militer. Gunakan bahasa tegas, istilah taktis/komando yang ringkas dan profesional.`,
    western_myth_fantasy: `PERSONA: Western Mitologi/Superhero. Gunakan "Dewa/Dewi" untuk Gods/Goddess (mis. Dewa Petir), "Alam" untuk Realm, "Tuanku" untuk My Lord.`,
    western_modern_drama: `PERSONA: Western Modern/Drama. Adaptasikan idiom Barat ke padanan emosi Indonesia yang natural seperti standar Netflix Indonesia.`,
  };

  return `${baseRules}\n\n${specifics[subPersona] || specifics.anime_system_dark}`;
}

/**
 * Stage 1: Pre-Translation Term Shield
 * Mengunci frasa yang sering diterjemahkan salah total oleh Google GTX sebelum dikirim ke GTX.
 */
function protectCanonicalTerms(maskedText, subPersona) {
  let text = String(maskedText || '');
  const locked = [];
  const lock = (replacement) => {
    const token = `[[K${locked.length}]]`;
    locked.push(replacement);
    return token;
  };

  // Urutan dari frasa terpanjang ke terpendek!
  const commonPairs = [
    [/\bMy Lord\b/gi, 'Tuanku'],
    [/\bYour Majesty\b/gi, 'Yang Mulia'],
    [/\bYour Highness\b/gi, 'Yang Mulia'],
    [/\bShadow Monarch\b/gi, 'Shadow Monarch'],
    [/\bDomain Expansion\b/gi, 'Domain Expansion'],
    [/\bDemon Lord\b/gi, 'Raja Iblis'],
    [/\bDemon King\b/gi, 'Raja Iblis'],
    [/\bGod of War\b/gi, 'Dewa Perang'],
    [/\bGod of Death\b/gi, 'Dewa Kematian'],
    [/\bDeath God\b/gi, 'Dewa Kematian'],
    [/\bGod of Thunder\b/gi, 'Dewa Petir'],
    [/\bOuter God\b/gi, 'Dewa Luar'],
    [/\bFox Demon\b/gi, 'Siluman Rubah'],
    [/\bNine[- ]Tailed Fox\b/gi, 'Siluman Rubah Ekor Sembilan'],
    [/\bCursed Spirit\b/gi, 'Roh Kutukan'],
    [/\bSpirit Beast\b/gi, 'Binatang Roh'],
    [/\bGood Heavens\b/gi, 'Astaga'],
    [/\bDefying the Heavens\b/gi, 'Menentang Langit'],
    [/\bLevel Up\b/gi, 'Level Up'],
    [/\bRank[- ]?S\b/g, 'Rank-S'],
    [/\bDungeon\b/gi, 'Dungeon'],
    [/\bHunter\b/gi, 'Hunter'],
    [/\bGuild\b/gi, 'Guild'],
  ];

  const donghuaPairs = [
    [/\bCourting death\b/gi, 'Cari mati kau'],
    [/\bSeeking death\b/gi, 'Cari mati'],
    [/\bFellow Daoist\b/gi, 'Rekan Daois'],
    [/\bSenior Brother\b/gi, 'Kakak Senior'],
    [/\bJunior Brother\b/gi, 'Adik Junior'],
    [/\bSenior Sister\b/gi, 'Kakak Senior'],
    [/\bJunior Sister\b/gi, 'Adik Junior'],
    [/\bThis Seat\b/gi, 'Aku'],
    [/\bThis Emperor\b/gi, 'Aku'],
    [/\bThis Sovereign\b/gi, 'Aku'],
    [/\bImmortal Emperor\b/gi, 'Kaisar Abadi'],
    [/\bImmortal Realm\b/gi, 'Alam Abadi'],
    [/\bGolden Core\b/gi, 'Inti Emas'],
    [/\bNascent Soul\b/gi, 'Jiwa Murni'],
    [/\bFoundation Establishment\b/gi, 'Pondasi Spiritual'],
    [/\bQi Condensation\b/gi, 'Pemadatan Qi'],
    [/\bQi Refining\b/gi, 'Pemurnian Qi'],
    [/\bHeavenly Tribulation\b/gi, 'Kesengsaraan Langit'],
    [/\bHeavenly Flame\b/gi, 'Api Langit'],
    [/\bDemonic Sect\b/gi, 'Sekte Iblis'],
    [/\bDemonic Path\b/gi, 'Jalur Iblis'],
    [/\bGhost Realm\b/gi, 'Alam Arwah'],
    [/\bDantian\b/gi, 'Dantian'],
  ];

  const activePairs = String(subPersona || '').startsWith('donghua')
    ? [...donghuaPairs, ...commonPairs]
    : commonPairs;

  for (const [regex, fixedIndo] of activePairs) {
    text = text.replace(regex, () => lock(fixedIndo));
  }

  return { shielded: text, locked };
}

function restoreCanonicalTerms(translatedText, locked = []) {
  return String(translatedText || '').replace(/\[\[\s*K(\d+)\s*\]\]/gi, (_, idxStr) => {
    const idx = parseInt(idxStr, 10);
    return locked[idx] !== undefined ? locked[idx] : '';
  });
}

/**
 * Stage 3: Semantic Entity, Pronoun & Netflix Anti-Abbreviation Polisher
 */
const ANTI_ABBREVIATION_RULES = [
  [/\bdgn\b/gi, 'dengan'],
  [/\byg\b/gi, 'yang'],
  [/\btdk\b/gi, 'tidak'],
  [/\bkrn\b/gi, 'karena'],
  [/\bspt\b/gi, 'seperti'],
  [/\bmrk\b/gi, 'mereka'],
  [/\bsbg\b/gi, 'sebagai'],
  [/\bthd\b/gi, 'terhadap'],
  [/\btsb\b/gi, 'tersebut'],
  [/\bttg\b/gi, 'tentang'],
  [/\bdsb\b/gi, 'dan sebagainya'],
  [/\bdst\b/gi, 'dan seterusnya'],
];

const COMMON_SEMANTIC_FIXES = [
  // Mencegah kesalahan klasik "My Lord" -> "Tuhanku" / "Oh my God" kaku di fantasi
  [/\bTuhanku\b/g, 'Tuanku'],
  [/\bTuhan\s+(Perang|Kematian|Petir|Kehancuran|Kegelapan|Cahaya|Waktu|Matahari|Bulan|Laut|Api|Angin)\b/gi, 'Dewa $1'],
  [/\bPara\s+Tuhan\b/gi, 'Para Dewa'],
  [/\bTuhan-tuhan\b/gi, 'Para Dewa'],
  [/\bpenjara bawah tanah\b/gi, 'Dungeon'],
  [/\bpemburu\b/gi, (m, _offset, str) => (/\b(rank|guild|dungeon|mana|gate)\b/i.test(str) ? 'Hunter' : m)],
];

const PERSONA_POLISH_MAP = {
  donghua_xianxia: [
    [/\b(?:kamu|anda|kau)\s+(?:sedang\s+)?(?:mencari|mendekati|mengundang)\s+kematian\b/gi, 'Cari mati kau'],
    [/\b(?:mencari|mendekati)\s+kematian\b/gi, 'cari mati'],
    [/\bKursi ini\b/gi, 'Aku'],
    [/\bSurga yang baik\b/gi, 'Astaga'],
    [/\bMenentang Surga\b/gi, 'Menentang Langit'],
    [/\bKehendak Surga\b/gi, 'Kehendak Langit'],
    [/\bapi surgawi\b/gi, 'Api Langit'],
    [/\bkesengsaraan surgawi\b/gi, 'Kesengsaraan Langit'],
    [/\bpenatua\b/gi, 'Tetua'],
    [/\borang tua itu\b/gi, 'Tetua itu'],
    [/\bsaudara magang senior\b/gi, 'Kakak Senior'],
    [/\bsaudara magang junior\b/gi, 'Adik Junior'],
    [/\brekan taois\b/gi, 'Rekan Daois'],
    [/\benergi spiritual(?:nya)?\b/gi, (m) => (m.toLowerCase().endsWith('nya') ? 'Aura Spiritualnya' : 'Aura Spiritual')],
    [/\balam\s+(inti\s+emas|jiwa\s+murni|kaisar|dewa|kultivasi)\b/gi, 'Ranah $1'],
    [/\bjunior yang (?:tidak|tak) tahu malu\b/gi, 'bocah tengik tak tahu malu'],
    [/\banak nakal\b/gi, 'bocah tengik'],
    [/\bbajingan kecil\b/gi, 'bocah tengik'],
    [/\bapakah Anda baik-baik saja\b/gi, 'Apa kau baik-baik saja'],
    [/\bSaya tidak menyangka\b/gi, 'Tak kusangka'],
    [/\bSaya akan membunuh Anda\b/gi, 'Akan kuhabisi kau'],
    [/\bAnda tidak punya pilihan\b/gi, 'Kau tak punya pilihan lagi'],
  ],
  donghua_wuxia: [
    [/\bpenatua\b/gi, 'Tetua'],
    [/\bYang Mulia Raja\b/gi, 'Yang Mulia'],
    [/\bSaya tidak menyangka\b/gi, 'Tak kusangka'],
  ],
  anime_system_dark: [
    [/\bapakah kamu baik-baik saja\b/gi, 'Kau tak apa-apa'],
    [/\bapakah Anda baik-baik saja\b/gi, 'Kau baik-baik saja'],
    [/\bapa yang sedang terjadi di sini\b/gi, 'Apa-apaan yang terjadi di sini'],
    [/\btidak mungkin!\b/gi, 'Mustahil!'],
    [/\bini tidak mungkin\b/gi, 'Mustahil'],
    [/\bkekuatan sihir\b/gi, 'tekanan mana'],
    [/\benergi sihir\b/gi, 'energi mana'],
    [/\bSaya tidak akan memaafkan Anda\b/gi, 'Takkan kumaafkan kau'],
    [/\bSaya akan mengalahkan Anda\b/gi, 'Akan kukalahkan kau'],
    [/\bJangan meremehkan saya\b/gi, 'Jangan remehkan aku'],
    [/\bMenyingkirlah dari jalanku\b/gi, 'Minggir dari hadapanku'],
    [/\bSialan kamu\b/gi, 'Keparat kau'],
    [/\bYa Tuhan!/gi, 'Astaga!'],
  ],
  anime_shinto_yokai: [
    [/\bYa Tuhan!/gi, 'Astaga!'],
    [/\bIblis Rubah\b/gi, 'Siluman Rubah'],
    [/\bkuil dewa\b/gi, 'kuil'],
  ],
  anime_slice_comedy: [
    [/\bapakah kamu serius\?/gi, 'Yang bener aja?!'],
    [/\bJangan bercanda dengan saya\b/gi, 'Jangan bercanda deh'],
    [/\bTunggu sebentar\b/gi, 'Bentar dulu'],
    [/\bApa yang kamu lakukan\?/gi, 'Lagi ngapain sih kamu?'],
    [/\bSaya sangat lelah\b/gi, 'Capek banget rasanya'],
  ],
};

/**
 * Stage 4: Netflix Timed Text Smart Line-Breaker (Max 42 CPL, max 2 lines)
 * Hanya membungkus jika belum ada \N dan panjang teks polos > maxCpl.
 */
function formatNetflixLines(assText, maxCpl = 42) {
  const str = String(assText || '').trim();
  if (!str || str.includes('\\N') || str.includes('\\n')) return str;

  // Pisahkan prefix tag {\...} jika di depan
  const leadingTagsMatch = str.match(/^((?:\{[^}]*\})+)(.*)$/);
  const leadingTags = leadingTagsMatch ? leadingTagsMatch[1] : '';
  const body = leadingTagsMatch ? leadingTagsMatch[2] : str;
  const plain = body.replace(/\{[^}]*\}/g, '').trim();

  if (plain.length <= maxCpl || plain.length > maxCpl * 2 + 12) return str;
  // Jika ada tag di tengah kalimat, jangan pecah sembarangan
  if (/\{[^}]*\}/.test(body)) return str;

  const words = plain.split(/\s+/);
  if (words.length < 4) return str;

  const mid = Math.floor(plain.length / 2);
  const breakBefore = new Set(['dan', 'tapi', 'namun', 'karena', 'sebab', 'untuk', 'agar', 'supaya', 'yang', 'atau', 'jika', 'bila', 'kalau', 'ketika', 'saat', 'di', 'ke', 'dari', 'dengan']);

  let bestIdx = -1;
  let bestScore = Infinity;
  let fallbackIdx = -1;
  let fallbackScore = Infinity;
  let accLen = 0;

  for (let i = 0; i < words.length - 1; i++) {
    accLen += words[i].length + (i > 0 ? 1 : 0);
    const leftLen = accLen;
    const rightLen = plain.length - accLen - 1;

    let penalty = Math.abs(leftLen - mid);
    if (/[,;:.!?]$/.test(words[i])) penalty -= 15;
    if (breakBefore.has(words[i + 1].toLowerCase())) penalty -= 10;

    if (penalty < fallbackScore) {
      fallbackScore = penalty;
      fallbackIdx = i;
    }
    if (leftLen <= maxCpl && rightLen <= maxCpl && penalty < bestScore) {
      bestScore = penalty;
      bestIdx = i;
    }
  }

  const chosenIdx = bestIdx !== -1 ? bestIdx : fallbackIdx;
  if (chosenIdx === -1) return str;
  const line1 = words.slice(0, chosenIdx + 1).join(' ');
  const line2 = words.slice(chosenIdx + 1).join(' ');
  return `${leadingTags}${line1}\\N${line2}`;
}

function applySemanticEntityPolisher(translatedText, originalEngText, subPersona) {
  let out = String(translatedText || '').trim();
  const orig = String(originalEngText || '').trim();

  // 1. Aturan anti-singkatan Netflix ID
  for (const [regex, replacement] of ANTI_ABBREVIATION_RULES) {
    out = out.replace(regex, replacement);
  }

  // 2. Perbaikan entitas kosmologi umum (Tuhan vs Dewa, My Lord -> Tuanku)
  for (const [regex, replacement] of COMMON_SEMANTIC_FIXES) {
    out = out.replace(regex, replacement);
  }

  // 3. Perbaikan khusus Donghua/Anime jika bukan Western Modern
  if (subPersona !== 'western_modern_drama') {
    out = out.replace(/\b(God|Gods)\b/g, (m) => (m === 'Gods' ? 'Para Dewa' : 'Dewa'));
  }

  // 4. Aturan diksi per sub-persona
  const rules = PERSONA_POLISH_MAP[subPersona] || PERSONA_POLISH_MAP.anime_system_dark;
  for (const [regex, replacement] of rules) {
    out = out.replace(regex, replacement);
  }

  // 5. Istilah kunci yang tidak boleh diterjemahkan mesin
  if (/\bDungeon\b/i.test(orig) && /\bpenjara bawah tanah\b/i.test(out)) {
    out = out.replace(/\bpenjara bawah tanah\b/gi, 'Dungeon');
  }
  if (/\bHunter\b/i.test(orig) && /\bpemburu\b/i.test(out)) {
    out = out.replace(/\bpemburu\b/gi, 'Hunter');
  }
  if (/\bGuild\b/i.test(orig) && /\bserikat\b/i.test(out)) {
    out = out.replace(/\bserikat\b/gi, 'Guild');
  }
  const cleanOrigAlpha = orig.replace(/\{[^}]*\}/g, '').replace(/[^a-zA-Z]/g, '').toLowerCase();
  if (cleanOrigAlpha === 'arise') {
    out = 'Bangkitlah!';
  }

  // 6. Climax / Skill Emphasis Styling
  const plainNoTags = out.replace(/\{[^}]*\}/g, '').trim();
  const isSkillShout =
    plainNoTags.endsWith('!') &&
    plainNoTags.length >= 4 &&
    plainNoTags.length <= 32 &&
    (/(!{2,}|\bBangkitlah|\bJurus|\bTeknik|\bApi\s+Langit|\bDomain\s+Expansion|\bBankai|\bRasengan|\bSerangan)/i.test(plainNoTags) ||
      orig === orig.toUpperCase());

  if (isSkillShout && !out.startsWith('{\\b1')) {
    out = `{\\b1}${out}{\\b0}`;
  }

  // 7. Netflix 42-CPL Smart Line-Breaker
  out = formatNetflixLines(out, 42);

  return out;
}

module.exports = {
  SUB_PERSONAS,
  detectSubPersona,
  getSubPersonaInstruction,
  protectCanonicalTerms,
  restoreCanonicalTerms,
  applySemanticEntityPolisher,
  formatNetflixLines,
};
