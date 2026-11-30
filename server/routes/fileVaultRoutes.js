const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const stream = require('stream');
const multer = require('multer');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

const FileVault = require('../models/FileVault');
const VaultTempChunk = require('../models/VaultTempChunk');
const { authenticateAdmin, authorizeRoles, JWT_SECRET } = require('../middleware/auth');

// Storage Directories
const UPLOADS_ROOT = process.env.VERCEL
  ? path.join(os.tmpdir(), 'classtech_vault')
  : path.join(__dirname, '../uploads');
const VAULT_DIR = path.join(UPLOADS_ROOT, 'vault');
const TEMP_CHUNKS_DIR = path.join(UPLOADS_ROOT, 'temp_chunks');

// Ensure base directories exist if writable
try {
  if (!fs.existsSync(VAULT_DIR)) {
    fs.mkdirSync(VAULT_DIR, { recursive: true });
  }
  if (!fs.existsSync(TEMP_CHUNKS_DIR)) {
    fs.mkdirSync(TEMP_CHUNKS_DIR, { recursive: true });
  }
} catch (e) {
  console.warn('Vault directory initialization notice:', e.message);
}

// Multer memory storage for chunk buffers (up to 15MB per chunk)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
});

// GridFS Bucket accessor
let gridfsBucket = null;
function getGridFSBucket() {
  if (!gridfsBucket && mongoose.connection.readyState === 1 && mongoose.connection.db) {
    gridfsBucket = new mongoose.mongo.GridFSBucket(mongoose.connection.db, {
      bucketName: 'vault_files',
    });
  }
  return gridfsBucket;
}

// Helper to authenticate token from Bearer header or query param
const verifySuperAdminOrToken = async (req, res, next) => {
  try {
    let token = null;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.split(' ')[1];
    } else if (req.query.token) {
      token = req.query.token;
    }

    if (!token) {
      return res.status(401).json({ success: false, message: 'Authentication token required.' });
    }

    const decoded = jwt.verify(token, JWT_SECRET);
    if (!['superadmin', 'owner', 'admin'].includes(decoded.role)) {
      return res.status(403).json({ success: false, message: 'SuperAdmin privilege required.' });
    }

    req.user = decoded;
    next();
  } catch (err) {
    return res.status(401).json({ success: false, message: 'Invalid or expired token.', error: err.message });
  }
};

const GRIDFS_CHUNK_SIZE = 262144; // 256 KB (exact divisor of 0.5MB, 1MB, 2MB, 3MB chunks)
let gridfsIndexesEnsured = false;

async function ensureGridFSIndexes(db) {
  if (gridfsIndexesEnsured || !db) return;
  try {
    await Promise.all([
      db.collection('vault_files.chunks').createIndex({ files_id: 1, n: 1 }, { unique: true, background: true }),
      db.collection('vault_files.files').createIndex({ filename: 1, uploadDate: 1 }, { background: true }),
    ]);
    gridfsIndexesEnsured = true;
  } catch (_) {}
}

function getGridfsIdForUpload(uploadId) {
  const hex24 = crypto.createHash('md5').update(`vault_gridfs_${uploadId}`).digest('hex').slice(0, 24);
  return new mongoose.Types.ObjectId(hex24);
}

// Helper: Purge orphaned GridFS chunks and stale temp chunks
async function purgeOrphanedStorage(preserveGridfsId = null) {
  try {
    const db = mongoose.connection.db;
    if (!db) return;

    // 1. Delete all legacy temp chunks
    await db.collection('vaulttempchunks').deleteMany({});

    // 2. Delete any abandoned in-progress GridFS uploads older than 15 minutes
    const fifteenMinsAgo = new Date(Date.now() - 15 * 60 * 1000);
    await db.collection('vault_files.files').deleteMany({
      'metadata.uploadStatus': 'uploading',
      uploadDate: { $lt: fifteenMinsAgo },
    });

    // 3. Delete any GridFS chunks whose parent file document no longer exists
    const validFiles = await db.collection('vault_files.files').find({}, { projection: { _id: 1 } }).toArray();
    const validIds = validFiles.map((f) => f._id);
    if (preserveGridfsId && !validIds.some((id) => id.equals(preserveGridfsId))) {
      validIds.push(preserveGridfsId);
    }
    await db.collection('vault_files.chunks').deleteMany({ files_id: { $nin: validIds } });
  } catch (err) {
    console.warn('Orphan storage cleanup notice:', err.message);
  }
}

