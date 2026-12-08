// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createRoute, lazyRouteComponent } from '@tanstack/react-router';
import { rootRoute, subAccountRoute } from '../routes/base.tsx';
import { validateDocumentSearch, validatePaymentsSearch, validateReportingSearch, validateReviewFormSearch } from './search.ts';

const screens = () => import('./screens.ts');
const reportingScreens = () => import('./reporting/reporting-page.tsx');

const parent = () => subAccountRoute;

const payments = createRoute({ getParentRoute: parent, path: 'payments', validateSearch: validatePaymentsSearch, component: lazyRouteComponent(screens, 'PaymentsScreen') });
const invoice = createRoute({ getParentRoute: parent, path: 'payments/invoices/$invoiceId', validateSearch: validateDocumentSearch, component: lazyRouteComponent(screens, 'InvoiceScreen') });
const product = createRoute({ getParentRoute: parent, path: 'payments/products/$productId', component: lazyRouteComponent(screens, 'ProductScreen') });
const estimate = createRoute({ getParentRoute: parent, path: 'payments/estimates/$estimateId', validateSearch: validateDocumentSearch, component: lazyRouteComponent(screens, 'EstimateScreen') });
const documentTemplate = createRoute({ getParentRoute: parent, path: 'payments/documents/templates/$templateId', component: lazyRouteComponent(screens, 'DocumentEditorScreen') });

const emailTemplates = createRoute({ getParentRoute: parent, path: 'email-templates', component: lazyRouteComponent(screens, 'EmailTemplatesScreen') });
const emailTemplate = createRoute({ getParentRoute: parent, path: 'email-templates/$templateId', staticData: { focus: true }, component: lazyRouteComponent(screens, 'TemplateEditorScreen') });

const reporting = createRoute({ getParentRoute: parent, path: 'reporting', validateSearch: validateReportingSearch, component: lazyRouteComponent(reportingScreens, 'ReportingScreen') });

const media = createRoute({ getParentRoute: parent, path: 'media', component: lazyRouteComponent(screens, 'MediaScreen') });

const planCheckout = createRoute({ getParentRoute: () => rootRoute, path: '/plans/$planId', component: lazyRouteComponent(screens, 'PlanCheckoutScreen') });

const cardSave = createRoute({ getParentRoute: () => rootRoute, path: '/cards/$token', component: lazyRouteComponent(screens, 'CardSaveScreen') });

const checkoutPay = createRoute({ getParentRoute: () => rootRoute, path: '/checkouts/$checkoutId', component: lazyRouteComponent(screens, 'CheckoutPayScreen') });

const paymentLink = createRoute({ getParentRoute: () => rootRoute, path: '/links/$token', component: lazyRouteComponent(screens, 'PaymentLinkScreen') });

const invoicePay = createRoute({ getParentRoute: () => rootRoute, path: '/invoices/$token', component: lazyRouteComponent(screens, 'InvoicePayScreen') });

const estimatePage = createRoute({ getParentRoute: () => rootRoute, path: '/estimates/$token', component: lazyRouteComponent(screens, 'EstimatePageScreen') });

const documentSign = createRoute({ getParentRoute: () => rootRoute, path: '/documents/$token', component: lazyRouteComponent(screens, 'DocumentSignScreen') });

const purchaseReview = createRoute({ getParentRoute: () => rootRoute, path: '/purchase-review/$token', component: lazyRouteComponent(screens, 'PurchaseReviewScreen') });

const productReview = createRoute({ getParentRoute: () => rootRoute, path: '/product-review/$productId', validateSearch: validateReviewFormSearch, component: lazyRouteComponent(screens, 'ProductReviewScreen') });

export const routes = [payments, invoice, documentTemplate, media, emailTemplates, emailTemplate, reporting, product, estimate] as const;
export const rootRoutes = [planCheckout, cardSave, checkoutPay, paymentLink, invoicePay, estimatePage, documentSign, purchaseReview, productReview] as const;
