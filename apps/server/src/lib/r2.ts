import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { R2_AUDIO_FILE_NAME_DELIMITER } from "@beatsync/shared";
import { config } from "dotenv";
import { existsSync, mkdirSync, unlinkSync, writeFileSync, readdirSync, statSync } from "fs";
import { join } from "path";
import sanitize from "sanitize-filename";

config();

const STORAGE_MODE = process.env.STORAGE_MODE || (process.env.S3_BUCKET_NAME ? 'r2' : 'local');

const S3_CONFIG = {
  BUCKET_NAME: process.env.S3_BUCKET_NAME!,
  PUBLIC_URL: process.env.S3_PUBLIC_URL!,
  ENDPOINT: process.env.S3_ENDPOINT!,
  ACCESS_KEY_ID: process.env.S3_ACCESS_KEY_ID!,
  SECRET_ACCESS_KEY: process.env.S3_SECRET_ACCESS_KEY!,
};

const LOCAL_UPLOAD_DIR = join(process.cwd(), "public", "uploads");

// Initialize S3 client only if in R2 mode
const r2Client = STORAGE_MODE === 'r2' ? new S3Client({
  region: "auto",
  endpoint: S3_CONFIG.ENDPOINT,
  credentials: {
    accessKeyId: S3_CONFIG.ACCESS_KEY_ID,
    secretAccessKey: S3_CONFIG.SECRET_ACCESS_KEY,
  },
}) : null as unknown as S3Client;

export interface AudioFileMetadata {
  roomId: string;
  fileName: string;
  originalName: string;
  contentType: string;
  fileSize: number;
  uploadedAt: string;
}

/**
 * Ensure local uploads directory exists
 */
function ensureLocalUploadsDir() {
  if (STORAGE_MODE === 'local' && !existsSync(LOCAL_UPLOAD_DIR)) {
    mkdirSync(LOCAL_UPLOAD_DIR, { recursive: true });
  }
}

/**
 * Create a consistent key for R2 storage
 */
export function createKey(roomId: string, fileName: string): string {
  // For local storage, we flat-map or keep structure. Let's keep structure but sanitize for FS.
  // S3 Key: room-123/song.mp3
  // Local Path: public/uploads/room-123/song.mp3
  return `room-${roomId}/${fileName}`;
}

export function getLocalPath(key: string): string {
  return join(LOCAL_UPLOAD_DIR, key);
}

/**
 * Generate a presigned URL for uploading audio files to R2
 * OR a direct upload URL for local mode
 */
export async function generatePresignedUploadUrl(
  roomId: string,
  fileName: string,
  contentType: string,
  expiresIn: number = 3600 // 1 hour
): Promise<string> {
  const key = createKey(roomId, fileName);

  if (STORAGE_MODE === 'local') {
    // For local mode, we return a URL that the client can PUT to.
    // This requires a handler in index.ts for PUT /upload/:roomId/:fileName
    // We'll construct a URL that points to our server.
    // Assuming server runs on the same host/port.
    const port = process.env.PORT || 8080;
    const protocol = process.env.PROTOCOL || 'http';
    const host = process.env.HOST || 'localhost';
    // We need to encode the key parts
    return `${protocol}://${host}:${port}/upload/put?key=${encodeURIComponent(key)}&type=${encodeURIComponent(contentType)}`;
  }

  const command = new PutObjectCommand({
    Bucket: S3_CONFIG.BUCKET_NAME,
    Key: key,
    ContentType: contentType,
    Metadata: {
      roomId,
      uploadedAt: new Date().toISOString(),
    },
  });

  return await getSignedUrl(r2Client, command, { expiresIn });
}

/**
 * Get the public URL for an audio file (if public access is enabled)
 */
export function getPublicAudioUrl(roomId: string, fileName: string): string {
  // URL encode the filename to handle special characters like #, ?, &, etc.
  const encodedFileName = encodeURIComponent(fileName);

  if (STORAGE_MODE === 'local') {
    const port = process.env.PORT || 8080;
    const protocol = process.env.PROTOCOL || 'http';
    const host = process.env.HOST || 'localhost';
    // Serve from static /uploads route
    return `${protocol}://${host}:${port}/uploads/room-${roomId}/${encodedFileName}`;
  }

  return `${S3_CONFIG.PUBLIC_URL}/room-${roomId}/${encodedFileName}`;
}

