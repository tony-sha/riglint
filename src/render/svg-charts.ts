// Pure browser-safe editorial SVG charts for riglint reports (ES2022, zero Node APIs)

import { getChartLabels, getPillarLabel } from '../i18n/index.js';
import type { CollisionPair, ContextTaxBreakdown, PillarId, ReportLocale, ScoreBreakdown } from '../types/index.js';
import { escapeXml, shortHash, stripControlChars } from '../utils/index.js';

const PILLAR_IDS: readonly PillarId[] = [
  'context-budget',
  'trigger-clarity',
  'rule-hygiene',
  'sync-structure',
];

const TAX_COLORS = {
  global: '#1f4e79',
  project: '#2e7d6f',
  skills: '#c7881f',
  mcp: '#b8292f',
} as const;

function cmpCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function safeNum(value: number, fallback = 0): number {
  return Number.isFinite(value) ? value : fallback;
}

function clamp(value: number, min: number, max: number): number {
  const n = safeNum(value, min);
  return n < min ? min : n > max ? max : n;
}

function escapeText(value: string): string {
  return escapeXml(stripControlChars(value));
}

function isFullwidthCodePoint(cp: number): boolean {
  if (cp < 0x1100) return false;
  return (
    cp <= 0x115f || // Hangul Jamo init. consonants
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) || // CJK Radicals .. CJK Symbols & Punctuation
    (cp >= 0x3040 && cp <= 0xa4cf) || // Hiragana .. Yi Radicals
    (cp >= 0xac00 && cp <= 0xd7a3) || // Hangul Syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility Ideographs
    (cp >= 0xfe10 && cp <= 0xfe19) || // Vertical forms
    (cp >= 0xfe30 && cp <= 0xfe6f) || // CJK Compatibility Forms
    (cp >= 0xff00 && cp <= 0xff60) || // Fullwidth Forms
    (cp >= 0xffe0 && cp <= 0xffe6) || // Fullwidth Signs
    (cp >= 0x20000 && cp <= 0x2fffd) || // CJK Unified Ideographs Ext B..F
    (cp >= 0x30000 && cp <= 0x3fffd) // CJK Unified Ideographs Ext G..
  );
}

export function charDisplayWidth(ch: string): number {
  const cp = ch.codePointAt(0);
  if (cp === undefined) return 0;
  return isFullwidthCodePoint(cp) ? 2 : 1;
}

export function stringDisplayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    width += charDisplayWidth(ch);
  }
  return width;
}

export function truncateDisplayWidth(value: string, maxUnits: number): string {
  const cleaned = stripControlChars(value).replace(/\s+/g, ' ').trim();
  if (maxUnits <= 0) return '';
  if (stringDisplayWidth(cleaned) <= maxUnits) return cleaned;
  const budget = Math.max(0, maxUnits - 1); // reserve 1 unit for ellipsis
  let used = 0;
  let out = '';
  for (const ch of cleaned) {
    const w = charDisplayWidth(ch);
    if (used + w > budget) break;
    out += ch;
    used += w;
  }
  return `${out}…`;
}

function formatInt(value: number): string {
  const rounded = Math.round(safeNum(value, 0));
  const negative = rounded < 0;
  const digits = String(Math.abs(rounded));
  let out = '';
  for (let i = 0; i < digits.length; i++) {
    if (i > 0 && (digits.length - i) % 3 === 0) out += ',';
    out += digits[i];
  }
  return negative ? `-${out}` : out;
}

function formatCompact(value: number): string {
  const n = Math.max(0, safeNum(value, 0));
  if (n >= 1000) {
    const k = n / 1000;
    return Number.isInteger(k) ? `${k}k` : `${k.toFixed(1)}k`;
  }
  return String(Math.round(n));
}

function formatPct(value: number): string {
  const n = Math.max(0, safeNum(value, 0));
  return `${n.toFixed(1)}%`;
}

