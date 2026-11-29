import { S3Client, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import type { StorageConfig } from './config';

// Object keys for a video's HLS output, relative to the HLS bucket. The database stores the
// playlist key, never a URL: media-service turns keys into short-lived URLs at playback
// time (ADR 0005), so nothing here depends on a host name or on the bucket being public.
export const hlsObjectKey = (videoId: string, file: string): string => `${videoId}/${file}`;
export const hlsPlaylistKey = (videoId: string): string => hlsObjectKey(videoId, 'playlist.m3u8');

export function createS3Client(storage: StorageConfig): S3Client {
  return new S3Client({
    region: storage.region,
    ...(storage.endpoint && { endpoint: storage.endpoint, forcePathStyle: true }),
    credentials: {
      accessKeyId: storage.accessKeyId,
      secretAccessKey: storage.secretAccessKey,
    },
  });
}

// Download the raw video from object storage to the worker's local disk
export async function downloadVideo(s3: S3Client, bucket: string, fileKey: string, downloadPath: string) {
  console.log(`Downloading ${fileKey} from ${bucket}...`);
  const response = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: fileKey }));
  if (!(response.Body instanceof Readable)) throw new Error('Failed to fetch video body from S3');

  await pipeline(response.Body, fs.createWriteStream(downloadPath));
  console.log(`Download complete: ${downloadPath}`);
}

// Upload the generated .m3u8 and .ts chunks back to object storage
export async function uploadHlsFolder(s3: S3Client, bucket: string, folderPath: string, videoId: string) {
  console.log(`Uploading HLS chunks for ${videoId} to ${bucket}...`);
  const files = fs.readdirSync(folderPath);

  for (const file of files) {
    const filePath = path.join(folderPath, file);

    // Set proper content types for video streaming
    const contentType = file.endsWith('.m3u8')
      ? 'application/vnd.apple.mpegurl'
      : 'video/MP2T';

    await s3.send(new PutObjectCommand({
      Bucket: bucket,
      Key: hlsObjectKey(videoId, file),
      Body: fs.createReadStream(filePath),
      ContentType: contentType,
    }));
  }
  console.log(`Uploaded ${files.length} HLS files for ${videoId}!`);
}