// Helper: Resolve existing file on disk across multiple candidate paths
function resolveLocalPath(file) {
  if (!file) return null;
  const candidates = [
    file.filePath,
    path.join(VAULT_DIR, file.storedName),
    path.join(__dirname, '../uploads/vault', file.storedName),
    path.join(os.tmpdir(), 'classtech_vault', 'vault', file.storedName),
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

// Conditional middleware: parse raw application/octet-stream directly (zero Multer overhead) or fallback to Multer for multipart/form-data
const rawChunkParser = express.raw({ type: 'application/octet-stream', limit: '15mb' });
const parseChunkPayload = (req, res, next) => {
  const ct = (req.headers['content-type'] || '').toLowerCase();
  if (ct.includes('application/octet-stream')) {
    return rawChunkParser(req, res, next);
  }
  if (ct.includes('multipart/form-data')) {
    return upload.single('chunkFile')(req, res, next);
  }
  return next();
};

/**
 * @route   POST /api/vault/chunk-upload
 * @desc    High-speed parallel-capable direct-to-GridFS chunk upload.
 *          Supports raw binary (application/octet-stream), multipart/form-data, and base64 JSON.
 * @access  SuperAdmin / Owner / Admin
 */
router.post(
  '/chunk-upload',
  verifySuperAdminOrToken,
  parseChunkPayload,
  async (req, res) => {
    let activeGridfsId = null;
    try {
      const meta = { ...(req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body) ? req.body : {}), ...req.query };
      const {
        uploadId,
        fileName,
        fileSize,
        chunkIndex,
        totalChunks,
        chunkSizeBytes,
        chunkBase64,
        description = '',
      } = meta;

      if (!uploadId || !fileName || chunkIndex === undefined || !totalChunks) {
        return res.status(400).json({
          success: false,
          message: 'Missing required chunk metadata: uploadId, fileName, chunkIndex, totalChunks.',
        });
      }

      const index = parseInt(chunkIndex, 10);
      const total = parseInt(totalChunks, 10);
      const totalSize = parseInt(fileSize, 10) || 0;

      // Extract chunk buffer (raw binary body, Multer multipart buffer, or Base64)
      let chunkBuffer = null;
      if (Buffer.isBuffer(req.body) && req.body.length > 0) {
        chunkBuffer = req.body;
      } else if (req.file && req.file.buffer) {
        chunkBuffer = req.file.buffer;
      } else if (chunkBase64) {
        const cleanBase64 = chunkBase64.replace(/^data:.*?;base64,/, '');
        chunkBuffer = Buffer.from(cleanBase64, 'base64');
      }

      if (!chunkBuffer || chunkBuffer.length === 0) {
        return res.status(400).json({
          success: false,
          message: `Chunk ${index} contains no data. Ensure raw binary body, chunkFile, or chunkBase64 is provided.`,
        });
      }

      const db = mongoose.connection.db;
      if (!db) {
        return res.status(503).json({
          success: false,
          message: 'Database connection is not ready.',
        });
      }

      // Fire-and-forget index verification (non-blocking on hot upload path)
      ensureGridFSIndexes(db).catch(() => {});

      const gridfsId = getGridfsIdForUpload(uploadId);
      activeGridfsId = gridfsId;

      const ext = path.extname(fileName).toLowerCase();
      const safeBase = path.basename(fileName, ext).replace(/[^a-zA-Z0-9_\-\.]/g, '_');

      // On first chunk (index === 0), initialize GridFS file header without blocking on collection scans
      if (index === 0) {
        const storedName = `vault_${Date.now()}_${safeBase}${ext}`;
        await db.collection('vault_files.files').replaceOne(
          { _id: gridfsId },
          {
            _id: gridfsId,
            length: totalSize || chunkBuffer.length,
            chunkSize: GRIDFS_CHUNK_SIZE,
            uploadDate: new Date(),
            filename: storedName,
            contentType: req.file?.mimetype || 'application/octet-stream',
            metadata: {
              uploadId,
              uploadStatus: 'uploading',
              uploadChunkSize: chunkBuffer.length,
              fileName,
              fileSize: totalSize || chunkBuffer.length,
              uploadedBy: req.user?.id,
              description,
            },
          },
          { upsert: true }
        );
      }

      // Compute exact starting 256KB GridFS sub-chunk index (n) for this upload chunk
      const configuredChunkBytes =
        parseInt(chunkSizeBytes, 10) ||
        (index < total - 1
          ? chunkBuffer.length
          : total > 1
            ? Math.round((totalSize - chunkBuffer.length) / (total - 1))
            : chunkBuffer.length);

      const startN = Math.floor((index * configuredChunkBytes) / GRIDFS_CHUNK_SIZE);

      // Slice chunkBuffer into 256KB GridFS chunks and insert via ultra-fast unordered batch insert
      const chunkDocs = [];
      let subIndex = 0;
      for (let offset = 0; offset < chunkBuffer.length; offset += GRIDFS_CHUNK_SIZE) {
        const slice = chunkBuffer.subarray(offset, Math.min(offset + GRIDFS_CHUNK_SIZE, chunkBuffer.length));
        const n = startN + subIndex;
        chunkDocs.push({
          files_id: gridfsId,
          n,
          data: new mongoose.mongo.Binary(slice),
        });
        subIndex++;
      }

      const isRetryAttempt = parseInt(req.query?.a, 10) > 1;
      if (isRetryAttempt) {
        const bulkOps = chunkDocs.map((doc) => ({
          replaceOne: {
            filter: { files_id: doc.files_id, n: doc.n },
            replacement: doc,
            upsert: true,
          },
        }));
        await db.collection('vault_files.chunks').bulkWrite(bulkOps, { ordered: false });
      } else {
        try {
          await db.collection('vault_files.chunks').insertMany(chunkDocs, { ordered: false });
        } catch (insertErr) {
          const bulkOps = chunkDocs.map((doc) => ({
            replaceOne: {
              filter: { files_id: doc.files_id, n: doc.n },
              replacement: doc,
              upsert: true,
            },
          }));
          await db.collection('vault_files.chunks').bulkWrite(bulkOps, { ordered: false });
        }
      }

      // Check if this was the final finalizing chunk
      if (index === total - 1) {
        const expectedGridChunks = totalSize > 0 ? Math.ceil(totalSize / GRIDFS_CHUNK_SIZE) : chunkDocs.length;
        const actualGridChunks = await db.collection('vault_files.chunks').countDocuments({ files_id: gridfsId });

        if (actualGridChunks < expectedGridChunks) {
          return res.status(409).json({
            success: false,
            isComplete: false,
            message: `Upload incomplete: received ${actualGridChunks} of ${expectedGridChunks} sub-chunks. Please retry the upload from the beginning.`,
          });
        }

        // Retrieve or finalize the vault_files.files metadata record
        const existingFileDoc = await db.collection('vault_files.files').findOne({ _id: gridfsId });
        const storedName = existingFileDoc?.filename || `vault_${Date.now()}_${safeBase}${ext}`;
        const finalSize = totalSize || chunkBuffer.length;

        await db.collection('vault_files.files').replaceOne(
          { _id: gridfsId },
          {
            _id: gridfsId,
            length: finalSize,
            chunkSize: GRIDFS_CHUNK_SIZE,
            uploadDate: new Date(),
            filename: storedName,
            contentType: existingFileDoc?.contentType || req.file?.mimetype || 'application/octet-stream',
            metadata: {
              uploadId,
              uploadStatus: 'ready',
              fileName,
              fileSize: finalSize,
              uploadedBy: req.user?.id,
              description,
            },
          },
          { upsert: true }
        );

        // Create Mongoose record in FileVault
        const fileRecord = await FileVault.create({
          fileName,
          storedName,
          filePath: `gridfs://${storedName}`,
          fileSize: finalSize,
          mimeType: req.file?.mimetype || 'application/octet-stream',
          extension: ext || '.bin',
          totalChunks: total,
          chunkSize: configuredChunkBytes,
          uploadFormat: chunkBase64 ? 'base64' : 'binary',
          uploadedBy: req.user?.id,
          uploadedByName: req.user?.username || req.user?.name || 'SuperAdmin',
          gridfsId,
          storageType: 'gridfs',
          status: 'Ready',
          description,
        });

        return res.status(201).json({
          success: true,
          isComplete: true,
          message: `File '${fileName}' successfully stored permanently in Vault!`,
          file: fileRecord,
        });
      }

      // Intermediate chunk stored directly in GridFS
      return res.json({
        success: true,
        isComplete: false,
        chunkIndex: index,
        totalChunks: total,
        uploadedBytes: chunkBuffer.length,
        message: `Chunk ${index + 1}/${total} received successfully.`,
      });
    } catch (err) {
      console.error('Chunk Upload Error:', err);
      return res.status(500).json({
        success: false,
        message: 'Failed to process file chunk.',
        error: err.message,
      });
    }
  }
);

/**
 * @route   GET /api/vault/files
 * @desc    List all files in the SuperAdmin Vault with search, status, & stats
 * @access  SuperAdmin Only
 */
router.get('/files', authenticateAdmin, authorizeRoles('superadmin', 'owner', 'admin'), async (req, res) => {
  try {
    const { search, extension, page = 1, limit = 50 } = req.query;
    const query = {};

    if (search) {
      query.fileName = { $regex: search, $options: 'i' };
    }
    if (extension) {
      query.extension = extension.toLowerCase();
    }

    const total = await FileVault.countDocuments(query);
    const files = await FileVault.find(query)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(parseInt(limit, 10));

    // Calculate vault storage stats
    const statsAgg = await FileVault.aggregate([
      {
        $group: {
          _id: null,
          totalBytes: { $sum: '$fileSize' },
          totalDownloads: { $sum: '$downloadCount' },
          count: { $sum: 1 },
        },
      },
    ]);

    const stats = statsAgg[0] || { totalBytes: 0, totalDownloads: 0, count: 0 };

    res.json({
      success: true,
      files,
      pagination: {
        total,
        page: parseInt(page, 10),
        pages: Math.ceil(total / limit),
      },
      stats: {
        totalFiles: stats.count,
        totalStorageBytes: stats.totalBytes,
        totalDownloads: stats.totalDownloads,
      },
    });
  } catch (err) {
    console.error('List Vault Files Error:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch vault files.', error: err.message });
  }
});

