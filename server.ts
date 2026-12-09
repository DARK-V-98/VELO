import dotenv from 'dotenv';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { createServer as createViteServer } from 'vite';
import {
  buildSampleTorrentBuffer,
  CURATED_SAMPLES,
  DownloadEngine,
} from './server/engine.ts';
import { sanitizeDownloadFilename } from './server/security.ts';

dotenv.config();

const PORT = Number(process.env.PORT) || 3000;
const isProd = process.env.NODE_ENV === 'production';

async function bootstrap() {
  const app = express();
  const engine = new DownloadEngine();
  await engine.init();

  app.use(express.json({ limit: '16mb' }));

  // Health & state snapshot
  app.get('/api/snapshot', (_req, res) => {
    res.json(engine.getSnapshot());
  });

  app.get('/api/samples', (_req, res) => {
    res.json({ samples: CURATED_SAMPLES });
  });

  // Download a real bencoded .torrent file for any curated sample
  app.get('/api/sample-torrent/:id', (req, res) => {
    const sample = CURATED_SAMPLES.find((s) => s.id === req.params.id);
    if (!sample) {
      res.status(404).json({ error: 'Sample not found.' });
      return;
    }
    const approxMap: Record<string, number> = {
      'alpine-iso': 239075328,
      'alpine-virt': 67108864,
      'ubuntu-mini': 102760448,
      'cloudflare-50mb': 52428800,
    };
    const buf = buildSampleTorrentBuffer(sample, approxMap[sample.id] ?? 52428800);
    const filename = sanitizeDownloadFilename(`${sample.id}.torrent`);
    res.setHeader('Content-Type', 'application/x-bittorrent');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buf);
  });

  // SSE real-time stream
  app.get('/api/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    const sendSnapshot = (snap: unknown) => {
      res.write(`data: ${JSON.stringify(snap)}\n\n`);
    };

    sendSnapshot(engine.getSnapshot());

    const onUpdate = (snap: unknown) => sendSnapshot(snap);
    engine.on('update', onUpdate);

    const keepAlive = setInterval(() => {
      res.write(': ping\n\n');
    }, 15000);

    req.on('close', () => {
      clearInterval(keepAlive);
      engine.off('update', onUpdate);
    });
  });

  // Submit URL or Magnet URI
  app.post('/api/jobs/url', async (req, res) => {
    try {
      const { source, concurrency, blockSize, strategy, useCloudCache, webSeedOverride } = req.body ?? {};
      if (typeof source !== 'string' || !source.trim()) {
        res.status(400).json({ error: 'A valid magnet URI or HTTP/HTTPS URL is required.' });
        return;
      }
      const validStrategy = strategy === 'sequential' || strategy === 'rarest' ? strategy : undefined;
      const job = await engine.submitUrlOrMagnet({
        source,
        concurrency: typeof concurrency === 'number' ? concurrency : undefined,
        blockSize: typeof blockSize === 'number' ? blockSize : undefined,
        strategy: validStrategy,
        useCloudCache: typeof useCloudCache === 'boolean' ? useCloudCache : undefined,
        webSeedOverride: typeof webSeedOverride === 'string' ? webSeedOverride : undefined,
      });
      res.status(201).json({ job });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to start download job.';
      res.status(400).json({ error: message });
    }
  });

  // Submit .torrent file (base64 encoded payload)
  app.post('/api/jobs/torrent', async (req, res) => {
    try {
      const { filename, contentBase64, concurrency, blockSize, strategy, useCloudCache, webSeedOverride } = req.body ?? {};
      if (typeof contentBase64 !== 'string' || !contentBase64) {
        res.status(400).json({ error: 'Missing .torrent file content.' });
        return;
      }
      const cleanBase64 = contentBase64.includes(',') ? contentBase64.split(',').pop() || '' : contentBase64;
      const buffer = Buffer.from(cleanBase64, 'base64');
      if (buffer.length === 0) {
        res.status(400).json({ error: 'Uploaded .torrent file is empty.' });
        return;
      }
      const validStrategy = strategy === 'sequential' || strategy === 'rarest' ? strategy : undefined;
      const job = await engine.submitTorrentFile({
        buffer,
        filename: typeof filename === 'string' ? filename : undefined,
        concurrency: typeof concurrency === 'number' ? concurrency : undefined,
        blockSize: typeof blockSize === 'number' ? blockSize : undefined,
        strategy: validStrategy,
        useCloudCache: typeof useCloudCache === 'boolean' ? useCloudCache : undefined,
        webSeedOverride: typeof webSeedOverride === 'string' ? webSeedOverride : undefined,
      });
      res.status(201).json({ job });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Invalid .torrent file.';
      res.status(400).json({ error: message });
    }
  });

  // Job controls
  app.post('/api/jobs/:id/pause', async (req, res) => {
    const job = await engine.pauseJob(req.params.id);
    if (!job) {
      res.status(404).json({ error: 'Job not found.' });
      return;
    }
    res.json({ job });
  });

  app.post('/api/jobs/:id/resume', async (req, res) => {
    const job = await engine.resumeJob(req.params.id);
    if (!job) {
      res.status(404).json({ error: 'Job not found.' });
      return;
    }
    res.json({ job });
  });

  app.post('/api/jobs/:id/webseed', async (req, res) => {
    try {
      const mirrorUrl = req.body?.url;
      if (typeof mirrorUrl !== 'string' || !mirrorUrl.trim()) {
        res.status(400).json({ error: 'WebSeed URL is required.' });
        return;
      }
      const job = await engine.attachWebSeed(req.params.id, mirrorUrl);
      if (!job) {
        res.status(404).json({ error: 'Job not found.' });
        return;
      }
      res.json({ job });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid WebSeed URL.' });
    }
  });

  app.patch('/api/jobs/:id/files', async (req, res) => {
    const selectedIndices = req.body?.selectedIndices;
    if (!Array.isArray(selectedIndices) || !selectedIndices.every((n) => typeof n === 'number')) {
      res.status(400).json({ error: 'selectedIndices must be an array of file indices.' });
      return;
    }
    const job = await engine.updateSelectedFiles(req.params.id, selectedIndices);
    if (!job) {
      res.status(404).json({ error: 'Job not found.' });
      return;
    }
    res.json({ job });
  });

  app.patch('/api/jobs/:id/strategy', async (req, res) => {
    const strategy = req.body?.strategy;
    if (strategy !== 'rarest' && strategy !== 'sequential') {
      res.status(400).json({ error: 'strategy must be "rarest" or "sequential".' });
      return;
    }
    const job = await engine.updateJobStrategy(req.params.id, strategy);
    if (!job) {
      res.status(404).json({ error: 'Job not found.' });
      return;
    }
    res.json({ job });
  });

  app.delete('/api/jobs/:id', async (req, res) => {
    const ok = await engine.deleteJob(req.params.id);
    if (!ok) {
      res.status(404).json({ error: 'Job not found.' });
      return;
    }
    res.json({ ok: true });
  });

  const streamFileWithRanges = (
    req: express.Request,
    res: express.Response,
    file: { path: string; name: string; size: number }
  ) => {
    const safeName = sanitizeDownloadFilename(file.name);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);

    const rangeHeader = req.headers.range;
    if (rangeHeader && file.size > 0) {
      const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
      if (!match) {
        res.status(416).setHeader('Content-Range', `bytes */${file.size}`).end();
        return;
      }
      const start = match[1] ? Number.parseInt(match[1], 10) : 0;
      const end = match[2] ? Math.min(file.size - 1, Number.parseInt(match[2], 10)) : file.size - 1;
      if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= file.size) {
        res.status(416).setHeader('Content-Range', `bytes */${file.size}`).end();
        return;
      }
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${file.size}`);
      res.setHeader('Content-Length', String(end - start + 1));
      const stream = fs.createReadStream(file.path, { start, end });
      stream.on('error', () => {
        if (!res.headersSent) res.status(500).end();
        else res.destroy();
      });
      res.on('close', () => stream.destroy());
      stream.pipe(res);
      return;
    }

    res.setHeader('Content-Length', String(file.size));
    const stream = fs.createReadStream(file.path);
    stream.on('error', () => {
      if (!res.headersSent) res.status(500).end();
      else res.destroy();
    });
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  };

  // Stream completed or cached file to user's browser (supports HTTP 206 multi-range downloaders)
  app.get('/api/jobs/:id/download', (req, res) => {
    req.setTimeout(0);
    res.setTimeout(0);
    const file = engine.getJobDownloadFile(req.params.id);
    if (!file) {
      res.status(404).json({ error: 'File is not ready or no longer cached.' });
      return;
    }
    streamFileWithRanges(req, res, file);
  });

  // Zero-disk sliding-window direct-to-PC multi-connection stream (supports 6 GB+ files inside 4 GB cloud containers)
  app.get('/api/jobs/:id/stream-download', async (req, res) => {
    req.setTimeout(0);
    res.setTimeout(0);
    await engine.streamJobDirectToResponse(req.params.id, req, res);
  });

  app.get('/api/jobs/:id/files/:fileIndex/download', (req, res) => {
    req.setTimeout(0);
    res.setTimeout(0);
    const fileIndex = Number.parseInt(req.params.fileIndex, 10);
    if (Number.isNaN(fileIndex)) {
      res.status(400).json({ error: 'Invalid file index.' });
      return;
    }
    const file = engine.getJobSingleFile(req.params.id, fileIndex);
    if (!file) {
      res.status(404).json({ error: 'File is not ready or no longer cached.' });
      return;
    }
    streamFileWithRanges(req, res, file);
  });

  // Stream multi-file torrent payload as an uncompressed POSIX ustar .tar without temp disk copies
  app.get('/api/jobs/:id/archive.tar', async (req, res) => {
    req.setTimeout(0);
    res.setTimeout(0);
    const manifest = engine.getJobTarEntries(req.params.id);
    if (!manifest) {
      res.status(404).json({ error: 'No completed files available for archive export.' });
      return;
    }

    const safeArchiveName = sanitizeDownloadFilename(manifest.archiveName);
    res.setHeader('Content-Type', 'application/x-tar');
    res.setHeader('Content-Disposition', `attachment; filename="${safeArchiveName}"`);

    let clientClosed = false;
    req.on('close', () => {
      clientClosed = true;
    });

    const sanitizeTarPath = (rawPath: string): string => {
      const cleaned = rawPath
        .replace(/\\/g, '/')
        .split('/')
        .filter((seg) => seg && seg !== '.' && seg !== '..')
        .join('/');
      return cleaned || 'file.bin';
    };

    const buildTarHeader = (entryPath: string, size: number): Buffer => {
      const hdr = Buffer.alloc(512, 0);
      const pathBuf = Buffer.from(entryPath, 'utf8');
      let nameBuf = pathBuf;
      let prefixBuf = Buffer.alloc(0);

      if (pathBuf.length > 100) {
        const idx = entryPath.lastIndexOf('/');
        if (idx > 0) {
          const prefixCandidate = Buffer.from(entryPath.slice(0, idx), 'utf8');
          const nameCandidate = Buffer.from(entryPath.slice(idx + 1), 'utf8');
          if (prefixCandidate.length <= 155 && nameCandidate.length <= 100) {
            prefixBuf = prefixCandidate;
            nameBuf = nameCandidate;
          }
        }
      }

      nameBuf.copy(hdr, 0, 0, Math.min(100, nameBuf.length));
      hdr.write('0000644\0', 100, 'ascii');
      hdr.write('0000000\0', 108, 'ascii');
      hdr.write('0000000\0', 116, 'ascii');
      hdr.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
      const mtime = Math.floor(Date.now() / 1000).toString(8).padStart(11, '0');
      hdr.write(`${mtime}\0`, 136, 'ascii');
      hdr.fill(0x20, 148, 156); // Checksum placeholder spaces
      hdr[156] = 0x30; // Regular file ('0')
      hdr.write('ustar\0', 257, 'ascii');
      hdr.write('00', 263, 'ascii');
      if (prefixBuf.length > 0) {
        prefixBuf.copy(hdr, 345, 0, Math.min(155, prefixBuf.length));
      }

      let sum = 0;
      for (let i = 0; i < 512; i++) sum += hdr[i];
      hdr.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
      return hdr;
    };

    const writeChunk = (buf: Buffer): Promise<void> =>
      new Promise((resolve) => {
        if (clientClosed || res.destroyed) {
          resolve();
          return;
        }
        if (res.write(buf)) {
          resolve();
        } else {
          res.once('drain', resolve);
        }
      });

    for (const item of manifest.files) {
      if (clientClosed || res.destroyed) break;
      const safeRelPath = sanitizeTarPath(item.archivePath);
      await writeChunk(buildTarHeader(safeRelPath, item.size));

      let written = 0;
      for await (const chunk of fs.createReadStream(item.diskPath)) {
        if (clientClosed || res.destroyed) break;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        written += buf.length;
        await writeChunk(buf);
      }
      const pad = (512 - (written % 512)) % 512;
      if (pad > 0) {
        await writeChunk(Buffer.alloc(pad, 0));
      }
    }

    if (!clientClosed && !res.destroyed) {
      await writeChunk(Buffer.alloc(1024, 0)); // Standard tar EOF (two 512-byte zero blocks)
      res.end();
    }
  });

  // Cloud Cache management
  app.get('/api/cache/:key/download', (req, res) => {
    const file = engine.getCacheDownloadFile(req.params.key);
    if (!file) {
      res.status(404).json({ error: 'Cached file not found.' });
      return;
    }
    streamFileWithRanges(req, res, file);
  });

  app.post('/api/cache/:key/replay', async (req, res) => {
    try {
      const job = await engine.triggerCacheReplay(req.params.key);
      res.status(201).json({ job });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Cache entry not found.' });
    }
  });

  app.post('/api/cache/:key/verify', async (req, res) => {
    const result = await engine.verifyCacheEntry(req.params.key);
    res.json(result);
  });

  app.delete('/api/cache/:key', async (req, res) => {
    const ok = await engine.deleteCacheEntry(req.params.key);
    if (!ok) {
      res.status(404).json({ error: 'Cache entry not found.' });
      return;
    }
    res.json({ ok: true });
  });

  app.delete('/api/cache', async (_req, res) => {
    await engine.clearAllCache();
    res.json({ ok: true });
  });

  app.patch('/api/config', async (req, res) => {
    const config = await engine.updateConfig(req.body ?? {});
    res.json({ config });
  });

  // Frontend serving: Vite middleware in dev, static dist in prod
  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`VeloStream server listening on http://0.0.0.0:${PORT}`);
  });

  const gracefulExit = () => {
    engine.shutdown();
    server.close(() => process.exit(0));
  };
  process.on('SIGTERM', gracefulExit);
  process.on('SIGINT', gracefulExit);
}

bootstrap().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
