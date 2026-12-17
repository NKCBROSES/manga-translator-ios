// Long-lived series memory ("bible"): stable names, terms/skills, style notes,
// running plot summary and recent chapter summaries. Stored per series in
// browser.storage.local and injected into every translation request, so names
// and genders survive chapter breaks and weeks of pause.

import { normKey, truncate } from './util.mjs';

export const MEMORY_VERSION = 1;
export const MEMORY_LIMITS = {
  names: 500,
  terms: 800,
  chapters: 40,
  overallSummary: 3500,
  chapterSummary: 1500,
  styleNotes: 1200,
  promptChars: 7000,
  recentChaptersInPrompt: 14
};

const GENDER_LABELS = { m: 'муж.', f: 'жен.', n: 'ср.', unknown: 'род неизвестен' };

export function emptyMemory(seriesTitle = '') {
  const now = Date.now();
  return {
    version: MEMORY_VERSION,
    seriesTitle: String(seriesTitle || '').slice(0, 200),
    language: '',
    styleNotes: '',
    overallSummary: '',
    chapters: [],
    names: [],
    terms: [],
    canonLog: [],
    createdAt: now,
    updatedAt: now
  };
}

function sanitizeCanonLog(list) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    if (!raw || typeof raw !== 'object') continue;
    const source = typeof raw.source === 'string' ? raw.source.trim().slice(0, 120) : '';
    const to = typeof raw.to === 'string' ? raw.to.trim().slice(0, 160) : '';
    if (!source) continue;
    out.push({
      at: Number(raw.at) || Date.now(),
      kind: raw.kind === 'term' ? 'term' : 'name',
      source,
      from: typeof raw.from === 'string' ? raw.from.trim().slice(0, 160) : '',
      to,
      reason: typeof raw.reason === 'string' ? raw.reason.trim().slice(0, 300) : ''
    });
  }
  return out.slice(-80);
}

function sanitizeEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const source = typeof entry.source === 'string' ? entry.source.trim() : '';
  const ru = typeof entry.ru === 'string' ? entry.ru.trim() : '';
  if (!source || !ru || source.length > 120 || ru.length > 160) return null;
  const out = { source, ru };
  if (['m', 'f', 'n', 'unknown'].includes(entry.gender)) out.gender = entry.gender;
  if (typeof entry.note === 'string' && entry.note.trim()) out.note = entry.note.trim().slice(0, 200);
  return out;
}

function sanitizeList(list, limit) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const item = sanitizeEntry(raw);
    if (item) out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

export function normalizeMemory(raw, fallbackTitle = '') {
  const base = emptyMemory(fallbackTitle);
  if (!raw || typeof raw !== 'object') return base;
  const chapters = [];
  for (const c of Array.isArray(raw.chapters) ? raw.chapters : []) {
    if (!c || typeof c.summary !== 'string' || !c.summary.trim()) continue;
    chapters.push({
      url: typeof c.url === 'string' ? c.url : '',
      title: typeof c.title === 'string' ? c.title.slice(0, 200) : '',
      summary: c.summary.trim().slice(0, MEMORY_LIMITS.chapterSummary),
      at: Number(c.at) || Date.now()
    });
  }
  return {
    version: MEMORY_VERSION,
    seriesTitle: typeof raw.seriesTitle === 'string' && raw.seriesTitle.trim()
      ? raw.seriesTitle.trim().slice(0, 200) : base.seriesTitle,
    language: typeof raw.language === 'string' ? raw.language.slice(0, 40) : '',
    styleNotes: typeof raw.styleNotes === 'string' ? raw.styleNotes.slice(0, MEMORY_LIMITS.styleNotes) : '',
    overallSummary: typeof raw.overallSummary === 'string' ? raw.overallSummary.slice(0, MEMORY_LIMITS.overallSummary) : '',
    chapters: chapters.slice(-MEMORY_LIMITS.chapters),
    names: sanitizeList(raw.names, MEMORY_LIMITS.names),
    terms: sanitizeList(raw.terms, MEMORY_LIMITS.terms),
    canonLog: sanitizeCanonLog(raw.canonLog),
    createdAt: Number(raw.createdAt) || base.createdAt,
    updatedAt: Number(raw.updatedAt) || base.updatedAt
  };
}