/**
 * Extract the R2 key from a public URL
 * @param url The public URL (e.g., https://cdn.example.com/room-123/song.mp3)
 * @returns The R2 key (e.g., room-123/song.mp3) or null if extraction fails
 */
export function extractKeyFromUrl(url: string): string | null {
  try {
    // Parse the URL to handle it properly
    const urlParts = new URL(url);

    // Extract the pathname and remove leading slash
    let pathWithoutLeadingSlash = urlParts.pathname.startsWith("/")
      ? urlParts.pathname.substring(1)
      : urlParts.pathname;

    // For local uploads: /uploads/room-123/song.mp3 -> room-123/song.mp3
    if (STORAGE_MODE === 'local' && pathWithoutLeadingSlash.startsWith('uploads/')) {
      pathWithoutLeadingSlash = pathWithoutLeadingSlash.substring('uploads/'.length);
    }

    // Decode URL-encoded parts
    // Split by '/' to decode each part separately (roomId and fileName)
    const keyParts = pathWithoutLeadingSlash.split("/");
    const decodedKeyParts = keyParts.map((part) => decodeURIComponent(part));
    const key = decodedKeyParts.join("/");

    return key;
  } catch (error) {
    console.error(`Failed to extract key from URL ${url}:`, error);
    return null;
  }
}

/**
 * Validate if an audio file exists in R2 by checking its URL
 * @param audioUrl The public URL of the audio file
 * @returns true if the file exists, false otherwise
 */
export async function validateAudioFileExists(
  audioUrl: string
): Promise<boolean> {
  try {
    // Extract the key from the public URL
    const key = extractKeyFromUrl(audioUrl);

    if (!key) {
      console.error(`Could not extract key from URL: ${audioUrl}`);
      return false;
    }

    if (STORAGE_MODE === 'local') {
      const localPath = getLocalPath(key);
      return existsSync(localPath);
    }

    // Perform HEAD request to check if object exists
    const command = new HeadObjectCommand({
      Bucket: S3_CONFIG.BUCKET_NAME,
      Key: key,
    });

    await r2Client.send(command);
    return true; // File exists
  } catch (error) {
    // console.error(`Error validating audio file ${audioUrl}:`);
    return false;
  }
}

/**
 * Generate a unique file name for audio uploads
 */
export function generateAudioFileName(originalName: string): string {
  // Extract extension
  const extension = originalName.split(".").pop() || "mp3";

  // Remove extension from name for processing
  const nameWithoutExt = originalName.replace(/\.[^/.]+$/, "");

  // Remove slashes from the original name
  const nameWithoutSlashes = nameWithoutExt.replace(/[\/\\]/g, "-");

  // Sanitize filename using the library
  let safeName = sanitize(nameWithoutSlashes, { replacement: "*" });

  // Truncate if too long (leave room for timestamp and extension)
  const maxNameLength = 400;
  if (safeName.length > maxNameLength) {
    safeName = safeName.substring(0, maxNameLength);
  }

  // Fallback if name becomes empty after sanitization
  if (!safeName) {
    safeName = "audio";
  }

  // Generate timestamp with date and random component
  const now = new Date();
  const dateStr = now.toISOString().replace(":", "-");

  return `${safeName}${R2_AUDIO_FILE_NAME_DELIMITER}${dateStr}.${extension}`;
}

/**
 * Validate R2 configuration
 */
export function validateR2Config(): { isValid: boolean; errors: string[] } {
  if (STORAGE_MODE === 'local') return { isValid: true, errors: [] };

  const errors: string[] = [];

  for (const [key, value] of Object.entries(S3_CONFIG)) {
    if (!value) {
      errors.push(`S3 CONFIG: ${key} is not defined`);
    }
  }

  return {
    isValid: errors.length === 0,
    errors,
  };
}