/**
 * @route   GET /api/vault/download/:id
 * @desc    Stream download file of ANY size using multi-tier storage:
 *          1. Local Disk Cache (fastest)
 *          2. MongoDB GridFS Cloud Storage (permanent across all serverless restarts & environments)
 * @access  SuperAdmin Only (Accepts Bearer header or ?token=)
 */
router.get('/download/:id', verifySuperAdminOrToken, async (req, res) => {
  try {
    const file = await FileVault.findById(req.params.id);
    if (!file) {
      return res.status(404).json({ success: false, message: 'Requested file not found in Vault.' });
    }

    // Tier 1: Check if physical file exists on local disk
    const localPath = resolveLocalPath(file);
    if (localPath) {
      const stat = await fs.promises.stat(localPath);

      res.setHeader('Content-Type', file.mimeType || 'application/octet-stream');
      res.setHeader('Content-Length', stat.size);
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(file.fileName)}"`);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Cache-Control', 'no-cache');

      const readStream = fs.createReadStream(localPath, { highWaterMark: 64 * 1024 });
      readStream.pipe(res);

      readStream.on('error', (streamErr) => {
        console.error('File Streaming Error:', streamErr);
        if (!res.headersSent) {
          res.status(500).json({ success: false, message: 'Error streaming file from disk.' });
        }
      });

      // Update download metrics
      FileVault.findByIdAndUpdate(file._id, {
        $inc: { downloadCount: 1 },
        lastDownloadedAt: new Date(),
      }).exec().catch(() => {});
      return;
    }

    // Tier 2: Check MongoDB GridFS Cloud Storage
    const bucket = getGridFSBucket();
    if (bucket) {
      let gridFile = null;

      // Look up by gridfsId first
      if (file.gridfsId) {
        const found = await bucket.find({ _id: new mongoose.Types.ObjectId(file.gridfsId) }).toArray();
        if (found.length > 0) gridFile = found[0];
      }

      // Fallback: look up by storedName
      if (!gridFile && file.storedName) {
        const found = await bucket.find({ filename: file.storedName }).toArray();
        if (found.length > 0) gridFile = found[0];
      }

      if (gridFile) {
        res.setHeader('Content-Type', file.mimeType || 'application/octet-stream');
        res.setHeader('Content-Length', gridFile.length);
        res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(file.fileName)}"`);
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Cache-Control', 'no-cache');

        const downloadStream = bucket.openDownloadStream(gridFile._id);
        downloadStream.pipe(res);

        downloadStream.on('error', (gridErr) => {
          console.error('GridFS Streaming Error:', gridErr);
          if (!res.headersSent) {
            res.status(500).json({ success: false, message: 'Error streaming file from cloud storage.' });
          }
        });

        // In background: Cache to local disk if directory is writable
        try {
          if (!fs.existsSync(VAULT_DIR)) fs.mkdirSync(VAULT_DIR, { recursive: true });
          const cachePath = path.join(VAULT_DIR, file.storedName);
          const cacheStream = fs.createWriteStream(cachePath);
          bucket.openDownloadStream(gridFile._id).pipe(cacheStream);
        } catch (cacheErr) {
          // Non-critical cache error
        }

        // Update download metrics
        FileVault.findByIdAndUpdate(file._id, {
          $inc: { downloadCount: 1 },
          lastDownloadedAt: new Date(),
        }).exec().catch(() => {});
        return;
      }
    }

    // Tier 3: Physical file was stored in an ephemeral serverless container that was purged
    await FileVault.findByIdAndUpdate(file._id, { status: 'Expired' });
    return res.status(404).json({
      success: false,
      expired: true,
      message: `Physical file '${file.fileName}' was stored in a previous serverless session whose temporary storage was purged. Please delete and re-upload this file to persist it to permanent cloud storage.`,
    });
  } catch (err) {
    console.error('Download File Error:', err);
    if (!res.headersSent) {
      res.status(500).json({ success: false, message: 'Failed to initiate download.', error: err.message });
    }
  }
});

