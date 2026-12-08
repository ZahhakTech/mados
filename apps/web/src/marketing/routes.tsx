// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createRoute, lazyRouteComponent } from '@tanstack/react-router';
import { rootRoute, subAccountRoute } from '../routes/base.tsx';
import { validateReputationSearch } from '../reputation/search.ts';
import { validateMarketingSearch, validatePostSearch, validateReviewPageSearch } from './search.ts';
import { validateAdEditorSearch, validateAdsSearch } from './ads/search.ts';

const screens = () => import('./screens.ts');

const parent = () => subAccountRoute;

const marketing = createRoute({ getParentRoute: parent, path: 'marketing', validateSearch: validateMarketingSearch, component: lazyRouteComponent(screens, 'MarketingScreen') });
const post = createRoute({ getParentRoute: parent, path: 'marketing/posts/$postId', validateSearch: validatePostSearch, component: lazyRouteComponent(screens, 'PostScreen') });
const email = createRoute({ getParentRoute: parent, path: 'marketing/emails/$campaignId', component: lazyRouteComponent(screens, 'EmailCampaignScreen') });

const reputation = createRoute({ getParentRoute: parent, path: 'reputation', component: lazyRouteComponent(screens, 'ReputationScreen') });
const reputationOverview = createRoute({ getParentRoute: () => reputation, path: '/', component: lazyRouteComponent(screens, 'ReputationTabScreen') });
const reputationTab = createRoute({ getParentRoute: () => reputation, path: '$tab', validateSearch: validateReputationSearch, component: lazyRouteComponent(screens, 'ReputationTabScreen') });
const videoCollector = createRoute({ getParentRoute: parent, path: 'reputation/video-testimonials/collectors/$collectorId', staticData: { focus: true }, component: lazyRouteComponent(screens, 'VideoCollectorScreen') });

const adManager = createRoute({ getParentRoute: parent, path: 'marketing/ads', validateSearch: validateAdsSearch, component: lazyRouteComponent(screens, 'AdManagerScreen') });
const adEditor = createRoute({ getParentRoute: parent, path: 'marketing/ad-campaigns/$adCampaignId', validateSearch: validateAdEditorSearch, staticData: { focus: true }, component: lazyRouteComponent(screens, 'AdEditorScreen') });

const ad = createRoute({ getParentRoute: parent, path: 'marketing/ads/$adId', component: lazyRouteComponent(screens, 'AdScreen') });

const affiliateProgram = createRoute({ getParentRoute: parent, path: 'marketing/affiliates/programs/$programId', component: lazyRouteComponent(screens, 'AffiliateProgramScreen') });

const prospect = createRoute({ getParentRoute: parent, path: 'marketing/prospects/$prospectId', component: lazyRouteComponent(screens, 'ProspectScreen') });

const rssEmail = createRoute({ getParentRoute: parent, path: 'marketing/emails/rss/$rssId', component: lazyRouteComponent(screens, 'RssEmailScreen') });

export const routes = [marketing, post, email, rssEmail, adManager, adEditor, ad, affiliateProgram, prospect, reputation.addChildren([reputationOverview, reputationTab]), videoCollector] as const;
const campaignReview = createRoute({ getParentRoute: () => rootRoute, path: '/campaign-review/$token', component: lazyRouteComponent(screens, 'CampaignReviewScreen') });
const reviewPage = createRoute({ getParentRoute: () => rootRoute, path: '/reviews/$slug', validateSearch: validateReviewPageSearch, component: lazyRouteComponent(screens, 'ReviewPageScreen') });
const reviewWidget = createRoute({ getParentRoute: () => rootRoute, path: '/review-widget/$slug', component: lazyRouteComponent(screens, 'ReviewWidgetScreen') });
const testimonial = createRoute({ getParentRoute: () => rootRoute, path: '/testimonial/$token', component: lazyRouteComponent(screens, 'TestimonialScreen') });
const collector = createRoute({ getParentRoute: () => rootRoute, path: '/video/$slug', component: lazyRouteComponent(screens, 'CollectorPageScreen') });
const socialInvite = createRoute({ getParentRoute: () => rootRoute, path: '/social-invite/$token', component: lazyRouteComponent(screens, 'SocialInviteScreen') });

export const rootRoutes = [campaignReview, reviewPage, reviewWidget, testimonial, collector, socialInvite] as const;
