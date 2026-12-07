import { DefaultAzureCredential } from "@azure/identity";
import { BlobServiceClient, type ContainerClient } from "@azure/storage-blob";
import type { Config } from "./config.js";
import { AppError } from "./error.js";

/** One Azure Blob container; tests may supply an in-memory fake. */
export interface BlobStore {
  put(
    key: string,
    body: Uint8Array,
    opts?: { content_type?: string; content_encoding?: string },
  ): Promise<void>;
  /** Throws `AppError.notFound` for a missing blob. */
  get(key: string): Promise<Uint8Array>;
  exists(key: string): Promise<boolean>;
  delete(key: string): Promise<void>;
  list(prefix: string): AsyncIterable<{ key: string; size: number; last_modified: Date }>;
}

/**
 * The service client: Azurite or any connection string (`BLOB_CONNECTION_STRING`), else the account URL with
 * workload identity (`BLOB_ACCOUNT_URL`, `DefaultAzureCredential` reads AZURE_CLIENT_ID, AZURE_TENANT_ID and
 * AZURE_FEDERATED_TOKEN_FILE).
 */
export function createBlobService(config: Config): BlobServiceClient {
  if (config.blob_connection_string !== null) {
    return BlobServiceClient.fromConnectionString(config.blob_connection_string.reveal());
  }
  if (config.blob_account_url !== null) {
    return new BlobServiceClient(config.blob_account_url, new DefaultAzureCredential());
  }
  throw AppError.internal("no blob storage configured");
}

export function createBlobStore(container: ContainerClient): BlobStore {
  return {
    async put(key, body, opts) {
      try {
        await container.getBlockBlobClient(key).uploadData(body, {
          blobHTTPHeaders: {
            ...(opts?.content_type === undefined ? {} : { blobContentType: opts.content_type }),
            ...(opts?.content_encoding === undefined ? {} : { blobContentEncoding: opts.content_encoding }),
          },
        });
      } catch (e) {
        throw AppError.from(e);
      }
    },

    async get(key) {
      try {
        return Uint8Array.from(await container.getBlobClient(key).downloadToBuffer());
      } catch (e) {
        throw AppError.from(e);
      }
    },

    async exists(key) {
      try {
        return await container.getBlobClient(key).exists();
      } catch (e) {
        throw AppError.from(e);
      }
    },

    async delete(key) {
      try {
        await container.getBlobClient(key).deleteIfExists();
      } catch (e) {
        throw AppError.from(e);
      }
    },

    async *list(prefix) {
      try {
        for await (const item of container.listBlobsFlat({ prefix })) {
          yield {
            key: item.name,
            size: item.properties.contentLength ?? 0,
            last_modified: item.properties.lastModified,
          };
        }
      } catch (e) {
        throw AppError.from(e);
      }
    },
  };
}