/**
 * @route   DELETE /api/vault/files/:id
 * @desc    Delete a file from disk, GridFS, and database
 * @access  SuperAdmin Only
 */
router.delete('/files/:id', authenticateAdmin, authorizeRoles('superadmin', 'owner', 'admin'), async (req, res) => {
  try {
    const file = await FileVault.findById(req.params.id);
    if (!file) {
      return res.status(404).json({ success: false, message: 'File not found in Vault.' });
    }

    // Remove from local disk if it exists
    const localPath = resolveLocalPath(file);
    if (localPath) {
      try {
        await fs.promises.unlink(localPath);
      } catch (e) {
        console.warn('Failed to remove local file:', e.message);
      }
    }

    // Remove from GridFS directly and thoroughly (both by gridfsId and storedName)
    const db = mongoose.connection.db;
    const bucket = getGridFSBucket();
    const targetGridIds = [];

    if (file.gridfsId) {
      try {
        targetGridIds.push(new mongoose.Types.ObjectId(file.gridfsId));
      } catch (_) {}
    }

    if (db && file.storedName) {
      try {
        const matchingFiles = await db
          .collection('vault_files.files')
          .find({ filename: file.storedName }, { projection: { _id: 1 } })
          .toArray();
        for (const mf of matchingFiles) {
          if (!targetGridIds.some((id) => id.equals(mf._id))) {
            targetGridIds.push(mf._id);
          }
        }
      } catch (e) {
        console.warn('Failed to lookup GridFS file by storedName:', e.message);
      }
    }

    if (db && targetGridIds.length > 0) {
      try {
        await Promise.all([
          db.collection('vault_files.chunks').deleteMany({ files_id: { $in: targetGridIds } }),
          db.collection('vault_files.files').deleteMany({ _id: { $in: targetGridIds } }),
        ]);
      } catch (e) {
        console.warn('Direct GridFS collection delete notice:', e.message);
        if (bucket) {
          for (const gId of targetGridIds) {
            await bucket.delete(gId).catch(() => {});
          }
        }
      }
    }

    await FileVault.findByIdAndDelete(req.params.id);

    // Opportunistically purge any orphaned chunks in the background
    purgeOrphanedStorage().catch(() => {});

    res.json({
      success: true,
      message: `File '${file.fileName}' permanently removed from Vault.`,
    });
  } catch (err) {
    console.error('Delete File Error:', err);
    res.status(500).json({ success: false, message: 'Failed to delete file.', error: err.message });
  }
});

