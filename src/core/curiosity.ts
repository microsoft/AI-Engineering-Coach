/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import nlp from 'compromise';
import type { CuriositySignal } from './types';

// Harnesses wrap injected context in snake_case or kebab-case tags; prose markup seldom uses them.
const WRAPPER_TAG = String.raw`[a-z][a-z\d]*(?:[_-][a-z\d]+)+|context|instructions|attachments`;
const WRAPPER = new RegExp(String.raw`<(${WRAPPER_TAG})\b[^>]*>[\s\S]*?<\/\1>`, 'gi');
const WRAPPER_MARK = new RegExp(String.raw`<\/?(?:${WRAPPER_TAG})\b[^>]*>`, 'gi');
const ROLE = /^(?:User|Human|Assistant|AI|Model|Bot|You(?: \([^)\n]*\))?):[ \t]*/gim;

/** A replayed transcript contributes only its latest user turn. */
function latestUserTurn(text: string): string {
  const roles = [...text.matchAll(ROLE)];
  const user = roles.filter(role => /^(?:user|human)/i.test(role[0])).at(-1);
  if (!user) return text;
  const next = roles.find(role => role.index > user.index);
  return text.slice(user.index + user[0].length, next?.index);
}

/* compromise's isQuestion() needs a trailing `?`/`？`, a question word, or one of the words its
 * rules start with (`or not`, `do #Noun`, `have you`, ...). For ASCII text its normalization only
 * lowers case, expands the contractions in its model, strips dots from acronyms, and removes the
 * hyphen of `word-word`. Text that is ASCII, has no apostrophe or `?`, and contains none of these
 * words in either form can't be a question, so it skips the NLP pass with an identical result. */
const START_AUXILIARIES = ['do', 'does', 'did', 'is', 'was', 'can', 'could', 'will', 'would', 'may', 'have', 'must'];
const ANYWHERE_AUXILIARIES = ['do', 'does', 'is', 'was'];

/** The words that can make a sentence a question: at its start (a question word or `^(do|...|must)`), anywhere
 *  (`(do|does|is|was) ... $` in a clause), and `or` with `not` (`or not$`). Each set also holds the contractions
 *  of compromise's model that expand to one of its words. */
function questionTriggerWords(): { start: Set<string>; anywhere: Set<string>; or: Set<string>; not: Set<string> } {
  const model = (nlp.world() as { model?: { one?: {
    lexicon?: Record<string, string | string[]>;
    contractions?: { word?: string; out?: string[] }[];
  } } }).model?.one;
  const start = new Set(START_AUXILIARIES);
  for (const [word, tags] of Object.entries(model?.lexicon ?? {})) {
    if ((Array.isArray(tags) ? tags : [tags]).includes('QuestionWord')) for (const part of word.split(/[^a-z]+/)) if (part) start.add(part);
  }
  const words = { start, anywhere: new Set(ANYWHERE_AUXILIARIES), or: new Set(['or']), not: new Set(['not']) };
  for (const { word, out } of model?.contractions ?? []) {
    if (!word || !/^[a-z]+$/.test(word) || !out) continue;
    const parts = out.map(part => part.toLowerCase());
    for (const set of Object.values(words)) if (parts.some(part => set.has(part))) set.add(word);
  }
  return words;
}

