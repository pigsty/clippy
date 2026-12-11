import express from 'express';
import session from 'express-session';
import multer from 'multer';
import path from 'path';
import fs from 'fs';

import { requireAuth, loginHandler, logoutHandler } from './auth';
import { listVideos, getVideo, saveVideoMeta, deleteVideo, CONTENT_DIR, VideoMeta } from './videos';
import { transcodeVideo, extractThumbs } from './transcode';
import { runTranscriptionStep } from './transcribe';
import { publish, generateStaticSite, STATIC_DIR, PREVIEW_DIR } from './publish';
import { getPublishStatus, markPublishFailed, markPublishRunning, markPublishSuccess } from './publishStatus';
import { adminPage, loginPage, editVideoPage, bioPage } from './templates';

const app = express();
const PORT = process.env.PORT || 3000;
const activeTranscodes = new Set<string>();
let publishInProgress = false;

const adminPassword = process.env.ADMIN_PASSWORD;
if (!adminPassword || adminPassword.length < 16) {
  throw new Error('ADMIN_PASSWORD must be configured with at least 16 characters');
}

const sessionSecret = process.env.SESSION_SECRET;
if (!sessionSecret || sessionSecret.length < 32) {
  throw new Error('SESSION_SECRET must be configured with at least 32 characters');
}

const secureCookieSetting = process.env.SESSION_COOKIE_SECURE;
if (secureCookieSetting !== undefined && !['true', 'false'].includes(secureCookieSetting)) {
  throw new Error('SESSION_COOKIE_SECURE must be either true or false');
}
const secureCookies = secureCookieSetting !== 'false';

const trustProxyHopsSetting = process.env.TRUST_PROXY_HOPS;
if (trustProxyHopsSetting) {
  const trustProxyHops = Number(trustProxyHopsSetting);
  if (!Number.isInteger(trustProxyHops) || trustProxyHops < 1) {
    throw new Error('TRUST_PROXY_HOPS must be a positive integer');
  }
  app.set('trust proxy', trustProxyHops);
}

function startBackgroundTranscode(slug: string): void {
  if (activeTranscodes.has(slug)) {
    return;
  }

  const video = getVideo(slug);
  if (!video) {
    return;
  }

  activeTranscodes.add(slug);

  setImmediate(async () => {
    const current = getVideo(slug);
    if (!current) {
      activeTranscodes.delete(slug);
      return;
    }

    saveVideoMeta(slug, {
      ...current.meta,
      transcodeStatus: 'processing',
      transcodeError: undefined,
      transcodeAttempts: (current.meta.transcodeAttempts || 0) + 1,
    });

    const originalPath = path.join(CONTENT_DIR, 'videos', slug, 'original.mp4');
    try {
      await transcodeVideo(originalPath, slug);
      await extractThumbs(slug);

      const done = getVideo(slug);
      if (!done) {
        activeTranscodes.delete(slug);
        return;
      }

      saveVideoMeta(slug, {
        ...done.meta,
        thumb: done.meta.thumb || done.thumbs[0] || 'thumb1.jpg',
        transcodeStatus: 'completed',
        transcodeError: undefined,
      });
    } catch (err) {
      console.error(`Transcode failed for ${slug}`, err);
      const failed = getVideo(slug);
      if (failed) {
        const message = err instanceof Error ? err.message : 'Transcode failed';
        saveVideoMeta(slug, {
          ...failed.meta,
          transcodeStatus: 'failed',
          transcodeError: message,
        });
      }
    } finally {
      activeTranscodes.delete(slug);
    }
  });
}

// Ensure content dir exists
fs.mkdirSync(path.join(CONTENT_DIR, 'videos'), { recursive: true });

app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use((req, res, next) => {
  if (secureCookies && !req.secure) {
    res.status(403).send('HTTPS is required');
    return;
  }
  next();
});
app.use(
  session({
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    cookie: {
      maxAge: 24 * 60 * 60 * 1000,
      sameSite: 'strict',
      httpOnly: true,
      secure: secureCookies,
    },
  })
);