/**
 * @route   POST /api/vault/cancel-upload
 * @desc    Cancel in-progress upload and clean up temporary chunk buffers
 * @access  SuperAdmin Only
 */
router.post('/cancel-upload', authenticateAdmin, authorizeRoles('superadmin', 'owner', 'admin'), async (req, res) => {
  try {
    const { uploadId } = req.body;
    if (!uploadId) {
      return res.status(400).json({ success: false, message: 'uploadId is required.' });
    }

    const db = mongoose.connection.db;
    if (db) {
      const gridfsId = getGridfsIdForUpload(uploadId);
      await db.collection('vault_files.chunks').deleteMany({ files_id: gridfsId });
      await db.collection('vault_files.files').deleteOne({ _id: gridfsId });
    }

    // Clean up MongoDB temp chunks
    await VaultTempChunk.deleteMany({ uploadId });

    // Clean up local temp directory if exists
    const sessionDir = path.join(TEMP_CHUNKS_DIR, uploadId);
    if (fs.existsSync(sessionDir)) {
      await fs.promises.rm(sessionDir, { recursive: true, force: true });
    }

    // Also clean up any orphaned GridFS chunks
    await purgeOrphanedStorage();

    res.json({ success: true, message: 'Temporary upload chunks cleaned up successfully.' });
  } catch (err) {
    console.error('Cancel Upload Error:', err);
    res.status(500).json({ success: false, message: 'Failed to cancel upload.', error: err.message });
  }
});