function scoreColor(score: number): string {
  if (score >= 90) return '#1f7a4c';
  if (score >= 75) return '#2f6ea8';
  if (score >= 60) return '#b87914';
  if (score >= 40) return '#c9531c';
  return '#b8292f';
}

function pillarColor(score: number, max: number): string {
  const ratio = max > 0 ? score / max : 0;
  return scoreColor(ratio * 100);
}

const SVG_FONT =
  "ui-sans-serif, -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', Helvetica, Arial, sans-serif";
const SVG_MONO =
  "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', monospace";

export function renderScoreGaugeSvg(score: ScoreBreakdown, locale: ReportLocale = 'en'): string {
  const labels = getChartLabels(locale);
  const headingSpacing = locale === 'zh-CN' ? '0.4' : '1.2';
  const pillSpacing = locale === 'zh-CN' ? '0.3' : '0.8';
  const total = Math.round(clamp(score.total, 0, 100));
  const grade = escapeText(score.grade);
  const accent = scoreColor(total);
  const incomplete = score.lowerBound === true || score.incomplete === true;

  const cx = 112;
  const cy = 104;
  const r = 58;
  const circumference = 2 * Math.PI * r;
  const dashOffset = circumference * (1 - total / 100);
  const descId = `rl-g-desc-${shortHash(
    incomplete ? `score:${total}:${score.grade}:incomplete` : `score:${total}:${score.grade}`,
  )}`;

  const pillarRows: string[] = [];
  PILLAR_IDS.forEach((pillarId, idx) => {
    const entry = score.pillars[pillarId];
    const max = Math.max(1, safeNum(entry?.max, 25));
    const val = Math.round(clamp(entry?.score ?? 0, 0, max));
    const deductions = Math.max(0, Math.round(safeNum(entry?.deductions, 0)));
    const ratio = clamp(val / max, 0, 1);
    const barW = 364;
    const fillW = Math.round(ratio * barW * 10) / 10;
    const barY = 58 + idx * 35;
    const labelY = barY - 7;
    const color = pillarColor(val, max);
    const rightText =
      deductions > 0 ? `-${deductions}  |  ${val} / ${max}` : `${val} / ${max}`;

    pillarRows.push(
      `<g>`,
      `  <text x="250" y="${labelY}" font-family="${SVG_FONT}" font-size="12" font-weight="600" fill="var(--rl-ink, #181715)">${escapeText(getPillarLabel(pillarId, locale))}</text>`,
      `  <text x="614" y="${labelY}" text-anchor="end" font-family="${SVG_MONO}" font-size="11" fill="var(--rl-muted, #5c574f)">${escapeText(rightText)}</text>`,
      `  <rect x="250" y="${barY}" width="${barW}" height="9" rx="4.5" fill="var(--rl-surface-alt, #ebe6de)"/>`,
      fillW > 0
        ? `  <rect x="250" y="${barY}" width="${fillW}" height="9" rx="4.5" fill="${color}"/>`
        : '',
      `</g>`,
    );
  });

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 200" width="640" height="200" role="img" aria-labelledby="${descId}">`,
    `  <title id="${descId}">${escapeText(
      incomplete ? labels.scoreTitleIncomplete(total, score.grade) : labels.scoreTitle(total, score.grade),
    )}</title>`,
    `  <rect x="0.5" y="0.5" width="639" height="199" rx="12" fill="var(--rl-surface, #faf8f5)" stroke="var(--rl-border, #e2dcd3)"/>`,
    `  <text x="24" y="26" font-family="${SVG_FONT}" font-size="10" font-weight="700" letter-spacing="${headingSpacing}" fill="var(--rl-muted, #5c574f)">${escapeText(labels.scoreHeading)}</text>`,
    `  <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="var(--rl-surface-alt, #ebe6de)" stroke-width="13"/>`,
    total > 0
      ? `  <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${accent}" stroke-width="13" stroke-linecap="round" stroke-dasharray="${circumference.toFixed(2)}" stroke-dashoffset="${dashOffset.toFixed(2)}" transform="rotate(-90 ${cx} ${cy})"/>`
      : '',
    `  <text x="${cx}" y="${cy - 2}" text-anchor="middle" font-family="${SVG_FONT}" font-size="34" font-weight="700" fill="var(--rl-ink, #181715)">${total}</text>`,
    `  <text x="${cx}" y="${cy + 16}" text-anchor="middle" font-family="${SVG_MONO}" font-size="10.5" fill="var(--rl-muted, #5c574f)">/ 100</text>`,
    (() => {
      const pillText = incomplete ? labels.gradePillIncomplete(grade) : labels.gradePill(grade);
      const pillWidth = incomplete ? (locale === 'zh-CN' ? 84 : 124) : 62;
      const pillFontSize = incomplete ? 8.5 : 9.5;
      return `  <rect x="${cx - pillWidth / 2}" y="${cy + 25}" width="${pillWidth}" height="19" rx="9.5" fill="${accent}"/>\n  <text x="${cx}" y="${cy + 38}" text-anchor="middle" font-family="${SVG_FONT}" font-size="${pillFontSize}" font-weight="700" letter-spacing="${pillSpacing}" fill="#ffffff">${escapeText(pillText)}</text>`;
    })(),
    `  <line x1="224" y1="26" x2="224" y2="174" stroke="var(--rl-border, #e2dcd3)" stroke-width="1"/>`,
    `  <text x="250" y="26" font-family="${SVG_FONT}" font-size="10" font-weight="700" letter-spacing="${headingSpacing}" fill="var(--rl-muted, #5c574f)">${escapeText(labels.pillarBreakdownHeading)}</text>`,
    ...pillarRows.filter(Boolean).map((line) => `  ${line}`),
    `</svg>`,
  ]
    .filter(Boolean)
    .join('\n');
}