function isPublicVideoAsset(requestPath: string): boolean {
  const match = /^\/videos\/([a-zA-Z0-9_-]+)\/(.+)$/.exec(requestPath);
  if (!match) {
    return false;
  }

  const [, slug, assetPath] = match;
  const video = getVideo(slug);
  if (!video?.meta.published) {
    return false;
  }

  if (
    ['thumb1.jpg', 'thumb2.jpg', 'thumb3.jpg', 'thumb4.jpg', 'thumb5.jpg', 'custom-thumb.jpg']
      .includes(assetPath)
  ) {
    return true;
  }

  if (
    video.meta.subtitlesFile === assetPath &&
    path.basename(assetPath) === assetPath &&
    assetPath.endsWith('.vtt')
  ) {
    return true;
  }

  return /^hls\/(?:master\.m3u8|(?:360|480|720|1080)\/(?:index\.m3u8|seg\d+\.ts))$/.test(assetPath);
}

// Expose only assets needed by published videos; protect all other content.
app.use('/content', (req, res, next) => {
  if (isPublicVideoAsset(req.path)) {
    next();
    return;
  }
  requireAuth(req, res, next);
}, express.static(CONTENT_DIR));
app.use('/preview', requireAuth, express.static(PREVIEW_DIR));

// Multer for video uploads — write directly to content dir to avoid cross-device moves
const videoStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, '/tmp'),
  filename: (_req, _file, cb) => cb(null, `upload-${Date.now()}.mp4`),
});
const uploadVideo = multer({
  storage: videoStorage,
  limits: { fileSize: 500 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (!file.mimetype.startsWith('video/')) {
      cb(new Error('Only video files are accepted'));
      return;
    }
    cb(null, true);
  },
});

const uploadThumb = multer({
  dest: '/tmp',
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (!file.mimetype.startsWith('image/')) {
      cb(new Error('Only image files are accepted'));
      return;
    }
    cb(null, true);
  },
});

// ---------------------------------------------------------------------------
// Auth routes
// ---------------------------------------------------------------------------

app.get('/admin/login', (req, res) => {
  res.send(loginPage(req.query.error === '1'));
});
app.post('/admin/login', loginHandler);
app.post('/admin/logout', logoutHandler);
app.get('/', (_req, res) => res.redirect('/admin'));

// ---------------------------------------------------------------------------
// Admin routes
// ---------------------------------------------------------------------------

app.get('/admin', requireAuth, (_req, res) => {
  const videos = listVideos();
  const publishStatus = getPublishStatus();
  const q = _req.query as Record<string, string>;
  const flash = q.published
    ? 'Site published to S3!'
    : q.publishStarted
    ? 'Publish started in the background. Refresh to see status.'
    : q.previewed
    ? 'Static site generated. Open preview to inspect before publishing.'
    : q.processing
    ? 'Upload complete. Transcoding started in the background.'
    : q.error
    ? `Error: ${q.error}`
    : undefined;
  res.send(adminPage(videos, flash, !!q.error, q.previewed === '1', publishStatus));
});

app.post(
  '/admin/upload',
  requireAuth,
  uploadVideo.single('video'),
  (req, res) => {
    if (!req.file) {
      res.redirect('/admin?error=no-file');
      return;
    }

    const title = ((req.body as Record<string, string>).title || 'Untitled').trim();
    const slug = Date.now().toString(36);
    const videoDir = path.join(CONTENT_DIR, 'videos', slug);
    fs.mkdirSync(videoDir, { recursive: true });
    const originalPath = path.join(videoDir, 'original.mp4');

    try {
      // Move temp upload to content dir
      try {
        fs.renameSync(req.file.path, originalPath);
      } catch {
        fs.copyFileSync(req.file.path, originalPath);
        fs.unlinkSync(req.file.path);
      }

      saveVideoMeta(slug, {
        slug,
        title,
        uploadedAt: new Date().toISOString(),
        published: false,
        transcodeStatus: 'queued',
        transcodeAttempts: 0,
      });

      startBackgroundTranscode(slug);

      res.redirect('/admin?processing=1');
    } catch (err) {
      console.error(err);
      const msg = err instanceof Error ? err.message : 'transcode failed';
      // Clean up on failure
      fs.rmSync(videoDir, { recursive: true, force: true });
      res.redirect(`/admin?error=${encodeURIComponent(msg)}`);
    }
  }
);

