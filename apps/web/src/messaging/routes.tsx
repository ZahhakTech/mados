// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createRoute, lazyRouteComponent } from '@tanstack/react-router';
import { rootRoute, subAccountRoute } from '../routes/base.tsx';

const screens = () => import('./screens.ts');

const parent = () => subAccountRoute;

const validateInboxSearch = (search: Record<string, unknown>): { to?: string } => (typeof search['to'] === 'string' && search['to'] !== '' ? { to: search['to'] } : {});
const conversations = createRoute({ getParentRoute: parent, path: 'conversations', validateSearch: validateInboxSearch, component: lazyRouteComponent(screens, 'ConversationsScreen') });
const conversation = createRoute({ getParentRoute: parent, path: 'conversations/$conversationId', component: lazyRouteComponent(screens, 'ConversationScreen') });

const calls = createRoute({ getParentRoute: parent, path: 'conversations/calls', component: lazyRouteComponent(screens, 'CallsScreen') });
const snippets = createRoute({ getParentRoute: parent, path: 'conversations/snippets', component: lazyRouteComponent(screens, 'SnippetsScreen') });
const manualActions = createRoute({ getParentRoute: parent, path: 'conversations/manual-actions', component: lazyRouteComponent(screens, 'ManualActionsScreen') });
const validateChatSearch = (search: Record<string, unknown>): { chat?: string } => (typeof search['chat'] === 'string' && search['chat'] !== '' ? { chat: search['chat'] } : {});
const internalChat = createRoute({ getParentRoute: parent, path: 'conversations/internal-chat', validateSearch: validateChatSearch, component: lazyRouteComponent(screens, 'InternalChatScreen') });
const analytics = createRoute({ getParentRoute: parent, path: 'conversations/analytics', component: lazyRouteComponent(screens, 'AnalyticsScreen') });
const triggerLinks = createRoute({ getParentRoute: parent, path: 'conversations/trigger-links', component: lazyRouteComponent(screens, 'TriggerLinksScreen') });

const tickets = createRoute({ getParentRoute: parent, path: 'conversations/tickets', component: lazyRouteComponent(screens, 'TicketsScreen') });
const ticket = createRoute({ getParentRoute: parent, path: 'conversations/tickets/$ticketId', component: lazyRouteComponent(screens, 'TicketScreen') });
const articles = createRoute({ getParentRoute: parent, path: 'conversations/articles', component: lazyRouteComponent(screens, 'ArticlesScreen') });
const article = createRoute({ getParentRoute: parent, path: 'conversations/articles/$articleId', component: lazyRouteComponent(screens, 'ArticleScreen') });

const validateCentreSearch = (search: Record<string, unknown>): { q?: string } => {
  const q = search['q'];
  const words = typeof q === 'string' ? q : typeof q === 'number' || typeof q === 'boolean' ? String(q) : '';
  return words.trim() === '' ? {} : { q: words };
};
const helpCentre = createRoute({ getParentRoute: () => rootRoute, path: '/help/$slug', validateSearch: validateCentreSearch, component: lazyRouteComponent(screens, 'HelpCentreScreen') });
const helpArticle = createRoute({ getParentRoute: () => rootRoute, path: '/help/$slug/$article', component: lazyRouteComponent(screens, 'HelpArticleScreen') });

export const routes = [conversations, conversation, calls, manualActions, internalChat, snippets, triggerLinks, analytics, tickets, ticket, articles, article] as const;
export const rootRoutes = [helpCentre, helpArticle] as const;
