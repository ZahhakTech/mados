// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export interface PickedMedia {
  id: string;
  name: string;
  contentType: string;
  url: string;
  sizeBytes: number;
}

export interface MediaPickerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (files: PickedMedia[]) => void;
  accept?: string;
  multiple?: boolean;
}