const QUESTION_WORDS = questionTriggerWords();
// `not` is left out: `or not` also needs `or`.
const QUESTION_TRIGGER = new RegExp(String.raw`(?<![a-z])(?:${[...new Set([...QUESTION_WORDS.start, ...QUESTION_WORDS.anywhere, ...QUESTION_WORDS.or])].join('|')})(?![a-z])`, 'i');
const INNER_JOINER = /(?<=[a-z])[.-](?=[a-z])/gi;
// eslint-disable-next-line no-control-regex
const NOT_PLAIN = /[^\x00-\x7f]|['?]/;

/** False only when compromise can't tag the text as a question. */
function mayBeQuestion(text: string): boolean {
  if (NOT_PLAIN.test(text) || QUESTION_TRIGGER.test(text)) return true;
  INNER_JOINER.lastIndex = 0;
  return INNER_JOINER.test(text) && QUESTION_TRIGGER.test(text.replaceAll(INNER_JOINER, ''));
}

/** The lowercase words that compromise can read from one whitespace-separated token: its letter runs, with and
 *  without the dots and hyphens between letters. */
function tokenWords(token: string): string[] {
  const lower = token.toLowerCase();
  const words = lower.split(/[^a-z]+/);
  const joined = lower.replaceAll(INNER_JOINER, '');
  return joined === lower ? words : [...words, ...joined.split(/[^a-z]+/)];
}

/**
 * {@link mayBeQuestion} with the positions of compromise's rules, for the text of one sentence line. In ASCII text
 * compromise starts a sentence only after a line break or after a `.!?` run that whitespace follows, and its first
 * term is the first token there with a letter or a token before it with no letter. Only a question word or a start
 * auxiliary in that first token makes a question at the start; elsewhere, only `do|does|is|was`, or `or` with `not`.
 */
function mayBeQuestionSentence(text: string): boolean {
  if (!mayBeQuestion(text)) return false;
  if (NOT_PLAIN.test(text)) return true;
  let sawOr = false;
  let sawNot = false;
  for (const line of text.split(/[\r\n]+/)) {
    let atStart = true;
    for (const token of line.split(/\s+/)) {
      if (!token) continue;
      const words = tokenWords(token);
      if (atStart && /[a-z]/i.test(token)) {
        if (words.some(word => QUESTION_WORDS.start.has(word))) return true;
        atStart = false;
      }
      for (const word of words) {
        if (QUESTION_WORDS.anywhere.has(word)) return true;
        sawOr ||= QUESTION_WORDS.or.has(word);
        sawNot ||= QUESTION_WORDS.not.has(word);
      }
      if (sawOr && sawNot) return true;
      if (/[.!?]$/.test(token)) atStart = true;
    }
  }
  return false;
}

/** Upper bound of the pieces detectCuriosity splits from ASCII text: compromise starts a sentence
 *  only at a line break or after a `.!?` run that whitespace follows. */
function maxSentencePieces(text: string): number {
  let pieces = 0;
  for (const line of text.split(/\r\n?|\n/)) if (line.trim()) pieces++;
  return pieces + (text.match(/[.!?]+\s/g)?.length ?? 0);
}

interface TokenizerWorld {
  methods: { one: { tokenize: { splitSentences: (text: string, world: TokenizerWorld) => string[] } } };
  model: { one: { emoticons?: Record<string, unknown> } };
}
const TOKENIZER_WORLD = nlp.world() as TokenizerWorld;
const TOKENIZER_EMOTICONS = Object.keys(TOKENIZER_WORLD.model.one.emoticons ?? {});

/* tokenize().sentences().text() joins each term's pre + text + post, which gives the sentence string
 * of splitSentences() back unchanged. The exceptions: text() drops a spaced dash at the end of a
 * sentence, the hyphen split joins `a-b—c` again with its first dash type, and an emoticon term gets
 * new whitespace. A sentence that can contain one of these uses the full tokenizer. */
function exactSentenceText(sentence: string): boolean {
  if (/[-–—]\s*$/.test(sentence)) return false;
  if (+sentence.includes('-') + +sentence.includes('–') + +sentence.includes('—') > 1) return false;
  return !TOKENIZER_EMOTICONS.some(emoticon => sentence.includes(emoticon));
}

function tokenizedLines(text: string): string[] {
  const sentences: string[] = [];
  nlp.tokenize(text).sentences().forEach(sentence => { sentences.push(sentence.text()); });
  return sentences;
}

/** The lines of nlp.tokenize(text).sentences().text(), without tokenizing text that doesn't need it. */
function splitSentenceLines(text: string): string[] {
  const { splitSentences } = TOKENIZER_WORLD.methods.one.tokenize;
  let sentences = splitSentences(text, TOKENIZER_WORLD);
  // text() keeps the whitespace of a view that covers the whole document.
  const keepSpace = sentences.filter(Boolean).length === 1;
  for (let i = 0; i < sentences.length; i++) {
    const sentence = sentences[i];
    if (exactSentenceText(sentence)) continue;
    // The tokenizer makes the terms of each sentence from that sentence only. Thus a sentence that
    // splits into itself again gives the same terms when it is tokenized alone.
    const again = splitSentences(sentence, TOKENIZER_WORLD);
    if (again.length !== 1 || again[0] !== sentence) {
      sentences = tokenizedLines(text);
      break;
    }
    sentences[i] = nlp.tokenize(sentence).sentences().text({ keepSpace });
  }
  return sentences.flatMap(sentence => sentence.split(/\n+/).map(line => line.trim()).filter(Boolean));
}

type Doc = ReturnType<typeof nlp>;
type Term = { post: string; tags: Set<string>; index: [number, number] };

// Parsed once: has() parses a match string in the same way on each call.
const OR_NOT = nlp.parseMatch('or not$');
const AUXILIARY_NOUN_START = nlp.parseMatch('^(do|does|did|is|was|can|could|will|would|may) #NN');
const HAVE_YOU_START = nlp.parseMatch('^(have|must) you');
const AUXILIARY_NOUN = nlp.parseMatch('(do|does|is|was) #NN');
const CLAUSE_QUESTION = nlp.parseMatch('(do|does|is|was) #NN+ #Adv? (#Adj|#Inf)$');

/* compromise's isQuestion() rules for a sentence without `?`, in the same order. The clause rule is
 * `has('(do|does|is|was)') && clauses().has('(do|does|is|was) #NN+ ...$')`. A clause is a run of
 * the sentence's terms, so its match also matches `(do|does|is|was) #NN` in the sentence. That check
 * replaces the first one and skips the costly clauses() split when it fails. */
function guessQuestion(doc: Doc, terms: Term[]): boolean {
  if (/\.\.$/.test(doc.text())) return false;
  const startsQuestion = terms[0].tags.has('QuestionWord');
  if (startsQuestion && terms.some(term => term.post.includes(','))) return false;
  if (doc.has(OR_NOT)) return true;
  if (startsQuestion) return true;
  if (doc.has(AUXILIARY_NOUN_START)) return true;
  if (doc.has(HAVE_YOU_START)) return true;
  return doc.has(AUXILIARY_NOUN) && doc.clauses().has(CLAUSE_QUESTION);
}

/** `doc.sentences().isQuestion().found`, with the steps of compromise's findQuestions(). */
function hasQuestion(doc: Doc): boolean {
  const sentences = doc.sentences();
  const document = sentences.document as unknown as Term[][];
  // some() is a boolean loop, though the typings say View.
  return sentences.some(view => {
    const sentence = view as Doc;
    const terms = (sentence.docs[0] ?? []) as unknown as Term[];
    const last = terms.at(-1);
    if (!last || document[last.index[0]].length !== terms.length) return false;
    return /[?\uFF1F]/.test(last.post) || guessQuestion(sentence, terms);
  }) as unknown as boolean;
}

interface SentenceFeatures {
  question: boolean;
  repeated?: string;
}
const NOT_A_QUESTION: SentenceFeatures = { question: false };
const sentenceCache = new Map<string, SentenceFeatures>();
let sentenceCacheChars = 0;

function sentenceFeatures(text: string): SentenceFeatures {
  if (!mayBeQuestionSentence(text)) return NOT_A_QUESTION;
  const cached = sentenceCache.get(text);
  if (cached) return cached;
  const sentence = nlp(text);
  const question = hasQuestion(sentence);
  const repeated = question && text.length < 240 && sentence.terms().length >= 5
    ? sentence.text('normal').replace(/[?!.]+$/, '').trim() : undefined;
  const result = { question, repeated };
  // The parse worker owns this cache; keep scalar evidence, not NLP documents.
  while (sentenceCache.size && (sentenceCache.size >= 4096 || sentenceCacheChars + text.length > 1_000_000)) {
    const oldest = sentenceCache.keys().next().value!;
    sentenceCacheChars -= oldest.length;
    sentenceCache.delete(oldest);
  }
  sentenceCache.set(text, result);
  sentenceCacheChars += text.length;
  return result;
}

function withoutFences(text: string): string {
  let fence = '';
  return text.split('\n').map(line => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = '';
      return '';
    }
    if (marker) { fence = marker[1]; return ''; }
    return line;
  }).join('\n');
}

