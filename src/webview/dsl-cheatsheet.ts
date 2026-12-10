/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Shared DSL cheat-sheet text used in system prompts for rule generation
 * and inline-editing LLM assistance. Keep this the single source of truth
 * so the two call sites cannot drift.
 */

export const DSL_CHEATSHEET = `## Rule Structure
\`\`\`markdown
---
id: rule-id
name: Human-Readable Name
group: prompt-quality | session-hygiene | code-review | tool-mastery | context-management
severity: low | medium | high
scope: requests | sessions | both
version: 1
tags: [tag1, tag2]
thresholds:
  key: number
---

# Description
What this rule detects.

# When Triggered
{{count}} ... out of {{total}} ({{pct}}). Use {{extra.keyName}} for reduce values and {{thresholds.key}} for thresholds.
Non-integer numbers print with one decimal.

# How to Improve
Actionable advice.

# Examples
"{{message}}..."

# Detection Logic
\\\`\\\`\\\`detect
scan: requests | sessions
match: <boolean expression per row>
aggregate: count | ratio
<reduceKey>: <expression over matched/all/allReqs/allSessions>
emitCount: <number expression for displayed count>
emitTotal: <number expression for displayed total>
check: <boolean trigger condition>
examples: <template per matched row>
severity: <boolean expression for dynamic severity upgrade>
\\\`\\\`\\\`
\`\`\`

## Available Row Fields (requests)
messageText, messageLength, timestamp, totalElapsed, modelId, agentMode, agentName,
slashCommand, referencedFiles (array), customInstructions (array), skillsUsed (array),
toolsUsed (array), toolConfirmations (array), aiCode (array of {language, loc}),
userCode (array), cancelled (boolean), sessionId, workspaceName,
harness (the request's session harness, e.g. "Local Agent" for VS Code),
humanTurn (boolean: false when an agent, autopilot, the harness or a parent agent sent the turn;
use humanTurn == true for time-of-day and weekday rules, and count the denominator with
countWhere(all, "humanTurn", "==", true) as emitTotal)

## Available Row Fields (sessions)
sessionId, workspaceName, requestCount, requests (array), harness, startTime, endTime,
creationDate, lastMessageDate

## DSL Functions
- hasProfanity(text) - true if text contains profanity
- hasConstraint(text) - true if text has constraint keywords
- matches(text, pattern) - regex match; pattern can be an array (true if any pattern matches)
- matchesAny(text, patterns) - true if text matches any pattern in the array
- anyMatch(strings, pattern) - 1 if any string matches the pattern (or any pattern of an array)
- capsWordRatio(text, minWords) - ratio of ALL-CAPS words
- isSpecDriven(requests) - true if session starts with specs
- isStructured(request) - true if request has bullet points/structure
- hasPlanUsage(requests) - 1 if any request uses plan mode
- countWhere(arr, field, op, value) - count items matching condition
- someWhere(arr, field, value) - true if any item matches
- avgField(arr, field) - average of numeric field
- sumField(arr, field) - sum of numeric field
- flatCount(arr, field) - sum of sub-array lengths
- flatUnique(arr, field) - count of distinct values across sub-arrays
- reasoningEffortStats(reqs[, level]) - premium reasoning-effort usage ratio
- instructionBloatStats(sessions[, maxBytes]) - custom-instructions size analysis

- excessFileContextStats(reqs[, minFiles]) - outliers attaching huge file context
- hasSkillByPattern(reqs, "(?i)pattern") - 1 if any skillsUsed entry matches (pattern can be an array)
- first(arr) - first element
- length(arr) - array length
- round(n), floor(n), ceil(n), abs(n), min(a,b), max(a,b)
- sumAiLoc(requests) - sum of all AI code LoC in requests
- duplicateGroups(reqs, minKeyLen, minCount) -> {totalDupes, distinctCount}
- profanityMatches(reqs) -> {count, total, flaggedWords}
- contextGapCount(reqs) -> {gapCount, gaps[], reqCount}
- usesCustomAgent(reqs) - true if any request ran a custom agent or custom sub-agent
- modelStats(reqs) -> {topModel, topCount, topShare, modelCount, total}
- flowScoreStats(sessions, minReqs, rapidMs) -> {fragmentedDays, totalDays, avgScore, lowScoreRate} (turns the user typed; a gap runs from the end of the assistant's work)
- adjacentPairCount(sessions, minLoc, maxGapMs) -> {count, avgLoc, avgGap} (the next turn must be one the user typed)
- mdRatioByWorkspace(sessions, minLoc, docLangs) -> {lowCount, totalWorkspaces, overallRatio, workspaces[]}
- devcontainerStats(sessions, reqs) -> {terminalReqs, vscodeReqs, sandboxedTerminalReqs, totalTerminalReqs, terminalRate}
- langExplorationWeeks(reqs) -> {weeksSinceNew, totalLangs, recentNew, totalWeeks}
- yoloStats(reqs) -> {autoApproved, totalConfirmations, ratio}
- autoApproveStats(reqs) -> {terminalAutoApproved, autoApprovedTotal}
- groupTopBySum(arr, groupField, sumField) -> {key, sum, share, count}

## Match Expression Operators
AND, OR, NOT, ==, !=, >, <, >=, <=, field.length, field access with dot notation

## Patterns
Keep regexes in front matter and use them as patterns.<name>. Each entry is an array of strings:
patterns:
  frustration: ["!{3,}", "\\\\?{3,}", "wtf|come on"]
Quote any pattern that contains a comma. In double quotes, \\\\ is one backslash and \\" is a quote;
other backslashes stay as written, so "\\b" and "\\\\b" both mean \\b.
Start a pattern with (?i) or (?m) for flags. A /re/i literal works only in matches(); elsewhere use "(?i)re".

## Reduce Expressions
After match, use reduce keys to compute aggregates over matched rows.
Use emitCount/emitTotal to override the displayed count/total.
The check expression has access to count, total, ratio, and all reduce keys.`;
