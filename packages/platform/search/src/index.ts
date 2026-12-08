// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export { RELAY, registerSearchSource, startSearchFeed, type Keyset, type SearchFeed, type SearchFeedOptions, type SearchSource } from './feed.ts';
export { INDEXES, MeiliError, deleteDocuments, indexUid, meili, quoted, searchIndex, searchIndexFromEnv, waitTask, type IndexName, type IndexQuery, type SearchIndexOptions } from './meili.ts';
