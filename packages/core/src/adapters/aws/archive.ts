import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { ArchiveStore } from "../../ports/index.ts";

export class AwsArchiveStore implements ArchiveStore {
  private readonly bucket: string;
  private readonly s3: S3Client;

  constructor(bucket: string, s3 = new S3Client({})) {
    this.bucket = bucket;
    this.s3 = s3;
  }

  async put(key: string, body: Uint8Array) {
    await this.s3.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body }));
  }
}
