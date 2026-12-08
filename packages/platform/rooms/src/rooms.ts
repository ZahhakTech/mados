// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export interface LiveRooms {
  createRoom(name: string, metadata?: Record<string, string>): Promise<{ room: string }>;
  token(room: string, identity: string, access?: 'full' | 'watch'): Promise<string>;
  recording(room: string, on: boolean): Promise<void>;
  close(room: string): Promise<void>;
  recordingFile?(room: string): Promise<Buffer | null>;
}
