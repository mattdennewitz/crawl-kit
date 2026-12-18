declare module "@marbec/web-auto-extractor" {
  export interface WebAutoExtractorOptions {
    addLocation?: boolean;
    embedSource?: boolean | string[];
    skipEmptyHeadings?: boolean;
    skipLayoutElements?: boolean;
  }

  export interface WebAutoExtractorResult {
    metatags: Record<string, string[]>;
    microdata: Record<string, Record<string, unknown>[]>;
    rdfa: Record<string, Record<string, unknown>[]>;
    jsonld: Record<string, Record<string, unknown>[]>;
    headings: unknown[];
    errors: unknown[];
  }

  export default class WebAutoExtractor {
    constructor(options?: WebAutoExtractorOptions);
    parse(html: string): WebAutoExtractorResult;
  }
}
