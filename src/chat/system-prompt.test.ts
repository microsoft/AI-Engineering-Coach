/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildSystemPrompt } from './system-prompt';

vi.mock('vscode', () => ({}));

describe('buildSystemPrompt', () => {
  const savedTz = process.env.TZ;

  afterEach(() => {
    vi.useRealTimers();
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
  });

  it.each([
    ['America/Los_Angeles', '2026-03-11T03:00:00Z', '2026-03-10'],
    ['Asia/Tokyo', '2026-03-10T20:00:00Z', '2026-03-11'],
  ])('gives the local date as today in %s, matching how the tools filter by day', (zone, instant, local) => {
    process.env.TZ = zone;
    vi.useFakeTimers();
    vi.setSystemTime(new Date(instant));

    expect(buildSystemPrompt()).toContain(`Today's date is ${local}.`);
  });
});