/**
 * @route   POST /api/vault/sync-local
 * @desc    Sync any local files into GridFS for permanent cloud persistence
 * @access  SuperAdmin Only
 */
router.post('/sync-local', authenticateAdmin, authorizeRoles('superadmin', 'owner', 'admin'), async (req, res) => {
  try {
    await purgeOrphanedStorage();
    const bucket = getGridFSBucket();
    if (!bucket) {
      return res.status(500).json({ success: false, message: 'GridFS bucket not available.' });
    }

    const synced = [];
    if (fs.existsSync(VAULT_DIR)) {
      const files = await fs.promises.readdir(VAULT_DIR);
      for (const fileName of files) {
        const filePath = path.join(VAULT_DIR, fileName);
        const stat = await fs.promises.stat(filePath);
        if (!stat.isFile()) continue;

        // Check if file already exists in GridFS
        const found = await bucket.find({ filename: fileName }).toArray();
        let gridfsId = found.length > 0 ? found[0]._id : null;

        if (!gridfsId) {
          const uploadStream = bucket.openUploadStream(fileName);
          gridfsId = uploadStream.id;
          fs.createReadStream(filePath).pipe(uploadStream);
          await new Promise((resolve, reject) => {
            uploadStream.on('finish', resolve);
            uploadStream.on('error', reject);
          });
        }

        // Update or create DB record
        const ext = path.extname(fileName).toLowerCase();
        const cleanName = fileName.replace(/^vault_\d+_/, '');
        await FileVault.findOneAndUpdate(
          { storedName: fileName },
          {
            fileName: cleanName,
            storedName: fileName,
            filePath,
            fileSize: stat.size,
            extension: ext,
            gridfsId,
            storageType: 'hybrid',
            status: 'Ready',
          },
          { upsert: true, new: true }
        );

        synced.push({ fileName, size: stat.size, gridfsId });
      }
    }

    res.json({
      success: true,
      message: `Synchronized ${synced.length} files into permanent cloud storage.`,
      synced,
    });
  } catch (err) {
    console.error('Sync Local Error:', err);
    res.status(500).json({ success: false, message: 'Sync failed.', error: err.message });
  }
});

module.exports = router;
