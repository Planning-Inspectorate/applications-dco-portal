import { DefaultAzureCredential } from '@azure/identity';
import { BlobServiceClient } from '@azure/storage-blob';
import type {
	BlockBlobClient,
	BlobUploadCommonResponse,
	BlobDownloadResponseParsed,
	BlobDeleteIfExistsResponse,
	BlockBlobUploadStreamOptions,
	BlobItem
} from '@azure/storage-blob';
import type { Logger } from 'pino';
import type { Readable } from 'node:stream';
import type { BlobMetaData } from './types.d.ts';
import type { PrismaClient } from '@pins/dco-portal-database/src/client/client.ts';

const commonOptions = { retryOptions: { maxTries: 3 } };

export class BlobStorageClient {
	private logger: Logger;
	private readonly host: string;
	private readonly container: string;
	private blobServiceClient: BlobServiceClient;

	constructor(logger: Logger, host: string, container: string, connectionString?: string) {
		this.logger = logger;
		this.host = host;
		this.container = container;
		if (connectionString) {
			this.blobServiceClient = BlobServiceClient.fromConnectionString(connectionString);
		} else {
			this.blobServiceClient = new BlobServiceClient(this.host, new DefaultAzureCredential(), commonOptions);
		}
	}

	#getBlockBlobClient(blobPath: string): BlockBlobClient {
		const containerClient = this.blobServiceClient.getContainerClient(this.container);
		return containerClient.getBlockBlobClient(blobPath);
	}

	#getFileUploadOptions(fileType: string): BlockBlobUploadStreamOptions {
		return { blobHTTPHeaders: { blobContentType: fileType } };
	}

	async upload(buffer: Buffer, mimeType: string, blobName: string): Promise<BlobUploadCommonResponse> {
		try {
			const containerClient = this.blobServiceClient.getContainerClient(this.container);
			await containerClient.createIfNotExists();
			const blockBlobClient = containerClient.getBlockBlobClient(blobName);
			return await blockBlobClient.uploadData(buffer, this.#getFileUploadOptions(mimeType));
		} catch (e) {
			this.logger.error('Error uploading file to Blob Storage');
			throw e;
		}
	}

	async uploadStream(
		fileStream: Readable,
		mimeType: string,
		blobName: string,
		bufferSize?: number,
		maxConcurrency?: number
	) {
		try {
			const containerClient = this.blobServiceClient.getContainerClient(this.container);
			await containerClient.createIfNotExists();
			const blockBlobClient = containerClient.getBlockBlobClient(blobName);
			await blockBlobClient.uploadStream(fileStream, bufferSize, maxConcurrency, this.#getFileUploadOptions(mimeType));
		} catch (e) {
			this.logger.error('Error uploading stream to Blob Storage');
			throw e;
		}
	}

	async getBlobUrl(blobName: string) {
		const blockBlobClient = this.#getBlockBlobClient(blobName);
		await this.checkBlobExists(blockBlobClient, blobName);
		return blockBlobClient.url;
	}

	async getBlobSize(blobName: string) {
		const blockBlobClient = this.#getBlockBlobClient(blobName);
		await this.checkBlobExists(blockBlobClient, blobName);
		const properties = await blockBlobClient.getProperties();
		return properties.contentLength;
	}

	async deleteBlobIfExists(blobName: string): Promise<BlobDeleteIfExistsResponse> {
		const blockBlobClient = this.#getBlockBlobClient(blobName);
		await this.checkBlobExists(blockBlobClient, blobName);
		return blockBlobClient.deleteIfExists();
	}

	async doesBlobExist(blobName: string) {
		const containerClient = this.blobServiceClient.getContainerClient(this.container);
		const blobClient = containerClient.getBlobClient(blobName);

		return await blobClient.exists();
	}

	async getContainerContents(folderName?: string): Promise<BlobMetaData[]> {
		const containerClient = this.blobServiceClient.getContainerClient(this.container);
		await containerClient.createIfNotExists();
		const options = folderName ? { prefix: folderName } : undefined;
		const blobs = await Array.fromAsync(containerClient.listBlobsFlat(options));

		return blobs.map((blob: BlobItem) => ({
			name: blob.name,
			size: blob.properties.contentLength,
			createdAt: blob.properties.createdOn,
			lastModified: blob.properties.lastModified
		}));
	}

	async checkBlobExists(blockBlobClient: BlockBlobClient, blobName: string) {
		if (!(await blockBlobClient.exists())) {
			this.logger.error(`blob ${blobName} does not exist`);
			throw new Error('blob does not exist');
		}
	}

	async downloadBlob(blobName: string): Promise<BlobDownloadResponseParsed> {
		const blockBlobClient = this.#getBlockBlobClient(blobName);
		await this.checkBlobExists(blockBlobClient, blobName);
		return await blockBlobClient.download();
	}

	async moveFolder(prefix: string, dbClient: PrismaClient) {
		const CONCURRENCY = 10;
		const destinationContainerName = 'document-service-uploads';

		const sourceContainer = this.blobServiceClient.getContainerClient(this.container);
		const destContainer = this.blobServiceClient.getContainerClient(destinationContainerName);

		if (!(await sourceContainer.exists())) {
			this.logger.info(`Source container '${this.container}' does not exist, nothing to move.`);
			return;
		}

		this.logger.info(
			`moveFolder - moving files with prefix: ${prefix} from '${this.container}' to '${destinationContainerName}'`
		);

		const executing = new Set();

		const schedule = async (blob: BlobItem) => {
			const task = (async () => {
				try {
					const sourceBlob = sourceContainer.getBlobClient(blob.name);
					const destBlob = destContainer.getBlobClient(`application/${blob.name}`);

					const copyJob = await destBlob.beginCopyFromURL(sourceBlob.url);
					const result = await copyJob.pollUntilDone();

					if (result.copyStatus !== 'success') {
						this.logger.error(
							{ blobName: blob.name, destinationBlobName: `application/${blob.name}`, copyStatus: result.copyStatus },
							`moveFolder - blob copy failed: ${blob.name}`
						);
						return;
					}

					await dbClient.document.updateMany({
						where: { blobName: blob.name },
						data: { blobName: `application/${blob.name}` }
					});

					this.logger.info(`Moved successfully: ${blob.name}`);
				} catch (error) {
					// log the problematic file and continue moving the remaining files
					this.logger.error(
						{ error, blobName: blob.name, destinationBlobName: `application/${blob.name}` },
						`moveFolder - failed to move blob, continuing: ${blob.name}`
					);
				}
			})();

			executing.add(task);
			task.finally(() => executing.delete(task));

			if (executing.size >= CONCURRENCY) {
				await Promise.race(executing);
			}
		};

		for await (const blob of sourceContainer.listBlobsFlat({ prefix: `${prefix}/` })) {
			await schedule(blob);
		}

		await Promise.all(executing);

		this.logger.info(
			`moveFolder completed - moved files with prefix: ${prefix} from '${this.container}' to '${destinationContainerName}'`
		);
	}
}
