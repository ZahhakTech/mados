// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

const ROBOTS_FIELDS = ['user-agent', 'allow', 'disallow', 'sitemap', 'crawl-delay', 'host', 'clean-param', 'request-rate', 'visit-time'];

export const MAX_ROBOTS = 50_000;
export const MAX_LLMS = 100_000;

export function robotsProblems(text: string): string[] {
  const problems: string[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.replace(/#.*$/, '').trim();
    if (line === '') return;
    const shown = raw.trim().length > 80 ? `${raw.trim().slice(0, 77)}...` : raw.trim();
    const match = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    const field = match?.[1]?.toLowerCase() ?? '';
    const value = match?.[2]?.trim() ?? '';
    if (!match || !ROBOTS_FIELDS.includes(field)) {
      problems.push(`Line ${i + 1}, "${shown}", is not a robots rule: write a field (User-agent, Allow, Disallow, Sitemap or Crawl-delay), a colon and its value, or a comment starting with #.`);
      return;
    }
    if ((field === 'allow' || field === 'disallow') && value !== '' && !/^[/*$]/.test(value)) problems.push(`Line ${i + 1}, "${shown}": ${match[1]} takes an address on the site starting with /, such as /private.`);
    if (field === 'user-agent' && value === '') problems.push(`Line ${i + 1}, "${shown}": User-agent names a crawler, or * for every crawler.`);
    if (field === 'sitemap' && !/^https?:\/\/\S+$/i.test(value)) problems.push(`Line ${i + 1}, "${shown}": Sitemap takes a full address, such as https://www.example.com/sitemap.xml.`);
    if (field === 'crawl-delay' && !/^\d+(\.\d+)?$/.test(value)) problems.push(`Line ${i + 1}, "${shown}": Crawl-delay takes a number of seconds.`);
  });
  return problems;
}

export function defaultRobots(sitemapUrl: string | null): string {
  return `User-agent: *\nAllow: /\n${sitemapUrl === null ? '' : `\nSitemap: ${sitemapUrl}\n`}`;
}

export const AI_CRAWLERS = [
  'GPTBot',
  'OAI-SearchBot',
  'ChatGPT-User',
  'ClaudeBot',
  'Claude-SearchBot',
  'Claude-User',
  'anthropic-ai',
  'Google-Extended',
  'Applebot-Extended',
  'PerplexityBot',
  'Perplexity-User',
  'CCBot',
  'Bytespider',
  'meta-externalagent',
  'Amazonbot',
  'cohere-ai',
  'DuckAssistBot',
  'MistralAI-User',
] as const;

export function servedRobots(written: string | undefined, sitemapUrl: string | null, aiCrawlers: 'allow' | 'block' | undefined): string {
  const rules = written ?? defaultRobots(sitemapUrl);
  if (aiCrawlers !== 'block') return rules;
  return `${rules.replace(/\s*$/, '\n')}\n# AI crawlers turned away by the site's AI crawler setting\n${AI_CRAWLERS.map((name) => `User-agent: ${name}`).join('\n')}\nDisallow: /\n`;
}

export interface LlmsPage {
  title: string;
  path: string;
  noindex: boolean;
}

export function defaultLlms(name: string, description: string | undefined, pages: readonly LlmsPage[], origin: string): string {
  const lines = [`# ${name}`, ''];
  if (description) lines.push(`> ${description.replace(/\s+/g, ' ').trim()}`, '');
  const listed = pages.filter((p) => !p.noindex);
  if (listed.length > 0) {
    lines.push('## Pages', '');
    for (const p of listed) lines.push(`- [${p.title.replace(/[[\]]/g, '')}](${origin}${p.path})`);
    lines.push('');
  }
  return lines.join('\n');
}
