#!/usr/bin/env node
'use strict';

/**
 * Forbidden-reference scanner.
 *
 * Rejects pointers to external one-off material (entry codes, external plan
 * filenames, chapter pointers, batch numbers) in repository comments, docs
 * and commit messages. Comments should explain cause and failure mode;
 * commit messages should describe behavior changes.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ALLOW_MARKER = 'allow-plan-ref';

const RULES = [
  ['组合编号', /【\s*\d+\s*[·・]\s*[A-Z]?\d+\s*】/],
  ['归因词+编号', /(?:复核|审查报告|审计|排期|缺陷)\s*[【#]?\s*(?:[A-Z]{1,2}\d+(?:[-–—·]\d+)?|[A-Z]{1,2}-?\d{1,3}|#?\d{1,4})(?!\d)(?!\s*[次条个轮遍张年月日处项])/],
  ['条目码', /(?<![A-Za-z0-9_])[A-Z]{1,2}[-–—·]?\d{1,2}(?![A-Za-z0-9_])/],
  ['字母码+冒号', /(?<![A-Za-z0-9_])[A-Z]\d{1,2}\s*[：:]/],
  ['计划产物路径', /(?:IMPLEMENTATION-)?PLAN-[A-Z0-9]|TODO-[A-Z0-9]|_tmp_|_review\/|plan-sess_|(?:^|[\\/])[A-Za-z0-9._-]*-plan\.md/],
  ['流水号批次', /第\s*[0-9一二三四五六七八九十]+\s*批/],
  ['章节引用', /(?<!文档 )(?<!文档)\s*§\s*\d+(?:\.\d+)*/],
  ['计划指涉', /见计划|计划里|计划中(?=确认|记载|写明|说明|指出|列出|提到)|与计划(?=经|预判|一致|实测|核对|相符|评估|判定|量化|确认)|计划豁免|计划预判/],
];

const EXEMPT = [
  /UTF-\d+/gi,
  /RFC\s*\d+/gi,
  /\bsha\d+\b/gi,
  /\bC0\b/gi,
  /\bC1\b/gi,
  /\bMD5\b/gi,
  /\bMP[34]\b/gi,
  /\bES6\b/gi,
  /\b[0-9A-F]{2}(?:\s+[0-9A-F]{2})+\b/gi,
  /\b(?:LE|BE)\d{1,2}\b/gi,
  /\bV[1-4]\b/gi,
  /\bAES\b/gi,
  /\bHMAC\b/gi,
  /\bSHA\d*\b/gi,
  /\bPBKDF2\b/gi,
];

const TEXT_SUFFIXES = new Set([
  '.cjs', '.js', '.mjs', '.md', '.yml', '.yaml', '.toml', '.ps1', '.sh',
  '.css', '.html',
]);

function isTextPath(filePath) {
  if (path.basename(filePath) === '.editorconfig') return true;
  return TEXT_SUFFIXES.has(path.extname(filePath).toLowerCase());
}