/**
 * List all objects with a given prefix
 * @param prefix The prefix to search for
 * @param options Configuration options
 * @param options.includeFolders Whether to include folder objects (0-byte objects ending with '/') - default false
 */
export async function listObjectsWithPrefix(
  prefix: string,
  options: { includeFolders?: boolean } = {}
) {
  if (STORAGE_MODE === 'local') {
    ensureLocalUploadsDir();
    // Naive recursive list for local implementation
    // This accepts "room-123/" as prefix
    // We'll walk the LOCAL_UPLOAD_DIR + prefix
    // Actually simple implementation: just look into `LOCAL_UPLOAD_DIR` and filter.
    // If prefix is "room-123/", we look in that folder.

    // This is a simplified implementation specifically for the BackupManager usage
    // usage: listObjectsWithPrefix(this.BACKUP_PREFIX) -> "state-backup/"
    // usage: listObjectsWithPrefix("room-") -> all rooms

    const results: { Key: string; Size: number; LastModified: Date }[] = [];

    // Helper to scan recursive
    function scan(dir: string, base: string) {
      if (!existsSync(dir)) return;
      const entries = readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = join(dir, entry.name);
        const relPath = join(base, entry.name).replace(/\\/g, '/'); // force forward slashes for keys

        if (entry.isDirectory()) {
          if (options.includeFolders) {
            results.push({ Key: relPath + '/', Size: 0, LastModified: new Date() });
          }
          scan(fullPath, relPath);
        } else {
          if (!relPath.startsWith(prefix) && !prefix.startsWith(relPath)) {
            // Rough check. If we are in recursive scan, we might be deeper.
          }
          // S3 list is "starts with prefix".
          if (relPath.startsWith(prefix)) {
            const stats = statSync(fullPath);
            results.push({ Key: relPath, Size: stats.size, LastModified: stats.mtime });
          }
        }
      }
    }

    scan(LOCAL_UPLOAD_DIR, "");
    return results;
  }

  try {
    const listCommand = new ListObjectsV2Command({
      Bucket: S3_CONFIG.BUCKET_NAME,
      Prefix: prefix,
    });

    const listResponse = await r2Client.send(listCommand);

    if (options.includeFolders) {
      // Return all objects including folders
      return listResponse.Contents?.filter((obj) => obj.Key);
    } else {
      // Filter out folder objects (GCS creates these, R2 doesn't)
      return listResponse.Contents?.filter(
        (obj) => obj.Key && !obj.Key.endsWith("/") && obj.Size && obj.Size > 0
      );
    }
  } catch (error) {
    console.error(`Failed to list objects with prefix "${prefix}":`, error);
    throw error;
  }
}

/**
 * Delete objects using batch delete API (faster for R2, not supported by GCS)
 */
async function deleteBatchObjects(
  objects: { Key: string }[]
): Promise<{ deletedCount: number; errors: string[] }> {
  // Not used in local mode (we route to deleteIndividualObjects logic usually or implement here)
  // But let's implement for completeness if called
  return deleteIndividualObjects(objects);
}

/**
 * Delete objects individually (slower but compatible with GCS)
 */
async function deleteIndividualObjects(
  objects: { Key: string }[]
): Promise<{ deletedCount: number; errors: string[] }> {
  if (STORAGE_MODE === 'local') {
    let deletedCount = 0;
    const errors: string[] = [];
    for (const obj of objects) {
      try {
        await deleteObject(obj.Key);
        deletedCount++;
      } catch (e) {
        errors.push(`Failed to delete ${obj.Key}: ${e}`);
      }
    }
    return { deletedCount, errors };
  }

  let deletedCount = 0;
  const errors: string[] = [];

  for (const obj of objects) {
    try {
      await deleteObject(obj.Key);
      deletedCount++;
    } catch (error) {
      errors.push(`Failed to delete ${obj.Key}: ${error}`);
    }
  }

  return { deletedCount, errors };
}

/**
 * Delete all objects with a given prefix
 * Tries batch delete first, falls back to individual deletes for GCS compatibility
 */