/** Existing translations win; new information only fills gaps. */
export function mergeEntries(existing, incoming, limit) {
  const result = existing.map(entry => ({ ...entry }));
  const index = new Map();
  result.forEach((entry, i) => { index.set(normKey(entry.source), i); });
  for (const raw of Array.isArray(incoming) ? incoming : []) {
    const item = sanitizeEntry(raw);
    if (!item) continue;
    const key = normKey(item.source);
    if (!key) continue;
    const at = index.get(key);
    if (at !== undefined) {
      const current = result[at];
      if (!current.gender && item.gender) current.gender = item.gender;
      if (!current.note && item.note) current.note = item.note;
      continue;
    }
    if (result.length >= limit) continue;
    index.set(key, result.length);
    result.push(item);
  }
  return result;
}

/**
 * Plot twists and reveals sometimes change the canon itself: a true name, a
 * newly revealed or changed gender, a renamed skill, or a confirmed mistake in
 * an earlier translation. The model reports those explicitly in canonUpdates;
 * unlike newNames/newTerms, these entries DO replace the stored translation
 * and every change is kept in canonLog so nothing silently drifts.
 */
export function applyCanonUpdates(names, terms, updates, now) {
  const nextNames = names.map(entry => ({ ...entry }));
  const nextTerms = terms.map(entry => ({ ...entry }));
  const log = [];
  for (const raw of Array.isArray(updates) ? updates : []) {
    if (!raw || typeof raw !== 'object') continue;
    const source = typeof raw.source === 'string' ? raw.source.trim() : '';
    const key = normKey(source);
    if (!key) continue;
    const kind = raw.kind === 'term' ? 'term' : 'name';
    const list = kind === 'term' ? nextTerms : nextNames;
    const limit = kind === 'term' ? MEMORY_LIMITS.terms : MEMORY_LIMITS.names;
    const index = list.findIndex(entry => normKey(entry.source) === key);
    const reason = typeof raw.reason === 'string' ? raw.reason.trim().slice(0, 300) : '';
    const candidate = sanitizeEntry({
      source,
      ru: typeof raw.ru === 'string' && raw.ru.trim() ? raw.ru : (index >= 0 ? list[index].ru : ''),
      gender: raw.gender,
      note: raw.note
    });
    if (!candidate) continue;
    if (index >= 0) {
      const current = list[index];
      const genderChanged = candidate.gender && candidate.gender !== current.gender;
      const noteChanged = candidate.note && candidate.note !== current.note;
      if (candidate.ru === current.ru && !genderChanged && !noteChanged) continue;
      log.push({ at: now, kind, source: current.source, from: current.ru, to: candidate.ru, reason });
      list[index] = {
        ...current,
        ru: candidate.ru,
        ...(candidate.gender ? { gender: candidate.gender } : {}),
        ...(candidate.note ? { note: candidate.note } : {})
      };
    } else if (candidate.ru && list.length < limit) {
      // A reveal may introduce a canon entry before the model lists it as new.
      list.push(candidate);
      log.push({ at: now, kind, source: candidate.source, from: '', to: candidate.ru, reason: reason || 'добавлено при уточнении канона' });
    }
  }
  return { names: nextNames, terms: nextTerms, log };
}

