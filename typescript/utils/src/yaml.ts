import {
  Document,
  Node as YamlNode,
  parseDocument,
  parse as yamlParse,
  type ToStringOptions,
} from 'yaml';

import { sortArrayByKey } from './arrays.js';
import { rootLogger } from './logging.js';
import { Result, failure, success } from './result.js';

const INDENTATION_REGEX = /^(\s+)/;

export function tryParseJsonOrYaml<T = any>(input: string): Result<T> {
  try {
    if (input.startsWith('{')) {
      return success(JSON.parse(input));
    } else {
      return success(yamlParse(input));
    }
  } catch (error) {
    rootLogger.error('Error parsing JSON or YAML', error);
    return failure('Input is not valid JSON or YAML');
  }
}

function preserveYamlComments(
  originalText: string,
  transformedText: string,
): string {
  const originalLines = originalText.split('\n');
  const transformedLines = transformedText.split('\n');
  const inlineComments = extractInlineComments(originalLines);
  const transformedContentMap = mapTransformedContent(transformedLines);
  const commentsByLine = new Map<number, string[]>();

  // Match once per block. Multiple blocks can resolve to the same output line.
  for (const [line, comments] of collectCommentBlocks(originalLines)) {
    const target = findBestMatchForComment(
      line - comments.length,
      originalLines,
      transformedContentMap,
    );
    if (target === null) continue;
    const existing = commentsByLine.get(target);
    if (existing) {
      for (const comment of comments) existing.push(comment);
    } else {
      commentsByLine.set(target, comments);
    }
  }

  const result: string[] = [];
  const usedComments = new Set<string>();
  transformedLines.forEach((line, index) => {
    const comments = commentsByLine.get(index + 1);
    if (comments) {
      const indentation = line.match(INDENTATION_REGEX)?.[1] ?? '';
      for (const comment of comments) {
        if (usedComments.has(comment)) continue;
        result.push(
          comment.startsWith('#') ? indentation + comment.trim() : comment,
        );
        usedComments.add(comment);
      }
    }

    const inline = inlineComments.get(line.trim());
    result.push(inline ? `${line} ${inline}` : line);
  });

  return result.join('\n');
}

function extractInlineComments(lines: string[]) {
  const comments = new Map<string, string>();
  for (const line of lines) {
    const content = line.trim();
    if (!content || content.startsWith('#')) continue;
    const hash = line.indexOf('#');
    // As with full-line matches, the last occurrence wins.
    if (hash < 0) comments.delete(content);
    else comments.set(line.slice(0, hash).trim(), line.slice(hash));
  }
  return comments;
}

/**
 * Map transformed content lines to their line numbers
 */
function mapTransformedContent(lines: string[]): Map<string, number> {
  const transformedContentMap = new Map<string, number>();

  lines.forEach((line, index) => {
    const lineNum = index + 1;
    const trimmedLine = line.trim();

    if (trimmedLine && !trimmedLine.startsWith('#')) {
      transformedContentMap.set(trimmedLine, lineNum);
    }
  });

  return transformedContentMap;
}

/**
 * Collects comment blocks and associates them with the next content line
 */
function collectCommentBlocks(lines: string[]): Map<number, string[]> {
  const commentBlocks = new Map<number, string[]>();
  let currentBlock: string[] = [];
  let lastCommentLine = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNum = i + 1;

    if (line.trim().startsWith('#')) {
      if (currentBlock.length === 0 || lineNum === lastCommentLine + 1) {
        // Continue current block
        currentBlock.push(line);
        lastCommentLine = lineNum;
      } else {
        // Start new block
        currentBlock = [line];
        lastCommentLine = lineNum;
      }
    } else if (line.trim() && currentBlock.length > 0) {
      // End of comment block, associate with this content line
      commentBlocks.set(lineNum, [...currentBlock]);
      currentBlock = [];
    }
  }

  return commentBlocks;
}

/**
 * Finds the best matching line in transformed text for a comment from original text
 */
function findBestMatchForComment(
  commentLine: number,
  originalLines: string[],
  transformedContentMap: Map<string, number>,
): number | null {
  // Find the content line that follows this comment
  let targetLine = commentLine;
  while (
    targetLine < originalLines.length &&
    (originalLines[targetLine].trim() === '' ||
      originalLines[targetLine].trim().startsWith('#'))
  ) {
    targetLine++;
  }

  if (targetLine >= originalLines.length) {
    return null;
  }

  const content = originalLines[targetLine];
  const contentWithoutComment =
    content.indexOf('#') >= 0
      ? content.substring(0, content.indexOf('#')).trim()
      : content.trim();

  // Find this content in the transformed text
  for (const [
    transformedContent,
    transformedLine,
  ] of transformedContentMap.entries()) {
    if (
      transformedContent.includes(contentWithoutComment) ||
      contentWithoutComment.includes(transformedContent)
    ) {
      return transformedLine;
    }
  }

  return null;
}