app.post('/admin/video/:slug/retry-processing', requireAuth, (req, res) => {
  const video = getVideo(req.params.slug);
  if (!video) {
    res.redirect('/admin');
    return;
  }

  if (video.meta.transcodeStatus === 'processing' || video.meta.transcodeStatus === 'queued') {
    res.redirect('/admin?error=Video%20is%20already%20processing');
    return;
  }

  saveVideoMeta(req.params.slug, {
    ...video.meta,
    transcodeStatus: 'queued',
    transcodeError: undefined,
  });
  startBackgroundTranscode(req.params.slug);
  res.redirect('/admin?processing=1');
});

app.get('/admin/video/:slug', requireAuth, (req, res) => {
  const video = getVideo(req.params.slug);
  if (!video) {
    res.redirect('/admin');
    return;
  }
  const subtitlesPath = path.join(CONTENT_DIR, 'videos', video.slug, video.meta.subtitlesFile || 'subtitles.vtt');
  const subtitles = fs.existsSync(subtitlesPath) ? fs.readFileSync(subtitlesPath, 'utf-8') : '';
  const flash = typeof req.query.flash === 'string' ? req.query.flash : undefined;
  const flashError = req.query.error === '1';
  res.send(editVideoPage(video, {
    saved: req.query.saved === '1',
    subtitles,
    flash,
    flashError,
  }));
});

app.post('/admin/video/:slug', requireAuth, (req, res) => {
  const video = getVideo(req.params.slug);
  if (!video) {
    res.redirect('/admin');
    return;
  }
  const body = req.body as Record<string, string>;
  const overlayTextRaw = (body.overlayText || '').replace(/\r\n/g, '\n');
  const topValue = Number(body.overlayTopPercent);
  const fontSizeValue = Number(body.overlayFontSizePx);
  const overlayTopPercent = Number.isFinite(topValue)
    ? Math.min(90, Math.max(0, Math.round(topValue)))
    : typeof video.meta.overlayTopPercent === 'number' && Number.isFinite(video.meta.overlayTopPercent)
    ? Math.min(90, Math.max(0, video.meta.overlayTopPercent))
    : 10;
  const overlayFontSizePx = Number.isFinite(fontSizeValue)
    ? Math.min(64, Math.max(10, Math.round(fontSizeValue)))
    : typeof video.meta.overlayFontSizePx === 'number' && Number.isFinite(video.meta.overlayFontSizePx)
    ? Math.min(64, Math.max(10, video.meta.overlayFontSizePx))
    : 16;
  const updated: VideoMeta = {
    ...video.meta,
    title: (body.title || 'Untitled').trim(),
    publishDate: body.publishDate || undefined,
    thumb: body.thumb || video.meta.thumb,
    overlayText: overlayTextRaw.trim() ? overlayTextRaw : undefined,
    overlayTopPercent,
    overlayFontSizePx,
    published: body.published === 'on',
  };
  saveVideoMeta(req.params.slug, updated);
  res.redirect(`/admin/video/${req.params.slug}?saved=1`);
});

