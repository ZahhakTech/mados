// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { useNavigate, useParams } from '@tanstack/react-router';
import { useEffect } from 'react';

export function EstimateDialog({ open, onClose }: { open: boolean; onClose: () => void; onMade: () => void }) {
  const navigate = useNavigate();
  const { subAccountId } = useParams({ strict: false });
  useEffect(() => {
    if (!open || !subAccountId) return;
    onClose();
    void navigate({ to: '/s/$subAccountId/payments/estimates/$estimateId', params: { subAccountId, estimateId: 'new' } });
  }, [open, subAccountId, onClose, navigate]);
  return null;
}