function looksLikeProse(line) {
  const stripped = line.trimStart();
  if (stripped.startsWith('#') || stripped.startsWith('//') || stripped.startsWith('*')
    || stripped.startsWith('/*') || stripped.startsWith('<!--') || stripped.startsWith(';;')) {
    return true;
  }
  return /[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/.test(line);
}

function collectHits(filePath, lineNumber, text, { prose = true } = {}) {
  if (text.includes(ALLOW_MARKER)) return [];
  let stripped = text;
  for (const pattern of EXEMPT) stripped = stripped.replace(pattern, ' ');
  const matched = [];
  for (const [rule, pattern] of RULES) {
    if (rule === '字母码+冒号' && !prose) continue;
    if (pattern.test(stripped)) matched.push(rule);
  }
  if (!matched.length) return [];
  return [{ path: filePath, line: lineNumber, rule: matched.join('+'), text: text.trim() }];
}

function extractJsComments(source) {
  const segments = [];
  let index = 0;
  let line = 1;
  let buffer = '';
  let bufferLine = 1;
  let mode = 'code';
  const parenStack = [];
  const braceStack = [];
  const classHeads = [];
  let bracketDepth = 0;
  let lastSig = '';
  let lastWord = '';
  let lastTokenLine = 1;
  let afterCloseParen = false;
  let statementStart = true;
  let labelCandidate = false;
  let pendingFunction;
  let functionBody;
  let pendingFor = false;
  let lastOfKeyword = false;
  let lastWordValue = false;
  const flush = () => {
    if (buffer.trim()) segments.push({ line: bufferLine, text: buffer });
    buffer = '';
  };
  const isIdentStart = (ch) => /[\p{ID_Start}$_]/u.test(ch);
  const isIdentPart = (ch) => /[\p{ID_Continue}$\u200c\u200d]/u.test(ch);
  const currentClassHead = () => {
    const head = classHeads.at(-1);
    return head && head.parens === parenStack.length && head.braces === braceStack.length
      && head.brackets === bracketDepth ? head : undefined;
  };
  const canStartRegex = () => {
    if (!lastSig) return true;
    if (lastSig === '${' || lastSig === '=>' || '([{,:;=!&|?+-*/%^~<>'.includes(lastSig)) return true;
    if (afterCloseParen) return true;
    if (lastSig === '}' || lastSig === ')' || lastSig === ']') return false;
    if (lastWord === 'extends' && currentClassHead()?.stage === 'heritage') return true;
    if (lastWord === 'of') return lastOfKeyword;
    return Boolean(lastWord) && ['return', 'throw', 'case', 'delete', 'void', 'typeof', 'instanceof', 'in', 'new', 'yield', 'await', 'else', 'do'].includes(lastWord);
  };
  const noteSig = (ch, word = '') => {
    afterCloseParen = false;
    statementStart = false;
    labelCandidate = false;
    functionBody = undefined;
    lastSig = ch;
    lastWord = word;
    lastOfKeyword = false;
    lastWordValue = false;
    lastTokenLine = line;
  };
  const skipQuoted = (quote) => {
    index += 1;
    while (index < source.length) {
      const c = source[index];
      if (c === '\\') {
        if (source[index + 1] === '\n') line += 1;
        index += 2;
        continue;
      }
      if (c === quote) {
        index += 1;
        return;
      }
      if (c === '\n') line += 1;
      index += 1;
    }
  };
  const skipRegex = () => {
    index += 1;
    let inClass = false;
    while (index < source.length) {
      const c = source[index];
      if (c === '\\') {
        index += 2;
        continue;
      }
      if (c === '[') {
        inClass = true;
        index += 1;
        continue;
      }
      if (c === ']') {
        inClass = false;
        index += 1;
        continue;
      }
      if (c === '/' && !inClass) {
        index += 1;
        while (index < source.length && /[a-z]/i.test(source[index])) index += 1;
        return;
      }
      if (c === '\n') {
        line += 1;
        index += 1;
        return;
      }
      index += 1;
    }
  };
  while (index < source.length) {
    const ch = String.fromCodePoint(source.codePointAt(index));
    const next = source[index + ch.length];
    if (mode === 'line') {
      if (ch === '\n') {
        flush();
        mode = 'code';
        line += 1;
        index += 1;
        continue;
      }
      buffer += ch;
      index += ch.length;
      continue;
    }
    if (mode === 'block') {
      if (ch === '*' && next === '/') {
        flush();
        mode = 'code';
        index += 2;
        continue;
      }
      if (ch === '\n') {
        flush();
        line += 1;
        bufferLine = line;
        index += 1;
        continue;
      }
      buffer += ch;
      index += ch.length;
      continue;
    }
    if (mode === 'template') {
      if (ch === '\\') {
        if (next === '\n') line += 1;
        index += 2;
        continue;
      }
      if (ch === '`') {
        index += 1;
        mode = 'code';
        noteSig('`');
        lastWord = '';
        continue;
      }
      if (ch === '$' && next === '{') {
        index += 2;
        mode = 'code';
        braceStack.push({ template: true });
        noteSig('${');
        continue;
      }
      if (ch === '\n') line += 1;
      index += ch.length;
      continue;
    }
    if (mode === 'code') {
      if (ch === '/' && next === '/') {
        mode = 'line';
        bufferLine = line;
        buffer = '';
        index += 2;
        continue;
      }
      if (ch === '/' && next === '*') {
        mode = 'block';
        bufferLine = line;
        buffer = '';
        index += 2;
        continue;
      }
      if (/\s/.test(ch)) {
        if (ch === '\n') line += 1;
        index += 1;
        continue;
      }
      // A newline can terminate a string statement, including a directive.
      // Continuation operators still reset context before any later block.
      if (line > lastTokenLine && (lastSig === '"' || lastSig === "'")) statementStart = true;
      if (ch !== '(' && !isIdentStart(ch)) pendingFor = false;
      const head = currentClassHead();
      if (head && head.stage !== 'heritage' && ch !== '{' && !isIdentStart(ch)) classHeads.pop();
      if (ch === '"' || ch === "'" || ch === '`') {
        if (ch === '`') {
          index += 1;
          mode = 'template';
          noteSig('`');
        } else {
          skipQuoted(ch);
          noteSig(ch);
        }
        continue;
      }
      if (ch === '/' && canStartRegex()) {
        skipRegex();
        noteSig('regex');
        continue;
      }
      if (ch === '(') {
        parenStack.push({
          control: pendingFor || Boolean(lastWord && ['if', 'while', 'for', 'with', 'switch', 'catch'].includes(lastWord)),
          forHeader: pendingFor,
          forSemicolon: false,
          awaitUsing: false,
          braces: braceStack.length,
          brackets: bracketDepth,
          functionBody: pendingFunction,
        });
        pendingFunction = undefined;
        pendingFor = false;
        noteSig(ch);
        index += 1;
        continue;
      }
      if (ch === ')') {
        const context = parenStack.pop();
        noteSig(')');
        functionBody = context?.functionBody;
        if (context?.control) {
          afterCloseParen = true;
          statementStart = true;
        }
        index += 1;
        continue;
      }
      if (ch === '{') {
        // A block begins statements, while an object or interpolation begins
        // expressions. Preserve that distinction across balanced delimiters.
        const classHead = currentClassHead();
        if (classHead) classHeads.pop();
        const block = Boolean(classHead) || statementStart || lastSig === ')' || lastSig === '=>'
          || (lastWord === 'static' && braceStack.at(-1)?.classBody);
        braceStack.push({ block, classBody: Boolean(classHead),
          expression: classHead ? classHead.expression : functionBody?.expression });
        noteSig(ch);
        statementStart = block && !classHead;
        index += 1;
        continue;
      }
      if (ch === '}') {
        const context = braceStack.pop();
        noteSig('}');
        if (context?.template) mode = 'template';
        else if (context?.block && !context.expression) {
          afterCloseParen = true;
          statementStart = true;
        }
        index += 1;
        continue;
      }
      if (isIdentStart(ch)) {
        const atStatementStart = statementStart;
        const property = lastSig === '.' || lastSig === '?.';
        const previousSig = lastSig;
        const previousWord = lastWord;
        const previousAfterCloseParen = afterCloseParen;
        const previousWordValue = lastWordValue;
        const start = index;
        index += ch.length;
        while (index < source.length) {
          const part = String.fromCodePoint(source.codePointAt(index));
          if (!isIdentPart(part)) break;
          index += part.length;
        }
        const word = source.slice(start, index);
        lastWord = word;
        if (head && head.stage !== 'heritage') {
          if (word === 'extends') head.stage = 'heritage';
          else if (head.stage === 'name') head.stage = 'body';
          else classHeads.pop();
        }
        if (word === 'class' && !property) {
          // Heritage expressions can contain nested classes and delimiters;
          // only a brace at this header's own depth opens its class body.
          classHeads.push({ stage: 'name', expression: !atStatementStart,
            parens: parenStack.length, braces: braceStack.length, brackets: bracketDepth });
        }
        if (word === 'function' && !property) pendingFunction = { expression: !atStatementStart };
        noteSig(word, property ? '' : word);
        const header = parenStack.at(-1);
        const inForHeader = Boolean(header?.forHeader)
          && header.braces === braceStack.length && header.brackets === bracketDepth
          && !header.forSemicolon;
        // A bare `async` or `using` before `of` is the loop variable, as in
        // `for (using of of / 2)`, not a declaration keyword. `await using`
        // always begins a declaration.
        const bareForVariable = inForHeader && !previousWordValue && word === 'of'
          && (previousWord === 'async' || (previousWord === 'using' && !header.awaitUsing));
        const previousCanEndValue = Boolean(previousWordValue) || previousAfterCloseParen
          || bareForVariable
          || ['"', "'", '`', '0', 'regex', ']', '}', ')'].includes(previousSig);
        const ofKeyword = !property && word === 'of' && inForHeader && previousCanEndValue;
        // The separator itself is never a declared loop variable, even after
        // a declaration keyword such as `for (using of ...)`.
        const forVariable = inForHeader && !previousWordValue && !ofKeyword
          && ['const', 'let', 'var', 'using'].includes(previousWord);
        if (inForHeader) header.awaitUsing = word === 'using' && previousWord === 'await';
        lastOfKeyword = ofKeyword;
        lastWordValue = property || forVariable || (word === 'of' ? !ofKeyword : !['const', 'let', 'var', 'using',
          'await', 'in', 'instanceof', 'return', 'throw', 'case', 'delete', 'void', 'typeof', 'new',
          'yield', 'else', 'do', 'for', 'if', 'while', 'with', 'switch', 'catch', 'try', 'finally',
          'function', 'class', 'extends', 'import', 'export', 'default', 'async'].includes(word));
        if (word === 'for' && !property) pendingFor = true;
        else if (!(pendingFor && word === 'await' && !property)) pendingFor = false;
        labelCandidate = atStatementStart;
        if (['else', 'do', 'try', 'finally', 'catch'].includes(word)) statementStart = true;
        if (['async', 'export', 'default'].includes(word)) statementStart = atStatementStart;
        continue;
      }
      if (/[0-9]/.test(ch)) {
        index += 1;
        while (index < source.length && /[0-9A-Za-z_.]/.test(source[index])) index += 1;
        noteSig('0');
        continue;
      }
      if (ch === '=' && next === '>') {
        index += 2;
        noteSig('=>');
        continue;
      }
      if ((ch === '+' || ch === '-') && next === ch) {
        index += 2;
        noteSig(ch + next);
        continue;
      }
      if (ch === '?' && next === '.' && !/[0-9]/.test(source[index + 2] || '')) {
        index += 2;
        noteSig('?.');
        continue;
      }
      const label = ch === ':' && labelCandidate;
      noteSig(ch);
      if (ch === '[') bracketDepth += 1;
      if (ch === ']') bracketDepth -= 1;
      if (ch === ';' || label) statementStart = true;
      const header = parenStack.at(-1);
      if (ch === ';' && header?.forHeader && header.braces === braceStack.length
        && header.brackets === bracketDepth) header.forSemicolon = true;
      index += ch.length;
      continue;
    }
  }
  if (mode !== 'code') flush();
  return segments;
}

function extractMarkdownLines(source) {
  const segments = [];
  let fence;
  for (let i = 0; i < source.length; i += 1) {
    const line = source[i];
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (match) {
      const marker = match[1][0];
      if (!fence) fence = { marker, length: match[1].length };
      else if (fence.marker === marker && match[1].length >= fence.length && /^[ \t]*$/.test(match[2])) fence = undefined;
      continue;
    }
    if (!fence) segments.push({ line: i + 1, text: line });
  }
  return segments;
}

function extractHashComments(source) {
  const segments = [];
  for (let i = 0; i < source.length; i += 1) {
    const trimmed = source[i].trimStart();
    if (trimmed.startsWith('#') || trimmed.startsWith(';')) {
      segments.push({ line: i + 1, text: source[i] });
    }
  }
  return segments;
}

function scanSource(filePath, source) {
  const lines = source.split(/\r?\n/);
  const suffix = path.extname(filePath).toLowerCase();
  let segments;
  if (suffix === '.cjs' || suffix === '.js' || suffix === '.mjs') {
    segments = extractJsComments(source);
  } else if (suffix === '.md') {
    segments = extractMarkdownLines(lines);
  } else if (isTextPath(filePath)) {
    segments = extractHashComments(lines);
  } else {
    segments = [];
  }
  const hits = [];
  for (const segment of segments) hits.push(...collectHits(filePath, segment.line, segment.text));
  return hits;
}

function scanText(filePath, text) {
  const hits = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    hits.push(...collectHits(filePath, i + 1, lines[i], { prose: looksLikeProse(lines[i]) }));
  }
  return hits;
}