export async function deleteObjectsWithPrefix(
  prefix: string = ""
): Promise<{ deletedCount: number }> {
  if (STORAGE_MODE === 'local') {
    // Local implementation
    const objects = await listObjectsWithPrefix(prefix, { includeFolders: true });
    if (!objects || objects.length === 0) return { deletedCount: 0 };

    // Sort reverse alpha to delete files before folders? No, just delete files first then folders.
    // Actually listObjectsWithPrefix returns folders too.
    // `fs.rm` with recursive: true handles folders.
    // But we have a list of Keys.
    // Let's just use deleteIndividualObjects which calls deleteObject.
    const objectsToDelete = objects.map(o => ({ Key: o.Key! }));
    const result = await deleteIndividualObjects(objectsToDelete);
    return { deletedCount: result.deletedCount };

  }

  try {
    const objects = await listObjectsWithPrefix(prefix, {
      includeFolders: true,
    }); // Include folders for deletion

    if (!objects || objects.length === 0) {
      console.log(`No objects found with prefix "${prefix}"`);
      return { deletedCount: 0 };
    }

    // Prepare objects for deletion
    const objectsToDelete = objects.map((obj) => ({
      Key: obj.Key!,
    }));

    try {
      // Try batch delete first (faster for R2)
      const batchResult = await deleteBatchObjects(objectsToDelete);

      // If there were no errors, return success
      if (batchResult.errors.length === 0) {
        return { deletedCount: batchResult.deletedCount };
      }

      // If there were errors but some succeeded, log and return partial success
      if (batchResult.deletedCount > 0) {
        console.warn(
          `Batch delete partially succeeded: ${batchResult.deletedCount} deleted, ${batchResult.errors.length} errors`
        );
        batchResult.errors.forEach((error) => console.warn(error));
        return { deletedCount: batchResult.deletedCount };
      }

      // If batch failed completely, throw to trigger fallback
      throw new Error(`Batch delete failed: ${batchResult.errors[0]}`);
    } catch (error) {
      // Check if this is a GCS "NotImplemented" error
      if (
        (error instanceof Error && error.message.includes("NotImplemented")) ||
        (error &&
          typeof error === "object" &&
          "Code" in error &&
          error.Code === "NotImplemented")
      ) {
        console.log(
          `Batch delete not supported, falling back to individual deletes...`
        );
        const individualResult = await deleteIndividualObjects(objectsToDelete);

        if (individualResult.errors.length > 0) {
          console.warn(
            `Individual delete had ${individualResult.errors.length} errors:`
          );
          individualResult.errors.forEach((error) => console.warn(error));
        }

        return { deletedCount: individualResult.deletedCount };
      }

      // Re-throw other errors
      throw error;
    }
  } catch (error) {
    const errorMessage = `Failed to delete objects with prefix "${prefix}": ${error}`;
    console.error(errorMessage);
    throw new Error(errorMessage);
  }
}

/**
 * Upload a file to R2
 */
export async function uploadFile(
  filePath: string,
  roomId: string,
  fileName: string
): Promise<string> {
  const key = createKey(roomId, fileName);

  if (STORAGE_MODE === 'local') {
    ensureLocalUploadsDir();
    const targetPath = getLocalPath(key);
    const targetDir = join(targetPath, '..'); // dirname
    if (!existsSync(targetDir)) mkdirSync(targetDir, { recursive: true });

    const file = Bun.file(filePath);
    await Bun.write(targetPath, file);
    return getPublicAudioUrl(roomId, fileName);
  }

  // Read file with Bun - it automatically detects content type
  const file = Bun.file(filePath);
  const buffer = await file.arrayBuffer();

  // Upload to R2
  const command = new PutObjectCommand({
    Bucket: S3_CONFIG.BUCKET_NAME,
    Key: key,
    Body: new Uint8Array(buffer),
    ContentType: file.type || "audio/mpeg", // Fallback if detection fails
  });

  await r2Client.send(command);

  // Return public URL
  return getPublicAudioUrl(roomId, fileName);
}

/**
 * Upload bytes directly to R2 without creating a temporary file
 */