/** Native grammatical features only. Run on raw text in the parse worker. */
export function detectCuriosity(text: string): CuriositySignal {
  if (text.length > 256_000) return { kind: 'unscanned', excerpts: [] };
  const clean = withoutFences(latestUserTurn(text).replaceAll(WRAPPER, '').replaceAll(WRAPPER_MARK, ' '))
    .replaceAll(/^[ \t]*`[^`\n]*`[ \t]*$/gm, '')
    .replaceAll(/`([a-zA-Z_$][\w.$]*)`/g, '$1')
    .replaceAll(/^[ \t]*>[^\n]*|`[^`\n]*`|"[^"\n]*"|https?:\/\/[^\s<>]+/gm, ' ')
    .trim();
  if (!clean) return { kind: 'excluded', excerpts: [] };
  if (clean.length <= 32_000 && !mayBeQuestion(clean) && maxSentencePieces(clean) <= 256) {
    return { kind: 'analyzed', features: { question: { count: 0, excerpts: [] } }, repeatedQuestions: [] };
  }
  const sentences = splitSentenceLines(clean);
  if (sentences.length > 256 || sentences.some(sentence => sentence.length > 32_000)) {
    return { kind: 'unscanned', excerpts: [] };
  }
  const signal: Extract<CuriositySignal, { kind: 'analyzed' }> = {
    kind: 'analyzed',
    features: { question: { count: 0, excerpts: [] } },
    repeatedQuestions: [],
  };
  for (const text of sentences) {
    const sentence = sentenceFeatures(text);
    if (!sentence.question) continue;
    const evidence = signal.features.question;
    evidence.count++;
    if (evidence.excerpts.length < 3) evidence.excerpts.push(text.slice(0, 240));
    if (clean.length <= 500 && sentence.repeated !== undefined && signal.repeatedQuestions.length < 3) {
      signal.repeatedQuestions.push(sentence.repeated);
    }
  }
  return signal;
}