app.post('/admin/video/:slug/transcribe', requireAuth, async (req, res) => {
  const video = getVideo(req.params.slug);
  if (!video) {
    res.redirect('/admin');
    return;
  }

  try {
    const step = await runTranscriptionStep(video);
    saveVideoMeta(req.params.slug, {
      ...video.meta,
      transcriptionJobName: step.jobName || video.meta.transcriptionJobName,
      transcriptionStatus: step.status,
      transcriptionError: step.error,
      subtitlesFile: step.subtitlesFile || video.meta.subtitlesFile,
    });
    res.redirect(`/admin/video/${req.params.slug}?flash=${encodeURIComponent(step.message)}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Failed to start transcription';
    saveVideoMeta(req.params.slug, {
      ...video.meta,
      transcriptionStatus: 'failed',
      transcriptionError: msg,
    });
    res.redirect(`/admin/video/${req.params.slug}?error=1&flash=${encodeURIComponent(msg)}`);
  }
});

app.post('/admin/video/:slug/subtitles', requireAuth, (req, res) => {
  const video = getVideo(req.params.slug);
  if (!video) {
    res.redirect('/admin');
    return;
  }

  const body = req.body as Record<string, string>;
  const subtitles = body.subtitles || '';
  const fileName = video.meta.subtitlesFile || 'subtitles.vtt';
  const subtitlesPath = path.join(CONTENT_DIR, 'videos', req.params.slug, fileName);
  fs.writeFileSync(subtitlesPath, subtitles, 'utf-8');

  saveVideoMeta(req.params.slug, {
    ...video.meta,
    subtitlesFile: fileName,
    transcriptionStatus: video.meta.transcriptionStatus || 'completed',
    transcriptionError: undefined,
  });

  res.redirect(`/admin/video/${req.params.slug}?saved=1&flash=${encodeURIComponent('Subtitles saved.')}`);
});

app.post('/admin/video/:slug/thumb', requireAuth, uploadThumb.single('thumb'), (req, res) => {
  if (!req.file) {
    res.redirect(`/admin/video/${req.params.slug}`);
    return;
  }
  const video = getVideo(req.params.slug);
  if (!video) {
    res.redirect('/admin');
    return;
  }
  const destPath = path.join(CONTENT_DIR, 'videos', req.params.slug, 'custom-thumb.jpg');
  try {
    fs.renameSync(req.file.path, destPath);
  } catch {
    fs.copyFileSync(req.file.path, destPath);
    fs.unlinkSync(req.file.path);
  }
  saveVideoMeta(req.params.slug, { ...video.meta, thumb: 'custom-thumb.jpg' });
  res.redirect(`/admin/video/${req.params.slug}?saved=1`);
});

app.post('/admin/video/:slug/delete', requireAuth, (req, res) => {
  deleteVideo(req.params.slug);
  res.redirect('/admin');
});

app.get('/admin/bio', requireAuth, (_req, res) => {
  const bioPath = path.join(CONTENT_DIR, 'bio.txt');
  const bio = fs.existsSync(bioPath) ? fs.readFileSync(bioPath, 'utf-8') : '';
  res.send(bioPage(bio, _req.query.saved === '1'));
});

app.post('/admin/bio', requireAuth, (req, res) => {
  const bioPath = path.join(CONTENT_DIR, 'bio.txt');
  const bio = ((req.body as Record<string, string>).bio || '').trim();
  fs.writeFileSync(bioPath, bio);
  res.redirect('/admin/bio?saved=1');
});

app.post('/admin/bio/avatar', requireAuth, uploadThumb.single('avatar'), (req, res) => {
  if (!req.file) {
    res.redirect('/admin/bio');
    return;
  }

  const destPath = path.join(CONTENT_DIR, 'avatar.jpg');
  try {
    fs.renameSync(req.file.path, destPath);
  } catch {
    fs.copyFileSync(req.file.path, destPath);
    fs.unlinkSync(req.file.path);
  }

  res.redirect('/admin/bio?saved=1');
});

app.post('/admin/publish', requireAuth, async (_req, res) => {
  if (publishInProgress) {
    res.redirect('/admin?error=Publish%20is%20already%20running');
    return;
  }

  publishInProgress = true;
  markPublishRunning();

  setImmediate(async () => {
    try {
      await publish();
      markPublishSuccess();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'publish failed';
      console.error(err);
      markPublishFailed(msg);
    } finally {
      publishInProgress = false;
    }
  });

  res.redirect('/admin?publishStarted=1');
});

app.post('/admin/preview', requireAuth, async (_req, res) => {
  try {
    await generateStaticSite({ forPreview: true });
    res.redirect('/admin?previewed=1');
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'preview generation failed';
    console.error(err);
    res.redirect(`/admin?error=${encodeURIComponent(msg)}`);
  }
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

app.listen(PORT, () => {
  console.log(`Clippy running at http://localhost:${PORT}`);
});
