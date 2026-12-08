// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createRoute, lazyRouteComponent } from '@tanstack/react-router';
import { subAccountRoute } from '../routes/base.tsx';
import { validateObjectsSearch, validateOpportunitiesSearch, validatePipelinesSearch, validateTasksSearch } from './search.ts';

const screens = () => import('./screens.ts');

const parent = () => subAccountRoute;

const contacts = createRoute({ getParentRoute: parent, path: 'contacts', component: lazyRouteComponent(screens, 'ContactsScreen') });
const contact = createRoute({ getParentRoute: parent, path: 'contacts/$recordId', component: lazyRouteComponent(screens, 'ContactScreen') });
const contactDuplicates = createRoute({ getParentRoute: parent, path: 'contacts/duplicates', component: lazyRouteComponent(screens, 'ContactDuplicatesScreen') });
const contactsBulk = createRoute({ getParentRoute: parent, path: 'contacts/bulk-actions', component: lazyRouteComponent(screens, 'BulkHistoryScreen') });
const contactsTrash = createRoute({ getParentRoute: parent, path: 'contacts/trash', component: lazyRouteComponent(screens, 'ContactsTrashScreen') });

const companies = createRoute({ getParentRoute: parent, path: 'companies', component: lazyRouteComponent(screens, 'CompaniesScreen') });
const company = createRoute({ getParentRoute: parent, path: 'companies/$recordId', component: lazyRouteComponent(screens, 'CompanyScreen') });
const companyDuplicates = createRoute({ getParentRoute: parent, path: 'companies/duplicates', component: lazyRouteComponent(screens, 'CompanyDuplicatesScreen') });

const opportunities = createRoute({ getParentRoute: parent, path: 'opportunities', validateSearch: validateOpportunitiesSearch, component: lazyRouteComponent(screens, 'OpportunitiesScreen') });
const opportunitiesBulk = createRoute({ getParentRoute: parent, path: 'opportunities/bulk-actions', component: lazyRouteComponent(screens, 'OpportunitiesBulkHistoryScreen') });
const opportunitiesTrash = createRoute({ getParentRoute: parent, path: 'opportunities/trash', component: lazyRouteComponent(screens, 'OpportunitiesTrashScreen') });
const opportunityPipelines = createRoute({ getParentRoute: parent, path: 'opportunities/pipelines', validateSearch: validatePipelinesSearch, component: lazyRouteComponent(screens, 'PipelinesScreen') });
const opportunity = createRoute({ getParentRoute: parent, path: 'opportunities/$recordId', component: lazyRouteComponent(screens, 'OpportunityScreen') });

const tasks = createRoute({ getParentRoute: parent, path: 'tasks', validateSearch: validateTasksSearch, component: lazyRouteComponent(screens, 'TasksScreen') });
const task = createRoute({ getParentRoute: parent, path: 'tasks/$recordId', component: lazyRouteComponent(screens, 'TaskScreen') });
const project = createRoute({ getParentRoute: parent, path: 'tasks/projects/$recordId', component: lazyRouteComponent(screens, 'ProjectScreen') });

const objects = createRoute({ getParentRoute: parent, path: 'objects', validateSearch: validateObjectsSearch, component: lazyRouteComponent(screens, 'ObjectsScreen') });
const objectRecord = createRoute({ getParentRoute: parent, path: 'objects/$recordId', component: lazyRouteComponent(screens, 'ObjectRecordScreen') });

export const routes = [contacts, contact, contactDuplicates, contactsBulk, contactsTrash, companies, company, companyDuplicates, opportunities, opportunitiesBulk, opportunitiesTrash, opportunityPipelines, opportunity, tasks, task, project, objects, objectRecord] as const;
export const rootRoutes = [] as const;