export async function uploadBytes(
  bytes: Uint8Array | ArrayBuffer,
  roomId: string,
  fileName: string,
  contentType: string = "audio/mpeg"
): Promise<string> {
  const key = createKey(roomId, fileName);

  const body = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes;

  if (STORAGE_MODE === 'local') {
    ensureLocalUploadsDir();
    const targetPath = getLocalPath(key);
    const targetDir = join(targetPath, '..');
    if (!existsSync(targetDir)) mkdirSync(targetDir, { recursive: true });

    await Bun.write(targetPath, body);
    return getPublicAudioUrl(roomId, fileName);
  }

  // Upload to R2
  const command = new PutObjectCommand({
    Bucket: S3_CONFIG.BUCKET_NAME,
    Key: key,
    Body: body,
    ContentType: contentType,
  });

  await r2Client.send(command);

  // Return public URL
  return getPublicAudioUrl(roomId, fileName);
}

/**
 * Upload JSON data to R2
 */
export async function uploadJSON(key: string, data: object): Promise<void> {
  const jsonData = JSON.stringify(data, null, 2);

  if (STORAGE_MODE === 'local') {
    ensureLocalUploadsDir();
    const targetPath = getLocalPath(key);
    const targetDir = join(targetPath, '..');
    if (!existsSync(targetDir)) mkdirSync(targetDir, { recursive: true });
    await Bun.write(targetPath, jsonData);
    return;
  }

  const command = new PutObjectCommand({
    Bucket: S3_CONFIG.BUCKET_NAME,
    Key: key,
    Body: jsonData,
    ContentType: "application/json",
  });

  await r2Client.send(command);
}

/**
 * Download and parse JSON data from R2
 */
export async function downloadJSON<T = any>(key: string): Promise<T | null> {
  if (STORAGE_MODE === 'local') {
    const targetPath = getLocalPath(key);
    if (!existsSync(targetPath)) return null;
    try {
      const file = Bun.file(targetPath);
      const content = await file.text();
      return JSON.parse(content) as T;
    } catch (e) {
      console.error("Failed to read local JSON:", e);
      return null;
    }
  }

  try {
    const command = new GetObjectCommand({
      Bucket: S3_CONFIG.BUCKET_NAME,
      Key: key,
    });

    const response = await r2Client.send(command);
    const jsonData = await response.Body?.transformToString();

    if (!jsonData) {
      return null;
    }

    return JSON.parse(jsonData) as T;
  } catch (error) {
    console.error(`Failed to download JSON from ${key}:`, error);
    return null;
  }
}

/**
 * Get the latest file with a given prefix (sorted by key name) lexically:
 * Year 2024 > 2023
 * Month 12 > 01
 * Day 31 > 01
 * Time 235959 > 000000
 */
export async function getLatestFileWithPrefix(
  prefix: string
): Promise<string | null> {
  const objects = await listObjectsWithPrefix(prefix);

  if (!objects || objects.length === 0) {
    return null;
  }

  // Sort by key name (descending) to get the latest
  const sorted = objects
    .filter((obj) => obj.Key)
    .sort((a, b) => (b.Key || "").localeCompare(a.Key || ""));

  return sorted[0]?.Key || null;
}

/**
 * Delete a single object from R2
 */
export async function deleteObject(key: string): Promise<void> {
  if (STORAGE_MODE === 'local') {
    const targetPath = getLocalPath(key);
    if (existsSync(targetPath)) {
      // Check if directory?
      const stats = statSync(targetPath);
      if (stats.isDirectory()) {
        // Not standard usage but for robustness
        // fs.rmSync(targetPath, { recursive: true, force: true });
      } else {
        unlinkSync(targetPath);
      }
    }
    return;
  }

  const command = new DeleteObjectCommand({
    Bucket: S3_CONFIG.BUCKET_NAME,
    Key: key,
  });

  await r2Client.send(command);
}

/**
 * Get all files with a prefix, sorted by key name (newest first)
 */
