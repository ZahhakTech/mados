// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Camera, Globe, Mail, MessageCircle, MessageSquare, MessageSquareText, MessagesSquare, Phone, Send, Video, type LucideIcon } from 'lucide-react';

const ICONS: Readonly<Record<string, LucideIcon>> = {
  sms: MessageSquare,
  mms: MessageSquare,
  email: Mail,
  whatsapp: MessageCircle,
  facebook: MessagesSquare,
  instagram: Camera,
  telegram: Send,
  tiktok: Video,
  'live-chat': MessageSquareText,
  call: Phone,
};

export function channelIcon(channel: string): LucideIcon {
  return ICONS[channel] ?? Globe;
}