export function renderContextTaxSvg(tax: ContextTaxBreakdown, locale: ReportLocale = 'en'): string {
  const labels = getChartLabels(locale);
  const headingSpacing = locale === 'zh-CN' ? '0.4' : '1.2';
  const measurement = tax.mcpMeasurement;
  const globalTok = Math.max(0, Math.round(safeNum(tax.globalInstructionsTokens, 0)));
  const projectTok = Math.max(0, Math.round(safeNum(tax.projectInstructionsTokens, 0)));
  const skillTok = Math.max(0, Math.round(safeNum(tax.skillMetadataTokens, 0)));
  const staticMcpTok = Math.max(0, Math.round(safeNum(tax.estimatedMcpTokens, 0)));
  const measuredMcpTok =
    measurement !== undefined ? Math.max(0, Math.round(safeNum(measurement.measuredMcpTokens, 0))) : 0;
  const estimatedUnmeasuredMcpTok =
    measurement !== undefined
      ? Math.max(0, Math.round(safeNum(measurement.estimatedUnmeasuredMcpTokens, 0)))
      : 0;
  const mcpTok =
    measurement !== undefined && tax.effectiveMcpTokens !== undefined
      ? Math.max(0, Math.round(safeNum(tax.effectiveMcpTokens, 0)))
      : staticMcpTok;
  const totalTok = Math.max(
    0,
    Math.round(
      safeNum(
        measurement !== undefined && tax.effectiveTotalStartupTokens !== undefined
          ? tax.effectiveTotalStartupTokens
          : tax.totalEstimatedStartupTokens,
        globalTok + projectTok + skillTok + mcpTok,
      ),
    ),
  );
  const measuredTok = Math.max(0, Math.round(safeNum(tax.measuredStartupTokens, globalTok + projectTok + skillTok)));
  const enabledMcp = Math.max(0, Math.round(safeNum(tax.enabledMcpCount, 0)));
  const disabledMcp = Math.max(0, Math.round(safeNum(tax.disabledMcpCount, 0)));
  const pct128 =
    measurement !== undefined
      ? Math.max(0, safeNum(measurement.effectivePctOf128k, (totalTok / 128_000) * 100))
      : Math.max(0, safeNum(tax.pctOf128k, (totalTok / 128_000) * 100));
  const pct200 =
    measurement !== undefined
      ? Math.max(0, safeNum(measurement.effectivePctOf200k, (totalTok / 200_000) * 100))
      : Math.max(0, safeNum(tax.pctOf200k, (totalTok / 200_000) * 100));

  const barX = 24;
  const barY = 84;
  const barW = 712;
  const barH = 34;

  // Smart scale so small rigs remain legible while large rigs plot 128k/200k lines proportionally
  let scaleMax: number;
  let showWindowLines = false;
  if (totalTok > 200_000) {
    scaleMax = Math.ceil(totalTok / 50_000) * 50_000;
    showWindowLines = true;
  } else if (totalTok > 64_000) {
    scaleMax = 200_000;
    showWindowLines = true;
  } else {
    scaleMax = Math.max(20_000, Math.ceil((Math.max(totalTok, 1) * 1.3) / 4_000) * 4_000);
  }

  const key =
    measurement !== undefined
      ? shortHash(
          `tax:${globalTok}:${projectTok}:${skillTok}:${mcpTok}:${measuredMcpTok}:${estimatedUnmeasuredMcpTok}:${scaleMax}`,
        )
      : shortHash(`tax:${globalTok}:${projectTok}:${skillTok}:${mcpTok}:${scaleMax}`);
  const descId = `rl-t-desc-${key}`;
  const clipId = `rl-t-clip-${key}`;
  const hatchId = `rl-t-hatch-${key}`;
  const swatchHatchId = `rl-t-swatch-${key}`;

  const mcpSegments =
    measurement !== undefined
      ? [
          { key: 'mcp-measured', tokens: measuredMcpTok, color: TAX_COLORS.mcp, hatched: false },
          {
            key: 'mcp-estimated',
            tokens: estimatedUnmeasuredMcpTok,
            color: TAX_COLORS.mcp,
            hatched: true,
          },
        ]
      : [{ key: 'mcp', tokens: mcpTok, color: TAX_COLORS.mcp, hatched: true }];

  const rawSegments = [
    { key: 'global', tokens: globalTok, color: TAX_COLORS.global, hatched: false },
    { key: 'project', tokens: projectTok, color: TAX_COLORS.project, hatched: false },
    { key: 'skills', tokens: skillTok, color: TAX_COLORS.skills, hatched: false },
    ...mcpSegments,
  ].filter((s) => s.tokens > 0);

  let cursor = barX;
  const segSvg: string[] = [];
  rawSegments.forEach((seg, idx) => {
    const rawW = (seg.tokens / scaleMax) * barW;
    const width = Math.max(2, Math.min(barX + barW - cursor, rawW));
    if (width <= 0) return;
    segSvg.push(
      `<rect x="${cursor.toFixed(1)}" y="${barY}" width="${width.toFixed(1)}" height="${barH}" fill="${seg.hatched ? `url(#${hatchId})` : seg.color}"/>`,
    );
    if (idx > 0) {
      segSvg.push(
        `<line x1="${cursor.toFixed(1)}" y1="${barY}" x2="${cursor.toFixed(1)}" y2="${barY + barH}" stroke="var(--rl-surface, #faf8f5)" stroke-width="1.5"/>`,
      );
    }
    cursor += width;
  });

  // Reference lines (only when scale covers 128k / 200k)
  const refSvg: string[] = [];
  if (showWindowLines) {
    const x128 = barX + (128_000 / scaleMax) * barW;
    const x200 = barX + (200_000 / scaleMax) * barW;
    const anchor200 = x200 > barX + barW - 28 ? 'end' : 'middle';
    const labelX200 = anchor200 === 'end' ? barX + barW : x200;
    refSvg.push(
      `<line x1="${x128.toFixed(1)}" y1="${barY - 6}" x2="${x128.toFixed(1)}" y2="${barY + barH + 5}" stroke="#8a6d3b" stroke-width="1.25" stroke-dasharray="4 3"/>`,
      `<text x="${x128.toFixed(1)}" y="${barY - 10}" text-anchor="middle" font-family="${SVG_MONO}" font-size="9.5" font-weight="600" fill="#8a6d3b">128k</text>`,
    );
    if (Math.abs(x200 - x128) >= 48) {
      refSvg.push(
        `<line x1="${x200.toFixed(1)}" y1="${barY - 6}" x2="${x200.toFixed(1)}" y2="${barY + barH + 5}" stroke="#b8292f" stroke-width="1.25" stroke-dasharray="4 3"/>`,
        `<text x="${labelX200.toFixed(1)}" y="${barY - 10}" text-anchor="${anchor200}" font-family="${SVG_MONO}" font-size="9.5" font-weight="600" fill="#b8292f">200k</text>`,
      );
    }
  }

  const midScale = scaleMax / 2;
  const totalSummary =
    measurement !== undefined
      ? labels.taxEffectiveTotalSummary(
          formatInt(totalTok),
          formatInt(measuredMcpTok),
          formatInt(staticMcpTok),
        )
      : labels.taxTotalSummary(formatInt(totalTok), formatInt(measuredTok));

  const legendEntries: Array<{ swatch: string; label: string }> = [
    {
      swatch: `<rect x="0" y="0" width="12" height="12" rx="2.5" fill="${TAX_COLORS.global}"/>`,
      label: labels.taxGlobalLegend(formatInt(globalTok)),
    },
    {
      swatch: `<rect x="0" y="0" width="12" height="12" rx="2.5" fill="${TAX_COLORS.project}"/>`,
      label: labels.taxProjectLegend(formatInt(projectTok)),
    },
    {
      swatch: `<rect x="0" y="0" width="12" height="12" rx="2.5" fill="${TAX_COLORS.skills}"/>`,
      label: labels.taxSkillLegend(formatInt(skillTok)),
    },
  ];
  if (measurement !== undefined) {
    if (measuredMcpTok > 0) {
      legendEntries.push({
        swatch: `<rect x="0" y="0" width="12" height="12" rx="2.5" fill="${TAX_COLORS.mcp}"/>`,
        label: labels.taxMcpMeasuredLegend(formatInt(measuredMcpTok)),
      });
    }
    if (estimatedUnmeasuredMcpTok > 0) {
      legendEntries.push({
        swatch: `<rect x="0" y="0" width="12" height="12" rx="2.5" fill="url(#${swatchHatchId})" stroke="${TAX_COLORS.mcp}" stroke-width="0.75"/>`,
        label: labels.taxMcpEstimatedLegend(
          Math.max(0, Math.round(safeNum(measurement.estimatedServers, 0))),
          formatInt(estimatedUnmeasuredMcpTok),
        ),
      });
    }
  } else {
    legendEntries.push({
      swatch: `<rect x="0" y="0" width="12" height="12" rx="2.5" fill="url(#${swatchHatchId})" stroke="${TAX_COLORS.mcp}" stroke-width="0.75"/>`,
      label: labels.taxMcpLegend(enabledMcp, disabledMcp, formatInt(mcpTok)),
    });
  }

  const legendRows = Math.max(1, Math.ceil(legendEntries.length / 2));
  const svgHeight = 178 + (legendRows - 1) * 22;
  const legendItems = legendEntries.map((entry, idx) => {
    const col = idx % 2;
    const row = Math.floor(idx / 2);
    const swatchX = col === 0 ? 24 : 388;
    const swatchY = 148 + row * 22;
    return {
      x: swatchX + 19,
      y: swatchY + 10,
      swatch: entry.swatch.replace(
        '<rect x="0" y="0"',
        `<rect x="${swatchX}" y="${swatchY}"`,
      ),
      label: entry.label,
    };
  });

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 760 ${svgHeight}" width="760" height="${svgHeight}" role="img" aria-labelledby="${descId}">`,
    `  <title id="${descId}">${escapeText(
      measurement !== undefined
        ? labels.taxEffectiveTitle(formatInt(totalTok), formatPct(pct128), formatPct(pct200))
        : labels.taxTitle(formatInt(totalTok), formatPct(pct128), formatPct(pct200)),
    )}</title>`,
    `  <defs>`,
    `    <clipPath id="${clipId}">`,
    `      <rect x="${barX}" y="${barY}" width="${barW}" height="${barH}" rx="6"/>`,
    `    </clipPath>`,
    `    <pattern id="${hatchId}" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">`,
    `      <rect width="8" height="8" fill="${TAX_COLORS.mcp}"/>`,
    `      <line x1="0" y1="0" x2="0" y2="8" stroke="rgba(255,255,255,0.42)" stroke-width="3"/>`,
    `    </pattern>`,
    `    <pattern id="${swatchHatchId}" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">`,
    `      <rect width="6" height="6" fill="${TAX_COLORS.mcp}"/>`,
    `      <line x1="0" y1="0" x2="0" y2="6" stroke="rgba(255,255,255,0.5)" stroke-width="2.2"/>`,
    `    </pattern>`,
    `  </defs>`,
    `  <rect x="0.5" y="0.5" width="759" height="${svgHeight - 1}" rx="12" fill="var(--rl-surface, #faf8f5)" stroke="var(--rl-border, #e2dcd3)"/>`,
    `  <text x="24" y="26" font-family="${SVG_FONT}" font-size="10" font-weight="700" letter-spacing="${headingSpacing}" fill="var(--rl-muted, #5c574f)">${escapeText(labels.taxHeading)}</text>`,
    `  <text x="24" y="51" font-family="${SVG_FONT}" font-size="14" font-weight="700" fill="var(--rl-ink, #181715)">${escapeText(totalSummary)}</text>`,
    `  <rect x="492" y="34" width="116" height="22" rx="11" fill="var(--rl-surface-alt, #ebe6de)" stroke="var(--rl-border, #d8d1c7)"/>`,
    `  <text x="550" y="48.5" text-anchor="middle" font-family="${SVG_MONO}" font-size="10.5" font-weight="600" fill="var(--rl-ink, #181715)">${escapeText(`128k: ${formatPct(pct128)}`)}</text>`,
    `  <rect x="620" y="34" width="116" height="22" rx="11" fill="var(--rl-surface-alt, #ebe6de)" stroke="var(--rl-border, #d8d1c7)"/>`,
    `  <text x="678" y="48.5" text-anchor="middle" font-family="${SVG_MONO}" font-size="10.5" font-weight="600" fill="var(--rl-ink, #181715)">${escapeText(`200k: ${formatPct(pct200)}`)}</text>`,
    `  <rect x="${barX}" y="${barY}" width="${barW}" height="${barH}" rx="6" fill="var(--rl-surface-alt, #ebe6de)"/>`,
    segSvg.length > 0
      ? `  <g clip-path="url(#${clipId})">${segSvg.join('')}</g>`
      : `  <text x="${barX + barW / 2}" y="${barY + 21}" text-anchor="middle" font-family="${SVG_FONT}" font-size="11.5" fill="var(--rl-muted, #5c574f)">${escapeText(labels.taxEmpty)}</text>`,
    ...refSvg.map((line) => `  ${line}`),
    `  <text x="${barX}" y="133" font-family="${SVG_MONO}" font-size="10" fill="var(--rl-muted, #5c574f)">0</text>`,
    `  <text x="${barX + barW / 2}" y="133" text-anchor="middle" font-family="${SVG_MONO}" font-size="10" fill="var(--rl-muted, #5c574f)">${escapeText(formatCompact(midScale))}</text>`,
    `  <text x="${barX + barW}" y="133" text-anchor="end" font-family="${SVG_MONO}" font-size="10" fill="var(--rl-muted, #5c574f)">${escapeText(showWindowLines ? formatCompact(scaleMax) : labels.taxZoomedSuffix(formatCompact(scaleMax)))}</text>`,
    ...legendItems.map(
      (item) =>
        `  <g>${item.swatch}<text x="${item.x}" y="${item.y}" font-family="${SVG_FONT}" font-size="11" fill="var(--rl-ink, #181715)">${escapeText(item.label)}</text></g>`,
    ),
    `</svg>`,
  ].join('\n');
}

