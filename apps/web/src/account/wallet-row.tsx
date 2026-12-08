// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { useEffect, useRef, useState } from 'react';

interface Wallets {
  script: string;
  key: string;
}

interface StripeLike {
  elements(options: Record<string, unknown>): ElementsLike;
  createPaymentMethod(options: { elements: ElementsLike }): Promise<{ paymentMethod?: { id: string }; error?: { message?: string } }>;
}
interface ElementsLike {
  create(kind: 'expressCheckout', options: Record<string, unknown>): ExpressLike;
  submit(): Promise<{ error?: { message?: string } }>;
}
interface ExpressLike {
  mount(at: HTMLElement): void;
  destroy(): void;
  on(event: 'ready', handler: (event: { availablePaymentMethods?: Record<string, boolean> | null }) => void): void;
  on(event: 'click', handler: (event: { resolve: (options?: Record<string, unknown>) => void }) => void): void;
  on(event: 'confirm', handler: (event: { paymentFailed: (options?: { reason?: string }) => void }) => void): void;
}

const loaded = new Map<string, Promise<void>>();

function load(src: string): Promise<void> {
  const known = loaded.get(src);
  if (known) return known;
  const loading = new Promise<void>((resolve, reject) => {
    const tag = document.createElement('script');
    tag.src = src;
    tag.async = true;
    tag.onload = () => resolve();
    tag.onerror = () => reject(new Error('The wallet script did not load.'));
    document.head.appendChild(tag);
  });
  loaded.set(src, loading);
  return loading;
}

export function WalletRow({
  wallets,
  currency,
  mayOpen,
  onToken,
  onProblem,
}: {
  wallets: Wallets;
  currency: string;
  mayOpen: () => boolean;
  onToken: (token: string) => Promise<void>;
  onProblem: (message: string) => void;
}) {
  const at = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState(false);
  const latest = useRef({ mayOpen, onToken, onProblem });
  latest.current = { mayOpen, onToken, onProblem };

  useEffect(() => {
    let live = true;
    let element: ExpressLike | null = null;
    load(wallets.script)
      .then(() => {
        const make = (window as unknown as { Stripe?: (key: string) => StripeLike }).Stripe;
        if (!live || !make || !at.current) return;
        const stripe = make(wallets.key);
        const elements = stripe.elements({ mode: 'setup', currency: currency.toLowerCase(), paymentMethodCreation: 'manual' });
        element = elements.create('expressCheckout', {
          paymentMethods: { applePay: 'auto', googlePay: 'auto', link: 'never', amazonPay: 'never', paypal: 'never', klarna: 'never' },
          buttonHeight: 44,
        });
        element.on('ready', (event) => {
          if (live) setShown(Object.values(event.availablePaymentMethods ?? {}).some(Boolean));
        });
        element.on('click', (event) => {
          if (latest.current.mayOpen()) event.resolve();
        });
        element.on('confirm', (event) => {
          void (async () => {
            const submitted = await elements.submit();
            if (submitted.error) {
              event.paymentFailed({ reason: 'fail' });
              latest.current.onProblem(submitted.error.message ?? '');
              return;
            }
            const made = await stripe.createPaymentMethod({ elements });
            if (!made.paymentMethod) {
              event.paymentFailed({ reason: 'fail' });
              latest.current.onProblem(made.error?.message ?? '');
              return;
            }
            await latest.current.onToken(made.paymentMethod.id);
          })();
        });
        element.mount(at.current);
      })
      .catch(() => undefined);
    return () => {
      live = false;
      element?.destroy();
    };
  }, [wallets.script, wallets.key, currency]);

  return <div ref={at} className={shown ? 'min-h-11' : 'hidden'} data-testid="sign-up-wallets" data-shown={shown ? '' : undefined} />;
}
