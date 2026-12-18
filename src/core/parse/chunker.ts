/**
 * Token-approximate chunkers for embedding indexing and section-aware LLM extraction.
 */

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export interface TextChunk {
  index: number;
  text: string;
  tokenCount: number;
}

/**
 * Splits markdown into overlapping ~600-token chunks for vector indexing.
 */
export function chunkMarkdownForEmbedding(
  markdown: string,
  maxTokens = 600,
  overlapTokens = 100
): TextChunk[] {
  const cleaned = markdown.trim();
  if (!cleaned) return [];

  const paragraphs = cleaned.split(/\n{2,}/).filter((p) => p.trim().length > 0);
  const chunks: TextChunk[] = [];
  let current: string[] = [];
  let currentTokens = 0;

  const flush = () => {
    if (current.length === 0) return;
    const text = current.join("\n\n").trim();
    chunks.push({
      index: chunks.length,
      text,
      tokenCount: estimateTokens(text),
    });
  };

  for (const para of paragraphs) {
    const pTokens = estimateTokens(para);

    // Handle single giant paragraph safely by word slicing
    if (pTokens > maxTokens) {
      flush();
      const words = para.split(/\s+/);
      const maxWords = Math.max(80, Math.floor((maxTokens * 4) / 5));
      const overlapWords = Math.floor((overlapTokens * 4) / 5);
      for (let i = 0; i < words.length; i += Math.max(1, maxWords - overlapWords)) {
        const slice = words.slice(i, i + maxWords).join(" ");
        chunks.push({
          index: chunks.length,
          text: slice,
          tokenCount: estimateTokens(slice),
        });
        if (i + maxWords >= words.length) break;
      }
      current = [];
      currentTokens = 0;
      continue;
    }

    if (currentTokens + pTokens > maxTokens && current.length > 0) {
      flush();
      const nextCurrent: string[] = [];
      let nextTokens = 0;
      for (let i = current.length - 1; i >= 0; i--) {
        const prev = current[i];
        if (!prev) continue;
        const pt = estimateTokens(prev);
        if (nextTokens + pt > overlapTokens) break;
        nextCurrent.unshift(prev);
        nextTokens += pt;
      }
      current = nextCurrent;
      currentTokens = nextTokens;
    }

    current.push(para);
    currentTokens += pTokens;
  }

  flush();
  return chunks;
}

/**
 * Splits long markdown documents on heading or paragraph boundaries into ~2,800-token windows.
 */
export function splitMarkdownForExtraction(
  markdown: string,
  singlePassLimitTokens = 3500,
  windowMaxTokens = 2800
): string[] {
  const totalTokens = estimateTokens(markdown);
  if (totalTokens <= singlePassLimitTokens) {
    return [markdown];
  }

  const sections = markdown.split(/(?=^#{1,3}\s+)/m).filter((s) => s.trim().length > 0);
  const windows: string[] = [];
  let buf = "";

  for (const sec of sections) {
    const secTokens = estimateTokens(sec);
    if (secTokens > windowMaxTokens) {
      if (buf.trim()) {
        windows.push(buf.trim());
        buf = "";
      }
      const paras = sec.split(/\n{2,}/);
      let sub = "";
      for (const p of paras) {
        if (estimateTokens(`${sub}\n\n${p}`) > windowMaxTokens && sub.trim()) {
          windows.push(sub.trim());
          sub = p;
        } else {
          sub = sub ? `${sub}\n\n${p}` : p;
        }
      }
      if (sub.trim()) windows.push(sub.trim());
      continue;
    }

    if (estimateTokens(`${buf}\n\n${sec}`) > windowMaxTokens && buf.trim()) {
      windows.push(buf.trim());
      buf = sec;
    } else {
      buf = buf ? `${buf}\n\n${sec}` : sec;
    }
  }

  if (buf.trim()) windows.push(buf.trim());
  return windows;
}
