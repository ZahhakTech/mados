// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createRoute, lazyRouteComponent } from '@tanstack/react-router';
import { subAccountRoute } from '../routes/base.tsx';
import { validateCommunitySearch } from './search.ts';

const screens = () => import('./screens.ts');

const parent = () => subAccountRoute;

const memberships = createRoute({ getParentRoute: parent, path: 'memberships', component: lazyRouteComponent(screens, 'MembershipsScreen') });
const part = createRoute({ getParentRoute: parent, path: 'memberships/$part', component: lazyRouteComponent(screens, 'MembershipsScreen') });
const course = createRoute({ getParentRoute: parent, path: 'memberships/courses/$courseId', component: lazyRouteComponent(screens, 'CourseScreen') });
const lesson = createRoute({ getParentRoute: parent, path: 'memberships/courses/$courseId/lessons/$lessonId', component: lazyRouteComponent(screens, 'LessonScreen') });

const offer = createRoute({ getParentRoute: parent, path: 'memberships/offers/$offerId', component: lazyRouteComponent(screens, 'OfferScreen') });
const member = createRoute({ getParentRoute: parent, path: 'memberships/members/$contactId', component: lazyRouteComponent(screens, 'MemberScreen') });
const viewAs = createRoute({ getParentRoute: parent, path: 'memberships/members/$contactId/view', component: lazyRouteComponent(screens, 'ViewAsScreen') });

const community = createRoute({ getParentRoute: parent, path: 'memberships/communities/$communityId', validateSearch: validateCommunitySearch, component: lazyRouteComponent(screens, 'CommunityScreen') });

const live = createRoute({ getParentRoute: parent, path: 'memberships/live/$sessionId', component: lazyRouteComponent(screens, 'LiveHostScreen') });

export const routes = [memberships, part, course, lesson, offer, member, viewAs, community, live] as const;
export const rootRoutes = [] as const;
