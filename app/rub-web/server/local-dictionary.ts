import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getBaseLanguageCode } from "../shared/subtitle-contracts.js";

const HAN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const LATIN_WORD_RE = /^[a-zA-Z]+(?:['-][a-zA-Z]+)*$/;

export interface LocalDictionaryHit {
  term: string;
  targetMeaning: string | null;
  targetMeaningLang: string | null;
  fallbackMeaning: string | null;
  fallbackMeaningLang: string | null;
  pronunciation: string | null;
  partOfSpeech: string | null;
  detectedSourceLang: string | null;
  provider: "onlydict_local_pack" | "onlydict_local_dict";
}

export interface LocalDictionaryLookup {
  lookup(text: string, sourceLang: string, targetLang: string): LocalDictionaryHit | null;
  close(): void;
}

const TONE_MARKS: Record<string, readonly [string, string, string, string, string]> = {
  a: ["a", "ā", "á", "ǎ", "à"],
  e: ["e", "ē", "é", "ě", "è"],
  i: ["i", "ī", "í", "ǐ", "ì"],
  o: ["o", "ō", "ó", "ǒ", "ò"],
  u: ["u", "ū", "ú", "ǔ", "ù"],
  ü: ["ü", "ǖ", "ǘ", "ǚ", "ǜ"],
  A: ["A", "Ā", "Á", "Ǎ", "À"],
  E: ["E", "Ē", "É", "Ě", "È"],
  I: ["I", "Ī", "Í", "Ǐ", "Ì"],
  O: ["O", "Ō", "Ó", "Ǒ", "Ò"],
  U: ["U", "Ū", "Ú", "Ǔ", "Ù"],
  Ü: ["Ü", "Ǖ", "Ǘ", "Ǚ", "Ǜ"],
};

export function numberedPinyinToToned(raw: string): string {
  const cleaned = raw.trim();
  if (!cleaned) return "";
  return cleaned
    .split(/\s+/)
    .map((syllable) => {
      const m = syllable.match(/^([a-zA-ZüÜ:]+)([1-5])$/);
      if (!m) return syllable;
      const base = m[1]!.replace(/u:/gi, (ch) => (ch[0] === "U" ? "Ü" : "ü")).replace(/v/g, "ü");
      const tone = Number(m[2]);
      if (tone === 5) return base;
      const lower = base.toLowerCase();
      let vowelIdx = -1;
      const aIdx = lower.indexOf("a");
      const eIdx = lower.indexOf("e");
      const ouIdx = lower.indexOf("ou");
      if (aIdx >= 0) {
        vowelIdx = aIdx;
      } else if (eIdx >= 0) {
        vowelIdx = eIdx;
      } else if (ouIdx >= 0) {
        vowelIdx = ouIdx;
      } else {
        for (let i = lower.length - 1; i >= 0; i -= 1) {
          if ("iouü".includes(lower[i]!)) {
            vowelIdx = i;
            break;
          }
        }
      }
      if (vowelIdx < 0) return base;
      const vowelChar = base[vowelIdx]!;
      const table = TONE_MARKS[vowelChar];
      if (!table) return base;
      return `${base.slice(0, vowelIdx)}${table[tone]}${base.slice(vowelIdx + 1)}`;
    })
    .join(" ");
}

function formatIpa(raw: string | null | undefined): string | null {
  const cleaned = (raw ?? "").trim();
  if (!cleaned) return null;
  if (cleaned.startsWith("/") && cleaned.endsWith("/")) return cleaned;
  return `/${cleaned.replace(/^\/+|\/+$/g, "")}/`;
}

function cleanShortDefinition(raw: string | null | undefined, maxLen = 130): string | null {
  if (!raw) return null;
  const firstLines = raw
    .replace(/\\n/g, "\n")
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line.length > 0 && !line.startsWith("["));
  if (firstLines.length === 0) return null;
  let best = firstLines[0]!;
  // Strip leading POS abbreviation when it duplicates partOfSpeech or looks noisy
  if (best.length > maxLen) {
    best = `${best.slice(0, maxLen - 1).trimEnd()}…`;
  }
  return best;
}

function extractPosFromEcdictLine(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const first = raw.replace(/\\n/g, "\n").split(/\r?\n/)[0]?.trim() ?? "";
  const m = first.match(/^(n|v|vt|vi|adj|adv|a|prep|conj|pron|interj|art|num)\.?\s+/i);
  if (!m) return null;
  const tag = m[1]!.toLowerCase();
  if (tag === "a") return "adj.";
  return `${tag}.`;
}

export function buildEnglishStemCandidates(rawWord: string): string[] {
  const base = rawWord.trim().toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
  if (!base) return [];
  const out: string[] = [base];
  const push = (candidate: string) => {
    if (candidate.length >= 2 && !out.includes(candidate)) {
      out.push(candidate);
    }
  };

  const withoutPossessive = base.replace(/['’]s$/, "");
  if (withoutPossessive !== base) push(withoutPossessive);

  if (!LATIN_WORD_RE.test(base)) return out;

  if (base.endsWith("ies") && base.length > 4) {
    push(`${base.slice(0, -3)}y`);
  }
  if (base.endsWith("ves") && base.length > 4) {
    push(`${base.slice(0, -3)}f`);
    push(`${base.slice(0, -3)}fe`);
  }
  if (base.endsWith("es") && base.length > 3) {
    push(base.slice(0, -2));
  }
  if (base.endsWith("s") && !base.endsWith("ss") && base.length > 3) {
    push(base.slice(0, -1));
  }
  if (base.endsWith("ing") && base.length > 5) {
    const stem = base.slice(0, -3);
    push(stem);
    push(`${stem}e`);
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      push(stem.slice(0, -1));
    }
  }
  if (base.endsWith("ied") && base.length > 4) {
    push(`${base.slice(0, -3)}y`);
  }
  if (base.endsWith("ed") && base.length > 4) {
    const stem = base.slice(0, -2);
    push(stem);
    push(`${stem}e`);
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      push(stem.slice(0, -1));
    }
  }
  if (base.endsWith("er") && base.length > 4) {
    const stem = base.slice(0, -2);
    push(stem);
    push(`${stem}e`);
  }
  if (base.endsWith("est") && base.length > 5) {
    const stem = base.slice(0, -3);
    push(stem);
    push(`${stem}e`);
  }
  if (base.endsWith("ly") && base.length > 4) {
    const stem = base.slice(0, -2);
    push(stem);
    if (stem.endsWith("i")) push(`${stem.slice(0, -1)}y`);
  }
  return out;
}

interface OnlyDictPayloadEntry {
  term?: string;
  language?: string;
  partOfSpeech?: string;
  pronunciation?: string;
  ipa?: Array<{ value?: string; region?: string }>;
  senses?: Array<{
    order?: number;
    translation?: string;
    definition?: string;
    partOfSpeech?: string;
    translationLanguage?: string;
    definitionLanguage?: string;
  }>;
  meanings?: Array<{ gloss?: string; language?: string }>;
}

interface OnlyDictPayload {
  entries?: OnlyDictPayloadEntry[];
  sourceLanguage?: string;
  targetLanguage?: string;
}

function parseOnlyDictPayload(
  rawJson: string | null | undefined,
  targetLang: string,
  fallbackTerm: string,
  provider: "onlydict_local_pack" | "onlydict_local_dict",
): LocalDictionaryHit | null {
  if (!rawJson) return null;
  let parsed: OnlyDictPayload;
  try {
    parsed = JSON.parse(rawJson) as OnlyDictPayload;
  } catch {
    return null;
  }
  const entry = parsed.entries?.[0];
  if (!entry) return null;

  const normTarget = getBaseLanguageCode(targetLang);
  const senses = Array.isArray(entry.senses) ? entry.senses : [];
  const meanings = Array.isArray(entry.meanings) ? entry.meanings : [];

  const targetGlosses: string[] = [];
  const pushGloss = (val: string | undefined) => {
    const cleaned = (val ?? "").replace(/\s+/g, " ").trim();
    if (cleaned && !targetGlosses.includes(cleaned)) {
      targetGlosses.push(cleaned);
    }
  };

  for (const s of senses) {
    const sLang = getBaseLanguageCode(s.translationLanguage ?? parsed.targetLanguage);
    if (s.translation && (sLang === normTarget || sLang === "auto")) {
      pushGloss(s.translation);
    }
    if (targetGlosses.length >= 2) break;
  }
  if (targetGlosses.length === 0) {
    for (const m of meanings) {
      const mLang = getBaseLanguageCode(m.language ?? parsed.targetLanguage);
      if (m.gloss && (mLang === normTarget || mLang === "auto")) {
        pushGloss(m.gloss);
      }
      if (targetGlosses.length >= 2) break;
    }
  }
  if (targetGlosses.length === 0) {
    for (const s of senses) {
      const dLang = getBaseLanguageCode(s.definitionLanguage);
      if (s.definition && dLang === normTarget) {
        pushGloss(s.definition);
        break;
      }
    }
  }

  let pronunciation: string | null = null;
  if (Array.isArray(entry.ipa) && entry.ipa.length > 0) {
    const preferred =
      entry.ipa.find((i) => i.region === "Pinyin" || i.region === "US" || i.region === "UK") ??
      entry.ipa[0];
    pronunciation = preferred?.value?.trim() || null;
  } else if (typeof entry.pronunciation === "string" && entry.pronunciation.trim()) {
    pronunciation = entry.pronunciation.trim();
  }

  const partOfSpeech =
    senses.find((s) => s.partOfSpeech)?.partOfSpeech?.trim() ||
    entry.partOfSpeech?.trim() ||
    null;

  const fallbackDef =
    senses.find((s) => s.definition && getBaseLanguageCode(s.definitionLanguage) !== normTarget)
      ?.definition ?? null;

  if (targetGlosses.length === 0 && !fallbackDef && !pronunciation) {
    return null;
  }

  return {
    term: entry.term?.trim() || fallbackTerm,
    targetMeaning: targetGlosses.length > 0 ? targetGlosses.join("; ") : null,
    targetMeaningLang: targetGlosses.length > 0 ? normTarget : null,
    fallbackMeaning: cleanShortDefinition(fallbackDef),
    fallbackMeaningLang: fallbackDef ? "en" : null,
    pronunciation,
    partOfSpeech,
    detectedSourceLang: entry.language || parsed.sourceLanguage || null,
    provider,
  };
}

export function defaultLocalDictionaryDir(repoRoot: string): string | null {
  const envDir = (
    process.env.RUB_LOCAL_DICTIONARY_DIR ||
    process.env.ONLYDICT_LOCAL_DICTIONARY_DIR ||
    ""
  ).trim();
  const candidates = [
    envDir ? path.resolve(envDir) : null,
    path.resolve(repoRoot, "../../learning/language-extension/.tmp/local-dictionary"),
  ].filter((p): p is string => Boolean(p));

  for (const dir of candidates) {
    try {
      if (
        fs.existsSync(path.join(dir, "dictionary.sqlite")) ||
        fs.existsSync(path.join(dir, "client-packs"))
      ) {
        return dir;
      }
    } catch {
      // Ignore inaccessible sibling path
    }
  }
  return null;
}

export class LocalDictionaryStore implements LocalDictionaryLookup {
  readonly dictionaryDir: string;
  private mainDb: DatabaseSync | null | undefined = undefined;
  private mainEntryStmt: ReturnType<DatabaseSync["prepare"]> | null = null;
  private availablePackKeys: Set<string> | null = null;
  private readonly packDbs = new Map<string, DatabaseSync | null>();
  private readonly packStmts = new Map<
    string,
    {
      byHeadword: ReturnType<DatabaseSync["prepare"]>;
      byForm: ReturnType<DatabaseSync["prepare"]>;
      byLookupTerm: ReturnType<DatabaseSync["prepare"]>;
    }
  >();

  constructor(dictionaryDir: string) {
    this.dictionaryDir = path.resolve(dictionaryDir);
  }

  private getAvailablePackKeys(): Set<string> {
    if (this.availablePackKeys !== null) return this.availablePackKeys;
    const keys = new Set<string>();
    const packsDir = path.join(this.dictionaryDir, "client-packs");
    try {
      if (fs.existsSync(packsDir)) {
        for (const entry of fs.readdirSync(packsDir)) {
          if (entry.endsWith(".sqlite")) {
            keys.add(entry.slice(0, -".sqlite".length));
          }
        }
      }
    } catch {
      // Ignore unreadable client-packs directory
    }
    this.availablePackKeys = keys;
    return keys;
  }

  private getMainDb(): DatabaseSync | null {
    if (this.mainDb !== undefined) return this.mainDb;
    const dbPath = path.join(this.dictionaryDir, "dictionary.sqlite");
    if (!fs.existsSync(dbPath)) {
      this.mainDb = null;
      return null;
    }
    try {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      db.exec("PRAGMA busy_timeout = 1000;");
      this.mainDb = db;
    } catch {
      this.mainDb = null;
    }
    return this.mainDb;
  }

  private getPackDb(sourceBase: string, targetBase: string): DatabaseSync | null {
    if (!sourceBase || sourceBase === "auto" || !targetBase || targetBase === "auto") return null;
    const key = `${sourceBase}-${targetBase}`;
    if (!this.getAvailablePackKeys().has(key)) {
      return null;
    }
    if (this.packDbs.has(key)) {
      return this.packDbs.get(key) ?? null;
    }
    const dbPath = path.join(this.dictionaryDir, "client-packs", `${key}.sqlite`);
    try {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      db.exec("PRAGMA busy_timeout = 1000;");
      this.packDbs.set(key, db);
      return db;
    } catch {
      this.packDbs.set(key, null);
      return null;
    }
  }

  private lookupClientPack(
    candidates: readonly string[],
    sourceBase: string,
    targetBase: string,
  ): LocalDictionaryHit | null {
    const packDb = this.getPackDb(sourceBase, targetBase);
    if (!packDb) return null;

    const key = `${sourceBase}-${targetBase}`;
    let stmts = this.packStmts.get(key);
    if (!stmts) {
      stmts = {
        byHeadword: packDb.prepare(
          `SELECT headword, payload_json FROM dictionary_entries WHERE normalized_headword = ? LIMIT 1`,
        ),
        byForm: packDb.prepare(
          `SELECT e.headword, e.payload_json
           FROM dictionary_entry_forms f
           JOIN dictionary_entries e ON e.id = f.entry_id
           WHERE f.normalized_form = ?
           LIMIT 1`,
        ),
        byLookupTerm: packDb.prepare(
          `SELECT e.headword, e.payload_json
           FROM dictionary_lookup_terms t
           JOIN dictionary_entries e ON e.id = t.target_entry_id
           WHERE t.normalized_term = ?
           ORDER BY t.rank_weight DESC
           LIMIT 1`,
        ),
      };
      this.packStmts.set(key, stmts);
    }

    for (const candidate of candidates) {
      try {
        const row =
          (stmts.byHeadword.get(candidate) as { headword?: string; payload_json?: string } | undefined) ??
          (stmts.byForm.get(candidate) as { headword?: string; payload_json?: string } | undefined) ??
          (stmts.byLookupTerm.get(candidate) as { headword?: string; payload_json?: string } | undefined);
        if (row?.payload_json) {
          const hit = parseOnlyDictPayload(
            row.payload_json,
            targetBase,
            row.headword ?? candidate,
            "onlydict_local_pack",
          );
          if (hit) return hit;
        }
      } catch {
        // Ignore schema drift or transient read errors
      }
    }
    return null;
  }

  private lookupMainEnglish(
    candidates: readonly string[],
    targetBase: string,
  ): LocalDictionaryHit | null {
    const db = this.getMainDb();
    if (!db) return null;

    if (!this.mainEntryStmt) {
      this.mainEntryStmt = db.prepare(
        `SELECT term, part_of_speech, pronunciation, phonetic,
                final_payload_json, display_payload_json, raw_payload_json, raw_entry_json
         FROM dictionary_entries
         WHERE source_id = ? AND language = 'en' AND normalized_term = ?
         LIMIT 1`,
      );
    }
    const queryEntry = this.mainEntryStmt;

    type MainRow = {
      term?: string;
      part_of_speech?: string | null;
      pronunciation?: string | null;
      phonetic?: string | null;
      final_payload_json?: string | null;
      display_payload_json?: string | null;
      raw_payload_json?: string | null;
      raw_entry_json?: string | null;
    };

    let ecdictRow: MainRow | undefined;
    let ecdictMatchedCandidate: string | null = null;
    let stemPhonetic: string | null = null;

    for (const candidate of candidates) {
      try {
        const row = queryEntry.get("ecdict", candidate) as MainRow | undefined;
        if (row) {
          if (!ecdictRow) {
            ecdictRow = row;
            ecdictMatchedCandidate = candidate;
          }
          if (!stemPhonetic && (row.phonetic || row.pronunciation)) {
            stemPhonetic = formatIpa(row.phonetic || row.pronunciation);
          }
          if (ecdictRow && stemPhonetic) break;
        }
      } catch {
        return null;
      }
    }

    // Short-circuit OEWN lookup if ECDICT already provides a verified OnlyDict payload.
    const ecdictVerified = ecdictRow?.final_payload_json || ecdictRow?.display_payload_json;
    let oewnRow: MainRow | undefined;
    if (!ecdictVerified) {
      for (const candidate of candidates) {
        try {
          const row = queryEntry.get("oewn", candidate) as MainRow | undefined;
          if (row) {
            oewnRow = row;
            break;
          }
        } catch {
          break;
        }
      }
    }

    const primaryRow = ecdictRow ?? oewnRow;
    if (!primaryRow) return null;

    // Prefer verified OnlyDict final/display payload if populated
    const verifiedPayload = primaryRow.final_payload_json || primaryRow.display_payload_json;
    if (verifiedPayload) {
      const parsedVerified = parseOnlyDictPayload(
        verifiedPayload,
        targetBase,
        primaryRow.term || ecdictMatchedCandidate || candidates[0]!,
        "onlydict_local_dict",
      );
      if (parsedVerified) {
        if (!parsedVerified.pronunciation && stemPhonetic) {
          parsedVerified.pronunciation = stemPhonetic;
        }
        return parsedVerified;
      }
    }

    let ecdictEn: string | null = null;
    let ecdictZh: string | null = null;
    let ecdictPos: string | null = null;
    const ecdictJsonStr = ecdictRow?.raw_payload_json || ecdictRow?.raw_entry_json;
    if (ecdictJsonStr) {
      try {
        const raw = JSON.parse(ecdictJsonStr) as {
          definitionEn?: string;
          definition?: string;
          meaningsZh?: string[];
          translation?: string;
          phonetic?: string;
        };
        if (!stemPhonetic && raw.phonetic) {
          stemPhonetic = formatIpa(raw.phonetic);
        }
        const rawDef = raw.definitionEn || raw.definition;
        ecdictEn = cleanShortDefinition(rawDef);
        ecdictPos = extractPosFromEcdictLine(rawDef);
        if (Array.isArray(raw.meaningsZh) && raw.meaningsZh.length > 0) {
          ecdictZh = cleanShortDefinition(raw.meaningsZh.join("; "));
        } else if (raw.translation) {
          ecdictZh = cleanShortDefinition(raw.translation);
        }
      } catch {
        // Ignore malformed JSON
      }
    }

    let oewnEn: string | null = null;
    let oewnPos: string | null = oewnRow?.part_of_speech?.trim() || null;
    const oewnJsonStr = oewnRow?.raw_payload_json || oewnRow?.raw_entry_json;
    if (oewnJsonStr) {
      try {
        const raw = JSON.parse(oewnJsonStr) as {
          definitionsEn?: string[];
          definitions?: string[];
          partOfSpeech?: string;
        };
        if (!oewnPos && raw.partOfSpeech) oewnPos = raw.partOfSpeech.trim();
        const defs = Array.isArray(raw.definitionsEn)
          ? raw.definitionsEn
          : Array.isArray(raw.definitions)
            ? raw.definitions
            : [];
        if (defs.length > 0) {
          oewnEn = cleanShortDefinition(defs[0]);
        }
      } catch {
        // Ignore malformed JSON
      }
    }

    const pos = oewnPos ? (oewnPos.endsWith(".") ? oewnPos : `${oewnPos}.`) : ecdictPos;
    const bestEn = ecdictEn || oewnEn;
    const pronunciation = formatIpa(primaryRow.phonetic || primaryRow.pronunciation) || stemPhonetic;

    let targetMeaning: string | null = null;
    let targetMeaningLang: string | null = null;
    if (targetBase === "en" && bestEn) {
      targetMeaning = bestEn;
      targetMeaningLang = "en";
    } else if (targetBase === "zh" && ecdictZh) {
      targetMeaning = ecdictZh;
      targetMeaningLang = "zh";
    }

    const fallbackMeaning = bestEn || ecdictZh;
    const fallbackMeaningLang = bestEn ? "en" : ecdictZh ? "zh" : null;

    if (!targetMeaning && !fallbackMeaning && !pronunciation) return null;

    return {
      term: primaryRow.term || candidates[0]!,
      targetMeaning,
      targetMeaningLang,
      fallbackMeaning,
      fallbackMeaningLang,
      pronunciation,
      partOfSpeech: pos,
      detectedSourceLang: "en",
      provider: "onlydict_local_dict",
    };
  }

  private lookupMainChinese(term: string, targetBase: string): LocalDictionaryHit | null {
    const db = this.getMainDb();
    if (!db) return null;

    try {
      const row = db
        .prepare(
          `SELECT term, pronunciation, final_payload_json, display_payload_json, raw_payload_json, raw_entry_json
           FROM dictionary_entries
           WHERE source_id = 'cc_cedict' AND language = 'zh' AND normalized_term = ?
           LIMIT 1`,
        )
        .get(term) as
        | {
            term?: string;
            pronunciation?: string | null;
            final_payload_json?: string | null;
            display_payload_json?: string | null;
            raw_payload_json?: string | null;
            raw_entry_json?: string | null;
          }
        | undefined;

      if (row) {
        const verified = row.final_payload_json || row.display_payload_json;
        if (verified) {
          const parsed = parseOnlyDictPayload(verified, targetBase, row.term || term, "onlydict_local_dict");
          if (parsed) return parsed;
        }
        let meaningsEn: string[] = [];
        let rawPinyin = row.pronunciation ?? "";
        const zhJsonStr = row.raw_payload_json || row.raw_entry_json;
        if (zhJsonStr) {
          try {
            const raw = JSON.parse(zhJsonStr) as {
              pinyin?: string;
              meaningsEn?: string[];
              glossesEn?: string[];
            };
            if (!rawPinyin && raw.pinyin) rawPinyin = raw.pinyin;
            const enArr = Array.isArray(raw.meaningsEn)
              ? raw.meaningsEn
              : Array.isArray(raw.glossesEn)
                ? raw.glossesEn
                : [];
            meaningsEn = enArr.filter((m): m is string => typeof m === "string" && m.trim().length > 0);
          } catch {
            // Ignore malformed JSON
          }
        }
        const tonedPinyin = rawPinyin ? numberedPinyinToToned(rawPinyin) : null;
        const bestEn = meaningsEn.length > 0 ? cleanShortDefinition(meaningsEn.slice(0, 2).join("; ")) : null;
        return {
          term: row.term || term,
          targetMeaning: targetBase === "en" ? bestEn : null,
          targetMeaningLang: targetBase === "en" && bestEn ? "en" : null,
          fallbackMeaning: bestEn,
          fallbackMeaningLang: bestEn ? "en" : null,
          pronunciation: tonedPinyin || null,
          partOfSpeech: null,
          detectedSourceLang: "zh",
          provider: "onlydict_local_dict",
        };
      }

      // Single or multi-character Hanzi character table lookup
      const chars = Array.from(term);
      if (chars.length >= 1 && chars.length <= 4) {
        const charStmt = db.prepare(
          `SELECT character, pinyin, han_viet, meaning_vi, meaning_en
           FROM dictionary_hanzi_characters
           WHERE character = ?
           LIMIT 1`,
        );
        const charRows = chars
          .map(
            (ch) =>
              charStmt.get(ch) as
                | {
                    character?: string;
                    pinyin?: string | null;
                    han_viet?: string | null;
                    meaning_vi?: string | null;
                    meaning_en?: string | null;
                  }
                | undefined,
          )
          .filter((r): r is NonNullable<typeof r> => Boolean(r));

        if (charRows.length === chars.length) {
          const pinyins = charRows
            .map((r) => (r.pinyin ?? "").trim())
            .filter(Boolean);
          const pronunciation = pinyins.length > 0 ? pinyins.join(" ") : null;

          if (chars.length === 1) {
            const single = charRows[0]!;
            const vi = single.meaning_vi?.trim() || null;
            const hv = single.han_viet?.trim() || null;
            const en = cleanShortDefinition(single.meaning_en);
            const viFull = vi ? (hv ? `[${hv}] ${vi}` : vi) : null;
            return {
              term,
              targetMeaning: targetBase === "vi" ? viFull : targetBase === "en" ? en : null,
              targetMeaningLang:
                targetBase === "vi" && viFull ? "vi" : targetBase === "en" && en ? "en" : null,
              fallbackMeaning: en,
              fallbackMeaningLang: en ? "en" : null,
              pronunciation,
              partOfSpeech: null,
              detectedSourceLang: "zh",
              provider: "onlydict_local_dict",
            };
          }
          if (pronunciation) {
            return {
              term,
              targetMeaning: null,
              targetMeaningLang: null,
              fallbackMeaning: null,
              fallbackMeaningLang: null,
              pronunciation,
              partOfSpeech: null,
              detectedSourceLang: "zh",
              provider: "onlydict_local_dict",
            };
          }
        }
      }
    } catch {
      return null;
    }

    return null;
  }

  lookup(text: string, sourceLang: string, targetLang: string): LocalDictionaryHit | null {
    const trimmed = text.trim();
    if (!trimmed) return null;

    const targetBase = getBaseLanguageCode(targetLang);
    let sourceBase = getBaseLanguageCode(sourceLang);
    if (sourceBase === "auto") {
      if (HAN_RE.test(trimmed)) {
        sourceBase = "zh";
      } else if (LATIN_WORD_RE.test(trimmed)) {
        sourceBase = "en";
      }
    }

    const candidates =
      sourceBase === "en" ? buildEnglishStemCandidates(trimmed) : [trimmed.toLowerCase(), trimmed];
    const dedupedCandidates = Array.from(new Set(candidates.filter(Boolean)));

    // Priority A1: Curated OnlyDict client-packs/<src>-<tgt>.sqlite (has direct target-language definitions)
    const packHit = this.lookupClientPack(dedupedCandidates, sourceBase, targetBase);
    if (packHit && (packHit.targetMeaning || packHit.pronunciation)) {
      return packHit;
    }

    // Priority A2: Main OnlyDict dictionary.sqlite (ECDICT + OEWN for English, CC-CEDICT + Hanzi for Chinese)
    if (sourceBase === "zh" || HAN_RE.test(trimmed)) {
      return this.lookupMainChinese(trimmed, targetBase);
    }
    if (sourceBase === "en") {
      return this.lookupMainEnglish(dedupedCandidates, targetBase);
    }
    return null;
  }

  close(): void {
    if (this.mainDb) {
      try {
        this.mainDb.close();
      } catch {
        // Ignore close failure
      }
      this.mainDb = null;
    }
    for (const db of this.packDbs.values()) {
      if (!db) continue;
      try {
        db.close();
      } catch {
        // Ignore close failure
      }
    }
    this.packDbs.clear();
  }
}
