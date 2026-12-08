// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createRoute, lazyRouteComponent } from '@tanstack/react-router';
import { rootRoute, subAccountRoute } from '../routes/base.tsx';
import { validateCalendarSettingsSearch } from './calendars/settings-search.ts';
import { validateAppointmentListSearch, validateAppointmentSearch, validateWorkflowSearch, validateWorkflowsSearch } from './search.ts';

const screens = () => import('./screens.ts');

const parent = () => subAccountRoute;

const workflows = createRoute({ getParentRoute: parent, path: 'automation', validateSearch: validateWorkflowsSearch, component: lazyRouteComponent(screens, 'WorkflowsScreen') });
const workflowsOverview = createRoute({ getParentRoute: parent, path: 'automation/overview', component: lazyRouteComponent(screens, 'WorkflowsOverviewScreen') });
const workflowsSettings = createRoute({ getParentRoute: parent, path: 'automation/settings', component: lazyRouteComponent(screens, 'WorkflowsSettingsScreen') });
const workflow = createRoute({ getParentRoute: parent, path: 'automation/workflows/$workflowId', validateSearch: validateWorkflowSearch, component: lazyRouteComponent(screens, 'WorkflowScreen') });

const calendars = createRoute({ getParentRoute: parent, path: 'calendars', component: lazyRouteComponent(screens, 'CalendarsScreen') });
const calendarsList = createRoute({ getParentRoute: parent, path: 'calendars/list', validateSearch: validateAppointmentListSearch, component: lazyRouteComponent(screens, 'AppointmentListScreen') });
const appointment = createRoute({ getParentRoute: parent, path: 'calendars/appointments/$bookingId', validateSearch: validateAppointmentSearch, component: lazyRouteComponent(screens, 'AppointmentScreen') });
const calendarsSettings = createRoute({ getParentRoute: parent, path: 'calendars/settings', validateSearch: validateCalendarSettingsSearch, component: lazyRouteComponent(screens, 'CalendarSettingsScreen') });
const calendarEditor = createRoute({ getParentRoute: parent, path: 'calendars/settings/$calendarId', component: lazyRouteComponent(screens, 'CalendarEditorScreen') });

const bookingPage = createRoute({ getParentRoute: () => rootRoute, path: '/book/$slug', component: lazyRouteComponent(screens, 'BookingPageScreen') });

const bookingDetails = createRoute({ getParentRoute: () => rootRoute, path: '/book/details/$id/$token', component: lazyRouteComponent(screens, 'BookingDetailsScreen') });

const bookingManage = createRoute({ getParentRoute: () => rootRoute, path: '/book/manage/$id/$token', component: lazyRouteComponent(screens, 'BookingManageScreen') });

export const routes = [workflows, workflowsOverview, workflowsSettings, workflow, calendars, calendarsList, appointment, calendarsSettings, calendarEditor] as const;
export const rootRoutes = [bookingDetails, bookingManage, bookingPage] as const;