export function mergeMemory(memory, update, chapter = null, now = Date.now()) {
  const base = normalizeMemory(memory, memory && memory.seriesTitle ? memory.seriesTitle : '');
  const mergedNames = mergeEntries(base.names, update && update.newNames, MEMORY_LIMITS.names);
  const mergedTerms = mergeEntries(base.terms, update && update.newTerms, MEMORY_LIMITS.terms);
  const canon = applyCanonUpdates(mergedNames, mergedTerms, update && update.canonUpdates, now);
  const next = {
    ...base,
    names: canon.names,
    terms: canon.terms,
    canonLog: [...base.canonLog, ...canon.log].slice(-80),
    updatedAt: now
  };
  if (update && typeof update.styleNotes === 'string' && update.styleNotes.trim()) {
    next.styleNotes = update.styleNotes.trim().slice(0, MEMORY_LIMITS.styleNotes);
  }
  if (update && typeof update.overallSummary === 'string' && update.overallSummary.trim()) {
    next.overallSummary = update.overallSummary.trim().slice(0, MEMORY_LIMITS.overallSummary);
  }
  if (update && typeof update.language === 'string' && update.language.trim()) {
    next.language = update.language.trim().slice(0, 40);
  }
  if (chapter && update && typeof update.chapterSummary === 'string' && update.chapterSummary.trim()) {
    const entry = {
      url: typeof chapter.url === 'string' ? chapter.url : '',
      title: typeof chapter.title === 'string' ? chapter.title.slice(0, 200) : '',
      summary: update.chapterSummary.trim().slice(0, MEMORY_LIMITS.chapterSummary),
      at: now
    };
    const chapters = next.chapters.filter(item => !(entry.url && item.url === entry.url));
    chapters.push(entry);
    next.chapters = chapters.slice(-MEMORY_LIMITS.chapters);
  }
  return next;
}

function entryLine(entry, withGender) {
  let line = '• ' + entry.source + ' → ' + entry.ru;
  if (withGender && entry.gender) line += ' [' + (GENDER_LABELS[entry.gender] || entry.gender) + ']';
  if (entry.note) line += ' — ' + entry.note;
  return line;
}

/** Compact Russian text block inserted into the translation prompt. */
export function memoryForPrompt(memory, maxChars = MEMORY_LIMITS.promptChars, recentLimit = MEMORY_LIMITS.recentChaptersInPrompt) {
  const m = normalizeMemory(memory);
  const recentCount = Math.min(60, Math.max(1, Number(recentLimit) || MEMORY_LIMITS.recentChaptersInPrompt));
  const sections = [];
  const header = 'ПАМЯТЬ СЕРИИ «' + (m.seriesTitle || 'без названия') + '»' +
    (m.language ? ' (язык оригинала: ' + m.language + ')' : '') + '.\n' +
    'Переводы имён и терминов ниже — канон. Используй их дословно во всех репликах, не заменяй синонимами и не меняй род персонажей.';
  sections.push(header);
  if (m.names.length) {
    sections.push('ИМЕНА ПЕРСОНАЖЕЙ:\n' + m.names.map(entry => entryLine(entry, true)).join('\n'));
  }
  if (m.terms.length) {
    sections.push('ТЕРМИНЫ, НАВЫКИ, ТЕХНИКИ, ТОПОНИМЫ, ТИТУЛЫ:\n' + m.terms.map(entry => entryLine(entry, false)).join('\n'));
  }
  if (m.styleNotes) sections.push('СТИЛЬ И ОБРАЩЕНИЯ:\n' + m.styleNotes);
  if (m.overallSummary) sections.push('ОБЩИЙ ПЕРЕСКАЗ СЮЖЕТА (для контекста):\n' + m.overallSummary);
  if (m.chapters.length) {
    const recent = m.chapters.slice(-recentCount);
    sections.push('ПРЕДЫДУЩИЕ ГЛАВЫ:\n' + recent.map(c => '• ' + (c.title || 'глава') + ': ' + c.summary).join('\n'));
  }
  return truncate(sections.join('\n\n'), maxChars);
}

export function memoryStats(memory) {
  const m = normalizeMemory(memory);
  return {
    names: m.names.length,
    terms: m.terms.length,
    chapters: m.chapters.length,
    hasSummary: Boolean(m.overallSummary),
    updatedAt: m.updatedAt
  };
}

export function memorySummaryListItem(key, memory) {
  const m = normalizeMemory(memory);
  return {
    key,
    seriesTitle: m.seriesTitle || key,
    names: m.names.length,
    terms: m.terms.length,
    chapters: m.chapters.length,
    updatedAt: m.updatedAt
  };
}