const AUTO_COMMENT_CANDIDATES = '#;@!$%^&|:';

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function selectCommentPrefix(message, configured, { edited } = {}) {
  if (configured !== 'auto') return configured || '#';
  const lines = String(message).split(/\r?\n/);
  // Git has already chosen auto's prefix before adding editor commentary.
  // Lone literal markers, no-editor input and conflicting marker prefixes
  // cannot establish generated commentary without risking hidden body lines.
  if (edited !== false) {
    const generated = new Set(lines.filter((line) => AUTO_COMMENT_CANDIDATES.includes(line[0])
      && (/^ Please enter the commit message(?: for your changes)?(?:[.\s]|$)/.test(line.slice(1))
        || /^ ------------------------ >8 ------------------------[ \t]*$/.test(line.slice(1))))
      .map((line) => line[0]));
    if (generated.size === 1) {
      const prefix = [...generated][0];
      const commentary = lines.filter((line) => line.startsWith(`${prefix} `))
        .map((line) => line.slice(2).trimEnd());
      const banner = commentary.some((text) => /^Please enter the commit message(?: for your changes)?(?:[.\s]|$)/.test(text));
      const guard = commentary.some((text) => text === 'Do not modify or remove the line above.'
        || text === 'Everything below it will be ignored.');
      const support = guard || commentary.some((text) => text === `with '${prefix}' will be ignored, and an empty message aborts the commit.`
        || /^On branch \S/.test(text)
        || ['Changes to be committed:', 'Changes not staged for commit:', 'Untracked files:'].includes(text));
      const scissors = commentary.includes('------------------------ >8 ------------------------');
      if ((banner && support) || (scissors && guard)) return prefix;
    }
  }
  const starts = new Set(lines.map((line) => line[0]));
  const prefix = [...AUTO_COMMENT_CANDIDATES].find((ch) => !starts.has(ch));
  if (!prefix) throw new ScanFailure('cannot select a Git comment prefix for core.commentChar=auto');
  return prefix;
}