export function renderCollisionsSvg(collisions: CollisionPair[], locale: ReportLocale = 'en'): string {
  const labels = getChartLabels(locale);
  const headingSpacing = locale === 'zh-CN' ? '0.4' : '1.2';
  const badgeSpacing = locale === 'zh-CN' ? '0.3' : '0.6';
  const sorted = [...collisions].sort((a, b) => {
    const scoreDiff = safeNum(b.score, 0) - safeNum(a.score, 0);
    if (scoreDiff !== 0) return scoreDiff;
    const aCmp = cmpCodeUnit(a.skillA, b.skillA);
    if (aCmp !== 0) return aCmp;
    return cmpCodeUnit(a.skillB, b.skillB);
  });

  if (sorted.length === 0) {
    const descId = `rl-c-desc-${shortHash('collisions:empty')}`;
    return [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 760 156" width="760" height="156" role="img" aria-labelledby="${descId}">`,
      `  <title id="${descId}">${escapeText(labels.collisionsZeroTitle)}</title>`,
      `  <rect x="0.5" y="0.5" width="759" height="155" rx="12" fill="var(--rl-surface, #faf8f5)" stroke="var(--rl-border, #e2dcd3)"/>`,
      `  <text x="24" y="26" font-family="${SVG_FONT}" font-size="10" font-weight="700" letter-spacing="${headingSpacing}" fill="var(--rl-muted, #5c574f)">${escapeText(labels.collisionsHeading)}</text>`,
      `  <circle cx="380" cy="62" r="20" fill="#1f7a4c" fill-opacity="0.12" stroke="#1f7a4c" stroke-width="1.5"/>`,
      `  <path d="M371 62.5 L377 68.5 L389.5 55.5" fill="none" stroke="#1f7a4c" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>`,
      `  <text x="380" y="106" text-anchor="middle" font-family="${SVG_FONT}" font-size="15" font-weight="700" fill="var(--rl-ink, #181715)">${escapeText(labels.collisionsZeroTitle)}</text>`,
      `  <text x="380" y="128" text-anchor="middle" font-family="${SVG_FONT}" font-size="11.5" fill="var(--rl-muted, #5c574f)">${escapeText(labels.collisionsZeroSub)}</text>`,
      `</svg>`,
    ].join('\n');
  }

  const top = sorted.slice(0, 10);
  const headerH = 48;
  const rowH = 54;
  const hasMore = sorted.length > top.length;
  const footerH = hasMore ? 30 : 18;
  const totalH = headerH + top.length * rowH + footerH;
  const barW = 712;
  const descId = `rl-c-desc-${shortHash(`collisions:${sorted.length}:${top[0].skillA}:${top[0].skillB}`)}`;

  const rows: string[] = [];
  top.forEach((pair, idx) => {
    const score = clamp(pair.score, 0, 1);
    const pct = Math.round(score * 100);
    const isErr = pair.severity === 'error';
    const accent = isErr ? '#b8292f' : '#b87914';
    const sevLabel = isErr ? labels.sevError : labels.sevWarn;
    const rowY = headerH + idx * rowH;
    const pairLabel = truncateDisplayWidth(`${pair.skillA} ↔ ${pair.skillB}`, 56);
    const sharedList =
      pair.sharedPhrases.length > 0
        ? [...pair.sharedPhrases.slice(0, 3), ...pair.sharedTerms.slice(0, 5)]
        : pair.sharedTerms.slice(0, 6);
    const uniqueShared = Array.from(new Set(sharedList.filter((t) => t.trim().length > 0)));
    const sharedText =
      uniqueShared.length > 0
        ? truncateDisplayWidth(labels.collisionsSharedPrefix(uniqueShared.join(', ')), 76)
        : labels.collisionsSharedFallback;
    const fillW = Math.max(4, Math.round(score * barW * 10) / 10);

    rows.push(
      `<g>`,
      `  <text x="24" y="${rowY + 15}" font-family="${SVG_MONO}" font-size="11.5" font-weight="600" fill="var(--rl-ink, #181715)">${escapeText(pairLabel)}</text>`,
      `  <rect x="628" y="${rowY + 2}" width="52" height="17" rx="8.5" fill="${accent}"/>`,
      `  <text x="654" y="${rowY + 13.5}" text-anchor="middle" font-family="${SVG_FONT}" font-size="9" font-weight="700" letter-spacing="${badgeSpacing}" fill="#ffffff">${escapeText(sevLabel)}</text>`,
      `  <rect x="688" y="${rowY + 2}" width="48" height="17" rx="8.5" fill="var(--rl-surface-alt, #ebe6de)" stroke="var(--rl-border, #d8d1c7)"/>`,
      `  <text x="712" y="${rowY + 13.5}" text-anchor="middle" font-family="${SVG_MONO}" font-size="10" font-weight="700" fill="var(--rl-ink, #181715)">${pct}%</text>`,
      `  <rect x="24" y="${rowY + 24}" width="${barW}" height="8" rx="4" fill="var(--rl-surface-alt, #ebe6de)"/>`,
      `  <rect x="24" y="${rowY + 24}" width="${fillW}" height="8" rx="4" fill="${accent}"/>`,
      `  <text x="24" y="${rowY + 45}" font-family="${SVG_FONT}" font-size="10.5" fill="var(--rl-muted, #5c574f)">${escapeText(sharedText)}</text>`,
      idx < top.length - 1
        ? `  <line x1="24" y1="${rowY + rowH - 1}" x2="736" y2="${rowY + rowH - 1}" stroke="var(--rl-border, #e2dcd3)" stroke-width="0.75" stroke-opacity="0.7"/>`
        : '',
      `</g>`,
    );
  });

  const subtitle = labels.collisionsSubtitle(top.length, sorted.length);

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 760 ${totalH}" width="760" height="${totalH}" role="img" aria-labelledby="${descId}">`,
    `  <title id="${descId}">${escapeText(labels.collisionsTitle(sorted.length))}</title>`,
    `  <rect x="0.5" y="0.5" width="759" height="${totalH - 1}" rx="12" fill="var(--rl-surface, #faf8f5)" stroke="var(--rl-border, #e2dcd3)"/>`,
    `  <text x="24" y="26" font-family="${SVG_FONT}" font-size="10" font-weight="700" letter-spacing="${headingSpacing}" fill="var(--rl-muted, #5c574f)">${escapeText(labels.collisionsHeading)}</text>`,
    `  <text x="736" y="26" text-anchor="end" font-family="${SVG_MONO}" font-size="10.5" fill="var(--rl-muted, #5c574f)">${escapeText(subtitle)}</text>`,
    ...rows.filter(Boolean).map((line) => `  ${line}`),
    hasMore
      ? `  <text x="24" y="${totalH - 10}" font-family="${SVG_FONT}" font-size="10.5" fill="var(--rl-muted, #5c574f)">${escapeText(labels.collisionsMoreFooter(sorted.length))}</text>`
      : '',
    `</svg>`,
  ]
    .filter(Boolean)
    .join('\n');
}