/**
 * Transforms YAML content by applying a custom transformer function while preserving comments.
 *
 * @param content - Original YAML content as a string
 * @param transformer - A function that transforms the parsed YAML data
 * @returns The transformed YAML content as a string with comments preserved
 */
export function transformYaml<T extends YamlNode = YamlNode>(
  content: string,
  transformer: (data: T) => T,
  options?: ToStringOptions,
): string {
  const parsedDoc = parseDocument(content, { keepSourceTokens: true });
  const newDoc = new Document();
  newDoc.contents = transformer(parsedDoc.toJSON());

  return preserveYamlComments(content, newDoc.toString(options));
}

export type ArraySortConfig = {
  arrays: Array<{
    path: string;
    sortKey: string;
  }>;
};

export const WARP_YAML_SORT_CONFIG: ArraySortConfig = {
  arrays: [
    { path: 'tokens', sortKey: 'chainName' },
    { path: 'tokens[].connections', sortKey: 'token' },
    { path: '*.interchainSecurityModule.modules', sortKey: 'type' },
    {
      path: '*.interchainSecurityModule.modules[].domains.*.modules',
      sortKey: 'type',
    },
  ],
};

export function sortObjectKeys(obj: unknown): unknown {
  if (Array.isArray(obj)) {
    return obj.map(sortObjectKeys);
  }

  if (obj !== null && typeof obj === 'object') {
    // CAST: after the object check, we need an indexable record view to sort keys.
    return Object.keys(obj as Record<string, unknown>)
      .sort()
      .reduce(
        (sorted, key) => {
          // CAST: same narrowed object, indexed by a sorted string key.
          sorted[key] = sortObjectKeys((obj as Record<string, unknown>)[key]);
          return sorted;
        },
        // CAST: reduce builds a plain object with sorted keys.
        {} as Record<string, unknown>,
      );
  }

  return obj;
}

/**
 * Finds a matching sort key from configuration based on the given path array
 * Supports various pattern formats including wildcards, array notation, and exact matches
 */
function findSortKeyForPath(
  path: string[],
  config: ArraySortConfig,
): string | null {
  const matchingConfig = config.arrays.find(({ path: configPath }) => {
    const patternParts = configPath.split('.');
    return isPathMatch(path, patternParts);
  });

  return matchingConfig?.sortKey || null;
}

function isPathMatch(path: string[], patternParts: string[]): boolean {
  let pathIndex = 0;

  for (
    let patternIndex = 0;
    patternIndex < patternParts.length;
    patternIndex++
  ) {
    if (pathIndex >= path.length) return false;

    const pattern = patternParts[patternIndex];
    const pathSegment = path[pathIndex];

    if (pattern === '*') {
      pathIndex++;
      continue;
    }

    if (pattern.endsWith('[]')) {
      const prefix = pattern.slice(0, -2);
      if (!prefix || pathSegment !== prefix) return false;

      pathIndex++;
      if (pathIndex >= path.length) return false;

      if (isNaN(Number(path[pathIndex]))) return false;
      pathIndex++;
      continue;
    }

    if (pattern !== pathSegment) return false;
    pathIndex++;
  }

  return pathIndex === path.length;
}

function isSortablePrimitive(
  value: unknown,
): value is string | number | bigint | boolean | null {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'bigint' ||
    typeof value === 'boolean'
  );
}

function sortPrimitiveArray<T>(array: T[]): T[] {
  if (!array.every(isSortablePrimitive)) return array;

  return [...array].sort((a, b) => {
    const left = String(a);
    const right = String(b);
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
  });
}

/**
 * Sorts arrays nested within objects according to configuration
 */
export function sortNestedArrays<T>(
  data: T,
  config: ArraySortConfig,
  path: string[] = [],
): T {
  // Handle arrays
  if (Array.isArray(data)) {
    const sortKey = findSortKeyForPath(path, config);

    // Process each array item recursively
    const processedArray = data.map((item, idx) =>
      sortNestedArrays(item, config, [...path, idx.toString()]),
    );

    return (
      sortKey
        ? sortArrayByKey(processedArray, sortKey)
        : sortPrimitiveArray(processedArray)
    ) as T;
  }

  // Handle objects
  if (typeof data === 'object' && data !== null) {
    const result: Record<string, any> = {};
    for (const [key, val] of Object.entries(data)) {
      result[key] = sortNestedArrays(val, config, [...path, key]);
    }
    return result as T;
  }

  return data;
}
