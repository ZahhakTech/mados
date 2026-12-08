// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import * as React from 'react';
import * as ReactDOM from 'react-dom';
import * as jsx from 'react/jsx-runtime';
import { ComponentFailure, renderSite } from './render.ts';

(globalThis as unknown as { __site: unknown }).__site = { React, ReactDOM, jsx, renderSite, ComponentFailure };
