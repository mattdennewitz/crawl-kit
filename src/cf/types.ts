export interface D1LikeRunResult {
  meta?: {
    changes?: number;
  };
}

export interface D1LikeAllResult<T = Record<string, unknown>> {
  results?: T[];
}

export interface D1LikePreparedStatement {
  bind(...values: unknown[]): D1LikePreparedStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1LikeAllResult<T>>;
  run(): Promise<D1LikeRunResult>;
}

export interface D1LikeDatabase {
  prepare(query: string): D1LikePreparedStatement;
  batch?<T = unknown>(statements: D1LikePreparedStatement[]): Promise<D1LikeAllResult<T>[]>;
}

export interface R2LikeBucket {
  put(
    key: string,
    value: Uint8Array,
    options?: { httpMetadata?: { contentType?: string; contentEncoding?: string } }
  ): Promise<unknown>;
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
}

export interface QueueLike<T = unknown> {
  send(message: T): Promise<unknown>;
  sendBatch?(messages: Array<{ body: T }>): Promise<unknown>;
}
