// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export const icsTime = (iso: string) => new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

export const icsText = (value: string) => value.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');

function folded(line: string): string {
  const pieces = [line.slice(0, 75)];
  for (let at = 75; at < line.length; at += 74) pieces.push(line.slice(at, at + 74));
  return pieces.join('\r\n ');
}

export interface BookedEvent {
  uid: string;
  start: string;
  end: string;
  title: string;
  business: string;
  place: string | null;
  now: string;
}

export function bookingIcs(e: BookedEvent): string {
  const summary = e.business && e.title ? `${e.title} (${e.business})` : e.title || e.business;
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//booking//EN',
    'BEGIN:VEVENT',
    `UID:${icsText(e.uid)}`,
    `DTSTAMP:${icsTime(e.now)}`,
    `DTSTART:${icsTime(e.start)}`,
    `DTEND:${icsTime(e.end)}`,
    `SUMMARY:${icsText(summary)}`,
    ...(e.business ? [`DESCRIPTION:${icsText(e.business)}`] : []),
    ...(e.place ? [`LOCATION:${icsText(e.place)}`] : []),
    'END:VEVENT',
    'END:VCALENDAR',
  ]
    .map(folded)
    .join('\r\n');
}

export function googleCalendarLink(e: BookedEvent): string {
  const summary = e.business && e.title ? `${e.title} (${e.business})` : e.title || e.business;
  const query = new URLSearchParams({ action: 'TEMPLATE', text: summary, dates: `${icsTime(e.start)}/${icsTime(e.end)}`, ...(e.business ? { details: e.business } : {}), ...(e.place ? { location: e.place } : {}) });
  return `https://calendar.google.com/calendar/render?${query.toString()}`;
}
