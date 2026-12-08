// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createRoute, lazyRouteComponent } from '@tanstack/react-router';
import { Award, BookOpen, CalendarClock, CalendarDays, FolderOpen, House, Receipt, ShoppingBag, UserRound, UsersRound, type LucideIcon } from 'lucide-react';
import type { MessageKey } from '../i18n/translator.ts';
import { memberRoute } from '../routes/base.tsx';

const screens = () => import('./member-screens.ts');

export interface MemberNavItem {
  id: string;
  path: string;
  label: MessageKey;
  icon: LucideIcon;
  part: string | null;
}

export const memberNav: readonly MemberNavItem[] = [
  { id: 'home', path: '', label: 'member.home', icon: House, part: null },
  { id: 'courses', path: 'courses', label: 'portal.portalPart.courses', icon: BookOpen, part: 'courses' },
  { id: 'communities', path: 'communities', label: 'portal.portalPart.communities', icon: UsersRound, part: 'communities' },
  { id: 'events', path: 'events', label: 'portal.portalPart.events', icon: CalendarDays, part: 'events' },
  { id: 'bookings', path: 'bookings', label: 'portal.m.book.title', icon: CalendarClock, part: 'bookings' },
  { id: 'catalogue', path: 'catalogue', label: 'portal.m.shop.title', icon: ShoppingBag, part: 'catalogue' },
  { id: 'billing', path: 'billing', label: 'portal.m.billing', icon: Receipt, part: 'invoices' },
  { id: 'files', path: 'files', label: 'portal.portalPart.files', icon: FolderOpen, part: 'files' },
  { id: 'certificates', path: 'certificates', label: 'portal.part.certificates', icon: Award, part: 'courses' },
  { id: 'profile', path: 'profile', label: 'portal.m.profile', icon: UserRound, part: null },
];

const parent = () => memberRoute;
const home = createRoute({ getParentRoute: parent, path: '/', component: lazyRouteComponent(screens, 'MemberHomeScreen') });
const courses = createRoute({ getParentRoute: parent, path: 'courses', component: lazyRouteComponent(screens, 'MemberCoursesScreen') });
const course = createRoute({ getParentRoute: parent, path: 'courses/$courseId', component: lazyRouteComponent(screens, 'MemberCourseScreen') });
const lesson = createRoute({ getParentRoute: parent, path: 'courses/$courseId/lessons/$lessonId', component: lazyRouteComponent(screens, 'MemberLessonScreen') });
const certificates = createRoute({ getParentRoute: parent, path: 'certificates', component: lazyRouteComponent(screens, 'MemberCertificatesScreen') });
const events = createRoute({ getParentRoute: parent, path: 'events', component: lazyRouteComponent(screens, 'MemberEventsScreen') });
const billing = createRoute({ getParentRoute: parent, path: 'billing', component: lazyRouteComponent(screens, 'MemberBillingScreen') });
const files = createRoute({ getParentRoute: parent, path: 'files', component: lazyRouteComponent(screens, 'MemberFilesScreen') });
const profile = createRoute({ getParentRoute: parent, path: 'profile', component: lazyRouteComponent(screens, 'MemberProfileScreen') });
const communities = createRoute({ getParentRoute: parent, path: 'communities', component: lazyRouteComponent(screens, 'MemberCommunitiesScreen') });
const group = createRoute({ getParentRoute: parent, path: 'communities/$groupId', component: lazyRouteComponent(screens, 'MemberGroupScreen') });
const leaderboard = createRoute({ getParentRoute: parent, path: 'communities/$groupId/leaderboard', component: lazyRouteComponent(screens, 'MemberLeaderboardScreen') });
const bookings = createRoute({ getParentRoute: parent, path: 'bookings', component: lazyRouteComponent(screens, 'MemberBookingsScreen') });
const catalogue = createRoute({ getParentRoute: parent, path: 'catalogue', component: lazyRouteComponent(screens, 'MemberCatalogueScreen') });
const memberPage = createRoute({ getParentRoute: parent, path: 'pages/$pageId', component: lazyRouteComponent(screens, 'MemberPageScreen') });
const live = createRoute({ getParentRoute: parent, path: 'live/$sessionId', component: lazyRouteComponent(screens, 'MemberLiveScreen') });
const messages = createRoute({ getParentRoute: parent, path: 'messages', component: lazyRouteComponent(screens, 'MemberMessagesScreen') });
const thread = createRoute({ getParentRoute: parent, path: 'messages/$contactId', component: lazyRouteComponent(screens, 'MemberThreadScreen') });
const join = createRoute({ getParentRoute: parent, path: 'join', component: () => null });
const reset = createRoute({ getParentRoute: parent, path: 'reset', component: () => null });

export const memberRoutes = [home, courses, course, lesson, certificates, communities, group, leaderboard, live, memberPage, messages, thread, events, bookings, catalogue, billing, files, profile, join, reset] as const;