export async function getSortedFilesWithPrefix(
  prefix: string,
  extension?: string
): Promise<string[]> {
  const objects = await listObjectsWithPrefix(prefix);

  if (!objects || objects.length === 0) {
    return [];
  }

  return objects
    .filter((obj) => {
      if (!obj.Key) return false;
      if (extension && !obj.Key.endsWith(extension)) return false;
      return true;
    })
    .sort((a, b) => (b.Key || "").localeCompare(a.Key || ""))
    .map((obj) => obj.Key!);
}

export interface OrphanedRoomInfo {
  roomId: string;
  fileCount: number;
}

export interface OrphanCleanupResult {
  orphanedRooms: OrphanedRoomInfo[];
  totalRooms: number;
  totalFiles: number;
  deletedFiles?: number;
  errors?: string[];
}

/**
 * Clean up orphaned rooms that exist in R2 but not in server memory
 */
export async function cleanupOrphanedRooms(
  activeRoomIds: Set<string>,
  performDeletion: boolean = false
): Promise<OrphanCleanupResult> {
  const result: OrphanCleanupResult = {
    orphanedRooms: [],
    totalRooms: 0,
    totalFiles: 0,
    deletedFiles: 0,
    errors: [],
  };

  try {
    // Validate R2 configuration
    const r2Config = validateR2Config();
    if (!r2Config.isValid) {
      throw new Error(
        `R2 configuration is invalid: ${r2Config.errors.join(", ")}`
      );
    }

    const roomObjects = await listObjectsWithPrefix("room-");

    if (!roomObjects || roomObjects.length === 0) {
      console.log("  ✅ No room objects found in R2. Nothing to clean up!");
      return result;
    }

    console.log(`  Found ${roomObjects.length} room objects in R2`);

    // Group objects by room
    const roomsInR2 = new Map<string, string[]>();

    roomObjects.forEach((obj) => {
      if (obj.Key) {
        const match = obj.Key.match(/^room-([^\/]+)\//);
        if (match) {
          const roomId = match[1];
          if (!roomsInR2.has(roomId)) {
            roomsInR2.set(roomId, []);
          }
          roomsInR2.get(roomId)!.push(obj.Key);
        }
      }
    });

    console.log(`  📁 Found ${roomsInR2.size} unique rooms in R2`);
    console.log(
      `  🏃 Found ${activeRoomIds.size} active rooms in server memory`
    );

    // Identify orphaned rooms
    const orphanedRooms: string[] = [];

    roomsInR2.forEach((files, roomId) => {
      if (!activeRoomIds.has(roomId)) {
        orphanedRooms.push(roomId);
        result.orphanedRooms.push({
          roomId,
          fileCount: files.length,
        });
      }
    });

    result.totalRooms = orphanedRooms.length;

    if (orphanedRooms.length === 0) {
      return result;
    }

    console.log(
      `  🗑️  Found ${orphanedRooms.length} orphaned rooms to clean up`
    );

    // Calculate total files to be deleted
    orphanedRooms.forEach((roomId) => {
      result.totalFiles += roomsInR2.get(roomId)?.length || 0;
    });

    console.log(`  📊 Total files to delete: ${result.totalFiles}`);

    // Delete orphaned rooms if requested
    if (performDeletion) {
      console.log("  🚀 Starting deletion process...");

      let totalDeleted = 0;

      for (const roomId of orphanedRooms) {
        try {
          const deleteResult = await deleteObjectsWithPrefix(`room-${roomId}`);
          console.log(
            `    ✅ Deleted room-${roomId}: ${deleteResult.deletedCount} files`
          );
          totalDeleted += deleteResult.deletedCount;
        } catch (error) {
          const errorMsg = `Failed to delete room-${roomId}: ${error}`;
          console.error(`    ❌ ${errorMsg}`);
          result.errors!.push(errorMsg);
        }
      }

      result.deletedFiles = totalDeleted;
      console.log(`  ✨ Cleanup complete! Files deleted: ${totalDeleted}`);
    } else {
      console.log("  ⚠️  DRY RUN MODE - No files were deleted");
    }

    return result;
  } catch (error) {
    console.error("❌ Orphaned room cleanup failed:", error);
    throw error;
  }
}