function resolveCommentPrefix(message, gitRunner = git, options) {
  let configured = '';
  try {
    // Git treats the names as aliases; the last configured value wins.
    // Null records preserve meaningful whitespace and reject embedded newlines.
    const records = gitRunner(['config', '--null', '--get-regexp', '^core\\.comment(char|string)$']).split('\0');
    for (const record of records) {
      const separator = record.indexOf('\n');
      if (separator !== -1) configured = record.slice(separator + 1);
    }
  } catch {}
  const prefix = selectCommentPrefix(message, configured, options);
  if (/[\r\n]/.test(prefix)) throw new ScanFailure('configured Git comment prefix contains a newline');
  return prefix;
}

function stripGitCommentary(message, {
  cleanup = 'default',
  edited,
  commentPrefix = '#',
} = {}) {
  const prefix = selectCommentPrefix(message, commentPrefix, { edited });
  const banner = new RegExp(`^${escapeRegExp(prefix)} Please enter the commit message(?: for your changes)?(?:[.\\s]|$)`);
  const isEdited = edited === undefined ? message.split(/\r?\n/).some((line) => banner.test(line)) : edited;
  const mode = !cleanup || cleanup === 'default' ? (isEdited ? 'strip' : 'whitespace') : cleanup;
  if (mode === 'whitespace' || mode === 'verbatim' || (mode === 'scissors' && !isEdited)) return message;
  if (mode !== 'strip' && mode !== 'scissors') return message;
  const truncate = isEdited && mode === 'scissors';
  const scissors = new RegExp(`^${escapeRegExp(prefix)} ------------------------ >8 ------------------------[ \\t]*$`);
  const lines = [];
  for (const line of message.split(/\r?\n/)) {
    if (truncate && scissors.test(line)) break;
    // Keep placeholders so diagnostics retain the original file's line numbers.
    lines.push(mode === 'strip' && line.startsWith(prefix) ? '' : line);
  }
  return lines.join('\n');
}

