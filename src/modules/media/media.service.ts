import { Injectable, Logger, BadRequestException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { createClient, SupabaseClient } from "@supabase/supabase-js";
import * as fs from "fs";
import * as path from "path";

export interface UploadResult {
  url: string;
  filename: string;
  mimetype: string;
  size: number;
}

@Injectable()
export class MediaService {
  private readonly logger = new Logger(MediaService.name);
  private supabase: SupabaseClient | null = null;
  private supabaseClientUrl: string | null = null;
  private supabasePublicUrl: string | null = null;
  private siteUrl: string | null = null;
  private bucket: string;
  private bucketVerified = false;

  constructor(private configService: ConfigService) {
    const supabaseUrl = this.configService.get<string>("SUPABASE_URL")?.trim();
    const supabaseInternalUrl = this.configService.get<string>("SUPABASE_INTERNAL_URL")?.trim();
    const supabasePublicUrl = this.configService.get<string>("SUPABASE_PUBLIC_URL")?.trim();
    const supabaseKey = this.configService.get<string>("SUPABASE_SERVICE_ROLE_KEY")?.trim();
    this.bucket = this.configService.get<string>("SUPABASE_STORAGE_BUCKET")?.trim() || "properties";
    this.siteUrl = this.configService.get<string>("SITE_URL")?.trim()?.replace(/\/$/, "") || null;

    const clientUrl = supabaseInternalUrl || supabaseUrl;
    if (clientUrl && supabaseKey && !clientUrl.includes("your-project")) {
      this.supabaseClientUrl = clientUrl.replace(/\/$/, "");
      this.supabasePublicUrl = (supabasePublicUrl || supabaseUrl || clientUrl).replace(/\/$/, "");
      this.supabase = createClient(this.supabaseClientUrl, supabaseKey);
      this.logger.log(`Initialized Supabase Storage client (${this.supabaseClientUrl}) for bucket "${this.bucket}".`);
    } else {
      this.logger.warn("Supabase credentials not set or placeholder detected. Falling back to local file storage in public/uploads.");
    }
  }

  private async ensureBucket(): Promise<void> {
    if (!this.supabase || this.bucketVerified) return;

    const { data: buckets, error: listError } = await this.supabase.storage.listBuckets();
    if (!listError && buckets?.some((b) => b.name === this.bucket || b.id === this.bucket)) {
      this.bucketVerified = true;
      return;
    }

    const { error: createError } = await this.supabase.storage.createBucket(this.bucket, {
      public: true,
    });

    if (createError && !createError.message?.toLowerCase().includes("already exists")) {
      this.logger.warn(`Could not auto-create bucket "${this.bucket}": ${createError.message}`);
    } else {
      this.logger.log(`Ensured Supabase Storage bucket "${this.bucket}" exists and is public.`);
      this.bucketVerified = true;
    }
  }

  private saveToLocalStorage(
    file: Express.Multer.File,
    folder: string,
    timestamp: number,
    cleanFileName: string,
  ): UploadResult {
    const uploadDir = path.join(process.cwd(), "public", "uploads", folder);
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }

    const localFileName = `${timestamp}-${cleanFileName}`;
    const filePath = path.join(uploadDir, localFileName);
    fs.writeFileSync(filePath, file.buffer);

    const relativePath = `/uploads/${folder}/${localFileName}`;
    return {
      url: this.siteUrl ? `${this.siteUrl}${relativePath}` : relativePath,
      filename: localFileName,
      mimetype: file.mimetype,
      size: file.size,
    };
  }

  async uploadFile(file: Express.Multer.File, folder = "properties"): Promise<UploadResult> {
    if (!file) {
      throw new BadRequestException("لم يتم توفير أي ملف للرفع");
    }

    const timestamp = Date.now();
    const cleanFileName = file.originalname.replace(/[^a-zA-Z0-9.\-_]/g, "_");
    const uniqueKey = `${folder}/${timestamp}-${cleanFileName}`;

    // 1. If Supabase configured, upload to Supabase Storage
    if (this.supabase) {
      try {
        await this.ensureBucket();

        let { error } = await this.supabase.storage
          .from(this.bucket)
          .upload(uniqueKey, file.buffer, {
            contentType: file.mimetype,
            upsert: false,
          });

        if (error && error.message?.toLowerCase().includes("not found")) {
          this.bucketVerified = false;
          await this.ensureBucket();
          const retry = await this.supabase.storage
            .from(this.bucket)
            .upload(uniqueKey, file.buffer, {
              contentType: file.mimetype,
              upsert: false,
            });
          error = retry.error;
        }

        if (error) {
          this.logger.error(`Supabase upload failed (${error.message}). Falling back to local persistent storage.`);
          return this.saveToLocalStorage(file, folder, timestamp, cleanFileName);
        }

        const { data: publicUrlData } = this.supabase.storage
          .from(this.bucket)
          .getPublicUrl(uniqueKey);

        let publicUrl = publicUrlData.publicUrl;
        if (
          this.supabaseClientUrl &&
          this.supabasePublicUrl &&
          this.supabaseClientUrl !== this.supabasePublicUrl &&
          publicUrl.startsWith(this.supabaseClientUrl)
        ) {
          publicUrl = this.supabasePublicUrl + publicUrl.slice(this.supabaseClientUrl.length);
        }

        return {
          url: publicUrl,
          filename: uniqueKey,
          mimetype: file.mimetype,
          size: file.size,
        };
      } catch (err: any) {
        this.logger.error(`Error uploading to Supabase (${err?.message || err}). Falling back to local persistent storage.`);
        return this.saveToLocalStorage(file, folder, timestamp, cleanFileName);
      }
    }

    // 2. Fallback to local storage (e.g. during local offline dev)
    return this.saveToLocalStorage(file, folder, timestamp, cleanFileName);
  }

  async uploadMultipleFiles(files: Express.Multer.File[], folder = "properties"): Promise<UploadResult[]> {
    if (!files || files.length === 0) {
      throw new BadRequestException("لم يتم توفير أي ملفات للرفع");
    }

    const results: UploadResult[] = [];
    for (const file of files) {
      const res = await this.uploadFile(file, folder);
      results.push(res);
    }
    return results;
  }
}
