#!/usr/bin/env node
// Writes an AltStore/SideStore source JSON (v2 "latest version" layout) that
// points at the rolling GitHub release asset.
// Env: REPO=owner/repo  VERSION=0.1.12  IPA=build/MangaTranslator.ipa
// Optional: RELEASE_TAG=latest-build  OUT=source.json  DATE=2026-12-17T…  ICON_URL=…
//           BUNDLE_ID=com.mangatranslator.ios  MIN_OS=17.0

import { readFileSync, writeFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';

const repo = process.env.REPO || process.env.GITHUB_REPOSITORY;
if (!repo) throw new Error('REPO (owner/repo) is required');
const version = process.env.VERSION;
if (!version || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('VERSION x.y.z is required');
const ipaPath = process.env.IPA;
if (!ipaPath) throw new Error('IPA path is required');
const releaseTag = process.env.RELEASE_TAG || 'latest-build';
const ipaName = basename(ipaPath) || 'MangaTranslator.ipa';
const size = statSync(ipaPath).size;
const date = process.env.DATE || new Date().toISOString();
const bundleId = process.env.BUNDLE_ID || 'com.mangatranslator.ios';
const minOS = process.env.MIN_OS || '17.0';
const rawBase = 'https://raw.githubusercontent.com/' + repo + '/main';
const iconUrl = process.env.ICON_URL || rawBase + '/web/assets/icon-512.png';
const downloadURL = 'https://github.com/' + repo + '/releases/download/' + releaseTag + '/' + ipaName;

const description = 'Личная сборка переводчика манги и новелл для Safari на iPhone. ' +
  'Распознавание текста (Apple Vision) идёт на устройстве, перевод — через API выбранного провайдера с памятью серии.';

const source = {
  name: 'Manga Translator (personal)',
  subtitle: 'Перевод манги и новелл в Safari',
  description,
  iconURL: iconUrl,
  tintColor: '#7FD2BD',
  featuredApps: [bundleId],
  apps: [{
    name: 'Manga Translator',
    bundleIdentifier: bundleId,
    developerName: 'Personal build',
    subtitle: 'Перевод манги и новелл в Safari с памятью серии',
    localizedDescription: description,
    iconURL: iconUrl,
    tintColor: '#7FD2BD',
    category: 'utilities',
    screenshots: [],
    version,
    versionDate: date,
    versionDescription: 'Сборка ' + version + ' от ' + date.slice(0, 10) + '. OCR на устройстве, ИИ-перевод текста с памятью серии, вёрстка в облачках, новеллы.',
    downloadURL,
    size,
    minOSVersion: minOS
  }],
  news: []
};

const out = process.env.OUT || 'source.json';
writeFileSync(out, JSON.stringify(source, null, 2) + '\n');
console.log('Wrote ' + out + ': version ' + version + ', IPA ' + size + ' bytes, ' + downloadURL);