function scanCommitMessage(message, options) {
  return scanText('<commit-message>', stripGitCommentary(message, options));
}

function readCommitCleanup(gitRunner = git) {
  try {
    return gitRunner(['config', '--get', 'commit.cleanup']).trim() || 'default';
  } catch {
    return 'default';
  }
}

class ScanFailure extends Error {}

function git(args) {
  try {
    return execFileSync('git', args, {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    const detail = err && err.stderr ? String(err.stderr).trim() : String(err && err.message || err);
    throw new ScanFailure(detail);
  }
}

function repoRoot(gitRunner = git) {
  try {
    return gitRunner(['rev-parse', '--show-toplevel']).trim();
  } catch (err) {
    throw new ScanFailure(`cannot locate repository root: ${err.message}`);
  }
}

function scanTree(gitRunner = git) {
  const root = repoRoot(gitRunner);
  const files = gitRunner(['-C', root, 'ls-files', '-z']).split('\0').filter(Boolean);
  const hits = [];
  for (const rel of files) {
    if (!isTextPath(rel)) continue;
    let source;
    try {
      source = fs.readFileSync(path.join(root, rel), 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      throw new ScanFailure(`cannot read ${rel}: ${err.message}`);
    }
    hits.push(...scanSource(rel, source));
  }
  return hits;
}

function scanStaged() {
  const files = git(['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z']).split('\0').filter(Boolean);
  const hits = [];
  for (const rel of files) {
    if (!isTextPath(rel)) continue;
    const source = git(['show', `:${rel}`]);
    hits.push(...scanSource(rel, source));
  }
  return hits;
}

function formatHits(hits) {
  return hits.map((hit) => `  ${hit.path}:${hit.line} [${hit.rule}] ${hit.text.slice(0, 160)}`).join('\n');
}

function usage() {
  return [
    'Usage: node scripts/forbidden-refs.cjs [--tree | --message-file <path>]',
    '',
    '  no mode           scan staged changes',
    '  --tree            scan all tracked text files',
    '  --message-file    scan a commit message file',
    '',
    'Exit codes: 0 clean, 1 hits, 2 scan did not run.',
  ].join('\n');
}

function main(argv) {
  let tree = false;
  let messageFile;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--tree') {
      tree = true;
    } else if (arg === '--message-file') {
      messageFile = argv[i + 1];
      i += 1;
      if (!messageFile) {
        process.stderr.write('forbidden-refs: --message-file requires a path\n');
        return 2;
      }
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(usage() + '\n');
      return 0;
    } else {
      process.stderr.write(`forbidden-refs: unknown argument ${arg}\n${usage()}\n`);
      return 2;
    }
  }
  if (tree && messageFile) {
    process.stderr.write('forbidden-refs: choose either --tree or --message-file\n');
    return 2;
  }
  let hits;
  try {
    if (messageFile) {
      let text;
      try {
        text = fs.readFileSync(messageFile, 'utf8');
      } catch (err) {
        throw new ScanFailure(`cannot read message file: ${err.message}`);
      }
      // Git's hook contract sets GIT_EDITOR=: when no message editor runs.
      const edited = process.env.GIT_EDITOR === ':' ? false : undefined;
      hits = scanCommitMessage(text, {
        cleanup: readCommitCleanup(),
        commentPrefix: resolveCommentPrefix(text, git, { edited }),
        edited,
      });
    } else if (tree) {
      hits = scanTree();
    } else {
      hits = scanStaged();
    }
  } catch (err) {
    process.stderr.write(`forbidden-refs: scan failed: ${err.message}\n`);
    return 2;
  }
  if (hits.length) {
    process.stderr.write(`发现 ${hits.length} 处编号引用：\n${formatHits(hits)}\n`);
    process.stderr.write('请改写成原因、失败模式与仓库内可搜索的回归位置；确需保留时在同一行加 allow-plan-ref 并说明理由。\n');
    return 1;
  }
  process.stdout.write('未发现编号引用\n');
  return 0;
}

module.exports = {
  ALLOW_MARKER,
  RULES,
  collectHits,
  scanSource,
  scanText,
  scanCommitMessage,
  stripGitCommentary,
  readCommitCleanup,
  resolveCommentPrefix,
  scanTree,
  formatHits,
  main,
};

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
